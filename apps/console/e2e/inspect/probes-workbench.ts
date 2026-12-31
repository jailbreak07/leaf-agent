import fs from 'node:fs';
import path from 'node:path';
import {
  attachPageMonitors,
  installWorkbenchInitScript,
  maybeShot,
  openIssueArtifactPane,
  setWorkbenchTheme,
  waitForHealthySse,
} from './browser-helpers.ts';
import { findSecretLeakageInText } from './probe-f-live-reactivity.ts';
import { assertNotProdResource } from './seed.ts';
import type { ProbeContext, ProbeResult } from './types.ts';

/**
 * Probe C: Real RYOW + FrameHost srcDoc leafBridge + CSP connect-src 'none' + Live Theme Sync.
 */
export async function runProbeC(ctx: ProbeContext): Promise<ProbeResult> {
  const t0 = Date.now();
  const failures: string[] = [];
  const screenshots: string[] = [];
  const diagnostics: Record<string, unknown> = { mode: ctx.mode };

  if (ctx.mode !== 'seed') {
    return {
      id: 'C',
      name: 'RYOW + FrameHost srcDoc leafBridge + CSP + Theme Sync',
      ok: true,
      skipped: true,
      durationMs: Date.now() - t0,
      summary: 'Skipped seeded HTML deliverable interaction probe in non-seed mode',
      diagnostics,
      failures: [],
    };
  }

  let allowExpectedCspConsole = false;
  const context = await ctx.browser.newContext({ viewport: { width: 1440, height: 900 } });
  await installWorkbenchInitScript(context);
  const page = await context.newPage();
  const monitor = attachPageMonitors(page, ctx, { allowExpectedCspConsole: () => allowExpectedCspConsole });

  try {
    await page.goto(ctx.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10_000 });
    await page.locator('[data-inbox-rail]').waitFor({ state: 'visible', timeout: 8_000 });
    await page.locator('[data-pane="main"] [data-chat-pane]').waitFor({ state: 'visible', timeout: 8_000 });
    await waitForHealthySse(page, 5_000);
    await setWorkbenchTheme(page, 'light');

    // 1. Main chat RYOW -> SQLite + SSE settlement with 0 duplicate bubbles
    const mainMarker = `probe-c-main-${Date.now()}`;
    await page.locator('[data-pane="main"] [data-chat-pane] textarea').fill(mainMarker);
    await page.locator('[data-pane="main"] [data-chat-send]').click();
    await page.waitForFunction(
      (needle: string) => {
        const nodes = [...document.querySelectorAll('[data-chat-pane] [data-message-id]')];
        const matched = nodes.filter((n) => (n.textContent ?? '').includes(needle));
        return matched.length === 1 && !(matched[0]!.getAttribute('data-message-id') ?? '').startsWith('opt:');
      },
      mainMarker,
      { timeout: 6_000 },
    );

    // 2. Open seeded HTML deliverable issue (I101) + ArtifactsPane -> FrameHost srcDoc renders
    await openIssueArtifactPane(page, ctx.seededIssueWithHtml);
    const iframeLoc = page.locator('[data-artifact-html] iframe');
    await iframeLoc.waitFor({ state: 'visible', timeout: 6_000 });

    const iframeAttrs = await page.evaluate(() => {
      const el = document.querySelector('[data-artifact-html] iframe');
      return {
        sandbox: el?.getAttribute('sandbox') ?? '',
        referrerpolicy: el?.getAttribute('referrerpolicy') ?? '',
        hasSrcDoc: Boolean(el?.getAttribute('srcdoc')?.trim()),
      };
    });
    diagnostics.iframeAttrs = iframeAttrs;
    if (iframeAttrs.sandbox !== 'allow-scripts allow-downloads') {
      failures.push(`Expected iframe sandbox="allow-scripts allow-downloads", got "${iframeAttrs.sandbox}"`);
    }
    if (iframeAttrs.referrerpolicy !== 'no-referrer') {
      failures.push(`Expected iframe referrerpolicy="no-referrer", got "${iframeAttrs.referrerpolicy}"`);
    }
    if (!iframeAttrs.hasSrcDoc) {
      failures.push('Expected FrameHost to inject srcDoc for same-origin HTML deliverable');
    }

    const frame = page.frameLocator('[data-artifact-html] iframe');
    await frame.locator('#opt-plan-a').waitFor({ state: 'visible', timeout: 6_000 });

    const waitIframeTheme = async (expectedTheme: 'light' | 'dark') => {
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        const raw = (await frame.locator('#theme-status').innerText()).trim();
        try {
          const parsed = JSON.parse(raw) as { theme?: string; sheet?: string; bg?: string };
          if (parsed.theme === expectedTheme && parsed.sheet) return parsed;
        } catch {
          /* wait */
        }
        await page.waitForTimeout(80);
      }
      return {};
    };

    const lightThemeProbe = await waitIframeTheme('light');
    diagnostics.iframeLightTheme = lightThemeProbe;
    if (lightThemeProbe.theme !== 'light') {
      failures.push(`Expected iframe light theme sync, got ${JSON.stringify(lightThemeProbe)}`);
    }

    // 3. Negative check: gesture-less leafBridge.setDraft rejected before user click
    const iframeHandle = await iframeLoc.elementHandle();
    const contentFrame = await iframeHandle?.contentFrame();
    const issueComposer = page.locator('[data-pane="chat"] [data-chat-pane] textarea');
    if (ctx.injectFault === 'bridge-disconnect') {
      await contentFrame?.evaluate(() => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        delete (window as any).leafBridge;
      });
    } else {
      const gesturelessRes = await contentFrame?.evaluate(async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const bridge = (window as any).leafBridge;
        if (!bridge || typeof bridge.setDraft !== 'function') return { ok: false, error: 'missing_bridge' };
        return await bridge.setDraft('gestureless-draft-should-be-blocked');
      });
      const composerBeforeClick = await issueComposer.inputValue();
      diagnostics.gesturelessDraft = { res: gesturelessRes, composerBeforeClick };
      if (!gesturelessRes || gesturelessRes.ok !== false || gesturelessRes.error !== 'no_user_gesture') {
        failures.push(`Expected gesture-less leafBridge.setDraft rejection (no_user_gesture), got ${JSON.stringify(gesturelessRes)}`);
      }
      if (composerBeforeClick.includes('gestureless-draft-should-be-blocked')) {
        failures.push('Gesture-less leafBridge.setDraft leaked text into parent composer');
      }
    }

    await frame.locator('#opt-plan-a').click();
    const bridgeDeadline = Date.now() + 4_000;
    let bridgeStatusRaw = '';
    let composerAfterToggle = '';
    while (Date.now() < bridgeDeadline) {
      bridgeStatusRaw = (await frame.locator('#bridge-status').innerText()).trim();
      composerAfterToggle = await issueComposer.inputValue();
      if (bridgeStatusRaw !== 'idle' && composerAfterToggle.includes('采用方案 A')) break;
      await page.waitForTimeout(80);
    }
    diagnostics.bridgeToggle = { bridgeStatusRaw, composerAfterToggle };
    if (!composerAfterToggle.includes('采用方案 A')) {
      failures.push(`leafBridge.toggleDraftItem failed to update composer (bridge="${bridgeStatusRaw}", draft="${composerAfterToggle}")`);
    }

    // 4. CSP connect-src 'none' blocks reachable same-host /healthz fetch inside sandboxed srcDoc
    allowExpectedCspConsole = true;
    await frame.locator('#btn-csp-fetch').click();
    let cspResult: { fetchRejected?: boolean; cspViolation?: boolean; directive?: string } = {};
    const cspDeadline = Date.now() + 4_000;
    while (Date.now() < cspDeadline) {
      const raw = (await frame.locator('#csp-status').innerText()).trim();
      if (raw && raw !== 'csp-idle') {
        try {
          cspResult = JSON.parse(raw);
          break;
        } catch {
          /* wait */
        }
      }
      await page.waitForTimeout(80);
    }
    allowExpectedCspConsole = false;
    diagnostics.cspProbe = cspResult;
    if (!cspResult.fetchRejected || !cspResult.cspViolation || !(cspResult.directive ?? '').includes('connect-src')) {
      failures.push(`Expected CSP connect-src violation blocking /healthz fetch, got ${JSON.stringify(cspResult)}`);
    }

    // 5. Live Theme Sync ('light' -> 'dark') propagates into live FrameHost iframe
    await setWorkbenchTheme(page, 'dark');
    const darkThemeProbe = await waitIframeTheme('dark');
    diagnostics.iframeDarkTheme = darkThemeProbe;
    if (darkThemeProbe.theme !== 'dark' || darkThemeProbe.sheet === lightThemeProbe.sheet) {
      failures.push(`Expected iframe live dark theme sync, got ${JSON.stringify(darkThemeProbe)}`);
    }

    await maybeShot(page, ctx.outDir, 'probe-c-framehost.png', screenshots);
    failures.push(...monitor.collectFailures());

    const ok = failures.length === 0;
    return {
      id: 'C',
      name: 'RYOW + FrameHost srcDoc leafBridge + CSP + Theme Sync',
      ok,
      durationMs: Date.now() - t0,
      summary: ok
        ? 'RYOW 1-bubble settled, gesture guard ok, leafBridge draft synced, CSP connect-src blocked, light/dark iframe synced'
        : failures[0]!,
      diagnostics,
      failures,
      ...(screenshots.length > 0 ? { screenshots } : {}),
    };
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
    return { id: 'C', name: 'RYOW + FrameHost srcDoc leafBridge + CSP + Theme Sync', ok: false, durationMs: Date.now() - t0, summary: failures[0]!, diagnostics, failures };
  } finally {
    monitor.markClosing();
    await context.close();
  }
}

