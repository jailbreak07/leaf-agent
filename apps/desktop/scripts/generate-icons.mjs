#!/usr/bin/env node
/**
 * Generates Leaf Agent desktop and web touch icons directly from the canonical
 * Leaf brand mark (`apps/console/src/assets/leaf/symbol-small.svg`).
 *
 * Pure Node.js (zero native image dependencies): uses exact MSAA supersampled
 * scanline polygon rasterization for the canonical Leaf sprout polygons on the
 * Estuary VI v2 teal badge (`#077662` -> `#045647`, `#F6FBF8` mist-white mark).
 *
 * Outputs:
 *   - Desktop: 32x32.png, 128x128.png, 128x128@2x.png (256x256), icon.png (512x512)
 *   - Desktop: icon.icns (ic07 128px, ic08 256px, ic09 512px with macOS HIG safe margin & soft shadow)
 *   - Desktop: icon.ico  (32x32 32-bpp BGRA BMP + 256x256 PNG)
 *   - Console web/touch: apple-touch-icon.png (180x180), icon-180.png (180x180), icon-512.png (512x512)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..');
const SYMBOL_SVG_PATH = path.join(REPO_ROOT, 'apps', 'console', 'src', 'assets', 'leaf', 'symbol-small.svg');
const ICONS_DIR = path.join(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'icons');
const CONSOLE_PUBLIC_DIR = path.join(REPO_ROOT, 'apps', 'console', 'public');
const CONSOLE_ASSETS_LEAF_DIR = path.join(REPO_ROOT, 'apps', 'console', 'src', 'assets', 'leaf');

/** Parse `M x y L x y ... Z` polygons from the canonical symbol SVG. */
function parseCanonicalLeafPolygons(svgText) {
  const polygons = [];
  const pathRe = /<path\b[^>]*\bd="([^"]+)"/g;
  for (let m = pathRe.exec(svgText); m; m = pathRe.exec(svgText)) {
    const d = m[1];
    const pts = [];
    const cmdRe = /[ML]\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g;
    for (let c = cmdRe.exec(d); c; c = cmdRe.exec(d)) {
      pts.push([Number(c[1]), Number(c[2])]);
    }
    if (pts.length >= 3) polygons.push(pts);
  }
  if (polygons.length !== 2) {
    throw new Error(`Expected 2 polygons in ${SYMBOL_SVG_PATH}, found ${polygons.length}`);
  }
  return polygons;
}

/** Build bounding-boxed edge arrays for fast point-in-polygon tests. */
function preparePolygons(polygons) {
  return polygons.map((pts) => {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    const edges = [];
    for (let i = 0; i < pts.length; i++) {
      const [x1, y1] = pts[i];
      const [x2, y2] = pts[(i + 1) % pts.length];
      if (x1 < minX) minX = x1;
      if (x1 > maxX) maxX = x1;
      if (y1 < minY) minY = y1;
      if (y1 > maxY) maxY = y1;
      if (y1 !== y2) edges.push([x1, y1, x2, y2, (x2 - x1) / (y2 - y1)]);
    }
    return { minX, maxX, minY, maxY, edges };
  });
}

function pointInPolygon(x, y, poly) {
  if (x < poly.minX || x > poly.maxX || y < poly.minY || y > poly.maxY) return false;
  let inside = false;
  const edges = poly.edges;
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    const y1 = e[1], y2 = e[3];
    if ((y1 > y) !== (y2 > y)) {
      const xInt = e[0] + (y - y1) * e[4];
      if (x < xInt) inside = !inside;
    }
  }
  return inside;
}

function pointInAnyPolygon(x, y, polys) {
  for (let i = 0; i < polys.length; i++) {
    if (pointInPolygon(x, y, polys[i])) return true;
  }
  return false;
}

/**
 * Signed normalized distance for a continuous Apple-style superellipse:
 *   f(x, y) = (|dx/r|^n + |dy/r|^n)^(1/n)
 *   <= 1.0 inside, > 1.0 outside.
 */
function superellipseNorm(dx, dy, r, n = 5.0) {
  const ax = Math.abs(dx) / r;
  const ay = Math.abs(dy) / r;
  return Math.pow(Math.pow(ax, n) + Math.pow(ay, n), 1 / n);
}

/** Alpha-composite straight-alpha src over premultiplied accumulators. */
function blendOver(dstR, dstG, dstB, dstA, srcR, srcG, srcB, srcA) {
  const inv = 1 - srcA;
  return [
    srcR * srcA + dstR * inv,
    srcG * srcA + dstG * inv,
    srcB * srcA + dstB * inv,
    srcA + dstA * inv,
  ];
}

