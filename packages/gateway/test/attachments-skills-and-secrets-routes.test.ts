import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
} from '../../kernel/src/index.ts';
import {
  DINGTALK_TOPIC_ROBOT,
  DingTalkAdapter,
  type DingTalkWebSocketLike,
} from '../../adapter-dingtalk/src/index.ts';
import type { ImInboundMessage } from '../src/index.ts';
import { GatewayServer, startGateway } from '../src/index.ts';
import { sniffAttachmentImageMime } from '../src/routes/uploads.ts';
import { fetchJson } from './helpers/http.ts';
import { startGatewayStack, type GatewayStackHandle } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const SAMPLE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const SAMPLE_JPEG_XMP = (() => {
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
const SAMPLE_PNG_XMP = Buffer.concat([
  SAMPLE_PNG.subarray(0, 33),
  Buffer.from('XML:com.adobe.xmp\0<?xml version="1.0"?><x:xmpmeta/>', 'ascii'),
  SAMPLE_PNG.subarray(33),
]);
const SAMPLE_WEBP = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x14, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from('VP8 ', 'ascii'),
]);
const SAMPLE_GIF87 = Buffer.concat([Buffer.from('GIF87a', 'ascii'), Buffer.from([0x01, 0x00, 0x01, 0x00])]);
const SAMPLE_GIF89 = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.from([0x01, 0x00, 0x01, 0x00])]);
const SAMPLE_BMP = (() => {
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
const SAMPLE_AVIF = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x1c]),
  Buffer.from('ftypavif', 'ascii'),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
  Buffer.from('mif1avif', 'ascii'),
]);
const SAMPLE_AVIS = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x14]),
  Buffer.from('ftypavis', 'ascii'),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
  Buffer.from('avis', 'ascii'),
]);

