// Layered turn timeout watchdog + step-boundary user-input interrupt controller.
// - Watchdog tracks initial setup/first-progress timeout (default 2m before first model/tool
//   progress), silent model/tool windows and a non-renewable hard cap using monotonic hrtime.
// - Step-boundary interrupt controller waits for any active tool step to finish (up to
//   short grace window, default 12s) before cleanly aborting the turn.

import { parsePosInt } from './runner-primitives.ts';

export interface TurnTimeoutPolicy {
  readonly setupTimeoutMs: number;
  readonly admissionQueueTimeoutMs?: number;
  readonly idleNoOutputTimeoutMs: number;
  readonly activeToolGraceMs: number;
  /** Shorter window only for a continuously observed, CPU-idle child tree. */
  readonly stalledToolTimeoutMs?: number;
  readonly hardTurnTimeoutMs: number;
  readonly cancelGraceMs: number;
}

/** 3-hour outer deadlock fallback cap; normal timeouts are delegated to the underlying harness. */
export const OUTER_FALLBACK_TIMEOUT_MS = 180 * 60_000;

/** Default maximum time a turn may wait in execd admission queue before failing closed (10m). */
export const DEFAULT_ADMISSION_QUEUE_TIMEOUT_MS = 10 * 60_000;

// Keep generous ceilings for long silent reasoning (e.g. high-effort models) and
// CPU-active compiles while preventing a single first frame from degrading silence
// protection to 2–3.5 hours. A stable CPU-idle tool tree spans five 4-minute polls
// (20m ordinary / 40m goals), while an idle stream with zero active tools bounds at
// 30m ordinary / 60m goals.
export const DEFAULT_TURN_TIMEOUT_POLICY: TurnTimeoutPolicy = {
  setupTimeoutMs: 120_000,
  admissionQueueTimeoutMs: DEFAULT_ADMISSION_QUEUE_TIMEOUT_MS,
  idleNoOutputTimeoutMs: 30 * 60_000,
  activeToolGraceMs: 150 * 60_000,
  stalledToolTimeoutMs: 20 * 60_000,
  hardTurnTimeoutMs: OUTER_FALLBACK_TIMEOUT_MS,
  cancelGraceMs: 4_000,
};

/** Relaxed timeout defaults for persistent / `goals` deep-research turns (4h outer cap). */
export const GOALS_TURN_TIMEOUT_POLICY: TurnTimeoutPolicy = {
  setupTimeoutMs: 120_000,
  admissionQueueTimeoutMs: DEFAULT_ADMISSION_QUEUE_TIMEOUT_MS,
  idleNoOutputTimeoutMs: 60 * 60_000,
  activeToolGraceMs: 210 * 60_000,
  stalledToolTimeoutMs: 40 * 60_000,
  hardTurnTimeoutMs: 14_400_000,
  cancelGraceMs: 4_000,
};

export interface ResolveTurnTimeoutOptions {
  readonly setupTimeoutMs?: number;
  readonly admissionQueueTimeoutMs?: number;
  readonly hardTurnTimeoutMs?: number;
  readonly idleNoOutputTimeoutMs?: number;
  readonly activeToolGraceMs?: number;
  /** When true, relaxes default hardTurnTimeoutMs / idleNoOutputTimeoutMs / activeToolGraceMs for long-running `goals` tasks. */
  readonly goals?: boolean;
}

export const DEFAULT_USER_INTERRUPT_STEP_GRACE_MS = 12_000;

