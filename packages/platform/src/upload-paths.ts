import fs from 'node:fs';
import path from 'node:path';
import { isSensitiveFilePath } from './security-policy/sensitive-paths.ts';
import { SCREEN_IMAGE_SUFFIX, sniffImageMagicMime } from './model-image.ts';

const SAFE_ATTACHMENT_BASENAME_RE = /^[\p{L}\p{N}\p{M}\p{So}._ ()-]{1,200}$/u;
const SAFE_IMAGE_ID_RE = /^[a-f0-9]{64}$/i;
const RESERVED_DEVICE_RE = /^(con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³])(\.|$)/i;
const SAFE_LEGACY_ATTACHMENT_NAME_RE = /^[^.\x00-\x1f\x7f<>:"/\\|?*][^\x00-\x1f\x7f<>:"/\\|?*]{0,254}$/;
const SAFE_LEGACY_ATTACHMENT_EXT_RE = /\.[a-z0-9]{1,12}$/i;

// Shared by the HTTP attachment route and both sides of portable backups.
// Decode exactly once. Keep the original Unicode spelling (including combining marks).
export function isPortableAttachmentName(id: string): boolean {
  return id.length <= 200 && Buffer.byteLength(id) <= 255 && /^[\p{L}\p{N}\p{M}._-]+$/u.test(id)
    && !id.startsWith('.') && !id.endsWith('.') && !id.includes('..') && !RESERVED_DEVICE_RE.test(id);
}

// Superset of isPortableAttachmentName for existing legacy IM attachment files
// already stored on disk inside attachmentsDir (e.g. Base64 message IDs with
// +/= or user filenames containing spaces, parentheses, Unicode, or repeated
// dots), while forbidding separators, leading/trailing dots, control or
// Windows-illegal characters, and Windows reserved device names.
export function isSafeLegacyAttachmentName(id: string): boolean {
  if (isPortableAttachmentName(id)) return true;
  return (
    id.length > 0 &&
    id.length <= 255 &&
    Buffer.byteLength(id, 'utf8') <= 255 &&
    id !== '.' &&
    id !== '..' &&
    !id.startsWith('.') &&
    !id.endsWith('.') &&
    !id.endsWith(' ') &&
    path.basename(id) === id &&
    SAFE_LEGACY_ATTACHMENT_NAME_RE.test(id) &&
    SAFE_LEGACY_ATTACHMENT_EXT_RE.test(id) &&
    !RESERVED_DEVICE_RE.test(id)
  );
}

// File downloads bind a managed basename to the bytes received from IM.
// Bare attachment URLs remain image previews only.
export function parseAttachmentDownloadUrl(url: unknown) {
  if (typeof url !== 'string') return null;
  const match = /^\/api\/attachments\/([^/?#]+)\?download=([a-f0-9]{64})$/.exec(url);
  if (!match) return null;
  let id: string;
  try { id = decodeURIComponent(match[1]!); } catch { return null; }
  if (!isPortableAttachmentName(id)) return null;
  return { id, source: '/api/attachments/' + encodeURIComponent(id), sha256: match[2]! };
}

export function portableUploadKey(url: unknown) {
  if (typeof url !== 'string') return null;
  const match = /^\/api\/(images|files|attachments)\/([^/]+)$/.exec(url);
  if (!match) return null;
  const kind = match[1]!;
  let id: string;
  try { id = decodeURIComponent(match[2]!); } catch { return null; }
  if (kind === 'attachments') {
    if (!isPortableAttachmentName(id) || !/\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(id)) return null;
  } else if (kind === 'images') {
    if (!SAFE_IMAGE_ID_RE.test(id)) return null;
    id = id.toLowerCase();
  } else if (!/^[\w-]{1,128}$/.test(id) || RESERVED_DEVICE_RE.test(id)) return null;
  return { kind, id, url: '/api/' + kind + '/' + encodeURIComponent(id) };
}

const SAFE_UPLOAD_EXT_RE = /^\.[a-z0-9]{1,12}$/i;
const UPLOAD_FALLBACK_EXTS = [
  '.png', '.jpg', '.webp', '.gif', '.bmp', '.avif', '.pdf', '.txt', '.md', '.json', '.csv', '.tsv', '.svg', '.zip',
  '.ts', '.py', '.yaml', '.yml', '.log',
  '.xlsx', '.xls', '.docx', '.doc', '.pptx', '.ppt', '.ods', '.odt', '.odp', '.rtf',
  '.bin',
] as const;

const asObj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

function isPathInsideRoot(candidate: string, root: string): boolean {
  return candidate.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
}

export function validateAttachmentLocalPath(directPath: string, allowedRealRoots: readonly string[]): string | null {
  if (!path.isAbsolute(directPath) || allowedRealRoots.length === 0) return null;
  let lstat: fs.Stats;
  try { lstat = fs.lstatSync(directPath); } catch { return null; }
  if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.nlink !== 1) return null;
  let real: string;
  try { real = fs.realpathSync(directPath); } catch { return null; }
  if (!allowedRealRoots.some((root) => isPathInsideRoot(real, root))) return null;
  // The managed store itself can be inside ~/.leaf. Keep the same root
  // boundary and credential checks used by readFileSafelyForUpload.
  const policy = { workFileRoots: allowedRealRoots };
  if (isSensitiveFilePath(real, policy).blocked || isSensitiveFilePath(directPath, policy).blocked) return null;
  return real;
}

export function resolveAttachmentUrlToLocalPath(url: string, realAttachmentsDir: string): string | null {
  if (!realAttachmentsDir) return null;
  const prefix = '/api/attachments/';
  if (!url.startsWith(prefix)) return null;
  let base: string;
  try { base = decodeURIComponent(url.slice(prefix.length)); } catch { return null; }
  if (base === '.' || base.includes('..') || !SAFE_ATTACHMENT_BASENAME_RE.test(base)) return null;
  const candidate = path.resolve(realAttachmentsDir, base);
  return isPathInsideRoot(candidate, realAttachmentsDir) ? validateAttachmentLocalPath(candidate, [realAttachmentsDir]) : null;
}

// Only for displayed local paths. Never substitute a cache file for a missing
// original, the API attachment reference, a download or a backup.
function screenPath(original: string, id: string, originalSize: number): string | null {
  const file = path.join(path.dirname(original), id + SCREEN_IMAGE_SUFFIX);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size >= originalSize) return null;
    fs.accessSync(original, fs.constants.R_OK);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const header = Buffer.alloc(12);
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== stat.ino || opened.dev !== stat.dev) return null;
      if (fs.readSync(fd, header) !== header.length || header.readUInt32LE(4) + 8 !== opened.size) return null;
      return sniffImageMagicMime(header) === 'image/webp' ? file : null;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

