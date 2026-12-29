import path from 'node:path';
import { isSensitiveFilePath, leafWorkspacePath } from '../../platform/src/index.ts';

export type WireFileFormat = 'md' | 'html' | 'image' | 'video' | 'pdf' | 'csv' | 'other';
export type WireFileRole = 'result' | 'evidence';

export interface WireKeptFile {
  n: number;
  ref: string;
  kind: 'link' | 'embed';
  role?: WireFileRole;
  path: string;
  name: string;
  format: WireFileFormat;
  mime?: string;
  target?: string;
  hash?: string;
  size?: number;
  live?: { hash: string; size?: number; mtime?: number };
  deliverable?: { path: string; v: number };
}

export interface DeliverablePathNormOptions {
  canonicalHost?: string;
  aliases?: Readonly<Record<string, string>>;
}

export interface DeliverableFileMeta {
  hash: string;
  size: number;
  liveHash: string;
  mtimeMs?: number;
  mime?: string;
  title?: string;
}

export interface WorkFileResolveOptions {
  roots: readonly string[];
  aliases?: Readonly<Record<string, string>>;
  home?: string;
}

export type HumanArtifactKind =
  | 'html'
  | 'md'
  | 'txt'
  | 'image'
  | 'video'
  | 'csv'
  | 'pdf'
  | 'binary'
  | 'code'
  | 'diff';

export interface WireHumanArtifactItem {
  id: string;
  path: string;
  rawPath: string;
  name: string;
  label: string;
  kind: HumanArtifactKind;
  format: string;
  issueId: string;
  issueTitle: string;
  issueStatus: string;
  updatedAt: number;
  openRequestCount?: number;
}

export const DEFAULT_LOCAL_DELIVERABLE_HOST = 'local';

export const ACTIVE_DELIVERABLE_MIMES = new Set([
  'text/html',
  'image/svg+xml',
  'application/xhtml+xml',
  'text/xml',
  'application/xml',
  'text/javascript',
  'application/javascript',
]);
export const ACTIVE_DELIVERABLE_EXTS = new Set([
  '.html',
  '.htm',
  '.xhtml',
  '.svg',
  '.svgz',
  '.xml',
  '.js',
  '.mjs',
  '.cjs',
]);
export const BINARY_DOWNLOAD_COMPOUND_EXTS = ['.tar.gz', '.tar.xz', '.tar.bz2', '.tar.zst'] as const;
export const BINARY_DOWNLOAD_SINGLE_EXTS = new Set([
  '.dmg', '.exe', '.deb', '.appimage', '.zip', '.msi', '.rpm', '.pkg',
  '.tgz', '.gz', '.bz2', '.xz', '.zst', '.7z', '.tar', '.apk', '.ipa', '.iso',
]);

export const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.mdx']);
export const HTML_EXTS = new Set(['.html', '.htm']);
export const IMAGE_MIMES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};
export const VIDEO_MIMES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};
export const ASSET_MIMES: Record<string, string> = {
  ...IMAGE_MIMES,
  ...VIDEO_MIMES,
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.xhtml': 'application/xhtml+xml; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.pdf': 'application/pdf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
};
export const EVIDENCE_EXTS = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rb', 'go', 'rs',
  'java', 'kt', 'swift', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'php', 'lua', 'pl',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'sql', 'css', 'scss', 'less', 'vue',
  'svelte', 'map', 'lock', 'diff', 'patch', 'log', 'jsonl', 'ndjson', 'out',
  'err', 'trace',
]);

const CODE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.sh', '.bash', '.zsh',
  '.json', '.yaml', '.yml', '.toml', '.sql', '.css', '.go', '.rs', '.java',
  '.c', '.cc', '.cpp', '.h', '.hpp', '.rb', '.php',
]);

// Non-download binary attachments (archives/installers are covered via isBinaryDownloadFilename).
const BINARY_ARTIFACT_EXTS = new Set([
  '.xls', '.xlsx', '.xlsm', '.xlsb', '.ods', '.numbers',
  '.doc', '.docx', '.docm', '.odt', '.pages', '.rtf',
  '.ppt', '.pptx', '.pptm', '.odp', '.key', '.epub',
  '.rar', '.bin', '.wasm', '.sqlite', '.db', '.parquet',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mkv', '.avi',
  '.mp3', '.wav', '.ogg', '.m4a', '.flac',
]);

