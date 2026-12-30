import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  managedReportWorkspace, isBackupReportPath, isRelativeDeliverablePath, isWindowsPathLike,
  resolveConfiguredPath, stripWindowsLongPathPrefix, validateExistingWritableMountDirSync,
  inboxUploadRefs, readFileSafelyForUpload, ISSUE_DELIVERABLES_ID_RE, isPortableAttachmentName,
  isSafeLegacyAttachmentName, parseAttachmentDownloadUrl, portableUploadKey, redactSecrets,
  resolveAttachmentUrlToLocalPath, resolveAttachmentsDir, resolveUpload, resolveUploadDir,
  SCREEN_IMAGE_SUFFIX, sniffImageMagicMime, UploadSecurityError, validateAttachmentLocalPath,
} from '../../platform/src/index.ts';
import { type TraceIndexRow } from './cas-ro.ts';
import { parseJsonObject, safeParseJson, openReadOnlyDb } from './db.ts';
import { DIRECT_WORKER_TURNS_SQL, workerReply, type WorkerReplyRow } from './gateway-rounds-ro.ts';
import { databaseReportWorkspace } from './host-deliverables.ts';
import { extractFeedText } from './record-helpers.ts';
import { parseTabSeenJson } from './watermarks.ts';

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

// OpenRouter (sk-or-v1-<hex>) and Stripe (sk_live_/sk_test_) high-entropy keys not covered by redactSecrets().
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

