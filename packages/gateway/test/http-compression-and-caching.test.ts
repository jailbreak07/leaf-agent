import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it, mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { verifyConsoleFirstScreenBuild } from '../../../scripts/build-console.mjs';
import { openKernelDb } from '../../kernel/src/index.ts';
import { beginGatewayRequestObservability, runTimedCachedSend } from '../../platform/src/observability.ts';
import { queryBootstrapRawSnapshot } from '../../store/src/index.ts';
import {
  MAX_DELIVERABLE_STAT_CACHE,
  MAX_HTML_PAGE_CACHE_TOTAL_BYTES,
  MAX_HTML_VARIANTS_PER_FILE,
  computeDeliverableCap,
  getDeliverableHtmlPageCacheStats,
  inspectDeliverableMeta,
  probeDeliverableHtmlPageEtag,
  readDeliverableHtmlPage,
} from '../src/deliverables.ts';
import { GatewayRoStore, GatewayServer, startGateway } from '../src/index.ts';
import {
  getResponseCacheEntryCount,
  getResponseCacheTotalBytes,
  invalidateResponseCacheDomain,
  sendCachedJson,
} from '../src/routes/response-cache.ts';
import {
  BOOTSTRAP_RESPONSE_CACHE_MAX_BYTES,
  getSyncResponseCacheStats,
} from '../src/routes/sync-and-sse.ts';
import { rawGet, rawRequest, withStaticServer } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir, makeTmpEnv } from './helpers/tmp.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const MAX_CACHED_RESPONSE_BYTES = 512 * 1024;
const waitForStatSettle = () => delay(65);

function make4KiBBody(index: number): string {
  const lead = `  \n\u3000Issue #${index} structured report header — 性能回归与缓存命中验证\n`;
  const chunk = `Line for issue ${index}: detailed diagnostic context and execution evidence payload. `;
  return `${lead}${chunk.repeat(48)}  \n`;
}