function parseOptionalPosInt(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function resolveTurnTimeoutPolicy(
  env: NodeJS.ProcessEnv = process.env,
  overrideHardMsOrOpts?: number | ResolveTurnTimeoutOptions,
): TurnTimeoutPolicy {
  const opts: ResolveTurnTimeoutOptions =
    typeof overrideHardMsOrOpts === 'number'
      ? { hardTurnTimeoutMs: overrideHardMsOrOpts }
      : (overrideHardMsOrOpts ?? {});
  const isGoals = opts.goals === true;
  const basePolicy = isGoals ? GOALS_TURN_TIMEOUT_POLICY : DEFAULT_TURN_TIMEOUT_POLICY;

  const explicitHardMs =
    opts.hardTurnTimeoutMs && opts.hardTurnTimeoutMs > 0 ? opts.hardTurnTimeoutMs : undefined;
  const envHardMs = parseOptionalPosInt(env.LEAF_TURN_HARD_TIMEOUT_MS);
  const envGoalsHardMs = parseOptionalPosInt(env.LEAF_GOALS_TURN_HARD_TIMEOUT_MS);
  const hardTurnTimeoutMs =
    explicitHardMs ??
    (isGoals
      ? (envGoalsHardMs ?? Math.max(envHardMs ?? 0, GOALS_TURN_TIMEOUT_POLICY.hardTurnTimeoutMs))
      : (envHardMs ?? DEFAULT_TURN_TIMEOUT_POLICY.hardTurnTimeoutMs));

  const explicitIdleMs =
    opts.idleNoOutputTimeoutMs && opts.idleNoOutputTimeoutMs > 0 ? opts.idleNoOutputTimeoutMs : undefined;
  const envIdleMs = parseOptionalPosInt(env.LEAF_TURN_IDLE_TIMEOUT_MS);
  const envGoalsIdleMs = parseOptionalPosInt(env.LEAF_GOALS_TURN_IDLE_TIMEOUT_MS);
  const rawIdleMs =
    explicitIdleMs ??
    (isGoals
      ? (envGoalsIdleMs ?? Math.max(envIdleMs ?? 0, GOALS_TURN_TIMEOUT_POLICY.idleNoOutputTimeoutMs))
      : (envIdleMs ?? basePolicy.idleNoOutputTimeoutMs));
  const idleNoOutputTimeoutMs = Math.min(hardTurnTimeoutMs, rawIdleMs);

  const explicitActiveToolMs =
    opts.activeToolGraceMs && opts.activeToolGraceMs > 0 ? opts.activeToolGraceMs : undefined;
  const envActiveToolMs = parseOptionalPosInt(env.LEAF_TURN_ACTIVE_TOOL_GRACE_MS);
  const envGoalsActiveToolMs = parseOptionalPosInt(env.LEAF_GOALS_TURN_ACTIVE_TOOL_GRACE_MS);
  // Explicit tool grace is authoritative. Goals ignore shorter generic overrides.
  const customToolGraceMs = explicitActiveToolMs ?? (isGoals
    ? envGoalsActiveToolMs ?? (envActiveToolMs && envActiveToolMs >= basePolicy.activeToolGraceMs ? envActiveToolMs : undefined)
    : envActiveToolMs);
  const activeToolGraceMs = Math.min(hardTurnTimeoutMs, customToolGraceMs ?? basePolicy.activeToolGraceMs);

  const explicitSetupMs =
    opts.setupTimeoutMs && opts.setupTimeoutMs > 0 ? opts.setupTimeoutMs : undefined;
  const rawSetupMs = explicitSetupMs ?? parsePosInt(env.LEAF_TURN_SETUP_TIMEOUT_MS, basePolicy.setupTimeoutMs);

  const explicitAdmissionQueueMs =
    opts.admissionQueueTimeoutMs && opts.admissionQueueTimeoutMs > 0 ? opts.admissionQueueTimeoutMs : undefined;
  const rawAdmissionQueueMs =
    explicitAdmissionQueueMs ??
    parsePosInt(env.LEAF_TURN_ADMISSION_QUEUE_TIMEOUT_MS, basePolicy.admissionQueueTimeoutMs ?? DEFAULT_ADMISSION_QUEUE_TIMEOUT_MS);

  return {
    setupTimeoutMs: Math.min(hardTurnTimeoutMs, rawSetupMs),
    admissionQueueTimeoutMs: Math.min(hardTurnTimeoutMs, rawAdmissionQueueMs),
    idleNoOutputTimeoutMs,
    activeToolGraceMs,
    ...(customToolGraceMs === undefined && basePolicy.stalledToolTimeoutMs && basePolicy.stalledToolTimeoutMs < activeToolGraceMs
      ? { stalledToolTimeoutMs: basePolicy.stalledToolTimeoutMs } : {}),
    hardTurnTimeoutMs,
    cancelGraceMs: parsePosInt(env.LEAF_TURN_CANCEL_GRACE_MS, basePolicy.cancelGraceMs),
  };
}

export function resolveUserInterruptStepGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  return parsePosInt(env.LEAF_USER_INTERRUPT_STEP_GRACE_MS, DEFAULT_USER_INTERRUPT_STEP_GRACE_MS);
}

