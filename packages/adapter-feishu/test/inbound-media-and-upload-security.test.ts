import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { GatewayServer } from '../../gateway/src/index.ts';
import { KernelServer, openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import { resolveIpcEndpoint } from '../../platform/src/ipc-endpoint.ts';
import { loadFeishuConfigFromEnv, normalizeUploadRoots, parseFeishuUploadRoots, resolveFeishuConfig } from '../src/config.ts';
import { FeishuAdapter, FeishuApiClient, feishuControlPlugin } from '../src/index.ts';
import { FeishuMediaValidationError } from '../src/api-client.ts';
import {
  appendInboundAttachmentsToText,
  extensionForMime,
  extractFeishuMessageText,
  extractFeishuResources,
  sanitizeFileToken,
  sniffImageMagicMime,
  sniffMimeType,
} from '../src/message-parser.ts';
import { jsonRes, SAMPLE_PNG } from './helpers.ts';

const SAMPLE_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');
const PDF_BYTES = SAMPLE_PDF;
const MINIMAL_PNG = SAMPLE_PNG;
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const WEBP_BYTES = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
const GIF89_BYTES = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00]);
const GIF87_BYTES = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00]);

describe('adapter-feishu: magic-byte sniffing & real image extensions on download', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-feishu-ext-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('extensionForMime falls back to magic bytes when MIME is application/octet-stream or missing', () => {
    assert.equal(extensionForMime('image/png'), '.png');
    assert.equal(extensionForMime('text/plain; charset=utf-8'), '.txt');
    assert.equal(extensionForMime('application/octet-stream', PNG_BYTES), '.png');
    assert.equal(extensionForMime('application/octet-stream', JPEG_BYTES), '.jpg');
    assert.equal(extensionForMime('', WEBP_BYTES), '.webp');
    assert.equal(extensionForMime('application/octet-stream', GIF87_BYTES), '.gif');
    assert.equal(extensionForMime('application/octet-stream', GIF89_BYTES), '.gif');
    assert.equal(extensionForMime('application/octet-stream', PDF_BYTES), '.pdf');
    assert.equal(extensionForMime('application/octet-stream', Buffer.from([0x00, 0x01, 0x02])), '.bin');

    assert.equal(sniffImageMagicMime(GIF87_BYTES), 'image/gif');
    assert.equal(sniffImageMagicMime(GIF89_BYTES), 'image/gif');
    assert.equal(sniffMimeType(WEBP_BYTES, 'binary/octet-stream', 'file'), 'image/webp');
    assert.equal(sniffMimeType(JPEG_BYTES, 'image/png', 'image'), 'image/jpeg');
  });

  it('downloads Feishu screenshots with octet-stream or missing MIME under real .png/.jpg/.webp/.gif extensions', async () => {
    const assets = new Map<string, { contentType: string | null; bytes: Buffer }>([
      ['img_png', { contentType: 'application/octet-stream', bytes: PNG_BYTES }],
      ['img_jpg', { contentType: null, bytes: JPEG_BYTES }],
      ['img_webp', { contentType: 'application/octet-stream', bytes: WEBP_BYTES }],
      ['img_gif', { contentType: 'binary/octet-stream', bytes: GIF89_BYTES }],
      ['file_noext_png', { contentType: 'application/octet-stream', bytes: PNG_BYTES }],
      ['file_bin_webp', { contentType: 'application/octet-stream', bytes: WEBP_BYTES }],
    ]);

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 'tok', expire: 7200 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const m = /\/resources\/([^?]+)/.exec(url);
      const key = m ? decodeURIComponent(m[1]!) : '';
      const asset = assets.get(key);
      if (!asset) return new Response('not found', { status: 404 });
      const headers: Record<string, string> = {};
      if (asset.contentType) headers['Content-Type'] = asset.contentType;
      return new Response(new Uint8Array(asset.bytes), { status: 200, headers });
    };

    const cfg = resolveFeishuConfig({
      appId: 'cli_test',
      appSecret: 'sec_test',
      attachmentsDir: tmpDir,
      fetchImpl: mockFetch,
    });
    const client = new FeishuApiClient(cfg);

    const pngAtt = await client.downloadMessageResource('om_1', 'img_png', 'image');
    assert.ok(pngAtt?.localPath?.endsWith('.png'), `expected .png, got ${pngAtt?.localPath}`);
    assert.equal(pngAtt?.mimeType, 'image/png');
    assert.equal(pngAtt?.base64, undefined, 'downloaded image must not embed base64');
    assert.equal(pngAtt?.dataUrl, undefined, 'downloaded image must not embed dataUrl');
    assert.deepEqual(fs.readFileSync(pngAtt!.localPath!), PNG_BYTES);

    const jpgAtt = await client.downloadMessageResource('om_2', 'img_jpg', 'image');
    assert.ok(jpgAtt?.localPath?.endsWith('.jpg'), `expected .jpg, got ${jpgAtt?.localPath}`);
    assert.equal(jpgAtt?.mimeType, 'image/jpeg');
    assert.deepEqual(fs.readFileSync(jpgAtt!.localPath!), JPEG_BYTES);

    const webpAtt = await client.downloadMessageResource('om_3', 'img_webp', 'image');
    assert.ok(webpAtt?.localPath?.endsWith('.webp'), `expected .webp, got ${webpAtt?.localPath}`);
    assert.equal(webpAtt?.mimeType, 'image/webp');
    assert.deepEqual(fs.readFileSync(webpAtt!.localPath!), WEBP_BYTES);

    const gifAtt = await client.downloadMessageResource('om_4', 'img_gif', 'image');
    assert.ok(gifAtt?.localPath?.endsWith('.gif'), `expected .gif, got ${gifAtt?.localPath}`);
    assert.equal(gifAtt?.mimeType, 'image/gif');
    assert.deepEqual(fs.readFileSync(gifAtt!.localPath!), GIF89_BYTES);

    // File message with extensionless screenshot filename
    const noExtAtt = await client.downloadMessageResource('om_5', 'file_noext_png', 'file', 'screenshot');
    assert.ok(noExtAtt?.localPath?.endsWith('screenshot.png'), `expected screenshot.png, got ${noExtAtt?.localPath}`);
    assert.deepEqual(fs.readFileSync(noExtAtt!.localPath!), PNG_BYTES);

    // File message with generic .bin filename containing WebP bytes
    const binAtt = await client.downloadMessageResource('om_6', 'file_bin_webp', 'file', 'capture.bin');
    assert.ok(binAtt?.localPath?.endsWith('capture.webp'), `expected capture.webp, got ${binAtt?.localPath}`);
    assert.deepEqual(fs.readFileSync(binAtt!.localPath!), WEBP_BYTES);
  });

  it('hardens MIME header validation, prototype safety, PNG 8-byte signature, and duplicate/truncated extensions', async () => {
    // 1. Prototype keys must never return Object.prototype functions
    assert.equal(extensionForMime('constructor'), '.bin');
    assert.equal(extensionForMime('toString'), '.bin');
    assert.equal(extensionForMime('__proto__'), '.bin');

    // 2. Active .html and .svg dropped from on-disk defaults
    assert.equal(extensionForMime('text/html'), '.bin');
    assert.equal(extensionForMime('image/svg+xml'), '.bin');

    // 3. Full 8-byte PNG signature required
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x00]);
    assert.equal(sniffImageMagicMime(fakePng), null);

    // 4. Invalid Content-Type headers are rejected by RFC MIME regex
    assert.equal(sniffMimeType(Buffer.from('hello'), 'not a mime', 'file', 'note.txt'), 'text/plain');
    assert.equal(sniffMimeType(Buffer.from('hello'), 'text/plain\r\nX-Inject: 1', 'file'), 'application/octet-stream');
    assert.equal(sniffMimeType(Buffer.from('hello'), 'image/*', 'image'), 'image/png');

    // 5. sanitizeFileToken preserves extension before 80-char stem truncation
    const longName = `${'a'.repeat(100)}.png`;
    const sanitized = sanitizeFileToken(longName);
    assert.ok(sanitized.length <= 80, `expected <= 80 chars, got ${sanitized.length}`);
    assert.ok(sanitized.endsWith('.png'), `expected .png preserved, got ${sanitized}`);

    // 6. downloadMessageResource avoids duplicate extensions (photo.png.bin, fileKey='img.png', trailing dot)
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 'tok', expire: 7200 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(new Uint8Array(PNG_BYTES), {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      });
    };

    const cfg = resolveFeishuConfig({
      appId: 'cli_test',
      appSecret: 'sec_test',
      attachmentsDir: tmpDir,
      fetchImpl: mockFetch,
    });
    const client = new FeishuApiClient(cfg);

    const dupBin = await client.downloadMessageResource('om_7', 'fk_1', 'file', 'photo.png.bin');
    assert.equal(dupBin?.name, 'photo.png');
    assert.ok(dupBin?.localPath?.endsWith('om_7_photo.png'), `got ${dupBin?.localPath}`);

    const keyWithExt = await client.downloadMessageResource('om_8', 'img.png', 'image');
    assert.equal(keyWithExt?.name, 'img.png');
    assert.ok(keyWithExt?.localPath?.endsWith('om_8_img.png'), `got ${keyWithExt?.localPath}`);

    const trailingDot = await client.downloadMessageResource('om_9', 'fk_2', 'file', 'screenshot.');
    assert.equal(trailingDot?.name, 'screenshot.png');
    assert.ok(trailingDot?.localPath?.endsWith('om_9_screenshot.png'), `got ${trailingDot?.localPath}`);

    const longDownload = await client.downloadMessageResource('om_10', 'fk_3', 'file', longName);
    assert.ok(longDownload?.name?.endsWith('.png'), `got ${longDownload?.name}`);
    assert.ok((longDownload?.name?.length ?? 999) <= 80);
  });
});