const EMBEDDED_DELIVERABLE_RE = /!?\[\[([^\]\n|#?]+)((?:[?#|][^\]\n]*)?)\]\]/g;
const EMBEDDED_DELIVERABLE_FIELDS = new Set(['text', 'body', 'content', 'summary', 'result', 'content_excerpt', 'title']);

function hasEmbeddedDeliverablePrefix(value: string): boolean {
  return value.includes('[[') && value.includes('deliverables');
}

// An absolute path is a reference, never a file to open. Export knows the
// source workspaces. Old v3 imports can only verify the packaged suffix.
type MatchReport = (root: string, relative: string) => boolean;

function stripExtendedSlashPrefix(slashPath: string): string {
  return slashPath
    .replace(/^\/\/[?.]\/UNC\//i, '//')
    .replace(/^\/\/[?.]\//, '');
}

/**
 * Normalizes a workspace root path for cross-platform report-relocation matching
 * across Windows drive letters (`C:\...`, `c:/...`), UNC shares (`\\server\share\...`),
 * extended-length prefixes (`\\?\C:\...`, `\\?\UNC\...`), and case-insensitive NTFS.
 */
export function normalizeWorkspaceRootKey(
  raw: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const winLike = platform === 'win32' || isWindowsPathLike(trimmed);
  const slash = stripExtendedSlashPrefix(stripWindowsLongPathPrefix(trimmed).replaceAll('\\', '/'));
  const normalized = slash === '/' ? '/' : slash.replace(/\/+$/, '');
  return winLike || platform === 'darwin' ? normalized.toLowerCase() : normalized;
}

function samePlatformPath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const cleanA = stripExtendedSlashPrefix(stripWindowsLongPathPrefix(a).replaceAll('\\', '/'));
  const cleanB = stripExtendedSlashPrefix(stripWindowsLongPathPrefix(b).replaceAll('\\', '/'));
  if (platform === 'win32' || platform === 'darwin') {
    return cleanA.toLowerCase() === cleanB.toLowerCase();
  }
  return cleanA === cleanB;
}

export function relativeReport(
  raw: string,
  matches?: MatchReport,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const file = stripExtendedSlashPrefix(stripWindowsLongPathPrefix(raw.trim()).replaceAll('\\', '/'));
  if (isRelativeDeliverablePath(file)) return file;
  if (!matches || !/^(?:[a-z]:)?\//i.test(file) || /(?:^|\/)\.\.?(?:\/|$)|[\x00-\x1f]/.test(file)) return;
  const caseInsensitive = platform === 'win32' || platform === 'darwin' || isWindowsPathLike(raw);
  const haystack = caseInsensitive ? file.toLowerCase() : file;
  const pos = haystack.lastIndexOf('/deliverables/');
  if (pos < 0) return;
  const relative = `deliverables/${file.slice(pos + '/deliverables/'.length)}`;
  const rawRoot = file.slice(0, pos);
  if (isRelativeDeliverablePath(relative) && matches(rawRoot, relative)) return relative;
}

function remapReportText(text: string, renamed: ReadonlyMap<string, string>, matches?: MatchReport): string {
  if (!hasEmbeddedDeliverablePrefix(text)) return text;
  return text.replace(EMBEDDED_DELIVERABLE_RE, (match, target: string, suffix: string) => {
    const file = relativeReport(target, matches);
    if (!file) return match;
    return (match.startsWith('!') ? '![[' : '[[') + (renamed.get(file) ?? file) + suffix + ']]';
  });
}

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
function clean(value: string, preserveDeliverableRefs = false): string {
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

const BINARY_EXPORT_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|ico|bmp|avif|tiff?|heic|heif|pdf|zip|gz|tgz|bz2|xz|zst|7z|rar|tar|lz4|br|wasm|bin|dat|pak|mp3|mp4|m4a|m4v|mov|avi|mkv|webm|ogg|opus|wav|flac|aac|woff2?|ttf|otf|eot|exe|dll|so|dylib|a|o|obj|dmg|pkg|deb|rpm|msi|apk|ipa|iso|img|sqlite3?|db|wal|shm|parquet|arrow|feather|npy|npz|pt|pth|safetensors|onnx|gguf|pyc|pyo|class|jar|war|doc|docx|xls|xlsx|ppt|pptx|odt|ods|odp)$/i;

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

function redactExportPayloadBuffer(bytes: Buffer, filename?: string, reportText?: (text: string) => string): Buffer {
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

// Capture whole segments, including unsupported names, before validation.
const textUpload = /(?:^|[\s(<])(\/api\/(?:files|images|attachments)\/[^\s)>\]]+)(?=$|[\s)>\]])/gu;
const maxAttachments = 100_000;
const maxFileBytes = 25 * 1024 * 1024;

export interface ExportOptions {
  env?: NodeJS.ProcessEnv;
  includeAttachments?: boolean;
  historicalWorkFileRoots?: readonly string[];
  uploadsDir?: string;
  attachmentsDir?: string;
  tracesDir?: string;
  onIncomplete?: () => void;
  /** Include imported Claude Code / Codex history. Omitted by default. */
  includeCliHistory?: boolean;
}

interface UploadRef {
  url: string;
  lookupUrl?: string;
  source?: string;
  legacyDiskName?: string;
  name?: string;
  sha256?: string;
}

function disambiguateCaseCollidingUploadUrl(url: string, claimedLower: Set<string>): string {
  const original = portableUploadKey(url);
  const lower = original
    ? portableCollisionKey(`${original.kind}/${original.id}`)
    : portableCollisionKey(url);
  if (!claimedLower.has(lower)) {
    claimedLower.add(lower);
    return url;
  }
  const parsed = portableUploadKey(url);
  if (!parsed || parsed.kind === 'images') {
    claimedLower.add(lower);
    return url;
  }
  const ext = parsed.kind === 'attachments' ? path.posix.extname(parsed.id) : '';
  const stem = ext ? parsed.id.slice(0, -ext.length) : parsed.id;
  const maxIdLen = parsed.kind === 'files' ? 128 : 200;
  for (let n = 1; ; n++) {
    const suffix = `-${n}${ext}`;
    const trimmedStem =
      stem.length + suffix.length <= maxIdLen ? stem : stem.slice(0, Math.max(1, maxIdLen - suffix.length));
    const key = portableUploadKey(`/api/${parsed.kind}/${encodeURIComponent(trimmedStem + suffix)}`);
    if (!key) throw new Error('Invalid workspace backup upload URL');
    const candLower = portableCollisionKey(`${key.kind}/${key.id}`);
    if (claimedLower.has(candLower)) continue;
    claimedLower.add(candLower);
    return key.url;
  }
}

function rewriteRowUploadUrls(row: Record<string, unknown>, renamedUploads: ReadonlyMap<string, string>): void {
  if (!renamedUploads.size) return;
  for (const key of ['text', 'summary', 'content', 'body', 'result']) {
    const field = row[key];
    if (typeof field !== 'string' || !field.includes('/api/')) continue;
    let pos = 0;
    let rewritten = '';
    for (const match of field.matchAll(textUpload)) {
      const rawUrl = match[1]!;
      const canonical = portableUploadKey(rawUrl)?.url ?? rawUrl;
      const mapped = renamedUploads.get(canonical) ?? renamedUploads.get(rawUrl);
      if (mapped && mapped !== rawUrl) {
        const end = match.index + match[0].length;
        rewritten += field.slice(pos, end - rawUrl.length) + mapped;
        pos = end;
      }
    }
    if (pos) row[key] = rewritten + field.slice(pos);
  }
}

const PORTABLE_BACKUP_IMAGE_EXT_RE = /^\.(?:png|jpe?g|gif|webp|bmp|avif)$/i;

// Use the same portable file key for a live IM download and a legacy localPath.
function imFileRef(id: string, sha256?: string, name?: string, legacyNonPortable = false): UploadRef {
  return {
    url: '/api/files/im-' + createHash('sha256').update(id + '\0' + (sha256 ?? '')).digest('hex'),
    ...(legacyNonPortable
      ? { legacyDiskName: id }
      : { source: '/api/attachments/' + encodeURIComponent(id) }),
    ...(name ? { name: path.win32.basename(name).slice(0, 255) } : {}),
    sha256,
  };
}

function uploadRef(url: string, name?: string): UploadRef | null {
  const download = parseAttachmentDownloadUrl(url);
  if (!download) return { url };
  return clean(download.id) === download.id ? imFileRef(download.id, download.sha256, name) : null;
}

const IMAGE_UPLOAD_LOCAL_EXT_RE = /^([a-f0-9]{64})\.(?:png|jpe?g|gif|webp|bmp|avif|bin)$/i;
const FILE_UPLOAD_LOCAL_EXT_RE = /^([\w-]{1,128})\.[a-z0-9]{1,12}$/i;

function managedUploadRefFromLocalPath(
  local: string,
  entry: Record<string, unknown>,
  uploads: string,
  realUploads: string | null,
): UploadRef | null {
  const base = path.basename(local);
  // The stored path may use a symlinked parent even after the configured
  // root was canonicalized. Keep the leaf lexical for the guarded read.
  const parent = path.dirname(local);
  if (local.split(/[\\/]/).includes('..') || !samePlatformPath(path.join(parent, base), local)) return null;
  const realParent = realUploads ? resolveRealDirectoryOrNull(parent) : null;
  const matchesManagedPath = (subdir: 'images' | 'files'): boolean =>
    Boolean(uploads && samePlatformPath(local, path.join(uploads, subdir, base))) ||
    Boolean(realUploads && samePlatformPath(local, path.join(realUploads, subdir, base))) ||
    Boolean(realUploads && realParent && samePlatformPath(realParent, path.join(realUploads, subdir)));
  if (matchesManagedPath('images')) {
    let stem: string | null = null;
    if (base.toLowerCase().endsWith(SCREEN_IMAGE_SUFFIX)) {
      stem = base.slice(0, -SCREEN_IMAGE_SUFFIX.length);
    } else {
      const m = IMAGE_UPLOAD_LOCAL_EXT_RE.exec(base);
      if (m) stem = m[1]!;
    }
    if (!stem) return null;
    const key = portableUploadKey('/api/images/' + stem);
    if (!key || clean(key.id) !== key.id) return null;
    return { url: key.url };
  }

  if (matchesManagedPath('files')) {
    const m = FILE_UPLOAD_LOCAL_EXT_RE.exec(base);
    if (!m) return null;
    const key = portableUploadKey('/api/files/' + m[1]!);
    if (!key || clean(key.id) !== key.id) return null;
    const rawName =
      typeof entry.name === 'string' && entry.name.trim()
        ? entry.name.trim()
        : typeof entry.fileName === 'string' && entry.fileName.trim()
          ? entry.fileName.trim()
          : undefined;
    const sha256 = typeof entry.sha256 === 'string' ? entry.sha256 : undefined;
    return {
      url: key.url,
      ...(rawName ? { name: path.win32.basename(rawName).slice(0, 255) } : {}),
      ...(sha256 ? { sha256 } : {}),
    };
  }

  return null;
}

function* referencedUploads(
  row: Record<string, unknown>,
  payload: unknown,
  legacy: string,
  realLegacy: string | null,
  uploads: string,
  realUploads: string | null,
): Generator<UploadRef | null> {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const message = payload as Record<string, unknown>;
    for (const entries of Object.values(inboxUploadRefs(message))) {
      for (const { url, name } of entries) yield uploadRef(url, name);
    }
    const nestedMeta =
      message.inboxPayloadMeta && typeof message.inboxPayloadMeta === 'object' && !Array.isArray(message.inboxPayloadMeta)
        ? (message.inboxPayloadMeta as Record<string, unknown>)
        : null;
    if (nestedMeta) {
      for (const entries of Object.values(inboxUploadRefs(nestedMeta))) {
        for (const { url, name } of entries) yield uploadRef(url, name);
      }
    }
    // Older Feishu messages and API turn message attachments can supply only a
    // localPath. Project only direct children of the configured uploads/legacy
    // stores by validated basename, never opening an arbitrary supplied path.
    const seenLocalPaths = new Set<string>();
    const visitLocalAttachments = function* (entries: unknown, skipSeen: boolean): Generator<UploadRef | null> {
      if (!Array.isArray(entries)) return;
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const rec = entry as Record<string, unknown>;
        const local = rec.localPath;
        if (typeof local !== 'string' || !local || portableUploadKey(rec.url) || parseAttachmentDownloadUrl(rec.url)) continue;
        if (skipSeen && seenLocalPaths.has(local)) continue;
        seenLocalPaths.add(local);
        const managedRef = managedUploadRefFromLocalPath(local, rec, uploads, realUploads);
        if (managedRef) {
          if (typeof row.text === 'string') row.text = row.text.replaceAll('] (' + local + ')', '](' + managedRef.url + ')');
          yield managedRef;
          continue;
        }
        const id = path.basename(local);
        const parentDir = path.dirname(local);
        const realParentDir =
          realLegacy && !local.split(/[\\/]/).includes('..') && samePlatformPath(path.join(parentDir, id), local)
            ? resolveRealDirectoryOrNull(parentDir)
            : null;
        const matchesLegacyRoot =
          Boolean(legacy && samePlatformPath(local, path.join(legacy, id))) ||
          Boolean(realLegacy && samePlatformPath(local, path.join(realLegacy, id))) ||
          Boolean(realLegacy && realParentDir && samePlatformPath(realParentDir, realLegacy));
        const portable = isPortableAttachmentName(id);
        if (!matchesLegacyRoot || (!portable && !isSafeLegacyAttachmentName(id)) || clean(id) !== id) {
          yield null;
          continue;
        }
        const sha256 = typeof rec.sha256 === 'string' ? rec.sha256 : undefined;
        const displayName = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : undefined;
        if (rec.kind === 'image' || rec.type === 'image') {
          if (portable) {
            const source = '/api/attachments/' + encodeURIComponent(id);
            if (typeof row.text === 'string') row.text = row.text.replaceAll('] (' + local + ')', '](' + source + ')');
            yield { url: source, ...(displayName ? { name: path.win32.basename(displayName).slice(0, 255) } : {}), sha256 };
          } else {
            const rawExt = path.extname(id).toLowerCase();
            if (!PORTABLE_BACKUP_IMAGE_EXT_RE.test(rawExt)) {
              yield null;
              continue;
            }
            const normExt = rawExt === '.jpeg' ? '.jpg' : rawExt;
            const portableId = 'im-' + createHash('sha256').update(id + '\0' + (sha256 ?? '')).digest('hex').slice(0, 32) + normExt;
            const portableUrl = '/api/attachments/' + portableId;
            if (typeof row.text === 'string') row.text = row.text.replaceAll('] (' + local + ')', '](' + portableUrl + ')');
            yield {
              url: portableUrl,
              legacyDiskName: id,
              ...(displayName ? { name: path.win32.basename(displayName).slice(0, 255) } : {}),
              sha256,
            };
          }
        } else {
          const ref = imFileRef(id, sha256, displayName, !portable);
          if (typeof row.text === 'string') row.text = row.text.replaceAll('] (' + local + ')', '](' + ref.url + ')');
          yield ref;
        }
      }
    };
    yield* visitLocalAttachments(message.attachments, false);
    if (nestedMeta) yield* visitLocalAttachments(nestedMeta.attachments, true);
  }
  // A message may have only Markdown. Rewrite links even in those rows.
  for (const key of ['text', 'summary', 'content', 'body', 'result']) {
    const field = row[key];
    if (typeof field !== 'string') continue;
    let pos = 0, rewritten = '';
    for (const match of field.matchAll(textUpload)) {
      const url = match[1]!;
      const ref = uploadRef(url);
      if (ref?.source) {
        const end = match.index + match[0].length;
        rewritten += field.slice(pos, end - url.length) + ref.url;
        pos = end;
      }
      yield ref;
    }
    if (pos) row[key] = rewritten + field.slice(pos);
  }
}

function resolveRealDirectoryOrNull(dirPath: string): string | null {
  if (!dirPath) return null;
  try {
    const real = fs.realpathSync(dirPath);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function readAttachment(ref: UploadRef, uploads: string, legacy: string) {
  try {
    const lookupUrl = ref.lookupUrl ?? ref.url;
    const legacyImage = lookupUrl.startsWith('/api/attachments/');
    const source = ref.source ?? (legacyImage ? lookupUrl : null);
    const configuredRoot = ref.legacyDiskName || source ? legacy : uploads;
    const realRoot = resolveRealDirectoryOrNull(configuredRoot);
    if (!realRoot) return { omitted: 'unavailable' };
    let file: string | null | undefined;
    let uploadName: string | undefined;
    if (ref.legacyDiskName) {
      if (isSafeLegacyAttachmentName(ref.legacyDiskName)) {
        const candidate = path.resolve(realRoot, ref.legacyDiskName);
        if (samePlatformPath(path.dirname(candidate), realRoot)) {
          file = validateAttachmentLocalPath(candidate, [realRoot]);
        }
      }
    } else if (source) {
      file = resolveAttachmentUrlToLocalPath(source, realRoot);
    } else {
      const upload = resolveUpload(lookupUrl, realRoot);
      file = upload?.localPath;
      uploadName = upload?.name;
    }
    if (!file) return { omitted: 'unavailable' };
    const { buffer } = readFileSafelyForUpload(file, {
      allowRoots: [realRoot], maxBytes: maxFileBytes,
    });
    if ((legacyImage || lookupUrl.startsWith('/api/images/')) && !sniffImageMagicMime(buffer)) return { omitted: 'unsupported' };
    return { name: clean(ref.name || uploadName || path.basename(file)), buffer };
  } catch (err) {
    if (err instanceof UploadSecurityError && err.code === 'FILE_TOO_LARGE') {
      return { omitted: 'file_limit' };
    }
    return { omitted: 'unavailable' };
  }
}

// Keep the order used by the spend writer: replay compares serialized usage.
const usageFields = new Set([
  'model', 'issueId', 'billingMode', 'subscriptionEstimatedCents', 'pricingUnknown',
  'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'inputTokensIncludesCache',
]);

function spendMeta(raw: string): string {
  const meta: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parseJsonObject(raw))) {
    if (!usageFields.has(key)) continue;
    if (typeof value === 'string') meta[key] = clean(value);
    else if (typeof value === 'boolean' || typeof value === 'number' || value === null) meta[key] = value;
  }
  return JSON.stringify(meta);
}

function portableSchedule(schedule: Record<string, unknown>) {
  const raw = typeof schedule.raw === 'string' ? clean(schedule.raw) : undefined;
  if (schedule.kind === 'periodic' && Number.isSafeInteger(schedule.everyMs)) {
    return { kind: schedule.kind, everyMs: schedule.everyMs, raw };
  }
  if (schedule.kind !== 'conditional') return;
  const condition = schedule.condition as Record<string, unknown> | undefined;
  if (!Array.isArray(condition?.clauses)) return;
  const clauses = condition.clauses.map(clause => {
    if (clause?.kind === 'agent_idle' && typeof clause.actorId === 'string') {
      return { kind: clause.kind, actorId: clean(clause.actorId) };
    }
    if ((clause?.kind === 'load1' || clause?.kind === 'load5') && typeof clause.op === 'string'
      && typeof clause.threshold === 'number') {
      return { kind: clause.kind, op: clean(clause.op), threshold: clause.threshold };
    }
  });
  const { holdMs, timeoutMs, timeoutAt } = condition;
  if (!Number.isFinite(holdMs) || (timeoutMs != null && !Number.isFinite(timeoutMs)) ||
      (timeoutAt != null && !Number.isFinite(timeoutAt))) return;
  return { kind: schedule.kind, raw, condition: { clauses, holdMs, timeoutMs, timeoutAt } };
}

const queries = (withUploads: boolean, includeCliHistory = false) => ({
  // Actor names are display labels except for commands, where the label can
  // contain an arbitrary shell command. Never serialize the execution context.
  ...(withUploads ? {
    actors: `SELECT id,kind,name,
      parent_id,project_id,issue_id,model,updated_at FROM actors WHERE kind!='root' ORDER BY rowid`,
    deletedRequestMax: `SELECT j.key AS issue_id, j.value AS num
      FROM kernel_meta m, json_each(CASE WHEN json_valid(m.val) THEN m.val ELSE '{}' END) j
      WHERE m.key='deleted_request_max' AND j.type='integer' AND j.value > 0`,
    apiSpend: `SELECT accounting_id,actor_id,cost_microcents,cost_cents,remainder,created_at,meta
      FROM api_spend ORDER BY rowid`,
    providerSpendAccounting: `SELECT accounting_id,actor_id,turn_id,lease_epoch,kind,cost_cents,input_tokens,output_tokens,created_at
      FROM provider_spend_accounting ORDER BY rowid`,
    actorSpendTombstones: 'SELECT actor_id,project_id,spent_cents,deleted_at FROM actor_spend_tombstones ORDER BY rowid',
  } : {}),
  issues: `SELECT id,num,title,body,status,priority,assignee_id,parent_id,
    created_by,created_at,updated_at,owner_exposed_at,owner_signal,notify_at,defer_until,meta
    FROM issues ORDER BY num`,
  ownerRequests: `SELECT inbox_seq,issue_id,request_num,sender_id,summary,created_at,
    resolved_at,resolved_reason,resolved_by,resolved_source_seq FROM owner_requests ORDER BY inbox_seq`,
  ownerIssueState: `SELECT issue_id,last_read_seq,last_read_at,manual_unread,starred,updated_at${withUploads ? ',tab_seen_json' : ''}
    FROM owner_issue_state ORDER BY issue_id`,
  closeEvents: `SELECT id,issue_id,status,summary,closed_by,inbox_seq,created_at
    FROM issue_close_events ORDER BY id`,
  dependencies: 'SELECT issue_id,blocked_by_id,created_at FROM issue_deps',
  inbox: `SELECT seq,target_actor_id,sender_id,kind,ref_id,created_at,deliver_at,drained_at,payload${withUploads ? ',delivered_at,console_seen_at' : ''}
    FROM inbox ORDER BY seq`,
  messages: `SELECT id,actor_id,turn_id,role,kind,summary,created_at,
    CASE WHEN json_type(meta,'$.issue')='text' THEN meta ->> '$.issue' END AS issue,
    CASE WHEN json_type(meta,'$.about')='text' THEN meta ->> '$.about' END AS about,
    CASE WHEN json_type(meta,'$.topic')='text' THEN meta ->> '$.topic' END AS topic,
    CASE WHEN json_type(meta,'$.topicSource')='text' THEN meta ->> '$.topicSource' END AS topicSource,
    CASE WHEN json_type(meta,'$.scope')='text' THEN meta ->> '$.scope' END AS scope,
    CASE WHEN meta ->> '$.kind'='report' THEN 'user' WHEN json_type(meta,'$.to')='text' THEN meta ->> '$.to' END AS "to",
    CASE WHEN json_type(meta,'$.replyTo')='text' THEN meta ->> '$.replyTo' END AS replyTo,
    CASE WHEN json_type(meta,'$.turnId')='text' THEN meta ->> '$.turnId' END AS turnId,
    CASE WHEN json_type(meta,'$.senderId')='text' THEN meta ->> '$.senderId' END AS senderId,
    CASE WHEN json_type(meta,'$.inboxKind')='text' THEN meta ->> '$.inboxKind' END AS inboxKind,
    json_type(meta,'$.systemPin')='true' AS pinned,
    CASE WHEN json_type(meta,'$.systemPin')='false' THEN 1 END AS unpinned,
    CASE WHEN json_type(meta,'$.pinnedBy')='text' THEN meta ->> '$.pinnedBy' END AS pinnedBy,
    CASE WHEN json_type(meta,'$.pinnedAt')='integer' THEN meta ->> '$.pinnedAt' END AS pinnedAt,
    CASE WHEN json_type(meta,'$.unpinnedBy')='text' THEN meta ->> '$.unpinnedBy' END AS unpinnedBy,
    CASE WHEN json_type(meta,'$.unpinnedAt')='integer' THEN meta ->> '$.unpinnedAt' END AS unpinnedAt,
    CASE WHEN json_type(meta,'$.unpinReason')='text' THEN meta ->> '$.unpinReason' END AS unpinReason,
    CASE WHEN json_type(meta,'$.validAt')='integer' THEN meta ->> '$.validAt' END AS validAt,
    CASE WHEN json_type(meta,'$.invalidAt')='integer' THEN meta ->> '$.invalidAt' END AS invalidAt,
    CASE WHEN json_type(meta,'$.supersededBy')='text' THEN meta ->> '$.supersededBy' END AS supersededBy,
    CASE WHEN json_type(meta,'$.supersededAt')='integer' THEN meta ->> '$.supersededAt' END AS supersededAt,
    CASE WHEN json_type(meta,'$.sources')='array' THEN meta -> '$.sources' END AS sources_json,
    CASE WHEN json_type(meta,'$.inboxSeq')='integer' THEN meta ->> '$.inboxSeq' END AS inboxSeq,
    CASE WHEN json_type(meta,'$.content')='text' THEN meta ->> '$.content' END AS content
    ${withUploads ? `,trace_id,
      CASE WHEN role='assistant' AND kind IN ('assistant','delegate') AND turn_id IS NOT NULL
        AND actor_id IN (SELECT id FROM actors WHERE kind='worker') THEN meta END AS worker_meta,
      json_object('images',meta -> '$.images','files',meta -> '$.files',
      'attachments',meta -> '$.attachments',
      'inboxPayloadMeta', CASE WHEN json_type(meta,'$.inboxPayloadMeta')='object'
        THEN json_object('images',meta -> '$.inboxPayloadMeta.images',
          'files',meta -> '$.inboxPayloadMeta.files',
          'attachments',meta -> '$.inboxPayloadMeta.attachments') END) AS upload_meta` : ''}
    FROM (SELECT rowid,id,actor_id,turn_id,role,kind,summary,created_at,trace_id,
      CASE WHEN json_valid(meta) THEN meta ELSE '{}' END AS meta FROM messages_meta
      WHERE ${includeCliHistory ? '1=1' : "kind != 'cli_history'"}) ORDER BY rowid`,
  deliverables: `SELECT source_kind,source_id,file_n,file_path,file_name,file_format,file_role,
    message_id,from_actor,at,from_feed,title,human_exposed_at,removed_from_source,
    content_mtime,content_hash,content_excerpt FROM deliverables ORDER BY rowid`,
});

// Walk only persistent coordinator directories. The index also contains old revisions,
// entity links and unrelated absolute paths. Never use it as a list of files to open.
function* reports(workDir: string, directories: Set<string>, relative = 'deliverables'): Generator<string | null> {
  const dir = path.join(workDir, relative);
  let entries: fs.Dirent[];
  try {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory() || !samePlatformPath(fs.realpathSync(dir), dir)) { yield null; return; }
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch { yield null; return; }
  const issueFolder = ISSUE_DELIVERABLES_ID_RE.test(relative.split('/')[1] ?? '');
  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      if (issueFolder) yield null;
      continue;
    }
    const file = relative + '/' + entry.name;
    if (entry.isSymbolicLink()) { yield null; continue; }
    if (entry.isDirectory()) {
      // Non-issue directories can survive reset even when they contain no reports.
      directories.add(file);
      yield* reports(workDir, directories, file);
    } else if (issueFolder || isBackupReportPath(file)) yield file;
    else if (/\.(html?|md|markdown)$/i.test(file)) yield null;
  }
}