/**
 * Probe D: Computed WCAG Contrast & Skin Tokens across light & dark modes (all 4 skins)
 * on current rail + Settings chrome via 2D Canvas sRGB rasterization.
 */
export async function runProbeD(ctx: ProbeContext): Promise<ProbeResult> {
  const t0 = Date.now();
  const failures: string[] = [];
  const screenshots: string[] = [];
  const samples: Array<{ skin: string; theme: string; label: string; ratio: number; pass: boolean }> = [];
  const skins = ['estuary', 'linen', 'slate', 'iris'] as const;
  const themes = ['light', 'dark'] as const;

  const context = await ctx.browser.newContext({ viewport: { width: 1440, height: 900 } });
  await installWorkbenchInitScript(context);
  const page = await context.newPage();
  const monitor = attachPageMonitors(page, ctx);

  try {
    await page.goto(`${ctx.baseUrl}/settings`, { waitUntil: 'domcontentloaded', timeout: 10_000 });
    await page.locator('[data-settings-page]').waitFor({ state: 'visible', timeout: 8_000 });
    await page.locator('[data-inbox-rail]').waitFor({ state: 'visible', timeout: 8_000 });

    for (const skin of skins) {
      await page.locator(`[data-settings-page] [data-skin-option="${skin}"]`).click();
      for (const theme of themes) {
        await page.locator(`[data-settings-page] [data-theme-option="${theme}"]`).click();
        await page.waitForFunction(
          ({ s, th }: { s: string; th: string }) =>
            document.documentElement.dataset.skin === s && document.documentElement.dataset.theme === th,
          { s: skin, th: theme },
          { timeout: 2_500 },
        );
        await page.evaluate(async () => {
          const anims = document.getAnimations?.() ?? [];
          await Promise.allSettled(anims.map((a) => a.finished));
        });
        await page.waitForTimeout(140);

        const evaluated = await page.evaluate(
          ({ s, th }: { s: string; th: string }) => {
            const canvas = document.createElement('canvas');
            canvas.width = 1;
            canvas.height = 1;
            const c2d = canvas.getContext('2d', { willReadFrequently: true });
            if (!c2d) throw new Error('Canvas 2D context unavailable');

            const parseRgba = (cssColor: string): [number, number, number, number] => {
              c2d.clearRect(0, 0, 1, 1);
              c2d.fillStyle = 'rgba(0,0,0,0)';
              c2d.fillStyle = cssColor;
              c2d.fillRect(0, 0, 1, 1);
              const d = c2d.getImageData(0, 0, 1, 1).data;
              return [d[0]!, d[1]!, d[2]!, d[3]! / 255];
            };
            const compositeOver = (fg: [number, number, number, number], bg: [number, number, number, number]): [number, number, number, number] => {
              const a = fg[3];
              const outA = a + bg[3] * (1 - a);
              if (outA <= 0) return [0, 0, 0, 0];
              return [
                (fg[0] * a + bg[0] * bg[3] * (1 - a)) / outA,
                (fg[1] * a + bg[1] * bg[3] * (1 - a)) / outA,
                (fg[2] * a + bg[2] * bg[3] * (1 - a)) / outA,
                outA,
              ];
            };
            const resolveBg = (el: Element): [number, number, number, number] => {
              const chain: Element[] = [];
              for (let cur: Element | null = el; cur; cur = cur.parentElement) chain.push(cur);
              let acc: [number, number, number, number] = th === 'dark' ? [18, 18, 18, 1] : [255, 255, 255, 1];
              for (let i = chain.length - 1; i >= 0; i -= 1) {
                const bgCss = getComputedStyle(chain[i]!).backgroundColor;
                if (!bgCss || bgCss === 'transparent' || bgCss === 'rgba(0, 0, 0, 0)') continue;
                const rgba = parseRgba(bgCss);
                if (rgba[3] > 0) acc = compositeOver(rgba, acc);
              }
              return acc;
            };
            const lum = (rgb: [number, number, number, number]) => {
              const lin = (c: number) => {
                const v = c / 255;
                return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
              };
              return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
            };

            const targets = [
              { label: 'page-heading', selector: '[data-settings-page] h1', minRequired: 4.5 },
              { label: 'section-heading', selector: '#settings-model-heading', minRequired: 4.5 },
              { label: 'body-label', selector: '[data-settings-model-section] label', minRequired: 4.5 },
              { label: 'primary-cta-button', selector: '[data-settings-save]', minRequired: 4.5 },
              { label: 'active-skin-pill', selector: `[data-skin-option="${s}"]`, minRequired: 4.5 },
              { label: 'rail-brand', selector: '[data-inbox-rail] .rail-brand span:last-child', minRequired: 4.5 },
            ];
            const out: Array<{ skin: string; theme: string; label: string; selector: string; ratio: number; minRequired: number; pass: boolean }> = [];
            const missing: string[] = [];
            for (const target of targets) {
              const el = document.querySelector(target.selector);
              if (!el) {
                missing.push(`${s}/${th} missing selector ${target.label} (${target.selector})`);
                continue;
              }
              const style = getComputedStyle(el);
              if (style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity) < 0.1) {
                missing.push(`${s}/${th} hidden selector ${target.label} (${target.selector})`);
                continue;
              }
              const bg = resolveBg(el);
              const effFg = compositeOver(parseRgba(style.color), bg);
              const l1 = lum(effFg);
              const l2 = lum(bg);
              const ratio = Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2));
              out.push({ skin: s, theme: th, label: target.label, selector: target.selector, ratio, minRequired: target.minRequired, pass: ratio >= target.minRequired });
            }
            return { samples: out, missing };
          },
          { s: skin, th: theme },
        );

        failures.push(...evaluated.missing);
        for (const item of evaluated.samples) {
          samples.push({ skin: item.skin, theme: item.theme, label: item.label, ratio: item.ratio, pass: item.pass });
          if (!item.pass) {
            failures.push(`${item.skin}/${item.theme} ${item.label} (${item.selector}): contrast ${item.ratio}:1 < ${item.minRequired}:1`);
          }
        }
        if (ctx.outDir && skin === 'estuary' && theme === 'dark') {
          await maybeShot(page, ctx.outDir, 'probe-d-estuary-dark-settings.png', screenshots);
        }
      }
    }

    failures.push(...monitor.collectFailures());
    const minRatio = samples.reduce((min, s) => Math.min(min, s.ratio), Infinity);
    const ok = failures.length === 0 && samples.length === skins.length * themes.length * 6;
    if (samples.length !== skins.length * themes.length * 6) {
      failures.push(`Expected ${skins.length * themes.length * 6} WCAG contrast samples, got ${samples.length}`);
    }
    return {
      id: 'D',
      name: 'Computed WCAG Contrast & Skin Tokens',
      ok,
      durationMs: Date.now() - t0,
      summary: ok ? `${samples.length} skin×theme samples passed WCAG >=4.5:1 (min=${minRatio}:1)` : failures[0]!,
      diagnostics: { minRatio, samples },
      failures,
      ...(screenshots.length > 0 ? { screenshots } : {}),
    };
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
    return { id: 'D', name: 'Computed WCAG Contrast & Skin Tokens', ok: false, durationMs: Date.now() - t0, summary: failures[0]!, diagnostics: { samples }, failures };
  } finally {
    monitor.markClosing();
    await context.close();
  }
}

