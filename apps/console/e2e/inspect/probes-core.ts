import {
  attachPageMonitors,
  installWorkbenchInitScript,
  maybeShot,
  waitForHealthySse,
} from './browser-helpers.ts';
import type { ProbeContext, ProbeResult } from './types.ts';

export interface ViewportSpec {
  label: string;
  width: number;
  height: number;
  isPhone?: boolean;
}

const DEFAULT_VIEWPORTS: readonly ViewportSpec[] = [
  { label: '360x800', width: 360, height: 800, isPhone: true },
  { label: '768x1024', width: 768, height: 1024, isPhone: false },
  { label: '1440x900', width: 1440, height: 900, isPhone: false },
];

/**
 * Probe A: Boot / Static Assets / Bootstrap / SSE Waterfall.
 * Asserts 0 console.error, 0 uncaught pageerror, 0 HTTP >=400, static JS+CSS loaded,
 * /api/bootstrap 200, and /api/sync/stream connected as text/event-stream.
 */
export async function runProbeA(ctx: ProbeContext): Promise<ProbeResult> {
  const t0 = Date.now();
  const failures: string[] = [];
  const screenshots: string[] = [];

  const context = await ctx.browser.newContext({ viewport: { width: 1440, height: 900 } });
  await installWorkbenchInitScript(context);
  const page = await context.newPage();
  const monitor = attachPageMonitors(page, ctx);

  try {
    await page.goto(ctx.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10_000 });
    await page.locator('[data-workbench-shell] [data-pane="inbox"]').waitFor({ state: 'visible', timeout: 8_000 });
    await page.locator('[data-chat-pane]').waitFor({ state: 'visible', timeout: 8_000 });

    const domConnStatus = await waitForHealthySse(page, 4_000);

    if (ctx.injectFault === 'console-error') {
      await page.evaluate(() => {
        console.error('[fault-injection] synthetic console.error in Probe A');
      });
      await page.waitForTimeout(60);
    }

    await maybeShot(page, ctx.outDir, 'probe-a-boot.png', screenshots);

    const assets = monitor.getAssetCounts();
    const sseInfo = monitor.getSseResponseInfo();
    failures.push(...monitor.collectFailures());
    if (assets.js < 1) failures.push('Expected at least 1 static JS bundle loaded from /assets/');
    if (assets.css < 1) failures.push('Expected at least 1 static CSS bundle loaded from /assets/');
    if (assets.bootstrapStatus !== 200) {
      failures.push(`Expected /api/bootstrap HTTP 200, got ${String(assets.bootstrapStatus)}`);
    }
    if (!sseInfo.connected) {
      failures.push(
        `Expected /api/sync/stream HTTP 200 text/event-stream, got status=${String(sseInfo.status)} ct="${sseInfo.contentType}"`,
      );
    }
    if (domConnStatus !== 'open') {
      failures.push(`Expected healthy DOM connection status "open", got "${String(domConnStatus)}"`);
    }

    const ok = failures.length === 0;
    return {
      id: 'A',
      name: 'Boot / Assets / SSE Waterfall',
      ok,
      durationMs: Date.now() - t0,
      summary: ok
        ? `0 errors, js=${assets.js}, css=${assets.css}, bootstrap=200, sse=text/event-stream (conn=${domConnStatus})`
        : failures[0]!,
      diagnostics: {
        jsAssetsLoaded: assets.js,
        cssAssetsLoaded: assets.css,
        bootstrapStatus: assets.bootstrapStatus,
        sseStatus: sseInfo.status,
        sseContentType: sseInfo.contentType,
        sseConnected: sseInfo.connected,
        domConnStatus,
        unclonedMedia404Count: monitor.getUnclonedMedia404Count(),
        consoleErrors: monitor.consoleErrors,
        pageErrors: monitor.pageErrors,
        httpErrors: monitor.httpErrors,
        requestFailures: monitor.requestFailures,
      },
      failures,
      ...(screenshots.length > 0 ? { screenshots } : {}),
    };
  } catch (err) {
    const assets = monitor.getAssetCounts();
    const sseInfo = monitor.getSseResponseInfo();
    failures.push(err instanceof Error ? err.message : String(err));
    return {
      id: 'A',
      name: 'Boot / Assets / SSE Waterfall',
      ok: false,
      durationMs: Date.now() - t0,
      summary: failures[0]!,
      diagnostics: {
        consoleErrors: monitor.consoleErrors,
        pageErrors: monitor.pageErrors,
        httpErrors: monitor.httpErrors,
        requestFailures: monitor.requestFailures,
        jsAssetsLoaded: assets.js,
        cssAssetsLoaded: assets.css,
        bootstrapStatus: assets.bootstrapStatus,
        sseStatus: sseInfo.status,
      },
      failures,
    };
  } finally {
    monitor.markClosing();
    await context.close();
  }
}

