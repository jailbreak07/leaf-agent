import fs from 'node:fs';
import path from 'node:path';
import { COMPACT_AT_TOKENS_MIN, PolicyStore, resolvePolicyFilePath } from './policy-store.ts';
import {
  isProductionResourcePath,
  isTestRuntime,
} from './test-guard.ts';

export const DEFAULT_COMPACT_AT_TOKENS = 200_000;
export const COMPACT_HINT_65_RATIO = 0.65;
export const COMPACT_HINT_80_RATIO = 0.8;
export const COMPACT_HINT_90_RATIO = 0.9;
export const AUTO_COMPACT_RATIO = 0.9;
export const POLICY_CONTEXT_WINDOW_CAP = 400_000;
export const MAX_POLICY_CONTEXT_WINDOW_CAP = 2_000_000;
const COMPACT_SAFETY_MARGIN_TOKENS = 10_000;
const DEFAULT_COMPACT_MAX_OUT_TOKENS = 32_768;

export interface CompactThresholds {
  policyWindow: number;
  /** Effective ceiling denominator `T100` (100% auto-compact / cap). */
  triggerTokens: number;
  auto100Tokens: number;
  urgent90Tokens: number;
  warn80Tokens: number;
  warn65Tokens: number;
  /** Alias for `urgent90Tokens`. */
  urgentTokens: number;
  /** Alias for `warn65Tokens`. */
  warnTokens: number;
}

/**
 * Resolves unified effective ceiling `T100` (`cap`) and exact `65% / 80% / 90% / 100%`
 * thresholds:
 * - Native CLI / Delegate when vendor window `W` is unknown (`contextWindowTokens == null`):
 *   `T100 = compactAtTokens` (or `DEFAULT_COMPACT_AT_TOKENS`).
 * - Small synthetic test windows (`W < 16_000`): preserves `autoBase = floor(W * 0.90)` guard
 *   with `T100 = compactAtTokens > 0 ? min(compactAtTokens, autoBase) : autoBase`.
 * - Production windows (`W >= 16_000`):
 *   `T100 = max(4_000, min(compactAtTokens, floor(0.85 * W), max(4_000, W - maxOut - 10,000)))`.
 */
export function resolveCompactThresholds(opts: {
  contextWindowTokens?: number | null;
  compactAtTokens?: number;
  maxOutputTokens?: number;
}): CompactThresholds {
  let policyWindow: number;
  let t100: number;
  if (opts.contextWindowTokens === undefined || opts.contextWindowTokens === null) {
    t100 =
      opts.compactAtTokens && opts.compactAtTokens > 0
        ? Math.floor(opts.compactAtTokens)
        : DEFAULT_COMPACT_AT_TOKENS;
    policyWindow = t100;
  } else {
    const rawW = Math.max(0, Math.floor(opts.contextWindowTokens));
    if (rawW <= 0) {
      return {
        policyWindow: 0,
        triggerTokens: 0,
        auto100Tokens: 0,
        urgent90Tokens: 0,
        warn80Tokens: 0,
        warn65Tokens: 0,
        urgentTokens: 0,
        warnTokens: 0,
      };
    }
    const configured =
      opts.compactAtTokens && opts.compactAtTokens >= COMPACT_AT_TOKENS_MIN
        ? Math.floor(opts.compactAtTokens)
        : DEFAULT_COMPACT_AT_TOKENS;
    const defaultCapRatio = Math.floor(0.85 * POLICY_CONTEXT_WINDOW_CAP);
    const explicitHighCompact =
      opts.compactAtTokens !== undefined && Math.floor(opts.compactAtTokens) > defaultCapRatio;
    const effectiveWindowCap = explicitHighCompact ? MAX_POLICY_CONTEXT_WINDOW_CAP : POLICY_CONTEXT_WINDOW_CAP;
    const W = Math.min(rawW, effectiveWindowCap);
    policyWindow = W;
    if (W < 16_000) {
      const autoBase = Math.floor(W * AUTO_COMPACT_RATIO);
      t100 =
        opts.compactAtTokens && opts.compactAtTokens > 0
          ? Math.min(Math.floor(opts.compactAtTokens), autoBase)
          : autoBase;
    } else {
      const useScaledHeadroom = opts.maxOutputTokens === undefined && W < DEFAULT_COMPACT_MAX_OUT_TOKENS * 2;
      const maxOut = useScaledHeadroom
        ? Math.min(DEFAULT_COMPACT_MAX_OUT_TOKENS, Math.floor(W * 0.25))
        : Math.max(0, Math.floor(opts.maxOutputTokens ?? DEFAULT_COMPACT_MAX_OUT_TOKENS));
      const safetyMargin = useScaledHeadroom
        ? Math.min(COMPACT_SAFETY_MARGIN_TOKENS, Math.floor(W * 0.1))
        : COMPACT_SAFETY_MARGIN_TOKENS;
      const headroomCap = Math.max(4_000, W - maxOut - safetyMargin);
      const ratioCap = Math.floor(0.85 * W);
      t100 = Math.max(4_000, Math.min(configured, ratioCap, headroomCap));
    }
  }
  const warn65Tokens = Math.floor(t100 * COMPACT_HINT_65_RATIO);
  const warn80Tokens = Math.floor(t100 * COMPACT_HINT_80_RATIO);
  const urgent90Tokens = Math.floor(t100 * COMPACT_HINT_90_RATIO);
  const auto100Tokens = t100;
  return {
    policyWindow,
    triggerTokens: auto100Tokens,
    auto100Tokens,
    urgent90Tokens,
    warn80Tokens,
    warn65Tokens,
    urgentTokens: urgent90Tokens,
    warnTokens: warn65Tokens,
  };
}

