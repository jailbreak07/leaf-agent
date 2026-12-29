// Shift schedule configuration parsing, timezone/window compilation,
// deterministic daily triangular jitter, and pure shift phase evaluation
// extracted from `shift-rotation-policy.ts`.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { asObj } from './runner-primitives.ts';
import type { ActorRoleClass, RuntimeSelectionContext } from './runtime-registry.ts';
import type { PersistentWorkerLifecycleManager, WorkerLifecycleState } from './worker-lifecycle.ts';

export type ShiftPhase = 'ACTIVE' | 'DRAINING' | 'DRAIN_OVERFLOW' | 'RESTING';
export type ShiftEdge = 'activeStart' | 'drainStart' | 'shiftEnd';

export interface ShiftRuntimeSelectionContext extends RuntimeSelectionContext {
  readonly activeBackgroundTasks?: number;
  readonly workerLifecycleState?: WorkerLifecycleState;
}

export interface ScheduleWindowRotationPolicyOptions {
  readonly workerLifecycle?: Pick<PersistentWorkerLifecycleManager, 'isProtectedFromEviction' | 'get'>;
}

export interface ShiftWindowSpec {
  readonly runtimeId: string; readonly activeStart: string; readonly drainStart: string;
  readonly shiftEnd: string; readonly maxConcurrency?: number; readonly weight?: number;
}
export interface ShiftScheduleConfig {
  readonly version?: number; readonly timezone?: string; readonly jitterSeed?: string;
  readonly maxJitterMinutes?: number; readonly idleCacheTtlMs?: Partial<Record<ActorRoleClass, number>>;
  readonly hardDrainOffsetMs?: Partial<Record<ActorRoleClass, number>>; readonly suggestCompactLeadMs?: number;
  readonly allCooldownWaitThresholdMs?: number; readonly emergencyStandbyMaxConcurrency?: number;
  readonly emergencyStandbyTtlMs?: number; readonly alertDedupMs?: number; readonly hostMaxConcurrency?: number;
  readonly shifts: readonly ShiftWindowSpec[];
}
export interface ResolvedShiftWindow {
  readonly localDate: string; readonly activeStartMs: number; readonly drainStartMs: number; readonly shiftEndMs: number;
}
export interface ShiftPhaseEvaluation {
  readonly runtimeId: string; readonly phase: ShiftPhase; readonly window: ResolvedShiftWindow | null; readonly restedMs: number;
}
export interface EmergencyStandbyState {
  readonly runtimeId: string; readonly activatedAt: number; readonly expiresAt: number; readonly maxConcurrency: number; readonly modelFamily?: string;
}
export interface ShiftSchedulePolicyOverrides {
  readonly scheduleConfigPath?: string; readonly emergencyStandbyCap?: number;
  readonly emergencyStandbyTtlMs?: number; readonly idleCacheTtlMs?: Record<string, number>;
}
export interface CompiledShiftSpec {
  readonly spec: ShiftWindowSpec;
  readonly activeStartMin: number;
  readonly drainStartMin: number;
  readonly shiftEndMin: number;
}

export const DEFAULT_SHIFT_DEFAULTS = {
  timezone: 'Asia/Shanghai', jitterSeed: 'leaf-shift-v1', maxJitterMinutes: 14,
  idleCacheTtlMs: { coordinator: 30 * 60_000, persistent_worker: 55 * 60_000, ephemeral: 0 } as Readonly<Record<ActorRoleClass, number>>,
  hardDrainOffsetMs: { coordinator: 30 * 60_000, persistent_worker: 0, ephemeral: -60 * 60_000 } as Readonly<Record<ActorRoleClass, number>>,
  suggestCompactLeadMs: 15 * 60_000, allCooldownWaitThresholdMs: 90_000,
  emergencyStandbyMaxConcurrency: 3, emergencyStandbyTtlMs: 30 * 60_000,
  alertDedupMs: 15 * 60_000, hostMaxConcurrency: 10,
} as const;

