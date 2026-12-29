// Disk persistence (with cross-process file lock + ordered dirty-op commit log)
// and immutable 403 fatal-halt sentinel I/O for RuntimeRegistry.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  RUNTIME_HALT_SENTINEL_PREFIX,
  RUNTIME_LOCKS_DIR_NAME,
  RUNTIME_STATE_FILE_NAME,
  renameWithRetrySync,
  withFileLock,
} from '../../platform/src/index.ts';
import { asObj, errorMessage, getErrnoCode } from './runner-primitives.ts';

export const STATE_FILE_NAME = RUNTIME_STATE_FILE_NAME;
export const STATE_LOCK_NAME = 'runtime-state.lock';
export const LOCKS_DIR_NAME = RUNTIME_LOCKS_DIR_NAME;
export const HALT_SENTINEL_PREFIX = RUNTIME_HALT_SENTINEL_PREFIX;

export interface MutableFamilyCooldownState {
  cooldownUntil: number | null;
  consecutive429s: number;
  last429AtMs: number | null;
  /** In-memory monotonic fault generation to prevent same-ms stale recordSuccess races. */
  last429Gen?: number;
  /** Cross-process unique identity for the latest 429 event on this family. */
  failureId?: string | null;
  /** Lock-ordered persisted revision assigned when this family 429 was committed. */
  failureRev?: number | null;
  /** Last committed disk failure identity/revision/timestamp observed (never populated by uncommitted local writes). */
  committedFailureId?: string | null;
  committedFailureRev?: number | null;
  committedLast429AtMs?: number | null;
}

export interface MutableModelUnavailableState {
  unavailableAtMs: number;
  model?: string | null;
  errorCode?: string | null;
  reason?: string | null;
  lastUnavailableGen?: number;
  failureId?: string | null;
  failureRev?: number | null;
  committedFailureId?: string | null;
  committedFailureRev?: number | null;
  committedUnavailableAtMs?: number | null;
}

export interface PersistedFamilyCooldownEntry {
  cooldownUntil: number;
  consecutive429s: number;
  last429AtMs?: number;
  failureId?: string;
  failureRev?: number;
}

export interface PersistedModelUnavailableEntry {
  unavailableAtMs: number;
  model?: string;
  errorCode?: string;
  reason?: string;
  failureId?: string;
  failureRev?: number;
}

export interface MutableRuntimeState {
  inFlight: number;
  /** In-memory role accounting for the coordinator overflow slot. */
  rootInFlightCount?: number;
  cooldownUntil: number | null;
  consecutive429s: number;
  lastUsedAt: number | null;
  last429At: number | null;
  cooldownByFamily?: Record<string, MutableFamilyCooldownState>;
  modelUnavailableByFamily?: Record<string, MutableModelUnavailableState>;
  haltedAt: number | null;
  haltReason: string | null;
  haltErrorCode: string | null;
  /** Last fatal-halt fields committed to runtime-state.json, when present. */
  committedHaltedAt?: number | null;
  committedHaltReason?: string | null;
  committedHaltErrorCode?: string | null;
  authQuarantinedAt: number | null;
  authQuarantinedUntil: number | null;
  authQuarantineReason: string | null;
  authQuarantineErrorCode: string | null;
  authQuarantineSeedMtimeMs: number | null;
  authQuarantineSeedHash?: string | null;
  lastAuthAlertAt: number | null;
  /** Short persisted probation window for ambiguous startup auth-timeout failures. */
  authProbationAt?: number | null;
  authProbationUntil?: number | null;
  authProbationReason?: string | null;
  authProbationStrikes?: number;
  /** In-memory monotonic fault generations to prevent same-ms stale recordSuccess races. */
  last429Gen?: number;
  authQuarantineGen?: number;
  authProbationGen?: number;
  /** Cross-process fault identity & lock-ordered revision for global 429, auth quarantine, and probation. */
  globalFailureId?: string | null;
  globalFailureRev?: number | null;
  committedGlobalFailureId?: string | null;
  committedGlobalFailureRev?: number | null;
  committedGlobalLast429At?: number | null;
  authId?: string | null;
  authRev?: number | null;
  committedAuthId?: string | null;
  committedAuthRev?: number | null;
  committedAuthAt?: number | null;
  authProbationId?: string | null;
  authProbationRev?: number | null;
  committedAuthProbationId?: string | null;
  committedAuthProbationRev?: number | null;
  committedAuthProbationAt?: number | null;
  /** Monotonic epoch bumped by Gateway when a slot is successfully re-authenticated. */
  reauthEpoch?: number | null;
}

export interface PersistedRuntimeStateEntry {
  cooldownUntil: number | null;
  consecutive429s: number;
  lastUsedAt: number | null;
  last429At: number | null;
  cooldownByFamily?: Record<string, PersistedFamilyCooldownEntry>;
  modelUnavailableByFamily?: Record<string, PersistedModelUnavailableEntry>;
  globalFailureId?: string;
  globalFailureRev?: number;
  authQuarantinedAt?: number | null;
  authQuarantinedUntil?: number | null;
  authQuarantineReason?: string | null;
  authQuarantineErrorCode?: string | null;
  authQuarantineSeedMtimeMs?: number | null;
  authQuarantineSeedHash?: string | null;
  lastAuthAlertAt?: number | null;
  authId?: string;
  authRev?: number;
  authProbationAt?: number | null;
  authProbationUntil?: number | null;
  authProbationReason?: string | null;
  authProbationStrikes?: number;
  authProbationId?: string;
  authProbationRev?: number;
  reauthEpoch?: number;
  haltedAt?: number | null;
  haltReason?: string | null;
  haltErrorCode?: string | null;
}

export interface CommittedRuntimeStateSnapshot {
  readonly stateRevision: number;
  readonly runtimes: Record<string, PersistedRuntimeStateEntry>;
  readonly fileSig: string | null;
}

