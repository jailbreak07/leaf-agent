import fs from 'node:fs';
import path from 'node:path';
import { parseCanonicalCliDriverName } from '../../platform/src/index.ts';
import { cliCatalogIdToShortId, normalizeCliCatalogId } from './scan/cli-models.ts';

export type CliDispatchBlock = `cli_not_authorized: ${string}`;

export const DEFAULT_CLI_DISPATCH_STAT_THROTTLE_MS = 500;
const MAX_CLI_DISPATCH_CACHE_ENTRIES = 64;

export interface ReadCliDispatchBlockOptions {
  /** The internal Pi runtime needs no imported CLI, but still observes desktop holds. */
  readonly bundledPi?: boolean;
  /** Optional stat throttle window in ms (0 by default so CLI revocation is immediate; pass 500 for throttled polling). */
  readonly statThrottleMs?: number;
  readonly nowMs?: number;
}

type DesktopCliHoldReason = 'panic_engaged' | 'node_paused' | 'tier2_disabled';

type CachedCliAllowlistState =
  | { readonly kind: 'missing' }
  | {
      readonly kind: 'parsed';
      readonly desktopHold: DesktopCliHoldReason | null;
      readonly allowedCliIds: ReadonlySet<string> | null;
    };

interface CliDispatchCacheEntry {
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly size: bigint;
  readonly ino: bigint;
  checkedAtMs: number;
  readonly state: CachedCliAllowlistState;
}

const cliDispatchCache = new Map<string, CliDispatchCacheEntry>();

function setCliDispatchCacheEntry(resolvedPath: string, entry: CliDispatchCacheEntry): void {
  if (cliDispatchCache.has(resolvedPath)) {
    cliDispatchCache.delete(resolvedPath);
  } else if (cliDispatchCache.size >= MAX_CLI_DISPATCH_CACHE_ENTRIES) {
    const oldest = cliDispatchCache.keys().next().value;
    if (oldest !== undefined) cliDispatchCache.delete(oldest);
  }
  cliDispatchCache.set(resolvedPath, entry);
}

export function clearCliDispatchCacheForTests(): void {
  cliDispatchCache.clear();
}

function dispatchCliId(cli: string | null) {
  return normalizeCliCatalogId(parseCanonicalCliDriverName(cli) ?? cli);
}

function extractDesktopCliHoldReason(settings: Record<string, unknown>): DesktopCliHoldReason | null {
  if (settings['desktop.panicEngaged'] === true) return 'panic_engaged';
  if (settings['desktop.paused'] === true) return 'node_paused';
  if (settings['desktop.tier2Enabled'] === false) return 'tier2_disabled';
  return null;
}

function extractCliAllowlistState(settings: Record<string, unknown>): CachedCliAllowlistState {
  const desktopHold = extractDesktopCliHoldReason(settings);
  const imports = settings['desktop.imports'];
  if (!imports || typeof imports !== 'object' || !Object.hasOwn(imports, 'codingCliIds')) {
    return { kind: 'parsed', desktopHold, allowedCliIds: null };
  }
  const allowed = (imports as Record<string, unknown>).codingCliIds;
  const allowedCliIds = new Set<string>();
  if (Array.isArray(allowed)) {
    for (const id of allowed) {
      const norm = normalizeCliCatalogId(id);
      if (norm) allowedCliIds.add(norm);
    }
  }
  return { kind: 'parsed', desktopHold, allowedCliIds };
}

function evaluateCliAllowlistState(state: CachedCliAllowlistState, cli: string | null, bundledPi = false): CliDispatchBlock | undefined {
  if (!cli || cli === 'mock') return;
  if (state.kind === 'missing') return;
  const target = dispatchCliId(cli);
  const label = target ?? cli;
  if (state.desktopHold === 'panic_engaged') {
    return `cli_not_authorized: 桌面全局急停已锁定，未经认证解除前已禁止使用本机 CLI「${label}」。`;
  }
  if (state.desktopHold === 'node_paused') {
    return `cli_not_authorized: 桌面节点已暂停接单，恢复运行前已禁止使用本机 CLI「${label}」。`;
  }
  if (state.desktopHold === 'tier2_disabled') {
    return `cli_not_authorized: 桌面「本机工具与凭证（Tier 2）」已关闭，已禁止使用本机 CLI「${label}」。`;
  }
  if (bundledPi && cli === 'pi') return;
  if (state.allowedCliIds === null) return;
  if (target && state.allowedCliIds.has(target)) return;
  return `cli_not_authorized: 未授权使用 CLI「${label}」，请在设置 → 本机编码 CLI → 管理中扫描、勾选并保存。`;
}