describe('adapter-feishu upload security hardening (unified policy + TOCTOU/hardlink)', () => {
  let tmpDir: string;
  let workDir: string;
  let server: http.Server;
  let apiBase: string;
  let uploadRequests: number;
  let messageRequests: number;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-feishu-sec-'));
    workDir = path.join(tmpDir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    uploadRequests = 0;
    messageRequests = 0;

    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'POST' && url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 't-sec', expire: 7200 }));
          return;
        }
        if (req.method === 'POST' && url.pathname === '/open-apis/im/v1/messages') {
          messageRequests += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: `om_sec_${messageRequests}` } }));
          return;
        }
        if (req.method === 'POST' && url.pathname === '/open-apis/im/v1/images') {
          uploadRequests += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 0, msg: 'ok', data: { image_key: `img_${uploadRequests}` } }));
          return;
        }
        if (req.method === 'POST' && url.pathname === '/open-apis/im/v1/files') {
          uploadRequests += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 0, msg: 'ok', data: { file_key: `file_${uploadRequests}` } }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as AddressInfo;
    apiBase = `http://127.0.0.1:${addr.port}/open-apis`;
  });

  afterEach(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('blocks sensitive files inside uploadRoots, hardlinks, and symlinks while allowing normal deliverables', async () => {
    const adapter = new FeishuAdapter({
      appId: 'cli_sec_app',
      appSecret: 'cli_sec_secret',
      apiBase,
      defaultChatId: 'oc_sec_chat',
      uploadRoots: [workDir],
    });

    // 1. All sensitive file classes inside workDir must be rejected before any HTTP call
    const sensitiveFiles = [
      'certs/server.pem',
      'certs/api.key',
      'certs/bundle.p12',
      'secrets/foo.txt',
      'my-credentials.json',
      'handover-jd.json',
      'sub/.env',
      '.env.production',
      'login.keychain-db',
      '.hidden-cred',
      'sub/auth.json',
    ];
    for (const rel of sensitiveFiles) {
      const full = path.join(workDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, 'SECRET_CONTENT\n', 'utf8');
      await assert.rejects(
        () => adapter.uploadFile(full),
        (err: unknown) => err instanceof FeishuMediaValidationError && err.code === 'FEISHU_MEDIA_PATH_DENIED',
        `Feishu uploadFile must block sensitive path ${rel}`,
      );
    }

    // ~/.ssh/id_rsa must also be blocked
    await assert.rejects(
      () => adapter.uploadFile('~/.ssh/id_rsa'),
      (err: unknown) => err instanceof FeishuMediaValidationError && err.code === 'FEISHU_MEDIA_PATH_DENIED',
    );

    // 2. Hardlink (nlink === 2) inside uploadRoots must be rejected fail-closed with HARDLINK_BLOCKED
    const orig = path.join(workDir, 'deliver', 'shared-inode.txt');
    const hardlink = path.join(workDir, 'deliver', 'hardlinked-copy.txt');
    fs.mkdirSync(path.dirname(orig), { recursive: true });
    fs.writeFileSync(orig, 'shared-bytes\n', 'utf8');
    fs.linkSync(orig, hardlink);
    assert.equal(fs.statSync(hardlink).nlink, 2);

    await assert.rejects(
      () => adapter.uploadFile(hardlink),
      (err: unknown) =>
        err instanceof FeishuMediaValidationError &&
        err.code === 'FEISHU_MEDIA_HARDLINK_BLOCKED' &&
        /HARDLINK_BLOCKED/.test(err.message),
    );
    const sendHardlinkRes = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_sec_chat',
      text: 'attached',
      attachments: [{ kind: 'file', type: 'file', name: 'hardlinked-copy.txt', localPath: hardlink }],
    });
    assert.equal(sendHardlinkRes.ok, false);
    assert.equal(sendHardlinkRes.error?.code, 'FEISHU_MEDIA_HARDLINK_BLOCKED');
    assert.equal(sendHardlinkRes.error?.retryable, false);
    assert.equal(messageRequests, 1);
    assert.equal(uploadRequests, 0);

    // 3. Symlink inside uploadRoots (even pointing to an allowed deliverable inside uploadRoots) is rejected via O_NOFOLLOW
    const reportPath = path.join(workDir, 'deliver', 'report.html');
    const chartPath = path.join(workDir, 'deliver', 'chart.png');
    const srcPath = path.join(workDir, 'src', 'index.ts');
    const docsPath = path.join(workDir, 'docs', 'README.md');
    fs.mkdirSync(path.dirname(srcPath), { recursive: true });
    fs.mkdirSync(path.dirname(docsPath), { recursive: true });
    fs.writeFileSync(reportPath, '<html><body>Report</body></html>', 'utf8');
    fs.writeFileSync(chartPath, MINIMAL_PNG);
    fs.writeFileSync(srcPath, 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(docsPath, '# Guide\n', 'utf8');

    const symlinkInside = path.join(workDir, 'deliver', 'symlink-report.html');
    fs.symlinkSync(reportPath, symlinkInside);
    await assert.rejects(
      () => adapter.uploadFile(symlinkInside),
      (err: unknown) => err instanceof FeishuMediaValidationError && err.code === 'FEISHU_MEDIA_PATH_DENIED',
    );

    // Zero network upload calls happened for any rejected file
    assert.equal(uploadRequests, 0);

    // 4. Normal deliverables succeed cleanly
    assert.equal(await adapter.uploadFile(reportPath), 'file_1');
    assert.equal(await adapter.uploadImage(chartPath), 'img_2');
    assert.equal(await adapter.uploadFile(srcPath), 'file_3');
    assert.equal(await adapter.uploadFile(docsPath), 'file_4');
    assert.equal(uploadRequests, 4);
  });
});