export type RuntimeStateMutationOp =
  | {
      readonly kind: 'record_family_429';
      readonly runtimeId: string;
      readonly family: string;
      readonly cooldownUntil: number;
      readonly consecutive429s: number;
      readonly last429AtMs: number;
      readonly failureId: string;
      readonly lastUsedAt?: number | null;
    }
  | {
      readonly kind: 'clear_family_429';
      readonly runtimeId: string;
      readonly family: string;
      readonly clearedAtMs: number;
      readonly expectedFailureId?: string | null;
      readonly expectedFailureRev?: number | null;
      readonly expectedLast429AtMs?: number | null;
      readonly lastUsedAt?: number | null;
    }
  | {
      readonly kind: 'record_model_unavailable';
      readonly runtimeId: string;
      readonly family: string;
      readonly unavailableAtMs: number;
      readonly failureId: string;
      readonly model?: string | null;
      readonly errorCode?: string | null;
      readonly reason?: string | null;
      readonly lastUsedAt?: number | null;
    }
  | {
      readonly kind: 'clear_model_unavailable';
      readonly runtimeId: string;
      readonly family: string;
      readonly clearedAtMs: number;
      readonly expectedFailureId?: string | null;
      readonly expectedFailureRev?: number | null;
      readonly expectedUnavailableAtMs?: number | null;
      readonly lastUsedAt?: number | null;
    }
  | {
      readonly kind: 'record_global_429';
      readonly runtimeId: string;
      readonly cooldownUntil: number;
      readonly consecutive429s: number;
      readonly last429At: number;
      readonly failureId: string;
      readonly lastUsedAt?: number | null;
    }
  | {
      readonly kind: 'clear_global_429';
      readonly runtimeId: string;
      readonly clearedAtMs: number;
      readonly expectedFailureId?: string | null;
      readonly expectedFailureRev?: number | null;
      readonly expectedLast429AtMs?: number | null;
      readonly lastUsedAt?: number | null;
    }
  | {
      readonly kind: 'record_auth_expired';
      readonly runtimeId: string;
      readonly authQuarantinedAt: number;
      readonly authQuarantinedUntil: number;
      readonly authQuarantineReason: string | null;
      readonly authQuarantineErrorCode: string | null;
      readonly authQuarantineSeedMtimeMs: number | null;
      readonly authQuarantineSeedHash?: string | null;
      readonly lastAuthAlertAt: number | null;
      readonly authId: string;
    }
  | {
      readonly kind: 'clear_auth_quarantine';
      readonly runtimeId: string;
      readonly clearedAtMs: number;
      readonly expectedAuthId?: string | null;
      readonly expectedAuthRev?: number | null;
      readonly expectedAuthAt?: number | null;
      readonly force?: boolean;
      readonly lastUsedAt?: number | null;
    }
  | {
      readonly kind: 'record_auth_probation';
      readonly runtimeId: string;
      readonly authProbationAt: number;
      readonly authProbationUntil: number;
      readonly authProbationReason: string | null;
      readonly authProbationStrikes: number;
      readonly authProbationId: string;
    }
  | {
      readonly kind: 'clear_auth_probation';
      readonly runtimeId: string;
      readonly clearedAtMs: number;
      readonly expectedProbationId?: string | null;
      readonly expectedProbationRev?: number | null;
      readonly expectedProbationAt?: number | null;
      readonly force?: boolean;
      readonly lastUsedAt?: number | null;
    }
  | {
      readonly kind: 'record_halted_fatal';
      readonly runtimeId: string;
      readonly haltedAt: number;
      readonly haltReason: string | null;
      readonly haltErrorCode: string | null;
    }
  | {
      readonly kind: 'reinit_corrupt';
      readonly profileIds: readonly string[];
    };