function isValidBackupRenameCandidate(candidate: string, requireReportExt: boolean): boolean {
  if (Buffer.byteLength(path.posix.basename(candidate)) > 255) return false;
  if (requireReportExt) return isBackupReportPath(candidate);
  return (
    isRelativeDeliverablePath(candidate) &&
    !/[\\:*?"<>|\x00-\x1f\x7f]/.test(candidate) &&
    candidate
      .split('/')
      .every(
        (s) =>
          !s.startsWith('.') &&
          !/[. ]$/.test(s) &&
          !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s),
      )
  );
}

// A restore merges every report into one tree. Keep directories intact (reset
// may leave them behind), canonicalize case-colliding directory segments, and
// disambiguate case-colliding or directory-colliding files portably across OSes.
// Reserve all first-claimant names before assigning `-1`, `-2`, ... suffixes.
function portableCollisionKey(value: string): string {
  return value.normalize('NFC').toLowerCase();
}

export function backupReportRenames(paths: Iterable<string>, directories?: ReadonlySet<string>): Map<string, string> {
  const files = new Set(paths);
  const sorted = [...files].sort();
  const dirCanonicalByLower = new Map<string, string>();
  const registerDirChain = (dirPath: string) => {
    const parts = dirPath.split('/');
    let cur = '';
    for (const seg of parts) {
      cur = cur ? `${cur}/${seg}` : seg;
      const lower = portableCollisionKey(cur);
      if (!dirCanonicalByLower.has(lower)) {
        dirCanonicalByLower.set(lower, cur);
      }
    }
  };
  if (directories) {
    for (const d of [...directories].sort()) registerDirChain(d);
  }
  for (const file of sorted) {
    const slashIdx = file.lastIndexOf('/');
    if (slashIdx > 0) registerDirChain(file.slice(0, slashIdx));
  }

  const canonicalizeDirPrefix = (filePath: string): string => {
    const parts = filePath.split('/');
    if (parts.length <= 1) return filePath;
    let curLower = '';
    const outParts: string[] = [];
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!;
      curLower = curLower
        ? `${curLower}/${portableCollisionKey(seg)}`
        : portableCollisionKey(seg);
      const canon = dirCanonicalByLower.get(curLower);
      outParts.push(canon ? canon.slice(canon.lastIndexOf('/') + 1) : seg);
    }
    outParts.push(parts[parts.length - 1]!);
    return outParts.join('/');
  };

  const isDirectory = (candidate: string) => dirCanonicalByLower.has(portableCollisionKey(candidate));
  const claimedLower = new Set<string>();
  const needsSuffixRename: string[] = [];
  const renamed = new Map<string, string>();

  for (const file of sorted) {
    const canonFile = canonicalizeDirPrefix(file);
    const lower = portableCollisionKey(canonFile);
    if (!isDirectory(canonFile) && !claimedLower.has(lower)) {
      claimedLower.add(lower);
      if (canonFile !== file) {
        renamed.set(file, canonFile);
      }
    } else {
      needsSuffixRename.push(file);
    }
  }

  for (const file of needsSuffixRename) {
    const canonFile = canonicalizeDirPrefix(file);
    const requireReportExt = isBackupReportPath(file);
    const ext = path.posix.extname(canonFile);
    const stem = ext ? canonFile.slice(0, -ext.length) : canonFile;
    for (let n = 1; ; n++) {
      let candidate = stem + '-' + n + ext;
      // A valid source component can already fill the filesystem name limit.
      if (!isValidBackupRenameCandidate(candidate, requireReportExt)) {
        const digest = createHash('sha256').update(file).digest('hex').slice(0, 16);
        const fallbackExt =
          requireReportExt || (/^\.[A-Za-z0-9_-]+$/.test(ext) && Buffer.byteLength(ext) <= 64) ? ext : '';
        candidate = path.posix.join(path.posix.dirname(canonFile), digest + '-' + n + fallbackExt);
        if (!isValidBackupRenameCandidate(candidate, requireReportExt)) {
          throw new Error('Invalid workspace backup report name');
        }
      }
      const candLower = portableCollisionKey(candidate);
      if (claimedLower.has(candLower) || isDirectory(candidate)) continue;
      claimedLower.add(candLower);
      renamed.set(file, candidate);
      break;
    }
  }
  return renamed;
}

