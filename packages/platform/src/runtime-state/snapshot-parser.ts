// Pure snapshot contracts, `runtime-state.json` & halt-sentinel JSON parsers,
// accumulator helpers, and deterministic pool finalization (zero filesystem I/O).

import {
  CANONICAL_CLI_FAMILIES,
  parseCanonicalCliDriverName,
} from '../turn-target.ts';
import { RUNTIME_HALT_SENTINEL_PREFIX } from './signature.ts';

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

const SAFE_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function sanitizeSafeKey(rawKey: string): string | null {
  const key = rawKey.trim().toLowerCase();
  if (!key || FORBIDDEN_KEYS.has(key) || !SAFE_KEY_RE.test(key)) return null;
  return key;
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

export interface ParsedRuntimeStateAccumulator {
  present: boolean;
  hasExplicitPools: boolean;
  stateRevision: number;
  updatedAt: number | null;
  readonly entriesById: Map<string, MutableParsedEntry>;
  readonly explicitPoolById: Map<string, string>;
  readonly reauthEpochs: Map<string, number>;
}

export function createEmptySnapshot(): ReadOnlyRuntimeStateSnapshot {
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

export function createAccumulator(): ParsedRuntimeStateAccumulator {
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

export function applyParsedRuntimeStateText(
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

export function applyHaltSentinelEntry(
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

export function finalizeRuntimeStateSnapshot(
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
