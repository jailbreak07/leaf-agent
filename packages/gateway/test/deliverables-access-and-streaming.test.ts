import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { describe, it, mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  closeBrowserWithTimeout,
  isLocalChromiumAvailable,
  launchLocalChromium,
} from '../../../scripts/lib/playwright-resolver.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import {
  DELIVERABLE_ARTIFACT_BASE_CSS as PLATFORM_DELIVERABLE_ARTIFACT_BASE_CSS,
  DELIVERABLE_BASE_RULES as PLATFORM_DELIVERABLE_BASE_RULES,
  DELIVERABLE_FALLBACK_TOKENS as PLATFORM_DELIVERABLE_FALLBACK_TOKENS,
  managedReportWorkspace,
} from '../../platform/src/index.ts';
import { loadGatewayConfig } from '../src/config.ts';
import {
  DEFAULT_DELIVERABLE_CAP_TTL_MS,
  DELIVERABLE_RAW_MAX_BYTES,
  WORK_FILE_MAX_BYTES,
  checkDeliverablePageAssetPath,
  computeDeliverableCap,
  extractFileLinksFromText,
  inferAssetMime,
  inferFileFormat,
  inspectDeliverableMeta,
  parseAndVerifyDeliverableCap,
  probeDeliverableHtmlPageEtag,
  probeDeliverablePageAssetEtag,
  probeDeliverableRawEtag,
  readDeliverableFileView,
  readDeliverableHtmlPage,
  readDeliverablePageAsset,
  readDeliverableRawBytes,
  readWorkFileView,
} from '../src/deliverables.ts';
import {
  DELIVERABLE_ARTIFACT_BASE_CSS,
  DELIVERABLE_BASE_RULES,
  DELIVERABLE_FALLBACK_TOKENS,
  createDeliverableInspectSession,
  injectDeliverablePageBaseAndCss,
  openDeliverablePageAssetStream,
  openDeliverableRawStream,
} from '../src/deliverables/readers.ts';
import { DELIVERABLE_BINARY_STREAM_MAX_BYTES } from '../src/deliverables/types.ts';
import { startGateway, type GatewayServerOptions } from '../src/index.ts';
import { verifyDeliverableCap } from '../src/routes/deliverables-page.ts';
import { DELIVERABLE_PDF_INLINE_CSP } from '../src/routes/deliverables.ts';
import { extractCookiePair } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeHomeEnv as makeEnv, makeTmpDir } from './helpers/tmp.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function expectedDeliverablePageCsp(origin: string, encodedPath: string, version: number, cap: string): string {
  const capPrefix = `${origin}/api/deliverables/${encodedPath}/${version}/page/${cap}/`;
  const libPrefix = `${origin}/artifact-libs/`;
  return `sandbox allow-scripts allow-downloads; default-src 'none'; base-uri ${capPrefix}; script-src 'unsafe-inline' ${capPrefix} ${libPrefix}; style-src 'unsafe-inline' ${capPrefix}; img-src ${capPrefix} data: blob:; font-src ${capPrefix} data:; media-src ${capPrefix} data: blob:; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; worker-src 'none'; frame-ancestors 'self'`;
}

const CONSOLE_CAP_PATH_RE = /^\/api\/deliverables\/[^/]+\/\d+\/page\/([A-Za-z0-9._-]+)\/$/;

const waitForStatSettle = () => delay(65);

function extractBaseCap(html: string): string {
  const m = /<base href="([^"]+)">/.exec(html);
  assert.ok(m?.[1], 'Expected <base href="..."> in /page HTML');
  const capMatch = CONSOLE_CAP_PATH_RE.exec(m[1]);
  assert.ok(capMatch?.[1], `Expected <base href> to match Console cap pattern, got: ${m[1]}`);
  return capMatch[1];
}

function rawHttpRequest(
  urlStr: string,
  opts: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer; sha256: string; byteLength: number }> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method: opts.method ?? 'GET',
        headers: { 'Accept-Encoding': 'identity', ...opts.headers },
      },
      (res) => {
        const hasher = crypto.createHash('sha256');
        const keepBody = Number(res.headers['content-length'] ?? 0) <= 2 * 1024 * 1024;
        const chunks: Buffer[] = [];
        let byteLength = 0;
        res.on('data', (chunk: Buffer) => {
          hasher.update(chunk);
          byteLength += chunk.byteLength;
          if (keepBody && byteLength <= 2 * 1024 * 1024) chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: keepBody ? Buffer.concat(chunks) : Buffer.alloc(0),
            sha256: hasher.digest('hex'),
            byteLength,
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function createSyntheticSparseBinary(filePath: string, totalBytes: number): { head: Buffer; tail: Buffer } {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const head = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x41, 0x49, 0x02, 0x00]);
  const tail = Buffer.from('LEAF-APPIMAGE-SYNTHETIC-TAIL-MARKER-I3651', 'utf8');
  const fd = fs.openSync(filePath, 'w');
  try {
    fs.ftruncateSync(fd, totalBytes);
    fs.writeSync(fd, head, 0, head.byteLength, 0);
    if (totalBytes >= tail.byteLength + 64) {
      const mid = Buffer.from('LEAF-MID-CHUNK-MARKER', 'utf8');
      fs.writeSync(fd, mid, 0, mid.byteLength, Math.floor(totalBytes / 2));
      fs.writeSync(fd, tail, 0, tail.byteLength, totalBytes - tail.byteLength);
    }
  } finally {
    fs.closeSync(fd);
  }
  return { head, tail };
}

async function computeFileSha256Stream(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const rs = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve());
  });
  return hash.digest('hex');
}

function countOpenFdsPointingTo(targetRealPath: string): number {
  if (process.platform !== 'linux' || !fs.existsSync('/proc/self/fd')) return 0;
  let count = 0;
  for (const entry of fs.readdirSync('/proc/self/fd')) {
    try {
      if (fs.readlinkSync(`/proc/self/fd/${entry}`) === targetRealPath) count += 1;
    } catch {
      // fd closed while scanning
    }
  }
  return count;
}

