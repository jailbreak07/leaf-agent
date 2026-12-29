#!/usr/bin/env node
// Headless Playwright walkthrough video recorder with production isolation guard,
// optional CSS click-ripple indicator, automatic WebVTT (.vtt) chapter subtitle generation,
// and <1s ffmpeg H.264 yuv420p +faststart / VP9 transcoding with >3.5 MiB size fallback.

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  DELIVERABLE_ARTIFACT_BASE_CSS,
  STATIC_MIME_TYPES,
  isPathWithinOrEqual,
  isProductionResourcePath,
  scrubLiveLeafEnv,
  type ProdResourceKind,
} from '../packages/platform/src/index.ts';
import {
  REPO_ROOT,
  closeBrowserWithTimeout,
  launchLocalChromium,
  resolveMainWorktreeRoot,
} from './lib/playwright-resolver.ts';

export const DEFAULT_WALKTHROUGH_VIEWPORT = Object.freeze({ width: 1280, height: 800 });
export const DEFAULT_WALKTHROUGH_FPS = 15;
export const DEFAULT_WALKTHROUGH_MP4_CRF = 26;
export const DEFAULT_WALKTHROUGH_WEBM_CRF = 34;
export const DEFAULT_WALKTHROUGH_DWELL_MS = 900;
export const DEFAULT_WALKTHROUGH_MAX_BYTES = Math.round(3.5 * 1024 * 1024); // 3,670,016 bytes (3.5 MiB)
export const DEFAULT_WALKTHROUGH_HARD_MAX_BYTES = 4 * 1024 * 1024; // 4,194,304 bytes (4.0 MiB)
export const DEFAULT_WALKTHROUGH_TIMEOUT_MS = 90_000;
export const DEFAULT_BROWSER_CLOSE_TIMEOUT_MS = 4_000;

const FALLBACK_FPS = 10;
const FALLBACK_MAX_WIDTH = 1024;
const FALLBACK_MP4_MIN_CRF = 30;
const FALLBACK_WEBM_MIN_CRF = 40;

const FORBIDDEN_PROD_PORTS = new Set([8787, 8790, 3000]);
const EXTRA_SCRUB_PREFIXES = ['FEISHU_'] as const;

const DIRECT_PROD_ENV_CHECKS: ReadonlyArray<readonly [string, ProdResourceKind]> = [
  ['LEAF_STATE_DB', 'db'],
  ['LEAF_DATA_DIR', 'data_dir'],
  ['LEAF_TRACES_DIR', 'data_dir'],
  ['LEAF_STATE_DIR', 'data_dir'],
  ['LEAF_CTX_STATE_DB', 'db'],
  ['LEAF_CTX_DATA_DIR', 'data_dir'],
  ['LEAF_CTX_TRACES_DIR', 'data_dir'],
  ['LEAF_KERNEL_SOCK', 'socket'],
  ['LEAF_KERNEL_SOCKET', 'socket'],
  ['LEAF_EXECD_SOCK', 'socket'],
];

const ISOLATED_INSTANCE_ENV_KEYS = [
  'LEAF_STATE_DB',
  'LEAF_DATA_DIR',
  'LEAF_TRACES_DIR',
  'LEAF_STATE_DIR',
  'LEAF_KERNEL_SOCK',
  'LEAF_KERNEL_SOCKET',
] as const;

export type WalkthroughVideoFormat = 'mp4' | 'webm';

export interface WalkthroughViewport {
  width: number;
  height: number;
}

export interface WalkthroughStepOptions {
  /** Dwell duration in ms appended at the end of a step block (defaults to recorder `dwellMs`, 900ms). */
  dwellMs?: number;
}

export interface WalkthroughStepFn {
  <T>(label: string, fn: () => Promise<T> | T, opts?: WalkthroughStepOptions): Promise<T>;
  (label: string, opts?: WalkthroughStepOptions): Promise<void>;
}

export interface WalkthroughRunContext {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  context: any;
  step: WalkthroughStepFn;
}

export type WalkthroughRunFn = (ctx: WalkthroughRunContext) => Promise<void> | void;

export interface WalkthroughCue {
  index: number;
  label: string;
  startMs: number;
  endMs: number;
}

export interface WalkthroughProbeInfo {
  codecName: string | null;
  pixFmt: string | null;
  width: number | null;
  height: number | null;
  audioCodecName: string | null;
  formatName: string | null;
  durationSec: number | null;
}

export interface WalkthroughOptions {
  /** Output video path ending in `.mp4` or `.webm` (typically inside `LEAF_DELIVERABLES_DIR` or a temp dir). */
  outFile: string;
  /** Browser viewport dimensions (defaults to `1280x800`). */
  viewport?: WalkthroughViewport;
  /** Target output frame rate (defaults to `15`). */
  fps?: number;
  /** Constant Rate Factor quality setting (defaults to `26` for `.mp4`, `34` for `.webm`). */
  crf?: number;
  /** Default dwell pause in ms at the end of each `step(label, fn)` block (defaults to `900`). */
  dwellMs?: number;
  /** Soft byte budget; exceeding triggers automatic Pass 2 downgrade re-encode (defaults to `3.5 MiB`). */
  maxBytes?: number;
  /** Hard byte ceiling after Pass 2 downgrade when `allowLarge` is not set (defaults to `4.0 MiB` or `maxBytes * (4 / 3.5)`). */
  hardMaxBytes?: number;
  /** Allow final output exceeding `hardMaxBytes` without throwing (defaults to `false`). */
  allowLarge?: boolean;
  /** Inject lightweight CSS pointer/click ripple ring (`#176444`; defaults to `true`). */
  highlightClicks?: boolean;
  /** Render subtle corner step caption badge inside the DOM during recording (defaults to `false`). */
  showStepOverlay?: boolean;
  /** Optional narration audio track (`.mp3`, `.wav`, `.m4a`, `.ogg`, `.aac`, `.flac`) muxed with `-shortest`. */
  audioFile?: string;
  /** Emit sibling `<slug>.vtt` WebVTT subtitles (defaults to `true` whenever at least one `step()` is recorded). */
  writeVtt?: boolean;
  /** Explicit `.vtt` file destination (defaults to `<outFile without video ext>.vtt`). */
  vttFile?: string;
  /** Optional target base URL pre-checked against production ports and external-host rules. */
  baseUrl?: string;
  /** Permit navigating to non-loopback external HTTP(S) URLs (defaults to `false`). */
  allowExternalUrls?: boolean;
  /** Overall recording + transcoding timeout in ms (defaults to `90_000`). */
  timeoutMs?: number;
  /** Environment inspected by isolation checks and scrubbed before spawning child processes. */
  env?: NodeJS.ProcessEnv;
  /** Repository root used for workspace browser discovery and repo `./deliverables/` guard. */
  repoRoot?: string;
  /** Optional explicit Playwright browser cache directory. */
  browsersPath?: string;
  /** Optional explicit Playwright module entrypoint path. */
  playwrightModulePath?: string;
  /** Optional explicit Chromium executable path. */
  chromiumExecutablePath?: string;
  /** Optional explicit `ffmpeg` executable path (defaults to `/usr/bin/ffmpeg` or `ffmpeg`). */
  ffmpegPath?: string;
  /** Optional explicit `ffprobe` executable path (defaults to `/usr/bin/ffprobe` or `ffprobe`). */
  ffprobePath?: string;
  /** Optional cancellation signal. */
  signal?: AbortSignal;
}

export interface WalkthroughResult {
  outFile: string;
  vttFile: string | null;
  format: WalkthroughVideoFormat;
  bytes: number;
  pass1Bytes: number;
  rawWebmBytes: number;
  downgraded: boolean;
  viewport: WalkthroughViewport;
  fps: number;
  effectiveFps: number;
  effectiveCrf: number;
  cues: WalkthroughCue[];
  probe: WalkthroughProbeInfo | null;
  /** Signed difference `Math.round(probe.durationSec * 1000) - timings.recordMs`, or `null` when probe duration is unavailable. */
  durationDriftMs: number | null;
  timings: {
    recordMs: number;
    transcodeMs: number;
    totalMs: number;
  };
  chromium: {
    executablePath: string | null;
    browsersPath: string | null;
    kind: string | null;
    version: string;
    playwrightModule: string;
  };
}

export interface ExecFileRunnerOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export type ExecFileRunner = (
  bin: string,
  args: readonly string[],
  opts?: ExecFileRunnerOptions,
) => Buffer | string;

export interface WalkthroughDeps {
  launchChromium?: typeof launchLocalChromium;
  closeBrowser?: typeof closeBrowserWithTimeout;
  execFile?: ExecFileRunner;
  browserCloseTimeoutMs?: number;
}

export interface WalkthroughIsolationCheckInput {
  env?: NodeJS.ProcessEnv;
  outFile?: string;
  vttFile?: string | null;
  audioFile?: string;
  baseUrl?: string;
  allowExternalUrls?: boolean;
  repoRoot?: string;
}

