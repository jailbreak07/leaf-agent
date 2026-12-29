import { installWorkbenchInitScript, maybeShot, safePathname } from './browser-helpers.ts';
import { assertNotProdResource } from './seed.ts';
import type { ProbeContext, ProbeResult } from './types.ts';

const PROBE_NAME = 'Fault-State Injection & Visible Button 800ms Echo Invariant';
export const DEFAULT_ECHO_TIMEOUT_MS = 800;

export type FaultBootstrapKind = 'auth_required_held' | 'cli_not_authorized';
export type ButtonEchoKind = 'network_request' | 'route_change' | 'dialog_toast_alert' | 'dom_state_change';

export interface ButtonGeometryCheck {
  ok: boolean;
  reason?: string;
  rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
  center: { x: number; y: number };
  hitDescriptor?: string | null;
}

export interface ButtonClickCheckResult {
  descriptor: string;
  label: string;
  geometry: ButtonGeometryCheck;
  ok: boolean;
  elapsedMs: number;
  echoes: Array<{ kind: ButtonEchoKind; detail: string }>;
  pageErrors: string[];
  failureReason?: string;
}

export interface ContainerDeadClickReport {
  containerSelector: string;
  ok: boolean;
  buttonsChecked: number;
  results: ButtonClickCheckResult[];
  failures: string[];
}

export interface FaultScenarioReport {
  id: string;
  name: string;
  ok: boolean;
  durationMs: number;
  buttonsChecked: number;
  buttonResults: ButtonClickCheckResult[];
  failures: string[];
  details?: Record<string, unknown>;
}

interface DiscoveredButtonTarget {
  descriptor: string;
  label: string;
  dataAttrName: string | null;
  ariaLabel: string | null;
  text: string;
  domIndex: number;
}

function isIgnoredBackgroundRequest(rawUrl: string): boolean {
  const pathname = safePathname(rawUrl);
  return (
    pathname === '/api/sync/stream' ||
    pathname.startsWith('/api/telemetry') ||
    pathname === '/api/onboarding/local-tools' ||
    pathname === '/favicon.ico' ||
    pathname === '/favicon.svg'
  );
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function waitForPageQuiet(page: any, quietMs = 180, maxWaitMs = 2_000): Promise<void> {
  let inFlight = 0;
  let lastActivityAt = Date.now();
  const trackable = (req: { url: () => string }) => !isIgnoredBackgroundRequest(req.url());
  const onReq = (req: { url: () => string }) => {
    if (!trackable(req)) return;
    inFlight += 1;
    lastActivityAt = Date.now();
  };
  const onDone = (req: { url: () => string }) => {
    if (!trackable(req)) return;
    inFlight = Math.max(0, inFlight - 1);
    lastActivityAt = Date.now();
  };
  page.on('request', onReq);
  page.on('requestfinished', onDone);
  page.on('requestfailed', onDone);
  try {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (inFlight === 0 && Date.now() - lastActivityAt >= quietMs) break;
      await page.waitForTimeout(30);
    }
  } finally {
    page.off('request', onReq);
    page.off('requestfinished', onDone);
    page.off('requestfailed', onDone);
  }
}

export function buildFaultBootstrapPayload(
  original: Record<string, unknown>,
  faultKind: FaultBootstrapKind,
  now = Date.now(),
): Record<string, unknown> {
  const actorsRaw = Array.isArray(original.actors) ? original.actors : [];
  const patch =
    faultKind === 'auth_required_held'
      ? {
          status: 'held',
          model: 'agy-cli',
          holdReason: 'auth_required:agy',
          statusLine: '[turn_failed] auth_required:agy',
          updatedAt: now,
          runtimeState: { kind: 'held', reason: 'agy_cli_auth_required', pendingInboxCount: 1, updatedAt: now },
        }
      : {
          status: 'held',
          model: 'codex-cli',
          holdReason: 'cli_not_authorized:codex',
          statusLine: '[turn_failed] cli_not_authorized:codex',
          updatedAt: now,
          runtimeState: { kind: 'held', reason: 'cli_not_authorized:codex', pendingInboxCount: 1, updatedAt: now },
        };

  let patchedRoot = false;
  const nextActors = actorsRaw.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const actor = entry as Record<string, unknown>;
    const id = typeof actor.id === 'string' ? actor.id : '';
    if (actor.kind !== 'root' && id !== 'root' && id !== 'agent1') return actor;
    patchedRoot = true;
    return { ...actor, ...patch };
  });
  if (!patchedRoot) nextActors.unshift({ id: 'root', kind: 'root', name: 'Leaf Agent', ...patch });
  return { ...original, actors: nextActors };
}

