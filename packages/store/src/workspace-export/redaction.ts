import { isUtf8 } from 'node:buffer';
import {
  isRelativeDeliverablePath,
  redactSecrets,
  sniffImageMagicMime,
} from '../../../platform/src/index.ts';
import {
  EMBEDDED_DELIVERABLE_RE,
  hasEmbeddedDeliverablePrefix,
} from './report-paths.ts';

// RFC 6265 cookie attribute names/flags that commonly appear in technical prose
// (e.g. `cookie: SameSite=Lax; HttpOnly prevents CSRF.`) without carrying secret values.
const COOKIE_ATTR_NAMES = new Set([
  'samesite', 'httponly', 'secure', 'partitioned', 'path', 'domain', 'max-age', 'expires', 'priority',
]);

const BENIGN_CREDENTIAL_VALUES = new Set([
  'none', 'null', 'true', 'false', 'unset', 'required', 'optional', 'present', 'missing',
  'configured', 'enabled', 'disabled', 'failed', 'denied', 'rejected', 'expired', 'invalid',
  'valid', 'ok', 'passed', 'pending', 'header', 'headers', 'scheme', 'flow', 'mode', 'type',
  'token', 'tokens', 'auth', 'authentication', 'authorization', 'credentials', 'credential',
  'for', 'is', 'are', 'was', 'not', 'to', 'of', 'in', 'on', 'by', 'with', 'via', 'and', 'or', 'the', 'a', 'an',
]);

const REDACTED_MARKER_RE = /^\[REDACTED(?:_[A-Z0-9_]+)?\]$/i;
const SMALL_NUMBER_RE = /^-?\d{1,7}(?:\.\d+)?$/;

// OpenRouter and Stripe high-entropy secret keys not covered by redactSecrets().
// Never matches library/module names such as sk-learn or sk-image.
const EXTRA_SK_SECRET_RE = new RegExp(
  `(?<![A-Za-z0-9_-])(?:${['sk', '-or', '-v1', '-'].join('')}[A-Za-z0-9]{16,}|${['sk', '_', '(?:live|test)', '_'].join('')}[A-Za-z0-9]{16,})(?![A-Za-z0-9_-])`,
  'g',
);

