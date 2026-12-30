import { redactSecrets } from '../../../../platform/src/index.ts';
import { MAX_OUTPUT_LINE_CHARS, MAX_SAFE_AUTH_URL_CHARS } from './types.ts';

export const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const HTTPS_URL_RE = /https:\/\/[^\s"'<>()]+/i;
export const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
export const CALLBACK_PARAM_SECRET_RE =
  /([?&#])(code|access_token|refresh_token|id_token|token|session_token|client_secret|code_verifier)=([^&#\s"'<>]+)/gi;
export const INTERACTIVE_AUTH_PROMPT_RE =
  /(?:paste\s+(?:the\s+)?(?:authorization\s+)?code|enter\s+(?:the\s+)?(?:authorization\s+)?code|code#state|full\s+url\s+of\s+the\s+page|authorization\s+code.*press\s+enter)/i;
export const KIMI_LOGIN_REJECTED_LINE_RE = /^Login (?:failed|cancelled)[.:]/i;

const LOOPBACK_REDIRECT_PARAM_KEYS = ['redirect_uri', 'redirect_url', 'callback', 'callback_url'] as const;
const SENSITIVE_URL_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'api_key',
  'apikey',
  'secret',
  'client_secret',
  'password',
  'code_verifier',
]);
const DEVICE_CODE_INLINE_HYPHEN_RE =
  /(?:one[- ]time\s+code|device\s+code|user\s+code|verification\s+code|enter\s+(?:this\s+)?(?:one[- ]time\s+)?code|设备码|验证码|一次性代码)\s*(?:\([^)]*\))?\s*[:：]?\s*[`"'[]?([A-Z0-9]{3,5}-[A-Z0-9]{3,6})[`"'\]]?(?=$|[\s.,;!?)\]])/i;
const DEVICE_CODE_INLINE_PLAIN_RE =
  /(?:[Oo]ne[- ]time\s+[Cc]ode|[Dd]evice\s+[Cc]ode|[Uu]ser\s+[Cc]ode|[Vv]erification\s+[Cc]ode|[Ee]nter\s+(?:this\s+)?(?:one[- ]time\s+)?[Cc]ode|设备码|验证码|一次性代码)\s*[:：]\s*[`"'[]?([A-Z0-9]{6,10})[`"'\]]?(?=$|[\s.,;!?)\]])/;
const DEVICE_CODE_PROMPT_LINE_RE =
  /(?:one[- ]time\s+code|device\s+code|user\s+code|verification\s+code|enter\s+(?:this\s+)?(?:one[- ]time\s+)?code|设备码|验证码|一次性代码)/i;
const STANDALONE_HYPHEN_CODE_RE = /^[`"'\[]?([A-Z0-9]{3,5}-[A-Z0-9]{3,6})[`"'\]]?$/;
const STANDALONE_STRICT_DEVICE_CODE_RE = /^[`"'\[]?([A-Z0-9]{4,5}-[A-Z0-9]{4,5})[`"'\]]?$/;
const NON_DEVICE_CODE_PREFIXES = new Set([
  'HTTP',
  'UTF',
  'SHA',
  'AUTH',
  'RATE',
  'EXIT',
  'CODE',
  'NODE',
  'SLOT',
  'USER',
  'TIME',
  'FAIL',
  'WARN',
  'INFO',
  'TEST',
]);

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === '127.0.0.1' ||
    h.startsWith('127.') ||
    h === '::1' ||
    h === '0:0:0:0:0:0:0:1'
  );
}

/**
 * Returns true if an OAuth authorization URL redirects back to a loopback address
 * (`localhost`, `127.0.0.1`, `[::1]`) or points directly at loopback.
 */
export function isLoopbackRedirectAuthUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (isLoopbackHostname(parsed.hostname)) return true;
    for (const key of LOOPBACK_REDIRECT_PARAM_KEYS) {
      const val = parsed.searchParams.get(key);
      if (!val) continue;
      try {
        const redir = new URL(val);
        if (isLoopbackHostname(redir.hostname)) return true;
      } catch {
        if (/^https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:\/|$)/i.test(val)) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

export function sanitizeActionOutputLines(rawChunk: string): string[] {
  const cleaned = redactSecrets(rawChunk.replace(ANSI_ESCAPE_RE, '').replace(/\r/g, '\n'))
    .replace(CALLBACK_PARAM_SECRET_RE, '$1$2=[REDACTED]')
    .replace(EMAIL_RE, '[REDACTED_EMAIL]');
  const out: string[] = [];
  for (const rawLine of cleaned.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    out.push(line.length > MAX_OUTPUT_LINE_CHARS ? `${line.slice(0, MAX_OUTPUT_LINE_CHARS - 1)}…` : line);
  }
  return out;
}

export function extractSafeAuthUrl(lines: readonly string[]): string | null {
  for (const line of lines) {
    const cleaned = line.replace(ANSI_ESCAPE_RE, '');
    const match = HTTPS_URL_RE.exec(cleaned);
    if (!match) continue;
    const candidate = match[0]!.replace(/[.,;:!?)\]]+$/, '');
    if (candidate.length > MAX_SAFE_AUTH_URL_CHARS || candidate.endsWith('…')) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'https:' && parsed.hostname && !parsed.username && !parsed.password) {
        for (const key of [...parsed.searchParams.keys()]) {
          if (SENSITIVE_URL_QUERY_KEYS.has(key.toLowerCase())) {
            parsed.searchParams.delete(key);
          }
        }
        const serialized = parsed.toString();
        if (serialized.length <= MAX_SAFE_AUTH_URL_CHARS) {
          return serialized;
        }
      }
    } catch {
      // ignore malformed URL
    }
  }
  return null;
}

