import {
  attachPageMonitors,
  installWorkbenchInitScript,
  maybeShot,
  waitForHealthySse,
} from './browser-helpers.ts';
import type { ProbeContext, ProbeResult } from './types.ts';

const PROBE_NAME = 'Full-Stack Live SSE Reactivity & Gateway API Contracts';
const SSE_RENDER_BUDGET_MS = 5_000;

const SECRET_LEAK_RULES: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'github_pat', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { label: 'github_fine_pat', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { label: 'api_sk_token', pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/ },
  { label: 'google_api_key', pattern: /\bAIza[0-9A-Za-z_-]{25,}\b/ },
  { label: 'slack_token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { label: 'pem_private_key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: 'bearer_header_token', pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/ },
  {
    label: 'unredacted_secret_field',
    pattern:
      /"(?:authPassphrase|editorToken|hmacSecret|rootTokenSecret|apiKey|accessToken|refreshToken|clientSecret)"\s*:\s*"(?!\s*"|\[REDACTED\]|\*{3,})[^"]{8,}"/i,
  },
];

export function findSecretLeakageInText(raw: string, extraForbiddenValues: readonly string[] = []): string[] {
  const leaks: string[] = [];
  for (const rule of SECRET_LEAK_RULES) {
    if (rule.pattern.test(raw)) leaks.push(rule.label);
  }
  for (const rawVal of extraForbiddenValues) {
    const trimmed = rawVal.trim();
    if (trimmed.length >= 8 && raw.includes(trimmed)) {
      leaks.push('explicit_auth_token_echoed');
      break;
    }
  }
  return leaks;
}

export interface ApiContractCheckResult {
  searchStatus: number;
  searchHitCount: number;
  searchMatchedLiveIssue: boolean;
  diagnosticsStatus: number;
  diagnosticsOk: boolean;
  secretLeaks: string[];
  failures: string[];
}