describe('Unicode filename preservation and safety in Feishu inbound media', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves CJK and Unicode filenames while neutralizing traversal, control chars, bidi overrides, and oversized UTF-8 names', async () => {
    assert.equal(sanitizeFileToken('采购合同原稿.txt'), '采购合同原稿.txt');
    assert.equal(sanitizeFileToken('采购合同终稿.txt'), '采购合同终稿.txt');
    assert.equal(sanitizeFileToken('2026年Q4_财务报表-v2.0.pdf'), '2026年Q4_财务报表-v2.0.pdf');
    assert.equal(sanitizeFileToken('日本語ファイル.md'), '日本語ファイル.md');
    assert.equal(sanitizeFileToken('한국어문서.txt'), '한국어문서.txt');
    assert.equal(sanitizeFileToken('e\u0301tude.txt'), 'étude.txt');
    assert.equal(sanitizeFileToken('合同\u0000\r\n\u202e终稿.txt'), '合同____终稿.txt');
    assert.equal(sanitizeFileToken('../../etc/passwd'), '_._etc_passwd');
    assert.equal(sanitizeFileToken('...'), 'file');

    const longCjk = sanitizeFileToken(`${'合'.repeat(80)}.txt`);
    assert.ok(longCjk.endsWith('.txt'));
    assert.ok(longCjk.length <= 80);
    assert.ok(Buffer.byteLength(longCjk, 'utf8') <= 160);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-feishu-i4180-'));
    tempDirs.push(tmpDir);

    const payloads = new Map<string, string>([
      ['fk_draft', '合同条款0'],
      ['fk_final', '合同条款1'],
    ]);

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 'tok', expire: 7200 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const key = url.includes('fk_draft') ? 'fk_draft' : 'fk_final';
      return new Response(Buffer.from(payloads.get(key)!, 'utf8'), {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      });
    };

    const client = new FeishuApiClient(
      resolveFeishuConfig({
        appId: 'cli_test',
        appSecret: 'sec_test',
        attachmentsDir: tmpDir,
        fetchImpl: mockFetch,
      }),
    );

    const draft = await client.downloadMessageResource('om_0', 'fk_draft', 'file', '采购合同原稿.txt');
    const finalDoc = await client.downloadMessageResource('om_1', 'fk_final', 'file', '采购合同终稿.txt');
    assert.equal(draft?.name, '采购合同原稿.txt');
    assert.equal(finalDoc?.name, '采购合同终稿.txt');
    assert.ok(draft?.localPath?.endsWith('om_0_采购合同原稿.txt'));
    assert.ok(finalDoc?.localPath?.endsWith('om_1_采购合同终稿.txt'));
    assert.equal(fs.readFileSync(draft!.localPath!, 'utf8'), '合同条款0');
    assert.equal(fs.readFileSync(finalDoc!.localPath!, 'utf8'), '合同条款1');

    const draftText = appendInboundAttachmentsToText('[feishu:file]', [draft!]);
    const finalText = appendInboundAttachmentsToText('[feishu:file]', [finalDoc!]);
    assert.ok(draftText.includes('[file: 采购合同原稿.txt]'));
    assert.ok(finalText.includes('[file: 采购合同终稿.txt]'));
  });
});


