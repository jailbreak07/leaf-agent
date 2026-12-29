import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { inboxImageUrls, inboxVideoUrls, prewarmInboxVideoKeyframes } from '../src/inbox-attachments.ts';
import { extractVideoKeyframes, readVideoFrameManifest } from '../src/video-keyframes.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function generateMultiSegmentMp4(outPath: string): void {
  // 30s 30fps video with 4 visually distinct 7.5s segments (red, green, blue, yellow).
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=red:s=320x180:d=7.5:r=30',
    '-f', 'lavfi', '-i', 'color=c=green:s=320x180:d=7.5:r=30',
    '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=7.5:r=30',
    '-f', 'lavfi', '-i', 'color=c=yellow:s=320x180:d=7.5:r=30',
    '-filter_complex', '[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v]',
    '-map', '[v]',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    outPath,
  ], { timeout: 20_000 });
}

describe('video keyframes & audio/video upload classification', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('extracts distinct keyframes across a 30s 30fps video, writes atomic .meta.json sidecars, and self-heals stale manifests', async () => {
    const root = makeTempDir('leaf-keyframes-real-');
    const filesDir = path.join(root, 'files');
    fs.mkdirSync(filesDir, { recursive: true });
    const videoId = 'multi-seg-30s';
    const videoPath = path.join(filesDir, `${videoId}.mp4`);
    generateMultiSegmentMp4(videoPath);
    fs.writeFileSync(
      path.join(filesDir, `${videoId}.meta.json`),
      JSON.stringify({ id: videoId, name: 'demo.mp4', mime: 'video/mp4', ext: '.mp4', size: fs.statSync(videoPath).size, createdAt: Date.now() }),
    );

    const urls = await extractVideoKeyframes(videoPath, root, videoId);
    assert.ok(urls.length >= 3, `expected >= 3 extracted keyframes, got ${urls.length}`);
    assert.equal(new Set(urls).size, urls.length, 'extracted keyframes must have distinct content hashes');
    assert.equal(urls.length, 4, 'expected 4 distinct segment keyframes across 30s duration');

    const imagesDir = path.join(root, 'images');
    for (const url of urls) {
      const hash = url.slice('/api/images/'.length);
      const pngPath = path.join(imagesDir, `${hash}.png`);
      const metaPath = path.join(imagesDir, `${hash}.meta.json`);
      const pngBytes = fs.readFileSync(pngPath);
      assert.equal(crypto.createHash('sha256').update(pngBytes).digest('hex'), hash);
      assert.equal(fs.lstatSync(pngPath).nlink, 1);
      assert.equal(fs.lstatSync(metaPath).nlink, 1);
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
      assert.equal(meta.id, hash);
      assert.equal(meta.mime, 'image/png');
      assert.equal(meta.ext, '.png');
      assert.equal(meta.size, pngBytes.length);
      assert.equal(typeof meta.createdAt, 'number');
      assert.equal(meta.source, 'video-keyframe');
      assert.equal(meta.sourceVideoId, videoId);
    }

    assert.deepEqual(readVideoFrameManifest(root, videoId), urls);

    // Deleting a frame PNG must invalidate the cached manifest and trigger clean re-extraction.
    const firstHash = urls[0]!.slice('/api/images/'.length);
    fs.unlinkSync(path.join(imagesDir, `${firstHash}.png`));
    assert.deepEqual(readVideoFrameManifest(root, videoId), []);

    const healedAfterPngLoss = await extractVideoKeyframes(videoPath, root, videoId);
    assert.deepEqual(healedAfterPngLoss, urls);
    assert.equal(fs.existsSync(path.join(imagesDir, `${firstHash}.png`)), true);

    // Deleting a frame .meta.json (legacy orphan state) must also invalidate and self-heal.
    fs.unlinkSync(path.join(imagesDir, `${firstHash}.meta.json`));
    assert.deepEqual(readVideoFrameManifest(root, videoId), []);

    const healedAfterMetaLoss = await extractVideoKeyframes(videoPath, root, videoId);
    assert.deepEqual(healedAfterMetaLoss, urls);
    assert.equal(fs.existsSync(path.join(imagesDir, `${firstHash}.meta.json`)), true);
  });

  it('never misclassifies .m4a or audio-only ISO-BMFF/container uploads as video, while routing real videos', async () => {
    const root = makeTempDir('leaf-audio-classify-');
    const filesDir = path.join(root, 'files');
    fs.mkdirSync(filesDir, { recursive: true });

    // 1. Real ffmpeg .m4a (ftypM4A )
    const m4aPath = path.join(filesDir, 'audio-m4a.m4a');
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-c:a', 'aac', m4aPath,
    ], { timeout: 10_000 });
    fs.writeFileSync(
      path.join(filesDir, 'audio-m4a.meta.json'),
      JSON.stringify({ id: 'audio-m4a', name: 'voice-memo.m4a', mime: 'audio/mp4', ext: '.m4a', size: fs.statSync(m4aPath).size }),
    );

    // 2. Real ffmpeg M4A bytes stored with .mp4 extension and generic name (magic major brand M4A )
    const m4aAsMp4 = path.join(filesDir, 'audio-m4a-as-mp4.mp4');
    fs.copyFileSync(m4aPath, m4aAsMp4);
    fs.writeFileSync(
      path.join(filesDir, 'audio-m4a-as-mp4.meta.json'),
      JSON.stringify({ id: 'audio-m4a-as-mp4', name: 'clip.mp4', mime: 'application/octet-stream', ext: '.mp4', size: fs.statSync(m4aAsMp4).size }),
    );

    // 3. Real ffmpeg audio-only MP4 (ftypisom) with audio/mp4 MIME in .meta.json
    const isomAudioPath = path.join(filesDir, 'audio-isom.mp4');
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-c:a', 'aac', isomAudioPath,
    ], { timeout: 10_000 });
    fs.writeFileSync(
      path.join(filesDir, 'audio-isom.meta.json'),
      JSON.stringify({ id: 'audio-isom', name: 'podcast.mp4', mime: 'audio/mp4', ext: '.mp4', size: fs.statSync(isomAudioPath).size }),
    );

    // 4. Synthetic ftypisom with M4A compatible brand at offset 16
    const compatM4a = Buffer.alloc(24);
    compatM4a.writeUInt32BE(24, 0);
    compatM4a.write('ftypisom', 4, 'ascii');
    compatM4a.write('M4A ', 16, 'ascii');
    fs.writeFileSync(path.join(filesDir, 'audio-compat-m4a.mp4'), compatM4a);

    // 5. Synthetic M4B and F4A audio brands + AVIF image brand (also has ftyp)
    for (const [id, brand] of [
      ['audio-m4b', 'M4B '],
      ['audio-f4a', 'F4A '],
      ['image-avif', 'avif'],
    ] as const) {
      const buf = Buffer.alloc(20);
      buf.writeUInt32BE(20, 0);
      buf.write(`ftyp${brand}`, 4, 'ascii');
      fs.writeFileSync(path.join(filesDir, `${id}.mp4`), buf);
    }

    // 6. Standard audio extensions (.aac, .mp3, .wav, .ogg, .opus, .flac)
    const audioSamples: Array<[string, string, Buffer, string]> = [
      ['audio-mp3', '.mp3', Buffer.concat([Buffer.from('ID3'), Buffer.alloc(16)]), 'audio/mpeg'],
      ['audio-wav', '.wav', Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVE'), Buffer.alloc(16)]), 'audio/wav'],
      ['audio-ogg', '.ogg', Buffer.concat([Buffer.from('OggS'), Buffer.alloc(16)]), 'audio/ogg'],
      ['audio-opus', '.opus', Buffer.concat([Buffer.from('OggS'), Buffer.alloc(16)]), 'audio/opus'],
      ['audio-flac', '.flac', Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(16)]), 'audio/flac'],
      ['audio-aac', '.aac', Buffer.alloc(20, 0xff), 'audio/aac'],
    ];
    for (const [id, ext, buf, mime] of audioSamples) {
      fs.writeFileSync(path.join(filesDir, `${id}${ext}`), buf);
      fs.writeFileSync(path.join(filesDir, `${id}.meta.json`), JSON.stringify({ id, name: `track${ext}`, mime, ext, size: buf.length }));
    }

    // 7. Genuine video uploads (.mp4 and .mov)
    const realMp4 = path.join(filesDir, 'real-video.mp4');
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=blue:s=160x120:d=1:r=10',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', realMp4,
    ], { timeout: 10_000 });
    fs.writeFileSync(
      path.join(filesDir, 'real-video.meta.json'),
      JSON.stringify({ id: 'real-video', name: 'clip.mp4', mime: 'video/mp4', ext: '.mp4', size: fs.statSync(realMp4).size }),
    );

    const realMov = path.join(filesDir, 'real-video-mov.mov');
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=160x120:d=1:r=10',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', realMov,
    ], { timeout: 10_000 });
    fs.writeFileSync(
      path.join(filesDir, 'real-video-mov.meta.json'),
      JSON.stringify({ id: 'real-video-mov', name: 'screen.mov', mime: 'video/quicktime', ext: '.mov', size: fs.statSync(realMov).size }),
    );

    const audioIds = [
      'audio-m4a', 'audio-m4a-as-mp4', 'audio-isom', 'audio-compat-m4a',
      'audio-m4b', 'audio-f4a', 'image-avif',
      'audio-mp3', 'audio-wav', 'audio-ogg', 'audio-opus', 'audio-flac', 'audio-aac',
    ];
    const audioItem = {
      senderId: 'user',
      kind: 'user_message',
      payload: { files: audioIds.map((id) => `/api/files/${id}`) },
    };
    assert.deepEqual(inboxVideoUrls([audioItem], undefined, root), []);
    await prewarmInboxVideoKeyframes([audioItem], undefined, root);
    assert.deepEqual(inboxImageUrls([audioItem], undefined, root), []);
    assert.equal(fs.existsSync(path.join(root, '.video-frames')), false);

    const videoItem = {
      senderId: 'user',
      kind: 'user_message',
      payload: { files: ['/api/files/real-video', '/api/files/real-video-mov'] },
    };
    assert.deepEqual(inboxVideoUrls([videoItem], undefined, root), [
      '/api/files/real-video',
      '/api/files/real-video-mov',
    ]);
  });
});