const ENTITY_REF_RE = /^(?:I\d+|message\d+|note\d+|input\d+|tool\d+|task\d+|agent\d+|inbox:\d+)$/i;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
// Host prefix requires >=2 chars so single-letter Windows drives (`C:\...`, `C:/...`) are never parsed as `<host>:`.
const HOST_PREFIX_RE = /^([A-Za-z0-9._-]{2,}):(~[\\/]|\/)/;
const FILE_LINK_START_RE = /^(?:~[\\/]|\/|[A-Za-z]:[\\/]|[A-Za-z0-9._-]{2,}:(?:~[\\/]|\/)|deliverables[\\/])/;

export function stripDeliverableHostPrefix(raw: string): string {
  // Never treat URI schemes (e.g. file://, http://, https://) or Windows drive letters (`C:\...`, `C:/...`) as "<host>:/..." prefixes
  if (URL_SCHEME_RE.test(raw) || WINDOWS_DRIVE_PATH_RE.test(raw)) return raw;
  // Matches "<host>:~/...", "<host>:~\...", or "<host>:/..." (e.g. "local:~/work/a.md", legacy "mac:~/work/a.md")
  const m = HOST_PREFIX_RE.exec(raw);
  if (m) return raw.slice(m[0].length - m[2]!.length);
  return raw;
}

export function basenameCrossPlatform(filePath: string): string {
  const clean = filePath.replace(/[\\/]+$/, '');
  return clean.split(/[\\/]/).pop() || clean;
}

export function hasParentTraversalSegment(rawPath: string): boolean {
  const clean = stripDeliverableHostPrefix(rawPath);
  return clean.replace(/\\/g, '/').split('/').some((seg) => seg === '..');
}

export function isDeliverableFilePathCandidate(rawPath: string): boolean {
  if (!rawPath || /[\\/]$/.test(rawPath)) return false;
  if (URL_SCHEME_RE.test(rawPath)) return false;
  if (!FILE_LINK_START_RE.test(rawPath)) return false;
  if (hasParentTraversalSegment(rawPath)) return false;
  return true;
}

function extnameCrossPlatform(filePath: string): string {
  return path.posix.extname(basenameCrossPlatform(filePath)).toLowerCase();
}

/**
 * Normalize workspace file paths to canonical `<host>:~/...` deliverable keys
 * (e.g. `local:~/LeafAgent/...`) without hardcoding host-specific usernames.
 * Legacy `mac:~/...` links are accepted and normalized compatibly.
 * Non-workspace absolute paths (e.g. `/tmp/...`, `D:/Projects/...`) are preserved.
 */
export function canonicalizeDeliverablePath(
  rawPath: string,
  opts: DeliverablePathNormOptions = {},
): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return trimmed;

  const hostMatch =
    !URL_SCHEME_RE.test(trimmed) && !WINDOWS_DRIVE_PATH_RE.test(trimmed)
      ? HOST_PREFIX_RE.exec(trimmed)
      : null;
  const existingHost = hostMatch ? hostMatch[1] : undefined;
  let inner = hostMatch ? trimmed.slice(hostMatch[0].length - hostMatch[2]!.length) : trimmed;

  if (!URL_SCHEME_RE.test(inner)) {
    inner = inner.replace(/\\/g, '/');
    if (WINDOWS_DRIVE_PATH_RE.test(inner)) {
      inner = `${inner[0]!.toUpperCase()}${inner.slice(1)}`;
    }
  }

  // Apply longest-prefix configured alias rewrite when available
  if (opts.aliases) {
    const entries = Object.entries(opts.aliases).sort((a, b) => b[0].length - a[0].length);
    for (const [fromRaw, toRaw] of entries) {
      const from = fromRaw.replace(/\\/g, '/').replace(/\/+$/, '');
      const matchesAlias =
        from &&
        (WINDOWS_DRIVE_PATH_RE.test(from)
          ? inner.toLowerCase() === from.toLowerCase() || inner.toLowerCase().startsWith(`${from.toLowerCase()}/`)
          : inner === from || inner.startsWith(`${from}/`));
      if (matchesAlias) {
        const tail = inner.slice(from.length).replace(/^\/+/, '');
        const to = toRaw.replace(/\\/g, '/').replace(/\/+$/, '');
        inner = tail ? `${to}/${tail}` : to;
        break;
      }
    }
  }

  if (!URL_SCHEME_RE.test(inner)) inner = leafWorkspacePath(inner) ?? inner;

  if (inner.startsWith('~/')) {
    const defaultHost = opts.canonicalHost || DEFAULT_LOCAL_DELIVERABLE_HOST;
    const host = existingHost && existingHost !== 'mac' ? existingHost : defaultHost;
    return `${host}:${inner}`;
  }

  return existingHost ? `${existingHost}:${inner}` : inner;
}