describe('Feishu extended-length Windows paths and UNC upload roots (B6.1)', () => {
  it('preserves extended-length drive paths, extended UNC paths, and UNC shares without prepending process.cwd()', () => {
    const parsed = parseFeishuUploadRoots('\\\\?\\C:\\work;D:\\data,\\\\?\\UNC\\example-host\\share\\dir;\\\\example-host\\share\\dir');
    assert.deepEqual(parsed, [
      '\\\\?\\C:\\work',
      'D:\\data',
      '\\\\?\\UNC\\example-host\\share\\dir',
      '\\\\example-host\\share\\dir',
    ]);
    for (const root of parsed) {
      assert.equal(root.includes(process.cwd()), false, `Must not prepend process.cwd() to Windows root: ${root}`);
    }

    const forwardSlashForms = parseFeishuUploadRoots('//?/C:/work://example-host/share/dir');
    assert.deepEqual(forwardSlashForms, ['\\\\?\\C:\\work', '\\\\example-host\\share\\dir']);

    const normalized = normalizeUploadRoots([
      '\\\\?\\C:\\work',
      '\\\\?\\UNC\\example-host\\share\\dir',
      '\\\\example-host\\share\\dir',
      'D:/data',
    ]);
    assert.deepEqual(normalized, [
      '\\\\?\\C:\\work',
      '\\\\?\\UNC\\example-host\\share\\dir',
      '\\\\example-host\\share\\dir',
      'D:\\data',
    ]);
  });
});


