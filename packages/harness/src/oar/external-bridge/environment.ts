import path from 'node:path';
import { applyHeadlessPagerEnvInPlace, readEnvVar } from '../../../../platform/src/index.ts';
import type { HarnessCapabilities, HarnessOpenOptions } from '../../contracts/driver.ts';
import {
  applyAgyHomeEnv,
  ensureProviderConfigDirBestEffort,
  type SeededHomeHandle,
} from '../../spawner/home-seeder.ts';
import { isAlwaysStrippedHostSecretKey, isAlwaysStrippedNestedEnvKey, stripProxiedSessionLease } from '../env-hook.ts';

/**
 * Builds an upstream OAR `SessionOptions.env` overlay with explicit `null` tombstones
 * for every key present in `hostEnv` (`process.env`) but absent from `sanitizedEnv`.
 */
export function buildTombstoneEnvOverlay(
  sanitizedEnv: NodeJS.ProcessEnv,
  hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string | null> {
  const overlay: Record<string, string | null> = {};
  for (const key of Object.keys(hostEnv)) {
    if (!(key in sanitizedEnv) || sanitizedEnv[key] === undefined) {
      overlay[key] = null;
    }
  }
  for (const [key, value] of Object.entries(sanitizedEnv)) {
    if (value !== undefined) {
      overlay[key] = value;
    }
  }
  return overlay;
}

export function replaceEnvInPlace(target: NodeJS.ProcessEnv, next: NodeJS.ProcessEnv): void {
  if (next === target) return;
  const snapshot = { ...next };
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, snapshot);
}

const ISOLATED_PROVIDER_CONFIG_DIRS: Readonly<Record<string, {
  readonly envVar: string;
  readonly altEnvVar?: string;
  readonly segments: readonly string[];
}>> = {
  claude: { envVar: 'CLAUDE_CONFIG_DIR', segments: ['.claude'] },
  codex: { envVar: 'CODEX_HOME', segments: ['.codex'] },
  kimi: { envVar: 'KIMI_CODE_HOME', segments: ['.kimi-code'] },
  pi: { envVar: 'PI_CODING_AGENT_DIR', altEnvVar: 'OAR_PI_AGENT_DIR', segments: ['.pi', 'agent'] },
  opencode: { envVar: 'OPENCODE_CONFIG_DIR', segments: ['.config', 'opencode'] },
};

export function sanitizeSessionEnv(env: NodeJS.ProcessEnv, capabilities: HarnessCapabilities): void {
  if (capabilities.supportsPersistentSession) stripProxiedSessionLease(env);
  for (const key of Object.keys(env)) {
    if (isAlwaysStrippedHostSecretKey(key) || isAlwaysStrippedNestedEnvKey(key)) {
      delete env[key];
    }
  }
  applyHeadlessPagerEnvInPlace(env);
}

export function buildIsolatedEnvOverrides(
  runtimeId: string,
  options: HarnessOpenOptions,
  seededHome: SeededHomeHandle | null,
) {
  const extraEnv: Record<string, string> = {};
  const copyDefinedEnv = (src?: NodeJS.ProcessEnv): void => {
    if (!src) return;
    for (const [k, v] of Object.entries(src)) {
      if (v !== undefined) extraEnv[k] = v;
    }
  };
  copyDefinedEnv(options.env);
  if (seededHome) {
    copyDefinedEnv(seededHome.env);
    if (seededHome.mode !== 'inherit' && !options.env?.OAR_PI_AGENT_DIR?.trim()) {
      delete extraEnv.OAR_PI_AGENT_DIR;
    }
    const cfg = ISOLATED_PROVIDER_CONFIG_DIRS[runtimeId];
    if (cfg && !extraEnv[cfg.envVar] && (!cfg.altEnvVar || !extraEnv[cfg.altEnvVar])) {
      extraEnv[cfg.envVar] = path.join(seededHome.homeDir, ...cfg.segments);
    }
  }

  const isolatedStripKeys =
    seededHome && seededHome.mode !== 'inherit' && !options.env?.OAR_PI_AGENT_DIR?.trim()
      ? ['OAR_PI_AGENT_DIR']
      : undefined;
  return { extraEnv, isolatedStripKeys };
}

export function applyProviderHome(
  runtimeId: string,
  options: HarnessOpenOptions,
  seededHome: SeededHomeHandle | null,
  sanitizedEnv: NodeJS.ProcessEnv,
  effectivePlatform: NodeJS.Platform,
): void {
  if (runtimeId === 'antigravity' && seededHome && options.homeIsolation?.applyAgyIsolationConfig) {
    applyAgyHomeEnv(sanitizedEnv, seededHome.homeDir, options.homeIsolation.agyHostEnv);
  } else if (runtimeId === 'antigravity' && options.agyProfileDir) {
    // Pre-seeded native sessions already have a leased profile. Pin ACP after env hooks too.
    for (const key of Object.keys(sanitizedEnv)) {
      if (key.toUpperCase() === 'GEMINI_HOME') delete sanitizedEnv[key];
    }
    sanitizedEnv.GEMINI_HOME = options.agyProfileDir;
  }
  if (runtimeId === 'codex') {
    const explicitCodexHome = readEnvVar(sanitizedEnv, 'CODEX_HOME', effectivePlatform)?.trim();
    const codexHomeBase =
      readEnvVar(sanitizedEnv, 'HOME', effectivePlatform)?.trim() ||
      (effectivePlatform === 'win32'
        ? readEnvVar(sanitizedEnv, 'USERPROFILE', 'win32')?.trim()
        : undefined);
    const codexHome = explicitCodexHome || (codexHomeBase ? path.join(codexHomeBase, '.codex') : '');
    if (codexHome) ensureProviderConfigDirBestEffort(codexHome);
  }
}
