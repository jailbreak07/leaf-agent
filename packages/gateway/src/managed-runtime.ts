import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { canonicalCliModelPrefix, parseCliPrefixFromModel } from '../../platform/src/index.ts';

export const MANAGED_RUNTIME_HOST_LABEL = '托管云端节点';
const UTC8_OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const WINDOWS_FILE_URL_PATH_RE = /^\/[A-Za-z]:(?:\/|$)/;
const SCOPED_SETTING_SEP = '::';

export interface ManagedQuotaStatus {
  readonly dailyLimitTokens: number | null;
  readonly hourlyLimitTokens: number | null;
  readonly dailyUsedTokens: number;
  readonly hourlyUsedTokens: number;
  readonly dayResetTz: 'Asia/Shanghai';
}

export function isManagedRuntimeMode(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env?.LEAF_MANAGED_RUNTIME?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

const MANAGED_HOST_PATH_KEYS = new Set([
  'workdir', 'work_dir', 'workspace', 'workspace_json', 'workspacedir', 'workspace_dir',
  'workspaceroot', 'workspace_root', 'workspacepath', 'workspace_path',
  'worktreepath', 'worktree_path', 'workfileroots', 'work_file_roots',
]);

function isManagedHostPathKey(key: string): boolean {
  return MANAGED_HOST_PATH_KEYS.has(key.trim().toLowerCase());
}

/** Redact exact host-path fields on one actor/agent record and its shallow metadata. */
export function redactManagedActorRecord<T>(value: T): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const input = value as Record<string, unknown>;
  let changed = false;
  const out: Record<string, unknown> = { ...input };
  for (const [key, raw] of Object.entries(input)) {
    if (isManagedHostPathKey(key)) {
      if (raw !== null) changed = true;
      out[key] = null;
      continue;
    }
    if ((key === 'meta' || key === 'workspace') && raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const nested = redactManagedActorRecord(raw);
      if (nested !== raw) changed = true;
      out[key] = nested;
    }
  }
  return changed ? out as T : value;
}

export function inferRootRuntimeFromModel(rawModel: unknown): string | null {
  if (typeof rawModel !== 'string') return null;
  const parsed = parseCliPrefixFromModel(rawModel);
  if (!parsed) return null;
  return canonicalCliModelPrefix(parsed.cli);
}

const MANAGED_FORBIDDEN_EXACT_KEYS = new Set([
  'workspaceDir',
  'defaultWorkspace',
  'workFileRoots',
  'workPathAliases',
  'rootRuntime',
  'projectRuntime',
  'runtimeMode',
  'runtime',
  'actorRuntimes',
  'providerKind',
  'activeProviderKind',
  'defaultProvider',
  'providerBaseUrl',
  'providerKeyStagingId',
  'customProfileId',
  'provider',
  'desktop.imports',
  'gatewayPort',
  'runner',
  'engine',
  'defaultModel',
  'clearDefaultModel',
  'worker',
  'dailyBudgetCents',
  'monthlyBudgetCents',
]);

const MANAGED_FORBIDDEN_PREFIXES = ['runtime.', 'provider.', 'runner.', 'engine.'] as const;

const MANAGED_FORBIDDEN_KEY_PATTERN =
  /(?:binary|bin|cli|exec|seed|home)[._-]?path|path[._-]?(?:binary|bin|cli)|api[_-]?key|provider[_-]?key|seedHome/i;

export function isManagedRuntimeForbiddenSettingKey(storageKey: string): boolean {
  const idx = storageKey.indexOf(SCOPED_SETTING_SEP);
  const baseKey = (idx > 0 ? storageKey.slice(0, idx) : storageKey).trim();
  if (!baseKey) return false;
  if (MANAGED_FORBIDDEN_EXACT_KEYS.has(baseKey)) return true;
  if (baseKey === 'model' || baseKey.startsWith('model.')) return true;
  if (MANAGED_FORBIDDEN_PREFIXES.some((prefix) => baseKey.startsWith(prefix))) return true;
  if (MANAGED_FORBIDDEN_KEY_PATTERN.test(baseKey)) return true;
  return false;
}

export function utc8DayStartMs(nowMs: number = Date.now()): number {
  return Math.floor((nowMs + UTC8_OFFSET_MS) / DAY_MS) * DAY_MS - UTC8_OFFSET_MS;
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function posFiniteInt(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function extractAssistantRowTokens(tokenCount: unknown, metaRaw: unknown): number {
  let parsed: unknown = null;
  if (typeof metaRaw === 'string') {
    const trimmed = metaRaw.trim();
    if (trimmed) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = null;
      }
    }
  } else if (metaRaw && typeof metaRaw === 'object') {
    parsed = metaRaw;
  }

  const m = asObj(parsed);
  if (m) {
    const u = asObj(m.usage) ?? m;
    const explicitTotal = posFiniteInt(u.totalTokens ?? m.totalTokens);
    if (explicitTotal > 0) return explicitTotal;

    const inputTokens = posFiniteInt(u.inputTokens ?? m.inputTokens);
    const cacheReadTokens = posFiniteInt(u.cacheReadTokens ?? m.cacheReadTokens);
    const cacheWriteTokens = posFiniteInt(u.cacheWriteTokens ?? m.cacheWriteTokens);
    const outputTokens = posFiniteInt(u.outputTokens ?? m.outputTokens);

    if (inputTokens > 0 || cacheReadTokens > 0 || cacheWriteTokens > 0 || outputTokens > 0) {
      const engineHint = String(m.engine ?? m.driverId ?? '').toLowerCase();
      const inputIncludesCache =
        engineHint.includes('codex') ||
        u.inputTokensIncludesCache === true ||
        m.inputTokensIncludesCache === true;
      if (inputIncludesCache) {
        return Math.max(inputTokens, cacheReadTokens + cacheWriteTokens) + outputTokens;
      }
      return inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
    }
  }

  return posFiniteInt(tokenCount);
}

