import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  warmCliCatalogs as warmGatewayCliCatalogs,
  type GatewayCliModelsProber,
} from '../../../gateway/src/index.ts';
import {
  resolveLeafRuntimeRoot,
  type DiscoveredHarness,
} from '../../../platform/src/index.ts';
import type { InlineProbeResult } from '../local-inline-probe.ts';
import { readInlineSettings } from './settings-and-backend.ts';
import type { InlineProbeCapabilitiesFn, LocalInlineReadyInfo } from './types.ts';

export const DEFAULT_INLINE_DISCOVERY_DELAY_MS = 400;

export function probeCapabilities(
  env: NodeJS.ProcessEnv,
  checkPi: boolean,
  signal: AbortSignal,
): Promise<InlineProbeResult> {
  return new Promise((resolve, reject) => {
    const extension = new URL(import.meta.url).pathname.endsWith('.ts') ? '.ts' : '.js';
    const siblingUrl = new URL(`./local-inline-probe${extension}`, import.meta.url);
    const parentSiblingUrl = new URL(`../local-inline-probe${extension}`, import.meta.url);
    let workerUrl = fs.existsSync(fileURLToPath(siblingUrl)) ? siblingUrl : parentSiblingUrl;
    if (!fs.existsSync(fileURLToPath(workerUrl))) {
      const runtimeRoot = resolveLeafRuntimeRoot(import.meta.url, '../../../..', env);
      const codeSubdir = extension === '.ts' ? 'src' : 'dist';
      const fallbackPath = path.join(runtimeRoot, 'packages', 'cli', codeSubdir, `local-inline-probe${extension}`);
      if (fs.existsSync(fallbackPath)) workerUrl = pathToFileURL(fallbackPath);
    }
    const worker = new Worker(workerUrl, {
      workerData: { env: { PATH: env.PATH, PATHEXT: env.PATHEXT, LEAF_PI_AI_PATH: env.LEAF_PI_AI_PATH }, checkPi },
      execArgv: [],
    });
    const stop = () => { void worker.terminate(); };
    signal.addEventListener('abort', stop, { once: true });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => {
      signal.removeEventListener('abort', stop);
      reject(new Error('CLI probe exited without reporting capabilities'));
    });
  });
}

export async function waitAbortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  if (!(ms > 0)) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    return !signal.aborted;
  }
  try {
    await delay(ms, undefined, { ref: false, signal });
    return !signal.aborted;
  } catch {
    return false;
  }
}

// Reuse onboarding's sanitized, token-free probe and single-flight cache after leaf.ready.
async function warmCliCatalogs(
  harnesses: readonly DiscoveredHarness[],
  settingsPath: string,
  env: NodeJS.ProcessEnv,
  probeCliModels?: GatewayCliModelsProber,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted || env.LEAF_SKIP_CLI_AUTH_PROBE?.trim() === '1') return;
  const settings = readInlineSettings(settingsPath);
  if (!settings) return;
  await warmGatewayCliCatalogs({ harnesses, settings, env, probeCliModels, signal });
}

export function runStaggeredInlineDiscovery(opts: {
  environmentReady: Promise<void>;
  discoveryDelayMs: number;
  signal: AbortSignal;
  isStopping: () => boolean;
  explicitMockMode: boolean;
  settingsPath: string;
  inlineEnv: NodeJS.ProcessEnv;
  probe?: InlineProbeCapabilitiesFn;
  probeCliModels?: GatewayCliModelsProber;
  harnesses: DiscoveredHarness[];
  warnings: string[];
  noBackendWarning: string;
  checkExecutionBackendConfigured: () => boolean;
  onConfiguredChange: (configured: boolean) => void;
  onStatusChange: (status: LocalInlineReadyInfo['discoveryStatus']) => void;
  warn: (message: string) => void;
}): Promise<void> {
  // Stagger background CLI probe worker & catalog warming past the initial ready window
  // so first-screen HTTP Brotli compression never contends for the libuv threadpool.
  return opts.environmentReady.then(async () => {
    if (!(await waitAbortableDelay(opts.discoveryDelayMs, opts.signal)) || opts.isStopping()) return;
    try {
      const checkPi = !opts.explicitMockMode && readInlineSettings(opts.settingsPath)?.rootRuntime === 'api';
      const result = await (opts.probe ?? probeCapabilities)(opts.inlineEnv, checkPi, opts.signal);
      if (opts.isStopping() || opts.signal.aborted) return;
      opts.harnesses.push(...result.harnesses);
      opts.onStatusChange('complete');
      const configured = opts.checkExecutionBackendConfigured();
      opts.onConfiguredChange(configured);
      if (!configured && !opts.warnings.includes(opts.noBackendWarning)) {
        opts.warn(opts.noBackendWarning);
      }
      if (process.stdout.isTTY && !process.argv.includes('--json')) {
        process.stderr.write(`  Harnesses: ${formatHarnesses(opts.harnesses)}\n`);
      }
      if (!opts.explicitMockMode) {
        await warmCliCatalogs(result.harnesses, opts.settingsPath, opts.inlineEnv, opts.probeCliModels, opts.signal);
      }
      if (opts.isStopping() || opts.signal.aborted) return;
      if (result.missingPi) {
        opts.warn('Configured rootRuntime is "api" but optional package `@earendil-works/pi-ai` is not installed — run `npm install @earendil-works/pi-ai` (or set LEAF_PI_AI_PATH).');
      }
    } catch {
      if (opts.isStopping() || opts.signal.aborted) return;
      opts.onStatusChange('failed');
      opts.warn('Local CLI discovery failed. Run `leaf doctor` to retry.');
    }
  });
}

export function formatHarnesses(harnesses: readonly DiscoveredHarness[]): string {
  return harnesses
    .map((h) => (h.found ? `${h.name} (${h.path})` : `${h.name} (not found)`))
    .join(', ');
}

export function formatLocalReadyBanner(ready: LocalInlineReadyInfo): string {
  const lines = [
    `Leaf Agent (${ready.mode} mode) ready in ${ready.bootMs}ms`,
    `  Console:   ${ready.gateway.url}`,
    `  Data dir:  ${path.dirname(ready.kernel.stateDbPath)}`,
    `  Harnesses: ${formatHarnesses(ready.harnesses) || ready.discoveryStatus}`,
  ];
  for (const warning of ready.warnings) {
    lines.push(`  [WARN] ${warning}`);
  }
  lines.push('Press Ctrl+C to stop.', '');
  return lines.join('\n');
}