describe('Gateway read-only attachment route GET /api/attachments/:file', () => {
  it('enforces read authentication before serving attachments under ~/.leaf', async t => {
    const bytes = Buffer.from('<html>IM attachment</html>');
    const download = '/api/attachments/om_file.html?download=' + createHash('sha256').update(bytes).digest('hex');
    const stack = await startGatewayStack({
      prefix: 'leaf-att-auth-',
      gatewayOptions: (paths) => {
        t.mock.method(os, 'homedir', () => paths.dir);
        const attachmentsDir = path.join(paths.dir, '.leaf', 'attachments');
        fs.mkdirSync(attachmentsDir, { recursive: true });
        fs.writeFileSync(path.join(attachmentsDir, 'om_auth_test.png'), SAMPLE_PNG);
        fs.writeFileSync(path.join(attachmentsDir, 'om_file.html'), bytes);
        return {
          attachmentsDir,
          policyFilePath: path.join(paths.dir, 'policy.json'),
          requireAuth: true,
          authPassphrase: 'correct-horse-battery-staple',
          outbound: { pollMs: 60_000 },
        };
      },
    });
    try {
      const base = stack.baseUrl;
      assert.equal((await fetch(`${base}/api/attachments/om_auth_test.png`)).status, 401);
      assert.equal((await fetch(base + download)).status, 401);
      assert.equal((await fetch(base + download, { method: 'HEAD' })).status, 401);

      const loginRes = await fetch(`${base}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, 'X-Leaf-CSRF': '1' },
        body: JSON.stringify({ passphrase: 'correct-horse-battery-staple' }),
      });
      assert.equal(loginRes.status, 200);
      const cookieHeader = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      assert.ok(cookieHeader.length > 0);

      const authed = await fetch(`${base}/api/attachments/om_auth_test.png`, {
        headers: { Cookie: cookieHeader },
      });
      assert.equal(authed.status, 200);
      assert.equal(authed.headers.get('content-type'), 'image/png');
      assert.equal(authed.headers.get('content-security-policy'), "default-src 'none'");
      assert.equal(authed.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(authed.headers.get('cache-control'), 'private, max-age=31536000, immutable');
      assert.ok(authed.headers.get('etag'));
      assert.deepEqual(Buffer.from(await authed.arrayBuffer()), SAMPLE_PNG);
      const file = await fetch(base + download, { headers: { Cookie: cookieHeader } });
      assert.equal(file.status, 200);
      assert.equal(file.headers.get('content-type'), 'application/octet-stream');
      assert.match(file.headers.get('content-disposition')!, /^attachment;/);
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
    } finally {
      await stack.cleanup();
    }
  });

  it('sniffs PNG, JPEG, WebP, GIF, BMP, and AVIF magic bytes and returns strict CSP + nosniff headers', async () => {
    const fixtures: ReadonlyArray<{ name: string; bytes: Buffer; expectedMime: string }> = [
      { name: 'om_1_chart.png', bytes: SAMPLE_PNG, expectedMime: 'image/png' },
      { name: 'om_2_photo.jpg', bytes: SAMPLE_JPEG, expectedMime: 'image/jpeg' },
      { name: 'om_3_screen.webp', bytes: SAMPLE_WEBP, expectedMime: 'image/webp' },
      { name: 'om_4_anim87.gif', bytes: SAMPLE_GIF87, expectedMime: 'image/gif' },
      { name: 'om_5_anim89.gif', bytes: SAMPLE_GIF89, expectedMime: 'image/gif' },
      { name: 'om_6_legacy.bmp', bytes: SAMPLE_BMP, expectedMime: 'image/bmp' },
      { name: 'om_7_modern.avif', bytes: SAMPLE_AVIF, expectedMime: 'image/avif' },
      { name: 'om_8_seq.avif', bytes: SAMPLE_AVIS, expectedMime: 'image/avif' },
      { name: 'om_9_misnamed.jpg', bytes: SAMPLE_PNG, expectedMime: 'image/png' },
      { name: 'om_10_xmp_camera.jpg', bytes: SAMPLE_JPEG_XMP, expectedMime: 'image/jpeg' },
      { name: 'om_11_xmp_png.png', bytes: SAMPLE_PNG_XMP, expectedMime: 'image/png' },
    ];

    const stack = await startGatewayStack({
      prefix: 'leaf-att-sniff-',
      gatewayOptions: (paths) => {
        const attachmentsDir = path.join(paths.dir, 'attachments');
        fs.mkdirSync(attachmentsDir, { recursive: true });
        for (const f of fixtures) fs.writeFileSync(path.join(attachmentsDir, f.name), f.bytes);
        return {
          attachmentsDir,
          policyFilePath: path.join(paths.dir, 'policy.json'),
          requireAuth: false,
          outbound: { pollMs: 60_000 },
        };
      },
    });
    try {
      const base = stack.baseUrl;
      for (const f of fixtures) {
        const res = await fetch(`${base}/api/attachments/${encodeURIComponent(f.name)}`);
        assert.equal(res.status, 200, `Expected 200 for ${f.name}`);
        assert.equal(res.headers.get('content-type'), f.expectedMime);
        assert.equal(res.headers.get('content-security-policy'), "default-src 'none'");
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('cache-control'), 'private, max-age=31536000, immutable');
        assert.ok(res.headers.get('etag'));
        assert.deepEqual(Buffer.from(await res.arrayBuffer()), f.bytes);
      }

      const headRes = await fetch(`${base}/api/attachments/om_1_chart.png`, { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('content-type'), 'image/png');
      assert.equal(headRes.headers.get('cache-control'), 'private, max-age=31536000, immutable');
      const etag = headRes.headers.get('etag');
      assert.ok(etag, 'expected ETag header on /api/attachments/:id');
      assert.equal((await headRes.arrayBuffer()).byteLength, 0);

      const notModRes = await fetch(`${base}/api/attachments/om_1_chart.png`, {
        headers: { 'If-None-Match': etag },
      });
      assert.equal(notModRes.status, 304);
      assert.equal(notModRes.headers.get('etag'), etag);
      assert.equal(notModRes.headers.get('cache-control'), 'private, max-age=31536000, immutable');
      assert.equal((await notModRes.arrayBuffer()).byteLength, 0);

      const missRes = await fetch(`${base}/api/attachments/om_1_chart.png`, {
        headers: { 'If-None-Match': '"stale-etag"' },
      });
      assert.equal(missRes.status, 200);
      assert.deepEqual(Buffer.from(await missRes.arrayBuffer()), SAMPLE_PNG);
    } finally {
      await stack.cleanup();
    }
  });

  it('rejects path traversal, leading dots, symlinks, hardlinks, oversized >15MiB files, and non-image / SVG / HTML / XML payloads fail-closed', async () => {
    const nonImages: ReadonlyArray<{ name: string; content: Buffer }> = [
      { name: 'xss.svg', content: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>') },
      { name: 'disguised_svg.png', content: Buffer.from('  <svg onload="alert(1)"></svg>') },
      { name: 'bom_svg.png', content: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('<svg onload="alert(1)"/>')]) },
      { name: 'xml_svg.png', content: Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>') },
      { name: 'disguised_html.png', content: Buffer.from('<!doctype html><html><script>alert(1)</script></html>') },
      { name: 'ws_html.png', content: Buffer.from(' \n\t<html><body>xss</body></html>') },
      { name: 'disguised_xml.png', content: Buffer.from('<?xml version="1.0"?><root/>') },
      { name: 'polyglot_bmp.bmp', content: Buffer.from('BM<svg onload="alert(1)"></svg>') },
      { name: 'ascii_bm.bmp', content: Buffer.from('BM plain text not a bitmap header') },
      { name: 'bm_notes.bmp', content: Buffer.from('BM\nProject status notes\n') },
      { name: 'bm_long_notes.bmp', content: Buffer.from('BM\nProject status notes that exceed twenty-six bytes easily\n') },
      { name: 'truncated_bmp.bmp', content: Buffer.concat([Buffer.from('BM', 'ascii'), Buffer.from([0x3a, 0, 0, 0, 0, 0, 0, 0, 0x36, 0, 0, 0])]) },
      { name: 'doc.pdf', content: Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n') },
      { name: 'secret.json', content: Buffer.from('{"token":"secret"}') },
      { name: 'empty.png', content: Buffer.alloc(0) },
    ];

    const stack = await startGatewayStack({
      prefix: 'leaf-att-sec-',
      gatewayOptions: (paths) => {
        const attachmentsDir = path.join(paths.dir, 'attachments');
        fs.mkdirSync(attachmentsDir, { recursive: true });
        const validInside = path.join(attachmentsDir, 'om_valid.png');
        fs.writeFileSync(validInside, SAMPLE_PNG);
        fs.writeFileSync(path.join(attachmentsDir, 'om_key.pem'), SAMPLE_PNG);
        const outsidePng = path.join(paths.dir, 'outside.png');
        fs.writeFileSync(outsidePng, SAMPLE_PNG);
        fs.symlinkSync(outsidePng, path.join(attachmentsDir, 'sym_outside.png'));
        fs.symlinkSync(validInside, path.join(attachmentsDir, 'sym_inside.png'));
        const hardOrig = path.join(attachmentsDir, 'hard_orig.png');
        const hardCopy = path.join(attachmentsDir, 'hard_copy.png');
        fs.writeFileSync(hardOrig, SAMPLE_PNG);
        fs.linkSync(hardOrig, hardCopy);
        assert.equal(fs.lstatSync(hardCopy).nlink, 2);
        fs.mkdirSync(path.join(attachmentsDir, 'dir_disguise.png'));
        fs.writeFileSync(path.join(attachmentsDir, '.hidden.png'), SAMPLE_PNG);
        const oversizedBuf = Buffer.alloc(15 * 1024 * 1024 + 16);
        SAMPLE_PNG.copy(oversizedBuf, 0);
        fs.writeFileSync(path.join(attachmentsDir, 'too_large.png'), oversizedBuf);
        fs.writeFileSync(path.join(attachmentsDir, 'too_large.bin'), '');
        fs.truncateSync(path.join(attachmentsDir, 'too_large.bin'), 30 * 1024 * 1024 + 1);
        for (const bad of nonImages) {
          fs.writeFileSync(path.join(attachmentsDir, bad.name), bad.content);
          assert.equal(sniffAttachmentImageMime(bad.content), null, `Expected null magic mime for ${bad.name}`);
        }
        return {
          attachmentsDir,
          policyFilePath: path.join(paths.dir, 'policy.json'),
          requireAuth: false,
          outbound: { pollMs: 60_000 },
        };
      },
    });
    try {
      const base = stack.baseUrl;
      for (const seg of [
        '.hidden.png', '%2ehidden.png', '..%2Foutside.png', '..%5Coutside.png',
        'sub%2Fom_valid.png', 'sub%5Com_valid.png', 'om_valid%00.png', 'foo..bar.png',
        'bad$char.png', `${'a'.repeat(201)}.png`,
      ]) {
        const res = await fetch(`${base}/api/attachments/${seg}`);
        assert.equal(res.status, 400, `Expected 400 for unsafe segment ${seg}, got ${res.status}`);
      }

      assert.equal((await fetch(`${base}/api/attachments/does_not_exist.png`)).status, 404);

      const query = '?download=' + createHash('sha256').update(SAMPLE_PNG).digest('hex');
      assert.equal((await fetch(base + '/api/attachments/om_valid.png?download=1')).status, 400);
      assert.equal((await fetch(base + '/api/attachments/om_key.pem' + query)).status, 403);
      assert.equal((await fetch(base + '/api/attachments/too_large.bin' + query)).status, 413);
      for (const forbidden of ['sym_outside.png', 'sym_inside.png', 'hard_orig.png', 'hard_copy.png', 'dir_disguise.png']) {
        const res = await fetch(`${base}/api/attachments/${forbidden}`);
        assert.equal(res.status, 403, `Expected 403 for ${forbidden}, got ${res.status}`);
        assert.equal((await fetch(base + '/api/attachments/' + forbidden + query)).status, 403);
      }

      assert.equal((await fetch(`${base}/api/attachments/too_large.png`)).status, 413);

      for (const bad of nonImages) {
        const res = await fetch(`${base}/api/attachments/${bad.name}`);
        assert.equal(res.status, 415, `Expected 415 for ${bad.name}, got ${res.status}`);
      }

      const okRes = await fetch(`${base}/api/attachments/om_valid.png`);
      assert.equal(okRes.status, 200);
      assert.deepEqual(Buffer.from(await okRes.arrayBuffer()), SAMPLE_PNG);
    } finally {
      await stack.cleanup();
    }
  });

  it('serves DingTalk inbound attachments with Base64 msgId and tricky original filenames with HTTP 200 for both image previews and signed file downloads', async () => {
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');
    let attachmentsDir = '';
    const stack = await startGatewayStack({
      prefix: 'leaf-att-dt-e2e-',
      gatewayOptions: (paths) => {
        attachmentsDir = path.join(paths.dir, 'attachments');
        fs.mkdirSync(attachmentsDir, { recursive: true });
        return {
          attachmentsDir,
          policyFilePath: path.join(paths.dir, 'policy.json'),
          requireAuth: false,
          outbound: { pollMs: 60_000 },
        };
      },
    });
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    const mockWs: DingTalkWebSocketLike = {
      readyState: 0,
      addEventListener(type, fn) {
        let s = listeners.get(type);
        if (!s) { s = new Set(); listeners.set(type, s); }
        s.add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      send() {},
      close() {
        mockWs.readyState = 3;
      },
    };
    const emitWs = (type: string, ev: unknown) => {
      for (const fn of listeners.get(type) ?? []) fn(ev);
    };
    const inbound: ImInboundMessage[] = [];
    const adapter = new DingTalkAdapter({
      clientId: 'ding_gw_att_01',
      clientSecret: ['dt', 'gw', 'att', 'sec'].join('-'),
      ownerStaffId: 'staff-gw-1',
      attachmentsDir,
      fetchImpl: async (input, init) => {
        const u = String(input);
        if (u.endsWith('/v1.0/gateway/connections/open')) {
          return new Response(JSON.stringify({ endpoint: 'wss://wss.example.test/connect', ticket: 't1' }), { status: 200 });
        }
        if (u.endsWith('/v1.0/oauth2/accessToken')) {
          return new Response(JSON.stringify({ accessToken: 'tok-1', expireIn: 7200 }), { status: 200 });
        }
        if (u.endsWith('/v1.0/robot/messageFiles/download')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { downloadCode?: string };
          return new Response(JSON.stringify({ downloadUrl: `https://files.example.test/${body.downloadCode}` }), { status: 200 });
        }
        if (u === 'https://files.example.test/code-img') {
          return new Response(SAMPLE_PNG, { status: 200, headers: { 'content-type': 'image/png' } });
        }
        if (u === 'https://files.example.test/code-pdf') {
          return new Response(pdfBytes, { status: 200, headers: { 'content-type': 'application/pdf' } });
        }
        throw new Error(`Unexpected URL: ${u}`);
      },
      webSocketFactory: () => {
        setTimeout(() => { mockWs.readyState = 1; emitWs('open', {}); }, 2);
        return mockWs;
      },
    });
    try {
      await adapter.start({
        onInbound: async (msg) => {
          inbound.push(msg);
          return { inboxSeq: inbound.length, syncSeq: inbound.length };
        },
        resolveRoute: async () => ({ targetActorId: 'root', readUrgency: 'now' }),
      });
      await new Promise((r) => setTimeout(r, 15));

      emitWs('message', {
        data: JSON.stringify({
          type: 'CALLBACK',
          headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-img-1' },
          data: JSON.stringify({
            msgId: 'msgK2aB+cD/eF==',
            msgtype: 'picture',
            conversationType: '1',
            conversationId: 'cid-gw-1',
            senderStaffId: 'staff-gw-1',
            content: { downloadCode: 'code-img' },
          }),
        }),
      });
      emitWs('message', {
        data: JSON.stringify({
          type: 'CALLBACK',
          headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-file-1' },
          data: JSON.stringify({
            msgId: 'msgZ9yX+wV/uT==',
            msgtype: 'file',
            conversationType: '1',
            conversationId: 'cid-gw-1',
            senderStaffId: 'staff-gw-1',
            content: { downloadCode: 'code-img', fileName: 'Screenshot 2026 (1)..png' },
          }),
        }),
      });
      emitWs('message', {
        data: JSON.stringify({
          type: 'CALLBACK',
          headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-pdf-1' },
          data: JSON.stringify({
            msgId: 'msgP1qR+sT/uV==',
            msgtype: 'file',
            conversationType: '1',
            conversationId: 'cid-gw-1',
            senderStaffId: 'staff-gw-1',
            content: { downloadCode: 'code-pdf', fileName: 'Quarterly (2026)..pdf' },
          }),
        }),
      });

      const deadline = Date.now() + 5_000;
      while (inbound.length < 3 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(inbound.length, 3);

      const base = stack.baseUrl;
      const picDisk = path.basename(inbound[0]!.attachments![0]!.localPath!);
      const picRes = await fetch(`${base}/api/attachments/${encodeURIComponent(picDisk)}`);
      assert.equal(picRes.status, 200);
      assert.equal(picRes.headers.get('content-type'), 'image/png');
      assert.deepEqual(Buffer.from(await picRes.arrayBuffer()), SAMPLE_PNG);

      const screenshotAtt = inbound[1]!.attachments![0]!;
      const screenshotDisk = path.basename(screenshotAtt.localPath!);
      const screenshotPreview = await fetch(`${base}/api/attachments/${encodeURIComponent(screenshotDisk)}`);
      assert.equal(screenshotPreview.status, 200);
      assert.equal(screenshotPreview.headers.get('content-type'), 'image/png');
      assert.deepEqual(Buffer.from(await screenshotPreview.arrayBuffer()), SAMPLE_PNG);
      assert.ok(screenshotAtt.url);
      const screenshotDl = await fetch(`${base}${screenshotAtt.url}`);
      assert.equal(screenshotDl.status, 200);
      assert.deepEqual(Buffer.from(await screenshotDl.arrayBuffer()), SAMPLE_PNG);

      const pdfAtt = inbound[2]!.attachments![0]!;
      assert.ok(pdfAtt.url);
      const pdfDl = await fetch(`${base}${pdfAtt.url}`);
      assert.equal(pdfDl.status, 200);
      assert.equal(pdfDl.headers.get('content-type'), 'application/octet-stream');
      assert.deepEqual(Buffer.from(await pdfDl.arrayBuffer()), pdfBytes);
    } finally {
      await adapter.stop();
      await stack.cleanup();
    }
  });
});

