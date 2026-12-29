import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { crc32 } from 'node:zlib';
import { PhotonImage } from '@silvia-odwyer/photon-node';
import { readLocalImageSafely } from '../src/pi-core/local-image-reader.ts';
import { toPiMessages } from '../src/pi-core/provider-adapter.ts';
import { renderScreenImage } from '../../harness/src/index.ts';
import { SCREEN_IMAGE_SUFFIX } from '../../platform/src/index.ts';

function buildTiffExif(orientation: number | null, endian: 'LE' | 'BE' = 'LE'): Buffer {
  const le = endian === 'LE';
  const w16 = (b: Buffer, off: number, val: number) => (le ? b.writeUInt16LE(val, off) : b.writeUInt16BE(val, off));
  const w32 = (b: Buffer, off: number, val: number) => (le ? b.writeUInt32LE(val, off) : b.writeUInt32BE(val, off));
  // IFD0: XResolution (0x011a, RATIONAL) + optional Orientation (0x0112, SHORT)
  const count = orientation === null ? 1 : 2;
  const ifdSize = 2 + count * 12 + 4;
  const buf = Buffer.alloc(8 + ifdSize + 8);
  buf.write(le ? 'II' : 'MM', 0, 'ascii');
  w16(buf, 2, 0x002a);
  w32(buf, 4, 8);
  w16(buf, 8, count);
  let off = 10;
  // Entry 0: XResolution (144/1 DPI, like macOS Retina screencapture)
  w16(buf, off, 0x011a);
  w16(buf, off + 2, 5);
  w32(buf, off + 4, 1);
  w32(buf, off + 8, 8 + ifdSize);
  off += 12;
  if (orientation !== null) {
    w16(buf, off, 0x0112);
    w16(buf, off + 2, 3);
    w32(buf, off + 4, 1);
    w16(buf, off + 8, orientation);
    off += 12;
  }
  w32(buf, off, 0);
  w32(buf, 8 + ifdSize, 144);
  w32(buf, 8 + ifdSize + 4, 1);
  return buf;
}

function insertPngChunkBeforeIend(png: Buffer, type: string, payload: Buffer): Buffer {
  const iendOffset = png.length - 12;
  const chunk = Buffer.alloc(12 + payload.length);
  chunk.writeUInt32BE(payload.length, 0);
  chunk.write(type, 4, 'ascii');
  payload.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + payload.length)), 8 + payload.length);
  return Buffer.concat([png.subarray(0, iendOffset), chunk, png.subarray(iendOffset)]);
}

function insertJpegExifBeforeSof(jpeg: Buffer, tiff: Buffer): Buffer {
  const exifPayload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff]);
  const app1 = Buffer.alloc(4 + exifPayload.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(exifPayload.length + 2, 2);
  exifPayload.copy(app1, 4);
  return Buffer.concat([jpeg.subarray(0, 2), app1, jpeg.subarray(2)]);
}

function makePatternPixels(width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height * 4);
  let value = 0x12345678;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
      const idx = (y * width + x) * 4;
      pixels[idx] = ((x * 7) ^ (value >>> 24)) & 0xff;
      pixels[idx + 1] = ((y * 5) ^ (value >>> 16)) & 0xff;
      pixels[idx + 2] = ((x + y) ^ (value >>> 8)) & 0xff;
      pixels[idx + 3] = 255;
    }
  }
  return pixels;
}

async function encodeWebp(pixels: Uint8Array, width: number, height: number, opts: Record<string, unknown>): Promise<Buffer> {
  const { default: createModule } = await import('@jsquash/webp/codec/enc/webp_enc.js');
  const { defaultOptions } = await import('@jsquash/webp/meta.js');
  const wasmBinary = fs.readFileSync(new URL(import.meta.resolve('@jsquash/webp/codec/enc/webp_enc.wasm')));
  const codec = await createModule({ wasmBinary });
  return Buffer.from(codec.encode(pixels, width, height, { ...defaultOptions, ...opts }));
}