const SAFE_FAMILY_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function createRuntimeFaultId(): string {
  return `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
}

export function getStateFileSignature(statePath: string): string | null {
  try {
    const st = fs.statSync(statePath, { bigint: true });
    if (!st.isFile()) return null;
    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return null;
  }
}

function sanitizeFamilyKey(rawKey: string): string | null {
  const key = rawKey.trim().toLowerCase();
  if (!key || FORBIDDEN_RECORD_KEYS.has(key) || !SAFE_FAMILY_KEY_RE.test(key)) return null;
  return key;
}

function nonEmptyStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

function posInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
}

function maxNullable(a: number | null | undefined, b: number | null | undefined): number | null {
  return a == null ? (b ?? null) : b == null ? a : Math.max(a, b);
}

function sanitizePoolIds(rawIds: unknown): string[] | null {
  if (!Array.isArray(rawIds)) return null;
  const out = new Set<string>();
  for (const v of rawIds) {
    if (typeof v !== 'string') continue;
    const trimmed = v.trim();
    if (!trimmed || FORBIDDEN_RECORD_KEYS.has(trimmed)) continue;
    out.add(trimmed);
  }
  return [...out].sort();
}

function parsePersistedPools(raw: unknown): Record<string, string[]> | undefined {
  const obj = asObj(raw);
  if (!obj) return undefined;
  const pools: Record<string, string[]> = {};
  for (const [rawPool, rawIds] of Object.entries(obj)) {
    const poolKey = sanitizeFamilyKey(rawPool);
    const ids = poolKey ? sanitizePoolIds(rawIds) : null;
    if (!poolKey || !ids) continue;
    if (ids.length > 0) pools[poolKey] = ids;
  }
  return pools;
}

function parsePersistedCooldownByFamily(
  raw: unknown,
  maxCooldownUntil: number,
): Record<string, PersistedFamilyCooldownEntry> | undefined {
  const obj = asObj(raw);
  if (!obj) return undefined;
  let out: Record<string, PersistedFamilyCooldownEntry> | undefined;
  for (const [rawKey, rawVal] of Object.entries(obj)) {
    const key = sanitizeFamilyKey(rawKey);
    const val = asObj(rawVal);
    if (!key || !val) continue;
    const rawUntil = val.cooldownUntil;
    const cooldownUntil =
      typeof rawUntil === 'number' && Number.isFinite(rawUntil) && rawUntil > 0
        ? Math.min(rawUntil, maxCooldownUntil)
        : 0;
    const consecutive429s =
      typeof val.consecutive429s === 'number' && Number.isFinite(val.consecutive429s) && val.consecutive429s >= 0
        ? Math.floor(val.consecutive429s)
        : 0;
    const last429AtMs =
      typeof val.last429AtMs === 'number' && Number.isFinite(val.last429AtMs)
        ? val.last429AtMs
        : undefined;
    const failureId = nonEmptyStr(val.failureId);
    const failureRev = posInt(val.failureRev);
    if (cooldownUntil <= 0 && consecutive429s === 0) continue;
    if (!out) out = {};
    out[key] = {
      cooldownUntil,
      consecutive429s,
      ...(last429AtMs !== undefined ? { last429AtMs } : {}),
      ...(failureId !== undefined ? { failureId } : {}),
      ...(failureRev !== undefined ? { failureRev } : {}),
    };
  }
  return out;
}

function parsePersistedModelUnavailableByFamily(
  raw: unknown,
): Record<string, PersistedModelUnavailableEntry> | undefined {
  const obj = asObj(raw);
  if (!obj) return undefined;
  let out: Record<string, PersistedModelUnavailableEntry> | undefined;
  for (const [rawKey, rawVal] of Object.entries(obj)) {
    const key = sanitizeFamilyKey(rawKey);
    const val = asObj(rawVal);
    if (!key || !val) continue;
    const unavailableAtMs =
      typeof val.unavailableAtMs === 'number' && Number.isFinite(val.unavailableAtMs) && val.unavailableAtMs >= 0
        ? val.unavailableAtMs
        : null;
    if (unavailableAtMs === null) continue;
    const model = nonEmptyStr(val.model);
    const errorCode = nonEmptyStr(val.errorCode);
    const reason = nonEmptyStr(val.reason);
    const failureId = nonEmptyStr(val.failureId);
    const failureRev = posInt(val.failureRev);
    if (!out) out = {};
    out[key] = {
      unavailableAtMs,
      ...(model !== undefined ? { model } : {}),
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(failureId !== undefined ? { failureId } : {}),
      ...(failureRev !== undefined ? { failureRev } : {}),
    };
  }
  return out;
}

function parsePersistedRuntimeEntry(
  rawEntry: unknown,
  maxCooldownUntil: number,
  maxAuthUntil: number,
): PersistedRuntimeStateEntry | null {
  const e = asObj(rawEntry);
  if (!e) return null;
  const authQuarantinedUntil =
    typeof e.authQuarantinedUntil === 'number' && Number.isFinite(e.authQuarantinedUntil)
      ? Math.min(e.authQuarantinedUntil, maxAuthUntil)
      : null;
  const authQuarantinedAt =
    typeof e.authQuarantinedAt === 'number' && Number.isFinite(e.authQuarantinedAt)
      ? e.authQuarantinedAt
      : null;
  const authQuarantineReason =
    typeof e.authQuarantineReason === 'string' && e.authQuarantineReason.trim()
      ? e.authQuarantineReason.trim()
      : null;
  const authQuarantineErrorCode =
    typeof e.authQuarantineErrorCode === 'string' && e.authQuarantineErrorCode.trim()
      ? e.authQuarantineErrorCode.trim()
      : null;
  const authQuarantineSeedMtimeMs =
    typeof e.authQuarantineSeedMtimeMs === 'number' && Number.isFinite(e.authQuarantineSeedMtimeMs)
      ? e.authQuarantineSeedMtimeMs
      : null;
  const authQuarantineSeedHash = nonEmptyStr(e.authQuarantineSeedHash) ?? null;
  const lastAuthAlertAt =
    typeof e.lastAuthAlertAt === 'number' && Number.isFinite(e.lastAuthAlertAt)
      ? e.lastAuthAlertAt
      : null;
  const diskCooldownByFamily = parsePersistedCooldownByFamily(e.cooldownByFamily, maxCooldownUntil);
  const diskModelUnavailableByFamily = parsePersistedModelUnavailableByFamily(e.modelUnavailableByFamily);
  const globalFailureId = nonEmptyStr(e.globalFailureId);
  const globalFailureRev = posInt(e.globalFailureRev);
  const authId = nonEmptyStr(e.authId);
  const authRev = posInt(e.authRev);
  const authProbationUntil =
    typeof e.authProbationUntil === 'number' && Number.isFinite(e.authProbationUntil)
      ? Math.min(e.authProbationUntil, maxCooldownUntil)
      : null;
  const authProbationAt =
    typeof e.authProbationAt === 'number' && Number.isFinite(e.authProbationAt)
      ? e.authProbationAt
      : null;
  const authProbationReason = nonEmptyStr(e.authProbationReason) ?? null;
  const authProbationStrikes = posInt(e.authProbationStrikes);
  const authProbationId = nonEmptyStr(e.authProbationId);
  const authProbationRev = posInt(e.authProbationRev);
  const reauthEpoch = posInt(e.reauthEpoch);
  const haltedAt =
    typeof e.haltedAt === 'number' && Number.isFinite(e.haltedAt) ? e.haltedAt : null;
  const haltReason = nonEmptyStr(e.haltReason) ?? null;
  const haltErrorCode = nonEmptyStr(e.haltErrorCode) ?? null;

  return {
    cooldownUntil:
      typeof e.cooldownUntil === 'number' && Number.isFinite(e.cooldownUntil)
        ? Math.min(e.cooldownUntil, maxCooldownUntil)
        : null,
    consecutive429s:
      typeof e.consecutive429s === 'number' && Number.isFinite(e.consecutive429s) && e.consecutive429s >= 0
        ? Math.floor(e.consecutive429s)
        : 0,
    lastUsedAt: typeof e.lastUsedAt === 'number' && Number.isFinite(e.lastUsedAt) ? e.lastUsedAt : null,
    last429At: typeof e.last429At === 'number' && Number.isFinite(e.last429At) ? e.last429At : null,
    ...(diskCooldownByFamily ? { cooldownByFamily: diskCooldownByFamily } : {}),
    ...(diskModelUnavailableByFamily ? { modelUnavailableByFamily: diskModelUnavailableByFamily } : {}),
    ...(globalFailureId !== undefined ? { globalFailureId } : {}),
    ...(globalFailureRev !== undefined ? { globalFailureRev } : {}),
    ...(authQuarantinedAt !== null || authQuarantinedUntil !== null || lastAuthAlertAt !== null
      ? {
          authQuarantinedAt,
          authQuarantinedUntil,
          authQuarantineReason,
          authQuarantineErrorCode,
          authQuarantineSeedMtimeMs,
          ...(authQuarantineSeedHash !== null ? { authQuarantineSeedHash } : {}),
          lastAuthAlertAt,
          ...(authId !== undefined ? { authId } : {}),
          ...(authRev !== undefined ? { authRev } : {}),
        }
      : {}),
    ...(authProbationAt !== null || authProbationUntil !== null
      ? {
          ...(authProbationAt !== null ? { authProbationAt } : {}),
          authProbationUntil,
          ...(authProbationReason !== null ? { authProbationReason } : {}),
          ...(authProbationStrikes !== undefined ? { authProbationStrikes } : {}),
          ...(authProbationId !== undefined ? { authProbationId } : {}),
          ...(authProbationRev !== undefined ? { authProbationRev } : {}),
        }
      : {}),
    ...(reauthEpoch !== undefined ? { reauthEpoch } : {}),
    ...(haltedAt !== null || haltReason !== null || haltErrorCode !== null
      ? { haltedAt, haltReason, haltErrorCode }
      : {}),
  };
}

export function readPersistedRuntimeStateSync(opts: {
  statePath: string;
  nowMs: number;
  maxVendorRetryAfterMs: number;
  maxAuthQuarantineMs?: number;
}): {
  readonly ok: true;
  readonly stateRevision: number;
  readonly runtimes: Record<string, PersistedRuntimeStateEntry>;
  readonly pools?: Record<string, string[]>;
  readonly fileSig: string | null;
} | {
  readonly ok: false;
  readonly reason: 'missing' | 'non_file' | 'io_error' | 'corrupt';
  readonly code?: string;
  readonly error?: string;
  readonly cause?: unknown;
} {
  let fileSig: string | null;
  let rawText: string;
  try {
    const st = fs.statSync(opts.statePath, { bigint: true });
    if (!st.isFile()) {
      const code = st.isDirectory() ? 'EISDIR' : 'EINVAL';
      return {
        ok: false,
        reason: 'non_file',
        code,
        error: st.isDirectory()
          ? 'EISDIR: runtime-state.json is a directory'
          : 'EINVAL: runtime-state.json is not a regular file',
      };
    }
    fileSig = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
    rawText = fs.readFileSync(opts.statePath, 'utf8');
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT') return { ok: false, reason: 'missing', code };
    return {
      ok: false,
      reason: 'io_error',
      ...(code ? { code } : {}),
      error: errorMessage(err),
      cause: err,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      reason: 'corrupt',
      code: 'ECORRUPT',
      error: errorMessage(err),
      cause: err,
    };
  }

  const root = asObj(parsed);
  const runtimesObj = root ? asObj(root.runtimes) : null;
  if (!root || root.version !== 1 || !runtimesObj) {
    return { ok: false, reason: 'corrupt', code: 'ECORRUPT', error: 'invalid schema' };
  }

  const maxCooldownUntil = opts.nowMs + opts.maxVendorRetryAfterMs;
  const maxAuthUntil = opts.nowMs + (opts.maxAuthQuarantineMs ?? 24 * 60 * 60_000);
  const stateRevision = posInt(root.stateRevision) ?? 0;
  const runtimes: Record<string, PersistedRuntimeStateEntry> = {};
  for (const [id, rawEntry] of Object.entries(runtimesObj)) {
    if (FORBIDDEN_RECORD_KEYS.has(id)) continue;
    const entry = parsePersistedRuntimeEntry(rawEntry, maxCooldownUntil, maxAuthUntil);
    if (entry) runtimes[id] = entry;
  }
  const pools = parsePersistedPools(root.pools);
  return { ok: true, stateRevision, runtimes, ...(pools !== undefined ? { pools } : {}), fileSig };
}

export const sanitizeFileSegment = (id: string): string => id.replace(/[^a-zA-Z0-9._-]/g, '_');

export function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  let tmpCreated = true;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    // Windows antivirus/indexer locks can transiently reject an otherwise valid
    // atomic rename. Keep the retry bounded, then fail the write cleanly.
    renameWithRetrySync(tmpPath, filePath, { maxAttempts: 4, baseDelayMs: 15 });
    tmpCreated = false;
  } finally {
    // Never leave a failed snapshot behind for a later process to mistake for
    // a committed state file. Ignore cleanup errors so the original write error
    // remains the one reported to the caller.
    if (tmpCreated) {
      try { fs.unlinkSync(tmpPath); } catch { /* best-effort cleanup */ }
    }
  }
}

export function loadPersistedRuntimeStates(opts: {
  statePath: string;
  states: ReadonlyMap<string, MutableRuntimeState>;
  nowMs: number;
  maxVendorRetryAfterMs: number;
  maxAuthQuarantineMs?: number;
  onCorrupt: (corruptBasename: string, errMsg: string) => void;
}): { readonly wasCorrupt: boolean; readonly fileSig: string | null } {
  const res = readPersistedRuntimeStateSync({
    statePath: opts.statePath,
    nowMs: opts.nowMs,
    maxVendorRetryAfterMs: opts.maxVendorRetryAfterMs,
    maxAuthQuarantineMs: opts.maxAuthQuarantineMs,
  });
  if (!res.ok) {
    if (res.reason === 'corrupt') {
      const corruptPath = `${opts.statePath}.corrupt.${opts.nowMs}`;
      try { fs.renameSync(opts.statePath, corruptPath); } catch { /* best-effort */ }
      opts.onCorrupt(path.basename(corruptPath), res.error ?? 'corrupt');
      return { wasCorrupt: true, fileSig: null };
    }
    return { wasCorrupt: false, fileSig: null };
  }

  for (const [id, entry] of Object.entries(res.runtimes)) {
    const st = opts.states.get(id);
    if (!st) continue;
    st.cooldownUntil = entry.cooldownUntil;
    st.consecutive429s = entry.consecutive429s;
    st.lastUsedAt = entry.lastUsedAt;
    st.last429At = entry.last429At;
    st.globalFailureId = entry.globalFailureId ?? null;
    st.globalFailureRev = entry.globalFailureRev ?? null;
    st.committedGlobalFailureId = entry.globalFailureId ?? null;
    st.committedGlobalFailureRev = entry.globalFailureRev ?? null;
    st.committedGlobalLast429At = entry.last429At ?? null;
    if (entry.cooldownByFamily) {
      const famMap: Record<string, MutableFamilyCooldownState> = {};
      for (const [fam, famEntry] of Object.entries(entry.cooldownByFamily)) {
        famMap[fam] = {
          cooldownUntil: famEntry.cooldownUntil > 0 ? famEntry.cooldownUntil : null,
          consecutive429s: famEntry.consecutive429s,
          last429AtMs: famEntry.last429AtMs ?? null,
          last429Gen: 0,
          failureId: famEntry.failureId ?? null,
          failureRev: famEntry.failureRev ?? null,
          committedFailureId: famEntry.failureId ?? null,
          committedFailureRev: famEntry.failureRev ?? null,
          committedLast429AtMs: famEntry.last429AtMs ?? null,
        };
      }
      st.cooldownByFamily = famMap;
    } else {
      delete st.cooldownByFamily;
    }
    if (entry.modelUnavailableByFamily) {
      const modelMap: Record<string, MutableModelUnavailableState> = {};
      for (const [fam, modelEntry] of Object.entries(entry.modelUnavailableByFamily)) {
        modelMap[fam] = {
          unavailableAtMs: modelEntry.unavailableAtMs,
          model: modelEntry.model ?? null,
          errorCode: modelEntry.errorCode ?? null,
          reason: modelEntry.reason ?? null,
          lastUnavailableGen: 0,
          failureId: modelEntry.failureId ?? null,
          failureRev: modelEntry.failureRev ?? null,
          committedFailureId: modelEntry.failureId ?? null,
          committedFailureRev: modelEntry.failureRev ?? null,
          committedUnavailableAtMs: modelEntry.unavailableAtMs,
        };
      }
      st.modelUnavailableByFamily = modelMap;
    } else {
      delete st.modelUnavailableByFamily;
    }
    st.authQuarantinedUntil = entry.authQuarantinedUntil ?? null;
    st.authQuarantinedAt = entry.authQuarantinedAt ?? null;
    st.authQuarantineReason = entry.authQuarantineReason ?? null;
    st.authQuarantineErrorCode = entry.authQuarantineErrorCode ?? null;
    st.authQuarantineSeedMtimeMs = entry.authQuarantineSeedMtimeMs ?? null;
    st.authQuarantineSeedHash = entry.authQuarantineSeedHash ?? null;
    st.lastAuthAlertAt = entry.lastAuthAlertAt ?? null;
    st.authId = entry.authId ?? null;
    st.authRev = entry.authRev ?? null;
    st.committedAuthId = entry.authId ?? null;
    st.committedAuthRev = entry.authRev ?? null;
    st.committedAuthAt = entry.authQuarantinedAt ?? null;
    st.authProbationAt = entry.authProbationAt ?? null;
    st.authProbationUntil = entry.authProbationUntil ?? null;
    st.authProbationReason = entry.authProbationReason ?? null;
    st.authProbationStrikes = entry.authProbationStrikes ?? 0;
    st.authProbationId = entry.authProbationId ?? null;
    st.authProbationRev = entry.authProbationRev ?? null;
    st.committedAuthProbationId = entry.authProbationId ?? null;
    st.committedAuthProbationRev = entry.authProbationRev ?? null;
    st.committedAuthProbationAt = entry.authProbationAt ?? null;
    st.reauthEpoch = entry.reauthEpoch ?? null;
    st.haltedAt = entry.haltedAt ?? null;
    st.haltReason = entry.haltReason ?? null;
    st.haltErrorCode = entry.haltErrorCode ?? null;
    st.committedHaltedAt = entry.haltedAt ?? null;
    st.committedHaltReason = entry.haltReason ?? null;
    st.committedHaltErrorCode = entry.haltErrorCode ?? null;
  }
  return { wasCorrupt: false, fileSig: res.fileSig };
}

function applySentinelFile(
  filePath: string,
  states: ReadonlyMap<string, MutableRuntimeState>,
  nowMs: number,
  fallbackRuntimeId?: string,
): void {
  let runtimeId = fallbackRuntimeId;
  let haltedAt = nowMs;
  let reason = 'halted_fatal_sentinel';
  let errorCode = 'ACCOUNT_FATAL_403';
  try {
    const rec = asObj(JSON.parse(fs.readFileSync(filePath, 'utf8')));
    if (rec) {
      if (typeof rec.runtimeId === 'string' && states.has(rec.runtimeId)) runtimeId = rec.runtimeId;
      if (typeof rec.haltedAt === 'number' && Number.isFinite(rec.haltedAt)) haltedAt = rec.haltedAt;
      if (typeof rec.reason === 'string' && rec.reason.trim()) reason = rec.reason.trim();
      if (typeof rec.errorCode === 'string' && rec.errorCode.trim()) errorCode = rec.errorCode.trim();
    }
  } catch { /* fail-closed: unreadable sentinel still keeps runtime halted */ }
  if (!runtimeId) return;
  const st = states.get(runtimeId);
  if (st && st.haltedAt === null) {
    st.haltedAt = haltedAt;
    st.haltReason = reason;
    st.haltErrorCode = errorCode;
  }
}

export function syncImmutableHaltSentinels(opts: {
  locksDir: string;
  profileIds: readonly string[];
  states: ReadonlyMap<string, MutableRuntimeState>;
  nowMs: number;
  lastLocksDirMtimeMs: number;
}): number {
  let dirStat: fs.Stats;
  try { dirStat = fs.statSync(opts.locksDir); } catch { return opts.lastLocksDirMtimeMs; }

  for (const id of opts.profileIds) {
    const st = opts.states.get(id);
    if (!st) continue;
    const expected = path.join(opts.locksDir, `${HALT_SENTINEL_PREFIX}${sanitizeFileSegment(id)}.json`);
    if (fs.existsSync(expected)) {
      applySentinelFile(expected, opts.states, opts.nowMs, id);
    } else if (st.haltedAt !== null && st.committedHaltedAt == null) {
      // A sentinel written by this process or a peer is the source of truth for legacy
      // entries that predate persisted halt fields. Once that sentinel disappears, do not
      // leave the in-memory slot permanently poisoned until the Runner restarts.
      st.haltedAt = null;
      st.haltReason = null;
      st.haltErrorCode = null;
    }
  }

  if (dirStat.mtimeMs === opts.lastLocksDirMtimeMs) return opts.lastLocksDirMtimeMs;

  const idBySafe = new Map<string, string>();
  for (const id of opts.profileIds) idBySafe.set(sanitizeFileSegment(id), id);
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(opts.locksDir, { withFileTypes: true }); } catch { return dirStat.mtimeMs; }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(HALT_SENTINEL_PREFIX) || !entry.name.endsWith('.json')) continue;
    const safeSegment = entry.name.slice(HALT_SENTINEL_PREFIX.length, -'.json'.length);
    applySentinelFile(path.join(opts.locksDir, entry.name), opts.states, opts.nowMs, idBySafe.get(safeSegment));
  }
  return dirStat.mtimeMs;
}

/**
 * Compare-and-clear guard under the cross-process file lock:
 * - When disk records a `failureId`/`authId`, ONLY an exact identity match (or lock-ordered
 *   revision dominance) authorizes deletion — completely immune to wall-clock ties and skew (`+1/0/-1`).
 * - When disk only has a lock-ordered `failureRev`, require `expectedRev >= diskRev`.
 * - For legacy v1 entries lacking both id and rev, fall back conservatively to strict timestamp
 *   ordering (`clearedAtMs > diskTs`) and never delete if disk already moved past `expectedTs`.
 */
function isClearAuthorized(opts: {
  diskId?: string | null;
  diskRev?: number | null;
  diskTs?: number | null;
  expectedId?: string | null;
  expectedRev?: number | null;
  expectedTs?: number | null;
  clearedAtMs: number;
}): boolean {
  if (opts.diskId) {
    if (opts.expectedId) return opts.expectedId === opts.diskId;
    if (opts.expectedRev != null && opts.diskRev != null) return opts.expectedRev >= opts.diskRev;
    return false;
  }
  if (opts.diskRev != null) {
    if (opts.expectedRev != null) return opts.expectedRev >= opts.diskRev;
    return false;
  }
  if (opts.diskTs != null) {
    if (opts.expectedTs != null && opts.diskTs > opts.expectedTs) return false;
    return opts.clearedAtMs > opts.diskTs;
  }
  return opts.expectedTs == null;
}

function ensurePersistedEntry(
  runtimes: Record<string, PersistedRuntimeStateEntry>,
  runtimeId: string,
): PersistedRuntimeStateEntry {
  let entry = runtimes[runtimeId];
  if (!entry) {
    entry = {
      cooldownUntil: null,
      consecutive429s: 0,
      lastUsedAt: null,
      last429At: null,
    };
    runtimes[runtimeId] = entry;
  }
  return entry;
}

function clearProbationFields(entry: PersistedRuntimeStateEntry): void {
  delete entry.authProbationAt;
  delete entry.authProbationUntil;
  delete entry.authProbationReason;
  delete entry.authProbationStrikes;
  delete entry.authProbationId;
  delete entry.authProbationRev;
}

function cleanupAuthFieldsIfEmpty(entry: PersistedRuntimeStateEntry): void {
  const hasAuth =
    entry.authQuarantinedAt != null ||
    entry.authQuarantinedUntil != null ||
    entry.lastAuthAlertAt != null;
  if (!hasAuth) {
    delete entry.authQuarantinedAt;
    delete entry.authQuarantinedUntil;
    delete entry.authQuarantineReason;
    delete entry.authQuarantineErrorCode;
    delete entry.authQuarantineSeedMtimeMs;
    delete entry.authQuarantineSeedHash;
    delete entry.lastAuthAlertAt;
    delete entry.authId;
    delete entry.authRev;
  }
}

export function applyMutationOpsToPersistedState(opts: {
  runtimes: Record<string, PersistedRuntimeStateEntry>;
  stateRevision: number;
  ops: readonly RuntimeStateMutationOp[];
  nowMs: number;
  maxVendorRetryAfterMs: number;
  maxAuthQuarantineMs?: number;
}): { stateRevision: number; runtimes: Record<string, PersistedRuntimeStateEntry> } {
  const maxCooldownUntil = opts.nowMs + opts.maxVendorRetryAfterMs;
  const maxAuthUntil = opts.nowMs + (opts.maxAuthQuarantineMs ?? 24 * 60 * 60_000);
  const runtimes = opts.runtimes;
  let rev = opts.stateRevision;

  for (const op of opts.ops) {
    switch (op.kind) {
      case 'record_family_429': {
        const safeFam = sanitizeFamilyKey(op.family);
        if (!safeFam) break;
        const entry = ensurePersistedEntry(runtimes, op.runtimeId);
        if (!entry.cooldownByFamily) entry.cooldownByFamily = {};
        const existing = entry.cooldownByFamily[safeFam];
        const clampedUntil = Math.min(op.cooldownUntil, maxCooldownUntil);
        if (existing) {
          const opExpired = clampedUntil <= opts.nowMs;
          const existingActive = existing.cooldownUntil > opts.nowMs;
          const existingLast = existing.last429AtMs ?? Number.NEGATIVE_INFINITY;
          const isStaleReplay =
            (opExpired && existingActive) ||
            (opExpired && Boolean(existing.failureId) && existing.failureId !== op.failureId) ||
            (clampedUntil <= existing.cooldownUntil && op.last429AtMs < existingLast);
          if (isStaleReplay) {
            if (op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
            break;
          }
        }
        const mergedUntil = existing ? Math.max(existing.cooldownUntil, clampedUntil) : clampedUntil;
        const mergedConsec = existing ? Math.max(existing.consecutive429s, op.consecutive429s) : op.consecutive429s;
        const mergedLast =
          existing?.last429AtMs != null ? Math.max(existing.last429AtMs, op.last429AtMs) : op.last429AtMs;
        rev += 1;
        entry.cooldownByFamily[safeFam] = {
          cooldownUntil: mergedUntil,
          consecutive429s: mergedConsec,
          last429AtMs: mergedLast,
          failureId: op.failureId,
          failureRev: rev,
        };
        if (op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
        break;
      }
      case 'clear_family_429': {
        const safeFam = sanitizeFamilyKey(op.family);
        if (!safeFam) break;
        const entry = runtimes[op.runtimeId];
        const existing = entry?.cooldownByFamily?.[safeFam];
        if (
          entry &&
          existing &&
          isClearAuthorized({
            diskId: existing.failureId,
            diskRev: existing.failureRev,
            diskTs: existing.last429AtMs,
            expectedId: op.expectedFailureId,
            expectedRev: op.expectedFailureRev,
            expectedTs: op.expectedLast429AtMs,
            clearedAtMs: op.clearedAtMs,
          })
        ) {
          delete entry.cooldownByFamily![safeFam];
          if (Object.keys(entry.cooldownByFamily!).length === 0) {
            delete entry.cooldownByFamily;
          }
          rev += 1;
        }
        if (entry && op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
        break;
      }
      case 'record_model_unavailable': {
        const safeFam = sanitizeFamilyKey(op.family);
        if (!safeFam) break;
        const entry = ensurePersistedEntry(runtimes, op.runtimeId);
        if (!entry.modelUnavailableByFamily) entry.modelUnavailableByFamily = {};
        const existing = entry.modelUnavailableByFamily[safeFam];
        // A lease acquired before a newer incompatibility was observed can settle
        // after that newer record. Keep the newer identity as the source of truth.
        if (existing && existing.unavailableAtMs > op.unavailableAtMs) {
          if (op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
          break;
        }
        rev += 1;
        entry.modelUnavailableByFamily[safeFam] = {
          unavailableAtMs: op.unavailableAtMs,
          ...(op.model?.trim() ? { model: op.model.trim() } : {}),
          ...(op.errorCode?.trim() ? { errorCode: op.errorCode.trim() } : {}),
          ...(op.reason?.trim() ? { reason: op.reason.trim() } : {}),
          failureId: op.failureId,
          failureRev: rev,
        };
        if (op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
        break;
      }
      case 'clear_model_unavailable': {
        const safeFam = sanitizeFamilyKey(op.family);
        if (!safeFam) break;
        const entry = runtimes[op.runtimeId];
        const existing = entry?.modelUnavailableByFamily?.[safeFam];
        if (
          entry &&
          existing &&
          isClearAuthorized({
            diskId: existing.failureId,
            diskRev: existing.failureRev,
            diskTs: existing.unavailableAtMs,
            expectedId: op.expectedFailureId,
            expectedRev: op.expectedFailureRev,
            expectedTs: op.expectedUnavailableAtMs,
            clearedAtMs: op.clearedAtMs,
          })
        ) {
          delete entry.modelUnavailableByFamily![safeFam];
          if (Object.keys(entry.modelUnavailableByFamily!).length === 0) {
            delete entry.modelUnavailableByFamily;
          }
          rev += 1;
        }
        if (entry && op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
        break;
      }
      case 'record_global_429': {
        const entry = ensurePersistedEntry(runtimes, op.runtimeId);
        const clampedUntil = Math.min(op.cooldownUntil, maxCooldownUntil);
        const hasExistingGlobal =
          entry.cooldownUntil !== null || entry.consecutive429s > 0 || Boolean(entry.globalFailureId);
        if (hasExistingGlobal) {
          const opExpired = clampedUntil <= opts.nowMs;
          const existingActive = entry.cooldownUntil !== null && entry.cooldownUntil > opts.nowMs;
          const existingLast = entry.last429At ?? Number.NEGATIVE_INFINITY;
          const isStaleReplay =
            (opExpired && existingActive) ||
            (opExpired && Boolean(entry.globalFailureId) && entry.globalFailureId !== op.failureId) ||
            (clampedUntil <= (entry.cooldownUntil ?? Number.NEGATIVE_INFINITY) && op.last429At < existingLast);
          if (isStaleReplay) {
            if (op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
            break;
          }
        }
        entry.cooldownUntil = maxNullable(entry.cooldownUntil, clampedUntil);
        entry.consecutive429s = Math.max(entry.consecutive429s, op.consecutive429s);
        entry.last429At = maxNullable(entry.last429At, op.last429At);
        rev += 1;
        entry.globalFailureId = op.failureId;
        entry.globalFailureRev = rev;
        if (op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
        break;
      }
      case 'clear_global_429': {
        const entry = runtimes[op.runtimeId];
        if (
          entry &&
          (entry.cooldownUntil !== null || entry.consecutive429s > 0) &&
          isClearAuthorized({
            diskId: entry.globalFailureId,
            diskRev: entry.globalFailureRev,
            diskTs: entry.last429At,
            expectedId: op.expectedFailureId,
            expectedRev: op.expectedFailureRev,
            expectedTs: op.expectedLast429AtMs,
            clearedAtMs: op.clearedAtMs,
          })
        ) {
          entry.cooldownUntil = null;
          entry.consecutive429s = 0;
          delete entry.globalFailureId;
          delete entry.globalFailureRev;
          rev += 1;
        }
        if (entry && op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
        break;
      }
      case 'record_auth_expired': {
        const entry = ensurePersistedEntry(runtimes, op.runtimeId);
        const clampedAuthUntil = Math.min(op.authQuarantinedUntil, maxAuthUntil);
        const diskAuthAt = entry.authQuarantinedAt ?? null;
        const opExpired = clampedAuthUntil <= opts.nowMs;
        const existingActive = entry.authQuarantinedUntil != null && entry.authQuarantinedUntil > opts.nowMs;
        const isStaleReplay =
          (opExpired && existingActive) ||
          (opExpired && Boolean(entry.authId) && entry.authId !== op.authId);
        if (!isStaleReplay && (diskAuthAt === null || op.authQuarantinedAt >= diskAuthAt)) {
          entry.authQuarantinedAt = op.authQuarantinedAt;
          entry.authQuarantinedUntil = maxNullable(entry.authQuarantinedUntil, clampedAuthUntil);
          entry.authQuarantineReason = op.authQuarantineReason;
          entry.authQuarantineErrorCode = op.authQuarantineErrorCode;
          entry.authQuarantineSeedMtimeMs = op.authQuarantineSeedMtimeMs;
          if (op.authQuarantineSeedHash !== undefined) {
            entry.authQuarantineSeedHash = op.authQuarantineSeedHash;
          }
          rev += 1;
          entry.authId = op.authId;
          entry.authRev = rev;
          clearProbationFields(entry);
        }
        entry.lastAuthAlertAt = maxNullable(entry.lastAuthAlertAt, op.lastAuthAlertAt);
        break;
      }
      case 'clear_auth_quarantine': {
        const entry = runtimes[op.runtimeId];
        if (entry && (entry.authQuarantinedAt != null || entry.authQuarantinedUntil != null)) {
          const authorized =
            (op.force === true &&
              (entry.authId === op.expectedAuthId ||
                entry.authQuarantinedAt == null ||
                op.clearedAtMs >= entry.authQuarantinedAt)) ||
            isClearAuthorized({
              diskId: entry.authId,
              diskRev: entry.authRev,
              diskTs: entry.authQuarantinedAt,
              expectedId: op.expectedAuthId,
              expectedRev: op.expectedAuthRev,
              expectedTs: op.expectedAuthAt,
              clearedAtMs: op.clearedAtMs,
            });
          if (authorized) {
            entry.authQuarantinedAt = null;
            entry.authQuarantinedUntil = null;
            entry.authQuarantineReason = null;
            entry.authQuarantineErrorCode = null;
            entry.authQuarantineSeedMtimeMs = null;
            entry.authQuarantineSeedHash = null;
            entry.lastAuthAlertAt = null;
            delete entry.authId;
            delete entry.authRev;
            cleanupAuthFieldsIfEmpty(entry);
            clearProbationFields(entry);
            rev += 1;
          }
        }
        if (entry && op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
        break;
      }
      case 'record_auth_probation': {
        const entry = ensurePersistedEntry(runtimes, op.runtimeId);
        const clampedUntil = Math.min(op.authProbationUntil, maxCooldownUntil);
        const diskProbAt = entry.authProbationAt ?? null;
        const opExpired = clampedUntil <= opts.nowMs;
        const existingActive = entry.authProbationUntil != null && entry.authProbationUntil > opts.nowMs;
        const isStaleReplay =
          (opExpired && existingActive) ||
          (opExpired && Boolean(entry.authProbationId) && entry.authProbationId !== op.authProbationId);
        if (!isStaleReplay && (diskProbAt === null || op.authProbationAt >= diskProbAt)) {
          entry.authProbationAt = op.authProbationAt;
          // Preserve an already-active probation deadline instead of sliding it forward indefinitely.
          entry.authProbationUntil = existingActive
            ? Math.min(entry.authProbationUntil!, clampedUntil)
            : clampedUntil;
          if (op.authProbationReason !== null) {
            entry.authProbationReason = op.authProbationReason;
          } else if (entry.authProbationReason === undefined) {
            entry.authProbationReason = 'auth_probation';
          }
          entry.authProbationStrikes = Math.max(entry.authProbationStrikes ?? 0, op.authProbationStrikes);
          rev += 1;
          entry.authProbationId = op.authProbationId;
          entry.authProbationRev = rev;
        }
        break;
      }
      case 'clear_auth_probation': {
        const entry = runtimes[op.runtimeId];
        if (entry && (entry.authProbationAt != null || entry.authProbationUntil != null)) {
          const authorized =
            (op.force === true &&
              (entry.authProbationId === op.expectedProbationId ||
                entry.authProbationAt == null ||
                op.clearedAtMs >= entry.authProbationAt)) ||
            isClearAuthorized({
              diskId: entry.authProbationId,
              diskRev: entry.authProbationRev,
              diskTs: entry.authProbationAt,
              expectedId: op.expectedProbationId,
              expectedRev: op.expectedProbationRev,
              expectedTs: op.expectedProbationAt,
              clearedAtMs: op.clearedAtMs,
            });
          if (authorized) {
            clearProbationFields(entry);
            rev += 1;
          }
        }
        if (entry && op.lastUsedAt != null) entry.lastUsedAt = maxNullable(entry.lastUsedAt, op.lastUsedAt);
        break;
      }
      case 'record_halted_fatal': {
        const entry = ensurePersistedEntry(runtimes, op.runtimeId);
        entry.haltedAt = op.haltedAt;
        entry.haltReason = op.haltReason;
        entry.haltErrorCode = op.haltErrorCode;
        rev += 1;
        break;
      }
      case 'reinit_corrupt': {
        for (const id of op.profileIds) {
          ensurePersistedEntry(runtimes, id);
        }
        rev += 1;
        break;
      }
    }
  }

  return { stateRevision: rev, runtimes };
}

export function mergeAndWriteRuntimeStateSync(opts: {
  statePath: string;
  ops: readonly RuntimeStateMutationOp[];
  pools?: Readonly<Record<string, readonly string[]>>;
  nowMs: number;
  maxVendorRetryAfterMs: number;
  maxAuthQuarantineMs?: number;
}): CommittedRuntimeStateSnapshot {
  const existing = readPersistedRuntimeStateSync({
    statePath: opts.statePath,
    nowMs: opts.nowMs,
    maxVendorRetryAfterMs: opts.maxVendorRetryAfterMs,
    maxAuthQuarantineMs: opts.maxAuthQuarantineMs,
  });
  let baseRuntimes: Record<string, PersistedRuntimeStateEntry>;
  let basePools: Record<string, string[]> | undefined;
  let baseRevision: number;
  if (existing.ok) {
    baseRuntimes = existing.runtimes;
    basePools = existing.pools !== undefined ? { ...existing.pools } : undefined;
    baseRevision = existing.stateRevision;
  } else if (existing.reason === 'missing') {
    baseRuntimes = {};
    basePools = undefined;
    baseRevision = 0;
  } else if (
    existing.reason === 'corrupt' &&
    opts.ops.some((op) => op.kind === 'reinit_corrupt')
  ) {
    baseRuntimes = {};
    basePools = undefined;
    baseRevision = 0;
  } else {
    if (existing.cause instanceof Error) {
      throw existing.cause;
    }
    const err = new Error(
      `Failed to read persisted runtime state (${existing.reason}): ${existing.error ?? 'unreadable state file'}`,
    ) as NodeJS.ErrnoException;
    if (existing.code) err.code = existing.code;
    throw err;
  }

  const next = applyMutationOpsToPersistedState({
    runtimes: baseRuntimes,
    stateRevision: baseRevision,
    ops: opts.ops,
    nowMs: opts.nowMs,
    maxVendorRetryAfterMs: opts.maxVendorRetryAfterMs,
    maxAuthQuarantineMs: opts.maxAuthQuarantineMs,
  });

  if (opts.pools !== undefined) {
    if (!basePools) basePools = {};
    for (const [rawPool, rawIds] of Object.entries(opts.pools)) {
      const poolKey = sanitizeFamilyKey(rawPool);
      const ids = poolKey ? sanitizePoolIds(rawIds) : null;
      if (!poolKey || !ids) continue;
      if (ids.length > 0) basePools[poolKey] = ids;
      else delete basePools[poolKey];
    }
  }

  writeFileAtomic(
    opts.statePath,
    `${JSON.stringify({ version: 1, stateRevision: next.stateRevision, updatedAt: opts.nowMs, ...(basePools !== undefined ? { pools: basePools } : {}), runtimes: next.runtimes }, null, 2)}\n`,
  );
  return {
    stateRevision: next.stateRevision,
    runtimes: next.runtimes,
    fileSig: getStateFileSignature(opts.statePath),
  };
}

export function persistRuntimeStateWithLock(opts: {
  dataDir: string;
  lockPath: string;
  statePath: string;
  ops: readonly RuntimeStateMutationOp[];
  pools?: Readonly<Record<string, readonly string[]>>;
  now: () => number;
  maxVendorRetryAfterMs: number;
  maxAuthQuarantineMs?: number;
}): Promise<CommittedRuntimeStateSnapshot | null> {
  if (!fs.existsSync(opts.dataDir)) return Promise.resolve(null);
  return withFileLock(
    opts.lockPath,
    () => {
      if (!fs.existsSync(opts.dataDir)) return null;
      return mergeAndWriteRuntimeStateSync({
        statePath: opts.statePath,
        ops: opts.ops,
        pools: opts.pools,
        nowMs: opts.now(),
        maxVendorRetryAfterMs: opts.maxVendorRetryAfterMs,
        maxAuthQuarantineMs: opts.maxAuthQuarantineMs,
      });
    },
    { timeoutMs: 5_000, pollMs: 10 },
  );
}