interface LayoutCheckResult {
  viewport: string;
  view: string;
  scrollWidth: number;
  clientWidth: number;
  overflowX: number;
  offenders: Array<{ selector: string; right: number; width: number }>;
  zeroSizePanes: string[];
  clippedControls: Array<{ selector: string; reason: string }>;
}

/**
 * Probe B: Multi-Viewport Layout & Horizontal Overflow across current Console routes
 * (`/`, `/chat`, `/issue/:id`, `/board`, `/artifacts`, `/settings`).
 */
export async function runProbeB(
  ctx: ProbeContext,
  opts: { viewports?: readonly ViewportSpec[] } = {},
): Promise<ProbeResult> {
  const t0 = Date.now();
  const failures: string[] = [];
  const screenshots: string[] = [];
  const matrix: LayoutCheckResult[] = [];
  const targetViewports = opts.viewports ?? DEFAULT_VIEWPORTS;

  const views: Array<{ name: string; route: string; readySelector: string }> = [
    { name: 'overview', route: '/', readySelector: '[data-inbox-rail]' },
    { name: 'chat', route: '/chat', readySelector: '[data-chat-pane]' },
    ...(ctx.mode === 'seed'
      ? [{ name: 'issue-detail', route: `/issue/${ctx.seededIssueWithHtml}`, readySelector: `[data-issue-detail-pane="${ctx.seededIssueWithHtml}"]` }]
      : []),
    { name: 'board', route: '/board', readySelector: '[data-board-page] [data-kanban-root]' },
    { name: 'artifacts', route: '/artifacts', readySelector: '[data-artifacts-library-page]' },
    { name: 'settings', route: '/settings', readySelector: '[data-settings-page]' },
  ];

  const context = await ctx.browser.newContext({ viewport: { width: 1440, height: 900 } });
  await installWorkbenchInitScript(context);
  const page = await context.newPage();

  try {
    let booted = false;
    for (const vp of targetViewports) {
      const isPhone = vp.width < 768;
      await page.setViewportSize({ width: vp.width, height: vp.height });

      for (const view of views) {
        if (!booted || (ctx.injectFault === 'overflow-360' && view.name !== 'overview')) {
          await page.goto(`${ctx.baseUrl}${view.route}`, { waitUntil: 'domcontentloaded', timeout: 10_000 });
          booted = true;
        } else {
          await page.evaluate((nextRoute: string) => {
            window.history.pushState(null, '', nextRoute);
            window.dispatchEvent(new PopStateEvent('popstate'));
          }, view.route);
        }
        await page.locator(view.readySelector).first().waitFor({ state: 'visible', timeout: 8_000 });
        if (isPhone && view.name !== 'issue-detail') {
          await page.locator('[data-topbar] [data-cmd-k]').waitFor({ state: 'visible', timeout: 4_000 });
        }
        await page.waitForTimeout(80);

        if (ctx.injectFault === 'overflow-360' && vp.width === 360 && view.name === 'overview') {
          await page.evaluate(() => {
            const bad = document.createElement('div');
            bad.setAttribute('data-fault-overflow', 'true');
            bad.style.cssText = 'position:relative;width:520px;height:24px;background:red;';
            bad.textContent = 'fault-injected-overflow';
            (document.querySelector('[data-inbox-rail]') ?? document.body).prepend(bad);
          });
        }

        const evalRes = await page.evaluate(
          ({ vw, vh, phone, viewName }: { vw: number; vh: number; phone: boolean; viewName: string }) => {
            const docEl = document.documentElement;
            let scrollWidth = docEl.scrollWidth;
            let clientWidth = docEl.clientWidth;
            let overflowX = scrollWidth - clientWidth;

            const describeEl = (el: Element): string => {
              const tag = el.tagName.toLowerCase();
              const dataAttrs = [...el.attributes]
                .filter((a) => a.name.startsWith('data-'))
                .slice(0, 2)
                .map((a) => (a.value ? `[${a.name}="${a.value}"]` : `[${a.name}]`))
                .join('');
              const id = el.id ? `#${el.id}` : '';
              return `${tag}${id}${dataAttrs}` || tag;
            };

            for (const containerSel of [
              '[data-inbox-rail]',
              '[data-issue-detail-pane]',
              '[data-board-page]',
              '[data-artifacts-library-page]',
              '[data-settings-page]',
            ]) {
              const c = document.querySelector(containerSel) as HTMLElement | null;
              if (!c) continue;
              const cs = getComputedStyle(c);
              if (cs.display === 'none' || cs.visibility === 'hidden' || c.clientWidth <= 0) continue;
              const diff = c.scrollWidth - c.clientWidth;
              if (diff > overflowX) {
                overflowX = diff;
                scrollWidth = c.scrollWidth;
                clientWidth = c.clientWidth;
              }
            }

            const offenders: Array<{ selector: string; right: number; width: number }> = [];
            if (overflowX > 1) {
              for (const el of document.querySelectorAll('body *')) {
                const style = getComputedStyle(el);
                if (style.display === 'none' || style.visibility === 'hidden') continue;
                const r = el.getBoundingClientRect();
                if (r.width > 0 && r.right > vw + 1) {
                  offenders.push({ selector: describeEl(el), right: Math.round(r.right), width: Math.round(r.width) });
                }
              }
              offenders.sort((a, b) => b.right - a.right);
            }

            const zeroSizePanes: string[] = [];
            for (const pane of document.querySelectorAll('[data-pane]')) {
              const style = getComputedStyle(pane);
              if (style.display === 'none' || style.visibility === 'hidden' || pane.getAttribute('aria-hidden') === 'true') {
                continue;
              }
              const r = pane.getBoundingClientRect();
              if (r.width < 1 || r.height < 1) {
                zeroSizePanes.push(pane.getAttribute('data-pane') || 'unknown');
              }
            }

            const clippedControls: Array<{ selector: string; reason: string }> = [];
            const checkControl = (selector: string) => {
              const el = document.querySelector(selector) as HTMLElement | null;
              if (!el) {
                clippedControls.push({ selector, reason: 'missing' });
                return;
              }
              const style = getComputedStyle(el);
              if (style.display === 'none' || style.visibility === 'hidden') {
                clippedControls.push({ selector, reason: 'hidden' });
                return;
              }
              const r = el.getBoundingClientRect();
              if (r.width < 16 || r.height < 16) {
                clippedControls.push({ selector, reason: `too_small(${Math.round(r.width)}x${Math.round(r.height)})` });
                return;
              }
              if (r.left < -1 || r.right > vw + 1 || r.top < -1 || r.bottom > vh + 1) {
                clippedControls.push({
                  selector,
                  reason: `out_of_bounds(l=${Math.round(r.left)},r=${Math.round(r.right)},t=${Math.round(r.top)},b=${Math.round(r.bottom)},vp=${vw}x${vh})`,
                });
                return;
              }
              const cx = Math.min(vw - 1, Math.max(0, r.left + r.width / 2));
              const cy = Math.min(vh - 1, Math.max(0, r.top + r.height / 2));
              const hit = document.elementFromPoint(cx, cy);
              if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
                clippedControls.push({ selector, reason: `occluded_by(${describeEl(hit)})` });
              }
            };

            if (phone) {
              if (viewName === 'issue-detail') {
                checkControl('[data-mobile-back]');
                checkControl('[data-mobile-issue-tab="chat"]');
              } else {
                checkControl('[data-topbar] [data-cmd-k]');
                if (viewName === 'overview') checkControl('[data-inbox-main-chat]');
                if (viewName === 'chat') {
                  checkControl('[data-chat-pane] textarea');
                  checkControl('[data-chat-send]');
                }
                for (const tab of ['overview', 'chat', 'board', 'artifacts', 'settings']) {
                  checkControl(`[data-mobile-nav-tab="${tab}"]`);
                }
              }
            } else {
              // Desktop (>=768px): zero [data-topbar]; rail owns search, main chat, artifacts, kanban, settings.
              if (document.querySelector('[data-topbar]')) {
                clippedControls.push({ selector: '[data-topbar]', reason: 'unexpected_on_desktop' });
              }
              for (const railSel of [
                '[data-rail-search]',
                '[data-inbox-main-chat]',
                '[data-rail-artifacts]',
                '[data-rail-kanban]',
                '[data-rail-settings]',
              ]) {
                checkControl(railSel);
              }
              if (viewName === 'overview' || viewName === 'chat') {
                checkControl('[data-pane="main"] [data-chat-pane] textarea');
                checkControl('[data-pane="main"] [data-chat-send]');
              } else if (viewName === 'issue-detail') {
                if (document.querySelector('[data-workbench-shell][data-chat-overlay="true"]')) {
                  checkControl('[data-chat-overlay-toggle]');
                } else {
                  checkControl('[data-pane="chat"] [data-chat-pane] textarea');
                  checkControl('[data-pane="chat"] [data-chat-send]');
                }
                if (vw >= 1200) {
                  const issueTab = document.querySelector('[data-chat-tab="issue"]') as HTMLElement | null;
                  const issueTabSpan = issueTab?.querySelector('span') as HTMLElement | null;
                  if (!issueTab) {
                    clippedControls.push({ selector: '[data-chat-tab="issue"]', reason: 'missing' });
                  } else if (
                    issueTab.scrollWidth > issueTab.clientWidth + 1 ||
                    (issueTabSpan && issueTabSpan.scrollWidth > issueTabSpan.clientWidth + 1)
                  ) {
                    clippedControls.push({
                      selector: '[data-chat-tab="issue"]',
                      reason: `clipped_tab_text("${issueTab.textContent?.trim() ?? ''}")`,
                    });
                  }
                }
              }
            }

            return {
              scrollWidth,
              clientWidth,
              overflowX,
              offenders: offenders.slice(0, 5),
              zeroSizePanes,
              clippedControls,
            };
          },
          { vw: vp.width, vh: vp.height, phone: isPhone, viewName: view.name },
        );

        matrix.push({ viewport: vp.label, view: view.name, ...evalRes });

        if (evalRes.overflowX > 1) {
          const top = evalRes.offenders[0];
          failures.push(
            `${vp.label}/${view.name}: horizontal overflow ${evalRes.scrollWidth}px > ${evalRes.clientWidth}px (+${evalRes.overflowX}px${top ? `, offender=${top.selector} right=${top.right}px` : ''})`,
          );
        }
        if (evalRes.zeroSizePanes.length > 0) {
          failures.push(`${vp.label}/${view.name}: zero-size visible panes: ${evalRes.zeroSizePanes.join(', ')}`);
        }
        for (const c of evalRes.clippedControls) {
          failures.push(`${vp.label}/${view.name}: control ${c.selector} ${c.reason}`);
        }

        if (ctx.outDir && (vp.width === 360 || vp.width === 1440) && view.name === 'overview') {
          await maybeShot(page, ctx.outDir, `probe-b-${vp.label}-${view.name}.png`, screenshots);
        }
      }
    }

    const ok = failures.length === 0;
    return {
      id: 'B',
      name: 'Multi-Viewport Layout & Horizontal Overflow',
      ok,
      durationMs: Date.now() - t0,
      summary: ok
        ? `${matrix.length} viewport×view checks passed across ${targetViewports.map((v) => v.label).join(', ')} (0 overflow, 0 clipped controls)`
        : failures[0]!,
      diagnostics: { checks: matrix },
      failures,
      ...(screenshots.length > 0 ? { screenshots } : {}),
    };
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
    return {
      id: 'B',
      name: 'Multi-Viewport Layout & Horizontal Overflow',
      ok: false,
      durationMs: Date.now() - t0,
      summary: failures[0]!,
      diagnostics: { checks: matrix },
      failures,
    };
  } finally {
    await context.close();
  }
}
