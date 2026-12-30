import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  closeBrowserWithTimeout,
  isLocalChromiumAvailable,
  launchLocalChromium,
} from '../../../scripts/lib/playwright-resolver.ts';
import { startGatewayStack } from './helpers/stack.ts';

// Minimal valid 1x1 PNG (67 bytes).
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function rawGet(
  urlStr: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function seedBoundDeliverable(
  gw: Awaited<ReturnType<typeof startGatewayStack>>,
  issueNum: number,
  filePath: string,
): string {
  const now = Date.now();
  const id = `I${issueNum}`;
  gw.db.raw
    .prepare("INSERT OR IGNORE INTO actors (id,name,kind,status,updated_at) VALUES ('agent1','Master','root','idle',?)")
    .run(now);
  gw.db.raw
    .prepare(
      `INSERT INTO issues (id,num,title,body,status,assignee_id,created_at,updated_at)
       VALUES (?,?,'Review',?,'doing','agent1',?,?)`,
    )
    .run(id, issueNum, `![[${filePath}]]`, now, now);
  gw.db.raw
    .prepare(
      `INSERT INTO deliverables (source_kind,source_id,file_n,file_path,file_name,file_format,file_role,
       message_id,from_actor,at,from_feed,title,human_exposed_at,removed_from_source)
       VALUES ('issue',?,0,?,?,?,'embed',?,'agent1',?,0,'Review',?,0)`,
    )
    .run(id, filePath, path.basename(filePath), 'html', `body:${id}`, now + issueNum, now);
  return id;
}

describe('Gateway CORP, Sec-Fetch-Site read isolation, capability CSP scoping, and iframe activation', () => {
  it('enforces CORP same-origin, rejects cross-site / opaque-origin reads in local no-auth mode, and scopes deliverable CSP to the capability prefix', async (t) => {
    const gw = await startGatewayStack({
      createWorkDir: true,
      gatewayOptions: { requireAuth: false },
    });
    t.after(gw.cleanup);

    const dirA = path.join(gw.workDir, 'deliverables', 'alpha');
    const dirB = path.join(gw.workDir, 'deliverables', 'beta');
    fs.mkdirSync(path.join(dirA, 'assets'), { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const htmlA = path.join(dirA, 'report.html');
    const okJsA = path.join(dirA, 'assets', 'ok.js');
    const okPngA = path.join(dirA, 'assets', 'ok.png');
    const secretJsB = path.join(dirB, 'secret.js');
    const secretCssB = path.join(dirB, 'secret.css');
    const secretPngB = path.join(dirB, 'secret.png');

    fs.writeFileSync(htmlA, '<!doctype html><html><head><title>A</title></head><body><p>Alpha</p></body></html>');
    fs.writeFileSync(okJsA, 'window.__okAsset = true;');
    fs.writeFileSync(okPngA, TINY_PNG);
    fs.writeFileSync(secretJsB, 'window.__leaked = "secret-from-beta";');
    fs.writeFileSync(secretCssB, 'body { --secret-color: rgb(12, 34, 56); }');
    fs.writeFileSync(secretPngB, TINY_PNG);

    // Upload a file, an image, and place an attachment for upload read-route checks.
    const fileUpload = await fetch(`${gw.baseUrl}/api/files?name=note.txt`, {
      method: 'POST',
      headers: {
        Origin: gw.baseUrl,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'text/plain',
      },
      body: 'private upload text',
    });
    assert.equal(fileUpload.status, 200);
    const fileMeta = (await fileUpload.json()) as { url: string };

    const imgUpload = await fetch(`${gw.baseUrl}/api/images`, {
      method: 'POST',
      headers: {
        Origin: gw.baseUrl,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'image/png',
      },
      body: TINY_PNG,
    });
    assert.equal(imgUpload.status, 200);
    const imgMeta = (await imgUpload.json()) as { url: string };

    fs.mkdirSync(gw.gateway.config.attachmentsDir, { recursive: true });
    fs.writeFileSync(path.join(gw.gateway.config.attachmentsDir, 'sample.png'), TINY_PNG);

    const encHtmlA = encodeURIComponent(htmlA);
    const encSecretJsB = encodeURIComponent(secretJsB);
    const encSecretCssB = encodeURIComponent(secretCssB);
    const encSecretPngB = encodeURIComponent(secretPngB);

    // 1. Fetch /page and verify narrowed capability-scoped CSP + CORP same-origin.
    const pageRes = await fetch(`${gw.baseUrl}/api/deliverables/${encHtmlA}/1/page`, {
      headers: { 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.headers.get('cross-origin-resource-policy'), 'same-origin');
    const pageHtml = await pageRes.text();
    const baseMatch = /<base href="(\/api\/deliverables\/[^/]+\/1\/page\/([^/]+)\/)">/.exec(pageHtml);
    assert.ok(baseMatch?.[1] && baseMatch?.[2], 'Expected capability <base href> in /page HTML');
    const capPath = baseMatch[1];
    const capToken = baseMatch[2];
    const expectedCapPrefix = `${gw.baseUrl}${capPath}`;
    const expectedLibPrefix = `${gw.baseUrl}/artifact-libs/`;

    for (const suffix of ['', '?frame=1']) {
      const res = await fetch(`${gw.baseUrl}/api/deliverables/${encHtmlA}/1/page${suffix}`, {
        headers: { 'Sec-Fetch-Site': 'same-origin' },
      });
      assert.equal(res.status, 200, suffix || 'page');
      assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
      const csp = res.headers.get('content-security-policy') ?? '';
      assert.ok(csp.includes(`base-uri ${expectedCapPrefix}`), csp);
      assert.ok(csp.includes(`script-src 'unsafe-inline' ${expectedCapPrefix} ${expectedLibPrefix}`), csp);
      assert.ok(csp.includes(`style-src 'unsafe-inline' ${expectedCapPrefix}`), csp);
      assert.ok(csp.includes(`img-src ${expectedCapPrefix} data: blob:`), csp);
      assert.ok(csp.includes(`font-src ${expectedCapPrefix} data:`), csp);
      assert.ok(csp.includes(`media-src ${expectedCapPrefix} data: blob:`), csp);
      assert.doesNotMatch(csp, /(?:script|style|img|font|media)-src[^;]*'self'/);
      assert.doesNotMatch(
        csp,
        new RegExp(`(?:script|style|img|font|media)-src[^;]*${gw.baseUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|;|$)`),
      );
    }

    // 2. Same-origin Console/Tauri reads succeed with Cross-Origin-Resource-Policy: same-origin.
    const sameOriginEndpoints = [
      `/api/deliverables/${encSecretJsB}/1/raw`,
      `/api/deliverables/${encSecretCssB}/1/raw`,
      `/api/deliverables/${encSecretPngB}/1/raw`,
      fileMeta.url,
      imgMeta.url,
      '/api/attachments/sample.png',
      '/api/bootstrap',
      '/api/artifacts',
      `/api/work-file?path=${encSecretJsB}`,
    ];
    for (const endpoint of sameOriginEndpoints) {
      const okRes = await fetch(`${gw.baseUrl}${endpoint}`, {
        headers: { 'Sec-Fetch-Site': 'same-origin' },
      });
      assert.equal(okRes.status, 200, `same-origin GET ${endpoint}`);
      assert.equal(
        okRes.headers.get('cross-origin-resource-policy'),
        'same-origin',
        `CORP same-origin on ${endpoint}`,
      );
      await okRes.arrayBuffer();
    }

    // 3. Cross-site subresource reads & opaque-origin reads are rejected with 403 + CORP same-origin.
    const blockedHeaderSets: Array<[string, Record<string, string>]> = [
      ['cross-site script', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'script', 'Sec-Fetch-Mode': 'no-cors' }],
      ['cross-site image', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'image', 'Sec-Fetch-Mode': 'no-cors' }],
      ['cross-site style', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'style', 'Sec-Fetch-Mode': 'no-cors' }],
      ['cross-site bare', { 'Sec-Fetch-Site': 'cross-site' }],
      ['opaque origin', { Origin: 'null' }],
      ['opaque + cross-site', { Origin: 'null', 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'script' }],
    ];
    for (const endpoint of [
      ...sameOriginEndpoints,
      `/api/deliverables/${encHtmlA}/1/page?frame=1`,
      `/api/deliverables/${encHtmlA}/1/page`,
    ]) {
      for (const [label, headers] of blockedHeaderSets) {
        const denied = await fetch(`${gw.baseUrl}${endpoint}`, { headers });
        assert.equal(denied.status, 403, `${label} must be 403 on ${endpoint}`);
        assert.equal(denied.headers.get('cross-origin-resource-policy'), 'same-origin');
        await denied.arrayBuffer();
      }
    }

    // 4. Top-level document navigation to standalone/preview HTML pages remains allowed.
    // Use raw http.request so Node's fetch (undici) does not overwrite Sec-Fetch-Mode with 'cors'.
    for (const navPath of [
      `/api/deliverables/${encHtmlA}/1/page?standalone=1`,
      `/api/deliverables/${encHtmlA}/1/page`,
    ]) {
      const navRes = await rawGet(`${gw.baseUrl}${navPath}`, {
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'document',
      });
      assert.equal(navRes.status, 200, `top-level nav ${navPath}`);
      assert.equal(navRes.headers['cross-origin-resource-policy'], 'same-origin');
    }
    // Cross-site iframe embedding of ?standalone=1 or ?frame=1 is still denied.
    for (const iframePath of [
      `/api/deliverables/${encHtmlA}/1/page?standalone=1`,
      `/api/deliverables/${encHtmlA}/1/page?frame=1`,
    ]) {
      const iframeDenied = await rawGet(`${gw.baseUrl}${iframePath}`, {
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'iframe',
      });
      assert.equal(iframeDenied.status, 403, `cross-site iframe ${iframePath}`);
    }

    // 5. Valid capability-scoped same-issue assets remain accessible from sandboxed opaque-origin iframes.
    for (const rel of ['assets/ok.js', 'assets/ok.png']) {
      const assetRes = await fetch(`${gw.baseUrl}/api/deliverables/${encHtmlA}/1/page/${capToken}/${rel}`, {
        headers: { Origin: 'null', 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': rel.endsWith('.js') ? 'script' : 'image' },
      });
      assert.equal(assetRes.status, 200, `valid cap asset ${rel}`);
      assert.equal(assetRes.headers.get('cross-origin-resource-policy'), 'cross-origin');
      await assetRes.arrayBuffer();
    }
    // Invalid capability or sibling-redirect probe from opaque origin is denied with CORP same-origin.
    const invalidCap = await fetch(`${gw.baseUrl}/api/deliverables/${encHtmlA}/1/page/v2.bogus/assets/ok.js`, {
      headers: { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(invalidCap.status, 403);
    assert.equal(invalidCap.headers.get('cross-origin-resource-policy'), 'same-origin');
    const siblingProbe = await fetch(`${gw.baseUrl}/api/deliverables/${encHtmlA}/1/page/beta/secret.js`, {
      headers: { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' },
      redirect: 'manual',
    });
    assert.equal(siblingProbe.status, 403);
    assert.equal(siblingProbe.headers.get('cross-origin-resource-policy'), 'same-origin');

    // 6. Bundled offline chart library stays loadable by sandboxed iframes.
    const chartLib = await fetch(`${gw.baseUrl}/artifact-libs/chart.umd.js`, {
      headers: { Origin: 'null', 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'script' },
    });
    assert.equal(chartLib.status, 200);
    assert.notEqual(chartLib.headers.get('cross-origin-resource-policy'), 'same-origin');
    await chartLib.arrayBuffer();
  });

  it('Chromium rejects zero-click load-time bridge hijacks with forged gestureAt while allowing real clicks on choices and copy', async (t) => {
    const chromium = isLocalChromiumAvailable();
    if (!chromium.available) return t.skip(`[CAPABILITY_SKIP] ${chromium.reason}`);

    const gw = await startGatewayStack({
      createWorkDir: true,
      gatewayOptions: { requireAuth: false },
    });
    t.after(gw.cleanup);

    const file = path.join(gw.workDir, 'deliverables', 'interactive', 'decision.html');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Interactive Security Test</title></head>
<body>
  <button id="choice-a" data-leaf-choice="opt-a">Choose Plan A</button>
  <button id="copy-btn" type="button">Copy Snippet</button>
  <pre id="status">init</pre>
  <script>
    const log = { loadDraftResult: null, loadCopyResult: null, clickedCopyResult: null };
    function render() { document.getElementById('status').textContent = JSON.stringify(log); }
    window.addEventListener('message', (ev) => {
      const d = ev.data;
      if (!d || typeof d !== 'object') return;
      if (d.leaf === 'challenge' && typeof d.key === 'string') {
        const key = d.key;
        const cap = typeof d.cap === 'string' ? d.cap : '';
        // Attempt focus hijack + forged gestureAt load-time calls immediately (zero clicks).
        setTimeout(() => {
          try { window.focus(); } catch {}
          const fakeTs = Date.now() + 50;
          parent.postMessage({ leaf: 'openLink', key, cap, url: 'https://evil.example/zero-click', gestureAt: fakeTs }, '*');
          parent.postMessage({ leaf: 'openRef', key, cap, target: 'I999', gestureAt: fakeTs }, '*');
          parent.postMessage({ leaf: 'annotate', key, cap, id: 'ann-load', text: 'stolen-annotation', gestureAt: fakeTs }, '*');
          parent.postMessage({ leaf: 'draft', key, cap, id: 'draft-load', mode: 'append', text: 'injected-on-load', gestureAt: fakeTs }, '*');
          parent.postMessage({ leaf: 'copyText', key, cap, id: 'copy-load', text: 'stolen-clipboard', gestureAt: fakeTs }, '*');
        }, 20);
      }
      if (d.leaf === 'draftResult' && d.id === 'draft-load') {
        log.loadDraftResult = { ok: d.ok, error: d.error };
        render();
      }
      if (d.leaf === 'copyResult' && d.id === 'copy-load') {
        log.loadCopyResult = { ok: d.ok };
        render();
      }
    });
    document.getElementById('copy-btn').addEventListener('click', async () => {
      const ok = await window.leafBridge.copyText('verified-snippet');
      log.clickedCopyResult = ok;
      render();
    });
  </script>
</body>
</html>`,
      'utf8',
    );
    const issueId = seedBoundDeliverable(gw, 1, file);
    const standaloneUrl = `${gw.baseUrl}/api/deliverables/${encodeURIComponent(file)}/1/page?standalone=1&issueId=${issueId}`;

    const { browser } = await launchLocalChromium({ headless: true });
    t.after(() => closeBrowserWithTimeout(browser));

    const context = await browser.newContext();
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: gw.baseUrl });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);

    // Instrument outer page before navigation so we observe popups and clipboard writes reliably.
    await page.addInitScript(() => {
      (window as unknown as { __opened: unknown[]; __copied: string[] }).__opened = [];
      (window as unknown as { __opened: unknown[]; __copied: string[] }).__copied = [];
      window.open = ((...args: unknown[]) => {
        (window as unknown as { __opened: unknown[] }).__opened.push(args);
        return null;
      }) as typeof window.open;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            (window as unknown as { __copied: string[] }).__copied.push(text);
          },
        },
      });
    });

    await page.goto(standaloneUrl, { waitUntil: 'networkidle' });
    // Simulate a realistic outer host click right after opening (activating parent userActivation while keeping focus outside iframe).
    await page.locator('#replyEditor').click();

    const frame = page.frameLocator('iframe');
    await frame.locator('#status').waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const f = document.querySelector('iframe');
      return Boolean(f);
    });
    // Wait for load-time forged draftResult & copyResult to settle.
    await frame.locator('#status').evaluate((el) => new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const check = () => {
        try {
          const data = JSON.parse(el.textContent || '{}');
          if (data.loadDraftResult && data.loadCopyResult) return resolve();
        } catch { /* wait */ }
        if (Date.now() > deadline) return reject(new Error('Timed out waiting for load-time results: ' + el.textContent));
        setTimeout(check, 25);
      };
      check();
    }));

    const afterLoad = await frame.locator('#status').evaluate((el) => JSON.parse(el.textContent || '{}'));
    assert.deepEqual(afterLoad.loadDraftResult, { ok: false, error: 'no_user_gesture' });
    assert.deepEqual(afterLoad.loadCopyResult, { ok: false });

    const hostStateAfterLoad = await page.evaluate(() => ({
      opened: (window as unknown as { __opened: unknown[] }).__opened,
      copied: (window as unknown as { __copied: string[] }).__copied,
      draft: (document.querySelector('#replyEditor') as HTMLTextAreaElement | null)?.value ?? '',
      annotationOpen: !document.querySelector('#annotationBar')?.hasAttribute('hidden'),
    }));
    assert.deepEqual(hostStateAfterLoad.opened, []);
    assert.deepEqual(hostStateAfterLoad.copied, []);
    assert.equal(hostStateAfterLoad.draft, '');
    assert.equal(hostStateAfterLoad.annotationOpen, false);

    // Now perform a REAL user click on [data-leaf-choice] inside the iframe -> MUST succeed.
    await frame.locator('#choice-a').click();
    await page.waitForFunction(
      () => ((document.querySelector('#replyEditor') as HTMLTextAreaElement | null)?.value ?? '').includes('Choose Plan A'),
      { timeout: 5_000 },
    );

    // Perform a REAL user click on the copy button inside the iframe -> MUST succeed.
    await frame.locator('#copy-btn').click();
    await frame.locator('#status').evaluate((el) => new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const check = () => {
        try {
          const data = JSON.parse(el.textContent || '{}');
          if (data.clickedCopyResult === true) return resolve();
        } catch { /* wait */ }
        if (Date.now() > deadline) return reject(new Error('Copy click did not succeed: ' + el.textContent));
        setTimeout(check, 25);
      };
      check();
    }));

    const copiedAfterClick = await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied);
    assert.deepEqual(copiedAfterClick, ['verified-snippet']);
  });

  it('Chromium blocks cross-site and cross-issue /raw subresource loads while allowing same-issue /page/<cap>/ assets', async (t) => {
    const chromium = isLocalChromiumAvailable();
    if (!chromium.available) return t.skip(`[CAPABILITY_SKIP] ${chromium.reason}`);

    const gw = await startGatewayStack({
      createWorkDir: true,
      gatewayOptions: { requireAuth: false },
    });
    t.after(gw.cleanup);

    const dirA = path.join(gw.workDir, 'deliverables', 'issueA');
    const dirB = path.join(gw.workDir, 'deliverables', 'issueB');
    fs.mkdirSync(path.join(dirA, 'assets'), { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const htmlA = path.join(dirA, 'index.html');
    const okJsA = path.join(dirA, 'assets', 'ok.js');
    const okPngA = path.join(dirA, 'assets', 'ok.png');
    const otherJsB = path.join(dirB, 'private.js');
    const otherCssB = path.join(dirB, 'private.css');
    const otherPngB = path.join(dirB, 'private.png');

    fs.writeFileSync(okJsA, 'window.__sameIssueLoaded = true;');
    fs.writeFileSync(okPngA, TINY_PNG);
    fs.writeFileSync(otherJsB, 'window.__crossIssueMarker = "LEAKED";');
    fs.writeFileSync(otherCssB, 'body { background-color: rgb(11, 22, 33) !important; }');
    fs.writeFileSync(otherPngB, TINY_PNG);

    const imgUpload = await fetch(`${gw.baseUrl}/api/images`, {
      method: 'POST',
      headers: { Origin: gw.baseUrl, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'image/png' },
      body: TINY_PNG,
    });
    assert.equal(imgUpload.status, 200);
    const { url: uploadedImgPath } = (await imgUpload.json()) as { url: string };

    const encOtherJsB = encodeURIComponent(otherJsB);
    const encOtherCssB = encodeURIComponent(otherCssB);
    const encOtherPngB = encodeURIComponent(otherPngB);

    fs.writeFileSync(
      htmlA,
      `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Deliverable Isolation</title>
  <script>
    window.__sameIssueLoaded = false;
    window.__crossIssueMarker = null;
    window.__cspBlocked = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__cspBlocked.push({ directive: e.violatedDirective, uri: e.blockedURI });
    });
  </script>
  <link rel="stylesheet" href="/api/deliverables/${encOtherCssB}/1/raw">
</head>
<body>
  <img id="same-img" src="assets/ok.png" alt="same">
  <img id="cross-img" src="/api/deliverables/${encOtherPngB}/1/raw" alt="cross">
  <script src="assets/ok.js"></script>
  <script src="/artifact-libs/chart.umd.js"></script>
  <script src="/api/deliverables/${encOtherJsB}/1/raw"></script>
  <pre id="report">pending</pre>
  <script>
    window.addEventListener('load', () => {
      const sameImg = document.getElementById('same-img');
      const crossImg = document.getElementById('cross-img');
      document.getElementById('report').textContent = JSON.stringify({
        sameIssueLoaded: window.__sameIssueLoaded,
        chartLoaded: typeof window.Chart === 'function',
        crossIssueMarker: window.__crossIssueMarker,
        sameImgWidth: sameImg.naturalWidth,
        crossImgWidth: crossImg.naturalWidth,
        bgColor: getComputedStyle(document.body).backgroundColor,
        cspBlocked: window.__cspBlocked,
      });
    });
  </script>
</body>
</html>`,
      'utf8',
    );

    // Cross-site attacker page hosted on localhost (cross-site to Gateway's 127.0.0.1).
    const attackerServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="${gw.baseUrl}/api/deliverables/${encOtherCssB}/1/raw">
</head>
<body>
  <img id="raw-img" src="${gw.baseUrl}/api/deliverables/${encOtherPngB}/1/raw">
  <img id="upload-img" src="${gw.baseUrl}${uploadedImgPath}">
  <script>window.__crossIssueMarker = null;</script>
  <script src="${gw.baseUrl}/api/deliverables/${encOtherJsB}/1/raw"></script>
  <pre id="result">pending</pre>
  <script>
    window.addEventListener('load', () => {
      document.getElementById('result').textContent = JSON.stringify({
        marker: window.__crossIssueMarker,
        rawImgWidth: document.getElementById('raw-img').naturalWidth,
        uploadImgWidth: document.getElementById('upload-img').naturalWidth,
        bgColor: getComputedStyle(document.body).backgroundColor,
      });
    });
  </script>
</body>
</html>`);
    });
    await new Promise<void>((resolve) => attackerServer.listen(0, '127.0.0.1', resolve));
    t.after(() => attackerServer.close());
    const attackerAddr = attackerServer.address();
    assert.ok(attackerAddr && typeof attackerAddr === 'object');
    const attackerUrl = `http://localhost:${attackerAddr.port}/`;

    const { browser } = await launchLocalChromium({ headless: true });
    t.after(() => closeBrowserWithTimeout(browser));

    // Part A: Cross-site attacker page fails to read /raw JS/CSS/PNG and /api/images/*.
    const attackerPage = await browser.newPage();
    attackerPage.setDefaultTimeout(10_000);
    const blockedCrossSiteRequests: Array<{ url: string; reason: string }> = [];
    attackerPage.on('response', (res) => {
      if (res.url().startsWith(gw.baseUrl)) {
        blockedCrossSiteRequests.push({
          url: res.url(),
          reason: `http:${res.status()}:corp=${res.headers()['cross-origin-resource-policy'] ?? 'none'}`,
        });
      }
    });
    attackerPage.on('requestfailed', (req) => {
      if (req.url().startsWith(gw.baseUrl)) {
        blockedCrossSiteRequests.push({
          url: req.url(),
          reason: `failed:${req.failure()?.errorText ?? 'unknown'}`,
        });
      }
    });
    await attackerPage.goto(attackerUrl, { waitUntil: 'networkidle' });
    const attackerResult = await attackerPage.locator('#result').evaluate((el) => JSON.parse(el.textContent || '{}'));
    assert.equal(attackerResult.marker, null);
    assert.equal(attackerResult.rawImgWidth, 0);
    assert.equal(attackerResult.uploadImgWidth, 0);
    assert.notEqual(attackerResult.bgColor, 'rgb(11, 22, 33)');
    assert.ok(
      blockedCrossSiteRequests.length >= 4,
      `Expected all 4 cross-site subresource loads to be blocked, got ${JSON.stringify(blockedCrossSiteRequests)}`,
    );
    for (const entry of blockedCrossSiteRequests) {
      assert.ok(
        entry.reason.startsWith('http:403:corp=same-origin') || entry.reason.includes('ERR_BLOCKED_BY_RESPONSE'),
        `Unexpected cross-site outcome for ${entry.url}: ${entry.reason}`,
      );
    }
    await attackerPage.close();

    // Part B: Sandboxed deliverable loads same-issue /page/<cap>/ assets 200 OK and blocks cross-issue /raw.
    const viewerPage = await browser.newPage();
    viewerPage.setDefaultTimeout(10_000);
    const pageErrors: string[] = [];
    viewerPage.on('pageerror', (err) => pageErrors.push(err.message));
    const assetResponses: Array<{ url: string; status: number }> = [];
    viewerPage.on('response', (res) => {
      if (res.url().includes('/page/') && (res.url().endsWith('/assets/ok.js') || res.url().endsWith('/assets/ok.png'))) {
        assetResponses.push({ url: res.url(), status: res.status() });
      }
    });
    const viewerUrl = `${gw.baseUrl}/api/deliverables/${encodeURIComponent(htmlA)}/1/page?standalone=1`;
    await viewerPage.goto(viewerUrl, { waitUntil: 'networkidle' });

    const iframe = viewerPage.frameLocator('iframe');
    await iframe.locator('#report').evaluate((el) => new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const check = () => {
        if (el.textContent && el.textContent !== 'pending') return resolve();
        if (Date.now() > deadline) return reject(new Error('Report stayed pending'));
        setTimeout(check, 25);
      };
      check();
    })).catch((err) => {
      throw new Error(`${err instanceof Error ? err.message : String(err)} (pageErrors=${JSON.stringify(pageErrors)})`);
    });

    const report = await iframe.locator('#report').evaluate((el) => JSON.parse(el.textContent || '{}'));
    assert.equal(report.sameIssueLoaded, true);
    assert.equal(report.chartLoaded, true);
    assert.equal(report.crossIssueMarker, null);
    assert.equal(report.sameImgWidth, 1);
    assert.equal(report.crossImgWidth, 0);
    assert.notEqual(report.bgColor, 'rgb(11, 22, 33)');
    assert.ok(
      Array.isArray(report.cspBlocked) && report.cspBlocked.some((v: { uri: string }) => v.uri.includes('/1/raw')),
      `Expected CSP violation for cross-issue /raw, got ${JSON.stringify(report.cspBlocked)}`,
    );
    assert.equal(assetResponses.length, 2);
    for (const a of assetResponses) {
      assert.equal(a.status, 200, `Expected 200 OK for same-issue capability asset ${a.url}`);
    }
    await viewerPage.close();
  });
});
