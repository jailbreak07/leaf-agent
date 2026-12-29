import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { PhotonImage } from '@silvia-odwyer/photon-node';
import { KernelServer, openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import { SCREEN_IMAGE_SUFFIX } from '../../platform/src/index.ts';
import { extractVideoKeyframes } from '../../runner/src/video-keyframes.ts';
import { GatewayServer } from '../src/index.ts';
import { getUploadsUsedBytes, invalidateUploadUsageCache, withUploadQuota } from '../src/routes/upload-quota.ts';
import { isValidMultiFrameGif, sniffUploadMagicMime } from '../src/routes/uploads.ts';
import { fetchJson } from './helpers/http.ts';

function buildStripedPng(width: number, height: number, compressLevel = 6): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    raw[row] = 0;
    const band = Math.floor(y / 64) % 2 === 0 ? 235 : 35;
    for (let x = 0; x < width; x += 1) {
      const p = row + 1 + x * 4;
      raw[p] = band;
      raw[p + 1] = ((x >> 2) + (y >> 3)) & 0xff;
      raw[p + 2] = 128;
      raw[p + 3] = 255;
    }
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: compressLevel })), chunk('IEND', Buffer.alloc(0))]);
}

function buildCompactSolidPng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height, 0xff);
  for (let y = 0; y < height; y += 1) raw[y * stride] = 0;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function buildAnimatedGif(width: number, height: number, tmpDir: string): Buffer {
  const outPath = path.join(tmpDir, `anim-${width}x${height}.gif`);
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `color=c=red:s=${width}x${height}:d=0.2:r=5`,
    '-f', 'lavfi', '-i', `color=c=green:s=${width}x${height}:d=0.2:r=5`,
    '-f', 'lavfi', '-i', `color=c=blue:s=${width}x${height}:d=0.2:r=5`,
    '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
    '-map', '[v]',
    outPath,
  ], { timeout: 15_000 });
  return fs.readFileSync(outPath);
}