export function remapBackupReportPaths(
  key: string, row: Record<string, unknown>, renamed: ReadonlyMap<string, string>, matches?: MatchReport,
) {
  if (!renamed.size && !matches) return;
  if (key === 'reportFiles' && typeof row.path === 'string') {
    row.path = renamed.get(row.path) ?? renamed.get(row.path.replaceAll('\\', '/')) ?? row.path;
    return;
  }
  if (key === 'deliverables' && typeof row.file_path === 'string') {
    const relative = relativeReport(row.file_path, matches);
    const file = relative && (renamed.get(relative) ?? relative);
    if (file && file !== row.file_path) {
      row.file_path = file;
      row.file_name = path.posix.basename(file);
    }
  }
  for (const field of EMBEDDED_DELIVERABLE_FIELDS) {
    const text = row[field];
    if (typeof text === 'string') row[field] = remapReportText(text, renamed, matches);
  }
}

const EXPORT_SPOOL_MEMORY_LIMIT_BYTES = 512 * 1024;

function writeAllSync(fd: number, buf: Buffer): void {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = fs.writeSync(fd, buf, offset, buf.byteLength - offset);
    if (written <= 0) throw new Error('Workspace export spool write made no progress');
    offset += written;
  }
}

// Spools raw SQLite table batches inside a strictly synchronous BEGIN...COMMIT
// transaction so WAL aReadMark is released immediately before async redaction,
// trace hydration, upload rewriting, and chunk streaming, while preserving
// point-in-time consistency and bounded memory.
class ExportTableSpool {
  private readonly maxMemoryBytes: number;
  private memChunks: Buffer[] = [];
  private memBytes = 0;
  private tempDir: string | null = null;
  private tempPath: string | null = null;
  private writeFd: number | null = null;