describe('P1 Gateway File Download Attachment (F6)', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let uploadsDir: string;
  let settingsPath: string;
  let workRoot: string;
  let socketPath: string;
  let kernelDb: ReturnType<typeof openKernelDb>;
  let kernel: KernelServer;
  let kc: KernelClient;
  let gw: GatewayServer;
  let baseUrl: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-p1-f6-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    uploadsDir = path.join(tmpDir, 'uploads');
    settingsPath = path.join(tmpDir, 'settings.json');
    workRoot = path.join(tmpDir, 'work');
    socketPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(workRoot, { recursive: true });
    fs.mkdirSync(tracesDir, { recursive: true });

    kernelDb = openKernelDb(dbPath);
    kernel = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    kc = new KernelClient(socketPath);
    await kc.connect();

    await kc.request({
      op: 'actor.upsert',
      actor: {
        id: 'agent1',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        model: 'google/gemini-2.5-pro',
      },
    });

    gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      settingsPath,
      socketPath,
      workFileRoots: [workRoot],
      availableModels: ['google/gemini-2.5-pro'],
      defaultModel: 'google/gemini-2.5-pro',
      maxBodyBytes: 64 * 1024,
    });
    baseUrl = gw.address().url;
  });

  after(async () => {
    await gw.close();
    await kc.close();
    await kernel.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('GET /api/files/:id honors ?download=1 and ?download=true while restricting inline default to safe raster images + text/plain', async () => {
    const safeInlineCases = [
      { name: 'notes.txt', mime: 'text/plain', body: Buffer.from('hello plain text') },
      {
        name: 'pixel.png',
        mime: 'image/png',
        body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      },
    ];

    for (const tc of safeInlineCases) {
      const uploaded = await fetchJson(`${baseUrl}/api/files`, {
        method: 'POST',
        headers: {
          'Content-Type': tc.mime,
          'X-File-Name': tc.name,
        },
        body: tc.body,
      });
      assert.equal(uploaded.status, 200);
      const fileUrl = `${baseUrl}${uploaded.body.url as string}`;

      // Without ?download -> inline
      const inlineRes = await fetch(fileUrl);
      assert.equal(inlineRes.status, 200);
      const inlineDisp = inlineRes.headers.get('content-disposition') ?? '';
      assert.match(inlineDisp, /^inline;/, `${tc.mime} without ?download should be inline`);
      assert.doesNotMatch(inlineDisp, /^attachment;/);
      assert.deepEqual(Buffer.from(await inlineRes.arrayBuffer()), tc.body);

      // With ?download=1 -> attachment
      const dl1Res = await fetch(`${fileUrl}?download=1`);
      assert.equal(dl1Res.status, 200);
      assert.equal(
        dl1Res.headers.get('content-disposition'),
        `attachment; filename="${tc.name}"`,
        `${tc.mime} with ?download=1 should be attachment`,
      );
      assert.deepEqual(Buffer.from(await dl1Res.arrayBuffer()), tc.body);

      // With ?download=true -> attachment
      const dlTrueRes = await fetch(`${fileUrl}?download=true`);
      assert.equal(dlTrueRes.status, 200);
      assert.equal(
        dlTrueRes.headers.get('content-disposition'),
        `attachment; filename="${tc.name}"`,
        `${tc.mime} with ?download=true should be attachment`,
      );
      assert.deepEqual(Buffer.from(await dlTrueRes.arrayBuffer()), tc.body);
    }

    // Non-allowlisted MIME (e.g. application/json) defaults to attachment
    const jsonUp = await fetchJson(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-File-Name': 'data.json',
      },
      body: '{"ok":true}',
    });
    assert.equal(jsonUp.status, 200);
    const jsonRes = await fetch(`${baseUrl}${jsonUp.body.url as string}`);
    assert.equal(jsonRes.status, 200);
    assert.equal(jsonRes.headers.get('content-disposition'), 'attachment; filename="data.json"');
    assert.equal(await jsonRes.text(), '{"ok":true}');

    // Active MIME (text/html) -> always attachment even without ?download=1 or with ?download=0
    const htmlUp = await fetchJson(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/html',
        'X-File-Name': 'page.html',
      },
      body: '<h1>active</h1>',
    });
    assert.equal(htmlUp.status, 200);
    const htmlUrl = `${baseUrl}${htmlUp.body.url as string}`;

    const htmlDefault = await fetch(htmlUrl);
    assert.equal(htmlDefault.status, 200);
    assert.equal(
      htmlDefault.headers.get('content-disposition'),
      'attachment; filename="page.html"',
    );

    const htmlDl0 = await fetch(`${htmlUrl}?download=0`);
    assert.equal(htmlDl0.status, 200);
    assert.equal(
      htmlDl0.headers.get('content-disposition'),
      'attachment; filename="page.html"',
    );
  });
});