export function buildFaultRuntimePoolsPayload(faultKind: FaultBootstrapKind) {
  return {
    ok: true as const,
    localNodeId: 'local',
    clientLocality: 'local' as const,
    slots:
      faultKind === 'auth_required_held'
        ? [
            {
              nodeId: 'local',
              slotId: 'agy-halted-1',
              cli: 'agy',
              status: 'halted_fatal',
              quarantineReason: 'HTTP 403 forbidden',
              reauthMode: 'manual_code',
              reauthSupported: false,
              reauthCommandHint: 'agy acp --login',
              clearAuthSupported: false,
            },
            {
              nodeId: 'local',
              slotId: 'agy-halted-2',
              cli: 'agy',
              status: 'halted_fatal',
              quarantineReason: 'account suspended',
              reauthMode: 'manual_code',
              reauthSupported: false,
              reauthCommandHint: 'agy acp --login',
              clearAuthSupported: false,
            },
          ]
        : [
            {
              nodeId: 'local',
              slotId: 'codex-unauth-1',
              cli: 'codex',
              status: 'unavailable',
              quarantineReason: 'cli_not_authorized',
              reauthMode: 'device_auth',
              reauthSupported: true,
              reauthCommandHint: 'codex login --device-auth',
              clearAuthSupported: false,
            },
          ],
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function installOnboardedSettingsRoute(page: any): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await page.route('**/api/settings', async (route: any) => {
    if (route.request().method().toUpperCase() !== 'GET') {
      await route.continue();
      return;
    }
    try {
      const upstream = await route.fetch();
      const parsed = JSON.parse(await upstream.text()) as Record<string, unknown>;
      const prev = parsed.settings && typeof parsed.settings === 'object' ? (parsed.settings as Record<string, unknown>) : {};
      await route.fulfill({
        status: upstream.status(),
        contentType: 'application/json',
        body: JSON.stringify({
          ...parsed,
          settings: {
            ...prev,
            onboardingCompleted: true,
            rootRuntime: prev.rootRuntime ?? 'api',
            'model.root': prev['model.root'] ?? 'gemini-2.5-pro',
          },
        }),
      });
    } catch {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, settings: { onboardingCompleted: true, rootRuntime: 'api', 'model.root': 'gemini-2.5-pro' } }),
      });
    }
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function installFaultBootstrapRoutes(page: any, kind: FaultBootstrapKind): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await page.route('**/api/bootstrap*', async (route: any) => {
    const upstream = await route.fetch();
    const body = JSON.parse(await upstream.text()) as Record<string, unknown>;
    await route.fulfill({
      status: upstream.status(),
      contentType: 'application/json',
      body: JSON.stringify(buildFaultBootstrapPayload(body, kind)),
    });
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await page.route('**/api/runtime-pools', async (route: any) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(buildFaultRuntimePoolsPayload(kind)),
    });
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function discoverVisibleButtons(page: any, containerSelector: string): Promise<DiscoveredButtonTarget[]> {
  return page.evaluate((selector: string): DiscoveredButtonTarget[] => {
    const container = document.querySelector(selector);
    if (!container) return [];
    const nodes = [...container.querySelectorAll('button, [role="button"]')];
    const results: DiscoveredButtonTarget[] = [];
    for (let domIndex = 0; domIndex < nodes.length; domIndex += 1) {
      const el = nodes[domIndex] as HTMLElement;
      if (('disabled' in el && Boolean((el as HTMLButtonElement).disabled)) || el.getAttribute('aria-disabled') === 'true') continue;
      const style = getComputedStyle(el);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        Number.parseFloat(style.opacity) === 0 ||
        el.closest('[hidden], [inert], [aria-hidden="true"]')
      ) {
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const dataAttr = [...el.attributes].find((a) => a.name.startsWith('data-')) ?? null;
      const ariaLabel = el.getAttribute('aria-label');
      const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      const tag = el.tagName.toLowerCase();
      const attrPart = dataAttr
        ? dataAttr.value
          ? `[${dataAttr.name}="${dataAttr.value}"]`
          : `[${dataAttr.name}]`
        : ariaLabel
          ? `[aria-label="${ariaLabel}"]`
          : '';
      const descriptor = `${tag}${attrPart}` || `${tag}:nth(${domIndex})`;
      results.push({ descriptor, label: text || ariaLabel || descriptor, dataAttrName: dataAttr?.name ?? null, ariaLabel, text, domIndex });
    }
    return results;
  }, containerSelector);
}

export async function assertEveryVisibleButtonResponds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any,
  containerSelector: string,
  opts: {
    timeoutMs?: number;
    pageErrors?: string[];
    expectedMinButtons?: number;
    afterEachClick?: (info: { target: DiscoveredButtonTarget; result: ButtonClickCheckResult; remaining: number }) => Promise<void>;
    restoreBeforeNext?: (info: { startUrl: string; containerSelector: string; nextTarget: DiscoveredButtonTarget }) => Promise<void>;
  } = {},
): Promise<ContainerDeadClickReport> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_ECHO_TIMEOUT_MS;
  const startUrl = page.url();
  const failures: string[] = [];
  const results: ButtonClickCheckResult[] = [];
  const expectedMin = opts.expectedMinButtons ?? 1;
  const ownedPageErrors: string[] = [];
  const pageErrorSource = opts.pageErrors ?? ownedPageErrors;
  const onPageError = opts.pageErrors ? null : (err: Error) => ownedPageErrors.push(err.stack || err.message || String(err));
  if (onPageError) page.on('pageerror', onPageError);

  try {
    const targets = await discoverVisibleButtons(page, containerSelector);
    if (targets.length < expectedMin) {
      failures.push(`Container ${containerSelector} exposed ${targets.length} visible non-disabled button(s), expected >= ${expectedMin}`);
      return { containerSelector, ok: false, buttonsChecked: 0, results, failures };
    }

    for (let idx = 0; idx < targets.length; idx += 1) {
      const target = targets[idx]!;
      if (idx > 0) {
        if (opts.restoreBeforeNext) {
          await opts.restoreBeforeNext({ startUrl, containerSelector, nextTarget: target });
        } else {
          if ((await page.locator('dialog[open]').count().catch(() => 0)) > 0) {
            await page.keyboard.press('Escape').catch(() => {});
            await page.waitForTimeout(80);
          }
          if (page.url() !== startUrl) await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 8_000 });
          await page.locator(containerSelector).first().waitFor({ state: 'visible', timeout: 3_000 }).catch(() => {});
        }
      }

      const prep = await page.evaluate(
        ({ selector, t }: { selector: string; t: DiscoveredButtonTarget }): { found: boolean; liveIndex: number; geometry: ButtonGeometryCheck } => {
          const describeEl = (el: Element): string => {
            const tag = el.tagName.toLowerCase();
            const d = [...el.attributes]
              .filter((a) => a.name.startsWith('data-'))
              .slice(0, 2)
              .map((a) => (a.value ? `[${a.name}="${a.value}"]` : `[${a.name}]`))
              .join('');
            return `${tag}${el.id ? `#${el.id}` : ''}${d}` || tag;
          };
          const container = document.querySelector(selector);
          const emptyRect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
          if (!container) {
            return { found: false, liveIndex: -1, geometry: { ok: false, reason: 'container_missing', rect: emptyRect, center: { x: 0, y: 0 } } };
          }
          const nodes = [...container.querySelectorAll('button, [role="button"]')] as HTMLElement[];
          let liveIndex = t.dataAttrName ? nodes.findIndex((n) => n.hasAttribute(t.dataAttrName!)) : -1;
          if (liveIndex < 0 && t.ariaLabel) liveIndex = nodes.findIndex((n) => n.getAttribute('aria-label') === t.ariaLabel);
          if (liveIndex < 0 && t.text) liveIndex = nodes.findIndex((n) => (n.textContent ?? '').replace(/\s+/g, ' ').trim() === t.text);
          if (liveIndex < 0 && t.domIndex < nodes.length) liveIndex = t.domIndex;
          const el = liveIndex >= 0 ? nodes[liveIndex]! : null;
          if (!el) {
            return { found: false, liveIndex: -1, geometry: { ok: false, reason: 'button_missing', rect: emptyRect, center: { x: 0, y: 0 } } };
          }

          const r = el.getBoundingClientRect();
          const rect = { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height) };
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const center = { x: Math.round(cx), y: Math.round(cy) };
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          if (r.width < 12 || r.height < 12) return { found: true, liveIndex, geometry: { ok: false, reason: `too_small(${rect.width}x${rect.height})`, rect, center } };
          if (r.left < -1 || r.right > vw + 1 || r.top < -1 || r.bottom > vh + 1) {
            return { found: true, liveIndex, geometry: { ok: false, reason: `viewport_clipped(l=${rect.left},r=${rect.right},t=${rect.top},b=${rect.bottom},vp=${vw}x${vh})`, rect, center } };
          }
          for (let anc = el.parentElement; anc && anc !== document.documentElement; anc = anc.parentElement) {
            const cs = getComputedStyle(anc);
            if (cs.overflowX === 'hidden' || cs.overflowX === 'clip' || cs.overflowY === 'hidden' || cs.overflowY === 'clip') {
              const ar = anc.getBoundingClientRect();
              if (ar.width > 0 && ar.height > 0 && (r.left < ar.left - 1 || r.right > ar.right + 1 || r.top < ar.top - 1 || r.bottom > ar.bottom + 1)) {
                return { found: true, liveIndex, geometry: { ok: false, reason: `ancestor_clipped_by(${describeEl(anc)})`, rect, center } };
              }
            }
          }
          const hit = document.elementFromPoint(cx, cy);
          const hitDescriptor = hit ? describeEl(hit) : null;
          if (!hit || (hit !== el && !el.contains(hit))) {
            return { found: true, liveIndex, geometry: { ok: false, reason: `occluded_by(${hitDescriptor ?? 'null'})`, rect, center, hitDescriptor } };
          }
          return { found: true, liveIndex, geometry: { ok: true, rect, center, hitDescriptor } };
        },
        { selector: containerSelector, t: target },
      );

      if (!prep.found || !prep.geometry.ok) {
        const reason = `Button ${target.descriptor} ("${target.label}") geometry failed: ${prep.geometry.reason ?? 'unknown'}`;
        failures.push(reason);
        results.push({ descriptor: target.descriptor, label: target.label, geometry: prep.geometry, ok: false, elapsedMs: 0, echoes: [], pageErrors: [], failureReason: reason });
        continue;
      }

      const urlBefore = page.url();
      const pageErrorsBefore = pageErrorSource.length;
      const observedRequests: string[] = [];
      const onRequest = (req: { method: () => string; url: () => string }) => {
        if (!isIgnoredBackgroundRequest(req.url())) observedRequests.push(`${req.method()} ${safePathname(req.url())}`);
      };
      page.on('request', onRequest);

      await page.evaluate(
        ({ selector, liveIndex }: { selector: string; liveIndex: number }) => {
          const container = document.querySelector(selector) as HTMLElement | null;
          const nodes = container ? ([...container.querySelectorAll('button, [role="button"]')] as HTMLElement[]) : [];
          const btn = nodes[liveIndex] ?? null;
          const toastHost = document.querySelector('[data-toast-host]');
          const ta = document.querySelector('[data-chat-pane] textarea') as HTMLTextAreaElement | null;
          (window as unknown as Record<string, unknown>).__probeLBaseline = {
            container,
            btn,
            dialogs: [...document.querySelectorAll('dialog[open], [role="dialog"]')].map((d) => ({
              node: d,
              role: d.getAttribute('data-dialog-kind') || d.getAttribute('role') || d.tagName.toLowerCase(),
              text: (d.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
            })),
            alerts: [...document.querySelectorAll('[role="alert"]')].map((a) => ({
              node: a,
              attempt: a.getAttribute('data-error-attempt') ?? '',
              text: (a.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
            })),
            toast: {
              count: toastHost ? toastHost.children.length : 0,
              text: toastHost ? (toastHost.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 160) : '',
            },
            view: {
              href: location.pathname + location.search + location.hash,
              hasSettings: Boolean(document.querySelector('[data-settings-page]')),
              hasIssueDetail: Boolean(document.querySelector('[data-issue-detail-pane]')),
            },
            input: ta ? ta.value : null,
            btnState: btn
              ? {
                  disabled: 'disabled' in btn ? Boolean((btn as HTMLButtonElement).disabled) : false,
                  ariaDisabled: btn.getAttribute('aria-disabled') ?? '',
                  ariaBusy: btn.getAttribute('aria-busy') ?? '',
                  ariaPressed: btn.getAttribute('aria-pressed') ?? '',
                  ariaExpanded: btn.getAttribute('aria-expanded') ?? '',
                  text: (btn.textContent ?? '').replace(/\s+/g, ' ').trim(),
                }
              : null,
            containerState: container ? { childCount: container.children.length, text: (container.textContent ?? '').replace(/\s+/g, ' ').trim() } : null,
          };
        },
        { selector: containerSelector, liveIndex: prep.liveIndex },
      );

      const clickStartedAt = Date.now();
      const echoes: Array<{ kind: ButtonEchoKind; detail: string }> = [];
      try {
        await page.locator(containerSelector).first().locator('button, [role="button"]').nth(prep.liveIndex).click({ timeout: 2_000 });
        const deadline = clickStartedAt + timeoutMs;
        while (Date.now() <= deadline) {
          if (observedRequests.length > 0 && !echoes.some((e) => e.kind === 'network_request')) {
            echoes.push({ kind: 'network_request', detail: observedRequests[0]! });
          }
          const currentUrl = page.url();
          if (currentUrl !== urlBefore && !echoes.some((e) => e.kind === 'route_change')) {
            echoes.push({ kind: 'route_change', detail: `${safePathname(urlBefore)} -> ${safePathname(currentUrl)}` });
          }
          const domEchoes = await page.evaluate((): Array<{ kind: ButtonEchoKind; detail: string }> => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const b = (window as unknown as Record<string, any>).__probeLBaseline;
            if (!b) return [];
            const found: Array<{ kind: ButtonEchoKind; detail: string }> = [];
            const curHref = location.pathname + location.search + location.hash;
            const hasSettings = Boolean(document.querySelector('[data-settings-page]'));
            const hasIssueDetail = Boolean(document.querySelector('[data-issue-detail-pane]'));
            if (curHref !== b.view.href) found.push({ kind: 'route_change', detail: `${b.view.href} -> ${curHref}` });
            else if (hasSettings !== b.view.hasSettings || hasIssueDetail !== b.view.hasIssueDetail) {
              found.push({ kind: 'route_change', detail: `view_marker_changed(settings=${hasSettings},issue=${hasIssueDetail})` });
            }

            const curDialogs = [...document.querySelectorAll('dialog[open], [role="dialog"]')].map((d) => ({
              node: d,
              role: d.getAttribute('data-dialog-kind') || d.getAttribute('role') || d.tagName.toLowerCase(),
              text: (d.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
            }));
            if (curDialogs.length !== b.dialogs.length || curDialogs.some((d, i) => d.node !== b.dialogs[i]?.node || d.text !== b.dialogs[i]?.text)) {
              found.push({
                kind: 'dialog_toast_alert',
                detail: curDialogs.length > b.dialogs.length ? `dialog_opened(${curDialogs[curDialogs.length - 1]?.role ?? 'dialog'})` : curDialogs.length < b.dialogs.length ? 'dialog_closed' : 'dialog_updated',
              });
            }
            const toastHost = document.querySelector('[data-toast-host]');
            const curToastCount = toastHost ? toastHost.children.length : 0;
            const curToastText = toastHost ? (toastHost.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 160) : '';
            if (curToastCount !== b.toast.count || curToastText !== b.toast.text) {
              found.push({ kind: 'dialog_toast_alert', detail: `toast_changed(count=${curToastCount})` });
            }
            const curAlerts = [...document.querySelectorAll('[role="alert"]')].map((a) => ({
              node: a,
              attempt: a.getAttribute('data-error-attempt') ?? '',
              text: (a.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
            }));
            if (curAlerts.length !== b.alerts.length || curAlerts.some((a, i) => a.node !== b.alerts[i]?.node || a.attempt !== b.alerts[i]?.attempt || a.text !== b.alerts[i]?.text)) {
              found.push({ kind: 'dialog_toast_alert', detail: `alert_changed(count=${curAlerts.length})` });
            }

            const btn = b.btn as HTMLElement | null;
            if (btn && b.btnState) {
              if (!btn.isConnected) found.push({ kind: 'dom_state_change', detail: 'button_disconnected' });
              else if (
                ('disabled' in btn ? Boolean((btn as HTMLButtonElement).disabled) : false) !== b.btnState.disabled ||
                (btn.getAttribute('aria-disabled') ?? '') !== b.btnState.ariaDisabled ||
                (btn.getAttribute('aria-busy') ?? '') !== b.btnState.ariaBusy ||
                (btn.getAttribute('aria-pressed') ?? '') !== b.btnState.ariaPressed ||
                (btn.getAttribute('aria-expanded') ?? '') !== b.btnState.ariaExpanded ||
                (btn.textContent ?? '').replace(/\s+/g, ' ').trim() !== b.btnState.text
              ) {
                found.push({ kind: 'dom_state_change', detail: 'button_state_updated' });
              }
            }
            const container = b.container as HTMLElement | null;
            if (container && b.containerState) {
              if (!container.isConnected) found.push({ kind: 'dom_state_change', detail: 'container_disconnected' });
              else if (container.children.length !== b.containerState.childCount || (container.textContent ?? '').replace(/\s+/g, ' ').trim() !== b.containerState.text) {
                found.push({ kind: 'dom_state_change', detail: 'container_dom_updated' });
              }
            }
            const ta = document.querySelector('[data-chat-pane] textarea') as HTMLTextAreaElement | null;
            if ((ta ? ta.value : null) !== b.input) found.push({ kind: 'dom_state_change', detail: 'input_value_changed' });
            return found;
          });

          for (const e of domEchoes) {
            if (!echoes.some((prev) => prev.kind === e.kind && prev.detail === e.detail)) echoes.push(e);
          }
          if (echoes.length > 0) break;
          await page.waitForTimeout(25);
        }
      } finally {
        page.off('request', onRequest);
        await page.evaluate(() => delete (window as unknown as Record<string, unknown>).__probeLBaseline).catch(() => {});
      }

      const elapsedMs = Date.now() - clickStartedAt;
      const newPageErrors = pageErrorSource.slice(pageErrorsBefore);
      const responded = echoes.length > 0 && elapsedMs <= timeoutMs + 150;
      const ok = responded && newPageErrors.length === 0;
      let failureReason: string | undefined;
      if (newPageErrors.length > 0) {
        failureReason = `Button ${target.descriptor} ("${target.label}") threw pageerror: ${newPageErrors[0]}`;
        failures.push(failureReason);
      } else if (!responded) {
        failureReason = `dead_click: Button ${target.descriptor} ("${target.label}") inside ${containerSelector} produced 0 observable echoes within ${timeoutMs}ms`;
        failures.push(failureReason);
      }
      const clickResult: ButtonClickCheckResult = {
        descriptor: target.descriptor,
        label: target.label,
        geometry: prep.geometry,
        ok,
        elapsedMs,
        echoes,
        pageErrors: newPageErrors,
        ...(failureReason ? { failureReason } : {}),
      };
      results.push(clickResult);
      if (opts.afterEachClick) await opts.afterEachClick({ target, result: clickResult, remaining: targets.length - idx - 1 });
    }

    return { containerSelector, ok: failures.length === 0, buttonsChecked: results.length, results, failures };
  } finally {
    if (onPageError) page.off('pageerror', onPageError);
  }
}