export async function verifyGatewayApiContracts(opts: {
  baseUrl: string;
  authHeaders?: Record<string, string>;
  searchQuery: string;
  expectedIssueId?: string;
}): Promise<ApiContractCheckResult> {
  const failures: string[] = [];
  const headers: Record<string, string> = opts.authHeaders ? { ...opts.authHeaders } : {};
  const forbiddenTokens = Object.values(headers)
    .map((v) => v.replace(/^Bearer\s+/i, '').trim())
    .filter((v) => v.length >= 8);

  const searchRes = await fetch(`${opts.baseUrl}/api/search?q=${encodeURIComponent(opts.searchQuery)}`, {
    headers,
    signal: AbortSignal.timeout(5_000),
  });
  const searchStatus = searchRes.status;
  let searchHitCount = 0;
  let searchMatchedLiveIssue = false;
  if (searchStatus !== 200) {
    failures.push(`/api/search expected HTTP 200, got ${searchStatus}`);
  } else {
    const searchJson = (await searchRes.json()) as {
      hits?: Array<{ kind?: string; id?: string; title?: string; snippet?: string }>;
    };
    if (!Array.isArray(searchJson?.hits)) {
      failures.push('/api/search response missing hits array');
    } else {
      searchHitCount = searchJson.hits.length;
      if (opts.expectedIssueId) {
        searchMatchedLiveIssue = searchJson.hits.some(
          (hit) =>
            hit.kind === 'issue' &&
            (hit.id === opts.expectedIssueId ||
              (hit.title ?? '').includes(opts.searchQuery) ||
              (hit.snippet ?? '').includes(opts.searchQuery)),
        );
        if (!searchMatchedLiveIssue) {
          failures.push(`/api/search?q=${opts.searchQuery} returned ${searchHitCount} hits without ${opts.expectedIssueId}`);
        }
      }
    }
  }

  const diagRes = await fetch(`${opts.baseUrl}/api/diagnostics`, { headers, signal: AbortSignal.timeout(5_000) });
  const diagnosticsStatus = diagRes.status;
  let diagnosticsOk = false;
  let secretLeaks: string[] = [];
  if (diagnosticsStatus !== 200) {
    failures.push(`/api/diagnostics expected HTTP 200, got ${diagnosticsStatus}`);
  } else {
    const rawDiagText = await diagRes.text();
    secretLeaks = findSecretLeakageInText(rawDiagText, forbiddenTokens);
    if (secretLeaks.length > 0) {
      failures.push(`/api/diagnostics leaked potential secret(s): ${secretLeaks.join(', ')}`);
    }
    try {
      const diagJson = JSON.parse(rawDiagText) as { ok?: unknown; gateway?: unknown };
      diagnosticsOk = diagJson.ok === true && Boolean(diagJson.gateway && typeof diagJson.gateway === 'object');
      if (!diagnosticsOk) failures.push('/api/diagnostics JSON payload missing ok=true or gateway object');
    } catch (err) {
      failures.push(`/api/diagnostics invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { searchStatus, searchHitCount, searchMatchedLiveIssue, diagnosticsStatus, diagnosticsOk, secretLeaks, failures };
}

/**
 * Probe F: Full-Stack Live SSE Reactivity & Gateway HTTP API Contracts.
 */
export async function runProbeF(ctx: ProbeContext): Promise<ProbeResult> {
  const t0 = Date.now();
  const failures: string[] = [];
  const screenshots: string[] = [];
  const diagnostics: Record<string, unknown> = { mode: ctx.mode };

  if (ctx.mode === 'external' || !ctx.mutate) {
    try {
      const apiCheck = await verifyGatewayApiContracts({
        baseUrl: ctx.baseUrl,
        authHeaders: ctx.authHeaders,
        searchQuery: 'issue',
      });
      diagnostics.liveMutationSkipped = true;
      diagnostics.apiContracts = apiCheck;
      failures.push(...apiCheck.failures);
      const ok = failures.length === 0;
      return {
        id: 'F',
        name: PROBE_NAME,
        ok,
        skipped: ok,
        durationMs: Date.now() - t0,
        summary: ok
          ? `External mode: skipped live Kernel mutation; verified read-only /api/search (${apiCheck.searchStatus}) & /api/diagnostics (${apiCheck.diagnosticsStatus}, 0 leaks)`
          : failures[0]!,
        diagnostics,
        failures,
      };
    } catch (err) {
      failures.push(err instanceof Error ? err.message : String(err));
      return { id: 'F', name: PROBE_NAME, ok: false, durationMs: Date.now() - t0, summary: failures[0]!, diagnostics, failures };
    }
  }

  const context = await ctx.browser.newContext({ viewport: { width: 1440, height: 900 } });
  await installWorkbenchInitScript(context);
  const page = await context.newPage();
  const monitor = attachPageMonitors(page, ctx);

  try {
    await page.goto(ctx.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10_000 });
    await page.locator('[data-inbox-rail]').waitFor({ state: 'visible', timeout: 8_000 });
    await page.locator('[data-pane="main"] [data-chat-pane]').waitFor({ state: 'visible', timeout: 8_000 });

    const connStatus = await waitForHealthySse(page, 5_000);
    if (connStatus !== 'open' || !monitor.getSseResponseInfo().connected) {
      failures.push(`Expected active /api/sync/stream SSE connection (connStatus=${String(connStatus)})`);
    }

    await page.evaluate(() => {
      Object.assign(window, { __leafProbeFNoReload: true });
    });

    const stamp = Date.now();
    const uniqueIssueToken = `E2E_LIVE_SSE_${stamp}`;
    const uniqueSayToken = `E2E_LIVE_SAY_${stamp}`;

    const tMutate = Date.now();
    const created = await ctx.mutate.createIssue({
      title: `Live SSE Reactivity ${uniqueIssueToken}`,
      body: `Full-stack live SSE reactivity verification (${uniqueIssueToken}).`,
      status: 'doing',
      priority: 0,
      ...(ctx.mode === 'seed' ? { projectId: 'proj-console' } : {}),
      exposeToOwner: true,
      createdBy: 'root',
      participants: ['user'],
    });
    const postedSay = await ctx.mutate.postIssueSay({
      issueId: created.id,
      text: `Live SSE comment ${uniqueSayToken}`,
      senderId: 'root',
      targetActorId: 'user',
    });

    await page.waitForFunction(
      ({ issueId, needle }: { issueId: string; needle: string }) => {
        const row = document.querySelector(`[data-inbox-item="${issueId}"]`);
        return Boolean(row && (row.textContent ?? '').includes(needle));
      },
      { issueId: created.id, needle: uniqueIssueToken },
      { timeout: SSE_RENDER_BUDGET_MS },
    );
    const sseRenderLatencyMs = Date.now() - tMutate;
    const noReloadPreserved = await page.evaluate(
      () => (window as Window & { __leafProbeFNoReload?: boolean }).__leafProbeFNoReload === true,
    );
    diagnostics.liveMutation = {
      issueId: created.id,
      issueSeq: created.seq,
      inboxSeq: postedSay.inboxSeq,
      saySyncSeq: postedSay.syncSeq,
      uniqueIssueToken,
      uniqueSayToken,
      sseRenderLatencyMs,
      noReloadPreserved,
    };
    if (!noReloadPreserved) failures.push('Expected ZERO page.reload() during live SSE reactivity test');
    if (sseRenderLatencyMs >= SSE_RENDER_BUDGET_MS) {
      failures.push(`Live SSE DOM render exceeded ${SSE_RENDER_BUDGET_MS}ms budget (${sseRenderLatencyMs}ms)`);
    }

    await page.locator(`[data-inbox-item="${created.id}"]`).first().click();
    const detailPane = page.locator(`[data-issue-detail-pane="${created.id}"]`);
    await detailPane.waitFor({ state: 'visible', timeout: 5_000 });
    const renderedTitle = (await detailPane.locator('[data-issue-title]').innerText()).trim();
    if (!renderedTitle.includes(uniqueIssueToken)) {
      failures.push(`Opened issue detail title missing "${uniqueIssueToken}", got "${renderedTitle}"`);
    }

    await page.waitForFunction(
      ({ issueId, needle }: { issueId: string; needle: string }) => {
        const detail = document.querySelector(`[data-issue-detail-pane="${issueId}"]`);
        const inDetail = detail
          ? [...detail.querySelectorAll('[data-issue-reply]')].some((el) => (el.textContent ?? '').includes(needle))
          : false;
        const chat = document.querySelector(`[data-chat-pane][data-chat-context="issue:${issueId}"]`);
        const inChat = chat
          ? [...chat.querySelectorAll('[data-message-id]')].some((el) => (el.textContent ?? '').includes(needle))
          : false;
        return inDetail || inChat;
      },
      { issueId: created.id, needle: uniqueSayToken },
      { timeout: 5_000 },
    );

    const overflow = await page.evaluate((issueId: string) => {
      const pane = document.querySelector(`[data-issue-detail-pane="${issueId}"]`) as HTMLElement | null;
      return {
        innerWidth: window.innerWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        detailScrollWidth: pane ? pane.scrollWidth : 0,
        detailClientWidth: pane ? pane.clientWidth : 0,
      };
    }, created.id);
    diagnostics.overflow = overflow;
    if (overflow.docScrollWidth > overflow.innerWidth + 1) {
      failures.push(`Horizontal overflow: scrollWidth=${overflow.docScrollWidth} > innerWidth=${overflow.innerWidth} + 1`);
    }
    if (overflow.detailClientWidth > 0 && overflow.detailScrollWidth > overflow.detailClientWidth + 1) {
      failures.push(`Issue detail overflow: scrollWidth=${overflow.detailScrollWidth} > clientWidth=${overflow.detailClientWidth} + 1`);
    }

    await maybeShot(page, ctx.outDir, 'probe-f-live-reactivity.png', screenshots);

    const apiCheck = await verifyGatewayApiContracts({
      baseUrl: ctx.baseUrl,
      authHeaders: ctx.authHeaders,
      searchQuery: uniqueIssueToken,
      expectedIssueId: created.id,
    });
    diagnostics.apiContracts = apiCheck;
    failures.push(...apiCheck.failures, ...monitor.collectFailures());

    const ok = failures.length === 0;
    return {
      id: 'F',
      name: PROBE_NAME,
      ok,
      durationMs: Date.now() - t0,
      summary: ok
        ? `live SSE ${created.id} rendered in ${sseRenderLatencyMs}ms (0 reload), comment rendered, /api/search hit ok, /api/diagnostics ok (0 leaks), 0 overflow/errors`
        : failures[0]!,
      diagnostics,
      failures,
      ...(screenshots.length > 0 ? { screenshots } : {}),
    };
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
    return {
      id: 'F',
      name: PROBE_NAME,
      ok: false,
      durationMs: Date.now() - t0,
      summary: failures[0]!,
      diagnostics,
      failures,
    };
  } finally {
    monitor.markClosing();
    await context.close();
  }
}
