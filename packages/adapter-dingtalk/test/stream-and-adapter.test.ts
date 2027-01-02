import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import {
  ChannelConnectorRegistry,
  ImAdapterRegistry,
  ImStateStore,
  type GatewayRoStore,
  type ImInboundMessage,
} from '../../gateway/src/index.ts';
import {
  MAX_MODEL_IMAGE_BASE64_BYTES,
  isPortableAttachmentName,
  parseAttachmentDownloadUrl,
  sniffImageMagicMime,
} from '../../platform/src/index.ts';
import {
  DingTalkAdapter,
  DingTalkApiClient,
  DingTalkApiError,
  DINGTALK_TOPIC_ROBOT,
  dingtalkControlPlugin,
  extractDingTalkMessageText,
  formatDingTalkDeliverableRefs,
  resolveDingTalkConfig,
  splitDingTalkMarkdown,
  type DingTalkWebSocketLike,
} from '../src/index.ts';

class MockWebSocket implements DingTalkWebSocketLike {
  readyState = 0;
  readonly sent: string[] = [];
  closed = false;
  readonly url: string;
  private readonly listeners = new Map<string, Set<(event: any) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: (event: any) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: any) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: any = {}): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(event);
    }
  }

  open(): void {
    this.readyState = 1;
    this.emit('open', {});
  }

  deliver(frame: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(frame) });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close', { code: 1000 });
  }
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('DingTalk Stream adapter & connector isolation', () => {
  it('handles Stream handshake, SYSTEM ping/disconnect, immediate CALLBACK ACK, DM pairing, dedup, and proactive outbound', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-dt-adapter-'));
    const fakeSecret = ['dt', 'stream', 'secret', '01'].join('-');
    const apiCalls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const sockets: MockWebSocket[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      apiCalls.push({ url, headers, body });

      if (url.endsWith('/v1.0/gateway/connections/open')) {
        return new Response(
          JSON.stringify({
            endpoint: 'wss://wss-open-connection.dingtalk.com/connect',
            ticket: `ticket-${sockets.length + 1}`,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1.0/oauth2/accessToken')) {
        return new Response(
          JSON.stringify({ accessToken: 'dt-access-tok-01', expireIn: 7200 }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1.0/robot/oToMessages/batchSend')) {
        return new Response(JSON.stringify({ processQueryKey: 'pqk-dm-1' }), { status: 200 });
      }
      if (url.endsWith('/v1.0/robot/groupMessages/send')) {
        return new Response(JSON.stringify({ processQueryKey: 'pqk-grp-1' }), { status: 200 });
      }
      if (url.startsWith('https://oapi.dingtalk.com/robot/sendBySession')) {
        return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const scope = { instanceId: 'partner-dt', dataDir: tmpDir } as const;
    const inboundMessages: ImInboundMessage[] = [];

    const adapter = new DingTalkAdapter({
      clientId: 'ding_stream_01',
      clientSecret: fakeSecret,
      dataDir: tmpDir,
      connectorScope: scope,
      fetchImpl,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        setTimeout(() => ws.open(), 2);
        return ws;
      },
    });

    try {
      const connReg = new ChannelConnectorRegistry(scope);
      connReg.register(adapter as any);

      const probe = await adapter.testProbe();
      assert.equal(probe.ok, true);

      await adapter.start({
        connectorScope: scope,
        onInbound: async (msg) => {
          inboundMessages.push(msg);
          return { inboxSeq: inboundMessages.length, syncSeq: inboundMessages.length };
        },
        resolveRoute: async () => ({ targetActorId: 'root', readUrgency: 'now' }),
      });

      await flushMicrotasks();
      assert.equal(sockets.length, 1);
      assert.equal(adapter.healthSnapshot().status, 'ready');
      assert.equal(
        sockets[0]!.url,
        'wss://wss-open-connection.dingtalk.com/connect?ticket=ticket-1',
      );

      // 1. Pairing state exposes /pair <32-hex> before Owner binds.
      const pairingBefore = adapter.getPairingState();
      assert.equal(pairingBefore.required, true);
      assert.equal(pairingBefore.paired, false);
      assert.match(pairingBefore.command ?? '', /^\/pair [0-9a-f]{32}$/);
      assert.equal(adapter.getConversationWaitError(null)?.code, 'OWNER_PAIRING_REQUIRED');

      // 2. SYSTEM ping gets echoed back with code=200.
      sockets[0]!.deliver({
        type: 'SYSTEM',
        headers: { topic: 'ping', messageId: 'ping-1' },
        data: '{"opaque":"abc"}',
      });
      await flushMicrotasks(2);
      const pongFrame = JSON.parse(sockets[0]!.sent[0]!) as Record<string, any>;
      assert.equal(pongFrame.code, 200);
      assert.equal(pongFrame.headers.topic, 'ping');
      assert.equal(pongFrame.data, '{"opaque":"abc"}');

      // 3. Unpaired DM triggers pairing hint via sessionWebhook and does NOT leak to onInbound.
      sockets[0]!.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-unpaired-1' },
        data: JSON.stringify({
          msgId: 'msg-unpaired-1',
          msgtype: 'text',
          conversationType: '1',
          conversationId: 'cid-dm-1',
          senderStaffId: 'staff-owner-1',
          senderNick: 'Alice',
          text: { content: 'hello before pair' },
          sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=s1',
        }),
      });
      await flushMicrotasks();
      assert.equal(inboundMessages.length, 0);
      // Verify CALLBACK was immediately ACKed on the WebSocket.
      const cbAck = JSON.parse(sockets[0]!.sent[1]!) as Record<string, any>;
      assert.equal(cbAck.code, 200);
      assert.equal(cbAck.headers.messageId, 'cb-unpaired-1');
      assert.equal(JSON.parse(cbAck.data).response.success, true);

      // 4. Send valid /pair command -> binds Owner and removes pairing.token.
      sockets[0]!.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-pair-1' },
        data: JSON.stringify({
          msgId: 'msg-pair-1',
          msgtype: 'text',
          conversationType: '1',
          conversationId: 'cid-dm-1',
          senderStaffId: 'staff-owner-1',
          senderNick: 'Alice',
          text: { content: pairingBefore.command },
          sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=s1',
        }),
      });
      await flushMicrotasks();
      const pairingAfter = adapter.getPairingState();
      assert.equal(pairingAfter.paired, true);
      assert.equal(pairingAfter.command, undefined);

      // 5. Non-Owner DM in same org is rejected cleanly.
      sockets[0]!.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-other-1' },
        data: JSON.stringify({
          msgId: 'msg-other-1',
          msgtype: 'text',
          conversationType: '1',
          conversationId: 'cid-dm-other',
          senderStaffId: 'staff-coworker-99',
          senderNick: 'Bob',
          text: { content: 'unauthorized command' },
        }),
      });
      await flushMicrotasks();
      assert.equal(inboundMessages.length, 0);

      // 6. Owner DM is delivered with scope + issue route hint, and duplicate msgId is dropped.
      adapter.attachSyncWatcher({
        getIssueById: () => ({ lead_actor_id: 'writer', assignee_id: 'coordinator' }),
      } as unknown as GatewayRoStore);
      const dmPayload = JSON.stringify({
        msgId: 'msg-owner-1',
        msgtype: 'text',
        conversationType: '1',
        conversationId: 'cid-dm-1',
        senderStaffId: 'staff-owner-1',
        senderNick: 'Alice',
        text: { content: '[[I9999]] check status' },
      });
      sockets[0]!.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-owner-1' },
        data: dmPayload,
      });
      // Redelivered with new protocol messageId but same business msgId -> must be deduplicated!
      sockets[0]!.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-owner-1-retry' },
        data: dmPayload,
      });
      await flushMicrotasks();
      assert.equal(inboundMessages.length, 1);
      assert.equal(inboundMessages[0]?.connectorInstanceId, 'partner-dt');
      assert.equal(inboundMessages[0]?.senderId, 'staff-owner-1');
      assert.equal(inboundMessages[0]?.routeHint?.targetActorId, 'writer');
      assert.equal(inboundMessages[0]?.routeHint?.issueReplyRoute, 'assignee');
      assert.equal(inboundMessages[0]?.routeHint?.issueId, 'I9999');

      // 7. Group message with @ from Owner is accepted & tracked as known group.
      sockets[0]!.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-group-1' },
        data: JSON.stringify({
          msgId: 'msg-group-1',
          msgtype: 'text',
          conversationType: '2',
          conversationId: 'cid-group-1',
          senderStaffId: 'staff-owner-1',
          senderNick: 'Alice',
          isInAtList: true,
          text: { content: 'group hello' },
        }),
      });
      await flushMicrotasks();
      assert.equal(inboundMessages.length, 2);
      assert.equal(adapter.isKnownGroupConversationId('cid-group-1'), true);

      // 8. Proactive outbound to DM uses oToMessages/batchSend, group uses groupMessages/send.
      const dmReceipt = await adapter.send({
        channel: 'dingtalk',
        conversationId: 'cid-dm-1',
        text: '**Done**\nAll checks passed.',
        connectorInstanceId: 'partner-dt',
      });
      assert.equal(dmReceipt.ok, true);
      assert.equal(dmReceipt.externalMessageId, 'pqk-dm-1');
      const dmApiCall = apiCalls.find((c) => c.url.endsWith('/v1.0/robot/oToMessages/batchSend'));
      assert.ok(dmApiCall);
      assert.deepEqual(dmApiCall.body.userIds, ['staff-owner-1']);
      assert.equal(dmApiCall.body.msgKey, 'sampleMarkdown');

      const grpReceipt = await adapter.send({
        channel: 'dingtalk',
        conversationId: 'cid-group-1',
        text: 'Group reply',
        connectorInstanceId: 'partner-dt',
      });
      assert.equal(grpReceipt.ok, true);
      assert.equal(grpReceipt.externalMessageId, 'pqk-grp-1');

      // 9. Cross-partner outbound fails closed.
      const wrongScope = await adapter.send({
        channel: 'dingtalk',
        conversationId: 'cid-dm-1',
        text: 'wrong partner',
        connectorInstanceId: 'partner-other',
      });
      assert.equal(wrongScope.ok, false);
      assert.equal(wrongScope.error?.code, 'CONNECTOR_SCOPE_MISMATCH');

      // 10. Server SYSTEM/disconnect triggers immediate reconnect on a new socket.
      sockets[0]!.deliver({
        type: 'SYSTEM',
        headers: { topic: 'disconnect', messageId: 'sys-disc-1' },
      });
      await flushMicrotasks(8);
      assert.equal(sockets.length, 2);
      assert.equal(sockets[0]!.closed, true);
      assert.equal(adapter.healthSnapshot().status, 'ready');

      // 11. ImAdapterRegistry dispatchInbound stamps scope cleanly.
      const posts: Array<Record<string, unknown>> = [];
      const registry = new ImAdapterRegistry({
        connectorScope: scope,
        sink: async (post) => {
          posts.push(post as unknown as Record<string, unknown>);
          return { inboxSeq: 1, syncSeq: 1 };
        },
      });
      registry.register(adapter);
      await registry.dispatchInbound(inboundMessages[0]!);
      assert.equal(posts[0]?.senderId, 'im:partner-dt:dingtalk:staff-owner-1');
    } finally {
      await adapter.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('extracts richText/quoted/media messages and splits long markdown safely', () => {
    assert.equal(
      extractDingTalkMessageText({
        msgtype: 'text',
        text: {
          content: 'follow up',
          isReplyMsg: true,
          repliedMsg: { msgType: 'text', content: JSON.stringify({ text: 'original line' }) },
        },
      }),
      '[引用] original line\nfollow up',
    );
    assert.equal(
      extractDingTalkMessageText({
        msgtype: 'richText',
        content: { richText: [{ text: 'hello ' }, { downloadCode: 'img1' }, { text: ' world' }] },
      }),
      'hello [图片] world',
    );
    const chunks = splitDingTalkMarkdown(`${'a'.repeat(50)}\n${'b'.repeat(50)}`, 70);
    assert.equal(chunks.length, 2);
    assert.equal(chunks.join(''), `${'a'.repeat(50)}\n${'b'.repeat(50)}`);
  });

  it('serializes CALLBACK frames in FIFO order, ACKs after onInbound commits, and deduplicates outbound with webhook fallback', async () => {
    const fakeSecret = ['dt', 'fifo', 'secret', '02'].join('-');
    const sockets: MockWebSocket[] = [];
    let webhookShouldFail = false;
    let webhookCalls = 0;
    let dmCalls = 0;

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/v1.0/gateway/connections/open')) {
        return new Response(
          JSON.stringify({ endpoint: 'wss://wss-open-connection.dingtalk.com/connect', ticket: 'ticket-fifo' }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1.0/oauth2/accessToken')) {
        return new Response(JSON.stringify({ accessToken: 'dt-fifo-tok', expireIn: 7200 }), { status: 200 });
      }
      if (url.startsWith('https://oapi.dingtalk.com/robot/sendBySession')) {
        webhookCalls += 1;
        if (webhookShouldFail) {
          return new Response(JSON.stringify({ errcode: 500, errmsg: 'webhook expired' }), { status: 500 });
        }
        return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', processQueryKey: `pqk-wh-${webhookCalls}` }), {
          status: 200,
        });
      }
      if (url.endsWith('/v1.0/robot/oToMessages/batchSend')) {
        dmCalls += 1;
        return new Response(JSON.stringify({ processQueryKey: `pqk-dm-${dmCalls}` }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const deliveredOrder: string[] = [];
    const adapter = new DingTalkAdapter({
      clientId: 'ding_fifo_02',
      clientSecret: fakeSecret,
      ownerStaffId: 'staff-fifo-1',
      fetchImpl,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        setTimeout(() => ws.open(), 2);
        return ws;
      },
    });

    try {
      await adapter.start({
        onInbound: async (msg) => {
          if (msg.externalMessageId === 'fifo-1') {
            await new Promise((resolve) => setTimeout(resolve, 35));
          }
          deliveredOrder.push(msg.externalMessageId);
          return { inboxSeq: deliveredOrder.length, syncSeq: deliveredOrder.length };
        },
        resolveRoute: async () => ({ targetActorId: 'root', readUrgency: 'now' }),
      });

      await flushMicrotasks();
      assert.equal(sockets.length, 1);

      const ws = sockets[0]!;
      ws.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-fifo-1' },
        data: JSON.stringify({
          msgId: 'fifo-1',
          msgtype: 'text',
          conversationType: '1',
          conversationId: 'cid-fifo',
          senderStaffId: 'staff-fifo-1',
          text: { content: 'first slow message' },
          sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=fifo',
          sessionWebhookExpiredTime: Date.now() + 60_000,
        }),
      });
      ws.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-fifo-2' },
        data: JSON.stringify({
          msgId: 'fifo-2',
          msgtype: 'text',
          conversationType: '1',
          conversationId: 'cid-fifo',
          senderStaffId: 'staff-fifo-1',
          text: { content: 'second fast message' },
        }),
      });

      // CALLBACK frames must NOT be ACKed before onInbound commits.
      assert.equal(ws.sent.length, 0);

      await new Promise((resolve) => setTimeout(resolve, 70));
      assert.deepEqual(deliveredOrder, ['fifo-1', 'fifo-2']);
      assert.equal(ws.sent.length, 2);
      assert.deepEqual(
        ws.sent.map((raw) => {
          const parsed = JSON.parse(raw) as { code: number; headers: { messageId: string } };
          return [parsed.headers.messageId, parsed.code];
        }),
        [
          ['cb-fifo-1', 200],
          ['cb-fifo-2', 200],
        ],
      );

      // Outbound reply prefers sessionWebhook and deduplicates repeated idempotencyKey.
      const r1 = await adapter.send({
        channel: 'dingtalk',
        conversationId: 'cid-fifo',
        replyToExternalId: 'fifo-1',
        text: 'reply once',
        idempotencyKey: 'idem-fifo-1',
      });
      const r2 = await adapter.send({
        channel: 'dingtalk',
        conversationId: 'cid-fifo',
        replyToExternalId: 'fifo-1',
        text: 'reply once',
        idempotencyKey: 'idem-fifo-1',
      });
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.equal(webhookCalls, 1);
      assert.equal(dmCalls, 0);

      // When sessionWebhook fails, reply falls back to OpenAPI DM seamlessly.
      webhookShouldFail = true;
      const fallback = await adapter.send({
        channel: 'dingtalk',
        conversationId: 'cid-fifo',
        replyToExternalId: 'fifo-1',
        text: 'reply fallback',
        idempotencyKey: 'idem-fifo-2',
      });
      assert.equal(fallback.ok, true);
      assert.equal(webhookCalls, 2);
      assert.equal(dmCalls, 1);
    } finally {
      await adapter.stop();
    }
  });

  it('downloads inbound picture/file media into attachments, uploads outbound image/file attachments even on empty text, and formats deliverable refs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-dt-media-'));
    const attachmentsDir = path.join(tmpDir, 'attachments');
    const uploadsDir = path.join(tmpDir, 'uploads');
    fs.mkdirSync(uploadsDir, { recursive: true });
    const fakeSecret = ['dt', 'media', 'secret', '03'].join('-');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');
    const outChartPath = path.join(uploadsDir, 'chart.png');
    const outSpecPath = path.join(uploadsDir, 'spec.pdf');
    fs.writeFileSync(outChartPath, pngBytes);
    fs.writeFileSync(outSpecPath, pdfBytes);

    const sockets: MockWebSocket[] = [];
    const dmCalls: Array<Record<string, unknown>> = [];
    const uploadCalls: Array<{ url: string; type: string }> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1.0/gateway/connections/open')) {
        return new Response(
          JSON.stringify({ endpoint: 'wss://wss-open-connection.dingtalk.com/connect', ticket: 'ticket-media' }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1.0/oauth2/accessToken')) {
        return new Response(JSON.stringify({ accessToken: 'dt-media-tok', expireIn: 7200 }), { status: 200 });
      }
      if (url.endsWith('/v1.0/robot/messageFiles/download')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { downloadCode?: string };
        return new Response(
          JSON.stringify({ downloadUrl: `https://files.dingtalk.com/dl/${encodeURIComponent(body.downloadCode ?? '')}` }),
          { status: 200 },
        );
      }
      if (url === 'https://files.dingtalk.com/dl/dl-pic-1') {
        return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (url === 'https://files.dingtalk.com/dl/dl-file-1') {
        return new Response(pdfBytes, { status: 200, headers: { 'content-type': 'application/pdf' } });
      }
      if (url.includes('/media/upload?')) {
        const parsed = new URL(url);
        const type = parsed.searchParams.get('type') ?? '';
        uploadCalls.push({ url, type });
        return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', media_id: `@media_${type}_${uploadCalls.length}` }), {
          status: 200,
        });
      }
      if (url.endsWith('/v1.0/robot/oToMessages/batchSend')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        dmCalls.push(body);
        return new Response(JSON.stringify({ processQueryKey: `pqk-media-${dmCalls.length}` }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const inboundMessages: ImInboundMessage[] = [];
    const adapter = new DingTalkAdapter({
      clientId: 'ding_media_01',
      clientSecret: fakeSecret,
      ownerStaffId: 'staff-media-1',
      dataDir: tmpDir,
      attachmentsDir,
      uploadRoots: [uploadsDir],
      consoleBaseUrl: 'https://console.example.test',
      fetchImpl,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        setTimeout(() => ws.open(), 2);
        return ws;
      },
    });

    try {
      await adapter.start({
        onInbound: async (msg) => {
          inboundMessages.push(msg);
          return { inboxSeq: inboundMessages.length, syncSeq: inboundMessages.length };
        },
        resolveRoute: async () => ({ targetActorId: 'root', readUrgency: 'now' }),
      });
      await flushMicrotasks();

      const ws = sockets[0]!;
      ws.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-pic-1' },
        data: JSON.stringify({
          msgId: 'msg-pic-1',
          msgtype: 'picture',
          conversationType: '1',
          conversationId: 'cid-media-dm',
          senderStaffId: 'staff-media-1',
          content: { downloadCode: 'dl-pic-1' },
        }),
      });
      ws.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-file-1' },
        data: JSON.stringify({
          msgId: 'msg-file-1',
          msgtype: 'file',
          conversationType: '1',
          conversationId: 'cid-media-dm',
          senderStaffId: 'staff-media-1',
          content: { downloadCode: 'dl-file-1', fileName: 'spec.pdf' },
        }),
      });
      await flushMicrotasks(12);

      assert.equal(inboundMessages.length, 2);
      const picAtt = inboundMessages[0]?.attachments?.[0];
      assert.ok(picAtt, 'inbound picture must populate attachments');
      assert.equal(picAtt.kind, 'image');
      assert.equal(picAtt.mime, 'image/png');
      assert.ok(picAtt.localPath && fs.existsSync(picAtt.localPath));
      assert.deepEqual(fs.readFileSync(picAtt.localPath!), pngBytes);

      const fileAtt = inboundMessages[1]?.attachments?.[0];
      assert.ok(fileAtt, 'inbound file must populate attachments');
      assert.equal(fileAtt.kind, 'file');
      assert.equal(fileAtt.name, 'spec.pdf');
      assert.equal(fileAtt.mime, 'application/pdf');
      assert.ok(fileAtt.localPath && fs.existsSync(fileAtt.localPath));
      assert.deepEqual(fs.readFileSync(fileAtt.localPath!), pdfBytes);

      // Outbound attachment-only message (empty text) MUST upload and send, never return { ok: true } with 0 HTTP calls.
      const imgReceipt = await adapter.send({
        channel: 'dingtalk',
        conversationId: 'cid-media-dm',
        text: '',
        attachments: [{ kind: 'image', name: 'chart.png', localPath: outChartPath }],
        idempotencyKey: 'idem-att-only-1',
      });
      assert.equal(imgReceipt.ok, true);
      assert.equal(uploadCalls.length, 1);
      assert.equal(uploadCalls[0]?.type, 'image');
      assert.equal(dmCalls.length, 1);
      assert.equal(dmCalls[0]?.msgKey, 'sampleImageMsg');
      assert.deepEqual(JSON.parse(String(dmCalls[0]?.msgParam)), { photoURL: '@media_image_1' });

      // Outbound file attachment uploads as type=file and sends sampleFile.
      const fileReceipt = await adapter.send({
        channel: 'dingtalk',
        conversationId: 'cid-media-dm',
        text: '附上文档',
        attachments: [{ kind: 'file', name: 'spec.pdf', localPath: outSpecPath }],
        idempotencyKey: 'idem-att-file-1',
      });
      assert.equal(fileReceipt.ok, true);
      assert.equal(uploadCalls.length, 2);
      assert.equal(uploadCalls[1]?.type, 'file');
      assert.equal(dmCalls.length, 3);
      assert.equal(dmCalls[2]?.msgKey, 'sampleFile');
      assert.deepEqual(JSON.parse(String(dmCalls[2]?.msgParam)), {
        mediaId: '@media_file_2',
        fileName: 'spec.pdf',
        fileType: 'pdf',
      });

      // Deliverable wiki-embeds are formatted cleanly instead of leaking raw ![[deliverables/...]] syntax.
      assert.equal(
        formatDingTalkDeliverableRefs('见 ![[deliverables/I42/report.html|上线报告]]', 'https://console.example.test'),
        '见 [上线报告](https://console.example.test/api/deliverables/deliverables%2FI42%2Freport.html/1/page?standalone=1&issueId=I42)',
      );
      assert.equal(
        formatDingTalkDeliverableRefs('见 ![[deliverables/I42/report.html|上线报告]]'),
        '见 📄 上线报告 (`deliverables/I42/report.html`)',
      );
    } finally {
      await adapter.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('refreshes cached accessToken automatically on HTTP 401, rolls back dedup and emits error ACK when onInbound throws, and persists knownGroupIds across restart', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-dt-rel-'));
    const stateDbPath = path.join(tmpDir, 'gateway-im-state.db');
    const fakeSecret = ['dt', 'rel', 'secret', '04'].join('-');
    let tokenCounter = 0;
    let revokedToken = '';
    const dmCalls: Array<{ token: string; body: Record<string, unknown> }> = [];
    const groupCalls: Array<{ token: string; body: Record<string, unknown> }> = [];
    const sockets: MockWebSocket[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const token = headers.get('x-acs-dingtalk-access-token') ?? '';
      if (url.endsWith('/v1.0/gateway/connections/open')) {
        return new Response(
          JSON.stringify({ endpoint: 'wss://wss-open-connection.dingtalk.com/connect', ticket: 'ticket-rel' }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1.0/oauth2/accessToken')) {
        tokenCounter += 1;
        return new Response(JSON.stringify({ accessToken: `dt-rel-tok-${tokenCounter}`, expireIn: 7200 }), {
          status: 200,
        });
      }
      if (url.endsWith('/v1.0/robot/oToMessages/batchSend')) {
        if (revokedToken && token === revokedToken) {
          return new Response(JSON.stringify({ code: 'InvalidAuthentication', message: 'token expired' }), {
            status: 401,
          });
        }
        dmCalls.push({ token, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
        return new Response(JSON.stringify({ processQueryKey: `pqk-dm-${dmCalls.length}` }), { status: 200 });
      }
      if (url.endsWith('/v1.0/robot/groupMessages/send')) {
        if (revokedToken && token === revokedToken) {
          return new Response(JSON.stringify({ code: 'InvalidAuthentication', message: 'token expired' }), {
            status: 401,
          });
        }
        groupCalls.push({ token, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
        return new Response(JSON.stringify({ processQueryKey: `pqk-grp-${groupCalls.length}` }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const store1 = new ImStateStore(stateDbPath);
    const delivered: string[] = [];
    let shouldFailInbound = true;

    const adapter1 = new DingTalkAdapter({
      clientId: 'ding_rel_01',
      clientSecret: fakeSecret,
      ownerStaffId: 'staff-rel-1',
      stateStore: store1,
      fetchImpl,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        setTimeout(() => ws.open(), 2);
        return ws;
      },
    });

    try {
      // 1. Prime cached token, then revoke it upstream -> HTTP 401 must refresh token and retry transparently!
      const firstSend = await adapter1.send({
        channel: 'dingtalk',
        conversationId: 'staff:staff-rel-1',
        text: 'hello 1',
      });
      assert.equal(firstSend.ok, true);
      assert.equal(tokenCounter, 1);
      assert.equal(dmCalls[0]?.token, 'dt-rel-tok-1');

      revokedToken = 'dt-rel-tok-1';
      const secondSend = await adapter1.send({
        channel: 'dingtalk',
        conversationId: 'staff:staff-rel-1',
        text: 'hello 2 after 401',
      });
      assert.equal(secondSend.ok, true, 'HTTP 401 must invalidate cached token, refresh, and succeed');
      assert.equal(tokenCounter, 2);
      assert.equal(dmCalls[1]?.token, 'dt-rel-tok-2');

      // 2. Transient onInbound failure must emit code=500 (not 200) and roll back SQLite dedup so redelivery succeeds!
      await adapter1.start({
        onInbound: async (msg) => {
          if (shouldFailInbound) {
            throw new Error('kernel_temporarily_unavailable');
          }
          delivered.push(msg.externalMessageId);
          return { inboxSeq: delivered.length, syncSeq: delivered.length };
        },
        resolveRoute: async () => ({ targetActorId: 'root', readUrgency: 'now' }),
      });
      await flushMicrotasks();

      const ws = sockets[0]!;
      const retryablePayload = JSON.stringify({
        msgId: 'msg-transient-1',
        msgtype: 'text',
        conversationType: '1',
        conversationId: 'cid-rel-dm',
        senderStaffId: 'staff-rel-1',
        text: { content: 'important task' },
      });
      ws.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-transient-1' },
        data: retryablePayload,
      });
      await flushMicrotasks(8);
      assert.equal(delivered.length, 0);
      assert.equal(ws.sent.length, 1);
      assert.equal((JSON.parse(ws.sent[0]!) as { code: number }).code, 500);

      // Now kernel recovers and DingTalk redelivers the same msgId -> must be accepted!
      shouldFailInbound = false;
      ws.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-transient-1-retry' },
        data: retryablePayload,
      });
      await flushMicrotasks(8);
      assert.deepEqual(delivered, ['msg-transient-1']);
      assert.equal(ws.sent.length, 2);
      assert.equal((JSON.parse(ws.sent[1]!) as { code: number }).code, 200);

      // Subsequent duplicate after commit is deduplicated cleanly.
      ws.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-transient-1-dup' },
        data: retryablePayload,
      });
      await flushMicrotasks(6);
      assert.deepEqual(delivered, ['msg-transient-1']);

      // 3. Receive a group message, restart adapter with fresh instance backed by the same SQLite DB ->
      //    reply to that group conversationId MUST still route to groupMessages/send, never private DM!
      ws.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-grp-persist-1' },
        data: JSON.stringify({
          msgId: 'msg-grp-persist-1',
          msgtype: 'text',
          conversationType: '2',
          conversationId: 'cid-group-999',
          senderStaffId: 'staff-rel-1',
          isInAtList: true,
          text: { content: 'group question' },
        }),
      });
      await flushMicrotasks(8);
      assert.equal(adapter1.isKnownGroupConversationId('cid-group-999'), true);

      await adapter1.stop();
      store1.close();

      const store2 = new ImStateStore(stateDbPath);
      const adapter2 = new DingTalkAdapter({
        clientId: 'ding_rel_01',
        clientSecret: fakeSecret,
        ownerStaffId: 'staff-rel-1',
        stateStore: store2,
        fetchImpl,
      });
      try {
        assert.equal(adapter2.isKnownGroupConversationId('cid-group-999'), true);
        const dmCountBefore = dmCalls.length;
        const grpReply = await adapter2.send({
          channel: 'dingtalk',
          conversationId: 'cid-group-999',
          text: 'group reply after restart',
        });
        assert.equal(grpReply.ok, true);
        assert.equal(groupCalls.length, 1);
        assert.equal(groupCalls[0]?.body.openConversationId, 'cid-group-999');
        assert.equal(dmCalls.length, dmCountBefore, 'group reply after restart must never leak into private DM');
      } finally {
        await adapter2.stop();
        store2.close();
      }
    } finally {
      await adapter1.stop();
      if (!store1.isClosed()) store1.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('sanitizes Base64 msgIds and non-portable filenames into portable disk names while preserving display names and pre-compressing oversize inbound images', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-dt-portable-'));
    const attachmentsDir = path.join(tmpDir, 'attachments');
    const fakeSecret = ['dt', 'portable', 'secret', '05'].join('-');

    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
    const crc32 = (buf: Buffer): number => {
      let c = 0xffffffff;
      for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
    const makePngChunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeBuf = Buffer.from(type, 'ascii');
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
      return Buffer.concat([len, typeBuf, data, crcBuf]);
    };
    const makeValidPng = (width: number, height: number, noisy = false): Buffer => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(width, 0);
      ihdr.writeUInt32BE(height, 4);
      ihdr[8] = 8; // bit depth
      ihdr[9] = 2; // RGB
      const stride = 1 + width * 3;
      const raw = Buffer.alloc(stride * height);
      for (let y = 0; y < height; y += 1) {
        const rowStart = y * stride;
        raw[rowStart] = 0;
        if (noisy) {
          let state = (y * 2654435761 + 17) >>> 0;
          for (let x = 1; x < stride; x += 1) {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            raw[rowStart + x] = (state >>> 24) & 0xff;
          }
        } else {
          raw.fill((y * 13) & 0xff, rowStart + 1, rowStart + stride);
        }
      }
      const idat = zlib.deflateSync(raw, { level: noisy ? 0 : 1 });
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        makePngChunk('IHDR', ihdr),
        makePngChunk('IDAT', idat),
        makePngChunk('IEND', Buffer.alloc(0)),
      ]);
    };

    const smallPng = makeValidPng(8, 8);
    // Wide image (>2048px) triggers dimension pre-compression to WebP.
    const widePng = makeValidPng(2200, 64);
    // Oversize raw PNG (>5MB base64 payload budget) triggers byte-budget pre-compression to WebP.
    const oversizePng = makeValidPng(1300, 1020, true);
    assert.ok(4 * Math.ceil(oversizePng.length / 3) > MAX_MODEL_IMAGE_BASE64_BYTES);
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');

    const sockets: MockWebSocket[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1.0/gateway/connections/open')) {
        return new Response(
          JSON.stringify({ endpoint: 'wss://wss-open-connection.dingtalk.com/connect', ticket: 'ticket-portable' }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1.0/oauth2/accessToken')) {
        return new Response(JSON.stringify({ accessToken: 'dt-portable-tok', expireIn: 7200 }), { status: 200 });
      }
      if (url.endsWith('/v1.0/robot/messageFiles/download')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { downloadCode?: string };
        return new Response(
          JSON.stringify({ downloadUrl: `https://files.dingtalk.com/dl/${encodeURIComponent(body.downloadCode ?? '')}` }),
          { status: 200 },
        );
      }
      if (url === 'https://files.dingtalk.com/dl/dl-small-png') {
        return new Response(smallPng, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (url === 'https://files.dingtalk.com/dl/dl-wide-png') {
        return new Response(widePng, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (url === 'https://files.dingtalk.com/dl/dl-oversize-png') {
        return new Response(oversizePng, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (url === 'https://files.dingtalk.com/dl/dl-tricky-pdf') {
        return new Response(pdfBytes, { status: 200, headers: { 'content-type': 'application/pdf' } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const inboundMessages: ImInboundMessage[] = [];
    const adapter = new DingTalkAdapter({
      clientId: 'ding_portable_01',
      clientSecret: fakeSecret,
      ownerStaffId: 'staff-portable-1',
      dataDir: tmpDir,
      attachmentsDir,
      fetchImpl,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        setTimeout(() => ws.open(), 2);
        return ws;
      },
    });

    try {
      await adapter.start({
        onInbound: async (msg) => {
          inboundMessages.push(msg);
          return { inboxSeq: inboundMessages.length, syncSeq: inboundMessages.length };
        },
        resolveRoute: async () => ({ targetActorId: 'root', readUrgency: 'now' }),
      });
      await flushMicrotasks();

      const ws = sockets[0]!;
      // 1. Base64 msgId + spaces/parens/intermediate `..` filename
      ws.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-b64-file' },
        data: JSON.stringify({
          msgId: 'msgK2aB+cD/eF==',
          msgtype: 'file',
          conversationType: '1',
          conversationId: 'cid-portable-dm',
          senderStaffId: 'staff-portable-1',
          content: { downloadCode: 'dl-small-png', fileName: 'Screenshot 2026 (1)..png' },
        }),
      });
      // 2. Pure picture with Base64 msgId (no filename)
      ws.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-b64-pic' },
        data: JSON.stringify({
          msgId: 'msgK2aB+cD/eF==',
          msgtype: 'picture',
          conversationType: '1',
          conversationId: 'cid-portable-dm',
          senderStaffId: 'staff-portable-1',
          content: { downloadCode: 'dl-small-png' },
        }),
      });
      // 3. Windows reserved device prefix msgId + leading dots + Unicode filename
      ws.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-reserved' },
        data: JSON.stringify({
          msgId: 'CON.99+1==',
          msgtype: 'file',
          conversationType: '1',
          conversationId: 'cid-portable-dm',
          senderStaffId: 'staff-portable-1',
          content: { downloadCode: 'dl-tricky-pdf', fileName: '...季度报告 (最终版)..pdf' },
        }),
      });
      // 4. Oversized dimensions (>2048px) picture -> pre-compressed to WebP
      ws.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-wide-pic' },
        data: JSON.stringify({
          msgId: 'msgWide+1/2==',
          msgtype: 'picture',
          conversationType: '1',
          conversationId: 'cid-portable-dm',
          senderStaffId: 'staff-portable-1',
          content: { downloadCode: 'dl-wide-png' },
        }),
      });
      // 5. Oversized byte payload (>5MB base64) picture -> pre-compressed to WebP within budget
      ws.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-huge-pic' },
        data: JSON.stringify({
          msgId: 'msgHuge+3/4==',
          msgtype: 'picture',
          conversationType: '1',
          conversationId: 'cid-portable-dm',
          senderStaffId: 'staff-portable-1',
          content: { downloadCode: 'dl-oversize-png' },
        }),
      });

      const deadline = Date.now() + 15_000;
      while (inboundMessages.length < 4 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      // Note: callback #2 shared business msgId with #1 so dedup skips it; send a distinct Base64 msgId for pure picture.
      ws.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-b64-pic-2' },
        data: JSON.stringify({
          msgId: 'msgX9yZ+aB/cD==',
          msgtype: 'picture',
          conversationType: '1',
          conversationId: 'cid-portable-dm',
          senderStaffId: 'staff-portable-1',
          content: { downloadCode: 'dl-small-png' },
        }),
      });
      while (inboundMessages.length < 5 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }

      assert.equal(inboundMessages.length, 5);

      const byMsgId = new Map(inboundMessages.map((m) => [m.externalMessageId, m]));

      const screenshotMsg = byMsgId.get('msgK2aB+cD/eF==');
      const screenshotAtt = screenshotMsg?.attachments?.[0];
      assert.ok(screenshotAtt?.localPath);
      const screenshotDisk = path.basename(screenshotAtt.localPath);
      assert.equal(isPortableAttachmentName(screenshotDisk), true, `Expected portable diskName, got ${screenshotDisk}`);
      assert.equal(screenshotAtt.name, 'Screenshot 2026 (1)..png', 'original display name must be preserved in metadata');
      assert.ok(screenshotAtt.url && parseAttachmentDownloadUrl(screenshotAtt.url), 'file attachment must expose signed download URL');

      const purePicAtt = byMsgId.get('msgX9yZ+aB/cD==')?.attachments?.[0];
      assert.ok(purePicAtt?.localPath);
      assert.equal(isPortableAttachmentName(path.basename(purePicAtt.localPath)), true);
      assert.match(byMsgId.get('msgX9yZ+aB/cD==')!.text, /^!\[.*\]\(\/api\/attachments\/[^)]+\)$/);

      const reservedAtt = byMsgId.get('CON.99+1==')?.attachments?.[0];
      assert.ok(reservedAtt?.localPath);
      const reservedDisk = path.basename(reservedAtt.localPath);
      assert.equal(isPortableAttachmentName(reservedDisk), true, `Expected portable diskName for reserved msgId, got ${reservedDisk}`);
      assert.equal(reservedAtt.name, '...季度报告 (最终版)..pdf');
      assert.ok(reservedDisk.endsWith('.pdf'));

      const wideAtt = byMsgId.get('msgWide+1/2==')?.attachments?.[0];
      assert.ok(wideAtt?.localPath);
      assert.equal(isPortableAttachmentName(path.basename(wideAtt.localPath)), true);
      assert.equal(wideAtt.mimeType, 'image/webp');
      assert.ok(wideAtt.localPath.endsWith('.webp'));
      const wideOutBytes = fs.readFileSync(wideAtt.localPath);
      assert.equal(sniffImageMagicMime(wideOutBytes), 'image/webp');

      const hugeAtt = byMsgId.get('msgHuge+3/4==')?.attachments?.[0];
      assert.ok(hugeAtt?.localPath);
      assert.equal(isPortableAttachmentName(path.basename(hugeAtt.localPath)), true);
      assert.equal(hugeAtt.mimeType, 'image/webp');
      assert.ok(hugeAtt.localPath.endsWith('.webp'));
      const hugeOutBytes = fs.readFileSync(hugeAtt.localPath);
      assert.equal(sniffImageMagicMime(hugeOutBytes), 'image/webp');
      assert.ok(
        4 * Math.ceil(hugeOutBytes.length / 3) <= MAX_MODEL_IMAGE_BASE64_BYTES,
        `Pre-compressed image must fit within 5MB base64 model budget (got ${hugeOutBytes.length}B)`,
      );
      assert.ok(hugeOutBytes.length < oversizePng.length);
    } finally {
      await adapter.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces SSRF guardrails on custom apiBase, sessionWebhook, and media CDN redirects', async () => {
    // 1. validateConfig blocks metadata/RFC1918 even with LEAF_DINGTALK_ALLOW_CUSTOM_API_BASE=1
    const blockedApiBase = await dingtalkControlPlugin.validateConfig!(
      { clientId: 'ding_ssrf_1', clientSecret: 'sec_' + 'ssrf_1', apiBase: 'http://100.100.100.200/v1' },
      { env: { LEAF_DINGTALK_ALLOW_CUSTOM_API_BASE: '1' } },
    );
    assert.equal(blockedApiBase.ok, false);

    // 2. sessionWebhook rejects metadata/private IP even when custom fetch is injected
    const client = new DingTalkApiClient(
      resolveDingTalkConfig({
        clientId: 'ding_ssrf_2',
        clientSecret: 'sec_' + 'ssrf_2',
        fetchImpl: async () => new Response(JSON.stringify({ accessToken: 'tok_dt', expireIn: 7200 })),
      }),
    );
    await assert.rejects(
      () => client.sendSessionWebhook('http://100.100.100.200/latest', 'hello'),
      (err: unknown) => err instanceof DingTalkApiError && err.retryable === false,
    );

    // 3. downloadMessageFile follows safe HTTPS redirect to aliyuncs.com CDN and blocks redirect to metadata IP
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let downloadTarget = 'https://static-legacy.dingtalk.com/media/init';
    let redirectLocation = 'https://bucket.oss-cn-hangzhou.aliyuncs.com/file.png';
    const mediaClient = new DingTalkApiClient(
      resolveDingTalkConfig({
        clientId: 'ding_ssrf_3',
        clientSecret: 'sec_' + 'ssrf_3',
        fetchImpl: async (input) => {
          const u = String(input);
          if (u.endsWith('/v1.0/oauth2/accessToken')) {
            return new Response(JSON.stringify({ accessToken: 'tok_dt', expireIn: 7200 }));
          }
          if (u.endsWith('/v1.0/robot/messageFiles/download')) {
            return new Response(JSON.stringify({ downloadUrl: downloadTarget }));
          }
          if (u === downloadTarget) {
            return new Response(null, { status: 302, headers: { location: redirectLocation } });
          }
          if (u === 'https://bucket.oss-cn-hangzhou.aliyuncs.com/file.png') {
            return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
          }
          return new Response('unexpected', { status: 404 });
        },
      }),
    );
    const downloaded = await mediaClient.downloadMessageFile('dl_ok');
    assert.deepEqual(downloaded.bytes, pngBytes);

    redirectLocation = 'http://100.100.100.200/latest/meta-data';
    await assert.rejects(
      () => mediaClient.downloadMessageFile('dl_bad'),
      (err: unknown) => err instanceof DingTalkApiError && err.code === 'SSRF_REDIRECT_BLOCKED' && err.retryable === false,
    );
  });
});