const DAY_MS = 24 * 60 * 60_000;
const HHMM_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const FIXED_UTC_OFFSET_RE = /^(?:UTC|GMT)(?:([+-])(\d{1,2})(?::?([0-5]\d))?)?$/i;

export function parseShiftTimeMinutes(raw: string, label: string): number {
  const m = HHMM_RE.exec(raw.trim());
  if (!m) throw new Error(`Invalid shift time "${raw}" for ${label} (expected HH:MM)`);
  return Number.parseInt(m[1]!, 10) * 60 + Number.parseInt(m[2]!, 10);
}

function resolveFixedOffsetMinutes(tz: string): number | null {
  const trimmed = tz.trim();
  if (trimmed === 'Asia/Shanghai' || trimmed === 'Asia/Chongqing' || trimmed === 'Asia/Hong_Kong' || trimmed === 'Asia/Taipei') {
    return 8 * 60;
  }
  const m = FIXED_UTC_OFFSET_RE.exec(trimmed);
  if (!m) return null;
  if (!m[1] || !m[2]) return 0;
  const sign = m[1] === '-' ? -1 : 1;
  const hours = Number.parseInt(m[2], 10);
  const mins = m[3] ? Number.parseInt(m[3], 10) : 0;
  if (hours > 14) throw new Error(`Invalid UTC offset timezone "${tz}"`);
  return sign * (hours * 60 + mins);
}

const DTF_CACHE = new Map<string, Intl.DateTimeFormat>();

function getCachedDateTimeFormat(tz: string): Intl.DateTimeFormat {
  let dtf = DTF_CACHE.get(tz);
  if (!dtf) {
    dtf = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    DTF_CACHE.set(tz, dtf);
  }
  return dtf;
}

function getTimeZoneOffsetMinutes(tz: string, epochMs: number): number {
  const fixed = resolveFixedOffsetMinutes(tz);
  if (fixed !== null) return fixed;
  const parts = getCachedDateTimeFormat(tz).formatToParts(new Date(epochMs));
  const num = (type: string) => Number.parseInt(parts.find((p) => p.type === type)?.value ?? '0', 10);
  const asUtc = Date.UTC(num('year'), num('month') - 1, num('day'), num('hour'), num('minute'), num('second'));
  return Math.round((asUtc - Math.floor(epochMs / 1_000) * 1_000) / 60_000);
}