  constructor(maxMemoryBytes = EXPORT_SPOOL_MEMORY_LIMIT_BYTES) {
    this.maxMemoryBytes = maxMemoryBytes;
  }

  write(text: string): void {
    if (!text) return;
    const buf = Buffer.from(text, 'utf8');
    if (this.writeFd === null && this.memBytes + buf.length <= this.maxMemoryBytes) {
      this.memChunks.push(buf);
      this.memBytes += buf.length;
      return;
    }
    writeAllSync(this.writeFd ?? this.spillToDisk(), buf);
  }

  private spillToDisk(): number {
    this.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-export-spool-'));
    fs.chmodSync(this.tempDir, 0o700);
    const file = path.join(this.tempDir, 'tables.json');
    const fd = fs.openSync(file, 'wx', 0o600);
    this.tempPath = file;
    this.writeFd = fd;
    for (const chunk of this.memChunks) {
      writeAllSync(fd, chunk);
    }
    this.memChunks = [];
    this.memBytes = 0;
    return fd;
  }

  finishWriting(): void {
    if (this.writeFd !== null) {
      fs.closeSync(this.writeFd);
      this.writeFd = null;
    }
  }

  async *readBatches(chunkBytes: number): AsyncGenerator<[string, Record<string, unknown>[]]> {
    this.finishWriting();
    if (this.tempPath !== null) {
      const fd = fs.openSync(this.tempPath, 'r');
      try {
        const scratch = Buffer.allocUnsafe(chunkBytes);
        let carry: Buffer[] = [];
        for (;;) {
          const n = fs.readSync(fd, scratch, 0, chunkBytes, null);
          if (n <= 0) break;
          const view = scratch.subarray(0, n);
          let start = 0;
          while (start < n) {
            const nl = view.indexOf(0x0a, start);
            if (nl === -1) {
              carry.push(Buffer.from(view.subarray(start, n)));
              break;
            }
            const slice = view.subarray(start, nl);
            const lineBuf = carry.length > 0 ? Buffer.concat([...carry, slice]) : slice;
            carry = [];
            if (lineBuf.length > 0) {
              yield JSON.parse(lineBuf.toString('utf8')) as [string, Record<string, unknown>[]];
              await setImmediate();
            }
            start = nl + 1;
          }
        }
        if (carry.length > 0) {
          const lineBuf = Buffer.concat(carry);
          if (lineBuf.length > 0) {
            yield JSON.parse(lineBuf.toString('utf8')) as [string, Record<string, unknown>[]];
            await setImmediate();
          }
        }
      } finally {
        fs.closeSync(fd);
      }
      return;
    }
    const chunks = this.memChunks;
    this.memChunks = [];
    this.memBytes = 0;
    for (const chunk of chunks) {
      if (chunk.length === 0) continue;
      yield JSON.parse(chunk.toString('utf8')) as [string, Record<string, unknown>[]];
      await setImmediate();
    }
  }

  cleanup(): void {
    if (this.writeFd !== null) {
      try { fs.closeSync(this.writeFd); } catch { /* ignore */ }
      this.writeFd = null;
    }
    if (this.tempDir !== null) {
      try {
        // After EMFILE, even a recursive removal of an empty directory can need a spare fd.
        if (this.tempPath === null) fs.rmdirSync(this.tempDir);
        else fs.rmSync(this.tempDir, { recursive: true, force: true });
      } catch { /* ignore */ }
      this.tempDir = null;
      this.tempPath = null;
    }
    this.memChunks = [];
    this.memBytes = 0;
  }
}

interface BackupReportScope {
  readonly issueIds: ReadonlySet<string>;
  readonly nonIssuePaths: ReadonlySet<string>;
  readonly nonIssueDirs: ReadonlySet<string>;
}

function registerDeliverableRefIntoScope(
  rawPath: string,
  issueIds: Set<string>,
  nonIssuePaths: Set<string>,
  nonIssueDirs: Set<string>,
  matches: MatchReport,
): void {
  const normalized = relativeReport(rawPath, matches);
  if (!normalized) return;
  const parts = normalized.split('/');
  const firstSeg = parts[1] ?? '';
  if (ISSUE_DELIVERABLES_ID_RE.test(firstSeg)) {
    issueIds.add(firstSeg);
    return;
  }
  nonIssuePaths.add(normalized);
  let cur = 'deliverables';
  for (let i = 1; i < parts.length - 1; i++) {
    cur += '/' + parts[i]!;
    nonIssueDirs.add(cur);
  }
}

function extractEmbeddedRefsIntoScope(
  text: unknown,
  issueIds: Set<string>,
  nonIssuePaths: Set<string>,
  nonIssueDirs: Set<string>,
  matches: MatchReport,
): void {
  if (typeof text !== 'string' || !hasEmbeddedDeliverablePrefix(text)) return;
  for (const match of text.matchAll(EMBEDDED_DELIVERABLE_RE)) {
    registerDeliverableRefIntoScope(match[1]!, issueIds, nonIssuePaths, nonIssueDirs, matches);
  }
}

function queryBackupReportScope(db: ReturnType<typeof openReadOnlyDb>, matches: MatchReport): BackupReportScope {
  const issueIds = new Set<string>();
  const nonIssuePaths = new Set<string>();
  const nonIssueDirs = new Set<string>();
  for (const row of db.prepare('SELECT id FROM issues').all() as Array<{ id?: unknown }>) {
    if (typeof row.id === 'string' && ISSUE_DELIVERABLES_ID_RE.test(row.id)) {
      issueIds.add(row.id);
    }
  }
  for (const row of db
    .prepare('SELECT DISTINCT issue_id FROM actors WHERE issue_id IS NOT NULL')
    .all() as Array<{ issue_id?: unknown }>) {
    if (typeof row.issue_id === 'string' && ISSUE_DELIVERABLES_ID_RE.test(row.issue_id)) {
      issueIds.add(row.issue_id);
    }
  }
  for (const row of db.prepare('SELECT source_kind, source_id, file_path FROM deliverables').all() as Array<{
    source_kind?: unknown;
    source_id?: unknown;
    file_path?: unknown;
  }>) {
    if (row.source_kind === 'issue' && typeof row.source_id === 'string' && ISSUE_DELIVERABLES_ID_RE.test(row.source_id)) {
      issueIds.add(row.source_id);
    }
    if (typeof row.file_path === 'string') {
      registerDeliverableRefIntoScope(row.file_path, issueIds, nonIssuePaths, nonIssueDirs, matches);
    }
  }
  for (const row of db
    .prepare("SELECT body, meta FROM issues WHERE instr(body, 'deliverables') > 0 OR instr(meta, 'deliverables') > 0")
    .all() as Array<{ body?: unknown; meta?: unknown }>) {
    extractEmbeddedRefsIntoScope(row.body, issueIds, nonIssuePaths, nonIssueDirs, matches);
    extractEmbeddedRefsIntoScope(row.meta, issueIds, nonIssuePaths, nonIssueDirs, matches);
  }
  for (const row of db
    .prepare("SELECT payload FROM inbox WHERE instr(payload, 'deliverables') > 0")
    .all() as Array<{ payload?: unknown }>) {
    extractEmbeddedRefsIntoScope(row.payload, issueIds, nonIssuePaths, nonIssueDirs, matches);
  }
  for (const row of db
    .prepare("SELECT summary, meta FROM messages_meta WHERE instr(summary, 'deliverables') > 0 OR instr(meta, 'deliverables') > 0")
    .all() as Array<{ summary?: unknown; meta?: unknown }>) {
    extractEmbeddedRefsIntoScope(row.summary, issueIds, nonIssuePaths, nonIssueDirs, matches);
    extractEmbeddedRefsIntoScope(row.meta, issueIds, nonIssuePaths, nonIssueDirs, matches);
  }
  const hasCloseEvents = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='issue_close_events'").get(),
  );
  if (hasCloseEvents) {
    for (const row of db
      .prepare("SELECT summary FROM issue_close_events WHERE instr(summary, 'deliverables') > 0")
      .all() as Array<{ summary?: unknown }>) {
      extractEmbeddedRefsIntoScope(row.summary, issueIds, nonIssuePaths, nonIssueDirs, matches);
    }
  }
  return { issueIds, nonIssuePaths, nonIssueDirs };
}

function scopeHasNewEntries(prev: BackupReportScope, next: BackupReportScope): boolean {
  for (const id of next.issueIds) if (!prev.issueIds.has(id)) return true;
  for (const file of next.nonIssuePaths) if (!prev.nonIssuePaths.has(file)) return true;
  return false;
}

