// Failure kind predicates, secret/credential redaction, Retry-After / reset-delay parsing,
// structured JSON/HTTP/gRPC payload extraction, and declarative ProviderErrorRule engine.

import { isSecretKeyName, redactSecrets as redactPlatformSecrets } from '../../../../platform/src/secret-guard.ts';
import type {
  ClassifiedFailure,
  DeclarativeRuleOutcome,
  ExtractRetryAfterOptions,
  HarnessFailureKind,
  ProviderErrorRule,
  StructuredErrorDetails,
} from './types.ts';

export const HARNESS_FAILURE_KINDS = [
  'account_fatal',
  'auth',
  'quota',
  'rate_limited',
  'billing',
  'overloaded',
  'model_unavailable',
  'context_length',
  'session_poisoned',
  'session_lost',
  'cwd_mismatch',
  'provider',
  'runtime_exited',
  'cancelled',
  'unknown',
] as const satisfies readonly HarnessFailureKind[];

const RETRYABLE_KINDS: ReadonlySet<HarnessFailureKind> = new Set(['rate_limited', 'overloaded', 'provider']);

const MANAGED_NON_CONFIG_FAILURE_KINDS = new Set<HarnessFailureKind>([
  'auth',
  'account_fatal',
  'billing',
  'quota',
  'rate_limited',
  'overloaded',
  'provider',
  'context_length',
  'session_lost',
  'session_poisoned',
  'cwd_mismatch',
  'cancelled',
]);

const VALID_RULE_OUTCOMES = new Set<string>(['account_fatal', 'proxy_error', 'rate_limit', 'auth_expired']);
const DEFAULT_OUTCOME_PRIORITY: Record<DeclarativeRuleOutcome, number> = {
  account_fatal: 30,
  proxy_error: 20,
  rate_limit: 10,
  auth_expired: 0,
};
const DEFAULT_OUTCOME_ERROR_CODE: Record<DeclarativeRuleOutcome, string> = {
  account_fatal: 'ACCOUNT_FATAL_403',
  proxy_error: 'PROXY_ERROR',
  rate_limit: 'RATE_LIMIT',
  auth_expired: 'AUTH_EXPIRED',
};