export async function verifyDeadClickSelfCheck(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any,
  opts: { timeoutMs?: number } = {},
): Promise<{ ok: boolean; durationMs: number; detectedFailure: string | null; report: ContainerDeadClickReport }> {
  const t0 = Date.now();
  const selfCheckSelector = '[data-probe-l-deadclick-selfcheck]';
  await page.evaluate(() => {
    document.querySelector('[data-probe-l-deadclick-selfcheck]')?.remove();
    const host = document.createElement('div');
    host.setAttribute('data-probe-l-deadclick-selfcheck', 'true');
    host.style.cssText = 'position:fixed;bottom:24px;right:24px;z-index:99999;padding:8px 12px;border-radius:8px;background:#ffffff;border:1px solid #d4d4d8;';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-probe-l-dead-btn', 'true');
    btn.textContent = '空响应死按钮';
    btn.style.cssText = 'padding:6px 12px;font-size:13px;cursor:pointer;';
    btn.addEventListener('click', () => {});
    host.appendChild(btn);
    document.body.appendChild(host);
  });
  try {
    const report = await assertEveryVisibleButtonResponds(page, selfCheckSelector, {
      timeoutMs: opts.timeoutMs ?? DEFAULT_ECHO_TIMEOUT_MS,
      expectedMinButtons: 1,
    });
    const deadHit = report.failures.find((f) => f.includes('dead_click') && f.includes('data-probe-l-dead-btn')) ?? null;
    return { ok: !report.ok && Boolean(deadHit), durationMs: Date.now() - t0, detectedFailure: deadHit, report };
  } finally {
    await page.evaluate(() => document.querySelector('[data-probe-l-deadclick-selfcheck]')?.remove()).catch(() => {});
  }
}

