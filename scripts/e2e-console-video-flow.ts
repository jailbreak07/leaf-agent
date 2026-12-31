#!/usr/bin/env node
// Reusable Playwright Console E2E short video recording + keyframe screenshot + DOM geometry verification
// aligned with the current desktop no-topbar / rail-first 4-pane Console workbench.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  installWorkbenchInitScript,
  openIssueArtifactPane,
  waitForHealthySse,
} from '../apps/console/e2e/inspect/browser-helpers.ts';
import { assertNotProdResource, startEphemeralFullStack } from '../apps/console/e2e/inspect/seed.ts';
import {
  DEFAULT_BROWSER_CACHE_FALLBACKS,
  REPO_ROOT,
  closeBrowserWithTimeout,
  launchLocalChromium,
} from './lib/playwright-resolver.ts';

const DEFAULT_OUT_DIR = '/tmp/console-e2e-video';
const DEFAULT_WIDTH = 1440;
const DEFAULT_HEIGHT = 900;
const DEFAULT_DWELL_MS = 2_200;
const DEFAULT_TIMEOUT_MS = 120_000;
const VIDEO_TEMP_PREFIX = '.video-tmp-';
const KNOWN_OUTPUT_FILES = [
  '01-overview.png',
  '02-issue-4pane-header.png',
  '03-chat-trace.png',
  '04-artifact-iframe-click.png',
  'console-flow.webm',
  'flow-report.json',
] as const;

export function ensurePlaywrightBrowsersPath(
  env: NodeJS.ProcessEnv = process.env,
  fallbacks: readonly string[] = DEFAULT_BROWSER_CACHE_FALLBACKS,
): string | null {
  const existing = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (existing) return existing;
  let firstExistingDir: string | null = null;
  for (const dir of fallbacks) {
    if (!dir || !fs.existsSync(dir)) continue;
    if (!firstExistingDir) firstExistingDir = dir;
    try {
      if (fs.readdirSync(dir).some((name) => name.startsWith('ffmpeg-'))) {
        env.PLAYWRIGHT_BROWSERS_PATH = dir;
        return dir;
      }
    } catch {
      /* ignore unreadable cache dir */
    }
  }
  if (firstExistingDir) {
    env.PLAYWRIGHT_BROWSERS_PATH = firstExistingDir;
    return firstExistingDir;
  }
  return null;
}

export function cleanStaleOutputArtifacts(outDir: string): void {
  fs.mkdirSync(outDir, { recursive: true });
  for (const name of KNOWN_OUTPUT_FILES) {
    fs.rmSync(path.join(outDir, name), { force: true });
  }
  try {
    for (const entry of fs.readdirSync(outDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith(VIDEO_TEMP_PREFIX)) {
        fs.rmSync(path.join(outDir, entry.name), { recursive: true, force: true });
      }
    }
  } catch {
    /* ignore */
  }
}

export interface VideoFlowOptions {
  outDir: string;
  width: number;
  height: number;
  dwellMs: number;
  consoleDistDir?: string;
  timeoutMs?: number;
  json?: boolean;
  repoRoot?: string;
  installSignalHandlers?: boolean;
  exitOnTimeout?: boolean;
  signal?: AbortSignal;
}

export interface BeatReport {
  id: string;
  name: string;
  startedAt: string;
  durationMs: number;
  dwellMs: number;
  screenshot: string;
  assertions: Record<string, unknown>;
}

export interface VideoFlowReport {
  schemaVersion: 1;
  passed: boolean;
  startedAt: string;
  totalMs: number;
  viewport: { width: number; height: number };
  dwellMs: number;
  outDir: string;
  baseUrl: string;
  consoleDistDir: string;
  consoleDistFallback: boolean;
  playwrightBrowsersPath: string | null;
  chromium: {
    executablePath: string | null;
    kind: string | null;
    version: string;
    playwrightModule: string;
  };
  video: { path: string; bytes: number };
  screenshots: string[];
  beats: BeatReport[];
  consoleErrors: string[];
  pageErrors: string[];
  error?: string;
}

