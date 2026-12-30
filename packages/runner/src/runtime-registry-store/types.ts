// Core state types, constants, and shared sanitization helpers for RuntimeRegistry persistence.

import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  RUNTIME_HALT_SENTINEL_PREFIX,
  RUNTIME_LOCKS_DIR_NAME,
  RUNTIME_STATE_FILE_NAME,
} from '../../../platform/src/index.ts';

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
export const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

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

export const sanitizeFileSegment = (id: string): string => id.replace(/[^a-zA-Z0-9._-]/g, '_');

export function sanitizeFamilyKey(rawKey: string): string | null {
  const key = rawKey.trim().toLowerCase();
  if (!key || FORBIDDEN_RECORD_KEYS.has(key) || !SAFE_FAMILY_KEY_RE.test(key)) return null;
  return key;
}

export function nonEmptyStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

export function posInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
}

export function maxNullable(a: number | null | undefined, b: number | null | undefined): number | null {
  return a == null ? (b ?? null) : b == null ? a : Math.max(a, b);
}

export function sanitizePoolIds(rawIds: unknown): string[] | null {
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