/**
 * Rasterize the canonical Leaf sprout icon into a `size x size` RGBA Buffer.
 * @param {number} size
 * @param {ReturnType<typeof preparePolygons>} polys
 * @param {{ macosDock?: boolean; fullBleed?: boolean }} opts
 */
function renderLeafIconRGBA(size, polys, opts = {}) {
  const macosDock = Boolean(opts.macosDock);
  const fullBleed = Boolean(opts.fullBleed);
  const samples = size <= 128 ? 6 : size <= 256 ? 5 : 4;
  const invSamples2 = 1 / (samples * samples);

  // Tile geometry:
  // - fullBleed (apple-touch-icon): 100% square canvas (iOS/macOS applies its own squircle mask).
  // - macOS Dock (.icns): Apple HIG ~82% squircle centered slightly upward + soft ambient shadow.
  // - Cross-platform (.png / .ico): ~91% squircle for maximum legibility at 32px–512px.
  const tileScale = fullBleed ? 1.0 : macosDock ? 0.816 : 0.912;
  const halfTile = (size * tileScale) / 2;
  const cx = size / 2;
  const cy = macosDock ? size * 0.49 : size / 2;

  // Rim width scales smoothly with icon size so 32px stays crisp and 512px stays refined.
  const borderPx = Math.max(1.0, size * (macosDock ? 0.0055 : 0.0075));
  const rimInnerNorm = (halfTile - borderPx) / halfTile;
  const highlightWidthPx = Math.max(1.0, size * 0.008);

  // Map canonical SVG coordinates (`x in [-360, 490]`, `y in [18, 1000]`) inside the tile.
  // Optical center: x=48 balances the lower-left leaf (-360) and upper-right leaf tip (+490)
  // while keeping the vertical stem (x=0..136.6) rock-steady near the center.
  const svgCenterX = 48;
  const svgCenterY = 510;
  const svgHeight = 982;
  const markFillRatio = fullBleed ? 0.58 : size <= 32 ? 0.67 : 0.63;
  const svgScale = (2 * halfTile * markFillRatio) / svgHeight;
  const invSvgScale = 1 / svgScale;

  // Shadow parameters (macOS Dock icon only)
  const shadowCy = cy + size * 0.022;
  const shadowSpread = size * 0.055;

  const rgba = Buffer.alloc(size * size * 4);

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let accR = 0, accG = 0, accB = 0, accA = 0;

      for (let sy = 0; sy < samples; sy++) {
        const y = py + (sy + 0.5) / samples;
        const dy = y - cy;
        const svgY = (y - cy) * invSvgScale + svgCenterY;

        for (let sx = 0; sx < samples; sx++) {
          const x = px + (sx + 0.5) / samples;
          const dx = x - cx;

          let pr = 0, pg = 0, pb = 0, pa = 0;

          // 1. Soft macOS Dock ambient drop shadow behind the squircle
          if (macosDock) {
            const sNorm = superellipseNorm(dx, y - shadowCy, halfTile * 0.99, 5.0);
            if (sNorm < 1 + shadowSpread / halfTile) {
              const dist = Math.max(0, (sNorm - 0.97) * halfTile);
              const t = Math.max(0, 1 - dist / shadowSpread);
              const sAlpha = 0.22 * t * t;
              if (sAlpha > 0.001) {
                [pr, pg, pb, pa] = blendOver(pr, pg, pb, pa, 14, 24, 22, sAlpha);
              }
            }
          }

          // 2. Estuary VI v2 teal tile (`#077662` top -> `#045647` bottom, centered on `--sig` `#056957`)
          const norm = fullBleed ? 0 : superellipseNorm(dx, dy, halfTile, 5.0);
          if (fullBleed || norm <= 1.0) {
            const vt = Math.max(0, Math.min(1, (dy + halfTile) / (2 * halfTile)));
            let tr = 7 + (4 - 7) * vt;
            let tg = 118 + (86 - 118) * vt;
            let tb = 98 + (71 - 98) * vt;

            // Subtle top inner Estuary mist highlight
            if (!fullBleed && dy < 0 && norm >= (halfTile - borderPx - highlightWidthPx) / halfTile && norm < rimInnerNorm) {
              const ht = Math.max(0, -dy / halfTile);
              const hAlpha = 0.22 * ht;
              tr = tr * (1 - hAlpha) + 128 * hAlpha;
              tg = tg * (1 - hAlpha) + 198 * hAlpha;
              tb = tb * (1 - hAlpha) + 175 * hAlpha;
            }

            // Crisp deep-teal hairline rim (keeps the badge defined on both light and dark Docks)
            if (!fullBleed && norm > rimInnerNorm) {
              const rimAlpha = macosDock ? 0.22 : 0.26;
              tr = tr * (1 - rimAlpha) + 3 * rimAlpha;
              tg = tg * (1 - rimAlpha) + 62 * rimAlpha;
              tb = tb * (1 - rimAlpha) + 52 * rimAlpha;
            }

            // 3. Canonical Leaf sprout mark (`#F6FBF8`, Estuary `--sig-ink`)
            const svgX = dx * invSvgScale + svgCenterX;
            if (pointInAnyPolygon(svgX, svgY, polys)) {
              tr = 246;
              tg = 251;
              tb = 248;
            }

            [pr, pg, pb, pa] = blendOver(pr, pg, pb, pa, tr, tg, tb, 1.0);
          }

          accR += pr;
          accG += pg;
          accB += pb;
          accA += pa;
        }
      }

      const outA = accA * invSamples2;
      const idx = (py * size + px) * 4;
      if (outA > 1e-5) {
        const invA = 1 / outA;
        rgba[idx] = Math.min(255, Math.max(0, Math.round(accR * invSamples2 * invA)));
        rgba[idx + 1] = Math.min(255, Math.max(0, Math.round(accG * invSamples2 * invA)));
        rgba[idx + 2] = Math.min(255, Math.max(0, Math.round(accB * invSamples2 * invA)));
        rgba[idx + 3] = Math.min(255, Math.max(0, Math.round(outA * 255)));
      }
    }
  }
  return rgba;
}

