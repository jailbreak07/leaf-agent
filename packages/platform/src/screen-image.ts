import { createHash } from 'node:crypto';
import { resizeInWorker, type RenderedImage } from './screen-image-worker.ts';
import { MAX_UPLOADED_IMAGE_BYTES, sniffImageMagicMime } from './model-image.ts';

const MAX_EDGE = 1568;
const MAX_BYTES = 500 * 1024;
export type ScreenImageProfile = 'screen-v1' | 'screen-v2';

// Parse TIFF IFD0 tag 0x0112 (Orientation). Returns false when absent or upright (0/1),
// and true when rotated/mirrored (2..8) or when TIFF structure is malformed/truncated.
function hasRotatedExifOrientation(raw: Buffer): boolean {
  const tiff =
    raw.length >= 14 && raw.toString('ascii', 0, 6) === 'Exif\0\0'
      ? raw.subarray(6)
      : raw;
  if (tiff.length < 8) return true;
  const b0 = tiff[0];
  const b1 = tiff[1];
  let le: boolean;
  if (b0 === 0x49 && b1 === 0x49) le = true;
  else if (b0 === 0x4d && b1 === 0x4d) le = false;
  else return true;

  const u16 = (off: number) => (le ? tiff.readUInt16LE(off) : tiff.readUInt16BE(off));
  const u32 = (off: number) => (le ? tiff.readUInt32LE(off) : tiff.readUInt32BE(off));

  if (u16(2) !== 0x002a) return true;
  const ifdOffset = u32(4);
  if (ifdOffset < 8 || ifdOffset + 2 > tiff.length) return true;
  const entryCount = u16(ifdOffset);
  if (ifdOffset + 2 + entryCount * 12 > tiff.length) return true;

  for (let i = 0; i < entryCount; i += 1) {
    const entryOffset = ifdOffset + 2 + i * 12;
    if (u16(entryOffset) !== 0x0112) continue;
    const type = u16(entryOffset + 2);
    const count = u32(entryOffset + 4);
    if (type !== 3 || count !== 1) return true;
    const orientation = u16(entryOffset + 8);
    return orientation !== 0 && orientation !== 1;
  }
  return false;
}

function pngDimensions(bytes: Buffer, screen = true): [number, number] | null {
  if (bytes.length < 33) return null;
  const ihdrLen = bytes.readUInt32BE(8);
  if (ihdrLen < 13 || bytes.toString('ascii', 12, 16) !== 'IHDR' || 8 + 12 + ihdrLen > bytes.length) {
    return null;
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  let offset = 8 + 12 + ihdrLen;
  while (offset + 12 <= bytes.length) {
    const chunkLen = bytes.readUInt32BE(offset);
    const chunkType = bytes.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLen;
    const nextOffset = dataEnd + 4;
    if (nextOffset > bytes.length) return null;
    if (screen && chunkType === 'acTL') return null;
    if (screen && chunkType === 'eXIf' && hasRotatedExifOrientation(bytes.subarray(dataStart, dataEnd))) {
      return null;
    }
    if (chunkType === 'IEND') return [width, height];
    offset = nextOffset;
  }
  return null;
}

function jpegDimensions(bytes: Buffer, screen = true): [number, number] | null {
  let dims: [number, number] | null = null;
  for (let i = 2; i + 1 < bytes.length && bytes[i] === 0xff;) {
    const marker = bytes[i + 1]!;
    if (marker === 0xff) { i += 1; continue; }
    if (marker === 0x00) return null;
    if (marker === 0xda || marker === 0xd9) return dims;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2;
      continue;
    }
    if (i + 4 > bytes.length) return null;
    const size = bytes.readUInt16BE(i + 2);
    if (size < 2 || i + 2 + size > bytes.length) return null;
    if (screen && marker === 0xe1 && size >= 6 && bytes.toString('ascii', i + 4, i + 8) === 'Exif') {
      if (size < 8 || bytes[i + 8] !== 0 || bytes[i + 9] !== 0) return null;
      if (hasRotatedExifOrientation(bytes.subarray(i + 10, i + 2 + size))) return null;
    } else if (!dims && (marker === 0xc0 || marker === 0xc1 || marker === 0xc2)) {
      if (size < 7) return null;
      dims = [bytes.readUInt16BE(i + 7), bytes.readUInt16BE(i + 5)];
    }
    i += 2 + size;
  }
  return dims;
}