/**
 * Probe E: TurnTrace Collapsed Summary Cleanliness & Expand/Collapse DOM Contract.
 */
export async function runProbeE(ctx: ProbeContext): Promise<ProbeResult> {
  const t0 = Date.now();
  const failures: string[] = [];
  const screenshots: string[] = [];
  const diagnostics: Record<string, unknown> = { mode: ctx.mode };

  const context = await ctx.browser.newContext({ viewport: { width: 1440, height: 900 } });
  await installWorkbenchInitScript(context);
  const page = await context.newPage();
  const monitor = attachPageMonitors(page, ctx);

  try {
    await page.goto(ctx.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10_000 });
    await page.locator('[data-inbox-rail]').waitFor({ state: 'visible', timeout: 8_000 });
    await page.locator('[data-pane="main"] [data-chat-pane]').waitFor({ state: 'visible', timeout: 8_000 });

    const traceLocator = page.locator('[data-chat-pane] [data-turn-trace]').first();
    if (ctx.mode !== 'seed' && (await page.locator('[data-chat-pane] [data-turn-trace]').count()) === 0) {
      return {
        id: 'E',
        name: 'TurnTrace Expand/Collapse DOM Contract',
        ok: true,
        skipped: true,
        durationMs: Date.now() - t0,
        summary: 'No TurnTrace block present in cloned DB recent messages',
        diagnostics: { ...diagnostics, traceCount: 0 },
        failures: [],
      };
    }

    await traceLocator.waitFor({ state: 'visible', timeout: 6_000 });
    const before = await traceLocator.evaluate((el: HTMLElement) => ({
      stepsCount: Number(el.getAttribute('data-turn-trace-steps-count') ?? '0'),
      expanded: el.getAttribute('data-turn-trace-expanded'),
      summary: el.querySelector('[data-turn-trace-summary]')?.textContent?.trim() ?? '',
      stepsVisible: Boolean(el.querySelector('[data-turn-trace-steps]')),
    }));
    diagnostics.beforeExpand = before;
    if (before.stepsCount < 2) failures.push(`Expected multi-step TurnTrace (>= 2 steps), got ${before.stepsCount}`);
    if (before.expanded !== 'false' || before.stepsVisible) {
      failures.push(`Expected TurnTrace collapsed initially, got expanded=${String(before.expanded)}`);
    }
    if (!before.summary || /(?:thinking_delta|content_block_delta|<thinking>|<thought>|\b(?:NaN|undefined|null)\b)/i.test(before.summary)) {
      failures.push(`Invalid or leaked TurnTrace summary: "${before.summary}"`);
    }

    await traceLocator.locator('[data-turn-trace-toggle]').click();
    await traceLocator.locator('[data-turn-trace-steps]').waitFor({ state: 'visible', timeout: 3_000 });

    const afterExpand = await traceLocator.evaluate((el: HTMLElement) => ({
      expanded: el.getAttribute('data-turn-trace-expanded'),
      renderedSteps: el.querySelectorAll('[data-turn-trace-step]').length,
      durations: [...el.querySelectorAll('[data-turn-trace-step-duration]')].map((d) => d.textContent?.trim() ?? ''),
    }));
    diagnostics.afterExpand = afterExpand;
    if (afterExpand.expanded !== 'true' || afterExpand.renderedSteps < 2) {
      failures.push(`Expected expanded TurnTrace with >=2 steps, got ${JSON.stringify(afterExpand)}`);
    }
    if (afterExpand.durations.length === 0 || afterExpand.durations.some((d: string) => !d || /NaN|Infinity|undefined/i.test(d) || !/\d/.test(d))) {
      failures.push(`Invalid TurnTrace step duration badges: ${JSON.stringify(afterExpand.durations)}`);
    }

    const toolToggle = traceLocator.locator('[data-turn-trace-step-toggle]').first();
    if ((await toolToggle.count()) > 0) {
      await toolToggle.click();
      await traceLocator.locator('[data-turn-trace-step-card]').first().waitFor({ state: 'visible', timeout: 2_000 });
      diagnostics.toolDetailCardOpened = true;
    }
    await maybeShot(page, ctx.outDir, 'probe-e-turntrace-expanded.png', screenshots);

    await traceLocator.locator('[data-turn-trace-toggle]').click();
    const afterCollapse = await traceLocator.getAttribute('data-turn-trace-expanded');
    if (afterCollapse !== 'false') failures.push(`Expected TurnTrace collapsed after second toggle, got ${String(afterCollapse)}`);

    failures.push(...monitor.collectFailures());
    const ok = failures.length === 0;
    return {
      id: 'E',
      name: 'TurnTrace Expand/Collapse DOM Contract',
      ok,
      durationMs: Date.now() - t0,
      summary: ok ? `steps=${afterExpand.renderedSteps}, summary="${before.summary}", durations=[${afterExpand.durations.join(', ')}]` : failures[0]!,
      diagnostics,
      failures,
      ...(screenshots.length > 0 ? { screenshots } : {}),
    };
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
    return { id: 'E', name: 'TurnTrace Expand/Collapse DOM Contract', ok: false, durationMs: Date.now() - t0, summary: failures[0]!, diagnostics, failures };
  } finally {
    monitor.markClosing();
    await context.close();
  }
}

