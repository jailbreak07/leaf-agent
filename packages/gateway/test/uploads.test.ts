import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { KernelServer, openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import { resolveUpload, SCREEN_IMAGE_SUFFIX } from '../../platform/src/index.ts';
import { GatewayServer } from '../src/index.ts';
import { atomicWriteFile, resolveUploadExtension, sniffUploadMagicMime } from '../src/routes/uploads.ts';
import { writeUploadPart } from '../src/routes/upload-io.ts';
import { getUploadsUsedBytes, withUploadQuota } from '../src/routes/upload-quota.ts';
import { RuntimeSettingsStore } from '../src/settings-store.ts';
import { fetchJson } from './helpers/http.ts';

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const JPEG_BYTES = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAAQABADAREAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAYJ/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8Anu1TQ4AAD//Z',
  'base64',
);
const WEBP_BYTES = Buffer.from('UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoQABAAAgA0JaACdLoAA5gA/vmTb/+QH/+QH/+QH/8gP+IXeyAwAA==', 'base64');
const GIF89_BYTES = Buffer.from('R0lGODlhEAAQAPAAAAAA/gAAACH5BAAAAAAALAAAAAAQABAAAAIOhI+py+0Po5y02ouzPgUAOw==', 'base64');
const GIF87_BYTES = Buffer.concat([Buffer.from('GIF87a', 'ascii'), GIF89_BYTES.subarray(6)]);
const BMP_BYTES = (() => {
  const buf = Buffer.alloc(58);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(58, 2);
  buf.writeUInt16LE(0, 6);
  buf.writeUInt16LE(0, 8);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(1, 18);
  buf.writeInt32LE(1, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  return buf;
})();
const JPEG_XMP_BYTES = (() => {
  const xmpPayload = Buffer.from(
    'http://ns.adobe.com/xap/1.0/\0<?xml version="1.0"?><x:xmpmeta/>',
    'ascii',
  );
  const segLen = Buffer.alloc(2);
  segLen.writeUInt16BE(xmpPayload.length + 2, 0);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe1]),
    segLen,
    xmpPayload,
    Buffer.from([0xff, 0xd9]),
  ]);
})();
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');