function wrapWebpVp8x(innerWebp: Buffer, width: number, height: number, flags: number, extraChunks: Array<{ type: string; data: Buffer }> = []): Buffer {
  const innerChunk = innerWebp.subarray(12);
  const vp8xPayload = Buffer.alloc(10);
  vp8xPayload[0] = flags;
  const w = width - 1;
  const h = height - 1;
  vp8xPayload[4] = w & 0xff;
  vp8xPayload[5] = (w >> 8) & 0xff;
  vp8xPayload[6] = (w >> 16) & 0xff;
  vp8xPayload[7] = h & 0xff;
  vp8xPayload[8] = (h >> 8) & 0xff;
  vp8xPayload[9] = (h >> 16) & 0xff;
  const mkChunk = (type: string, data: Buffer) => {
    const hdr = Buffer.alloc(8);
    hdr.write(type, 0, 'ascii');
    hdr.writeUInt32LE(data.length, 4);
    const pad = data.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0);
    return Buffer.concat([hdr, data, pad]);
  };
  const body = Buffer.concat([
    Buffer.from('WEBP', 'ascii'),
    mkChunk('VP8X', vp8xPayload),
    innerChunk,
    innerChunk.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0),
    ...extraChunks.map((c) => mkChunk(c.type, c.data)),
  ]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

it('preserves legacy pixels, reuses the first rendition and rechecks local access on every replay', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-image-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'screen.png');
  const screenshot = new PhotonImage(new Uint8Array(2048 * 128 * 4).fill(128), 2048, 128);
  const png = Buffer.from(screenshot.get_bytes());
  screenshot.free();
  fs.writeFileSync(file, png);
  const legacy = { localPath: file };
  const fresh = { ...legacy, imageProfile: 'screen-v1' as const };
  const messages = [{ role: 'user' as const, content: 'test', attachments: [legacy, fresh] }];
  const blocks = async () => (await toPiMessages(messages, 'openai-responses', 'openai', 'gpt-5',
    { LEAF_ATTACHMENTS_DIR: dir }))[0]!.content as Array<{ data?: string; mimeType?: string }>;
  const first = await blocks();
  assert.equal(first[1].data, png.toString('base64'));
  assert.equal(first[2].mimeType, 'image/png');
  assert.notEqual(first[2].data, first[1].data);
  const cached = await renderScreenImage(png, 'image/png', 'screen-v1');
  assert.ok(cached);
  assert.equal(await renderScreenImage(png, 'image/png', 'screen-v1'), cached);
  assert.equal(await renderScreenImage(png, 'image/png'), null);
  assert.equal(first[2].data, cached.data);
  assert.deepEqual(await blocks(), first);
  fs.unlinkSync(file);
  assert.equal((await blocks()).length, 1);
});