// Persist a stable catalog family instead of the localized message or a custom driver name.
export function cliDispatchBlockCode(cli: string | null): string {
  const id = dispatchCliId(cli);
  return id ? `cli_not_authorized:${cliCatalogIdToShortId(id)}` : 'cli_not_authorized';
}

// Older runners persisted the localized message instead of the short catalog ID.
export function parseCliDispatchBlockCode(reason?: string | null): string | undefined {
  const match = /^cli_not_authorized(?::(?:([a-z0-9_-]+)|[^\r\n]*?CLI「([^」]+)」)?)?(?=\s|$|，|。)/i.exec(reason?.trim() ?? '');
  if (match) return cliDispatchBlockCode(match[1] ?? match[2] ?? null);
}

// Check the current file before dispatch, including retries of queued workers.
// A missing selection predates desktop authorization. An empty one revokes every CLI.
// Caches parsed CLI allowlist state per `(resolvedPath, mtimeNs, ctimeNs, size, ino)` so
// repeated `verifyPreDispatch` calls skip `readFileSync` + `JSON.parse` when unchanged.
export function readCliDispatchBlockReason(
  settingsPath: string | null | undefined,
  cli: string,
  opts?: ReadCliDispatchBlockOptions,
): CliDispatchBlock | undefined {
  if (!settingsPath || cli === 'mock') return;
  const resolvedPath = path.resolve(settingsPath);
  const nowMs =
    typeof opts?.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const statThrottleMs =
    typeof opts?.statThrottleMs === 'number' && Number.isFinite(opts.statThrottleMs) && opts.statThrottleMs > 0
      ? opts.statThrottleMs
      : 0;

  const cached = cliDispatchCache.get(resolvedPath);
  if (cached && statThrottleMs > 0 && nowMs >= cached.checkedAtMs && nowMs - cached.checkedAtMs < statThrottleMs) {
    setCliDispatchCacheEntry(resolvedPath, cached);
    return evaluateCliAllowlistState(cached.state, cli, opts?.bundledPi);
  }

  let st: fs.BigIntStats;
  try {
    st = fs.statSync(resolvedPath, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      if (statThrottleMs > 0) {
        setCliDispatchCacheEntry(resolvedPath, {
          mtimeNs: -1n,
          ctimeNs: -1n,
          size: -1n,
          ino: -1n,
          checkedAtMs: nowMs,
          state: { kind: 'missing' },
        });
      } else {
        cliDispatchCache.delete(resolvedPath);
      }
      return;
    }
    cliDispatchCache.delete(resolvedPath);
    return 'cli_not_authorized: 无法读取设置以确认 CLI 授权，请检查 settings.json 后重试。';
  }

  if (
    cached &&
    cached.state.kind !== 'missing' &&
    cached.mtimeNs === st.mtimeNs &&
    cached.ctimeNs === st.ctimeNs &&
    cached.size === st.size &&
    cached.ino === st.ino
  ) {
    cached.checkedAtMs = nowMs;
    setCliDispatchCacheEntry(resolvedPath, cached);
    return evaluateCliAllowlistState(cached.state, cli, opts?.bundledPi);
  }

  let settings: Record<string, unknown>;
  try {
    settings = JSON.parse(fs.readFileSync(resolvedPath, 'utf8').replace(/^\uFEFF/, ''));
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error();
  } catch (err) {
    cliDispatchCache.delete(resolvedPath);
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    return 'cli_not_authorized: 无法读取设置以确认 CLI 授权，请检查 settings.json 后重试。';
  }

  const state = extractCliAllowlistState(settings);
  setCliDispatchCacheEntry(resolvedPath, {
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
    size: st.size,
    ino: st.ino,
    checkedAtMs: nowMs,
    state,
  });
  return evaluateCliAllowlistState(state, cli, opts?.bundledPi);
}

export function cliDispatchBlockReason(
  settings: Record<string, unknown> | null, cli: string | null,
): CliDispatchBlock | undefined {
  if (!cli || cli === 'mock' || !settings) return;
  return evaluateCliAllowlistState(extractCliAllowlistState(settings), cli);
}