function defaultExecFileRunner(
  bin: string,
  args: readonly string[],
  opts: ExecFileRunnerOptions = {},
): Buffer {
  return execFileSync(bin, [...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: opts.env,
    timeout: opts.timeoutMs ?? 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function resolveSystemBinary(explicit: string | undefined, envVal: string | undefined, usrBinPath: string, fallbackName: string): string {
  const chosen = explicit?.trim() || envVal?.trim() || '';
  if (chosen) return chosen;
  try {
    fs.accessSync(usrBinPath, process.platform === 'win32' ? fs.constants.R_OK : fs.constants.X_OK);
    return usrBinPath;
  } catch {
    return fallbackName;
  }
}

export function buildScrubbedWalkthroughEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean = scrubLiveLeafEnv(baseEnv, [], [...EXTRA_SCRUB_PREFIXES]);
  delete clean.NODE_TEST_CONTEXT;
  delete clean.CODEX_THREAD_ID;
  delete clean.CODEX_SESSION_ID;
  return clean;
}

function collectProtectedDotConfigDirs(env: NodeJS.ProcessEnv): string[] {
  const dirs: string[] = [];
  const envHome = env.HOME?.trim() || env.USERPROFILE?.trim() || '';
  if (envHome && !envHome.startsWith('/dev/shm/')) {
    dirs.push(path.resolve(envHome, '.config'));
  }
  try {
    const passwdHome = os.userInfo().homedir?.trim();
    if (passwdHome && !passwdHome.startsWith('/dev/shm/')) {
      dirs.push(path.resolve(passwdHome, '.config'));
    }
  } catch {
    /* ignore missing passwd entry */
  }
  return [...new Set(dirs)];
}

function assertNotProtectedConfigPath(targetPath: string, label: string, env: NodeJS.ProcessEnv): void {
  const resolved = path.resolve(targetPath);
  for (const cfgDir of collectProtectedDotConfigDirs(env)) {
    if (isPathWithinOrEqual(resolved, cfgDir)) {
      throw new Error(
        `[WALKTHROUGH_PROD_GUARD_BLOCKED] Refusing to access protected host config directory for ${label}: "${resolved}"`,
      );
    }
  }
}

function assertNotRepoRelativeDeliverablesPath(targetPath: string, label: string, repoRoot: string): void {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedRepo = path.resolve(repoRoot);
  const mainRoot = resolveMainWorktreeRoot(resolvedRepo);
  for (const root of [resolvedRepo, mainRoot]) {
    if (!root) continue;
    const repoDeliverablesDir = path.join(root, 'deliverables');
    if (isPathWithinOrEqual(resolvedTarget, repoDeliverablesDir)) {
      throw new Error(
        `[WALKTHROUGH_INVALID_OUT_FILE] Refusing to write ${label} inside repository/worktree "./deliverables/" ("${resolvedTarget}"). ` +
          `Write deliverables only to your injected LEAF_DELIVERABLES_DIR (<persistentWorkDir>/deliverables/<Ixxxx>/) or a temporary directory.`,
      );
    }
  }
}

export function assertSafeWalkthroughUrl(
  rawUrl: string,
  opts: { allowExternalUrls?: boolean; env?: NodeJS.ProcessEnv } = {},
): void {
  const trimmed = rawUrl.trim();
  if (!trimmed) return;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return;
  }

  const proto = parsed.protocol.toLowerCase();
  if (proto === 'about:' || proto === 'data:' || proto === 'blob:') {
    return;
  }

  const env = opts.env ?? process.env;
  if (proto === 'file:') {
    let filePath: string;
    try {
      filePath = fileURLToPath(parsed);
    } catch {
      filePath = decodeURIComponent(parsed.pathname);
    }
    if (isProductionResourcePath(filePath, 'path')) {
      throw new Error(
        `[WALKTHROUGH_PROD_GUARD_BLOCKED] Refusing to load production file URL in walkthrough recorder: "${trimmed}"`,
      );
    }
    assertNotProtectedConfigPath(filePath, 'file URL', env);
    return;
  }

  if (proto === 'http:' || proto === 'https:' || proto === 'ws:' || proto === 'wss:') {
    const host = parsed.hostname.toLowerCase();
    const isLoopback =
      host === '127.0.0.1' ||
      host === 'localhost' ||
      host === '::1' ||
      host === '[::1]';
    if (isLoopback) {
      const defaultPort = proto === 'https:' || proto === 'wss:' ? 443 : 80;
      const port = Number(parsed.port || defaultPort);
      if (FORBIDDEN_PROD_PORTS.has(port)) {
        throw new Error(
          `[WALKTHROUGH_PROD_GUARD_BLOCKED] Refusing to connect walkthrough recorder to production port ${port} ("${trimmed}"). ` +
            `Start an isolated ephemeral server on a temporary port instead.`,
        );
      }
      return;
    }
    if (opts.allowExternalUrls !== true) {
      throw new Error(
        `[WALKTHROUGH_EXTERNAL_URL_BLOCKED] Refusing non-loopback navigation "${trimmed}" by default. ` +
          `Use a local static fixture / ephemeral loopback server, or pass allowExternalUrls: true when explicitly authorized.`,
      );
    }
  }
}

/**
 * Enforces production isolation invariants before launching
 * any headless browser or transcoding subprocess.
 */
export function assertWalkthroughIsolation(input: WalkthroughIsolationCheckInput = {}): void {
  const env = input.env ?? process.env;
  const repoRoot = input.repoRoot ?? REPO_ROOT;

  for (const [key, kind] of DIRECT_PROD_ENV_CHECKS) {
    const rawVal = env[key]?.trim();
    if (!rawVal) continue;
    if (isProductionResourcePath(rawVal, kind)) {
      throw new Error(
        `[WALKTHROUGH_PROD_GUARD_BLOCKED] Refusing to run walkthrough recorder with ${key} pointing to production ${kind} "${rawVal}". ` +
          `Isolate LEAF_STATE_DB / LEAF_DATA_DIR / LEAF_TRACES_DIR / LEAF_KERNEL_SOCK to a temporary directory and unset LEAF_CTX_PROXY_SOCK / LEAF_CTX_STATE_DB / LEAF_CTX_DATA_DIR / LEAF_CTX_TRACES_DIR.`,
      );
    }
  }

  const hasExplicitInstanceOverride = ISOLATED_INSTANCE_ENV_KEYS.some((key) => Boolean(env[key]?.trim()));
  const proxySock = env.LEAF_CTX_PROXY_SOCK?.trim() || '';
  if (hasExplicitInstanceOverride && proxySock) {
    throw new Error(
      `[WALKTHROUGH_PROD_GUARD_BLOCKED] Refusing to run with LEAF_CTX_PROXY_SOCK="${proxySock}" while isolated LEAF_STATE_DB/LEAF_KERNEL_SOCK is set. ` +
        `Unset LEAF_CTX_PROXY_SOCK so child processes cannot route back to the live proxy.`,
    );
  }

  for (const [label, filePath] of [
    ['outFile', input.outFile],
    ['vttFile', input.vttFile ?? undefined],
    ['audioFile', input.audioFile],
  ] as const) {
    const raw = filePath?.trim();
    if (!raw) continue;
    if (isProductionResourcePath(raw, 'path')) {
      throw new Error(
        `[WALKTHROUGH_PROD_GUARD_BLOCKED] Refusing to touch production path for ${label}: "${path.resolve(raw)}"`,
      );
    }
    assertNotProtectedConfigPath(raw, label, env);
  }

  if (input.outFile?.trim()) {
    assertNotRepoRelativeDeliverablesPath(input.outFile, 'outFile', repoRoot);
  }
  if (input.vttFile?.trim()) {
    assertNotRepoRelativeDeliverablesPath(input.vttFile, 'vttFile', repoRoot);
  }
  if (input.baseUrl?.trim()) {
    assertSafeWalkthroughUrl(input.baseUrl, {
      allowExternalUrls: input.allowExternalUrls,
      env,
    });
  }
}

export function inferVideoFormat(outFile: string): WalkthroughVideoFormat {
  const ext = path.extname(outFile).toLowerCase();
  if (ext === '.mp4') return 'mp4';
  if (ext === '.webm') return 'webm';
  throw new Error(
    `[WALKTHROUGH_INVALID_OUT_FILE] Unsupported output extension "${ext || '(none)'}" for "${outFile}" (expected .mp4 or .webm)`,
  );
}

export function deriveSiblingVttPath(outFile: string): string {
  const resolved = path.resolve(outFile);
  const ext = path.extname(resolved);
  return `${resolved.slice(0, resolved.length - ext.length)}.vtt`;
}

export function formatWebVttTimestamp(ms: number): string {
  const clamped = Math.max(0, Math.round(Number.isFinite(ms) ? ms : 0));
  const totalSeconds = Math.floor(clamped / 1000);
  const millis = clamped % 1000;
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const pad3 = (n: number) => String(n).padStart(3, '0');
  if (hours > 0) {
    return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}.${pad3(millis)}`;
  }
  return `${pad2(minutes)}:${pad2(seconds)}.${pad3(millis)}`;
}

export function sanitizeWebVttCueLabel(rawLabel: string): string {
  const collapsed = rawLabel
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' · ')
    .replace(/-->/g, '→')
    .trim();
  return collapsed || 'Step';
}

interface RawRecordedStep {
  label: string;
  startMs: number;
  endMs: number | null;
}

const TAIL_SNAP_EXACT_MS = 400;
const TAIL_EXTENSION_CAP_MS = 600;

export function normalizeWalkthroughCues(
  rawSteps: readonly RawRecordedStep[],
  totalDurationMs?: number | null,
): WalkthroughCue[] {
  if (rawSteps.length === 0) return [];
  const hasValidTotal = typeof totalDurationMs === 'number' && Number.isFinite(totalDurationMs) && totalDurationMs > 0;
  const cues: WalkthroughCue[] = [];
  let cursorMs = 0;

  for (let i = 0; i < rawSteps.length; i += 1) {
    const item = rawSteps[i]!;
    const nextItem = rawSteps[i + 1];
    let startMs = Math.max(cursorMs, Math.round(item.startMs));
    if (i === 0 && startMs <= 350) {
      startMs = 0;
    }

    let rawEnd = item.endMs !== null
      ? Math.round(item.endMs)
      : nextItem
        ? Math.round(nextItem.startMs)
        : hasValidTotal
          ? Math.round(totalDurationMs!)
          : startMs + DEFAULT_WALKTHROUGH_DWELL_MS;

    // Snap small inter-step scheduling gaps (< 120ms) so chapter pills form a seamless timeline.
    if (nextItem) {
      const nextStart = Math.round(nextItem.startMs);
      if (nextStart >= startMs + 50 && Math.abs(nextStart - rawEnd) <= 120) {
        rawEnd = nextStart;
      }
    } else if (hasValidTotal && item.endMs !== null) {
      const roundedTotal = Math.round(totalDurationMs!);
      const tailGap = roundedTotal - rawEnd;
      if (roundedTotal >= startMs + 50 && tailGap > 0) {
        // Snap small codec/muxer quantization gaps (<= 400ms) flush to the video end,
        // and smoothly ease larger static tail flush drift up to a 600ms cap so the
        // final chapter cue never stretches >= 1s over a static tail frame.
        const smoothExtension =
          tailGap <= TAIL_SNAP_EXACT_MS
            ? tailGap
            : Math.min(
                TAIL_EXTENSION_CAP_MS,
                TAIL_SNAP_EXACT_MS + Math.round((tailGap - TAIL_SNAP_EXACT_MS) * 0.25),
              );
        rawEnd = Math.min(roundedTotal, rawEnd + smoothExtension);
      }
    }

    if (hasValidTotal) {
      const roundedTotal = Math.round(totalDurationMs!);
      if (startMs >= roundedTotal) {
        startMs = Math.max(cursorMs, Math.max(0, roundedTotal - 50));
      }
      rawEnd = Math.min(rawEnd, Math.max(startMs + 50, roundedTotal));
    }

    const endMs = Math.max(startMs + 50, rawEnd);
    cursorMs = endMs;
    cues.push({
      index: i + 1,
      label: sanitizeWebVttCueLabel(item.label),
      startMs,
      endMs,
    });
  }

  return cues;
}

export function buildWebVtt(cues: readonly WalkthroughCue[]): string {
  const blocks = ['WEBVTT'];
  for (let i = 0; i < cues.length; i += 1) {
    const cue = cues[i]!;
    const idx = cue.index ?? i + 1;
    const start = formatWebVttTimestamp(cue.startMs);
    const end = formatWebVttTimestamp(Math.max(cue.startMs + 1, cue.endMs));
    const label = sanitizeWebVttCueLabel(cue.label);
    blocks.push(`${idx}\n${start} --> ${end}\n${label}`);
  }
  return `${blocks.join('\n\n')}\n`;
}

const CLICK_RIPPLE_INIT_SOURCE = `(() => {
  if (typeof window === 'undefined') return;
  const STYLE_ID = '__leaf_walkthrough_ripple_style__';
  const ensureStyle = () => {
    const root = document.head || document.documentElement;
    if (!root || document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.setAttribute('data-leaf-walkthrough-style', '1');
    style.textContent = [
      '@keyframes __leaf_walkthrough_ripple {',
      '  0% { transform: scale(0.42); opacity: 0.96; }',
      '  65% { opacity: 0.55; }',
      '  100% { transform: scale(1.9); opacity: 0; }',
      '}',
      '@keyframes __leaf_walkthrough_focus_ring {',
      '  0% { transform: scale(0.985); opacity: 0.96; }',
      '  35% { transform: scale(1.015); opacity: 0.88; }',
      '  100% { transform: scale(1.035); opacity: 0; }',
      '}',
      '[data-leaf-walkthrough-ripple] {',
      '  position: fixed;',
      '  width: 28px;',
      '  height: 28px;',
      '  margin-left: -14px;',
      '  margin-top: -14px;',
      '  border-radius: 9999px;',
      '  border: 2.5px solid #176444;',
      '  background: rgba(23, 100, 68, 0.16);',
      '  box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.88);',
      '  pointer-events: none;',
      '  z-index: 2147483647;',
      '  animation: __leaf_walkthrough_ripple 340ms cubic-bezier(0.16, 1, 0.3, 1) forwards;',
      '}',
      '[data-leaf-walkthrough-focus-ring] {',
      '  position: fixed;',
      '  box-sizing: border-box;',
      '  border: 2.5px solid #176444;',
      '  background: rgba(23, 100, 68, 0.10);',
      '  box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.88), 0 0 0 5px rgba(23, 100, 68, 0.22);',
      '  pointer-events: none;',
      '  z-index: 2147483647;',
      '  animation: __leaf_walkthrough_focus_ring 460ms cubic-bezier(0.16, 1, 0.3, 1) forwards;',
      '}',
      '[data-leaf-walkthrough-hud] {',
      '  position: fixed;',
      '  left: 16px;',
      '  bottom: 16px;',
      '  max-width: min(72vw, 680px);',
      '  padding: 6px 12px;',
      '  border-radius: 9999px;',
      '  background: rgba(18, 24, 21, 0.82);',
      '  color: #f7faf8;',
      '  font: 500 13px/1.35 system-ui, -apple-system, sans-serif;',
      '  letter-spacing: 0.01em;',
      '  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.18);',
      '  pointer-events: none;',
      '  z-index: 2147483646;',
      '  white-space: nowrap;',
      '  overflow: hidden;',
      '  text-overflow: ellipsis;',
      '}',
    ].join('\\n');
    root.appendChild(style);
  };

  const spawnRipple = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    ensureStyle();
    const host = document.body || document.documentElement;
    if (!host) return;
    const ring = document.createElement('div');
    ring.setAttribute('data-leaf-walkthrough-ripple', '1');
    ring.style.left = Math.round(x) + 'px';
    ring.style.top = Math.round(y) + 'px';
    host.appendChild(ring);
    window.__leafWalkthroughRippleCount = (window.__leafWalkthroughRippleCount || 0) + 1;
    const remove = () => {
      try { ring.remove(); } catch {}
    };
    ring.addEventListener('animationend', remove, { once: true });
    setTimeout(remove, 420);
  };

  const spawnFocusRing = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return;
    const r = el.getBoundingClientRect();
    if (!Number.isFinite(r.left) || !Number.isFinite(r.top) || r.width <= 0 || r.height <= 0) return;
    ensureStyle();
    const host = document.body || document.documentElement;
    if (!host) return;
    const ring = document.createElement('div');
    ring.setAttribute('data-leaf-walkthrough-focus-ring', '1');
    const pad = 3;
    ring.style.left = Math.round(r.left - pad) + 'px';
    ring.style.top = Math.round(r.top - pad) + 'px';
    ring.style.width = Math.round(r.width + pad * 2) + 'px';
    ring.style.height = Math.round(r.height + pad * 2) + 'px';
    const cs = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(el) : null;
    ring.style.borderRadius = cs && cs.borderRadius && cs.borderRadius !== '0px' ? cs.borderRadius : '8px';
    host.appendChild(ring);
    window.__leafWalkthroughFocusRingCount = (window.__leafWalkthroughFocusRingCount || 0) + 1;
    window.__leafWalkthroughRippleCount = (window.__leafWalkthroughRippleCount || 0) + 1;
    const remove = () => {
      try { ring.remove(); } catch {}
    };
    ring.addEventListener('animationend', remove, { once: true });
    setTimeout(remove, 540);
  };

  window.__leafSetWalkthroughHud = (text) => {
    ensureStyle();
    const id = '__leaf_walkthrough_hud__';
    let hud = document.getElementById(id);
    if (!text) {
      if (hud) hud.remove();
      return;
    }
    const host = document.body || document.documentElement;
    if (!host) return;
    if (!hud) {
      hud = document.createElement('div');
      hud.id = id;
      hud.setAttribute('data-leaf-walkthrough-hud', '1');
      host.appendChild(hud);
    }
    hud.textContent = String(text);
  };

  if (window.__leafWalkthroughRippleInstalled) {
    ensureStyle();
    return;
  }
  window.__leafWalkthroughRippleInstalled = true;
  let lastPointerDownTs = -1000;

  window.addEventListener('pointerdown', (ev) => {
    lastPointerDownTs = performance.now();
    spawnRipple(ev.clientX, ev.clientY);
  }, { capture: true, passive: true });

  window.addEventListener('click', (ev) => {
    if (performance.now() - lastPointerDownTs <= 260) return;
    let x = ev.clientX;
    let y = ev.clientY;
    if ((!x && !y) && ev.target && typeof ev.target.getBoundingClientRect === 'function') {
      const r = ev.target.getBoundingClientRect();
      x = r.left + r.width / 2;
      y = r.top + r.height / 2;
    }
    spawnRipple(x, y);
  }, { capture: true, passive: true });

  window.addEventListener('change', (ev) => {
    const rawTarget = (typeof ev.composedPath === 'function' ? ev.composedPath()[0] : null) || ev.target;
    if (!rawTarget || typeof rawTarget.tagName !== 'string' || rawTarget.tagName.toUpperCase() !== 'SELECT') return;
    spawnFocusRing(rawTarget);
  }, { capture: true, passive: true });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ensureStyle, { once: true });
  } else {
    ensureStyle();
  }
})();`;

export interface TranscodeVideoOptions {
  rawWebmPath: string;
  outFile: string;
  stagingDir: string;
  format: WalkthroughVideoFormat;
  fps: number;
  crf: number;
  maxWidth: number;
  maxBytes: number;
  hardMaxBytes: number;
  allowLarge: boolean;
  audioFile?: string;
  ffmpegPath: string;
  ffprobePath: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  execFile?: ExecFileRunner;
}

export interface TranscodeVideoResult {
  bytes: number;
  pass1Bytes: number;
  downgraded: boolean;
  effectiveFps: number;
  effectiveCrf: number;
  transcodeMs: number;
  probe: WalkthroughProbeInfo | null;
}

export function buildFfmpegTranscodeArgs(params: {
  rawWebmPath: string;
  targetPath: string;
  format: WalkthroughVideoFormat;
  fps: number;
  crf: number;
  maxWidth: number;
  audioFile?: string;
}): string[] {
  const vf = `fps=${params.fps},scale='trunc(min(${params.maxWidth},iw)/2)*2':-2:flags=lanczos`;
  const args: string[] = ['-y', '-i', params.rawWebmPath];
  if (params.audioFile) {
    args.push('-i', params.audioFile, '-map', '0:v:0', '-map', '1:a:0');
  }
  args.push('-vf', vf);

  if (params.format === 'mp4') {
    args.push(
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      String(params.crf),
      '-tune',
      'stillimage',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
    );
    if (params.audioFile) {
      args.push('-c:a', 'aac', '-b:a', '64k', '-shortest');
    } else {
      args.push('-an');
    }
  } else {
    args.push(
      '-c:v',
      'libvpx-vp9',
      '-b:v',
      '0',
      '-crf',
      String(params.crf),
      '-deadline',
      'good',
      '-cpu-used',
      '4',
      '-row-mt',
      '1',
      '-pix_fmt',
      'yuv420p',
    );
    if (params.audioFile) {
      args.push('-c:a', 'libopus', '-b:a', '64k', '-shortest');
    } else {
      args.push('-an');
    }
  }

  args.push(params.targetPath);
  return args;
}

export function probeEncodedVideo(
  filePath: string,
  ffprobePath: string,
  env: NodeJS.ProcessEnv,
  execRunner: ExecFileRunner = defaultExecFileRunner,
): WalkthroughProbeInfo | null {
  try {
    const raw = execRunner(
      ffprobePath,
      [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type,codec_name,pix_fmt,width,height:format=format_name,duration',
        '-of',
        'json',
        filePath,
      ],
      { env, timeoutMs: 15_000 },
    );
    const parsed = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')) as {
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        pix_fmt?: string;
        width?: number;
        height?: number;
      }>;
      format?: {
        format_name?: string;
        duration?: string | number;
      };
    };
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const videoStream = streams.find((s) => s.codec_type === 'video') ?? streams[0];
    const audioStream = streams.find((s) => s.codec_type === 'audio');
    const rawDur = parsed.format?.duration;
    const durationNum = typeof rawDur === 'number' ? rawDur : typeof rawDur === 'string' ? Number(rawDur) : NaN;
    return {
      codecName: typeof videoStream?.codec_name === 'string' ? videoStream.codec_name : null,
      pixFmt: typeof videoStream?.pix_fmt === 'string' ? videoStream.pix_fmt : null,
      width: typeof videoStream?.width === 'number' ? videoStream.width : null,
      height: typeof videoStream?.height === 'number' ? videoStream.height : null,
      audioCodecName: typeof audioStream?.codec_name === 'string' ? audioStream.codec_name : null,
      formatName: typeof parsed.format?.format_name === 'string' ? parsed.format.format_name : null,
      durationSec: Number.isFinite(durationNum) && durationNum >= 0 ? durationNum : null,
    };
  } catch {
    return null;
  }
}

function publishFileAtomicallySync(srcFile: string, destFile: string): void {
  const destDir = path.dirname(destFile);
  fs.mkdirSync(destDir, { recursive: true });
  const atomicTmp = path.join(
    destDir,
    `.${path.basename(destFile)}.walkthrough-tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
  );
  try {
    fs.copyFileSync(srcFile, atomicTmp);
    fs.renameSync(atomicTmp, destFile);
  } finally {
    if (fs.existsSync(atomicTmp)) {
      try {
        fs.rmSync(atomicTmp, { force: true });
      } catch {
        /* ignore cleanup failure */
      }
    }
  }
}