function monotonicNowMs(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

export type TurnWatchdogTimeoutReason =
  | 'turn_timeout:setup_no_output'
  | 'turn_timeout:admission_queue_timeout'
  | 'turn_timeout:no_output'
  | 'turn_timeout:hard_limit';

interface ToolActivity {
  descendants: number | null;
  cpuAdvanced: boolean;
  cpuIdleMs?: number;
  quietMs: number;
}

export interface TurnTimeoutSnapshot {
  toolActivity?: ToolActivity;
  reason: TurnWatchdogTimeoutReason;
  thresholdMs: number;
  capturedAtMs: number;
  lastRawFrameAtMs: number | null;
  noFrameMs: number;
  lastProgressAtMs: number | null;
  activeTools: Array<{ callId: string; toolName: string; inputSummary: string; startedAtMs: number }>;
}

const MAX_TIMEOUT_INPUT_SUMMARY_CHARS = 240;

const SHELL_OPERATOR_TOKENS = new Set(['&&', '||', ';', '|']);
const INLINE_SCRIPT_FLAGS = new Set(['-e', '-c', '-p', '--eval', '--print']);
const SENSITIVE_VALUE_FLAGS = new Set([
  '-H', '--header', '-u', '--user', '-b', '--cookie',
  '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '-F', '--form',
  '--token', '--api-key', '--apikey', '--secret', '--password', '--passwd', '--pass',
  '--auth', '--authorization', '--bearer', '--key', '--private-key', '--client-secret',
  '--access-token', '--refresh-token', '--session', '--cookie-jar',
]);
const SENSITIVE_INLINE_FLAG_RE =
  /^(--?(?:header|user|cookie|data(?:-[a-z]+)?|form|token|api[-_]?key|apikey|secret|pass(?:word|wd)?|auth(?:orization)?|bearer|(?:private[-_])?key|client[-_]?secret|(?:access|refresh)[-_]?token|session|cookie-jar|eval|print))=(.*)$/i;
const ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const URL_TOKEN_RE = /^(?:https?|wss?|ftp):\/\//i;
const ABS_PATH_RE = /^(?:\/|~(?:\/|$)|[A-Za-z]:[\\/])/;
const SAFE_RELATIVE_TOKEN_RE = /^[A-Za-z0-9_./:@*+,-]+$/;
const SECRET_VALUE_RE =
  /\bBearer\s+\S+|\bsk-[A-Za-z0-9_-]{12,}|\bgh[pousr]_[A-Za-z0-9_]{12,}|\bgithub_pat_[A-Za-z0-9_]{12,}|\bxox[baprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/;

interface ShellToken {
  raw: string;
  unquoted: string;
  wasQuoted: boolean;
}

function tokenizeShellLine(line: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let i = 0;
  const len = line.length;
  while (i < len) {
    while (i < len && /\s/.test(line[i]!)) i += 1;
    if (i >= len) break;
    const ch = line[i]!;
    const two = line.slice(i, i + 2);
    if (two === '&&' || two === '||' || two === '>>' || two === '<<') {
      if (two === '<<') {
        const start = i;
        i += 2;
        if (line[i] === '-') i += 1;
        while (i < len && !/\s/.test(line[i]!)) i += 1;
        const raw = line.slice(start, i);
        tokens.push({ raw, unquoted: raw, wasQuoted: false });
        continue;
      }
      tokens.push({ raw: two, unquoted: two, wasQuoted: false });
      i += 2;
      continue;
    }
    if (ch === ';' || ch === '|') {
      tokens.push({ raw: ch, unquoted: ch, wasQuoted: false });
      i += 1;
      continue;
    }
    const start = i;
    let unquoted = '';
    let wasQuoted = false;
    while (i < len && !/\s/.test(line[i]!)) {
      const c = line[i]!;
      const nextTwo = line.slice(i, i + 2);
      if (nextTwo === '&&' || nextTwo === '||' || c === ';' || c === '|') break;
      if (c === '\'' || c === '"') {
        wasQuoted = true;
        const quote = c;
        i += 1;
        while (i < len && line[i] !== quote) {
          if (quote === '"' && line[i] === '\\' && i + 1 < len) {
            i += 1;
            unquoted += line[i]!;
            i += 1;
          } else {
            unquoted += line[i]!;
            i += 1;
          }
        }
        if (i < len && line[i] === quote) i += 1;
      } else if (c === '\\' && i + 1 < len) {
        i += 1;
        unquoted += line[i]!;
        i += 1;
      } else {
        unquoted += c;
        i += 1;
      }
    }
    tokens.push({ raw: line.slice(start, i), unquoted, wasQuoted });
  }
  return tokens;
}

function sanitizeUrlToken(url: string): string {
  const withoutFrag = url.split('#')[0] ?? url;
  const qIdx = withoutFrag.indexOf('?');
  const hasQuery = qIdx !== -1;
  const base = hasQuery ? withoutFrag.slice(0, qIdx) : withoutFrag;
  const redactedUserinfo = base.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/i, '$1[redacted]@');
  const safeBase = SECRET_VALUE_RE.test(redactedUserinfo)
    ? redactedUserinfo.replace(/^([a-z][a-z0-9+.-]*:\/\/[^/]+).*$/i, '$1/[redacted]')
    : redactedUserinfo;
  return hasQuery ? `${safeBase}?[redacted]` : safeBase;
}

// Preserve actionable command skeletons (e.g. `env -i`, `cd &&`, `npx`, `node --test <file>`)
// and repo-relative paths while redacting env values, credentials/tokens, inline scripts, and host paths.
export function summarizeTimeoutInput(detail?: string): string {
  if (!detail || !detail.trim()) return '(no input)';
  const trimmed = detail.trim();
  const lines = trimmed.split(/\r?\n/);
  const firstLine = lines.find((l) => l.trim().length > 0)?.trim() ?? '';
  const hasExtraLines = lines.slice(lines.indexOf(firstLine) + 1).some((l) => l.trim().length > 0);
  const tokens = tokenizeShellLine(firstLine);
  if (tokens.length === 0) return `[redacted, ${detail.length} chars]`;

  const out: string[] = [];
  let pendingRedact: 'secret' | 'script' | null = null;
  let afterCd = false;

  for (const tok of tokens) {
    const val = tok.unquoted;
    if (SHELL_OPERATOR_TOKENS.has(val) && !tok.wasQuoted) {
      out.push(val);
      pendingRedact = null;
      afterCd = false;
      continue;
    }
    if (pendingRedact === 'script') {
      out.push(`[redacted, ${val.length} chars]`);
      pendingRedact = null;
      continue;
    }
    if (pendingRedact === 'secret') {
      out.push('[redacted]');
      pendingRedact = null;
      continue;
    }
    if (afterCd) {
      afterCd = false;
      if (ABS_PATH_RE.test(val) || val.includes('..') || !SAFE_RELATIVE_TOKEN_RE.test(val)) {
        out.push('[path]');
      } else {
        out.push(val);
      }
      continue;
    }
    if (!tok.wasQuoted && (val.startsWith('<<') || val === '>' || val === '>>' || val === '<' || /^\d*>&\d+$/.test(val))) {
      out.push(val);
      continue;
    }
    const envMatch = !tok.wasQuoted || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.raw) ? ENV_ASSIGN_RE.exec(val) : null;
    if (envMatch) {
      out.push(`${envMatch[1]}=[redacted]`);
      continue;
    }
    const sensitiveInline = SENSITIVE_INLINE_FLAG_RE.exec(val);
    if (sensitiveInline) {
      out.push(`${sensitiveInline[1]}=[redacted]`);
      continue;
    }
    if (!tok.wasQuoted && INLINE_SCRIPT_FLAGS.has(val)) {
      out.push(val);
      pendingRedact = 'script';
      continue;
    }
    if (!tok.wasQuoted && SENSITIVE_VALUE_FLAGS.has(val)) {
      out.push(val);
      pendingRedact = 'secret';
      continue;
    }
    if (!tok.wasQuoted && val === 'cd') {
      out.push('cd');
      afterCd = true;
      continue;
    }
    if (URL_TOKEN_RE.test(val)) {
      out.push(sanitizeUrlToken(val));
      continue;
    }
    if (SECRET_VALUE_RE.test(val)) {
      out.push('[redacted]');
      continue;
    }
    if (ABS_PATH_RE.test(val)) {
      out.push('[path]');
      continue;
    }
    const eqIdx = val.indexOf('=');
    if (val.startsWith('-') && eqIdx > 1) {
      const flag = val.slice(0, eqIdx);
      const flagVal = val.slice(eqIdx + 1);
      if (ABS_PATH_RE.test(flagVal)) {
        out.push(`${flag}=[path]`);
      } else if (SECRET_VALUE_RE.test(flagVal) || !SAFE_RELATIVE_TOKEN_RE.test(flagVal) || flagVal.length > 64) {
        out.push(`${flag}=[redacted]`);
      } else {
        out.push(`${flag}=${flagVal}`);
      }
      continue;
    }
    if (tok.wasQuoted) {
      if (SAFE_RELATIVE_TOKEN_RE.test(val) && !ABS_PATH_RE.test(val) && !val.includes('..') && val.length <= 120) {
        out.push(val);
      } else {
        out.push(`[redacted, ${val.length} chars]`);
      }
      continue;
    }
    if (SAFE_RELATIVE_TOKEN_RE.test(val)) {
      out.push(val);
    } else {
      out.push(`[redacted, ${val.length} chars]`);
    }
  }

  let summary = out.join(' ');
  if (hasExtraLines) {
    summary = `${summary} [multiline, ${detail.length} chars]`;
  }
  if (summary.length > MAX_TIMEOUT_INPUT_SUMMARY_CHARS) {
    summary = `${summary.slice(0, 200)}… [truncated, ${detail.length} chars]`;
  }
  return summary;
}

