import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sniffImageMagicMime } from '../../../platform/src/model-image.ts';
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