const SENSITIVE_KEY_RE =
  /^(?:authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|x[-_]?api[-_]?key|api[-_]?key|access[-_]?key|secret[-_]?key|signing[-_]?key|session[-_]?key|refresh[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|bearer[-_]?token|client[-_]?secret|secret|password|passwd|passphrase|pin|credential|credentials|private[-_]?key|session[-_]?token)$/i;
const TRACE_OVERLAY_REDACT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(authorization|proxy-authorization)\s*:\s*(bearer|basic|token)\s+[^\s"',;#]+/gi, '$1: $2 [REDACTED]'],
  [/\b(x-api-key|cookie|set-cookie)\s*:\s*[^\r\n;]+/gi, '$1: [REDACTED]'],
  [/\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}/g, 'Bearer [REDACTED]'],
  [/([?&](?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|signing[_-]?key|session[_-]?key|refresh[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|token|key|secret|password|passwd|passphrase|pin|sig|signature)=)[^&\s"'#]+/gi, '$1[REDACTED]'],
  [/("(?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|signing[_-]?key|session[_-]?key|refresh[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|client[_-]?secret|authorization|proxy[_-]?authorization|cookie|password|passwd|passphrase|pin|secret|token)"\s*:\s*")([^"]*)(")/gi, '$1[REDACTED]$3'],
];

const DURATION = /(?=\d)(?:(\d+(?:\.\d+)?)\s*d(?:ays?)?(?![a-z])\s*)?(?:(\d+(?:\.\d+)?)\s*h(?:ours?|rs?)?(?![a-z])\s*)?(?:(\d+(?:\.\d+)?)\s*m(?:in(?:utes?|s)?)?(?![a-z])\s*)?(?:(\d+(?:\.\d+)?)\s*s(?:ec(?:onds?|s)?)?(?![a-z]))?/;
const RELATIVE_DURATION_RE = new RegExp(
  /\b(?:resets?\s+in|try\s+again\s+in|wait(?:\s+for)?)\s+/.source + DURATION.source, 'gi',
);
const RETRY_AFTER_DURATION_RE = new RegExp(/\bretry[- ]?after\s*[:=]?\s*/.source + DURATION.source, 'i');
const RETRY_DELAY_JSON_RE = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)(ms|s)"/i;
const RETRY_DELAY_PROSE_RE = /\bretry\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(ms|seconds?|secs?|s)(?![a-z])/i;
const RETRY_AFTER_DATE_RE =
  /\bretry[- ]?after\s*[:=]\s*([A-Za-z]{3},\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT|\d{4}-\d{2}-\d{2}T[^\s,;}"']+)/i;
const RETRY_AFTER_NUM_RE =
  /\bretry[- ]?after\s*[:=]?\s*(\d+(?:\.\d+)?)(?![-T\d])(?:\s*(ms)(?![a-z]))?/i;
const HTTP_STATUS_RE = /\b(?:http(?:\s+status)?|status(?:\s+code)?|returned)\s*[:=]?\s*([45]\d{2})\b/i;
const MAX_PARSED_RETRY_AFTER_MS = 365 * 24 * 60 * 60 * 1_000;
const AGY_ERROR_PREFIX_RE = /\bAGY_ERROR\s*:/gi;

export const AUTH_MISSING_RE =
  /\b(?:missing\s+(?:api[_ ]?key|credentials?)|not\s+(?:signed|logged)\s+in|please\s+log\s+in\s+to\s+use\s+devin|authentication\s+required|login\s+required|re-?login\s+required)\b|run\s+(?:[`'"]?agy[`'"]?\s+to\s+log\s+in|[`'"]?devin\s+auth\s+login[`'"]?|[`'"]?codex\s+login[`'"]?)|\bset\s+codex_api_key\b/i;

export function isRetryableFailure(kind: HarnessFailureKind): boolean {
  return RETRYABLE_KINDS.has(kind);
}

/** True when `kind` is an upstream/domain failure category that must never be misclassified as a local config refusal. */
export function isManagedNonConfigFailureKind(kind: unknown): boolean {
  return typeof kind === 'string' && MANAGED_NON_CONFIG_FAILURE_KINDS.has(kind as HarnessFailureKind);
}

/** True when a classified failure is a deterministic non-transient config/model/option refusal (never retry). */
export function isDeterministicConfigRefusal(failure: ClassifiedFailure): boolean {
  if (failure.retryable !== false) return false;
  if (failure.configRefused === true || failure.kind === 'model_unavailable') return true;
  if (isManagedNonConfigFailureKind(failure.kind)) return false;
  return failure.invalidRequest === true;
}

export function redactSecrets(input: string): string {
  if (!input) return input;
  let out = redactPlatformSecrets(input);
  for (const [pattern, replacement] of TRACE_OVERLAY_REDACT_RULES) out = out.replace(pattern, replacement);
  return out;
}

export function redactValue(value: unknown, maxDepth = 8): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSecrets(value);
  if (typeof value !== 'object') return value;
  if (maxDepth <= 0) return '[TRUNCATED]';
  if (Array.isArray(value)) return value.map((item) => redactValue(item, maxDepth - 1));
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_KEY_RE.test(key) || isSecretKeyName(key) ? '[REDACTED]' : redactValue(val, maxDepth - 1);
  }
  return out;
}

export function buildFailure(
  kind: HarnessFailureKind,
  rawMessage: string,
  extra: Partial<Omit<ClassifiedFailure, 'kind' | 'message' | 'retryable'>> = {},
): ClassifiedFailure {
  return {
    kind,
    message: redactSecrets(rawMessage.trim() || `Harness failure (${kind})`),
    retryable: isRetryableFailure(kind),
    ...extra,
  };
}

export function parseRetryAfterHeaderMs(value: string | null | undefined, nowMs = Date.now()): number | undefined {
  const s = value?.trim();
  if (!s) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const secs = Number(s);
    const ms = Math.ceil(secs * 1_000);
    return Number.isFinite(secs) && secs >= 0 && Number.isFinite(ms) && ms <= MAX_PARSED_RETRY_AFTER_MS ? ms : undefined;
  }
  const parsedDate = Date.parse(s);
  if (!Number.isFinite(parsedDate)) return undefined;
  const delta = Math.max(0, parsedDate - nowMs);
  return Number.isFinite(delta) && delta <= MAX_PARSED_RETRY_AFTER_MS ? delta : undefined;
}

function parseUnitDelayMs(numStr: string, unit: string, marginMs: number, requirePositive = false): number | undefined {
  const val = Number(numStr);
  if (!Number.isFinite(val) || (requirePositive ? val <= 0 : val < 0)) return undefined;
  const u = unit.toLowerCase();
  const baseMs = u === 'ms' ? Math.ceil(val) : Math.ceil(val * 1_000);
  if (!Number.isFinite(baseMs) || baseMs > MAX_PARSED_RETRY_AFTER_MS) return undefined;
  const total = baseMs + (baseMs > 0 ? marginMs : 0);
  return Number.isFinite(total) && total <= MAX_PARSED_RETRY_AFTER_MS ? total : undefined;
}

function durationMs([, days, hours, minutes, seconds]: RegExpMatchArray, marginMs: number): number | undefined {
  const totalMinutes = (Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes ?? 0);
  const totalMs = Math.round(totalMinutes * 60_000) + Math.ceil(Number(seconds ?? 0) * 1_000);
  const withMargin = totalMs + marginMs;
  return totalMs > 0 && Number.isFinite(withMargin) && withMargin <= MAX_PARSED_RETRY_AFTER_MS ? withMargin : undefined;
}

export function extractBodyRetryAfterMs(
  text: string | null | undefined,
  opts?: ExtractRetryAfterOptions,
): number | undefined {
  const marginMs = opts?.marginMs ?? 0;
  for (const d of opts?.details ?? []) {
    const dm = typeof d.retryDelay === 'string' ? /^(\d+(?:\.\d+)?)(ms|s)$/i.exec(d.retryDelay.trim()) : null;
    const ms = dm ? parseUnitDelayMs(dm[1]!, dm[2]!, marginMs, true) : undefined;
    if (ms !== undefined) return ms;
  }
  if (!text) return undefined;
  const jm = RETRY_DELAY_JSON_RE.exec(text);
  if (jm) {
    const ms = parseUnitDelayMs(jm[1]!, jm[2]!, marginMs, true);
    if (ms !== undefined) return ms;
  }
  // HTTP Retry-After (RFC 7231 HTTP-date, ISO-8601, or numeric seconds) is authoritative server delay — never inflated by marginMs.
  const raDate = RETRY_AFTER_DATE_RE.exec(text);
  if (raDate) {
    const ms = parseRetryAfterHeaderMs(raDate[1], opts?.nowMs);
    if (ms !== undefined && ms > 0) return ms;
  }
  const duration = RETRY_AFTER_DURATION_RE.exec(text);
  if (duration && duration.slice(1).some(Boolean)) return durationMs(duration, 0);
  const ra = RETRY_AFTER_NUM_RE.exec(text);
  if (ra) {
    const ms = parseUnitDelayMs(ra[1]!, ra[2] ?? 's', 0, true);
    if (ms !== undefined) return ms;
  }
  for (const rm of text.matchAll(RELATIVE_DURATION_RE)) {
    const ms = durationMs(rm, marginMs);
    if (ms !== undefined) return ms;
  }
  const pm = RETRY_DELAY_PROSE_RE.exec(text);
  return pm ? parseUnitDelayMs(pm[1]!, pm[2]!, marginMs) : undefined;
}

export function normalizeProviderErrorRules(raw: unknown): ProviderErrorRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: ProviderErrorRule[] = [];
  const collectUnique = (arr: unknown, single: unknown): string[] => {
    const seen = new Set<string>();
    for (const v of [...(Array.isArray(arr) ? arr : []), single]) {
      const t = typeof v === 'string' ? v.trim() : '';
      if (t) seen.add(t);
    }
    return [...seen];
  };
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawOutcome = typeof rec.outcome === 'string' ? rec.outcome.trim() : '';
    const outcome = rawOutcome === 'credential_fatal' ? 'account_fatal' : rawOutcome;
    if (!VALID_RULE_OUTCOMES.has(outcome)) continue;
    const rpcReasons = collectUnique(rec.rpcReasons, rec.errorCode);
    const messagePatterns = collectUnique(rec.messagePatterns, rec.pattern);
    if (rpcReasons.length === 0 && messagePatterns.length === 0) continue;
    const priority = typeof rec.priority === 'number' && Number.isFinite(rec.priority) ? rec.priority : undefined;
    const rawStatus = rec.requireHttpStatus ?? rec.httpStatus;
    const requireHttpStatus =
      typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
        ? rawStatus
        : undefined;
    rules.push({
      ...(priority !== undefined ? { priority } : {}),
      outcome: outcome as DeclarativeRuleOutcome,
      ...(requireHttpStatus !== undefined ? { requireHttpStatus } : {}),
      ...(rpcReasons.length > 0 ? { rpcReasons } : {}),
      ...(messagePatterns.length > 0 ? { messagePatterns } : {}),
    });
  }
  return rules;
}

export function parseProviderErrorRules(raw?: string | null): ProviderErrorRule[] {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return [];
  try {
    return normalizeProviderErrorRules(JSON.parse(trimmed) as unknown);
  } catch {
    return [];
  }
}

export function parseProviderErrorRulesFromEnv(env: NodeJS.ProcessEnv = process.env): ProviderErrorRule[] {
  return parseProviderErrorRules(env.LEAF_PROVIDER_ERROR_RULES_JSON);
}

export function parseFatalPatterns(
  env: NodeJS.ProcessEnv = process.env,
  extraFatalPatterns?: readonly (string | RegExp)[],
): RegExp[] {
  const out: RegExp[] = [];
  const compile = (raw: string | RegExp) => {
    if (raw instanceof RegExp) return void out.push(raw);
    const trimmed = raw.trim();
    if (!trimmed) return;
    try {
      out.push(new RegExp(trimmed, 'i'));
    } catch {
      // Ignore malformed operator regex entries
    }
  };
  const rawEnv = env.LEAF_DELEGATE_FATAL_PATTERNS?.trim();
  if (rawEnv) {
    let tokens: string[] | null = null;
    if (rawEnv.startsWith('[')) {
      try {
        const parsed = JSON.parse(rawEnv) as unknown;
        if (Array.isArray(parsed)) tokens = parsed.filter((x): x is string => typeof x === 'string');
      } catch {
        // Fall back to newline/comma splitting on malformed JSON
      }
    }
    for (const token of tokens ?? rawEnv.split(/[\n,]+/)) compile(token);
  }
  for (const pat of extraFatalPatterns ?? []) compile(pat);
  return out;
}

function parseEmbeddedJsonObject(trimmed: string, jsonStart: number): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(trimmed.slice(jsonStart)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    // Handle concatenated `JSON\nstderr` payloads by slicing the first balanced `{...}` object.
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = jsonStart; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(trimmed.slice(jsonStart, i + 1)) as unknown;
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  }
}

