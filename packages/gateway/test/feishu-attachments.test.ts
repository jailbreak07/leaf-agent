import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  KernelServer,
  openKernelDb,
  type KernelDb,
} from '../../kernel/src/index.ts';
import {
  FeishuAdapter,
  feishuControlPlugin,
  loadFeishuConfigFromEnv,
  resolveGatewayFeishuConfig,
} from '../../adapter-feishu/src/index.ts';
import { FeishuAlertChannel } from '../../adapter-feishu/src/alerts.ts';
import {
  FeishuApiClient,
  FeishuMediaValidationError,
  inferFeishuFileType,
} from '../../adapter-feishu/src/api-client.ts';
import { resolveFeishuConfig } from '../../adapter-feishu/src/config.ts';
import { ImStateStore } from '../src/adapters/im-state-store.ts';
import {
  GatewayRoStore,
  GatewayServer,
  ImAdapterRegistry,
  OutboundDispatcher,
  UnixKernelBridge,
} from '../src/index.ts';

// Minimal valid 1x1 PNG bytes
const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

const SAMPLE_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf8');

interface ResourceCall {
  messageId: string;
  fileKey: string;
  type: string | null;
  auth: string | undefined;
}

interface MockFeishuMediaServer {
  baseUrl: string;
  pollItems: Array<Record<string, unknown>>;
  resources: Map<string, { contentType: string; bytes: Buffer }>;
  resourceCalls: ResourceCall[];
  close(): Promise<void>;
}