function writeTextAtomicallySync(destFile: string, content: string): void {
  const destDir = path.dirname(destFile);
  fs.mkdirSync(destDir, { recursive: true });
  const atomicTmp = path.join(
    destDir,
    `.${path.basename(destFile)}.walkthrough-tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
  );
  try {
    fs.writeFileSync(atomicTmp, content, 'utf8');
    fs.renameSync(atomicTmp, destFile);
  } finally {
    if (fs.existsSync(atomicTmp)) {
      try {
        fs.rmSync(atomicTmp, { force: true });
      } catch {
        /* ignore cleanup failure */
      }
    }
  }
}

export function transcodeWalkthroughVideo(opts: TranscodeVideoOptions): TranscodeVideoResult {
  const execRunner = opts.execFile ?? defaultExecFileRunner;
  const timeoutMs = opts.timeoutMs ?? 60_000;
  if (opts.audioFile) {
    if (!fs.existsSync(opts.audioFile) || !fs.statSync(opts.audioFile).isFile()) {
      throw new Error(`[WALKTHROUGH_AUDIO_NOT_FOUND] Audio file does not exist: "${opts.audioFile}"`);
    }
  }

  const t0 = performance.now();
  const ext = opts.format === 'mp4' ? '.mp4' : '.webm';
  const pass1Path = path.join(opts.stagingDir, `encoded-pass1${ext}`);
  const pass1Args = buildFfmpegTranscodeArgs({
    rawWebmPath: opts.rawWebmPath,
    targetPath: pass1Path,
    format: opts.format,
    fps: opts.fps,
    crf: opts.crf,
    maxWidth: opts.maxWidth,
    audioFile: opts.audioFile,
  });
  execRunner(opts.ffmpegPath, pass1Args, { env: opts.env, timeoutMs });
  if (!fs.existsSync(pass1Path)) {
    throw new Error(`[WALKTHROUGH_TRANSCODE_FAILED] ffmpeg exited without producing "${pass1Path}"`);
  }
  const pass1Bytes = fs.statSync(pass1Path).size;
  if (pass1Bytes <= 0) {
    throw new Error(`[WALKTHROUGH_TRANSCODE_FAILED] ffmpeg produced an empty 0-byte output at "${pass1Path}"`);
  }

  let chosenPath = pass1Path;
  let finalBytes = pass1Bytes;
  let downgraded = false;
  let effectiveFps = opts.fps;
  let effectiveCrf = opts.crf;

  if (pass1Bytes > opts.maxBytes) {
    downgraded = true;
    effectiveFps = Math.min(opts.fps, FALLBACK_FPS);
    effectiveCrf =
      opts.format === 'mp4'
        ? Math.max(opts.crf + 4, FALLBACK_MP4_MIN_CRF)
        : Math.max(opts.crf + 6, FALLBACK_WEBM_MIN_CRF);
    const fallbackWidth = Math.min(opts.maxWidth, FALLBACK_MAX_WIDTH);
    const pass2Path = path.join(opts.stagingDir, `encoded-pass2${ext}`);
    const pass2Args = buildFfmpegTranscodeArgs({
      rawWebmPath: opts.rawWebmPath,
      targetPath: pass2Path,
      format: opts.format,
      fps: effectiveFps,
      crf: effectiveCrf,
      maxWidth: fallbackWidth,
      audioFile: opts.audioFile,
    });
    execRunner(opts.ffmpegPath, pass2Args, { env: opts.env, timeoutMs });
    if (!fs.existsSync(pass2Path)) {
      throw new Error(`[WALKTHROUGH_TRANSCODE_FAILED] ffmpeg Pass 2 exited without producing "${pass2Path}"`);
    }
    const pass2Bytes = fs.statSync(pass2Path).size;
    if (pass2Bytes > 0 && pass2Bytes <= pass1Bytes) {
      chosenPath = pass2Path;
      finalBytes = pass2Bytes;
    }
  }

  if (finalBytes > opts.hardMaxBytes && !opts.allowLarge) {
    throw new Error(
      `[WALKTHROUGH_MAX_BYTES_EXCEEDED] Encoded walkthrough video is ${finalBytes} bytes ` +
        `(exceeds hard limit ${opts.hardMaxBytes} bytes after ${downgraded ? 'downgrade Pass 2' : 'Pass 1'}). ` +
        `Split the walkthrough into shorter 10-30s focused clips or pass allowLarge: true / --allow-large.`,
    );
  }

  publishFileAtomicallySync(chosenPath, opts.outFile);
  const transcodeMs = Math.round(performance.now() - t0);
  const probe = probeEncodedVideo(opts.outFile, opts.ffprobePath, opts.env, execRunner);

  return {
    bytes: finalBytes,
    pass1Bytes,
    downgraded,
    effectiveFps,
    effectiveCrf,
    transcodeMs,
    probe,
  };
}

function validatePositiveInt(value: number, name: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}: expected integer in [${min}, ${max}], got ${String(value)}`);
  }
  return value;
}

