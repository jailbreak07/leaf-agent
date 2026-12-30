// Single Source of Truth (SSoT) for model-family normalization and read-only inspection
// of Runner's persisted runtime state (`<dataDir>/runtime-state.json` and
// `<dataDir>/locks/runtime-halted-*.json`).
//
// Zero writes, zero file locks, zero SQLite mutations — safe for Gateway, Kernel,
// diagnostics worker threads, and Runner.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  CANONICAL_CLI_FAMILIES,
  parseCanonicalCliDriverName,
  parseCliPrefixFromModel,
  validateDelegateModelSyntax,
} from './turn-target.ts';

export type KnownModelFamily = 'claude' | 'gemini' | 'gpt';

export const RUNTIME_STATE_FILE_NAME = 'runtime-state.json';
export const RUNTIME_LOCKS_DIR_NAME = 'locks';
export const RUNTIME_HALT_SENTINEL_PREFIX = 'runtime-halted-';

export const DEFAULT_MAX_RUNTIME_COOLDOWN_HORIZON_MS = 4 * 60 * 60_000;
export const DEFAULT_MAX_RUNTIME_AUTH_HORIZON_MS = 24 * 60 * 60_000;
export const DEFAULT_RUNTIME_STATE_SIG_TTL_MS = 300;
const MAX_RUNTIME_STATE_SIG_CACHE_ENTRIES = 64;

export interface ReadOnlyFamilyCooldownState {
  readonly cooldownUntil: number;
  readonly consecutive429s: number;
  readonly last429AtMs: number | null;
}

export interface ReadOnlyRuntimeEntryState {
  readonly id: string;
  readonly agentType: string;
  readonly cooldownUntil: number | null;
  readonly consecutive429s: number;
  readonly lastUsedAt: number | null;
  readonly last429At: number | null;
  readonly cooldownByFamily?: Readonly<Record<string, ReadOnlyFamilyCooldownState>>;
  readonly authQuarantinedAt: number | null;
  readonly authQuarantinedUntil: number | null;
  readonly authQuarantineReason: string | null;
  readonly authQuarantineErrorCode: string | null;
  readonly reauthEpoch?: number | null;
  readonly haltedAt: number | null;
  readonly haltReason: string | null;
  readonly haltErrorCode: string | null;
}

export interface ReadOnlyRuntimeStateSnapshot {
  readonly present: boolean;
  readonly hasExplicitPools: boolean;
  readonly stateRevision: number;
  readonly updatedAt: number | null;
  readonly fileSig: string | null;
  readonly pools: ReadonlyMap<string, readonly ReadOnlyRuntimeEntryState[]>;
  /** Process reuse also needs host login stamps when another CLI rewrites the active pools. */
  readonly reauthEpochs: ReadonlyMap<string, number>;
}

export interface ReadRuntimeStateOptions {
  readonly dataDir?: string | null;
  readonly runtimeStatePath?: string | null;
  readonly nowMs?: number;
  readonly maxCooldownHorizonMs?: number;
  readonly maxAuthHorizonMs?: number;
}

export interface ActorRuntimeTarget {
  readonly agentType?: string;
  readonly modelFamily?: KnownModelFamily;
  /** True for non-CLI transports (`api:*`, `mock`, `mock/*`, `delegate:mock`) exempt from CLI pool cooldowns. */
  readonly exempt?: boolean;
}

export interface RuntimePoolCooldownProjection {
  readonly retryAt: number;
  readonly reason: string;
  readonly modelFamily?: KnownModelFamily;
}