export function inferFileFormat(filePath: string): { format: WireFileFormat; mime: string } {
  const ext = extnameCrossPlatform(filePath);
  if (MARKDOWN_EXTS.has(ext)) return { format: 'md', mime: 'text/markdown; charset=utf-8' };
  if (HTML_EXTS.has(ext)) return { format: 'html', mime: 'text/html; charset=utf-8' };
  if (ext === '.pdf') return { format: 'pdf', mime: 'application/pdf' };
  if (ext === '.csv' || ext === '.tsv') {
    return {
      format: 'csv',
      mime: ext === '.tsv' ? 'text/tab-separated-values; charset=utf-8' : 'text/csv; charset=utf-8',
    };
  }
  if (ext in IMAGE_MIMES) return { format: 'image', mime: IMAGE_MIMES[ext]! };
  if (ext in VIDEO_MIMES) return { format: 'video', mime: VIDEO_MIMES[ext]! };
  return { format: 'other', mime: ASSET_MIMES[ext] ?? 'text/plain; charset=utf-8' };
}

export function inferAssetMime(filePath: string): string {
  const ext = extnameCrossPlatform(filePath);
  return ASSET_MIMES[ext] ?? 'application/octet-stream';
}

export function isActiveDeliverableMime(mime: string, filePath?: string): boolean {
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  if (base && ACTIVE_DELIVERABLE_MIMES.has(base)) return true;
  if (filePath) {
    if (ACTIVE_DELIVERABLE_EXTS.has(extnameCrossPlatform(filePath))) return true;
  }
  return false;
}

export function isBinaryDownloadFilename(filePath: string): boolean {
  const clean = filePath.trim().toLowerCase();
  if (!clean || isActiveDeliverableMime('', clean)) return false;
  if (BINARY_DOWNLOAD_COMPOUND_EXTS.some((ext) => clean.endsWith(ext))) return true;
  return BINARY_DOWNLOAD_SINGLE_EXTS.has(extnameCrossPlatform(clean));
}

export function checkSecretRelativePath(relPath: string): string | null {
  const trimmed = relPath.trim();
  if (!trimmed) return null;
  const res = isSensitiveFilePath(stripDeliverableHostPrefix(trimmed), { resolveSymlinks: false });
  return res.blocked ? (res.reason ?? 'a sensitive file') : null;
}

export function extractFileLinksFromText(
  text: string,
  normOpts?: DeliverablePathNormOptions,
): WireKeptFile[] {
  if (!text) return [];
  const files: WireKeptFile[] = [];
  const seenByPath = new Map<string, WireKeptFile>();
  const re = /(!)?\[\[([^\]]+)\]\]/g;
  let match: RegExpExecArray | null;

  while ((match = re.exec(text)) !== null) {
    const isEmbed = Boolean(match[1]);
    const rawInner = match[2]!.trim();
    if (!rawInner) continue;
    const withoutLabel = rawInner.split('|')[0]?.trim() ?? '';
    const cleanPath = withoutLabel.split('#')[0]?.trim() ?? '';
    if (!cleanPath || ENTITY_REF_RE.test(cleanPath)) continue;
    // Must start like a file path (/, ~/, ~\, C:\, C:/, <host>:~/, <host>:/, or deliverables/), not traverse via .., and not end with / or \
    if (!isDeliverableFilePathCandidate(cleanPath)) continue;
    if (checkSecretRelativePath(stripDeliverableHostPrefix(cleanPath))) continue;

    const canonicalPath = normOpts
      ? canonicalizeDeliverablePath(cleanPath, normOpts)
      : cleanPath;
    const existing = seenByPath.get(canonicalPath);
    if (existing) {
      if (isEmbed && existing.kind !== 'embed') {
        existing.kind = 'embed';
        existing.role = 'result';
        existing.ref = rawInner;
      }
      continue;
    }

    const { format, mime } = inferFileFormat(cleanPath);
    const ext = extnameCrossPlatform(cleanPath).slice(1);
    const role: WireFileRole = isEmbed || !EVIDENCE_EXTS.has(ext) ? 'result' : 'evidence';
    const name = basenameCrossPlatform(cleanPath) || cleanPath;

    const entry: WireKeptFile = {
      n: files.length + 1,
      ref: rawInner,
      kind: isEmbed ? 'embed' : 'link',
      role,
      path: cleanPath,
      name,
      format,
      mime,
      live: { hash: '' },
      deliverable: { path: canonicalPath, v: 1 },
    };
    seenByPath.set(canonicalPath, entry);
    files.push(entry);
  }

  return files;
}