function* scopedReports(
  workDir: string,
  directories: Set<string>,
  scope: BackupReportScope,
): Generator<string | null> {
  const baseDir = path.join(workDir, 'deliverables');
  try {
    const stat = fs.lstatSync(baseDir, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory() || !samePlatformPath(fs.realpathSync(baseDir), baseDir)) {
      yield null;
      return;
    }
  } catch {
    yield null;
    return;
  }

  for (const issueId of scope.issueIds) {
    const issueRel = `deliverables/${issueId}`;
    const issueDir = path.join(workDir, issueRel);
    const st = fs.lstatSync(issueDir, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      yield null;
      continue;
    }
    directories.add(issueRel);
    yield* reports(workDir, directories, issueRel);
  }

  if (scope.nonIssuePaths.size > 0) {
    const walkNonIssue = function* (relative: string): Generator<string | null> {
      const dir = path.join(workDir, relative);
      let entries: fs.Dirent[];
      try {
        const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
        if (!stat) return;
        if (!stat.isDirectory() || !samePlatformPath(fs.realpathSync(dir), dir)) {
          yield null;
          return;
        }
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        yield null;
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const file = relative + '/' + entry.name;
        if (relative === 'deliverables' && ISSUE_DELIVERABLES_ID_RE.test(entry.name)) continue;
        if (entry.isSymbolicLink()) {
          if (scope.nonIssuePaths.has(file) || scope.nonIssueDirs.has(file)) yield null;
          continue;
        }
        if (entry.isDirectory()) {
          // Record sibling directories for collision-safe renaming without descending into
          // unrelated trees outside this database's deliverable scope.
          directories.add(file);
          if (scope.nonIssueDirs.has(file)) {
            yield* walkNonIssue(file);
          }
        } else if (scope.nonIssuePaths.has(file)) {
          if (isBackupReportPath(file)) yield file;
          else if (/\.(html?|md|markdown)$/i.test(file)) yield null;
        }
      }
    };
    yield* walkNonIssue('deliverables');
  }
}