interface SqlitePragmaDbLike {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

const NO_MODEL_SENTINELS = new Set<string>([
  'default',
  'auto',
  'none',
  'mock',
  'agy',
  'agy-cli',
  'antigravity',
  'agy-stream-json',
  'oar-agy',
]);

const CLI_DEFAULT_MODEL_SENTINELS = new Set<string>([
  ...NO_MODEL_SENTINELS,
  'claude',
  'claude-cli',
  'claude-code',
  'claude-stream-json',
  'oar-claude',
  'codex',
  'codex-cli',
  'codex-exec',
  'codex-exec-oneshot',
  'oar-codex',
  'codex-oar',
  'codex-app-server',
  'codex-persistent',
]);

const CLAUDE_FAMILY_RE = /(?:^|[-_/:.])(?:claude|opus|sonnet|haiku)(?:$|[-_/:.\d])/;
const GEMINI_FAMILY_RE = /(?:^|[-_/:.])(?:gemini|gemma)(?:$|[-_/:.\d])/;
const GPT_FAMILY_RE = /(?:^|[-_/:.])(?:gpt|codex|chatgpt|o[134])(?:$|[-_/:.\d])/;

const SAFE_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const dataDirByDbCache = new WeakMap<object, string | null>();

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function sanitizeSafeKey(rawKey: string): string | null {
  const key = rawKey.trim().toLowerCase();
  if (!key || FORBIDDEN_KEYS.has(key) || !SAFE_KEY_RE.test(key)) return null;
  return key;
}

function stripRoutingSpecPrefix(raw: string): string {
  let s = raw.trim().toLowerCase();
  if (s.startsWith('delegate:')) s = s.slice('delegate:'.length).trim();
  else if (s.startsWith('api:')) s = s.slice('api:'.length).trim();
  return s;
}

const CLI_DEFAULT_FAMILY_MAP: Record<string, KnownModelFamily> = {
  agy: 'gemini',
  'agy-cli': 'gemini',
  antigravity: 'gemini',
  'agy-stream-json': 'gemini',
  'oar-agy': 'gemini',
  claude: 'claude',
  'claude-cli': 'claude',
  'claude-code': 'claude',
  'claude-stream-json': 'claude',
  'oar-claude': 'claude',
  codex: 'gpt',
  'codex-cli': 'gpt',
  'codex-exec': 'gpt',
  'codex-exec-oneshot': 'gpt',
  'oar-codex': 'gpt',
  'codex-oar': 'gpt',
  'codex-app-server': 'gpt',
  'codex-persistent': 'gpt',
};

function resolveDefaultFamilyForCli(rawCli: string | null | undefined): KnownModelFamily | undefined {
  return CLI_DEFAULT_FAMILY_MAP[(rawCli ?? '').trim().toLowerCase()];
}

/**
 * Pure, deterministic model-family normalizer for rate-limit quota bucket isolation.
 * Maps resolved model / cli specs to a canonical upstream quota family:
 * - `claude-opus-5-5-high`, `agy/claude-*`, `opus-*`, `sonnet-*`, `haiku-*` -> `'claude'`
 * - `gemini-4-neon`, `agy/gemini-*`, `gemma-*` -> `'gemini'`
 * - `gpt-*`, `codex*`, `o1`/`o3`/`o4` -> `'gpt'`
 * - empty, sentinel (`default`/`auto`/`agy`/`oar-agy`/`mock/*`), or unknown -> `undefined` (account-wide fallback).
 */
export function normalizeModelFamily(rawModel: string | null | undefined): KnownModelFamily | undefined {
  if (typeof rawModel !== 'string') return undefined;
  const cleaned = stripRoutingSpecPrefix(rawModel);
  if (!cleaned) return undefined;
  if (cleaned === 'mock' || cleaned.startsWith('mock/')) return undefined;

  const slashIdx = cleaned.lastIndexOf('/');
  const modelPart = slashIdx !== -1 ? cleaned.slice(slashIdx + 1).trim() : cleaned;
  if (!modelPart || NO_MODEL_SENTINELS.has(modelPart)) return undefined;

  if (CLAUDE_FAMILY_RE.test(modelPart)) return 'claude';
  if (GEMINI_FAMILY_RE.test(modelPart)) return 'gemini';
  if (GPT_FAMILY_RE.test(modelPart)) return 'gpt';
  return undefined;
}

/**
 * Resolves the effective upstream model family for a turn.
 *
 * Preferred mode (`hasEffectiveModel: true`, used by `harness-turn-runner.ts` with the driver's
 * actual normalized model):
 * - Non-empty `effectiveModel` -> an explicit `--model` WILL be sent -> `normalizeModelFamily(effectiveModel)`
 *   (explicit unrecognized models return `undefined` for safe account-wide fallback).
 * - Empty / `undefined` `effectiveModel` -> NO `--model` will be sent -> canonical CLI default
 *   (`'gemini'` for `agy`/`oar-agy`, `'claude'` for `claude`, `'gpt'` for `codex`).
 *
 * Fallback mode (direct callers passing `{ rawCli, cliModel, resolvedModelRaw, actorModel }`):
 * - Evaluates `cliModel`, then `resolvedModelRaw` (stopping immediately when policy/default
 *   resolution produces a default sentinel — never falling back to a pre-policy `actorModel` alias).
 */
export function resolveRuntimeModelFamily(opts: {
  rawCli?: string | null;
  effectiveModel?: string | null;
  hasEffectiveModel?: boolean;
  cliModel?: string | null;
  resolvedModelRaw?: string | null;
  actorModel?: string | null;
}): KnownModelFamily | undefined {
  if (opts.hasEffectiveModel) {
    const eff = typeof opts.effectiveModel === 'string' ? opts.effectiveModel.trim() : '';
    if (eff) return normalizeModelFamily(eff);
    return resolveDefaultFamilyForCli(opts.rawCli);
  }

  const classifyCandidate = (
    raw: string | null | undefined,
  ): { kind: 'absent' | 'cli_default' | 'family' | 'explicit_unknown'; family?: KnownModelFamily } => {
    if (typeof raw !== 'string') return { kind: 'absent' };
    const cleaned = stripRoutingSpecPrefix(raw);
    if (!cleaned || cleaned === 'mock' || cleaned.startsWith('mock/')) {
      return { kind: 'absent' };
    }
    if (cleaned.includes('/mock/') || cleaned.endsWith('/mock')) {
      return { kind: 'cli_default' };
    }
    const slashIdx = cleaned.lastIndexOf('/');
    const modelPart = slashIdx !== -1 ? cleaned.slice(slashIdx + 1).trim() : cleaned;
    if (!modelPart || CLI_DEFAULT_MODEL_SENTINELS.has(modelPart)) {
      return { kind: 'cli_default' };
    }
    const fam = normalizeModelFamily(cleaned);
    if (fam) return { kind: 'family', family: fam };
    return { kind: 'explicit_unknown' };
  };

  const cliRes = classifyCandidate(opts.cliModel);
  if (cliRes.kind === 'family') return cliRes.family;
  if (cliRes.kind === 'explicit_unknown') return undefined;
  if (cliRes.kind === 'cli_default') return resolveDefaultFamilyForCli(opts.rawCli);

  const resolvedRes = classifyCandidate(opts.resolvedModelRaw);
  if (resolvedRes.kind === 'family') return resolvedRes.family;
  if (resolvedRes.kind === 'explicit_unknown') return undefined;
  if (resolvedRes.kind === 'cli_default') return resolveDefaultFamilyForCli(opts.rawCli);

  const actorRes = classifyCandidate(opts.actorModel);
  if (actorRes.kind === 'family') return actorRes.family;
  if (actorRes.kind === 'explicit_unknown') return undefined;

  return resolveDefaultFamilyForCli(opts.rawCli);
}

/**
 * Resolves an actor's configured `model` string into its canonical runtime pool (`agentType`)
 * and upstream quota bucket (`modelFamily`), matching Runner's routing semantics.
 */
export function resolveActorRuntimeTarget(rawModel: string | null | undefined): ActorRuntimeTarget {
  if (typeof rawModel !== 'string') return {};
  const trimmed = rawModel.trim();
  if (!trimmed) return {};

  const lower = trimmed.toLowerCase();
  if (
    lower === 'api' ||
    lower.startsWith('api:') ||
    lower === 'mock' ||
    lower.startsWith('mock/')
  ) {
    return { exempt: true };
  }

  const delegate = validateDelegateModelSyntax(trimmed);
  if (delegate?.ok) {
    const agentType =
      delegate.canonicalCli ?? parseCanonicalCliDriverName(delegate.engine) ?? delegate.engine.trim().toLowerCase();
    if (agentType === 'mock') {
      return { exempt: true };
    }
    const modelFamily = resolveRuntimeModelFamily({
      rawCli: agentType,
      cliModel: delegate.model ?? null,
      actorModel: trimmed,
    });
    return {
      ...(agentType ? { agentType } : {}),
      ...(modelFamily ? { modelFamily } : {}),
    };
  }

  const cliPrefix = parseCliPrefixFromModel(trimmed);
  if (cliPrefix) {
    const modelFamily = resolveRuntimeModelFamily({
      rawCli: cliPrefix.cli,
      cliModel: cliPrefix.strippedModel ?? null,
      actorModel: trimmed,
    });
    return {
      agentType: cliPrefix.cli,
      ...(modelFamily ? { modelFamily } : {}),
    };
  }

  const modelFamily = normalizeModelFamily(trimmed);
  return modelFamily ? { modelFamily } : {};
}

/**
 * Infers the `<dataDir>` for an on-disk SQLite handle via `PRAGMA database_list` (cached per
 * `DatabaseSync` instance). Returns `null` for `:memory:` or non-file handles so isolated
 * in-memory unit tests never read ambient host state.
 */
export function resolveDataDirFromSqliteDb(db: SqlitePragmaDbLike): string | null {
  if (db && typeof db === 'object' && dataDirByDbCache.has(db)) {
    return dataDirByDbCache.get(db) ?? null;
  }
  let resolved: string | null = null;
  try {
    const rows = db.prepare('PRAGMA database_list').all() as Array<{ name?: string; file?: string }>;
    const main = rows.find((r) => r?.name === 'main');
    const rawFile = typeof main?.file === 'string' ? main.file.trim() : '';
    if (rawFile && rawFile !== ':memory:' && !rawFile.startsWith('file::memory:')) {
      if (rawFile.startsWith('file:')) {
        try {
          const parsedUrl = new URL(rawFile.split('?')[0]!);
          if (parsedUrl.pathname) {
            resolved = path.dirname(path.resolve(decodeURIComponent(parsedUrl.pathname)));
          }
        } catch {
          resolved = null;
        }
      } else {
        resolved = path.dirname(path.resolve(rawFile));
      }
    }
  } catch {
    resolved = null;
  }
  if (db && typeof db === 'object') {
    dataDirByDbCache.set(db, resolved);
  }
  return resolved;
}

function resolveStateAndLocksPaths(opts: {
  dataDir?: string | null;
  runtimeStatePath?: string | null;
}): { statePath: string; locksDir: string } | null {
  const explicitState = typeof opts.runtimeStatePath === 'string' ? opts.runtimeStatePath.trim() : '';
  if (explicitState) {
    const resolvedState = path.resolve(explicitState);
    const dir = typeof opts.dataDir === 'string' && opts.dataDir.trim()
      ? path.resolve(opts.dataDir.trim())
      : path.dirname(resolvedState);
    return { statePath: resolvedState, locksDir: path.join(dir, RUNTIME_LOCKS_DIR_NAME) };
  }
  const dir = typeof opts.dataDir === 'string' ? opts.dataDir.trim() : '';
  if (!dir) return null;
  const resolvedDir = path.resolve(dir);
  return {
    statePath: path.join(resolvedDir, RUNTIME_STATE_FILE_NAME),
    locksDir: path.join(resolvedDir, RUNTIME_LOCKS_DIR_NAME),
  };
}

function listHaltSentinelNames(locksDir: string): string[] {
  try {
    return fs
      .readdirSync(locksDir, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.startsWith(RUNTIME_HALT_SENTINEL_PREFIX) && d.name.endsWith('.json'))
      .map((d) => d.name);
  } catch {
    return [];
  }
}

async function listHaltSentinelNamesAsync(locksDir: string): Promise<string[]> {
  try {
    const entries = await fsp.readdir(locksDir, { withFileTypes: true });
    return entries
      .filter((d) => d.isFile() && d.name.startsWith(RUNTIME_HALT_SENTINEL_PREFIX) && d.name.endsWith('.json'))
      .map((d) => d.name);
  } catch {
    return [];
  }
}

interface RuntimeStateSigCacheEntry {
  readonly at: number;
  readonly stateSig: string;
  readonly sentinelsNamesKey: string;
  readonly sig: string;
}

const runtimeStateSigCache = new Map<string, RuntimeStateSigCacheEntry>();

/**
 * Actively invalidates the in-process `getRuntimeStateFileSignature` short-TTL cache
 * (for a specific `<dataDir>` / `runtimeStatePath`, or globally when omitted).
 */
export function invalidateRuntimeStateFileSignatureCache(opts?: {
  dataDir?: string | null;
  runtimeStatePath?: string | null;
}): void {
  if (!opts) {
    runtimeStateSigCache.clear();
    return;
  }
  const paths = resolveStateAndLocksPaths(opts);
  if (!paths) {
    runtimeStateSigCache.clear();
    return;
  }
  runtimeStateSigCache.delete(`${paths.statePath}|${paths.locksDir}`);
}

/**
 * Cheap stat-only signature covering `runtime-state.json` and `locks/runtime-halted-*.json`
 * sentinel files ONLY (immune to ephemeral lockfile churn like `runtime-state.lock` or
 * `slot-cred-*.lock` that mutate `locks/` directory mtime).
 *
 * Uses a bounded in-process short-TTL cache (default 300ms) so hot `ResponseCache` hits on
 * `/api/bootstrap` and `/api/sync` avoid per-request `readdirSync`/`statSync` syscalls, while
 * actively invalidating on runtime-state writes.
 */
export function getRuntimeStateFileSignature(opts: {
  dataDir?: string | null;
  runtimeStatePath?: string | null;
  nowMs?: number;
  ttlMs?: number;
  invalidate?: boolean;
}): string {
  if (opts.invalidate) {
    invalidateRuntimeStateFileSignatureCache(opts);
    if (!opts.dataDir && !opts.runtimeStatePath) return 'none';
  }
  const paths = resolveStateAndLocksPaths(opts);
  if (!paths) return 'none';
  const cacheKey = `${paths.statePath}|${paths.locksDir}`;
  const nowMs = opts.nowMs ?? Date.now();
  const ttlMs = opts.ttlMs ?? DEFAULT_RUNTIME_STATE_SIG_TTL_MS;
  if (!opts.invalidate && ttlMs > 0) {
    const cached = runtimeStateSigCache.get(cacheKey);
    if (cached && nowMs >= cached.at && nowMs - cached.at < ttlMs) {
      return cached.sig;
    }
  }
  let stateSig = '0';
  try {
    const st = fs.statSync(paths.statePath, { bigint: true });
    if (st.isFile()) stateSig = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    // missing or unreadable
  }
  let sentinelsSig = '0';
  const sentinelNames = listHaltSentinelNames(paths.locksDir);
  const sentinelParts: string[] = [];
  for (const name of sentinelNames) {
    try {
      const st = fs.statSync(path.join(paths.locksDir, name), { bigint: true });
      if (st.isFile()) {
        sentinelParts.push(`${name}:${st.ino}:${st.size}:${st.mtimeNs}`);
      }
    } catch {
      // sentinel removed concurrently
    }
  }
  if (sentinelParts.length > 0) {
    sentinelParts.sort();
    sentinelsSig = sentinelParts.join(',');
  }
  const sig = stateSig === '0' && sentinelsSig === '0' ? 'none' : `${stateSig}|${sentinelsSig}`;
  const sentinelsNamesKey = [...sentinelNames].sort().join(',');
  runtimeStateSigCache.delete(cacheKey);
  if (runtimeStateSigCache.size >= MAX_RUNTIME_STATE_SIG_CACHE_ENTRIES) {
    const oldest = runtimeStateSigCache.keys().next().value;
    if (oldest !== undefined) runtimeStateSigCache.delete(oldest);
  }
  runtimeStateSigCache.set(cacheKey, { at: nowMs, stateSig, sentinelsNamesKey, sig });
  return sig;
}

function inferPoolFromRuntimeId(runtimeId: string): string {
  const lower = runtimeId.trim().toLowerCase();
  for (const prefix of CANONICAL_CLI_FAMILIES) {
    if (
      lower === prefix ||
      lower.startsWith(`${prefix}-`) ||
      lower.startsWith(`${prefix}_`) ||
      lower.startsWith(`${prefix}:`) ||
      lower.startsWith(`${prefix}/`)
    ) {
      return prefix;
    }
  }
  return 'default';
}

function normalizePoolName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase();
  if (!norm || FORBIDDEN_KEYS.has(norm)) return null;
  return parseCanonicalCliDriverName(norm) ?? norm;
}