function resolveReadableSqliteFilePath(stateDbPath: string | null | undefined): string | null {
  if (!stateDbPath || stateDbPath === ':memory:') return null;
  if (!stateDbPath.startsWith('file:')) return stateDbPath;
  const [withoutQuery, query = ''] = stateDbPath.split('?');
  if (!withoutQuery?.startsWith('file:/') || /(?:^|&)mode=memory(?:&|$)/i.test(query)) {
    return null;
  }
  try {
    const parsed = new URL(withoutQuery);
    if (parsed.protocol !== 'file:') return null;
    const hasRemoteHost = Boolean(parsed.hostname && parsed.hostname !== 'localhost');
    if (hasRemoteHost && process.platform !== 'win32') return null;
    const useWindows =
      process.platform === 'win32' || (!hasRemoteHost && WINDOWS_FILE_URL_PATH_RE.test(parsed.pathname));
    return fileURLToPath(parsed, { windows: useWindows }) || null;
  } catch {
    return null;
  }
}

function parseQuotaLimits(env: NodeJS.ProcessEnv): {
  readonly dailyLimitTokens: number | null;
  readonly hourlyLimitTokens: number | null;
} | null {
  const rawDaily = Number(env.LEAF_MANAGED_DAILY_TOKENS || 0);
  const rawHourly = Number(env.LEAF_MANAGED_HOURLY_TOKENS || 0);
  const dailyLimitTokens = Number.isFinite(rawDaily) && rawDaily > 0 ? Math.floor(rawDaily) : null;
  const hourlyLimitTokens = Number.isFinite(rawHourly) && rawHourly > 0 ? Math.floor(rawHourly) : null;
  if (dailyLimitTokens === null && hourlyLimitTokens === null) return null;
  return { dailyLimitTokens, hourlyLimitTokens };
}

export function readManagedQuotaStatusFromDb(
  db: DatabaseSync,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): ManagedQuotaStatus | null {
  const limits = parseQuotaLimits(env);
  if (!limits) return null;

  const dayStartMs = utc8DayStartMs(nowMs);
  const hourStartMs = nowMs - HOUR_MS;
  const sinceMs = Math.min(dayStartMs, hourStartMs);

  let dailyUsedTokens = 0;
  let hourlyUsedTokens = 0;

  try {
    const rows = db
      .prepare(`SELECT created_at, token_count, meta FROM messages_meta WHERE role = 'assistant' AND created_at >= ?`)
      .all(sinceMs) as Array<{ created_at: unknown; token_count: unknown; meta: unknown }>;
    for (const row of rows) {
      const createdAt = Number(row.created_at);
      if (!Number.isFinite(createdAt)) continue;
      const tokens = extractAssistantRowTokens(row.token_count, row.meta);
      if (tokens <= 0) continue;
      if (createdAt >= dayStartMs) dailyUsedTokens += tokens;
      if (createdAt >= hourStartMs) hourlyUsedTokens += tokens;
    }
  } catch {
    return null;
  }

  return {
    dailyLimitTokens: limits.dailyLimitTokens,
    hourlyLimitTokens: limits.hourlyLimitTokens,
    dailyUsedTokens,
    hourlyUsedTokens,
    dayResetTz: 'Asia/Shanghai',
  };
}

export function readManagedQuotaStatus(
  stateDbPath: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): ManagedQuotaStatus | null {
  const limits = parseQuotaLimits(env);
  if (!limits) return null;
  const filePath = resolveReadableSqliteFilePath(stateDbPath);
  if (!filePath || !fs.existsSync(filePath)) return null;

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(filePath, { readOnly: true });
    return readManagedQuotaStatusFromDb(db, env, nowMs);
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

export function readManagedQuotaStatusForContext(ctx: {
  readonly config: { readonly stateDbPath: string };
  readonly env?: NodeJS.ProcessEnv;
  readonly store?: { readonly db?: DatabaseSync };
  readonly now?: () => number;
}): ManagedQuotaStatus | null {
  const env = ctx.env ?? process.env;
  const nowMs = ctx.now?.() ?? Date.now();
  const fromPath = readManagedQuotaStatus(ctx.config.stateDbPath, env, nowMs);
  if (fromPath !== null) return fromPath;
  if (ctx.config.stateDbPath === ':memory:' && ctx.store?.db) {
    return readManagedQuotaStatusFromDb(ctx.store.db, env, nowMs);
  }
  return null;
}
