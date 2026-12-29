// Read-only resolution of configured CLI runtime-pool / seed home directories for official CLI
// auth & model probing. Strictly NEVER reads or inspects third-party credential files; only
// resolves directory paths from Leaf's own runtime configuration so official CLI subcommands
// (e.g. `agy models`, `codex login status`, `devin auth status`) run against the actual homes
// configured for execution.

import fs from 'node:fs';
import path from 'node:path';
import { getEnvVar, resolveHomeDir } from './platform-paths.ts';
import type { CodingCliDiscovery } from './types.ts';

export type CliAuthProbeHomeSource = 'pool_slot' | 'seed_home' | 'data_dir_home' | 'host_home';

export interface CliAuthProbeHomeCandidate {
  readonly homeDir: string;
  readonly source: CliAuthProbeHomeSource;
  readonly isolated: boolean;
  readonly upstreamProxyUrl?: string;
}

const DEFAULT_MAX_POOL_SLOTS = 6;

const CLI_POOL_ALIASES: Readonly<
  Record<CodingCliDiscovery['id'], { readonly poolKeys: readonly string[]; readonly envPrefixes: readonly string[] }>
> = {
  agy: { poolKeys: ['agy', 'antigravity'], envPrefixes: ['AGY', 'ANTIGRAVITY'] },
  claude: { poolKeys: ['claude', 'claude-code'], envPrefixes: ['CLAUDE', 'CLAUDE_CODE'] },
  codex: { poolKeys: ['codex'], envPrefixes: ['CODEX'] },
  devin: { poolKeys: ['devin'], envPrefixes: ['DEVIN'] },
  opencode: { poolKeys: ['opencode'], envPrefixes: ['OPENCODE'] },
  kimi: { poolKeys: ['kimi'], envPrefixes: ['KIMI'] },
  pi: { poolKeys: ['pi'], envPrefixes: ['PI'] },
};

