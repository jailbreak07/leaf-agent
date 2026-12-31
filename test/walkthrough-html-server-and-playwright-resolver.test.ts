import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DELIVERABLE_ARTIFACT_BASE_CSS } from '../packages/platform/src/index.ts';
import {
  DEFAULT_BROWSER_CACHE_FALLBACKS,
  closeBrowserWithTimeout,
  discoverWorkspaceBrowserCacheDirs,
  isLocalChromiumAvailable,
  launchLocalChromium,
  resolveChromiumExecutable,
} from '../scripts/lib/playwright-resolver.ts';
import {
  injectWalkthroughHtmlBaseCss,
  runWalkthroughCli,
  startWalkthroughHtmlFileServer,
} from '../scripts/walkthrough-recorder.ts';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');

const tempDirs: string[] = [];

function makeTempDir(prefix = 'leaf-pw-walkthrough-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeChromiumCache(cacheRoot: string, revision = '1260', withFfmpeg = true): string {
  const binDir = path.join(cacheRoot, `chromium_headless_shell-${revision}`, 'chrome-headless-shell-linux64');
  fs.mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, 'chrome-headless-shell');
  fs.writeFileSync(binPath, '#!/bin/sh\nexit 0\n', 'utf8');
  fs.chmodSync(binPath, 0o755);
  if (withFfmpeg) {
    fs.mkdirSync(path.join(cacheRoot, 'ffmpeg-1013'), { recursive: true });
  }
  return binPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('playwright-resolver isolated HOME fallback discovery', () => {
  it('exposes portable standard shared browser cache fallbacks without private paths', () => {
    if (process.platform !== 'win32') {
      assert.deepEqual(DEFAULT_BROWSER_CACHE_FALLBACKS, [
        '/ms-playwright',
        '/var/cache/ms-playwright',
        '/opt/ms-playwright',
      ]);
    }
    for (const p of DEFAULT_BROWSER_CACHE_FALLBACKS) {
      assert.ok(!/\/home\/|\/Users\/|\/srv\//.test(p), `Fallback path must stay portable: ${p}`);
    }
  });

  it('falls back cleanly across isolated HOME, LEAF_DELIVERABLES_DIR, passwdHome, shared system fallbacks, and explicit PLAYWRIGHT_BROWSERS_PATH', () => {
    const tmp = makeTempDir();
    const isolatedHome = path.join(tmp, 'isolated-home');
    const isolatedXdg = path.join(tmp, 'isolated-xdg');
    const emptyRepo = path.join(tmp, 'repo');
    const passwdHome = path.join(tmp, 'os-user-home');
    const sharedFallback = path.join(tmp, 'opt-ms-playwright');
    const workspaceRoot = path.join(tmp, 'workspace');
    const deliverablesDir = path.join(workspaceRoot, 'deliverables', 'sample');
    const explicitDir = path.join(tmp, 'explicit-browsers');
    for (const d of [isolatedHome, isolatedXdg, emptyRepo, passwdHome, sharedFallback, deliverablesDir, explicitDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const baseEnv: NodeJS.ProcessEnv = {
      HOME: isolatedHome,
      XDG_CACHE_HOME: isolatedXdg,
    };

    // 1. Shared system fallback (e.g. /opt/ms-playwright) resolves when isolated HOME & passwdHome are empty.
    const sharedBin = createFakeChromiumCache(sharedFallback);
    const fromShared = resolveChromiumExecutable({
      repoRoot: emptyRepo,
      env: baseEnv,
      passwdHome,
      fallbackCacheDirs: [sharedFallback],
    });
    assert.equal(fromShared.browsersPath, sharedFallback);
    assert.equal(fromShared.executablePath, sharedBin);
    assert.equal(fromShared.kind, 'headless-shell');

    // 2. OS passwd user home cache wins over system fallback when worker HOME is isolated.
    const passwdCache = path.join(passwdHome, '.cache', 'ms-playwright');
    const passwdBin = createFakeChromiumCache(passwdCache);
    const fromPasswd = resolveChromiumExecutable({
      repoRoot: emptyRepo,
      env: baseEnv,
      passwdHome,
      fallbackCacheDirs: [sharedFallback],
    });
    assert.equal(fromPasswd.browsersPath, passwdCache);
    assert.equal(fromPasswd.executablePath, passwdBin);

    // 3. Workspace cache derived from LEAF_WORK_DIR or LEAF_DELIVERABLES_DIR wins over passwdHome fallback.
    const wsCache = path.join(workspaceRoot, '.cache', 'ms-playwright');
    const wsBin = createFakeChromiumCache(wsCache);
    assert.ok(
      discoverWorkspaceBrowserCacheDirs(emptyRepo, { ...baseEnv, LEAF_WORK_DIR: workspaceRoot }).includes(wsCache),
    );
    const fromWorkDir = resolveChromiumExecutable({
      repoRoot: emptyRepo,
      env: { ...baseEnv, LEAF_WORK_DIR: workspaceRoot },
      passwdHome,
      fallbackCacheDirs: [sharedFallback],
    });
    assert.equal(fromWorkDir.browsersPath, wsCache);
    assert.equal(fromWorkDir.executablePath, wsBin);

    assert.ok(
      discoverWorkspaceBrowserCacheDirs(emptyRepo, { ...baseEnv, LEAF_DELIVERABLES_DIR: deliverablesDir }).includes(wsCache),
    );
    const fromWs = resolveChromiumExecutable({
      repoRoot: emptyRepo,
      env: { ...baseEnv, LEAF_DELIVERABLES_DIR: deliverablesDir },
      passwdHome,
      fallbackCacheDirs: [sharedFallback],
    });
    assert.equal(fromWs.browsersPath, wsCache);
    assert.equal(fromWs.executablePath, wsBin);

    // 4. Explicit PLAYWRIGHT_BROWSERS_PATH always wins with highest priority.
    const explicitBin = createFakeChromiumCache(explicitDir);
    const fromExplicit = resolveChromiumExecutable({
      repoRoot: emptyRepo,
      env: {
        ...baseEnv,
        LEAF_DELIVERABLES_DIR: deliverablesDir,
        PLAYWRIGHT_BROWSERS_PATH: explicitDir,
      },
      passwdHome,
      fallbackCacheDirs: [sharedFallback],
    });
    assert.equal(fromExplicit.browsersPath, explicitDir);
    assert.equal(fromExplicit.executablePath, explicitBin);
  });

  it('launchLocalChromium passes discovered PLAYWRIGHT_BROWSERS_PATH and executablePath into isolated launchEnv and strips LEAF_DELIVERABLES_DIR', async () => {
    const tmp = makeTempDir();
    const isolatedHome = path.join(tmp, 'worker-home');
    const workspaceRoot = path.join(tmp, 'workspace');
    const deliverablesDir = path.join(workspaceRoot, 'deliverables', 'sample');
    const wsCache = path.join(workspaceRoot, '.cache', 'ms-playwright');
    fs.mkdirSync(isolatedHome, { recursive: true });
    fs.mkdirSync(deliverablesDir, { recursive: true });
    const fakeBin = createFakeChromiumCache(wsCache);

    const fakeModulePath = path.join(tmp, 'fake-pw.mjs');
    fs.writeFileSync(
      fakeModulePath,
      [
        'export const chromium = {',
        '  async launch(opts) {',
        '    globalThis.__capturedLaunchOpts = opts;',
        '    return { on() {}, async close() {}, version() { return "mock-1.0"; } };',
        '  },',
        '};',
      ].join('\n'),
      'utf8',
    );

    const { browser, chromium } = await launchLocalChromium({
      headless: true,
      repoRoot: tmp,
      modulePath: fakeModulePath,
      env: {
        HOME: isolatedHome,
        XDG_CACHE_HOME: path.join(isolatedHome, '.cache'),
        LEAF_DELIVERABLES_DIR: deliverablesDir,
        TMPDIR: tmp,
      },
    });
    await browser.close();

    const captured = (globalThis as unknown as {
      __capturedLaunchOpts?: { executablePath?: string; env?: Record<string, string> };
    }).__capturedLaunchOpts;
    assert.equal(chromium.browsersPath, wsCache);
    assert.equal(chromium.executablePath, fakeBin);
    assert.equal(captured?.executablePath, fakeBin);
    assert.equal(captured?.env?.PLAYWRIGHT_BROWSERS_PATH, wsCache);
    assert.equal(captured?.env?.LEAF_DELIVERABLES_DIR, undefined);
    assert.notEqual(captured?.env?.HOME, isolatedHome);
  });
});

describe('walkthrough-recorder --html-file ephemeral HTTP server', () => {
  it('injects DELIVERABLE_ARTIFACT_BASE_CSS idempotently while ignoring HTML comments', () => {
    const raw = '<!doctype html><html><!-- <head><style data-leaf-artifact-base></style></head> --><head><title>T</title></head><body>Hi</body></html>';
    const injected = injectWalkthroughHtmlBaseCss(raw);
    assert.ok(injected.includes(`<style data-leaf-artifact-base>${DELIVERABLE_ARTIFACT_BASE_CSS}</style>`));
    assert.ok(injected.indexOf('<style data-leaf-artifact-base>') > injected.indexOf('<head><title>T</title>'));
    assert.equal(injectWalkthroughHtmlBaseCss(injected), injected);
  });

  it('serves HTML with injected base CSS, /artifact-libs/chart.umd.js, and confined sibling assets over 127.0.0.1:0', async (t) => {
    const tmp = makeTempDir();
    const htmlDir = path.join(tmp, 'report-dir');
    const outsideDir = path.join(tmp, 'outside');
    fs.mkdirSync(htmlDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const htmlPath = path.join(htmlDir, 'dashboard.html');
    const originalHtml = '<!doctype html><html><head><title>Demo</title><script src="/artifact-libs/chart.umd.js"></script></head><body><h1>Demo</h1></body></html>';
    fs.writeFileSync(htmlPath, originalHtml, 'utf8');
    fs.writeFileSync(path.join(htmlDir, 'data.json'), '{"ok":true}', 'utf8');
    fs.writeFileSync(path.join(htmlDir, 'sub.html'), '<!doctype html><html><head></head><body>Sub</body></html>', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'nope', 'utf8');
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(htmlDir, 'escape.txt'));
    }

    const server = await startWalkthroughHtmlFileServer(htmlPath, { repoRoot: REPO_ROOT, env: {} });
    t.after(async () => {
      await server.close();
    });

    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/dashboard\.html$/);
    assert.ok(![8787, 8790, 3000].includes(server.port));

    // Entry HTML injects base CSS without mutating file on disk.
    const htmlRes = await fetch(server.url);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type') ?? '', /^text\/html/);
    const servedHtml = await htmlRes.text();
    assert.ok(servedHtml.includes(`<style data-leaf-artifact-base>${DELIVERABLE_ARTIFACT_BASE_CSS}</style>`));
    assert.equal(fs.readFileSync(htmlPath, 'utf8'), originalHtml);

    // /artifact-libs/chart.umd.js is served byte-identical from repo gateway assets.
    const expectedChart = fs.readFileSync(path.join(REPO_ROOT, 'packages', 'gateway', 'assets', 'chart.umd.js'));
    const chartRes = await fetch(`${server.origin}/artifact-libs/chart.umd.js`);
    assert.equal(chartRes.status, 200);
    assert.match(chartRes.headers.get('content-type') ?? '', /javascript/);
    assert.deepEqual(Buffer.from(await chartRes.arrayBuffer()), expectedChart);

    // Sibling JSON & sibling HTML work; traversal, symlink escape, and non-GET/HEAD are rejected.
    const jsonRes = await fetch(`${server.origin}/data.json`);
    assert.equal(jsonRes.status, 200);
    assert.equal(await jsonRes.text(), '{"ok":true}');

    const subHtmlRes = await fetch(`${server.origin}/sub.html`);
    assert.equal(subHtmlRes.status, 200);
    assert.ok((await subHtmlRes.text()).includes('data-leaf-artifact-base'));

    assert.equal((await fetch(`${server.origin}/artifact-libs/..%2Fpackage.json`)).status, 404);
    assert.equal((await fetch(`${server.origin}/..%2Foutside%2Fsecret.txt`)).status, 403);
    if (process.platform !== 'win32') {
      assert.equal((await fetch(`${server.origin}/escape.txt`)).status, 403);
    }
    assert.equal((await fetch(server.url, { method: 'POST' })).status, 405);
  });

  it('runWalkthroughCli serves --html-file via ephemeral 127.0.0.1 HTTP URL (not file://) and closes server cleanly', async () => {
    const tmp = makeTempDir();
    const htmlPath = path.join(tmp, 'chart-report.html');
    const outMp4 = path.join(tmp, 'out.mp4');
    fs.writeFileSync(
      htmlPath,
      '<!doctype html><html><head><script src="/artifact-libs/chart.umd.js"></script></head><body><h1>Chart</h1></body></html>',
      'utf8',
    );

    const visitedUrls: string[] = [];
    let observedHtmlDuringRun = '';
    let observedChartStatusDuringRun = 0;

    await assert.rejects(
      () =>
        runWalkthroughCli(
          {
            outFile: outMp4,
            htmlFile: htmlPath,
            steps: [],
            viewport: { width: 1280, height: 800 },
            fps: 15,
            dwellMs: 0,
            maxBytes: 3_670_016,
            allowLarge: false,
            highlightClicks: false,
            showStepOverlay: false,
            allowExternalUrls: false,
            timeoutMs: 10_000,
            json: false,
            help: false,
          },
          {
            launchChromium: (async () => {
              const fakePage = {
                async goto(targetUrl: string) {
                  visitedUrls.push(targetUrl);
                  const res = await fetch(targetUrl);
                  observedHtmlDuringRun = await res.text();
                  const origin = new URL(targetUrl).origin;
                  observedChartStatusDuringRun = (await fetch(`${origin}/artifact-libs/chart.umd.js`)).status;
                  throw new Error('STOP_AFTER_VERIFY');
                },
                video: () => null,
              };
              return {
                browser: {
                  version: () => 'mock',
                  async newContext() {
                    return {
                      async newPage() { return fakePage; },
                      async close() {},
                    };
                  },
                  async close() {},
                },
                playwright: {},
                modulePath: 'mock',
                chromium: { browsersPath: null, executablePath: null, kind: null, searched: [] },
              };
            }) as typeof launchLocalChromium,
          },
        ),
      /STOP_AFTER_VERIFY/,
    );

    assert.equal(visitedUrls.length, 1);
    assert.match(visitedUrls[0]!, /^http:\/\/127\.0\.0\.1:\d+\/chart-report\.html$/);
    assert.ok(!visitedUrls[0]!.startsWith('file://'), '--html-file must no longer navigate via bare file://');
    assert.ok(observedHtmlDuringRun.includes('data-leaf-artifact-base'));
    assert.equal(observedChartStatusDuringRun, 200);

    // Ephemeral HTTP server must be shut down after runWalkthroughCli exits (even on error).
    await assert.rejects(() => fetch(visitedUrls[0]!));
  });

  it('Chromium E2E: ephemeral --html-file HTTP server renders DELIVERABLE_ARTIFACT_BASE_CSS tokens and /artifact-libs/chart.umd.js in real headless Chromium', async (t) => {
    const avail = isLocalChromiumAvailable({ repoRoot: REPO_ROOT });
    if (!avail.available) {
      t.skip(`[CAPABILITY_SKIP] Headless Chromium unavailable (${avail.reason})`);
      return;
    }

    const tmp = makeTempDir();
    const htmlPath = path.join(tmp, 'chart-walkthrough.html');
    fs.writeFileSync(
      htmlPath,
      [
        '<!doctype html>',
        '<html><head><meta charset="utf-8"><title>Walkthrough Chart</title>',
        '<script src="/artifact-libs/chart.umd.js"></script>',
        '</head><body>',
        '<canvas id="c" width="320" height="180"></canvas>',
        '<script>',
        '  const ctx = document.getElementById("c").getContext("2d");',
        '  new Chart(ctx, { type: "line", data: { labels: ["Q1", "Q2"], datasets: [{ label: "Latency", data: [42, 18] }] }, options: { animation: false, responsive: false } });',
        '  window.__walkthroughChartReady = true;',
        '</script>',
        '</body></html>',
      ].join('\n'),
      'utf8',
    );

    const server = await startWalkthroughHtmlFileServer(htmlPath, { repoRoot: REPO_ROOT, env: {} });
    t.after(async () => {
      await server.close();
    });

    const { browser } = await launchLocalChromium({ headless: true, repoRoot: REPO_ROOT });
    try {
      const page = await browser.newPage();
      await page.goto(server.url, { waitUntil: 'load' });
      await page.waitForFunction(() => (window as unknown as { __walkthroughChartReady?: boolean }).__walkthroughChartReady === true, { timeout: 10_000 });
      const probe = await page.evaluate(() => {
        const st = getComputedStyle(document.documentElement);
        return {
          accent: st.getPropertyValue('--accent').trim(),
          ink: st.getPropertyValue('--ink').trim(),
          chartFn: typeof (window as unknown as { Chart?: unknown }).Chart,
        };
      });
      assert.ok(probe.accent.length > 0, 'Expected --accent token from injected DELIVERABLE_ARTIFACT_BASE_CSS');
      assert.ok(probe.ink.length > 0, 'Expected --ink token from injected DELIVERABLE_ARTIFACT_BASE_CSS');
      assert.equal(probe.chartFn, 'function');
    } finally {
      await closeBrowserWithTimeout(browser);
    }
  });
});
