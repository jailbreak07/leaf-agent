// Upload MIME sniffing, extension policy, inline CSP constants, and metadata schema.

import path from 'node:path';
import { sniffImageMagicMime } from '../../../../platform/src/index.ts';

export const SAFE_FILE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
export const SAFE_IMAGE_BLOB_RE = /^[a-f0-9]{64}$/i;
export const MAX_ATTACHMENT_IMAGE_BYTES = 15 * 1024 * 1024;
export const MAX_ATTACHMENT_FILE_BYTES = 30 * 1024 * 1024;
export const MAX_UPLOAD_META_BYTES = 16 * 1024;
const BMP_DIB_HEADER_SIZES = new Set([12, 16, 40, 52, 56, 64, 108, 124]);
const VALID_MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;

// Safe non-executable source, config, style, and patch text extensions.
// Active web/shell/executable extensions (.html/.svg/.js/.sh/.bash/.zsh/.php/.exe/etc.) remain .bin.
const SOURCE_TEXT_EXTS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.jsx', '.mjs', '.cjs',
  '.py', '.rs', '.go', '.java', '.kt', '.kts', '.rb', '.swift', '.cs', '.scala', '.dart', '.lua', '.r', '.zig',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx', '.m', '.mm',
  '.css', '.scss', '.sass', '.less', '.vue', '.svelte',
  '.sql', '.graphql', '.gql', '.proto', '.prisma',
  '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.properties', '.xml', '.jsonc', '.json5', '.jsonl', '.ndjson',
  '.patch', '.diff', '.log', '.mdx', '.rst', '.tex', '.tf', '.hcl', '.cmake', '.gradle', '.mk', '.example',
]);
const ZIP_OFFICE_EXTS = new Set(['.xlsx', '.docx', '.pptx', '.ods', '.odt', '.odp']);
const OFFICE_DOC_EXTS = new Set([...ZIP_OFFICE_EXTS, '.xls', '.doc', '.ppt', '.rtf', '.tsv']);
const MEDIA_DISK_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4a', '.mp3', '.wav']);
export const SAFE_DISK_EXTS = new Set([
  ...SOURCE_TEXT_EXTS,
  ...OFFICE_DOC_EXTS,
  ...MEDIA_DISK_EXTS,
  '.png', '.jpg', '.webp', '.gif', '.bmp', '.avif', '.pdf', '.txt', '.md', '.csv', '.json', '.zip',
]);
export const MIME_TO_EXT: Readonly<Record<string, string>> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/webp': '.webp',
  'image/gif': '.gif', 'image/bmp': '.bmp', 'image/avif': '.avif', 'application/pdf': '.pdf',
  'text/plain': '.txt', 'text/markdown': '.md', 'text/csv': '.csv', 'text/tab-separated-values': '.tsv',
  'application/json': '.json', 'application/zip': '.zip',
  'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov',
  'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/mpeg': '.mp3', 'audio/mp3': '.mp3',
  'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/wave': '.wav',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.oasis.opendocument.spreadsheet': '.ods',
  'application/vnd.oasis.opendocument.text': '.odt',
  'application/vnd.oasis.opendocument.presentation': '.odp',
  'application/rtf': '.rtf',
  'text/rtf': '.rtf',
};
const ZIP_CONTAINER_MIMES = new Set(['application/zip', 'application/x-zip-compressed']);
export const GENERIC_BINARY_MIMES = new Set(['application/octet-stream', 'binary/octet-stream']);
const MEDIA_MAGIC_MIMES = new Set([
  'video/mp4', 'video/webm', 'video/quicktime',
  'audio/mp4', 'audio/x-m4a', 'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/wave',
]);
const ISO_BMFF_MP4_BRANDS = new Set([
  'isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'hvc1', 'hev1',
  'M4V ', 'f4v ', 'mmp4', 'msnv', 'dash', 'cmfc', '3gp4', '3gp5', '3gp6',
]);
export const UPLOAD_MEDIA_INLINE_CSP =
  "sandbox; default-src 'none'; media-src 'self' blob:; img-src 'self' data:; style-src 'unsafe-inline'";
export const UPLOAD_PDF_INLINE_CSP =
  "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'self'; frame-ancestors 'self'";
export const MAGIC_REQUIRED_MIMES = new Set(['application/pdf', ...MEDIA_MAGIC_MIMES]);
export const SAFE_INLINE_MIMES = new Set([
  'image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif', 'image/bmp', 'image/avif',
  'application/pdf', 'text/plain',
  ...MEDIA_MAGIC_MIMES,
]);

export interface StoredUploadMeta {
  id: string;
  name: string;
  mime: string;
  ext?: string;
  size: number;
  createdAt: number;
}

