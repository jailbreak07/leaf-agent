import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ChannelConnectorRegistry,
  ImAdapterRegistry,
  type ImInboundMessage,
} from '../../gateway/src/index.ts';
import {
  DingTalkAdapter,
  DINGTALK_TOPIC_ROBOT,
  extractDingTalkMessageText,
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

  it('serializes CALLBACK frames in FIFO order while ACKing immediately and deduplicates outbound with webhook fallback', async () => {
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

      // Both CALLBACK frames are ACKed synchronously before callback #1 completes.
      assert.equal(ws.sent.length, 2);
      assert.deepEqual(
        ws.sent.map((raw) => (JSON.parse(raw) as { headers: { messageId: string } }).headers.messageId),
        ['cb-fifo-1', 'cb-fifo-2'],
      );

      await new Promise((resolve) => setTimeout(resolve, 70));
      assert.deepEqual(deliveredOrder, ['fifo-1', 'fifo-2']);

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
});