describe('Feishu inbound Markdown image syntax, Windows drive-colon roots, and barrel imports', () => {
  let tmpDir: string;
  let attachmentsDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3549-feishu-'));
    attachmentsDir = path.join(tmpDir, 'attachments');
    fs.mkdirSync(attachmentsDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses POSIX colon/comma roots AND Windows drive-letter paths without splitting C:', () => {
    assert.deepEqual(parseFeishuUploadRoots(''), []);
    assert.deepEqual(parseFeishuUploadRoots('   '), []);

    assert.deepEqual(parseFeishuUploadRoots('a:b,c'), [
      path.resolve('a'),
      path.resolve('b'),
      path.resolve('c'),
    ]);

    const posixWork = path.join(tmpDir, 'work');
    const posixDeliver = path.join(tmpDir, 'deliver');
    assert.deepEqual(parseFeishuUploadRoots(`/etc:${posixWork},${posixDeliver}:/var/lib/leaf`), [
      path.resolve(posixWork),
      path.resolve(posixDeliver),
    ]);

    assert.deepEqual(parseFeishuUploadRoots('C:\\a;D:\\b,E:/c'), ['C:\\a', 'D:\\b', 'E:\\c']);
    assert.deepEqual(parseFeishuUploadRoots('C:\\Users\\owner\\work:D:\\deliver;E:/reports'), [
      'C:\\Users\\owner\\work',
      'D:\\deliver',
      'E:\\reports',
    ]);

    const envCfg = loadFeishuConfigFromEnv({
      LEAF_FEISHU_APP_ID: 'cli_win',
      LEAF_FEISHU_APP_SECRET: 'sec_win',
      LEAF_FEISHU_UPLOAD_ROOTS: 'C:\\Users\\owner\\work;D:\\deliver,E:/reports',
    });
    assert.deepEqual(envCfg?.uploadRoots, ['C:\\Users\\owner\\work', 'D:\\deliver', 'E:\\reports']);
  });

  it('normalizes consecutive dots in sanitizeFileToken so filenames never contain ..', () => {
    assert.equal(sanitizeFileToken('screen..shot.png'), 'screen.shot.png');
    assert.equal(sanitizeFileToken('...screen...shot..v2.png...'), 'screen.shot.v2.png');
    assert.equal(sanitizeFileToken('..hidden..png'), 'hidden.png');
    assert.equal(sanitizeFileToken('...'), 'file');
    const boundaryLong = `${'a'.repeat(75)}.b.png`;
    const truncated = sanitizeFileToken(boundaryLong);
    assert.ok(truncated.length <= 80);
    assert.equal(truncated.includes('..'), false);
    assert.ok(truncated.endsWith('.png'));
  });

  it('generates standard Markdown ![alt](/api/attachments/file) for inbound images, preserves post text+image, normalizes .., and serves end-to-end via Gateway', async () => {
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = resolveIpcEndpoint({ dataDir: tmpDir, role: 'kernel' }).address;
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernelDb: KernelDb = openKernelDb(dbPath);
    const kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernelServer.start();

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 'tok-i3549', expire: 7200 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/resources/file_doc_pdf')) {
        return new Response(new Uint8Array(SAMPLE_PDF), {
          status: 200,
          headers: { 'Content-Type': 'application/pdf' },
        });
      }
      return new Response(new Uint8Array(SAMPLE_PNG), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      });
    };

    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      attachmentsDir,
      policyFilePath: path.join(tmpDir, 'policy.json'),
      socketPath,
      requireAuth: false,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: 'cli_i3549',
            appSecret: 'sec_i3549',
            verificationToken: 'tok_verify_i3549',
            ownerOpenId: 'ou_owner_1',
            inboundMode: 'webhook',
            attachmentsDir,
            fetchImpl: mockFetch,
          },
        },
      ],
      outbound: { pollMs: 60_000 },
    });

    try {
      await gw.start();
      const feishu = gw.adapters.get('feishu') as FeishuAdapter;

      // 1. Standalone inbound image -> standard Markdown image syntax pointing to /api/attachments/:baseName
      const imgRes = await feishu.handleWebhook(
        {},
        JSON.stringify({
          schema: '2.0',
          header: { event_id: 'evt_i3549_img_1', event_type: 'im.message.receive_v1', create_time: String(Date.now()), token: 'tok_verify_i3549' },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
            message: {
              message_id: 'om_i3549_img_1',
              chat_id: 'oc_chat_1',
              chat_type: 'p2p',
              message_type: 'image',
              content: JSON.stringify({ image_key: 'img_v3_shot_1' }),
            },
          },
        }),
      );
      assert.equal(imgRes.status, 200);
      const imgAtt = imgRes.inbound?.attachments?.[0];
      assert.ok(imgAtt?.localPath);
      const expectedBase = path.basename(imgAtt.localPath);
      assert.equal(
        imgRes.inbound?.text,
        `![${imgAtt.name}](/api/attachments/${encodeURIComponent(expectedBase)})`,
      );

      // End-to-end check: GET that exact /api/attachments/:file URL from Gateway returns 200 + PNG bytes
      const matchUrl = /!\[[^\]]*\]\((\/api\/attachments\/[^)]+)\)/.exec(imgRes.inbound!.text!);
      assert.ok(matchUrl?.[1]);
      const httpRes = await fetch(`${gw.address().url}${matchUrl[1]}`);
      assert.equal(httpRes.status, 200);
      assert.equal(httpRes.headers.get('content-type'), 'image/png');
      assert.equal(httpRes.headers.get('content-security-policy'), "default-src 'none'");
      assert.deepEqual(Buffer.from(await httpRes.arrayBuffer()), SAMPLE_PNG);

      // 2. Alt-text escaping when attachment name contains brackets and newlines
      const origDownload = feishu.downloadMessageResource.bind(feishu);
      feishu.downloadMessageResource = async (msgId, fk, type) => {
        const res = await origDownload(msgId, fk, type);
        if (!res) return null;
        return { ...res, name: 'screen [v1]\ncap\\shot.png' };
      };
      const escapedRes = await feishu.handleWebhook(
        {},
        JSON.stringify({
          schema: '2.0',
          header: { event_id: 'evt_i3549_img_2', event_type: 'im.message.receive_v1', create_time: String(Date.now()), token: 'tok_verify_i3549' },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
            message: {
              message_id: 'om_i3549_img_2',
              chat_id: 'oc_chat_1',
              chat_type: 'p2p',
              message_type: 'image',
              content: JSON.stringify({ image_key: 'img_v3_shot_2' }),
            },
          },
        }),
      );
      feishu.downloadMessageResource = origDownload;
      assert.equal(escapedRes.status, 200);
      const escapedBase = path.basename(escapedRes.inbound!.attachments![0]!.localPath!);
      assert.equal(
        escapedRes.inbound?.text,
        `![screen \\[v1\\] cap\\\\shot.png](/api/attachments/${encodeURIComponent(escapedBase)})`,
      );

      // 3. non-images get an authenticated download link, never a host path or inline response.
      const fileRes = await feishu.handleWebhook(
        {},
        JSON.stringify({
          schema: '2.0',
          header: { event_id: 'evt_i3549_file_1', event_type: 'im.message.receive_v1', create_time: String(Date.now()), token: 'tok_verify_i3549' },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
            message: {
              message_id: 'om_i3549_file_1',
              chat_id: 'oc_chat_1',
              chat_type: 'p2p',
              message_type: 'file',
              content: JSON.stringify({ file_key: 'file_doc_pdf', file_name: 'spec.pdf' }),
            },
          },
        }),
      );
      assert.equal(fileRes.status, 200);
      const fileAtt = fileRes.inbound!.attachments![0]!;
      const fileUrl = `/api/attachments/${encodeURIComponent(path.basename(fileAtt.localPath!))}?download=${fileAtt.sha256}`;
      assert.equal(fileAtt.url, fileUrl);
      assert.equal(fileRes.inbound?.text, `[file: ${fileAtt.name}](${fileUrl})`);
      const downloadUrl = gw.address().url + fileUrl;
      const downloaded = await fetch(downloadUrl);
      assert.equal(downloaded.status, 200);
      assert.equal(downloaded.headers.get('content-type'), 'application/octet-stream');
      assert.match(downloaded.headers.get('content-disposition')!, /^attachment;.*spec\.pdf/);
      assert.equal(downloaded.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(downloaded.headers.get('content-security-policy'), "default-src 'none'");
      assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), SAMPLE_PDF);
      assert.equal((await fetch(downloadUrl, { method: 'HEAD' })).headers.get('content-length'), String(SAMPLE_PDF.length));
      assert.equal((await fetch(downloadUrl.split('?')[0]!)).status, 415);
      fs.writeFileSync(fileAtt.localPath!, 'replaced');
      assert.equal((await fetch(downloadUrl)).status, 404);

      // 4. Rich-text post with prose + img preserves prose text AND appends inline Markdown image
      const postRes = await feishu.handleWebhook(
        {},
        JSON.stringify({
          schema: '2.0',
          header: { event_id: 'evt_i3549_post_1', event_type: 'im.message.receive_v1', create_time: String(Date.now()), token: 'tok_verify_i3549' },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
            message: {
              message_id: 'om_i3549_post_1',
              chat_id: 'oc_chat_1',
              chat_type: 'p2p',
              message_type: 'post',
              content: JSON.stringify({
                title: '实拍',
                content: [[{ tag: 'text', text: '请看现象' }, { tag: 'img', image_key: 'img_v3_post_9' }]],
              }),
            },
          },
        }),
      );
      assert.equal(postRes.status, 200);
      const postAtt = postRes.inbound?.attachments?.[0];
      assert.ok(postAtt?.localPath);
      const postBase = path.basename(postAtt.localPath);
      const postImgMd = `![${postAtt.name}](/api/attachments/${encodeURIComponent(postBase)})`;
      assert.equal(postRes.inbound?.text, `实拍\n请看现象${postImgMd}`);
      const postHttpRes = await fetch(`${gw.address().url}/api/attachments/${encodeURIComponent(postBase)}`);
      assert.equal(postHttpRes.status, 200);
      assert.equal(postHttpRes.headers.get('content-type'), 'image/png');
      assert.deepEqual(Buffer.from(await postHttpRes.arrayBuffer()), SAMPLE_PNG);

      // 4b. Rich-text post whose text already links the saved /api/attachments/<base> does not duplicate it
      const existingUrl = `/api/attachments/${encodeURIComponent('om_i3549_post_dup_img_v3_post_dup.png')}`;
      const dupPostRes = await feishu.handleWebhook(
        {},
        JSON.stringify({
          schema: '2.0',
          header: { event_id: 'evt_i3549_post_dup', event_type: 'im.message.receive_v1', create_time: String(Date.now()), token: 'tok_verify_i3549' },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
            message: {
              message_id: 'om_i3549_post_dup',
              chat_id: 'oc_chat_1',
              chat_type: 'p2p',
              message_type: 'post',
              content: JSON.stringify({
                title: '已有链接',
                content: [[{ tag: 'text', text: `见图 ![已有](${existingUrl})` }, { tag: 'img', image_key: 'img_v3_post_dup' }]],
              }),
            },
          },
        }),
      );
      assert.equal(dupPostRes.status, 200);
      assert.equal(dupPostRes.inbound?.text, `已有链接\n见图 ![已有](${existingUrl})`);

      // 5. End-to-end Feishu download + GET /api/attachments/:file of "screen..shot.png"
      const dotsAtt = await feishu.downloadMessageResource('om_i3549_dots', 'img_dots_1', 'image', 'screen..shot.png');
      assert.ok(dotsAtt?.localPath);
      const dotsBase = path.basename(dotsAtt.localPath);
      assert.equal(dotsAtt.name, 'screen.shot.png');
      assert.equal(dotsBase, 'om_i3549_dots_screen.shot.png');
      assert.equal(dotsBase.includes('..'), false);
      const dotsRes = await fetch(`${gw.address().url}/api/attachments/${encodeURIComponent(dotsBase)}`);
      assert.equal(dotsRes.status, 200);
      assert.equal(dotsRes.headers.get('content-type'), 'image/png');
      assert.deepEqual(Buffer.from(await dotsRes.arrayBuffer()), SAMPLE_PNG);
    } finally {
      await gw.close();
      await kernelServer.close();
      kernelDb.close();
    }
  });
});