function formatDayNumber(dayNum: number): string {
  return new Date(dayNum * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Deterministic daily triangular jitter in `[-maxJitterMinutes, +maxJitterMinutes]`
 * derived from SHA-256(`${seed}\0${runtimeId}\0${localDate}\0${edge}`).
 */
export function computeDailyTriangularJitterMinutes(
  seed: string,
  runtimeId: string,
  localDate: string,
  edge: ShiftEdge,
  maxJitterMinutes: number = DEFAULT_SHIFT_DEFAULTS.maxJitterMinutes,
): number {
  const bound = Math.max(0, Math.floor(maxJitterMinutes));
  if (bound === 0) return 0;
  const digest = crypto
    .createHash('sha256')
    .update(`${seed}\0${runtimeId}\0${localDate}\0${edge}`)
    .digest();
  const u1 = digest.readUInt32BE(0) / 0x1_0000_0000;
  const u2 = digest.readUInt32BE(4) / 0x1_0000_0000;
  const tri = (u1 + u2 - 1) * bound;
  const clamped = Math.max(-bound, Math.min(bound, Math.round(tri)));
  return clamped === 0 ? 0 : clamped;
}

export function inferActorRoleClass(
  actorKind: RuntimeSelectionContext['actorKind'],
  actorId: string,
): ActorRoleClass {
  if (actorKind === 'root') return 'coordinator';
  if (actorKind === 'command') return 'ephemeral';
  if (actorKind === 'worker' && actorId.startsWith('dream-')) return 'ephemeral';
  return 'persistent_worker';
}

export function compileShiftWindowMinutes(
  runtimeId: string,
  activeStart: string,
  drainStart: string,
  shiftEnd: string,
  labelPrefix: string,
): { activeStartMin: number; drainStartMin: number; shiftEndMin: number } {
  const activeStartMin = parseShiftTimeMinutes(activeStart, `${labelPrefix}.activeStart`);
  let drainStartMin = parseShiftTimeMinutes(drainStart, `${labelPrefix}.drainStart`);
  if (drainStartMin <= activeStartMin) drainStartMin += 1440;
  let shiftEndMin = parseShiftTimeMinutes(shiftEnd, `${labelPrefix}.shiftEnd`);
  if (shiftEndMin < drainStartMin) shiftEndMin += 1440;
  if (shiftEndMin < drainStartMin || shiftEndMin - activeStartMin >= 1440) {
    throw new Error(
      `Invalid shift window for "${runtimeId}": activeStart=${activeStart}, drainStart=${drainStart}, shiftEnd=${shiftEnd} (must satisfy activeStart < drainStart <= shiftEnd and total duration < 24h)`,
    );
  }
  return { activeStartMin, drainStartMin, shiftEndMin };
}

export function parseShiftScheduleConfig(raw: unknown): ShiftScheduleConfig {
  const root = asObj(raw);
  if (!root) throw new Error('Shift schedule config must be a JSON object');
  if (!Array.isArray(root.shifts) || root.shifts.length === 0) {
    throw new Error('Shift schedule config requires a non-empty "shifts" array');
  }

  const timezone = typeof root.timezone === 'string' && root.timezone.trim()
    ? root.timezone.trim()
    : DEFAULT_SHIFT_DEFAULTS.timezone;
  // Validate timezone eagerly and warm cache
  if (resolveFixedOffsetMinutes(timezone) === null) {
    getCachedDateTimeFormat(timezone).format(0);
  }

  const seenIds = new Set<string>();
  const shifts: ShiftWindowSpec[] = [];
  for (let i = 0; i < root.shifts.length; i += 1) {
    const rec = asObj(root.shifts[i]);
    if (!rec) throw new Error(`shifts[${i}] must be an object`);
    const runtimeId = typeof rec.runtimeId === 'string' && rec.runtimeId.trim() ? rec.runtimeId.trim() : '';
    if (!runtimeId) throw new Error(`shifts[${i}].runtimeId must be a non-empty string`);
    if (seenIds.has(runtimeId)) throw new Error(`Duplicate runtimeId "${runtimeId}" in shift schedule`);
    seenIds.add(runtimeId);

    const activeStart = typeof rec.activeStart === 'string' ? rec.activeStart.trim() : '';
    const drainStart = typeof rec.drainStart === 'string' ? rec.drainStart.trim() : '';
    const shiftEnd = typeof rec.shiftEnd === 'string' ? rec.shiftEnd.trim() : '';
    compileShiftWindowMinutes(runtimeId, activeStart, drainStart, shiftEnd, `shifts[${i}]`);

    const maxConcurrency =
      typeof rec.maxConcurrency === 'number' && Number.isFinite(rec.maxConcurrency) && rec.maxConcurrency >= 1
        ? Math.floor(rec.maxConcurrency)
        : undefined;
    const weight =
      typeof rec.weight === 'number' && Number.isFinite(rec.weight) && rec.weight > 0 ? rec.weight : undefined;

    shifts.push({
      runtimeId,
      activeStart,
      drainStart,
      shiftEnd,
      ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
      ...(weight !== undefined ? { weight } : {}),
    });
  }

  const optNum = (v: unknown, min: number): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= min ? v : undefined;

  const parseRoleMap = (rawMap: unknown, min: number): Partial<Record<ActorRoleClass, number>> | undefined => {
    const obj = asObj(rawMap);
    if (!obj) return undefined;
    const out: Partial<Record<ActorRoleClass, number>> = {};
    for (const role of ['coordinator', 'persistent_worker', 'ephemeral'] as const) {
      const val = obj[role];
      if (typeof val === 'number' && Number.isFinite(val) && val >= min) out[role] = val;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };

  return {
    ...(typeof root.version === 'number' ? { version: root.version } : {}),
    timezone,
    ...(typeof root.jitterSeed === 'string' && root.jitterSeed.trim() ? { jitterSeed: root.jitterSeed.trim() } : {}),
    ...(optNum(root.maxJitterMinutes, 0) !== undefined ? { maxJitterMinutes: Math.floor(Number(root.maxJitterMinutes)) } : {}),
    ...(parseRoleMap(root.idleCacheTtlMs, 0) ? { idleCacheTtlMs: parseRoleMap(root.idleCacheTtlMs, 0) } : {}),
    ...(parseRoleMap(root.hardDrainOffsetMs, -24 * 60 * 60_000) ? { hardDrainOffsetMs: parseRoleMap(root.hardDrainOffsetMs, -24 * 60 * 60_000) } : {}),
    ...(optNum(root.suggestCompactLeadMs, 0) !== undefined ? { suggestCompactLeadMs: Number(root.suggestCompactLeadMs) } : {}),
    ...(optNum(root.allCooldownWaitThresholdMs, 0) !== undefined ? { allCooldownWaitThresholdMs: Number(root.allCooldownWaitThresholdMs) } : {}),
    ...(optNum(root.emergencyStandbyMaxConcurrency, 1) !== undefined ? { emergencyStandbyMaxConcurrency: Math.floor(Number(root.emergencyStandbyMaxConcurrency)) } : {}),
    ...(optNum(root.emergencyStandbyTtlMs, 1_000) !== undefined ? { emergencyStandbyTtlMs: Number(root.emergencyStandbyTtlMs) } : {}),
    ...(optNum(root.alertDedupMs, 0) !== undefined ? { alertDedupMs: Number(root.alertDedupMs) } : {}),
    ...(optNum(root.hostMaxConcurrency, 1) !== undefined ? { hostMaxConcurrency: Math.floor(Number(root.hostMaxConcurrency)) } : {}),
    shifts,
  };
}

export function loadShiftScheduleConfig(env: NodeJS.ProcessEnv = process.env, overrides?: ShiftSchedulePolicyOverrides): ShiftScheduleConfig {
  const fileRaw = overrides?.scheduleConfigPath?.trim() || env.LEAF_RUNTIME_SHIFT_SCHEDULE_FILE?.trim();
  const jsonRaw = env.LEAF_RUNTIME_SHIFT_SCHEDULE_JSON?.trim();
  const rawText = fileRaw ? fs.readFileSync(path.resolve(fileRaw), 'utf8') : jsonRaw ?? (() => {
    throw new Error('Missing LEAF_RUNTIME_SHIFT_SCHEDULE_FILE or LEAF_RUNTIME_SHIFT_SCHEDULE_JSON');
  })();
  const base = parseShiftScheduleConfig(JSON.parse(rawText) as unknown);
  if (!overrides) return base;
  const mergedIdle: Partial<Record<ActorRoleClass, number>> = { ...(base.idleCacheTtlMs ?? {}) };
  if (overrides.idleCacheTtlMs) {
    for (const role of ['coordinator', 'persistent_worker', 'ephemeral'] as const) {
      const v = overrides.idleCacheTtlMs[role];
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) mergedIdle[role] = v;
    }
  }
  return {
    ...base,
    ...(typeof overrides.emergencyStandbyCap === 'number' && Number.isInteger(overrides.emergencyStandbyCap) && overrides.emergencyStandbyCap >= 1 ? { emergencyStandbyMaxConcurrency: overrides.emergencyStandbyCap } : {}),
    ...(typeof overrides.emergencyStandbyTtlMs === 'number' && Number.isFinite(overrides.emergencyStandbyTtlMs) && overrides.emergencyStandbyTtlMs >= 1_000 ? { emergencyStandbyTtlMs: overrides.emergencyStandbyTtlMs } : {}),
    ...(Object.keys(mergedIdle).length > 0 ? { idleCacheTtlMs: mergedIdle } : {}),
  };
}

export function resolveShiftWindowForDay(
  compiled: CompiledShiftSpec,
  dayNum: number,
  timezone: string | number,
  jitterSeed: string,
  maxJitterMinutes: number,
): ResolvedShiftWindow {
  const localDate = formatDayNumber(dayNum);
  function resolveEdge(minutes: number): number {
    const wallMs = dayNum * DAY_MS + minutes * 60_000;
    if (typeof timezone === 'number') return wallMs - timezone * 60_000;
    // Start with the pre-transition offset so repeated times choose the first occurrence.
    const before = getTimeZoneOffsetMinutes(timezone, wallMs - DAY_MS);
    const candidate = wallMs - before * 60_000;
    const actual = getTimeZoneOffsetMinutes(timezone, candidate);
    if (actual === before) return candidate;
    const corrected = wallMs - actual * 60_000;
    // A nonexistent local time moves forward by the gap.
    return getTimeZoneOffsetMinutes(timezone, corrected) === actual ? corrected : candidate;
  }
  const jStart = computeDailyTriangularJitterMinutes(jitterSeed, compiled.spec.runtimeId, localDate, 'activeStart', maxJitterMinutes);
  const jDrain = computeDailyTriangularJitterMinutes(jitterSeed, compiled.spec.runtimeId, localDate, 'drainStart', maxJitterMinutes);
  const jEnd = computeDailyTriangularJitterMinutes(jitterSeed, compiled.spec.runtimeId, localDate, 'shiftEnd', maxJitterMinutes);
  const activeStartMs = resolveEdge(compiled.activeStartMin + jStart);
  const drainStartMs = Math.max(activeStartMs + 60_000, resolveEdge(compiled.drainStartMin + jDrain));
  const shiftEndMs = Math.max(drainStartMs, resolveEdge(compiled.shiftEndMin + jEnd));
  return { localDate, activeStartMs, drainStartMs, shiftEndMs };
}

export function evaluateCompiledShiftState(opts: {
  runtimeId: string;
  compiled: CompiledShiftSpec | undefined;
  timezone: string;
  jitterSeed: string;
  maxJitterMinutes: number;
  maxOverflowMs: number;
  nowMs: number;
}): ShiftPhaseEvaluation {
  const { runtimeId, compiled, timezone, jitterSeed, maxJitterMinutes, maxOverflowMs, nowMs } = opts;
  if (!compiled) {
    return { runtimeId, phase: 'ACTIVE', window: null, restedMs: 0 };
  }
  const offsetMin = getTimeZoneOffsetMinutes(timezone, nowMs);
  const localDayNum = Math.floor((nowMs + offsetMin * 60_000) / DAY_MS);

  const zone = resolveFixedOffsetMinutes(timezone) ?? timezone;
  let lastEnded: ResolvedShiftWindow | undefined;
  for (const delta of [-1, 0, 1] as const) {
    const w = resolveShiftWindowForDay(compiled, localDayNum + delta, zone, jitterSeed, maxJitterMinutes);
    if (nowMs >= w.activeStartMs && nowMs < w.drainStartMs) {
      return { runtimeId, phase: 'ACTIVE', window: w, restedMs: 0 };
    }
    if (nowMs >= w.drainStartMs && nowMs < w.shiftEndMs) {
      return { runtimeId, phase: 'DRAINING', window: w, restedMs: 0 };
    }
    if (w.shiftEndMs <= nowMs && (!lastEnded || w.shiftEndMs > lastEnded.shiftEndMs)) {
      lastEnded = w;
    }
  }

  // Grace only applies when no current shift covers this instant.
  lastEnded ??= resolveShiftWindowForDay(compiled, localDayNum - 2, zone, jitterSeed, maxJitterMinutes);
  const restedMs = Math.max(0, nowMs - lastEnded.shiftEndMs);
  if (restedMs < maxOverflowMs) {
    return { runtimeId, phase: 'DRAIN_OVERFLOW', window: lastEnded, restedMs: 0 };
  }
  return { runtimeId, phase: 'RESTING', window: null, restedMs };
}