export function extractStructuredErrorDetails(rawText: string): StructuredErrorDetails {
  const codes: string[] = [];
  const details: Array<Record<string, unknown>> = [];
  let httpStatus: number | undefined;
  const trimmed = rawText.trim();
  const jsonStart = trimmed.indexOf('{');
  const parsed = jsonStart !== -1 ? parseEmbeddedJsonObject(trimmed, jsonStart) : null;
  if (parsed) {
    const errObj = (parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed) as Record<string, unknown>;
    const rawStatus = [errObj.code, errObj.status, errObj.statusCode].find(
      (n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 100 && n <= 599,
    );
    if (rawStatus !== undefined) httpStatus = rawStatus;
    if (typeof errObj.status === 'string') codes.push(errObj.status.toUpperCase());
    if (typeof errObj.reason === 'string') codes.push(errObj.reason.toUpperCase());
    const rawDetails = [
      ...(Array.isArray(errObj.details) ? errObj.details : []),
      ...(parsed !== errObj && Array.isArray(parsed.details) ? parsed.details : []),
    ];
    for (const item of rawDetails) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      details.push(rec);
      if (typeof rec.reason === 'string') codes.push(rec.reason.toUpperCase());
      if (typeof rec.errorCode === 'string') codes.push(rec.errorCode.toUpperCase());
    }
  }
  if (httpStatus === undefined) {
    const m = HTTP_STATUS_RE.exec(rawText);
    if (m?.[1]) httpStatus = Number.parseInt(m[1], 10);
  }
  return { httpStatus, codes, details };
}