async function selectBackupReports(
  db: ReturnType<typeof openReadOnlyDb>,
  dbPath: string,
  options: ExportOptions,
  roots: string[],
  scope: BackupReportScope,
) {
  let complete = true;
  const omitted: { path: string; omitted: string }[] = [];
  // As in preview, use the newest live file for a relative path.
  // A portable restore can install only one version, so flag collisions.
  const candidates = new Map<string, { root: string; mtime: bigint }>();
  const selected = new Map<string, { root: string; mtime: bigint; sha256: string }>();
  const directories = new Set<string>();
  if (!options.includeAttachments) return { selected, omitted, complete, directories };
  const hasDbScope = scope.issueIds.size > 0 || scope.nonIssuePaths.size > 0;
  const managed = databaseReportWorkspace(db, options.env);
  const managedReal = managed ? (resolveRealDirectoryOrNull(managed) ?? managed) : null;
  const dbDirReal = resolveRealDirectoryOrNull(path.dirname(path.resolve(dbPath)));
  let privateDataWorkspace: string | null = null;
  if (dbDirReal) {
    const candidate = path.join(dbDirReal, 'workspace');
    try {
      const st = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (st?.isDirectory() && !st.isSymbolicLink() && samePlatformPath(fs.realpathSync(candidate), candidate)) {
        privateDataWorkspace = candidate;
      }
    } catch { /* ignore inaccessible workspace */ }
  }
  const workDirs = new Set([
    ...(managed ? [managed] : []),
    ...roots,
    ...(options.historicalWorkFileRoots ?? []),
  ]);
  const isDbPrivateWorkDir = (dir: string): boolean => {
    if (managed && samePlatformPath(dir, managed)) return true;
    const canonicalDir = resolveRealDirectoryOrNull(dir) ?? path.resolve(dir);
    if (managedReal && samePlatformPath(canonicalDir, managedReal)) return true;
    if (privateDataWorkspace && samePlatformPath(canonicalDir, privateDataWorkspace)) return true;
    return false;
  };
  if (!hasDbScope && ![...workDirs].some(isDbPrivateWorkDir)) {
    return { selected, omitted, complete, directories };
  }
  let scanned = 0;
  for (const workDir of workDirs) {
    const dbPrivate = isDbPrivateWorkDir(workDir);
    if (!hasDbScope && !dbPrivate) continue;
    const resolvedWorkDir = resolveRealDirectoryOrNull(workDir) ?? workDir;
    const root = validateExistingWritableMountDirSync(resolvedWorkDir);
    if (!root) { complete = false; continue; }
    const scanPrivate =
      (managedReal !== null && samePlatformPath(root, managedReal)) ||
      (privateDataWorkspace !== null && samePlatformPath(root, privateDataWorkspace));
    const iter = scanPrivate ? reports(root, directories) : scopedReports(root, directories, scope);
    for (const file of iter) {
      if (++scanned % 256 === 0) await setImmediate();
      if (!file || !isBackupReportPath(file)) {
        omitted.push({ path: file && isRelativeDeliverablePath(file) ? file : '', omitted: 'unsupported' });
        continue;
      }
      let stat: fs.BigIntStats;
      try {
        stat = fs.lstatSync(path.join(root, file), { bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n) throw new Error('Invalid report file');
      } catch {
        omitted.push({ path: file, omitted: 'unavailable' });
        continue;
      }
      const prev = candidates.get(file);
      if (prev) {
        complete = false;
        if (prev.mtime > stat.mtimeNs ||
            (prev.mtime === stat.mtimeNs && path.join(prev.root, file) < path.join(root, file))) continue;
      }
      candidates.set(file, { root, mtime: stat.mtimeNs });
    }
  }
  // Snapshot each winning report file's raw SHA-256 before BEGIN so mid-export
  // concurrent overwrites are detected as `omitted: 'changed'` rather than silently torn.
  let hashed = 0;
  for (const [file, info] of candidates) {
    if (++hashed % 32 === 0) await setImmediate();
    try {
      const source = path.join(info.root, file);
      if (!samePlatformPath(fs.realpathSync(source), source)) throw new Error('Report path changed');
      const { buffer } = readFileSafelyForUpload(source, {
        allowRoots: [path.join(info.root, 'deliverables')],
        maxBytes: maxFileBytes,
      });
      const sha256 = createHash('sha256').update(buffer).digest('hex');
      selected.set(file, { ...info, sha256 });
    } catch (err) {
      omitted.push({
        path: file,
        omitted: err instanceof UploadSecurityError && err.code === 'FILE_TOO_LARGE' ? 'file_limit' : 'unavailable',
      });
    }
  }
  return { selected, omitted, complete, directories };
}

// Capture a consistent SQLite read snapshot into a bounded spool, COMMIT and close SQLite
// immediately so slow consumers never pin WAL aReadMark, then stream bounded chunks.
export async function* exportWorkspace(dbPath: string, options: ExportOptions = {}): AsyncGenerator<Buffer> {
  const db = openReadOnlyDb(dbPath);
  const spool = new ExportTableSpool();
  let txOpen = false;
  let dbClosed = false;
  try {
    const chunkBytes = 64 * 1024;
    const legacy = resolveAttachmentsDir({ dbPath, attachmentsDir: options.attachmentsDir });
    const realLegacy = resolveRealDirectoryOrNull(legacy);
    const uploads = options.includeAttachments
      ? resolveUploadDir({ dbPath, uploadsDir: options.uploadsDir })
      : '';
    const realUploads = uploads ? resolveRealDirectoryOrNull(uploads) : null;
    const urls = new Map<string, UploadRef>();
    const exportUrlByOriginal = new Map<string, string>();
    const claimedUploadLower = new Set<string>();
    const renamedUploads = new Map<string, string>();
    let unsupported = 0;
    const embedded = new Set<string>();
    let truncated = false;
    // Scan and hash report files on disk BEFORE opening the SQLite read snapshot
    // so filesystem traversal never pins WAL aReadMark or blocks checkpoints.
    const queryWorkDirs = () =>
      (
        db
          .prepare(
            `SELECT DISTINCT work_dir FROM actors
             WHERE kind='root' AND trim(work_dir)<>''`,
          )
          .all() as Array<{ work_dir: unknown }>
      ).map((row) => String(row.work_dir));
    const emptyScope: BackupReportScope = {
      issueIds: new Set(),
      nonIssuePaths: new Set(),
      nonIssueDirs: new Set(),
    };
    const preRoots = options.includeAttachments ? queryWorkDirs() : [];
    const sourceRoots = new Set<string>();
    const registerRoots = (roots: string[]) => {
      for (const root of roots) {
        if (!path.isAbsolute(root) && !isWindowsPathLike(root)) continue;
        const absolute = resolveConfiguredPath(root);
        const normAbs = normalizeWorkspaceRootKey(absolute);
        if (normAbs) sourceRoots.add(normAbs);
        const real = resolveRealDirectoryOrNull(absolute);
        if (real) {
          const normReal = normalizeWorkspaceRootKey(real);
          if (normReal) sourceRoots.add(normReal);
        }
      }
    };
    if (options.includeAttachments) {
      const managed = databaseReportWorkspace(db, options.env);
      registerRoots([...preRoots, ...(options.historicalWorkFileRoots ?? []), ...(managed ? [managed] : [])]);
    }
    const matches: MatchReport = root => sourceRoots.has(normalizeWorkspaceRootKey(root));
    const preScope = options.includeAttachments ? queryBackupReportScope(db, matches) : emptyScope;
    let { selected, omitted, complete: reportsComplete, directories } = await selectBackupReports(
      db,
      dbPath,
      options,
      preRoots,
      preScope,
    );

    db.exec('BEGIN');
    txOpen = true;
    if (options.includeAttachments) {
      const txRoots = queryWorkDirs();
      const txScope = queryBackupReportScope(db, matches);
      const preRootSet = new Set(preRoots);
      if (txRoots.some((r) => !preRootSet.has(r)) || scopeHasNewEntries(preScope, txScope)) {
        db.exec('ROLLBACK');
        txOpen = false;
        registerRoots(txRoots);
        ({ selected, omitted, complete: reportsComplete, directories } = await selectBackupReports(
          db,
          dbPath,
          options,
          txRoots,
          queryBackupReportScope(db, matches),
        ));
        db.exec('BEGIN');
        txOpen = true;
      }
    }
    // Phase 1: Strictly synchronous read snapshot inside BEGIN...COMMIT (zero awaits).
    // Spool raw rows into bounded memory/temp storage, then COMMIT and close SQLite
    // immediately so WAL aReadMark is never held across event-loop yields.
    const exportedAt = new Date().toISOString();
    const deleted = db.prepare("SELECT val FROM kernel_meta WHERE key='deleted_issue_max'").get();
    const deletedIssueMax = deleted ? Number(deleted.val) : null;
    const root = options.includeAttachments ? db.prepare(
      "SELECT id,name,model FROM actors WHERE kind='root' ORDER BY updated_at DESC, rowid LIMIT 1",
    ).get() : undefined;
    const tableEntries = Object.entries(queries(!!options.includeAttachments, options.includeCliHistory === true));
    const tableNames = tableEntries.map(([name]) => name);
    let hasWorkerMeta = false;
    const neededTraceIds = new Set<string>();
    for (const [name, query] of tableEntries) {
      let batchJson = `["${name}",[`;
      let batchRows = 0;
      for (const result of db.prepare(query).iterate()) {
        if (options.includeAttachments && name === 'messages' && typeof result.worker_meta === 'string') {
          hasWorkerMeta = true;
          if (typeof result.trace_id === 'string' && result.trace_id) {
            neededTraceIds.add(result.trace_id);
          }
        }
        batchJson += (batchRows === 0 ? '' : ',') + JSON.stringify(result);
        batchRows++;
        if (batchJson.length >= chunkBytes || batchRows >= 256) {
          batchJson += ']]\n';
          spool.write(batchJson);
          batchJson = `["${name}",[`;
          batchRows = 0;
        }
      }
      if (batchRows > 0) {
        batchJson += ']]\n';
        spool.write(batchJson);
      }
    }
    const directTurns = new Set<string>();
    const traceIndexById = new Map<string, TraceIndexRow>();
    if (options.includeAttachments && hasWorkerMeta) {
      for (const row of db.prepare(`SELECT DISTINCT actor_id, turn_id FROM (${DIRECT_WORKER_TURNS_SQL})`).all() as Array<{
        actor_id: unknown;
        turn_id: unknown;
      }>) {
        if (typeof row.actor_id === 'string' && typeof row.turn_id === 'string') {
          directTurns.add(`${row.actor_id}\0${row.turn_id}`);
        }
      }
      if (
        neededTraceIds.size > 0 &&
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trace_index'").get()
      ) {
        const traceStmt = db.prepare(
          `SELECT id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned
           FROM trace_index
           WHERE id = ?`,
        );
        for (const traceId of neededTraceIds) {
          const row = traceStmt.get(traceId) as TraceIndexRow | undefined;
          if (row) traceIndexById.set(traceId, row);
        }
      }
    }
    spool.finishWriting();
    db.exec('COMMIT');
    txOpen = false;
    db.close();
    dbClosed = true;

    // Phase 2: Async redaction, transformation, and bounded-chunk streaming outside SQLite.
    let pending = `{"version":${options.includeAttachments ? 3 : 1},"exportedAt":"${exportedAt}"`;
    if (root) {
      const rootActor = { id: clean(String(root.id)), name: clean(String(root.name)),
        model: typeof root.model === 'string' ? clean(root.model) : null };
      pending += ',"rootActor":' + JSON.stringify(rootActor);
    }
    if (deletedIssueMax !== null) pending += `,"deletedIssueMax":${JSON.stringify(deletedIssueMax)}`;
    let count = 0;
    async function* flush() {
      const bytes = Buffer.from(pending);
      pending = '';
      count = 0;
      for (let i = 0; i < bytes.length; i += chunkBytes) {
        yield bytes.subarray(i, i + chunkBytes);
        await setImmediate();
      }
    }
    const renamed = backupReportRenames(selected.keys(), directories);
    const renamedPaths = new Set(renamed.values());
    const replyContext = {
      tracesDir: options.tracesDir ?? path.join(path.dirname(dbPath), 'traces'),
      lookupTraceIndex: (id: string) => traceIndexById.get(id),
    };
    let tableIdx = 0;
    let inTable = false;
    let first = true;
    for await (const [name, rows] of spool.readBatches(chunkBytes)) {
      while (tableIdx < tableNames.length && tableNames[tableIdx] !== name) {
        if (inTable) {
          pending += ']';
          inTable = false;
        } else {
          pending += `,"${tableNames[tableIdx]}":[]`;
        }
        tableIdx++;
      }
      if (!inTable) {
        pending += `,"${name}":[`;
        inTable = true;
        first = true;
      }
      for (const row of rows) {
        if (name === 'apiSpend') {
          row.meta = spendMeta(String(row.meta));
        } else if (name === 'ownerIssueState' && typeof row.tab_seen_json === 'string') {
          row.tab_seen_json = JSON.stringify(parseTabSeenJson(row.tab_seen_json));
        } else if (name === 'messages') {
          if (row.unpinned === 1) row.systemPin = false;
          delete row.unpinned;
          for (const optStrKey of ['topicSource', 'pinnedBy', 'unpinnedBy', 'unpinReason', 'supersededBy']) {
            if (typeof row[optStrKey] !== 'string') delete row[optStrKey];
          }
          for (const optTsKey of ['pinnedAt', 'unpinnedAt', 'validAt', 'invalidAt', 'supersededAt']) {
            const val = row[optTsKey];
            if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0) delete row[optTsKey];
          }
          if (typeof row.sources_json === 'string') {
            const parsedSources = safeParseJson(row.sources_json);
            if (Array.isArray(parsedSources)) {
              const cleanedSources: string[] = [];
              for (const entry of parsedSources) {
                if (typeof entry === 'string') cleanedSources.push(clean(entry));
              }
              if (cleanedSources.length > 0) row.sources = cleanedSources;
            }
          }
          delete row.sources_json;
          if (options.includeAttachments) {
            // Store the same final answer shown by /rounds. Only its display text
            // goes through the normal redaction path, never the trace or raw meta.
            if (typeof row.worker_meta === 'string') {
              const meta = parseJsonObject(row.worker_meta);
              const message = row as unknown as WorkerReplyRow;
              const direct =
                meta.directReply === true ||
                (typeof message.actor_id === 'string' &&
                  typeof message.turn_id === 'string' &&
                  directTurns.has(`${message.actor_id}\0${message.turn_id}`));
              const reply = direct ? workerReply(replyContext, message, meta) : null;
              row.directReply = !!reply;
              if (reply && reply.text !== row.summary) row.content = reply.text;
            }
            delete row.worker_meta;
            delete row.trace_id;
          }
        } else if (name === 'issues') {
          const meta = parseJsonObject(String(row.meta));
          delete row.meta;
          row.result = typeof meta.result === 'string' ? meta.result : null;
          for (const key of ['stage', 'reason', 'deferReason', 'specState', 'decidedBy', 'note']) {
            if (typeof meta[key] === 'string') row[key] = meta[key];
          }
          for (const key of ['bodyUpdatedAt', 'validAt', 'invalidAt', 'cancelledAt', 'closedAt']) {
            const val = meta[key];
            if (typeof val === 'number' && Number.isSafeInteger(val) && val > 0) row[key] = val;
          }
          const revisit = meta.revisitAt;
          if (revisit && typeof revisit === 'object') {
            // Nested strings do not pass through the top-level redaction loop.
            const { at, reason } = revisit as Record<string, unknown>;
            if (typeof at === 'string' || Number.isSafeInteger(at)) {
              row.revisitAt = {
                at: typeof at === 'string' ? clean(at) : at,
                reason: typeof reason === 'string' ? clean(reason) : undefined,
              };
            }
          } else if (typeof revisit === 'string' || Number.isSafeInteger(revisit)) row.revisitAt = revisit;
        }
        const raw = row.payload ?? row.upload_meta;
        const payload = typeof raw === 'string' ? safeParseJson(raw) : undefined;
        if ('payload' in row) {
          row.text = extractFeedText(payload);
          const message = payload as Record<string, unknown> | undefined;
          for (const key of ['about', 'replyTo', 'status', 'turnId', 'signal', 'requestRef']) {
            const value = message?.[key];
            if (typeof value === 'string') row[key] = value;
          }
          if (message?.needsReply === true || message?.needsReply === 1) row.needsReply = true;
          if (options.includeAttachments && message) {
            // Only actual body posts count as parent reports. Text-only
            // delegate fallback deliveries must remain distinct.
            if (row.kind === 'message' && row.target_actor_id !== 'user' && typeof message.body === 'string') row.hasBody = true;
            if (typeof message.issueId === 'string') row.issueId = message.issueId;
            if (message.cc === true || message.cc === 1) row.cc = true;
            const schedule = message._schedule as Record<string, unknown> | undefined;
            if (message.cancelled === true || message.cancelled === 1 ||
              schedule?.cancelled === true || schedule?.cancelled === 1) row.cancelled = true;
            if (schedule && !row.cancelled && !schedule.rearmed && row.drained_at == null &&
                row.delivered_at == null && Number(row.deliver_at) > Number(row.created_at)) {
              row._schedule = portableSchedule(schedule);
            }
          }
          delete row.payload;
        }
        delete row.upload_meta;
        if (options.includeAttachments) remapBackupReportPaths(name, row, renamed, matches);
        const deliverablesFilePath =
          name === 'deliverables' && typeof row.file_path === 'string' && isRelativeDeliverablePath(row.file_path)
            ? row.file_path
            : null;
        const deliverablesFileName = deliverablesFilePath
          ? path.posix.basename(deliverablesFilePath.replaceAll('\\', '/'))
          : null;
        for (const [key, value] of Object.entries(row)) {
          if (typeof value !== 'string') continue;
          if (name === 'apiSpend' && key === 'meta') continue;
          const isDeliverableTextField = EMBEDDED_DELIVERABLE_FIELDS.has(key);
          if (options.includeAttachments && isDeliverableTextField) {
            for (const match of value.matchAll(EMBEDDED_DELIVERABLE_RE)) {
              const file = match[1]!.trim().replaceAll('\\', '/');
              if (isRelativeDeliverablePath(file) && !selected.has(file) && !renamedPaths.has(file)) embedded.add(file);
            }
          }
          if (
            name === 'deliverables' &&
            ((key === 'file_path' && value === deliverablesFilePath) || (key === 'file_name' && value === deliverablesFileName))
          ) {
            continue;
          }
          row[key] = clean(value, isDeliverableTextField);
        }
        if (options.includeAttachments && name !== 'deliverables') {
          const refs = new Set<string>();
          for (const ref of referencedUploads(row, payload, legacy, realLegacy, uploads, realUploads)) {
            const key = ref && portableUploadKey(ref.url);
            if (!ref || !key || clean(ref.url) !== ref.url || clean(key.id) !== key.id) {
              if (unsupported < maxAttachments) unsupported++;
              else truncated = true;
              continue;
            }
            const { url } = key;
            let exportUrl = exportUrlByOriginal.get(url);
            if (!exportUrl && urls.size >= maxAttachments) {
              truncated = true;
              continue;
            }
            if (!exportUrl) {
              exportUrl = disambiguateCaseCollidingUploadUrl(url, claimedUploadLower);
              exportUrlByOriginal.set(url, exportUrl);
              if (exportUrl !== url) {
                renamedUploads.set(url, exportUrl);
              }
            }
            const prev = urls.get(exportUrl);
            if (!prev || ref.source || ref.legacyDiskName || ref.sha256) {
              urls.set(exportUrl, {
                ...prev,
                ...ref,
                url: exportUrl,
                lookupUrl: url,
                sha256: key.kind === 'images' ? key.id : (ref.sha256 ?? prev?.sha256),
              });
            }
            refs.add(exportUrl);
          }
          if (refs.size) row.attachmentUrls = [...refs];
          rewriteRowUploadUrls(row, renamedUploads);
        }
        pending += (first ? '' : ',') + JSON.stringify(row);
        first = false;
        count++;
        if (pending.length >= chunkBytes || count >= 256) {
          yield* flush();
        }
      }
    }
    if (inTable) {
      pending += ']';
      inTable = false;
      tableIdx++;
    }
    while (tableIdx < tableNames.length) {
      pending += `,"${tableNames[tableIdx]}":[]`;
      tableIdx++;
    }
    spool.cleanup();

    if (options.includeAttachments) {
      let complete = !truncated && reportsComplete;
      let first = true;
      async function* append(
        fields: Record<string, unknown>,
        bytes?: Buffer,
        expectedHash?: string,
        redactOpts?: { filename?: string; preserveDeliverableRefs?: boolean },
      ) {
        let hash = bytes && expectedHash ? createHash('sha256').update(bytes).digest('hex') : undefined;
        if (hash && expectedHash && hash !== expectedHash) {
          fields.omitted = 'changed';
          bytes = undefined;
          hash = undefined;
        }
        if (bytes && redactOpts) {
          const redactedBytes = redactExportPayloadBuffer(
            bytes,
            redactOpts.filename,
            redactOpts.preserveDeliverableRefs ? text => remapReportText(text, renamed, matches) : undefined,
          );
          if (redactedBytes !== bytes) {
            if (redactedBytes.length > maxFileBytes) {
              fields.omitted = 'file_limit';
              bytes = undefined;
              hash = undefined;
            } else {
              bytes = redactedBytes;
              hash = undefined;
            }
          }
        }
        if (bytes && !hash) {
          hash = createHash('sha256').update(bytes).digest('hex');
        }
        pending += (first ? '' : ',') + JSON.stringify(fields).slice(0, -1);
        first = false;
        if (bytes) {
          pending += `,"size":${bytes.length},"sha256":"${hash}","base64":"`;
          for (let i = 0; i < bytes.length; i += 48 * 1024) {
            pending += bytes.toString('base64', i, i + 48 * 1024);
            yield* flush();
          }
          pending += '"';
        } else complete = false;
        pending += '}';
        if (++count >= 16 || pending.length >= chunkBytes) yield* flush();
      }
      pending += ',"attachments":[';
      for (const [url, ref] of urls) {
        const { buffer, ...entry } = readAttachment(ref, uploads, legacy);
        const canRedactAttachment = !url.startsWith('/api/images/') && !url.startsWith('/api/attachments/');
        yield* append(
          { url, ...entry },
          buffer,
          ref.sha256,
          canRedactAttachment
            ? { filename: typeof entry.name === 'string' ? entry.name : undefined }
            : undefined,
        );
      }
      for (let i = 0; i < unsupported; i++) yield* append({ omitted: 'unsupported' });
      pending += '],"reportFiles":[';
      first = true;
      for (const entry of omitted) {
        embedded.delete(entry.path);
        if (entry.omitted === 'unsupported') entry.path = clean(entry.path);
        yield* append(entry);
      }
      for (const [file, { root, sha256: expectedSha256 }] of selected) {
        const destination = renamed.get(file) ?? file;
        let buffer: Buffer;
        try {
          const source = path.join(root, file);
          if (!samePlatformPath(fs.realpathSync(source), source)) throw new Error('Report path changed');
          ({ buffer } = readFileSafelyForUpload(source, {
            allowRoots: [path.join(root, 'deliverables')], maxBytes: maxFileBytes,
          }));
        } catch (err) {
          const omittedReason =
            err instanceof UploadSecurityError && err.code === 'FILE_TOO_LARGE' ? 'file_limit' : 'unavailable';
          yield* append({ path: destination, omitted: omittedReason });
          continue;
        }
        yield* append({ path: destination }, buffer, expectedSha256, {
          filename: destination,
          preserveDeliverableRefs: true,
        });
      }
      for (const file of embedded) yield* append({ path: file, omitted: 'unavailable' });
      // Keep the completion flag last so clients can inspect just the tail.
      pending += `],"attachmentListTruncated":${truncated},"attachmentsComplete":${complete}`;
      if (!complete) options.onIncomplete?.();
    }
    pending += '}\n';
    yield* flush();
  } finally {
    spool.cleanup();
    if (txOpen) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    }
    if (!dbClosed) {
      db.close();
    }
  }
}
