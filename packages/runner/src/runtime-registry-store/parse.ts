// Persisted runtime-state.json schema parsing and validation.

import fs from 'node:fs';
import { asObj, errorMessage, getErrnoCode } from '../runner-primitives.ts';
import {
  FORBIDDEN_RECORD_KEYS,
  nonEmptyStr,
  posInt,
  sanitizeFamilyKey,
  sanitizePoolIds,
  type PersistedFamilyCooldownEntry,
  type PersistedModelUnavailableEntry,
  type PersistedRuntimeStateEntry,
} from './types.ts';
import { MODEL_UNAVAILABLE_TTL_MS, normalizeModelFamily, normalizeModelIdentifier } from '../runtime-registry-policies.ts';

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
  nowMs: number,
): Record<string, PersistedModelUnavailableEntry> | undefined {
  const obj = asObj(raw);
  if (!obj) return undefined;
  let out: Record<string, PersistedModelUnavailableEntry> | undefined;
  for (const [rawKey, rawVal] of Object.entries(obj)) {
    const familyKey = sanitizeFamilyKey(rawKey);
    const val = asObj(rawVal);
    if (!familyKey || !val) continue;
    const unavailableAtMs =
      typeof val.unavailableAtMs === 'number' && Number.isFinite(val.unavailableAtMs) && val.unavailableAtMs >= 0
        ? val.unavailableAtMs
        : null;
    if (unavailableAtMs === null) continue;
    const model = nonEmptyStr(val.model);
    if (unavailableAtMs + MODEL_UNAVAILABLE_TTL_MS <= nowMs) continue;
    const concreteModel = normalizeModelIdentifier(model);
    const key = sanitizeFamilyKey(
      concreteModel && normalizeModelFamily(concreteModel) && concreteModel !== normalizeModelFamily(concreteModel)
        ? concreteModel
        : familyKey,
    );
    if (!key) continue;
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
  nowMs: number,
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
  const diskModelUnavailableByFamily = parsePersistedModelUnavailableByFamily(e.modelUnavailableByFamily, nowMs);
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
    const entry = parsePersistedRuntimeEntry(rawEntry, maxCooldownUntil, maxAuthUntil, opts.nowMs);
    if (entry) runtimes[id] = entry;
  }
  const pools = parsePersistedPools(root.pools);
  return { ok: true, stateRevision, runtimes, ...(pools !== undefined ? { pools } : {}), fileSig };
}