async function bootDeliverableGateway(
  prefix: string,
  gatewayOptions: Partial<GatewayServerOptions> = {},
) {
  const tmpDir = makeTmpDir(prefix);
  const workRoot = path.join(tmpDir, 'work');
  const uploadsDir = path.join(tmpDir, 'uploads');
  fs.mkdirSync(workRoot, { recursive: true });
  fs.mkdirSync(uploadsDir, { recursive: true });
  const stack = await startGatewayStack({
    dir: tmpDir,
    gatewayOptions: {
      uploadsDir,
      workFileRoots: [workRoot],
      ...gatewayOptions,
    },
  });
  return {
    ...stack,
    tmpDir,
    workRoot,
    cleanup: async () => {
      await stack.cleanup();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('Deliverable HTML base CSS parity, streaming binaries & offline chart libs', () => {
  it('preserves URL-derived routing and equality checks while masking literal tokens', async (t) => {
    const dir = makeTmpDir('leaf-deliv-route-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'router.html');
    const route = "const token=location.hash.slice(1),parts=token.split('/'); token==='roadmap'?'road':parts[0];";
    fs.writeFileSync(file, `<html><body><script>${route}</script><pre>token=example-value</pre></body></html>`);
    await waitForStatSettle();
    const page = readDeliverableHtmlPage(file, 1, 'page-mask-test-secret', { roots: [dir] });
    assert.equal(page.ok, true);
    if (!page.ok) return;
    assert.ok(!page.html.includes('example-value'));
    const script = /<script>([\s\S]*?)<\/script>/.exec(page.html)?.[1];
    assert.equal(script, route);
    const router = new vm.Script(script!);
    assert.equal(router.runInNewContext({ location: { hash: '#roadmap' } }), 'road');
    assert.equal(router.runInNewContext({ location: { hash: '#notes/page' } }), 'notes');
  });

  it('keeps JavaScript sentinel assignments intact while masking HTML deliverables', async (t) => {
    const tmpDir = makeTmpDir('leaf-deliv-script-mask-');
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const file = path.join(tmpDir, 'spatial.html');
    fs.writeFileSync(file, '<!doctype html><html><body><script>let cur=0,pin=-1; const selected=pin===i?-1:i;</script></body></html>', 'utf8');
    await waitForStatSettle();

    const page = readDeliverableHtmlPage(file, 1, 'page-mask-test-secret', { roots: [tmpDir] });
    assert.equal(page.ok, true);
    if (!page.ok) return;
    const script = /<script>([\s\S]*?)<\/script>/.exec(page.html)?.[1];
    assert.equal(script, 'let cur=0,pin=-1; const selected=pin===i?-1:i;');
    assert.doesNotMatch(page.html, /\[REDACTED\]/);
    assert.doesNotThrow(() => new vm.Script(script!));
  });

  it('re-exports identical base CSS tokens/rules from @leaf/platform and injects them into HTML pages', async (t) => {
    const expectedCss = `\n@layer leaf-base {\n${PLATFORM_DELIVERABLE_FALLBACK_TOKENS}\n${PLATFORM_DELIVERABLE_BASE_RULES}\n}\n`;
    assert.equal(DELIVERABLE_FALLBACK_TOKENS, PLATFORM_DELIVERABLE_FALLBACK_TOKENS);
    assert.equal(DELIVERABLE_BASE_RULES, PLATFORM_DELIVERABLE_BASE_RULES);
    assert.equal(DELIVERABLE_ARTIFACT_BASE_CSS, PLATFORM_DELIVERABLE_ARTIFACT_BASE_CSS);
    assert.equal(DELIVERABLE_ARTIFACT_BASE_CSS, expectedCss);

    const tmpDir = makeTmpDir('leaf-deliv-css-');
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const opts = { roots: [tmpDir] };
    const secret = 'i3651-css-secret';

    const reportPath = path.join(tmpDir, 'packages-report.html');
    fs.writeFileSync(
      reportPath,
      [
        '<!doctype html>',
        '<html><head><title>Desktop Packages 0.1.0</title>',
        '<style>.badge{color:var(--ink);border:1px solid var(--rule);background:var(--well)}</style>',
        '</head><body>',
        '<h1>Packages</h1><div class="badge">Ready</div>',
        '<table><thead><tr><th>Target</th><th>File</th></tr></thead><tbody><tr><td>Linux</td><td>AppImage</td></tr></tbody></table>',
        '<code>&lt;style data-leaf-artifact-base&gt;</code>',
        '</body></html>',
      ].join('\n'),
      'utf8',
    );
    await waitForStatSettle();

    const pageRes = readDeliverableHtmlPage(reportPath, 1, secret, opts);
    assert.equal(pageRes.ok, true);
    if (!pageRes.ok) return;

    const cap = computeDeliverableCap(secret, reportPath, 1);
    const expectedBaseTag = `<base href="/api/deliverables/${encodeURIComponent(reportPath)}/1/page/${cap}/">`;
    const expectedStyleTag = `<style data-leaf-artifact-base>${expectedCss}</style>`;
    assert.ok(pageRes.html.includes(`${expectedBaseTag}\n${expectedStyleTag}`));
    const extractedStyle = /<style data-leaf-artifact-base>([\s\S]*?)<\/style>/.exec(pageRes.html);
    assert.ok(extractedStyle);
    assert.equal(extractedStyle[1], expectedCss);

    const expectedSha256 = crypto.createHash('sha256').update(pageRes.buffer).digest('hex');
    assert.equal(pageRes.sha256, expectedSha256);
    assert.equal(pageRes.etag, `W/"sha256-${expectedSha256}"`);
    assert.deepEqual(probeDeliverableHtmlPageEtag(reportPath, 1, secret, opts), {
      etag: pageRes.etag,
      sha256: expectedSha256,
      baseHref: `/api/deliverables/${encodeURIComponent(reportPath)}/1/page/${cap}/`,
    });

    const headlessPath = path.join(tmpDir, 'fragment.html');
    fs.writeFileSync(headlessPath, '<table><tr><td>Standalone</td></tr></table>', 'utf8');
    const headlessRes = readDeliverableHtmlPage(headlessPath, 2, secret, opts);
    assert.equal(headlessRes.ok, true);
    if (!headlessRes.ok) return;
    const capV2 = computeDeliverableCap(secret, headlessPath, 2);
    assert.ok(headlessRes.html.startsWith(`<base href="/api/deliverables/${encodeURIComponent(headlessPath)}/2/page/${capV2}/">\n${expectedStyleTag}\n`));

    const preStyledPath = path.join(tmpDir, 'pre-styled.html');
    fs.writeFileSync(preStyledPath, '<!doctype html><html><head><style data-leaf-artifact-base="1">:root{--ink:rgb(0 0 0)}</style></head><body>Hi</body></html>', 'utf8');
    const preStyledRes = readDeliverableHtmlPage(preStyledPath, 1, secret, opts);
    assert.equal(preStyledRes.ok, true);
    if (!preStyledRes.ok) return;
    assert.equal((preStyledRes.html.match(/<style\b[^>]*\bdata-leaf-artifact-base\b/gi) ?? []).length, 1);
    assert.ok(preStyledRes.html.includes('<base href="'));

    const preBasePath = path.join(tmpDir, 'pre-base.html');
    fs.writeFileSync(preBasePath, '<!doctype html><html><head><base href="./assets/"><title>Custom Base</title></head><body>Hi</body></html>', 'utf8');
    const preBaseRes = readDeliverableHtmlPage(preBasePath, 1, secret, opts);
    assert.equal(preBaseRes.ok, true);
    if (!preBaseRes.ok) return;
    assert.equal((preBaseRes.html.match(/<base\b/gi) ?? []).length, 1);
    assert.ok(preBaseRes.html.includes(`<base href="./assets/">\n${expectedStyleTag}`));
  });

  it('HTML-aware scanner skips <head>/<base>/marker inside comments, <script>, <style>, <template>, and quoted attributes', () => {
    const baseHref = '/api/deliverables/demo.html/1/page/cap123/';
    const expectedBaseTag = `<base href="${baseHref}">`;
    const expectedStyleTag = `<style data-leaf-artifact-base>${DELIVERABLE_ARTIFACT_BASE_CSS}</style>`;
    const expectedBlock = `${expectedBaseTag}\n${expectedStyleTag}`;

    const commentedHtml = [
      '<!-- <head><base href="https://evil.invalid/"><style data-leaf-artifact-base></style></head> -->',
      '<!doctype html>',
      '<html><head><title>Real</title></head><body>OK</body></html>',
    ].join('\n');
    const outComment = injectDeliverablePageBaseAndCss(commentedHtml, baseHref);
    assert.ok(outComment.startsWith('<!-- <head><base href="https://evil.invalid/"><style data-leaf-artifact-base></style></head> -->\n'));
    assert.ok(outComment.includes(`<html><head>\n${expectedBlock}<title>Real</title>`));

    const scriptBeforeHead = [
      '<!doctype html>',
      '<html>',
      '<script>const tpl = "<!-- <head><base href=\\"/fake/\\"><style data-leaf-artifact-base></style></head>";</script>',
      '<head data-note="a > b"><title>Real Script Page</title></head>',
      '<body><p>ok</p></body></html>',
    ].join('\n');
    const outScript = injectDeliverablePageBaseAndCss(scriptBeforeHead, baseHref);
    assert.ok(outScript.includes('<script>const tpl = "<!-- <head><base href=\\"/fake/\\"><style data-leaf-artifact-base></style></head>";</script>'));
    assert.ok(outScript.includes(`<head data-note="a > b">\n${expectedBlock}<title>Real Script Page</title>`));

    const scriptOnly = '<script>const x = "<head><base href=\\"x\\"></head>";</script><div>Hello</div>';
    assert.equal(injectDeliverablePageBaseAndCss(scriptOnly, baseHref), `${expectedBlock}\n${scriptOnly}`);

    const styleAndHeader = [
      '<style>/* <head><base href="/nope/"> */ .x::before{content:"<head>"}</style>',
      '<div data-tpl="<head>" title=\'foo > <base href="/no/">\'></div>',
      '<header><h1>Banner</h1></header>',
    ].join('\n');
    assert.equal(injectDeliverablePageBaseAndCss(styleAndHeader, baseHref), `${expectedBlock}\n${styleAndHeader}`);

    const styleThenRealHead = [
      '<style>/* <head> */</style>',
      '<div data-tpl="<head>"></div>',
      '<HEAD lang="en"><title><base href="/title-decoy/"></title></HEAD>',
    ].join('\n');
    assert.ok(injectDeliverablePageBaseAndCss(styleThenRealHead, baseHref).includes(`<HEAD lang="en">\n${expectedBlock}<title><base href="/title-decoy/"></title></HEAD>`));

    const baseTargetOnly = '<!doctype html><html><head><base target="_blank"><title>Target Only</title></head><body>OK</body></html>';
    assert.ok(injectDeliverablePageBaseAndCss(baseTargetOnly, baseHref).includes(`<head>\n${expectedBlock}<base target="_blank"><title>Target Only</title>`));

    const baseTargetThenHref = '<!doctype html><html><head><base target="_blank"><base href="./sub/"><title>Both</title></head><body>OK</body></html>';
    const outBaseTargetThenHref = injectDeliverablePageBaseAndCss(baseTargetThenHref, baseHref);
    assert.ok(outBaseTargetThenHref.includes(`<base target="_blank"><base href="./sub/">\n${expectedStyleTag}<title>Both</title>`));
    assert.equal((outBaseTargetThenHref.match(/<base\b/gi) ?? []).length, 2);

    const templateDecoy = [
      '<template><head><base href="/inert/"><template><style data-leaf-artifact-base></style></template></head></template>',
      '<html><head><title>Real After Template</title></head><body>OK</body></html>',
    ].join('\n');
    const outTemplate = injectDeliverablePageBaseAndCss(templateDecoy, baseHref);
    assert.ok(outTemplate.startsWith('<template><head><base href="/inert/"><template><style data-leaf-artifact-base></style></template></head></template>\n'));
    assert.ok(outTemplate.includes(`<html><head>\n${expectedBlock}<title>Real After Template</title>`));

    const bangCommentHtml = '<!-- comment closed with bang --!><html><head><title>After Bang</title></head><!-- tail --></html>';
    assert.ok(injectDeliverablePageBaseAndCss(bangCommentHtml, baseHref).includes(`<!-- comment closed with bang --!><html><head>\n${expectedBlock}<title>After Bang</title>`));

    const nonClosingBang = '<!--!><head><base href="/in-comment/"></head>--><head><title>Real</title></head>';
    assert.ok(injectDeliverablePageBaseAndCss(nonClosingBang, baseHref).includes(`--><head>\n${expectedBlock}<title>Real</title>`));

    const fourDashBang = '<!----!><head><title>After Four Dash Bang</title></head>';
    assert.ok(injectDeliverablePageBaseAndCss(fourDashBang, baseHref).includes(`<!----!><head>\n${expectedBlock}<title>After Four Dash Bang</title>`));
  });

  it('HTTP /page serves base CSS, <base href>, strict DELIVERABLE_PAGE_CSP, and 304 ETag', async (t) => {
    const sessionSecret = 'i3651-http-page-secret';
    const gw = await bootDeliverableGateway('leaf-deliv-http-page-', { sessionSecret });
    t.after(gw.cleanup);

    const htmlPath = path.join(gw.workRoot, 'styled-deliverable.html');
    fs.writeFileSync(
      htmlPath,
      [
        '<!doctype html>',
        '<html><head><title>Styled Deliverable</title>',
        '<style>.card{color:var(--ink);border:1px solid var(--rule);background:var(--well)}</style>',
        '</head><body>',
        '<section class="card"><table><tr><th>Package</th><td>Leaf Agent</td></tr></table></section>',
        '</body></html>',
      ].join('\n'),
      'utf8',
    );
    await waitForStatSettle();

    const pageUrl = `${gw.baseUrl}/api/deliverables/${encodeURIComponent(htmlPath)}/1/page`;
    const res200 = await rawHttpRequest(pageUrl);
    assert.equal(res200.status, 200);
    assert.equal(res200.headers['content-type'], 'text/html; charset=utf-8');
    const html = res200.body.toString('utf8');
    const cap = computeDeliverableCap(sessionSecret, htmlPath, 1);
    const expectedCsp = expectedDeliverablePageCsp(gw.baseUrl, encodeURIComponent(htmlPath), 1, cap);
    const csp = String(res200.headers['content-security-policy'] ?? '');
    assert.equal(csp, expectedCsp);
    assert.ok(csp.includes('allow-downloads'));
    for (const forbiddenSandboxFlag of ['allow-same-origin', 'allow-top-navigation', 'allow-forms', 'allow-popups']) {
      assert.ok(!csp.includes(forbiddenSandboxFlag));
    }
    assert.equal(res200.headers['x-content-type-options'], 'nosniff');
    assert.equal(res200.headers['cache-control'], 'private, no-cache');
    assert.ok(html.includes(`<base href="/api/deliverables/${encodeURIComponent(htmlPath)}/1/page/${cap}/">`));
    assert.ok(html.includes('<style data-leaf-artifact-base>'));
    assert.ok(html.includes('@layer leaf-base {'));
    assert.ok(html.includes(PLATFORM_DELIVERABLE_FALLBACK_TOKENS));
    assert.ok(html.includes(':where(table){width:100%;border-collapse:collapse'));
    assert.match(html, /@media \(prefers-color-scheme:dark\)\{\s*:root:not\(\[data-theme="light"\]\)\{color-scheme:dark;/);
    assert.equal(html.includes(':not([data-leaf-embedded])'), false);
    assert.ok(html.includes('<table><tr><th>Package</th><td>Leaf Agent</td></tr></table>'));

    const etag = String(res200.headers.etag ?? '');
    assert.match(etag, /^W\/"sha256-[0-9a-f]{64}"$/);
    const res304 = await rawHttpRequest(pageUrl, { headers: { 'If-None-Match': etag } });
    assert.equal(res304.status, 304);
    assert.equal(res304.byteLength, 0);
    assert.equal(res304.headers['content-security-policy'], expectedCsp);
  });

  it('reads raw HTML asynchronously and reuses only verified, representation-specific HEAD metadata', async (t) => {
    const gw = await bootDeliverableGateway('leaf-deliv-raw-');
    t.after(gw.cleanup);
    const file = path.join(gw.workRoot, 'report.html');
    const url = `${gw.baseUrl}/api/deliverables/${encodeURIComponent(file)}/1/raw`;
    const secret = 'ghp_' + 'a'.repeat(32);
    const source = `<html>${'x'.repeat(512 * 1024)} ${secret}</html>`;
    fs.writeFileSync(file, source);
    await waitForStatSettle();
    const sync = t.mock.method(fs, 'readSync');
    const asyncRead = t.mock.method(fs, 'read');
    for (const encoding of ['identity', 'gzip']) {
      const headers = { 'Accept-Encoding': encoding };
      const get = await rawHttpRequest(url, { headers });
      assert.equal(get.status, 200);
      assert.equal(get.headers['content-encoding'] ?? 'identity', encoding);
      if (encoding === 'identity') {
        assert.equal(get.body.includes(secret), false);
        assert.notEqual(get.byteLength, Buffer.byteLength(source));
        assert.equal(get.headers.etag, `W/"sha256-${get.sha256}"`);
      }
      assert.ok(asyncRead.mock.callCount() > 0);
      asyncRead.mock.resetCalls();
      const head = await rawHttpRequest(url, { method: 'HEAD', headers });
      assert.equal(head.status, 200);
      assert.equal(head.byteLength, 0);
      assert.equal(head.headers['content-length'], String(get.byteLength));
      for (const key of ['etag', 'content-encoding', 'content-type', 'vary', 'content-security-policy', 'content-disposition']) {
        assert.equal(head.headers[key], get.headers[key]);
      }
      const conditional = await rawHttpRequest(url, { headers: { ...headers, 'If-None-Match': get.headers.etag! } });
      assert.equal(conditional.status, 304);
      assert.equal(asyncRead.mock.callCount(), 0);
    }
    fs.writeFileSync(file + '.new', source.replace(secret, 'b'.repeat(secret.length)));
    fs.renameSync(file + '.new', file);
    const changed = await rawHttpRequest(url, { method: 'HEAD' });
    assert.equal(changed.status, 200);
    assert.equal(changed.headers['content-length'], String(Buffer.byteLength(source)));
    assert.ok(asyncRead.mock.callCount() > 0);
    assert.equal(sync.mock.callCount(), 0);
    assert.equal(countOpenFdsPointingTo(fs.realpathSync(file)), 0);
  });

  it('streams binary downloads up to 256 MiB with HEAD/304/abort safety, rejects >256 MiB & active >16 MiB (413), and blocks symlinks/hardlinks/traversal/secrets', async (t) => {
    assert.equal(WORK_FILE_MAX_BYTES, 2 * 1024 * 1024);
    assert.equal(DELIVERABLE_RAW_MAX_BYTES, 16 * 1024 * 1024);
    assert.equal(DELIVERABLE_BINARY_STREAM_MAX_BYTES, 256 * 1024 * 1024);

    const sessionSecret = 'i3651-stream-secret';
    const gw = await bootDeliverableGateway('leaf-deliv-stream-', { sessionSecret });
    t.after(gw.cleanup);

    const { tmpDir, workRoot } = gw;
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });

    const pkgDir = path.join(workRoot, 'deliverables/desktop-packages-0.1.0');
    const indexHtmlPath = path.join(pkgDir, 'index.html');
    const appImageRel = 'linux/Leaf Agent_0.1.0_amd64.AppImage';
    const appImagePath = path.join(pkgDir, appImageRel);
    const appImageSize = 18 * 1024 * 1024 + 12345;
    createSyntheticSparseBinary(appImagePath, appImageSize);
    const expectedAppImageSha256 = await computeFileSha256Stream(appImagePath);

    const bigMp4Rel = 'media/demo-recording.mp4';
    const bigMp4Path = path.join(pkgDir, bigMp4Rel);
    const bigMp4Size = 17 * 1024 * 1024 + 777;
    createSyntheticSparseBinary(bigMp4Path, bigMp4Size);
    const expectedMp4Sha256 = await computeFileSha256Stream(bigMp4Path);

    const emptyZipRel = 'archives/empty.zip';
    fs.mkdirSync(path.join(pkgDir, 'archives'), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, emptyZipRel), Buffer.alloc(0));
    fs.writeFileSync(path.join(pkgDir, 'archives/桌面安装包_0.1.0.tar.gz'), Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xaa, 0xbb]));

    fs.mkdirSync(path.join(pkgDir, 'macos'), { recursive: true });
    fs.mkdirSync(path.join(pkgDir, 'windows'), { recursive: true });
    fs.mkdirSync(path.join(pkgDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'macos/Leaf Agent_0.1.0_aarch64.dmg'), Buffer.from('DMG-INSTALLER-PAYLOAD-3.5M-SIM'));
    fs.writeFileSync(path.join(pkgDir, 'windows/Leaf Agent_0.1.0_x64-setup.exe'), Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]));
    fs.writeFileSync(path.join(pkgDir, 'linux/leaf-agent_0.1.0_amd64.deb'), Buffer.from('!<arch>\ndebian-binary'));
    fs.writeFileSync(path.join(pkgDir, 'linux/checksums.bin'), Buffer.from([0xde, 0xad, 0xbe, 0xef]));

    fs.writeFileSync(path.join(pkgDir, 'assets/theme.css'), 'body { margin: 0; }\n', 'utf8');
    fs.writeFileSync(path.join(pkgDir, 'assets/app.js'), 'window.__ready = true;\n', 'utf8');
    fs.writeFileSync(path.join(pkgDir, 'assets/icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(path.join(pkgDir, 'assets/guide.pdf'), '%PDF-1.4\n', 'utf8');
    fs.writeFileSync(path.join(pkgDir, 'assets/ui.woff2'), Buffer.from('wOF2', 'utf8'));

    const tooHugeRel = 'linux/Oversized_0.1.0_amd64.AppImage';
    const tooHugePath = path.join(pkgDir, tooHugeRel);
    createSyntheticSparseBinary(tooHugePath, DELIVERABLE_BINARY_STREAM_MAX_BYTES + 1);

    const activeOverBytes = DELIVERABLE_RAW_MAX_BYTES + 4096;
    const hugeHtmlPath = path.join(pkgDir, 'oversized.html');
    const hugeSvgPath = path.join(pkgDir, 'oversized.svg');
    const hugeJsPath = path.join(pkgDir, 'oversized.js');
    for (const [p, prefix] of [
      [hugeHtmlPath, '<!doctype html><html><body>'],
      [hugeSvgPath, '<svg xmlns="http://www.w3.org/2000/svg">'],
      [hugeJsPath, 'window.__payload = "'],
    ] as const) {
      const fd = fs.openSync(p, 'w');
      try {
        fs.ftruncateSync(fd, activeOverBytes);
        fs.writeSync(fd, Buffer.from(prefix, 'utf8'), 0, Buffer.byteLength(prefix), 0);
      } finally {
        fs.closeSync(fd);
      }
    }

    const outsideSecretBin = path.join(outsideDir, 'outside.AppImage');
    fs.writeFileSync(outsideSecretBin, 'OUTSIDE-ROOT-PAYLOAD', 'utf8');
    const symlinkOutside = path.join(pkgDir, 'linux/escape-outside.AppImage');
    fs.symlinkSync(outsideSecretBin, symlinkOutside);
    const symlinkIntraRoot = path.join(pkgDir, 'linux/intra-link.AppImage');
    fs.symlinkSync(appImagePath, symlinkIntraRoot);
    const realSubDir = path.join(pkgDir, 'real-sub');
    fs.mkdirSync(realSubDir, { recursive: true });
    fs.writeFileSync(path.join(realSubDir, 'sub.AppImage'), 'SUB-BINARY', 'utf8');
    const symlinkSubDir = path.join(pkgDir, 'linked-sub');
    fs.symlinkSync(realSubDir, symlinkSubDir);
    const hardlinkSrc = path.join(pkgDir, 'linux/hardlink-src.AppImage');
    const hardlinkAlias = path.join(pkgDir, 'linux/hardlink-alias.AppImage');
    fs.writeFileSync(hardlinkSrc, 'HARDLINKED-BINARY', 'utf8');
    fs.linkSync(hardlinkSrc, hardlinkAlias);
    const secretKeyPath = path.join(pkgDir, 'certs/signing.key');
    fs.mkdirSync(path.dirname(secretKeyPath), { recursive: true });
    fs.writeFileSync(secretKeyPath, 'PRIVATE-SIGNING-KEY', 'utf8');
    const secretEnvPath = path.join(pkgDir, '.env');
    fs.writeFileSync(secretEnvPath, 'SECRET_TOKEN=123', 'utf8');
    fs.writeFileSync(path.join(workRoot, 'deliverables/sibling.AppImage'), 'SIBLING-OUTSIDE-PAGE-FOLDER', 'utf8');
    fs.writeFileSync(
      indexHtmlPath,
      '<!doctype html><html><head><title>Desktop Packages</title></head><body><a href="linux/Leaf%20Agent_0.1.0_amd64.AppImage">Download Linux AppImage</a></body></html>',
      'utf8',
    );
    await waitForStatSettle();

    const workOpts = { roots: [workRoot] };
    const unitStream = openDeliverableRawStream(appImagePath, workOpts);
    assert.equal(unitStream.ok, true);
    if (unitStream.ok) {
      assert.equal(unitStream.size, appImageSize);
      assert.equal(unitStream.mime, 'application/octet-stream');
      assert.equal(unitStream.name, 'Leaf Agent_0.1.0_amd64.AppImage');
      assert.match(unitStream.etag, /^"stat-[0-9a-f]+-[0-9a-f]{32}"$/);
      fs.closeSync(unitStream.fd);
    }

    const metaView = readDeliverableFileView(appImagePath, 1, { ...workOpts, capSecret: sessionSecret });
    assert.equal(metaView.ok, true);
    if (metaView.ok) {
      assert.equal(metaView.view.size, appImageSize);
      assert.equal(metaView.view.text, undefined);
    }

    assert.partialDeepStrictEqual(openDeliverableRawStream(tooHugePath, workOpts), { ok: false, status: 413 });
    assert.partialDeepStrictEqual(openDeliverablePageAssetStream(indexHtmlPath, tooHugeRel, workOpts), { ok: false, status: 413 });
    for (const activePath of [hugeHtmlPath, hugeSvgPath, hugeJsPath]) {
      assert.partialDeepStrictEqual(readDeliverableRawBytes(activePath, workOpts), { ok: false, status: 413 });
      assert.partialDeepStrictEqual(openDeliverableRawStream(activePath, workOpts), { ok: false, status: 413 });
      assert.partialDeepStrictEqual(readDeliverablePageAsset(indexHtmlPath, path.basename(activePath), workOpts), { ok: false, status: 413 });
    }
    assert.partialDeepStrictEqual(readDeliverableHtmlPage(hugeHtmlPath, 1, sessionSecret, workOpts), { ok: false, status: 413 });

    const cap = computeDeliverableCap(sessionSecret, indexHtmlPath, 1);
    const encodedIndex = encodeURIComponent(indexHtmlPath);
    const encodedAppImage = encodeURIComponent(appImagePath);
    const pageAssetAppImageUrl = `${gw.baseUrl}/api/deliverables/${encodedIndex}/1/page/${cap}/linux/${encodeURIComponent('Leaf Agent_0.1.0_amd64.AppImage')}`;
    const rawAppImageUrl = `${gw.baseUrl}/api/deliverables/${encodedAppImage}/1/raw`;

    const readSyncSpy = mock.method(fs, 'readFileSync');
    try {
      for (const downloadUrl of [pageAssetAppImageUrl, rawAppImageUrl]) {
        const get200 = await rawHttpRequest(downloadUrl);
        assert.equal(get200.status, 200);
        assert.equal(get200.byteLength, appImageSize);
        assert.equal(get200.sha256, expectedAppImageSha256);
        assert.equal(get200.headers['content-length'], String(appImageSize));
        assert.equal(get200.headers['content-disposition'], 'attachment; filename="Leaf Agent_0.1.0_amd64.AppImage"');
        assert.equal(get200.headers['x-content-type-options'], 'nosniff');
        assert.equal(get200.headers['content-security-policy'], 'sandbox');
        assert.equal(get200.headers['cache-control'], 'private, no-cache');
        const etag = String(get200.headers.etag ?? '');
        assert.match(etag, /^"stat-[0-9a-f]+-[0-9a-f]{32}"$/);

        const head200 = await rawHttpRequest(downloadUrl, { method: 'HEAD' });
        assert.equal(head200.status, 200);
        assert.equal(head200.byteLength, 0);
        assert.equal(head200.headers['content-length'], String(appImageSize));
        assert.equal(head200.headers['content-disposition'], 'attachment; filename="Leaf Agent_0.1.0_amd64.AppImage"');
        assert.equal(head200.headers.etag, etag);

        const get304 = await rawHttpRequest(downloadUrl, { headers: { 'If-None-Match': etag } });
        assert.equal(get304.status, 304);
        assert.equal(get304.byteLength, 0);
        assert.equal(get304.headers.etag, etag);

        const head304 = await rawHttpRequest(downloadUrl, { method: 'HEAD', headers: { 'If-None-Match': etag } });
        assert.equal(head304.status, 304);
        assert.equal(head304.byteLength, 0);
      }
      assert.equal(readSyncSpy.mock.callCount(), 0);
    } finally {
      readSyncSpy.mock.restore();
    }

    assert.equal(probeDeliverableRawEtag(appImagePath, workOpts), null);
    assert.equal(probeDeliverablePageAssetEtag(indexHtmlPath, appImageRel, workOpts), null);

    for (const mp4Url of [
      `${gw.baseUrl}/api/deliverables/${encodedIndex}/1/page/${cap}/${bigMp4Rel}`,
      `${gw.baseUrl}/api/deliverables/${encodeURIComponent(bigMp4Path)}/1/raw`,
    ]) {
      const mp4Res = await rawHttpRequest(mp4Url);
      assert.equal(mp4Res.status, 200);
      assert.equal(mp4Res.byteLength, bigMp4Size);
      assert.equal(mp4Res.sha256, expectedMp4Sha256);
      assert.equal(mp4Res.headers['accept-ranges'], 'bytes');
      assert.equal(mp4Res.headers['content-disposition'], 'inline; filename="demo-recording.mp4"');
      assert.match(String(mp4Res.headers.etag ?? ''), /^"stat-[0-9a-f]+-[0-9a-f]{32}"$/);
      assert.equal((await rawHttpRequest(mp4Url, { headers: { 'If-None-Match': String(mp4Res.headers.etag ?? '') } })).status, 304);
      const mp4DlRes = await rawHttpRequest(`${mp4Url}?download=1`, { method: 'HEAD' });
      assert.equal(mp4DlRes.status, 200);
      assert.equal(mp4DlRes.headers['content-disposition'], 'attachment; filename="demo-recording.mp4"');
    }

    const emptyZipRes = await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodedIndex}/1/page/${cap}/${emptyZipRel}`);
    assert.equal(emptyZipRes.status, 200);
    assert.equal(emptyZipRes.byteLength, 0);
    assert.equal(emptyZipRes.headers['content-length'], '0');
    assert.equal(emptyZipRes.headers['content-disposition'], 'attachment; filename="empty.zip"');

    const unicodeTarRes = await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodedIndex}/1/page/${cap}/archives/${encodeURIComponent('桌面安装包_0.1.0.tar.gz')}`);
    assert.equal(unicodeTarRes.status, 200);
    assert.equal(unicodeTarRes.byteLength, 6);
    assert.ok(String(unicodeTarRes.headers['content-disposition'] ?? '').includes(`filename*=UTF-8''${encodeURIComponent('桌面安装包_0.1.0.tar.gz')}`));

    for (const [rel, expectedFilename] of [
      [`macos/${encodeURIComponent('Leaf Agent_0.1.0_aarch64.dmg')}`, 'Leaf Agent_0.1.0_aarch64.dmg'],
      [`windows/${encodeURIComponent('Leaf Agent_0.1.0_x64-setup.exe')}`, 'Leaf Agent_0.1.0_x64-setup.exe'],
      ['linux/leaf-agent_0.1.0_amd64.deb', 'leaf-agent_0.1.0_amd64.deb'],
      ['linux/checksums.bin', 'checksums.bin'],
    ] as const) {
      const dlRes = await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodedIndex}/1/page/${cap}/${rel}`);
      assert.equal(dlRes.status, 200);
      assert.equal(dlRes.headers['content-disposition'], `attachment; filename="${expectedFilename}"`);
      assert.equal(dlRes.headers['x-content-type-options'], 'nosniff');
      assert.equal(dlRes.headers['content-security-policy'], 'sandbox');
    }

    for (const inlineRel of ['assets/theme.css', 'assets/app.js', 'assets/icon.png', 'assets/ui.woff2']) {
      const subRes = await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodedIndex}/1/page/${cap}/${inlineRel}`);
      assert.equal(subRes.status, 200);
      assert.equal(subRes.headers['content-disposition'], undefined);
    }
    const inlinePdfRes = await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodedIndex}/1/page/${cap}/assets/guide.pdf`);
    assert.equal(inlinePdfRes.status, 200);
    assert.equal(inlinePdfRes.headers['accept-ranges'], 'bytes');
    assert.equal(inlinePdfRes.headers['content-disposition'], 'inline; filename="guide.pdf"');
    assert.equal(inlinePdfRes.headers['content-security-policy'], DELIVERABLE_PDF_INLINE_CSP);
    assert.equal(inlinePdfRes.headers['x-content-type-options'], 'nosniff');

    const realAppImagePath = fs.realpathSync(appImagePath);
    await new Promise<void>((resolve, reject) => {
      const u = new URL(rawAppImageUrl);
      const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'GET' }, (res) => {
        assert.equal(res.statusCode, 200);
        res.once('data', () => req.destroy());
      });
      req.on('close', () => resolve());
      req.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'ECONNRESET') resolve();
        else reject(err);
      });
      req.end();
    });
    await delay(40);
    assert.equal(countOpenFdsPointingTo(realAppImagePath), 0);

    const beforeTouch = await rawHttpRequest(rawAppImageUrl, { method: 'HEAD' });
    const oldStatEtag = String(beforeTouch.headers.etag ?? '');
    const futureTime = new Date(Date.now() + 10_000);
    fs.utimesSync(appImagePath, futureTime, futureTime);
    const afterTouch = await rawHttpRequest(rawAppImageUrl, { method: 'HEAD', headers: { 'If-None-Match': oldStatEtag } });
    assert.equal(afterTouch.status, 200);
    assert.notEqual(afterTouch.headers.etag, oldStatEtag);

    for (const hugeUrl of [
      `${gw.baseUrl}/api/deliverables/${encodeURIComponent(tooHugePath)}/1/raw`,
      `${gw.baseUrl}/api/deliverables/${encodedIndex}/1/page/${cap}/${tooHugeRel}`,
    ]) {
      assert.equal((await rawHttpRequest(hugeUrl)).status, 413);
      assert.equal((await rawHttpRequest(hugeUrl, { method: 'HEAD', headers: { 'If-None-Match': '*' } })).status, 413);
    }

    for (const target of [
      outsideSecretBin,
      path.join(workRoot, '..', 'outside', 'outside.AppImage'),
      symlinkOutside,
      symlinkIntraRoot,
      path.join(symlinkSubDir, 'sub.AppImage'),
      hardlinkAlias,
      secretKeyPath,
      secretEnvPath,
    ]) {
      assert.equal((await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodeURIComponent(target)}/1/raw`)).status, 403);
    }

    for (const rel of [
      'linux/escape-outside.AppImage',
      'linux/intra-link.AppImage',
      'linked-sub/sub.AppImage',
      'linux/hardlink-alias.AppImage',
      'certs/signing.key',
      '.env',
      '..%2Fsibling.AppImage',
      '..%2F..%2F..%2Foutside%2Foutside.AppImage',
    ]) {
      assert.equal((await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodedIndex}/1/page/${cap}/${rel}`)).status, 403);
    }

    assert.equal((await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodeURIComponent(path.join(pkgDir, 'linux/missing.AppImage'))}/1/raw`)).status, 404);
    assert.equal((await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodedIndex}/1/page/${cap}/linux/missing.AppImage`)).status, 404);
    assert.equal((await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodeURIComponent(hugeHtmlPath)}/1/page`)).status, 413);
    for (const activePath of [hugeHtmlPath, hugeSvgPath, hugeJsPath]) {
      assert.equal((await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodeURIComponent(activePath)}/1/raw`)).status, 413);
      assert.equal((await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodedIndex}/1/page/${cap}/${path.basename(activePath)}`)).status, 413);
    }
  });

  it('Chromium E2E (requireAuth=true): standalone /page & sandboxed iframe complete downloads + subresources while blocking invalid/cross-origin caps', async (t) => {
    const passphrase = 'owner-passphrase-i3651-auth';
    const sessionSecret = 'session-secret-i3651-auth-0123456789abcdef';
    const gw = await bootDeliverableGateway('leaf-deliv-chromium-auth-', {
      requireAuth: true,
      authPassphrase: passphrase,
      sessionSecret,
    });
    t.after(gw.cleanup);

    fs.mkdirSync(path.join(gw.workRoot, 'sub'), { recursive: true });
    const dmgBytes = crypto.randomBytes(131_072);
    Buffer.from('LEAF-CHROMIUM-DMG-HEADER').copy(dmgBytes, 0);
    const expectedDmgSha = crypto.createHash('sha256').update(dmgBytes).digest('hex');
    fs.writeFileSync(path.join(gw.workRoot, 'sub', 'test.dmg'), dmgBytes);
    fs.writeFileSync(
      path.join(gw.workRoot, 'sub', 'pixel.png'),
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
    );
    fs.writeFileSync(path.join(gw.workRoot, 'sub', 'extra.css'), '#styled-probe { border-left-width: 7px; border-left-style: solid; }\n', 'utf8');
    const mdPath = path.join(gw.workRoot, 'notes.md');
    fs.writeFileSync(mdPath, '# Not HTML\n', 'utf8');
    const htmlPath = path.join(gw.workRoot, 'index.html');
    fs.writeFileSync(
      htmlPath,
      [
        '<!doctype html><html><head><title>Authenticated Package Download</title>',
        '<link rel="stylesheet" href="sub/extra.css"></head><body>',
        '<div id="styled-probe" style="color:var(--ink)">Desktop Build</div>',
        '<img id="sub-img" src="sub/pixel.png">',
        '<table><tr><td><a id="dl-attr" href="sub/test.dmg" download>Download DMG (download attr)</a></td></tr>',
        '<tr><td><a id="dl-noattr" href="sub/test.dmg">Download DMG (plain href)</a></td></tr></table>',
        '</body></html>',
      ].join('\n'),
      'utf8',
    );

    const encodedHtml = encodeURIComponent(htmlPath);
    const pageUrl = `${gw.baseUrl}/api/deliverables/${encodedHtml}/1/page`;
    const unboundCap = computeDeliverableCap(sessionSecret, htmlPath, 1);
    assert.equal((await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodedHtml}/1/page/${unboundCap}/sub/test.dmg`)).status, 401);

    const authPageRes = await rawHttpRequest(pageUrl, { headers: { Authorization: `Bearer ${passphrase}` } });
    assert.equal(authPageRes.status, 200);
    const validCap = extractBaseCap(authPageRes.body.toString('utf8'));
    const assetDmgUrl = `${gw.baseUrl}/api/deliverables/${encodedHtml}/1/page/${validCap}/sub/test.dmg`;
    const badCapAssetUrl = `${gw.baseUrl}/api/deliverables/${encodedHtml}/1/page/00000000000000000000000000000000/sub/test.dmg`;

    assert.equal((await rawHttpRequest(pageUrl)).status, 401);
    assert.equal((await rawHttpRequest(badCapAssetUrl)).status, 401);
    assert.equal((await rawHttpRequest(badCapAssetUrl, { headers: { Authorization: `Bearer ${passphrase}` } })).status, 403);

    const mdCap = computeDeliverableCap(sessionSecret, mdPath, 1);
    assert.equal((await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodeURIComponent(mdPath)}/1/page/${mdCap}/sub/test.dmg`)).status, 401);
    assert.equal((await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodeURIComponent(mdPath)}/1/page/${mdCap}/sub/test.dmg`, { headers: { Authorization: `Bearer ${passphrase}` } })).status, 403);
    assert.equal((await rawHttpRequest(assetDmgUrl, { headers: { Origin: 'https://attacker.example' } })).status, 403);

    for (const hdrs of [{}, { Origin: 'null' }] as Array<Record<string, string>>) {
      const capOk = await rawHttpRequest(assetDmgUrl, { headers: hdrs });
      assert.equal(capOk.status, 200);
      assert.equal(capOk.byteLength, dmgBytes.byteLength);
      assert.equal(capOk.sha256, expectedDmgSha);
      assert.equal(capOk.headers['content-disposition'], 'attachment; filename="test.dmg"');
    }

    const avail = isLocalChromiumAvailable();
    if (!avail.available) {
      t.skip(`[CAPABILITY_SKIP] Chromium unavailable (${avail.reason})`);
      return;
    }

    const { browser } = await launchLocalChromium({ headless: true });
    try {
      const context = await browser.newContext({ acceptDownloads: true });
      const loginRes = await context.request.post(`${gw.baseUrl}/api/session`, {
        data: { passphrase },
        headers: { Origin: gw.baseUrl, 'Content-Type': 'application/json' },
      });
      assert.equal(loginRes.status(), 200);
      const setCookie = String(loginRes.headers()['set-cookie'] ?? '');
      assert.match(setCookie, /SameSite=Lax/i);
      assert.match(setCookie, /HttpOnly/i);

      const standaloneTab = await context.newPage();
      const navRes = await standaloneTab.goto(pageUrl, { waitUntil: 'networkidle' });
      assert.equal(navRes?.status(), 200);
      const domChecks = await standaloneTab.evaluate(() => {
        const img = document.getElementById('sub-img') as HTMLImageElement;
        const probe = document.getElementById('styled-probe')!;
        const table = document.querySelector('table')!;
        return {
          origin: window.origin,
          imgNaturalWidth: img.naturalWidth,
          extraCssBorderLeft: getComputedStyle(probe).borderLeftWidth,
          baseCssInkColor: getComputedStyle(probe).color,
          baseCssTableCollapse: getComputedStyle(table).borderCollapse,
        };
      });
      assert.equal(domChecks.origin, 'null');
      assert.equal(domChecks.imgNaturalWidth, 1);
      assert.equal(domChecks.extraCssBorderLeft, '7px');
      assert.equal(domChecks.baseCssInkColor, 'rgb(28, 35, 33)');
      assert.equal(domChecks.baseCssTableCollapse, 'collapse');

      for (const selector of ['#dl-attr', '#dl-noattr']) {
        const dlPromise = standaloneTab.waitForEvent('download', { timeout: 10_000 });
        await standaloneTab.click(selector);
        const dl = await dlPromise;
        assert.equal(dl.suggestedFilename(), 'test.dmg');
        const downloadedBuf = fs.readFileSync((await dl.path())!);
        assert.equal(downloadedBuf.byteLength, dmgBytes.byteLength);
        assert.equal(crypto.createHash('sha256').update(downloadedBuf).digest('hex'), expectedDmgSha);
      }

      const hostPage = await context.newPage();
      await hostPage.goto(`${gw.baseUrl}/healthz`);
      await hostPage.setContent(`<iframe id="f" sandbox="allow-scripts allow-downloads" src="${pageUrl}" style="width:800px;height:500px"></iframe>`);
      const frame = await (await hostPage.waitForSelector('#f')).contentFrame();
      assert.ok(frame);
      await frame.waitForSelector('#dl-attr');
      for (const selector of ['#dl-attr', '#dl-noattr']) {
        const dlPromise = hostPage.waitForEvent('download', { timeout: 10_000 });
        await frame.click(selector);
        const dl = await dlPromise;
        assert.equal(dl.suggestedFilename(), 'test.dmg');
        const downloadedBuf = fs.readFileSync((await dl.path())!);
        assert.equal(downloadedBuf.byteLength, dmgBytes.byteLength);
        assert.equal(crypto.createHash('sha256').update(downloadedBuf).digest('hex'), expectedDmgSha);
      }

      // A sandboxed srcDoc omits SameSite=Lax cookies. Recreate it completely,
      // then verify that a real browser logout evicts the capability-only hit.
      const page = await context.request.get(pageUrl);
      const image = `${pageUrl}/${extractBaseCap(await page.text())}/sub/pixel.png?cache-check`;
      const statuses: number[] = [];
      gw.gateway.server.on('request', (req, res) => {
        if (req.url?.endsWith('/pixel.png?cache-check')) res.once('finish', () => statuses.push(res.statusCode));
      });
      const open = async () => {
        await hostPage.setContent(`<iframe sandbox="allow-scripts allow-downloads" srcdoc="<img src='${image}'>"></iframe>`);
        const child = await (await hostPage.waitForSelector('iframe')).contentFrame();
        assert.ok(child);
        return child.evaluate(() => document.images[0]!.naturalWidth);
      };
      assert.equal(await open(), 1);
      assert.equal(await open(), 1);
      assert.deepEqual(statuses, [200], 'reopening must not revalidate a fresh image');
      assert.equal(await hostPage.evaluate(async () => (await fetch('/api/session', { method: 'DELETE' })).status), 200);
      assert.equal(await open(), 0, 'the cached image must not survive logout');
      assert.deepEqual(statuses, [200, 401]);
    } finally {
      await closeBrowserWithTimeout(browser);
    }
  });

  it('serves same-origin offline /artifact-libs/chart.umd.js with strict allowlist & ETag/304', async (t) => {
    const pkgJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { files?: string[] };
    assert.ok(Array.isArray(pkgJson.files) && pkgJson.files.includes('packages/gateway/assets/'));
    const chartStat = fs.statSync(path.join(REPO_ROOT, 'packages/gateway/assets/chart.umd.js'));
    assert.ok(chartStat.isFile() && chartStat.size > 150_000 && chartStat.size < 300_000);

    const gw = await bootDeliverableGateway('leaf-deliv-chart-lib-', {
      requireAuth: true,
      authPassphrase: 'owner-passphrase-i3766-chart',
      sessionSecret: 'session-secret-i3766-chart-0123456789abcdef',
    });
    t.after(gw.cleanup);

    const chartRes = await rawHttpRequest(`${gw.baseUrl}/artifact-libs/chart.umd.js`);
    assert.equal(chartRes.status, 200);
    assert.equal(chartRes.headers['cache-control'], 'public, max-age=86400');
    assert.match(String(chartRes.headers['content-type'] ?? ''), /^application\/javascript/i);
    assert.equal(chartRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(chartRes.byteLength, chartStat.size);
    assert.ok(chartRes.body.toString('utf8').includes('Chart.js'));

    const headRes = await rawHttpRequest(`${gw.baseUrl}/artifact-libs/chart.umd.js`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.byteLength, 0);

    const etag = String(chartRes.headers.etag ?? '');
    assert.ok(etag.length > 0);
    assert.equal((await rawHttpRequest(`${gw.baseUrl}/artifact-libs/chart.umd.js`, { headers: { 'If-None-Match': etag } })).status, 304);

    for (const badPath of ['/artifact-libs/mermaid.min.js', '/artifact-libs/..%2Fpackage.json', '/artifact-libs/']) {
      assert.equal((await rawHttpRequest(`${gw.baseUrl}${badPath}`)).status, 404);
    }
  });

  it('Chromium E2E: same-origin /artifact-libs/chart.umd.js renders under strict CSP on standalone /page & srcDoc iframe', async (t) => {
    const avail = isLocalChromiumAvailable();
    if (!avail.available) {
      t.skip(`[CAPABILITY_SKIP] Chromium unavailable (${avail.reason})`);
      return;
    }

    const passphrase = 'owner-passphrase-i3766-chart';
    const gw = await bootDeliverableGateway('leaf-deliv-chart-e2e-', {
      requireAuth: true,
      authPassphrase: passphrase,
      sessionSecret: 'session-secret-i3766-chart-0123456789abcdef',
    });
    t.after(gw.cleanup);

    const htmlPath = path.join(gw.workRoot, 'chart-demo.html');
    fs.writeFileSync(
      htmlPath,
      [
        '<!doctype html><html><head><meta charset="utf-8"><title>Chart Demo</title>',
        '<script src="/artifact-libs/chart.umd.js"></script>',
        '</head><body>',
        '<div class="leaf-metrics"><div class="leaf-metric"><div class="leaf-metric-label">Bundle</div><div class="leaf-metric-value">204 KB</div></div></div>',
        '<svg viewBox="0 0 120 40"><rect id="svg-box" class="leaf-svg-accent" x="4" y="4" width="112" height="32" rx="6"/></svg>',
        '<canvas id="demo-chart" width="320" height="160"></canvas>',
        '<script>',
        'window.__chartStatus = typeof window.Chart === "function" ? "loaded" : "missing";',
        'if (typeof window.Chart === "function") {',
        '  new window.Chart(document.getElementById("demo-chart").getContext("2d"), {',
        '    type: "bar", data: { labels: ["A","B"], datasets: [{ data: [12, 24] }] },',
        '    options: { animation: false, responsive: false, plugins: { legend: { display: false } } }',
        '  });',
        '  window.__chartRendered = true;',
        '}',
        '</script></body></html>',
      ].join('\n'),
      'utf8',
    );
    await waitForStatSettle();

    const { browser } = await launchLocalChromium({ headless: true });
    try {
      const context = await browser.newContext();
      assert.equal((await context.request.post(`${gw.baseUrl}/api/session`, { data: { passphrase }, headers: { Origin: gw.baseUrl, 'Content-Type': 'application/json' } })).status(), 200);

      const pageUrl = `${gw.baseUrl}/api/deliverables/${encodeURIComponent(htmlPath)}/1/page`;
      const standalone = await context.newPage();
      assert.equal((await standalone.goto(pageUrl, { waitUntil: 'networkidle' }))?.status(), 200);
      const standaloneCheck = await standalone.evaluate(() => {
        const w = window as unknown as { __chartStatus?: string; __chartRendered?: boolean };
        const metric = document.querySelector('.leaf-metric')!;
        const svgBox = document.getElementById('svg-box')!;
        const canvas = document.getElementById('demo-chart') as HTMLCanvasElement;
        const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
        let nonZeroAlpha = 0;
        for (let i = 3; i < pixels.length; i += 4) if (pixels[i] > 0) nonZeroAlpha += 1;
        const svgFill = getComputedStyle(svgBox).fill;
        svgBox.style.fill = 'var(--accent-surface)';
        return { origin: window.origin, chartStatus: w.__chartStatus, chartRendered: w.__chartRendered, nonZeroAlpha, metricBg: getComputedStyle(metric).backgroundColor, svgFill, accentSurface: getComputedStyle(svgBox).fill };
      });
      assert.equal(standaloneCheck.origin, 'null');
      assert.equal(standaloneCheck.chartStatus, 'loaded');
      assert.equal(standaloneCheck.chartRendered, true);
      assert.ok(standaloneCheck.nonZeroAlpha > 100);
      assert.equal(standaloneCheck.metricBg, 'rgb(247, 249, 248)');
      assert.equal(standaloneCheck.svgFill, standaloneCheck.accentSurface);
      assert.notEqual(standaloneCheck.svgFill, 'rgb(0, 0, 0)');

      const rawPageHtml = await (await context.request.get(pageUrl)).text();
      const origin = new URL(gw.baseUrl).origin;
      const csp = [
        "default-src 'none'",
        `script-src 'unsafe-inline' ${origin}`,
        `style-src 'unsafe-inline' ${origin}`,
        `img-src ${origin} data: blob:`,
        "connect-src 'none'",
        "form-action 'none'",
        "frame-src 'none'",
        "object-src 'none'",
      ].join('; ');
      const srcDoc = rawPageHtml.replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="${csp}"><base href="${pageUrl}">`);
      const hostPage = await context.newPage();
      await hostPage.goto(`${gw.baseUrl}/healthz`);
      await hostPage.setContent('<iframe id="f" sandbox="allow-scripts allow-downloads" style="width:640px;height:400px"></iframe>');
      await hostPage.evaluate((doc: string) => {
        (document.getElementById('f') as HTMLIFrameElement).srcdoc = doc;
      }, srcDoc);
      const frame = await (await hostPage.waitForSelector('#f')).contentFrame();
      assert.ok(frame);
      await frame.waitForFunction(() => (window as unknown as { __chartRendered?: boolean }).__chartRendered === true, { timeout: 10_000 });
      assert.equal(await frame.evaluate(() => typeof (window as unknown as { Chart?: unknown }).Chart), 'function');
    } finally {
      await closeBrowserWithTimeout(browser);
    }
  });

  it('offers masked Markdown download above the preview limit up to the raw limit', async (t) => {
    const stack = await startGatewayStack({ createWorkDir: true });
    t.after(stack.cleanup);
    const file = path.join(stack.workDir, 'big.md');
    const encoded = encodeURIComponent(file);
    const preview = () => fetch(`${stack.baseUrl}/api/work-file?path=${encoded}`);
    fs.writeFileSync(file, 'a'.repeat(2 * 1024 * 1024));
    const exact = await preview();
    assert.equal(exact.status, 200);
    assert.equal((await exact.json()).text.length, 2097152);
    fs.appendFileSync(file, '!');
    const over = await preview();
    assert.equal(over.status, 413);
    assert.equal((await over.json()).code, 'PREVIEW_TOO_LARGE');
    const raw = await fetch(`${stack.baseUrl}/api/deliverables/${encoded}/1/raw?download=1`);
    assert.equal(raw.status, 200);
    assert.match(raw.headers.get('content-disposition') ?? '', /attachment/);
    assert.equal(await raw.text(), fs.readFileSync(file, 'utf8'));
    fs.truncateSync(file, 16 * 1024 * 1024 + 1);
    assert.equal((await (await preview()).json()).code, 'TEXT_DOWNLOAD_TOO_LARGE');
  });
});