it('renders new screenshots below the v1 threshold once, without changing v1 or bypassing local authorization', async t => {
  const png = fs.readFileSync(new URL('../../../apps/console/e2e/golden/01-overview-3pane.png', import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-v2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'om_feishu.png');
  fs.writeFileSync(file, png);
  const env = { LEAF_ATTACHMENTS_DIR: dir };
  const legacy = { type: 'image' as const, localPath: file, imageProfile: 'screen-v1' as const };
  const fresh = { ...legacy, imageProfile: 'screen-v2' as const };
  const messages = [{ role: 'user' as const, content: 'test', attachments: [legacy, fresh] }];
  const blocks = async () => (await toPiMessages(messages, 'anthropic-messages', 'anthropic', 'test', env))[0]!.content as
    Array<{ data?: string; mimeType?: string }>;
  const first = await blocks();
  assert.equal(first[1].data, png.toString('base64'));
  assert.equal(first[2].mimeType, 'image/webp');
  const reduced = Buffer.from(first[2].data!, 'base64');
  assert.ok(reduced.length < png.length * 0.65);
  const frame = PhotonImage.new_from_byteslice(reduced);
  assert.deepEqual([frame.get_width(), frame.get_height()], [1440, 900]);
  frame.free();
  assert.equal((await renderScreenImage(png, 'image/png'))?.data, first[2].data);
  assert.deepEqual(await blocks(), first);
  fs.unlinkSync(file);
  assert.equal((await blocks()).length, 1);
});

it('leaves animated, oriented, corrupt and already compressed sources alone', async () => {
  const png = fs.readFileSync(new URL('../../../apps/console/e2e/golden/01-overview-3pane.png', import.meta.url));
  // Real APNG acTL chunk and rotated/corrupt eXIf chunks must be skipped
  const apng = insertPngChunkBeforeIend(png, 'acTL', Buffer.alloc(8));
  assert.equal(await renderScreenImage(apng, 'image/png'), null);
  const rotatedPng = insertPngChunkBeforeIend(png, 'eXIf', buildTiffExif(6, 'LE'));
  assert.equal(await renderScreenImage(rotatedPng, 'image/png'), null);
  const corruptExifPng = insertPngChunkBeforeIend(png, 'eXIf', Buffer.from('BAD!'));
  assert.equal(await renderScreenImage(corruptExifPng, 'image/png'), null);
  assert.equal(await renderScreenImage(png.subarray(0, 100_000), 'image/png'), null);
  for (const type of ['image/gif', 'image/webp', 'image/svg+xml']) {
    assert.equal(await renderScreenImage(png, type), null);
  }
  const frame = PhotonImage.new_from_byteslice(png);
  const jpg = Buffer.from(frame.get_bytes_jpeg(80));
  frame.free();
  assert.equal(await renderScreenImage(jpg, 'image/jpeg'), null);
});

it('compresses macOS Retina PNG with eXIf Orientation=1 and EXIF Orientation=1 JPEG before SOF0, while skipping Orientation=6', async () => {
  // 1. Synthetic macOS Retina PNG (2400x1500) with eXIf Orientation=1 (both LE and BE) + 144 DPI
  const retinaPixels = makePatternPixels(2400, 1500);
  const retinaImg = new PhotonImage(retinaPixels, 2400, 1500);
  const rawRetinaPng = Buffer.from(retinaImg.get_bytes());
  const rawLargeJpg = Buffer.from(retinaImg.get_bytes_jpeg(92));
  retinaImg.free();
  assert.ok(rawRetinaPng.length > 500 * 1024);
  assert.ok(rawLargeJpg.length > 96 * 1024);

  for (const endian of ['LE', 'BE'] as const) {
    const macRetinaPng = insertPngChunkBeforeIend(rawRetinaPng, 'eXIf', buildTiffExif(1, endian));
    const renderedPng = await renderScreenImage(macRetinaPng, 'image/png');
    assert.ok(renderedPng, `expected macOS Retina PNG (${endian} eXIf Orientation=1) to compress`);
    assert.equal(renderedPng.mimeType, 'image/webp');
    const outBytes = Buffer.from(renderedPng.data, 'base64');
    assert.ok(outBytes.length <= 500 * 1024);
    const decoded = PhotonImage.new_from_byteslice(outBytes);
    assert.ok(Math.max(decoded.get_width(), decoded.get_height()) <= 1568);
    decoded.free();
  }

  // Rotated PNG (Orientation=6) MUST be skipped
  const rotatedRetinaPng = insertPngChunkBeforeIend(rawRetinaPng, 'eXIf', buildTiffExif(6, 'BE'));
  assert.equal(await renderScreenImage(rotatedRetinaPng, 'image/png'), null);

  // 2. JPEG with 0xFFE1 Exif\0\0 BEFORE SOF0 (Orientation=1 and absent Orientation) compresses
  for (const orientation of [1, null] as const) {
    const exifJpg = insertJpegExifBeforeSof(rawLargeJpg, buildTiffExif(orientation, 'LE'));
    const renderedJpg = await renderScreenImage(exifJpg, 'image/jpeg');
    assert.ok(renderedJpg, `expected JPEG with 0xFFE1 before SOF0 (Orientation=${orientation}) to compress`);
    assert.equal(renderedJpg.mimeType, 'image/webp');
    const outBytes = Buffer.from(renderedJpg.data, 'base64');
    assert.ok(outBytes.length <= 500 * 1024);
    const decoded = PhotonImage.new_from_byteslice(outBytes);
    assert.ok(Math.max(decoded.get_width(), decoded.get_height()) <= 1568);
    decoded.free();
  }

  // JPEG with 0xFFE1 Orientation=6 MUST be skipped
  const rotatedJpg = insertJpegExifBeforeSof(rawLargeJpg, buildTiffExif(6, 'LE'));
  assert.equal(await renderScreenImage(rotatedJpg, 'image/jpeg'), null);
});

it('compresses large static image/webp (VP8, VP8L, VP8X), skips animated/rotated/already-small WebP, and resolves .screen-v2.webp in local-image-reader', async (t) => {
  const largePixels = makePatternPixels(2048, 1280);
  const largeLossyWebp = await encodeWebp(largePixels, 2048, 1280, { quality: 96 });
  const largeLosslessWebp = await encodeWebp(largePixels, 2048, 1280, { lossless: 1 });
  assert.equal(largeLossyWebp.subarray(12, 16).toString('ascii'), 'VP8 ');
  assert.equal(largeLosslessWebp.subarray(12, 16).toString('ascii'), 'VP8L');
  assert.ok(largeLossyWebp.length > 96 * 1024);
  assert.ok(largeLosslessWebp.length > 96 * 1024);

  // 1. VP8 (lossy), VP8L (lossless), and VP8X (EXIF Orientation=1) all compress cleanly
  const vp8xUpright = wrapWebpVp8x(largeLossyWebp, 2048, 1280, 0x08, [{ type: 'EXIF', data: buildTiffExif(1, 'LE') }]);
  for (const [label, buf] of [
    ['VP8', largeLossyWebp],
    ['VP8L', largeLosslessWebp],
    ['VP8X+EXIF(1)', vp8xUpright],
  ] as const) {
    const rendered = await renderScreenImage(buf, 'image/webp');
    assert.ok(rendered, `expected large ${label} WebP to compress`);
    assert.equal(rendered.mimeType, 'image/webp');
    const outBytes = Buffer.from(rendered.data, 'base64');
    assert.ok(outBytes.length <= 500 * 1024);
    assert.ok(outBytes.length < buf.length);
    const decoded = PhotonImage.new_from_byteslice(outBytes);
    assert.ok(Math.max(decoded.get_width(), decoded.get_height()) <= 1568);
    decoded.free();
  }

  // 2. Animated WebP (VP8X animation bit 0x02) and rotated EXIF WebP (Orientation=6) MUST return null
  const animatedWebp = wrapWebpVp8x(largeLossyWebp, 2048, 1280, 0x02);
  assert.equal(await renderScreenImage(animatedWebp, 'image/webp'), null);
  const rotatedWebp = wrapWebpVp8x(largeLossyWebp, 2048, 1280, 0x08, [{ type: 'EXIF', data: buildTiffExif(6, 'LE') }]);
  assert.equal(await renderScreenImage(rotatedWebp, 'image/webp'), null);

  // 3. Already-small <=1568px <=500KiB WebP short-circuits to null
  const smallPixels = makePatternPixels(1024, 640);
  const smallWebp = await encodeWebp(smallPixels, 1024, 640, { quality: 80 });
  assert.ok(smallWebp.length <= 500 * 1024);
  assert.equal(await renderScreenImage(smallWebp, 'image/webp'), null);

  // 4. local-image-reader prefers .screen-v2.webp sibling for uploaded <sha256>.webp
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'screen-webp-reader-')));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const imagesDir = path.join(tmpDir, 'images');
  fs.mkdirSync(imagesDir, { recursive: true });
  const hash = createHash('sha256').update(largeLosslessWebp).digest('hex');
  const origPath = path.join(imagesDir, `${hash}.webp`);
  const screenPath = path.join(imagesDir, `${hash}${SCREEN_IMAGE_SUFFIX}`);
  fs.writeFileSync(origPath, largeLosslessWebp);
  const rendered = await renderScreenImage(largeLosslessWebp, 'image/webp', 'screen-v2', hash);
  assert.ok(rendered);
  fs.writeFileSync(screenPath, Buffer.from(rendered.data, 'base64'));

  const env = { LEAF_UPLOADS_DIR: tmpDir };
  const preferred = readLocalImageSafely(origPath, { env });
  assert.ok(preferred);
  assert.equal(preferred.realPath, screenPath);
  assert.equal(preferred.mimeType, 'image/webp');
  assert.equal(preferred.base64, rendered.data);

  const original = readLocalImageSafely(origPath, { env, preferScreenWebp: false });
  assert.ok(original);
  assert.equal(original.realPath, origPath);
  assert.equal(original.mimeType, 'image/webp');
  assert.equal(original.sizeBytes, largeLosslessWebp.length);
});