describe('Static asset compression, ETag/304, cold-miss JSON compression & console slimming', () => {
  it('serves static JS/CSS/HTML/SVG/JSON with br/gzip, Vary, ETag/304, Cache-Control, HEAD, and preserves 403 symlink security', async () => {
    const tmpRoot = makeTmpDir('leaf-static-compress-');
    const distDir = path.join(tmpRoot, 'dist');
    const assetsDir = path.join(distDir, 'assets');
    const outsideSecret = path.join(tmpRoot, 'secret.txt');
    fs.mkdirSync(assetsDir, { recursive: true });

    const htmlBody = `<!doctype html><html><head><title>Leaf</title></head><body>${'<p>Leaf Console Shell</p>'.repeat(80)}</body></html>`;
    const jsBody = `export const payload = ${JSON.stringify('Leaf Console JS bundle '.repeat(500))};\n`;
    const cssBody = `.console-shell { color: var(--ink); }\n`.repeat(300);
    const svgBody = `<svg xmlns="http://www.w3.org/2000/svg">${'<circle cx="10" cy="10" r="5"/>'.repeat(80)}</svg>`;
    const jsonBody = JSON.stringify({ ok: true, items: Array.from({ length: 120 }, (_, i) => ({ id: i, name: `item-${i}` })) });
    const smallJsBody = 'export const tiny = 1;\n';
    const pngBody = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(2048, 0xab)]);

    fs.writeFileSync(path.join(distDir, 'index.html'), htmlBody, 'utf8');
    fs.writeFileSync(path.join(assetsDir, 'index-ABC123.js'), jsBody, 'utf8');
    fs.writeFileSync(path.join(assetsDir, 'index-ABC123.css'), cssBody, 'utf8');
    fs.writeFileSync(path.join(distDir, 'favicon.svg'), svgBody, 'utf8');
    fs.writeFileSync(path.join(distDir, 'manifest.json'), jsonBody, 'utf8');
    fs.writeFileSync(path.join(assetsDir, 'tiny-123.js'), smallJsBody, 'utf8');
    fs.writeFileSync(path.join(distDir, 'icon.png'), pngBody);
    fs.writeFileSync(outsideSecret, 'TOP_SECRET_DATA', 'utf8');
    fs.symlinkSync(outsideSecret, path.join(distDir, 'escape-link.txt'));

    try {
      await withStaticServer(distDir, async (baseUrl) => {
        const jsBr = await rawRequest(`${baseUrl}/assets/index-ABC123.js`, { headers: { 'Accept-Encoding': 'gzip, deflate, br' } });
        assert.equal(jsBr.status, 200);
        assert.equal(jsBr.headers['content-encoding'], 'br');
        assert.equal(jsBr.headers.vary, 'Accept-Encoding');
        assert.equal(jsBr.headers['cache-control'], 'public, max-age=31536000, immutable');
        assert.ok(jsBr.headers.etag);
        assert.ok(jsBr.body.byteLength < Buffer.byteLength(jsBody) / 4);
        assert.equal(zlib.brotliDecompressSync(jsBr.body).toString('utf8'), jsBody);

        const js304 = await rawRequest(`${baseUrl}/assets/index-ABC123.js`, {
          headers: { 'Accept-Encoding': 'br', 'If-None-Match': String(jsBr.headers.etag) },
        });
        assert.equal(js304.status, 304);
        assert.equal(js304.body.byteLength, 0);
        assert.equal(js304.headers.etag, jsBr.headers.etag);
        assert.equal(js304.headers['cache-control'], 'public, max-age=31536000, immutable');

        const jsGz = await rawRequest(`${baseUrl}/assets/index-ABC123.js`, { headers: { 'Accept-Encoding': 'br;q=0, gzip;q=1' } });
        assert.equal(jsGz.status, 200);
        assert.equal(jsGz.headers['content-encoding'], 'gzip');
        assert.ok(String(jsBr.headers.etag).endsWith('-br"'));
        assert.ok(String(jsGz.headers.etag).endsWith('-gzip"'));
        assert.notEqual(jsGz.headers.etag, jsBr.headers.etag);
        assert.equal(zlib.gunzipSync(jsGz.body).toString('utf8'), jsBody);

        const jsCrossEncoding = await rawRequest(`${baseUrl}/assets/index-ABC123.js`, {
          headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': String(jsBr.headers.etag) },
        });
        assert.equal(jsCrossEncoding.status, 200);
        assert.equal(jsCrossEncoding.headers['content-encoding'], 'gzip');
        assert.equal(jsCrossEncoding.headers.etag, jsGz.headers.etag);

        const jsHead = await rawRequest(`${baseUrl}/assets/index-ABC123.js`, { method: 'HEAD', headers: { 'Accept-Encoding': 'br' } });
        assert.equal(jsHead.status, 200);
        assert.equal(jsHead.headers['content-encoding'], 'br');
        assert.equal(jsHead.headers['content-length'], String(jsBr.body.byteLength));
        assert.equal(jsHead.body.byteLength, 0);

        for (const [reqPath, expectedBody, expectedCc] of [
          ['/assets/index-ABC123.css', cssBody, 'public, max-age=31536000, immutable'],
          ['/', htmlBody, 'no-cache'],
          ['/favicon.svg', svgBody, 'public, max-age=300'],
          ['/manifest.json', jsonBody, 'public, max-age=300'],
        ] as const) {
          const r = await rawRequest(`${baseUrl}${reqPath}`, { headers: { 'Accept-Encoding': 'gzip, br' } });
          assert.equal(r.status, 200, reqPath);
          assert.equal(r.headers['content-encoding'], 'br', reqPath);
          assert.equal(r.headers.vary, 'Accept-Encoding', reqPath);
          assert.equal(r.headers['cache-control'], expectedCc, reqPath);
          assert.equal(zlib.brotliDecompressSync(r.body).toString('utf8'), expectedBody, reqPath);
        }

        const tinyRes = await rawRequest(`${baseUrl}/assets/tiny-123.js`, { headers: { 'Accept-Encoding': 'br, gzip' } });
        assert.equal(tinyRes.status, 200);
        assert.equal(tinyRes.headers['content-encoding'], undefined);
        assert.equal(tinyRes.body.toString('utf8'), smallJsBody);

        const pngRes = await rawRequest(`${baseUrl}/icon.png`, { headers: { 'Accept-Encoding': 'br, gzip' } });
        assert.equal(pngRes.status, 200);
        assert.equal(pngRes.headers['content-encoding'], undefined);
        assert.deepEqual(pngRes.body, pngBody);

        assert.equal((await rawRequest(`${baseUrl}/escape-link.txt`, { headers: { 'Accept-Encoding': 'br, gzip' } })).status, 403);
        assert.equal((await rawRequest(`${baseUrl}/%2e%2e%2fsecret.txt`, { headers: { 'Accept-Encoding': 'br, gzip' } })).status, 403);

        const indexBefore = await rawRequest(`${baseUrl}/`, { headers: { 'Accept-Encoding': 'br' } });
        const htmlV2 = `${htmlBody}<!-- updated-v2 -->`;
        fs.writeFileSync(path.join(distDir, 'index.html'), htmlV2, 'utf8');
        const indexAfter = await rawRequest(`${baseUrl}/`, {
          headers: { 'Accept-Encoding': 'br', 'If-None-Match': String(indexBefore.headers.etag) },
        });
        assert.equal(indexAfter.status, 200);
        assert.notEqual(indexAfter.headers.etag, indexBefore.headers.etag);
        assert.equal(zlib.brotliDecompressSync(indexAfter.body).toString('utf8'), htmlV2);
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('compresses ~370KB JSON synchronously on cold cache miss for both br and gzip, and reuses cached buffers on warm hits', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-cold-json-');
    openKernelDb(dbPath).close();
    const store = new GatewayRoStore({ dbPath, tracesDir });
    const realisticIssues = Array.from({ length: 280 }, (_, i) => ({
      id: `I${3200 + i}`,
      title: `Issue ${3200 + i}: cold-miss JSON compression benchmark ${i}`,
      state: i % 3 === 0 ? 'in_progress' : 'open',
      priority: (i % 4) + 1,
      assigneeId: i % 2 === 0 ? 'agent1' : 'user',
      updatedAt: 1765460000000 - i * 60_000,
      bodyPreview: `Detailed diagnostic summary for issue ${3200 + i} verifying synchronous cold-miss compression over WAN links. `.repeat(9),
      hasArtifacts: i % 5 === 0,
      artifactCount: i % 5 === 0 ? 2 : 0,
      sources: ['console', 'api'],
    }));
    const expectedRawBytes = Buffer.byteLength(JSON.stringify({ ok: true, issues: realisticIssues }), 'utf8');
    assert.ok(expectedRawBytes > 300 * 1024);

    let computeCount = 0;
    const finalizedEntries: Array<{ compressed: string; bytes: number; compressMs?: number }> = [];
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const timings: Record<string, number> = {};
      const observer = beginGatewayRequestObservability(res, url.pathname, req.method ?? 'GET', timings);
      void Promise.resolve(runTimedCachedSend(
        timings,
        res,
        () => {
          computeCount += 1;
          return { ok: true, issues: realisticIssues };
        },
        (compute) => sendCachedJson(store, res, url.pathname, compute, { req, domain: 'issues' }),
      ))
        .finally(() => {
          const entry = observer.finalize({ storeKey: store, thresholdMs: 0, slowLog: () => {} });
          if (entry) finalizedEntries.push({ compressed: entry.compressed, bytes: entry.bytes, compressMs: entry.stages?.compressMs });
        })
        .catch(() => {
          if (!res.writableEnded && !res.destroyed) res.destroy();
        });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      const coldBr = await rawRequest(`${baseUrl}/api/cold-br`, { headers: { 'Accept-Encoding': 'gzip, deflate, br' } });
      assert.equal(coldBr.status, 200);
      assert.equal(coldBr.headers['content-encoding'], 'br');
      assert.equal(coldBr.headers.vary, 'Accept-Encoding');
      assert.equal(coldBr.headers['cache-control'], 'no-cache');
      assert.match(String(coldBr.headers['server-timing'] ?? ''), /\bcompress;dur=\d+\.\d{2}\b/);
      assert.ok(coldBr.headers.etag);
      assert.ok(coldBr.body.byteLength < expectedRawBytes / 10);
      const parsedBr = JSON.parse(zlib.brotliDecompressSync(coldBr.body).toString('utf8')) as { ok: boolean; issues: unknown[] };
      assert.equal(parsedBr.ok, true);
      assert.equal(parsedBr.issues.length, 280);
      assert.equal(computeCount, 1);
      assert.ok(finalizedEntries.length >= 1);
      assert.equal(finalizedEntries[0]!.compressed, 'br');
      assert.equal(finalizedEntries[0]!.bytes, coldBr.body.byteLength);
      assert.ok(typeof finalizedEntries[0]!.compressMs === 'number' && finalizedEntries[0]!.compressMs! >= 0);

      const warmBr = await rawRequest(`${baseUrl}/api/cold-br`, { headers: { 'Accept-Encoding': 'br' } });
      assert.equal(warmBr.status, 200);
      assert.equal(warmBr.headers['content-encoding'], 'br');
      assert.equal(warmBr.headers.etag, coldBr.headers.etag);
      assert.equal(warmBr.body.byteLength, coldBr.body.byteLength);
      assert.equal(computeCount, 1);

      const warmGz = await rawRequest(`${baseUrl}/api/cold-br`, { headers: { 'Accept-Encoding': 'gzip' } });
      assert.equal(warmGz.status, 200);
      assert.equal(warmGz.headers['content-encoding'], 'gzip');
      assert.equal(warmGz.headers.etag, coldBr.headers.etag);
      assert.equal(JSON.parse(zlib.gunzipSync(warmGz.body).toString('utf8')).issues.length, 280);
      assert.equal(computeCount, 1);

      const warm304 = await rawRequest(`${baseUrl}/api/cold-br`, {
        headers: { 'Accept-Encoding': 'br', 'If-None-Match': String(coldBr.headers.etag) },
      });
      assert.equal(warm304.status, 304);
      assert.equal(warm304.body.byteLength, 0);

      const coldGz = await rawRequest(`${baseUrl}/api/cold-gz`, { headers: { 'Accept-Encoding': 'gzip' } });
      assert.equal(coldGz.status, 200);
      assert.equal(coldGz.headers['content-encoding'], 'gzip');
      assert.equal(coldGz.headers.vary, 'Accept-Encoding');
      assert.ok(coldGz.body.byteLength < expectedRawBytes / 10);
      assert.equal(JSON.parse(zlib.gunzipSync(coldGz.body).toString('utf8')).issues.length, 280);

      const beforeConcurrentCompute = computeCount;
      const concurrent = await Promise.all(
        Array.from({ length: 6 }, () => rawRequest(`${baseUrl}/api/cold-concurrent`, { headers: { 'Accept-Encoding': 'gzip, br' } })),
      );
      assert.equal(computeCount, beforeConcurrentCompute + 1);
      for (const r of concurrent) {
        assert.equal(r.status, 200);
        assert.equal(r.headers['content-encoding'], 'br');
        assert.equal(r.headers.etag, concurrent[0]!.headers.etag);
        assert.equal(JSON.parse(zlib.brotliDecompressSync(r.body).toString('utf8')).issues.length, 280);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves freshly built apps/console/dist with inlined boot-skin, lazy onboarding, and the shared entry and first-screen Brotli budgets', async (t) => {
    const consoleDistDir = path.join(REPO_ROOT, 'apps', 'console', 'dist');
    const indexHtmlPath = path.join(consoleDistDir, 'index.html');
    if (!fs.existsSync(indexHtmlPath)) {
      t.skip('apps/console/dist not built');
      return;
    }

    assert.equal(fs.existsSync(path.join(consoleDistDir, 'boot-skin.js')), false);
    const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
    assert.ok(!indexHtml.includes('src="/boot-skin.js"'));
    assert.ok(indexHtml.includes('leaf.skin'));
    for (const firstScreenChunk of ['ChatPane-', 'TopBar-', 'ref-resolvers-']) {
      assert.match(indexHtml, new RegExp(`<link rel="modulepreload"[^>]+/assets/${firstScreenChunk}[^"]+\\.js"`));
    }
    for (const nonFirstScreenChunk of ['SettingsPage-', 'DesktopOnboardingModal-', 'KanbanBoard-', 'CodeDiffView-', 'dist-']) {
      assert.ok(!indexHtml.includes(`/assets/${nonFirstScreenChunk}`), `unexpected preload for ${nonFirstScreenChunk}`);
    }

    const assetsDir = path.join(consoleDistDir, 'assets');
    const assetFiles = fs.readdirSync(assetsDir);
    const { entryFile: indexJs, entryBrotliBytes } = verifyConsoleFirstScreenBuild(path.dirname(consoleDistDir));
    assert.ok(assetFiles.find((f) => /^markdown-vendor-.*\.js$/.test(f)));
    const indexJsSrc = fs.readFileSync(path.join(assetsDir, indexJs), 'utf8');
    assert.equal(/\bfrom\s*["']\.\/(?:ChatPane|TopBar|markdown-vendor)-/.test(indexJsSrc), false);

    await withStaticServer(consoleDistDir, async (baseUrl) => {
      const rootRes = await rawRequest(`${baseUrl}/`, { headers: { 'Accept-Encoding': 'gzip, br' } });
      assert.equal(rootRes.status, 200);
      assert.equal(rootRes.headers['content-encoding'], 'br');
      assert.equal(rootRes.headers['cache-control'], 'no-cache');
      const servedIndexHtml = zlib.brotliDecompressSync(rootRes.body).toString('utf8');
      assert.equal(
        servedIndexHtml,
        indexHtml.replace('<!-- leaf:boot-auth -->', '<script>window.__LEAF_BOOT_AUTH__={"mode":"local"};</script><!-- leaf:boot-auth -->'),
      );

      const jsRes = await rawRequest(`${baseUrl}/assets/${indexJs}`, { headers: { 'Accept-Encoding': 'gzip, br' } });
      assert.equal(jsRes.status, 200);
      assert.equal(jsRes.headers['content-encoding'], 'br');
      assert.equal(jsRes.headers['cache-control'], 'public, max-age=31536000, immutable');
      assert.equal(jsRes.body.byteLength, entryBrotliBytes);
      assert.equal(zlib.brotliDecompressSync(jsRes.body).toString('utf8'), indexJsSrc);
    });
  });
});

describe('Gateway HTTP compression, slim issue detail delivery & cache invalidation', () => {
  it('compresses GET /api/issues/:id with br/gzip + ETag/304, deduplicates reply payload text, and supports replies=none|summary|repliesLimit', async () => {
    const { dir: tmpDir, dbPath, tracesDir } = makeTmpEnv('leaf-remote-perf-');
    const workRoot = path.join(tmpDir, 'work');
    fs.mkdirSync(path.join(workRoot, 'deliver'), { recursive: true });

    const htmlReport = `<!doctype html><html><head><title>Update Protection Ready</title></head><body><h1>Protection Verified</h1>${'<section><p>Remote tunnel compression test payload block with structured diagnostics.</p></section>'.repeat(80)}</body></html>`;
    const mdReport = `# Detailed Audit\n\n${'- Verification row item for markdown deliverable compression test.\n'.repeat(120)}`;
    const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2048, 0xcd)]);
    fs.writeFileSync(path.join(workRoot, 'deliver', 'update-protection-ready-2026-12-13.html'), htmlReport, 'utf8');
    fs.writeFileSync(path.join(workRoot, 'deliver', 'audit.md'), mdReport, 'utf8');
    fs.writeFileSync(path.join(workRoot, 'deliver', 'shot.png'), pngBytes);

    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.raw.prepare(`INSERT INTO actors (id, name, kind, status, updated_at) VALUES ('agent1', 'Master', 'root', 'idle', ?)`).run(now);
    kdb.raw
      .prepare(`INSERT INTO issues (id, num, title, body, status, priority, owner_exposed_at, created_at, updated_at, meta) VALUES ('I3564', 3564, '升级保护就绪', ?, 'doing', 1, 1, ?, ?, '{}')`)
      .run(`## 升级保护验证\n\n![[deliver/update-protection-ready-2026-12-13.html]]\n\n${'核心验收条目说明。'.repeat(60)}`, now - 10_000, now);

    const insertInbox = kdb.raw.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
       VALUES ('user', ?, 'issue_say', 'I3564', ?, 'now', ?, ?, ?)`,
    );
    for (let i = 1; i <= 30; i += 1) {
      const comment = `Audit round #${i}: verified gateway compression, artifact viewer single-GET flow, and issue detail freshness. `.repeat(24);
      const ts = now - 5_000 + i * 10;
      insertInbox.run(`worker-${i % 3}`, JSON.stringify({ issueId: 'I3564', text: comment, round: i }), ts, ts, ts);
    }
    kdb.close();

    const slowLogs: Array<Record<string, unknown>> = [];
    const stack = await startGatewayStack({
      dir: tmpDir,
      gatewayOptions: {
        workFileRoots: [workRoot],
        requireAuth: false,
        slowRequestThresholdMs: 0,
        slowLog: (entry) => slowLogs.push(entry),
      },
    });

    try {
      const baseUrl = stack.baseUrl;
      const brRes = await rawRequest(`${baseUrl}/api/issues/I3564`, { headers: { 'Accept-Encoding': 'gzip, deflate, br' } });
      assert.equal(brRes.status, 200);
      assert.equal(brRes.headers['content-encoding'], 'br');
      assert.equal(brRes.headers.vary, 'Accept-Encoding');
      assert.ok(brRes.headers.etag);
      const brJsonRaw = zlib.brotliDecompressSync(brRes.body).toString('utf8');
      const detail = JSON.parse(brJsonRaw) as { id: string; repliesTotal: number; replies: Array<{ text: string; payload?: Record<string, unknown> }> };
      assert.equal(detail.id, 'I3564');
      assert.equal(detail.replies.length, 30);
      assert.equal(detail.repliesTotal, 30);
      assert.ok(detail.replies[0]!.text.includes('Audit round #1'));
      assert.equal(detail.replies[0]!.payload?.text, undefined);
      assert.equal(detail.replies[0]!.payload?.round, 1);
      assert.ok(brRes.body.byteLength < Buffer.byteLength(brJsonRaw) / 5);

      const slowEntry = slowLogs.find((e) => e.route === '/api/issues/:id');
      assert.ok(slowEntry);
      assert.equal(slowEntry.compressed, 'br');

      const notMod = await rawRequest(`${baseUrl}/api/issues/I3564`, { headers: { 'Accept-Encoding': 'br', 'If-None-Match': String(brRes.headers.etag) } });
      assert.equal(notMod.status, 304);
      assert.equal(notMod.body.byteLength, 0);

      const gzRes = await rawRequest(`${baseUrl}/api/issues/I3564`, { headers: { 'Accept-Encoding': 'br;q=0, gzip' } });
      assert.equal(gzRes.status, 200);
      assert.equal(gzRes.headers['content-encoding'], 'gzip');
      assert.equal((JSON.parse(zlib.gunzipSync(gzRes.body).toString('utf8')) as { replies: unknown[] }).replies.length, 30);

      const limited = JSON.parse((await rawRequest(`${baseUrl}/api/issues/I3564?repliesLimit=5`, { headers: { 'Accept-Encoding': 'identity' } })).body.toString('utf8')) as { replies: Array<{ text: string }>; repliesTotal: number; repliesTruncated?: boolean };
      assert.equal(limited.replies.length, 5);
      assert.equal(limited.repliesTotal, 30);
      assert.equal(limited.repliesTruncated, true);
      assert.ok(limited.replies[4]!.text.includes('Audit round #30'));

      const summaryRes = await rawRequest(`${baseUrl}/api/issues/I3564?replies=summary`, { headers: { 'Accept-Encoding': 'identity' } });
      const summary = JSON.parse(summaryRes.body.toString('utf8')) as { replies: Array<{ id: string; text?: string }>; repliesTotal: number; repliesTruncated?: boolean };
      assert.equal(summary.replies.length, 30);
      assert.equal(summary.replies[0]!.text, undefined);
      assert.equal(summary.repliesTotal, 30);
      assert.equal(summary.repliesTruncated, true);
      assert.ok(summaryRes.body.byteLength < Buffer.byteLength(brJsonRaw) / 3);

      const noneBody = JSON.parse((await rawRequest(`${baseUrl}/api/issues/I3564?replies=none`, { headers: { 'Accept-Encoding': 'identity' } })).body.toString('utf8')) as { replies: unknown[]; repliesTotal: number; repliesTruncated?: boolean };
      assert.equal(noneBody.replies.length, 0);
      assert.equal(noneBody.repliesTotal, 30);
      assert.equal(noneBody.repliesTruncated, true);

      const htmlPath = path.join(workRoot, 'deliver', 'update-protection-ready-2026-12-13.html');
      const mdPath = path.join(workRoot, 'deliver', 'audit.md');
      const pngPath = path.join(workRoot, 'deliver', 'shot.png');
      const encodedHtml = encodeURIComponent(htmlPath);
      const pageBr = await rawRequest(`${baseUrl}/api/deliverables/${encodedHtml}/1/page`, { headers: { 'Accept-Encoding': 'gzip, br' } });
      assert.equal(pageBr.status, 200);
      assert.equal(pageBr.headers['content-encoding'], 'br');
      assert.equal(pageBr.headers.vary, 'Accept-Encoding');
      assert.equal(pageBr.headers['cache-control'], 'private, no-cache');
      assert.match(String(pageBr.headers.etag ?? ''), /^W\/"sha256-[0-9a-f]{64}"$/);
      assert.equal(pageBr.headers['x-content-type-options'], 'nosniff');
      assert.match(String(pageBr.headers['content-security-policy'] ?? ''), /sandbox allow-scripts/);
      const pageDecompressed = zlib.brotliDecompressSync(pageBr.body).toString('utf8');
      assert.ok(pageDecompressed.includes('<h1>Protection Verified</h1>'));
      assert.ok(pageBr.body.byteLength < Buffer.byteLength(pageDecompressed) / 4);

      const pageHead = await rawRequest(`${baseUrl}/api/deliverables/${encodedHtml}/1/page`, { method: 'HEAD', headers: { 'Accept-Encoding': 'br' } });
      assert.equal(pageHead.status, 200);
      assert.equal(pageHead.headers['content-encoding'], 'br');
      assert.equal(pageHead.headers['content-length'], String(pageBr.body.byteLength));
      assert.equal(pageHead.body.byteLength, 0);

      const mdRaw = await rawRequest(`${baseUrl}/api/deliverables/${encodeURIComponent(mdPath)}/1/raw`, { headers: { 'Accept-Encoding': 'gzip, br' } });
      assert.equal(mdRaw.status, 200);
      assert.equal(mdRaw.headers['content-encoding'], 'br');
      assert.equal(zlib.brotliDecompressSync(mdRaw.body).toString('utf8'), mdReport);

      const pngRaw = await rawRequest(`${baseUrl}/api/deliverables/${encodeURIComponent(pngPath)}/1/raw`, { headers: { 'Accept-Encoding': 'gzip, br' } });
      assert.equal(pngRaw.status, 200);
      assert.equal(pngRaw.headers['content-encoding'], undefined);
      assert.deepEqual(pngRaw.body, pngBytes);

      const workFileRes = await rawRequest(`${baseUrl}/api/work-file?path=${encodeURIComponent(mdPath)}`, { headers: { 'Accept-Encoding': 'gzip, br' } });
      assert.equal(workFileRes.status, 200);
      assert.equal(workFileRes.headers['content-encoding'], 'br');
      assert.equal((JSON.parse(zlib.brotliDecompressSync(workFileRes.body).toString('utf8')) as { text: string }).text, mdReport);

      const issueRes = await rawRequest(`${baseUrl}/api/issues/I3564`, { headers: { 'Accept-Encoding': 'gzip' } });
      assert.equal(issueRes.status, 200);
      assert.equal(issueRes.headers['content-encoding'], 'gzip');
      assert.equal((JSON.parse(zlib.gunzipSync(issueRes.body).toString('utf8')) as { replies: unknown[] }).replies.length, 30);
    } finally {
      await stack.cleanup();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('never serves stale 250ms-coalesced issue detail under write churn, invalidates issues cache on page/reply and /api/say, reflects on-disk overwrites immediately, and preserves distinct reply payload fields', async () => {
    const { dir: tmpDir, dbPath, tracesDir } = makeTmpEnv('leaf-remote-churn-');
    const workRoot = path.join(tmpDir, 'work');
    fs.mkdirSync(path.join(workRoot, 'deliver'), { recursive: true });

    const htmlFile = path.join(workRoot, 'deliver', 'live.html');
    fs.writeFileSync(htmlFile, '<!doctype html><html><body>v1</body></html>', 'utf8');

    const stack = await startGatewayStack({
      dir: tmpDir,
      seed: (kdb) => {
        const now = Date.now();
        kdb.raw.prepare(`INSERT INTO actors (id, name, kind, status, updated_at) VALUES ('agent1', 'Master', 'root', 'idle', ?)`).run(now);
        kdb.raw.prepare(`INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, meta) VALUES ('I3569', 3569, 'T1 Title', ?, 'doing', 1, 'agent1', ?, ?, '{}')`).run(`![[${htmlFile}]]`, now - 5_000, now - 1_000);
        kdb.raw.prepare(`INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source) VALUES ('issue', 'I3569', 0, ?, 'live.html', 'html', 'embed', 'body:I3569', 'agent1', ?, 0, 'T1 Title', ?, 0)`).run(htmlFile, now - 1_000, now - 1_000);
        kdb.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at) VALUES ('user', 'worker-1', 'issue_say', 'I3569', ?, 'now', ?, ?, ?)`).run(
          JSON.stringify({ text: 'Primary text', body: 'Distinct body metadata', message: 'Distinct message note', extra: 42 }),
          now, now, now,
        );
      },
      gatewayOptions: {
        workFileRoots: [workRoot],
        requireAuth: false,
      },
    });
    const kdb = stack.db;

    try {
      const baseUrl = stack.baseUrl;
      const initRes = await rawRequest(`${baseUrl}/api/issues/I3569`, { headers: { 'Accept-Encoding': 'identity' } });
      assert.equal(initRes.status, 200);
      const initJson = JSON.parse(initRes.body.toString('utf8')) as {
        title: string;
        files?: Array<{ hash?: string; size?: number }>;
        replies: Array<{ text: string; payload?: Record<string, unknown> }>;
      };
      assert.equal(initJson.replies.length, 1);
      assert.equal(initJson.replies[0]!.text, 'Primary text');
      assert.equal(initJson.replies[0]!.payload?.text, undefined);
      assert.equal(initJson.replies[0]!.payload?.body, 'Distinct body metadata');
      assert.equal(initJson.replies[0]!.payload?.message, 'Distinct message note');
      assert.equal(initJson.replies[0]!.payload?.extra, 42);
      const hashV1 = initJson.files?.[0]?.hash;
      assert.ok(hashV1);

      for (let i = 0; i < 7; i += 1) {
        kdb.raw.prepare(`UPDATE issues SET title = ?, updated_at = ? WHERE id = 'I3569'`).run(`Churn-${i}`, Date.now() + i);
        for (let r = 0; r < 5; r += 1) {
          assert.equal((await rawRequest(`${baseUrl}/api/issues/I3569`, { headers: { 'Accept-Encoding': 'identity' } })).status, 200);
        }
      }
      fs.writeFileSync(htmlFile, '<!doctype html><html><body>v2-updated-content-longer</body></html>', 'utf8');
      kdb.raw.prepare(`UPDATE issues SET title = 'Fresh-T2-Title', updated_at = ? WHERE id = 'I3569'`).run(Date.now() + 100);
      const t2Json = JSON.parse((await rawRequest(`${baseUrl}/api/issues/I3569`, { headers: { 'Accept-Encoding': 'identity' } })).body.toString('utf8')) as {
        title: string;
        files?: Array<{ hash?: string; size?: number }>;
      };
      assert.equal(t2Json.title, 'Fresh-T2-Title');
      assert.notEqual(t2Json.files?.[0]?.hash, hashV1);

      const pageReplyRes = await rawRequest(`${baseUrl}/api/deliverables/${encodeURIComponent(htmlFile)}/1/page/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Reply from HTML page' }),
      });
      assert.equal(pageReplyRes.status, 200);
      const afterPageReplyJson = JSON.parse((await rawRequest(`${baseUrl}/api/issues/I3569`, { headers: { 'Accept-Encoding': 'identity' } })).body.toString('utf8')) as { replies: Array<{ text: string }> };
      assert.ok(afterPageReplyJson.replies.some((r) => r.text === 'Reply from HTML page'));

      const sayRes = await rawRequest(`${baseUrl}/api/say`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Reply via /api/say', about: 'I3569', to: 'agent1' }),
      });
      assert.equal(sayRes.status, 200);
      const afterSayJson = JSON.parse((await rawRequest(`${baseUrl}/api/issues/I3569`, { headers: { 'Accept-Encoding': 'identity' } })).body.toString('utf8')) as { replies: Array<{ text: string }> };
      assert.ok(afterSayJson.replies.some((r) => r.text === 'Reply via /api/say'));
    } finally {
      await stack.cleanup();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('GET /api/issues slim list projection, 512 KiB response-cache hit, and shared projection parity', () => {
  it('keeps GET /api/issues?limit=250 over 250 x ~4 KiB issues well under 512 KiB, omits body by default, preserves preview/summary/card/meta, and hits response-cache + 304', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-issues-list-cache-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;

    kdb.inTransaction(() => {
      kdb.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at) VALUES ('agent1', 'root', 'Root', NULL, NULL, 'idle', 'm1', '/tmp', 1000, 0, ?)`).run(now);
      const stmt = kdb.raw.prepare(`INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta) VALUES (?, ?, ?, ?, 'todo', 2, 'agent1', NULL, ?, ?, ?)`);
      for (let i = 1; i <= 250; i += 1) {
        const id = `I${i}`;
        const body = i === 250 ? '   \n\t\u3000  ' : make4KiBBody(i);
        stmt.run(id, i, `Large Issue ${i}`, body, now + i, now + i, JSON.stringify({ stage: i % 2 === 0 ? 'doing' : 'todo', updatedBy: 'agent1', versions: 2, mark: i === 1 ? 'pinned' : undefined }));
      }
    });

    const store = new GatewayRoStore({ dbPath, tracesDir });
    let listIssuesCalls = 0;
    const origListIssues = store.listIssues.bind(store);
    store.listIssues = ((filter) => {
      listIssuesCalls += 1;
      return origListIssues(filter);
    }) as typeof store.listIssues;

    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: false,
      store,
      tracesDir,
      settingsPath: path.join(dir, 'settings.json'),
      socketPath: path.join(dir, 'kernel.sock'),
      outbound: { log: () => {} },
    });

    try {
      const listUrl = `${(await gw.start()).url}/api/issues?state=open&limit=250`;
      assert.equal(getResponseCacheEntryCount(store), 0);

      const first = await rawGet(listUrl);
      assert.equal(first.status, 200);
      assert.equal(listIssuesCalls, 1);
      assert.ok(first.body.byteLength < MAX_CACHED_RESPONSE_BYTES);
      assert.ok(first.body.byteLength < 380 * 1024);
      assert.equal(getResponseCacheEntryCount(store), 1);
      const etag = first.headers.etag;
      assert.ok(typeof etag === 'string' && etag.length > 0);

      const parsed = JSON.parse(first.body.toString('utf8')) as { total: number; counts: { open: number; closed: number }; issues: Array<Record<string, unknown>> };
      assert.equal(parsed.total, 250);
      assert.equal(parsed.counts.open, 250);
      assert.equal(parsed.issues.length, 250);

      for (const item of parsed.issues) {
        assert.equal(Object.hasOwn(item, 'body'), false);
        for (const retiredField of [
          'handle', 'no', 'note', 'versions', 'notes', 'sources', 'dependsOn', 'unlocks',
          'ready', 'changes', 'progress', 'summary', 'card', 'preview', 'updatedBy', 'stateAt',
        ]) {
          assert.equal(Object.hasOwn(item, retiredField), false, `retired field must be absent: ${retiredField}`);
        }
      }

      const item1 = parsed.issues.find((i) => i.id === 'I1')!;
      assert.equal(item1.mark, 'pinned');
      assert.equal(Object.hasOwn(item1, 'versions'), false);
      assert.equal(item1.stage, 'todo');
      assert.deepEqual(item1.meta, { stage: 'todo', updatedBy: 'agent1', versions: 2, mark: 'pinned' });

      const item250 = parsed.issues.find((i) => i.id === 'I250')!;
      assert.equal(Object.hasOwn(item250, 'preview'), false);
      assert.equal(Object.hasOwn(item250, 'summary'), false);
      assert.equal(Object.hasOwn(item250, 'card'), false);

      const repeat = await rawGet(listUrl);
      assert.equal(repeat.status, 200);
      assert.equal(repeat.headers.etag, etag);
      assert.equal(repeat.body.byteLength, first.body.byteLength);
      assert.equal(listIssuesCalls, 1);

      const notMod = await rawGet(listUrl, { 'If-None-Match': etag });
      assert.equal(notMod.status, 304);
      assert.equal(notMod.body.byteLength, 0);
      assert.equal(notMod.headers.etag, etag);
      assert.equal(listIssuesCalls, 1);
    } finally {
      await gw.close();
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns full body on GET /api/issues?includeBody=1 (and ?includeBody=true) and always returns full body on GET /api/issues/:id', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-issues-include-body-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_100_000;
    const body1 = make4KiBBody(1);
    const body2 = make4KiBBody(2);

    kdb.inTransaction(() => {
      kdb.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at) VALUES ('agent1', 'root', 'Root', NULL, NULL, 'idle', 'm1', '/tmp', 1000, 0, ?)`).run(now);
      const stmt = kdb.raw.prepare(`INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta) VALUES (?, ?, ?, ?, 'doing', 1, 'agent1', NULL, ?, ?, '{}')`);
      stmt.run('I1', 1, 'Issue One', body1, now + 1, now + 1);
      stmt.run('I2', 2, 'Issue Two', body2, now + 2, now + 2);
    });

    const store = new GatewayRoStore({ dbPath, tracesDir });
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: false,
      store,
      tracesDir,
      settingsPath: path.join(dir, 'settings.json'),
      socketPath: path.join(dir, 'kernel.sock'),
      outbound: { log: () => {} },
    });

    try {
      const addr = await gw.start();
      const slimRes = await rawGet(`${addr.url}/api/issues?state=open&limit=10`);
      assert.equal(slimRes.status, 200);
      const slimI1 = (JSON.parse(slimRes.body.toString('utf8')) as { issues: Array<Record<string, unknown>> }).issues.find((i) => i.id === 'I1')!;
      assert.equal(Object.hasOwn(slimI1, 'body'), false);
      assert.equal(Object.hasOwn(slimI1, 'preview'), false);

      const fullRes1 = await rawGet(`${addr.url}/api/issues?state=open&limit=10&includeBody=1`);
      assert.equal(fullRes1.status, 200);
      assert.notEqual(fullRes1.headers.etag, slimRes.headers.etag);
      const fullJson1 = JSON.parse(fullRes1.body.toString('utf8')) as { issues: Array<Record<string, unknown>> };
      assert.equal(fullJson1.issues.find((i) => i.id === 'I1')!.body, body1);
      assert.equal(fullJson1.issues.find((i) => i.id === 'I2')!.body, body2);
      assert.equal(Object.hasOwn(fullJson1.issues.find((i) => i.id === 'I1')!, 'preview'), false);

      const fullResTrue = await rawGet(`${addr.url}/api/issues?state=open&limit=10&includeBody=true`);
      assert.equal(fullResTrue.status, 200);
      assert.equal((JSON.parse(fullResTrue.body.toString('utf8')) as { issues: Array<Record<string, unknown>> }).issues.find((i) => i.id === 'I1')?.body, body1);

      const slimAgain = await rawGet(`${addr.url}/api/issues?state=open&limit=10`);
      assert.equal(slimAgain.status, 200);
      assert.equal(Object.hasOwn((JSON.parse(slimAgain.body.toString('utf8')) as { issues: Array<Record<string, unknown>> }).issues.find((i) => i.id === 'I1')!, 'body'), false);

      const detailJson = JSON.parse((await rawGet(`${addr.url}/api/issues/I1`)).body.toString('utf8')) as { body: string; issue: { body: string } };
      assert.equal(detailJson.body, body1);
      assert.equal(detailJson.issue.body, body1);
    } finally {
      await gw.close();
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

});

describe('Issue detail two-tier cache, stat-fingerprinted deliverable LRU, and weak ETag/304', () => {
  it('stat-fingerprinted deliverable LRU caches settled meta & HTML, guards racy same-tick overwrites, and bounds bytes/variants', async () => {
    assert.equal(MAX_DELIVERABLE_STAT_CACHE, 256);
    assert.equal(MAX_HTML_PAGE_CACHE_TOTAL_BYTES, 32 * 1024 * 1024);
    assert.equal(MAX_HTML_VARIANTS_PER_FILE, 4);

    const tmpDir = makeTmpDir('leaf-deliverable-lru-');
    try {
      const htmlPath = path.join(tmpDir, 'report.html');
      const v1Html = `<!doctype html><html><head><title>Report V1</title></head><body><h1>V1</h1><p>${'x'.repeat(20_000)}</p></body></html>`;
      fs.writeFileSync(htmlPath, v1Html, 'utf8');
      await waitForStatSettle();
      const opts = { roots: [tmpDir] };

      const readSpy = mock.method(fs, 'readFileSync');
      try {
        const meta1 = inspectDeliverableMeta(htmlPath, 'html', opts);
        assert.ok(meta1);
        assert.equal(meta1.size, Buffer.byteLength(v1Html));
        assert.equal(meta1.hash, crypto.createHash('sha256').update(v1Html).digest('hex'));
        assert.equal(meta1.liveHash, meta1.hash);
        assert.equal(meta1.mime, 'text/html; charset=utf-8');
        assert.equal(meta1.title, 'Report V1');
        const readsAfterCold = readSpy.mock.callCount();
        assert.equal(readsAfterCold, 1);

        assert.deepEqual(inspectDeliverableMeta(htmlPath, 'html', opts), meta1);
        assert.equal(readSpy.mock.callCount(), readsAfterCold);

        const rapidPath = path.join(tmpDir, 'rapid-same-size.html');
        for (let i = 0; i < 20; i += 1) {
          const tag = String(i).padStart(4, '0');
          const content = `<!doctype html><html><head><title>Tick ${tag}</title></head><body>Payload-${tag}</body></html>`;
          fs.writeFileSync(rapidPath, content, 'utf8');
          const m = inspectDeliverableMeta(rapidPath, 'html', opts);
          assert.ok(m);
          assert.equal(m.title, `Tick ${tag}`);
          assert.equal(m.hash, crypto.createHash('sha256').update(content).digest('hex'));

          const p = readDeliverableHtmlPage(rapidPath, 1, 'secret-A', opts);
          assert.equal(p.ok, true);
          if (!p.ok) return;
          assert.ok(p.html.includes(`Payload-${tag}`));
          assert.equal(p.etag, `W/"sha256-${crypto.createHash('sha256').update(p.buffer).digest('hex')}"`);
        }

        const v2Html = `<!doctype html><html><head><title>Report V2</title></head><body><h1>V2 Updated</h1></body></html>`;
        fs.writeFileSync(htmlPath, v2Html, 'utf8');
        await waitForStatSettle();
        const metaV2 = inspectDeliverableMeta(htmlPath, 'html', opts);
        assert.ok(metaV2);
        assert.equal(metaV2.title, 'Report V2');

        const v3Html = `<!doctype html><html><head><title>Report V3</title></head><body><h1>V3 Updated</h1></body></html>`;
        assert.equal(Buffer.byteLength(v3Html), Buffer.byteLength(v2Html));
        const prevStat = fs.statSync(htmlPath);
        const tmpSwap = path.join(tmpDir, 'report.swap.html');
        fs.writeFileSync(tmpSwap, v3Html, 'utf8');
        fs.utimesSync(tmpSwap, prevStat.atime, prevStat.mtime);
        fs.renameSync(tmpSwap, htmlPath);
        const metaV3 = inspectDeliverableMeta(htmlPath, 'html', opts);
        assert.ok(metaV3);
        assert.equal(metaV3.title, 'Report V3');
        assert.notEqual(metaV3.hash, metaV2.hash);

        await waitForStatSettle();

        const page1 = readDeliverableHtmlPage(htmlPath, 1, 'secret-A', opts);
        assert.equal(page1.ok, true);
        if (!page1.ok) return;
        assert.match(page1.etag, /^W\/"sha256-[0-9a-f]{64}"$/);
        assert.equal(page1.etag, `W/"sha256-${crypto.createHash('sha256').update(page1.buffer).digest('hex')}"`);

        const page1Warm = readDeliverableHtmlPage(htmlPath, 1, 'secret-A', opts);
        assert.equal(page1Warm.ok, true);
        if (!page1Warm.ok) return;
        assert.equal(page1Warm.etag, page1.etag);
        assert.equal(page1Warm.html, page1.html);

        const pageSecretB = readDeliverableHtmlPage(htmlPath, 1, 'secret-B', opts);
        assert.equal(pageSecretB.ok, true);
        if (!pageSecretB.ok) return;
        assert.notEqual(pageSecretB.etag, page1.etag);

        for (let v = 1; v <= 10; v += 1) {
          assert.equal(readDeliverableHtmlPage(htmlPath, v, 'secret-A', opts).ok, true);
        }
        assert.ok(getDeliverableHtmlPageCacheStats(htmlPath).variantsForPath <= MAX_HTML_VARIANTS_PER_FILE);

        fs.unlinkSync(htmlPath);
        assert.equal(inspectDeliverableMeta(htmlPath, 'html', opts), null);
        const pageDeleted = readDeliverableHtmlPage(htmlPath, 1, 'secret-A', opts);
        assert.equal(pageDeleted.ok, false);
        if (!pageDeleted.ok) assert.equal(pageDeleted.status, 404);

        const bigHtmlFiles: string[] = [];
        const chunk35m = `<!doctype html><html><head><title>Big</title></head><body>${'Z'.repeat(3_500_000)}</body></html>`;
        for (let i = 0; i < 12; i += 1) {
          const p = path.join(tmpDir, `big-${i}.html`);
          fs.writeFileSync(p, chunk35m.replace('<title>Big</title>', `<title>Big${i}</title>`), 'utf8');
          bigHtmlFiles.push(p);
        }
        const hugeHtmlPath = path.join(tmpDir, 'huge-4.5m.html');
        fs.writeFileSync(hugeHtmlPath, `<!doctype html><html><head><title>Huge</title></head><body>${'H'.repeat(4_600_000)}</body></html>`, 'utf8');
        await waitForStatSettle();

        for (const p of bigHtmlFiles) {
          assert.equal(readDeliverableHtmlPage(p, 1, 'secret-A', opts).ok, true);
          assert.ok(getDeliverableHtmlPageCacheStats().totalBytes <= MAX_HTML_PAGE_CACHE_TOTAL_BYTES);
        }

        const bytesBeforeHuge = getDeliverableHtmlPageCacheStats().totalBytes;
        const hugeRes = readDeliverableHtmlPage(hugeHtmlPath, 1, 'secret-A', opts);
        assert.equal(hugeRes.ok, true);
        if (!hugeRes.ok) return;
        assert.equal(getDeliverableHtmlPageCacheStats().totalBytes, bytesBeforeHuge);
        const hugeProbed = probeDeliverableHtmlPageEtag(hugeHtmlPath, 1, 'secret-A', opts);
        assert.ok(hugeProbed);
        assert.equal(hugeProbed.etag, hugeRes.etag);

        const files: string[] = [];
        for (let i = 0; i < MAX_DELIVERABLE_STAT_CACHE + 5; i += 1) {
          const p = path.join(tmpDir, `f-${i}.md`);
          fs.writeFileSync(p, `# Doc ${i}\nbody`, 'utf8');
          files.push(p);
        }
        await waitForStatSettle();
        for (const p of files) inspectDeliverableMeta(p, 'md', opts);
        const beforeEvictedRead = readSpy.mock.callCount();
        inspectDeliverableMeta(files[files.length - 1]!, 'md', opts);
        assert.equal(readSpy.mock.callCount(), beforeEvictedRead);
        inspectDeliverableMeta(files[0]!, 'md', opts);
        assert.equal(readSpy.mock.callCount(), beforeEvictedRead + 1);
      } finally {
        readSpy.mock.restore();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('IssuesStore.detailCache stays hot across unrelated dv bumps, isolates deep mutations, and guarantees 100% RYOW parity including in-place edits', async () => {
    const { dir: tmpDir, dbPath, tracesDir } = makeTmpEnv('leaf-detail-cache-');
    const workRoot = path.join(tmpDir, 'work');
    fs.mkdirSync(workRoot, { recursive: true });

    const htmlPath = path.join(workRoot, 'deliverable-150k.html');
    const html150k = `<!doctype html><html><head><title>Big Report</title></head><body>${'<section>content block</section>\n'.repeat(4_800)}</body></html>`;
    fs.writeFileSync(htmlPath, html150k, 'utf8');
    await waitForStatSettle();

    const writer = openKernelDb(dbPath);
    const ro = new GatewayRoStore({ dbPath, tracesDir });

    try {
      const now = Date.now() - 60_000;
      writer.inTransaction(() => {
        const insActor = writer.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'gemini-4-neon', '.', -1, 0, ?)`);
        insActor.run('root', 'root', 'root', null, null, 'idle', now);
        insActor.run('proj1', 'worker', 'Project 1', 'root', null, 'idle', now);
        insActor.run('agent1', 'worker', 'Worker 1', 'proj1', 'proj1', 'idle', now);
        insActor.run('agent2', 'worker', 'Worker 2', 'proj1', 'proj1', 'running', now);

        const insIssue = writer.raw.prepare(`INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        insIssue.run('I100', 100, 'Blocker issue', 'blocks target', 'todo', 1, 'agent1', null, now, now, '{}');
        insIssue.run('I200', 200, 'Target issue', `See artifact ![[${htmlPath}]]`, 'doing', 1, 'agent1', null, now, now, JSON.stringify({ stage: 'doing', customTag: 'orig' }));
        insIssue.run('I300', 300, 'Unrelated issue', 'background task', 'doing', 2, 'agent2', null, now, now, '{}');
        writer.raw.prepare(`INSERT INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES (?, ?, ?)`).run('I200', 'I100', now);
        writer.appendSyncAction('issue', 'I200', 'upsert', { title: 'Target issue', status: 'doing' }, now);
      });

      const detailOpts = { workFileRoots: [workRoot] };
      const coldTimings: Record<string, number> = {};
      const d0 = ro.getIssueDetail('I200', { ...detailOpts, timings: coldTimings });
      assert.ok(d0);
      assert.equal(coldTimings.cacheHit, undefined);
      assert.equal(d0.ready, false);
      assert.deepEqual(d0.blockedBy, ['I100']);
      assert.deepEqual(d0.children, []);

      d0.title = 'MUTATED_BY_CALLER';
      d0.meta.customTag = 'POISONED';
      d0.blockedBy.push('FAKE_DEP');
      ((d0.bodies as Array<{ text: string }>)[0]!).text = 'POISONED_BODY';
      ((d0.history as Array<{ title?: string }>)[0]!).title = 'POISONED_HIST';
      ((d0.artifactTabs as Array<{ label: string }>)[0]!).label = 'POISONED_TAB';
      ((d0.files as Array<{ hash: string; live: { hash: string } }>)[0]!).live.hash = 'POISONED_LIVE';

      const t1Timings: Record<string, number> = {};
      const d1 = ro.getIssueDetail('I200', { ...detailOpts, timings: t1Timings })!;
      assert.equal(t1Timings.cacheHit, 1);
      assert.equal(d1.title, 'Target issue');
      assert.equal(d1.meta.customTag, 'orig');
      assert.deepEqual(d1.blockedBy, ['I100']);
      assert.ok(((d1.bodies as Array<{ text: string }>)[0]!).text.includes('deliverable-150k.html'));
      assert.equal(((d1.history as Array<{ title?: string }>)[0]!).title, 'Target issue');
      assert.equal(((d1.artifactTabs as Array<{ label: string }>)[0]!).label, 'deliverable-150k.html');
      assert.equal(((d1.files as Array<{ live: { hash: string } }>)[0]!).live.hash, crypto.createHash('sha256').update(html150k).digest('hex'));

      const readSpy = mock.method(fs, 'readFileSync');
      try {
        for (let i = 1; i <= 20; i += 1) {
          writer.inTransaction(() => {
            writer.raw.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta) VALUES (?, 'agent2', 'assistant', 'message', ?, 100, 1, ?, '{}')`).run(`bg_msg_${i}`, `Worker 2 turn ${i}`, now + i * 10);
            writer.raw.prepare(`UPDATE actors SET updated_at = ? WHERE id = 'agent2'`).run(now + i * 10);
            writer.appendSyncAction('message', `bg_msg_${i}`, 'upsert', { step: i }, now + i * 10);
          });
          const tier2Timings: Record<string, number> = {};
          assert.ok(ro.getIssueDetail('I200', { ...detailOpts, timings: tier2Timings }));
          assert.equal(tier2Timings.cacheHit, 1);
        }
        assert.equal(readSpy.mock.callCount(), 0);
      } finally {
        readSpy.mock.restore();
      }

      writer.raw.prepare(`UPDATE issues SET status = 'done', updated_at = ? WHERE id = 'I100'`).run(now + 1000);
      assert.equal(ro.getIssueDetail('I200', detailOpts)?.ready, true);

      writer.raw.prepare(`INSERT INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES ('I300', 'I200', ?)`).run(now + 1100);
      const afterBlocksAdd = ro.getIssueDetail('I200', detailOpts)!;
      assert.deepEqual(afterBlocksAdd.blocks, ['I300']);
      assert.equal(afterBlocksAdd.unlocks, 1);

      writer.raw.prepare(`INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta) VALUES ('I201', 201, 'Child task', '', 'todo', 1, 'agent1', 'I200', ?, ?, '{}')`).run(now + 1200, now + 1200);
      assert.deepEqual(ro.getIssueDetail('I200', detailOpts)?.children, ['I201']);

      const deliveredAt = now + 2000;
      writer.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at) VALUES ('agent1', 'user', 'issue_say', 'I200', ?, 'now', ?, NULL, ?)`).run(JSON.stringify({ text: 'Please check this' }), deliveredAt, deliveredAt);
      const afterReply = ro.getIssueDetail('I200', detailOpts) as { replies: Array<{ text?: string }>; latestReceipt?: { wokenAt?: number } | null };
      assert.equal(afterReply.replies.length, 1);
      assert.equal(afterReply.replies[0]!.text, 'Please check this');
      assert.equal(afterReply.latestReceipt?.wokenAt, undefined);

      afterReply.replies[0]!.text = 'POISONED_REPLY';
      assert.equal((ro.getIssueDetail('I200', detailOpts) as { replies: Array<{ text?: string }> }).replies[0]!.text, 'Please check this');

      writer.raw.prepare(`UPDATE inbox SET deliver_at = ?, payload = ? WHERE ref_id = 'I200'`).run(deliveredAt + 100, JSON.stringify({ text: 'Edited reply payload in-place' }));
      assert.equal((ro.getIssueDetail('I200', detailOpts) as { replies: Array<{ text?: string }> }).replies[0]!.text, 'Edited reply payload in-place');

      const wokenTs = deliveredAt + 250;
      writer.raw.prepare(`UPDATE actors SET name = 'Worker:1,a|b', status = 'running', updated_at = ? WHERE id = 'agent1'`).run(wokenTs);
      const afterWake = ro.getIssueDetail('I200', detailOpts) as { replies: Array<{ receipt?: { wokenAt?: number } }>; latestReceipt?: { wokenAt?: number; readerName?: string } | null };
      assert.equal(afterWake.latestReceipt?.wokenAt, wokenTs);
      assert.equal(afterWake.latestReceipt?.readerName, 'Worker:1,a|b');
      assert.equal(afterWake.replies[0]?.receipt?.wokenAt, wokenTs);

      const drainedTs = deliveredAt + 500;
      writer.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE ref_id = 'I200'`).run(drainedTs);
      const afterDrain = ro.getIssueDetail('I200', detailOpts) as { latestReceipt?: { wokenAt?: number; readAt?: number } | null };
      assert.equal(afterDrain.latestReceipt?.readAt, drainedTs);
      assert.equal(afterDrain.latestReceipt?.wokenAt, deliveredAt);

      writer.raw.prepare(`UPDATE actors SET updated_at = ? WHERE id = 'agent1'`).run(drainedTs + 5000);
      const postDrainTimings: Record<string, number> = {};
      ro.getIssueDetail('I200', { ...detailOpts, timings: postDrainTimings });
      assert.equal(postDrainTimings.cacheHit, 1);

      writer.raw.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta) VALUES ('note_i200_1', 'agent1', 'assistant', 'note', 'Linked finding', 50, 0, ?, ?)`).run(now + 3000, JSON.stringify({ issue: 'I200', content: 'Detailed finding v1' }));
      const afterNote = ro.getIssueDetail('I200', detailOpts) as { notes: Array<{ text: string }> };
      assert.equal(afterNote.notes.length, 1);
      assert.equal(afterNote.notes[0]!.text, 'Detailed finding v1');

      afterNote.notes[0]!.text = 'POISONED_NOTE';
      assert.equal((ro.getIssueDetail('I200', detailOpts) as { notes: Array<{ text: string }> }).notes[0]!.text, 'Detailed finding v1');

      writer.raw.prepare(`UPDATE messages_meta SET summary = 'Updated summary', meta = ? WHERE id = 'note_i200_1'`).run(JSON.stringify({ issue: 'I200', content: 'Detailed finding v2 edited in-place' }));
      assert.equal((ro.getIssueDetail('I200', detailOpts) as { notes: Array<{ text: string }> }).notes[0]!.text, 'Detailed finding v2 edited in-place');

      writer.raw.prepare(`UPDATE issues SET created_at = ? WHERE id = 'I200'`).run(now - 999);
      assert.equal((ro.getIssueDetail('I200', detailOpts) as { createdAt: number }).createdAt, now - 999);

      writer.appendSyncAction('issue', 'I200', 'upsert', { stage: 'review', why: 'ready for review' }, now + 3500);
      assert.ok((ro.getIssueDetail('I200', detailOpts) as { history: Array<{ why?: string }> }).history.some((ev) => ev.why === 'ready for review'));

      writer.raw.prepare(`UPDATE issues SET status = 'done', updated_at = ? WHERE id = 'I200'`).run(now + 4000);
      const afterClose = ro.getIssueDetail('I200', detailOpts)!;
      assert.equal(afterClose.status, 'done');
      assert.equal(afterClose.state, 'closed');

      for (let i = 0; i < 10; i += 1) {
        const tag = String(i).padStart(4, '0');
        const nextHtml = `<!doctype html><html><head><title>Fresh ${tag}</title></head><body>Fresh-${tag}</body></html>`;
        fs.writeFileSync(htmlPath, nextHtml, 'utf8');
        const editTimings: Record<string, number> = {};
        const afterFileEdit = ro.getIssueDetail('I200', { ...detailOpts, timings: editTimings }) as { files: Array<{ hash: string; size: number }> };
        assert.equal(editTimings.cacheHit, undefined);
        assert.equal(afterFileEdit.files[0]!.size, Buffer.byteLength(nextHtml));
        assert.equal(afterFileEdit.files[0]!.hash, crypto.createHash('sha256').update(nextHtml).digest('hex'));
      }

      fs.unlinkSync(htmlPath);
      assert.equal((ro.getIssueDetail('I200', detailOpts) as { files: Array<{ hash?: string }> }).files[0]!.hash, undefined);

      writer.raw.prepare(`DELETE FROM issues WHERE id = 'I200'`).run();
      assert.equal(ro.getIssueDetail('I200', detailOpts), null);

      writer.inTransaction(() => {
        const insBulk = writer.raw.prepare(`INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta) VALUES (?, ?, ?, '', 'done', 2, 'agent2', NULL, ?, ?, '{}')`);
        for (let i = 1000; i < 1200; i += 1) insBulk.run(`I${i}`, i, `Bulk issue ${i}`, now, now);
      });

      const tier2Queries: Array<[string, string, (string | number)[]]> = [
        ['stmtRevChildren', `SELECT id, updated_at FROM issues WHERE parent_id = ? ORDER BY priority ASC, num ASC`, ['I100']],
        ['stmtRevBlockedBy', `SELECT d.blocked_by_id, i.status AS blocker_status FROM issue_deps d LEFT JOIN issues i ON i.id = d.blocked_by_id WHERE d.issue_id = ? ORDER BY d.created_at ASC`, ['I100']],
        ['stmtRevSync', `SELECT COUNT(*) AS cnt, COALESCE(MAX(seq), 0) AS max_seq FROM sync_actions WHERE entity_type = 'issue' AND entity_id = ?`, ['I100']],
        ['stmtRevInboxRows', `SELECT seq, target_actor_id, sender_id, kind, deliver_at, drained_at, created_at, payload FROM inbox WHERE ref_id IS NOT NULL AND ref_id = ? ORDER BY seq ASC`, ['I100']],
        ['stmtRevNotesIssueCount', `SELECT COUNT(*) AS cnt FROM messages_meta WHERE kind = 'note' AND json_extract(meta, '$.issue') IS NOT NULL AND json_extract(meta, '$.issue') = ?`, ['I100']],
        ['stmtRevNotesAboutCount', `SELECT COUNT(*) AS cnt FROM messages_meta WHERE kind = 'note' AND json_extract(meta, '$.about') IS NOT NULL AND json_extract(meta, '$.about') = ?`, ['I100']],
        ['stmtRevNotesRows', `SELECT id, actor_id, created_at, summary, meta FROM messages_meta WHERE kind = 'note' AND json_extract(meta, '$.issue') IS NOT NULL AND json_extract(meta, '$.issue') = ? UNION SELECT id, actor_id, created_at, summary, meta FROM messages_meta WHERE kind = 'note' AND json_extract(meta, '$.about') IS NOT NULL AND json_extract(meta, '$.about') = ? ORDER BY created_at ASC, id ASC LIMIT 100`, ['I100', 'I100']],
      ];
      for (const phase of ['pre-ANALYZE', 'post-ANALYZE']) {
        if (phase === 'post-ANALYZE') writer.raw.exec('ANALYZE');
        for (const [name, sql, params] of tier2Queries) {
          const plan = (writer.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map((r) => r.detail).join('\n');
          assert.doesNotMatch(plan, /\bSCAN\s+(?:TABLE\s+)?(?:issues|sync_actions|inbox|messages_meta)\b/i, `[${phase}] ${name}:\n${plan}`);
        }
      }
    } finally {
      ro.close();
      writer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('/api/deliverables /page, /raw, and /page/:cap/:asset emit RFC 9110 weak ETag across br/gzip/identity and 304 Not Modified with security headers', async () => {
    const { dir: tmpDir, dbPath, tracesDir } = makeTmpEnv('leaf-deliverable-etag-');
    const workRoot = path.join(tmpDir, 'work');
    const deliverDir = path.join(workRoot, 'deliver');
    fs.mkdirSync(deliverDir, { recursive: true });

    const htmlPath = path.join(deliverDir, 'dashboard.html');
    const hugeHtmlPath = path.join(deliverDir, 'large-4.5m.html');
    const assetPath = path.join(deliverDir, 'chart.js');
    const rawPath = path.join(deliverDir, 'summary.md');

    const htmlBodyV1 = `<!doctype html><html><head><title>Dash</title></head><body><h1>Dash V1</h1><script src="chart.js"></script><p>${'A'.repeat(150_000)}</p></body></html>`;
    const hugeHtmlBody = `<!doctype html><html><head><title>Large</title></head><body><p>${'L'.repeat(4_500_000)}</p></body></html>`;
    const assetBodyV1 = `window.__chart = { version: 1, payload: "${'B'.repeat(4096)}" };\n`;
    const rawBodyV1 = `# Summary V1\n${'line\n'.repeat(1000)}`;

    fs.writeFileSync(htmlPath, htmlBodyV1, 'utf8');
    fs.writeFileSync(hugeHtmlPath, hugeHtmlBody, 'utf8');
    fs.writeFileSync(assetPath, assetBodyV1, 'utf8');
    fs.writeFileSync(rawPath, rawBodyV1, 'utf8');
    await waitForStatSettle();

    const sessionSecret = 'etag-test-secret';
    const stack = await startGatewayStack({
      dir: tmpDir,
      seed: (writer) => {
        writer.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at) VALUES ('root', 'root', 'root', NULL, NULL, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`).run(Date.now());
      },
      gatewayOptions: {
        sessionSecret,
        requireAuth: false,
        workFileRoots: [workRoot],
      },
    });

    try {
      const baseUrl = stack.baseUrl;
      const encodedHtml = encodeURIComponent(htmlPath);
      const encodedHuge = encodeURIComponent(hugeHtmlPath);
      const encodedRaw = encodeURIComponent(rawPath);
      const pageBr = await rawRequest(`${baseUrl}/api/deliverables/${encodedHtml}/1/page`, { headers: { 'Accept-Encoding': 'br' } });
      const pageGzip = await rawRequest(`${baseUrl}/api/deliverables/${encodedHtml}/1/page`, { headers: { 'Accept-Encoding': 'gzip' } });
      const pageId = await rawRequest(`${baseUrl}/api/deliverables/${encodedHtml}/1/page`, { headers: { 'Accept-Encoding': 'identity' } });
      assert.equal(pageBr.status, 200);
      assert.equal(pageGzip.status, 200);
      assert.equal(pageId.status, 200);
      assert.equal(pageBr.headers['content-encoding'], 'br');
      assert.equal(pageGzip.headers['content-encoding'], 'gzip');
      assert.equal(pageId.headers['content-encoding'], undefined);
      assert.equal(pageBr.headers['cache-control'], 'private, no-cache');
      assert.equal(pageBr.headers['x-content-type-options'], 'nosniff');
      const capHrefMatch = /<base href="(\/api\/deliverables\/[^/]+\/1\/page\/[^/]+\/)">/.exec(pageId.body.toString('utf8'));
      assert.ok(capHrefMatch?.[1]);
      const capPrefix = `${baseUrl}${capHrefMatch[1]}`;
      const expectedPageCsp =
        `sandbox allow-scripts allow-downloads; default-src 'none'; base-uri ${capPrefix}; script-src 'unsafe-inline' ${capPrefix} ${baseUrl}/artifact-libs/; style-src 'unsafe-inline' ${capPrefix}; img-src ${capPrefix} data: blob:; font-src ${capPrefix} data:; media-src ${capPrefix} data: blob:; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; worker-src 'none'; frame-ancestors 'self'`;
      assert.equal(pageBr.headers['content-security-policy'], expectedPageCsp);

      const pageEtag = String(pageBr.headers.etag ?? '');
      assert.match(pageEtag, /^W\/"sha256-[0-9a-f]{64}"$/);
      assert.equal(pageGzip.headers.etag, pageEtag);
      assert.equal(pageId.headers.etag, pageEtag);

      const decompressedHtml = zlib.brotliDecompressSync(pageBr.body);
      assert.deepEqual(decompressedHtml, pageId.body);
      assert.deepEqual(zlib.gunzipSync(pageGzip.body), pageId.body);
      assert.equal(pageEtag, `W/"sha256-${crypto.createHash('sha256').update(decompressedHtml).digest('hex')}"`);

      for (const inm of [pageEtag, pageEtag.slice(2), `"sha256-other", ${pageEtag}`, '*']) {
        const res304 = await rawRequest(`${baseUrl}/api/deliverables/${encodedHtml}/1/page`, { headers: { 'If-None-Match': inm, 'Accept-Encoding': 'br' } });
        assert.equal(res304.status, 304);
        assert.equal(res304.body.byteLength, 0);
        assert.equal(res304.headers.etag, pageEtag);
        assert.equal(res304.headers['cache-control'], 'private, no-cache');
        assert.equal(res304.headers['x-content-type-options'], 'nosniff');
        assert.equal(res304.headers['content-security-policy'], expectedPageCsp);
      }
      const head304 = await rawRequest(`${baseUrl}/api/deliverables/${encodedHtml}/1/page`, { method: 'HEAD', headers: { 'If-None-Match': pageEtag } });
      assert.equal(head304.status, 304);
      assert.equal(head304.body.byteLength, 0);

      const huge200 = await rawRequest(`${baseUrl}/api/deliverables/${encodedHuge}/1/page`, { headers: { 'Accept-Encoding': 'br' } });
      assert.equal(huge200.status, 200);
      const hugeEtag = String(huge200.headers.etag ?? '');
      assert.match(hugeEtag, /^W\/"sha256-[0-9a-f]{64}"$/);
      const huge304 = await rawRequest(`${baseUrl}/api/deliverables/${encodedHuge}/1/page`, { headers: { 'If-None-Match': hugeEtag, 'Accept-Encoding': 'br' } });
      assert.equal(huge304.status, 304);
      assert.equal(huge304.body.byteLength, 0);
      assert.equal(huge304.headers.etag, hugeEtag);

      const pageV2 = await rawRequest(`${baseUrl}/api/deliverables/${encodedHtml}/2/page`, { headers: { 'If-None-Match': pageEtag } });
      assert.equal(pageV2.status, 200);
      assert.notEqual(pageV2.headers.etag, pageEtag);

      fs.writeFileSync(htmlPath, `<!doctype html><html><head><title>Dash</title></head><body><h1>Dash V2</h1></body></html>`, 'utf8');
      const pageAfterEdit = await rawRequest(`${baseUrl}/api/deliverables/${encodedHtml}/1/page`, { headers: { 'If-None-Match': pageEtag } });
      assert.equal(pageAfterEdit.status, 200);
      assert.notEqual(pageAfterEdit.headers.etag, pageEtag);
      assert.ok(pageAfterEdit.body.toString('utf8').includes('<h1>Dash V2</h1>'));

      const rawBr = await rawRequest(`${baseUrl}/api/deliverables/${encodedRaw}/1/raw`, { headers: { 'Accept-Encoding': 'br' } });
      const rawId = await rawRequest(`${baseUrl}/api/deliverables/${encodedRaw}/1/raw`, { headers: { 'Accept-Encoding': 'identity' } });
      assert.equal(rawBr.status, 200);
      assert.equal(rawId.status, 200);
      assert.equal(rawBr.headers['cache-control'], 'private, no-cache');
      assert.equal(rawBr.headers['x-content-type-options'], 'nosniff');
      assert.equal(rawBr.headers['content-security-policy'], 'sandbox');
      const rawEtag = String(rawBr.headers.etag ?? '');
      assert.equal(rawEtag, `W/"sha256-${crypto.createHash('sha256').update(rawBodyV1).digest('hex')}"`);
      assert.equal(rawId.headers.etag, rawEtag);

      const raw304 = await rawRequest(`${baseUrl}/api/deliverables/${encodedRaw}/1/raw`, { headers: { 'If-None-Match': rawEtag } });
      assert.equal(raw304.status, 304);
      assert.equal(raw304.body.byteLength, 0);
      assert.equal(raw304.headers.etag, rawEtag);
      assert.equal(raw304.headers['cache-control'], 'private, no-cache');
      assert.equal(raw304.headers['x-content-type-options'], 'nosniff');
      assert.equal(raw304.headers['content-security-policy'], 'sandbox');

      const rawHead304 = await rawRequest(`${baseUrl}/api/deliverables/${encodedRaw}/1/raw`, { method: 'HEAD', headers: { 'If-None-Match': rawEtag } });
      assert.equal(rawHead304.status, 304);
      assert.equal(rawHead304.body.byteLength, 0);

      fs.writeFileSync(rawPath, '# Summary V2\nchanged', 'utf8');
      const rawAfterEdit = await rawRequest(`${baseUrl}/api/deliverables/${encodedRaw}/1/raw`, { headers: { 'If-None-Match': rawEtag } });
      assert.equal(rawAfterEdit.status, 200);
      assert.notEqual(rawAfterEdit.headers.etag, rawEtag);
      assert.equal(rawAfterEdit.body.toString('utf8'), '# Summary V2\nchanged');

      const cap = computeDeliverableCap(sessionSecret, htmlPath, 1);
      const assetUrl = `${baseUrl}/api/deliverables/${encodedHtml}/1/page/${cap}/chart.js`;
      const asset200 = await rawRequest(assetUrl);
      assert.equal(asset200.status, 200);
      assert.equal(asset200.headers['cache-control'], 'private, no-cache');
      assert.equal(asset200.headers['x-content-type-options'], 'nosniff');
      assert.equal(asset200.headers['content-security-policy'], 'sandbox');
      const assetEtag = String(asset200.headers.etag ?? '');
      assert.equal(assetEtag, `W/"sha256-${crypto.createHash('sha256').update(assetBodyV1).digest('hex')}"`);

      const asset304 = await rawRequest(assetUrl, { headers: { 'If-None-Match': assetEtag } });
      assert.equal(asset304.status, 304);
      assert.equal(asset304.body.byteLength, 0);
      assert.equal(asset304.headers.etag, assetEtag);
      assert.equal(asset304.headers['cache-control'], 'private, no-cache');
      assert.equal(asset304.headers['x-content-type-options'], 'nosniff');
      assert.equal(asset304.headers['content-security-policy'], 'sandbox');

      const assetHead200 = await rawRequest(assetUrl, { method: 'HEAD' });
      assert.equal(assetHead200.status, 200);
      assert.equal(assetHead200.headers.etag, assetEtag);
      assert.equal(assetHead200.body.byteLength, 0);

      const assetHead304 = await rawRequest(assetUrl, { method: 'HEAD', headers: { 'If-None-Match': assetEtag } });
      assert.equal(assetHead304.status, 304);
      assert.equal(assetHead304.body.byteLength, 0);

      fs.writeFileSync(assetPath, 'window.__chart = { version: 2 };\n', 'utf8');
      const assetAfterEdit = await rawRequest(assetUrl, { headers: { 'If-None-Match': assetEtag } });
      assert.equal(assetAfterEdit.status, 200);
      assert.notEqual(assetAfterEdit.headers.etag, assetEtag);
      assert.equal(assetAfterEdit.body.toString('utf8'), 'window.__chart = { version: 2 };\n');

      assert.equal((await rawRequest(`${baseUrl}/api/deliverables/${encodedHtml}/1/page/state`)).headers['cache-control'], 'no-store');
      assert.equal((await rawRequest(`${baseUrl}/api/deliverables/${encodedHtml}/1/page/state`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state: { tab: 'overview' } }) })).headers['cache-control'], 'no-store');
      assert.equal((await rawRequest(`${baseUrl}/api/deliverables/${encodedHtml}/1/page/reply`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Looks good' }) })).headers['cache-control'], 'no-store');

      await waitForStatSettle();
      const latestEtag = String((await rawRequest(`${baseUrl}/api/deliverables/${encodedHtml}/1/page`)).headers.etag ?? '');
      const t0 = performance.now();
      const fast304 = await rawRequest(`${baseUrl}/api/deliverables/${encodedHtml}/1/page`, { headers: { 'If-None-Match': latestEtag } });
      assert.equal(fast304.status, 304);
      assert.ok(performance.now() - t0 < 50);
    } finally {
      await stack.cleanup();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('D13 Perf P1: /api/bootstrap payload bounds, exited-actor trimming, and response-cache hit/memory cap', () => {
  it('keeps all 20 oldest doing issues on refresh after 1000 newer todos', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-bootstrap-active-');
    const kdb = openKernelDb(dbPath);
    const store = new GatewayRoStore({ dbPath, tracesDir });
    const insert = kdb.raw.prepare(
      'INSERT INTO issues (id, num, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const append = (from: number, to: number) => kdb.inTransaction(() => {
      for (let n = from; n <= to; n++) {
        const id = `I${n}`;
        insert.run(id, n, id, n <= 20 ? 'doing' : 'todo', n, n);
        kdb.appendSyncAction('issue', id, 'upsert', { id }, n);
      }
    });
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: false,
      store,
      tracesDir,
      settingsPath: path.join(dir, 'settings.json'),
      socketPath: path.join(dir, 'kernel.sock'),
      outbound: { log: () => {} },
    });

    try {
      const addr = await gw.start();
      const bootUrl = `${addr.url}/api/bootstrap`;
      const checkBootstrap = async (seq: number) => {
        const response = await rawGet(bootUrl);
        assert.equal(response.status, 200);
        const boot = JSON.parse(response.body.toString()) as {
          seq: number;
          openIssues: Array<{ id: string; status: string }>;
        };
        assert.equal(boot.seq, seq);
        assert.equal(boot.openIssues.length, 1000);
        assert.deepEqual(
          boot.openIssues.filter(i => i.status === 'doing').map(i => i.id),
          Array.from({ length: 20 }, (_, i) => `I${20 - i}`),
        );
      };
      append(1, 1000);
      await checkBootstrap(1000);
      append(1001, 1020);
      await checkBootstrap(1020);
    } finally {
      await gw.close();
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bounds bootstrap issue bodies & historical exited actors, hits response-cache even past 512 KiB, and preserves full Console schema', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-d13-bootstrap-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;

    kdb.inTransaction(() => {
      const insActor = kdb.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'm1', '/tmp', -1, 0, ?)`,
      );
      insActor.run('agent1', 'root', 'Master', null, null, 'idle', now + 10_000);
      insActor.run('proj1', 'worker', 'Core', 'agent1', 'proj1', 'running', now + 9_999);
      insActor.run('w-active', 'worker', 'Live Worker', 'proj1', 'proj1', 'running', now + 9_998);

      // Seed 300 historical exited workers + 1 most-recently-exited worker referenced by a recent feed reply
      for (let i = 1; i <= 300; i += 1) {
        insActor.run(`w-old-${i}`, 'worker', `Ancient Worker ${i}`, 'proj1', 'proj1', 'exited', now - 100_000 + i);
      }
      insActor.run('w-recent-done', 'worker', 'Recent Finisher', 'proj1', 'proj1', 'exited', now + 9_900);

      // Seed a recent reply from w-recent-done to verify senderName still resolves
      kdb.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('user', 'w-recent-done', 'message', 'I1', ?, 'normal', ?, NULL, ?)`,
        )
        .run(JSON.stringify({ text: 'Recent finished worker report' }), now + 9_950, now + 9_950);

      // Seed 850 open issues with 6 KiB bodies (plus 1 issue with ![[...]] embed) so bootstrap JSON exceeds 512 KiB
      const insIssue = kdb.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, 'todo', 2, 'proj1', NULL, ?, ?, '{}')`,
      );
      const bigBody = `  \nIssue body header — bootstrap perf verification. ${'Detailed spec text for issue payload. '.repeat(150)}`;
      const embedBody = `Embedded report header.\n![[/ws/deliver/d13-report.html|D13 Report]]\n${'Extra notes. '.repeat(80)}`;
      for (let i = 1; i <= 850; i += 1) {
        const body = i === 1 ? embedBody : bigBody;
        insIssue.run(`I${i}`, i, `Open Perf Issue #${i}`, body, now + i, now + i);
      }
      kdb.appendSyncAction('issue', 'I1', 'upsert', { id: 'I1' }, now + 10_000);
    });

    const store = new GatewayRoStore({ dbPath, tracesDir });

    // 1. Direct queryBootstrapRawSnapshot() bounds historical exited actors and non-embed issue bodies
    const rawBoot = queryBootstrapRawSnapshot(store.db);
    assert.ok(
      rawBoot.activeActors.length + rawBoot.recentExitedActorNames.length <= 70,
      `expected bounded active + <=64 recent exited actors, got ${rawBoot.activeActors.length + rawBoot.recentExitedActorNames.length}`,
    );
    assert.ok(
      rawBoot.recentExitedActorNames.some((a) => a.id === 'w-recent-done'),
      'most recent exited worker kept for senderName',
    );
    const rawI1 = rawBoot.issueRows.find((i) => i.id === 'I1');
    const rawI2 = rawBoot.issueRows.find((i) => i.id === 'I2');
    assert.ok(rawI1 && rawI1.body.includes('![[/ws/deliver/d13-report.html'), 'embed issue retains ![[ body for artifactTabs');
    assert.ok(rawI2 && rawI2.body.length <= 300, `non-embed issue body must be bounded <= 300 chars, got ${rawI2?.body.length}`);

    let bootstrapCalls = 0;
    const origBatchLoadOwnerState = store.batchLoadOwnerIssueState.bind(store);
    store.batchLoadOwnerIssueState = ((issueIds) => {
      bootstrapCalls += 1;
      return origBatchLoadOwnerState(issueIds);
    }) as typeof store.batchLoadOwnerIssueState;

    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: false,
      store,
      tracesDir,
      settingsPath: path.join(dir, 'settings.json'),
      socketPath: path.join(dir, 'kernel.sock'),
      outbound: { log: () => {} },
    });

    try {
      const addr = await gw.start();
      const bootUrl = `${addr.url}/api/bootstrap`;
      assert.equal(getResponseCacheEntryCount(store), 0);

      // 2. First HTTP GET /api/bootstrap: > 512 KiB uncompressed, < 2 MiB cap -> MUST populate response-cache!
      const first = await rawGet(bootUrl);
      assert.equal(first.status, 200);
      assert.equal(bootstrapCalls, 1);
      assert.ok(
        first.body.byteLength > 512 * 1024,
        `test fixture should exercise >512 KiB bootstrap payload, got ${first.body.byteLength} B`,
      );
      assert.ok(
        first.body.byteLength <= BOOTSTRAP_RESPONSE_CACHE_MAX_BYTES,
        `bootstrap payload should stay within cache cap (${first.body.byteLength} B)`,
      );
      assert.equal(
        getResponseCacheEntryCount(store),
        1,
        '/api/bootstrap > 512 KiB must hit and populate response-cache instead of missing on every reload',
      );
      assert.equal(getResponseCacheTotalBytes(store), first.body.byteLength);

      // 3. Second HTTP GET /api/bootstrap serves directly from cache (zero SQLite re-query)
      const second = await rawGet(bootUrl);
      assert.equal(second.status, 200);
      assert.equal(bootstrapCalls, 1, 'warm /api/bootstrap must NOT re-query SQLite');
      assert.equal(second.headers.etag, first.headers.etag);

      // 4. Matching If-None-Match returns HTTP 304 without re-querying SQLite
      const notMod = await rawGet(bootUrl, { 'If-None-Match': String(first.headers.etag) });
      assert.equal(notMod.status, 304);
      assert.equal(notMod.body.byteLength, 0);
      assert.equal(bootstrapCalls, 1);

      // 5. Gzipped bootstrap stays compact and matches raw JSON exactly
      let gzipRes: { status: number; headers: http.IncomingHttpHeaders; body: Buffer } | null = null;
      for (let attempt = 0; attempt < 25; attempt += 1) {
        const res = await rawGet(bootUrl, { 'Accept-Encoding': 'gzip' });
        if (res.headers['content-encoding'] === 'gzip') {
          gzipRes = res;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(gzipRes, 'expected cached gzip payload for /api/bootstrap');
      assert.ok(gzipRes.body.byteLength < first.body.byteLength / 5, 'gzipped bootstrap must compress strongly');
      const gzipParsed = JSON.parse(zlib.gunzipSync(gzipRes.body).toString('utf8')) as Record<string, unknown>;
      const firstParsed = JSON.parse(first.body.toString('utf8')) as Record<string, unknown>;
      assert.equal(typeof gzipParsed.serverTime, 'number');
      assert.deepEqual(
        { ...gzipParsed, serverTime: 0 },
        { ...firstParsed, serverTime: 0 },
      );

      // 6. Verify the Console bootstrap schema
      const parsed = JSON.parse(first.body.toString('utf8')) as Record<string, unknown>;
      for (const key of [
        'epoch',
        'minSeq',
        'seq',
        'serverTime',
        'build',
        'actors',
        'openIssues',
        'issueDeps',
        'recentMessages',
        'unreadRepliesCount',
        'unreadCutoverAt',
        'onboardingDone',
      ]) {
        assert.ok(Object.hasOwn(parsed, key), `bootstrap missing required field: ${key}`);
      }
      const actors = parsed.actors as Array<{ id: string }>;
      assert.deepEqual(
        actors.map((a) => a.id).sort(),
        ['agent1', 'proj1', 'w-active'],
        'exited actors must remain excluded from /api/bootstrap actors list',
      );
      const openIssues = parsed.openIssues as Array<Record<string, unknown>>;
      assert.equal(openIssues.length, 850);
      const i1 = openIssues.find((i) => i.id === 'I1')!;
      assert.equal(i1.hasArtifacts, true);
      assert.equal(i1.artifactCount, 1);
      assert.equal(Object.hasOwn(i1, 'body'), false, '/api/bootstrap issue summaries must omit full body');
      const i2 = openIssues.find((i) => i.id === 'I2')!;
      assert.equal(
        i2.bodyPreview,
        'Issue body header — bootstrap perf verification. Detailed spec text for issue pa',
      );
      const recentMessages = parsed.recentMessages as Array<{ senderId: string; senderName: string }>;
      const recentMsg = recentMessages.find((m) => m.senderId === 'w-recent-done');
      assert.equal(recentMsg?.senderName, 'Recent Finisher', 'senderName must resolve for recent exited worker');
    } finally {
      await gw.close();
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces bounded total memory, LRU promotion on hot hits, domain invalidation byte accounting, and oversize eviction in response-cache', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-d13-cache-bounds-');
    const kdb = openKernelDb(dbPath);
    const store = new GatewayRoStore({ dbPath, tracesDir });

    const makeMockRes = () => {
      const headers = new Map<string, string | number>();
      const mock = {
        writableEnded: false,
        destroyed: false,
        headersSent: false,
        setHeader(k: string, v: string | number) {
          headers.set(k.toLowerCase(), v);
        },
        getHeader(k: string) {
          return headers.get(k.toLowerCase());
        },
        writeHead(_status: number, hdrs?: Record<string, string | number>) {
          mock.headersSent = true;
          if (hdrs) {
            for (const [k, v] of Object.entries(hdrs)) headers.set(k.toLowerCase(), v);
          }
        },
        end() {
          mock.writableEnded = true;
        },
      };
      return mock as unknown as http.ServerResponse;
    };

    try {
      const payload15MiB = 'x'.repeat(1_500_000); // ~1.5 MB each
      let hotComputes = 0;

      // Seed hot bootstrap entry (1.5 MB)
      await sendCachedJson(
        store,
        makeMockRes(),
        'bootstrap|hot',
        () => {
          hotComputes += 1;
          return { data: payload15MiB };
        },
        { domain: 'bootstrap', maxBytes: 2 * 1024 * 1024 },
      );
      assert.equal(hotComputes, 1);

      // Insert 12 more 1.5 MB entries (~18 MB total > 16 MB cap), touching 'bootstrap|hot' mid-way so LRU keeps it
      for (let i = 0; i < 12; i += 1) {
        if (i === 6) {
          await sendCachedJson(
            store,
            makeMockRes(),
            'bootstrap|hot',
            () => {
              hotComputes += 1;
              return { data: payload15MiB };
            },
            { domain: 'bootstrap', maxBytes: 2 * 1024 * 1024 },
          );
          assert.equal(hotComputes, 1, 'hot entry must remain cached and refresh LRU');
        }
        await sendCachedJson(
          store,
          makeMockRes(),
          `other|${i}`,
          () => ({ data: payload15MiB }),
          { domain: 'other', maxBytes: 2 * 1024 * 1024 },
        );
      }

      // Total cached bytes MUST stay strictly <= 16 MiB
      assert.ok(
        getResponseCacheTotalBytes(store) <= 16 * 1024 * 1024,
        `expected totalBytes <= 16 MiB, got ${getResponseCacheTotalBytes(store)}`,
      );
      // Hot entry must still hit without recomputing
      await sendCachedJson(
        store,
        makeMockRes(),
        'bootstrap|hot',
        () => {
          hotComputes += 1;
          return { data: payload15MiB };
        },
        { domain: 'bootstrap', maxBytes: 2 * 1024 * 1024 },
      );
      assert.equal(hotComputes, 1, 'LRU promotion must keep hot bootstrap entry resident');

      // Domain invalidation frees bytes cleanly
      invalidateResponseCacheDomain(store, 'bootstrap');
      invalidateResponseCacheDomain(store, 'other');
      assert.equal(getResponseCacheEntryCount(store), 0);
      assert.equal(getResponseCacheTotalBytes(store), 0);

      // Oversized entry (> default 512 KiB when maxBytes omitted) is NOT cached
      await sendCachedJson(
        store,
        makeMockRes(),
        'oversize|default',
        () => ({ data: 'z'.repeat(600 * 1024) }),
        { domain: 'other' },
      );
      assert.equal(getResponseCacheEntryCount(store), 0);
      assert.equal(getResponseCacheTotalBytes(store), 0);

      // Large bootstrap payloads (> 2 MiB, <= 8 MiB) hit response-cache when using BOOTSTRAP_RESPONSE_CACHE_MAX_BYTES
      const payload35MiB = 'b'.repeat(3_500_000);
      let largeComputes = 0;
      for (let i = 0; i < 2; i += 1) {
        await sendCachedJson(
          store,
          makeMockRes(),
          'bootstrap|large',
          () => {
            largeComputes += 1;
            return { data: payload35MiB };
          },
          { domain: 'bootstrap', maxBytes: BOOTSTRAP_RESPONSE_CACHE_MAX_BYTES },
        );
      }
      assert.equal(largeComputes, 1, '3.5 MiB bootstrap payload must hit response-cache under 8 MiB cap');
      assert.ok(getResponseCacheTotalBytes(store) >= 3_500_000);
    } finally {
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('EL-Opt1: batched store queries and data_version response cache', () => {
  it('batched listAgents preserves stats, first input, last msg, and kids counts', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-el-opt1-agents-');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
             VALUES
               ('agent1', 'root', 'Root', NULL, NULL, 'running', 'm1', '/tmp', 1000, 150, ?),
               ('agent2', 'worker', 'Worker A', 'agent1', 'agent1', 'idle', 'm1', '/tmp', 500, 50, ?),
               ('agent3', 'worker', 'Worker B', 'agent1', 'agent1', 'exited', 'm1', '/tmp', 500, 25, ?)`,
          )
          .run(now + 100, now + 200, now + 300);

        kdb.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
             VALUES
               ('in1', 'agent2', 't1', 'user', 'input', 'First goal summary', NULL, 10, 0, ?, '{"content":"First goal full text"}'),
               ('m1', 'agent2', 't1', 'assistant', 'message', 'Reply 1', NULL, 20, 5, ?, '{}'),
               ('m2', 'agent2', 't2', 'assistant', 'message', 'Reply 2', NULL, 30, 5, ?, '{}')`,
          )
          .run(now, now + 10, now + 20);
      });

      const ro = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const res = ro.listAgents({ limit: 10 });
        assert.equal(res.agents.length, 3);
        const a1 = res.agents.find((a) => a.id === 'agent1')!;
        const a2 = res.agents.find((a) => a.id === 'agent2')!;
        const a3 = res.agents.find((a) => a.id === 'agent3')!;

        assert.equal(a1.kids, 2);
        assert.equal(a1.ended, 1);

        assert.equal(a2.requests, 2);
        assert.equal(a2.sent, 2);
        assert.equal(a2.started, now);
        assert.equal(a2.goal, 'First goal full text');
        assert.equal((a2.final as { name: string }).name, 'm2');
        assert.equal(a2.kids, 0);

        assert.equal(a3.requests, 0);
        assert.equal(a3.goal, 'Worker B');
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('batched listIssues preserves deps and invalidates openIssueIds on data_version change', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-el-opt1-issues-');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
             VALUES
               ('I1', 1, 'Blocker', 'body 1', 'todo', 1, 'root', NULL, ?, ?, '{}'),
               ('I2', 2, 'Blocked', 'body 2', 'todo', 2, 'root', NULL, ?, ?, '{}')`,
          )
          .run(now, now, now + 1, now + 1);
        kdb.raw
          .prepare(`INSERT INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES ('I2', 'I1', ?)`)
          .run(now);
      });

      const ro = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const before = ro.listIssues({ state: 'open' });
        const i1Before = before.issues.find((i) => i.id === 'I1')!;
        const i2Before = before.issues.find((i) => i.id === 'I2')!;
        assert.deepEqual(i1Before.blocks, ['I2']);
        assert.deepEqual(i2Before.blockedBy, ['I1']);

        // Close I1 via separate writer connection -> data_version bumps -> openIssueIds must refresh
        kdb.inTransaction(() => {
          kdb.raw.prepare(`UPDATE issues SET status = 'done', updated_at = ? WHERE id = 'I1'`).run(now + 100);
        });

        const after = ro.listIssues({ state: 'open' });
        assert.equal(after.issues.length, 1);
        assert.equal(after.issues[0]!.id, 'I2');
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('GET /api/agents and /api/issues cache by query+data_version and invalidate immediately on write', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-el-opt1-http-');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('agent1', 'root', 'Root', NULL, NULL, 'idle', 'm1', '/tmp', 1000, 0, ?)`,
        )
        .run(now);
      kdb.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
           VALUES ('I1', 1, 'Init Issue', '', 'todo', 1, 'agent1', NULL, ?, ?, '{}')`,
        )
        .run(now, now);
      kdb.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('mem1', 'agent1', 'system', 'note', 'Topic 1', ?, '{"systemPin":true,"scope":"global","topic":"Topic 1","content":"Initial memory"}')`,
        )
        .run(now);
    });

    const store = new GatewayRoStore({ dbPath, tracesDir });
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: false,
      store,
      tracesDir,
      settingsPath: path.join(dir, 'settings.json'),
      socketPath: path.join(dir, 'kernel.sock'),
      outbound: { log: () => {} },
    });

    try {
      const addr = await gw.start();
      const getJson = async (p: string) => {
        const r = await fetch(`${addr.url}${p}`);
        assert.equal(r.status, 200);
        return (await r.json()) as Record<string, unknown>;
      };

      const ag1 = await getJson('/api/agents');
      const agIdle = await getJson('/api/agents?status=idle');
      const agExited = await getJson('/api/agents?status=exited');
      assert.equal((ag1.agents as unknown[]).length, 1);
      assert.equal((agIdle.agents as unknown[]).length, 1);
      assert.equal((agExited.agents as unknown[]).length, 0);

      const issOpen = await getJson('/api/issues?state=open');
      const issClosed = await getJson('/api/issues?state=closed');
      assert.equal((issOpen.issues as unknown[]).length, 1);
      assert.equal((issClosed.issues as unknown[]).length, 0);
      assert.ok(getSyncResponseCacheStats(store).entries >= 5);

      // Mutate actors and issues via writer -> data_version changes -> zero stale reads
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
             VALUES ('agent2', 'worker', 'New Worker', 'agent1', 'agent1', 'exited', 'm1', '/tmp', 100, 0, ?)`,
          )
          .run(now + 1000);
        kdb.raw
          .prepare(`UPDATE issues SET status = 'done', updated_at = ? WHERE id = 'I1'`)
          .run(now + 1000);
      });

      const agExitedAfter = await getJson('/api/agents?status=exited');
      assert.equal((agExitedAfter.agents as unknown[]).length, 1);

      const issOpenAfter = await getJson('/api/issues?state=open');
      const issClosedAfter = await getJson('/api/issues?state=closed');
      assert.equal((issOpenAfter.issues as unknown[]).length, 0);
      assert.equal((issClosedAfter.issues as unknown[]).length, 1);
    } finally {
      await gw.close();
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('P-500-A: response-cache coalescing, ETag/304, async gzip, and SSE ring', () => {
  it('supports ETag / 304 Not Modified and async Accept-Encoding: gzip on /api/issues', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-p500-issues-');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    // Seed enough issues so /api/issues?state=open exceeds 16KB gzip threshold
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('agent1', 'root', 'Root', NULL, NULL, 'idle', 'm1', '/tmp', 1000, 0, ?)`,
        )
        .run(now);
      const stmt = kdb.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, 'todo', 2, 'agent1', NULL, ?, ?, '{}')`,
      );
      const longBody = 'Repeated diagnostic payload for compression verification. '.repeat(25);
      for (let i = 1; i <= 30; i += 1) {
        stmt.run(`I${i}`, i, `Issue ${i}`, longBody, now + i, now + i);
      }
    });

    const store = new GatewayRoStore({ dbPath, tracesDir });
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: false,
      store,
      tracesDir,
      settingsPath: path.join(dir, 'settings.json'),
      socketPath: path.join(dir, 'kernel.sock'),
      outbound: { log: () => {} },
    });

    try {
      const addr = await gw.start();
      const issuesUrl = `${addr.url}/api/issues?state=open`;

      // 1. Plain request returns 200 with ETag and Vary: Accept-Encoding
      const first = await rawGet(issuesUrl);
      assert.equal(first.status, 200);
      assert.ok(first.body.byteLength > 16 * 1024, `expected >16KB payload, got ${first.body.byteLength}`);
      const etag1 = first.headers.etag;
      assert.ok(typeof etag1 === 'string' && etag1.length > 0, 'expected ETag header');
      assert.match(String(first.headers.vary ?? ''), /Accept-Encoding/i);

      // 2. Matching If-None-Match returns 304 Not Modified immediately with empty body
      const notMod = await rawGet(issuesUrl, { 'If-None-Match': etag1 });
      assert.equal(notMod.status, 304);
      assert.equal(notMod.body.byteLength, 0);
      assert.equal(notMod.headers.etag, etag1);

      // 3. Accept-Encoding: gzip kicks off async compression and subsequently returns gzipped bytes
      let gzipped: { status: number; headers: http.IncomingHttpHeaders; body: Buffer } | null = null;
      for (let attempt = 0; attempt < 25; attempt += 1) {
        const res = await rawGet(issuesUrl, { 'Accept-Encoding': 'gzip' });
        assert.equal(res.status, 200);
        if (res.headers['content-encoding'] === 'gzip') {
          gzipped = res;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(gzipped, 'expected async gzip buffer to become ready');
      assert.ok(
        gzipped.body.byteLength < first.body.byteLength / 3,
        `expected strong gzip compression (${gzipped.body.byteLength} vs ${first.body.byteLength})`,
      );
      const inflated = zlib.gunzipSync(gzipped.body);
      assert.deepEqual(JSON.parse(inflated.toString('utf8')), JSON.parse(first.body.toString('utf8')));

      // 4. After DB mutation, ETag rotates and stale If-None-Match gets fresh 200
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(`UPDATE issues SET title = 'Mutated Issue 1', updated_at = ? WHERE id = 'I1'`)
          .run(now + 5000);
      });
      const afterMut = await rawGet(issuesUrl, { 'If-None-Match': etag1 });
      assert.equal(afterMut.status, 200);
      assert.notEqual(afterMut.headers.etag, etag1);
      const parsedAfter = JSON.parse(afterMut.body.toString('utf8')) as {
        issues: Array<{ id: string; title: string }>;
      };
      const i1 = parsedAfter.issues.find((x) => x.id === 'I1');
      assert.equal(i1?.title, 'Mutated Issue 1');
    } finally {
      await gw.close();
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('coalesces rapid data_version bumps under write churn while preserving read-your-writes at low rate', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-p500-coalesce-');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('agent1', 'root', 'Root', NULL, NULL, 'idle', 'm1', '/tmp', 1000, 0, ?)`,
        )
        .run(now);
      kdb.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
           VALUES ('I1', 1, 'v0', '', 'todo', 1, 'agent1', NULL, ?, ?, '{}')`,
        )
        .run(now, now);
    });

    let fakeNow = now;
    const store = new GatewayRoStore({ dbPath, tracesDir });
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: false,
      store,
      tracesDir,
      settingsPath: path.join(dir, 'settings.json'),
      socketPath: path.join(dir, 'kernel.sock'),
      now: () => fakeNow,
      outbound: { log: () => {} },
    });

    try {
      const addr = await gw.start();
      const readTitle = async () => {
        const res = await fetch(`${addr.url}/api/issues?state=open`);
        assert.equal(res.status, 200);
        const body = (await res.json()) as { issues: Array<{ title: string }> };
        return body.issues[0]!.title;
      };
      const writeTitle = (val: string, bump: number) => {
        kdb.inTransaction(() => {
          kdb.raw
            .prepare(`UPDATE issues SET title = ?, updated_at = ? WHERE id = 'I1'`)
            .run(val, now + bump);
        });
      };

      // Low-rate writes (1st..4th dv bump, low read volume) must invalidate immediately (read-your-writes)
      assert.equal(await readTitle(), 'v0');
      fakeNow += 10;
      writeTitle('v1', 10);
      assert.equal(await readTitle(), 'v1');
      fakeNow += 10;
      writeTitle('v2', 20);
      assert.equal(await readTitle(), 'v2');
      fakeNow += 10;
      writeTitle('v3', 30);
      assert.equal(await readTitle(), 'v3');

      // High-rate read + rapid dv churn triggers adaptive coalescing
      fakeNow += 10;
      await Promise.all(Array.from({ length: 24 }, () => readTitle()));
      fakeNow += 10;
      writeTitle('v4', 40);
      assert.equal(await readTitle(), 'v4');
      fakeNow += 10;
      writeTitle('v5', 50);
      const duringChurn = await readTitle();
      assert.equal(duringChurn, 'v4', 'expected warm coalesced buffer during rapid dv churn');

      // Once coalesce window (250ms) elapses, cache refreshes cleanly to latest value
      fakeNow += 280;
      assert.equal(await readTitle(), 'v5');
    } finally {
      await gw.close();
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caches /api/agents, /api/timers, and /healthz with ETag/304 and immediate refresh on write', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-p500-routes-');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('agent1', 'root', 'Root', NULL, NULL, 'idle', 'm1', '/tmp', 1000, 0, ?)`,
        )
        .run(now);
    });

    const store = new GatewayRoStore({ dbPath, tracesDir });
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: false,
      store,
      tracesDir,
      settingsPath: path.join(dir, 'settings.json'),
      socketPath: path.join(dir, 'kernel.sock'),
      outbound: { log: () => {} },
    });

    try {
      const addr = await gw.start();

      // Verify /api/agents, /api/timers, /healthz return ETag and support 304
      for (const route of ['/api/agents', '/api/timers', '/healthz']) {
        const r1 = await rawGet(`${addr.url}${route}`);
        assert.equal(r1.status, 200, `${route} expected 200`);
        assert.ok(r1.headers.etag, `${route} expected ETag`);
        const r304 = await rawGet(`${addr.url}${route}`, {
          'If-None-Match': String(r1.headers.etag),
        });
        assert.equal(r304.status, 304, `${route} expected 304 on matching ETag`);
      }

      assert.ok(getSyncResponseCacheStats(store).entries >= 3);

      // Low-rate DB mutation must immediately reflect in /healthz
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
             VALUES ('I1', 1, 'New Issue', '', 'todo', 1, 'agent1', NULL, ?, ?, '{}')`,
          )
          .run(now + 100, now + 100);
      });
      const hAfter = (await (await fetch(`${addr.url}/healthz`)).json()) as {
        openIssuesCount: number;
      };
      assert.equal(hAfter.openIssuesCount, 1);
    } finally {
      await gw.close();
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('emits identical deterministic ETags across independent GatewayRoStore instances and honors 304', async () => {
    // Two independent GatewayRoStore + GatewayServer workers serving identical DB state
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-p500-cross-worker-');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('agent1', 'root', 'Root', NULL, NULL, 'idle', 'm1', '/tmp', 1000, 0, ?)`,
        )
        .run(now);
      kdb.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('mem1', 'agent1', 'system', 'note', 'Topic', ?, '{"systemPin":true,"scope":"global","topic":"Topic","content":"shared-state"}')`,
        )
        .run(now);
    });

    const store1 = new GatewayRoStore({ dbPath, tracesDir });
    const store2 = new GatewayRoStore({ dbPath, tracesDir });
    const makeGw = (store: GatewayRoStore) =>
      new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        requireAuth: false,
        store,
        tracesDir,
        settingsPath: path.join(dir, 'settings.json'),
        socketPath: path.join(dir, 'kernel.sock'),
        outbound: { log: () => {} },
      });
    const gw1 = makeGw(store1);
    const gw2 = makeGw(store2);

    try {
      const addr1 = await gw1.start();
      const addr2 = await gw2.start();

      // Advance worker 1's request/cache sequence so any per-store counter would diverge from worker 2
      await rawGet(`${addr1.url}/api/timers`);

      for (const route of ['/api/issues?state=open', '/api/agents']) {
        const w1 = await rawGet(`${addr1.url}${route}`);
        const w2 = await rawGet(`${addr2.url}${route}`);
        assert.equal(w1.status, 200, `worker1 ${route}`);
        assert.equal(w2.status, 200, `worker2 ${route}`);
        assert.ok(w1.headers.etag, `worker1 ${route} expected ETag`);
        assert.equal(
          w2.headers.etag,
          w1.headers.etag,
          `worker2 ${route} must emit identical ETag to worker1`,
        );

        const cross304 = await rawGet(`${addr2.url}${route}`, {
          'If-None-Match': String(w1.headers.etag),
        });
        assert.equal(cross304.status, 304, `worker2 ${route} must return 304 for worker1 ETag`);
        assert.equal(cross304.body.byteLength, 0);
      }
    } finally {
      await gw2.close();
      await gw1.close();
      store2.close();
      store1.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('response-cache sends Cache-Control: no-cache on 200 responses so browsers store ETag and revalidate to 304', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-resp-cache-cc-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    kdb.close();

    const store = new GatewayRoStore({ dbPath, tracesDir, buildId: 'test' });
    const server = http.createServer((req, res) => {
      void sendCachedJson(
        store,
        res,
        'test-cache-control',
        () => ({ ok: true, payload: 'x'.repeat(20_000) }),
        { req, domain: 'test', gzipThresholdBytes: 1024 },
      ).catch(() => {
        if (!res.writableEnded && !res.destroyed) res.destroy();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const url = `http://127.0.0.1:${addr.port}/test`;

    try {
      // 1. Plain 200 response
      const res1 = await fetch(url, { headers: { 'Accept-Encoding': 'identity' } });
      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get('cache-control'), 'no-cache');
      const etag = res1.headers.get('etag');
      assert.ok(etag, 'Response must include ETag');
      await res1.text();

      // 2. Revalidation with If-None-Match -> 304 with Cache-Control: no-cache
      const res304 = await fetch(url, {
        headers: { 'If-None-Match': etag, 'Accept-Encoding': 'identity' },
      });
      assert.equal(res304.status, 304);
      assert.equal(res304.headers.get('cache-control'), 'no-cache');

      // 3. Trigger async gzip and wait briefly, then verify gzip 200 also sends Cache-Control: no-cache
      const resGzipWarm = await fetch(url, { headers: { 'Accept-Encoding': 'gzip' } });
      await resGzipWarm.text();
      await new Promise((r) => setTimeout(r, 100));

      const resGzip200 = await fetch(url, { headers: { 'Accept-Encoding': 'gzip' } });
      assert.equal(resGzip200.status, 200);
      assert.equal(resGzip200.headers.get('cache-control'), 'no-cache');
      await resGzip200.text();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('deliverable origin uses file_path/file_name indexes without full-table alias scans, and GET /api/issues/:id?replies=none stays cached across unrelated dv/worker-inbox writes with 100% RYOW parity', async () => {
    const { dir: tmpDir, dbPath, tracesDir } = makeTmpEnv('leaf-i5144-');
    const workRoot = path.join(tmpDir, 'work');
    fs.mkdirSync(path.join(workRoot, 'deliver'), { recursive: true });
    const htmlFile = path.join(workRoot, 'deliver', 'report.html');
    fs.writeFileSync(htmlFile, '<!doctype html><html><body>v1</body></html>', 'utf8');
    await waitForStatSettle();

    const kdb = openKernelDb(dbPath);
    const now = Date.now() - 60_000;
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(`INSERT INTO actors (id, name, kind, status, updated_at) VALUES ('agent1', 'Master', 'root', 'idle', ?)`)
        .run(now);
      kdb.raw
        .prepare(`INSERT INTO actors (id, name, kind, status, parent_id, updated_at) VALUES ('worker1', 'Worker 1', 'worker', 'running', 'agent1', ?)`)
        .run(now);
      kdb.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, owner_exposed_at, meta)
           VALUES ('I5144', 5144, 'Perf target', ?, 'doing', 1, 'agent1', ?, ?, ?, ?)`,
        )
        .run(`![[${htmlFile}]]`, now, now, now, JSON.stringify({ bodyUpdatedAt: now }));

      const insDeliv = kdb.raw.prepare(
        `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
         VALUES ('issue', ?, ?, ?, ?, 'md', 'embed', ?, 'agent1', ?, 0, 'Doc', ?, 0)`,
      );
      for (let i = 0; i < 3_000; i += 1) {
        insDeliv.run(
          `I${1000 + (i % 500)}`,
          i % 10,
          `local:~/LeafAgent/projects/bulk/doc-${i}.md`,
          `doc-${i}.md`,
          `body:I${1000 + (i % 500)}`,
          now + i,
          now + i,
        );
      }
      // Exact file-rename alias target stored under legacy filename
      insDeliv.run('I5144', 0, '/legacy/old-spec.md', 'old-spec.md', 'body:I5144', now + 5000, now + 5000);
      insDeliv.run('I5144', 1, htmlFile, 'report.html', 'body:I5144', now + 5001, now + 5001);

      // Seed 1 owner-visible reply + 80 large internal worker inbox rows on
      const insInbox = kdb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES (?, ?, ?, 'I5144', ?, 'now', ?, ?, ?)`,
      );
      insInbox.run('user', 'agent1', 'report', JSON.stringify({ text: 'Owner-visible report v1', turnId: 'turn-i5144-1' }), now - 1000, now - 1000, now - 1000);
      const bigWorkerPayload = JSON.stringify({ text: 'internal-worker-blob-' + 'w'.repeat(8_000) });
      for (let i = 0; i < 80; i += 1) {
        insInbox.run('agent1', 'worker1', 'worker_report', bigWorkerPayload, now + i, now + i, now + i);
      }
    });

    // Part 1: Verify EXPLAIN QUERY PLAN for deliverable origin (pre-ANALYZE and post-ANALYZE) + alias behavior
    const ro = new GatewayRoStore({ dbPath, tracesDir });
    try {
      const originQuerySqls: string[] = [];
      const origPrepare = ro.db.prepare.bind(ro.db);
      const prepareSpy = mock.method(ro.db, 'prepare', (sql: string) => {
        originQuerySqls.push(sql);
        return origPrepare(sql);
      });
      try {
        const hit = ro.getDeliverableOrigin('local:~/LeafAgent/projects/bulk/doc-42.md');
        assert.equal(hit.message, 'body:I1042');
        // Directory alias lookup for a non-deliverable workspace file must NOT fall back to full table scan
        const missWithDirAlias = ro.getDeliverableOrigin('/tmp/example-workspace/new-work/src/index.ts', {
          aliases: { '/tmp/example-workspace/old-work': '/tmp/example-workspace/new-work' },
        });
        assert.equal(missWithDirAlias.origin, undefined);
        // Exact filename-rewriting alias still resolves accurately
        const hitWithRenameAlias = ro.getDeliverableOrigin('/new/renamed-spec.md', {
          aliases: { '/legacy/old-spec.md': '/new/renamed-spec.md' },
        });
        assert.equal(hitWithRenameAlias.message, 'body:I5144');
      } finally {
        prepareSpy.mock.restore();
      }
      assert.ok(
        !originQuerySqls.some((sql) => /ROW_NUMBER\(\)\s+OVER/i.test(sql)),
        `Non-deliverable workspace file with directory alias must never trigger queryActiveDeliverables full scan:\n${originQuerySqls.join('\n---\n')}`,
      );
      const originSelectSql = originQuerySqls.find((sql) => /FROM deliverables\b/i.test(sql));
      assert.ok(originSelectSql, 'Expected deliverables query from getDeliverableOrigin');
      for (const phase of ['pre-ANALYZE', 'post-ANALYZE']) {
        if (phase === 'post-ANALYZE') kdb.raw.exec('ANALYZE');
        const plan = (
          kdb.raw.prepare(`EXPLAIN QUERY PLAN ${originSelectSql}`).all('a', 'b', 'c', 'd') as Array<{ detail: string }>
        )
          .map((r) => r.detail)
          .join('\n');
        assert.match(plan, /idx_deliverables_file_path/, `[${phase}] must use idx_deliverables_file_path:\n${plan}`);
        assert.match(plan, /idx_deliverables_file_name/, `[${phase}] must use idx_deliverables_file_name:\n${plan}`);
        assert.doesNotMatch(plan, /\bSCAN\b/i, `[${phase}] must not scan deliverables:\n${plan}`);
        assert.doesNotMatch(plan, /idx_deliverables_at/i, `[${phase}] must not walk idx_deliverables_at:\n${plan}`);
        assert.doesNotMatch(plan, /TEMP B-TREE/i, `[${phase}] must not allocate temp B-Tree sort:\n${plan}`);
      }
    } finally {
      ro.close();
    }

    // Part 2: Verify GET /api/issues/:id?replies=none (and replies=full) response-cache hit across unrelated dv
    // bumps & internal worker inbox writes, zero internal worker payload hashing, and 100% RYOW parity
    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      workFileRoots: [workRoot],
      requireAuth: false,
    });
    try {
      const { url: baseUrl } = gw.address();
      const firstRes = await rawRequest(`${baseUrl}/api/issues/I5144?replies=none`, {
        headers: { 'Accept-Encoding': 'identity' },
      });
      assert.equal(firstRes.status, 200);
      const firstEtag = firstRes.headers.etag as string;
      assert.ok(firstEtag);
      const firstJson = JSON.parse(firstRes.body.toString('utf8')) as {
        title: string;
        repliesTotal: number;
        unsyncedReplyArtifacts: Array<{ path: string }>;
        openRequests: Array<{ requestRef: string }>;
        lastReadSeq: number;
        latestCloseAt: number | null;
        files?: Array<{ hash?: string; size?: number }>;
      };
      assert.equal(firstJson.title, 'Perf target');
      assert.equal(firstJson.repliesTotal, 1);
      const hashV1 = firstJson.files?.[0]?.hash;
      assert.ok(hashV1);

      // Warm full mode too (for late step commit check later)
      const firstFullRes = await rawRequest(`${baseUrl}/api/issues/I5144`, {
        headers: { 'Accept-Encoding': 'identity' },
      });
      assert.equal(firstFullRes.status, 200);
      const firstFullJson = JSON.parse(firstFullRes.body.toString('utf8')) as {
        replies: Array<{ text?: string; steps?: unknown[] }>;
      };
      assert.equal(firstFullJson.replies.length, 1);
      assert.equal(firstFullJson.replies[0]?.steps, undefined);

      // Now hammer DB with unrelated data_version bumps + 40 large internal worker inbox rows on itself
      const getDetailSpy = mock.method(GatewayRoStore.prototype, 'getIssueDetail');
      const createHashSpy = mock.method(crypto, 'createHash');
      try {
        const bigInternal = JSON.stringify({ text: 'churn-worker-' + 'z'.repeat(8_000) });
        for (let i = 0; i < 20; i += 1) {
          kdb.inTransaction(() => {
            kdb.raw
              .prepare(
                `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
                 VALUES ('agent1', 'worker1', 'worker_report', 'I5144', ?, 'now', ?, ?, ?)`,
              )
              .run(bigInternal, now + 10_000 + i, now + 10_000 + i, now + 10_000 + i);
            kdb.raw
              .prepare(`UPDATE actors SET updated_at = ? WHERE id = 'worker1'`)
              .run(now + 10_000 + i);
          });
          const res = await rawRequest(`${baseUrl}/api/issues/I5144?replies=none`, {
            headers: { 'Accept-Encoding': 'identity', 'If-None-Match': firstEtag },
          });
          assert.equal(res.status, 304, `iter ${i}: unrelated dv & internal worker inbox must preserve 304 hit`);
        }
        assert.equal(
          getDetailSpy.mock.callCount(),
          0,
          'GET /api/issues/:id?replies=none must hit response cache across unrelated dv bumps without calling getIssueDetail',
        );
        assert.equal(
          createHashSpy.mock.callCount(),
          0,
          'GET /api/issues/:id?replies=none must not SHA-256 hash internal worker inbox payloads on unrelated dv bumps',
        );
      } finally {
        getDetailSpy.mock.restore();
        createHashSpy.mock.restore();
      }

      // RYOW 1: Direct SQLite issue update
      kdb.raw.prepare(`UPDATE issues SET title = 'Perf target v2', updated_at = ? WHERE id = 'I5144'`).run(now + 20_000);
      const afterTitle = JSON.parse(
        (await rawRequest(`${baseUrl}/api/issues/I5144?replies=none`, { headers: { 'Accept-Encoding': 'identity' } })).body.toString('utf8'),
      ) as { title: string };
      assert.equal(afterTitle.title, 'Perf target v2');

      // RYOW 2: Direct SQLite Owner-visible reply insert (post-bodyTs with embed)
      const embedFile = path.join(workRoot, 'deliver', 'extra.md');
      fs.writeFileSync(embedFile, '# Extra', 'utf8');
      kdb.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('user', 'agent1', 'report', 'I5144', ?, 'now', ?, NULL, ?)`,
        )
        .run(JSON.stringify({ text: `Added ![[${embedFile}]]` }), now + 21_000, now + 21_000);
      const afterOwnerReply = JSON.parse(
        (await rawRequest(`${baseUrl}/api/issues/I5144?replies=none`, { headers: { 'Accept-Encoding': 'identity' } })).body.toString('utf8'),
      ) as { repliesTotal: number; unsyncedReplyArtifacts: Array<{ path: string }> };
      assert.equal(afterOwnerReply.repliesTotal, 2);
      assert.equal(afterOwnerReply.unsyncedReplyArtifacts.length, 1);

      // RYOW 3: In-place Owner-visible inbox payload edit (removing embed)
      kdb.raw
        .prepare(`UPDATE inbox SET payload = ? WHERE ref_id = 'I5144' AND target_actor_id = 'user' AND created_at = ?`)
        .run(JSON.stringify({ text: 'Edited without embed' }), now + 21_000);
      const afterEdit = JSON.parse(
        (await rawRequest(`${baseUrl}/api/issues/I5144?replies=none`, { headers: { 'Accept-Encoding': 'identity' } })).body.toString('utf8'),
      ) as { unsyncedReplyArtifacts: Array<{ path: string }> };
      assert.equal(afterEdit.unsyncedReplyArtifacts.length, 0);

      // RYOW 4: owner_requests insert & resolve
      kdb.raw
        .prepare(
          `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at)
           VALUES (999001, 'I5144', 1, 'agent1', 'Confirm deploy?', ?)`,
        )
        .run(now + 22_000);
      const afterReq = JSON.parse(
        (await rawRequest(`${baseUrl}/api/issues/I5144?replies=none`, { headers: { 'Accept-Encoding': 'identity' } })).body.toString('utf8'),
      ) as { openRequests: Array<{ requestRef: string }> };
      assert.equal(afterReq.openRequests.length, 1);
      kdb.raw.prepare(`UPDATE owner_requests SET resolved_at = ? WHERE inbox_seq = 999001`).run(now + 22_500);
      const afterReqResolve = JSON.parse(
        (await rawRequest(`${baseUrl}/api/issues/I5144?replies=none`, { headers: { 'Accept-Encoding': 'identity' } })).body.toString('utf8'),
      ) as { openRequests: Array<{ requestRef: string }> };
      assert.equal(afterReqResolve.openRequests.length, 0);

      // RYOW 5: owner_issue_state update
      kdb.raw
        .prepare(
          `INSERT OR REPLACE INTO owner_issue_state (issue_id, last_read_seq, last_read_at, manual_unread, tab_seen_json, updated_at, starred)
           VALUES ('I5144', 500, ?, 0, '{}', ?, 1)`,
        )
        .run(now + 23_000, now + 23_000);
      const afterState = JSON.parse(
        (await rawRequest(`${baseUrl}/api/issues/I5144?replies=none`, { headers: { 'Accept-Encoding': 'identity' } })).body.toString('utf8'),
      ) as { lastReadSeq: number; starred?: boolean };
      assert.equal(afterState.lastReadSeq, 500);

      // RYOW 6: issue_close_events insert
      kdb.raw
        .prepare(
          `INSERT INTO issue_close_events (issue_id, status, summary, closed_by, created_at)
           VALUES ('I5144', 'done', 'Shipped', 'agent1', ?)`,
        )
        .run(now + 24_000);
      const afterCloseEv = JSON.parse(
        (await rawRequest(`${baseUrl}/api/issues/I5144?replies=none`, { headers: { 'Accept-Encoding': 'identity' } })).body.toString('utf8'),
      ) as { latestCloseAt: number | null };
      assert.equal(afterCloseEv.latestCloseAt, now + 24_000);

      // RYOW 7: On-disk deliverable overwrite WITHOUT any SQLite write
      fs.writeFileSync(htmlFile, '<!doctype html><html><body>v2-updated-on-disk-no-db-write</body></html>', 'utf8');
      const afterDiskEdit = JSON.parse(
        (await rawRequest(`${baseUrl}/api/issues/I5144?replies=none`, { headers: { 'Accept-Encoding': 'identity' } })).body.toString('utf8'),
      ) as { files?: Array<{ hash?: string }> };
      assert.notEqual(afterDiskEdit.files?.[0]?.hash, hashV1);

      // RYOW 8: Late messages_meta step commit for replies=full
      kdb.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
           VALUES ('tool_i5144_1', 'agent1', 'turn-i5144-1', 'assistant', 'tool', 'ran check', 10, 0, ?, ?)`,
        )
        .run(now + 25_000, JSON.stringify({ tool: 'run_command', outcome: 'ok' }));
      const afterStepCommit = JSON.parse(
        (await rawRequest(`${baseUrl}/api/issues/I5144`, { headers: { 'Accept-Encoding': 'identity' } })).body.toString('utf8'),
      ) as { replies: Array<{ turnId?: string; steps?: Array<{ toolName?: string }> }> };
      const reportReply = afterStepCommit.replies.find((r) => r.turnId === 'turn-i5144-1');
      assert.ok(reportReply?.steps && reportReply.steps.length > 0, 'late messages_meta step commit must invalidate full issue detail cache');
    } finally {
      await gw.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