const AUTH_HEADER_RE =
  /(?<![A-Za-z0-9_-])((?:proxy-)?authorization["']?[ \t]*[:=][ \t]*)(?:(basic|bearer|token|apikey|api-key)[ \t]+)?("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|\[REDACTED\]|[^\s'",;|<>()[\]{}]+)/gi;

const BEARER_TOKEN_RE = /(?<![A-Za-z0-9_-])(bearer[ \t]+)([^\s'",;|<>()[\]{}]+)/gi;

const BASIC_CREDENTIAL_RE = /(?<![A-Za-z0-9_-])(basic[ \t]+)([A-Za-z0-9+/]+={0,2})(?![A-Za-z0-9+/=_-])/gi;

const COOKIE_ITEM = `(?:[A-Za-z0-9_.-]+=(?:"(?:[^"\\\\\\r\\n]|\\\\.)*"|[^;\\s|"'<>]+)|[^\\s'",;|<>()[\\]{}]+)`;
const COOKIE_HEADER_RE = new RegExp(
  `(?<![A-Za-z0-9_-])((?:set-)?cookie["']?[ \\t]*[:=][ \\t]*)("(?:[^"\\\\\\r\\n]|\\\\.)*"|'(?:[^'\\\\\\r\\n]|\\\\.)*'|${COOKIE_ITEM}(?:[ \\t]*;[ \\t]*${COOKIE_ITEM})*)`,
  'gi',
);

// Export-strict bounded rules for patterns intentionally exempted by shared redactSecrets():
// - spaced "api key: <val>"
// - small numeric values on explicit credential keys (access_token: 12345) or env-style token=12345 (never prose token: 500 or max_token: 128000)
// - high-length session_id tokens (>= 12 chars)
const SPACED_API_KEY_RE =
  /(?<![A-Za-z0-9_-])(api[ \t]+key["']?[ \t]*[:=][ \t]*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\s'",;|<>()[\]{}]+)/gi;
const STRICT_NUMERIC_CREDENTIAL_RE =
  /(?<![A-Za-z0-9_-])((?:(?:access|auth|refresh|api|bearer|oauth|session)[-_]?token|api[-_]?key)["']?[ \t]*[:=][ \t]*|token["']?[ \t]*=[ \t]*)(\d{1,7})(?=$|[\s'",;|<>()[\]{}])/gi;
const SESSION_ID_SECRET_RE =
  /(?<![A-Za-z0-9_-])(session[-_]?id["']?[ \t]*[:=][ \t]*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\s'",;|<>()[\]{}]+)/gi;

const BINARY_EXPORT_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|ico|bmp|avif|tiff?|heic|heif|pdf|zip|gz|tgz|bz2|xz|zst|7z|rar|tar|lz4|br|wasm|bin|dat|pak|mp3|mp4|m4a|m4v|mov|avi|mkv|webm|ogg|opus|wav|flac|aac|woff2?|ttf|otf|eot|exe|dll|so|dylib|a|o|obj|dmg|pkg|deb|rpm|msi|apk|ipa|iso|img|sqlite3?|db|wal|shm|parquet|arrow|feather|npy|npz|pt|pth|safetensors|onnx|gguf|pyc|pyo|class|jar|war|doc|docx|xls|xlsx|ppt|pptx|odt|ods|odp)$/i;

function unquoteValue(raw: string): string {
  if (raw.length >= 2 && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))) {
    return raw.slice(1, -1);
  }
  return raw;
}

function redactPreservingQuotes(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) return '"[REDACTED]"';
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) return "'[REDACTED]'";
  return '[REDACTED]';
}

function isBasicCredential(encoded: string): boolean {
  if (encoded.length < 4 || encoded.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return false;
  // Plain lowercase or TitleCase English words (e.g. "Overview", "Options", "Only") are never Base64 user:pass.
  if (/^[A-Z]?[a-z]+$/.test(encoded)) return false;
  const buf = Buffer.from(encoded, 'base64');
  if (buf.toString('base64') !== encoded) return false;
  const decoded = buf.toString('utf8');
  if (!Buffer.from(decoded, 'utf8').equals(buf)) return false;
  if (/[\x00-\x1f\x7f]/.test(decoded)) return false;
  const colon = decoded.indexOf(':');
  if (colon < 0) return false;
  return (colon > 0 && colon < decoded.length - 1) || encoded.length >= 8;
}

function redactCookieValueList(rawList: string): { changed: boolean; value: string } {
  let changed = false;
  const parts = rawList.split(/([ \t]*;[ \t]*)/);
  for (let i = 0; i < parts.length; i += 2) {
    const item = parts[i]!;
    if (!item) continue;
    const eq = item.indexOf('=');
    if (eq > 0) {
      const name = item.slice(0, eq).trim();
      const val = item.slice(eq + 1);
      if (COOKIE_ATTR_NAMES.has(name.toLowerCase())) continue;
      const unquoted = unquoteValue(val).trim();
      if (!unquoted || REDACTED_MARKER_RE.test(unquoted)) continue;
      parts[i] = `${item.slice(0, eq + 1)}${redactPreservingQuotes(val)}`;
      changed = true;
    } else {
      const normalized = item.replace(/[.,]+$/, '').toLowerCase();
      if (COOKIE_ATTR_NAMES.has(normalized) || BENIGN_CREDENTIAL_VALUES.has(normalized) || REDACTED_MARKER_RE.test(item)) {
        continue;
      }
      parts[i] = '[REDACTED]';
      changed = true;
    }
  }
  return { changed, value: changed ? parts.join('') : rawList };
}

function cleanText(value: string): string {
  return redactSecrets(value)
    .replace(EXTRA_SK_SECRET_RE, '[REDACTED]')
    .replace(AUTH_HEADER_RE, (match, prefix: string, scheme: string | undefined, rawVal: string) => {
      const unquoted = unquoteValue(rawVal).trim();
      if (!unquoted || REDACTED_MARKER_RE.test(unquoted) || BENIGN_CREDENTIAL_VALUES.has(unquoted.toLowerCase())) {
        return match;
      }
      const redacted = redactPreservingQuotes(rawVal);
      return scheme ? `${prefix}${scheme} ${redacted}` : `${prefix}${redacted}`;
    })
    .replace(BEARER_TOKEN_RE, (match, prefix: string, token: string) => {
      if (REDACTED_MARKER_RE.test(token) || BENIGN_CREDENTIAL_VALUES.has(token.toLowerCase())) return match;
      if (token.length < 10 && /^[a-z]+$/.test(token)) return match;
      return `${prefix}[REDACTED]`;
    })
    // Outside Authorization headers, only redact strict canonical Base64 user:password credentials.
    .replace(BASIC_CREDENTIAL_RE, (match, prefix: string, encoded: string) =>
      isBasicCredential(encoded) ? `${prefix}[REDACTED]` : match)
    .replace(COOKIE_HEADER_RE, (match, prefix: string, rawVal: string) => {
      const quote =
        rawVal.length >= 2 && ((rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'")))
          ? rawVal[0]!
          : '';
      const inner = quote ? rawVal.slice(1, -1) : rawVal;
      const result = redactCookieValueList(inner);
      if (!result.changed) return match;
      return `${prefix}${quote}${result.value}${quote}`;
    })
    .replace(SPACED_API_KEY_RE, (match, prefix: string, rawVal: string) => {
      const unquoted = unquoteValue(rawVal).trim();
      if (!unquoted || REDACTED_MARKER_RE.test(unquoted) || BENIGN_CREDENTIAL_VALUES.has(unquoted.toLowerCase())) {
        return match;
      }
      return `${prefix}${redactPreservingQuotes(rawVal)}`;
    })
    .replace(STRICT_NUMERIC_CREDENTIAL_RE, (_, prefix: string) => `${prefix}[REDACTED]`)
    .replace(SESSION_ID_SECRET_RE, (match, prefix: string, rawVal: string) => {
      const unquoted = unquoteValue(rawVal).trim();
      if (
        unquoted.length < 12 ||
        SMALL_NUMBER_RE.test(unquoted) ||
        REDACTED_MARKER_RE.test(unquoted) ||
        BENIGN_CREDENTIAL_VALUES.has(unquoted.toLowerCase())
      ) {
        return match;
      }
      return `${prefix}${redactPreservingQuotes(rawVal)}`;
    });
}

// Only project user-facing fields. Never serialize arbitrary metadata, tool
// arguments, settings, credentials or trace files. Original uploads are opt-in.
export function clean(value: string, preserveDeliverableRefs = false): string {
  // A field containing only an internal path is private. A mention in prose
  // must still pass through the normal credential checks.
  if (/^\s*\/etc\/leaf(?:\/\S*)?\s*$/i.test(value)) return '[REDACTED]';
  if (!preserveDeliverableRefs || !hasEmbeddedDeliverablePrefix(value)) return cleanText(value);
  let pos = 0;
  let out = '';
  for (const match of value.matchAll(EMBEDDED_DELIVERABLE_RE)) {
    const target = match[1]!;
    const suffix = match[2] ?? '';
    const file = target.trim();
    if (!isRelativeDeliverablePath(file)) continue;
    const start = match.index;
    const end = start + match[0].length;
    out += cleanText(value.slice(pos, start));
    out += (match[0].startsWith('!') ? '![[' : '[[') + target + (suffix ? cleanText(suffix) : '') + ']]';
    pos = end;
  }
  return pos === 0 ? cleanText(value) : out + cleanText(value.slice(pos));
}

function detectUtf16Bom(bytes: Buffer): 'utf-16le' | 'utf-16be' | null {
  if (bytes.length < 2) return null;
  // Exclude UTF-32LE (FF FE 00 00) while matching BOM-marked UTF-16LE/BE.
  if (bytes[0] === 0xff && bytes[1] === 0xfe && !(bytes.length >= 4 && bytes[2] === 0x00 && bytes[3] === 0x00)) {
    return 'utf-16le';
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  return null;
}

function hasBinaryMagic(bytes: Buffer): boolean {
  if (bytes.length === 0) return false;
  if (sniffImageMagicMime(bytes) !== null) return true;
  if (bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d) return true; // %PDF-
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)) return true; // ZIP/OOXML
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return true; // GZIP
  if (bytes.length >= 4 && bytes[0] === 0x28 && bytes[1] === 0xb5 && bytes[2] === 0x2f && bytes[3] === 0xfd) return true; // ZSTD
  if (bytes.length >= 6 && bytes[0] === 0xfd && bytes[1] === 0x37 && bytes[2] === 0x7a && bytes[3] === 0x58 && bytes[4] === 0x5a && bytes[5] === 0x00) return true; // XZ
  if (bytes.length >= 6 && bytes[0] === 0x37 && bytes[1] === 0x7a && bytes[2] === 0xbc && bytes[3] === 0xaf && bytes[4] === 0x27 && bytes[5] === 0x1c) return true; // 7Z
  if (bytes.length >= 6 && bytes[0] === 0x52 && bytes[1] === 0x61 && bytes[2] === 0x72 && bytes[3] === 0x21 && bytes[4] === 0x1a && bytes[5] === 0x07) return true; // RAR
  if (bytes.length >= 3 && bytes[0] === 0x42 && bytes[1] === 0x5a && bytes[2] === 0x68) return true; // BZIP2
  if (bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return true; // ELF
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d) return true; // WASM
  if (bytes.length >= 16 && bytes.subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))) return true;
  if (bytes.length >= 8 && bytes.subarray(4, 8).equals(Buffer.from('ftyp'))) return true; // MP4/MOV
  return false;
}

export function redactExportPayloadBuffer(
  bytes: Buffer,
  filename?: string,
  reportText?: (text: string) => string,
): Buffer {
  if (bytes.length === 0) return bytes;
  if ((filename && BINARY_EXPORT_EXT_RE.test(filename)) || hasBinaryMagic(bytes)) return bytes;
  const utf16 = detectUtf16Bom(bytes);
  if (utf16) {
    if (bytes.length % 2 !== 0) return bytes;
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      if (bytes[i] === 0 && bytes[i + 1] === 0) return bytes;
    }
    try {
      const decoded = new TextDecoder(utf16, { fatal: true }).decode(bytes.subarray(2));
      const redacted = redactSecrets(clean(reportText ? reportText(decoded) : decoded, !!reportText));
      return redacted === decoded ? bytes : Buffer.from(redacted, 'utf8');
    } catch {
      return bytes;
    }
  }
  if (bytes.includes(0) || !isUtf8(bytes)) return bytes;
  const hasUtf8Bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const decoded = (hasUtf8Bom ? bytes.subarray(3) : bytes).toString('utf8');
  const redacted = redactSecrets(clean(reportText ? reportText(decoded) : decoded, !!reportText));
  if (redacted === decoded) return bytes;
  return Buffer.from(hasUtf8Bom ? `\ufeff${redacted}` : redacted, 'utf8');
}
