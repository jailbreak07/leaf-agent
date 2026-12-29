import {
  nextLocalClockTime,
  parseAbsoluteTime,
  parseDurationMs,
  parseWhenTime,
} from '../../../platform/src/index.ts';
import type { WaitKind } from '../protocol/types.ts';

export { nextLocalClockTime, parseAbsoluteTime, parseDurationMs, parseWhenTime };

const CLOCK = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;
const START_AND_EVERY = /^(.+?)\s+every\s+(.+)$/i;

export function nextPeriodicTime(deliverAt: number, now: number, everyMs: number, raw: unknown): number {
  const start = typeof raw === 'string' ? START_AND_EVERY.exec(raw.trim())?.[1] : undefined;
  if (!start || parseDurationMs(start.replace(/^\+/, '')) !== null) {
    // Relative schedules measure the next interval from actual delivery.
    return Math.max(now, deliverAt) + everyMs;
  }

  const clock = start.match(CLOCK);
  const dayMs = 86_400_000;
  if (clock && everyMs % dayMs === 0) {
    // Count local calendar dates independently of 23/25-hour DST days.
    const due = new Date(deliverAt);
    const today = new Date(now);
    const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / dayMs;
    const stride = everyMs / dayMs;
    const periods = Math.max(1, Math.floor((day(today) - day(due)) / stride));
    const slot = (n: number) => new Date(
      due.getFullYear(), due.getMonth(), due.getDate() + n * stride,
      Number(clock[1]), Number(clock[2]), Number(clock[3] ?? 0),
    ).getTime();
    // Only apply the kernel calendar if it reproduces the scheduled instant
    // (including DST gaps). A client in another zone pinned its own deliverAt.
    if (slot(0) === deliverAt) {
      const candidate = slot(periods);
      return candidate > now ? candidate : slot(periods + 1);
    }
  }

  // Client-pinned, absolute and sub-day starts retain their elapsed-time phase.
  return deliverAt + Math.max(1, Math.floor((now - deliverAt) / everyMs) + 1) * everyMs;
}

export const MIN_PERIODIC_INTERVAL_MS = 10 * 60_000;
export const DEFAULT_CONDITION_TIMEOUT_MS = 6 * 3_600_000;
export const MAX_CONDITION_TIMEOUT_MS = 24 * 3_600_000;
export const MAX_CONDITION_CLAUSES = 32;

export type ConditionOp = '<' | '<=' | '>' | '>=';

export type ConditionClause =
  | { kind: 'load1'; op: ConditionOp; threshold: number }
  | { kind: 'load5'; op: ConditionOp; threshold: number }
  | { kind: 'agent_idle'; actorId: string };

export interface ParsedConditionSchedule {
  clauses: ConditionClause[];
  holdMs: number;
  timeoutMs: number | null;
  timeoutAt: number | null;
}

export interface ParsedWhenSchedule {
  kind: 'once' | 'periodic' | 'conditional';
  deliverAt: number;
  everyMs: number | null;
  condition: ParsedConditionSchedule | null;
  raw: string;
}

export interface ConditionEvalContext {
  load1: number;
  load5: number;
  isActorIdle: (actorId: string) => boolean;
  isActorTerminal?: (actorId: string) => boolean;
}

function compareNum(actual: number, op: ConditionOp, threshold: number): boolean {
  switch (op) {
    case '<':
      return actual < threshold;
    case '<=':
      return actual <= threshold;
    case '>':
      return actual > threshold;
    case '>=':
      return actual >= threshold;
  }
}

export function evaluateConditionClauses(
  clauses: readonly ConditionClause[],
  env: ConditionEvalContext,
): boolean {
  if (clauses.length === 0) return false;
  for (const clause of clauses) {
    if (clause.kind === 'load1') {
      if (!compareNum(env.load1, clause.op, clause.threshold)) return false;
    } else if (clause.kind === 'load5') {
      if (!compareNum(env.load5, clause.op, clause.threshold)) return false;
    } else if (clause.kind === 'agent_idle') {
      if (!env.isActorIdle(clause.actorId)) return false;
    }
  }
  return true;
}