function webpDimensions(bytes: Buffer, screen = true): [number, number] | null {
  if (bytes.length < 24) return null;
  const riffEnd = 8 + bytes.readUInt32LE(4);
  if (riffEnd < 20 || riffEnd > bytes.length) return null;
  const chunkType = bytes.toString('ascii', 12, 16);
  const chunkSize = bytes.readUInt32LE(16);
  const chunkEnd = 20 + chunkSize;
  if (chunkEnd > riffEnd) return null;

  if (chunkType === 'VP8 ') {
    if (chunkSize < 10 || chunkEnd < 30) return null;
    if ((bytes[20]! & 0x01) !== 0) return null;
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
  }
  if (chunkType === 'VP8L') {
    if (chunkSize < 5 || chunkEnd < 25 || bytes[20] !== 0x2f) return null;
    const bits = bytes.readUInt32LE(21);
    return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
  }
  if (chunkType === 'VP8X') {
    if (chunkSize < 10 || chunkEnd < 30) return null;
    const flags = bytes[20]!;
    if (screen && (flags & 0x02) !== 0) return null; // Animated WebP
    const width = (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1;
    const height = (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1;
    let offset = chunkEnd + (chunkSize & 1);
    while (offset + 8 <= riffEnd) {
      const subType = bytes.toString('ascii', offset, offset + 4);
      const subLen = bytes.readUInt32LE(offset + 4);
      const subEnd = offset + 8 + subLen;
      if (subEnd > riffEnd) return null;
      if (screen && (subType === 'ANIM' || subType === 'ANMF')) return null;
      if (screen && subType === 'EXIF' && hasRotatedExifOrientation(bytes.subarray(offset + 8, subEnd))) {
        return null;
      }
      offset = subEnd + (subLen & 1);
    }
    return [width, height];
  }
  return null;
}

// Inspect dimensions before the WASM decoder allocates pixels. Leave animated
// images and camera photos with rotated EXIF orientation alone.
function dimensions(bytes: Buffer, mime: string, screen = true): [number, number] | null {
  if (bytes.length < 24 || sniffImageMagicMime(bytes) !== mime) return null;
  if (mime === 'image/png') return pngDimensions(bytes, screen);
  if (mime === 'image/jpeg') return jpegDimensions(bytes, screen);
  if (mime === 'image/webp') return webpDimensions(bytes, screen);
  return null;
}

// Only derived bytes live here (at most 32 x 500 KiB before base64). Always
// authorize and read the original before looking up its digest. The persisted
// profile and pinned codec reproduce the same bytes on eviction or restart.
const cache = new Map<string, Promise<RenderedImage | null>>();
// Decode at most two full-resolution frames at once, including concurrent uploads.
const lanes = [Promise.resolve(), Promise.resolve()];
let lane = 0;

export async function renderScreenImage(
  bytes: Buffer, mimeType: string, profile: ScreenImageProfile = 'screen-v2',
  // Only pass a digest computed locally over these exact bytes.
  verifiedSha256?: string,
): Promise<RenderedImage | null> {
  if ((mimeType !== 'image/png' && mimeType !== 'image/jpeg' && mimeType !== 'image/webp') || bytes.length > MAX_UPLOADED_IMAGE_BYTES) return null;
  if (profile === 'screen-v2' && bytes.length < 96 * 1024) return null;
  const [width, height] = dimensions(bytes, mimeType) ?? [];
  if (!width || !height || width * height > 24_000_000 || Math.max(width, height) > 32768) return null;
  if ((profile === 'screen-v1' || mimeType === 'image/jpeg' || mimeType === 'image/webp') &&
      Math.max(width, height) <= MAX_EDGE && bytes.length <= MAX_BYTES) return null;

  const key = profile + ':' + (verifiedSha256 ?? createHash('sha256').update(bytes).digest('hex'));
  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  const slot = lane++ % lanes.length;
  const result = lanes[slot]!.then(() => resizeInWorker(bytes, mimeType, MAX_EDGE, MAX_BYTES, profile)).catch(() => null);
  lanes[slot] = result.then(() => {});
  cache.set(key, result);
  if (cache.size > 32) cache.delete(cache.keys().next().value!);
  return result;
}

// Keep the persisted image and model budgets independent of raw HTTP ingress.
// Only allow raster decoders selected by magic bytes, never client MIME or paths.
export const MAX_RAW_IMAGE_BYTES = 64 * 1024 * 1024;

// For uploads without a screen rendition, check both the base64 budget and
// pixel dimensions. Let the converter try incomplete/unfamiliar headers before
// rejecting them. Merely matching a PNG/JPEG/GIF/WebP signature is insufficient.
export const MAX_MODEL_IMAGE_BASE64_BYTES = 5_000_000;
export function needsUploadNormalization(bytes: Buffer, mime: string): boolean {
  if (4 * Math.ceil(bytes.length / 3) > MAX_MODEL_IMAGE_BASE64_BYTES) return true;
  if (mime === 'image/gif') {
    if (bytes.length < 24 || !bytes.includes(0x3b)) return true;
    const width = bytes.readUInt16LE(6), height = bytes.readUInt16LE(8);
    return !width || !height || Math.max(width, height) > 2048;
  }
  const [width, height] = dimensions(bytes, mime, false) ?? [];
  return !width || !height || Math.max(width, height) > 2048;
}

function rasterFormat(bytes: Buffer): string | null {
  const mime = sniffImageMagicMime(bytes);
  if (mime) return mime.slice(6).toUpperCase();
  if (bytes.length < 12) return null;
  if (bytes.readUInt16LE(0) === 0x4d42) return 'BMP';
  const prefix = bytes.readUInt32BE(0);
  if (prefix === 0x49492a00 || prefix === 0x4d4d002a) return 'TIFF';
  if (prefix === 0x00000100 && bytes.readUInt16LE(4) > 0) return 'ICO';
  if (bytes.toString('latin1', 4, 8) === 'ftyp') {
    const end = Math.min(prefix || bytes.length, bytes.length, 64);
    for (let i = 8; i + 4 <= end; i += i === 8 ? 8 : 4) {
      const brand = bytes.toString('latin1', i, i + 4);
      if (brand === 'avif' || brand === 'avis') return 'AVIF';
      if (/^(?:hei[csx]|hev[csx]|mif1|msf1)$/.test(brand)) return 'HEIC';
    }
  }
  return null;
}

// Conversion may require decoding an entire camera frame. Serialize that work
// and keep it separate from deterministic screen-v1/v2 history replay.
let conversion = Promise.resolve();
export async function normalizeUploadImage(bytes: Buffer): Promise<RenderedImage | null> {
  if (bytes.length > MAX_RAW_IMAGE_BYTES) return null;
  const format = rasterFormat(bytes);
  if (!format) return null;
  const result = conversion.then(() => resizeInWorker(bytes, format, MAX_EDGE, MAX_BYTES, 'normalize'));
  conversion = result.then(() => {}, () => {});
  return result;
}
