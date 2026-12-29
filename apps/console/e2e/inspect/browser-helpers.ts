import fs from 'node:fs';
import path from 'node:path';
import type { ProbeContext } from './types.ts';

const UNCLONED_MEDIA_PATH_RE = /^\/api\/(?:attachments|images)\/[^/?#]+$/;

export function safePathname(rawUrl: string): string {
  try {
    return new URL(rawUrl).pathname;
  } catch {
    return rawUrl;
  }
}

export async function maybeShot(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any,
  outDir: string | undefined,
  fileName: string,
  shots: string[],
): Promise<void> {
  if (!outDir) return;
  fs.mkdirSync(outDir, { recursive: true });
  const target = path.join(outDir, fileName);
  await page.screenshot({ path: target, animations: 'disabled' });
  shots.push(target);
}

/**
 * Dismisses onboarding + floating contextual hint popovers and hooks `window.EventSource`
 * on `/api/sync/stream` so probes can observe real SSE readiness on desktop chrome
 * (where `[data-offline-banner]` mounts ONLY when disconnected).
 */
export async function installWorkbenchInitScript(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  context: any,
): Promise<void> {
  await context.addInitScript(() => {
    try {
      localStorage.setItem('leaf.onboarding.dismissed', '1');
      localStorage.setItem('leaf.onboarding.dismissed.user', '1');
      localStorage.setItem('leaf.hint.disabled.v1', '1');
    } catch {
      /* ignore storage errors */
    }
    const BaseEventSource = window.EventSource;
    if (typeof BaseEventSource === 'function') {
      window.EventSource = class extends BaseEventSource {
        constructor(url: string | URL, init?: EventSourceInit) {
          super(url, init);
          try {
            if (new URL(this.url, window.location.origin).pathname === '/api/sync/stream') {
              Object.assign(window, { inspectSyncStream: this });
            }
          } catch {
            /* ignore malformed URL */
          }
        }
      };
    }
  });
}

export async function waitForHealthySse(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any,
  timeoutMs = 5_000,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus: string | null = null;
  while (Date.now() < deadline) {
    lastStatus = await page.evaluate(() => {
      const banner = document.querySelector('[data-offline-banner]');
      if (banner) return banner.getAttribute('data-connection-status');
      const stream = (window as Window & { inspectSyncStream?: EventSource }).inspectSyncStream;
      return stream?.readyState === EventSource.OPEN ? 'open' : null;
    });
    if (lastStatus === 'open') return 'open';
    await page.waitForTimeout(80);
  }
  return lastStatus;
}

export async function setWorkbenchTheme(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any,
  targetTheme: 'light' | 'dark',
): Promise<void> {
  await page.evaluate((nextTheme: 'light' | 'dark') => {
    localStorage.setItem('leaf.theme', nextTheme);
    window.dispatchEvent(new StorageEvent('storage', { key: 'leaf.theme', newValue: nextTheme }));
  }, targetTheme);
  await page.waitForFunction(
    (expected: string) => document.documentElement.dataset.theme === expected,
    targetTheme,
    { timeout: 2_500 },
  );
}

export async function openIssueArtifactPane(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any,
  issueId: string,
): Promise<void> {
  await page.locator(`[data-inbox-item="${issueId}"]`).first().click();
  const detailPane = page.locator(`[data-issue-detail-pane="${issueId}"]`);
  await detailPane.waitFor({ state: 'visible', timeout: 8_000 });
  const artifactsPane = page.locator('[data-artifacts-pane]');
  if (!(await artifactsPane.isVisible().catch(() => false))) {
    const openBtn = detailPane
      .locator('[data-ref-action="open-pane"], button[data-ref-embed="card"], button[data-ref]')
      .first();
    await openBtn.waitFor({ state: 'visible', timeout: 6_000 });
    await openBtn.click();
  }
  await artifactsPane.waitFor({ state: 'visible', timeout: 8_000 });
}

export interface PageMonitor {
  readonly consoleErrors: string[];
  readonly pageErrors: string[];
  readonly httpErrors: Array<{ url: string; status: number }>;
  readonly requestFailures: Array<{ url: string; errorText: string }>;
  getUnclonedMedia404Count: () => number;
  getSseResponseInfo: () => { connected: boolean; status: number | null; contentType: string };
  getAssetCounts: () => { js: number; css: number; bootstrapStatus: number | null };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  reload: (page: any) => Promise<void>;
  markClosing: () => void;
  collectFailures: () => string[];
}

export function attachPageMonitors(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any,
  ctx: Pick<ProbeContext, 'baseUrl' | 'allowUnclonedMedia404'>,
  opts: { allowExpectedCspConsole?: () => boolean } = {},
): PageMonitor {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const httpErrors: Array<{ url: string; status: number }> = [];
  const requestFailures: Array<{ url: string; errorText: string }> = [];
  let unclonedMedia404Count = 0;
  let closingContext = false;
  let reloading = false;
  let jsAssetsLoaded = 0;
  let cssAssetsLoaded = 0;
  let bootstrapStatus: number | null = null;
  let sseStatus: number | null = null;
  let sseContentType = '';
  let sseConnected = false;

  let expectedOrigin: string | null = null;
  try {
    expectedOrigin = new URL(ctx.baseUrl).origin;
  } catch {
    expectedOrigin = null;
  }
  const isUnclonedMedia = (rawUrl: string): boolean => {
    if (!ctx.allowUnclonedMedia404 || !expectedOrigin) return false;
    try {
      const parsed = new URL(rawUrl);
      return parsed.origin === expectedOrigin && UNCLONED_MEDIA_PATH_RE.test(parsed.pathname);
    } catch {
      return false;
    }
  };

  page.on('console', (msg: { type: () => string; text: () => string; location?: () => { url?: string } }) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (ctx.allowUnclonedMedia404 && /status of 404\b/i.test(text) && isUnclonedMedia(msg.location?.()?.url ?? '')) {
      return;
    }
    if (
      opts.allowExpectedCspConsole?.() &&
      /content security policy|connect-src|refused to connect|failed to load resource/i.test(text)
    ) {
      return;
    }
    consoleErrors.push(text);
  });
  page.on('pageerror', (err: Error) => {
    pageErrors.push(err.stack || err.message || String(err));
  });
  page.on('requestfailed', (req: { url: () => string; failure: () => { errorText?: string } | null }) => {
    const errText = req.failure()?.errorText ?? 'request_failed';
    const pathname = safePathname(req.url());
    if ((closingContext || reloading) && pathname === '/api/sync/stream' && /ERR_ABORTED|aborted/i.test(errText)) return;
    requestFailures.push({ url: pathname, errorText: errText });
  });
  page.on('response', (res: { url: () => string; status: () => number; headers?: () => Record<string, string> }) => {
    const url = res.url();
    const status = res.status();
    const headers = typeof res.headers === 'function' ? res.headers() : {};
    const ct = (headers['content-type'] ?? '').toLowerCase();
    const pathname = safePathname(url);
    if (status >= 400) {
      if (status === 404 && isUnclonedMedia(url)) {
        unclonedMedia404Count += 1;
      } else {
        httpErrors.push({ url: pathname, status });
      }
    }
    if (pathname.startsWith('/assets/') && status >= 200 && status < 300) {
      if (pathname.endsWith('.js') || pathname.endsWith('.mjs') || ct.includes('javascript')) jsAssetsLoaded += 1;
      else if (pathname.endsWith('.css') || ct.includes('text/css')) cssAssetsLoaded += 1;
    }
    if (pathname === '/api/bootstrap') bootstrapStatus = status;
    if (pathname === '/api/sync/stream') {
      sseStatus = status;
      sseContentType = ct;
      if (status === 200 && ct.includes('text/event-stream')) sseConnected = true;
    }
  });

  return {
    consoleErrors,
    pageErrors,
    httpErrors,
    requestFailures,
    getUnclonedMedia404Count: () => unclonedMedia404Count,
    getSseResponseInfo: () => ({ connected: sseConnected, status: sseStatus, contentType: sseContentType }),
    getAssetCounts: () => ({ js: jsAssetsLoaded, css: cssAssetsLoaded, bootstrapStatus }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    reload: async (targetPage: any) => {
      reloading = true;
      try {
        await targetPage.reload({ waitUntil: 'domcontentloaded', timeout: 10_000 });
      } finally {
        reloading = false;
      }
    },
    markClosing: () => {
      closingContext = true;
    },
    collectFailures: () => {
      const out: string[] = [];
      if (consoleErrors.length > 0) out.push(`console.error (${consoleErrors.length}): ${consoleErrors.slice(0, 3).join(' | ')}`);
      if (pageErrors.length > 0) out.push(`pageerror (${pageErrors.length}): ${pageErrors.slice(0, 2).join(' | ')}`);
      if (httpErrors.length > 0) {
        out.push(`HTTP >=400 (${httpErrors.length}): ${httpErrors.slice(0, 5).map((e) => `${e.status} ${e.url}`).join(', ')}`);
      }
      if (requestFailures.length > 0) {
        out.push(`requestfailed (${requestFailures.length}): ${requestFailures.slice(0, 5).map((r) => `${r.url} (${r.errorText})`).join(', ')}`);
      }
      return out;
    },
  };
}