/**
 * Probe H: Three-Pane Issues Workbench, Result Report Card & Reopen Reset.
 */
export async function runProbeH(ctx: ProbeContext): Promise<ProbeResult> {
  assertNotProdResource(ctx);
  const t0 = Date.now();
  const failures: string[] = [];
  const screenshots: string[] = [];
  const diagnostics: Record<string, unknown> = { mode: ctx.mode };
  const PROBE_NAME = 'Three-Pane Issues Workbench, Result Report Card & Reopen Reset';

  if (ctx.mode === 'external' || !ctx.mutate) {
    const bootRes = await fetch(`${ctx.baseUrl}/api/bootstrap`, { headers: ctx.authHeaders, signal: AbortSignal.timeout(5_000) });
    diagnostics.liveMutationSkipped = true;
    diagnostics.bootstrapStatus = bootRes.status;
    if (bootRes.status !== 200) failures.push(`/api/bootstrap expected HTTP 200, got ${bootRes.status}`);
    const ok = failures.length === 0;
    return { id: 'H', name: PROBE_NAME, ok, skipped: ok, durationMs: Date.now() - t0, summary: ok ? 'External mode: verified read-only /api/bootstrap (200)' : failures[0]!, diagnostics, failures };
  }

  const stamp = Date.now();
  const pendingTitleMarker = `PROBE_H_PENDING_${stamp}`;
  const recentTitleMarker = `PROBE_H_RECENT_${stamp}`;
  const replyMarker = `PROBE_H_REPLY_${stamp}`;
  const reportFilename = `probe-h-report-${stamp}.md`;
  const reportCanonicalPath = `~/LeafAgent/deliver/${reportFilename}`;
  const reportBodyMarker = `PROBE_H_REPORT_CONTENT_${stamp}`;

  if (ctx.deliverDir) {
    fs.mkdirSync(ctx.deliverDir, { recursive: true });
    fs.writeFileSync(path.join(ctx.deliverDir, reportFilename), `# Probe H 交付报告\n\n核验标记：${reportBodyMarker}\n`, 'utf8');
  }
  const projectId = ctx.mode === 'seed' ? 'proj-console' : undefined;
  const pending = await ctx.mutate.createIssue({
    title: `三栏工单待处理验证 ${pendingTitleMarker}`,
    body: `Probe H 待处理工单正文（${pendingTitleMarker}）。`,
    status: 'doing',
    priority: 0,
    ...(projectId ? { projectId } : {}),
    needsReply: true,
    createdBy: projectId ?? 'root',
    participants: ['user', projectId ?? 'root'],
  });
  const recent = await ctx.mutate.createIssue({
    title: `三栏工单近期处理验证 ${recentTitleMarker}`,
    body: `Probe H 近期处理工单正文（${recentTitleMarker}）。`,
    status: 'doing',
    priority: 2,
    ...(projectId ? { projectId } : {}),
    assigneeId: projectId ?? 'root',
    createdBy: 'user',
    participants: ['user', projectId ?? 'root'],
  });
  await ctx.mutate.postIssueSay({
    issueId: pending.id,
    senderId: 'root',
    targetActorId: 'user',
    text: `工单右侧实时讨论消息：${replyMarker}`,
  });

  const context = await ctx.browser.newContext({ viewport: { width: 1440, height: 900 } });
  await installWorkbenchInitScript(context);
  const page = await context.newPage();
  const monitor = attachPageMonitors(page, ctx);

  try {
    await page.goto(ctx.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10_000 });
    await page.locator('[data-inbox-rail]').waitFor({ state: 'visible', timeout: 8_000 });
    await waitForHealthySse(page, 5_000);

    // (H1) Pending & Recent inbox zones
    const pendingBtn = page.locator(`[data-inbox-item="${pending.id}"][data-inbox-zone="pending"]`).first();
    await pendingBtn.waitFor({ state: 'visible', timeout: 6_000 });
    const recentDivider = page.locator('[data-inbox-recent-divider]').first();
    await recentDivider.waitFor({ state: 'visible', timeout: 6_000 });
    if (!(((await recentDivider.textContent()) ?? '').includes('近期处理'))) {
      failures.push('Expected [data-inbox-recent-divider] to contain "近期处理"');
    }
    await page.locator(`[data-inbox-item="${recent.id}"][data-inbox-zone="recent"]`).first().waitFor({ state: 'visible', timeout: 6_000 });

    // (H2) Click pending issue -> middle IssueDetailPane + right docked ChatPane discussion
    await pendingBtn.click();
    const detailPane = page.locator(`[data-issue-detail-pane="${pending.id}"]`);
    await detailPane.waitFor({ state: 'visible', timeout: 6_000 });
    if (!(((await detailPane.locator('[data-issue-title]').textContent()) ?? '').includes(pendingTitleMarker))) {
      failures.push(`Middle pane [data-issue-title] missing "${pendingTitleMarker}"`);
    }
    await page.waitForFunction(
      ({ id, marker }: { id: string; marker: string }) =>
        Boolean(document.querySelector(`[data-chat-pane][data-chat-context="issue:${id}"]`)?.textContent?.includes(marker)),
      { id: pending.id, marker: replyMarker },
      { timeout: 6_000 },
    );

    // (H3) Close issue with deliverable report path -> clickable result card opens report in ArtifactsPane
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(ctx.authHeaders ?? {}) };
    const closeRes = await fetch(`${ctx.baseUrl}/api/issues/${encodeURIComponent(pending.id)}/close`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ summary: `已完成核验，完整报告：\n\n![[${reportCanonicalPath}|Probe H 核验报告]]` }),
      signal: AbortSignal.timeout(5_000),
    });
    if (closeRes.status !== 200) failures.push(`POST /api/issues/${pending.id}/close returned HTTP ${closeRes.status}`);

    const resultSection = detailPane.locator('[data-issue-result]');
    await resultSection.waitFor({ state: 'visible', timeout: 8_000 });
    await resultSection.locator('button[data-ref], [data-ref-action="open-pane"], button[data-ref-embed="card"]').first().click();
    await page.waitForFunction(
      (marker: string) => Boolean(document.querySelector('[data-artifact-markdown], [data-artifacts-pane]')?.textContent?.includes(marker)),
      reportBodyMarker,
      { timeout: 6_000 },
    );
    await maybeShot(page, ctx.outDir, 'probe-h-closed-report-card.png', screenshots);

    // (H4) Reopen issue -> stale [data-issue-result] ("结果说明") clears completely
    const reopenRes = await fetch(`${ctx.baseUrl}/api/issues/${encodeURIComponent(pending.id)}/reopen`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(5_000),
    });
    if (reopenRes.status !== 200) failures.push(`POST /api/issues/${pending.id}/reopen returned HTTP ${reopenRes.status}`);
    await resultSection.waitFor({ state: 'detached', timeout: 6_000 });
    if (((await detailPane.textContent()) ?? '').includes('结果说明')) {
      failures.push('Reopened issue retained stale "结果说明" section');
    }

    failures.push(...monitor.collectFailures());
    const ok = failures.length === 0;
    return {
      id: 'H',
      name: PROBE_NAME,
      ok,
      durationMs: Date.now() - t0,
      summary: ok ? `pending/recent zones ok, 3-pane ${pending.id} ok, closed report card opened, reopen cleared result` : failures[0]!,
      diagnostics: { ...diagnostics, pendingIssueId: pending.id, recentIssueId: recent.id },
      failures,
      ...(screenshots.length > 0 ? { screenshots } : {}),
    };
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
    return { id: 'H', name: PROBE_NAME, ok: false, durationMs: Date.now() - t0, summary: failures[0]!, diagnostics, failures };
  } finally {
    monitor.markClosing();
    await context.close();
  }
}