export function sniffAttachmentImageMime(buf: Buffer): string | null {
  // File uploads and existing attachments also support browser-only previews.
  const modelMime = sniffImageMagicMime(buf);
  if (modelMime) return modelMime;
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const major = buf.subarray(8, 12).toString('ascii');
    if (major === 'avif' || major === 'avis') return 'image/avif';
    const boxSize = Math.min(buf.readUInt32BE(0) || 32, buf.length, 64);
    for (let off = 16; off + 4 <= boxSize; off += 4) {
      const brand = buf.subarray(off, off + 4).toString('ascii');
      if (brand === 'avif' || brand === 'avis') return 'image/avif';
    }
  }
  if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    const fileSize = buf.readUInt32LE(2);
    const reserved1 = buf.readUInt16LE(6);
    const reserved2 = buf.readUInt16LE(8);
    const pixelOffset = buf.readUInt32LE(10);
    const dibHeaderSize = buf.readUInt32LE(14);
    const minDataOffset = 14 + dibHeaderSize;
    if (
      reserved1 === 0 &&
      reserved2 === 0 &&
      BMP_DIB_HEADER_SIZES.has(dibHeaderSize) &&
      fileSize >= minDataOffset &&
      pixelOffset >= minDataOffset &&
      pixelOffset <= fileSize
    ) {
      return 'image/bmp';
    }
  }
  return null;
}

export function sniffUploadMagicMime(buf: Buffer): string | null {
  const imageMime = sniffAttachmentImageMime(buf);
  if (imageMime) return imageMime;
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === '%PDF') return 'application/pdf';
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm';
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const major = buf.subarray(8, 12).toString('ascii');
    if (major === 'qt  ') return 'video/quicktime';
    if (major === 'M4A ' || major === 'M4B ') return 'audio/mp4';
    const boxSize = Math.min(buf.readUInt32BE(0) || 32, buf.length, 64);
    let hasQt = false;
    let hasM4a = false;
    let hasMp4 = ISO_BMFF_MP4_BRANDS.has(major);
    for (let off = 16; off + 4 <= boxSize; off += 4) {
      const brand = buf.subarray(off, off + 4).toString('ascii');
      if (brand === 'qt  ') hasQt = true;
      else if (brand === 'M4A ' || brand === 'M4B ') hasM4a = true;
      else if (ISO_BMFF_MP4_BRANDS.has(brand)) hasMp4 = true;
    }
    if (hasM4a) return 'audio/mp4';
    if (hasQt && !hasMp4) return 'video/quicktime';
    if (hasMp4) return 'video/mp4';
  }
  if (buf.length >= 8) {
    const atom = buf.subarray(4, 8).toString('ascii');
    if ((atom === 'moov' || atom === 'wide') && buf.readUInt32BE(0) >= 8) return 'video/quicktime';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WAVE') {
    return 'audio/wav';
  }
  if (
    (buf.length >= 3 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) ||
    (buf.length >= 2 && buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0 && (buf[1]! & 0x18) !== 0x08 && (buf[1]! & 0x06) !== 0x00)
  ) {
    return 'audio/mpeg';
  }
  return null;
}

export function resolveUploadExtension(mime: string, fileName: string | undefined, buf: Buffer, imageOnly = false): string {
  const magic = sniffUploadMagicMime(buf);
  const mimeKey = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  const rawExt = fileName ? path.extname(fileName).toLowerCase() : '';
  if (!imageOnly && magic === 'video/mp4') {
    if (mimeKey === 'audio/mp4' || mimeKey === 'audio/x-m4a' || rawExt === '.m4a') return '.m4a';
    if (mimeKey === 'video/quicktime' && rawExt === '.mov') return '.mov';
  }
  if (magic && (!imageOnly || magic.startsWith('image/')) && Object.hasOwn(MIME_TO_EXT, magic)) return MIME_TO_EXT[magic]!;
  if (!imageOnly && !magic && (MEDIA_MAGIC_MIMES.has(mimeKey) || MEDIA_DISK_EXTS.has(rawExt))) return '.bin';
  if (!imageOnly && mimeKey === 'text/plain' && SOURCE_TEXT_EXTS.has(rawExt)) return rawExt;
  if (!imageOnly && ZIP_CONTAINER_MIMES.has(mimeKey) && ZIP_OFFICE_EXTS.has(rawExt)) return rawExt;
  if (Object.hasOwn(MIME_TO_EXT, mimeKey)) return MIME_TO_EXT[mimeKey]!;
  const normExt = rawExt === '.jpeg' ? '.jpg' : rawExt;
  return SAFE_DISK_EXTS.has(normExt) ? normExt : '.bin';
}

export function normalizeMime(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const base = raw.split(';')[0]?.trim().toLowerCase() ?? '';
  return base && VALID_MIME_RE.test(base) ? base : fallback;
}
