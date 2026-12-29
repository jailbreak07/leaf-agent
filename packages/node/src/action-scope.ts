// Minimal Harmless Action Scope validator & token estimator (< 100 tokens).

export const MAX_ACTION_SCOPE_TOKENS = 100 as const;

export type ActionScopeErrorCode =
  | 'INVALID_INPUT' | 'FORBIDDEN_FIELD' | 'FORBIDDEN_CONTENT' | 'MULTI_TASK_GOAL' | 'TOKEN_LIMIT_EXCEEDED';

export class ActionScopeError extends Error {
  readonly code: ActionScopeErrorCode;
  constructor(code: ActionScopeErrorCode, message: string) {
    super(message);
    this.name = 'ActionScopeError';
    this.code = code;
  }
}

const FORBIDDEN_CONTENT_RULES: ReadonlyArray<[string, RegExp]> = [
  ['account-identifier', /(?:^|[\s:=,/|(\[{_-])(?:account[-_]?id|account[-_]?slot(?:[-_]?id)?|slot[-_]?id)(?:$|[\s:=,/|)\]}_-])/i],
  ['proxy-configuration', /(?:^|[\s:=,/|(\[{_-])(?:(?:http|https|all|socks|egress)[-_]?proxy|proxy[-_]?port)(?:$|[\s:=,/|)\]}_-])|socks5?:\/\//i],
  ['quota-metadata', /(?:^|[\s:=,/|(\[{_-])(?:quota(?:[-_]?(?:limit|remaining|used))?|remaining[-_]?quota|quotas)(?:$|[\s:=,/|)\]}_-])|(?:^|[\s:=,/|(\[{_-])(?:leaf[-_]?rate[-_]?limit|rate[-_]?limit\s*[:=])/i],
  ['cluster-topology', /(?:^|[\s:=,/|(\[{_-])(?:cluster[-_]?(?:nodes?|topology)|host[-_]?id|peer[-_]?nodes?)(?:$|[\s:=,/|)\]}_-])/i],
  ['unrelated-history', /(?:^|[\s:=,/|(\[{_-])(?:conversation[-_]?history|prior[-_]?turns?|chat[-_]?history|previous[-_]?messages?)(?:$|[\s:=,/|)\]}_-])|(?:^|\n)\s*(?:User|Assistant|System)\s*:/i],
];

const ASCII_TOKEN_RE = /(?:\/[A-Za-z0-9._-]+){2,}|[\/._:=-]?[A-Za-z0-9]+|[^\sA-Za-z0-9]/g;
const GIT_SHA40_RE = /^[0-9a-fA-F]{40}$/;
const SHORT_HEX_ID_RE = /^[0-9a-fA-F]{7,16}$/;
const MAX_SHA_FLOOR_CREDITS = 2;
const MAX_SINGLE_TOKEN_DIGITS = 16;

/** Conservative upper-bound token estimator with BPE-aligned path/number/hex-SHA normalization and non-ASCII weighting. */
export function estimateActionScopeTokens(text: string): number {
  if (text.length === 0) return 0;
  let nonAscii = 0;
  let asciiChars = 0;
  let nonAsciiBytes = 0;
  for (const ch of text) {
    if (ch.codePointAt(0)! > 0x7f) {
      nonAscii += 1;
      nonAsciiBytes += Buffer.byteLength(ch, 'utf8');
    } else {
      asciiChars += 1;
    }
  }
  const asciiOnly = text.replace(/[^\x00-\x7f]/g, ' ');
  let structural = 0;
  let shaSavings = 0;
  let shaCount = 0;
  for (const m of asciiOnly.matchAll(ASCII_TOKEN_RE)) {
    const raw = m[0];
    if (raw.startsWith('/') && raw.indexOf('/', 1) !== -1) {
      // Multi-segment filesystem path: charge per meaningful path segment rather than per punctuation/digit.
      const segments = raw.split('/').filter(Boolean);
      for (const seg of segments) {
        if (GIT_SHA40_RE.test(seg) && /[a-fA-F]/.test(seg) && /[0-9]/.test(seg)) {
          structural += 8;
        } else if (/^[0-9]+$/.test(seg)) {
          structural += seg.length <= MAX_SINGLE_TOKEN_DIGITS ? 1 : Math.ceil(seg.length / 2);
        } else {
          structural += seg.length > 12 ? Math.ceil(seg.length / 6) : 1;
        }
      }
      continue;
    }
    const hasSep = raw.length > 1 && /[\/._:=-]/.test(raw[0]!);
    const body = hasSep ? raw.slice(1) : raw;
    if (GIT_SHA40_RE.test(body) && /[a-fA-F]/.test(body) && /[0-9]/.test(body)) {
      // A 40-char Git commit SHA is ~8-10 BPE tokens; normalize char-floor credit for up to 2 SHAs
      // while still charging 8 structural tokens per SHA so SHA-stuffing payloads are rejected.
      structural += 8;
      if (shaCount < MAX_SHA_FLOOR_CREDITS) {
        shaCount += 1;
        shaSavings += 32;
      }
    } else if (/^[0-9]+$/.test(body)) {
      // Ports, dates, Unix timestamps, and IDs (<= 16 digits) count as a single token; abusive digit runs still cap out.
      structural += body.length <= MAX_SINGLE_TOKEN_DIGITS ? 1 : Math.ceil(body.length / 2);
    } else if (SHORT_HEX_ID_RE.test(body) && /[a-fA-F]/.test(body) && /[0-9]/.test(body)) {
      structural += Math.ceil(body.length / 4);
    } else if (/^[A-Za-z0-9]+$/.test(body)) {
      structural += body.length > 8 ? Math.ceil(body.length / 4) : 1;
    } else {
      structural += 1;
    }
  }
  const nonAsciiTokens = Math.max(Math.ceil(nonAscii * 1.65), Math.ceil(nonAsciiBytes / 2));
  const effectiveAsciiChars = Math.max(0, asciiChars - shaSavings);
  return Math.max(
    structural + nonAsciiTokens,
    Math.ceil(effectiveAsciiChars / 3.6) + nonAsciiTokens,
  );
}

export function validateActionScopeText(text: string): { ok: true; tokenCount: number } {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new ActionScopeError('INVALID_INPUT', 'Action scope text must be a non-empty string');
  }
  for (const [name, pattern] of FORBIDDEN_CONTENT_RULES) {
    if (pattern.test(text)) {
      throw new ActionScopeError('FORBIDDEN_CONTENT', `Forbidden ${name} content detected in actionScope`);
    }
  }
  const tokenCount = estimateActionScopeTokens(text);
  if (tokenCount >= MAX_ACTION_SCOPE_TOKENS) {
    throw new ActionScopeError('TOKEN_LIMIT_EXCEEDED', `Action scope exceeds <${MAX_ACTION_SCOPE_TOKENS} token ceiling (${tokenCount})`);
  }
  return { ok: true, tokenCount };
}