const ISOLATED_PROBE_UNSET_KEYS = new Set([
  'HOME',
  'USERPROFILE',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'GEMINI_CLI_HOME',
  'GEMINI_HOME',
  'OPENCODE_CONFIG_DIR',
  'AGY_HOME',
  'KIMI_CODE_HOME',
  'PI_CODING_AGENT_DIR',
  'OAR_PI_AGENT_DIR',
]);

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function nonEmpty(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

function isExistingDir(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function normalizePathDedupKey(dirPath: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(dirPath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Resolves ordered candidate home directories to probe for a given CLI's official auth status
 * or model catalog.
 *
 * Precedence matches Leaf's execution-side runtime resolver:
 * 1. `LEAF_SLOT_POOLS_FILE` (enabled slots with existing `seedHomeDir`, honoring `defaultGroups`)
 * 2. `LEAF_DELEGATE_<CLI>_ACCOUNTS_JSON` (enabled entries with existing `seedHomeDir`)
 * 3. `LEAF_DELEGATE_<CLI>_SEED_HOME` (and `LEAF_DEVIN_HOME` for Devin)
 * 4. When no explicit runtime pool/seed home exists: host `HOME` first, followed by
 *    `<LEAF_DATA_DIR>/<cli>-home` if present as a directory (e.g. `devin-home` shared with execd).
 */
export function resolveCliAuthProbeHomeCandidates(
  cliId: CodingCliDiscovery['id'],
  env: NodeJS.ProcessEnv = process.env,
  opts: {
    readonly defaultHomeDir?: string;
    readonly platform?: NodeJS.Platform;
    readonly maxPoolSlots?: number;
  } = {},
): readonly CliAuthProbeHomeCandidate[] {
  const platform = opts.platform ?? process.platform;
  const maxPoolSlots = Math.max(1, opts.maxPoolSlots ?? DEFAULT_MAX_POOL_SLOTS);
  const aliases = CLI_POOL_ALIASES[cliId];
  const explicit: CliAuthProbeHomeCandidate[] = [];
  const seen = new Set<string>();

  const tryAddDir = (
    target: CliAuthProbeHomeCandidate[],
    rawDir: unknown,
    source: CliAuthProbeHomeSource,
    isolated: boolean,
    limit: number,
    rawProxy?: unknown,
  ): boolean => {
    if (target.length >= limit) return false;
    const trimmed = nonEmpty(rawDir);
    if (!trimmed) return false;
    const resolved = path.resolve(trimmed);
    const key = normalizePathDedupKey(resolved, platform);
    if (seen.has(key)) return false;
    if (!isExistingDir(resolved)) return false;
    seen.add(key);
    const upstreamProxyUrl = nonEmpty(rawProxy);
    target.push({ homeDir: resolved, source, isolated, ...(upstreamProxyUrl && { upstreamProxyUrl }) });
    return true;
  };

  // 1. LEAF_SLOT_POOLS_FILE
  const poolsFileRaw = nonEmpty(getEnvVar(env, 'LEAF_SLOT_POOLS_FILE', platform));
  if (poolsFileRaw) {
    try {
      const parsed = asRecord(JSON.parse(fs.readFileSync(path.resolve(poolsFileRaw), 'utf8')));
      const poolsObj = parsed ? asRecord(parsed.pools) : null;
      if (poolsObj) {
        for (const poolKey of aliases.poolKeys) {
          const poolObj = asRecord(poolsObj[poolKey]);
          if (!poolObj || !Array.isArray(poolObj.slots)) continue;
          const defaultGroups = Array.isArray(poolObj.defaultGroups)
            ? poolObj.defaultGroups.map((g) => nonEmpty(g)).filter((g): g is string => Boolean(g))
            : [];
          const slots = poolObj.slots
            .map((s) => asRecord(s))
            .filter((s): s is Record<string, unknown> => s !== null && s.enabled !== false);
          if (defaultGroups.length > 0) {
            const rank = new Map<string, number>();
            defaultGroups.forEach((g, idx) => rank.set(g, idx));
            slots.sort((a, b) => {
              const ra = rank.get(nonEmpty(a.group) ?? 'primary') ?? defaultGroups.length;
              const rb = rank.get(nonEmpty(b.group) ?? 'primary') ?? defaultGroups.length;
              return ra - rb;
            });
          }
          for (const slot of slots) {
            tryAddDir(explicit, slot.seedHomeDir, 'pool_slot', true, maxPoolSlots, slot.upstreamProxyUrl);
          }
          if (explicit.length > 0) break;
        }
      }
    } catch {
      // Fail-safe: unreadable or malformed pools file falls through cleanly.
    }
  }

  // 2. LEAF_DELEGATE_<CLI>_ACCOUNTS_JSON
  if (explicit.length === 0) {
    for (const prefix of aliases.envPrefixes) {
      const rawJson = nonEmpty(getEnvVar(env, `LEAF_DELEGATE_${prefix}_ACCOUNTS_JSON`, platform));
      if (!rawJson) continue;
      try {
        const parsed = JSON.parse(rawJson);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            const rec = asRecord(item);
            if (!rec || rec.enabled === false) continue;
            tryAddDir(explicit, rec.seedHomeDir, 'pool_slot', true, maxPoolSlots, rec.upstreamProxyUrl);
          }
        }
      } catch {
        // Ignore malformed JSON.
      }
      if (explicit.length > 0) break;
    }
  }

  // 3. LEAF_DELEGATE_<CLI>_SEED_HOME
  if (explicit.length === 0) {
    for (const prefix of aliases.envPrefixes) {
      const seedHome = nonEmpty(getEnvVar(env, `LEAF_DELEGATE_${prefix}_SEED_HOME`, platform));
      const proxy = getEnvVar(env, `LEAF_DELEGATE_${prefix}_UPSTREAM_PROXY_URL`, platform);
      if (seedHome && tryAddDir(explicit, seedHome, 'seed_home', true, maxPoolSlots, proxy)) {
        break;
      }
    }
  }

  // 4. LEAF_DEVIN_HOME (execd/host Devin override)
  if (cliId === 'devin') {
    const devinHome = nonEmpty(getEnvVar(env, 'LEAF_DEVIN_HOME', platform));
    if (devinHome) {
      tryAddDir(explicit, devinHome, 'seed_home', true, maxPoolSlots + 1);
    }
  }

  if (explicit.length > 0) {
    return explicit;
  }

  // 5. Fallback: host HOME + optional <LEAF_DATA_DIR>/<cli>-home directory
  const fallback: CliAuthProbeHomeCandidate[] = [];
  const hostHome = nonEmpty(opts.defaultHomeDir) ?? resolveHomeDir({ env, platform });
  if (hostHome) {
    seen.add(normalizePathDedupKey(hostHome, platform));
    fallback.push({ homeDir: hostHome, source: 'host_home', isolated: false });
  }

  // A host profile selected by the runtime must not fall through to a
  // different signed-in account under the Leaf data directory.
  const profileKey = cliId === 'claude' ? 'CLAUDE_CONFIG_DIR'
    : cliId === 'codex' ? 'CODEX_HOME' : cliId === 'agy' ? 'GEMINI_HOME' : undefined;
  if (profileKey && nonEmpty(getEnvVar(env, profileKey, platform))) return fallback;

  const dataDir = nonEmpty(getEnvVar(env, 'LEAF_DATA_DIR', platform));
  if (dataDir) {
    tryAddDir(fallback, path.join(path.resolve(dataDir), `${cliId}-home`), 'data_dir_home', true, fallback.length + 1);
  }

  return fallback;
}

// Match runner egress for probes and interactive logins, including tools that prefer lowercase.
export function cliSlotProxyEnv(proxy?: string | null): Record<string, string> {
  if (!proxy) return {};
  const loopback = '127.0.0.1,localhost';
  return {
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: loopback,
    http_proxy: proxy, https_proxy: proxy, all_proxy: proxy, no_proxy: loopback,
  };
}

/**
 * Builds an isolated environment pointing a CLI probe at a specific pool/seed home directory
 * without inheriting conflicting `HOME` / `XDG_*` / `CODEX_HOME` / `CLAUDE_CONFIG_DIR` overrides
 * from the parent process.
 */
export function buildIsolatedCliProbeEnv(
  baseEnv: NodeJS.ProcessEnv,
  candidate: CliAuthProbeHomeCandidate,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (!candidate.isolated) {
    return baseEnv;
  }
  const proxyEnv = cliSlotProxyEnv(candidate.upstreamProxyUrl);
  const next: NodeJS.ProcessEnv = { ...proxyEnv };
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (ISOLATED_PROBE_UNSET_KEYS.has(upper) || Object.hasOwn(proxyEnv, upper)) continue;
    next[k] = v;
  }
  const home = path.resolve(candidate.homeDir);
  next.HOME = home;
  next.XDG_CONFIG_HOME = path.join(home, '.config');
  next.XDG_DATA_HOME = path.join(home, '.local', 'share');
  next.XDG_STATE_HOME = path.join(home, '.local', 'state');
  next.XDG_CACHE_HOME = path.join(home, '.cache');
  if (platform === 'win32') {
    next.USERPROFILE = home;
    next.APPDATA = path.join(home, 'AppData', 'Roaming');
    next.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  }
  return next;
}