describe('Feishu inbound media (video), audio (voice), and post embedded {tag:"media"} extraction & download', () => {
  const SAMPLE_MP4 = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, // ftyp
    0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, // isom
    0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
  ]);
  const SAMPLE_MOV = Buffer.from([
    0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, // ftyp
    0x71, 0x74, 0x20, 0x20, 0x00, 0x00, 0x00, 0x00, // "qt  "
    0x71, 0x74, 0x20, 0x20,
  ]);
  const SAMPLE_OGG = Buffer.from([
    0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00, // OggS
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00,
  ]);

  it('extracts media, audio, and post {tag:"media"} resources, renders post media placeholders, and sniffs audio/video MIME & extensions', () => {
    assert.deepEqual(
      extractFeishuResources(
        'media',
        JSON.stringify({ file_key: 'fk_vid_1', image_key: 'img_cover_1', file_name: 'screen-repro.mp4', duration: 9200 }),
      ),
      [{ type: 'file', fileKey: 'fk_vid_1', fileName: 'screen-repro.mp4' }],
    );
    assert.deepEqual(
      extractFeishuResources('media', JSON.stringify({ file_key: '   ', file_name: 'empty.mp4' })),
      [],
    );

    assert.deepEqual(
      extractFeishuResources('audio', JSON.stringify({ file_key: 'fk_aud_1', duration: 5200 })),
      [{ type: 'file', fileKey: 'fk_aud_1', fileName: undefined }],
    );

    const postContent = JSON.stringify({
      zh_cn: {
        title: '复现录屏',
        content: [
          [
            { tag: 'text', text: '截图和录屏如下：' },
            { tag: 'img', image_key: 'img_p1' },
            { tag: 'media', file_key: 'fk_p1', image_key: 'img_thumb', file_name: 'repro.mp4' },
            { tag: 'media', file_key: 'fk_p1', file_name: 'repro.mp4' },
            { tag: 'media', file_key: 'fk_p2' },
          ],
        ],
      },
    });
    assert.deepEqual(extractFeishuResources('post', postContent), [
      { type: 'image', fileKey: 'img_p1' },
      { type: 'file', fileKey: 'fk_p1', fileName: 'repro.mp4' },
      { type: 'file', fileKey: 'fk_p2', fileName: undefined },
    ]);

    // Without inline attachments, post {tag:"media"} never silently disappears
    const placeholderText = extractFeishuMessageText('post', postContent, undefined);
    assert.equal(placeholderText, '复现录屏\n截图和录屏如下：[视频: repro.mp4][视频: repro.mp4][视频]');

    // With inline attachments, post {tag:"media"} renders authenticated file link and suppresses duplicate placeholder
    const inlineMap = new Map([
      [
        'fk_p1',
        {
          kind: 'file' as const,
          type: 'file' as const,
          name: 'repro.mp4',
          localPath: '/tmp/om_1_repro.mp4',
          url: `/api/attachments/om_1_repro.mp4?download=${'a'.repeat(64)}`,
        },
      ],
    ]);
    const inlineText = extractFeishuMessageText('post', postContent, undefined, undefined, inlineMap);
    assert.equal(
      inlineText,
      `复现录屏\n截图和录屏如下：[file: repro.mp4](/api/attachments/om_1_repro.mp4?download=${'a'.repeat(64)})[视频]`,
    );
    assert.equal(inlineMap.size, 0, 'consumed inline media should be removed from map');

    // appendInboundAttachmentsToText replaces [feishu:media] and [feishu:audio] cleanly
    const fakeAtt = {
      kind: 'file' as const,
      type: 'file' as const,
      name: 'voice.ogg',
      url: `/api/attachments/om_v_voice.ogg?download=${'b'.repeat(64)}`,
    };
    assert.equal(
      appendInboundAttachmentsToText('[feishu:media]', [fakeAtt]),
      `[file: voice.ogg](/api/attachments/om_v_voice.ogg?download=${'b'.repeat(64)})`,
    );
    assert.equal(
      appendInboundAttachmentsToText('[feishu:audio]', [fakeAtt]),
      `[file: voice.ogg](/api/attachments/om_v_voice.ogg?download=${'b'.repeat(64)})`,
    );

    // MIME & extension sniffing for audio/video payloads
    assert.equal(sniffMimeType(SAMPLE_MP4, 'application/octet-stream', 'file'), 'video/mp4');
    assert.equal(sniffMimeType(SAMPLE_MOV, 'application/octet-stream', 'file'), 'video/quicktime');
    assert.equal(sniffMimeType(SAMPLE_OGG, 'application/octet-stream', 'file'), 'audio/ogg');
    assert.equal(extensionForMime('audio/opus'), '.opus');
    assert.equal(extensionForMime('video/mp4'), '.mp4');
    assert.equal(extensionForMime('application/octet-stream', SAMPLE_OGG), '.ogg');
    assert.equal(extensionForMime('application/octet-stream', SAMPLE_MP4), '.mp4');
    assert.equal(extensionForMime('application/octet-stream', SAMPLE_MOV), '.mov');
  });

  it('downloads inbound media, audio, and post {tag:"media"} end-to-end across webhook, poll, and Gateway /api/attachments', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5033-media-e2e-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = resolveIpcEndpoint({ dataDir: tmpDir, role: 'kernel' }).address;
    const attachDir = path.join(tmpDir, 'attachments');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(attachDir, { recursive: true });

    const kernelDb: KernelDb = openKernelDb(dbPath);
    t.after(() => kernelDb.close());
    const kernelServer = new KernelServer(kernelDb, {
      socketPath: sockPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernelServer.start();
    t.after(() => kernelServer.close());

    const downloadCalls: Array<{ messageId: string; fileKey: string; type: string }> = [];
    let pollItems: Array<Record<string, unknown>> = [];

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, msg: 'ok', tenant_access_token: 'tok-i5033', expire: 7200 });
      }
      if (url.includes('/im/v1/chats/')) {
        return jsonRes({ code: 0, data: { chat_mode: 'p2p' } });
      }
      if (url.includes('/im/v1/messages?')) {
        return jsonRes({ code: 0, data: { items: pollItems, has_more: false } });
      }
      const resMatch = /\/im\/v1\/messages\/([^/]+)\/resources\/([^?]+)\?type=([^&]+)/.exec(url);
      if (resMatch) {
        const messageId = decodeURIComponent(resMatch[1]!);
        const fileKey = decodeURIComponent(resMatch[2]!);
        const type = decodeURIComponent(resMatch[3]!);
        downloadCalls.push({ messageId, fileKey, type });
        if (fileKey === 'fk_denied') {
          return jsonRes({ code: 99991672, msg: 'no permission' }, 403);
        }
        if (type === 'image') {
          return new Response(new Uint8Array(SAMPLE_PNG), { status: 200, headers: { 'content-type': 'image/png' } });
        }
        if (fileKey.includes('audio')) {
          return new Response(new Uint8Array(SAMPLE_OGG), {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
          });
        }
        return new Response(new Uint8Array(SAMPLE_MP4), {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      attachmentsDir: attachDir,
      policyFilePath: path.join(tmpDir, 'policy.json'),
      socketPath: sockPath,
      requireAuth: false,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: 'cli_i5033',
            appSecret: 'sec_i5033',
            verificationToken: 'tok_i5033',
            ownerOpenId: 'ou_owner_i5033',
            defaultChatId: 'oc_chat_i5033',
            inboundMode: 'both',
            inboundInitialStartTimeSec: Math.floor(Date.now() / 1000) - 60,
            inboundPollMs: 60_000,
            ackReactionEmoji: '',
            attachmentsDir: attachDir,
            fetchImpl: mockFetch,
          },
        },
      ],
      outbound: { pollMs: 60_000 },
    });
    await gw.start();
    t.after(() => gw.close());

    const feishu = gw.adapters.get('feishu') as FeishuAdapter;

    // 1. Webhook inbound `media` (screen recording .mp4)
    const mediaRes = await feishu.handleWebhook(
      {},
      JSON.stringify({
        schema: '2.0',
        header: { event_id: 'ev_i5033_media', event_type: 'im.message.receive_v1', create_time: String(Date.now()), token: 'tok_i5033' },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_i5033' } },
          message: {
            message_id: 'om_i5033_media',
            chat_id: 'oc_chat_i5033',
            chat_type: 'p2p',
            message_type: 'media',
            content: JSON.stringify({
              file_key: 'fk_screen_video',
              image_key: 'img_cover',
              file_name: 'bug-repro.mp4',
              duration: 12000,
            }),
          },
        },
      }),
    );
    assert.equal(mediaRes.status, 200);
    const mediaAtt = mediaRes.inbound?.attachments?.[0];
    assert.ok(mediaAtt?.localPath);
    assert.equal(mediaAtt.kind, 'file');
    assert.equal(mediaAtt.mimeType, 'video/mp4');
    assert.equal(mediaAtt.name, 'bug-repro.mp4');
    assert.deepEqual(fs.readFileSync(mediaAtt.localPath), SAMPLE_MP4);
    assert.equal(mediaRes.inbound?.text, `[file: bug-repro.mp4](${mediaAtt.url})`);
    assert.ok(!mediaRes.inbound?.text.includes('[feishu:media]'));
    const gwMediaRes = await fetch(`${gw.address().url}${mediaAtt.url}`);
    assert.equal(gwMediaRes.status, 200);
    assert.deepEqual(Buffer.from(await gwMediaRes.arrayBuffer()), SAMPLE_MP4);

    // 2. Webhook inbound `audio` (voice note without file_name -> sniffed .ogg)
    const audioRes = await feishu.handleWebhook(
      {},
      JSON.stringify({
        schema: '2.0',
        header: { event_id: 'ev_i5033_audio', event_type: 'im.message.receive_v1', create_time: String(Date.now()), token: 'tok_i5033' },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_i5033' } },
          message: {
            message_id: 'om_i5033_audio',
            chat_id: 'oc_chat_i5033',
            chat_type: 'p2p',
            message_type: 'audio',
            content: JSON.stringify({ file_key: 'fk_voice_audio_1', duration: 5400 }),
          },
        },
      }),
    );
    assert.equal(audioRes.status, 200);
    const audioAtt = audioRes.inbound?.attachments?.[0];
    assert.ok(audioAtt?.localPath?.endsWith('.ogg'), `expected .ogg, got ${audioAtt?.localPath}`);
    assert.equal(audioAtt.mimeType, 'audio/ogg');
    assert.deepEqual(fs.readFileSync(audioAtt.localPath), SAMPLE_OGG);
    assert.equal(audioRes.inbound?.text, `[file: ${audioAtt.name}](${audioAtt.url})`);
    assert.ok(!audioRes.inbound?.text.includes('[feishu:audio]'));

    // 3. Webhook inbound `post` with prose + `{tag:"img"}` + `{tag:"media"}`
    const postRes = await feishu.handleWebhook(
      {},
      JSON.stringify({
        schema: '2.0',
        header: { event_id: 'ev_i5033_post', event_type: 'im.message.receive_v1', create_time: String(Date.now()), token: 'tok_i5033' },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_i5033' } },
          message: {
            message_id: 'om_i5033_post',
            chat_id: 'oc_chat_i5033',
            chat_type: 'p2p',
            message_type: 'post',
            content: JSON.stringify({
              title: '现场反馈',
              content: [
                [
                  { tag: 'text', text: '复现录屏如下：' },
                  { tag: 'img', image_key: 'img_inline_1' },
                  { tag: 'media', file_key: 'fk_inline_vid_1', file_name: 'clip.mp4' },
                ],
              ],
            }),
          },
        },
      }),
    );
    assert.equal(postRes.status, 200);
    assert.equal(postRes.inbound?.attachments?.length, 2);
    const [postImgAtt, postVidAtt] = postRes.inbound!.attachments!;
    assert.equal(postImgAtt!.kind, 'image');
    assert.equal(postVidAtt!.kind, 'file');
    assert.deepEqual(fs.readFileSync(postVidAtt!.localPath!), SAMPLE_MP4);
    assert.equal(
      postRes.inbound?.text,
      `现场反馈\n复现录屏如下：![${postImgAtt!.name}](/api/attachments/${encodeURIComponent(path.basename(postImgAtt!.localPath!))})[file: clip.mp4](${postVidAtt!.url})`,
    );

    // 4. Permanent download failure on post {tag:"media"} keeps placeholder + failure notice without blocking
    const postFailRes = await feishu.handleWebhook(
      {},
      JSON.stringify({
        schema: '2.0',
        header: { event_id: 'ev_i5033_post_fail', event_type: 'im.message.receive_v1', create_time: String(Date.now()), token: 'tok_i5033' },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_i5033' } },
          message: {
            message_id: 'om_i5033_post_fail',
            chat_id: 'oc_chat_i5033',
            chat_type: 'p2p',
            message_type: 'post',
            content: JSON.stringify({
              content: [[{ tag: 'text', text: '录屏：' }, { tag: 'media', file_key: 'fk_denied', file_name: 'denied.mp4' }]],
            }),
          },
        },
      }),
    );
    assert.equal(postFailRes.status, 200);
    assert.equal(postFailRes.inbound?.attachments, undefined);
    assert.match(postFailRes.inbound!.text, /^录屏：\[视频: denied\.mp4\]/);
    assert.match(postFailRes.inbound!.text, /\[附件下载失败 \(file\): denied\.mp4/);

    // 5. Poll parity for inbound `media` + `audio`
    const nowMs = Date.now();
    pollItems = [
      {
        message_id: 'om_i5033_poll_media',
        chat_id: 'oc_chat_i5033',
        chat_type: 'p2p',
        msg_type: 'media',
        create_time: String(nowMs),
        sender: { sender_type: 'user', id: 'ou_owner_i5033' },
        body: { content: JSON.stringify({ file_key: 'fk_poll_vid', file_name: 'poll-clip.mp4' }) },
      },
      {
        message_id: 'om_i5033_poll_audio',
        chat_id: 'oc_chat_i5033',
        chat_type: 'p2p',
        msg_type: 'audio',
        create_time: String(nowMs + 10),
        sender: { sender_type: 'user', id: 'ou_owner_i5033' },
        body: { content: JSON.stringify({ file_key: 'fk_poll_audio', duration: 3100 }) },
      },
    ];
    const polled = await feishu.pollInboundOnce();
    assert.equal(polled, 2);

    assert.ok(
      downloadCalls.some((c) => c.messageId === 'om_i5033_media' && c.fileKey === 'fk_screen_video' && c.type === 'file'),
    );
    assert.ok(
      downloadCalls.some((c) => c.messageId === 'om_i5033_audio' && c.fileKey === 'fk_voice_audio_1' && c.type === 'file'),
    );
    assert.ok(
      downloadCalls.some((c) => c.messageId === 'om_i5033_post' && c.fileKey === 'fk_inline_vid_1' && c.type === 'file'),
    );
    assert.ok(
      downloadCalls.some((c) => c.messageId === 'om_i5033_poll_media' && c.fileKey === 'fk_poll_vid' && c.type === 'file'),
    );
    assert.ok(
      downloadCalls.some((c) => c.messageId === 'om_i5033_poll_audio' && c.fileKey === 'fk_poll_audio' && c.type === 'file'),
    );
  });

  it('recognizes .heic/.heif magic & extensions without misclassifying as video/mp4 and falls back safely when decoder cannot decode', async () => {
    const heicHeader = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
      0x68, 0x65, 0x69, 0x63, 0x00, 0x00, 0x00, 0x00,
      0x6d, 0x69, 0x66, 0x31, 0x68, 0x65, 0x69, 0x63,
    ]);
    const heifHeader = Buffer.from([
      0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70,
      0x6d, 0x69, 0x66, 0x31, 0x00, 0x00, 0x00, 0x00,
      0x6d, 0x69, 0x66, 0x31,
    ]);
    assert.equal(sniffMimeType(heicHeader, 'application/octet-stream', 'image'), 'image/heic');
    assert.equal(sniffMimeType(heifHeader, null, 'file', 'IMG_0001.HEIF'), 'image/heif');
    assert.equal(extensionForMime('image/heic', heicHeader), '.heic');
    assert.equal(extensionForMime('image/heif', heifHeader), '.heif');

    const attDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-feishu-heic-'));
    try {
      const client = new FeishuApiClient(
        resolveFeishuConfig({
          appId: 'cli_heic',
          appSecret: 'sec_heic',
          attachmentsDir: attDir,
          fetchImpl: async (input) => {
            const url = String(input);
            if (url.includes('/tenant_access_token/')) {
              return jsonRes({ code: 0, tenant_access_token: 'tok_heic', expire: 7200 });
            }
            return new Response(new Uint8Array(heicHeader), {
              status: 200,
              headers: { 'content-type': 'application/octet-stream' },
            });
          },
        }),
      );
      // Corrupt/stub HEIC bytes fail conversion gracefully and preserve original .heic file on disk
      const att = await client.downloadMessageResource('om_heic_1', 'img_heic_1', 'image', 'IMG_0001.heic');
      assert.ok(att);
      assert.equal(att.mimeType, 'image/heic');
      assert.ok(att.localPath?.endsWith('.heic'), `expected .heic fallback path, got ${att.localPath}`);
      assert.deepEqual(fs.readFileSync(att.localPath!), heicHeader);
    } finally {
      fs.rmSync(attDir, { recursive: true, force: true });
    }
  });
});