function parseViewport(raw: string): { width: number; height: number } {
  const m = /^(\d+)x(\d+)$/i.exec(raw.trim());
  if (!m) throw new Error(`Invalid --viewport "${raw}" (expected WxH, e.g. 1440x900)`);
  const width = Number(m[1]!);
  const height = Number(m[2]!);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 320 || height < 320) {
    throw new Error(`Invalid --viewport "${raw}" (minimum 320x320)`);
  }
  return { width, height };
}

function parseStrictInt(raw: string, flagName: string, min: number): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) throw new Error(`${flagName} must be an integer >= ${min} (got "${raw}")`);
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min) throw new Error(`${flagName} must be an integer >= ${min} (got "${raw}")`);
  return parsed;
}

export function parseVideoFlowArgs(argv: readonly string[]): VideoFlowOptions {
  let outDir = DEFAULT_OUT_DIR;
  let width = DEFAULT_WIDTH;
  let height = DEFAULT_HEIGHT;
  let dwellMs = DEFAULT_DWELL_MS;
  let consoleDistDir: string | undefined;
  let timeoutMs: number | undefined;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = (): string => {
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[i]!;
    };
    switch (arg) {
      case '--out-dir':
        outDir = path.resolve(next());
        break;
      case '--viewport': {
        const vp = parseViewport(next());
        width = vp.width;
        height = vp.height;
        break;
      }
      case '--dwell-ms':
        dwellMs = parseStrictInt(next(), '--dwell-ms', 0);
        break;
      case '--console-dist':
      case '--dist-dir':
        consoleDistDir = next();
        break;
      case '--timeout-ms':
        timeoutMs = parseStrictInt(next(), '--timeout-ms', 5_000);
        break;
      case '--json':
        json = true;
        break;
      case '-h':
      case '--help':
        process.stdout.write(
          'Usage: e2e-console-video-flow.ts [--out-dir DIR] [--viewport WxH] [--dwell-ms MS] ' +
            '[--console-dist DIR] [--timeout-ms MS] [--json]\n',
        );
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    outDir: path.resolve(outDir),
    width,
    height,
    dwellMs,
    ...(consoleDistDir ? { consoleDistDir } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    json,
    repoRoot: REPO_ROOT,
  };
}

const LEAKED_INTERNAL_STREAM_RE =
  /(?:thinking_delta|content_block_delta|tool_use_delta|tool_call|tool_result|<thinking>|<thought>|\{"type"\s*:|\b(?:NaN|undefined|null)\b)/i;
const LEAKED_ENGLISH_THINKING_RE =
  /\b(?:Let me|I need to|I will|I should|First,\s*I|Wait,|Hmm,|Okay,\s*let(?:'s| us)|Now\s+I\s+(?:need|will|should))\b/i;

function assertCleanCollapsedTraceSummary(summary: string): void {
  assert.ok(summary.length > 0, 'Expected non-empty collapsed TurnTrace summary');
  assert.equal(LEAKED_INTERNAL_STREAM_RE.test(summary), false, `Collapsed TurnTrace summary leaked internal stream text: "${summary}"`);
  assert.equal(LEAKED_ENGLISH_THINKING_RE.test(summary), false, `Collapsed TurnTrace summary leaked English thinking prose: "${summary}"`);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function evaluateWorkbenchGeometry(page: any, issueId: string) {
  return page.evaluate((targetIssueId: string) => {
    const docEl = document.documentElement;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const scrollWidth = docEl.scrollWidth;
    const clientWidth = docEl.clientWidth;
    const overflowX = scrollWidth - clientWidth;
    const shell = document.querySelector('[data-workbench-shell]');
    const layout = shell?.getAttribute('data-layout') ?? '';
    const hasDesktopTopBar = vw >= 768 && Boolean(document.querySelector('[data-topbar]'));

    const paneBoundsViolations: string[] = [];
    for (const pane of document.querySelectorAll('[data-pane]')) {
      const cs = getComputedStyle(pane);
      if (cs.display === 'none' || cs.visibility === 'hidden' || pane.getAttribute('aria-hidden') === 'true') continue;
      const r = pane.getBoundingClientRect();
      const name = pane.getAttribute('data-pane') ?? 'unknown';
      if (r.width < 1 || r.height < 1 || r.left < -1 || r.right > vw + 1 || r.bottom > vh + 1) {
        paneBoundsViolations.push(`${name}(${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)}x${Math.round(r.height)})`);
      }
    }

    const header = document.querySelector('[data-workspace-header], [data-issue-sticky-header]');
    const detail = document.querySelector(`[data-issue-detail-pane="${targetIssueId}"]`);
    const headerIdBtn = header?.querySelector(`[data-issue-header-id="${targetIssueId}"]`) as HTMLElement | null;
    const moreBtn = header?.querySelector('[data-issue-more-trigger]') as HTMLElement | null;
    const titleEl = detail?.querySelector('[data-issue-title]') as HTMLElement | null;
    const statusBadge = detail?.querySelector('[data-issue-status-badge]') as HTMLElement | null;

    let headerClipped = false;
    if (header && headerIdBtn && moreBtn) {
      const hRect = header.getBoundingClientRect();
      const idRect = headerIdBtn.getBoundingClientRect();
      const moreRect = moreBtn.getBoundingClientRect();
      const overlaps = idRect.right > moreRect.left + 1 && idRect.left < moreRect.right - 1 && idRect.bottom > moreRect.top + 1 && idRect.top < moreRect.bottom - 1;
      const outOfBounds = idRect.left < hRect.left - 1 || moreRect.right > hRect.right + 1;
      headerClipped = overlaps || outOfBounds;
    }

    const issueChatTab = document.querySelector('[data-chat-tab="issue"]') as HTMLElement | null;
    const mainChatTab = document.querySelector('[data-chat-tab="main"]') as HTMLElement | null;
    const issueChatSpan = issueChatTab?.querySelector('span') as HTMLElement | null;
    const chatTabInfo = issueChatTab
      ? {
          present: true,
          hasMainTab: Boolean(mainChatTab),
          text: (issueChatTab.textContent ?? '').trim(),
          title: issueChatTab.getAttribute('title') ?? '',
          width: Math.round(issueChatTab.getBoundingClientRect().width),
          clipped:
            issueChatTab.scrollWidth > issueChatTab.clientWidth + 1 ||
            Boolean(issueChatSpan && issueChatSpan.scrollWidth > issueChatSpan.clientWidth + 1),
        }
      : { present: false, hasMainTab: Boolean(mainChatTab), text: '', title: '', width: 0, clipped: false };

    return {
      layout,
      scrollWidth,
      clientWidth,
      overflowX,
      hasDesktopTopBar,
      paneBoundsViolations,
      issueHeader: {
        present: Boolean(header && headerIdBtn && moreBtn),
        clipped: headerClipped,
        titlePresent: Boolean(titleEl && (titleEl.textContent ?? '').trim().length > 0),
        statusPresent: Boolean(statusBadge && (statusBadge.textContent ?? '').trim().length > 0),
      },
      chatTabInfo,
    };
  }, issueId);
}

export async function runConsoleVideoFlow(opts: VideoFlowOptions): Promise<VideoFlowReport> {
  assertNotProdResource({ outDir: opts.outDir });
  const hadBrowsersPathEnv = Object.prototype.hasOwnProperty.call(process.env, 'PLAYWRIGHT_BROWSERS_PATH');
  const prevBrowsersPathEnv = process.env.PLAYWRIGHT_BROWSERS_PATH;
  const browsersPath = ensurePlaywrightBrowsersPath(process.env);
  const startedAtIso = new Date().toISOString();
  const t0 = Date.now();
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const outDir = path.resolve(opts.outDir);
  cleanStaleOutputArtifacts(outDir);
  const videoTempDir = fs.mkdtempSync(path.join(outDir, VIDEO_TEMP_PREFIX));
  const removeVideoTempDir = () => {
    try { fs.rmSync(videoTempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  let stackCleanup: (() => Promise<void>) | null = null;
  let launched: Awaited<ReturnType<typeof launchLocalChromium>> | null = null;
  let terminating = false;
  let abortError: Error | null = null;
  let cleanupPromise: Promise<void> | null = null;

  const cleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    terminating = true;
    cleanupPromise = (async () => {
      const b = launched?.browser ?? null;
      launched = null;
      if (b) await closeBrowserWithTimeout(b, 4_000).catch(() => {});
      const sc = stackCleanup;
      stackCleanup = null;
      if (sc) await sc().catch(() => {});
      removeVideoTempDir();
    })();
    return cleanupPromise;
  };

  const installSignalHandlers = opts.installSignalHandlers === true;
  let signalHandled = false;
  const onSignal = (sig: NodeJS.Signals) => {
    if (signalHandled) return;
    signalHandled = true;
    abortError = new Error(`Video flow aborted by ${sig}`);
    void cleanup().finally(() => process.exit(sig === 'SIGINT' ? 130 : 143));
  };
  if (installSignalHandlers) {
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  }
  const onAbortSignal = () => {
    if (!abortError) abortError = new Error('Video flow aborted by AbortSignal');
    void cleanup();
  };
  if (opts.signal) {
    if (opts.signal.aborted) onAbortSignal();
    else opts.signal.addEventListener('abort', onAbortSignal, { once: true });
  }

  const timeoutTimer = setTimeout(() => {
    if (!abortError) abortError = new Error(`e2e-console-video-flow timed out after ${timeoutMs}ms`);
    if (opts.exitOnTimeout === true) {
      process.stderr.write(`e2e-console-video-flow timed out after ${timeoutMs}ms; tearing down...\n`);
      void cleanup().finally(() => process.exit(124));
    } else {
      void cleanup();
    }
  }, timeoutMs);
  timeoutTimer.unref();

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const beats: BeatReport[] = [];
  const screenshots: string[] = [];
  const videoTargetPath = path.join(outDir, 'console-flow.webm');

  const assertZeroRuntimeErrors = (stage: string) => {
    assert.equal(pageErrors.length, 0, `${stage}: unexpected pageerror(s): ${pageErrors.join(' | ')}`);
    assert.equal(consoleErrors.length, 0, `${stage}: unexpected console.error(s): ${consoleErrors.join(' | ')}`);
  };

  try {
    if (terminating) throw abortError ?? new Error('Video flow aborted before startup');
    const stack = await startEphemeralFullStack({
      mode: 'seed',
      consoleDistDir: opts.consoleDistDir,
      repoRoot,
      onRegisterCleanup: (fn) => { stackCleanup = fn; },
    });
    stackCleanup = stack.close;
    if (terminating) {
      await cleanup();
      throw abortError ?? new Error('Video flow aborted during stack startup');
    }

    const launchedResult = await launchLocalChromium({ headless: true, repoRoot });
    const chromiumMeta: VideoFlowReport['chromium'] = {
      executablePath: launchedResult.chromium.executablePath,
      kind: launchedResult.chromium.kind,
      version: typeof launchedResult.browser.version === 'function' ? launchedResult.browser.version() : 'unknown',
      playwrightModule: launchedResult.modulePath,
    };
    launched = launchedResult;
    if (terminating) {
      await cleanup();
      throw abortError ?? new Error('Video flow aborted during browser launch');
    }

    const context = await launchedResult.browser.newContext({
      viewport: { width: opts.width, height: opts.height },
      recordVideo: { dir: videoTempDir, size: { width: opts.width, height: opts.height } },
    });
    await installWorkbenchInitScript(context);

    const page = await context.newPage();
    page.on('pageerror', (err: Error) => pageErrors.push(err.stack || err.message || String(err)));
    page.on('console', (msg: { type: () => string; text: () => string }) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    let video: { saveAs: (p: string) => Promise<void>; path?: () => Promise<string>; delete?: () => Promise<void> } | null = null;
    let contextClosed = false;
    let flowError: unknown = null;
    let finalReport: VideoFlowReport | null = null;

    try {
      const targetIssueId = stack.seededIssueWithHtml;

      // Beat 1: Workbench Overview (Rail + Standalone Main Chat, zero desktop topbar)
      {
        const beatStart = Date.now();
        const beatStartedAt = new Date().toISOString();
        await page.goto(stack.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10_000 });
        await page.locator('[data-workbench-shell] [data-pane="inbox"] [data-inbox-rail]').waitFor({ state: 'visible', timeout: 8_000 });
        await page.locator('[data-chat-pane]').first().waitFor({ state: 'visible', timeout: 8_000 });

        const connStatus = await waitForHealthySse(page, 6_000);
        assert.equal(connStatus, 'open', `Beat 1: expected live SSE connection status === 'open', got ${String(connStatus)}`);
        await page.waitForTimeout(120);

        const geom = await evaluateWorkbenchGeometry(page, targetIssueId);
        assert.equal(geom.hasDesktopTopBar, false, 'Beat 1: desktop viewport must not mount legacy [data-topbar]');
        assert.ok(geom.scrollWidth <= geom.clientWidth + 1, `Beat 1: horizontal overflow ${geom.scrollWidth} > ${geom.clientWidth}`);
        assert.equal(geom.paneBoundsViolations.length, 0, `Beat 1: pane bounds violations: ${JSON.stringify(geom.paneBoundsViolations)}`);
        assertZeroRuntimeErrors('Beat 1 (Overview)');

        const shotPath = path.join(outDir, '01-overview.png');
        await page.screenshot({ path: shotPath, animations: 'disabled' });
        screenshots.push(shotPath);
        if (opts.dwellMs > 0) await page.waitForTimeout(opts.dwellMs);
        assertZeroRuntimeErrors('Beat 1 (Overview post-dwell)');

        beats.push({
          id: 'beat-1-overview',
          name: 'Overview',
          startedAt: beatStartedAt,
          durationMs: Date.now() - beatStart,
          dwellMs: opts.dwellMs,
          screenshot: shotPath,
          assertions: { connectionStatus: connStatus, scrollWidth: geom.scrollWidth, clientWidth: geom.clientWidth, overflowX: geom.overflowX },
        });
      }

      // Beat 2: Issue Workspace Layout & Sticky Header + Artifact Tab + Docked Chat Tabs
      {
        const beatStart = Date.now();
        const beatStartedAt = new Date().toISOString();
        await page.locator(`[data-inbox-item="${targetIssueId}"]`).first().click();
        await page.locator(`[data-issue-detail-pane="${targetIssueId}"]`).waitFor({ state: 'visible', timeout: 8_000 });
        await page.waitForTimeout(120);

        const issueGeom = await evaluateWorkbenchGeometry(page, targetIssueId);
        assert.equal(issueGeom.layout, 'workspace', `Beat 2 (issue): expected workspace layout, got "${issueGeom.layout}"`);
        assert.ok(issueGeom.scrollWidth <= issueGeom.clientWidth + 1, `Beat 2 (issue): horizontal overflow ${issueGeom.scrollWidth} > ${issueGeom.clientWidth}`);
        assert.equal(issueGeom.paneBoundsViolations.length, 0, `Beat 2 (issue): pane bounds violations: ${JSON.stringify(issueGeom.paneBoundsViolations)}`);
        assert.equal(issueGeom.issueHeader.present, true, 'Beat 2: expected workspace/issue sticky header with issue id & menu controls');
        assert.equal(issueGeom.issueHeader.clipped, false, 'Beat 2: IssueHeaderBar controls overlapped or clipped');
        assert.equal(issueGeom.issueHeader.titlePresent, true, 'Beat 2: expected visible [data-issue-title]');
        assert.equal(issueGeom.issueHeader.statusPresent, true, 'Beat 2: expected visible [data-issue-status-badge]');

        await openIssueArtifactPane(page, targetIssueId);
        await page.waitForTimeout(150);

        const geom = await evaluateWorkbenchGeometry(page, targetIssueId);
        assert.equal(geom.layout, 'workspace', `Beat 2: expected workspace layout, got "${geom.layout}"`);
        assert.ok(geom.scrollWidth <= geom.clientWidth + 1, `Beat 2: horizontal overflow ${geom.scrollWidth} > ${geom.clientWidth}`);
        assert.equal(geom.paneBoundsViolations.length, 0, `Beat 2: pane bounds violations: ${JSON.stringify(geom.paneBoundsViolations)}`);
        assert.equal(geom.chatTabInfo.present, true, 'Beat 2: expected [data-chat-tab="issue"] in docked chat header');
        assert.equal(geom.chatTabInfo.hasMainTab, true, 'Beat 2: expected [data-chat-tab="main"] in docked chat header');
        assert.ok(geom.chatTabInfo.title.includes(targetIssueId), `Beat 2: expected issue chat tab title to include ${targetIssueId}, got "${geom.chatTabInfo.title}"`);
        assert.equal(geom.chatTabInfo.clipped, false, `Beat 2: [data-chat-tab="issue"] text clipped: ${JSON.stringify(geom.chatTabInfo)}`);
        assertZeroRuntimeErrors('Beat 2 (Issue Workspace Header)');

        const shotPath = path.join(outDir, '02-issue-4pane-header.png');
        await page.screenshot({ path: shotPath, animations: 'disabled' });
        screenshots.push(shotPath);
        if (opts.dwellMs > 0) await page.waitForTimeout(opts.dwellMs);
        assertZeroRuntimeErrors('Beat 2 (Issue Workspace Header post-dwell)');

        beats.push({
          id: 'beat-2-issue-4pane-header',
          name: 'Issue 4-Pane Header',
          startedAt: beatStartedAt,
          durationMs: Date.now() - beatStart,
          dwellMs: opts.dwellMs,
          screenshot: shotPath,
          assertions: { issueId: targetIssueId, layout: geom.layout, issueHeader: issueGeom.issueHeader, chatTabInfo: geom.chatTabInfo },
        });
      }

      // Beat 3: Right-Pane Docked Main Chat & Turn Trace + RYOW Message Settlement
      {
        const beatStart = Date.now();
        const beatStartedAt = new Date().toISOString();
        const mainChatTab = page.locator('[data-chat-tab="main"]');
        await mainChatTab.waitFor({ state: 'visible', timeout: 6_000 });
        if ((await mainChatTab.getAttribute('aria-selected')) !== 'true') {
          await mainChatTab.click();
        }

        const traceLocator = page.locator('[data-pane="chat"] [data-turn-trace]').first();
        await traceLocator.waitFor({ state: 'visible', timeout: 8_000 });
        const allSummaries = await page.evaluate(() =>
          [...document.querySelectorAll('[data-pane="chat"] [data-turn-trace-summary]')].map((el) => el.textContent?.trim() ?? ''),
        );
        assert.ok(allSummaries.length >= 1, 'Beat 3: expected >= 1 collapsed TurnTrace summary');
        for (const s of allSummaries) assertCleanCollapsedTraceSummary(s);

        assert.equal(await traceLocator.getAttribute('data-turn-trace-expanded'), 'false', 'Beat 3: expected TurnTrace collapsed initially');
        await traceLocator.locator('[data-turn-trace-toggle]').click();
        await traceLocator.locator('[data-turn-trace-steps]').waitFor({ state: 'visible', timeout: 4_000 });

        const afterExpand = await traceLocator.evaluate((el: HTMLElement) => ({
          expanded: el.getAttribute('data-turn-trace-expanded'),
          renderedSteps: el.querySelectorAll('[data-turn-trace-step]').length,
          durations: [...el.querySelectorAll('[data-turn-trace-step-duration]')].map((d) => d.textContent?.trim() ?? ''),
        }));
        assert.equal(afterExpand.expanded, 'true', 'Beat 3: expected TurnTrace expanded="true"');
        assert.ok(afterExpand.renderedSteps >= 2, `Beat 3: expected >= 2 TurnTrace steps, got ${afterExpand.renderedSteps}`);

        const chatMarker = `e2e-video-chat-${Date.now()}`;
        const composer = page.locator('[data-pane="chat"] [data-chat-pane] textarea');
        await composer.fill(`确认控制台四栏布局与步骤轨迹 (${chatMarker})`);
        await page.locator('[data-pane="chat"] [data-chat-send]').click();

        await page.waitForFunction(
          (needle: string) => {
            const matched = [...document.querySelectorAll('[data-pane="chat"] [data-message-id]')].filter((n) => (n.textContent ?? '').includes(needle));
            return matched.length === 1 && !(matched[0]!.getAttribute('data-message-id') ?? '').startsWith('opt:');
          },
          chatMarker,
          { timeout: 8_000 },
        );

        const geom = await evaluateWorkbenchGeometry(page, targetIssueId);
        assert.ok(geom.scrollWidth <= geom.clientWidth + 1, `Beat 3: horizontal overflow ${geom.scrollWidth} > ${geom.clientWidth}`);
        assertZeroRuntimeErrors('Beat 3 (Right-Pane Chat & Turn Trace)');

        const shotPath = path.join(outDir, '03-chat-trace.png');
        await page.screenshot({ path: shotPath, animations: 'disabled' });
        screenshots.push(shotPath);
        if (opts.dwellMs > 0) await page.waitForTimeout(opts.dwellMs);
        assertZeroRuntimeErrors('Beat 3 (Right-Pane Chat & Turn Trace post-dwell)');

        beats.push({
          id: 'beat-3-chat-trace',
          name: 'Right-Pane Chat & Turn Trace',
          startedAt: beatStartedAt,
          durationMs: Date.now() - beatStart,
          dwellMs: opts.dwellMs,
          screenshot: shotPath,
          assertions: { trace: afterExpand, collapsedSummaries: allSummaries },
        });
      }

      // Beat 4: Artifact Sandboxed Iframe Interaction -> Issue Chat Draft Injection
      {
        const beatStart = Date.now();
        const beatStartedAt = new Date().toISOString();
        const issueChatTab = page.locator('[data-chat-tab="issue"]');
        await issueChatTab.waitFor({ state: 'visible', timeout: 6_000 });
        if ((await issueChatTab.getAttribute('aria-selected')) !== 'true') {
          await issueChatTab.click();
        }
        await page.locator(`[data-chat-pane][data-chat-context="issue:${targetIssueId}"]`).waitFor({ state: 'visible', timeout: 6_000 });

        const iframeLoc = page.locator('[data-artifact-html] iframe');
        await iframeLoc.waitFor({ state: 'visible', timeout: 8_000 });
        const iframeAttrs = await page.evaluate(() => {
          const el = document.querySelector('[data-artifact-html] iframe');
          return {
            sandbox: el?.getAttribute('sandbox') ?? '',
            referrerpolicy: el?.getAttribute('referrerpolicy') ?? '',
            hasSrcDoc: Boolean(el?.getAttribute('srcdoc')?.trim()),
          };
        });
        assert.equal(iframeAttrs.sandbox, 'allow-scripts allow-downloads');
        assert.equal(iframeAttrs.referrerpolicy, 'no-referrer');
        assert.equal(iframeAttrs.hasSrcDoc, true);

        const frame = page.frameLocator('[data-artifact-html] iframe');
        await frame.locator('#opt-plan-a').waitFor({ state: 'visible', timeout: 6_000 });
        await frame.locator('#opt-plan-a').click();

        const issueComposer = page.locator(`[data-chat-pane][data-chat-context="issue:${targetIssueId}"] textarea`);
        const bridgeDeadline = Date.now() + 5_000;
        let bridgeStatusRaw = '';
        let composerDraft = '';
        while (Date.now() < bridgeDeadline) {
          bridgeStatusRaw = (await frame.locator('#bridge-status').innerText()).trim();
          composerDraft = await issueComposer.inputValue();
          if (bridgeStatusRaw !== 'idle' && composerDraft.includes('采用方案 A')) break;
          await page.waitForTimeout(80);
        }
        assert.notEqual(bridgeStatusRaw, 'idle', 'Beat 4: expected #bridge-status to update');
        assert.ok(composerDraft.includes('采用方案 A'), `Beat 4: expected composer draft to include "采用方案 A", got "${composerDraft}"`);

        const geom = await evaluateWorkbenchGeometry(page, targetIssueId);
        assert.ok(geom.scrollWidth <= geom.clientWidth + 1, `Beat 4: horizontal overflow ${geom.scrollWidth} > ${geom.clientWidth}`);
        assertZeroRuntimeErrors('Beat 4 (Artifact Iframe Interaction)');

        const shotPath = path.join(outDir, '04-artifact-iframe-click.png');
        await page.screenshot({ path: shotPath, animations: 'disabled' });
        screenshots.push(shotPath);
        if (opts.dwellMs > 0) await page.waitForTimeout(opts.dwellMs);
        assertZeroRuntimeErrors('Beat 4 (Artifact Iframe Interaction post-dwell)');

        beats.push({
          id: 'beat-4-artifact-iframe-click',
          name: 'Artifact Iframe Interaction',
          startedAt: beatStartedAt,
          durationMs: Date.now() - beatStart,
          dwellMs: opts.dwellMs,
          screenshot: shotPath,
          assertions: { iframeAttrs, bridgeStatus: bridgeStatusRaw, composerDraft },
        });
      }
    } catch (err) {
      flowError = err;
    } finally {
      try { video = page.video(); } catch (err) { if (!flowError) flowError = err; }
      try {
        await context.close();
        contextClosed = true;
      } catch (err) {
        if (!flowError) flowError = err;
      }

      let videoBytes = 0;
      if (video) {
        let rawVideoPath: string | null = null;
        if (typeof video.path === 'function') {
          try { rawVideoPath = await video.path(); } catch { rawVideoPath = null; }
        }
        let videoSaved = false;
        try {
          await video.saveAs(videoTargetPath);
          videoSaved = true;
        } catch (err) {
          if (!flowError) flowError = err;
        }
        if (rawVideoPath && path.resolve(rawVideoPath) !== path.resolve(videoTargetPath)) {
          try {
            if (typeof video.delete === 'function') await video.delete();
            else fs.rmSync(rawVideoPath, { force: true });
          } catch { /* ignore */ }
        }
        if (videoSaved && fs.existsSync(videoTargetPath)) {
          try { videoBytes = fs.statSync(videoTargetPath).size; } catch { videoBytes = 0; }
        }
      }
      removeVideoTempDir();
      if (!flowError && abortError) flowError = abortError;
      if (!flowError) {
        try {
          assert.equal(contextClosed, true, 'Expected browser context to close before saving video');
          assert.ok(videoBytes > 0, `Expected non-empty recorded video at ${videoTargetPath}, got ${videoBytes} bytes`);
          assertZeroRuntimeErrors('Finalization');
        } catch (err) {
          flowError = err;
        }
      }

      const report: VideoFlowReport = {
        schemaVersion: 1,
        passed: !flowError && videoBytes > 0 && pageErrors.length === 0 && consoleErrors.length === 0,
        startedAt: startedAtIso,
        totalMs: Date.now() - t0,
        viewport: { width: opts.width, height: opts.height },
        dwellMs: opts.dwellMs,
        outDir,
        baseUrl: stack.baseUrl,
        consoleDistDir: stack.consoleDistDir,
        consoleDistFallback: stack.consoleDistFallback,
        playwrightBrowsersPath: browsersPath,
        chromium: chromiumMeta,
        video: { path: videoTargetPath, bytes: videoBytes },
        screenshots,
        beats,
        consoleErrors,
        pageErrors,
        ...(flowError ? { error: flowError instanceof Error ? flowError.stack || flowError.message : String(flowError) } : {}),
      };
      try {
        fs.writeFileSync(path.join(outDir, 'flow-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      } catch (writeErr) {
        if (!flowError) flowError = writeErr;
      }
      finalReport = report;
    }

    if (flowError) throw flowError;
    return finalReport!;
  } finally {
    clearTimeout(timeoutTimer);
    if (installSignalHandlers) {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
    if (opts.signal) opts.signal.removeEventListener('abort', onAbortSignal);
    await cleanup();
    if (!hadBrowsersPathEnv) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    else if (prevBrowsersPathEnv !== undefined) process.env.PLAYWRIGHT_BROWSERS_PATH = prevBrowsersPathEnv;
  }
}

function printHumanSummary(report: VideoFlowReport): void {
  const icon = report.passed ? 'PASS' : 'FAIL';
  const kb = (report.video.bytes / 1024).toFixed(1);
  process.stdout.write(
    `[e2e:console:video] ${icon} (${report.totalMs}ms, viewport=${report.viewport.width}x${report.viewport.height}, dwell=${report.dwellMs}ms, chromium=${report.chromium.version})\n`,
  );
  for (const beat of report.beats) {
    process.stdout.write(`  [PASS] ${beat.id} — ${beat.name} (${beat.durationMs}ms) -> ${beat.screenshot}\n`);
  }
  process.stdout.write(`  Video: ${report.video.path} (${kb} KB, ${report.video.bytes} bytes)\n`);
  process.stdout.write(`  Report: ${path.join(report.outDir, 'flow-report.json')}\n`);
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    const opts = parseVideoFlowArgs(process.argv.slice(2));
    const report = await runConsoleVideoFlow({ ...opts, installSignalHandlers: true, exitOnTimeout: true });
    if (opts.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else printHumanSummary(report);
    process.exit(report.passed ? 0 : 1);
  } catch (err) {
    process.stderr.write(`e2e-console-video-flow error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
    process.exit(1);
  }
}