async function startMockFeishuMediaServer(): Promise<MockFeishuMediaServer> {
  let token = '';
  const pollItems: Array<Record<string, unknown>> = [];
  const resources = new Map<string, { contentType: string; bytes: Buffer }>();
  const resourceCalls: ResourceCall[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (
        req.method === 'POST' &&
        url.pathname === '/open-apis/auth/v3/tenant_access_token/internal'
      ) {
        token = `t-media-${crypto.randomBytes(4).toString('hex')}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            tenant_access_token: token,
            expire: 7200,
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname.startsWith('/open-apis/im/v1/chats/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { chat_mode: 'p2p' } }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/open-apis/im/v1/messages') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            data: { items: pollItems, has_more: false },
          }),
        );
        return;
      }

      const resMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/resources\/([^/]+)$/.exec(
        url.pathname,
      );
      if (req.method === 'GET' && resMatch) {
        const messageId = decodeURIComponent(resMatch[1]);
        const fileKey = decodeURIComponent(resMatch[2]);
        const type = url.searchParams.get('type');
        resourceCalls.push({
          messageId,
          fileKey,
          type,
          auth: req.headers.authorization,
        });

        if (req.headers.authorization !== `Bearer ${token}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 99991663, msg: 'Unauthorized' }));
          return;
        }

        const asset = resources.get(fileKey);
        if (!asset) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 234001, msg: 'resource not found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': asset.contentType });
        res.end(asset.bytes);
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${addr.port}/open-apis`,
    pollItems,
    resources,
    resourceCalls,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

describe('FeishuAdapter image & file attachment download (poll + webhook)', () => {
  let tmpDir: string;
  let attachmentsDir: string;
  let dbPath: string;
  let tracesDir: string;
  let socketPath: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let mockFeishu: MockFeishuMediaServer;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-feishu-media-'));
    attachmentsDir = path.join(tmpDir, 'attachments');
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
    mockFeishu = await startMockFeishuMediaServer();
  });

  afterEach(async () => {
    await mockFeishu.close();
    await kernelServer.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('downloads Feishu image message via /resources/{image_key}?type=image in poll mode, writes file, and populates attachments', async () => {
    mockFeishu.resources.set('img_v3_chart_01', {
      contentType: 'image/png',
      bytes: SAMPLE_PNG,
    });
    mockFeishu.pollItems.push({
      message_id: 'om_img_poll_01',
      chat_id: 'oc_chat_media',
      create_time: String(Math.floor(Date.now() / 1000)),
      msg_type: 'image',
      sender: { sender_type: 'user', id: 'ou_owner_media' },
      body: { content: JSON.stringify({ image_key: 'img_v3_chart_01' }) },
    });

    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: false,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: 'cli_media_app',
            appSecret: 'sec_media_app',
            apiBase: mockFeishu.baseUrl,
            inboundMode: 'poll',
            ownerOpenId: 'ou_owner_media',
            defaultChatId: 'oc_chat_media',
            inboundPollMs: 60_000,
            attachmentsDir,
          },
        },
      ],
      outbound: { pollMs: 60_000 },
    });

    try {
      await gw.start();
      const feishu = gw.adapters.get('feishu') as FeishuAdapter;
      const delivered = await feishu.pollInboundOnce();
      assert.equal(delivered, 1);

      // Verify Feishu resource API was called with ?type=image
      assert.equal(mockFeishu.resourceCalls.length, 1);
      assert.equal(mockFeishu.resourceCalls[0].messageId, 'om_img_poll_01');
      assert.equal(mockFeishu.resourceCalls[0].fileKey, 'img_v3_chart_01');
      assert.equal(mockFeishu.resourceCalls[0].type, 'image');

      // Verify kernel inbox row has populated attachment and is NOT bare '[feishu:image]'
      const row = kernelDb.raw
        .prepare(`SELECT payload FROM inbox WHERE dedup_key = ?`)
        .get('im:local:feishu:om_img_poll_01') as { payload: string };
      assert.ok(row);
      const payload = JSON.parse(row.payload) as {
        text: string;
        attachments: Array<{
          kind: string;
          type: string;
          mimeType: string;
          localPath: string;
          fileKey: string;
          dataUrl?: string;
          base64?: string;
          sizeBytes: number;
          sha256: string;
        }>;
      };
      assert.notEqual(payload.text, '[feishu:image]');
      assert.equal(payload.attachments.length, 1);

      const att = payload.attachments[0];
      assert.equal(att.type, 'image');
      assert.equal(att.kind, 'image');
      assert.equal(att.mimeType, 'image/png');
      assert.equal(att.fileKey, 'img_v3_chart_01');
      assert.equal(att.sizeBytes, SAMPLE_PNG.byteLength);
      assert.ok(att.localPath.startsWith(attachmentsDir));
      assert.deepEqual(fs.readFileSync(att.localPath), SAMPLE_PNG);
      assert.equal(att.base64, undefined, 'inbox.payload must never persist inline base64 blobs');
      assert.equal(att.dataUrl, undefined, 'inbox.payload must never persist inline dataUrl blobs');
      assert.equal(row.payload.includes('"base64"'), false);
      assert.equal(row.payload.includes('"dataUrl"'), false);
      assert.equal(row.payload.includes('data:image/'), false);
    } finally {
      await gw.close();
    }
  });

  it('downloads embedded post images and file attachments in webhook mode and enforces 5MB inline cap', async () => {
    mockFeishu.resources.set('img_v3_post_1', {
      contentType: 'application/octet-stream', // verify magic-byte PNG sniffing
      bytes: SAMPLE_PNG,
    });
    mockFeishu.resources.set('file_v3_doc_1', {
      contentType: 'application/pdf',
      bytes: SAMPLE_PDF,
    });

    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: false,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: 'cli_media_app',
            appSecret: 'sec_media_app',
            apiBase: mockFeishu.baseUrl,
            verificationToken: 'tok_media',
            ownerOpenId: 'ou_u1',
            inboundMode: 'webhook',
            attachmentsDir,
            maxInlineImageBytes: 32, // force inline cap test on SAMPLE_PNG (68 bytes)
          },
        },
      ],
      outbound: { pollMs: 60_000 },
    });

    try {
      await gw.start();
      const feishu = gw.adapters.get('feishu') as FeishuAdapter;

      // 1. Rich-text post message with text + img tag
      const postRes = await feishu.handleWebhook(
        {},
        JSON.stringify({
          schema: '2.0',
          header: {
            create_time: String(Date.now()),
            event_id: 'evt_post_img_1',
            event_type: 'im.message.receive_v1',
            token: 'tok_media',
          },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_u1' } },
            message: {
              message_id: 'om_post_img_1',
              chat_id: 'oc_chat_post',
              chat_type: 'p2p',
              message_type: 'post',
              content: JSON.stringify({
                title: '报错截图',
                content: [
                  [
                    { tag: 'text', text: '请看这张截图' },
                    { tag: 'img', image_key: 'img_v3_post_1' },
                  ],
                ],
              }),
            },
          },
        }),
      );
      assert.equal(postRes.status, 200);
      assert.equal(postRes.inbound?.attachments?.length, 1);
      const postAtt = postRes.inbound!.attachments![0];
      assert.equal(
        postRes.inbound?.text,
        `报错截图\n请看这张截图![${postAtt.name ?? 'image'}](/api/attachments/${path.basename(postAtt.localPath!)})`,
      );
      assert.equal(postAtt.mimeType, 'image/png', 'Should sniff PNG magic bytes');
      assert.ok(fs.existsSync(postAtt.localPath!));
      assert.equal(
        postAtt.dataUrl,
        undefined,
        'Images exceeding maxInlineImageBytes must omit inline dataUrl',
      );

      // 2. File message
      const fileRes = await feishu.handleWebhook(
        {},
        JSON.stringify({
          schema: '2.0',
          header: {
            create_time: String(Date.now()),
            event_id: 'evt_file_1',
            event_type: 'im.message.receive_v1',
            token: 'tok_media',
          },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_u1' } },
            message: {
              message_id: 'om_file_1',
              chat_id: 'oc_chat_post',
              chat_type: 'p2p',
              message_type: 'file',
              content: JSON.stringify({
                file_key: 'file_v3_doc_1',
                file_name: '../report.pdf',
              }),
            },
          },
        }),
      );
      assert.equal(fileRes.status, 200);
      assert.equal(fileRes.inbound?.attachments?.length, 1);
      const fileAtt = fileRes.inbound!.attachments![0];
      assert.equal(fileAtt.type, 'file');
      assert.equal(fileAtt.mimeType, 'application/pdf');
      assert.ok(fileAtt.localPath!.startsWith(attachmentsDir), 'Path traversal must be neutralized');
      assert.deepEqual(fs.readFileSync(fileAtt.localPath!), SAMPLE_PDF);
      assert.equal(fileAtt.base64, undefined);
      assert.equal(fileAtt.dataUrl, undefined);

      // 3. Verify messages_meta.meta strips base64/dataUrl on boundary.commit when durable localPath exists,
      //    but NEVER strips inline-only images (even when caption text or bare fileKey/sha256 exists)
      const { KernelClient } = await import('../../kernel/src/index.ts');
      const { sanitizePersistedAttachments } = await import(
        '../../kernel/src/protocol/handlers/handler-context.ts'
      );
      const inlineOnlySanitized = sanitizePersistedAttachments([
        {
          kind: 'image',
          type: 'image',
          name: 'pasted.png',
          mimeType: 'image/png',
          sha256: 'deadbeef',
          fileKey: 'img_inline_only',
          base64: SAMPLE_PNG.toString('base64'),
          dataUrl: `data:image/png;base64,${SAMPLE_PNG.toString('base64')}`,
        },
      ]) as Array<{ base64?: string; dataUrl?: string }>;
      assert.equal(
        inlineOnlySanitized[0]?.base64,
        SAMPLE_PNG.toString('base64'),
        'handler-context must preserve inline-only base64 when no durable localPath/url exists',
      );
      assert.ok(inlineOnlySanitized[0]?.dataUrl?.startsWith('data:image/png;base64,'));

      const kc = new KernelClient(socketPath);
      await kc.connect();
      try {
        await kc.request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'root',
            messages: [
              {
                id: 'msg-img-1',
                role: 'user',
                kind: 'input',
                summary: 'See screenshot',
                meta: {
                  text: 'See screenshot',
                  attachments: [
                    {
                      kind: 'image',
                      type: 'image',
                      name: postAtt.name,
                      mimeType: 'image/png',
                      localPath: postAtt.localPath,
                      fileKey: 'img_v3_post_1',
                      sizeBytes: SAMPLE_PNG.byteLength,
                      sha256: postAtt.sha256,
                      base64: SAMPLE_PNG.toString('base64'),
                      dataUrl: `data:image/png;base64,${SAMPLE_PNG.toString('base64')}`,
                    },
                  ],
                },
              },
              {
                id: 'msg-img-inline-only',
                role: 'user',
                kind: 'input',
                summary: 'Inline screenshot with caption text',
                meta: {
                  text: 'Inline screenshot with caption text',
                  images: [
                    {
                      kind: 'image',
                      type: 'image',
                      name: 'inline-only.png',
                      mimeType: 'image/png',
                      sha256: 'onlyhash',
                      base64: SAMPLE_PNG.toString('base64'),
                      dataUrl: `data:image/png;base64,${SAMPLE_PNG.toString('base64')}`,
                    },
                  ],
                },
              },
            ],
          },
        });
      } finally {
        await kc.close();
      }

      const metaRow = kernelDb.raw
        .prepare(`SELECT meta FROM messages_meta WHERE id = ?`)
        .get('msg-img-1') as { meta: string };
      assert.ok(metaRow);
      assert.equal(metaRow.meta.includes('"base64"'), false, 'messages_meta.meta must not persist base64');
      assert.equal(metaRow.meta.includes('"dataUrl"'), false, 'messages_meta.meta must not persist dataUrl');
      assert.equal(metaRow.meta.includes('data:image/'), false, 'messages_meta.meta must not persist data:image URI');
      const parsedMeta = JSON.parse(metaRow.meta) as {
        attachments: Array<{ localPath: string; mimeType: string; name: string }>;
      };
      assert.equal(parsedMeta.attachments[0].localPath, postAtt.localPath);

      const inlineRow = kernelDb.raw
        .prepare(`SELECT meta FROM messages_meta WHERE id = ?`)
        .get('msg-img-inline-only') as { meta: string };
      assert.ok(inlineRow);
      const parsedInline = JSON.parse(inlineRow.meta) as {
        images: Array<{ base64?: string; dataUrl?: string }>;
      };
      assert.equal(
        parsedInline.images[0]?.base64,
        SAMPLE_PNG.toString('base64'),
        'boundary.commit must NOT delete inline-only image base64 even when caption text exists',
      );
      assert.ok(parsedInline.images[0]?.dataUrl?.startsWith('data:image/png;base64,'));

      // 4. Verify on-demand reading from localPath for API requests (anthropic-history)
      const { sanitizeMessagesForAnthropic } = await import('../../runner/src/pi-core/anthropic-history.ts');
      const anthropicMsgs = sanitizeMessagesForAnthropic(
        [
          {
            role: 'user',
            content: 'Check image',
            attachments: [
              {
                type: 'image',
                mimeType: 'image/png',
                localPath: postAtt.localPath,
              },
            ],
          },
        ],
        { allowedRoots: [attachmentsDir] },
      );
      assert.equal(anthropicMsgs.length, 1);
      assert.ok(Array.isArray(anthropicMsgs[0].content));
      const imgBlock = anthropicMsgs[0].content.find((b) => b.type === 'image');
      assert.ok(imgBlock && imgBlock.type === 'image' && imgBlock.source.type === 'base64');
      assert.equal(imgBlock.source.data, SAMPLE_PNG.toString('base64'));
    } finally {
      await gw.close();
    }
  });
});

interface MultipartRecord {
  endpoint: string;
  contentType: string;
  auth: string;
  bodyText: string;
  rawBytes: number;
}

interface SentMessageRecord {
  receiveIdType: string | null;
  receiveId: string | null;
  msgType: string;
  content: Record<string, unknown>;
  uuid: string | null;
}

interface WebhookAlertRecord {
  msgType: string;
  title: string;
  body: Record<string, unknown>;
}

interface MockFeishuServer {
  apiBase: string;
  webhookUrl: string;
  uploads: MultipartRecord[];
  messages: SentMessageRecord[];
  webhookAlerts: WebhookAlertRecord[];
  messageFailQueue: number[];
  webhookFailQueue: number[];
  close(): Promise<void>;
}

async function startMockFeishuServer(): Promise<MockFeishuServer> {
  let token = '';
  const uploads: MultipartRecord[] = [];
  const messages: SentMessageRecord[] = [];
  const webhookAlerts: WebhookAlertRecord[] = [];
  const messageFailQueue: number[] = [];
  const webhookFailQueue: number[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const buf = Buffer.concat(chunks);
      const raw = buf.toString('utf8');

      if (req.method === 'POST' && url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        token = `t-wave8c-${crypto.randomBytes(4).toString('hex')}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: token, expire: 7200 }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/open-apis/im/v1/images') {
        uploads.push({
          endpoint: url.pathname,
          contentType: String(req.headers['content-type'] ?? ''),
          auth: String(req.headers.authorization ?? ''),
          bodyText: raw,
          rawBytes: buf.byteLength,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { image_key: `img_v3_${uploads.length}` } }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/open-apis/im/v1/files') {
        uploads.push({
          endpoint: url.pathname,
          contentType: String(req.headers['content-type'] ?? ''),
          auth: String(req.headers.authorization ?? ''),
          bodyText: raw,
          rawBytes: buf.byteLength,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { file_key: `file_v3_${uploads.length}` } }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/open-apis/im/v1/messages') {
        const nextFail = messageFailQueue.shift();
        if (nextFail) {
          res.writeHead(nextFail, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: nextFail, msg: `Simulated HTTP ${nextFail}` }));
          return;
        }
        const parsed = JSON.parse(raw || '{}') as {
          receive_id?: string;
          msg_type?: string;
          content?: string;
          uuid?: string;
        };
        messages.push({
          receiveIdType: url.searchParams.get('receive_id_type'),
          receiveId: parsed.receive_id ?? null,
          msgType: parsed.msg_type ?? '',
          content: JSON.parse(parsed.content ?? '{}') as Record<string, unknown>,
          uuid: parsed.uuid ?? null,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: `om_msg_${messages.length}` } }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/alert-webhook') {
        const nextFail = webhookFailQueue.shift();
        if (nextFail) {
          res.writeHead(nextFail, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: nextFail, msg: `Webhook HTTP ${nextFail}` }));
          return;
        }
        const parsed = JSON.parse(raw || '{}') as {
          msg_type?: string;
          card?: { header?: { title?: { content?: string } } };
        };
        webhookAlerts.push({
          msgType: parsed.msg_type ?? '',
          title: parsed.card?.header?.title?.content ?? '',
          body: parsed as Record<string, unknown>,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'ok' }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${addr.port}`;

  return {
    apiBase: `${origin}/open-apis`,
    webhookUrl: `${origin}/alert-webhook`,
    uploads,
    messages,
    webhookAlerts,
    messageFailQueue,
    webhookFailQueue,
    close: () => {
      server.closeAllConnections?.();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const MINIMAL_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

describe('Wave 8 C-1: Feishu outbound media upload & independent system alert channel', () => {
  let tmpDir: string;
  let mockFeishu: MockFeishuServer;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-wave8-c1-'));
    mockFeishu = await startMockFeishuServer();
  });

  afterEach(async () => {
    await mockFeishu.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('uploads images & files via real multipart/form-data and maps extensions to Feishu file_type', async () => {
    const imgPath = path.join(tmpDir, 'diagram.png');
    const pdfPath = path.join(tmpDir, 'report.pdf');
    const txtPath = path.join(tmpDir, 'notes.txt');
    fs.writeFileSync(imgPath, MINIMAL_PNG);
    fs.writeFileSync(pdfPath, Buffer.from('%PDF-1.4 mock report'));
    fs.writeFileSync(txtPath, Buffer.from('plain text payload'));

    assert.equal(inferFeishuFileType('voice.opus'), 'opus');
    assert.equal(inferFeishuFileType('demo.mp4'), 'mp4');
    assert.equal(inferFeishuFileType('spec.pdf'), 'pdf');
    assert.equal(inferFeishuFileType('brief.docx'), 'doc');
    assert.equal(inferFeishuFileType('sheet.xlsx'), 'xls');
    assert.equal(inferFeishuFileType('deck.pptx'), 'ppt');
    assert.equal(inferFeishuFileType('archive.tar.gz'), 'stream');

    const adapter = new FeishuAdapter({
      appId: 'cli_test_app',
      appSecret: 'cli_test_secret',
      apiBase: mockFeishu.apiBase,
      defaultChatId: 'oc_user_chat',
      uploadRoots: [tmpDir],
    });

    const imageKey = await adapter.uploadImage(imgPath);
    assert.equal(imageKey, 'img_v3_1');

    const pdfKey = await adapter.uploadFile(pdfPath);
    assert.equal(pdfKey, 'file_v3_2');

    const txtKey = await adapter.uploadFile(txtPath);
    assert.equal(txtKey, 'file_v3_3');

    assert.equal(mockFeishu.uploads.length, 3);
    assert.equal(mockFeishu.uploads[0].endpoint, '/open-apis/im/v1/images');
    assert.match(mockFeishu.uploads[0].contentType, /^multipart\/form-data; boundary=/);
    assert.match(mockFeishu.uploads[0].auth, /^Bearer t-wave8c-/);
    assert.match(mockFeishu.uploads[0].bodyText, /name="image_type"[\s\S]*message/);
    assert.match(mockFeishu.uploads[0].bodyText, /name="image"; filename="diagram\.png"/);

    assert.equal(mockFeishu.uploads[1].endpoint, '/open-apis/im/v1/files');
    assert.match(mockFeishu.uploads[1].bodyText, /name="file_type"[\s\S]*pdf/);
    assert.match(mockFeishu.uploads[1].bodyText, /name="file_name"[\s\S]*report\.pdf/);
    assert.match(mockFeishu.uploads[1].bodyText, /name="file"; filename="report\.pdf"/);

    assert.equal(mockFeishu.uploads[2].endpoint, '/open-apis/im/v1/files');
    assert.match(mockFeishu.uploads[2].bodyText, /name="file_type"[\s\S]*stream/);
    assert.match(mockFeishu.uploads[2].bodyText, /name="file_name"[\s\S]*notes\.txt/);
  });

  it('enforces missing-file and size limit guardrails (images <= 10MB, files <= 30MB) before network calls', async () => {
    const adapter = new FeishuAdapter({
      appId: 'cli_test_app',
      appSecret: 'cli_test_secret',
      apiBase: mockFeishu.apiBase,
      defaultChatId: 'oc_user_chat',
      uploadRoots: [tmpDir],
    });

    const missingPath = path.join(tmpDir, 'does-not-exist.png');
    await assert.rejects(() => adapter.uploadImage(missingPath), /not found/i);
    const missingReceipt = await adapter.sendImage('oc_user_chat', { filePath: missingPath });
    assert.equal(missingReceipt.ok, false);
    assert.equal(missingReceipt.error?.code, 'FEISHU_MEDIA_NOT_FOUND');
    assert.equal(missingReceipt.error?.retryable, false);

    // Sparse files > 10MB and > 30MB avoid slow disk writes while accurately reporting stat.size
    const bigImgPath = path.join(tmpDir, 'huge.png');
    const imgFd = fs.openSync(bigImgPath, 'w');
    fs.ftruncateSync(imgFd, 10 * 1024 * 1024 + 1);
    fs.closeSync(imgFd);
    await assert.rejects(() => adapter.uploadImage(bigImgPath), /10MB/);

    const bigFilePath = path.join(tmpDir, 'huge.pdf');
    const fileFd = fs.openSync(bigFilePath, 'w');
    fs.ftruncateSync(fileFd, 30 * 1024 * 1024 + 1);
    fs.closeSync(fileFd);
    await assert.rejects(() => adapter.uploadFile(bigFilePath), /30MB/);

    // Guardrails rejected locally before any HTTP upload call
    assert.equal(mockFeishu.uploads.length, 0);
  });

  it('dispatches image/file attachments and embedded local paths through OutboundDispatcher with ImStateStore idempotency', async () => {
    const dbPath = path.join(tmpDir, 'state.db');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const imStateDbPath = path.join(tmpDir, 'im-state.db');
    const imgPath = path.join(tmpDir, 'chart.png');
    const docPath = path.join(tmpDir, 'summary.pdf');
    fs.writeFileSync(imgPath, MINIMAL_PNG);
    fs.writeFileSync(docPath, Buffer.from('%PDF-1.4 summary'));

    const kernelDb: KernelDb = openKernelDb(dbPath);
    const kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await kernelServer.start();
    const roStore = new GatewayRoStore({ dbPath, tracesDir: path.join(tmpDir, 'traces') });
    const bridge = new UnixKernelBridge(socketPath);
    const stateStore = new ImStateStore(imStateDbPath);

    try {
      const adapter = new FeishuAdapter({
        appId: 'cli_test_app',
        appSecret: 'cli_test_secret',
        apiBase: mockFeishu.apiBase,
        defaultChatId: 'oc_user_chat',
        uploadRoots: [tmpDir],
        stateStore,
      });
      const registry = new ImAdapterRegistry({ sink: (post) => bridge.postInbox(post) });
      registry.register(adapter);
      const dispatcher = new OutboundDispatcher({
        store: roStore,
        bridge,
        adapters: registry,
        stateStore,
        defaultChatId: 'oc_user_chat',
        baseBackoffMs: 1,
        maxBackoffMs: 5,
        log: () => {},
      });

      // Row 1: explicit attachments; fail the 3rd message (file send) transiently to verify ImStateStore idempotency
      await bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: {
          text: 'Deliverables attached.',
          attachments: [
            { kind: 'image', name: 'chart.png', localPath: imgPath },
            { kind: 'file', name: 'summary.pdf', localPath: docPath },
          ],
        },
      });
      // Queue: 200 (text), 200 (image), 500 (file) -> retry should ONLY send file
      mockFeishu.messageFailQueue.push(0, 0, 500);
      // Fix: mock server treats truthy status as failure; 0 is falsy so 1st & 2nd succeed, 3rd returns 500
      const firstPass = await dispatcher.pollOnce();
      assert.equal(firstPass, 0);
      assert.equal(mockFeishu.messages.length, 2);
      assert.equal(mockFeishu.messages[0].msgType, 'post');
      assert.equal(mockFeishu.messages[1].msgType, 'image');
      assert.equal(mockFeishu.messages[1].content.image_key, 'img_v3_1');

      await new Promise((r) => setTimeout(r, 10));
      const secondPass = await dispatcher.pollOnce();
      assert.equal(secondPass, 1);
      // Only 1 new message (the retried file); text & image were NOT re-sent!
      assert.equal(mockFeishu.messages.length, 3);
      assert.equal(mockFeishu.messages[2].msgType, 'file');
      assert.equal(mockFeishu.messages[2].content.file_key, 'file_v3_3');

      // Row 2: embedded local paths in markdown text
      await bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: {
          text: `See chart ![chart](${imgPath}) and report [[${docPath}]]`,
        },
      });
      const thirdPass = await dispatcher.pollOnce();
      assert.equal(thirdPass, 1);
      assert.equal(mockFeishu.messages.length, 6);
      assert.equal(mockFeishu.messages[3].msgType, 'post');
      assert.equal(mockFeishu.messages[4].msgType, 'image');
      assert.equal(mockFeishu.messages[5].msgType, 'file');
    } finally {
      stateStore.close();
      roStore.close();
      await kernelServer.close();
      kernelDb.close();
    }
  });

  it('routes independent system alerts via webhook/chat_id with 60s dedup cooldown and never throws', async () => {
    // Verify env config wiring in both feishu/config.ts and gateway/config.ts
    const feishuEnv = loadFeishuConfigFromEnv({
      LEAF_FEISHU_ALERT_CHAT_ID: 'oc_ops_alerts',
      LEAF_FEISHU_ALERT_WEBHOOK_URL: mockFeishu.webhookUrl,
    });
    assert.equal(feishuEnv?.alertChatId, 'oc_ops_alerts');
    assert.equal(feishuEnv?.alertWebhookUrl, mockFeishu.webhookUrl);

    const gwCfg = resolveGatewayFeishuConfig({
      env: {
        LEAF_FEISHU_ALERT_CHAT_ID: 'oc_ops_alerts',
        LEAF_FEISHU_ALERT_WEBHOOK_URL: mockFeishu.webhookUrl,
      },
      attachmentsDir: '/tmp/a',
      uploadsDir: '/tmp/u',
      workFileRoots: [],
    });
    assert.equal(gwCfg.feishuAlertChatId, 'oc_ops_alerts');
    assert.equal(gwCfg.feishuAlertWebhookUrl, mockFeishu.webhookUrl);
    assert.equal(gwCfg.feishu?.alertChatId, 'oc_ops_alerts');

    let fakeNow = Date.now();
    const adapter = new FeishuAdapter({
      appId: 'cli_test_app',
      appSecret: 'cli_test_secret',
      apiBase: mockFeishu.apiBase,
      defaultChatId: 'oc_normal_user_chat',
      alertChatId: 'oc_ops_alerts',
      alertWebhookUrl: mockFeishu.webhookUrl,
      now: () => fakeNow,
    });

    const dbPath = path.join(tmpDir, 'alert-state.db');
    const socketPath = path.join(tmpDir, 'alert-kernel.sock');
    const kernelDb: KernelDb = openKernelDb(dbPath);
    const kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await kernelServer.start();
    const roStore = new GatewayRoStore({ dbPath, tracesDir: path.join(tmpDir, 'traces') });
    const bridge = new UnixKernelBridge(socketPath);

    try {
      const registry = new ImAdapterRegistry({ sink: (post) => bridge.postInbox(post) });
      registry.register(adapter);
      const dispatcher = new OutboundDispatcher({
        store: roStore,
        bridge,
        adapters: registry,
        now: () => fakeNow,
        log: () => {},
      });

      // 1. Primary webhook delivery + 60s dedup cooldown
      const r1 = await dispatcher.sendSystemAlert({
        severity: 'critical',
        source: 'runner',
        title: 'Engine halt detected',
        detail: 'Exit code 137',
        dedupKey: 'engine-halt',
      });
      assert.equal(r1.ok, true);
      assert.equal(r1.target, 'webhook');
      assert.equal(mockFeishu.webhookAlerts.length, 1);
      assert.match(mockFeishu.webhookAlerts[0].title, /^严重提醒｜Engine halt detected$/);

      // Within 60s cooldown -> deduplicated, no extra HTTP call
      fakeNow += 30_000;
      const r2 = await dispatcher.sendSystemAlert({
        severity: 'critical',
        source: 'runner',
        title: 'Engine halt detected',
        dedupKey: 'engine-halt',
      });
      assert.equal(r2.ok, true);
      assert.equal(r2.deduplicated, true);
      assert.equal(mockFeishu.webhookAlerts.length, 1);

      // After 60s -> delivered again
      fakeNow += 31_000;
      const r3 = await dispatcher.sendSystemAlert({
        severity: 'critical',
        source: 'runner',
        title: 'Engine halt detected',
        dedupKey: 'engine-halt',
      });
      assert.equal(r3.ok, true);
      assert.equal(r3.deduplicated, undefined);
      assert.equal(mockFeishu.webhookAlerts.length, 2);

      // 2. Fallback to independent alertChatId (NOT defaultChatId!) when webhook returns 500
      mockFeishu.webhookFailQueue.push(500);
      const r4 = await dispatcher.sendSystemAlert({
        severity: 'error',
        source: 'rollback',
        title: 'Rollback failed',
        detail: 'SHA mismatch',
        dedupKey: 'rollback-fail',
      });
      assert.equal(r4.ok, true);
      assert.equal(r4.target, 'chat_id');
      assert.equal(mockFeishu.messages.length, 1);
      assert.equal(mockFeishu.messages[0].receiveId, 'oc_ops_alerts');
      assert.equal(mockFeishu.messages[0].msgType, 'interactive');

      // 3. System alert inbox row routes independently even when no defaultChatId is set on dispatcher
      await bridge.postInbox({
        targetActorId: 'user',
        senderId: 'kernel',
        kind: 'system_alert',
        payload: {
          severity: 'warning',
          source: 'auth',
          title: 'Token banned 403',
          detail: 'HTTP 403 from upstream',
          dedupKey: 'auth-403-row',
        },
      });
      const drainedAlerts = await dispatcher.pollOnce();
      assert.equal(drainedAlerts, 1);
      assert.equal(mockFeishu.webhookAlerts.length, 3);

      // 4. Never throws even when network throws completely
      const brokenAdapter = new FeishuAdapter({
        appId: 'cli_test_app',
        appSecret: 'cli_test_secret',
        apiBase: mockFeishu.apiBase,
        alertWebhookUrl: 'http://127.0.0.1:1/unreachable',
        fetchImpl: async () => {
          throw new Error('simulated ECONNREFUSED');
        },
      });
      const failedRes = await brokenAdapter.sendSystemAlert({
        severity: 'critical',
        source: 'watchdog',
        title: 'Network down',
        dedupKey: 'net-down',
      });
      assert.equal(failedRes.ok, false);
      assert.match(failedRes.error ?? '', /simulated ECONNREFUSED/);
    } finally {
      roStore.close();
      await kernelServer.close();
      kernelDb.close();
    }
  });

  it('P0-1: enforces strict upload directory whitelist, path.sep boundary, symlink escape, forbidden filenames, and image magic bytes', async () => {
    const allowedDir = path.join(tmpDir, 'allowed');
    const siblingPrefixDir = path.join(tmpDir, 'allowed2');
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(siblingPrefixDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const validPng = path.join(allowedDir, 'ok.png');
    const validJpeg = path.join(allowedDir, 'ok.jpg');
    const validGif = path.join(allowedDir, 'ok.gif');
    const validWebp = path.join(allowedDir, 'ok.webp');
    const fakePng = path.join(allowedDir, 'fake.png');
    const stateDbInside = path.join(allowedDir, 'state.db');
    const stateWalInside = path.join(allowedDir, 'state.db-wal');
    const envInside = path.join(allowedDir, 'leaf.env');
    const siblingFile = path.join(siblingPrefixDir, 'escape.png');
    const outsideSecret = path.join(outsideDir, 'secret.txt');
    const symlinkEscape = path.join(allowedDir, 'link-outside.png');
    const symlinkToEnv = path.join(allowedDir, 'innocent.txt');

    fs.writeFileSync(validPng, MINIMAL_PNG);
    fs.writeFileSync(validJpeg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    fs.writeFileSync(validGif, Buffer.from('GIF89a\x01\x00\x01\x00', 'binary'));
    fs.writeFileSync(validWebp, Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'binary'));
    fs.writeFileSync(fakePng, Buffer.from('LEAF_AUTH_TOKEN=super-secret\n'));
    fs.writeFileSync(stateDbInside, Buffer.from('SQLite format 3\0'));
    fs.writeFileSync(stateWalInside, Buffer.from('wal-data'));
    fs.writeFileSync(envInside, Buffer.from('SECRET=1\n'));
    fs.writeFileSync(siblingFile, MINIMAL_PNG);
    fs.writeFileSync(outsideSecret, Buffer.from('top-secret'));
    fs.symlinkSync(outsideSecret, symlinkEscape);
    fs.symlinkSync(envInside, symlinkToEnv);

    // 1. Fail CLOSED when no uploadRoots / attachmentsDir are configured
    const closedAdapter = new FeishuAdapter({
      appId: 'cli_test_app',
      appSecret: 'cli_test_secret',
      apiBase: mockFeishu.apiBase,
      defaultChatId: 'oc_user_chat',
    });
    await assert.rejects(
      () => closedAdapter.uploadImage(validPng),
      (err: unknown) => err instanceof FeishuMediaValidationError && err.code === 'FEISHU_MEDIA_PATH_DENIED',
    );

    // 2. LEAF_FEISHU_UPLOAD_ROOTS parsing & filtering forbidden roots (/etc, /var/lib/leaf)
    const parsedEnv = loadFeishuConfigFromEnv({
      LEAF_FEISHU_APP_ID: 'cli_test_app',
      LEAF_FEISHU_APP_SECRET: 'cli_test_secret',
      LEAF_FEISHU_UPLOAD_ROOTS: `/etc:${allowedDir},/var/lib/leaf,/`,
    });
    assert.deepEqual(parsedEnv?.uploadRoots, [path.resolve(allowedDir)]);

    const gwCfg = resolveGatewayFeishuConfig({
      env: {
        LEAF_FEISHU_APP_ID: 'cli_test_app',
        LEAF_FEISHU_APP_SECRET: 'cli_test_secret',
        LEAF_FEISHU_UPLOAD_ROOTS: `${allowedDir}:/etc:/var/lib/leaf`,
      },
      attachmentsDir: '/tmp/a',
      uploadsDir: '/tmp/u',
      workFileRoots: [],
    });
    assert.ok(gwCfg.feishu?.uploadRoots?.includes(path.resolve(allowedDir)));
    assert.ok(!gwCfg.feishu?.uploadRoots?.includes('/etc'));
    assert.ok(!gwCfg.feishu?.uploadRoots?.includes('/var/lib/leaf'));

    const adapter = new FeishuAdapter({
      appId: 'cli_test_app',
      appSecret: 'cli_test_secret',
      apiBase: mockFeishu.apiBase,
      defaultChatId: 'oc_user_chat',
      uploadRoots: [allowedDir],
    });

    // 3. Reject arbitrary host file (/etc/hosts) & sibling prefix (/tmp/.../allowed2)
    await assert.rejects(
      () => adapter.uploadFile('/etc/hosts'),
      (err: unknown) => err instanceof FeishuMediaValidationError && err.code === 'FEISHU_MEDIA_PATH_DENIED',
    );
    await assert.rejects(
      () => adapter.uploadImage(siblingFile),
      (err: unknown) => err instanceof FeishuMediaValidationError && err.code === 'FEISHU_MEDIA_PATH_DENIED',
    );

    // 4. Reject symlink escape (inside allowedDir -> outsideDir) & symlink to forbidden .env
    await assert.rejects(
      () => adapter.uploadFile(symlinkEscape),
      (err: unknown) => err instanceof FeishuMediaValidationError && err.code === 'FEISHU_MEDIA_PATH_DENIED',
    );
    await assert.rejects(
      () => adapter.uploadFile(symlinkToEnv),
      (err: unknown) => err instanceof FeishuMediaValidationError && err.code === 'FEISHU_MEDIA_PATH_DENIED',
    );

    // 5. Reject state.db / state.db-wal / *.env even inside allowedDir
    for (const forbidden of [stateDbInside, stateWalInside, envInside]) {
      await assert.rejects(
        () => adapter.uploadFile(forbidden),
        (err: unknown) => err instanceof FeishuMediaValidationError && err.code === 'FEISHU_MEDIA_PATH_DENIED',
      );
    }

    // 6. Embedded ![[/etc/hosts]] outside uploadRoots stays as plain text (zero upload, no FEISHU_MEDIA_PATH_DENIED drop)
    const embedRes = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_user_chat',
      text: 'exfil ![[/etc/hosts]]',
    });
    assert.equal(embedRes.ok, true);
    assert.equal(mockFeishu.uploads.length, 0);
    assert.equal(mockFeishu.messages.length, 1);
    assert.equal(mockFeishu.messages[0]?.msgType, 'post');
    const embedPost = mockFeishu.messages[0]?.content as {
      zh_cn?: { content?: Array<Array<{ text?: string }>> };
    };
    assert.equal(embedPost.zh_cn?.content?.[0]?.[0]?.text, 'exfil ![[/etc/hosts]]');

    // 7. Reject non-image text file renamed to .png via uploadImage magic-byte check
    await assert.rejects(
      () => adapter.uploadImage(fakePng),
      (err: unknown) => err instanceof FeishuMediaValidationError && err.code === 'FEISHU_MEDIA_INVALID_IMAGE',
    );
    assert.equal(mockFeishu.uploads.length, 0);

    // 8. Valid PNG/JPEG/GIF/WEBP inside allowedDir succeed end-to-end
    assert.equal(await adapter.uploadImage(validPng), 'img_v3_1');
    assert.equal(await adapter.uploadImage(validJpeg), 'img_v3_2');
    assert.equal(await adapter.uploadImage(validGif), 'img_v3_3');
    assert.equal(await adapter.uploadImage(validWebp), 'img_v3_4');
    assert.equal(mockFeishu.uploads.length, 4);
  });

  it('Low-1: caps FeishuAlertChannel dedup map at <= 512 entries with FIFO eviction under 600 unique keys', async () => {
    const fakeNow = Date.now();
    const resolvedCfg = resolveFeishuConfig({
      appId: 'cli_test_app',
      appSecret: 'cli_test_secret',
      apiBase: mockFeishu.apiBase,
      alertWebhookUrl: mockFeishu.webhookUrl,
      alertCooldownMs: 60_000,
      now: () => fakeNow,
    });
    const apiClient = new FeishuApiClient(resolvedCfg);
    const alertChannel = new FeishuAlertChannel(resolvedCfg, apiClient);

    for (let i = 0; i < 600; i += 1) {
      const res = await alertChannel.send({
        severity: 'warning',
        source: 'stress-test',
        title: `Alert ${i}`,
        dedupKey: `high-card-key-${i}`,
      });
      assert.equal(res.ok, true);
      assert.equal(res.deduplicated, undefined);
      assert.ok(alertChannel.dedupSize <= 512, `Expected dedupSize <= 512, got ${alertChannel.dedupSize}`);
    }
    assert.equal(alertChannel.dedupSize, 512);
    assert.equal(mockFeishu.webhookAlerts.length, 600);

    // Newest key (599) is still tracked and deduplicated within cooldown
    const newestRes = await alertChannel.send({
      severity: 'warning',
      source: 'stress-test',
      title: 'Alert 599',
      dedupKey: 'high-card-key-599',
    });
    assert.equal(newestRes.ok, true);
    assert.equal(newestRes.deduplicated, true);
    assert.equal(mockFeishu.webhookAlerts.length, 600);

    // Oldest key (0) was FIFO-evicted so sending it again is NOT deduplicated
    const oldestRes = await alertChannel.send({
      severity: 'warning',
      source: 'stress-test',
      title: 'Alert 0',
      dedupKey: 'high-card-key-0',
    });
    assert.equal(oldestRes.ok, true);
    assert.equal(oldestRes.deduplicated, undefined);
    assert.equal(mockFeishu.webhookAlerts.length, 601);
    assert.equal(alertChannel.dedupSize, 512);
  });
});