async function runFaultScenario(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  context: any,
  id: string,
  name: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn: (page: any, pageErrors: string[], failures: string[]) => Promise<{ results: ButtonClickCheckResult[]; details?: Record<string, unknown> }>,
): Promise<FaultScenarioReport> {
  const t0 = Date.now();
  const failures: string[] = [];
  const pageErrors: string[] = [];
  const page = await context.newPage();
  page.on('pageerror', (err: Error) => pageErrors.push(err.stack || err.message || String(err)));
  try {
    const { results, details } = await fn(page, pageErrors, failures);
    if (pageErrors.length > 0) failures.push(`${id} pageerror (${pageErrors.length}): ${pageErrors[0]}`);
    return { id, name, ok: failures.length === 0, durationMs: Date.now() - t0, buttonsChecked: results.length, buttonResults: results, failures, ...(details ? { details } : {}) };
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
    return { id, name, ok: false, durationMs: Date.now() - t0, buttonsChecked: 0, buttonResults: [], failures };
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
    await page.close().catch(() => {});
  }
}

export async function runProbeL(ctx: ProbeContext): Promise<ProbeResult> {
  assertNotProdResource(ctx);
  const t0 = Date.now();
  const failures: string[] = [];
  const screenshots: string[] = [];
  const scenarios: FaultScenarioReport[] = [];

  const context = await ctx.browser.newContext({ viewport: { width: 1440, height: 900 } });
  await installWorkbenchInitScript(context);

  try {
    scenarios.push(
      await runFaultScenario(context, 'L1', 'root auth_required held + all halted_fatal slots', async (page, pageErrors, f) => {
        await installOnboardedSettingsRoute(page);
        await installFaultBootstrapRoutes(page, 'auth_required_held');
        await page.goto(ctx.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10_000 });
        await page.locator('[data-chat-runtime-status="held"]').waitFor({ state: 'visible', timeout: 8_000 });
        await waitForPageQuiet(page);
        await maybeShot(page, ctx.outDir, 'probe-l-fault1-auth-held.png', screenshots);

        let haltedDialogVerified = false;
        const dialogResults: ButtonClickCheckResult[] = [];
        const report = await assertEveryVisibleButtonResponds(page, '[data-chat-runtime-status="held"]', {
          pageErrors,
          expectedMinButtons: 2,
          afterEachClick: async ({ target }) => {
            if (target.dataAttrName !== 'data-chat-inline-reauth') return;
            const fallback = page.locator('[data-reauth-terminal-fallback][data-reauth-halted="true"]');
            try {
              await fallback.waitFor({ state: 'visible', timeout: 2_500 });
              const text = (await fallback.textContent()) ?? '';
              if (!text.includes('agy-halted-1') || !text.includes('agy acp --login')) {
                f.push(`Fault 1 reauth dialog missing halted_fatal details: "${text.trim()}"`);
              } else {
                haltedDialogVerified = true;
              }
              const fbCheck = await assertEveryVisibleButtonResponds(page, '[data-reauth-terminal-fallback]', { pageErrors, expectedMinButtons: 1 });
              const ftCheck = await assertEveryVisibleButtonResponds(page, 'dialog[open] footer', { pageErrors, expectedMinButtons: 1 });
              dialogResults.push(...fbCheck.results, ...ftCheck.results);
              f.push(...fbCheck.failures, ...ftCheck.failures);
            } catch (err) {
              f.push(`Fault 1 halted_fatal dialog fallback missing: ${err instanceof Error ? err.message : String(err)}`);
            } finally {
              if ((await page.locator('dialog[open]').count().catch(() => 0)) > 0) {
                await page.keyboard.press('Escape').catch(() => {});
                await page.locator('dialog[open]').waitFor({ state: 'detached', timeout: 1_500 }).catch(() => {});
              }
            }
          },
        });
        f.push(...report.failures);
        if (!haltedDialogVerified) f.push('Fault 1 did not verify halted_fatal terminal fallback inside RuntimeReauthDialog');
        return { results: [...report.results, ...dialogResults], details: { haltedDialogVerified } };
      }),
    );

    scenarios.push(
      await runFaultScenario(context, 'L2', 'cli_not_authorized slot/actor state', async (page, pageErrors, f) => {
        await installOnboardedSettingsRoute(page);
        await installFaultBootstrapRoutes(page, 'cli_not_authorized');
        await page.goto(ctx.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10_000 });
        const strip = page.locator('[data-chat-runtime-status="held"]');
        await strip.waitFor({ state: 'visible', timeout: 8_000 });
        await waitForPageQuiet(page);
        const stripText = ((await strip.textContent()) ?? '').trim();
        if (!stripText.includes('未授权使用') || !stripText.includes('Codex')) {
          f.push(`Fault 2 expected cli_not_authorized Codex banner, got "${stripText}"`);
        }
        const report = await assertEveryVisibleButtonResponds(page, '[data-chat-runtime-status="held"]', { pageErrors, expectedMinButtons: 1 });
        f.push(...report.failures);
        if (!safePathname(page.url()).startsWith('/settings')) {
          f.push(`Fault 2 expected clicking "前往设置" to navigate to /settings, got ${safePathname(page.url())}`);
        }
        return { results: report.results, details: { stripText, navigatedTo: safePathname(page.url()) } };
      }),
    );

    scenarios.push(
      await runFaultScenario(context, 'L3', 'Backend API HTTP 500 failure & retry/dismiss bar', async (page, pageErrors, f) => {
        let sayRequests = 0;
        await installOnboardedSettingsRoute(page);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await page.route('**/api/say', async (route: any) => {
          sayRequests += 1;
          await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'Probe L injected HTTP 500 failure' }) });
        });
        await page.goto(ctx.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10_000 });
        const textarea = page.locator('[data-chat-pane] textarea').first();
        await textarea.waitFor({ state: 'visible', timeout: 8_000 });
        await waitForPageQuiet(page);
        await textarea.fill('probe-l api 500 fault verification');
        await page.locator('[data-chat-send]').first().click();
        await page.locator('[data-composer-error]').first().waitFor({ state: 'visible', timeout: 6_000 });

        const report = await assertEveryVisibleButtonResponds(page, '[data-composer-error]', {
          pageErrors,
          expectedMinButtons: 2,
          restoreBeforeNext: async () => {
            await page.locator('[data-composer-error]').first().waitFor({ state: 'visible', timeout: 2_000 });
          },
        });
        f.push(...report.failures);
        if (sayRequests < 2) f.push(`Fault 3 expected >= 2 POST /api/say calls, got ${sayRequests}`);
        return { results: report.results, details: { sayRequests } };
      }),
    );

    scenarios.push(
      await runFaultScenario(context, 'L4', 'Slow network latency & slow-send retry/cancel bar', async (page, pageErrors, f) => {
        let sayRequests = 0;
        const releaseHeldRoutes: Array<() => void> = [];
        await page.addInitScript(() => {
          const origSetTimeout = window.setTimeout.bind(window);
          window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) =>
            origSetTimeout(handler, timeout === 10_000 ? 120 : timeout, ...args)) as typeof window.setTimeout;
        });
        try {
          await installOnboardedSettingsRoute(page);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          await page.route('**/api/say', async (route: any) => {
            sayRequests += 1;
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 15_000);
              releaseHeldRoutes.push(() => {
                clearTimeout(timer);
                resolve();
              });
            });
            await route.abort('aborted').catch(() => {});
          });

          await page.goto(ctx.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10_000 });
          const textarea = page.locator('[data-chat-pane] textarea').first();
          await textarea.waitFor({ state: 'visible', timeout: 8_000 });
          await waitForPageQuiet(page);
          const draftMsg = 'probe-l slow network verification';
          await textarea.fill(draftMsg);
          await page.locator('[data-chat-send]').first().click();
          await page.locator('[data-chat-slow-send]').first().waitFor({ state: 'visible', timeout: 4_000 });

          const report = await assertEveryVisibleButtonResponds(page, '[data-chat-slow-send]', {
            pageErrors,
            expectedMinButtons: 2,
            restoreBeforeNext: async () => {
              await page.locator('[data-chat-slow-send]').first().waitFor({ state: 'visible', timeout: 2_000 });
            },
          });
          f.push(...report.failures);
          if (sayRequests < 2) f.push(`Fault 4 expected >= 2 slow POST /api/say calls, got ${sayRequests}`);
          const restoredDraft = await textarea.inputValue();
          if (restoredDraft !== draftMsg) f.push(`Fault 4 expected cancel to restore draft "${draftMsg}", got "${restoredDraft}"`);
          return { results: report.results, details: { sayRequests, restoredDraft } };
        } finally {
          while (releaseHeldRoutes.length > 0) releaseHeldRoutes.pop()?.();
        }
      }),
    );

    for (const s of scenarios) {
      if (!s.ok) failures.push(...s.failures.map((f) => `[${s.id}] ${f}`));
    }

    const selfCheckPage = await context.newPage();
    let selfCheckResult = { ok: false, durationMs: 0, detectedFailure: null as string | null };
    try {
      await installOnboardedSettingsRoute(selfCheckPage);
      await selfCheckPage.goto(ctx.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10_000 });
      await selfCheckPage.locator('[data-inbox-rail]').waitFor({ state: 'visible', timeout: 8_000 });
      await waitForPageQuiet(selfCheckPage);

      const check = await verifyDeadClickSelfCheck(selfCheckPage, { timeoutMs: DEFAULT_ECHO_TIMEOUT_MS });
      selfCheckResult = { ok: check.ok, durationMs: check.durationMs, detectedFailure: check.detectedFailure };
      if (!check.ok) {
        failures.push(`[self-check] Dead-click detector failed to reject injected empty-onClick button`);
      }

      if (ctx.injectFault === 'dead-click') {
        await selfCheckPage.evaluate(() => {
          const host = document.createElement('div');
          host.setAttribute('data-probe-l-injected-fault', 'true');
          host.style.cssText = 'position:fixed;bottom:24px;right:24px;z-index:99999;padding:8px 12px;background:#ffffff;border:1px solid #d4d4d8;';
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.setAttribute('data-probe-l-injected-dead-btn', 'true');
          btn.textContent = '注入死按钮';
          btn.style.cssText = 'padding:6px 12px;font-size:13px;';
          btn.addEventListener('click', () => {});
          host.appendChild(btn);
          document.body.appendChild(host);
        });
        const injected = await assertEveryVisibleButtonResponds(selfCheckPage, '[data-probe-l-injected-fault]', { expectedMinButtons: 1 });
        failures.push(...injected.failures.map((f) => `[inject-fault:dead-click] ${f}`));
      }
    } finally {
      await selfCheckPage.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
      await selfCheckPage.close().catch(() => {});
    }

    const totalButtonsChecked = scenarios.reduce((sum, s) => sum + s.buttonsChecked, 0);
    const ok = failures.length === 0;
    return {
      id: 'L',
      name: PROBE_NAME,
      ok,
      durationMs: Date.now() - t0,
      summary: ok
        ? `4 fault states passed (${totalButtonsChecked} visible buttons responded <=${DEFAULT_ECHO_TIMEOUT_MS}ms, 0 pageerrors) + dead-click self-check red-verified`
        : failures[0]!,
      diagnostics: { mode: ctx.mode, echoTimeoutMs: DEFAULT_ECHO_TIMEOUT_MS, totalButtonsChecked, scenarios, deadClickSelfCheck: selfCheckResult },
      failures,
      ...(screenshots.length > 0 ? { screenshots } : {}),
    };
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
    return { id: 'L', name: PROBE_NAME, ok: false, durationMs: Date.now() - t0, summary: failures[0]!, diagnostics: { mode: ctx.mode, scenarios }, failures };
  } finally {
    await context.close().catch(() => {});
  }
}