export interface TurnWatchdogHandle {
  readonly stalledToolTimeoutMs?: number;
  /** Diagnostic events never refresh any timeout or mark progress. */
  onRuntimeEvent?(kind: string, driver?: string): void;
  postEndSnapshot?(): Record<string, unknown>;
  onActivity(opts?: { setupOnly?: boolean; nonFrame?: boolean; admissionQueued?: boolean; admissionAcquired?: boolean }): void;
  onToolActivity?(sample: ToolActivity): void;
  onToolStart(key: string, toolName?: string, detail?: string): void;
  onToolEnd(key: string): void;
  notifySystemWake?(sleptMs?: number): void;
  resetSetup?(): void;
  activeToolCount(): number;
  getTimedOutReason(): string | null;
  dispose(): void;
}

export function createTurnWatchdog(
  policy: TurnTimeoutPolicy,
  onTimeout: (reason: TurnWatchdogTimeoutReason, snapshot: TurnTimeoutSnapshot) => void,
  opts: {
    checkIntervalMs?: number;
    standbyClock?: { nowMs: () => number; cpuMs: () => number };
    onSilentTool?: (sample: ToolActivity) => void;
    onToolStarted?: () => void;
  } = {},
): TurnWatchdogHandle & { notifySystemWake(sleptMs?: number): void } {
  const intervalMs = Math.max(25, Math.min(5_000, opts.checkIntervalMs ?? 1_000));
  const nowMs = opts.standbyClock?.nowMs ?? monotonicNowMs;
  const cpuMs = opts.standbyClock?.cpuMs ?? (process.platform === 'win32' ? () => {
    const { user, system } = process.cpuUsage();
    return (user + system) / 1_000;
  } : undefined);
  const startMs = nowMs();
  let sampledAt = startMs, sampledCpu = cpuMs?.() ?? 0, suspendedOffsetMs = 0;
  // Windows QPC advances in standby. The first callback after resume can be
  // an activity event or the hard deadline, before the next interval tick.
  function activeNow(heartbeat = false, sleptMs?: number): number {
    const raw = nowMs(), gap = raw - sampledAt;
    if (heartbeat || (cpuMs && gap > intervalMs + 15_000)) {
      const cpu = cpuMs?.() ?? 0;
      if (sleptMs !== undefined && Number.isFinite(sleptMs)) {
        // Credit only the unsampled portion, even if a timer already handled this wake.
        suspendedOffsetMs += Math.max(0, Math.min(gap, sleptMs));
      } else if (cpuMs && gap - intervalMs > 15_000 && cpu - sampledCpu < intervalMs) {
        // Preserve the normal tick and count CPU-bound event-loop stalls in full.
        suspendedOffsetMs += gap - intervalMs;
      }
      sampledAt = raw;
      sampledCpu = cpu;
    }
    return raw - suspendedOffsetMs;
  }
  let setupStartedAtMs = startMs;
  let lastActivityMs = startMs;
  let hasProgress = false;
  let inAdmissionQueue = false;
  let admissionQueuedSinceMs: number | null = null;
  let timedOutReason: TurnWatchdogTimeoutReason | null = null;
  let disposed = false;
  const activeTools = new Map<string, TurnTimeoutSnapshot['activeTools'][number]>();
  let toolActivity: ToolActivity | undefined;
  let observationStartedAtMs = Date.now();
  let lastRawFrameAtMs: number | null = null;
  let lastProgressAtMs: number | null = null;
  let lastEventKind: string | null = null;
  let lastEventAtMs: number | null = null;
  let runtimeDriver: string | undefined;
  let promptSettled: boolean | null = null;
  let turnEnded = false;
  let processExited = false;
  const timeout = (reason: TurnWatchdogTimeoutReason, thresholdMs: number) => {
    timedOutReason = reason;
    const capturedAtMs = Date.now();
    onTimeout(reason, {
      reason, thresholdMs, capturedAtMs, lastRawFrameAtMs, lastProgressAtMs,
      noFrameMs: Math.max(0, capturedAtMs - (lastRawFrameAtMs ?? observationStartedAtMs)),
      activeTools: [...activeTools.values()],
      ...(toolActivity ? { toolActivity } : {}),
    });
  };

  const hasValidSetupTimeout =
    typeof policy.setupTimeoutMs === 'number' &&
    Number.isFinite(policy.setupTimeoutMs) &&
    policy.setupTimeoutMs > 0;
  const rawAdmissionQueueTimeoutMs = policy.admissionQueueTimeoutMs ?? DEFAULT_ADMISSION_QUEUE_TIMEOUT_MS;
  const effectiveAdmissionQueueTimeoutMs = Math.min(policy.hardTurnTimeoutMs, rawAdmissionQueueTimeoutMs);
  const hasValidAdmissionQueueTimeout =
    typeof effectiveAdmissionQueueTimeoutMs === 'number' &&
    Number.isFinite(effectiveAdmissionQueueTimeoutMs) &&
    effectiveAdmissionQueueTimeoutMs > 0;
  const hasValidIdleTimeout =
    typeof policy.idleNoOutputTimeoutMs === 'number' &&
    Number.isFinite(policy.idleNoOutputTimeoutMs) &&
    policy.idleNoOutputTimeoutMs > 0;

  const timer = setInterval(() => {
    if (disposed || timedOutReason) return;
    const now = activeNow(true);
    if (now - startMs >= policy.hardTurnTimeoutMs) {
      timeout('turn_timeout:hard_limit', policy.hardTurnTimeoutMs);
      return;
    }
    if (
      !hasProgress &&
      activeTools.size === 0 &&
      inAdmissionQueue &&
      admissionQueuedSinceMs !== null &&
      hasValidAdmissionQueueTimeout &&
      now - admissionQueuedSinceMs >= effectiveAdmissionQueueTimeoutMs
    ) {
      timeout('turn_timeout:admission_queue_timeout', effectiveAdmissionQueueTimeoutMs);
      return;
    }
    if (!hasProgress && activeTools.size === 0 && hasValidSetupTimeout) {
      const setupTighterThanIdle = !hasValidIdleTimeout || policy.setupTimeoutMs < policy.idleNoOutputTimeoutMs;
      if (setupTighterThanIdle && now - setupStartedAtMs >= policy.setupTimeoutMs) {
        timeout('turn_timeout:setup_no_output', policy.setupTimeoutMs);
        return;
      }
    }
    const idleLimit = activeTools.size > 0 ? policy.activeToolGraceMs : policy.idleNoOutputTimeoutMs;
    if (now - lastActivityMs >= idleLimit) {
      timeout('turn_timeout:no_output', idleLimit);
    }
  }, intervalMs);
  timer.unref();
  // The inner executor receives the same duration. Capture in-flight calls before
  // its own timer unwinds them, even if the polling interval straddles the deadline.
  let deadline: ReturnType<typeof setTimeout> | undefined;
  function checkDeadline() {
    if (disposed || timedOutReason) return;
    const remaining = policy.hardTurnTimeoutMs - (activeNow(true) - startMs);
    if (remaining <= 0) timeout('turn_timeout:hard_limit', policy.hardTurnTimeoutMs);
    else deadline = setTimeout(checkDeadline, remaining).unref();
  }
  if (policy.hardTurnTimeoutMs > 0 && policy.hardTurnTimeoutMs <= 2_147_483_647) {
    deadline = setTimeout(checkDeadline, policy.hardTurnTimeoutMs).unref();
  }

  return {
    notifySystemWake(sleptMs) {
      if (!disposed && !timedOutReason) activeNow(true, sleptMs);
    },
    stalledToolTimeoutMs: policy.stalledToolTimeoutMs,
    onRuntimeEvent(kind, driver): void {
      if (disposed) return;
      if (kind === 'prompt_pending') {
        runtimeDriver = driver;
        promptSettled = false;
        turnEnded = false;
        processExited = false;
      }
      if (kind === 'prompt_settled') promptSettled = true;
      if (kind === 'turn_ended') turnEnded = true;
      if (kind === 'process_exited') processExited = true;
      lastEventKind = kind;
      lastEventAtMs = Date.now();
    },
    postEndSnapshot() {
      return {
        ...(runtimeDriver ? { driver: runtimeDriver } : {}),
        promptSettled, turnEnded, processExited, lastEventKind,
        lastEventAgeMs: lastEventAtMs === null ? null : Math.max(0, Date.now() - lastEventAtMs),
        lastRawFrameAtMs, lastProgressAtMs, inFlightTools: activeTools.size,
        toolStartedAtMs: Array.from(activeTools.values(), t => t.startedAtMs),
        ...(toolActivity ? { toolActivity } : {}),
      };
    },
    onToolActivity({ descendants, cpuAdvanced, cpuIdleMs, quietMs }): void {
      if (disposed || timedOutReason || !activeTools.size) return;
      // Process existence alone cannot distinguish a sleeping/deadlocked child.
      // CPU movement is an idle heartbeat only, never a frame or a deadline reset.
      const now = activeNow();
      const changed = !toolActivity || toolActivity.cpuAdvanced !== cpuAdvanced ||
        Boolean(toolActivity.descendants) !== Boolean(descendants);
      toolActivity = { descendants, cpuAdvanced, quietMs, ...(cpuIdleMs !== undefined ? { cpuIdleMs } : {}) };
      if (changed) opts.onSilentTool?.(toolActivity);
      // Only act on a fresh comparison. A stale sample cannot expire a busy
      // process between polls, and other stream activity still buys a full window.
      const limit = policy.stalledToolTimeoutMs;
      if (limit !== undefined && limit > 0 && !cpuAdvanced && descendants !== null && descendants > 0 &&
          cpuIdleMs !== undefined && cpuIdleMs >= limit && now - lastActivityMs >= limit) {
        if (now - startMs >= policy.hardTurnTimeoutMs) timeout('turn_timeout:hard_limit', policy.hardTurnTimeoutMs);
        else timeout('turn_timeout:no_output', limit);
      }
    },
    onActivity(activityOpts): void {
      const receivedAt = Date.now();
      const now = activeNow();
      if (!activityOpts?.nonFrame) lastRawFrameAtMs = receivedAt;
      lastActivityMs = now;
      if (activityOpts?.admissionQueued) {
        if (!hasProgress) {
          if (admissionQueuedSinceMs === null) admissionQueuedSinceMs = now;
          inAdmissionQueue = true;
          if (!hasValidAdmissionQueueTimeout || now - admissionQueuedSinceMs < effectiveAdmissionQueueTimeoutMs) {
            setupStartedAtMs = now;
          }
        }
        return;
      }
      if (activityOpts?.admissionAcquired) {
        if (!hasProgress) {
          inAdmissionQueue = false;
          setupStartedAtMs = now;
        }
        return;
      }
      if (!activityOpts?.setupOnly) {
        inAdmissionQueue = false;
        lastProgressAtMs = receivedAt;
        hasProgress = true;
      }
    },
    onToolStart(key, toolName = 'tool', detail): void {
      lastActivityMs = activeNow();
      inAdmissionQueue = false;
      hasProgress = true;
      toolActivity = undefined;
      if (!disposed && !timedOutReason && !activeTools.has(key)) opts.onToolStarted?.();
      activeTools.set(key, {
        callId: key, toolName, inputSummary: summarizeTimeoutInput(detail), startedAtMs: Date.now(),
      });
    },
    onToolEnd(key: string): void {
      lastActivityMs = activeNow();
      inAdmissionQueue = false;
      hasProgress = true;
      toolActivity = undefined;
      activeTools.delete(key);
    },
    resetSetup(): void {
      const now = activeNow();
      observationStartedAtMs = Date.now();
      lastRawFrameAtMs = lastProgressAtMs = null;
      toolActivity = undefined;
      setupStartedAtMs = now;
      lastActivityMs = now;
      inAdmissionQueue = false;
      admissionQueuedSinceMs = null;
      hasProgress = false;
    },
    activeToolCount(): number {
      return activeTools.size;
    },
    getTimedOutReason(): string | null {
      return timedOutReason;
    },
    dispose(): void {
      disposed = true;
      clearInterval(timer);
      clearTimeout(deadline);
    },
  };
}