function parseFamilyCooldownMap(
  raw: unknown,
  maxCooldownUntil: number,
): Record<string, ReadOnlyFamilyCooldownState> | undefined {
  const obj = asObj(raw);
  if (!obj) return undefined;
  let out: Record<string, ReadOnlyFamilyCooldownState> | undefined;
  for (const [rawKey, rawVal] of Object.entries(obj)) {
    const fam = sanitizeSafeKey(rawKey);
    const val = asObj(rawVal);
    if (!fam || !val) continue;
    const rawUntil = val.cooldownUntil;
    const cooldownUntil =
      typeof rawUntil === 'number' && Number.isFinite(rawUntil) && rawUntil > 0
        ? Math.min(Math.trunc(rawUntil), maxCooldownUntil)
        : 0;
    const consecutive429s =
      typeof val.consecutive429s === 'number' && Number.isFinite(val.consecutive429s) && val.consecutive429s >= 0
        ? Math.floor(val.consecutive429s)
        : 0;
    const last429AtMs =
      typeof val.last429AtMs === 'number' && Number.isFinite(val.last429AtMs)
        ? Math.trunc(val.last429AtMs)
        : null;
    if (cooldownUntil <= 0 && consecutive429s === 0) continue;
    if (!out) out = {};
    out[fam] = { cooldownUntil, consecutive429s, last429AtMs };
  }
  return out;
}

