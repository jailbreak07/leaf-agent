import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ImAttachment } from '../../../gateway/src/index.ts';
import { sniffImageMagicMime } from '../../../platform/src/model-image.ts';
import { parseAttachmentDownloadUrl } from '../../../platform/src/upload-paths.ts';
export { sniffImageMagicMime };

const VALID_MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;

const GENERIC_BINARY_MIMES = new Set([
  'application/octet-stream',
  'binary/octet-stream',
  'application/download',
  'application/force-download',
]);

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.md': 'text/markdown',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.opus': 'audio/opus',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.aac': 'audio/aac',
};

const MIME_TO_DISK_EXT: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'application/json': '.json',
  'text/csv': '.csv',
  'text/markdown': '.md',
  'application/zip': '.zip',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'audio/opus': '.opus',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/aac': '.aac',
  'audio/webm': '.webm',
};

function sniffHeifOrAvifMagicMime(buf: Buffer): 'image/heic' | 'image/heif' | 'image/avif' | null {
  if (buf.length < 12 || buf.subarray(4, 8).toString('ascii') !== 'ftyp') return null;
  const declared = buf.readUInt32BE(0);
  const end = Math.min(declared >= 12 ? declared : buf.length, buf.length, 64);
  let foundHeif = false;
  for (let off = 8; off + 4 <= end; off += off === 8 ? 8 : 4) {
    const brand = buf.subarray(off, off + 4).toString('ascii').toLowerCase();
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand === 'heic' || brand === 'heix' || brand === 'hevc' || brand === 'hevx') return 'image/heic';
    if (brand === 'mif1' || brand === 'msf1') foundHeif = true;
  }
  return foundHeif ? 'image/heif' : null;
}

function sniffMediaMagicMime(buf: Buffer): 'audio/ogg' | 'video/quicktime' | 'video/mp4' | null {
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS') {
    return 'audio/ogg';
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    if (sniffHeifOrAvifMagicMime(buf)) return null;
    return buf.subarray(8, 12).toString('ascii') === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  }
  return null;
}

export function sniffMimeType(
  buf: Buffer,
  headerContentType: string | null,
  kind: 'image' | 'file',
  fileName?: string,
): string {
  const rawHeader = headerContentType?.split(';')[0]?.trim().toLowerCase() ?? '';
  const cleanHeader = VALID_MIME_RE.test(rawHeader) ? rawHeader : '';
  const magicImg = sniffImageMagicMime(buf) ?? sniffHeifOrAvifMagicMime(buf);
  if (magicImg && (!cleanHeader || GENERIC_BINARY_MIMES.has(cleanHeader) || cleanHeader.startsWith('image/'))) {
    return magicImg;
  }
  if (cleanHeader && !GENERIC_BINARY_MIMES.has(cleanHeader)) {
    return cleanHeader;
  }
  if (magicImg) return magicImg;
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === '%PDF') {
    return 'application/pdf';
  }
  if (fileName) {
    const ext = path.extname(fileName).toLowerCase();
    if (Object.hasOwn(EXT_TO_MIME, ext)) return EXT_TO_MIME[ext]!;
  }
  const magicMedia = sniffMediaMagicMime(buf);
  if (magicMedia) return magicMedia;
  return kind === 'image' ? 'image/png' : 'application/octet-stream';
}

export function extensionForMime(mimeType: string, buf?: Buffer): string {
  const clean = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (clean && Object.hasOwn(MIME_TO_DISK_EXT, clean)) return MIME_TO_DISK_EXT[clean]!;
  if (buf) {
    const magicImg = sniffImageMagicMime(buf) ?? sniffHeifOrAvifMagicMime(buf);
    if (magicImg && Object.hasOwn(MIME_TO_DISK_EXT, magicImg)) return MIME_TO_DISK_EXT[magicImg]!;
    if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === '%PDF') return '.pdf';
    const magicMedia = sniffMediaMagicMime(buf);
    if (magicMedia && Object.hasOwn(MIME_TO_DISK_EXT, magicMedia)) return MIME_TO_DISK_EXT[magicMedia]!;
  }
  return '.bin';
}

const MAX_FILE_TOKEN_CHARS = 80;
const MAX_FILE_TOKEN_UTF8_BYTES = 160;

function truncateUtf8Safe(input: string, maxChars: number, maxBytes: number): string {
  if (input.length <= maxChars && Buffer.byteLength(input, 'utf8') <= maxBytes) {
    return input;
  }
  let out = '';
  let chars = 0;
  let bytes = 0;
  for (const ch of input) {
    const chChars = ch.length;
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (chars + chChars > maxChars || bytes + chBytes > maxBytes) break;
    out += ch;
    chars += chChars;
    bytes += chBytes;
  }
  return out;
}