export interface StepBoundaryInterruptController {
  requestInterrupt(reason: string): void;
  onToolStart(key: string): void;
  onToolEnd(key: string): void;
  isPending(): boolean;
  wasTriggered(): boolean;
  getReason(): string | undefined;
  dispose(): void;
}

/**
 * Interrupt immediately when idle, otherwise wait for active tools to finish
 * or the configured grace period to expire.
 */
export function createStepBoundaryInterruptController(
  graceMs: number,
  onAbort: (reason: string) => void,
  opts: { disableGraceTimer?: boolean } = {},
): StepBoundaryInterruptController {
  const activeTools = new Set<string>();
  let pendingReason: string | undefined;
  let triggered = false;
  let disposed = false;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;

  const startGraceTimer = (reason: string): void => {
    if (opts.disableGraceTimer || graceTimer || triggered || disposed) return;
    graceTimer = setTimeout(() => {
      graceTimer = null;
      fire(pendingReason ?? reason);
    }, Math.max(50, graceMs));
    graceTimer.unref();
  };

  const fire = (reason: string): void => {
    if (triggered || disposed) return;
    triggered = true;
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
    onAbort(reason);
  };

  return {
    requestInterrupt(reason: string): void {
      if (triggered || disposed) return;
      if (!pendingReason) pendingReason = reason;
      if (activeTools.size === 0) {
        fire(pendingReason);
        return;
      }
      startGraceTimer(pendingReason);
    },
    onToolStart(key: string): void {
      if (triggered || disposed) return;
      activeTools.add(key);
      if (pendingReason) {
        startGraceTimer(pendingReason);
      }
    },
    onToolEnd(key: string): void {
      activeTools.delete(key);
      if (triggered || disposed) return;
      if (pendingReason && activeTools.size === 0) {
        fire(pendingReason);
      }
    },
    isPending(): boolean {
      return Boolean(pendingReason) && !triggered && !disposed;
    },
    wasTriggered(): boolean {
      return triggered;
    },
    getReason(): string | undefined {
      return pendingReason;
    },
    dispose(): void {
      disposed = true;
      if (!triggered) pendingReason = undefined;
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
    },
  };
}