function isRetryableGrpcJsonObject(obj: Record<string, unknown> | null): boolean {
  return Boolean(
    obj &&
      typeof obj.code_kind === 'string' &&
      obj.code_kind.trim().toLowerCase() === 'grpc' &&
      obj.retryable === true,
  );
}

/**
 * Detects structured retryable upstream gRPC errors emitted by `agy` CLI
 * (e.g. `AGY_ERROR: {"short_error":"... Post \"https://...\": EOF","status":"UNKNOWN","error_code":2,"code_kind":"grpc","retryable":true}`).
 */
export function isRetryableAgyGrpcError(rawText: string): boolean {
  if (!rawText) return false;
  const trimmed = rawText.trimStart();
  if (trimmed.startsWith('{') && isRetryableGrpcJsonObject(parseEmbeddedJsonObject(trimmed, 0))) {
    return true;
  }
  AGY_ERROR_PREFIX_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = AGY_ERROR_PREFIX_RE.exec(rawText)) !== null) {
    const afterPrefix = match.index + match[0].length;
    const lineEndIdx = rawText.indexOf('\n', afterPrefix);
    const lineEnd = lineEndIdx === -1 ? rawText.length : lineEndIdx;
    const braceIdx = rawText.indexOf('{', afterPrefix);
    if (braceIdx === -1 || braceIdx >= lineEnd) continue;
    const parsed = parseEmbeddedJsonObject(rawText, braceIdx);
    if (parsed) {
      if (isRetryableGrpcJsonObject(parsed)) return true;
      continue;
    }
    const lineSlice = rawText.slice(braceIdx, lineEnd);
    if (
      /"code_kind"\s*:\s*"grpc"/i.test(lineSlice) &&
      /"retryable"\s*:\s*true\b/i.test(lineSlice) &&
      !/"retryable"\s*:\s*false\b/i.test(lineSlice)
    ) {
      return true;
    }
  }
  return false;
}