interface MutableParsedEntry {
  id: string;
  agentType: string | null;
  cooldownUntil: number | null;
  consecutive429s: number;
  lastUsedAt: number | null;
  last429At: number | null;
  cooldownByFamily?: Record<string, ReadOnlyFamilyCooldownState>;
  authQuarantinedAt: number | null;
  authQuarantinedUntil: number | null;
  authQuarantineReason: string | null;
  authQuarantineErrorCode: string | null;
  reauthEpoch: number | null;
  haltedAt: number | null;
  haltReason: string | null;
  haltErrorCode: string | null;
}

function createEmptyEntry(id: string, agentType: string | null): MutableParsedEntry {
  return {
    id,
    agentType,
    cooldownUntil: null,
    consecutive429s: 0,
    lastUsedAt: null,
    last429At: null,
    authQuarantinedAt: null,
    authQuarantinedUntil: null,
    authQuarantineReason: null,
    authQuarantineErrorCode: null,
    reauthEpoch: null,
    haltedAt: null,
    haltReason: null,
    haltErrorCode: null,
  };
}

interface ParsedRuntimeStateAccumulator {
  present: boolean;
  hasExplicitPools: boolean;
  stateRevision: number;
  updatedAt: number | null;
  readonly entriesById: Map<string, MutableParsedEntry>;
  readonly explicitPoolById: Map<string, string>;
  readonly reauthEpochs: Map<string, number>;
}