export interface ActiveToolKeyTracker {
  start(toolName?: string, callId?: string): string;
  end(toolName?: string, callId?: string): string | null;
  drainActive(): string[];
}

/**
 * Deterministic key matcher for tool_start / tool_end pairs even when upstream events omit `callId`
 * or omit `toolName` on `tool_result`. Uses explicit `callId` when present, otherwise a per-toolName
 * FIFO queue + ordered fallback queue so `activeTools.delete()` ALWAYS matches `activeTools.add()`.
 */
export function createActiveToolKeyTracker(): ActiveToolKeyTracker {
  let seq = 0;
  const activeExplicit = new Set<string>();
  const explicitOrder: string[] = [];
  const unnamedOrder: string[] = [];
  const byToolName = new Map<string, string[]>();

  const removeFromArray = (arr: string[], key: string): void => {
    const idx = arr.indexOf(key);
    if (idx !== -1) arr.splice(idx, 1);
  };

  return {
    start(toolName?: string, callId?: string): string {
      const explicit = callId?.trim();
      if (explicit) {
        if (!activeExplicit.has(explicit)) {
          activeExplicit.add(explicit);
          explicitOrder.push(explicit);
        }
        return explicit;
      }
      const normName = toolName?.trim() || 'tool';
      const synthetic = `syn:${normName}:${++seq}`;
      let q = byToolName.get(normName);
      if (!q) { q = []; byToolName.set(normName, q); }
      q.push(synthetic);
      unnamedOrder.push(synthetic);
      return synthetic;
    },
    end(toolName?: string, callId?: string): string | null {
      const explicit = callId?.trim();
      if (explicit && activeExplicit.has(explicit)) {
        activeExplicit.delete(explicit);
        removeFromArray(explicitOrder, explicit);
        return explicit;
      }
      const normName = toolName?.trim();
      if (normName && normName !== 'tool') {
        const q = byToolName.get(normName);
        if (q && q.length > 0) {
          const key = q.shift()!;
          if (q.length === 0) byToolName.delete(normName);
          removeFromArray(unnamedOrder, key);
          return key;
        }
      }
      const fallbackKey = unnamedOrder.shift() ?? null;
      if (fallbackKey) {
        for (const [name, q] of byToolName.entries()) {
          const idx = q.indexOf(fallbackKey);
          if (idx !== -1) {
            q.splice(idx, 1);
            if (q.length === 0) byToolName.delete(name);
            break;
          }
        }
        return fallbackKey;
      }
      // A late result after DONE must not close a different concurrent explicit call.
      if (explicit) return null;
      // Symmetric fallback: if tool_start had explicit callId but tool_end omitted it, pop oldest active explicit key.
      const expFallback = explicitOrder.shift() ?? null;
      if (expFallback) activeExplicit.delete(expFallback);
      return expFallback;
    },
    drainActive(): string[] {
      const drained = [...explicitOrder, ...unnamedOrder];
      activeExplicit.clear();
      explicitOrder.length = 0;
      unnamedOrder.length = 0;
      byToolName.clear();
      return drained;
    },
  };
}