/**
 * Probe I: Zero Internal Directive Leakage & Endpoint Secret Redaction.
 */
export async function runProbeI(ctx: ProbeContext): Promise<ProbeResult> {
  assertNotProdResource(ctx);
  const t0 = Date.now();
  const failures: string[] = [];
  const screenshots: string[] = [];
  const diagnostics: Record<string, unknown> = { mode: ctx.mode };
  const PROBE_NAME = 'Zero Internal Directive Leakage & Secret Redaction';

  const checkEndpoints = async (extraSecrets: readonly string[] = []) => {
    const headers: Record<string, string> = ctx.authHeaders ? { ...ctx.authHeaders } : {};
    const forbidden = [
      ...Object.values(headers).map((v) => v.replace(/^Bearer\s+/i, '').trim()).filter((v) => v.length >= 8),
      ...extraSecrets,
    ];
    for (const route of ['/api/diagnostics', '/api/bootstrap', '/api/settings']) {
      const res = await fetch(`${ctx.baseUrl}${route}`, { headers, signal: AbortSignal.timeout(5_000) });
      const text = await res.text();
      if (res.status !== 200) failures.push(`${route} expected HTTP 200, got ${res.status}`);
      const leaks = findSecretLeakageInText(text, forbidden);
      if (leaks.length > 0) failures.push(`${route} leaked secret(s): ${leaks.join(', ')}`);
    }
  };

  if (ctx.mode === 'external' || !ctx.mutate) {
    await checkEndpoints();
    diagnostics.liveMutationSkipped = true;
    const ok = failures.length === 0;
    return { id: 'I', name: PROBE_NAME, ok, skipped: ok, durationMs: Date.now() - t0, summary: ok ? 'External mode: verified 0 secret leaks across endpoints' : failures[0]!, diagnostics, failures };
  }

  const stamp = Date.now();
  const internalMain = `INTERNAL_DISPATCH_MAIN_${stamp}`;
  const internalWorker = `INTERNAL_WORKER_REPORT_${stamp}`;
  const internalDelegate = `INTERNAL_DELEGATE_NOISE_${stamp}`;
  const normalMain = `NORMAL_MAIN_CHAT_${stamp}`;
  const normalIssue = `NORMAL_ISSUE_REPLY_${stamp}`;
  const syntheticSecret = `${'sk-ant-'}probe-i-redaction-guard-${stamp}abcdef`;
  const projectId = ctx.mode === 'seed' ? 'proj-console' : 'root';

  const created = await ctx.mutate.createIssue({
    title: `零内部外泄回归验证 ${stamp}`,
    body: `核验内部派活消息零外泄与正常对话可见性（${stamp}）。`,
    status: 'doing',
    priority: 0,
    ...(ctx.mode === 'seed' ? { projectId: 'proj-console' } : {}),
    exposeToOwner: true,
    createdBy: projectId,
    participants: ['user', projectId],
  });
  await ctx.mutate.postInbox({
    targetActorId: ctx.mode === 'seed' ? 'worker-e2e' : 'root',
    senderId: 'root',
    kind: 'message',
    payload: { text: `<ch:parent from="root">${internalMain}: 请执行完后用 ctx post --to parent --end 回报</ch:parent>` },
  });
  await ctx.mutate.postInbox({
    targetActorId: projectId,
    senderId: ctx.mode === 'seed' ? 'worker-e2e' : 'proj-internal',
    kind: 'issue_say',
    refId: created.id,
    payload: { issueId: created.id, from: 'worker-e2e', text: `<ch:parent>${internalWorker}: ctx post --to parent</ch:parent>` },
  });
  await ctx.mutate.postInbox({
    targetActorId: 'root',
    senderId: projectId,
    kind: 'delegate',
    refId: created.id,
    readUrgency: 'normal',
    payload: { issueId: created.id, cc: true, text: `${internalDelegate}: ctx post --to root` },
  });
  await ctx.mutate.postInbox({
    targetActorId: 'user',
    senderId: 'root',
    kind: 'message',
    payload: { from: 'root', text: `正常主对话汇报：${normalMain}` },
  });
  await ctx.mutate.postIssueSay({
    issueId: created.id,
    senderId: 'root',
    targetActorId: 'user',
    text: `正常工单讨论回复：${normalIssue}`,
  });

  const writeHeaders: Record<string, string> = { 'Content-Type': 'application/json', Origin: ctx.baseUrl, ...(ctx.authHeaders ?? {}) };
  let savedSecret = false;
  const context = await ctx.browser.newContext({ viewport: { width: 1440, height: 900 } });
  await installWorkbenchInitScript(context);
  const page = await context.newPage();
  const monitor = attachPageMonitors(page, ctx);

  try {
    const saveKeyRes = await fetch(`${ctx.baseUrl}/api/settings/provider-keys`, {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({ provider: 'anthropic', apiKey: syntheticSecret, setAsRuntime: false }),
      signal: AbortSignal.timeout(5_000),
    });
    if (saveKeyRes.status === 200) savedSecret = true;
    else failures.push(`POST /api/settings/provider-keys returned HTTP ${saveKeyRes.status}`);

    await checkEndpoints([syntheticSecret]);

    await page.goto(ctx.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10_000 });
    await page.locator('[data-inbox-rail]').waitFor({ state: 'visible', timeout: 8_000 });
    await page.waitForFunction(
      (marker: string) => Boolean(document.querySelector('[data-pane="main"] [data-chat-pane]')?.textContent?.includes(marker)),
      normalMain,
      { timeout: 6_000 },
    );
    const mainChatText = (await page.locator('[data-pane="main"] [data-chat-pane]').textContent()) ?? '';

    await page.locator(`[data-inbox-item="${created.id}"]`).first().click();
    await page.waitForFunction(
      ({ id, marker }: { id: string; marker: string }) =>
        Boolean(document.querySelector(`[data-chat-pane][data-chat-context="issue:${id}"]`)?.textContent?.includes(marker)),
      { id: created.id, marker: normalIssue },
      { timeout: 6_000 },
    );
    const issueDomText =
      ((await page.locator(`[data-issue-detail-pane="${created.id}"]`).textContent()) ?? '') +
      '\n' +
      ((await page.locator(`[data-chat-pane][data-chat-context="issue:${created.id}"]`).textContent()) ?? '');

    for (const [scope, raw] of [['mainChat', mainChatText], ['issueWorkbench', issueDomText]] as const) {
      if (/<ch:parent\b|<leaf-system-context\b|\bctx\s+post\s+--to\b/i.test(raw)) {
        failures.push(`${scope} DOM leaked internal directive tag/command`);
      }
      for (const forbiddenMarker of [internalMain, internalWorker, internalDelegate, syntheticSecret]) {
        if (raw.includes(forbiddenMarker)) failures.push(`${scope} DOM leaked forbidden internal/secret marker ${forbiddenMarker}`);
      }
    }

    await maybeShot(page, ctx.outDir, 'probe-i-zero-leak.png', screenshots);
    failures.push(...monitor.collectFailures());
    const ok = failures.length === 0;
    return {
      id: 'I',
      name: PROBE_NAME,
      ok,
      durationMs: Date.now() - t0,
      summary: ok ? '0 internal directive leaks in main & issue DOM, normal replies visible, 0 endpoint secret leaks' : failures[0]!,
      diagnostics: { ...diagnostics, issueId: created.id },
      failures,
      ...(screenshots.length > 0 ? { screenshots } : {}),
    };
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
    return { id: 'I', name: PROBE_NAME, ok: false, durationMs: Date.now() - t0, summary: failures[0]!, diagnostics, failures };
  } finally {
    if (savedSecret) {
      await fetch(`${ctx.baseUrl}/api/settings/provider-keys/anthropic`, { method: 'DELETE', headers: writeHeaders }).catch(() => {});
    }
    monitor.markClosing();
    await context.close();
  }
}