function parseConditionExpr(body: string, now: number): ParsedConditionSchedule {
  let rest = body.trim();
  let holdMs = 0;
  let timeoutMs: number | null = null;

  // Strip optional trailing `for <duration>` and `timeout <duration>` in either order
  for (let pass = 0; pass < 2; pass += 1) {
    const timeoutMatch = /\s+timeout\s+(\d+(?:\.\d+)?\s*(?:ms|s|m|h|d))\s*$/i.exec(rest);
    if (timeoutMatch) {
      const parsed = parseDurationMs(timeoutMatch[1]);
      if (parsed === null || parsed <= 0) {
        throw new Error(`Invalid timeout duration in condition: ${timeoutMatch[1]}`);
      }
      timeoutMs = parsed;
      rest = rest.slice(0, timeoutMatch.index).trim();
      continue;
    }
    const forMatch = /\s+for\s+(\d+(?:\.\d+)?\s*(?:ms|s|m|h|d))\s*$/i.exec(rest);
    if (forMatch) {
      const parsed = parseDurationMs(forMatch[1]);
      if (parsed === null || parsed < 0) {
        throw new Error(`Invalid hold duration in condition: ${forMatch[1]}`);
      }
      if (parsed > MAX_CONDITION_TIMEOUT_MS) {
        throw makeInvalidScheduleError(
          `Invalid condition holdMs: ${parsed} exceeds maximum allowed window (${MAX_CONDITION_TIMEOUT_MS}ms)`,
        );
      }
      holdMs = parsed;
      rest = rest.slice(0, forMatch.index).trim();
    }
  }

  if (!rest) {
    throw new Error('Empty condition expression');
  }

  const rawClauses = rest
    .split(/\s+and\s+/i)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (rawClauses.length === 0) {
    throw new Error(`Empty condition expression: ${JSON.stringify(body)}`);
  }
  if (rawClauses.length > MAX_CONDITION_CLAUSES) {
    throw makeInvalidScheduleError(
      `Conditional schedule requires 1..${MAX_CONDITION_CLAUSES} valid clauses (got ${rawClauses.length})`,
    );
  }

  const clauses: ConditionClause[] = [];
  for (const part of rawClauses) {
    const loadMatch = /^(load1|load5)\s*(<=|>=|<|>)\s*(\d+(?:\.\d+)?)$/i.exec(part);
    if (loadMatch) {
      const threshold = Number.parseFloat(loadMatch[3]);
      if (!Number.isFinite(threshold)) {
        throw new Error(`Invalid load threshold in clause: ${part}`);
      }
      clauses.push({
        kind: loadMatch[1].toLowerCase() as 'load1' | 'load5',
        op: loadMatch[2] as ConditionOp,
        threshold,
      });
      continue;
    }
    const idleMatch = /^([a-zA-Z0-9._-]+):idle$/i.exec(part);
    if (idleMatch) {
      clauses.push({ kind: 'agent_idle', actorId: idleMatch[1] });
      continue;
    }
    throw new Error(`Unsupported condition clause: ${JSON.stringify(part)}`);
  }

  const effectiveTimeoutMs =
    timeoutMs !== null ? Math.min(timeoutMs, MAX_CONDITION_TIMEOUT_MS) : DEFAULT_CONDITION_TIMEOUT_MS;
  return validateConditionSchedule(
    {
      clauses,
      holdMs,
      timeoutMs: effectiveTimeoutMs,
      timeoutAt: Math.floor(now + effectiveTimeoutMs),
    },
    now,
  );
}

/**
 * Parse a full `when` schedule expression:
 *  - One-shot: "30m", "09:00", "2026-10-24 09:00", epoch ms
 *  - Periodic: "every 2h", "09:00 every 1d" (minimum period 10m by default)
 *  - Conditional: "if load5<2 and agent5:idle for 5m timeout 2h"
 */