function createEmptySnapshot(): ReadOnlyRuntimeStateSnapshot {
  return {
    present: false,
    hasExplicitPools: false,
    stateRevision: 0,
    updatedAt: null,
    fileSig: null,
    pools: new Map(),
    reauthEpochs: new Map(),
  };
}

function createAccumulator(): ParsedRuntimeStateAccumulator {
  return {
    present: false,
    hasExplicitPools: false,
    stateRevision: 0,
    updatedAt: null,
    entriesById: new Map<string, MutableParsedEntry>(),
    explicitPoolById: new Map<string, string>(),
    reauthEpochs: new Map<string, number>(),
  };
}

function applyParsedRuntimeStateText(
  acc: ParsedRuntimeStateAccumulator,
  rawText: string,
  maxCooldownUntil: number,
  maxAuthUntil: number,
): void {
  const parsed = asObj(JSON.parse(rawText));
  const runtimesObj = parsed && parsed.version === 1 ? asObj(parsed.runtimes) : null;
  if (!parsed || !runtimesObj) return;

  acc.present = true;
  if (typeof parsed.stateRevision === 'number' && Number.isFinite(parsed.stateRevision) && parsed.stateRevision > 0) {
    acc.stateRevision = Math.floor(parsed.stateRevision);
  }
  if (typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)) {
    acc.updatedAt = Math.trunc(parsed.updatedAt);
  }

  // Optional additive `pools: { [agentType]: string[] }` written by Runner.
  // When explicit `pools` is present, ONLY runtime IDs listed in `pools` are active;
  // retired/disabled legacy IDs lingering in `runtimes` or `locks/runtime-halted-*.json`
  // are strictly excluded so they never mask active cooldowns or cause false quota alerts.
  const poolsObj = asObj(parsed.pools);
  if (poolsObj) {
    acc.hasExplicitPools = true;
    for (const [rawPool, rawIds] of Object.entries(poolsObj)) {
      const poolName = normalizePoolName(rawPool);
      if (!poolName || !Array.isArray(rawIds)) continue;
      for (const rawId of rawIds) {
        if (typeof rawId !== 'string') continue;
        const id = rawId.trim();
        if (!id || FORBIDDEN_KEYS.has(id)) continue;
        acc.explicitPoolById.set(id, poolName);
        if (!acc.entriesById.has(id)) {
          acc.entriesById.set(id, createEmptyEntry(id, poolName));
        }
      }
    }
  }

  for (const [id, rawEntry] of Object.entries(runtimesObj)) {
    if (!id || FORBIDDEN_KEYS.has(id)) continue;
    const e = asObj(rawEntry);
    if (!e) continue;
    const active = !acc.hasExplicitPools || acc.explicitPoolById.has(id);
    // A host default may have no pool. Keep its epoch without adding it to the
    // active pool used for scheduling, cooldowns and health checks.
    if (
      typeof e.reauthEpoch === 'number' && Number.isFinite(e.reauthEpoch) && e.reauthEpoch >= 1 &&
      (active || CANONICAL_CLI_FAMILIES.some((cli) => id === `${cli}:default`))
    ) {
      acc.reauthEpochs.set(id, Math.floor(e.reauthEpoch));
    }
    if (!active) continue;
    const entryAgentType = acc.explicitPoolById.get(id) ?? normalizePoolName(e.agentType) ?? null;
    const target = acc.entriesById.get(id) ?? createEmptyEntry(id, entryAgentType);
    if (entryAgentType) target.agentType = entryAgentType;
    target.cooldownUntil =
      typeof e.cooldownUntil === 'number' && Number.isFinite(e.cooldownUntil)
        ? Math.min(Math.trunc(e.cooldownUntil), maxCooldownUntil)
        : null;
    target.consecutive429s =
      typeof e.consecutive429s === 'number' && Number.isFinite(e.consecutive429s) && e.consecutive429s >= 0
        ? Math.floor(e.consecutive429s)
        : 0;
    target.lastUsedAt =
      typeof e.lastUsedAt === 'number' && Number.isFinite(e.lastUsedAt) ? Math.trunc(e.lastUsedAt) : null;
    target.last429At =
      typeof e.last429At === 'number' && Number.isFinite(e.last429At) ? Math.trunc(e.last429At) : null;
    const famMap = parseFamilyCooldownMap(e.cooldownByFamily, maxCooldownUntil);
    if (famMap) target.cooldownByFamily = famMap;
    target.authQuarantinedAt =
      typeof e.authQuarantinedAt === 'number' && Number.isFinite(e.authQuarantinedAt)
        ? Math.trunc(e.authQuarantinedAt)
        : null;
    target.authQuarantinedUntil =
      typeof e.authQuarantinedUntil === 'number' && Number.isFinite(e.authQuarantinedUntil)
        ? Math.min(Math.trunc(e.authQuarantinedUntil), maxAuthUntil)
        : null;
    target.authQuarantineReason =
      typeof e.authQuarantineReason === 'string' && e.authQuarantineReason.trim()
        ? e.authQuarantineReason.trim()
        : null;
    target.authQuarantineErrorCode =
      typeof e.authQuarantineErrorCode === 'string' && e.authQuarantineErrorCode.trim()
        ? e.authQuarantineErrorCode.trim()
        : null;
    target.reauthEpoch = acc.reauthEpochs.get(id) ?? null;
    acc.entriesById.set(id, target);
  }
}

function invalidateSigCacheIfChanged(
  paths: { statePath: string; locksDir: string },
  stateFileSig: string | null,
  sentinelNames: readonly string[],
): void {
  const sigCacheKey = `${paths.statePath}|${paths.locksDir}`;
  const cachedSig = runtimeStateSigCache.get(sigCacheKey);
  if (
    cachedSig &&
    (cachedSig.stateSig !== (stateFileSig ?? '0') ||
      cachedSig.sentinelsNamesKey !== [...sentinelNames].sort().join(','))
  ) {
    runtimeStateSigCache.delete(sigCacheKey);
  }
}