/**
 * Records a headless Playwright UI walkthrough into a compact H.264 `yuv420p +faststart` `.mp4`
 * (or VP9 `.webm`) alongside an automatic W3C WebVTT (`<slug>.vtt`) chapter subtitle file.
 */
export async function recordWalkthrough(
  opts: WalkthroughOptions,
  run: WalkthroughRunFn,
  deps: WalkthroughDeps = {},
): Promise<WalkthroughResult> {
  if (!opts || typeof opts.outFile !== 'string' || !opts.outFile.trim()) {
    throw new Error('[WALKTHROUGH_INVALID_OUT_FILE] opts.outFile is required');
  }
  if (typeof run !== 'function') {
    throw new Error('recordWalkthrough requires a callback function ({ page, step, context }) => ...');
  }

  const totalStart = performance.now();
  const baseEnv = opts.env ?? process.env;
  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : REPO_ROOT;
  const outFile = path.resolve(opts.outFile.trim());
  const format = inferVideoFormat(outFile);
  const resolvedVttCandidate = opts.vttFile?.trim() ? path.resolve(opts.vttFile.trim()) : deriveSiblingVttPath(outFile);
  const audioFile = opts.audioFile?.trim() ? path.resolve(opts.audioFile.trim()) : undefined;

  assertWalkthroughIsolation({
    env: baseEnv,
    outFile,
    vttFile: opts.writeVtt === false ? null : resolvedVttCandidate,
    audioFile,
    baseUrl: opts.baseUrl,
    allowExternalUrls: opts.allowExternalUrls,
    repoRoot,
  });

  const viewport: WalkthroughViewport = {
    width: validatePositiveInt(opts.viewport?.width ?? DEFAULT_WALKTHROUGH_VIEWPORT.width, 'viewport.width', 240, 3840),
    height: validatePositiveInt(opts.viewport?.height ?? DEFAULT_WALKTHROUGH_VIEWPORT.height, 'viewport.height', 240, 2160),
  };
  const fps = validatePositiveInt(opts.fps ?? DEFAULT_WALKTHROUGH_FPS, 'fps', 1, 60);
  const defaultCrf = format === 'mp4' ? DEFAULT_WALKTHROUGH_MP4_CRF : DEFAULT_WALKTHROUGH_WEBM_CRF;
  const crf = validatePositiveInt(opts.crf ?? defaultCrf, 'crf', 0, 63);
  const dwellMs = validatePositiveInt(opts.dwellMs ?? DEFAULT_WALKTHROUGH_DWELL_MS, 'dwellMs', 0, 30_000);
  const maxBytes = validatePositiveInt(opts.maxBytes ?? DEFAULT_WALKTHROUGH_MAX_BYTES, 'maxBytes', 256, 512 * 1024 * 1024);
  const defaultHardMaxBytes =
    opts.maxBytes === undefined
      ? DEFAULT_WALKTHROUGH_HARD_MAX_BYTES
      : Math.max(maxBytes, Math.round(maxBytes * (4 / 3.5)));
  const hardMaxBytes = validatePositiveInt(
    opts.hardMaxBytes ?? defaultHardMaxBytes,
    'hardMaxBytes',
    maxBytes,
    1024 * 1024 * 1024,
  );
  const allowLarge = opts.allowLarge === true;
  const highlightClicks = opts.highlightClicks !== false;
  const showStepOverlay = opts.showStepOverlay === true;
  const timeoutMs = validatePositiveInt(opts.timeoutMs ?? DEFAULT_WALKTHROUGH_TIMEOUT_MS, 'timeoutMs', 1_000, 600_000);

  const launchChromium = deps.launchChromium ?? launchLocalChromium;
  const closeBrowser = deps.closeBrowser ?? closeBrowserWithTimeout;
  const browserCloseTimeoutMs = deps.browserCloseTimeoutMs ?? DEFAULT_BROWSER_CLOSE_TIMEOUT_MS;
  const scrubbedEnv = buildScrubbedWalkthroughEnv(baseEnv);

  // Preserve non-Leaf Playwright discovery overrides if provided in baseEnv.
  for (const pwKey of [
    'PLAYWRIGHT_BROWSERS_PATH',
    'PLAYWRIGHT_MODULE',
    'PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH',
    'FFMPEG_PATH',
    'FFPROBE_PATH',
  ] as const) {
    if (typeof baseEnv[pwKey] === 'string' && baseEnv[pwKey]!.trim()) {
      scrubbedEnv[pwKey] = baseEnv[pwKey];
    }
  }
  // Forward LEAF_DELIVERABLES_DIR solely as a workspace discovery hint for `.cache/ms-playwright`,
  // while `launchLocalChromium` strips it from the spawned browser process environment.
  const discoveryEnv: NodeJS.ProcessEnv = {
    ...scrubbedEnv,
    ...(baseEnv.LEAF_DELIVERABLES_DIR ? { LEAF_DELIVERABLES_DIR: baseEnv.LEAF_DELIVERABLES_DIR } : {}),
    ...(baseEnv.DELIVERABLES_DIR ? { DELIVERABLES_DIR: baseEnv.DELIVERABLES_DIR } : {}),
  };

  const ffmpegPath = resolveSystemBinary(opts.ffmpegPath, baseEnv.FFMPEG_PATH, '/usr/bin/ffmpeg', 'ffmpeg');
  const ffprobePath = resolveSystemBinary(opts.ffprobePath, baseEnv.FFPROBE_PATH, '/usr/bin/ffprobe', 'ffprobe');

  const rawTmpBase =
    typeof baseEnv.TMPDIR === 'string' && baseEnv.TMPDIR.trim() && fs.existsSync(baseEnv.TMPDIR.trim())
      ? baseEnv.TMPDIR.trim()
      : os.tmpdir();
  const stagingDir = fs.mkdtempSync(path.join(rawTmpBase, 'leaf-walkthrough-'));
  fs.chmodSync(stagingDir, 0o700);
  const rawVideoDir = path.join(stagingDir, 'raw-video');
  fs.mkdirSync(rawVideoDir, { recursive: true, mode: 0o700 });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let launchedBrowser: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let context: any = null;
  let contextClosed = false;
  let abortError: Error | null = null;

  const abortNow = (err: Error) => {
    if (!abortError) abortError = err;
    if (launchedBrowser) {
      const b = launchedBrowser;
      launchedBrowser = null;
      void closeBrowser(b, browserCloseTimeoutMs).catch(() => {});
    }
  };

  const onAbortSignal = () => {
    abortNow(new Error('Walkthrough recording aborted by AbortSignal'));
  };
  if (opts.signal) {
    if (opts.signal.aborted) {
      onAbortSignal();
    } else {
      opts.signal.addEventListener('abort', onAbortSignal, { once: true });
    }
  }

  const timeoutTimer = setTimeout(() => {
    abortNow(new Error(`recordWalkthrough timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timeoutTimer.unref();

  try {
    if (abortError) throw abortError;

    const launched = await launchChromium({
      headless: true,
      repoRoot,
      browsersPath: opts.browsersPath,
      modulePath: opts.playwrightModulePath,
      executablePath: opts.chromiumExecutablePath,
      env: discoveryEnv,
    });
    launchedBrowser = launched.browser;
    const chromiumMeta: WalkthroughResult['chromium'] = {
      executablePath: launched.chromium.executablePath,
      browsersPath: launched.chromium.browsersPath,
      kind: launched.chromium.kind,
      version: typeof launched.browser?.version === 'function' ? launched.browser.version() : 'unknown',
      playwrightModule: launched.modulePath,
    };

    if (abortError) throw abortError;

    context = await launched.browser.newContext({
      viewport,
      recordVideo: {
        dir: rawVideoDir,
        size: viewport,
      },
    });

    if (typeof context.route === 'function') {
      await context.route('**/*', async (route: { request: () => { url: () => string }; abort: (code?: string) => Promise<void>; continue: () => Promise<void> }) => {
        try {
          assertSafeWalkthroughUrl(route.request().url(), {
            allowExternalUrls: opts.allowExternalUrls,
            env: baseEnv,
          });
          await route.continue();
        } catch (err) {
          if (!abortError && err instanceof Error) {
            abortError = err;
          }
          await route.abort('accessdenied').catch(() => {});
        }
      });
    }

    if (highlightClicks || showStepOverlay) {
      await context.addInitScript(CLICK_RIPPLE_INIT_SOURCE);
    }

    const page = await context.newPage();
    const recordStartPerfMs = performance.now();

    // Guard direct page.goto() calls synchronously so callers receive the exact guard error message,
    // and re-inject click ripple styles after page.setContent() replaces document HTML.
    if (typeof page.goto === 'function') {
      const origGoto = page.goto.bind(page);
      page.goto = async (targetUrl: string, ...rest: unknown[]) => {
        assertSafeWalkthroughUrl(String(targetUrl), {
          allowExternalUrls: opts.allowExternalUrls,
          env: baseEnv,
        });
        return origGoto(targetUrl, ...rest);
      };
    }
    if ((highlightClicks || showStepOverlay) && typeof page.setContent === 'function') {
      const origSetContent = page.setContent.bind(page);
      page.setContent = async (html: string, ...rest: unknown[]) => {
        const res = await origSetContent(html, ...rest);
        if (typeof page.evaluate === 'function') {
          await page.evaluate(CLICK_RIPPLE_INIT_SOURCE).catch(() => {});
        }
        return res;
      };
    }

    const rawSteps: RawRecordedStep[] = [];
    let activeScopedStep = false;
    let openMarkerStep: RawRecordedStep | null = null;
    const nowOffsetMs = () => Math.max(0, performance.now() - recordStartPerfMs);

    const updateHud = async (label: string | null) => {
      if (!showStepOverlay || typeof page.evaluate !== 'function') return;
      try {
        await page.evaluate((txt: string | null) => {
          const w = globalThis as unknown as { __leafSetWalkthroughHud?: (t: string | null) => void };
          w.__leafSetWalkthroughHud?.(txt);
        }, label);
      } catch {
        /* ignore transient navigation execution context destruction */
      }
    };

    const step: WalkthroughStepFn = (async <T>(
      label: string,
      fnOrOpts?: (() => Promise<T> | T) | WalkthroughStepOptions,
      maybeOpts?: WalkthroughStepOptions,
    ): Promise<T | void> => {
      if (typeof label !== 'string' || !label.trim()) {
        throw new Error('step(label) requires a non-empty chapter label string');
      }
      if (activeScopedStep) {
        throw new Error(`Nested concurrent step("${label}") is not allowed; await each step() sequentially.`);
      }

      const nowMs = nowOffsetMs();
      if (openMarkerStep && openMarkerStep.endMs === null) {
        openMarkerStep.endMs = Math.max(openMarkerStep.startMs + 50, nowMs);
        openMarkerStep = null;
      }

      if (typeof fnOrOpts === 'function') {
        const stepOpts = maybeOpts;
        const entry: RawRecordedStep = {
          label: label.trim(),
          startMs: nowMs,
          endMs: null,
        };
        rawSteps.push(entry);
        activeScopedStep = true;
        try {
          await updateHud(entry.label);
          const result = await fnOrOpts();
          await updateHud(entry.label);
          const stepDwell =
            stepOpts?.dwellMs !== undefined
              ? validatePositiveInt(stepOpts.dwellMs, 'step.dwellMs', 0, 30_000)
              : dwellMs;
          if (stepDwell > 0 && typeof page.waitForTimeout === 'function') {
            await page.waitForTimeout(stepDwell);
          }
          entry.endMs = Math.max(entry.startMs + 50, nowOffsetMs());
          return result;
        } finally {
          activeScopedStep = false;
        }
      }

      const markerOpts = fnOrOpts;
      const markerEntry: RawRecordedStep = {
        label: label.trim(),
        startMs: nowMs,
        endMs: null,
      };
      rawSteps.push(markerEntry);
      openMarkerStep = markerEntry;
      await updateHud(markerEntry.label);
      if (markerOpts?.dwellMs !== undefined) {
        const markerDwell = validatePositiveInt(markerOpts.dwellMs, 'step.dwellMs', 0, 30_000);
        if (markerDwell > 0 && typeof page.waitForTimeout === 'function') {
          await page.waitForTimeout(markerDwell);
        }
      }
      return undefined;
    }) as WalkthroughStepFn;

    await run({ page, context, step });
    if (abortError) throw abortError;

    const finalRecordElapsedMs = nowOffsetMs();
    for (const s of rawSteps) {
      if (s.endMs === null) {
        s.endMs = Math.max(s.startMs + 50, finalRecordElapsedMs);
      }
    }
    openMarkerStep = null;

    const videoHandle = typeof page.video === 'function' ? page.video() : null;
    if (!videoHandle) {
      throw new Error('[WALKTHROUGH_RECORD_FAILED] Playwright page.video() returned null');
    }

    await context.close();
    contextClosed = true;
    const recordMs = Math.round(performance.now() - recordStartPerfMs);

    const rawWebmPath = path.join(stagingDir, 'captured-raw.webm');
    await videoHandle.saveAs(rawWebmPath);
    if (typeof videoHandle.delete === 'function') {
      await videoHandle.delete().catch(() => {});
    }
    if (!fs.existsSync(rawWebmPath)) {
      throw new Error(`[WALKTHROUGH_RECORD_FAILED] Playwright failed to save raw WebM to "${rawWebmPath}"`);
    }
    const rawWebmBytes = fs.statSync(rawWebmPath).size;
    if (rawWebmBytes <= 0) {
      throw new Error('[WALKTHROUGH_RECORD_FAILED] Playwright recorded an empty 0-byte WebM stream');
    }

    // Close Chromium promptly before starting ffmpeg transcode so memory/CPU are freed immediately.
    if (launchedBrowser) {
      const b = launchedBrowser;
      launchedBrowser = null;
      await closeBrowser(b, browserCloseTimeoutMs);
    }

    if (abortError) throw abortError;

    const transcoded = transcodeWalkthroughVideo({
      rawWebmPath,
      outFile,
      stagingDir,
      format,
      fps,
      crf,
      maxWidth: viewport.width,
      maxBytes,
      hardMaxBytes,
      allowLarge,
      audioFile,
      ffmpegPath,
      ffprobePath,
      env: scrubbedEnv,
      timeoutMs: Math.max(5_000, timeoutMs - recordMs),
      execFile: deps.execFile,
    });

    const probedDurationMs =
      transcoded.probe?.durationSec !== null &&
      transcoded.probe?.durationSec !== undefined &&
      transcoded.probe.durationSec > 0
        ? Math.round(transcoded.probe.durationSec * 1000)
        : null;
    const durationDriftMs = probedDurationMs !== null ? probedDurationMs - recordMs : null;

    const cues = normalizeWalkthroughCues(rawSteps, probedDurationMs ?? Math.round(finalRecordElapsedMs));
    const shouldWriteVtt = opts.writeVtt === true || (opts.writeVtt !== false && cues.length > 0);
    let vttFile: string | null = null;
    if (shouldWriteVtt) {
      vttFile = resolvedVttCandidate;
      writeTextAtomicallySync(vttFile, buildWebVtt(cues));
    }

    return {
      outFile,
      vttFile,
      format,
      bytes: transcoded.bytes,
      pass1Bytes: transcoded.pass1Bytes,
      rawWebmBytes,
      downgraded: transcoded.downgraded,
      viewport,
      fps,
      effectiveFps: transcoded.effectiveFps,
      effectiveCrf: transcoded.effectiveCrf,
      cues,
      probe: transcoded.probe,
      durationDriftMs,
      timings: {
        recordMs,
        transcodeMs: transcoded.transcodeMs,
        totalMs: Math.round(performance.now() - totalStart),
      },
      chromium: chromiumMeta,
    };
  } finally {
    clearTimeout(timeoutTimer);
    if (opts.signal) {
      opts.signal.removeEventListener('abort', onAbortSignal);
    }
    if (context && !contextClosed) {
      try {
        await Promise.race([
          context.close(),
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 1_500);
            t.unref();
          }),
        ]);
      } catch {
        /* ignore teardown error */
      }
    }
    if (launchedBrowser) {
      const b = launchedBrowser;
      launchedBrowser = null;
      await closeBrowser(b, browserCloseTimeoutMs).catch(() => {});
    }
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      /* ignore staging cleanup failure */
    }
  }
}

export type WalkthroughCliStepAction =
  | 'goto'
  | 'click'
  | 'wait'
  | 'hover'
  | 'sleep'
  | 'fill'
  | 'select'
  | 'press';

export interface WalkthroughCliStepSpec {
  label: string;
  action?: WalkthroughCliStepAction;
  target?: string;
  value?: string;
}

export interface WalkthroughCliOptions {
  outFile: string;
  url?: string;
  htmlFile?: string;
  steps: WalkthroughCliStepSpec[];
  viewport: WalkthroughViewport;
  fps: number;
  crf?: number;
  dwellMs: number;
  maxBytes: number;
  allowLarge: boolean;
  highlightClicks: boolean;
  showStepOverlay: boolean;
  audioFile?: string;
  allowExternalUrls: boolean;
  timeoutMs: number;
  json: boolean;
  help: boolean;
  signal?: AbortSignal;
}

function parseViewportSpec(raw: string): WalkthroughViewport {
  const m = /^(\d+)x(\d+)$/i.exec(raw.trim());
  if (!m) {
    throw new Error(`Invalid --viewport "${raw}" (expected WxH, e.g. 1280x800)`);
  }
  const width = Number(m[1]!);
  const height = Number(m[2]!);
  return {
    width: validatePositiveInt(width, '--viewport width', 240, 3840),
    height: validatePositiveInt(height, '--viewport height', 240, 2160),
  };
}

function parseStrictCliInt(raw: string, flagName: string, min: number, max = 1024 * 1024 * 1024): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${flagName} must be an integer >= ${min} (got "${raw}")`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${flagName} must be an integer in [${min}, ${max}] (got "${raw}")`);
  }
  return parsed;
}

function findSelectorValueSeparator(payload: string): number {
  let bracketDepth = 0;
  let parenDepth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < payload.length; i += 1) {
    const ch = payload[i]!;
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']' && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === '=' && bracketDepth === 0 && parenDepth === 0) {
      return i;
    }
  }
  return -1;
}

export function parseCliStepSpec(raw: string): WalkthroughCliStepSpec {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('--step cannot be empty');
  }
  const pipeIdx = trimmed.indexOf('|');
  if (pipeIdx < 0) {
    return { label: trimmed };
  }
  const label = trimmed.slice(0, pipeIdx).trim();
  const directive = trimmed.slice(pipeIdx + 1).trim();
  if (!label) {
    throw new Error(`--step "${raw}" is missing a chapter label before "|"`);
  }
  const colonIdx = directive.indexOf(':');
  if (colonIdx < 0) {
    throw new Error(
      `--step "${raw}" action must use "<label>|<goto|click|wait|hover|sleep|fill|select|press>:<target>"`,
    );
  }
  const action = directive.slice(0, colonIdx).trim().toLowerCase();
  const rawPayload = directive.slice(colonIdx + 1);
  if (action === 'fill' || action === 'select') {
    const eqIdx = findSelectorValueSeparator(rawPayload);
    if (eqIdx < 0) {
      const valueHint = action === 'fill' ? 'text' : 'value';
      throw new Error(`--step "${raw}" action "${action}" must use "<selector>=<${valueHint}>"`);
    }
    const selector = rawPayload.slice(0, eqIdx).trim();
    if (!selector) {
      throw new Error(`--step "${raw}" action "${action}" requires a non-empty selector before "="`);
    }
    const value = action === 'select' ? rawPayload.slice(eqIdx + 1).trim() : rawPayload.slice(eqIdx + 1);
    if (action === 'select' && !value) {
      throw new Error(`--step "${raw}" action "select" requires a non-empty value after "="`);
    }
    return { label, action, target: selector, value };
  }
  const target = rawPayload.trim();
  if (!target) {
    throw new Error(`--step "${raw}" action "${action}" requires a non-empty target`);
  }
  if (
    action !== 'goto' &&
    action !== 'click' &&
    action !== 'wait' &&
    action !== 'hover' &&
    action !== 'sleep' &&
    action !== 'press'
  ) {
    throw new Error(
      `--step "${raw}" has unsupported action "${action}" (expected goto, click, wait, hover, sleep, fill, select, or press)`,
    );
  }
  if (action === 'sleep') {
    parseStrictCliInt(target, 'sleep ms', 0, 30_000);
  }
  return { label, action, target };
}

export const WALKTHROUGH_CLI_USAGE =
  'Usage: walkthrough-recorder.ts --out <FILE.mp4|.webm> (--url <URL> | --html-file <FILE.html>) ' +
  '[--step "<label>[|<goto|click|wait|hover|sleep|press>:<target>|<fill|select>:<selector>=<value>]"]... ' +
  '[--viewport WxH] [--fps INT] [--crf INT] [--dwell-ms MS] [--max-bytes BYTES] [--allow-large] ' +
  '[--audio FILE] [--no-highlight-clicks] [--step-overlay] [--allow-external-urls] [--timeout-ms MS] [--json]\n';

export function parseWalkthroughCliArgs(argv: readonly string[]): WalkthroughCliOptions {
  let outFile = '';
  let url: string | undefined;
  let htmlFile: string | undefined;
  const steps: WalkthroughCliStepSpec[] = [];
  let viewport: WalkthroughViewport = { ...DEFAULT_WALKTHROUGH_VIEWPORT };
  let fps = DEFAULT_WALKTHROUGH_FPS;
  let crf: number | undefined;
  let dwellMs = DEFAULT_WALKTHROUGH_DWELL_MS;
  let maxBytes = DEFAULT_WALKTHROUGH_MAX_BYTES;
  let allowLarge = false;
  let highlightClicks = true;
  let showStepOverlay = false;
  let audioFile: string | undefined;
  let allowExternalUrls = false;
  let timeoutMs = DEFAULT_WALKTHROUGH_TIMEOUT_MS;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = (): string => {
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[i]!;
    };
    switch (arg) {
      case '-h':
      case '--help':
        return {
          outFile: '',
          steps: [],
          viewport,
          fps,
          dwellMs,
          maxBytes,
          allowLarge,
          highlightClicks,
          showStepOverlay,
          allowExternalUrls,
          timeoutMs,
          json,
          help: true,
        };
      case '--out':
      case '--out-file':
        outFile = path.resolve(next());
        break;
      case '--url':
        url = next().trim();
        break;
      case '--html-file':
        htmlFile = path.resolve(next());
        break;
      case '--step':
        steps.push(parseCliStepSpec(next()));
        break;
      case '--viewport':
        viewport = parseViewportSpec(next());
        break;
      case '--fps':
        fps = parseStrictCliInt(next(), '--fps', 1, 60);
        break;
      case '--crf':
        crf = parseStrictCliInt(next(), '--crf', 0, 63);
        break;
      case '--dwell-ms':
        dwellMs = parseStrictCliInt(next(), '--dwell-ms', 0, 30_000);
        break;
      case '--max-bytes':
        maxBytes = parseStrictCliInt(next(), '--max-bytes', 256);
        break;
      case '--allow-large':
        allowLarge = true;
        break;
      case '--audio':
        audioFile = path.resolve(next());
        break;
      case '--highlight-clicks':
        highlightClicks = true;
        break;
      case '--no-highlight-clicks':
        highlightClicks = false;
        break;
      case '--step-overlay':
        showStepOverlay = true;
        break;
      case '--no-step-overlay':
        showStepOverlay = false;
        break;
      case '--allow-external-urls':
        allowExternalUrls = true;
        break;
      case '--timeout-ms':
        timeoutMs = parseStrictCliInt(next(), '--timeout-ms', 1_000, 600_000);
        break;
      case '--json':
        json = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!outFile) {
    throw new Error('Missing required --out <FILE.mp4|.webm>');
  }
  if (url && htmlFile) {
    throw new Error('Cannot combine --url and --html-file');
  }
  if (!url && !htmlFile && steps.every((s) => s.action !== 'goto')) {
    throw new Error('Provide --url <URL>, --html-file <FILE.html>, or a --step "<label>|goto:<URL>"');
  }

  return {
    outFile,
    ...(url ? { url } : {}),
    ...(htmlFile ? { htmlFile } : {}),
    steps,
    viewport,
    fps,
    ...(crf !== undefined ? { crf } : {}),
    dwellMs,
    maxBytes,
    allowLarge,
    highlightClicks,
    showStepOverlay,
    ...(audioFile ? { audioFile } : {}),
    allowExternalUrls,
    timeoutMs,
    json,
    help: false,
  };
}

export interface WalkthroughHtmlFileServer {
  url: string;
  origin: string;
  port: number;
  close: () => Promise<void>;
}

const WALKTHROUGH_ARTIFACT_BASE_ATTR_RE = /<style\b[^>]*\bdata-leaf-artifact-base\b/i;

function stripHtmlCommentsPreserveLength(html: string): string {
  return html.replace(/<!--[\s\S]*?(?:-->|--!>|$)/g, (m) => ' '.repeat(m.length));
}

export function injectWalkthroughHtmlBaseCss(rawHtml: string): string {
  const masked = stripHtmlCommentsPreserveLength(rawHtml);
  if (WALKTHROUGH_ARTIFACT_BASE_ATTR_RE.test(masked)) {
    return rawHtml;
  }
  const styleTag = `<style data-leaf-artifact-base>${DELIVERABLE_ARTIFACT_BASE_CSS}</style>`;
  const baseMatch = /<base\b[^>]*>/i.exec(masked);
  if (baseMatch && baseMatch.index !== undefined) {
    const insertAt = baseMatch.index + baseMatch[0].length;
    return `${rawHtml.slice(0, insertAt)}\n${styleTag}${rawHtml.slice(insertAt)}`;
  }
  const headMatch = /<head\b[^>]*>/i.exec(masked);
  if (headMatch && headMatch.index !== undefined) {
    const insertAt = headMatch.index + headMatch[0].length;
    return `${rawHtml.slice(0, insertAt)}\n${styleTag}${rawHtml.slice(insertAt)}`;
  }
  const doctypeMatch = /^\uFEFF?\s*<!doctype\b[^>]*>/i.exec(masked);
  if (doctypeMatch) {
    const insertAt = doctypeMatch[0].length;
    return `${rawHtml.slice(0, insertAt)}\n${styleTag}${rawHtml.slice(insertAt)}`;
  }
  return `${styleTag}\n${rawHtml}`;
}

function collectWalkthroughArtifactLibDirs(repoRoot: string): string[] {
  const resolvedRepo = path.resolve(repoRoot);
  const mainRoot = resolveMainWorktreeRoot(resolvedRepo);
  const dirs: string[] = [];
  for (const root of [resolvedRepo, mainRoot]) {
    if (!root) continue;
    dirs.push(
      path.join(root, 'packages', 'gateway', 'assets'),
      path.join(root, 'apps', 'console', 'public', 'artifact-libs'),
      path.join(root, 'apps', 'console', 'dist', 'artifact-libs'),
    );
  }
  return [...new Set(dirs)];
}

function resolveWalkthroughArtifactLibFile(reqPathname: string, repoRoot: string): string | null {
  if (!reqPathname.startsWith('/artifact-libs/')) return null;
  const rawName = reqPathname.slice('/artifact-libs/'.length);
  let decodedName: string;
  try {
    decodedName = decodeURIComponent(rawName);
  } catch {
    return null;
  }
  if (
    !decodedName ||
    decodedName === '.' ||
    decodedName === '..' ||
    decodedName.includes('/') ||
    decodedName.includes('\\') ||
    decodedName.includes('\0')
  ) {
    return null;
  }

  for (const dir of collectWalkthroughArtifactLibDirs(repoRoot)) {
    let realDir: string;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      continue;
    }
    const candidate = path.join(realDir, decodedName);
    let realCandidate: string;
    try {
      realCandidate = fs.realpathSync(candidate);
    } catch {
      continue;
    }
    if (!isPathWithinOrEqual(realCandidate, realDir)) continue;
    try {
      if (fs.statSync(realCandidate).isFile()) return realCandidate;
    } catch {
      continue;
    }
  }
  return null;
}

function inferWalkthroughStaticMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.html' || ext === '.htm') return 'text/html; charset=utf-8';
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return 'text/javascript; charset=utf-8';
  if (ext === '.css') return 'text/css; charset=utf-8';
  if (ext === '.vtt') return 'text/vtt; charset=utf-8';
  return STATIC_MIME_TYPES[ext] ?? 'application/octet-stream';
}

function sendWalkthroughHttpResponse(
  res: ServerResponse,
  method: string,
  status: number,
  contentType: string,
  body: Buffer | string,
): void {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': buf.byteLength,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  if (method === 'HEAD') {
    res.end();
  } else {
    res.end(buf);
  }
}

/**
 * Starts an ephemeral loopback (`127.0.0.1:0`) HTTP server for `--html-file` walkthrough recordings.
 * Injects `DELIVERABLE_ARTIFACT_BASE_CSS` into HTML responses, serves `/artifact-libs/*` from repo
 * gateway/console assets, and serves sibling static assets confined to the HTML file's directory.
 */
export async function startWalkthroughHtmlFileServer(
  htmlFile: string,
  opts: { repoRoot?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<WalkthroughHtmlFileServer> {
  const env = opts.env ?? process.env;
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const resolvedHtml = path.resolve(htmlFile);
  if (isProductionResourcePath(resolvedHtml, 'path')) {
    throw new Error(
      `[WALKTHROUGH_PROD_GUARD_BLOCKED] Refusing to serve production HTML file in walkthrough recorder: "${resolvedHtml}"`,
    );
  }
  assertNotProtectedConfigPath(resolvedHtml, 'htmlFile', env);

  let realHtml: string;
  try {
    realHtml = fs.realpathSync(resolvedHtml);
  } catch {
    throw new Error(`Walkthrough --html-file does not exist: "${resolvedHtml}"`);
  }
  if (isProductionResourcePath(realHtml, 'path')) {
    throw new Error(
      `[WALKTHROUGH_PROD_GUARD_BLOCKED] Refusing to serve production HTML file in walkthrough recorder: "${realHtml}"`,
    );
  }
  assertNotProtectedConfigPath(realHtml, 'htmlFile', env);
  if (!fs.statSync(realHtml).isFile()) {
    throw new Error(`Walkthrough --html-file is not a regular file: "${resolvedHtml}"`);
  }

  const realBaseDir = fs.realpathSync(path.dirname(realHtml));
  const entryName = path.basename(realHtml);

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendWalkthroughHttpResponse(res, method, 405, 'text/plain; charset=utf-8', 'Method Not Allowed');
      return;
    }

    let pathname = '/';
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    } catch {
      sendWalkthroughHttpResponse(res, method, 400, 'text/plain; charset=utf-8', 'Bad Request');
      return;
    }

    if (pathname.startsWith('/artifact-libs/')) {
      const libFile = resolveWalkthroughArtifactLibFile(pathname, repoRoot);
      if (!libFile) {
        sendWalkthroughHttpResponse(res, method, 404, 'text/plain; charset=utf-8', 'Artifact library not found');
        return;
      }
      try {
        const buf = fs.readFileSync(libFile);
        sendWalkthroughHttpResponse(res, method, 200, inferWalkthroughStaticMime(libFile), buf);
      } catch {
        sendWalkthroughHttpResponse(res, method, 404, 'text/plain; charset=utf-8', 'Artifact library unreadable');
      }
      return;
    }

    if (pathname === '/' || pathname === `/${encodeURIComponent(entryName)}` || pathname === `/${entryName}`) {
      try {
        const rawHtml = fs.readFileSync(realHtml, 'utf8');
        const injected = injectWalkthroughHtmlBaseCss(rawHtml);
        sendWalkthroughHttpResponse(res, method, 200, 'text/html; charset=utf-8', injected);
      } catch {
        sendWalkthroughHttpResponse(res, method, 404, 'text/plain; charset=utf-8', 'HTML file unreadable');
      }
      return;
    }

    let decodedRel: string;
    try {
      decodedRel = decodeURIComponent(pathname.replace(/^\/+/, ''));
    } catch {
      sendWalkthroughHttpResponse(res, method, 400, 'text/plain; charset=utf-8', 'Bad Request');
      return;
    }
    if (!decodedRel || decodedRel.includes('\0') || decodedRel.includes('\\')) {
      sendWalkthroughHttpResponse(res, method, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return;
    }
    const segs = decodedRel.split('/');
    if (segs.some((s) => !s || s === '.' || s === '..')) {
      sendWalkthroughHttpResponse(res, method, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return;
    }

    const candidate = path.resolve(realBaseDir, decodedRel);
    if (!isPathWithinOrEqual(candidate, realBaseDir)) {
      sendWalkthroughHttpResponse(res, method, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return;
    }
    let realCandidate: string;
    try {
      realCandidate = fs.realpathSync(candidate);
    } catch {
      sendWalkthroughHttpResponse(res, method, 404, 'text/plain; charset=utf-8', 'Not Found');
      return;
    }
    if (!isPathWithinOrEqual(realCandidate, realBaseDir) || isProductionResourcePath(realCandidate, 'path')) {
      sendWalkthroughHttpResponse(res, method, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return;
    }
    try {
      assertNotProtectedConfigPath(realCandidate, 'html sibling asset', env);
      if (!fs.statSync(realCandidate).isFile()) {
        sendWalkthroughHttpResponse(res, method, 404, 'text/plain; charset=utf-8', 'Not Found');
        return;
      }
      const ext = path.extname(realCandidate).toLowerCase();
      if (ext === '.html' || ext === '.htm') {
        const injected = injectWalkthroughHtmlBaseCss(fs.readFileSync(realCandidate, 'utf8'));
        sendWalkthroughHttpResponse(res, method, 200, 'text/html; charset=utf-8', injected);
      } else {
        sendWalkthroughHttpResponse(res, method, 200, inferWalkthroughStaticMime(realCandidate), fs.readFileSync(realCandidate));
      }
    } catch {
      sendWalkthroughHttpResponse(res, method, 403, 'text/plain; charset=utf-8', 'Forbidden');
    }
  };

  const bindOnce = (): Promise<{ server: Server; port: number }> =>
    new Promise((resolve, reject) => {
      const server = createServer(handler);
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          server.close(() => reject(new Error('Failed to resolve ephemeral HTTP server port')));
          return;
        }
        resolve({ server, port: addr.port });
      });
    });

  let bound = await bindOnce();
  for (let attempt = 0; attempt < 3 && FORBIDDEN_PROD_PORTS.has(bound.port); attempt += 1) {
    const stale = bound.server;
    await new Promise<void>((r) => stale.close(() => r()));
    bound = await bindOnce();
  }
  if (FORBIDDEN_PROD_PORTS.has(bound.port)) {
    const stale = bound.server;
    await new Promise<void>((r) => stale.close(() => r()));
    throw new Error(`[WALKTHROUGH_PROD_GUARD_BLOCKED] Ephemeral server bound to forbidden port ${bound.port}`);
  }

  const origin = `http://127.0.0.1:${bound.port}`;
  const url = `${origin}/${encodeURIComponent(entryName)}`;
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    bound.server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      bound.server.close(() => resolve());
    });
  };
  return { url, origin, port: bound.port, close };
}

export async function runWalkthroughCli(
  cliOpts: WalkthroughCliOptions,
  deps: WalkthroughDeps = {},
): Promise<WalkthroughResult> {
  let htmlServer: WalkthroughHtmlFileServer | null = null;
  try {
    if (cliOpts.htmlFile) {
      htmlServer = await startWalkthroughHtmlFileServer(cliOpts.htmlFile, {
        repoRoot: REPO_ROOT,
        env: process.env,
      });
    }
    const initialUrl = htmlServer ? htmlServer.url : cliOpts.url;

    return await recordWalkthrough(
      {
        outFile: cliOpts.outFile,
        viewport: cliOpts.viewport,
        fps: cliOpts.fps,
        ...(cliOpts.crf !== undefined ? { crf: cliOpts.crf } : {}),
        dwellMs: cliOpts.dwellMs,
        maxBytes: cliOpts.maxBytes,
        allowLarge: cliOpts.allowLarge,
        highlightClicks: cliOpts.highlightClicks,
        showStepOverlay: cliOpts.showStepOverlay,
        ...(cliOpts.audioFile ? { audioFile: cliOpts.audioFile } : {}),
        ...(initialUrl ? { baseUrl: initialUrl } : {}),
        allowExternalUrls: cliOpts.allowExternalUrls,
        timeoutMs: cliOpts.timeoutMs,
        ...(cliOpts.signal ? { signal: cliOpts.signal } : {}),
      },
      async ({ page, step }) => {
        if (initialUrl && (cliOpts.steps.length === 0 || cliOpts.steps[0]?.action === 'goto')) {
          if (cliOpts.steps.length === 0) {
            await page.goto(initialUrl, { waitUntil: 'load' });
            if (cliOpts.dwellMs > 0) {
              await page.waitForTimeout(cliOpts.dwellMs);
            }
            return;
          }
        }

        let navigated = false;
        for (const spec of cliOpts.steps) {
          await step(spec.label, async () => {
            if (!navigated && initialUrl && spec.action !== 'goto') {
              await page.goto(initialUrl, { waitUntil: 'load' });
              navigated = true;
            }
            if (!spec.action || !spec.target) return;
            switch (spec.action) {
              case 'goto':
                await page.goto(spec.target, { waitUntil: 'load' });
                navigated = true;
                break;
              case 'click':
                await page.locator(spec.target).first().click();
                break;
              case 'wait':
                await page.locator(spec.target).first().waitFor({ state: 'visible' });
                break;
              case 'hover':
                await page.locator(spec.target).first().hover();
                break;
              case 'sleep': {
                const sleepMs = parseStrictCliInt(spec.target, 'sleep ms', 0, 30_000);
                if (sleepMs > 0) await page.waitForTimeout(sleepMs);
                break;
              }
              case 'fill':
                await page.locator(spec.target).first().fill(spec.value ?? '');
                break;
              case 'select':
                await page.locator(spec.target).first().selectOption(spec.value ?? '');
                break;
              case 'press':
                await page.keyboard.press(spec.target);
                break;
            }
          });
        }
      },
      deps,
    );
  } finally {
    if (htmlServer) {
      await htmlServer.close();
    }
  }
}

function isDirectMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectMainModule()) {
  const abortController = new AbortController();
  const onSig = (sig: NodeJS.Signals) => {
    abortController.abort();
    process.stderr.write(`walkthrough-recorder interrupted by ${sig}\n`);
  };
  process.once('SIGINT', onSig);
  process.once('SIGTERM', onSig);
  try {
    const cliOpts = parseWalkthroughCliArgs(process.argv.slice(2));
    if (cliOpts.help) {
      process.stdout.write(WALKTHROUGH_CLI_USAGE);
      process.exit(0);
    }
    const result = await runWalkthroughCli({ ...cliOpts, signal: abortController.signal });
    if (cliOpts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const kb = (result.bytes / 1024).toFixed(1);
      const driftSuffix =
        result.durationDriftMs !== null
          ? `, drift=${result.durationDriftMs >= 0 ? '+' : ''}${result.durationDriftMs}ms`
          : '';
      process.stdout.write(
        `[walkthrough-recorder] OK ${result.outFile} (${kb} KiB, ${result.format}, ` +
          `record=${result.timings.recordMs}ms, transcode=${result.timings.transcodeMs}ms${driftSuffix}` +
          `${result.downgraded ? ', downgraded=pass2' : ''})\n`,
      );
      if (result.vttFile) {
        process.stdout.write(`  VTT (${result.cues.length} chapter(s)): ${result.vttFile}\n`);
      }
    }
    process.exit(0);
  } catch (err) {
    process.stderr.write(
      `walkthrough-recorder error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
    );
    process.exit(1);
  } finally {
    process.off('SIGINT', onSig);
    process.off('SIGTERM', onSig);
  }
}