function isPlausibleDeviceCode(candidate: string, strictStandalone: boolean): boolean {
  const code = candidate.trim().toUpperCase();
  if (!code || code.length < 6 || code.length > 14) return false;
  if (code.includes('REDACTED')) return false;
  const parts = code.split('-');
  if (parts.length === 2) {
    if (NON_DEVICE_CODE_PREFIXES.has(parts[0]!) || NON_DEVICE_CODE_PREFIXES.has(parts[1]!)) {
      return false;
    }
    if (strictStandalone && !/\d/.test(code) && parts[0]!.length !== parts[1]!.length) {
      return false;
    }
    return true;
  }
  // Unhyphenated code must contain at least one digit to avoid matching plain words
  return /[A-Z]/.test(code) && /\d/.test(code);
}

/**
 * Extracts a one-time OAuth device authorization code (RFC 8628, e.g. `ABCD-12345`)
 * from ANSI-stripped, secret-redacted CLI output lines without ever returning secrets.
 */
export function extractSafeDeviceCode(lines: readonly string[]): string | null {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (HTTPS_URL_RE.test(line)) continue;
    const inlineHyphen = DEVICE_CODE_INLINE_HYPHEN_RE.exec(line);
    if (inlineHyphen?.[1] && isPlausibleDeviceCode(inlineHyphen[1], false)) {
      return inlineHyphen[1].toUpperCase();
    }
    const inlinePlain = DEVICE_CODE_INLINE_PLAIN_RE.exec(line);
    if (inlinePlain?.[1] && isPlausibleDeviceCode(inlinePlain[1], false)) {
      return inlinePlain[1].toUpperCase();
    }
    if (i > 0 && DEVICE_CODE_PROMPT_LINE_RE.test(lines[i - 1]!)) {
      const nextMatch = STANDALONE_HYPHEN_CODE_RE.exec(line.trim());
      if (nextMatch?.[1] && isPlausibleDeviceCode(nextMatch[1], false)) {
        return nextMatch[1].toUpperCase();
      }
    }
  }
  for (const line of lines) {
    if (HTTPS_URL_RE.test(line)) continue;
    const standalone = STANDALONE_STRICT_DEVICE_CODE_RE.exec(line.trim());
    if (standalone?.[1] && isPlausibleDeviceCode(standalone[1], true)) {
      return standalone[1].toUpperCase();
    }
  }
  return null;
}