export function resolveUpload(
  url: string, uploadsDir: string, use: 'original' | 'screen' = 'original',
): { localPath: string; name: string } | null {
  if (!uploadsDir) return null;
  const m = /^\/api\/(images|files)\/([a-zA-Z0-9_-]{1,128})$/.exec(url.trim());
  if (!m) return null;
  if (m[1] === 'images' && !SAFE_IMAGE_ID_RE.test(m[2]!)) return null;
  const subDir = path.resolve(uploadsDir, m[1]!);
  const id = m[1] === 'images' ? m[2]!.toLowerCase() : m[2]!;
  // The configured root may be a symlink, but never follow a redirected child directory.
  try { if (!fs.lstatSync(subDir).isDirectory()) return null; } catch { return null; }
  const exts = new Set<string>();
  let displayName: string | undefined;
  const metaPath = path.resolve(subDir, `${id}.meta.json`);
  try {
    if (isPathInsideRoot(metaPath, subDir)) {
      const fd = fs.openSync(metaPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      let meta: Record<string, unknown> | null;
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024) throw new Error('Invalid upload metadata');
        meta = asObj(JSON.parse(fs.readFileSync(fd, 'utf8')));
      } finally { fs.closeSync(fd); }
      if (meta) {
        if (typeof meta.ext === 'string' && SAFE_UPLOAD_EXT_RE.test(meta.ext)) exts.add(meta.ext.toLowerCase());
        if (typeof meta.name === 'string') {
          if (m[1] === 'files') {
            displayName = path.win32.basename(meta.name).replace(/[\x00-\x1f\x7f<>\[\]]/g, '_').trim().slice(0, 255);
          }
          const nameExt = path.extname(meta.name).toLowerCase();
          if (SAFE_UPLOAD_EXT_RE.test(nameExt)) exts.add(nameExt === '.jpeg' ? '.jpg' : nameExt);
        }
      }
    }
  } catch { /* fallback to probing known extensions */ }
  for (const ext of UPLOAD_FALLBACK_EXTS) exts.add(ext);
  let realSubDir: string;
  try { realSubDir = fs.realpathSync(subDir); } catch { return null; }
  for (const ext of exts) {
    const candidate = path.resolve(subDir, `${id}${ext}`);
    if (!isPathInsideRoot(candidate, subDir)) continue;
    try {
      const st = fs.lstatSync(candidate);
      if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) continue;
      const realCandidate = fs.realpathSync(candidate);
      if (!isPathInsideRoot(realCandidate, realSubDir)) continue;
      const screen = use === 'screen' && m[1] === 'images' ? screenPath(realCandidate, id, st.size) : null;
      const localPath = screen ?? realCandidate;
      return { localPath, name: displayName || path.basename(localPath) };
    } catch { /* try next extension */ }
  }
  return null;
}