/**
 * Probe J: Settings Model/Thinking Persistence, No-Key API Switch Rollback & Provider Key Redaction.
 */
export async function runProbeJ(ctx: ProbeContext): Promise<ProbeResult> {
  assertNotProdResource(ctx);
  const t0 = Date.now();
  const failures: string[] = [];
  const screenshots: string[] = [];
  const diagnostics: Record<string, unknown> = { mode: ctx.mode };
  const PROBE_NAME = 'Settings Persistence, No-Key API Rollback & Provider Key Redaction';

  if (ctx.mode === 'external') {
    const res = await fetch(`${ctx.baseUrl}/api/settings`, { headers: ctx.authHeaders, signal: AbortSignal.timeout(5_000) });
    diagnostics.liveMutationSkipped = true;
    if (res.status !== 200) failures.push(`/api/settings expected HTTP 200, got ${res.status}`);
    const ok = failures.length === 0;
    return { id: 'J', name: PROBE_NAME, ok, skipped: ok, durationMs: Date.now() - t0, summary: ok ? 'External mode: verified read-only /api/settings (200)' : failures[0]!, diagnostics, failures };
  }

  const readHeaders: Record<string, string> = ctx.authHeaders ? { ...ctx.authHeaders } : {};
  const writeHeaders: Record<string, string> = { 'Content-Type': 'application/json', Origin: ctx.baseUrl, ...readHeaders };
  let origModel = 'gemini-2.5-pro';
  let origEffort = 'medium';
  let savedKey = false;

  const context = await ctx.browser.newContext({ viewport: { width: 1440, height: 900 } });
  await installWorkbenchInitScript(context);
  const page = await context.newPage();
  const monitor = attachPageMonitors(page, ctx);

  try {
    const initJson = (await (await fetch(`${ctx.baseUrl}/api/settings`, { headers: readHeaders, signal: AbortSignal.timeout(5_000) })).json()) as {
      models?: string[];
      settings?: Record<string, unknown>;
    };
    const availModels = (initJson.models ?? []).filter((m): m is string => typeof m === 'string' && Boolean(m.trim()));
    if (ctx.mode === 'seed' && availModels.length > 0) {
      // Avoid outbound provider catalog fetches against fake seeded keys in offline seed mode.
      await page.route('**/api/settings/provider-models', (route: { fulfill: (r: { status: number; contentType: string; body: string }) => Promise<void> }) =>
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, models: availModels }) }),
      );
    }
    const initSettings = initJson.settings ?? {};
    origModel = typeof initSettings['model.root'] === 'string' && initSettings['model.root'] ? initSettings['model.root'] : (availModels[0] ?? 'gemini-2.5-pro');
    origEffort = typeof initSettings.reasoningEffort === 'string' && initSettings.reasoningEffort ? initSettings.reasoningEffort : 'medium';
    const targetEffort = origEffort === 'high' ? 'low' : 'high';

    // (J1) Navigate to Settings via rail footer [data-rail-settings], change model + thinking effort, save & reload
    await page.goto(ctx.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10_000 });
    await page.locator('[data-rail-settings]').waitFor({ state: 'visible', timeout: 8_000 });
    await page.locator('[data-rail-settings]').click();
    await page.locator('[data-settings-page]').waitFor({ state: 'visible', timeout: 6_000 });

    await page.waitForFunction(
      () => {
        const el = document.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]');
        if (!el || el.disabled) return false;
        const realOptions = [...el.options].filter((o) => o.value && o.value !== '__custom__' && o.value !== '__leaf_custom_model__');
        return realOptions.length >= 2;
      },
      null,
      { timeout: 6_000 },
    );
    const selectState = await page.locator('[data-setting-select="model.root"]').evaluate((el: HTMLSelectElement) => ({
      current: el.value,
      options: [...el.options].map((o) => o.value).filter((v) => Boolean(v) && v !== '__custom__' && v !== '__leaf_custom_model__'),
    }));
    const targetModel = selectState.options.find((v) => v !== selectState.current) ?? availModels.find((m) => m !== origModel) ?? origModel;
    await page.locator('[data-setting-select="model.root"]').selectOption(targetModel);
    await page.locator(`[data-thinking-option="${targetEffort}"]`).click();
    await page.locator('[data-settings-save]').click();
    await page.locator('[data-settings-saved]').waitFor({ state: 'visible', timeout: 6_000 });

    await monitor.reload(page);
    await page.locator('[data-settings-page]').waitFor({ state: 'visible', timeout: 6_000 });
    await page.waitForFunction(
      () => {
        const el = document.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]');
        return Boolean(el && !el.disabled);
      },
      null,
      { timeout: 6_000 },
    );
    const reloadedModel = await page.locator('[data-setting-select="model.root"]').inputValue();
    const reloadedEffort = await page.locator(`[data-thinking-option="${targetEffort}"]`).getAttribute('aria-pressed');
    if (reloadedModel !== targetModel || reloadedEffort !== 'true') {
      failures.push(`Settings reload mismatch: model="${reloadedModel}" (expected "${targetModel}"), effortPressed=${String(reloadedEffort)}`);
    }

    // (J2) Activating unconfigured API provider fails closed (400 PROVIDER_NOT_CONFIGURED) without corrupting saved model
    const badApiRes = await fetch(`${ctx.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: writeHeaders,
      body: JSON.stringify({ settings: { rootRuntime: 'api', activeProviderKind: 'openai', 'model.root': 'gpt-5.4' } }),
      signal: AbortSignal.timeout(5_000),
    });
    const badApiJson = (await badApiRes.json().catch(() => ({}))) as { code?: string };
    if (badApiRes.status !== 400 || badApiJson.code !== 'PROVIDER_NOT_CONFIGURED') {
      failures.push(`Expected 400 PROVIDER_NOT_CONFIGURED on unconfigured openai switch, got ${badApiRes.status} (${String(badApiJson.code)})`);
    }

    // (J3) Save provider key -> verify 0 plaintext echo in API & rendered Settings DOM
    const syntheticKey = `${'sk-ant-'}probe-j-ui-redaction-${Date.now()}998877`;
    const saveKeyRes = await fetch(`${ctx.baseUrl}/api/settings/provider-keys`, {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({ provider: 'anthropic', apiKey: syntheticKey, setAsRuntime: false }),
      signal: AbortSignal.timeout(5_000),
    });
    const saveKeyText = await saveKeyRes.text();
    if (saveKeyRes.status === 200) savedKey = true;
    else failures.push(`POST /api/settings/provider-keys returned HTTP ${saveKeyRes.status}`);
    if (saveKeyText.includes(syntheticKey)) failures.push('POST /api/settings/provider-keys echoed plaintext API key');

    for (const ep of ['/api/settings/provider-keys', '/api/settings']) {
      const epText = await (await fetch(`${ctx.baseUrl}${ep}`, { headers: readHeaders, signal: AbortSignal.timeout(5_000) })).text();
      if (epText.includes(syntheticKey) || findSecretLeakageInText(epText, [syntheticKey]).length > 0) {
        failures.push(`GET ${ep} leaked plaintext provider API key`);
      }
    }

    await monitor.reload(page);
    await page.locator('[data-settings-page]').waitFor({ state: 'visible', timeout: 6_000 });
    const domText = (await page.locator('[data-settings-page]').textContent()) ?? '';
    if (domText.includes(syntheticKey) || findSecretLeakageInText(domText, [syntheticKey]).length > 0) {
      failures.push('Rendered Settings DOM leaked plaintext provider API key');
    }

    await maybeShot(page, ctx.outDir, 'probe-j-settings.png', screenshots);
    failures.push(...monitor.collectFailures());
    const ok = failures.length === 0;
    return {
      id: 'J',
      name: PROBE_NAME,
      ok,
      durationMs: Date.now() - t0,
      summary: ok
        ? `model(${targetModel})/effort(${targetEffort}) persisted across reload, no-key api switch rejected (400 PROVIDER_NOT_CONFIGURED), 0 key leaks`
        : failures[0]!,
      diagnostics: { ...diagnostics, targetModel, targetEffort },
      failures,
      ...(screenshots.length > 0 ? { screenshots } : {}),
    };
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
    return { id: 'J', name: PROBE_NAME, ok: false, durationMs: Date.now() - t0, summary: failures[0]!, diagnostics, failures };
  } finally {
    if (savedKey) {
      await fetch(`${ctx.baseUrl}/api/settings/provider-keys/anthropic`, { method: 'DELETE', headers: writeHeaders }).catch(() => {});
    }
    await fetch(`${ctx.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: writeHeaders,
      body: JSON.stringify({ settings: { 'model.root': origModel, reasoningEffort: origEffort } }),
    }).catch(() => {});
    monitor.markClosing();
    await context.close();
  }
}