describe('Workspace deliverable access & policy boundaries', () => {
  it('switching workspaceDir via /api/settings or settings.json makes new workspace deliverables return 200 both live and after restart even when policy.json has old workFileRoots', async (t) => {
    const tmp = fs.realpathSync(makeTmpDir('leaf-deliv-ws-pos-'));
    const fakeHome = path.join(tmp, 'home');
    const dataDir = path.join(tmp, 'data');
    const wsA = path.join(tmp, 'workspace-a');
    const wsB = path.join(tmp, 'workspace-b');
    const wsTilde = path.join(fakeHome, 'custom-tilde-ws');
    for (const d of [fakeHome, dataDir, wsA, wsB, wsTilde]) fs.mkdirSync(d, { recursive: true });

    const fileA = path.join(wsA, 'old-report.md');
    const fileB = path.join(wsB, 'deliverables', 'I3749', 'new-report.md');
    const fileTilde = path.join(wsTilde, 'tilde-report.md');
    fs.mkdirSync(path.dirname(fileB), { recursive: true });
    fs.writeFileSync(fileA, '# Old Workspace A\n', 'utf8');
    fs.writeFileSync(fileB, '# New Workspace B Deliverable\n', 'utf8');
    fs.writeFileSync(fileTilde, '# Tilde Workspace Deliverable\n', 'utf8');

    const dbPath = path.join(dataDir, 'state.db');
    const settingsPath = path.join(dataDir, 'settings.json');
    const policyPath = path.join(dataDir, 'policy.json');
    const socketPath = path.join(dataDir, 'kernel.sock');
    fs.writeFileSync(policyPath, JSON.stringify({ schemaVersion: 1, workFileRoots: [wsA] }, null, 2), 'utf8');
    fs.writeFileSync(settingsPath, JSON.stringify({ workspaceDir: wsA }, null, 2), 'utf8');

    const env = makeEnv(fakeHome, { LEAF_DATA_DIR: dataDir });
    const kernelDb = openKernelDb(dbPath);
    const kernel = new KernelServer(kernelDb, { socketPath, groupCommitMs: 1, walCheckpointIntervalMs: 0 });
    await kernel.start();
    const kc = new KernelClient(socketPath);
    await kc.connect();
    await kc.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Leaf', status: 'idle', workDir: wsA } });

    const bootGw = () =>
      startGateway({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        tracesDir: path.join(dataDir, 'traces'),
        uploadsDir: path.join(dataDir, 'uploads'),
        settingsPath,
        policyFilePath: policyPath,
        socketPath,
        env,
      });

    let gw = await bootGw();
    t.after(async () => {
      await gw.close();
      await kc.close();
      await kernel.close();
      kernelDb.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const baseUrl = gw.address().url;
    assert.equal((await fetch(`${baseUrl}/api/work-file?path=${encodeURIComponent(fileA)}`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/work-file?path=${encodeURIComponent(fileB)}`)).status, 403);

    const putRes = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { workspaceDir: wsB } }),
    });
    assert.equal(putRes.status, 200, await putRes.clone().text());

    const liveWorkFile = await fetch(`${baseUrl}/api/work-file?path=${encodeURIComponent(fileB)}`);
    assert.equal(liveWorkFile.status, 200);
    assert.match(await liveWorkFile.text(), /New Workspace B Deliverable/);
    assert.equal((await fetch(`${baseUrl}/api/deliverables/${encodeURIComponent(fileB)}/1`)).status, 200);
    const liveDelivRaw = await fetch(`${baseUrl}/api/deliverables/${encodeURIComponent(fileB)}/1/raw`);
    assert.equal(liveDelivRaw.status, 200);
    assert.match(await liveDelivRaw.text(), /New Workspace B Deliverable/);

    await gw.close();
    gw = await bootGw();
    const restartedUrl = gw.address().url;
    const afterRestartWork = await fetch(`${restartedUrl}/api/work-file?path=${encodeURIComponent(fileB)}`);
    assert.equal(afterRestartWork.status, 200);
    assert.match(await afterRestartWork.text(), /New Workspace B Deliverable/);
    assert.equal((await fetch(`${restartedUrl}/api/deliverables/${encodeURIComponent(fileB)}/1/raw`)).status, 200);

    fs.writeFileSync(settingsPath, JSON.stringify({ workspaceDir: '~/custom-tilde-ws' }, null, 2), 'utf8');
    assert.equal((await fetch(`${restartedUrl}/api/work-file?path=${encodeURIComponent(fileTilde)}`)).status, 200);
    const tildeShortRes = await fetch(`${restartedUrl}/api/work-file?path=${encodeURIComponent('~/custom-tilde-ws/tilde-report.md')}`);
    assert.equal(tildeShortRes.status, 200);
    assert.match(await tildeShortRes.text(), /Tilde Workspace Deliverable/);
  });

  it('confines work-file HTTP reads to explicit roots even with home, discovery and managed reports present', async (t) => {
    const project = fs.realpathSync(makeTmpDir('leaf-project-'));
    t.after(() => fs.rmSync(project, { recursive: true, force: true }));
    const stack = await startGatewayStack({
      seed: (db, { workDir }) => {
        const now = Date.now();
        db.raw.prepare(`INSERT INTO actors (id, kind, name, status, work_dir, budget_cents, spent_cents, updated_at)
          VALUES ('root', 'root', 'Root', 'idle', ?, -1, 0, ?)`).run(workDir, now);
        db.raw.prepare(`INSERT OR REPLACE INTO kernel_meta (key, val, updated_at) VALUES ('discoveryProjects', ?, ?)`)
          .run(JSON.stringify({ actorId: 'root', workspace: workDir, roots: [project], selected: project }), now);
      },
      gatewayOptions: ({ dir, workDir }) => ({
        env: makeEnv(dir, {
          LEAF_WORK_FILE_ROOTS: workDir, LEAF_DATA_DIR: path.join(dir, 'data'),
          LEAF_HOME: path.join(dir, 'custom'), LEAF_WORKTREE_BASE_DIR: path.join(dir, 'trees'),
        }),
        requireAuth: false,
      }),
    });
    t.after(stack.cleanup);
    const { dir, workDir, dbPath, baseUrl } = stack;
    const reports = managedReportWorkspace(dbPath, { HOME: dir }, 'ensure');
    assert.ok(reports);
    const read = async (file: string) => (await fetch(`${baseUrl}/api/work-file?path=${encodeURIComponent(file)}`)).status;
    for (const root of [workDir, project, reports, 'LeafAgent/deliver', 'LeafAgent/projects', 'custom/deliver', 'trees', 'data/deliverables']) {
      const file = path.resolve(dir, root, path.basename(root) + '.md');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '# Test');
      assert.equal(await read(file), root === workDir ? 200 : 403, file);
    }
    // An existing denied file must not fall through to a same-named file in a different root.
    fs.writeFileSync(path.join(workDir, 'deliver.md'), '# Different file');
    assert.equal(await read('~/LeafAgent/deliver/deliver.md'), 403);
    const opts = { roots: [workDir], home: dir };
    assert.equal(createDeliverableInspectSession(opts).inspectMeta('~/LeafAgent/deliver/deliver.md', 'md', opts), null);
  });

  it('remaps issue reports by actor under arbitrary workspace parents for previews and metadata', (t) => {
    const base = makeTmpDir('leaf-reports-');
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const actor = path.join(base, 'Review');
    const rel = 'deliverables/I42/docs/report.md';
    const file = path.join(actor, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '# Review');
    for (const root of [base, actor, path.join(actor, 'deliverables')]) {
      const opts = { roots: [root] };
      const session = createDeliverableInspectSession(opts);
      for (const ref of [rel, `/other/team/Review/${rel}`, `D:/projects/Review/${rel}`]) {
        assert.equal(readWorkFileView(ref, opts).ok, true, ref);
        assert.equal(session.inspectMeta(ref, 'md', opts)?.size, 8, ref);
      }
      const other = `/other/team/Writer/${rel}`;
      assert.equal(readWorkFileView(other, opts).ok, false);
      assert.equal(session.inspectMeta(other, 'md', opts), null);
    }
  });

  it('explicit LEAF_WORK_FILE_ROOTS is NEVER widened by settings.json workspaceDir even when policy.json is present', (t) => {
    const tmp = makeTmpDir('leaf-deliv-ws-neg1-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const fakeHome = path.join(tmp, 'home');
    const dataDir = path.join(tmp, 'data');
    const allowedWs = path.join(tmp, 'allowed-ws');
    const outsideWs = path.join(tmp, 'outside-ws');
    for (const d of [fakeHome, dataDir, allowedWs, outsideWs]) fs.mkdirSync(d, { recursive: true });

    const allowedFile = path.join(allowedWs, 'ok.md');
    const outsideFile = path.join(outsideWs, 'secret.md');
    fs.writeFileSync(allowedFile, '# Allowed\n', 'utf8');
    fs.writeFileSync(outsideFile, '# Outside Secret\n', 'utf8');

    const settingsPath = path.join(dataDir, 'settings.json');
    const policyPath = path.join(dataDir, 'policy.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ workspaceDir: outsideWs }), 'utf8');
    fs.writeFileSync(policyPath, JSON.stringify({ schemaVersion: 1, workFileRoots: [outsideWs], historicalWorkFileRoots: [outsideWs] }), 'utf8');

    const env = makeEnv(fakeHome, { LEAF_DATA_DIR: dataDir, LEAF_WORK_FILE_ROOTS: allowedWs });
    const cfgWithPolicy = loadGatewayConfig({ settingsPath, policyFilePath: policyPath }, env);
    assert.deepEqual(cfgWithPolicy.fileReadRoots, [allowedWs]);
    assert.equal(cfgWithPolicy.workFileRoots.includes(outsideWs), false);
    assert.equal(cfgWithPolicy.workFileRoots.includes(fs.realpathSync(outsideWs)), false);
    assert.partialDeepStrictEqual(readWorkFileView(outsideFile, { roots: cfgWithPolicy.workFileRoots, home: fakeHome }), { ok: false, status: 403 });
    assert.equal(readWorkFileView(allowedFile, { roots: cfgWithPolicy.workFileRoots, home: fakeHome }).ok, true);

    fs.rmSync(policyPath);
    const cfgWithoutPolicy = loadGatewayConfig({ settingsPath, policyFilePath: policyPath }, env);
    assert.equal(cfgWithoutPolicy.workFileRoots.includes(outsideWs), false);
    assert.partialDeepStrictEqual(readWorkFileView(outsideFile, { roots: cfgWithoutPolicy.workFileRoots, home: fakeHome }), { ok: false, status: 403 });
  });

  it('protected/forbidden settings.json workspaceDir values are rejected even when policy.json has workFileRoots', (t) => {
    const tmp = makeTmpDir('leaf-deliv-ws-neg2-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const fakeHome = path.join(tmp, 'home');
    const dataDir = path.join(tmp, 'data');
    const wsA = path.join(tmp, 'ws-a');
    for (const d of [fakeHome, path.join(dataDir, 'backups'), wsA]) fs.mkdirSync(d, { recursive: true });

    const homeSecret = path.join(fakeHome, 'private.txt');
    const dataSecret = path.join(dataDir, 'backups', 'dump.txt');
    fs.writeFileSync(homeSecret, 'PRIVATE_HOME\n', 'utf8');
    fs.writeFileSync(dataSecret, 'DATA_BACKUP\n', 'utf8');

    const brokenLink = path.join(tmp, 'dangling-link');
    const linkToData = path.join(tmp, 'link-to-data');
    fs.symlinkSync('/etc/does-not-exist-i3749', brokenLink);
    fs.symlinkSync(dataDir, linkToData);

    const settingsPath = path.join(dataDir, 'settings.json');
    const policyPath = path.join(dataDir, 'policy.json');
    fs.writeFileSync(policyPath, JSON.stringify({ schemaVersion: 1, workFileRoots: [wsA] }), 'utf8');

    const cfg = loadGatewayConfig({ settingsPath, policyFilePath: policyPath }, makeEnv(fakeHome, { LEAF_DATA_DIR: dataDir }));
    for (const badWs of [dataDir, path.join(dataDir, 'backups'), fakeHome, '~', '/', '/tmp', os.tmpdir(), '/etc', brokenLink, path.join(brokenLink, 'child'), linkToData]) {
      fs.writeFileSync(settingsPath, JSON.stringify({ workspaceDir: badWs }), 'utf8');
      assert.deepEqual(cfg.workFileRoots, [wsA]);
      assert.partialDeepStrictEqual(readWorkFileView(homeSecret, { roots: cfg.workFileRoots, home: fakeHome }), { ok: false, status: 403 });
      assert.partialDeepStrictEqual(readWorkFileView(dataSecret, { roots: cfg.workFileRoots, home: fakeHome }), { ok: false, status: 403 });
      assert.partialDeepStrictEqual(readWorkFileView('/etc', { roots: cfg.workFileRoots, home: fakeHome }), { ok: false, status: 403 });
    }
  });
});

describe('Deliverable HTML <cap> short TTL, session binding, revocation & subresource boundary', () => {
  it('unit: computeDeliverableCap & parseAndVerifyDeliverableCap enforce short TTL, clock injection, session binding, and reject legacy static caps', () => {
    const secret = 'i4226-unit-secret-0123456789abcdef';
    const htmlPath = '/work/report.html';
    const t0 = 1_750_000_000_000;
    assert.equal(DEFAULT_DELIVERABLE_CAP_TTL_MS, 2 * 60 * 60 * 1000);

    const localCap = computeDeliverableCap(secret, htmlPath, 1, { nowMs: t0, ttlMs: 300_000 });
    assert.match(localCap, /^[A-Za-z0-9._-]+$/);

    const parsedOk = parseAndVerifyDeliverableCap(secret, htmlPath, 1, localCap, t0 + 299_999);
    assert.ok(parsedOk);
    assert.equal(parsedOk.expiresAtMs, t0 + 300_000);
    assert.deepEqual(parsedOk.scope, { kind: 'local' });
    assert.ok(parseAndVerifyDeliverableCap(secret, htmlPath, 1, localCap, t0 + 300_000));
    assert.equal(parseAndVerifyDeliverableCap(secret, htmlPath, 1, localCap, t0 + 300_001), null);
    assert.equal(parseAndVerifyDeliverableCap(secret, htmlPath, 1, '0123456789abcdef0123456789abcdef', t0), null);
    assert.equal(parseAndVerifyDeliverableCap(secret, '/work/other.html', 1, localCap, t0), null);
    assert.equal(parseAndVerifyDeliverableCap(secret, htmlPath, 2, localCap, t0), null);
    assert.equal(parseAndVerifyDeliverableCap('wrong-secret', htmlPath, 1, localCap, t0), null);
    const parts = localCap.split('.');
    parts[1] = (t0 + 999_999).toString(36);
    assert.equal(parseAndVerifyDeliverableCap(secret, htmlPath, 1, parts.join('.'), t0), null);

    const sessionCap = computeDeliverableCap(secret, htmlPath, 1, { sessionTokenId: 'a'.repeat(64), nowMs: t0, ttlMs: 300_000 });
    assert.equal(verifyDeliverableCap(secret, htmlPath, 1, localCap, { nowMs: t0, requireAuth: true }), false);
    assert.equal(verifyDeliverableCap(secret, htmlPath, 1, sessionCap, { nowMs: t0, requireAuth: true }), true);
    assert.equal(verifyDeliverableCap(secret, htmlPath, 1, sessionCap, { nowMs: t0, requireAuth: true, isScopeActive: () => false }), false);

    const shardedCap = computeDeliverableCap(secret, htmlPath, 1, { nowMs: t0, ttlMs: 300_000, shard: 'p01' });
    assert.match(shardedCap, /^v2\.[0-9a-z]+\.l\.[0-9a-f]{32}\.p01$/);
    assert.ok(parseAndVerifyDeliverableCap(secret, htmlPath, 1, shardedCap, t0, 'p01'));
    assert.equal(parseAndVerifyDeliverableCap(secret, htmlPath, 1, shardedCap, t0, 'p02'), null);
    assert.equal(parseAndVerifyDeliverableCap(secret, htmlPath, 1, shardedCap, t0), null);
    assert.equal(parseAndVerifyDeliverableCap(secret, htmlPath, 1, shardedCap.replace(/\.p01$/, '.p02'), t0, 'p01'), null);
    assert.ok(parseAndVerifyDeliverableCap(secret, htmlPath, 1, localCap, t0, null));
  });

  it('HTTP E2E: sharded page capabilities survive loopback proxy Host rewriting and opaque-origin assets', async (t) => {
    const passphrase = 'owner-passphrase-shard';
    const sessionSecret = 'session-secret-shard-0123456789abcdef';
    const gw = await bootDeliverableGateway('leaf-deliv-shard-', {
      requireAuth: true,
      authPassphrase: passphrase,
      sessionSecret,
      deliverableShard: 'p01',
      consoleBaseUrl: 'https://hosted.example',
      trustProxy: 'loopback',
    });
    t.after(gw.cleanup);

    const htmlPath = path.join(gw.workRoot, 'report.html');
    fs.mkdirSync(path.join(gw.workRoot, 'assets'), { recursive: true });
    fs.writeFileSync(htmlPath, '<!doctype html><html><head><link rel="stylesheet" href="assets/style.css"></head><body>Ready</body></html>', 'utf8');
    fs.writeFileSync(path.join(gw.workRoot, 'assets', 'style.css'), 'body { color: red; }', 'utf8');
    const host = `127.0.0.1:${gw.port}`;
    const login = await fetch(`${gw.baseUrl}/api/session`, {
      method: 'POST',
      headers: { Host: host, Origin: 'https://hosted.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ passphrase }),
    });
    assert.equal(login.status, 200);
    const cookie = String(login.headers.get('set-cookie') ?? '').split(';', 1)[0];
    assert.match(cookie, /^leaf_session=/);

    const pageUrl = `${gw.baseUrl}/api/deliverables/${encodeURIComponent(htmlPath)}/1/page`;
    const page = await fetch(pageUrl, { headers: { Host: host, Origin: 'https://hosted.example', Cookie: cookie } });
    assert.equal(page.status, 200);
    const pageHtml = await page.text();
    const capMatch = /\/page\/([^/]+)\//.exec(pageHtml);
    assert.ok(capMatch?.[1]);
    assert.match(capMatch[1], /^v2\.[0-9a-z]+\.[^/]+\.[0-9a-f]{32}\.p01$/);

    const assetUrl = `${gw.baseUrl}/api/deliverables/${encodeURIComponent(htmlPath)}/1/page/${capMatch[1]}/assets/style.css`;
    const asset = await fetch(assetUrl, { headers: { Host: host, Origin: 'null' } });
    assert.equal(asset.status, 200);
    assert.equal(await asset.text(), 'body { color: red; }');
    const assetHead = await fetch(assetUrl, { method: 'HEAD', headers: { Host: host, Origin: 'null' } });
    assert.equal(assetHead.status, 200);
    const crossSiteAsset = await fetch(assetUrl, { headers: { Host: host, Origin: 'https://evil.example', Cookie: cookie } });
    assert.equal(crossSiteAsset.status, 403);

    for (const suffix of ['?standalone=1', '?frame=1']) {
      const res = await fetch(pageUrl + suffix, { headers: { Host: host, Origin: 'https://hosted.example', Cookie: cookie } });
      assert.equal(res.status, 200, suffix);
    }
    const state = await fetch(`${pageUrl}/state`, {
      method: 'PUT',
      headers: { Host: host, Origin: 'https://hosted.example', Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: { ready: true } }),
    });
    assert.equal(state.status, 200);
    const reply = await fetch(`${pageUrl}/reply`, {
      method: 'POST',
      headers: { Host: host, Origin: 'https://hosted.example', Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Follow up' }),
    });
    assert.equal(reply.status, 200);
    const crossSiteReply = await fetch(`${pageUrl}/reply`, {
      method: 'POST',
      headers: { Host: host, Origin: 'https://evil.example', Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Cross site' }),
    });
    assert.equal(crossSiteReply.status, 403);
    const raw = await fetch(`${gw.baseUrl}/api/deliverables/${encodeURIComponent(htmlPath)}/1/raw`, {
      headers: { Host: host, Origin: 'https://hosted.example', Cookie: cookie },
    });
    assert.equal(raw.status, 200);
  });

  it('bounds private image, font and PDF reuse by the verified capability, including conditional and range responses', async (t) => {
    let now = Date.now();
    const gw = await bootDeliverableGateway('leaf-asset-cache-', {
      now: () => now, deliverableCapTtlMs: 300_000, sessionSecret: 'asset-cache-test-secret',
    });
    t.after(gw.cleanup);
    const file = path.join(gw.workRoot, 'book.html');
    fs.writeFileSync(file, '<h1>Book</h1>');
    const page = `${gw.baseUrl}/api/deliverables/${encodeURIComponent(file)}/1/page`;
    const cap = extractBaseCap((await rawHttpRequest(page)).body.toString());
    const asset = `${page}/${cap}/`;
    const assets = ['plate.webp', 'plate.png', 'plate.jpg', 'figure.svg', 'type.woff2', 'book.pdf'];
    for (const name of assets) {
      fs.writeFileSync(path.join(gw.workRoot, name), name === 'figure.svg' ? '<svg>' + ' '.repeat(3000) + '</svg>' : 'bytes');
    }
    await waitForStatSettle();
    const headers = { Origin: 'null', 'Accept-Encoding': 'br' };
    for (const name of assets) {
      const url = asset + name;
      const first = await rawHttpRequest(url, { headers });
      assert.equal(first.status, 200);
      assert.equal(first.headers['cache-control'], 'private, max-age=120, must-revalidate');
      assert.ok(first.headers.etag);
      assert.equal(first.headers['access-control-allow-origin'], 'null');
      for (const field of ['Origin', 'Cookie', 'Authorization', 'Sec-Fetch-Dest']) {
        assert.ok(first.headers.vary?.split(', ').includes(field));
      }
      if (name === 'figure.svg') {
        assert.equal(first.headers['content-encoding'], 'br');
        assert.match(first.headers.vary!, /Accept-Encoding/);
      }
      const unchanged = await rawHttpRequest(url, { headers: { ...headers, 'If-None-Match': first.headers.etag } });
      assert.equal(unchanged.status, 304);
      for (const key of ['cache-control', 'etag', 'vary', 'access-control-allow-origin', 'content-security-policy']) {
        assert.equal(unchanged.headers[key], first.headers[key], key);
      }
      const head = await rawHttpRequest(url, { method: 'HEAD' });
      assert.equal(head.headers['cache-control'], first.headers['cache-control']);
      assert.equal(head.headers['access-control-allow-origin'], undefined);
      const download = await rawHttpRequest(url + '?download=1');
      assert.equal(download.headers['cache-control'], 'private, no-cache');
    }
    const pdf = asset + 'book.pdf';
    const range = await rawHttpRequest(pdf, { headers: { Range: 'bytes=1-2' } });
    assert.equal(range.status, 206);
    assert.equal(range.headers['cache-control'], 'private, max-age=120, must-revalidate');
    const bad = await rawHttpRequest(pdf, { headers: { Range: 'bytes=20-' } });
    assert.equal(bad.status, 416);
    assert.equal(bad.headers['cache-control'], 'no-store');

    const plate = asset + 'plate.webp';
    const embedded = await rawHttpRequest(plate, { headers: { 'Sec-Fetch-Dest': 'image' } });
    assert.match(embedded.headers.vary!, /Sec-Fetch-Dest/);
    assert.doesNotMatch(embedded.headers.vary!, /Authorization/);
    const raw = await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodeURIComponent(path.join(gw.workRoot, 'plate.webp'))}/1/raw`);
    assert.equal(raw.status, 200);
    assert.equal(raw.headers['cache-control'], 'private, no-cache');
    const etag = embedded.headers.etag!;
    const conditional = { 'If-None-Match': etag };
    now += 295_050;
    const nearExpiry = await rawHttpRequest(plate, { headers: conditional });
    assert.equal(nearExpiry.status, 304);
    assert.equal(nearExpiry.headers['cache-control'], 'private, max-age=4, must-revalidate');
    fs.writeFileSync(path.join(gw.workRoot, 'plate.webp'), 'changed');
    const changed = await rawHttpRequest(plate, { headers: conditional });
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.etag, etag);
    now += 4500;
    assert.equal((await rawHttpRequest(plate)).headers['cache-control'], 'private, no-cache');
    now += 500;
    const expired = await rawHttpRequest(plate, { headers: { 'If-None-Match': changed.headers.etag! } });
    assert.equal(expired.status, 403);
    assert.equal(expired.headers['cache-control'], 'no-store');
  });

  it('HTTP E2E (requireAuth=true): session-bound <cap> loads static subresources in opaque origin, expires on TTL, invalidates on logout, and blocks cross-session/cross-path/forged caps', async (t) => {
    let fakeNow = Date.now();
    const passphrase = 'i4226-owner-passphrase';
    const sessionSecret = 'i4226-session-secret-0123456789abcdef';
    const gw = await bootDeliverableGateway('leaf-deliv-cap-auth-', {
      requireAuth: true,
      authPassphrase: passphrase,
      sessionSecret,
      now: () => fakeNow,
      deliverableCapTtlMs: 5 * 60 * 1000,
    });
    t.after(gw.cleanup);

    const { workRoot: workDir, baseUrl } = gw;
    for (const sub of ['assets', 'a/b/c/d/e', '.git', 'node_modules/evil']) {
      fs.mkdirSync(path.join(workDir, sub), { recursive: true });
    }
    const htmlA = path.join(workDir, 'report.html');
    const htmlB = path.join(workDir, 'other.html');
    fs.writeFileSync(htmlA, '<!doctype html><html><head><title>Report A</title></head><body><h1>A</h1></body></html>', 'utf8');
    fs.writeFileSync(htmlB, '<!doctype html><html><head><title>Report B</title></head><body><h1>B</h1></body></html>', 'utf8');
    fs.writeFileSync(path.join(workDir, 'assets/style.css'), 'body { color: #111; }\n', 'utf8');
    fs.writeFileSync(path.join(workDir, 'assets/app.js'), 'console.log("ok");\n', 'utf8');
    fs.writeFileSync(path.join(workDir, 'assets/chart.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(path.join(workDir, 'assets/data.json'), '{"ok":true}\n', 'utf8');
    fs.writeFileSync(path.join(workDir, 'a/b/c/d/ok.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(workDir, 'a/b/c/d/e/too-deep.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    for (const [rel, content] of [
      ['secret-logic.ts', 'export const x = 1;\n'],
      ['notes.md', '# Private Notes\n'],
      ['dump.txt', 'private text\n'],
      ['state.db', 'sqlite-bytes\n'],
      ['config.yml', 'token: abc\n'],
      ['package.json', '{"name":"private"}\n'],
      ['settings.json', '{"apiKey":"x"}\n'],
      ['Makefile', 'all:\n\techo hi\n'],
      ['.git/HEAD', 'ref: refs/heads/main\n'],
      ['node_modules/evil/index.js', 'module.exports = 1;\n'],
    ]) {
      fs.writeFileSync(path.join(workDir, rel), content, 'utf8');
    }

    const encA = encodeURIComponent(htmlA);
    const encB = encodeURIComponent(htmlB);
    const login = async () => {
      const res = await fetch(`${baseUrl}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
        body: JSON.stringify({ passphrase }),
      });
      assert.equal(res.status, 200);
      return extractCookiePair(res);
    };
    const cookieA = await login();
    const cookieB = await login();
    assert.notEqual(cookieA, cookieB);

    const pageA = await fetch(`${baseUrl}/api/deliverables/${encA}/1/page`, { headers: { Cookie: cookieA } });
    assert.equal(pageA.status, 200);
    const csp = pageA.headers.get('content-security-policy') ?? '';
    assert.equal(pageA.headers.get('referrer-policy'), 'no-referrer');
    const capA = extractBaseCap(await pageA.text());
    assert.ok(capA.startsWith('v2.'));
    const capAPrefix = `${baseUrl}/api/deliverables/${encA}/1/page/${capA}/`;
    for (const directive of [
      'sandbox allow-scripts allow-downloads', "default-src 'none'", `base-uri ${capAPrefix}`,
      `script-src 'unsafe-inline' ${capAPrefix} ${baseUrl}/artifact-libs/`,
      "connect-src 'none'", "form-action 'none'", "frame-src 'none'", "object-src 'none'",
      "worker-src 'none'", "frame-ancestors 'self'",
    ]) {
      assert.ok(csp.includes(directive), `missing directive ${directive} in ${csp}`);
    }

    for (const rel of ['assets/style.css', 'assets/app.js', 'assets/chart.png', 'assets/data.json', 'a/b/c/d/ok.png']) {
      const subRes = await fetch(`${baseUrl}/api/deliverables/${encA}/1/page/${capA}/${rel}`, { headers: { Origin: 'null' } });
      assert.equal(subRes.status, 200);
      assert.equal(subRes.headers.get('referrer-policy'), 'no-referrer');
    }

    for (const blockedRel of [
      'secret-logic.ts', 'notes.md', 'dump.txt', 'state.db', 'config.yml',
      'package.json', 'settings.json', 'Makefile', '.git/HEAD', 'node_modules/evil/index.js', 'a/b/c/d/e/too-deep.png',
    ]) {
      assert.equal((await fetch(`${baseUrl}/api/deliverables/${encA}/1/page/${capA}/${blockedRel}`, { headers: { Origin: 'null' } })).status, 403);
      assert.equal(readDeliverablePageAsset(htmlA, blockedRel, { roots: [workDir] }).ok, false);
      const download = `${baseUrl}/api/deliverables/${encA}/1/page/${capA}/${blockedRel}?download=1`;
      assert.equal((await fetch(download)).status, 403);
      assert.equal((await fetch(download, { headers: { Cookie: cookieA, Origin: 'null' } })).status, 403);
      const saved = await fetch(download, { headers: { Cookie: cookieA } });
      if (blockedRel === 'dump.txt' || blockedRel === 'notes.md') {
        assert.equal(saved.status, 200);
        assert.equal(saved.headers.get('content-disposition'), 'attachment');
        assert.equal(saved.headers.get('access-control-allow-origin'), null);
        assert.equal(await saved.text(), fs.readFileSync(path.join(workDir, blockedRel), 'utf8'));
      } else assert.equal(saved.status, 403);
    }

    assert.equal((await fetch(`${baseUrl}/api/deliverables/${encB}/1/page/${capA}/assets/style.css`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/deliverables/${encA}/2/page/${capA}/assets/style.css`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/deliverables/${encA}/1/page/v2.zzzzzz.l.${'0'.repeat(32)}/assets/style.css`)).status, 401);
    const localCap = computeDeliverableCap(sessionSecret, htmlA, 1, { nowMs: fakeNow });
    assert.equal((await fetch(`${baseUrl}/api/deliverables/${encA}/1/page/${localCap}/assets/style.css`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/deliverables/${encA}/1/page/${capA}/assets/style.css`, { headers: { Cookie: cookieB } })).status, 403);

    const image = `${baseUrl}/api/deliverables/${encA}/1/page/${capA}/assets/chart.png`;
    const lan = await rawHttpRequest(image, { headers: { Host: 'gateway.example', 'Sec-Fetch-Dest': 'image' } });
    assert.equal(lan.status, 200);
    assert.equal(lan.headers['cache-control'], 'private, no-cache');
    const etag = (await fetch(image)).headers.get('etag')!;
    const crossSession = await fetch(image, { headers: { Cookie: cookieB, 'If-None-Match': etag } });
    assert.equal(crossSession.status, 403);
    assert.equal(crossSession.headers.get('cache-control'), 'no-store');
    const logout = await fetch(`${baseUrl}/api/session`, { method: 'DELETE', headers: { Cookie: cookieA, Origin: baseUrl } });
    assert.equal(logout.status, 200);
    assert.equal(logout.headers.get('clear-site-data'), '"cache"');
    const revoked = await fetch(image, { headers: { 'If-None-Match': etag } });
    assert.equal(revoked.status, 401);
    assert.equal(revoked.headers.get('cache-control'), 'no-store');
    assert.equal((await fetch(`${baseUrl}/api/deliverables/${encA}/1/page/${capA}/assets/style.css`, { headers: { Origin: 'null' } })).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/deliverables/${encA}/1/page/${capA}/assets/style.css`, { headers: { Cookie: cookieB } })).status, 403);

    const pageB = await fetch(`${baseUrl}/api/deliverables/${encA}/1/page`, { headers: { Cookie: cookieB } });
    assert.equal(pageB.status, 200);
    const capB = extractBaseCap(await pageB.text());
    assert.equal((await fetch(`${baseUrl}/api/deliverables/${encA}/1/page/${capB}/assets/style.css`, { headers: { Origin: 'null' } })).status, 200);

    fakeNow += 5 * 60 * 1000 + 1;
    assert.equal((await fetch(`${baseUrl}/api/deliverables/${encA}/1/page/${capB}/assets/style.css`, { headers: { Origin: 'null' } })).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/deliverables/${encA}/1/page/${capB}/assets/style.css`, { headers: { Cookie: cookieB } })).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/deliverables/${encA}/1/page/state?cap=${capB}`, { headers: { Cookie: cookieB } })).status, 403);
  });
});

describe('Video deliverable 206 Range streaming,.vtt subtitle allowlist & Tauri media-src', () => {
  it('unit: classifies .mp4/.webm/.mov as format=video, exposes .mov/.m4a/.vtt MIMEs, allowlists .vtt page assets, and declares Tauri media-src', () => {
    assert.deepEqual(inferFileFormat('deliverables/I5190/walkthrough.mp4'), { format: 'video', mime: 'video/mp4' });
    assert.deepEqual(inferFileFormat('deliverables/I5190/WALKTHROUGH.WEBM'), { format: 'video', mime: 'video/webm' });
    assert.deepEqual(inferFileFormat('deliverables/I5190/screen.MOV'), { format: 'video', mime: 'video/quicktime' });
    assert.deepEqual(inferFileFormat('deliverables/I5190/chapters.vtt'), { format: 'other', mime: 'text/vtt; charset=utf-8' });

    assert.equal(inferAssetMime('walkthrough.mp4'), 'video/mp4');
    assert.equal(inferAssetMime('walkthrough.webm'), 'video/webm');
    assert.equal(inferAssetMime('walkthrough.mov'), 'video/quicktime');
    assert.equal(inferAssetMime('narration.m4a'), 'audio/mp4');
    assert.equal(inferAssetMime('chapters.vtt'), 'text/vtt; charset=utf-8');

    assert.deepEqual(checkDeliverablePageAssetPath('chapters.vtt'), { ok: true, cleanedRel: 'chapters.vtt' });
    assert.deepEqual(checkDeliverablePageAssetPath('captions/zh-CN.VTT'), { ok: true, cleanedRel: 'captions/zh-CN.VTT' });
    assert.deepEqual(checkDeliverablePageAssetPath('media/clip.mov'), { ok: true, cleanedRel: 'media/clip.mov' });
    assert.deepEqual(checkDeliverablePageAssetPath('media/voice.m4a'), { ok: true, cleanedRel: 'media/voice.m4a' });
    assert.equal(checkDeliverablePageAssetPath('../outside.vtt').ok, false);
    assert.equal(checkDeliverablePageAssetPath('.hidden.vtt').ok, false);

    const links = extractFileLinksFromText(
      'Walkthrough: ![[deliverables/I5190/demo.mp4|15s Walkthrough]] ![[deliverables/I5190/clip.webm]] ![[deliverables/I5190/mac.mov]]',
    );
    assert.equal(links.length, 3);
    assert.deepEqual(
      links.map((l) => ({ name: l.name, format: l.format, mime: l.mime, role: l.role })),
      [
        { name: 'demo.mp4', format: 'video', mime: 'video/mp4', role: 'result' },
        { name: 'clip.webm', format: 'video', mime: 'video/webm', role: 'result' },
        { name: 'mac.mov', format: 'video', mime: 'video/quicktime', role: 'result' },
      ],
    );

    const tauriConf = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'tauri.conf.json'), 'utf8'),
    ) as { app: { security: { csp: string } } };
    const csp = tauriConf.app.security.csp;
    assert.ok(csp.includes("media-src 'self' http://127.0.0.1:* http://localhost:* blob:"));
    assert.ok(csp.includes('http://[::1]:*'));
  });

  it('HTTP 200/206/416/304/HEAD streaming on /raw and /page/:cap/:asset with zero whole-file heap reads, If-Range, .vtt allowlist, and 403 security invariants', async (t) => {
    const sessionSecret = 'i5190-video-range-secret-0123456789abcdef';
    const gw = await bootDeliverableGateway('leaf-i5190-video-range-', { sessionSecret });
    t.after(gw.cleanup);

    const { tmpDir, workRoot } = gw;
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });

    const delivDir = path.join(workRoot, 'deliverables', 'I5190');
    fs.mkdirSync(path.join(delivDir, 'captions'), { recursive: true });

    // Deterministic non-repeating 4096-byte payload so every byte slice is uniquely verifiable
    const mp4Size = 4096;
    const mp4Bytes = Buffer.alloc(mp4Size);
    for (let i = 0; i < mp4Size; i += 1) {
      mp4Bytes[i] = (i * 73 + (i >> 4) * 19 + 0x2b) & 0xff;
    }
    // ISO BMFF ftyp box signature at head
    Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]).copy(mp4Bytes, 0);
    const mp4Path = path.join(delivDir, 'walkthrough.mp4');
    fs.writeFileSync(mp4Path, mp4Bytes);
    const expectedMp4Sha = crypto.createHash('sha256').update(mp4Bytes).digest('hex');

    const webmBytes = crypto.randomBytes(1536);
    const webmPath = path.join(delivDir, 'walkthrough.webm');
    fs.writeFileSync(webmPath, webmBytes);

    const movBytes = crypto.randomBytes(1024);
    const movPath = path.join(delivDir, 'walkthrough.mov');
    fs.writeFileSync(movPath, movBytes);

    const m4aBytes = crypto.randomBytes(768);
    const m4aPath = path.join(delivDir, 'narration.m4a');
    fs.writeFileSync(m4aPath, m4aBytes);

    const emptyMp4Path = path.join(delivDir, 'empty.mp4');
    fs.writeFileSync(emptyMp4Path, Buffer.alloc(0));

    const vttText = [
      'WEBVTT',
      '',
      '1',
      '00:00.000 --> 00:04.500',
      '首次打开引导：自动勾选唯一就绪引擎',
      '',
      '2',
      '00:04.500 --> 00:10.000',
      '点击进入主对话：顶栏即刻显示所选模型',
      '',
    ].join('\n');
    const vttPath = path.join(delivDir, 'walkthrough.vtt');
    const subVttPath = path.join(delivDir, 'captions', 'zh.vtt');
    fs.writeFileSync(vttPath, vttText, 'utf8');
    fs.writeFileSync(subVttPath, vttText, 'utf8');

    const htmlPath = path.join(delivDir, 'player.html');
    fs.writeFileSync(
      htmlPath,
      '<!doctype html><html><head><title>Player</title></head><body><video src="walkthrough.mp4"><track kind="captions" src="walkthrough.vtt" default></video></body></html>',
      'utf8',
    );

    // Security redline fixtures (outside root, symlinks, hardlinks, secrets)
    const outsideMp4 = path.join(outsideDir, 'outside.mp4');
    const outsideVtt = path.join(outsideDir, 'outside.vtt');
    fs.writeFileSync(outsideMp4, 'OUTSIDE-MP4', 'utf8');
    fs.writeFileSync(outsideVtt, 'WEBVTT\n\nOUTSIDE', 'utf8');
    const symlinkMp4 = path.join(delivDir, 'symlink-outside.mp4');
    const symlinkIntraMp4 = path.join(delivDir, 'symlink-intra.mp4');
    const symlinkVtt = path.join(delivDir, 'symlink-outside.vtt');
    fs.symlinkSync(outsideMp4, symlinkMp4);
    fs.symlinkSync(mp4Path, symlinkIntraMp4);
    fs.symlinkSync(outsideVtt, symlinkVtt);
    const hardlinkSrcMp4 = path.join(delivDir, 'hardlink-src.mp4');
    const hardlinkAliasMp4 = path.join(delivDir, 'hardlink-alias.mp4');
    fs.writeFileSync(hardlinkSrcMp4, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]));
    fs.linkSync(hardlinkSrcMp4, hardlinkAliasMp4);
    const secretEnvPath = path.join(delivDir, '.env');
    fs.writeFileSync(secretEnvPath, 'API_SECRET=1', 'utf8');

    await waitForStatSettle();

    const cap = computeDeliverableCap(sessionSecret, htmlPath, 1);
    const encodedHtml = encodeURIComponent(htmlPath);
    const rawMp4Url = `${gw.baseUrl}/api/deliverables/${encodeURIComponent(mp4Path)}/1/raw`;
    const pageMp4Url = `${gw.baseUrl}/api/deliverables/${encodedHtml}/1/page/${cap}/walkthrough.mp4`;
    const expectedInlineMediaCsp =
      "sandbox; default-src 'none'; media-src 'self' blob:; img-src 'self' data:; style-src 'unsafe-inline'";

    // Zero synchronous heap-read guarantee across metadata view, inspectDeliverableMeta, and HTTP 200/206/304/416/HEAD
    const workOpts = { roots: [workRoot] };
    const readSyncSpy = mock.method(fs, 'readFileSync');
    try {
      const fileView = readDeliverableFileView(mp4Path, 1, { ...workOpts, capSecret: sessionSecret });
      assert.equal(fileView.ok, true);
      if (fileView.ok) {
        assert.equal(fileView.view.format, 'video');
        assert.equal(fileView.view.mime, 'video/mp4');
        assert.equal(fileView.view.size, mp4Size);
        assert.equal(fileView.view.text, undefined);
        assert.equal(fileView.view.dataUrl, undefined);
        assert.equal(fileView.view.page, undefined);
      }

      const metaRes = await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodeURIComponent(mp4Path)}/1`);
      assert.equal(metaRes.status, 200);
      const metaJson = JSON.parse(metaRes.body.toString('utf8')) as { format: string; mime: string; size: number };
      assert.equal(metaJson.format, 'video');
      assert.equal(metaJson.mime, 'video/mp4');
      assert.equal(metaJson.size, mp4Size);

      const inspected = inspectDeliverableMeta(mp4Path, 'video', workOpts);
      assert.ok(inspected);
      assert.equal(inspected.size, mp4Size);
      assert.equal(inspected.mime, 'video/mp4');

      const headSidecars = async (url: string) =>
        (await rawHttpRequest(url, { method: 'HEAD' })).headers['x-leaf-video-sidecars'];
      const emptyUrl = `${gw.baseUrl}/api/deliverables/${encodeURIComponent(emptyMp4Path)}/1/raw`;
      assert.equal(await headSidecars(emptyUrl), undefined);
      assert.equal(await headSidecars(pageMp4Url), undefined);
      assert.equal(await headSidecars(rawMp4Url), 'vtt');
      fs.writeFileSync(path.join(delivDir, 'walkthrough.poster.webp'), 'poster');
      assert.equal(await headSidecars(rawMp4Url), 'poster.webp,vtt');
      fs.symlinkSync(outsideVtt, path.join(delivDir, 'empty.vtt'));
      fs.linkSync(hardlinkSrcMp4, path.join(delivDir, 'empty.poster.webp'));
      assert.equal(await headSidecars(emptyUrl), undefined);

      for (const targetUrl of [rawMp4Url, pageMp4Url]) {
        // 1) Full 200 OK (even when client advertises Accept-Encoding: br, gzip — media must never be compressed)
        const full200 = await rawHttpRequest(targetUrl, { headers: { 'Accept-Encoding': 'br, gzip' } });
        assert.equal(full200.status, 200);
        assert.equal(full200.headers['content-type'], 'video/mp4');
        assert.equal(full200.headers['accept-ranges'], 'bytes');
        assert.equal(full200.headers['content-encoding'], undefined);
        assert.equal(full200.headers['content-length'], String(mp4Size));
        assert.equal(full200.headers['content-disposition'], 'inline; filename="walkthrough.mp4"');
        assert.equal(full200.headers['content-security-policy'], expectedInlineMediaCsp);
        assert.equal(full200.headers['x-content-type-options'], 'nosniff');
        assert.equal(full200.headers['referrer-policy'], 'no-referrer');
        assert.equal(full200.byteLength, mp4Size);
        assert.equal(full200.sha256, expectedMp4Sha);
        const strongEtag = String(full200.headers.etag ?? '');
        assert.match(strongEtag, /^"stat-[0-9a-f]+-[0-9a-f]{32}"$/, 'media stream must emit strong ETag for If-Range');

        // 2) ?download=1 switches to attachment + strict sandbox CSP
        const dl200 = await rawHttpRequest(`${targetUrl}?download=1`);
        assert.equal(dl200.status, 200);
        assert.equal(dl200.headers['content-disposition'], 'attachment; filename="walkthrough.mp4"');
        assert.equal(dl200.headers['content-security-policy'], 'sandbox');
        assert.equal(dl200.byteLength, mp4Size);

        // 3) Safari / WKWebView 2-byte probe: Range: bytes=0-1 -> 206
        const probe206 = await rawHttpRequest(targetUrl, { headers: { Range: 'bytes=0-1' } });
        assert.equal(probe206.status, 206);
        assert.equal(probe206.headers['accept-ranges'], 'bytes');
        assert.equal(probe206.headers['content-range'], `bytes 0-1/${mp4Size}`);
        assert.equal(probe206.headers['content-length'], '2');
        assert.deepEqual(probe206.body, mp4Bytes.subarray(0, 2));

        // 4) Arbitrary mid-file seek: Range: bytes=128-383 -> 206
        const mid206 = await rawHttpRequest(targetUrl, { headers: { Range: 'bytes=128-383' } });
        assert.equal(mid206.status, 206);
        assert.equal(mid206.headers['content-range'], `bytes 128-383/${mp4Size}`);
        assert.equal(mid206.headers['content-length'], '256');
        assert.deepEqual(mid206.body, mp4Bytes.subarray(128, 384));

        // 5) Open-ended start: Range: bytes=0- -> 206
        const openZero206 = await rawHttpRequest(targetUrl, { headers: { Range: 'bytes=0-' } });
        assert.equal(openZero206.status, 206);
        assert.equal(openZero206.headers['content-range'], `bytes 0-${mp4Size - 1}/${mp4Size}`);
        assert.equal(openZero206.headers['content-length'], String(mp4Size));
        assert.equal(openZero206.sha256, expectedMp4Sha);

        // 6) Open-ended offset: Range: bytes=3000- -> 206
        const openMid206 = await rawHttpRequest(targetUrl, { headers: { Range: 'bytes=3000-' } });
        assert.equal(openMid206.status, 206);
        assert.equal(openMid206.headers['content-range'], `bytes 3000-${mp4Size - 1}/${mp4Size}`);
        assert.equal(openMid206.headers['content-length'], String(mp4Size - 3000));
        assert.deepEqual(openMid206.body, mp4Bytes.subarray(3000));

        // 7) Suffix / tail range: Range: bytes=-16 -> 206
        const tail206 = await rawHttpRequest(targetUrl, { headers: { Range: 'bytes=-16' } });
        assert.equal(tail206.status, 206);
        assert.equal(tail206.headers['content-range'], `bytes ${mp4Size - 16}-${mp4Size - 1}/${mp4Size}`);
        assert.equal(tail206.headers['content-length'], '16');
        assert.deepEqual(tail206.body, mp4Bytes.subarray(mp4Size - 16));

        // 8) Clamped end & oversized suffix -> 206 clamped to totalSize - 1
        const clampedEnd206 = await rawHttpRequest(targetUrl, { headers: { Range: `bytes=${mp4Size - 10}-999999` } });
        assert.equal(clampedEnd206.status, 206);
        assert.equal(clampedEnd206.headers['content-range'], `bytes ${mp4Size - 10}-${mp4Size - 1}/${mp4Size}`);
        assert.deepEqual(clampedEnd206.body, mp4Bytes.subarray(mp4Size - 10));

        const hugeSuffix206 = await rawHttpRequest(targetUrl, { headers: { Range: 'bytes=-999999' } });
        assert.equal(hugeSuffix206.status, 206);
        assert.equal(hugeSuffix206.headers['content-range'], `bytes 0-${mp4Size - 1}/${mp4Size}`);
        assert.equal(hugeSuffix206.byteLength, mp4Size);

        // 9) Multi-part range declines multipart/byteranges with full 200 OK (RFC 9110 §14.2)
        const multi200 = await rawHttpRequest(targetUrl, { headers: { Range: 'bytes=0-15, 32-47' } });
        assert.equal(multi200.status, 200);
        assert.equal(multi200.byteLength, mp4Size);

        // 10) Out-of-bounds & invalid Range syntax -> 416 + Content-Range: bytes */<size>
        for (const badRange of [
          `bytes=${mp4Size}-${mp4Size + 10}`,
          `bytes=${mp4Size}-`,
          'bytes=999999-',
          'bytes=200-100',
          'bytes=-0',
          'bytes=-',
          'bytes=abc-def',
          'items=0-15',
          `bytes=${mp4Size + 10}-${mp4Size + 20}, ${mp4Size + 30}-${mp4Size + 40}`,
        ]) {
          const r416 = await rawHttpRequest(targetUrl, { headers: { Range: badRange } });
          assert.equal(r416.status, 416, `expected 416 for Range: ${badRange}`);
          assert.equal(r416.headers['content-range'], `bytes */${mp4Size}`);
          assert.equal(r416.headers['content-length'], '0');
          assert.equal(r416.headers['accept-ranges'], 'bytes');
          assert.equal(r416.byteLength, 0);
        }

        // 11) If-Range strong ETag match -> 206; stale or weak ETag -> full 200
        const ifRangeHit = await rawHttpRequest(targetUrl, {
          headers: { Range: 'bytes=0-15', 'If-Range': strongEtag },
        });
        assert.equal(ifRangeHit.status, 206);
        assert.equal(ifRangeHit.byteLength, 16);

        const ifRangeMissStale = await rawHttpRequest(targetUrl, {
          headers: { Range: 'bytes=0-15', 'If-Range': '"stat-1000-00000000000000000000000000000000"' },
        });
        assert.equal(ifRangeMissStale.status, 200);
        assert.equal(ifRangeMissStale.byteLength, mp4Size);

        const ifRangeMissWeak = await rawHttpRequest(targetUrl, {
          headers: { Range: 'bytes=0-15', 'If-Range': `W/${strongEtag}` },
        });
        assert.equal(ifRangeMissWeak.status, 200);
        assert.equal(ifRangeMissWeak.byteLength, mp4Size);

        // 12) If-None-Match -> 304, and HEAD probes (both full and Range)
        const r304 = await rawHttpRequest(targetUrl, { headers: { 'If-None-Match': strongEtag } });
        assert.equal(r304.status, 304);
        assert.equal(r304.headers['accept-ranges'], 'bytes');
        assert.equal(r304.byteLength, 0);

        const headFull = await rawHttpRequest(targetUrl, { method: 'HEAD' });
        assert.equal(headFull.status, 200);
        assert.equal(headFull.headers['content-length'], String(mp4Size));
        assert.equal(headFull.headers['accept-ranges'], 'bytes');
        assert.equal(headFull.byteLength, 0);

        const headPart = await rawHttpRequest(targetUrl, { method: 'HEAD', headers: { Range: 'bytes=0-31' } });
        assert.equal(headPart.status, 206);
        assert.equal(headPart.headers['content-range'], `bytes 0-31/${mp4Size}`);
        assert.equal(headPart.headers['content-length'], '32');
        assert.equal(headPart.byteLength, 0);
      }

      // .webm, .mov, and .m4a also stream with 206 Partial Content and exact MIME types
      for (const [filePath, relName, expectedMime, srcBuf] of [
        [webmPath, 'walkthrough.webm', 'video/webm', webmBytes],
        [movPath, 'walkthrough.mov', 'video/quicktime', movBytes],
        [m4aPath, 'narration.m4a', 'audio/mp4', m4aBytes],
      ] as const) {
        for (const u of [
          `${gw.baseUrl}/api/deliverables/${encodeURIComponent(filePath)}/1/raw`,
          `${gw.baseUrl}/api/deliverables/${encodedHtml}/1/page/${cap}/${relName}`,
        ]) {
          const r = await rawHttpRequest(u, { headers: { Range: 'bytes=10-41' } });
          assert.equal(r.status, 206);
          assert.equal(r.headers['content-type'], expectedMime);
          assert.equal(r.headers['content-range'], `bytes 10-41/${srcBuf.byteLength}`);
          assert.deepEqual(r.body, srcBuf.subarray(10, 42));
        }
      }

      // 0-byte video: 200 without Range, 416 with Range
      const empty200 = await rawHttpRequest(emptyUrl);
      assert.equal(empty200.status, 200);
      assert.equal(empty200.headers['content-length'], '0');
      assert.equal(empty200.byteLength, 0);
      const empty416 = await rawHttpRequest(emptyUrl, { headers: { Range: 'bytes=0-' } });
      assert.equal(empty416.status, 416);
      assert.equal(empty416.headers['content-range'], 'bytes */0');

      assert.equal(readSyncSpy.mock.callCount(), 0, 'video/audio endpoints must never call fs.readFileSync');
    } finally {
      readSyncSpy.mock.restore();
    }

    // Mid-stream abort during 206 range response must release fd immediately (zero fd leak)
    const realMp4Path = fs.realpathSync(mp4Path);
    await new Promise<void>((resolve, reject) => {
      const u = new URL(rawMp4Url);
      const req = http.request(
        { hostname: u.hostname, port: u.port, path: u.pathname, method: 'GET', headers: { Range: 'bytes=0-4095' } },
        (res) => {
          assert.equal(res.statusCode, 206);
          res.once('data', () => req.destroy());
        },
      );
      req.on('close', () => resolve());
      req.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'ECONNRESET') resolve();
        else reject(err);
      });
      req.end();
    });
    await delay(40);
    assert.equal(countOpenFdsPointingTo(realMp4Path), 0);

    // .vtt subtitle allowlist & MIME verification on both /raw and /page/:cap/:asset
    for (const vttUrl of [
      `${gw.baseUrl}/api/deliverables/${encodeURIComponent(vttPath)}/1/raw`,
      `${gw.baseUrl}/api/deliverables/${encodedHtml}/1/page/${cap}/walkthrough.vtt`,
      `${gw.baseUrl}/api/deliverables/${encodedHtml}/1/page/${cap}/captions/zh.vtt`,
    ]) {
      const vttRes = await rawHttpRequest(vttUrl);
      assert.equal(vttRes.status, 200);
      assert.equal(vttRes.headers['content-type'], 'text/vtt; charset=utf-8');
      assert.equal(vttRes.headers['x-content-type-options'], 'nosniff');
      assert.equal(vttRes.body.toString('utf8'), vttText);
    }

    // #7: Origin: null CORS unlock on /page/:cap/:asset ONLY for media & text/vtt
    const pageVttUrl = `${gw.baseUrl}/api/deliverables/${encodedHtml}/1/page/${cap}/walkthrough.vtt`;
    const nullOriginVtt200 = await rawHttpRequest(pageVttUrl, { headers: { Origin: 'null' } });
    assert.equal(nullOriginVtt200.status, 200);
    assert.equal(nullOriginVtt200.headers['access-control-allow-origin'], 'null');
    assert.equal(nullOriginVtt200.headers.vary, 'Origin');
    assert.equal(nullOriginVtt200.body.toString('utf8'), vttText);

    const vttEtag = String(nullOriginVtt200.headers.etag ?? '');
    const nullOriginVtt304 = await rawHttpRequest(pageVttUrl, {
      headers: { Origin: 'null', 'If-None-Match': vttEtag },
    });
    assert.equal(nullOriginVtt304.status, 304);
    assert.equal(nullOriginVtt304.headers['access-control-allow-origin'], 'null');
    assert.equal(nullOriginVtt304.headers.vary, 'Origin');

    const noOriginVtt = await rawHttpRequest(pageVttUrl);
    assert.equal(noOriginVtt.headers['access-control-allow-origin'], undefined);
    assert.equal(noOriginVtt.headers.vary, 'Origin');

    const nullOriginMp4206 = await rawHttpRequest(pageMp4Url, {
      headers: { Origin: 'null', Range: 'bytes=0-63' },
    });
    assert.equal(nullOriginMp4206.status, 206);
    assert.equal(nullOriginMp4206.headers['access-control-allow-origin'], 'null');
    assert.equal(nullOriginMp4206.headers.vary, 'Origin');
    assert.equal(nullOriginMp4206.byteLength, 64);

    const nullOriginMp4416 = await rawHttpRequest(pageMp4Url, {
      headers: { Origin: 'null', Range: `bytes=${mp4Size + 100}-` },
    });
    assert.equal(nullOriginMp4416.status, 416);
    assert.equal(nullOriginMp4416.headers['access-control-allow-origin'], 'null');
    assert.equal(nullOriginMp4416.headers.vary, 'Origin');

    for (const evilTarget of [pageVttUrl, pageMp4Url]) {
      const foreignRes = await rawHttpRequest(evilTarget, {
        headers: { Origin: 'https://evil.example' },
      });
      assert.equal(foreignRes.status, 403);
      assert.equal(foreignRes.headers['access-control-allow-origin'], undefined);
    }

    // Security redlines (403 on path traversal, symlinks, hardlinks, secrets, forged/foreign-origin caps)
    for (const blockedRaw of [
      outsideMp4,
      outsideVtt,
      path.join(workRoot, '..', 'outside', 'outside.mp4'),
      symlinkMp4,
      symlinkIntraMp4,
      symlinkVtt,
      hardlinkAliasMp4,
      secretEnvPath,
    ]) {
      assert.equal(
        (await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodeURIComponent(blockedRaw)}/1/raw`, { headers: { Range: 'bytes=0-15' } })).status,
        403,
        `expected 403 for raw path ${blockedRaw}`,
      );
    }

    for (const blockedRel of [
      'symlink-outside.mp4',
      'symlink-intra.mp4',
      'symlink-outside.vtt',
      'hardlink-alias.mp4',
      '.env',
      '..%2F..%2F..%2Foutside%2Foutside.mp4',
      '..%2F..%2F..%2Foutside%2Foutside.vtt',
    ]) {
      assert.equal(
        (await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodedHtml}/1/page/${cap}/${blockedRel}`, { headers: { Range: 'bytes=0-15' } })).status,
        403,
        `expected 403 for page asset ${blockedRel}`,
      );
    }
    assert.equal(
      (await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodedHtml}/1/page/v2.zzzzzz.l.${'0'.repeat(32)}/walkthrough.mp4`)).status,
      403,
    );
    assert.equal(countOpenFdsPointingTo(realMp4Path), 0);
  });

  it('GET /api/deliverables/:path/1?status=1 checks real file existence, reports mtime, and returns 404 after deletion', async (t) => {
    const tmp = makeTmpDir('leaf-i5377-status-');
    const workRoot = path.join(tmp, 'work');
    const delivDir = path.join(workRoot, 'deliverables', 'I5377');
    fs.mkdirSync(delivDir, { recursive: true });
    const htmlPath = path.join(delivDir, 'report.html');
    fs.writeFileSync(htmlPath, '<h1>VERSION ONE</h1>');
    const v1Mtime = new Date(Date.now() - 10_000);
    fs.utimesSync(htmlPath, v1Mtime, v1Mtime);

    const symlinkPath = path.join(delivDir, 'link.html');
    fs.symlinkSync(htmlPath, symlinkPath);
    const hardlinkPath = path.join(delivDir, 'hard.html');
    const hardTarget = path.join(delivDir, 'hard-target.html');
    fs.writeFileSync(hardTarget, '<h1>HARD</h1>');
    fs.linkSync(hardTarget, hardlinkPath);
    const envPath = path.join(delivDir, '.env');
    fs.writeFileSync(envPath, 'SECRET=1\n');

    const gw = await startGatewayStack({
      dir: tmp,
      gatewayOptions: {
        workFileRoots: [workRoot],
      },
    });
    t.after(async () => {
      await gw.cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const relPath = 'deliverables/I5377/report.html';
    const statusUrl = `${gw.baseUrl}/api/deliverables/${encodeURIComponent(relPath)}/1?status=1`;

    // 1) Existing file returns 200 with real mtime
    const r1 = await rawHttpRequest(statusUrl);
    assert.equal(r1.status, 200);
    const j1 = JSON.parse(r1.body.toString('utf8')) as { v: number; versions: number; currentPath: string; mtime: number };
    assert.equal(j1.v, 1);
    assert.equal(j1.currentPath, relPath);
    assert.equal(j1.mtime, Math.floor(fs.statSync(htmlPath).mtimeMs));

    // 2) In-place overwrite advances mtime
    fs.writeFileSync(htmlPath, '<h1>VERSION TWO UPDATED</h1>');
    const v2Mtime = new Date(Date.now() - 2_000);
    fs.utimesSync(htmlPath, v2Mtime, v2Mtime);
    const r2 = await rawHttpRequest(statusUrl);
    assert.equal(r2.status, 200);
    const j2 = JSON.parse(r2.body.toString('utf8')) as { mtime: number };
    assert.ok(j2.mtime > j1.mtime, `expected mtime to advance (${j2.mtime} > ${j1.mtime})`);

    // 3) Security checks on ?status=1 (symlink, hardlink, secret) -> 403
    for (const blocked of [
      'deliverables/I5377/link.html',
      'deliverables/I5377/hard.html',
      'deliverables/I5377/.env',
    ]) {
      const rb = await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodeURIComponent(blocked)}/1?status=1`);
      assert.equal(rb.status, 403, `expected 403 for ${blocked}`);
    }

    // 4) Deleted or missing file returns 404 (not hardcoded 200)
    fs.unlinkSync(htmlPath);
    const rDeleted = await rawHttpRequest(statusUrl);
    assert.equal(rDeleted.status, 404);
    const rMissing = await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodeURIComponent('deliverables/I5377/missing.html')}/1?status=1`);
    assert.equal(rMissing.status, 404);
  });

  it('inline PDF deliverables serve viewer-safe CSP (no bare sandbox) across 200/206/304/416/HEAD & render in Chromium inline <object> + new tab while preserving strict sandbox on active/scriptable raw types', async (t) => {
    const sessionSecret = 'i5407-pdf-csp-secret-0123456789abcdef';
    const gw = await bootDeliverableGateway('leaf-i5407-pdf-csp-', { sessionSecret });
    t.after(gw.cleanup);

    const delivDir = path.join(gw.workRoot, 'deliverables', 'I5407');
    fs.mkdirSync(delivDir, { recursive: true });

    const objs = [
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
      '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 240] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
      '4 0 obj\n<< /Length 44 >>\nstream\nBT /F1 18 Tf 24 140 Td (Hello I5407 PDF) Tj ET\nendstream\nendobj\n',
      '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    ];
    let pdfSrc = '%PDF-1.4\n';
    const offsets = [0];
    for (const o of objs) {
      offsets.push(Buffer.byteLength(pdfSrc, 'utf8'));
      pdfSrc += o;
    }
    const xrefOffset = Buffer.byteLength(pdfSrc, 'utf8');
    pdfSrc += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i < offsets.length; i += 1) {
      pdfSrc += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    pdfSrc += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
    const pdfBytes = Buffer.from(pdfSrc, 'utf8');

    const pdfPath = path.join(delivDir, 'spec.pdf');
    const htmlPath = path.join(delivDir, 'index.html');
    fs.writeFileSync(pdfPath, pdfBytes);
    fs.writeFileSync(htmlPath, '<!doctype html><html><body><a href="spec.pdf" target="_blank">Spec PDF</a></body></html>', 'utf8');

    const activeFixtures: Array<[string, string]> = [
      ['untrusted.html', '<!doctype html><script>alert(1)</script>'],
      ['untrusted.htm', '<script>alert(1)</script>'],
      ['untrusted.xhtml', '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>'],
      ['untrusted.svg', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'],
      ['untrusted.xml', '<?xml version="1.0"?><root><script xmlns="http://www.w3.org/1999/xhtml">alert(1)</script></root>'],
      ['untrusted.js', 'window.__pwned = true;\n'],
      ['untrusted.mjs', 'export const pwned = true;\n'],
    ];
    for (const [name, content] of activeFixtures) {
      fs.writeFileSync(path.join(delivDir, name), content, 'utf8');
    }
    fs.writeFileSync(path.join(delivDir, 'notes.txt'), 'plain notes\n', 'utf8');
    await waitForStatSettle();

    assert.equal(DELIVERABLE_PDF_INLINE_CSP.includes('sandbox'), false);
    assert.ok(DELIVERABLE_PDF_INLINE_CSP.includes("default-src 'none'"));
    assert.ok(DELIVERABLE_PDF_INLINE_CSP.includes("object-src 'self'"));
    assert.ok(DELIVERABLE_PDF_INLINE_CSP.includes("frame-ancestors 'self'"));

    const cap = computeDeliverableCap(sessionSecret, htmlPath, 1);
    const rawPdfUrl = `${gw.baseUrl}/api/deliverables/${encodeURIComponent('deliverables/I5407/spec.pdf')}/1/raw`;
    const pagePdfUrl = `${gw.baseUrl}/api/deliverables/${encodeURIComponent(htmlPath)}/1/page/${cap}/spec.pdf`;

    for (const pdfUrl of [rawPdfUrl, pagePdfUrl]) {
      const r200 = await rawHttpRequest(pdfUrl);
      assert.equal(r200.status, 200);
      assert.equal(r200.headers['content-type'], 'application/pdf');
      assert.equal(r200.headers['content-disposition'], 'inline; filename="spec.pdf"');
      assert.equal(r200.headers['x-content-type-options'], 'nosniff');
      assert.equal(r200.headers['referrer-policy'], 'no-referrer');
      assert.equal(r200.headers['content-security-policy'], DELIVERABLE_PDF_INLINE_CSP);
      assert.equal(r200.byteLength, pdfBytes.length);

      const etag = String(r200.headers.etag ?? '');
      assert.match(etag, /^"stat-[0-9a-f]+-[0-9a-f]{32}"$/);

      const rHead = await rawHttpRequest(pdfUrl, { method: 'HEAD' });
      assert.equal(rHead.status, 200);
      assert.equal(rHead.headers['content-security-policy'], DELIVERABLE_PDF_INLINE_CSP);
      assert.equal(rHead.headers['content-disposition'], 'inline; filename="spec.pdf"');

      const r206 = await rawHttpRequest(pdfUrl, { headers: { Range: 'bytes=0-7', 'If-Range': etag } });
      assert.equal(r206.status, 206);
      assert.equal(r206.headers['content-security-policy'], DELIVERABLE_PDF_INLINE_CSP);
      assert.equal(r206.headers['content-disposition'], 'inline; filename="spec.pdf"');
      assert.equal(r206.body.toString('utf8'), '%PDF-1.4');

      const r304 = await rawHttpRequest(pdfUrl, { headers: { 'If-None-Match': etag } });
      assert.equal(r304.status, 304);
      assert.equal(r304.headers['content-security-policy'], DELIVERABLE_PDF_INLINE_CSP);
      assert.equal(r304.headers['x-content-type-options'], 'nosniff');

      const r416 = await rawHttpRequest(pdfUrl, { headers: { Range: `bytes=${pdfBytes.length + 100}-` } });
      assert.equal(r416.status, 416);
      assert.equal(r416.headers['content-security-policy'], DELIVERABLE_PDF_INLINE_CSP);

      const rDl = await rawHttpRequest(`${pdfUrl}?download=1`);
      assert.equal(rDl.status, 200);
      assert.equal(rDl.headers['content-disposition'], 'attachment; filename="spec.pdf"');
      assert.equal(rDl.headers['content-security-policy'], 'sandbox');

      const rDl304 = await rawHttpRequest(`${pdfUrl}?download=1`, { headers: { 'If-None-Match': etag } });
      assert.equal(rDl304.status, 304);
      assert.equal(rDl304.headers['content-security-policy'], 'sandbox');
    }

    // Active/scriptable deliverables strictly enforce Content-Security-Policy: sandbox + attachment + nosniff
    for (const [name] of activeFixtures) {
      const activeUrl = `${gw.baseUrl}/api/deliverables/${encodeURIComponent(`deliverables/I5407/${name}`)}/1/raw`;
      const activeRes = await rawHttpRequest(activeUrl);
      assert.equal(activeRes.status, 200, `expected 200 for ${name}`);
      assert.equal(activeRes.headers['content-security-policy'], 'sandbox', `expected bare sandbox CSP on ${name}`);
      assert.equal(activeRes.headers['x-content-type-options'], 'nosniff');
      assert.equal(activeRes.headers['content-disposition'], `attachment; filename="${name}"`);
    }
    const txtRes = await rawHttpRequest(`${gw.baseUrl}/api/deliverables/${encodeURIComponent('deliverables/I5407/notes.txt')}/1/raw`);
    assert.equal(txtRes.status, 200);
    assert.equal(txtRes.headers['content-security-policy'], 'sandbox');

    // Real full Chromium verification (built-in PDF viewer requires full Chromium rather than headless-shell)
    const avail = isLocalChromiumAvailable();
    if (!avail.available) {
      t.skip(`[CAPABILITY_SKIP] Chromium unavailable (${avail.reason})`);
      return;
    }
    const launched = await launchLocalChromium({ headless: true, preferFullChromium: true });
    const { browser, chromium } = launched;
    let foreignServer: http.Server | null = null;
    try {
      if (chromium.kind !== 'chromium') {
        t.skip('[CAPABILITY_SKIP] Full Chromium binary (with built-in PDF viewer) unavailable; only headless-shell found');
        return;
      }
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      const cspErrors: string[] = [];
      page.on('console', (m) => {
        if (m.type() === 'error' && /content security policy/i.test(m.text())) {
          cspErrors.push(m.text());
        }
      });

      await page.goto(`${gw.baseUrl}/healthz`);
      await page.setContent([
        '<!doctype html><html><body style="margin:0;height:100vh;display:flex;flex-direction:column">',
        `<a id="pdf-new-tab" href="${rawPdfUrl}" target="_blank" rel="noopener noreferrer">新标签页打开</a>`,
        `<object id="pdf-inline-obj" data="${rawPdfUrl}" type="application/pdf" style="width:960px;height:640px">`,
        '<div id="pdf-fallback">当前浏览器暂不支持内嵌预览 PDF</div>',
        '</object></body></html>',
      ].join(''));

      await page.waitForFunction(
        () => Boolean(document.getElementById('pdf-inline-obj')),
        { timeout: 5_000 },
      );
      await delay(900);

      const inlineState = await page.evaluate(() => {
        const fb = document.getElementById('pdf-fallback');
        const rect = fb?.getBoundingClientRect();
        return {
          pdfViewerEnabled: navigator.pdfViewerEnabled,
          fallbackVisible: Boolean(rect && rect.width > 0 && rect.height > 0),
        };
      });
      assert.equal(inlineState.pdfViewerEnabled, true);
      assert.equal(inlineState.fallbackVisible, false, 'inline <object> must render PDF viewer instead of fallback');
      const inlineExtFrame = page.frames().find((f) => f.url().startsWith('chrome-extension://'));
      assert.ok(inlineExtFrame, 'expected Chromium built-in PDF viewer extension frame in inline <object>');
      const inlineEmbedType = await inlineExtFrame.evaluate(
        () => document.querySelector('pdf-viewer')?.shadowRoot?.querySelector('embed')?.getAttribute('type') ?? null,
      );
      assert.equal(inlineEmbedType, 'application/x-google-chrome-pdf');
      assert.deepEqual(cspErrors, []);

      // Top-level "新标签页打开" loads Chromium's built-in PDF viewer (not blank page)
      const [popup] = await Promise.all([
        context.waitForEvent('page'),
        page.click('#pdf-new-tab'),
      ]);
      await popup.waitForLoadState('load');
      await delay(900);
      assert.equal(popup.url(), rawPdfUrl);
      const popupExtFrame = popup.frames().find((f) => f.url().startsWith('chrome-extension://'));
      assert.ok(popupExtFrame, 'expected Chromium built-in PDF viewer extension frame in new tab');
      const popupEmbedType = await popupExtFrame.evaluate(
        () => document.querySelector('pdf-viewer')?.shadowRoot?.querySelector('embed')?.getAttribute('type') ?? null,
      );
      assert.equal(popupEmbedType, 'application/x-google-chrome-pdf');

      // Cross-origin framing from a foreign origin is blocked by frame-ancestors 'self'
      foreignServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body><iframe id="foreign-pdf" src="${rawPdfUrl}" style="width:600px;height:400px"></iframe></body></html>`);
      });
      await new Promise<void>((resolve) => foreignServer!.listen(0, '127.0.0.1', () => resolve()));
      const foreignPort = (foreignServer.address() as { port: number }).port;
      const foreignPage = await context.newPage();
      await foreignPage.goto(`http://127.0.0.1:${foreignPort}/`, { waitUntil: 'load' });
      await delay(700);
      const foreignExtFrame = foreignPage.frames().find((f) => f.url().startsWith('chrome-extension://'));
      assert.equal(foreignExtFrame, undefined, "frame-ancestors 'self' must block cross-origin PDF embedding");
    } finally {
      if (foreignServer) foreignServer.close();
      await closeBrowserWithTimeout(browser);
    }
  });
});
