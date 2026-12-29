import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  closeBrowserWithTimeout,
  isLocalChromiumAvailable,
  launchLocalChromium,
} from '../../../scripts/lib/playwright-resolver.ts';
import {
  DELIVERABLE_ARTIFACT_BASE_CSS,
  buildOfflineDeliverableHtml,
  probeDeliverableRawEtag,
  readDeliverableRawBytes,
  resolveBundledArtifactLibFile,
} from '../src/deliverables/readers.ts';
import { startGatewayStack } from './helpers/stack.ts';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../..');

const tempDirs: string[] = [];

function makeTempDir(prefix = 'leaf-offline-html-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function waitForStatSettle(ms = 65): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Offline self-contained HTML deliverable export', () => {
  it('injects DELIVERABLE_ARTIFACT_BASE_CSS and inlines /artifact-libs/chart.umd.js idempotently while ignoring comments, templates, and raw script text', () => {
    const chartPath = resolveBundledArtifactLibFile('/artifact-libs/chart.umd.js');
    assert.ok(chartPath, 'Expected bundled packages/gateway/assets/chart.umd.js to be resolved');
    const bundledChartJs = fs.readFileSync(chartPath, 'utf8');
    assert.ok(bundledChartJs.length > 50_000, 'Bundled chart.umd.js must be non-empty');

    const inputHtml = [
      '<!doctype html>',
      '<html>',
      '<!-- <head><style data-leaf-artifact-base></style><script src="/artifact-libs/chart.umd.js"></script></head> -->',
      '<head>',
      '  <meta charset="utf-8">',
      '  <title>Offline Chart Report</title>',
      '  <script id="chart-lib" src="/artifact-libs/chart.umd.js?v=1" defer crossorigin="anonymous" integrity="sha384-fake"></script>',
      '  <script type="application/json" src="/artifact-libs/chart.umd.js"></script>',
      '  <script src="/other/external.js"></script>',
      '</head>',
      '<body>',
      '  <template><script src="/artifact-libs/chart.umd.js"></script></template>',
      '  <textarea><script src="/artifact-libs/chart.umd.js"></script></textarea>',
      '  <script>const snippet = "<script src=\\"/artifact-libs/chart.umd.js\\"></script>";</script>',
      '  <canvas id="chart"></canvas>',
      '</body>',
      '</html>',
    ].join('\n');

    const exported = buildOfflineDeliverableHtml(inputHtml);
    assert.ok(
      exported.includes(`<style data-leaf-artifact-base>${DELIVERABLE_ARTIFACT_BASE_CSS}</style>`),
      'Must inject DELIVERABLE_ARTIFACT_BASE_CSS style tag',
    );
    const headIdx = exported.indexOf('<head>');
    const styleIdx = exported.indexOf('<style data-leaf-artifact-base>');
    assert.ok(styleIdx > headIdx, 'Base CSS style tag must be injected inside <head>');

    assert.ok(
      exported.includes('<script id="chart-lib" data-leaf-inlined-src="/artifact-libs/chart.umd.js">'),
      'Must inline /artifact-libs/chart.umd.js while keeping id and stripping src/defer/crossorigin/integrity',
    );
    assert.ok(exported.includes(bundledChartJs.slice(0, 128)), 'Must embed bundled chart.umd.js source');
    assert.ok(!exported.includes('integrity="sha384-fake"'), 'Must strip SRI integrity from inlined script');
    assert.ok(!exported.includes('crossorigin="anonymous"'), 'Must strip crossorigin from inlined script');

    // Non-JS script types, unrelated scripts, comments, template, textarea, and inline script string literals stay untouched.
    assert.ok(exported.includes('<script type="application/json" src="/artifact-libs/chart.umd.js"></script>'));
    assert.ok(exported.includes('<script src="/other/external.js"></script>'));
    assert.ok(exported.includes('<!-- <head><style data-leaf-artifact-base></style><script src="/artifact-libs/chart.umd.js"></script></head> -->'));
    assert.ok(exported.includes('<template><script src="/artifact-libs/chart.umd.js"></script></template>'));
    assert.ok(exported.includes('<textarea><script src="/artifact-libs/chart.umd.js"></script></textarea>'));
    assert.ok(exported.includes('const snippet = "<script src=\\"/artifact-libs/chart.umd.js\\"></script>";'));

    // Calling buildOfflineDeliverableHtml twice is strictly idempotent.
    assert.equal(buildOfflineDeliverableHtml(exported), exported);
  });

  it('preserves standards-mode <!doctype html> without <head>, respects existing data-leaf-artifact-base, and escapes </script / <!-- without mangling $&', () => {
    const fakeChartJs = 'window.Chart = function() { return "$& $$ </script> <!-- ok -->"; };';
    const noHeadHtml = "<!doctype html><body><script src='/artifact-libs/chart.umd.js'></script><h1>Hi</h1></body>";
    const exported = buildOfflineDeliverableHtml(noHeadHtml, { chartJsContent: fakeChartJs });

    assert.ok(
      exported.startsWith('<!doctype html>\n<style data-leaf-artifact-base>'),
      'Must insert base CSS after <!doctype html> so browsers stay in standards mode',
    );
    assert.ok(exported.includes('<\\/script>'), 'Must escape </script inside inlined JS');
    assert.ok(exported.includes('<\\!-- ok -->'), 'Must escape <!-- inside inlined JS');
    assert.ok(exported.includes('$& $$'), 'Must preserve regex replacement dollar sequences verbatim');

    const alreadyStyled = `<!doctype html><html><head><style data-leaf-artifact-base>.x{}</style></head><body><p>ok</p></body></html>`;
    assert.equal(buildOfflineDeliverableHtml(alreadyStyled), alreadyStyled);
  });

  it('readDeliverableRawBytes with offlineHtmlExport leaves disk file untouched, masks secrets, isolates ETags from raw reads, and preserves non-HTML bytes', async () => {
    const workRoot = makeTempDir('leaf-offline-dl-');
    const htmlPath = path.join(workRoot, 'report.html');
    const mdPath = path.join(workRoot, 'notes.md');
    const fakeSecret = `sk-${'a'.repeat(40)}`;
    const originalHtml = [
      '<!doctype html>',
      '<html><head><title>Metrics</title>',
      '<script src="/artifact-libs/chart.umd.js"></script>',
      '</head><body>',
      `<p>Token: ${fakeSecret}</p>`,
      '</body></html>',
    ].join('\n');
    const originalMd = '# Plain notes\nKeep bytes exact.\n';

    fs.writeFileSync(htmlPath, originalHtml, 'utf8');
    fs.writeFileSync(mdPath, originalMd, 'utf8');
    await waitForStatSettle();

    const opts = { roots: [workRoot] };
    const rawRead = readDeliverableRawBytes(htmlPath, opts);
    assert.equal(rawRead.ok, true);
    assert.ok(!rawRead.buffer.toString('utf8').includes('data-leaf-artifact-base'));

    const offlineOpts = { ...opts, offlineHtmlExport: true };
    const offlineRead = readDeliverableRawBytes(htmlPath, offlineOpts);
    assert.equal(offlineRead.ok, true);
    const offlineText = offlineRead.buffer.toString('utf8');
    assert.equal(offlineRead.mime, 'text/html; charset=utf-8');
    assert.ok(offlineText.includes(`<style data-leaf-artifact-base>${DELIVERABLE_ARTIFACT_BASE_CSS}</style>`));
    assert.ok(offlineText.includes('data-leaf-inlined-src="/artifact-libs/chart.umd.js"'));
    assert.ok(!offlineText.includes(fakeSecret), 'Must still mask secrets in offline HTML export');

    // Disk file must NEVER be mutated.
    assert.equal(fs.readFileSync(htmlPath, 'utf8'), originalHtml);

    // Raw and offline ETags must be distinct and independently cached.
    assert.notEqual(rawRead.etag, offlineRead.etag);
    const probedRaw = probeDeliverableRawEtag(htmlPath, opts);
    const probedOffline = probeDeliverableRawEtag(htmlPath, offlineOpts);
    assert.equal(probedRaw?.etag, rawRead.etag);
    assert.equal(probedOffline?.etag, offlineRead.etag);

    // Editing the file invalidates both caches cleanly.
    const updatedHtml = '<!doctype html><html><head></head><body><h1>Updated</h1></body></html>';
    fs.writeFileSync(htmlPath, updatedHtml, 'utf8');
    await waitForStatSettle();
    const offlineAfterEdit = readDeliverableRawBytes(htmlPath, offlineOpts);
    assert.equal(offlineAfterEdit.ok, true);
    assert.notEqual(offlineAfterEdit.etag, offlineRead.etag);
    assert.ok(offlineAfterEdit.buffer.toString('utf8').includes('<h1>Updated</h1>'));

    // Non-HTML files remain completely unaffected when offlineHtmlExport is enabled.
    const mdOffline = readDeliverableRawBytes(mdPath, { ...opts, offlineHtmlExport: true });
    assert.equal(mdOffline.ok, true);
    assert.equal(mdOffline.buffer.toString('utf8'), originalMd);
  });

  it('Chromium E2E: exported offline HTML renders design tokens and Chart.js canvas via bare file:// with zero network', async (t) => {
    const avail = isLocalChromiumAvailable({ repoRoot: REPO_ROOT });
    if (!avail.available) {
      t.skip(`[CAPABILITY_SKIP] Headless Chromium unavailable (${avail.reason})`);
      return;
    }

    const tmp = makeTempDir('leaf-offline-chromium-');
    const srcHtmlPath = path.join(tmp, 'source-report.html');
    const exportedHtmlPath = path.join(tmp, 'downloaded-offline.html');
    fs.writeFileSync(
      srcHtmlPath,
      [
        '<!doctype html>',
        '<html><head><meta charset="utf-8"><title>Offline Chart</title>',
        '<script src="/artifact-libs/chart.umd.js"></script>',
        '</head><body>',
        '<div class="leaf-metrics"><div class="leaf-metric"><div class="leaf-metric-label">Status</div><div class="leaf-metric-value">OK</div></div></div>',
        '<canvas id="c" width="320" height="180"></canvas>',
        '<script>',
        '  const ctx = document.getElementById("c").getContext("2d");',
        '  window.__chart = new Chart(ctx, { type: "bar", data: { labels: ["A", "B"], datasets: [{ label: "Score", data: [12, 24] }] }, options: { animation: false, responsive: false } });',
        '  window.__chartReady = true;',
        '</script>',
        '</body></html>',
      ].join('\n'),
      'utf8',
    );

    const dl = readDeliverableRawBytes(srcHtmlPath, { roots: [tmp], offlineHtmlExport: true });
    assert.equal(dl.ok, true);
    fs.writeFileSync(exportedHtmlPath, dl.buffer);

    const { browser } = await launchLocalChromium({ headless: true, repoRoot: REPO_ROOT });
    try {
      const page = await browser.newPage();
      await page.goto(pathToFileURL(exportedHtmlPath).href, { waitUntil: 'load' });
      await page.waitForFunction(() => (window as unknown as { __chartReady?: boolean }).__chartReady === true, { timeout: 10_000 });
      const evalRes = await page.evaluate(() => {
        const rootStyle = getComputedStyle(document.documentElement);
        const canvas = document.getElementById('c') as HTMLCanvasElement | null;
        return {
          accent: rootStyle.getPropertyValue('--accent').trim(),
          sheet: rootStyle.getPropertyValue('--sheet').trim(),
          chartType: typeof (window as unknown as { Chart?: unknown }).Chart,
          canvasWidth: canvas?.width ?? 0,
          canvasHeight: canvas?.height ?? 0,
        };
      });
      assert.ok(evalRes.accent.length > 0, 'Expected --accent token from injected DELIVERABLE_ARTIFACT_BASE_CSS');
      assert.ok(evalRes.sheet.length > 0, 'Expected --sheet token from injected DELIVERABLE_ARTIFACT_BASE_CSS');
      assert.equal(evalRes.chartType, 'function');
      assert.ok(evalRes.canvasWidth > 0 && evalRes.canvasHeight > 0);
    } finally {
      await closeBrowserWithTimeout(browser);
    }
  });

  it('HTTP route: /api/deliverables/:path/:rev/raw?download=1 serves self-contained offline HTML while bare /raw preserves exact raw bytes and isolated ETags', async (t) => {
    const fakeSecret = `sk-${'b'.repeat(40)}`;
    const originalHtml = [
      '<!doctype html>',
      '<html><head><meta charset="utf-8"><title>Route Offline Export</title>',
      '<script src="/artifact-libs/chart.umd.js"></script>',
      '</head><body>',
      `<h1>Live Report</h1><p>Secret: ${fakeSecret}</p>`,
      '</body></html>',
    ].join('\n');
    const originalMd = '# Raw Markdown\nByte-identical download.\n';

    let htmlPath = '';
    let mdPath = '';
    const stack = await startGatewayStack({
      prefix: 'leaf-offline-route-',
      createWorkDir: true,
      seed(db, paths) {
        htmlPath = path.join(paths.workDir, 'offline-report.html');
        mdPath = path.join(paths.workDir, 'notes.md');
        fs.writeFileSync(htmlPath, originalHtml, 'utf8');
        fs.writeFileSync(mdPath, originalMd, 'utf8');

        const now = Date.now();
        db.inTransaction(() => {
          db.raw
            .prepare(
              `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
               VALUES ('root', 'root', 'Master', NULL, NULL, 'idle', 'gemini-4-neon', ?, -1, 0, ?)`,
            )
            .run(paths.workDir, now);
          db.raw
            .prepare(
              `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
               VALUES ('m-html', 'root', 'assistant', 'message', ?, ?, ?),
                      ('m-md', 'root', 'assistant', 'message', ?, ?, ?)`,
            )
            .run(
              `Report [[${htmlPath}]]`,
              now - 1000,
              JSON.stringify({ to: 'user', kind: 'report' }),
              `Notes [[${mdPath}]]`,
              now - 500,
              JSON.stringify({ to: 'user', kind: 'report' }),
            );
        });
      },
    });
    t.after(stack.cleanup);
    await waitForStatSettle();

    const encodedHtml = encodeURIComponent(htmlPath);
    const encodedMd = encodeURIComponent(mdPath);
    const rawUrl = `${stack.baseUrl}/api/deliverables/${encodedHtml}/1/raw`;
    const downloadUrl = `${rawUrl}?download=1`;

    // 1. Bare /raw preserves raw HTML bytes (with secret masking, NO base CSS or inlined Chart.js)
    const rawRes = await fetch(rawUrl);
    assert.equal(rawRes.status, 200);
    const rawBody = await rawRes.text();
    const rawEtag = rawRes.headers.get('etag');
    assert.ok(rawEtag, 'Expected ETag on bare /raw');
    assert.ok(rawBody.includes('<script src="/artifact-libs/chart.umd.js"></script>'));
    assert.ok(!rawBody.includes('data-leaf-artifact-base'));
    assert.ok(!rawBody.includes('data-leaf-inlined-src'));
    assert.ok(!rawBody.includes(fakeSecret), 'Must mask secrets on bare /raw');

    // 2. ?download=1 serves self-contained offline HTML with attachment disposition and distinct ETag
    const dlRes = await fetch(downloadUrl);
    assert.equal(dlRes.status, 200);
    assert.match(dlRes.headers.get('content-disposition') ?? '', /^attachment;/i);
    assert.equal(dlRes.headers.get('content-type'), 'text/html; charset=utf-8');
    const dlBody = await dlRes.text();
    const dlEtag = dlRes.headers.get('etag');
    assert.ok(dlEtag, 'Expected ETag on ?download=1');
    assert.notEqual(dlEtag, rawEtag, 'Offline HTML ETag must differ from raw ETag');
    assert.ok(dlBody.includes(`<style data-leaf-artifact-base>${DELIVERABLE_ARTIFACT_BASE_CSS}</style>`));
    assert.ok(dlBody.includes('data-leaf-inlined-src="/artifact-libs/chart.umd.js"'));
    assert.ok(!dlBody.includes(fakeSecret), 'Must mask secrets in offline HTML download');
    assert.equal(fs.readFileSync(htmlPath, 'utf8'), originalHtml, 'Disk HTML file must stay untouched');

    // 3. If-None-Match cache isolation between raw and ?download=1
    const dlWithRawEtag = await fetch(downloadUrl, { headers: { 'If-None-Match': rawEtag! } });
    assert.equal(dlWithRawEtag.status, 200, 'raw ETag must NOT satisfy ?download=1 conditional request');
    const dlWithOfflineEtag = await fetch(downloadUrl, { headers: { 'If-None-Match': dlEtag! } });
    assert.equal(dlWithOfflineEtag.status, 304, 'offline ETag must return 304 on ?download=1');

    const rawWithOfflineEtag = await fetch(rawUrl, { headers: { 'If-None-Match': dlEtag! } });
    assert.equal(rawWithOfflineEtag.status, 200, 'offline ETag must NOT satisfy bare /raw conditional request');
    const rawWithRawEtag = await fetch(rawUrl, { headers: { 'If-None-Match': rawEtag! } });
    assert.equal(rawWithRawEtag.status, 304, 'raw ETag must return 304 on bare /raw');

    // 4. Non-HTML ?download=1 remains byte-identical
    const mdRes = await fetch(`${stack.baseUrl}/api/deliverables/${encodedMd}/1/raw?download=1`);
    assert.equal(mdRes.status, 200);
    assert.match(mdRes.headers.get('content-disposition') ?? '', /^attachment;/i);
    assert.equal(await mdRes.text(), originalMd);
  });
});