describe('R1-G1 Gateway P0/P1/P2 fixes', () => {
  let tmpDir: string;
  let workRoot: string;
  let dbPath: string;
  let tracesDir: string;
  let uploadsDir: string;
  let socketPath: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let kc: KernelClient;
  let gw: GatewayServer;
  let baseUrl: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r1-g1-'));
    workRoot = path.join(tmpDir, 'workspace');
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    uploadsDir = path.join(tmpDir, 'uploads');
    socketPath = path.join(tmpDir, 'kernel.sock');

    fs.mkdirSync(workRoot, { recursive: true });
    fs.mkdirSync(tracesDir, { recursive: true });

    kernelDb = openKernelDb(dbPath);
    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernelServer.start();
    kc = new KernelClient(socketPath);
    await kc.connect();

    await kc.request({
      op: 'actor.upsert',
      actor: {
        id: 'agent1',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        model: 'google/gemini-2.5-pro',
      },
    });

    await kc.request({
      op: 'actor.upsert',
      actor: {
        id: 'agent-r1',
        kind: 'worker',
        name: 'R1 Worker',
        parentId: 'agent1',
        status: 'idle',
        model: 'google/gemini-2.5-pro',
      },
    });

    gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      socketPath,
      requireAuth: false,
      workFileRoots: [workRoot],
    });
    await gw.start();
    baseUrl = gw.address().url;
  });

  after(async () => {
    await gw?.close();
    await kc?.close();
    await kernelServer?.close();
    kernelDb?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('2. GET /api/agents/:id/rounds returns trigger.messages as {ref,from,at,text} objects and tool actions with kind: call', async () => {
    const now = Date.now() - 20_000;
    const insMsg = kernelDb.raw.prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    insMsg.run(
      'message701',
      'agent-r1',
      'turn-701',
      'assistant',
      'message',
      'Summary for message 701',
      null,
      100,
      3,
      now,
      JSON.stringify({
        from: 'agent1',
        content: 'Please run diagnostics on gateway.',
      }),
    );
    insMsg.run(
      'tool702',
      'agent-r1',
      'turn-701',
      'tool',
      'tool',
      'run bash check',
      null,
      50,
      1,
      now + 1000,
      JSON.stringify({
        tool: 'bash',
        gist: 'run bash check',
        ok: true,
      }),
    );

    // Check listAgentRounds
    const listRes = await fetchJson(`${baseUrl}/api/agents/agent-r1/rounds?limit=20`);
    assert.equal(listRes.status, 200);
    const rounds = listRes.body.rounds as Array<Record<string, unknown>>;
    assert.ok(rounds.length >= 2);

    for (const rd of rounds) {
      const trig = rd.trigger as { messages: Array<Record<string, unknown>> };
      assert.ok(Array.isArray(trig.messages));
      for (const m of trig.messages) {
        assert.equal(typeof m, 'object', 'trigger.messages item must be an object, not a string');
        assert.ok(m !== null);
        assert.equal(typeof m.ref, 'string');
        assert.equal(typeof m.from, 'string');
        assert.equal(typeof m.at, 'number');
        assert.equal(typeof m.text, 'string');
      }
    }

    const msgRound = rounds.find((r) => r.id === 701);
    assert.ok(msgRound, 'expected round 701');
    const msgTrig = msgRound.trigger as { messages: Array<Record<string, unknown>> };
    assert.equal(msgTrig.messages.length, 1);
    assert.equal(msgTrig.messages[0].ref, 'message701');
    assert.equal(msgTrig.messages[0].from, 'agent1');
    assert.equal(msgTrig.messages[0].at, now);
    assert.equal(msgTrig.messages[0].text, 'Please run diagnostics on gateway.');

    const toolRound = rounds.find((r) => r.id === 702);
    assert.ok(toolRound, 'expected round 702');
    const toolActions = toolRound.actions as Array<Record<string, unknown>>;
    assert.equal(toolActions.length, 1);
    assert.equal(toolActions[0].kind, 'call', 'listAgentRounds tool action kind must be "call"');
  });

  it('3. POST /api/files with Chinese filename and x-file-type + GET inline & download=1 use RFC 6266 without ERR_INVALID_CHAR', async () => {
    const chineseName = '未命名附件.txt';
    const bodyText = '你好，世界！';
    const uploadRes = await fetchJson(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent(chineseName),
        'X-File-Type': 'text/plain',
      },
      body: bodyText,
    });
    assert.equal(uploadRes.status, 200);
    assert.equal(uploadRes.body.name, chineseName);
    assert.equal(uploadRes.body.mime, 'text/plain', 'x-file-type must take precedence over content-type');

    const fileUrl = `${baseUrl}${uploadRes.body.url as string}`;
    const expectedEncoded = encodeURIComponent(chineseName);

    // Inline GET
    const inlineRes = await fetch(fileUrl);
    assert.equal(inlineRes.status, 200, 'GET /api/files/:id with Chinese filename must not 500');
    assert.equal(inlineRes.headers.get('content-type'), 'text/plain; charset=utf-8');
    const inlineCd = inlineRes.headers.get('content-disposition') ?? '';
    assert.match(inlineCd, /^inline;\s*filename="[\x20-\x7e]+"/);
    assert.ok(
      inlineCd.includes(`filename*=UTF-8''${expectedEncoded}`),
      `Expected RFC 5987 filename*=UTF-8'' in "${inlineCd}"`,
    );
    assert.equal(await inlineRes.text(), bodyText);

    // Download GET
    const dlRes = await fetch(`${fileUrl}?download=1`);
    assert.equal(dlRes.status, 200, 'GET /api/files/:id?download=1 with Chinese filename must not 500');
    assert.equal(dlRes.headers.get('content-type'), 'text/plain');
    const dlCd = dlRes.headers.get('content-disposition') ?? '';
    assert.match(dlCd, /^attachment;\s*filename="[\x20-\x7e]+"/);
    assert.ok(
      dlCd.includes(`filename*=UTF-8''${expectedEncoded}`),
      `Expected RFC 5987 filename*=UTF-8'' in "${dlCd}"`,
    );
    assert.equal(await dlRes.text(), bodyText);
  });

  it('5. #4: POST/GET /api/files sniffs media magic bytes, serves inline 206/416/304/HEAD Range streaming, and downgrades spoofed media extensions', async () => {
    const ftypBox = (major: string) => {
      const hdr = Buffer.alloc(24);
      hdr.writeUInt32BE(24, 0);
      hdr.write('ftyp', 4, 'ascii');
      hdr.write(major, 8, 'ascii');
      hdr.writeUInt32BE(0, 12);
      hdr.write(major, 16, 'ascii');
      hdr.write('isom', 20, 'ascii');
      return Buffer.concat([hdr, Buffer.from('0123456789abcdef0123456789abcdef', 'ascii')]);
    };
    const wavHeader = Buffer.alloc(44);
    wavHeader.write('RIFF', 0, 'ascii');
    wavHeader.writeUInt32LE(36, 4);
    wavHeader.write('WAVEfmt ', 8, 'ascii');
    const samples: Array<{ name: string; reqMime: string; expectedMime: string; payload: Buffer }> = [
      { name: 'bug-repro.mp4', reqMime: 'video/mp4', expectedMime: 'video/mp4', payload: ftypBox('mp42') },
      { name: 'macos-clip.mov', reqMime: 'video/quicktime', expectedMime: 'video/quicktime', payload: ftypBox('qt  ') },
      { name: 'screen-recording.webm', reqMime: 'video/webm', expectedMime: 'video/webm', payload: Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]), Buffer.alloc(40, 0x5a)]) },
      { name: 'voice-note.m4a', reqMime: 'audio/mp4', expectedMime: 'audio/mp4', payload: ftypBox('M4A ') },
      { name: 'memo.mp3', reqMime: 'audio/mpeg', expectedMime: 'audio/mpeg', payload: Buffer.concat([Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x0a', 'binary'), Buffer.alloc(32, 0x11)]) },
      { name: 'clip.wav', reqMime: 'audio/wav', expectedMime: 'audio/wav', payload: wavHeader },
    ];

    for (const s of samples) {
      const up = await fetchJson(`${baseUrl}/api/files`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-File-Name': encodeURIComponent(s.name),
          'X-File-Type': s.reqMime,
        },
        body: s.payload,
      });
      assert.equal(up.status, 200, `upload failed for ${s.name}`);
      assert.equal(up.body.mime, s.expectedMime);
      const url = `${baseUrl}${up.body.url as string}`;

      const fullRes = await fetch(url);
      assert.equal(fullRes.status, 200);
      assert.equal(fullRes.headers.get('content-type'), s.expectedMime);
      assert.equal(fullRes.headers.get('accept-ranges'), 'bytes');
      assert.match(fullRes.headers.get('content-disposition') ?? '', /^inline;/);
      assert.ok((fullRes.headers.get('content-security-policy') ?? '').includes("media-src 'self' blob:"));
      const etag = fullRes.headers.get('etag') ?? '';
      assert.match(etag, /^"stat-[0-9a-f]+-[0-9a-f]{32}"$/);
      assert.deepEqual(Buffer.from(await fullRes.arrayBuffer()), s.payload);

      const headRes = await fetch(url, { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('content-length'), String(s.payload.length));
      assert.equal((await headRes.arrayBuffer()).byteLength, 0);

      const notMod = await fetch(url, { headers: { 'If-None-Match': etag } });
      assert.equal(notMod.status, 304);

      const partRes = await fetch(url, { headers: { Range: 'bytes=4-19', 'If-Range': etag } });
      assert.equal(partRes.status, 206);
      assert.equal(partRes.headers.get('content-range'), `bytes 4-19/${s.payload.length}`);
      assert.deepEqual(Buffer.from(await partRes.arrayBuffer()), s.payload.subarray(4, 20));

      const oobRes = await fetch(url, { headers: { Range: `bytes=${s.payload.length + 32}-` } });
      assert.equal(oobRes.status, 416);
      assert.equal(oobRes.headers.get('content-range'), `bytes */${s.payload.length}`);

      const dlRes = await fetch(`${url}?download=1`);
      assert.equal(dlRes.status, 200);
      assert.match(dlRes.headers.get('content-disposition') ?? '', /^attachment;/);
      assert.equal(dlRes.headers.get('content-security-policy'), 'sandbox');
    }

    // Spoofed .mp4 containing HTML/script bytes must downgrade to octet-stream attachment + sandbox
    const spoofBytes = Buffer.from('<!doctype html><script>alert(1)</script>', 'utf8');
    const spoofUp = await fetchJson(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: {
        'Content-Type': 'video/mp4',
        'X-File-Name': 'spoofed.mp4',
        'X-File-Type': 'video/mp4',
      },
      body: spoofBytes,
    });
    assert.equal(spoofUp.status, 200);
    assert.equal(spoofUp.body.mime, 'application/octet-stream');
    const spoofGet = await fetch(`${baseUrl}${spoofUp.body.url as string}`);
    assert.equal(spoofGet.status, 200);
    assert.equal(spoofGet.headers.get('content-type'), 'application/octet-stream');
    assert.match(spoofGet.headers.get('content-disposition') ?? '', /^attachment;/);
    assert.equal(spoofGet.headers.get('content-security-policy'), 'sandbox');
  });
});