export function matchDeclarativeRule(
  rules: readonly ProviderErrorRule[],
  text: string,
  codeSet: ReadonlySet<string>,
  httpStatus: number | undefined,
  details: ReadonlyArray<Record<string, unknown>>,
  nowMs: number,
): ClassifiedFailure | null {
  if (rules.length === 0) return null;
  const sorted = [...rules].sort(
    (a, b) => (b.priority ?? DEFAULT_OUTCOME_PRIORITY[b.outcome]) - (a.priority ?? DEFAULT_OUTCOME_PRIORITY[a.outcome]),
  );
  for (const rule of sorted) {
    if (!VALID_RULE_OUTCOMES.has(rule.outcome)) continue;
    if (rule.requireHttpStatus !== undefined && httpStatus !== rule.requireHttpStatus) continue;
    const matchedReason = (rule.rpcReasons ?? [])
      .map((r) => r.trim().toUpperCase())
      .find((u) => u && (codeSet.has(u) || new RegExp(`\\b${u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text)));
    const matchedPattern =
      !matchedReason &&
      (rule.messagePatterns ?? []).some((pat) => {
        try { return new RegExp(pat, 'i').test(text); } catch { return false; }
      });
    if (!matchedReason && !matchedPattern) continue;

    const resolvedStatus = httpStatus ?? (rule.outcome === 'rate_limit' ? 429 : rule.outcome === 'auth_expired' ? 401 : undefined);
    const shared = {
      code: matchedReason ?? DEFAULT_OUTCOME_ERROR_CODE[rule.outcome],
      ruleOutcome: rule.outcome,
      ...(resolvedStatus !== undefined ? { httpStatus: resolvedStatus } : {}),
    };
    if (rule.outcome === 'account_fatal') return buildFailure('account_fatal', text || rule.outcome, { ...shared, explicitAccountFatal: true });
    if (rule.outcome === 'proxy_error') return buildFailure('provider', text || rule.outcome, { ...shared, proxyError: true });
    if (rule.outcome === 'rate_limit') {
      const delayMs = extractBodyRetryAfterMs(text, { details, nowMs });
      return buildFailure('rate_limited', text || rule.outcome, {
        ...shared,
        ...(delayMs !== undefined ? { retryAfterMs: delayMs, resetsAtMs: nowMs + delayMs } : {}),
      });
    }
    return buildFailure('auth', text || rule.outcome, { ...shared, credential: AUTH_MISSING_RE.test(text) ? 'missing' : 'rejected' });
  }
  return null;
}