/** Standard PNG CRC32 table. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function encodePngRGBA(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 1; // Sub filter for better compression on smooth edges
    const srcOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const cur = rgba[srcOff + x];
      const left = x >= 4 ? rgba[srcOff + x - 4] : 0;
      raw[rowStart + 1 + x] = (cur - left) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Encode a 32-bpp BGRA DIB (BITMAPINFOHEADER + bottom-up pixels + AND mask) for ICO. */
function encodeIcoBmp32(size, rgba) {
  const headerSize = 40;
  const pixelBytes = size * size * 4;
  const andStride = Math.ceil(size / 32) * 4;
  const andBytes = andStride * size;
  const buf = Buffer.alloc(headerSize + pixelBytes + andBytes);

  buf.writeUInt32LE(headerSize, 0);
  buf.writeInt32LE(size, 4);
  buf.writeInt32LE(size * 2, 8); // ICO DIB height = 2x (XOR + AND)
  buf.writeUInt16LE(1, 12); // planes
  buf.writeUInt16LE(32, 14); // bitCount
  buf.writeUInt32LE(0, 16); // BI_RGB
  buf.writeUInt32LE(pixelBytes + andBytes, 20);

  let dst = headerSize;
  for (let y = size - 1; y >= 0; y--) {
    for (let x = 0; x < size; x++) {
      const src = (y * size + x) * 4;
      buf[dst++] = rgba[src + 2]; // B
      buf[dst++] = rgba[src + 1]; // G
      buf[dst++] = rgba[src];     // R
      buf[dst++] = rgba[src + 3]; // A
    }
  }
  const andBase = headerSize + pixelBytes;
  for (let y = size - 1; y >= 0; y--) {
    const rowOff = andBase + (size - 1 - y) * andStride;
    for (let x = 0; x < size; x++) {
      const alpha = rgba[(y * size + x) * 4 + 3];
      if (alpha < 128) {
        buf[rowOff + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }
  return buf;
}

/** Build dual-frame ICO (32x32 32-bpp BMP + 256x256 PNG) matching Tauri & Windows expectations. */
function encodeIco(entries) {
  const count = entries.length;
  const header = Buffer.alloc(6 + count * 16);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  let offset = header.length;
  for (let i = 0; i < count; i++) {
    const { size, data } = entries[i];
    const base = 6 + i * 16;
    header[base] = size >= 256 ? 0 : size;
    header[base + 1] = size >= 256 ? 0 : size;
    header[base + 2] = 0;
    header[base + 3] = 0;
    header.writeUInt16LE(1, base + 4);
    header.writeUInt16LE(32, base + 6);
    header.writeUInt32LE(data.length, base + 8);
    header.writeUInt32LE(offset, base + 12);
    offset += data.length;
  }
  return Buffer.concat([header, ...entries.map((e) => e.data)]);
}

/** Build macOS ICNS with `ic07` (128), `ic08` (256), `ic09` (512) PNG chunks. */
function encodeIcns(chunks) {
  const bodyParts = chunks.map(({ type, png }) => {
    const chunk = Buffer.alloc(8 + png.length);
    chunk.write(type, 0, 4, 'ascii');
    chunk.writeUInt32BE(8 + png.length, 4);
    png.copy(chunk, 8);
    return chunk;
  });
  const totalLength = 8 + bodyParts.reduce((sum, b) => sum + b.length, 0);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 4, 'ascii');
  head.writeUInt32BE(totalLength, 4);
  return Buffer.concat([head, ...bodyParts]);
}

function main() {
  const svgText = fs.readFileSync(SYMBOL_SVG_PATH, 'utf8');
  const polys = preparePolygons(parseCanonicalLeafPolygons(svgText));

  // Cross-platform PNGs
  const rgba32 = renderLeafIconRGBA(32, polys, { macosDock: false });
  const rgba128 = renderLeafIconRGBA(128, polys, { macosDock: false });
  const rgba256 = renderLeafIconRGBA(256, polys, { macosDock: false });
  const rgba512 = renderLeafIconRGBA(512, polys, { macosDock: false });

  const png32 = encodePngRGBA(32, 32, rgba32);
  const png128 = encodePngRGBA(128, 128, rgba128);
  const png256 = encodePngRGBA(256, 256, rgba256);
  const png512 = encodePngRGBA(512, 512, rgba512);
  const touchPng180 = encodePngRGBA(180, 180, renderLeafIconRGBA(180, polys, { fullBleed: true }));
  const webPng180 = encodePngRGBA(180, 180, renderLeafIconRGBA(180, polys, { macosDock: false }));

  // macOS Dock ICNS (HIG safe margin + subtle Estuary drop shadow)
  const macPng128 = encodePngRGBA(128, 128, renderLeafIconRGBA(128, polys, { macosDock: true }));
  const macPng256 = encodePngRGBA(256, 256, renderLeafIconRGBA(256, polys, { macosDock: true }));
  const macPng512 = encodePngRGBA(512, 512, renderLeafIconRGBA(512, polys, { macosDock: true }));

  const icns = encodeIcns([
    { type: 'ic07', png: macPng128 },
    { type: 'ic08', png: macPng256 },
    { type: 'ic09', png: macPng512 },
  ]);

  const ico = encodeIco([
    { size: 32, data: encodeIcoBmp32(32, rgba32) },
    { size: 256, data: png256 },
  ]);

  fs.mkdirSync(ICONS_DIR, { recursive: true });
  fs.writeFileSync(path.join(ICONS_DIR, '32x32.png'), png32);
  fs.writeFileSync(path.join(ICONS_DIR, '128x128.png'), png128);
  fs.writeFileSync(path.join(ICONS_DIR, '128x128@2x.png'), png256);
  fs.writeFileSync(path.join(ICONS_DIR, 'icon.png'), png512);
  fs.writeFileSync(path.join(ICONS_DIR, 'icon.icns'), icns);
  fs.writeFileSync(path.join(ICONS_DIR, 'icon.ico'), ico);

  fs.mkdirSync(CONSOLE_ASSETS_LEAF_DIR, { recursive: true });
  fs.mkdirSync(CONSOLE_PUBLIC_DIR, { recursive: true });
  fs.writeFileSync(path.join(CONSOLE_ASSETS_LEAF_DIR, 'apple-touch-icon.png'), touchPng180);
  fs.writeFileSync(path.join(CONSOLE_PUBLIC_DIR, 'apple-touch-icon.png'), touchPng180);
  fs.writeFileSync(path.join(CONSOLE_PUBLIC_DIR, 'icon-180.png'), webPng180);
  fs.writeFileSync(path.join(CONSOLE_PUBLIC_DIR, 'icon-512.png'), png512);

  console.log('Generated canonical Leaf Agent desktop & web icons (Estuary VI v2):');
  for (const name of ['32x32.png', '128x128.png', '128x128@2x.png', 'icon.png', 'icon.icns', 'icon.ico']) {
    const sz = fs.statSync(path.join(ICONS_DIR, name)).size;
    console.log(`  desktop/${name}: ${sz} bytes`);
  }
  for (const [label, filePath] of [
    ['assets/leaf/apple-touch-icon.png', path.join(CONSOLE_ASSETS_LEAF_DIR, 'apple-touch-icon.png')],
    ['public/apple-touch-icon.png', path.join(CONSOLE_PUBLIC_DIR, 'apple-touch-icon.png')],
    ['public/icon-180.png', path.join(CONSOLE_PUBLIC_DIR, 'icon-180.png')],
    ['public/icon-512.png', path.join(CONSOLE_PUBLIC_DIR, 'icon-512.png')],
  ]) {
    console.log(`  console/${label}: ${fs.statSync(filePath).size} bytes`);
  }
}

main();