export function parseWhenSchedule(
  expr: string | number,
  now: number = Date.now(),
  opts: { minPeriodMs?: number } = {},
): ParsedWhenSchedule {
  if (typeof expr === 'number') {
    const deliverAt = parseWhenTime(expr, now);
    return { kind: 'once', deliverAt, everyMs: null, condition: null, raw: String(expr) };
  }
  const trimmed = expr.trim();
  if (!trimmed) {
    throw new Error('Empty time expression');
  }

  if (/^if\s+/i.test(trimmed)) {
    const condition = parseConditionExpr(trimmed.replace(/^if\s+/i, ''), now);
    return {
      kind: 'conditional',
      deliverAt: condition.timeoutAt ?? now + DEFAULT_CONDITION_TIMEOUT_MS,
      everyMs: null,
      condition,
      raw: trimmed,
    };
  }

  const minPeriodMs = opts.minPeriodMs ?? MIN_PERIODIC_INTERVAL_MS;
  const everyOnly = /^every\s+(.+)$/i.exec(trimmed);
  if (everyOnly) {
    const everyMs = parseDurationMs(everyOnly[1]);
    if (everyMs === null || everyMs <= 0) {
      throw new Error(`Invalid periodic duration: ${JSON.stringify(expr)}`);
    }
    if (everyMs < minPeriodMs) {
      throw new Error(
        `Periodic interval must be at least ${Math.round(minPeriodMs / 60_000)}m (${minPeriodMs}ms), got ${everyOnly[1]}`,
      );
    }
    return {
      kind: 'periodic',
      deliverAt: now + everyMs,
      everyMs,
      condition: null,
      raw: trimmed,
    };
  }

  const startAndEvery = START_AND_EVERY.exec(trimmed);
  if (startAndEvery) {
    const deliverAt = parseWhenTime(startAndEvery[1], now);
    const everyMs = parseDurationMs(startAndEvery[2]);
    if (everyMs === null || everyMs <= 0) {
      throw new Error(`Invalid periodic duration: ${JSON.stringify(expr)}`);
    }
    if (everyMs < minPeriodMs) {
      throw new Error(
        `Periodic interval must be at least ${Math.round(minPeriodMs / 60_000)}m (${minPeriodMs}ms), got ${startAndEvery[2]}`,
      );
    }
    return {
      kind: 'periodic',
      deliverAt,
      everyMs,
      condition: null,
      raw: trimmed,
    };
  }

  const deliverAt = parseWhenTime(trimmed, now);
  return { kind: 'once', deliverAt, everyMs: null, condition: null, raw: trimmed };
}

export function parsePositiveMs(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function tryParseJsonObj(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw.trim()) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function stepConditionCheck(
  condition: ParsedConditionSchedule,
  env: ConditionEvalContext,
  satisfiedSince: number | null,
  now: number,
): { satisfiedSince: number | null; shouldFire: boolean; timedOut: boolean; terminatedActorId?: string } {
  if (env.isActorTerminal) {
    for (const clause of condition.clauses) {
      if (clause.kind === 'agent_idle' && env.isActorTerminal(clause.actorId)) {
        return { satisfiedSince: null, shouldFire: true, timedOut: true, terminatedActorId: clause.actorId };
      }
    }
  }
  const timedOut = condition.timeoutAt !== null && now >= condition.timeoutAt;
  if (evaluateConditionClauses(condition.clauses, env)) {
    const since = satisfiedSince ?? now;
    if (timedOut) {
      if (satisfiedSince !== null && satisfiedSince + condition.holdMs < condition.timeoutAt!) {
        return { satisfiedSince: since, shouldFire: true, timedOut: false };
      }
      return { satisfiedSince: null, shouldFire: true, timedOut: true };
    }
    return { satisfiedSince: since, shouldFire: now - since >= condition.holdMs, timedOut: false };
  }
  return { satisfiedSince: null, shouldFire: timedOut, timedOut };
}

const VALID_CONDITION_OPS = new Set<string>(['<', '<=', '>', '>=']);
const CONDITION_ACTOR_ID_RE = /^[a-zA-Z0-9._-]+$/;

function makeInvalidScheduleError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'INVALID_ARGUMENT';
  return err;
}

export type ValidatedInboxSchedule =
  | { kind: 'periodic'; everyMs: number; raw?: string }
  | { kind: 'conditional'; condition: ParsedConditionSchedule; raw?: string };