describe('gateway/routes/uploads: real file extensions & legacy .bin compatibility', () => {
  let tmpDir: string;
  let uploadsDir: string;
  let dbPath: string;
  let tracesDir: string;
  let socketPath: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let gw: GatewayServer;
  let env: NodeJS.ProcessEnv;
  let baseUrl: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-uploads-'));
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

    env = {};
    gw = new GatewayServer({
      env,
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

  const postFile = (size: number) => fetchJson(baseUrl + '/api/files', { method: 'POST', body: 'x'.repeat(size) });
  const postImage = () => fetchJson(baseUrl + '/api/images', { method: 'POST', body: PNG_BYTES });

  it('hashes and streams concurrent 25 MiB uploads without synchronous payload I/O or whole-body hash updates', async (t) => {
    const body = Buffer.alloc(25 * 1024 * 1024, 0x61);
    PNG_BYTES.copy(body);
    const digest = crypto.createHash('sha256').update(body).digest('hex');
    const update = crypto.Hash.prototype.update;
    let largest = 0;
    t.mock.method(crypto.Hash.prototype, 'update', function (this: crypto.Hash, data, ...args) {
      if (Buffer.isBuffer(data)) largest = Math.max(largest, data.length);
      return Reflect.apply(update, this, [data, ...args]);
    });
    const syncOpens: string[] = [];
    const open = fs.openSync;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (String(file).startsWith(uploadsDir)) syncOpens.push(String(file));
      return Reflect.apply(open, fs, [file, ...args]);
    });

    const results = await Promise.all(['files', 'images'].map(endpoint =>
      fetchJson(baseUrl + '/api/' + endpoint, { method: 'POST', body })));
    assert.equal(results[1]!.body.blob, digest);
    assert.ok(largest > 0 && largest < 1024 * 1024, `largest hash update was ${largest}`);
    await Promise.all(results.map(async result => {
      assert.equal(result.status, 200);
      const res = await fetch(baseUrl + result.body.url);
      assert.equal(res.status, 200);
      assert.equal(Number(res.headers.get('content-length')), body.length);
      let pos = 0;
      for await (const chunk of res.body!) {
        assert.ok(body.subarray(pos, pos + chunk.length).equals(chunk));
        pos += chunk.length;
      }
      assert.equal(pos, body.length);
    }));
    assert.deepEqual(syncOpens, []);
  });

  function countFileReads(t: TestContext, name: string) {
    let bytes = 0;
    const open = fsp.open;
    t.mock.method(fsp, 'open', async (...args: Parameters<typeof fsp.open>) => {
      const handle = await open(...args);
      if (path.basename(String(args[0])) === name) {
        const read = handle.read.bind(handle);
        t.mock.method(handle, 'read', async (...params) => {
          const result = await Reflect.apply(read, handle, params);
          bytes += result.bytesRead;
          return result;
        });
      }
      return handle;
    });
    return () => bytes;
  }

  it('reuses a verified attachment hash for HEAD, rechecks GET and rejects stale download URLs', async (t) => {
    const dir = gw.config.attachmentsDir;
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, 'report.txt');
    const body = Buffer.alloc(512 * 1024, 65);
    const url = baseUrl + '/api/attachments/report.txt?download=' + crypto.createHash('sha256').update(body).digest('hex');
    await fsp.writeFile(file, body);
    await delay(65);
    const bytes = countFileReads(t, 'report.txt');
    const head = await fetch(url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(body.length));
    assert.equal(bytes(), body.length);
    assert.equal((await fetch(url, { method: 'HEAD' })).status, 200);
    assert.equal((await fetch(url.replace(/.{64}$/, '0'.repeat(64)), { method: 'HEAD' })).status, 404);
    assert.equal(bytes(), body.length);
    const get = await fetch(url);
    assert.equal(get.headers.get('etag'), head.headers.get('etag'));
    assert.deepEqual(Buffer.from(await get.arrayBuffer()), body);
    assert.equal(bytes(), body.length * 3);
    await fsp.writeFile(file + '.new', Buffer.alloc(body.length, 66));
    await fsp.rename(file + '.new', file);
    for (const method of ['HEAD', 'GET']) {
      assert.equal((await fetch(url, { method, headers: { 'If-None-Match': head.headers.get('etag')! } })).status, 404);
    }
  });

  it('cold HEAD and conditional GET read only magic bytes, revalidate replacements and reject unsafe hits', async (t) => {
    const dir = gw.config.attachmentsDir;
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, 'photo.png');
    const url = baseUrl + '/api/attachments/photo.png';
    const body = Buffer.alloc(15 * 1024 * 1024);
    PNG_BYTES.copy(body);
    await fsp.writeFile(file, body);
    const bytes = countFileReads(t, 'photo.png');
    const head = await fetch(url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(body.length));
    assert.equal(head.headers.get('content-type'), 'image/png');
    const etag = head.headers.get('etag')!;
    assert.match(etag, /^W\//);
    assert.ok(bytes() > 0 && bytes() <= 64);
    const headers = { 'If-None-Match': etag };
    const cached = await fetch(url, { headers });
    assert.equal(cached.status, 304);
    assert.equal(cached.headers.get('etag'), etag);
    assert.ok(bytes() <= 128);
    await fsp.link(file, file + '.link');
    assert.equal((await fetch(url, { headers })).status, 403);
    await fsp.unlink(file + '.link');
    JPEG_BYTES.copy(body);
    await fsp.writeFile(file + '.new', body);
    await fsp.rename(file + '.new', file);
    const changed = await fetch(url, { method: 'HEAD', headers });
    assert.equal(changed.status, 200);
    assert.equal(changed.headers.get('content-type'), 'image/jpeg');
    assert.notEqual(changed.headers.get('etag'), etag);
    assert.ok(bytes() <= 192);
  });

  it('asynchronous retry yields, failed rename cleans its temp file, and writeOnce preserves the original', async (t) => {
    const rename = fsp.rename;
    let attempts = 0;
    let yielded = false;
    t.mock.method(fsp, 'rename', async (src: string, dst: string) => {
      if (dst.endsWith('failed.bin')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      if (++attempts === 1) {
        setImmediate(() => { yielded = true; });
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      assert.ok(yielded);
      await rename(src, dst);
    });
    assert.ok(await writeUploadPart(uploadsDir, 'ok.bin', [Buffer.from('ok')], true));
    assert.equal(attempts, 2);
    assert.equal(await writeUploadPart(uploadsDir, 'ok.bin', 'changed', true), false);
    assert.equal(await fsp.readFile(path.join(uploadsDir, 'ok.bin'), 'utf8'), 'ok');
    await assert.rejects(writeUploadPart(uploadsDir, 'failed.bin', 'data', true), { code: 'ENOSPC' });
    await assert.rejects(writeUploadPart(uploadsDir, '../outside', 'data', true), { status: 400 });
    assert.deepEqual(await fsp.readdir(uploadsDir), ['ok.bin']);
  });

  it('usage and a second admission wait through an asynchronous commit and see the final cost', async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const first = withUploadQuota(uploadsDir, 100, 'first', new Set(), async () => 75, async spare => {
      started.resolve();
      await finish.promise;
      assert.equal(spare, 25);
      await fsp.mkdir(uploadsDir, { recursive: true });
      await fsp.writeFile(path.join(uploadsDir, 'existing'), Buffer.alloc(90));
      return 15;
    });
    await started.promise;
    let scanned = false;
    const usage = getUploadsUsedBytes(uploadsDir).then(bytes => { scanned = true; return bytes; });
    const next = withUploadQuota(uploadsDir, 100, 'second', new Set(), async () => 20,
      async () => assert.fail('over-quota write'));
    await new Promise(resolve => setImmediate(resolve));
    finish.resolve();
    assert.equal(scanned, false);
    assert.deepEqual(await Promise.all([first, usage, next]), [null, 90, 90]);
  });

  it('chunked requests enforce the limit even without Content-Length', async () => {
    gw.config.maxUploadBytes = 1024;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(PNG_BYTES);
        controller.enqueue(Buffer.alloc(1024));
        controller.close();
      },
    });
    const res = await fetchJson(baseUrl + '/api/images', { method: 'POST', body, duplex: 'half' } as RequestInit);
    assert.equal(res.status, 413);
    assert.equal(res.body.maxBytes, 1024);
    assert.equal(await getUploadsUsedBytes(uploadsDir), 0);
  });

  it('keeps downloads byte-exact and accounts for the optional CLI image across reuse', async () => {
    const png = fs.readFileSync(new URL('../../../apps/console/e2e/golden/01-overview-3pane.png', import.meta.url));
    const hash = crypto.createHash('sha256').update(png).digest('hex');
    const upload = () => fetchJson(baseUrl + '/api/images', { method: 'POST', body: png });
    const url = '/api/images/' + hash;
    const usage = () => getUploadsUsedBytes(uploadsDir);
    const dir = path.join(uploadsDir, 'images');
    const screen = path.join(dir, hash + SCREEN_IMAGE_SUFFIX);
    env.LEAF_UPLOAD_QUOTA_BYTES = String(png.length + 1024);
    assert.equal((await upload()).status, 200);
    assert.equal(fs.existsSync(screen), false);
    const originalUsage = await usage();
    env.LEAF_UPLOAD_QUOTA_BYTES = String(2 * png.length);
    assert.equal((await upload()).body.url, url);
    const size = fs.statSync(screen).size;
    assert.ok(size < png.length);
    assert.equal((await upload()).body.blob, hash);
    assert.equal(await usage(), originalUsage + size);
    assert.deepEqual(Buffer.from(await (await fetch(baseUrl + url)).arrayBuffer()), png);
    assert.equal(resolveUpload(url, uploadsDir)?.localPath, fs.realpathSync(path.join(dir, hash + '.png')));
    assert.equal(resolveUpload(url, uploadsDir, 'screen')?.localPath, fs.realpathSync(screen));
    assert.equal((await fetchJson(baseUrl + url, { method: 'DELETE' })).status, 404);
  });

  it('persists pre-compressed .screen-v2.webp across a small 5-image burst without blocking', async () => {
    const { crc32 } = await import('node:zlib');
    const goldenPng = fs.readFileSync(new URL('../../../apps/console/e2e/golden/01-overview-3pane.png', import.meta.url));
    const variants = Array.from({ length: 5 }, (_, idx) => {
      const iendOffset = goldenPng.length - 12;
      const payload = Buffer.from(`burst-${idx}`);
      const chunk = Buffer.alloc(12 + payload.length);
      chunk.writeUInt32BE(payload.length, 0);
      chunk.write('paDd', 4);
      payload.copy(chunk, 8);
      chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + payload.length)), 8 + payload.length);
      return Buffer.concat([goldenPng.subarray(0, iendOffset), chunk, goldenPng.subarray(iendOffset)]);
    });
    const responses = await Promise.all(
      variants.map((body) => fetchJson(baseUrl + '/api/images', { method: 'POST', body })),
    );
    const dir = path.join(uploadsDir, 'images');
    for (const res of responses) {
      assert.equal(res.status, 200);
      const blob = String(res.body.blob);
      const screenPath = path.join(dir, blob + SCREEN_IMAGE_SUFFIX);
      assert.equal(fs.existsSync(screenPath), true, `expected ${blob}${SCREEN_IMAGE_SUFFIX} to exist after burst upload`);
    }
  });

  it('persists pre-compressed .screen-v2.webp for large uploaded image/webp blobs', async () => {
    const { default: createModule } = await import('@jsquash/webp/codec/enc/webp_enc.js');
    const { defaultOptions } = await import('@jsquash/webp/meta.js');
    const wasmBinary = fs.readFileSync(new URL(import.meta.resolve('@jsquash/webp/codec/enc/webp_enc.wasm')));
    const codec = await createModule({ wasmBinary });
    const width = 2048;
    const height = 1280;
    const pixels = new Uint8Array(width * height * 4);
    let value = 0x9e3779b9;
    for (let i = 0; i < pixels.length; i += 4) {
      value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
      pixels[i] = value >>> 24;
      pixels[i + 1] = (value >>> 16) & 0xff;
      pixels[i + 2] = (value >>> 8) & 0xff;
      pixels[i + 3] = 255;
    }
    const largeWebp = Buffer.from(codec.encode(pixels, width, height, { ...defaultOptions, quality: 96 }));
    assert.ok(largeWebp.length > 96 * 1024);

    const res = await fetchJson(baseUrl + '/api/images', {
      method: 'POST',
      headers: { 'content-type': 'image/webp' },
      body: largeWebp,
    });
    assert.equal(res.status, 200);
    const blob = String(res.body.blob);
    const dir = path.join(uploadsDir, 'images');
    const origPath = path.join(dir, blob + '.webp');
    const screenPath = path.join(dir, blob + SCREEN_IMAGE_SUFFIX);
    assert.equal(fs.existsSync(origPath), true);
    assert.equal(fs.existsSync(screenPath), true, 'expected .screen-v2.webp sibling for large WebP upload');
    assert.ok(fs.statSync(screenPath).size < largeWebp.length);
  });

  function agePair(dir: string, id: unknown, days: number) {
    const time = new Date(Date.now() - days * 86_400_000);
    const folder = path.join(uploadsDir, dir);
    const files = fs.readdirSync(folder).filter(name => name.startsWith(id + '.')).map(name => path.join(folder, name));
    assert.equal(files.length, 2);
    for (const file of files) fs.utimesSync(file, time, time);
    return files;
  }

  it('evicts only the oldest idle pair across both routes and updates warm usage', async () => {
    const newer = agePair('files', (await postFile(500)).body.id, 40);
    const oldest = agePair('images', (await postImage()).body.blob, 60);
    const active = await postFile(500);
    const protectedFiles = agePair('files', active.body.id, 80);
    assert.equal((await fetch(baseUrl + active.body.url)).status, 200);
    env.LEAF_UPLOAD_QUOTA_BYTES = '1600';
    assert.equal((await postFile(1601)).status, 507);
    assert.equal((await postFile(1200)).status, 507); // active file alone prevents admission
    assert.ok(oldest.every(f => fs.existsSync(f)));
    assert.equal((await postFile(100)).status, 200);
    assert.ok(oldest.every(f => !fs.existsSync(f)));
    assert.ok([...newer, ...protectedFiles].every(f => fs.existsSync(f)));
    assert.equal((await postImage()).status, 200);
    assert.ok(newer.every(f => !fs.existsSync(f)));
    assert.ok(protectedFiles.every(f => fs.existsSync(f)));
  });

  it('preserves reused images, recent files and redirected directories under pressure', async () => {
    const image = agePair('images', (await postImage()).body.blob, 60);
    const files = agePair('files', (await postFile(300)).body.id, 60);
    const external = path.join(tmpDir, 'external');
    fs.renameSync(path.join(uploadsDir, 'files'), external);
    fs.symlinkSync(external, path.join(uploadsDir, 'files'), 'junction');
    env.LEAF_UPLOAD_QUOTA_BYTES = '500';
    assert.equal((await postImage()).status, 200);
    const denied = await fetchJson(baseUrl + '/api/images', { method: 'POST', body: JPEG_BYTES });
    assert.equal(denied.status, 507);
    assert.match(String(denied.body.error), /附件存储空间不足/);
    assert.ok(image.every(f => fs.existsSync(f)));
    assert.ok(files.every(f => fs.existsSync(f)));
  });

  it('concurrent admissions count metadata and protect recent uploads', async () => {
    env.LEAF_UPLOAD_QUOTA_BYTES = '500';
    const results = await Promise.all([postFile(200), postFile(200)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 507]);
    assert.equal(fs.readdirSync(path.join(uploadsDir, 'files')).length, 2);
  });

  it('sniffs PNG/JPEG/WebP/GIF87a/GIF89a/PDF magic bytes and resolves real extensions', () => {
    assert.equal(sniffUploadMagicMime(PNG_BYTES), 'image/png');
    assert.equal(sniffUploadMagicMime(JPEG_BYTES), 'image/jpeg');
    assert.equal(sniffUploadMagicMime(WEBP_BYTES), 'image/webp');
    assert.equal(sniffUploadMagicMime(GIF87_BYTES), 'image/gif');
    assert.equal(sniffUploadMagicMime(GIF89_BYTES), 'image/gif');
    assert.equal(sniffUploadMagicMime(BMP_BYTES), 'image/bmp');
    assert.equal(sniffUploadMagicMime(JPEG_XMP_BYTES), 'image/jpeg');
    assert.equal(sniffUploadMagicMime(PDF_BYTES), 'application/pdf');
    assert.equal(sniffUploadMagicMime(Buffer.from('BM\nProject status notes\n')), null);
    assert.equal(sniffUploadMagicMime(Buffer.from('BM\nProject status notes with extra text beyond 26 bytes\n')), null);
    assert.equal(resolveUploadExtension('application/octet-stream', 'shot', PNG_BYTES), '.png');
    assert.equal(resolveUploadExtension('application/octet-stream', 'notes.md', Buffer.from('# hi')), '.md');
    for (const ext of ['.ts', '.py', '.yaml', '.yml', '.log']) {
      for (const mime of ['text/plain', 'application/octet-stream']) {
        assert.equal(resolveUploadExtension(mime, 'sample' + ext, Buffer.from('hello')), ext);
      }
    }
    assert.equal(resolveUploadExtension('application/octet-stream', 'file.exe', Buffer.from('hello')), '.bin');
    assert.equal(resolveUploadExtension('text/plain', 'readme', Buffer.from('hello')), '.txt');
    assert.equal(resolveUploadExtension('application/octet-stream', 'raw', Buffer.from([1, 2, 3])), '.bin');
  });

  it('converts real phone and desktop rasters by content and hashes only the stored bytes', async () => {
    // Synthetic solid-colour 16x16 samples, encoded as AV1 and HEVC still images.
    const avif = Buffer.from('AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAAD5bWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAASEAAAAiAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAGppcHJwAAAAS2lwY28AAAAUaXNwZQAAAAAAAAAQAAAAEAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EADAAAAAATY29scm5jbHgAAgACAAIAAAAAF2lwbWEAAAAAAAAAAQABBAECgwQAAAAqbWRhdAoKAAAAAZ/5//MAgDIUEADAAAACgAACAppnuA9T1yM+spg=', 'base64');
    const heic = Buffer.from('AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAAXxtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAABoAABAAAAAAAAADMAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAA5waXRtAAAAAAABAAAA/GlwcnAAAADcaXBjbwAAAHVodmNDAQNwAAAAkAAAAAAAHvAA/P34+AAADwNgAAEAGEABDAH//wNwAAADAJAAAAMAAAMAHroCQGEAAQApQgEBA3AAAAMAkAAAAwAAAwAeoCCBBZbqrprm4CGgwIAAAAyAAAADAIRiAAEABkQBwXPBiQAAABNjb2xybmNseAABAA0ABoAAAAAUaXNwZQAAAAAAAABAAAAAQAAAAChjbGFwAAAAEAAAAAEAAAAQAAAAAf///9AAAAAC////0AAAAAIAAAAQcGl4aQAAAAADCAgIAAAAGGlwbWEAAAAAAAAAAQABBYECAwWEAAAAO21kYXQAAAAvKAGvEyFkY0D4EPdn/6n8sHlWw/03senOyEdAwNIggJtASJNdUAsWEICHdqVW3Pg=', 'base64');
    for (const bytes of [BMP_BYTES, avif, heic]) {
      const request = { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: bytes };
      const image = await fetchJson(baseUrl + '/api/images', request);
      assert.equal(image.status, 200, image.raw);
      assert.equal(image.body.mime, 'image/webp');
      const get = await fetch(baseUrl + image.body.url);
      assert.equal(get.headers.get('content-type'), 'image/webp');
      const stored = Buffer.from(await get.arrayBuffer());
      assert.equal(sniffUploadMagicMime(stored), 'image/webp');
      assert.equal(crypto.createHash('sha256').update(stored).digest('hex'), image.body.blob);
      assert.equal((await fetchJson(baseUrl + '/api/images', request)).body.blob, image.body.blob);
      const file = await fetchJson(baseUrl + '/api/files', request);
      assert.equal(file.status, 200);
      assert.deepEqual(Buffer.from(await (await fetch(baseUrl + file.body.url)).arrayBuffer()), bytes);
    }
    for (const body of [avif.subarray(0, 24), PNG_BYTES.subarray(0, 8), JPEG_BYTES.subarray(0, 20), WEBP_BYTES.subarray(0, 20), GIF89_BYTES.subarray(0, 10)]) {
      const bad = await fetchJson(baseUrl + '/api/images', { method: 'POST', body });
      assert.equal(bad.status, 415);
      assert.equal(bad.body.code, 'UNSUPPORTED_MEDIA_TYPE');
    }
  });

  it('saves uploaded images under real extensions (.png/.jpg/.webp/.gif) instead of .bin', async () => {
    const cases = [
      { label: 'PNG', bytes: PNG_BYTES, header: 'image/png', expectedMime: 'image/png', expectedExt: '.png' },
      { label: 'JPEG-octet', bytes: JPEG_BYTES, header: 'application/octet-stream', expectedMime: 'image/jpeg', expectedExt: '.jpg' },
      { label: 'WebP-octet', bytes: WEBP_BYTES, header: 'application/octet-stream', expectedMime: 'image/webp', expectedExt: '.webp' },
      { label: 'GIF87a', bytes: GIF87_BYTES, header: 'application/octet-stream', expectedMime: 'image/gif', expectedExt: '.gif' },
      { label: 'GIF89a', bytes: GIF89_BYTES, header: 'application/octet-stream', expectedMime: 'image/gif', expectedExt: '.gif' },
    ];

    for (const tc of cases) {
      const up = await fetchJson(`${baseUrl}/api/images`, {
        method: 'POST',
        headers: { 'Content-Type': tc.header },
        body: tc.bytes,
      });
      assert.equal(up.status, 200, `${tc.label} upload failed`);
      const blob = up.body.blob as string;
      assert.equal(up.body.mime, tc.expectedMime, `${tc.label} mime mismatch`);

      const expectedFile = path.join(uploadsDir, 'images', `${blob}${tc.expectedExt}`);
      const legacyBin = path.join(uploadsDir, 'images', `${blob}.bin`);
      assert.equal(fs.existsSync(expectedFile), true, `${tc.label} must be saved as ${expectedFile}`);
      assert.equal(fs.existsSync(legacyBin), false, `${tc.label} must not be saved as .bin`);
      assert.deepEqual(fs.readFileSync(expectedFile), tc.bytes);

      const getRes = await fetch(`${baseUrl}/api/images/${blob}`);
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get('content-type'), tc.expectedMime);
      assert.equal(getRes.headers.get('content-disposition'), null);
      assert.deepEqual(Buffer.from(await getRes.arrayBuffer()), tc.bytes);

      const dlRes = await fetch(`${baseUrl}/api/images/${blob}?download=1`);
      assert.equal(dlRes.status, 200);
      assert.equal(dlRes.headers.get('content-type'), tc.expectedMime);
      const disp = dlRes.headers.get('content-disposition') ?? '';
      assert.match(disp, /^attachment;/i);
      assert.ok(disp.includes(`${blob}${tc.expectedExt}`), `expected ${blob}${tc.expectedExt} in ${disp}`);
      assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), tc.bytes);
    }
  });

  it('saves uploaded files with real extensions from magic bytes, MIME, or filename', async () => {
    // 1. Extensionless screenshot with octet-stream -> magic bytes -> .png
    const shotUp = await fetchJson(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'screenshot' },
      body: PNG_BYTES,
    });
    assert.equal(shotUp.status, 200);
    assert.equal(shotUp.body.mime, 'image/png');
    const shotId = shotUp.body.id as string;
    assert.equal(fs.existsSync(path.join(uploadsDir, 'files', `${shotId}.png`)), true);
    assert.equal(fs.existsSync(path.join(uploadsDir, 'files', `${shotId}.bin`)), false);

    // 2. PDF via magic bytes
    const pdfUp = await fetchJson(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'spec' },
      body: PDF_BYTES,
    });
    assert.equal(pdfUp.status, 200);
    assert.equal(pdfUp.body.mime, 'application/pdf');
    assert.equal(fs.existsSync(path.join(uploadsDir, 'files', `${pdfUp.body.id as string}.pdf`)), true);

    // 3. Markdown via filename extension
    const mdUp = await fetchJson(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'notes.md' },
      body: '# Heading\n',
    });
    assert.equal(mdUp.status, 200);
    assert.equal(fs.existsSync(path.join(uploadsDir, 'files', `${mdUp.body.id as string}.md`)), true);

    // 4. Plain text via MIME
    const text = '中文附件内容';
    const txtUp = await fetchJson(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'X-File-Name': 'plain' },
      body: text,
    });
    assert.equal(txtUp.status, 200);
    assert.equal(fs.existsSync(path.join(uploadsDir, 'files', `${txtUp.body.id as string}.txt`)), true);

    const txtRes = await fetch(`${baseUrl}/api/files/${txtUp.body.id}`);
    assert.equal(txtRes.status, 200);
    assert.equal(txtRes.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.match(txtRes.headers.get('content-disposition') ?? '', /^inline;/);
    assert.equal(txtRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await txtRes.text(), text);

    // 5. Plain text & markdown starting with "BM\n..." preserve text MIME (never misclassified as image/bmp)
    const bmTxtUp = await fetchJson(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'X-File-Name': 'status.txt' },
      body: 'BM\nProject status notes\n',
    });
    assert.equal(bmTxtUp.status, 200);
    assert.equal(bmTxtUp.body.mime, 'text/plain');
    assert.equal(fs.existsSync(path.join(uploadsDir, 'files', `${bmTxtUp.body.id as string}.txt`)), true);
    assert.equal(fs.existsSync(path.join(uploadsDir, 'files', `${bmTxtUp.body.id as string}.bmp`)), false);

    const bmMdUp = await fetchJson(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/markdown', 'X-File-Name': 'status.md' },
      body: 'BM\nProject status notes\n',
    });
    assert.equal(bmMdUp.status, 200);
    assert.equal(bmMdUp.body.mime, 'text/markdown');
    assert.equal(fs.existsSync(path.join(uploadsDir, 'files', `${bmMdUp.body.id as string}.md`)), true);
    assert.equal(fs.existsSync(path.join(uploadsDir, 'files', `${bmMdUp.body.id as string}.bmp`)), false);

    // Verify GET round-trip for each
    const gotShot = await fetch(`${baseUrl}/api/files/${shotId}`);
    assert.equal(gotShot.status, 200);
    assert.equal(gotShot.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await gotShot.arrayBuffer()), PNG_BYTES);
  });

  it('maintains 100% backward compatibility reading legacy <id>.bin and <blob>.bin files on disk', async () => {
    const filesDir = path.join(uploadsDir, 'files');
    const imagesDir = path.join(uploadsDir, 'images');
    fs.mkdirSync(filesDir, { recursive: true });
    fs.mkdirSync(imagesDir, { recursive: true });

    // Legacy file stored as <id>.bin with meta lacking `ext`
    const legacyFileId = 'legacy-file-1234';
    const legacyFileBytes = Buffer.from('legacy file content');
    fs.writeFileSync(path.join(filesDir, `${legacyFileId}.bin`), legacyFileBytes);
    fs.writeFileSync(
      path.join(filesDir, `${legacyFileId}.meta.json`),
      JSON.stringify({
        id: legacyFileId,
        name: 'legacy.txt',
        mime: 'text/plain',
        size: legacyFileBytes.byteLength,
        createdAt: Date.now(),
      }),
    );

    const fileRes = await fetch(`${baseUrl}/api/files/${legacyFileId}`);
    assert.equal(fileRes.status, 200);
    assert.equal(fileRes.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.deepEqual(Buffer.from(await fileRes.arrayBuffer()), legacyFileBytes);

    // Legacy image stored as <blob>.bin with meta lacking `ext`
    const legacyBlob = crypto.createHash('sha256').update(PNG_BYTES).digest('hex');
    fs.writeFileSync(path.join(imagesDir, `${legacyBlob}.bin`), PNG_BYTES);
    fs.writeFileSync(
      path.join(imagesDir, `${legacyBlob}.meta.json`),
      JSON.stringify({
        id: legacyBlob,
        name: `${legacyBlob}.png`,
        mime: 'image/png',
        size: PNG_BYTES.byteLength,
        createdAt: Date.now(),
      }),
    );

    const imgRes = await fetch(`${baseUrl}/api/images/${legacyBlob}`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), PNG_BYTES);
  });

  it('hardens magic sniffing, active extensions, /api/images PDF mismatch, MIME alignment, and corrupt meta', async () => {
    // 1. Full 8-byte PNG signature required (4-byte prefix alone must not sniff as PNG)
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x00]);
    assert.equal(sniffUploadMagicMime(fakePng), null);

    // 2. Prototype keys never return Object.prototype properties
    assert.equal(resolveUploadExtension('constructor', undefined, Buffer.from('x')), '.bin');
    assert.equal(resolveUploadExtension('toString', undefined, Buffer.from('x')), '.bin');

    // 3. Active/executable extensions store as .bin while preserving meta.name and meta.mime
    for (const tc of [
      { name: 'evil.html', mime: 'text/html', body: '<script>alert(1)</script>', expectAttachment: true },
      { name: 'icon.svg', mime: 'image/svg+xml', body: '<svg onload=alert(1)/>', expectAttachment: true },
      { name: 'app.js', mime: 'text/javascript', body: 'alert(1)', expectAttachment: true },
      { name: 'run.sh', mime: 'application/x-sh', body: '#!/bin/sh\necho hi\n', expectAttachment: false },
    ]) {
      const up = await fetchJson(`${baseUrl}/api/files`, {
        method: 'POST',
        headers: { 'Content-Type': tc.mime, 'X-File-Name': tc.name },
        body: tc.body,
      });
      assert.equal(up.status, 200);
      const id = up.body.id as string;
      assert.equal(up.body.name, tc.name);
      assert.equal(up.body.mime, tc.mime);
      assert.equal(fs.existsSync(path.join(uploadsDir, 'files', `${id}.bin`)), true, `${tc.name} must store as .bin`);
      assert.equal(fs.existsSync(path.join(uploadsDir, 'files', `${id}${path.extname(tc.name)}`)), false);

      const getRes = await fetch(`${baseUrl}/api/files/${id}`);
      assert.equal(getRes.status, 200);
      if (tc.expectAttachment) {
        assert.match(getRes.headers.get('content-disposition') ?? '', /^attachment;/);
      }
    }

    // 4. POST /api/images with PDF bytes must be rejected with 415 UNSUPPORTED_MEDIA_TYPE and write nothing
    const pdfImgUp = await fetchJson(`${baseUrl}/api/images`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf' },
      body: PDF_BYTES,
    });
    assert.equal(pdfImgUp.status, 415);
    assert.equal(pdfImgUp.body.code, 'UNSUPPORTED_MEDIA_TYPE');
    const pdfBlob = crypto.createHash('sha256').update(PDF_BYTES).digest('hex');
    assert.equal(fs.existsSync(path.join(uploadsDir, 'images', `${pdfBlob}.pdf`)), false);
    assert.equal(fs.existsSync(path.join(uploadsDir, 'images', `${pdfBlob}.png`)), false);
    assert.equal(fs.existsSync(path.join(uploadsDir, 'images', `${pdfBlob}.meta.json`)), false);

    // 5. POST /api/files aligns meta.mime with magicMime & treats binary/octet-stream uniformly
    const binOctetPng = await fetchJson(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'binary/octet-stream', 'X-File-Name': 'shot' },
      body: PNG_BYTES,
    });
    assert.equal(binOctetPng.status, 200);
    assert.equal(binOctetPng.body.mime, 'image/png');
    assert.equal(fs.existsSync(path.join(uploadsDir, 'files', `${binOctetPng.body.id as string}.png`)), true);

    const mislabeledJpeg = await fetchJson(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'X-File-Name': 'fake.txt' },
      body: JPEG_BYTES,
    });
    assert.equal(mislabeledJpeg.status, 200);
    assert.equal(mislabeledJpeg.body.mime, 'image/jpeg');
    assert.equal(fs.existsSync(path.join(uploadsDir, 'files', `${mislabeledJpeg.body.id as string}.jpg`)), true);

    // 6. Corrupt null / array .meta.json returns 404 (not 500) and parameterized active MIME forces attachment
    const filesDir = path.join(uploadsDir, 'files');
    fs.mkdirSync(filesDir, { recursive: true });
    fs.writeFileSync(path.join(filesDir, 'null-meta.meta.json'), 'null');
    fs.writeFileSync(path.join(filesDir, 'null-meta.bin'), 'x');
    assert.equal((await fetch(`${baseUrl}/api/files/null-meta`)).status, 404);

    fs.writeFileSync(path.join(filesDir, 'arr-meta.meta.json'), '[]');
    fs.writeFileSync(path.join(filesDir, 'arr-meta.bin'), 'x');
    assert.equal((await fetch(`${baseUrl}/api/files/arr-meta`)).status, 404);

    fs.writeFileSync(path.join(filesDir, 'param-html.bin'), '<h1>hi</h1>');
    fs.writeFileSync(
      path.join(filesDir, 'param-html.meta.json'),
      JSON.stringify({ id: 'param-html', name: 'x.html', mime: 'TEXT/HTML; charset=utf-8', ext: '.bin', size: 11, createdAt: 1 }),
    );
    const paramHtmlRes = await fetch(`${baseUrl}/api/files/param-html`);
    assert.equal(paramHtmlRes.status, 200);
    assert.match(paramHtmlRes.headers.get('content-disposition') ?? '', /^attachment;/);
  });

  it('keeps RuntimeSettingsStore & default atomicWriteFile at 0o600 while /api/files and /api/images persist owner-only files under umask 0077', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
    const prevUmask = process.umask(0o077);
    try {
      // 1. Default atomicWriteFile and RuntimeSettingsStore MUST stay strictly 0o600
      const defaultDir = path.join(tmpDir, 'default-mode');
      atomicWriteFile(defaultDir, 'secret.json', '{"k":"v"}');
      assert.equal(fs.statSync(path.join(defaultDir, 'secret.json')).mode & 0o777, 0o600);

      const settingsPath = path.join(tmpDir, 'runtime-settings.json');
      const settingsStore = new RuntimeSettingsStore(settingsPath);
      settingsStore.setPatch({ defaultModel: 'google/gemini-2.5-pro' });
      assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600);

      // 2. Explicit mode in atomicWriteFile overrides restrictive process umask via fchmodSync
      atomicWriteFile(defaultDir, 'shared.txt', 'hello', { mode: 0o644 });
      assert.equal(fs.statSync(path.join(defaultDir, 'shared.txt')).mode & 0o777, 0o644);

      // 3. POST /api/files persists both payload and .meta.json with owner-only permissions
      const fileRes = await fetchJson(`${baseUrl}/api/files`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/markdown', 'X-File-Name': 'spec.md' },
        body: '# Owner upload\n',
      });
      assert.equal(fileRes.status, 200);
      const fileId = fileRes.body.id as string;
      assert.equal(fs.statSync(path.join(uploadsDir, 'files', `${fileId}.md`)).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(uploadsDir, 'files', `${fileId}.meta.json`)).mode & 0o777, 0o600);

      // 4. POST /api/images persists both image and .meta.json with owner-only permissions
      const imgRes = await fetchJson(`${baseUrl}/api/images`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: PNG_BYTES,
      });
      assert.equal(imgRes.status, 200);
      const imgId = imgRes.body.blob as string;
      assert.equal(fs.statSync(path.join(uploadsDir, 'images', `${imgId}.png`)).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(uploadsDir, 'images', `${imgId}.meta.json`)).mode & 0o777, 0o600);
    } finally {
      process.umask(prevUmask);
    }
  });

  it('R53: preserves safe Office document/spreadsheet extensions (.xlsx/.docx/.pptx etc.) on disk instead of .bin', async () => {
    const fakeZipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    const cases = [
      { name: 'report.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', body: fakeZipBytes, expectedExt: '.xlsx' },
      { name: 'legacy.xls', mime: 'application/vnd.ms-excel', body: Buffer.from('xls-bytes'), expectedExt: '.xls' },
      { name: 'proposal.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', body: fakeZipBytes, expectedExt: '.docx' },
      { name: 'legacy.doc', mime: 'application/msword', body: Buffer.from('doc-bytes'), expectedExt: '.doc' },
      { name: 'deck.pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', body: fakeZipBytes, expectedExt: '.pptx' },
      { name: 'legacy.ppt', mime: 'application/vnd.ms-powerpoint', body: Buffer.from('ppt-bytes'), expectedExt: '.ppt' },
      { name: 'sheet.ods', mime: 'application/vnd.oasis.opendocument.spreadsheet', body: fakeZipBytes, expectedExt: '.ods' },
      { name: 'doc.odt', mime: 'application/vnd.oasis.opendocument.text', body: fakeZipBytes, expectedExt: '.odt' },
      { name: 'slides.odp', mime: 'application/vnd.oasis.opendocument.presentation', body: fakeZipBytes, expectedExt: '.odp' },
      { name: 'notes.rtf', mime: 'application/rtf', body: Buffer.from('{\\rtf1 hi}'), expectedExt: '.rtf' },
      { name: 'table.tsv', mime: 'text/tab-separated-values', body: Buffer.from('a\tb\n1\t2\n'), expectedExt: '.tsv' },
      // Browsers/OS may label ZIP-based Office files as application/zip or application/octet-stream
      { name: 'zip-labeled.xlsx', mime: 'application/zip', body: fakeZipBytes, expectedExt: '.xlsx' },
      { name: 'octet-labeled.docx', mime: 'application/octet-stream', body: fakeZipBytes, expectedExt: '.docx' },
      { name: 'zip-labeled.pptx', mime: 'application/x-zip-compressed', body: fakeZipBytes, expectedExt: '.pptx' },
    ];

    for (const tc of cases) {
      const up = await fetchJson(`${baseUrl}/api/files`, {
        method: 'POST',
        headers: { 'Content-Type': tc.mime, 'X-File-Name': tc.name },
        body: tc.body,
      });
      assert.equal(up.status, 200, `${tc.name} upload failed`);
      const id = up.body.id as string;
      const diskPath = path.join(uploadsDir, 'files', `${id}${tc.expectedExt}`);
      assert.equal(fs.existsSync(diskPath), true, `${tc.name} must be stored as ${tc.expectedExt}`);
      assert.equal(fs.existsSync(path.join(uploadsDir, 'files', `${id}.bin`)), false, `${tc.name} must not fall back to .bin`);

      const getRes = await fetch(`${baseUrl}/api/files/${id}`);
      assert.equal(getRes.status, 200);
      assert.match(getRes.headers.get('content-disposition') ?? '', /^attachment;/);
      assert.equal(getRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(getRes.headers.get('content-security-policy'), 'sandbox');
      assert.deepEqual(Buffer.from(await getRes.arrayBuffer()), tc.body);
    }

    // Macro-enabled Office formats remain .bin for safety
    for (const macroName of ['macro.xlsm', 'macro.docm', 'macro.pptm']) {
      assert.equal(resolveUploadExtension('application/octet-stream', macroName, fakeZipBytes), '.bin');
    }
  });

  it('normalizes raw screenshots above the model reader limit before storage', async () => {
    const { crc32, deflateSync } = await import('node:zlib');
    const chunk = (type: string, data: Buffer) => {
      const bytes = Buffer.alloc(12 + data.length);
      bytes.writeUInt32BE(data.length, 0);
      bytes.write(type, 4);
      data.copy(bytes, 8);
      bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
      return bytes;
    };
    const width = 4096, height = 2304;
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 6;
    const pixels = Buffer.alloc((1 + width * 4) * height, 0xff);
    for (let i = 0; i < height; i++) pixels[i * (1 + width * 4)] = 0;
    const body = Buffer.concat([PNG_BYTES.subarray(0, 8), chunk('IHDR', header),
      chunk('IDAT', deflateSync(pixels, { level: 0 })), chunk('IEND', Buffer.alloc(0))]);
    // The same dimensions can also compress below the screen codec's 96 KiB fast path.
    const compact = Buffer.concat([PNG_BYTES.subarray(0, 8), chunk('IHDR', header),
      chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
    assert.ok(compact.length < 96 * 1024);
    const small = await fetchJson(baseUrl + '/api/images', { method: 'POST', body: compact });
    assert.equal(small.status, 200, small.raw);
    assert.ok(body.length > gw.config.maxUploadBytes);
    const result = await fetchJson(baseUrl + '/api/images', { method: 'POST', body });
    assert.equal(result.status, 200, result.raw);
    const stored = Buffer.from(await (await fetch(baseUrl + result.body.url)).arrayBuffer());
    assert.equal(sniffUploadMagicMime(stored), 'image/webp');
    assert.ok(stored.length <= 500 * 1024);
    assert.equal(result.body.size, stored.length);
    assert.equal(result.body.blob, small.body.blob);
    const { PhotonImage } = await import('@silvia-odwyer/photon-node');
    const decoded = PhotonImage.new_from_byteslice(stored);
    try {
      assert.equal(decoded.get_width(), 1568);
      assert.equal(decoded.get_height(), 882);
    } finally { decoded.free(); }
    assert.equal(crypto.createHash('sha256').update(stored).digest('hex'), result.body.blob);
    assert.equal(gw.config.maxImageUploadBytes, 64 * 1024 * 1024);
    assert.equal(gw.config.maxUploadBytes, 25 * 1024 * 1024);
  });

  it('R53: separates upload maxUploadBytes from JSON maxBodyBytes and returns clear size-limit 413', async () => {
    const gwSep = new GatewayServer({
      env: {},
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      socketPath,
      requireAuth: false,
      maxBodyBytes: 4096,
      maxUploadBytes: 32 * 1024,
      outbound: { pollMs: 60_000 },
    });
    const addr = await gwSep.start();
    try {
      // 1. JSON body exceeding maxBodyBytes (4 KiB) is still rejected with 413
      const bigJson = await fetchJson(`${addr.url}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'defaultModel', value: 'x'.repeat(5000) }),
      });
      assert.equal(bigJson.status, 413);
      assert.equal(bigJson.body.code, 'PAYLOAD_TOO_LARGE');

      // 2. File & image uploads exceeding maxBodyBytes (4 KiB) but within maxUploadBytes (32 KiB) succeed and round-trip
      const mediumFile = Buffer.alloc(16 * 1024, 0x42);
      const fileUp = await fetchJson(`${addr.url}/api/files`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'budget.xlsx' },
        body: mediumFile,
      });
      assert.equal(fileUp.status, 200);
      const fileGet = await fetch(`${addr.url}${fileUp.body.url}`);
      assert.equal(fileGet.status, 200);
      assert.equal((await fileGet.arrayBuffer()).byteLength, mediumFile.byteLength);

      const paddedPng = Buffer.concat([PNG_BYTES, Buffer.alloc(10 * 1024, 0)]);
      const imgUp = await fetchJson(`${addr.url}/api/images`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: paddedPng,
      });
      assert.equal(imgUp.status, 200);
      const imgGet = await fetch(`${addr.url}${imgUp.body.url}`);
      assert.equal(imgGet.status, 200);
      assert.equal((await imgGet.arrayBuffer()).byteLength, paddedPng.byteLength);

      // 3. Upload exceeding maxUploadBytes (32 KiB) returns 413 with clear limit hint and maxBytes
      const hugeFile = await fetchJson(`${addr.url}/api/files`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'too-big.pdf' },
        body: Buffer.alloc(40 * 1024, 0x43),
      });
      assert.equal(hugeFile.status, 413);
      assert.equal(hugeFile.body.code, 'PAYLOAD_TOO_LARGE');
      assert.equal(hugeFile.body.maxBytes, 32 * 1024);
      assert.match(String(hugeFile.body.error), /32 KB/);
      const hugeImage = await fetchJson(`${addr.url}/api/images`, {
        method: 'POST', body: Buffer.concat([PNG_BYTES, Buffer.alloc(32 * 1024)]),
      });
      assert.equal(hugeImage.status, 413);
      assert.equal(hugeImage.body.maxBytes, 32 * 1024);
    } finally {
      await gwSep.close();
    }
  });

  it('R58-3: safe LRU fallback evicts inactive <30d uploads when >30d tier is insufficient, preventing permanent 507 deadlock', async () => {
    const stale40d = agePair('files', (await postFile(500)).body.id, 40);
    const lru5d = agePair('files', (await postFile(500)).body.id, 5);
    const lru2d = agePair('images', (await postImage()).body.blob, 2);
    const active = await postFile(300); // just uploaded (< active grace window)

    // Quota fits active (~450B) + new upload (~650B) + lru2d (~250B) = ~1350B,
    // so both stale40d and lru5d must be evicted (Tier 1 first, then Tier 2 LRU).
    env.LEAF_UPLOAD_QUOTA_BYTES = '1450';
    const next = await postFile(500);
    assert.equal(next.status, 200, 'upload must succeed via safe LRU fallback instead of 507 deadlock');
    assert.ok(stale40d.every((f) => !fs.existsSync(f)), 'Tier 1 (>30d) must evict first');
    assert.ok(lru5d.every((f) => !fs.existsSync(f)), 'Tier 2 oldest inactive (<30d, >10m) must evict next');
    assert.ok(lru2d.every((f) => fs.existsSync(f)), 'newer Tier 2 image should remain when enough space was freed');
    assert.equal((await fetch(baseUrl + active.body.url)).status, 200, 'recently active upload must stay protected');
  });

  for (const action of ['LRU', 'expired']) {
    it(`reclaims restored IM uploads (${action}) as a pair and protects other files`, async () => {
      const dir = path.join(uploadsDir, 'files');
      fs.mkdirSync(dir, { recursive: true });
      const writePair = (id: string, days: number, size: number) => {
        const at = new Date(Date.now() - days * 86_400_000);
        const bin = path.join(dir, id + '.bin');
        const meta = path.join(dir, id + '.meta.json');
        fs.writeFileSync(bin, Buffer.alloc(size));
        fs.writeFileSync(meta, JSON.stringify({ id, name: '合同.pdf', size, mime: 'application/pdf', ext: '.bin' }));
        for (const file of [bin, meta]) fs.utimesSync(file, at, at);
        return [bin, meta];
      };
      const idle = writePair('im-' + 'a'.repeat(64), action === 'expired' ? 31 : 1, 1000);
      const active = writePair('im-' + 'b'.repeat(64), 0, 10);
      const other = writePair('im-' + 'c'.repeat(63), 40, 10);
      const used = await getUploadsUsedBytes(uploadsDir);
      env.LEAF_UPLOAD_QUOTA_BYTES = String(used);
      assert.equal((await postFile(500)).status, 200);
      for (const file of idle) assert.equal(fs.existsSync(file), false);
      for (const file of [...active, ...other]) assert.equal(fs.existsSync(file), true);
    });
  }

  it('R58-3: enforces upload quota and returns 404 for retired DELETE /api/files/:id and DELETE /api/images/:blob', async () => {
    const draft = await postFile(500);
    assert.equal(draft.status, 200);
    const img = await postImage();
    assert.equal(img.status, 200);

    env.LEAF_UPLOAD_QUOTA_BYTES = '1100';
    assert.ok((await getUploadsUsedBytes(uploadsDir)) > 700);

    // Without reclaiming, a new 500B upload exceeds quota (active files protected)
    const blocked = await postFile(500);
    assert.equal(blocked.status, 507);
    assert.equal(blocked.body.code, 'UPLOAD_QUOTA_EXCEEDED');

    // Retired single-upload DELETE routes return 404
    assert.equal((await fetchJson(baseUrl + `/api/files/${draft.body.id}`, { method: 'DELETE' })).status, 404);
    assert.equal((await fetchJson(baseUrl + `/api/images/${img.body.blob}`, { method: 'DELETE' })).status, 404);
  });

  it('preserves mainstream safe source/config/patch extensions on disk while keeping active/executable extensions as.bin', async () => {
    const safeCases = [
      { name: 'Component.tsx', mime: 'text/plain', body: 'export const App = () => <div />;\n', expectedExt: '.tsx', inline: true },
      { name: 'App.jsx', mime: 'application/octet-stream', body: 'export default () => <main />;\n', expectedExt: '.jsx', inline: false },
      { name: 'mod.mjs', mime: 'application/octet-stream', body: 'export const v = 1;\n', expectedExt: '.mjs', inline: false },
      { name: 'mod.cjs', mime: 'application/octet-stream', body: 'module.exports = 1;\n', expectedExt: '.cjs', inline: false },
      { name: 'main.rs', mime: 'text/x-rust', body: 'fn main() { println!("hi"); }\n', expectedExt: '.rs', inline: false },
      { name: 'server.go', mime: 'text/plain', body: 'package main\nfunc main() {}\n', expectedExt: '.go', inline: true },
      { name: 'fix.patch', mime: 'text/x-patch', body: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n', expectedExt: '.patch', inline: false },
      { name: 'changes.diff', mime: 'text/plain', body: 'diff --git a/a b/a\n', expectedExt: '.diff', inline: true },
      { name: 'schema.sql', mime: 'application/sql', body: 'SELECT 1;\n', expectedExt: '.sql', inline: false },
      { name: 'Cargo.toml', mime: 'application/toml', body: '[package]\nname = "demo"\n', expectedExt: '.toml', inline: false },
      { name: 'styles.css', mime: 'text/css', body: 'body { color: red; }\n', expectedExt: '.css', inline: false },
      { name: 'theme.scss', mime: 'text/plain', body: '$c: #333;\n', expectedExt: '.scss', inline: true },
      { name: 'lib.cpp', mime: 'text/plain', body: 'int main() { return 0; }\n', expectedExt: '.cpp', inline: true },
      { name: 'header.hpp', mime: 'text/plain', body: '#pragma once\n', expectedExt: '.hpp', inline: true },
      { name: 'Main.java', mime: 'text/plain', body: 'class Main {}\n', expectedExt: '.java', inline: true },
      { name: 'App.kt', mime: 'text/plain', body: 'fun main() {}\n', expectedExt: '.kt', inline: true },
      { name: 'worker.rb', mime: 'text/plain', body: 'puts "hi"\n', expectedExt: '.rb', inline: true },
      { name: 'View.swift', mime: 'text/plain', body: 'struct View {}\n', expectedExt: '.swift', inline: true },
      { name: 'pom.xml', mime: 'application/xml', body: '<project />\n', expectedExt: '.xml', inline: false },
      { name: 'settings.ini', mime: 'text/plain', body: '[core]\nmode=1\n', expectedExt: '.ini', inline: true },
      { name: 'setup.cfg', mime: 'text/plain', body: '[metadata]\nname=demo\n', expectedExt: '.cfg', inline: true },
      { name: '.env.example', mime: 'text/plain', body: 'API_KEY=replace-me\n', expectedExt: '.example', inline: true },
    ];

    for (const tc of safeCases) {
      const up = await fetchJson(`${baseUrl}/api/files`, {
        method: 'POST',
        headers: { 'Content-Type': tc.mime, 'X-File-Name': tc.name },
        body: tc.body,
      });
      assert.equal(up.status, 200, `${tc.name} upload failed`);
      const id = up.body.id as string;
      const diskPath = path.join(uploadsDir, 'files', `${id}${tc.expectedExt}`);
      assert.equal(fs.existsSync(diskPath), true, `${tc.name} must be saved as ${tc.expectedExt}`);
      assert.equal(fs.existsSync(path.join(uploadsDir, 'files', `${id}.bin`)), false, `${tc.name} must not fall back to .bin`);
      assert.equal(resolveUpload(String(up.body.url), uploadsDir)?.localPath, fs.realpathSync(diskPath));

      const getRes = await fetch(`${baseUrl}/api/files/${id}`);
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(getRes.headers.get('content-security-policy'), 'sandbox');
      assert.match(getRes.headers.get('content-disposition') ?? '', tc.inline ? /^inline;/ : /^attachment;/);
      assert.equal(await getRes.text(), tc.body);
    }

    // Active web/shell/server-executable/binary extensions still fall back to .bin on disk
    for (const tc of [
      { name: 'page.html', mime: 'text/html', body: '<script>alert(1)</script>' },
      { name: 'vector.svg', mime: 'image/svg+xml', body: '<svg onload=alert(1)/>' },
      { name: 'script.js', mime: 'text/javascript', body: 'alert(1)' },
      { name: 'deploy.sh', mime: 'application/x-sh', body: '#!/bin/sh\nexit 0\n' },
      { name: 'deploy.bash', mime: 'application/octet-stream', body: '#!/bin/bash\nexit 0\n' },
      { name: 'deploy.zsh', mime: 'application/octet-stream', body: '#!/bin/zsh\nexit 0\n' },
      { name: 'index.php', mime: 'application/x-httpd-php', body: '<?php echo 1;' },
      { name: 'tool.exe', mime: 'application/octet-stream', body: 'MZ' },
    ]) {
      const up = await fetchJson(`${baseUrl}/api/files`, {
        method: 'POST',
        headers: { 'Content-Type': tc.mime, 'X-File-Name': tc.name },
        body: tc.body,
      });
      assert.equal(up.status, 200);
      const id = up.body.id as string;
      assert.equal(fs.existsSync(path.join(uploadsDir, 'files', `${id}.bin`)), true, `${tc.name} must remain .bin`);
      assert.equal(fs.existsSync(path.join(uploadsDir, 'files', `${id}${path.extname(tc.name)}`)), false);
    }

    // Uploaded .json with envelope-like keys round-trips byte-exact with safe headers
    const jsonPayload = JSON.stringify({
      text: 'Submit Button',
      content: 'Secondary copy',
      body: 'Body text',
      entries: [{ name: 'a.json', path: '/a.json', kind: 'file' }],
      version: 2,
    });
    const jsonUp = await fetchJson(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-File-Name': 'i18n.json' },
      body: jsonPayload,
    });
    assert.equal(jsonUp.status, 200);
    const jsonId = jsonUp.body.id as string;
    assert.equal(fs.existsSync(path.join(uploadsDir, 'files', `${jsonId}.json`)), true);
    const jsonGet = await fetch(`${baseUrl}/api/files/${jsonId}`);
    assert.equal(jsonGet.status, 200);
    assert.equal(jsonGet.headers.get('content-type'), 'application/json');
    assert.equal(jsonGet.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(jsonGet.headers.get('content-security-policy'), 'sandbox');
    assert.match(jsonGet.headers.get('content-disposition') ?? '', /^attachment;/);
    assert.equal(await jsonGet.text(), jsonPayload);
  });
});
