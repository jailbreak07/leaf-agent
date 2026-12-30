import path from 'node:path';
import {
  hydrateProcessEnvIfNeeded,
  type HydrateUserEnvironmentOptions,
} from '../../../../packages/node/src/index.ts';
import {
  applyGlobalFetchProxyFromEnv,
  mergeLoopbackNoProxy,
  readEnvVar,
  readPathEnv,
  readProxyEnvConfig,
  syncProxyEnvToTarget,
  type ApplyGlobalFetchProxyOptions,
} from '../../../../packages/platform/src/index.ts';

// Desktop login profiles commonly spend several seconds in nvm/conda/oh-my-zsh.
// Keep the native quick probe at 250ms, then give the asynchronous sidecar probe
// enough budget to capture the complete profile before falling back to recovery.
export const SIDECAR_ENV_HYDRATION_TIMEOUT_MS = 8_000;
export const SIDECAR_ENV_RECOVERY_RETRY_DELAY_MS = 1_000;

/**
 * Ensures the Node 24 binary directory chosen by `sidecar.rs` (`LEAF_NODE_BIN`) remains available in
 * `PATH` after login-shell / Windows Registry env hydration:
 * - For system-selected Node (`LEAF_NODE_SOURCE !== 'bundled'`), keeps it first in `PATH` so older
 *   Node paths in `.zshrc` or Registry cannot shadow the supervised Node 24 runtime.
 * - For Leaf's bundled Node 24 (`LEAF_NODE_SOURCE === 'bundled'` or `.../resources/runtime/node/...`),
 *   appends it at the end of `PATH` as a fallback so user nvm/fnm/Homebrew/volta/mise CLIs preserve
 *   their own `#!/usr/bin/env node` ABI pairing.
 */
export function preservePinnedNodeBinInPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const leafNodeBin = readEnvVar(env, 'LEAF_NODE_BIN', platform)?.trim();
  if (!leafNodeBin) return env;
  const isWin = platform === 'win32';
  const nodeBinDir = (isWin ? path.win32.dirname(leafNodeBin) : path.posix.dirname(leafNodeBin)).trim();
  if (!nodeBinDir || nodeBinDir === '.') return env;

  const nodeSource = readEnvVar(env, 'LEAF_NODE_SOURCE', platform)?.trim().toLowerCase();
  const normalizedBinForCheck = leafNodeBin.replace(/\\/g, '/').toLowerCase();
  const isBundledNode =
    nodeSource === 'bundled' ||
    normalizedBinForCheck.includes('/resources/runtime/node/');

  const sep = isWin ? ';' : ':';
  const normalizePathEntry = (dir: string): string =>
    isWin ? dir.replace(/[\\/]+$/, '').toLowerCase() : dir.replace(/\/+$/, '') || '/';

  const currentPathRaw = platform === 'win32' ? readPathEnv(env, platform) : (readEnvVar(env, 'PATH', platform) ?? '');
  const currentParts = currentPathRaw
    .split(sep)
    .map((entry) => entry.trim())
    .filter(Boolean);

  const seen = new Set<string>();
  const ordered: string[] = [];
  const rawOrder = isBundledNode
    ? [...currentParts.filter((part) => normalizePathEntry(part) !== normalizePathEntry(nodeBinDir)), nodeBinDir]
    : [nodeBinDir, ...currentParts];
  for (const part of rawOrder) {
    const key = normalizePathEntry(part);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    ordered.push(part);
  }

  const nextPath = ordered.join(sep);
  const hasCaseVariantPath =
    isWin && Object.keys(env).some((k) => /^path$/i.test(k) && k !== 'PATH');
  if (nextPath === currentPathRaw && !hasCaseVariantPath) {
    return env;
  }

  const nextEnv: NodeJS.ProcessEnv = { ...env };
  if (isWin) {
    for (const k of Object.keys(nextEnv)) {
      if (/^path$/i.test(k) && k !== 'PATH') {
        delete nextEnv[k];
      }
    }
  }
  nextEnv.PATH = nextPath;
  return nextEnv;
}

export type SidecarEnvHydrationOptions = Omit<HydrateUserEnvironmentOptions, 'baseEnv'> & {
  recovery?: { signal: AbortSignal; apply: (env: NodeJS.ProcessEnv) => void };
};

export async function hydrateSidecarStartupEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  opts: SidecarEnvHydrationOptions = {},
): Promise<NodeJS.ProcessEnv> {
  const platform = opts.platform ?? process.platform;
  const { recovery, ...hydrateOpts } = opts;
  const hydratedEnv = await hydrateProcessEnvIfNeeded(baseEnv, {
    timeoutMs: SIDECAR_ENV_HYDRATION_TIMEOUT_MS,
    ...hydrateOpts,
    ...(recovery
      ? {
          recovery: {
            signal: recovery.signal,
            apply: (recoveredEnv: NodeJS.ProcessEnv) => {
              recovery.apply(preservePinnedNodeBinInPath(recoveredEnv, platform));
            },
          },
        }
      : {}),
  }).catch(() => baseEnv);
  return preservePinnedNodeBinInPath(hydratedEnv, platform);
}