export function validateConditionSchedule(
  raw: unknown,
  now: number,
  opts: { allowPastTimeoutAt?: boolean } = {},
): ParsedConditionSchedule {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw makeInvalidScheduleError('Conditional schedule requires a condition object');
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.clauses) || obj.clauses.length === 0 || obj.clauses.length > MAX_CONDITION_CLAUSES) {
    throw makeInvalidScheduleError(
      `Conditional schedule requires 1..${MAX_CONDITION_CLAUSES} valid clauses`,
    );
  }
  const clauses: ConditionClause[] = [];
  for (const item of obj.clauses) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw makeInvalidScheduleError('Invalid condition clause object');
    }
    const c = item as Record<string, unknown>;
    if (c.kind === 'load1' || c.kind === 'load5') {
      if (typeof c.op !== 'string' || !VALID_CONDITION_OPS.has(c.op)) {
        throw makeInvalidScheduleError(`Invalid condition operator: ${String(c.op)}`);
      }
      if (typeof c.threshold !== 'number' || !Number.isFinite(c.threshold) || c.threshold < 0) {
        throw makeInvalidScheduleError(`Invalid condition threshold: ${String(c.threshold)}`);
      }
      clauses.push({ kind: c.kind, op: c.op as ConditionOp, threshold: c.threshold });
    } else if (c.kind === 'agent_idle') {
      if (typeof c.actorId !== 'string' || !CONDITION_ACTOR_ID_RE.test(c.actorId)) {
        throw makeInvalidScheduleError(`Invalid condition actorId: ${String(c.actorId)}`);
      }
      clauses.push({ kind: 'agent_idle', actorId: c.actorId });
    } else {
      throw makeInvalidScheduleError(`Unsupported condition clause kind: ${String(c.kind)}`);
    }
  }

  const holdMs = obj.holdMs;
  if (typeof holdMs !== 'number' || !Number.isFinite(holdMs) || holdMs < 0 || holdMs > MAX_CONDITION_TIMEOUT_MS) {
    throw makeInvalidScheduleError(`Invalid condition holdMs: ${String(holdMs)}`);
  }

  const timeoutMs = obj.timeoutMs;
  if (
    timeoutMs !== null &&
    (typeof timeoutMs !== 'number' ||
      !Number.isFinite(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > MAX_CONDITION_TIMEOUT_MS)
  ) {
    throw makeInvalidScheduleError(`Invalid condition timeoutMs: ${String(timeoutMs)}`);
  }

  const effectiveTimeoutMs = timeoutMs ?? DEFAULT_CONDITION_TIMEOUT_MS;
  let timeoutAt: number;
  if (obj.timeoutAt === null || obj.timeoutAt === undefined) {
    timeoutAt = now + effectiveTimeoutMs;
  } else if (typeof obj.timeoutAt === 'number' && Number.isFinite(obj.timeoutAt) && obj.timeoutAt > 0) {
    if (!opts.allowPastTimeoutAt && obj.timeoutAt > now + MAX_CONDITION_TIMEOUT_MS + 60_000) {
      throw makeInvalidScheduleError(
        `Condition timeoutAt exceeds maximum allowed window (${MAX_CONDITION_TIMEOUT_MS}ms)`,
      );
    }
    timeoutAt = Math.floor(obj.timeoutAt);
  } else {
    throw makeInvalidScheduleError(`Invalid condition timeoutAt: ${String(obj.timeoutAt)}`);
  }

  return {
    clauses,
    holdMs: Math.floor(holdMs),
    timeoutMs: Math.floor(effectiveTimeoutMs),
    timeoutAt,
  };
}

export function isValidConditionSchedule(raw: unknown, now: number = Date.now()): raw is ParsedConditionSchedule {
  try {
    validateConditionSchedule(raw, now, { allowPastTimeoutAt: true });
    return true;
  } catch {
    return false;
  }
}

export function validateInboxSchedule(
  raw: unknown,
  now: number,
  opts: { minPeriodMs?: number } = {},
): ValidatedInboxSchedule {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw makeInvalidScheduleError('Invalid _schedule object');
  }
  const obj = raw as Record<string, unknown>;
  const minPeriodMs = Math.max(1, opts.minPeriodMs ?? MIN_PERIODIC_INTERVAL_MS);
  if (obj.kind === 'periodic') {
    const everyMs = obj.everyMs;
    if (typeof everyMs !== 'number' || !Number.isFinite(everyMs) || everyMs <= 0) {
      throw makeInvalidScheduleError(`Invalid periodic everyMs: ${String(everyMs)}`);
    }
    if (everyMs < minPeriodMs) {
      throw makeInvalidScheduleError(
        `Periodic interval must be at least ${Math.round(minPeriodMs / 60_000)}m (${minPeriodMs}ms), got ${everyMs}ms`,
      );
    }
    return {
      kind: 'periodic',
      everyMs: Math.floor(everyMs),
      ...(typeof obj.raw === 'string' && obj.raw.trim() ? { raw: obj.raw.trim() } : {}),
    };
  }
  if (obj.kind === 'conditional') {
    const condition = validateConditionSchedule(obj.condition, now);
    return {
      kind: 'conditional',
      condition,
      ...(typeof obj.raw === 'string' && obj.raw.trim() ? { raw: obj.raw.trim() } : {}),
    };
  }
  throw makeInvalidScheduleError(`Unsupported _schedule kind: ${String(obj.kind)}`);
}

