#!/usr/bin/env node
// Leaf vNext Full-Stack Local Headless Browser E2E & UI/UX Self-Inspection Engine.
// Boots real ephemeral startKernel + startGateway + built apps/console/dist on 127.0.0.1:0
// and runs Probes A..L in real local Chromium with 0 network access and 0 repo writes.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProbeF } from '../apps/console/e2e/inspect/probe-f-live-reactivity.ts';
import { runProbeL } from '../apps/console/e2e/inspect/probe-l-fault-deadclick.ts';
import { runProbeA, runProbeB } from '../apps/console/e2e/inspect/probes-core.ts';
import {
  runProbeC,
  runProbeD,
  runProbeE,
  runProbeH,
  runProbeI,
  runProbeJ,
  runProbeK,
} from '../apps/console/e2e/inspect/probes-workbench.ts';
import {
  SEEDED_HTML_ISSUE_ID,
  SEEDED_PLAIN_ISSUE_ID,
  SEEDED_TRACE_MSG_ID,
  assertNotProdResource,
  startEphemeralFullStack,
} from '../apps/console/e2e/inspect/seed.ts';
import type {
  EphemeralKernelMutator,
  InjectFaultKind,
  InspectOptions,
  InspectReport,
  ProbeContext,
  ProbeId,
  ProbeResult,
} from '../apps/console/e2e/inspect/types.ts';
import { scrubLiveLeafEnv } from '../packages/platform/src/index.ts';
import { runProbeG } from './e2e-probe-g.ts';
import {
  REPO_ROOT,
  closeBrowserWithTimeout,
  launchLocalChromium,
  resolveConsoleDistDirDetailed,
} from './lib/playwright-resolver.ts';

export type InspectProbeId = ProbeId;
export type ConsoleInspectOptions = InspectOptions;
export type ConsoleInspectReport = InspectReport;

export const ALL_PROBES: readonly InspectProbeId[] = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L'];
const VALID_PROBES = new Set<string>(ALL_PROBES);
const VALID_FAULTS = new Set<InjectFaultKind>(['console-error', 'overflow-360', 'bridge-disconnect', 'dead-click']);
const DEFAULT_INSPECT_TIMEOUT_MS = 120_000;

export const PROBE_RUNNERS: Readonly<Record<InspectProbeId, (ctx: ProbeContext) => Promise<ProbeResult>>> = {
  A: runProbeA,
  B: runProbeB,
  C: runProbeC,
  D: runProbeD,
  E: runProbeE,
  F: runProbeF,
  G: runProbeG,
  H: runProbeH,
  I: runProbeI,
  J: runProbeJ,
  K: runProbeK,
  L: runProbeL,
};

function parseProbesValue(rawValue: string): InspectProbeId[] {
  const raw = rawValue.toUpperCase().split(',').map((s) => s.trim()).filter(Boolean);
  const parsed: InspectProbeId[] = [];
  for (const p of raw) {
    if (!VALID_PROBES.has(p)) {
      throw new Error(`Invalid probe id: ${p} (expected A..L)`);
    }
    const id = p as InspectProbeId;
    if (!parsed.includes(id)) parsed.push(id);
  }
  if (parsed.length === 0) throw new Error('--probes must include at least one probe id');
  return parsed;
}