/**
 * Builds a `hydrateProcessEnvIfNeeded` background `recovery` callback that writes delayed
 * login-shell self-healing results (`PATH`, proxy vars, CLI home dirs) back into `targetEnv`
 * without clobbering runtime-mutated keys, while emitting a redacted diagnostic log line.
 */
export function createSidecarEnvRecovery(opts: {
  targetEnv: NodeJS.ProcessEnv;
  baseSnapshot: NodeJS.ProcessEnv;
  signal: AbortSignal;
  platform?: NodeJS.Platform;
  isShuttingDown?: () => boolean;
  onLog?: (line: string) => void;
  onRecovered?: (updatedKeys: readonly string[]) => void;
}): { signal: AbortSignal; apply: (recoveredEnv: NodeJS.ProcessEnv) => void } {
  const platform = opts.platform ?? process.platform;
  const sep = platform === 'win32' ? ';' : ':';
  const log =
    opts.onLog ??
    ((line: string) => {
      process.stderr.write(`${line}\n`);
    });
  return {
    signal: opts.signal,
    apply: (recoveredEnv: NodeJS.ProcessEnv) => {
      if (opts.signal.aborted || opts.isShuttingDown?.()) return;
      const pinned = preservePinnedNodeBinInPath(recoveredEnv, platform);
      const beforeValues = new Map<string, string | undefined>();
      for (const key of Object.keys(pinned)) {
        beforeValues.set(key, opts.targetEnv[key]);
      }
      applyHydratedSidecarEnv(opts.targetEnv, opts.baseSnapshot, pinned, platform);
      const updatedKeys: string[] = [];
      for (const [key, prev] of beforeValues.entries()) {
        if (opts.targetEnv[key] !== prev) {
          updatedKeys.push(key);
        }
      }
      const pathEntries = (opts.targetEnv.PATH ?? '')
        .split(sep)
        .map((entry) => entry.trim())
        .filter(Boolean).length;
      const keysSummary = updatedKeys.length > 0 ? updatedKeys.sort().join(',') : 'none';
      log(
        `[leaf-desktop-sidecar] Background shell env recovery applied (${updatedKeys.length} keys: ${keysSummary}; pathEntries=${pathEntries})`,
      );
      opts.onRecovered?.(updatedKeys);
    },
  };
}

export interface ApplyHydratedSidecarEnvOptions {
  /** Advance the comparison baseline for successive snapshots from the inline runtime. */
  readonly trackSnapshots?: boolean;
  readonly updateGlobalFetchProxy?: boolean;
  readonly loadUndici?: ApplyGlobalFetchProxyOptions['loadUndici'];
}

/**
 * Merges background-hydrated login-shell variables into `targetEnv` in place without clobbering
 * keys mutated at runtime while hydration was in flight (e.g., `LEAF_GATEWAY_URL` bound by
 * `sidecar.set_gateway_url` before shell hydration settles).
 *
 * Also guarantees loopback hosts (`127.0.0.1,localhost,::1`) remain in `NO_PROXY` when any proxy
 * variable is active and hot-reloads Node 24's global `fetch` dispatcher when updating `process.env`.
 */
export function applyHydratedSidecarEnv(
  targetEnv: NodeJS.ProcessEnv,
  baseSnapshot: NodeJS.ProcessEnv,
  hydratedEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  opts: ApplyHydratedSidecarEnvOptions = {},
): void {
  if (hydratedEnv !== baseSnapshot && hydratedEnv !== targetEnv) {
    const acceptPath = !opts.trackSnapshots || targetEnv.PATH === baseSnapshot.PATH;
    if (platform === 'win32' && acceptPath && typeof hydratedEnv.PATH === 'string') {
      for (const k of Object.keys(targetEnv)) {
        if (/^path$/i.test(k) && k !== 'PATH') {
          delete targetEnv[k];
        }
      }
    }
    for (const [key, value] of Object.entries(hydratedEnv)) {
      if (typeof value !== 'string') continue;
      const isNoProxyKey =
        key === 'NO_PROXY' || key === 'no_proxy' || (platform === 'win32' && /^no_proxy$/i.test(key));
      if ((key === 'PATH' && acceptPath) || key === 'LEAF_ENV_HYDRATED' || targetEnv[key] === baseSnapshot[key]) {
        targetEnv[key] = value;
        if (opts.trackSnapshots) baseSnapshot[key] = value;
      } else if (isNoProxyKey && !baseSnapshot[key]?.trim() && value.trim()) {
        // Startup proxy initialization may have seeded loopback NO_PROXY before hydration settled;
        // merge hydrated NO_PROXY entries with loopback preservation.
        targetEnv[key] = mergeLoopbackNoProxy(`${targetEnv[key] ?? ''},${value}`);
      }
    }
  }

  const proxyConfig = readProxyEnvConfig(targetEnv, platform);
  if (proxyConfig.hasProxy) {
    syncProxyEnvToTarget(targetEnv, proxyConfig, platform);
  }
  const shouldUpdateGlobalProxy = opts.updateGlobalFetchProxy ?? targetEnv === process.env;
  if (shouldUpdateGlobalProxy) {
    void applyGlobalFetchProxyFromEnv(targetEnv, {
      platform,
      syncProcessEnv: true,
      targetEnv,
      ...(opts.loadUndici ? { loadUndici: opts.loadUndici } : {}),
    });
  }
}