it('caps byte-heavy images even below the long-edge limit and bypasses unsafe dimensions', async () => {
  const pixels = new Uint8Array(900 * 600 * 4);
  let value = 1;
  for (let i = 0; i < pixels.length; i++) {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    pixels[i] = i % 4 === 3 ? 255 : value >>> 24;
  }
  const noise = new PhotonImage(pixels, 900, 600);
  const png = Buffer.from(noise.get_bytes());
  noise.free();
  assert.ok(png.length > 500 * 1024);
  const reduced = await renderScreenImage(png, 'image/png');
  assert.ok(reduced && Buffer.from(reduced.data, 'base64').length <= 500 * 1024);
  png.writeUInt32BE(1_000_000, 16);
  assert.equal(await renderScreenImage(png, 'image/png'), null);
});

it('compresses unprofiled inbound images (e.g. Feishu) in toPiMessages and falls back to normalizeUploadImage for oversize rotated photos', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-unprofiled-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Unprofiled Feishu PNG screenshot (>96 KiB) must compress to WebP via screen-v2
  const png = fs.readFileSync(new URL('../../../apps/console/e2e/golden/01-overview-3pane.png', import.meta.url));
  const feishuShot = path.join(dir, 'om_feishu_shot.png');
  fs.writeFileSync(feishuShot, png);

  const env = { LEAF_ATTACHMENTS_DIR: dir };
  const msgs1 = await toPiMessages(
    [{ role: 'user', content: '请看截图', attachments: [{ type: 'image', localPath: feishuShot }] }],
    'anthropic-messages',
    'anthropic',
    'claude-test',
    env,
  );
  const content1 = msgs1[0]!.content as Array<{ type: string; data?: string; mimeType?: string }>;
  assert.equal(content1[1]!.mimeType, 'image/webp');
  assert.ok(Buffer.from(content1[1]!.data!, 'base64').length < png.length * 0.65);

  // 2. Oversize rotated-EXIF PNG (>5MB base64, where renderScreenImage returns null) falls back to normalizeUploadImage
  const bigPixels = makePatternPixels(1400, 1400);
  const bigImg = new PhotonImage(bigPixels, 1400, 1400);
  const rawBigPng = Buffer.from(bigImg.get_bytes());
  bigImg.free();
  const rotatedBigPng = insertPngChunkBeforeIend(rawBigPng, 'eXIf', buildTiffExif(6, 'LE'));
  assert.ok(Math.ceil(rotatedBigPng.length / 3) * 4 > 5_000_000, 'fixture must exceed 5MB base64 threshold');
  assert.equal(await renderScreenImage(rotatedBigPng, 'image/png', 'screen-v2'), null);

  const rotatedPath = path.join(dir, 'om_feishu_big_rotated.png');
  fs.writeFileSync(rotatedPath, rotatedBigPng);
  const msgs2 = await toPiMessages(
    [{ role: 'user', content: '大图', attachments: [{ type: 'image', localPath: rotatedPath }] }],
    'anthropic-messages',
    'anthropic',
    'claude-test',
    env,
  );
  const content2 = msgs2[0]!.content as Array<{ type: string; data?: string; mimeType?: string }>;
  assert.ok(content2[1]!.data!.length <= 5_000_000, `expected normalized base64 <= 5MB, got ${content2[1]!.data!.length}`);
  assert.ok(Buffer.from(content2[1]!.data!, 'base64').length <= 500 * 1024);
});
