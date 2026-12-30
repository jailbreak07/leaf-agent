// Uploaded image dimension inspection, animated GIF detection, screen rendition gate, and tall WebP worker.

import { setImmediate } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { renderScreenImage } from '../../../../platform/src/index.ts';
import { sniffAttachmentImageMime } from './mime-and-extensions.ts';

// Bound the number of large request bodies retained for optional encoding.
// Allow a short bounded wait so small multi-image paste bursts still persist
// `.screen-v2.webp` deterministically without stalling sustained floods.
const MAX_PENDING_UPLOAD_SCREENS = 4;
const UPLOAD_SCREEN_SLOT_WAIT_MS = 2_500;
let pendingScreens = 0;
const pendingScreenWaiters: Array<() => void> = [];

export async function acquireUploadScreenSlot(maxWaitMs = UPLOAD_SCREEN_SLOT_WAIT_MS): Promise<boolean> {
  if (pendingScreens < MAX_PENDING_UPLOAD_SCREENS) {
    pendingScreens++;
    return true;
  }
  if (maxWaitMs <= 0) return false;
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const onSlot = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pendingScreens++;
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const idx = pendingScreenWaiters.indexOf(onSlot);
      if (idx >= 0) pendingScreenWaiters.splice(idx, 1);
      resolve(false);
    }, maxWaitMs);
    timer.unref?.();
    pendingScreenWaiters.push(onSlot);
  });
}

export function releaseUploadScreenSlot(): void {
  pendingScreens = Math.max(0, pendingScreens - 1);
  if (pendingScreens < MAX_PENDING_UPLOAD_SCREENS) {
    const next = pendingScreenWaiters.shift();
    if (next) next();
  }
}

// Only decoders need contiguous bytes. Yield while assembling large images
// and share the storage with the worker instead of cloning it again.
export async function imageBuffer(chunks: Buffer[], size: number): Promise<Buffer> {
  const data = Buffer.from(new SharedArrayBuffer(size));
  let offset = 0;
  let lastYield = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    chunk.copy(data, offset);
    chunks[i] = data.subarray(offset, offset + chunk.length);
    offset += chunk.length;
    if (offset - lastYield >= 512 * 1024) {
      await setImmediate();
      lastYield = offset;
    }
  }
  return data;
}

