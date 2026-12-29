// Probe G: Full-Stack Headless Chromium E2E Verification of:
//  (G1) SSE Disconnect/Reconnect Incremental Catch-Up & 410 reset_required Self-Heal Contract
//  (G2) Deliverable HTML /api/deliverables/... CSP Sandbox Isolation & Page Rendering Contract
//  (G3) /api/diagnostics Full-Stack selfAudit Schema & Deep Secret Redaction Contract

import fs from 'node:fs';
import path from 'node:path';
import { findSecretLeakageInText } from '../apps/console/e2e/inspect/probe-f-live-reactivity.ts';
import type { ProbeContext, ProbeId, ProbeResult } from '../apps/console/e2e/inspect/types.ts';
import { KernelClient } from '../packages/kernel/src/index.ts';

export type ExtendedProbeId = ProbeId;

export type ExtendedProbeResult = ProbeResult;

export type ProbeGContext = ProbeContext;

const PROBE_G_NAME = 'probe_g_sse_deliverable_and_diagnostics';
const DELIVERABLE_FILENAME = 'probe-g-csp-sandbox.html';
const DELIVERABLE_CANONICAL_PATH = `~/LeafAgent/deliver/${DELIVERABLE_FILENAME}`;
const REQUIRED_CONSERVATION_LAWS = [
  'telemetry_conservation',
  'ownership_reachability',
  'restart_failure_storm',
  'local_quota_imbalance',
] as const;

interface ParsedSseEvent {
  event: string;
  id?: string;
  data: string;
}