function applyHaltSentinelEntry(
  acc: ParsedRuntimeStateAccumulator,
  sentinelName: string,
  rawText: string | null,
  nowMs: number,
): void {
  const fallbackId = sentinelName.slice(RUNTIME_HALT_SENTINEL_PREFIX.length, -'.json'.length).trim();
  if (!fallbackId || FORBIDDEN_KEYS.has(fallbackId)) return;
  let runtimeId = fallbackId;
  let agentType: string | null = null;
  let haltedAt = Math.trunc(nowMs);
  let reason = 'halted_fatal_sentinel';
  let errorCode = 'ACCOUNT_FATAL_403';
  if (rawText !== null) {
    try {
      const rec = asObj(JSON.parse(rawText));
      if (rec) {
        if (typeof rec.runtimeId === 'string' && rec.runtimeId.trim() && !FORBIDDEN_KEYS.has(rec.runtimeId.trim())) {
          runtimeId = rec.runtimeId.trim();
        }
        agentType = normalizePoolName(rec.agentType);
        if (typeof rec.haltedAt === 'number' && Number.isFinite(rec.haltedAt)) {
          haltedAt = Math.trunc(rec.haltedAt);
        }
        if (typeof rec.reason === 'string' && rec.reason.trim()) reason = rec.reason.trim();
        if (typeof rec.errorCode === 'string' && rec.errorCode.trim()) errorCode = rec.errorCode.trim();
      }
    } catch {
      // Fail-closed: unreadable sentinel still marks runtime halted
    }
  }
  if (acc.hasExplicitPools && !acc.explicitPoolById.has(runtimeId)) return;
  acc.present = true;
  const resolvedPool = acc.explicitPoolById.get(runtimeId) ?? agentType ?? null;
  const target = acc.entriesById.get(runtimeId) ?? createEmptyEntry(runtimeId, resolvedPool);
  if (resolvedPool && !target.agentType) target.agentType = resolvedPool;
  target.haltedAt = haltedAt;
  target.haltReason = reason;
  target.haltErrorCode = errorCode;
  acc.entriesById.set(runtimeId, target);
}

function finalizeRuntimeStateSnapshot(
  acc: ParsedRuntimeStateAccumulator,
  stateFileSig: string | null,
): ReadOnlyRuntimeStateSnapshot {
  const grouped = new Map<string, ReadOnlyRuntimeEntryState[]>();
  for (const raw of acc.entriesById.values()) {
    if (acc.hasExplicitPools && !acc.explicitPoolById.has(raw.id)) continue;
    const pool = acc.explicitPoolById.get(raw.id) ?? raw.agentType ?? inferPoolFromRuntimeId(raw.id);
    const entry: ReadOnlyRuntimeEntryState = {
      id: raw.id,
      agentType: pool,
      cooldownUntil: raw.cooldownUntil,
      consecutive429s: raw.consecutive429s,
      lastUsedAt: raw.lastUsedAt,
      last429At: raw.last429At,
      ...(raw.cooldownByFamily ? { cooldownByFamily: raw.cooldownByFamily } : {}),
      authQuarantinedAt: raw.authQuarantinedAt,
      authQuarantinedUntil: raw.authQuarantinedUntil,
      authQuarantineReason: raw.authQuarantineReason,
      authQuarantineErrorCode: raw.authQuarantineErrorCode,
      ...(raw.reauthEpoch !== null ? { reauthEpoch: raw.reauthEpoch } : {}),
      haltedAt: raw.haltedAt,
      haltReason: raw.haltReason,
      haltErrorCode: raw.haltErrorCode,
    };
    let list = grouped.get(pool);
    if (!list) grouped.set(pool, (list = []));
    list.push(entry);
  }

  const sortedPools = new Map<string, readonly ReadOnlyRuntimeEntryState[]>();
  for (const poolName of [...grouped.keys()].sort((a, b) => a.localeCompare(b))) {
    const list = grouped.get(poolName)!;
    list.sort((a, b) => a.id.localeCompare(b.id));
    sortedPools.set(poolName, list);
  }

  return {
    present: acc.present,
    hasExplicitPools: acc.hasExplicitPools,
    stateRevision: acc.stateRevision,
    updatedAt: acc.updatedAt,
    fileSig: stateFileSig,
    pools: sortedPools,
    reauthEpochs: acc.reauthEpochs,
  };
}

/**
 * Passive, zero-write read of Runner's persisted `<dataDir>/runtime-state.json` and
 * `<dataDir>/locks/runtime-halted-*.json` sentinels. Never mutates disk or acquires locks.
 */
export function readRuntimeStateSnapshotSync(
  opts: ReadRuntimeStateOptions,
): ReadOnlyRuntimeStateSnapshot {
  const paths = resolveStateAndLocksPaths(opts);
  if (!paths) return createEmptySnapshot();

  const nowMs = opts.nowMs ?? Date.now();
  const maxCooldownUntil = Math.trunc(nowMs + (opts.maxCooldownHorizonMs ?? DEFAULT_MAX_RUNTIME_COOLDOWN_HORIZON_MS));
  const maxAuthUntil = Math.trunc(nowMs + (opts.maxAuthHorizonMs ?? DEFAULT_MAX_RUNTIME_AUTH_HORIZON_MS));

  let stateFileSig: string | null = null;
  const acc = createAccumulator();

  // 1. Read runtime-state.json (fail-safe on missing / non-file / corrupt JSON)
  try {
    const st = fs.statSync(paths.statePath, { bigint: true });
    if (st.isFile()) {
      stateFileSig = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
      const rawText = fs.readFileSync(paths.statePath, 'utf8');
      applyParsedRuntimeStateText(acc, rawText, maxCooldownUntil, maxAuthUntil);
    }
  } catch {
    // Missing, unreadable, or corrupt runtime-state.json -> fail-safe
  }

  // 2. Read immutable 403 fatal halt sentinels (`locks/runtime-halted-*.json`)
  const sentinelNames = listHaltSentinelNames(paths.locksDir);
  invalidateSigCacheIfChanged(paths, stateFileSig, sentinelNames);
  for (const sentinelName of sentinelNames) {
    let rawText: string | null = null;
    try {
      rawText = fs.readFileSync(path.join(paths.locksDir, sentinelName), 'utf8');
    } catch {
      rawText = null;
    }
    applyHaltSentinelEntry(acc, sentinelName, rawText, nowMs);
  }

  // 3. Group into deterministic pools sorted by pool name and runtime ID
  return finalizeRuntimeStateSnapshot(acc, stateFileSig);
}

