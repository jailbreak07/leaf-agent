// Turn timeout policy resolution and redacted shell input summarization
// for layered turn watchdog diagnostics.

import { parsePosInt } from '../runner-primitives.ts';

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
// (20m ordinary / 40m persistent), while an idle stream with zero active tools bounds at
// 30m ordinary / 60m persistent.
export const DEFAULT_TURN_TIMEOUT_POLICY: TurnTimeoutPolicy = {
  setupTimeoutMs: 120_000,
  admissionQueueTimeoutMs: DEFAULT_ADMISSION_QUEUE_TIMEOUT_MS,
  idleNoOutputTimeoutMs: 30 * 60_000,
  activeToolGraceMs: 150 * 60_000,
  stalledToolTimeoutMs: 20 * 60_000,
  hardTurnTimeoutMs: OUTER_FALLBACK_TIMEOUT_MS,
  cancelGraceMs: 4_000,
};

/** Relaxed timeout defaults for persistent deep-research turns (4h outer cap). */
export const PERSISTENT_TURN_TIMEOUT_POLICY: TurnTimeoutPolicy = {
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
  /** When true, relaxes default hardTurnTimeoutMs / idleNoOutputTimeoutMs / activeToolGraceMs for persistent turns. */
  readonly persistent?: boolean;
}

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
  const isPersistent = opts.persistent === true;
  const basePolicy = isPersistent ? PERSISTENT_TURN_TIMEOUT_POLICY : DEFAULT_TURN_TIMEOUT_POLICY;

  const explicitHardMs =
    opts.hardTurnTimeoutMs && opts.hardTurnTimeoutMs > 0 ? opts.hardTurnTimeoutMs : undefined;
  const envHardMs = parseOptionalPosInt(env.LEAF_TURN_HARD_TIMEOUT_MS);
  const hardTurnTimeoutMs =
    explicitHardMs ??
    (isPersistent
      ? Math.max(envHardMs ?? 0, PERSISTENT_TURN_TIMEOUT_POLICY.hardTurnTimeoutMs)
      : (envHardMs ?? DEFAULT_TURN_TIMEOUT_POLICY.hardTurnTimeoutMs));

  const explicitIdleMs =
    opts.idleNoOutputTimeoutMs && opts.idleNoOutputTimeoutMs > 0 ? opts.idleNoOutputTimeoutMs : undefined;
  const envIdleMs = parseOptionalPosInt(env.LEAF_TURN_IDLE_TIMEOUT_MS);
  const rawIdleMs =
    explicitIdleMs ??
    (isPersistent
      ? Math.max(envIdleMs ?? 0, PERSISTENT_TURN_TIMEOUT_POLICY.idleNoOutputTimeoutMs)
      : (envIdleMs ?? basePolicy.idleNoOutputTimeoutMs));
  const idleNoOutputTimeoutMs = Math.min(hardTurnTimeoutMs, rawIdleMs);

  const explicitActiveToolMs =
    opts.activeToolGraceMs && opts.activeToolGraceMs > 0 ? opts.activeToolGraceMs : undefined;
  const envActiveToolMs = parseOptionalPosInt(env.LEAF_TURN_ACTIVE_TOOL_GRACE_MS);
  // Explicit tool grace is authoritative. Persistent turns ignore shorter generic overrides.
  const customToolGraceMs = explicitActiveToolMs ?? (isPersistent
    ? (envActiveToolMs && envActiveToolMs >= basePolicy.activeToolGraceMs ? envActiveToolMs : undefined)
    : envActiveToolMs);
  const activeToolGraceMs = Math.min(hardTurnTimeoutMs, customToolGraceMs ?? basePolicy.activeToolGraceMs);

  const explicitSetupMs =
    opts.setupTimeoutMs && opts.setupTimeoutMs > 0 ? opts.setupTimeoutMs : undefined;
  const rawSetupMs = explicitSetupMs ?? parsePosInt(env.LEAF_TURN_SETUP_TIMEOUT_MS, basePolicy.setupTimeoutMs);

  const explicitAdmissionQueueMs =
    opts.admissionQueueTimeoutMs && opts.admissionQueueTimeoutMs > 0 ? opts.admissionQueueTimeoutMs : undefined;
  const rawAdmissionQueueMs =
    explicitAdmissionQueueMs ??
    parsePosInt(
      env.LEAF_TURN_ADMISSION_QUEUE_TIMEOUT_MS,
      basePolicy.admissionQueueTimeoutMs ?? DEFAULT_ADMISSION_QUEUE_TIMEOUT_MS,
    );

  return {
    setupTimeoutMs: Math.min(hardTurnTimeoutMs, rawSetupMs),
    admissionQueueTimeoutMs: Math.min(hardTurnTimeoutMs, rawAdmissionQueueMs),
    idleNoOutputTimeoutMs,
    activeToolGraceMs,
    ...(customToolGraceMs === undefined && basePolicy.stalledToolTimeoutMs && basePolicy.stalledToolTimeoutMs < activeToolGraceMs
      ? { stalledToolTimeoutMs: basePolicy.stalledToolTimeoutMs }
      : {}),
    hardTurnTimeoutMs,
    cancelGraceMs: parsePosInt(env.LEAF_TURN_CANCEL_GRACE_MS, basePolicy.cancelGraceMs),
  };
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
const SENSITIVE_INLINE_FLAG_NAMES = [
  'header', 'user', 'cookie', 'data(?:-[a-z]+)?', 'form', 'token',
  'api[-_]?key', 'apikey', 'secret', 'pass(?:word|wd)?', 'auth(?:orization)?',
  'bearer', '(?:private[-_])?key', 'client[-_]?secret', '(?:access|refresh)[-_]?token',
  'session', 'cookie-jar', 'eval', 'print',
];
const SENSITIVE_INLINE_FLAG_RE = new RegExp(
  `^(--?(?:${SENSITIVE_INLINE_FLAG_NAMES.join('|')}))=(.*)$`,
  'i',
);
const ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const URL_TOKEN_RE = /^(?:https?|wss?|ftp):\/\//i;
const ABS_PATH_RE = /^(?:\/|~(?:\/|$)|[A-Za-z]:[\\/])/;
const SAFE_RELATIVE_TOKEN_RE = /^[A-Za-z0-9_./:@*+,-]+$/;
const SECRET_VALUE_PATTERNS = [
  '\\bBearer\\s+\\S+',
  '\\bsk-[A-Za-z0-9_-]{12,}',
  '\\bgh[pousr]_[A-Za-z0-9_]{12,}',
  '\\bgithub_pat_[A-Za-z0-9_]{12,}',
  '\\bxox[baprs]-[A-Za-z0-9-]{10,}',
  '\\bAKIA[0-9A-Z]{16}\\b',
  '\\beyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}',
];
const SECRET_VALUE_RE = new RegExp(SECRET_VALUE_PATTERNS.join('|'));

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