function buildProbeGDeliverableHtml(marker: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Probe G CSP Sandbox Deliverable</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 20px; color: #1f2937; background: #ffffff; }
    .card { border: 1px solid #d1d5db; border-radius: 8px; padding: 14px; margin-top: 12px; }
    .mono { font-family: ui-monospace, monospace; font-size: 12px; }
  </style>
</head>
<body>
  <main data-probe-g-marker="${marker}">
    <h1 id="probe-g-title">Probe G Deliverable Sandbox (${marker})</h1>
    <p id="inline-script-status" class="mono">pending</p>
    <p id="origin-status" class="mono">unknown</p>
    <section class="card">
      <button id="probe-g-decide" type="button">Approve Decision G</button>
      <p id="decision-status" class="mono">undecided</p>
    </section>
    <section class="card">
      <button id="btn-probe-g-csp" type="button">Probe CSP Connect Isolation</button>
      <p id="csp-probe-result" class="mono">csp-idle</p>
    </section>
  </main>
  <script>
    (function () {
      var inlineEl = document.getElementById('inline-script-status');
      var originEl = document.getElementById('origin-status');
      var decisionEl = document.getElementById('decision-status');
      var cspEl = document.getElementById('csp-probe-result');

      inlineEl.textContent = 'inline-script-ready';
      originEl.textContent = String(window.origin);

      document.getElementById('probe-g-decide').addEventListener('click', function () {
        decisionEl.textContent = 'approved:${marker}';
      });

      document.getElementById('btn-probe-g-csp').addEventListener('click', function () {
        var targetUrl = new URL('/healthz', document.baseURI).href;
        var violationSeen = null;
        var violationPromise = new Promise(function (resolve) {
          var settled = false;
          var done = function (val) {
            if (settled) return;
            settled = true;
            document.removeEventListener('securitypolicyviolation', onViolation);
            clearTimeout(timer);
            resolve(val);
          };
          var onViolation = function (ev) {
            violationSeen = {
              effectiveDirective: ev.effectiveDirective || '',
              violatedDirective: ev.violatedDirective || '',
              blockedURI: ev.blockedURI || '',
            };
            done(violationSeen);
          };
          var timer = setTimeout(function () { done(violationSeen); }, 1500);
          document.addEventListener('securitypolicyviolation', onViolation);
        });
        fetch(targetUrl)
          .then(function (res) {
            cspEl.textContent = JSON.stringify({
              targetUrl: targetUrl,
              fetchRejected: false,
              httpStatus: res.status,
              cspViolation: Boolean(violationSeen),
              violation: violationSeen,
            });
          })
          .catch(function (err) {
            violationPromise.then(function (v) {
              cspEl.textContent = JSON.stringify({
                targetUrl: targetUrl,
                fetchRejected: true,
                errorName: (err && err.name) || 'Error',
                cspViolation: Boolean(v),
                directive: (v && (v.effectiveDirective || v.violatedDirective)) || '',
                violatedDirective: (v && v.violatedDirective) || '',
                blockedURI: (v && v.blockedURI) || '',
              });
            });
          });
      });
    })();
  </script>
</body>
</html>
`;
}

async function readSseUntil(opts: {
  url: string;
  headers: Record<string, string>;
  timeoutMs?: number;
  stopWhen: (state: { connectedSeq: number | null; events: ParsedSseEvent[]; rawText: string }) => boolean;
}): Promise<{ status: number; contentType: string; connectedSeq: number | null; events: ParsedSseEvent[]; rawText: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 6_000);
  let status = 0;
  let contentType = '';
  let rawText = '';
  let connectedSeq: number | null = null;
  const events: ParsedSseEvent[] = [];
  let pendingBuf = '';

  const processBlock = (block: string): void => {
    const lines = block.split(/\r?\n/);
    let eventName = 'message';
    let id: string | undefined;
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith(':')) {
        const connMatch = /^:\s*connected\s+seq=(\d+)/.exec(line);
        if (connMatch) connectedSeq = Number.parseInt(connMatch[1]!, 10);
        continue;
      }
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length > 0) {
      events.push({ event: eventName, ...(id !== undefined ? { id } : {}), data: dataLines.join('\n') });
    }
  };

  let res: Response | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    res = await fetch(opts.url, {
      headers: { Accept: 'text/event-stream', ...opts.headers },
      signal: controller.signal,
    });
    status = res.status;
    contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (!res.ok || !res.body) {
      return { status, contentType, connectedSeq, events, rawText };
    }
    reader = res.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      rawText += chunk;
      pendingBuf += chunk;
      let sepIdx = pendingBuf.indexOf('\n\n');
      while (sepIdx !== -1) {
        const block = pendingBuf.slice(0, sepIdx);
        pendingBuf = pendingBuf.slice(sepIdx + 2);
        if (block.trim().length > 0) processBlock(block);
        sepIdx = pendingBuf.indexOf('\n\n');
      }
      if (opts.stopWhen({ connectedSeq, events, rawText })) {
        break;
      }
    }
  } catch (err) {
    if (!(err instanceof Error && err.name === 'AbortError')) {
      throw err;
    }
  } finally {
    clearTimeout(timeout);
    controller.abort();
    if (reader) {
      await reader.cancel().catch(() => {});
    } else if (res?.body) {
      await res.body.cancel().catch(() => {});
    }
  }
  return { status, contentType, connectedSeq, events, rawText };
}

function assertMonotonicSeqs(seqs: readonly number[], minExclusive: number, label: string, failures: string[]): boolean {
  if (seqs.length === 0) {
    failures.push(`${label}: expected >= 1 incremental sync action after seq=${minExclusive}, got 0`);
    return false;
  }
  let prev = minExclusive;
  for (const s of seqs) {
    if (!Number.isFinite(s) || s <= prev) {
      failures.push(`${label}: non-monotonic seq detected (${s} <= ${prev}; full=${JSON.stringify(seqs)})`);
      return false;
    }
    prev = s;
  }
  return true;
}

function validateSelfAuditSchema(
  selfAudit: Record<string, unknown>,
  sourceLabel: string,
  failures: string[],
): { lawsFound: string[]; evalLatencyMs: number | null; dbHealthOk: boolean } {
  const invariants = selfAudit.invariants as { checks?: Array<{ law?: unknown; status?: unknown }> } | undefined;
  const checks = Array.isArray(invariants?.checks) ? invariants.checks : [];
  const lawsFound = checks.map((c) => String(c?.law ?? '')).filter(Boolean);
  for (const law of REQUIRED_CONSERVATION_LAWS) {
    if (!lawsFound.includes(law)) {
      failures.push(`${sourceLabel}: selfAudit.invariants.checks missing conservation law "${law}" (found: ${lawsFound.join(', ')})`);
    }
  }

  const dbHealth = selfAudit.dbHealth as Record<string, unknown> | undefined;
  const dbHealthOk = Boolean(
    dbHealth &&
      typeof dbHealth === 'object' &&
      typeof dbHealth.oversizedMetaRowsGt32k === 'number' &&
      typeof dbHealth.activeViewsGt100k === 'number' &&
      (dbHealth.walBytes === null || typeof dbHealth.walBytes === 'number'),
  );
  if (!dbHealthOk) {
    failures.push(`${sourceLabel}: selfAudit.dbHealth missing required numeric fields`);
  }

  const evalLatencyMs = typeof selfAudit.evalLatencyMs === 'number' && Number.isFinite(selfAudit.evalLatencyMs)
    ? selfAudit.evalLatencyMs
    : null;
  if (evalLatencyMs === null || evalLatencyMs < 0) {
    failures.push(`${sourceLabel}: selfAudit.evalLatencyMs expected number >= 0, got ${String(selfAudit.evalLatencyMs)}`);
  }

  return { lawsFound, evalLatencyMs, dbHealthOk };
}

/**
 * Probe G: Full-stack verification of:
 *  - (G1) SSE disconnect/reconnect incremental catch-up (HTTP + SSE + Chromium EventSource) & 410 reset_required self-heal
 *  - (G2) Deliverable HTML /api/deliverables/... CSP sandbox isolation, Chromium render, page state & issue reply contract
 *  - (G3) /api/diagnostics + Kernel system.diagnostics selfAudit 4-law schema & deep secret redaction
 */
export async function runProbeG(ctx: ProbeGContext): Promise<ExtendedProbeResult> {
  const t0 = Date.now();
  const failures: string[] = [];
  const screenshots: string[] = [];
  const diagnostics: Record<string, unknown> = { mode: ctx.mode };
  const baseHeaders: Record<string, string> = ctx.authHeaders ? { ...ctx.authHeaders } : {};
  const stamp = Date.now();
  const marker = `PROBE_G_${stamp}`;

  const hasAuthHeaders = Object.keys(baseHeaders).length > 0;
  const context = ctx.browser
    ? await ctx.browser.newContext({
        viewport: { width: 1280, height: 800 },
        ...(hasAuthHeaders ? { extraHTTPHeaders: baseHeaders } : {}),
      })
    : null;
  if (context) {
    await context.addInitScript(() => {
      try { localStorage.setItem('leaf.onboarding.dismissed', '1'); } catch { /* ignore */ }
    });
  }

  let deliverableFilePath: string | null = null;
  try {
    // =========================================================================
    const bootRes = await fetch(`${ctx.baseUrl}/api/bootstrap`, {
      headers: baseHeaders,
      signal: AbortSignal.timeout(5_000),
    });
    if (bootRes.status !== 200) {
      await bootRes.body?.cancel().catch(() => {});
      failures.push(`G1: /api/bootstrap expected HTTP 200, got ${bootRes.status}`);
    }
    const bootJson = bootRes.status === 200 ? ((await bootRes.json()) as { seq?: unknown; epoch?: unknown }) : {};
    const seq0 = typeof bootJson.seq === 'number' && Number.isFinite(bootJson.seq) ? bootJson.seq : -1;
    const epoch = typeof bootJson.epoch === 'string' && bootJson.epoch.trim() ? bootJson.epoch.trim() : '';
    if (seq0 < 0 || !epoch) {
      failures.push(`G1: /api/bootstrap missing valid { seq, epoch } (seq=${String(bootJson.seq)}, epoch=${String(bootJson.epoch)})`);
    }

    // Step 1: Connect SSE stream, verify `: connected seq=<seq0>`, then abort (simulate network drop)
    const initialStream = await readSseUntil({
      url: `${ctx.baseUrl}/api/sync/stream?since=${seq0}&epoch=${encodeURIComponent(epoch)}`,
      headers: baseHeaders,
      timeoutMs: 5_000,
      stopWhen: (st) => st.connectedSeq !== null,
    });
    if (initialStream.status !== 200 || !initialStream.contentType.includes('text/event-stream')) {
      failures.push(`G1: initial /api/sync/stream expected HTTP 200 text/event-stream, got ${initialStream.status} ${initialStream.contentType}`);
    }
    if (initialStream.connectedSeq !== seq0) {
      failures.push(`G1: initial /api/sync/stream expected ": connected seq=${seq0}", got ${String(initialStream.connectedSeq)}`);
    }

    // Step 2: While disconnected, write deliverable file (if available) + perform real mutations advancing seq0 -> seq1
    let createdIssueId: string | null = null;
    let seq1 = seq0;
    let issueSeq = seq0;
    let deliverableWritten = false;

    if (ctx.deliverDir && ctx.mode !== 'external') {
      fs.mkdirSync(ctx.deliverDir, { recursive: true });
      deliverableFilePath = path.join(ctx.deliverDir, DELIVERABLE_FILENAME);
      fs.writeFileSync(deliverableFilePath, buildProbeGDeliverableHtml(marker), 'utf8');
      deliverableWritten = true;
    }

    if (ctx.mutate && ctx.mode !== 'external') {
      const created = await ctx.mutate.createIssue({
        title: `Probe G SSE & Deliverable ${marker}`,
        body: [
          `Probe G full-stack verification issue (${marker}).`,
          '',
          `![[${DELIVERABLE_CANONICAL_PATH}|Probe G CSP Sandbox Deliverable]]`,
        ].join('\n'),
        status: 'doing',
        priority: 1,
        ...(ctx.mode === 'seed' ? { projectId: 'proj-console' } : {}),
        exposeToOwner: true,
        createdBy: 'root',
        participants: ['user'],
      });
      createdIssueId = created.id;
      issueSeq = created.seq;
      const posted = await ctx.mutate.postIssueSay({
        issueId: created.id,
        text: `Probe G offline mutation comment ${marker}`,
        senderId: 'root',
        targetActorId: 'user',
      });
      seq1 = posted.syncSeq;
      if (!(issueSeq > seq0 && seq1 > issueSeq)) {
        failures.push(`G1: expected monotonic mutation seqs seq0(${seq0}) < issueSeq(${issueSeq}) < seq1(${seq1})`);
      }

      // Step 3a: Reconnect via HTTP GET /api/sync?since=seq0&epoch=epoch
      const syncRes = await fetch(
        `${ctx.baseUrl}/api/sync?since=${seq0}&epoch=${encodeURIComponent(epoch)}`,
        { headers: baseHeaders, signal: AbortSignal.timeout(5_000) },
      );
      if (syncRes.status !== 200) {
        await syncRes.body?.cancel().catch(() => {});
        failures.push(`G1: reconnect /api/sync expected HTTP 200, got ${syncRes.status}`);
      } else {
        const syncJson = (await syncRes.json()) as {
          epoch?: string;
          seq?: number;
          actions?: Array<{ seq?: number; entityId?: string; payload?: unknown }>;
        };
        const actions = Array.isArray(syncJson.actions) ? syncJson.actions : [];
        const syncSeqs = actions.map((a) => Number(a.seq));
        assertMonotonicSeqs(syncSeqs, seq0, 'G1 /api/sync', failures);
        const hasIssueSeq = syncSeqs.includes(issueSeq);
        const hasCommentSeq = syncSeqs.includes(seq1);
        const rawSyncStr = JSON.stringify(syncJson);
        if (!hasIssueSeq || !hasCommentSeq || !rawSyncStr.includes(marker)) {
          failures.push(`G1: /api/sync catch-up missing mutation (hasIssueSeq=${hasIssueSeq}, hasCommentSeq=${hasCommentSeq})`);
        }
        diagnostics.g1HttpSync = { status: syncRes.status, count: actions.length, seqs: syncSeqs, epoch: syncJson.epoch };
      }

      // Step 3b: Reconnect via Node HTTP GET /api/sync/stream?since=seq0&epoch=epoch
      const reconnectStream = await readSseUntil({
        url: `${ctx.baseUrl}/api/sync/stream?since=${seq0}&epoch=${encodeURIComponent(epoch)}`,
        headers: baseHeaders,
        timeoutMs: 6_000,
        stopWhen: (st) =>
          st.events.some((ev) => {
            if (ev.event !== 'sync') return false;
            try {
              const parsed = JSON.parse(ev.data) as { seq?: number };
              return typeof parsed.seq === 'number' && parsed.seq >= seq1;
            } catch {
              return false;
            }
          }),
      });
      if (reconnectStream.status !== 200 || !reconnectStream.contentType.includes('text/event-stream')) {
        failures.push(`G1: reconnect /api/sync/stream expected HTTP 200 text/event-stream, got ${reconnectStream.status}`);
      }
      if (reconnectStream.connectedSeq !== seq0) {
        failures.push(`G1: reconnect /api/sync/stream expected ": connected seq=${seq0}", got ${String(reconnectStream.connectedSeq)}`);
      }
      const streamSyncSeqs = reconnectStream.events
        .filter((ev) => ev.event === 'sync')
        .map((ev) => Number((JSON.parse(ev.data) as { seq?: number }).seq));
      assertMonotonicSeqs(streamSyncSeqs, seq0, 'G1 /api/sync/stream', failures);
      if (!streamSyncSeqs.includes(seq1) || !reconnectStream.rawText.includes(marker)) {
        failures.push(`G1: /api/sync/stream catch-up missing mutation seq1=${seq1} or marker`);
      }

      // Step 3c: Reconnect INSIDE Chromium page.evaluate (real browser EventSource + fetch)
      if (!context) {
        failures.push('G1: Chromium browser context is required for browser EventSource catch-up verification');
      } else {
        const syncPage = await context.newPage();
        try {
          await syncPage.goto(`${ctx.baseUrl}/healthz`, { waitUntil: 'domcontentloaded', timeout: 8_000 });
          const browserCatchup = await syncPage.evaluate(
            async ({ sinceSeq, targetSeq, ep, needle }: { sinceSeq: number; targetSeq: number; ep: string; needle: string }) => {
              const qs = `since=${sinceSeq}&epoch=${encodeURIComponent(ep)}`;
              const httpResp = await fetch(`/api/sync?${qs}`);
              const httpJson = (await httpResp.json()) as { actions?: Array<{ seq?: number }> };
              const httpSeqs = Array.isArray(httpJson.actions) ? httpJson.actions.map((a) => Number(a.seq)) : [];

              const sseRes = await new Promise<{ seqs: number[]; matchedMarker: boolean; timedOut: boolean }>((resolve) => {
                const seqs: number[] = [];
                let matchedMarker = false;
                const es = new EventSource(`/api/sync/stream?${qs}`);
                const timer = window.setTimeout(() => {
                  es.close();
                  resolve({ seqs, matchedMarker, timedOut: true });
                }, 5_000);
                es.addEventListener('sync', (ev) => {
                  const raw = String((ev as MessageEvent).data ?? '');
                  if (raw.includes(needle)) matchedMarker = true;
                  try {
                    const parsed = JSON.parse(raw) as { seq?: number };
                    if (typeof parsed.seq === 'number') {
                      seqs.push(parsed.seq);
                      if (parsed.seq >= targetSeq) {
                        window.clearTimeout(timer);
                        es.close();
                        resolve({ seqs, matchedMarker, timedOut: false });
                      }
                    }
                  } catch {
                    // ignore malformed frame
                  }
                });
                es.onerror = () => {
                  if (seqs.some((s) => s >= targetSeq)) {
                    window.clearTimeout(timer);
                    es.close();
                    resolve({ seqs, matchedMarker, timedOut: false });
                  }
                };
              });

              return {
                httpStatus: httpResp.status,
                httpSeqs,
                sseSeqs: sseRes.seqs,
                sseMatchedMarker: sseRes.matchedMarker,
                sseTimedOut: sseRes.timedOut,
              };
            },
            { sinceSeq: seq0, targetSeq: seq1, ep: epoch, needle: marker },
          );
          diagnostics.g1BrowserCatchup = browserCatchup;
          if (browserCatchup.httpStatus !== 200) {
            failures.push(`G1 Chromium fetch /api/sync expected HTTP 200, got ${browserCatchup.httpStatus}`);
          }
          assertMonotonicSeqs(browserCatchup.httpSeqs, seq0, 'G1 Chromium fetch /api/sync', failures);
          assertMonotonicSeqs(browserCatchup.sseSeqs, seq0, 'G1 Chromium EventSource /api/sync/stream', failures);
          if (browserCatchup.sseTimedOut || !browserCatchup.sseSeqs.includes(seq1) || !browserCatchup.sseMatchedMarker) {
            failures.push(`G1 Chromium EventSource catch-up incomplete: ${JSON.stringify(browserCatchup)}`);
          }
        } finally {
          await syncPage.close();
        }
      }
      diagnostics.g1SseReconnect = {
        seq0,
        issueSeq,
        seq1,
        createdIssueId,
        streamSyncSeqs,
      };
    } else {
      diagnostics.g1LiveMutationSkipped = true;
    }

    // Step 4: Self-heal 410 reset_required on stale/bogus epoch (+ SSE reset event check)
    const staleRes = await fetch(`${ctx.baseUrl}/api/sync?since=${seq0}&epoch=ep-stale-bogus`, {
      headers: baseHeaders,
      signal: AbortSignal.timeout(5_000),
    });
    const staleJson = (await staleRes.json().catch(() => ({}))) as {
      ok?: unknown;
      code?: unknown;
      epoch?: unknown;
      minSeq?: unknown;
    };
    diagnostics.g1StaleReset = { status: staleRes.status, body: staleJson };
    if (staleRes.status !== 410) {
      failures.push(`G1: stale epoch /api/sync expected HTTP 410, got ${staleRes.status}`);
    }
    if (
      staleJson.ok !== false ||
      staleJson.code !== 'reset_required' ||
      staleJson.epoch !== epoch ||
      typeof staleJson.minSeq !== 'number'
    ) {
      failures.push(`G1: stale epoch /api/sync payload mismatch: ${JSON.stringify(staleJson)}`);
    }

    const staleSse = await readSseUntil({
      url: `${ctx.baseUrl}/api/sync/stream?since=${seq0}&epoch=ep-stale-bogus`,
      headers: baseHeaders,
      timeoutMs: 4_000,
      stopWhen: (st) => st.events.some((ev) => ev.event === 'reset'),
    });
    const resetEvent = staleSse.events.find((ev) => ev.event === 'reset');
    if (!resetEvent) {
      failures.push('G1: stale epoch /api/sync/stream did not emit event: reset');
    } else {
      const resetPayload = JSON.parse(resetEvent.data) as { epoch?: unknown; minSeq?: unknown };
      if (resetPayload.epoch !== epoch || typeof resetPayload.minSeq !== 'number') {
        failures.push(`G1: stale epoch /api/sync/stream reset payload mismatch: ${resetEvent.data}`);
      }
    }

    // =========================================================================
    // (G2) Deliverable HTML /api/deliverables/... CSP Sandbox & Render Contract
    // =========================================================================
    if (deliverableWritten && context) {
      const encodedDeliverablePath = encodeURIComponent(DELIVERABLE_CANONICAL_PATH);
      const deliverablePageUrl = `${ctx.baseUrl}/api/deliverables/${encodedDeliverablePath}/1/page`;
      const deliverableRawUrl = `${ctx.baseUrl}/api/deliverables/${encodedDeliverablePath}/1/raw`;

      const page = await context.newPage();
      const g2PageErrors: string[] = [];
      const g2ConsoleErrors: string[] = [];
      let allowExpectedCspConsole = false;

      page.on('pageerror', (err: Error) => g2PageErrors.push(err.stack || err.message || String(err)));
      page.on('console', (msg: { type: () => string; text: () => string }) => {
        if (msg.type() !== 'error') return;
        const text = msg.text();
        if (
          allowExpectedCspConsole &&
          /content security policy|connect-src|refused to connect|failed to load resource/i.test(text)
        ) {
          return;
        }
        g2ConsoleErrors.push(text);
      });

      try {
        const navRes = await page.goto(deliverablePageUrl, { waitUntil: 'domcontentloaded', timeout: 8_000 });
        const navStatus = navRes?.status() ?? 0;
        const navHeaders = navRes?.headers() ?? {};
        const cspHeader = navHeaders['content-security-policy'] ?? '';
        const nosniffHeader = (navHeaders['x-content-type-options'] ?? '').toLowerCase();

        if (navStatus !== 200) {
          failures.push(`G2: GET /api/deliverables/.../1/page expected HTTP 200, got ${navStatus}`);
        }
        if (!cspHeader || !/\bsandbox\s+allow-scripts\b/i.test(cspHeader)) {
          failures.push(`G2: /api/deliverables/.../1/page missing CSP "sandbox allow-scripts" directive (got "${cspHeader}")`);
        }
        if (!/connect-src\s+'none'/i.test(cspHeader)) {
          failures.push(`G2: /api/deliverables/.../1/page missing connect-src 'none' (got "${cspHeader}")`);
        }
        if (nosniffHeader !== 'nosniff') {
          failures.push(`G2: /api/deliverables/.../1/page expected X-Content-Type-Options: nosniff, got "${nosniffHeader}"`);
        }

        await page.locator('#probe-g-title').waitFor({ state: 'visible', timeout: 5_000 });
        const titleText = (await page.locator('#probe-g-title').innerText()).trim();
        const inlineStatus = (await page.locator('#inline-script-status').innerText()).trim();
        const originStatus = (await page.locator('#origin-status').innerText()).trim();

        if (!titleText.includes(marker)) {
          failures.push(`G2: deliverable DOM title missing marker "${marker}" (got "${titleText}")`);
        }
        if (inlineStatus !== 'inline-script-ready') {
          failures.push(`G2: deliverable inline script did not execute (got "${inlineStatus}")`);
        }
        if (originStatus !== 'null') {
          failures.push(`G2: expected opaque sandbox origin "null", got "${originStatus}"`);
        }

        // Verify interactive DOM control works inside sandboxed deliverable page
        await page.locator('#probe-g-decide').click();
        const decisionStatus = (await page.locator('#decision-status').innerText()).trim();
        if (decisionStatus !== `approved:${marker}`) {
          failures.push(`G2: interactive decision click failed (got "${decisionStatus}")`);
        }

        // Trigger CSP fetch probe -> connect-src 'none' MUST reject reachable /healthz with securitypolicyviolation
        allowExpectedCspConsole = true;
        await page.locator('#btn-probe-g-csp').click();
        const cspDeadline = Date.now() + 3_000;
        let cspRaw = '';
        while (Date.now() < cspDeadline) {
          cspRaw = (await page.locator('#csp-probe-result').innerText()).trim();
          if (cspRaw !== 'csp-idle') break;
          await page.waitForTimeout(50);
        }
        allowExpectedCspConsole = false;

        let cspResult: { fetchRejected?: boolean; cspViolation?: boolean; directive?: string; violatedDirective?: string } | null = null;
        try {
          cspResult = JSON.parse(cspRaw);
        } catch {
          cspResult = null;
        }
        const isConnectBlocked = Boolean(
          cspResult?.fetchRejected &&
            cspResult?.cspViolation &&
            (cspResult.directive === 'connect-src' || (cspResult.violatedDirective ?? '').startsWith('connect-src')),
        );
        if (!isConnectBlocked) {
          failures.push(`G2: expected CSP connect-src 'none' to block fetch probe, got ${cspRaw}`);
        }

        if (ctx.outDir) {
          fs.mkdirSync(ctx.outDir, { recursive: true });
          const shotPath = path.join(ctx.outDir, 'probe-g-deliverable-csp.png');
          await page.screenshot({ path: shotPath, animations: 'disabled' });
          screenshots.push(shotPath);
        }

        // Verify /raw route serves strict `Content-Security-Policy: sandbox` + attachment disposition
        const rawRes = await fetch(deliverableRawUrl, { headers: baseHeaders, signal: AbortSignal.timeout(5_000) });
        const rawCsp = rawRes.headers.get('content-security-policy') ?? '';
        const rawDisp = rawRes.headers.get('content-disposition') ?? '';
        await rawRes.body?.cancel().catch(() => {});
        if (rawRes.status !== 200 || !/\bsandbox\b/i.test(rawCsp) || !/^attachment;/i.test(rawDisp)) {
          failures.push(`G2: /raw route expected 200 + sandbox CSP + attachment disposition (status=${rawRes.status}, csp="${rawCsp}", disp="${rawDisp}")`);
        }

        // Verify page state persistence + issue reply round-trip contract
        const stateUrl = `${ctx.baseUrl}/api/deliverables/${encodedDeliverablePath}/1/page/state`;
        const putStateRes = await fetch(stateUrl, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', ...baseHeaders },
          body: JSON.stringify({ state: { selected: 'plan-g', marker } }),
          signal: AbortSignal.timeout(5_000),
        });
        await putStateRes.body?.cancel().catch(() => {});
        const getStateRes = await fetch(stateUrl, { headers: baseHeaders, signal: AbortSignal.timeout(5_000) });
        const getStateJson = (await getStateRes.json().catch(() => ({}))) as {
          ok?: unknown;
          state?: { selected?: unknown; marker?: unknown };
        };
        if (putStateRes.status !== 200 || getStateRes.status !== 200 || getStateJson.ok !== true || getStateJson.state?.marker !== marker) {
          failures.push(`G2: deliverable page/state round-trip failed (put=${putStateRes.status}, get=${getStateRes.status}, body=${JSON.stringify(getStateJson)})`);
        }

        const replyRes = await fetch(`${ctx.baseUrl}/api/deliverables/${encodedDeliverablePath}/1/page/reply`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...baseHeaders },
          body: JSON.stringify({ text: `Probe G deliverable reply ${marker}` }),
          signal: AbortSignal.timeout(5_000),
        });
        const replyJson = (await replyRes.json().catch(() => ({}))) as { ok?: unknown; issue?: unknown; seq?: unknown };
        if (replyRes.status !== 200 || replyJson.ok !== true || typeof replyJson.seq !== 'number') {
          failures.push(`G2: deliverable page/reply failed (status=${replyRes.status}, body=${JSON.stringify(replyJson)})`);
        } else if (createdIssueId && replyJson.issue !== createdIssueId) {
          failures.push(`G2: deliverable page/reply expected routing to issue ${createdIssueId}, got ${String(replyJson.issue)}`);
        }

        if (g2PageErrors.length > 0) failures.push(`G2: uncaught pageerror(s): ${g2PageErrors.join(' | ')}`);
        if (g2ConsoleErrors.length > 0) failures.push(`G2: unexpected console.error(s): ${g2ConsoleErrors.join(' | ')}`);

        diagnostics.g2Deliverable = {
          navStatus,
          cspHeader,
          nosniffHeader,
          originStatus,
          inlineStatus,
          decisionStatus,
          cspProbe: cspResult,
          rawStatus: rawRes.status,
          rawCsp,
          stateRoundTripOk: getStateJson.state?.marker === marker,
          replyRoutedIssue: replyJson.issue ?? null,
          replySeq: replyJson.seq ?? null,
          pageErrors: g2PageErrors,
          consoleErrors: g2ConsoleErrors,
        };
      } finally {
        await page.close();
      }
    } else {
      diagnostics.g2DeliverableSkipped = true;
    }

    // =========================================================================
    // (G3) /api/diagnostics Full-Stack selfAudit Schema & Deep Secret Redaction
    // =========================================================================
    const canaryBearer = `leaf_probe_g_bearer_${stamp}_secret999`;
    const canaryApiKey = `sk-probe-g-canary-${stamp}-secret888`;
    const diagHeaders: Record<string, string> = {
      ...baseHeaders,
      ...(baseHeaders.Authorization || baseHeaders.authorization ? {} : { Authorization: `Bearer ${canaryBearer}` }),
      'X-Api-Key': canaryApiKey,
    };
    const forbiddenSecrets = [
      canaryBearer,
      canaryApiKey,
      ...Object.values(baseHeaders)
        .map((v) => v.replace(/^Bearer\s+/i, '').trim())
        .filter((v) => v.length >= 8),
    ];

    const diagRes = await fetch(`${ctx.baseUrl}/api/diagnostics`, {
      headers: diagHeaders,
      signal: AbortSignal.timeout(5_000),
    });
    const rawDiagText = await diagRes.text();
    const httpDiagLeaks = findSecretLeakageInText(rawDiagText, forbiddenSecrets);
    if (diagRes.status !== 200) {
      failures.push(`G3: GET /api/diagnostics expected HTTP 200, got ${diagRes.status}`);
    }
    if (httpDiagLeaks.length > 0) {
      failures.push(`G3: /api/diagnostics leaked secret(s): ${httpDiagLeaks.join(', ')}`);
    }

    let diagJson: Record<string, unknown> = {};
    try {
      diagJson = JSON.parse(rawDiagText) as Record<string, unknown>;
    } catch (err) {
      failures.push(`G3: /api/diagnostics invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }

    const gatewayObj = diagJson.gateway as Record<string, unknown> | undefined;
    const kernelObj = diagJson.kernel as Record<string, unknown> | undefined;
    if (diagJson.ok !== true || !gatewayObj || typeof gatewayObj !== 'object') {
      failures.push('G3: /api/diagnostics missing ok===true or gateway object');
    }
    if (!kernelObj || typeof kernelObj !== 'object') {
      failures.push('G3: /api/diagnostics missing kernel object');
    } else if (ctx.mode !== 'external' && kernelObj.available !== true) {
      failures.push(`G3: /api/diagnostics expected kernel.available===true, got ${String(kernelObj.available)}`);
    }

    let selfAuditSummary: { source: string; lawsFound: string[]; evalLatencyMs: number | null; dbHealthOk: boolean } | null = null;
    if (diagJson.selfAudit && typeof diagJson.selfAudit === 'object') {
      const checked = validateSelfAuditSchema(diagJson.selfAudit as Record<string, unknown>, 'G3 /api/diagnostics', failures);
      selfAuditSummary = { source: 'http:/api/diagnostics', ...checked };
    }

    // When Kernel RPC socket is wired in E2E (seed/clone), also verify full-stack Kernel system.diagnostics selfAudit
    let kernelDiagLeaks: string[] = [];
    if (ctx.mutate?.kernelSockPath) {
      const kClient = new KernelClient(ctx.mutate.kernelSockPath);
      await kClient.connect();
      try {
        const kDiag = await kClient.request<{
          gateway?: { available?: boolean; skipped?: boolean; status?: number };
          selfAudit?: Record<string, unknown>;
        }>({
          op: 'system.diagnostics',
          actorId: 'root',
          probeGateway: false,
          probeExecd: false,
          refresh: true,
        });
        const rawKDiagText = JSON.stringify(kDiag);
        kernelDiagLeaks = findSecretLeakageInText(rawKDiagText, forbiddenSecrets);
        if (kernelDiagLeaks.length > 0) {
          failures.push(`G3: Kernel system.diagnostics leaked secret(s): ${kernelDiagLeaks.join(', ')}`);
        }
        if (!kDiag.selfAudit || typeof kDiag.selfAudit !== 'object') {
          failures.push('G3: Kernel system.diagnostics missing selfAudit object');
        } else {
          const checked = validateSelfAuditSchema(kDiag.selfAudit, 'G3 kernel:system.diagnostics', failures);
          selfAuditSummary = { source: 'kernel:system.diagnostics', ...checked };
        }
      } finally {
        await kClient.close();
      }
    }

    if (ctx.mode !== 'external' && !selfAuditSummary) {
      failures.push('G3: selfAudit could not be retrieved from /api/diagnostics or Kernel system.diagnostics');
    }

    diagnostics.g3Diagnostics = {
      httpStatus: diagRes.status,
      ok: diagJson.ok === true,
      kernelAvailable: kernelObj?.available ?? null,
      httpSecretLeaks: httpDiagLeaks,
      kernelSecretLeaks: kernelDiagLeaks,
      selfAudit: selfAuditSummary,
    };

    const ok = failures.length === 0;
    return {
      id: 'G',
      name: PROBE_G_NAME,
      ok,
      durationMs: Date.now() - t0,
      summary: ok
        ? `G1 SSE reconnect catch-up (seq ${seq0}->${seq1}) + 410 reset_required ok; G2 deliverable CSP sandbox & reply ok; G3 /api/diagnostics + selfAudit (${selfAuditSummary?.lawsFound.length ?? 0}/4 laws, ${selfAuditSummary?.evalLatencyMs ?? '-'}ms, 0 secret leaks)`
        : failures[0]!,
      diagnostics,
      failures,
      ...(screenshots.length > 0 ? { screenshots } : {}),
    };
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
    return {
      id: 'G',
      name: PROBE_G_NAME,
      ok: false,
      durationMs: Date.now() - t0,
      summary: failures[0]!,
      diagnostics,
      failures,
      ...(screenshots.length > 0 ? { screenshots } : {}),
    };
  } finally {
    if (context) await context.close();
    if (deliverableFilePath) {
      try { fs.unlinkSync(deliverableFilePath); } catch { /* ignore */ }
    }
  }
}