export function sanitizeFileToken(raw: string): string {
  const cleaned = raw
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}\p{M}._-]/gu, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .replace(/^\p{M}+/u, '');
  if (!cleaned) return 'file';
  if (
    cleaned.length <= MAX_FILE_TOKEN_CHARS &&
    Buffer.byteLength(cleaned, 'utf8') <= MAX_FILE_TOKEN_UTF8_BYTES
  ) {
    return cleaned;
  }
  const ext = path.extname(cleaned);
  const extBytes = Buffer.byteLength(ext, 'utf8');
  if (ext.length > 1 && ext.length <= 16 && extBytes <= 32) {
    const stem = cleaned.slice(0, -ext.length).replace(/\.+$/, '');
    if (stem) {
      const maxStemChars = Math.max(1, MAX_FILE_TOKEN_CHARS - ext.length);
      const maxStemBytes = Math.max(1, MAX_FILE_TOKEN_UTF8_BYTES - extBytes);
      const truncatedStem = truncateUtf8Safe(stem, maxStemChars, maxStemBytes).replace(/\.+$/, '');
      return `${truncatedStem || 'file'}${ext}`;
    }
  }
  return truncateUtf8Safe(cleaned, MAX_FILE_TOKEN_CHARS, MAX_FILE_TOKEN_UTF8_BYTES).replace(/\.+$/, '') || 'file';
}



export function formatAttachment(att: ImAttachment): { line: string; url?: string } {
  if (att.kind === 'file' && att.url && parseAttachmentDownloadUrl(att.url)) {
    const label = att.name.replace(/[\r\n]+/g, ' ').replace(/([\\[\]])/g, '\\$1');
    return { line: `[file: ${label}](${att.url})`, url: att.url };
  }
  if (att.kind === 'image' && att.localPath) {
    const baseName = path.win32.basename(att.localPath);
    if (baseName) {
      const safeAlt = (att.name || baseName).replace(/[\r\n]+/g, ' ').trim().replace(/([\\[\]])/g, '\\$1') || 'image';
      const url = `/api/attachments/${encodeURIComponent(baseName)}`;
      return { line: `![${safeAlt}](${url})`, url };
    }
  }
  return { line: `[${att.kind}: ${att.name}] (${att.localPath ?? att.fileKey ?? ''})` };
}

export function appendInboundAttachmentsToText(text: string, attachments: readonly ImAttachment[]): string {
  if (attachments.length === 0) return text;
  if (
    !text.trim() ||
    text === '[feishu:image]' ||
    text === '[feishu:file]' ||
    text === '[feishu:media]' ||
    text === '[feishu:audio]'
  ) {
    return attachments.map((att) => formatAttachment(att).line).join('\n');
  }
  const extra = attachments
    .map(formatAttachment)
    .filter((item) => !item.url || !text.includes(item.url))
    .map((item) => item.line);
  return extra.length > 0 ? `${text}\n${extra.join('\n')}` : text;
}

export interface ResolveAttachmentsDirOptions {
  env?: NodeJS.ProcessEnv;
  dataDir?: string | null;
  homeDir?: string;
}

function isCreatableWritableDir(targetDir: string): boolean {
  try {
    let cur = path.resolve(targetDir);
    while (!fs.existsSync(cur)) {
      const parent = path.dirname(cur);
      if (parent === cur) return false;
      cur = parent;
    }
    const st = fs.statSync(cur);
    if (!st.isDirectory()) return false;
    fs.accessSync(cur, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveDefaultAttachmentsDir(opts?: ResolveAttachmentsDirOptions): string {
  const env = opts?.env ?? process.env;
  const explicitAttachments = env.LEAF_ATTACHMENTS_DIR?.trim();
  if (explicitAttachments) {
    return path.resolve(explicitAttachments);
  }
  const explicitDataDir = opts?.dataDir?.trim() || env.LEAF_DATA_DIR?.trim();
  if (explicitDataDir) {
    return path.join(path.resolve(explicitDataDir), 'attachments');
  }
  const home =
    opts?.homeDir?.trim() ||
    env.HOME?.trim() ||
    env.USERPROFILE?.trim() ||
    (opts?.env === undefined ? os.homedir() : '');
  if (home) {
    const homeAttachments = path.join(path.resolve(home), '.leaf', 'attachments');
    if (isCreatableWritableDir(homeAttachments)) {
      return homeAttachments;
    }
  }
  const envTmp = opts?.env !== undefined ? (env.TMPDIR?.trim() || env.TMP?.trim() || env.TEMP?.trim()) : undefined;
  const baseTmp = envTmp ? path.resolve(envTmp) : os.tmpdir();
  return path.join(baseTmp, 'leaf-attachments');
}