const INVALID_WAIT_TARGET_SENTINELS = new Set(['undefined', 'null', 'nan']);

function makeInvalidWaitArgumentError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'INVALID_ARGUMENT';
  return err;
}

export function validateWaitTargetId(kind: 'agent' | 'issue', rawTargetId: unknown): string {
  if (typeof rawTargetId !== 'string') {
    throw makeInvalidWaitArgumentError(`Missing ${kind} id in wait spec`);
  }
  const trimmed = rawTargetId.trim();
  if (!trimmed) {
    throw makeInvalidWaitArgumentError(`Missing ${kind} id in wait spec`);
  }
  if (/[\r\n]/.test(trimmed)) {
    throw makeInvalidWaitArgumentError(
      `Invalid ${kind} wait target ${JSON.stringify(trimmed)}: contains newline (expected a single-line ${kind} ID).`,
    );
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw makeInvalidWaitArgumentError(
      `Invalid ${kind} wait target ${JSON.stringify(trimmed)}: contains control characters.`,
    );
  }
  if (/\s/.test(trimmed)) {
    throw makeInvalidWaitArgumentError(
      `Invalid ${kind} wait target ${JSON.stringify(trimmed)}: contains whitespace (expected a single ${kind} ID).`,
    );
  }
  if (trimmed.includes(',')) {
    throw makeInvalidWaitArgumentError(
      `Invalid ${kind} wait target ${JSON.stringify(trimmed)}: contains comma (pass one target ID per wait, not a comma-separated list).`,
    );
  }
  if (INVALID_WAIT_TARGET_SENTINELS.has(trimmed.toLowerCase())) {
    throw makeInvalidWaitArgumentError(
      `Invalid ${kind} wait target ${JSON.stringify(trimmed)}: placeholder value is not a valid ${kind} ID.`,
    );
  }
  return trimmed;
}

export interface ParsedWaitSpec {
  waitKind: WaitKind;
  targetId: string | null;
  untilAt: number | null;
}

export function parseWaitSpec(spec: string, now: number = Date.now()): ParsedWaitSpec {
  if (typeof spec !== 'string') {
    throw makeInvalidWaitArgumentError(`Unsupported wait spec: ${JSON.stringify(spec)}`);
  }
  const trimmed = spec.trim();
  if (!trimmed) {
    throw makeInvalidWaitArgumentError('Wait spec cannot be empty');
  }
  if (/[\r\n]/.test(trimmed)) {
    throw makeInvalidWaitArgumentError(
      `Invalid wait spec ${JSON.stringify(trimmed)}: contains newline (expected a single-line wait spec).`,
    );
  }
  if (trimmed === 'owner') {
    return { waitKind: 'owner', targetId: 'user', untilAt: null };
  }
  if (trimmed.startsWith('issue:')) {
    const targetId = validateWaitTargetId('issue', trimmed.slice('issue:'.length));
    return { waitKind: 'issue', targetId, untilAt: null };
  }
  if (trimmed.startsWith('agent:')) {
    const targetId = validateWaitTargetId('agent', trimmed.slice('agent:'.length));
    return { waitKind: 'agent', targetId, untilAt: null };
  }
  if (trimmed.startsWith('until:')) {
    const timeExpr = trimmed.slice('until:'.length).trim();
    const untilAt = parseWhenTime(timeExpr, now);
    return { waitKind: 'until', targetId: null, untilAt };
  }
  throw makeInvalidWaitArgumentError(`Unsupported wait spec: ${JSON.stringify(spec)}`);
}

export function computeFailureSignature(
  exitCode: number | null,
  signal: string | null,
  output: string,
): string {
  const normalized = output
    .replaceAll('\r\n', '\n')
    .trim()
    .slice(0, 512);
  return `exit=${exitCode ?? 'null'}:sig=${signal ?? 'none'}:${normalized}`;
}