export function parseInspectArgs(argv: readonly string[]): ConsoleInspectOptions {
  let mode: 'seed' | 'clone' = 'seed';
  let fromStateDb: string | undefined;
  let consoleDistDir: string | undefined;
  let outDir: string | undefined;
  let json = false;
  let probes: InspectProbeId[] = [...ALL_PROBES];
  let injectFault: InjectFaultKind | undefined;
  let timeoutMs: number | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const rawArg = argv[i]!;
    const eqIdx = rawArg.startsWith('--') ? rawArg.indexOf('=') : -1;
    const arg = eqIdx > 0 ? rawArg.slice(0, eqIdx) : rawArg;
    const inlineVal = eqIdx > 0 ? rawArg.slice(eqIdx + 1) : undefined;
    if (inlineVal !== undefined && ['--seed', '--json', '--help'].includes(arg)) {
      throw new Error(`${arg} does not accept a value`);
    }
    const next = (): string => {
      if (inlineVal !== undefined) return inlineVal;
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[i]!;
    };
    switch (arg) {
      case '--seed':
        mode = 'seed';
        break;
      case '--from-state-db':
        mode = 'clone';
        fromStateDb = next();
        break;
      case '--console-dist':
      case '--dist-dir':
        consoleDistDir = next();
        break;
      case '--out-dir':
        outDir = path.resolve(next());
        break;
      case '--json':
        json = true;
        break;
      case '--timeout-ms': {
        const parsed = Number.parseInt(next(), 10);
        if (!Number.isFinite(parsed) || parsed < 1_000) {
          throw new Error('--timeout-ms must be an integer >= 1000');
        }
        timeoutMs = parsed;
        break;
      }
      case '--probes':
        probes = parseProbesValue(next());
        break;
      case '--inject-fault': {
        const fault = next() as InjectFaultKind;
        if (!VALID_FAULTS.has(fault)) {
          throw new Error(`Invalid --inject-fault "${fault}" (expected: ${[...VALID_FAULTS].join(', ')})`);
        }
        injectFault = fault;
        break;
      }
      case '-h':
      case '--help':
        process.stdout.write(
          'Usage: e2e-console-inspect.ts [--seed | --from-state-db PATH] [--console-dist DIR] ' +
            '[--probes=A..L] [--out-dir DIR] [--timeout-ms MS] [--inject-fault console-error|overflow-360|bridge-disconnect|dead-click] [--json]\n',
        );
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${rawArg}`);
    }
  }

  return {
    mode,
    ...(fromStateDb ? { fromStateDb } : {}),
    ...(consoleDistDir ? { consoleDistDir } : {}),
    ...(outDir ? { outDir } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
    json,
    probes,
    ...(injectFault ? { injectFault } : {}),
    repoRoot: REPO_ROOT,
  };
}

export async function runConsoleInspection(opts: ConsoleInspectOptions): Promise<ConsoleInspectReport> {
  assertNotProdResource({ outDir: opts.outDir, baseUrl: opts.existingBaseUrl });
  const startedAtIso = new Date().toISOString();
  const t0 = Date.now();
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_INSPECT_TIMEOUT_MS;

  let stackCleanup: (() => Promise<void>) | null = null;
  let launched: Awaited<ReturnType<typeof launchLocalChromium>> | null = null;
  let terminating = false;
  let cleanupPromise: Promise<void> | null = null;

  const cleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    terminating = true;
    cleanupPromise = (async () => {
      const b = launched?.browser ?? null;
      launched = null;
      if (b) await closeBrowserWithTimeout(b, 4_000);
      const sc = stackCleanup;
      stackCleanup = null;
      if (sc) {
        try { await sc(); } catch { /* ignore */ }
      }
    })();
    return cleanupPromise;
  };

  let signalHandled = false;
  const onSignal = (sig: NodeJS.Signals) => {
    if (signalHandled) return;
    signalHandled = true;
    void cleanup().finally(() => process.exit(sig === 'SIGINT' ? 130 : 143));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const timeoutTimer = setTimeout(() => {
    process.stderr.write(`e2e-console-inspect timed out after ${timeoutMs}ms; tearing down...\n`);
    void cleanup().finally(() => process.exit(124));
  }, timeoutMs);
  timeoutTimer.unref();

  try {
    let baseUrl = opts.existingBaseUrl ?? '';
    let resolvedConsoleDist = '';
    let consoleDistFallback = false;
    let effectiveMode: 'seed' | 'clone' | 'external' = opts.existingBaseUrl ? 'external' : opts.mode;
    let seededIssueWithHtml = SEEDED_HTML_ISSUE_ID;
    let seededPlainIssue = SEEDED_PLAIN_ISSUE_ID;
    let seededTurnTraceMessageId = SEEDED_TRACE_MSG_ID;
    let authHeaders: Record<string, string> | undefined;
    let mutate: EphemeralKernelMutator | undefined;
    let deliverDir: string | undefined;
    let stateDbPath: string | undefined;
    let settingsPath: string | undefined;
    let providerKeysPath: string | undefined;

    if (opts.existingBaseUrl) {
      assertNotProdResource({ baseUrl: opts.existingBaseUrl });
      const distInfo = resolveConsoleDistDirDetailed(repoRoot, opts.consoleDistDir, scrubLiveLeafEnv(process.env));
      resolvedConsoleDist = distInfo.dir ?? '';
      consoleDistFallback = distInfo.fallbackUsed;
    } else {
      const stack = await startEphemeralFullStack({
        mode: opts.mode,
        fromStateDb: opts.fromStateDb,
        consoleDistDir: opts.consoleDistDir,
        repoRoot,
        onRegisterCleanup: (fn) => { stackCleanup = fn; },
      });
      stackCleanup = stack.close;
      if (terminating) {
        await stack.close();
        throw new Error('Inspection aborted by signal during startup');
      }
      baseUrl = stack.baseUrl;
      resolvedConsoleDist = stack.consoleDistDir;
      consoleDistFallback = stack.consoleDistFallback;
      seededIssueWithHtml = stack.seededIssueWithHtml;
      seededPlainIssue = stack.seededPlainIssue;
      seededTurnTraceMessageId = stack.seededTurnTraceMessageId;
      authHeaders = stack.authHeaders;
      mutate = stack.mutate;
      deliverDir = stack.deliverDir;
      stateDbPath = stack.stateDbPath;
      settingsPath = stack.settingsPath;
      providerKeysPath = stack.providerKeysPath;
      effectiveMode = opts.mode;
    }

    launched = await launchLocalChromium({ headless: true, repoRoot });
    if (terminating) {
      await cleanup();
      throw new Error('Inspection aborted by signal during browser launch');
    }
    const browserVersion = typeof launched.browser.version === 'function' ? launched.browser.version() : 'unknown';

    const probeCtx: ProbeContext = {
      browser: launched.browser,
      baseUrl,
      outDir: opts.outDir,
      injectFault: opts.injectFault,
      seededIssueWithHtml,
      seededPlainIssue,
      seededTurnTraceMessageId,
      mode: effectiveMode,
      ...(authHeaders ? { authHeaders } : {}),
      ...(mutate ? { mutate } : {}),
      ...(deliverDir ? { deliverDir } : {}),
      ...(stateDbPath ? { stateDbPath } : {}),
      ...(settingsPath ? { settingsPath } : {}),
      ...(providerKeysPath ? { providerKeysPath } : {}),
      allowUnclonedMedia404: effectiveMode === 'clone',
    };

    const probeResults: ProbeResult[] = [];
    for (const probeId of opts.probes) {
      if (terminating) break;
      probeResults.push(await PROBE_RUNNERS[probeId](probeCtx));
    }

    const screenshots = probeResults.flatMap((p) => p.screenshots ?? []);
    const report: ConsoleInspectReport = {
      schemaVersion: 1,
      passed: !terminating && probeResults.length === opts.probes.length && probeResults.every((p) => p.ok),
      mode: effectiveMode,
      baseUrl,
      consoleDistDir: resolvedConsoleDist,
      consoleDistFallback,
      chromium: {
        executablePath: launched.chromium.executablePath,
        kind: launched.chromium.kind,
        version: browserVersion,
        playwrightModule: launched.modulePath,
      },
      injectFault: opts.injectFault ?? null,
      startedAt: startedAtIso,
      totalMs: Date.now() - t0,
      probes: probeResults,
      screenshots,
    };

    if (opts.outDir && !terminating) {
      fs.mkdirSync(opts.outDir, { recursive: true });
      fs.writeFileSync(path.join(opts.outDir, 'inspect-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }
    return report;
  } finally {
    clearTimeout(timeoutTimer);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await cleanup();
  }
}

/**
 * Fast headless Chromium smoke for pre-promote gates (`scripts/verify-dev-release.ts`).
 */
export async function runFastBrowserSmoke(opts: {
  baseUrl: string;
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onRegisterBrowser?: (browser: any) => void;
}): Promise<{ ok: boolean; durationMs: number; detail: string; probes: ProbeResult[]; chromiumVersion: string }> {
  assertNotProdResource({ baseUrl: opts.baseUrl });
  const t0 = Date.now();
  const launched = await launchLocalChromium({ headless: true, repoRoot: opts.repoRoot ?? REPO_ROOT, env: opts.env });
  opts.onRegisterBrowser?.(launched.browser);
  const chromiumVersion = typeof launched.browser.version === 'function' ? launched.browser.version() : 'unknown';
  try {
    const ctx: ProbeContext = {
      browser: launched.browser,
      baseUrl: opts.baseUrl,
      seededIssueWithHtml: SEEDED_HTML_ISSUE_ID,
      seededPlainIssue: SEEDED_PLAIN_ISSUE_ID,
      seededTurnTraceMessageId: SEEDED_TRACE_MSG_ID,
      mode: 'external',
      allowUnclonedMedia404: true,
    };
    const probeA = await runProbeA(ctx);
    const probeB = await runProbeB(ctx, {
      viewports: [
        { label: '360x800', width: 360, height: 800, isPhone: true },
        { label: '1440x900', width: 1440, height: 900, isPhone: false },
      ],
    });
    const probeL = await runProbeL(ctx);
    const probes = [probeA, probeB, probeL];
    const failed = probes.filter((p) => !p.ok);
    const ok = failed.length === 0;
    const detail = ok
      ? `chromium=${chromiumVersion}: Probe A (${probeA.durationMs}ms: ${probeA.summary}); Probe B (${probeB.durationMs}ms: ${probeB.summary}); Probe L (${probeL.durationMs}ms: ${probeL.summary})`
      : failed.map((p) => `Probe ${p.id}: ${p.failures.join('; ') || p.summary}`).join(' | ');
    return { ok, durationMs: Date.now() - t0, detail, probes, chromiumVersion };
  } finally {
    opts.onRegisterBrowser?.(null);
    await closeBrowserWithTimeout(launched.browser, 4_000);
  }
}

function printHumanSummary(report: ConsoleInspectReport): void {
  const icon = report.passed ? 'PASS' : 'FAIL';
  const fbNote = report.consoleDistFallback ? ', distFallback=true' : '';
  process.stdout.write(`[e2e:console] ${icon} (${report.totalMs}ms, mode=${report.mode}, chromium=${report.chromium.version}${fbNote})\n`);
  for (const p of report.probes) {
    const mark = p.ok ? (p.skipped ? 'SKIP' : 'PASS') : 'FAIL';
    process.stdout.write(`  [${mark}] Probe ${p.id} — ${p.name} (${p.durationMs}ms): ${p.summary}\n`);
    if (!p.ok) {
      for (const f of p.failures) process.stdout.write(`         ! ${f}\n`);
    }
  }
  if (report.screenshots.length > 0) {
    process.stdout.write(`  Screenshots (${report.screenshots.length}): ${report.screenshots.join(', ')}\n`);
  }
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
    const opts = parseInspectArgs(process.argv.slice(2));
    const report = await runConsoleInspection(opts);
    if (opts.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else printHumanSummary(report);
    process.exit(report.passed ? 0 : 1);
  } catch (err) {
    process.stderr.write(`e2e-console-inspect error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
    process.exit(2);
  }
}