describe('gateway/routes/uploads: video keyframes HTTP & quota, tall screenshots, animated GIF, and Dockerfile', () => {
  let tmpDir: string;
  let uploadsDir: string;
  let dbPath: string;
  let tracesDir: string;
  let socketPath: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let gw: GatewayServer;
  let baseUrl: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-mm-'));
    uploadsDir = path.join(tmpDir, 'uploads');
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    socketPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    kernelDb = openKernelDb(dbPath);
    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernelServer.start();

    gw = new GatewayServer({
      env: {},
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      socketPath,
      requireAuth: false,
      outbound: { pollMs: 60_000 },
    });
    const addr = await gw.start();
    baseUrl = addr.url;
  });

  afterEach(async () => {
    await gw.close();
    await kernelServer.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves extracted video keyframes with 200 image/png and protects them from Tier-0 orphan eviction', async () => {
    const filesDir = path.join(uploadsDir, 'files');
    fs.mkdirSync(filesDir, { recursive: true });
    const videoId = '11111111-2222-4333-8444-555555555555';
    const videoPath = path.join(filesDir, `${videoId}.mp4`);
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=240x160:d=2:r=15',
      '-f', 'lavfi', '-i', 'color=c=green:s=240x160:d=2:r=15',
      '-f', 'lavfi', '-i', 'color=c=blue:s=240x160:d=2:r=15',
      '-f', 'lavfi', '-i', 'color=c=yellow:s=240x160:d=2:r=15',
      '-filter_complex', '[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v]',
      '-map', '[v]', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      videoPath,
    ], { timeout: 15_000 });
    fs.writeFileSync(
      path.join(filesDir, `${videoId}.meta.json`),
      JSON.stringify({ id: videoId, name: 'clip.mp4', mime: 'video/mp4', ext: '.mp4', size: fs.statSync(videoPath).size, createdAt: Date.now() }),
    );

    const frameUrls = await extractVideoKeyframes(videoPath, uploadsDir, videoId);
    assert.equal(frameUrls.length, 4);
    assert.equal(new Set(frameUrls).size, 4);

    // Every extracted frame URL must serve 200 image/png over HTTP.
    const imagesDir = path.join(uploadsDir, 'images');
    for (const frameUrl of frameUrls) {
      const res = await fetch(`${baseUrl}${frameUrl}`);
      assert.equal(res.status, 200, `expected 200 for ${frameUrl}`);
      assert.equal(res.headers.get('content-type'), 'image/png');
      const body = Buffer.from(await res.arrayBuffer());
      assert.equal(sniffUploadMagicMime(body), 'image/png');
      const hash = frameUrl.slice('/api/images/'.length);
      assert.equal(crypto.createHash('sha256').update(body).digest('hex'), hash);
    }

    // Age keyframes past activeGraceMs alongside a genuine Tier-0 orphan (missing .meta.json).
    const aged = new Date(Date.now() - 20 * 60_000);
    for (const frameUrl of frameUrls) {
      const hash = frameUrl.slice('/api/images/'.length);
      fs.utimesSync(path.join(imagesDir, `${hash}.png`), aged, aged);
      fs.utimesSync(path.join(imagesDir, `${hash}.meta.json`), aged, aged);
    }
    const orphanHash = 'f'.repeat(64);
    const orphanPng = path.join(imagesDir, `${orphanHash}.png`);
    fs.writeFileSync(orphanPng, Buffer.alloc(8_192, 0xaa));
    fs.utimesSync(orphanPng, aged, aged);

    invalidateUploadUsageCache(uploadsDir);
    const usedBefore = await getUploadsUsedBytes(uploadsDir);
    // Quota forces reclaiming ~6 KiB -> the 8 KiB Tier-0 orphan must be evicted first while keyframes survive.
    const newId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const quotaBytes = usedBefore - 2_000;
    const reclaimRes = await withUploadQuota(
      uploadsDir,
      quotaBytes,
      newId,
      new Set(['.png', '.mp4', '.txt']),
      async () => 4_000,
      async () => {
        fs.writeFileSync(path.join(filesDir, `${newId}.txt`), Buffer.alloc(4_000, 0x11));
        return 0;
      },
    );
    assert.equal(reclaimRes, null);
    assert.equal(fs.existsSync(orphanPng), false, 'Tier-0 orphan without .meta.json must evict first');
    for (const frameUrl of frameUrls) {
      const hash = frameUrl.slice('/api/images/'.length);
      assert.equal(fs.existsSync(path.join(imagesDir, `${hash}.png`)), true, 'keyframe PNG must survive Tier-0 reclaim');
      assert.equal(fs.existsSync(path.join(imagesDir, `${hash}.meta.json`)), true, 'keyframe meta must survive Tier-0 reclaim');
    }
  });

  it('preserves readable width on ultra-tall (1280x8000, 1280x20000) and ultra-wide (8000x1280) screenshots without 251px crush', async () => {
    // 1. Compact 1280x8000 PNG (< 96 KiB) — previously crushed to 251x1568 by normalizeUploadImage!
    const compactTall = buildCompactSolidPng(1280, 8000);
    assert.ok(compactTall.length < 96 * 1024, `expected compact tall PNG < 96 KiB, got ${compactTall.length}`);
    const compactUp = await fetchJson(`${baseUrl}/api/images`, { method: 'POST', body: compactTall });
    assert.equal(compactUp.status, 200, compactUp.raw);
    const compactGot = Buffer.from(await (await fetch(`${baseUrl}${compactUp.body.url}`)).arrayBuffer());
    const compactDec = PhotonImage.new_from_byteslice(compactGot);
    try {
      assert.equal(compactDec.get_width(), 1280, 'compact 1280x8000 screenshot must preserve 1280px width');
      assert.equal(compactDec.get_height(), 8000);
    } finally { compactDec.free(); }

    // 2. Medium 1280x8000 PNG (> 96 KiB) — previously crushed .screen-v2.webp to 251x1568!
    const mediumTall = buildStripedPng(1280, 8000, 6);
    assert.ok(mediumTall.length > 96 * 1024);
    const mediumUp = await fetchJson(`${baseUrl}/api/images`, { method: 'POST', body: mediumTall });
    assert.equal(mediumUp.status, 200, mediumUp.raw);
    const mediumBlob = mediumUp.body.blob as string;
    const screenPath = path.join(uploadsDir, 'images', `${mediumBlob}${SCREEN_IMAGE_SUFFIX}`);
    if (fs.existsSync(screenPath)) {
      const screenDec = PhotonImage.new_from_byteslice(fs.readFileSync(screenPath));
      try {
        assert.ok(screenDec.get_width() >= 1024, `expected readable tall screen width >= 1024, got ${screenDec.get_width()}`);
        assert.equal(screenDec.get_width(), 1280);
        assert.equal(screenDec.get_height(), 8000);
      } finally { screenDec.free(); }
    }

    // 3. Oversized raw 1280x8000 PNG (> 5 MB base64 budget -> triggers primary WebP normalization)
    const rawTall = buildStripedPng(1280, 8000, 0);
    assert.ok(rawTall.length > 5_000_000, `expected raw tall PNG > 5 MB, got ${rawTall.length}`);
    const rawUp = await fetchJson(`${baseUrl}/api/images`, { method: 'POST', body: rawTall });
    assert.equal(rawUp.status, 200, rawUp.raw);
    assert.equal(rawUp.body.mime, 'image/webp');
    const rawGot = Buffer.from(await (await fetch(`${baseUrl}${rawUp.body.url}`)).arrayBuffer());
    assert.ok(rawGot.length <= 2 * 1024 * 1024);
    const rawDec = PhotonImage.new_from_byteslice(rawGot);
    try {
      assert.equal(rawDec.get_width(), 1280, 'normalized 1280x8000 WebP must keep 1280px readable width');
      assert.equal(rawDec.get_height(), 8000);
    } finally { rawDec.free(); }

    // 4. Ultra-tall 1280x20000 PNG (> WebP 16383px max) — scales to <= 16383px height while keeping readable width
    const extremeTall = buildCompactSolidPng(1280, 20000);
    const extremeUp = await fetchJson(`${baseUrl}/api/images`, { method: 'POST', body: extremeTall });
    assert.equal(extremeUp.status, 200, extremeUp.raw);
    assert.equal(extremeUp.body.mime, 'image/webp');
    const extremeGot = Buffer.from(await (await fetch(`${baseUrl}${extremeUp.body.url}`)).arrayBuffer());
    const extremeDec = PhotonImage.new_from_byteslice(extremeGot);
    try {
      assert.ok(extremeDec.get_height() <= 16_383, `height ${extremeDec.get_height()} must respect WebP 16383px limit`);
      assert.ok(extremeDec.get_width() >= 700, `expected readable width >= 700, got ${extremeDec.get_width()}`);
    } finally { extremeDec.free(); }

    // 5. Ultra-wide 8000x1280 PNG — symmetric short-edge preservation
    const wideShot = buildCompactSolidPng(8000, 1280);
    const wideUp = await fetchJson(`${baseUrl}/api/images`, { method: 'POST', body: wideShot });
    assert.equal(wideUp.status, 200, wideUp.raw);
    const wideGot = Buffer.from(await (await fetch(`${baseUrl}${wideUp.body.url}`)).arrayBuffer());
    const wideDec = PhotonImage.new_from_byteslice(wideGot);
    try {
      assert.equal(wideDec.get_width(), 8000);
      assert.equal(wideDec.get_height(), 1280);
    } finally { wideDec.free(); }
  });

  it('preserves multi-frame animated GIF89a uploads without flattening to a single static WebP frame', async () => {
    // 2200x320 animated GIF exceeds 2048px longest-edge normalization trigger -> previously flattened to 1-frame WebP!
    const animatedGif = buildAnimatedGif(2200, 320, tmpDir);
    assert.equal(isValidMultiFrameGif(animatedGif), true);

    const up = await fetchJson(`${baseUrl}/api/images`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/gif' },
      body: animatedGif,
    });
    assert.equal(up.status, 200, up.raw);
    assert.equal(up.body.mime, 'image/gif', 'multi-frame animated GIF must stay image/gif, not flattened to WebP');
    const expectedHash = crypto.createHash('sha256').update(animatedGif).digest('hex');
    assert.equal(up.body.blob, expectedHash);

    const getRes = await fetch(`${baseUrl}${up.body.url}`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('content-type'), 'image/gif');
    const stored = Buffer.from(await getRes.arrayBuffer());
    assert.deepEqual(stored, animatedGif);
    assert.equal(isValidMultiFrameGif(stored), true);
  });

  it('installs ripgrep and ffmpeg in the runtime stage of Dockerfile with --no-install-recommends and apt cleanup', () => {
    const dockerfile = fs.readFileSync(path.resolve(import.meta.dirname, '../../../Dockerfile'), 'utf8');
    const runtimeStage = dockerfile.split(/^FROM\s+\$\{NODE_IMAGE\}\s+AS\s+runtime$/m)[1] ?? '';
    assert.ok(runtimeStage.length > 0, 'expected runtime stage in Dockerfile');
    const installBlock = /apt-get install -y --no-install-recommends[\s\S]*?rm -rf \/var\/lib\/apt\/lists\/\*/.exec(runtimeStage)?.[0] ?? '';
    assert.ok(installBlock.length > 0, 'expected apt-get install with --no-install-recommends and apt list cleanup');
    assert.match(installBlock, /\bripgrep\b/);
    assert.match(installBlock, /\bffmpeg\b/);
  });
});