/**
 * Async passive, zero-write read of Runner's persisted `<dataDir>/runtime-state.json` and
 * `<dataDir>/locks/runtime-halted-*.json` sentinels for non-blocking HTTP/RPC hot paths.
 */
export async function readRuntimeStateSnapshot(
  opts: ReadRuntimeStateOptions,
): Promise<ReadOnlyRuntimeStateSnapshot> {
  const paths = resolveStateAndLocksPaths(opts);
  if (!paths) return createEmptySnapshot();

  const nowMs = opts.nowMs ?? Date.now();
  const maxCooldownUntil = Math.trunc(nowMs + (opts.maxCooldownHorizonMs ?? DEFAULT_MAX_RUNTIME_COOLDOWN_HORIZON_MS));
  const maxAuthUntil = Math.trunc(nowMs + (opts.maxAuthHorizonMs ?? DEFAULT_MAX_RUNTIME_AUTH_HORIZON_MS));

  let stateFileSig: string | null = null;
  const acc = createAccumulator();

  // 1 & 2. Read runtime-state.json and list halt sentinels concurrently without blocking the event loop
  const [stateResult, sentinelNames] = await Promise.all([
    (async (): Promise<{ sig: string | null; rawText: string | null }> => {
      try {
        const st = await fsp.stat(paths.statePath, { bigint: true });
        if (!st.isFile()) return { sig: null, rawText: null };
        const sig = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
        const rawText = await fsp.readFile(paths.statePath, 'utf8');
        return { sig, rawText };
      } catch {
        return { sig: null, rawText: null };
      }
    })(),
    listHaltSentinelNamesAsync(paths.locksDir),
  ]);

  stateFileSig = stateResult.sig;
  if (stateResult.rawText !== null) {
    try {
      applyParsedRuntimeStateText(acc, stateResult.rawText, maxCooldownUntil, maxAuthUntil);
    } catch {
      // Missing, unreadable, or corrupt runtime-state.json -> fail-safe
    }
  }

  invalidateSigCacheIfChanged(paths, stateFileSig, sentinelNames);
  if (sentinelNames.length > 0) {
    const sentinelTexts = await Promise.all(
      sentinelNames.map(async (sentinelName) => {
        try {
          return await fsp.readFile(path.join(paths.locksDir, sentinelName), 'utf8');
        } catch {
          return null;
        }
      }),
    );
    for (let i = 0; i < sentinelNames.length; i += 1) {
      applyHaltSentinelEntry(acc, sentinelNames[i]!, sentinelTexts[i] ?? null, nowMs);
    }
  }

  // 3. Group into deterministic pools sorted by pool name and runtime ID
  return finalizeRuntimeStateSnapshot(acc, stateFileSig);
}

interface SlotBlockAssessment {
  readonly blocked: boolean;
  readonly retryAt: number | null;
  readonly isRateLimit: boolean;
  readonly isFamilyScoped: boolean;
}

function assessSlotForFamily(
  slot: ReadOnlyRuntimeEntryState,
  modelFamily: string | undefined,
  nowMs: number,
): SlotBlockAssessment {
  if (slot.haltedAt !== null) {
    return { blocked: true, retryAt: null, isRateLimit: false, isFamilyScoped: false };
  }

  const authUntil =
    slot.authQuarantinedUntil !== null && slot.authQuarantinedUntil > nowMs
      ? slot.authQuarantinedUntil
      : null;
  const globalUntil =
    slot.cooldownUntil !== null && slot.cooldownUntil > nowMs
      ? slot.cooldownUntil
      : null;
  const famEntry = modelFamily ? slot.cooldownByFamily?.[modelFamily] : undefined;
  const famUntil =
    famEntry && famEntry.cooldownUntil > nowMs
      ? famEntry.cooldownUntil
      : null;

  if (authUntil === null && globalUntil === null && famUntil === null) {
    return { blocked: false, retryAt: null, isRateLimit: false, isFamilyScoped: false };
  }

  const maxUntil = Math.max(authUntil ?? 0, globalUntil ?? 0, famUntil ?? 0);
  const isRateLimit = globalUntil !== null || famUntil !== null;
  const isFamilyScoped = famUntil !== null && (globalUntil === null || famUntil > globalUntil);
  return {
    blocked: true,
    retryAt: maxUntil > nowMs ? Math.trunc(maxUntil) : null,
    isRateLimit,
    isFamilyScoped,
  };
}