export async function uploadScreen(data: Buffer, mime: string, id: string): Promise<Buffer | undefined> {
  if (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/webp') return;
  if (!await acquireUploadScreenSlot()) return;
  try {
    const rendered = await renderScreenImage(data, mime, 'screen-v2', id);
    if (rendered?.mimeType === 'image/webp') return Buffer.from(rendered.data, 'base64');
  } finally {
    releaseUploadScreenSlot();
  }
}

export const EXTREME_ASPECT_RATIO = 3;
const TALL_MAX_SHORT_EDGE = 1280;
export const TALL_MAX_LONG_EDGE = 16_383; // WebP maximum single-axis dimension
export const TALL_MAX_PIXELS = 16_000_000;
const TALL_MAX_WEBP_BYTES = 2 * 1024 * 1024; // Well within 3.75 MiB (5 MB base64) model budget

function skipGifSubBlocks(buf: Buffer, pos: number): number {
  let cursor = pos;
  while (cursor < buf.length) {
    const blockLen = buf[cursor++]!;
    if (blockLen === 0) return cursor;
    cursor += blockLen;
    if (cursor > buf.length) return -1;
  }
  return -1;
}

export function isValidMultiFrameGif(buf: Buffer): boolean {
  if (buf.length < 24) return false;
  const sig = buf.subarray(0, 6).toString('ascii');
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return false;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  if (!width || !height || width > 32_768 || height > 32_768) return false;
  const packed = buf[10]!;
  let pos = 13;
  if ((packed & 0x80) !== 0) {
    pos += 3 * (1 << ((packed & 0x07) + 1));
    if (pos >= buf.length) return false;
  }
  let frames = 0;
  while (pos < buf.length) {
    const introducer = buf[pos++]!;
    if (introducer === 0x3b) return frames >= 2;
    if (introducer === 0x21) {
      if (pos >= buf.length) return false;
      pos += 1; // extension label
      pos = skipGifSubBlocks(buf, pos);
      if (pos < 0) return false;
      continue;
    }
    if (introducer === 0x2c) {
      if (pos + 9 > buf.length) return false;
      const imgW = buf.readUInt16LE(pos + 4);
      const imgH = buf.readUInt16LE(pos + 6);
      const imgPacked = buf[pos + 8]!;
      pos += 9;
      if ((imgPacked & 0x80) !== 0) {
        pos += 3 * (1 << ((imgPacked & 0x07) + 1));
        if (pos > buf.length) return false;
      }
      if (pos >= buf.length) return false;
      pos += 1; // LZW minimum code size
      pos = skipGifSubBlocks(buf, pos);
      if (pos < 0) return false;
      if (imgW > 0 && imgH > 0) frames += 1;
      continue;
    }
    return false;
  }
  return false;
}

function hasRotatedExifOrientation(raw: Buffer): boolean {
  const tiff = raw.length >= 14 && raw.toString('ascii', 0, 6) === 'Exif\0\0' ? raw.subarray(6) : raw;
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

export interface InspectedImageDimensions {
  width: number;
  height: number;
  format: string;
  rotated: boolean;
}

export function inspectUploadImageDimensions(bytes: Buffer, mime: string | null): InspectedImageDimensions | null {
  if (mime === 'image/png') {
    if (bytes.length < 33) return null;
    const ihdrLen = bytes.readUInt32BE(8);
    if (ihdrLen < 13 || bytes.toString('ascii', 12, 16) !== 'IHDR' || 8 + 12 + ihdrLen > bytes.length) return null;
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    let rotated = false;
    let offset = 8 + 12 + ihdrLen;
    while (offset + 12 <= bytes.length) {
      const chunkLen = bytes.readUInt32BE(offset);
      const chunkType = bytes.toString('ascii', offset + 4, offset + 8);
      const dataStart = offset + 8;
      const dataEnd = dataStart + chunkLen;
      const nextOffset = dataEnd + 4;
      if (nextOffset > bytes.length) return null;
      if (chunkType === 'acTL') return null; // Leave animated PNG alone
      if (chunkType === 'eXIf' && hasRotatedExifOrientation(bytes.subarray(dataStart, dataEnd))) rotated = true;
      if (chunkType === 'IEND') return width > 0 && height > 0 ? { width, height, format: 'PNG', rotated } : null;
      offset = nextOffset;
    }
    return null;
  }
  if (mime === 'image/jpeg') {
    let dims: [number, number] | null = null;
    let rotated = false;
    for (let i = 2; i + 1 < bytes.length && bytes[i] === 0xff;) {
      const marker = bytes[i + 1]!;
      if (marker === 0xff) { i += 1; continue; }
      if (marker === 0x00) return null;
      if (marker === 0xda || marker === 0xd9) {
        return dims && dims[0] > 0 && dims[1] > 0
          ? { width: dims[0], height: dims[1], format: 'JPEG', rotated }
          : null;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue; }
      if (i + 4 > bytes.length) return null;
      const segSize = bytes.readUInt16BE(i + 2);
      if (segSize < 2 || i + 2 + segSize > bytes.length) return null;
      if (marker === 0xe1 && segSize >= 6 && bytes.toString('ascii', i + 4, i + 8) === 'Exif') {
        if (segSize < 8 || bytes[i + 8] !== 0 || bytes[i + 9] !== 0 ||
            hasRotatedExifOrientation(bytes.subarray(i + 10, i + 2 + segSize))) {
          rotated = true;
        }
      } else if (!dims && (marker === 0xc0 || marker === 0xc1 || marker === 0xc2)) {
        if (segSize < 7) return null;
        dims = [bytes.readUInt16BE(i + 7), bytes.readUInt16BE(i + 5)];
      }
      i += 2 + segSize;
    }
    return null;
  }
  if (mime === 'image/webp') {
    if (bytes.length < 24) return null;
    const riffEnd = 8 + bytes.readUInt32LE(4);
    if (riffEnd < 20 || riffEnd > bytes.length) return null;
    const chunkType = bytes.toString('ascii', 12, 16);
    const chunkSize = bytes.readUInt32LE(16);
    const chunkEnd = 20 + chunkSize;
    if (chunkEnd > riffEnd) return null;
    if (chunkType === 'VP8 ') {
      if (chunkSize < 10 || chunkEnd < 30 || (bytes[20]! & 0x01) !== 0) return null;
      if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
      const width = bytes.readUInt16LE(26) & 0x3fff;
      const height = bytes.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height, format: 'WEBP', rotated: false } : null;
    }
    if (chunkType === 'VP8L') {
      if (chunkSize < 5 || chunkEnd < 25 || bytes[20] !== 0x2f) return null;
      const bits = bytes.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, format: 'WEBP', rotated: false };
    }
    if (chunkType === 'VP8X') {
      if (chunkSize < 10 || chunkEnd < 30) return null;
      const flags = bytes[20]!;
      if ((flags & 0x02) !== 0) return null; // Leave animated WebP alone
      const width = (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1;
      const height = (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1;
      let rotated = false;
      let offset = chunkEnd + (chunkSize & 1);
      while (offset + 8 <= riffEnd) {
        const subType = bytes.toString('ascii', offset, offset + 4);
        const subLen = bytes.readUInt32LE(offset + 4);
        const subEnd = offset + 8 + subLen;
        if (subEnd > riffEnd) return null;
        if (subType === 'ANIM' || subType === 'ANMF') return null;
        if (subType === 'EXIF' && hasRotatedExifOrientation(bytes.subarray(offset + 8, subEnd))) rotated = true;
        offset = subEnd + (subLen & 1);
      }
      return { width, height, format: 'WEBP', rotated };
    }
    return null;
  }
  if (!mime && sniffAttachmentImageMime(bytes) === 'image/bmp' && bytes.length >= 26) {
    const dibHeaderSize = bytes.readUInt32LE(14);
    if (dibHeaderSize >= 40) {
      const width = bytes.readInt32LE(18);
      const height = Math.abs(bytes.readInt32LE(22));
      if (width > 0 && height > 0) return { width, height, format: 'BMP', rotated: false };
    }
  }
  return null;
}

const EXTREME_ASPECT_WEBP_WORKER_SOURCE = `
import { parentPort, workerData } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
try {
  const { ImageMagick, initializeImageMagick, MagickFormat, MagickImageInfo, MagickReadSettings, ResourceLimits } =
    await import(workerData.magickModuleUrl);
  await initializeImageMagick(readFileSync(new URL(workerData.wasmUrl)));
  ResourceLimits.disk = 0n;
  ResourceLimits.memory = 512n * 1024n * 1024n;
  ResourceLimits.width = ResourceLimits.height = 32768n;
  const { bytes, format, maxShortEdge, maxLongEdge, maxPixels, maxBytes } = workerData;
  const input = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const settings = new MagickReadSettings({ format, frameIndex: 0, frameCount: 1 });
  const info = new MagickImageInfo();
  info.read(input, settings);
  if (!info.width || !info.height || info.width * info.height > 50_000_000) {
    parentPort.postMessage(null);
  } else {
    const encoded = ImageMagick.read(input, settings, (image) => {
      image.autoOrient();
      image.strip();
      const origW = image.width;
      const origH = image.height;
      const shortEdge = Math.min(origW, origH);
      const longEdge = Math.max(origW, origH);
      let scale = Math.min(
        1,
        maxShortEdge / shortEdge,
        maxLongEdge / longEdge,
        Math.sqrt(maxPixels / (origW * origH)),
      );
      for (let step = 0; step < 6; step += 1, scale *= 0.85) {
        const targetW = Math.max(1, Math.min(maxLongEdge, Math.round(origW * scale)));
        const targetH = Math.max(1, Math.min(maxLongEdge, Math.round(origH * scale)));
        if (targetW < image.width || targetH < image.height) {
          image.resize(targetW, targetH);
        }
        for (const quality of [86, 74, 62]) {
          image.quality = quality;
          const out = image.write(MagickFormat.WebP, (data) =>
            data.length > 0 && data.length <= maxBytes ? Buffer.from(data) : null);
          if (out) return out;
        }
        if (Math.min(targetW, targetH) <= 256) break;
      }
      return null;
    });
    parentPort.postMessage(encoded);
  }
} catch {
  parentPort.postMessage(null);
}
`;

let tallImageConversion = Promise.resolve();

export function encodeExtremeAspectWebp(bytes: Buffer, format: string): Promise<Buffer | null> {
  const run = async (): Promise<Buffer | null> => {
    const magickModuleUrl = import.meta.resolve('@imagemagick/magick-wasm');
    const wasmUrl = import.meta.resolve('@imagemagick/magick-wasm/magick.wasm');
    const worker = new Worker(EXTREME_ASPECT_WEBP_WORKER_SOURCE, {
      eval: true,
      execArgv: [],
      workerData: {
        bytes,
        format,
        magickModuleUrl,
        wasmUrl,
        maxShortEdge: TALL_MAX_SHORT_EDGE,
        maxLongEdge: TALL_MAX_LONG_EDGE,
        maxPixels: TALL_MAX_PIXELS,
        maxBytes: TALL_MAX_WEBP_BYTES,
      },
    });
    const watchdog = setTimeout(() => void worker.terminate(), 15_000);
    watchdog.unref?.();
    try {
      const result = await new Promise<Uint8Array | null>((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
        worker.once('exit', (code) => reject(new Error(`Tall image worker exited with ${code}`)));
      });
      return result ? Buffer.from(result) : null;
    } catch {
      return null;
    } finally {
      clearTimeout(watchdog);
      await worker.terminate().catch(() => {});
    }
  };
  const next = tallImageConversion.then(run);
  tallImageConversion = next.then(() => {}, () => {});
  return next;
}