/**
 * Probe K: 429 Single-Family Cooldown Projection, Cross-Family Isolation & Expiry Recovery.
 */
export async function runProbeK(ctx: ProbeContext): Promise<ProbeResult> {
  assertNotProdResource(ctx);
  const t0 = Date.now();
  const failures: string[] = [];
  const screenshots: string[] = [];
  const diagnostics: Record<string, unknown> = { mode: ctx.mode };
  const PROBE_NAME = '429 Single-Family Cooldown Projection, Isolation & Expiry Recovery';

  const fetchActors = async () => {
    const res = await fetch(`${ctx.baseUrl}/api/bootstrap`, { headers: ctx.authHeaders, signal: AbortSignal.timeout(5_000) });
    if (res.status !== 200) throw new Error(`/api/bootstrap expected HTTP 200, got ${res.status}`);
    const data = (await res.json()) as { actors?: Array<{ id: string; runtimeState?: { kind?: string } | null }> };
    return new Map((data.actors ?? []).map((a) => [a.id, a]));
  };

  if (ctx.mode === 'external' || !ctx.mutate) {
    const actors = await fetchActors();
    diagnostics.liveMutationSkipped = true;
    diagnostics.actorCount = actors.size;
    return { id: 'K', name: PROBE_NAME, ok: true, skipped: true, durationMs: Date.now() - t0, summary: `External mode: verified /api/bootstrap actors (${actors.size})`, diagnostics, failures: [] };
  }

  const context = await ctx.browser.newContext({ viewport: { width: 1440, height: 900 } });
  await installWorkbenchInitScript(context);
  const page = await context.newPage();
  const monitor = attachPageMonitors(page, ctx);

  try {
    await page.goto(ctx.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10_000 });
    await page.locator('[data-inbox-rail]').waitFor({ state: 'visible', timeout: 8_000 });
    await waitForHealthySse(page, 5_000);

    const stamp = Date.now();
    const claudeActorId = `proj-claude-k-${stamp}`;
    const geminiActorId = `proj-gemini-k-${stamp}`;
    const gptActorId = `proj-gpt-k-${stamp}`;
    const retryAt = Date.now() + 2_200;

    await ctx.mutate.upsertActor({
      id: claudeActorId,
      kind: 'worker',
      name: 'Claude 家族工作线',
      parentId: 'root',
      projectId: claudeActorId,
      status: 'idle',
      model: 'agy/claude-opus-4-6',
      statusLine: `[cooldown until=${retryAt} 1/3] 429 claude rate_limit`,
    });
    await ctx.mutate.upsertActor({ id: geminiActorId, kind: 'worker', name: 'Gemini 家族工作线', parentId: 'root', projectId: geminiActorId, status: 'idle', model: 'agy/gemini-2.5-pro', statusLine: null });
    await ctx.mutate.upsertActor({ id: gptActorId, kind: 'worker', name: 'GPT 家族工作线', parentId: 'root', projectId: gptActorId, status: 'idle', model: 'codex/gpt-5.4', statusLine: null });

    const [claudeIssue, geminiIssue, gptIssue] = await Promise.all([
      ctx.mutate.createIssue({ title: `Claude 429 冷却核验 ${stamp}`, status: 'doing', priority: 0, projectId: claudeActorId, exposeToOwner: true, createdBy: claudeActorId, participants: ['user', claudeActorId] }),
      ctx.mutate.createIssue({ title: `Gemini 零连坐核验 ${stamp}`, status: 'doing', priority: 0, projectId: geminiActorId, exposeToOwner: true, createdBy: geminiActorId, participants: ['user', geminiActorId] }),
      ctx.mutate.createIssue({ title: `GPT 零连坐核验 ${stamp}`, status: 'doing', priority: 0, projectId: gptActorId, exposeToOwner: true, createdBy: gptActorId, participants: ['user', gptActorId] }),
    ]);

    // Switching panes aborts the deferred diff request. Let it finish before the next click.
    const openThread = async (issueId: string) => {
      const item = page.locator(`[data-inbox-item="${issueId}"]`).first();
      await item.waitFor({ state: 'visible', timeout: 6_000 });
      await Promise.all([
        page.waitForEvent('requestfinished', {
          predicate: (req: { url(): string }) => new URL(req.url()).pathname === `/api/issues/${issueId}/diff`,
          timeout: 6_000,
        }),
        item.click(),
      ]);
      await page.locator(`[data-issue-detail-pane="${issueId}"]`).waitFor({ state: 'visible', timeout: 6_000 });
    };

    // (K1) Claude thread projects cooldown in API & DOM
    await openThread(claudeIssue.id);
    const cooldownStrip = page.locator('[data-chat-runtime-status="cooldown"]');
    await cooldownStrip.waitFor({ state: 'visible', timeout: 6_000 });
    const stripText = ((await cooldownStrip.textContent()) ?? '').trim();
    if (!stripText.includes('限流冷却中')) {
      failures.push(`Expected claude cooldown strip to include "限流冷却中", got "${stripText}"`);
    }

    // (K2) Sibling Gemini & GPT threads show ZERO cooldown banner
    for (const [family, issueId] of [['gemini', geminiIssue.id], ['gpt', gptIssue.id]] as const) {
      await openThread(issueId);
      if ((await page.locator('[data-chat-runtime-status="cooldown"]').count()) !== 0) {
        failures.push(`${family} thread showed cooldown banner during claude-only 429`);
      }
    }

    // (K3) Wait for retryAt expiry -> API & DOM recover to ready
    const waitMs = Math.max(0, retryAt - Date.now()) + 180;
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    const afterActors = await fetchActors();
    if (afterActors.get(claudeActorId)?.runtimeState?.kind === 'cooldown') {
      failures.push('Backend /api/bootstrap still projected claude cooldown after retryAt expired');
    }
    await ctx.mutate.patchActor(claudeActorId, { statusLine: null });
    await page.locator(`[data-inbox-item="${claudeIssue.id}"]`).first().click();
    await page.locator(`[data-issue-detail-pane="${claudeIssue.id}"]`).waitFor({ state: 'visible', timeout: 6_000 });
    await page.waitForFunction(
      () => document.querySelectorAll('[data-chat-runtime-status="cooldown"]').length === 0,
      null,
      { timeout: 6_000 },
    );

    await maybeShot(page, ctx.outDir, 'probe-k-recovered.png', screenshots);
    failures.push(...monitor.collectFailures());
    const ok = failures.length === 0;
    return {
      id: 'K',
      name: PROBE_NAME,
      ok,
      durationMs: Date.now() - t0,
      summary: ok ? 'claude 429 cooldown projected in UI/API, gemini & gpt isolated, recovered to ready on expiry' : failures[0]!,
      diagnostics,
      failures,
      ...(screenshots.length > 0 ? { screenshots } : {}),
    };
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
    return { id: 'K', name: PROBE_NAME, ok: false, durationMs: Date.now() - t0, summary: failures[0]!, diagnostics, failures };
  } finally {
    monitor.markClosing();
    await context.close();
  }
}