function evaluatePoolBlocking(
  slots: readonly ReadOnlyRuntimeEntryState[],
  modelFamily: string | undefined,
  nowMs: number,
): { allBlocked: boolean; minRetryAt: number | null; anyRateLimit: boolean; anyFamilyScoped: boolean } {
  if (slots.length === 0) {
    return { allBlocked: false, minRetryAt: null, anyRateLimit: false, anyFamilyScoped: false };
  }
  let minRetryAt = Number.POSITIVE_INFINITY;
  let anyRateLimit = false;
  let anyFamilyScoped = false;
  for (const slot of slots) {
    const a = assessSlotForFamily(slot, modelFamily, nowMs);
    if (!a.blocked) {
      return { allBlocked: false, minRetryAt: null, anyRateLimit: false, anyFamilyScoped: false };
    }
    if (a.retryAt !== null && a.retryAt > nowMs && a.retryAt < minRetryAt) {
      minRetryAt = a.retryAt;
    }
    if (a.isRateLimit) anyRateLimit = true;
    if (a.isFamilyScoped) anyFamilyScoped = true;
  }
  return {
    allBlocked: true,
    minRetryAt: Number.isFinite(minRetryAt) ? Math.trunc(minRetryAt) : null,
    anyRateLimit,
    anyFamilyScoped,
  };
}

function selectCandidatePoolsForActor(
  snapshot: ReadOnlyRuntimeStateSnapshot,
  target: ActorRuntimeTarget,
): Array<readonly ReadOnlyRuntimeEntryState[]> {
  if (target.exempt || snapshot.pools.size === 0) return [];
  if (target.agentType) {
    const exact = snapshot.pools.get(target.agentType);
    if (exact && exact.length > 0) return [exact];
    // Legacy runtime-state.json without explicit `pools` or prefixed IDs
    if (!snapshot.hasExplicitPools && snapshot.pools.size === 1) {
      const def = snapshot.pools.get('default');
      if (def && def.length > 0) return [def];
    }
    return [];
  }

  if (snapshot.pools.size === 1) {
    return [...snapshot.pools.values()].filter((slots) => slots.length > 0);
  }

  if (target.modelFamily === 'claude') {
    const matched = ['agy', 'claude', 'default']
      .map((p) => snapshot.pools.get(p))
      .filter((s): s is readonly ReadOnlyRuntimeEntryState[] => Boolean(s && s.length > 0));
    if (matched.length > 0) return matched;
  } else if (target.modelFamily === 'gemini') {
    const matched = ['agy', 'default']
      .map((p) => snapshot.pools.get(p))
      .filter((s): s is readonly ReadOnlyRuntimeEntryState[] => Boolean(s && s.length > 0));
    if (matched.length > 0) return matched;
  } else if (target.modelFamily === 'gpt') {
    const matched = ['codex', 'agy', 'default']
      .map((p) => snapshot.pools.get(p))
      .filter((s): s is readonly ReadOnlyRuntimeEntryState[] => Boolean(s && s.length > 0));
    if (matched.length > 0) return matched;
  }

  return [...snapshot.pools.values()].filter((slots) => slots.length > 0);
}

/**
 * Evaluates whether an actor (given its configured `actor.model`) is currently blocked by
 * an all-slot pool cooldown in Runner's `runtime-state.json` (+ 403 halt sentinels).
 * Respects `cooldownByFamily` isolation so a Claude 429 never falsely cools down Gemini actors.
 */
export function evaluateActorRuntimePoolCooldown(
  snapshot: ReadOnlyRuntimeStateSnapshot,
  rawModel: string | null | undefined,
  nowMs: number,
): RuntimePoolCooldownProjection | null {
  if (!snapshot.present || snapshot.pools.size === 0) return null;
  const target = resolveActorRuntimeTarget(rawModel);
  if (target.exempt) return null;
  const candidatePools = selectCandidatePoolsForActor(snapshot, target);
  if (candidatePools.length === 0) return null;

  let minRetryAt = Number.POSITIVE_INFINITY;
  let anyRateLimit = false;
  let anyFamilyScoped = false;

  for (const slots of candidatePools) {
    const res = evaluatePoolBlocking(slots, target.modelFamily, nowMs);
    if (!res.allBlocked) return null;
    if (res.minRetryAt !== null && res.minRetryAt < minRetryAt) {
      minRetryAt = res.minRetryAt;
    }
    if (res.anyRateLimit) anyRateLimit = true;
    if (res.anyFamilyScoped) anyFamilyScoped = true;
  }

  if (!Number.isFinite(minRetryAt) || minRetryAt <= nowMs) return null;

  const reason = !anyRateLimit
    ? 'all_auth_required'
    : anyFamilyScoped && target.modelFamily
      ? `all_cooldown:${target.modelFamily}`
      : 'all_cooldown';

  return {
    retryAt: Math.trunc(minRetryAt),
    reason,
    ...(target.modelFamily ? { modelFamily: target.modelFamily } : {}),
  };
}

/**
 * Returns the earliest future recovery timestamp (`> nowMs`) across any currently all-blocked
 * pool or `(pool, modelFamily)` pair in Runner's `runtime-state.json`. Used to cap `/api/bootstrap`
 * and `/api/sync` cache TTLs so recovered pools surface immediately.
 */
export function getEarliestRuntimePoolRetryAt(
  snapshot: ReadOnlyRuntimeStateSnapshot,
  nowMs: number,
): number | null {
  if (!snapshot.present || snapshot.pools.size === 0) return null;
  let minAt = Number.POSITIVE_INFINITY;

  for (const slots of snapshot.pools.values()) {
    if (slots.length === 0) continue;

    const globalRes = evaluatePoolBlocking(slots, undefined, nowMs);
    if (globalRes.allBlocked && globalRes.minRetryAt !== null && globalRes.minRetryAt < minAt) {
      minAt = globalRes.minRetryAt;
    }

    const families = new Set<string>();
    for (const slot of slots) {
      if (!slot.cooldownByFamily) continue;
      for (const [fam, cd] of Object.entries(slot.cooldownByFamily)) {
        if (cd.cooldownUntil > nowMs) families.add(fam);
      }
    }
    for (const fam of families) {
      const famRes = evaluatePoolBlocking(slots, fam, nowMs);
      if (famRes.allBlocked && famRes.minRetryAt !== null && famRes.minRetryAt < minAt) {
        minAt = famRes.minRetryAt;
      }
    }
  }

  return Number.isFinite(minAt) ? Math.trunc(minAt) : null;
}