function isFileBackedDbPath(raw?: string): raw is string {
  const trimmed = raw?.trim();
  return Boolean(trimmed && trimmed !== ':memory:' && !trimmed.startsWith('file:'));
}

export interface ResolveCompactAtTokensOptions {
  /** Explicit CLI or per-call override (`explicit` or `compactAtTokens`). */
  explicit?: number;
  compactAtTokens?: number;
  policyFilePath?: string;
  policyPath?: string;
  settingsPath?: string;
  dbPath?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

const compactPolicyStoreCache = new Map<string, PolicyStore>();

function isReadableRegularPolicyFile(policyPath: string): boolean {
  try {
    const st = fs.lstatSync(policyPath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    fs.accessSync(policyPath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function getCachedPolicyStore(policyPath: string): PolicyStore {
  let store = compactPolicyStoreCache.get(policyPath);
  if (!store) {
    store = new PolicyStore({ policyPath, statCacheTtlMs: 0 });
    if (compactPolicyStoreCache.size > 32) compactPolicyStoreCache.clear();
    compactPolicyStoreCache.set(policyPath, store);
  }
  return store;
}

/**
 * Resolves effective `compactAtTokens` following canonical runtime Tier-0 precedence:
 * explicit override (`explicit` / `compactAtTokens`) > `policy.json` (`compactAtTokens`)
 * > `settings.json` (`compactAtTokens` / `compactTrigger`) > `LEAF_COMPACT_AT_TOKENS`
 * > `DEFAULT_COMPACT_AT_TOKENS` (200,000).
 */
export function resolveRuntimeCompactAtTokens(
  opts?: number | ResolveCompactAtTokensOptions,
): number {
  if (typeof opts === 'number') {
    return Number.isFinite(opts) && opts >= COMPACT_AT_TOKENS_MIN
      ? Math.floor(opts)
      : DEFAULT_COMPACT_AT_TOKENS;
  }
  if (!opts) {
    return DEFAULT_COMPACT_AT_TOKENS;
  }
  const explicitVal = opts.explicit ?? opts.compactAtTokens;
  if (
    typeof explicitVal === 'number' &&
    Number.isFinite(explicitVal) &&
    explicitVal >= COMPACT_AT_TOKENS_MIN
  ) {
    return Math.floor(explicitVal);
  }

  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const isBlockedProdPath = (candidatePath: string): boolean =>
    (isTestRuntime(env) || isTestRuntime(process.env)) &&
    isProductionResourcePath(candidatePath, 'data_dir');

  if (
    opts.policyFilePath ||
    opts.policyPath ||
    env.LEAF_POLICY_FILE?.trim() ||
    opts.dbPath ||
    env.LEAF_DATA_DIR?.trim() ||
    env.LEAF_STATE_DB?.trim()
  ) {
    let policyPath = resolvePolicyFilePath({
      policyFilePath: opts.policyFilePath ?? opts.policyPath,
      dbPath: opts.dbPath,
      env,
      cwd,
    });
    if (isBlockedProdPath(policyPath) && isFileBackedDbPath(opts.dbPath)) {
      policyPath = path.join(path.dirname(path.resolve(cwd, opts.dbPath.trim())), 'policy.json');
    }
    if (!isBlockedProdPath(policyPath) && isReadableRegularPolicyFile(policyPath)) {
      const fromPolicy = getCachedPolicyStore(policyPath).getSnapshot().policy.compactAtTokens;
      if (
        typeof fromPolicy === 'number' &&
        Number.isFinite(fromPolicy) &&
        fromPolicy >= COMPACT_AT_TOKENS_MIN
      ) {
        return Math.floor(fromPolicy);
      }
    }
  }

  const settingsCandidates: string[] = [];
  if (opts.settingsPath?.trim()) {
    settingsCandidates.push(path.resolve(cwd, opts.settingsPath.trim()));
  }
  if (env.LEAF_SETTINGS_PATH?.trim()) {
    settingsCandidates.push(path.resolve(cwd, env.LEAF_SETTINGS_PATH.trim()));
  }
  if (env.LEAF_DATA_DIR?.trim()) {
    settingsCandidates.push(path.join(path.resolve(cwd, env.LEAF_DATA_DIR.trim()), 'settings.json'));
  }
  if (isFileBackedDbPath(opts.dbPath)) {
    settingsCandidates.push(path.join(path.dirname(path.resolve(cwd, opts.dbPath.trim())), 'settings.json'));
  }
  if (isFileBackedDbPath(env.LEAF_STATE_DB)) {
    settingsCandidates.push(path.join(path.dirname(path.resolve(cwd, env.LEAF_STATE_DB.trim())), 'settings.json'));
  }
  const settingsPath = settingsCandidates.find((candidate) => !isBlockedProdPath(candidate));
  if (settingsPath) {
    try {
      const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      for (const key of ['compactAtTokens', 'compactTrigger'] as const) {
        const val = raw[key];
        const num =
          typeof val === 'number'
            ? val
            : typeof val === 'string' && val.trim()
              ? Number(val)
              : Number.NaN;
        if (Number.isFinite(num) && num >= COMPACT_AT_TOKENS_MIN) return Math.floor(num);
      }
    } catch {
      // Missing or unreadable settings.json -> fall through to env / default
    }
  }

  const envNum = Number(env.LEAF_COMPACT_AT_TOKENS);
  if (Number.isFinite(envNum) && envNum >= COMPACT_AT_TOKENS_MIN) return Math.floor(envNum);
  return DEFAULT_COMPACT_AT_TOKENS;
}

export const readRuntimeCompactAtTokens = resolveRuntimeCompactAtTokens;