export function extractFilesFromNoteMeta(
  meta: Record<string, unknown>,
  normOpts: DeliverablePathNormOptions,
): WireKeptFile[] {
  const stateObj =
    meta.state && typeof meta.state === 'object' && !Array.isArray(meta.state)
      ? (meta.state as Record<string, unknown>)
      : undefined;
  const rawList = Array.isArray(meta.files)
    ? meta.files
    : Array.isArray(stateObj?.files)
      ? stateObj.files
      : null;
  if (!rawList || rawList.length === 0) return [];

  const files: WireKeptFile[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    let rawPath = '';
    let kind: 'link' | 'embed' = 'link';
    let role: WireKeptFile['role'] | undefined;
    let ref = '';
    let n: number | undefined;
    let name = '';

    if (typeof item === 'string') {
      rawPath = item.trim();
      ref = rawPath;
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      rawPath = typeof rec.path === 'string' ? rec.path.trim() : '';
      ref = typeof rec.ref === 'string' && rec.ref.trim() ? rec.ref.trim() : rawPath;
      kind = rec.kind === 'embed' ? 'embed' : 'link';
      if (rec.role === 'result' || rec.role === 'evidence') role = rec.role;
      if (typeof rec.n === 'number' && Number.isFinite(rec.n) && rec.n > 0) n = rec.n;
      if (typeof rec.name === 'string' && rec.name.trim()) name = rec.name.trim();
    }
    if (!isDeliverableFilePathCandidate(rawPath)) continue;

    const canonicalPath = canonicalizeDeliverablePath(rawPath, normOpts);
    if (!canonicalPath || seen.has(canonicalPath)) continue;
    if (checkSecretRelativePath(rawPath) || checkSecretRelativePath(canonicalPath)) continue;
    seen.add(canonicalPath);

    const { format, mime } = inferFileFormat(rawPath);
    const derivedName = name || basenameCrossPlatform(rawPath) || rawPath;
    files.push({
      n: n ?? files.length + 1,
      ref,
      kind,
      role: role ?? 'result',
      path: rawPath,
      name: derivedName,
      format,
      mime,
      live: { hash: '' },
      deliverable: { path: canonicalPath, v: 1 },
    });
  }
  return files;
}

export function hasArtifactMarker(text: string): boolean {
  return text.includes('![[') || text.includes('deliverables/');
}

// Keep the first metadata entry for each path, matching tab deduplication.
export function issueArtifactFileHints(files: unknown[]): Map<string, { label: string; format: string }> {
  const hints = new Map<string, { label: string; format: string }>();
  for (const entry of files) {
    const obj = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : undefined;
    const rawPath = typeof entry === 'string' ? entry : obj?.path;
    if (typeof rawPath !== 'string') continue;
    const p = rawPath.trim();
    if (!p || hints.has(p)) continue;
    const label = (typeof obj?.name === 'string' && obj.name.trim()) || (typeof obj?.label === 'string' && obj.label.trim()) || '';
    const format = (typeof obj?.format === 'string' && obj.format) || (typeof obj?.kind === 'string' && obj.kind) || '';
    hints.set(p, { label, format });
  }
  return hints;
}

export function mapFormatToArtifactKind(fileFormat: string, filePath: string): HumanArtifactKind {
  // Legacy issue metadata can supply a format alias or a link kind instead of a WireFileFormat.
  const format = fileFormat.trim().toLowerCase();
  if (format === 'html' || format === 'htm') return 'html';
  if (format === 'md' || format === 'markdown') return 'md';
  if (format === 'img' || format === 'image' || Object.hasOwn(IMAGE_MIMES, `.${format}`)) return 'image';
  if (format === 'video' || Object.hasOwn(VIDEO_MIMES, `.${format}`)) return 'video';
  if (format === 'csv' || format === 'pdf' || format === 'binary') return format;
  const clean = filePath.split('#')[0]?.split('?')[0] ?? filePath;
  const ext = path.extname(basenameCrossPlatform(clean)).toLowerCase();
  if (ext === '.diff' || ext === '.patch') return 'diff';
  if (CODE_EXTS.has(ext)) return 'code';
  if (isBinaryDownloadFilename(clean) || BINARY_ARTIFACT_EXTS.has(ext)) return 'binary';
  const inferred = inferFileFormat(clean).format;
  if (inferred !== 'other') return inferred;
  if (format === 'diff' || format === 'patch') return 'diff';
  if (format === 'code' || CODE_EXTS.has(`.${format}`)) return 'code';
  return 'txt';
}
