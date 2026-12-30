import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { DingTalkAdapter, DINGTALK_TOPIC_ROBOT, type DingTalkWebSocketLike } from '../../adapter-dingtalk/src/index.ts';
import { FeishuAdapter } from '../../adapter-feishu/src/index.ts';
import type { ImDeliveryReceipt, ImOutboundMessage } from '../src/adapters/interface.ts';
import { OutboundDispatcher, type OutboundChannelAdapter } from '../src/outbound-dispatcher.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

class StubDingTalkWebSocket implements DingTalkWebSocketLike {
  readyState = 0;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<(event: any) => void>>();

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
    this.readyState = 3;
    this.emit('close', { code: 1000 });
  }
}

const tmpDirs: string[] = [];
function trackTmp(prefix: string): string {
  const dir = makeTmpDir(prefix);
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Multi-IM routing, deliverable formatting, and DingTalk needs-reply E2E', () => {
  it('routes unaddressed replies back to originating channel when Feishu + DingTalk coexist, formats DingTalk deliverables, and delivers issue.request to DingTalk', async () => {
    const dir = trackTmp('leaf-multi-im-e2e-');
    const workRoot = path.join(dir, 'workspace');
    const delivDir = path.join(workRoot, 'deliverables', 'I1');
    fs.mkdirSync(delivDir, { recursive: true });
    fs.writeFileSync(path.join(delivDir, 'report.html'), '<html><body>Report</body></html>', 'utf8');

    const feishuSent: Array<{ receiveId: string; msgType: string; content: string }> = [];
    const dingtalkSent: Array<{ endpoint: string; msgKey: string; msgParam: Record<string, unknown> }> = [];
    const dtSockets: StubDingTalkWebSocket[] = [];

    const feishuFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : {};
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 'fs-tok-1', expire: 7200 }), { status: 200 });
      }
      if (url.includes('/im/v1/messages')) {
        feishuSent.push({
          receiveId: String(body.receive_id ?? ''),
          msgType: String(body.msg_type ?? ''),
          content: String(body.content ?? ''),
        });
        return new Response(JSON.stringify({ code: 0, data: { message_id: `om_fs_${feishuSent.length}` } }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    };

    const dingtalkFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : {};
      if (url.endsWith('/v1.0/gateway/connections/open')) {
        return new Response(
          JSON.stringify({ endpoint: 'wss://wss-open-connection.dingtalk.com/connect', ticket: 't-multi' }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1.0/oauth2/accessToken')) {
        return new Response(JSON.stringify({ accessToken: 'dt-tok-1', expireIn: 7200 }), { status: 200 });
      }
      if (url.endsWith('/v1.0/robot/oToMessages/batchSend') || url.endsWith('/v1.0/robot/groupMessages/send')) {
        dingtalkSent.push({
          endpoint: new URL(url).pathname,
          msgKey: String(body.msgKey ?? ''),
          msgParam: JSON.parse(String(body.msgParam ?? '{}')) as Record<string, unknown>,
        });
        return new Response(JSON.stringify({ processQueryKey: `pqk_dt_${dingtalkSent.length}` }), { status: 200 });
      }
      return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200 });
    };

    const feishuAdapter = new FeishuAdapter({
      appId: 'cli_multi_01',
      appSecret: ['fs', 'multi', 'secret'].join('-'),
      inboundMode: 'webhook',
      verificationToken: 'vtok_multi',
      ownerOpenId: 'ou_owner_multi',
      defaultChatId: 'oc_fs_dm',
      consoleBaseUrl: 'https://console.example.test',
      uploadRoots: [workRoot],
      fetchImpl: feishuFetch,
    });

    const dingtalkAdapter = new DingTalkAdapter({
      clientId: 'ding_multi_01',
      clientSecret: ['dt', 'multi', 'secret'].join('-'),
      ownerStaffId: 'staff_owner_multi',
      defaultConversationId: 'staff:staff_owner_multi',
      dataDir: dir,
      fetchImpl: dingtalkFetch,
      webSocketFactory: () => {
        const ws = new StubDingTalkWebSocket();
        dtSockets.push(ws);
        setTimeout(() => ws.open(), 2);
        return ws;
      },
    });

    const stack = await startGatewayStack({
      dir,
      seed: (db) => {
        const now = Date.now();
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, updated_at)
             VALUES ('root', 'root', 'Master', 'idle', ?)`,
          )
          .run(now);
        db.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, created_at, updated_at)
             VALUES ('I1', 1, 'Multi-IM test issue', 'Track multi-channel routing', 'doing', 2, 'root', 'root', ?, ?)`,
          )
          .run(now, now);
      },
      gatewayOptions: {
        requireAuth: false,
        consoleBaseUrl: 'https://console.example.test',
        workFileRoots: [workRoot],
        outbound: { pollMs: 60_000 },
        plugins: [
          {
            manifest: { id: 'feishu', version: '1.0.0', name: 'Feishu' },
            setup(ctx) {
              ctx.registerChannel(feishuAdapter);
            },
          },
          {
            manifest: { id: 'dingtalk', version: '1.0.0', name: 'DingTalk' },
            setup(ctx) {
              ctx.registerChannel(dingtalkAdapter);
            },
          },
        ],
      },
    });

    try {
      // Confirm Feishu is registered FIRST and DingTalk SECOND.
      assert.deepEqual(
        stack.gateway.outbound.listAdapters().map((a) => a.channel),
        ['feishu', 'dingtalk'],
      );
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(dtSockets.length, 1);

      // 1. User sends a message on DingTalk (the second-registered channel).
      dtSockets[0]!.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-multi-dt-1' },
        data: JSON.stringify({
          msgId: 'msg-multi-dt-1',
          msgtype: 'text',
          conversationType: '1',
          conversationId: 'cid-dt-dm',
          senderStaffId: 'staff_owner_multi',
          senderNick: 'Owner',
          text: { content: 'Ping from DingTalk' },
        }),
      });
      await new Promise((r) => setTimeout(r, 60));

      // Agent replies via standard `ctx post --to user` (NO explicit payload.channel!) with a deliverable embed.
      await stack.gateway.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'root',
        kind: 'message',
        refId: null,
        readUrgency: 'now',
        payload: {
          text: 'Reply to your DingTalk message: ![[deliverables/I1/report.html|上线报告]]',
        },
      });

      assert.equal(await stack.gateway.outbound.pollOnce(), 1);
      assert.equal(feishuSent.length, 0, 'DingTalk reply must NOT leak into first-registered Feishu channel');
      assert.equal(dingtalkSent.length, 1);
      const dtBodyText = String(dingtalkSent[0]!.msgParam.text ?? dingtalkSent[0]!.msgParam.content ?? '');
      assert.match(dtBodyText, /Reply to your DingTalk message/);
      assert.equal(dtBodyText.includes('![[deliverables/'), false, 'DingTalk must not leak raw deliverable wiki syntax');
      assert.match(
        dtBodyText,
        /\[上线报告\]\(https:\/\/console\.example\.test\/api\/deliverables\/deliverables%2FI1%2Freport\.html\/1\/page\?standalone=1&issueId=I1\)/,
      );

      // 2. User sends an issue-scoped message on DingTalk ([[I1]]), then sends a main-chat message on Feishu.
      dtSockets[0]!.deliver({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: 'cb-multi-dt-issue' },
        data: JSON.stringify({
          msgId: 'msg-multi-dt-issue',
          msgtype: 'text',
          conversationType: '1',
          conversationId: 'cid-dt-dm',
          senderStaffId: 'staff_owner_multi',
          senderNick: 'Owner',
          text: { content: '[[I1]] check rollout status' },
        }),
      });
      await new Promise((r) => setTimeout(r, 60));

      // Feishu inbound main chat message via ImAdapterRegistry.dispatchInbound.
      await stack.gateway.adapters.dispatchInbound({
        channel: 'feishu',
        externalMessageId: 'om_fs_in_1',
        conversationId: 'oc_fs_dm',
        senderId: 'ou_owner_multi',
        senderName: 'Owner',
        text: 'Hello from Feishu',
        receivedAt: Date.now(),
      });

      // Agent posts a main-chat reply (no channel, refId=null) -> must go to Feishu (latest main chat)!
      await stack.gateway.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'root',
        kind: 'message',
        refId: null,
        readUrgency: 'now',
        payload: { text: 'Reply to your Feishu message' },
      });
      // Agent posts an I1 issue.request (--needs-reply) with NO explicit channel -> must route to DingTalk (origin of I1)!
      const now = Date.now();
      const reqSeq = Number(
        stack.db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
             VALUES ('user', 'root', 'issue.request', 'I1', ?, 'now', ?, ?)`,
          )
          .run(
            JSON.stringify({
              issueId: 'I1',
              requestRef: 'Q1',
              signal: 'needs_decision',
              needsReply: true,
              text: '是否确认灰度切流 10%？',
            }),
            now,
            now,
          ).lastInsertRowid,
      );

      assert.equal(await stack.gateway.outbound.pollOnce(), 2);
      assert.equal(feishuSent.length, 1);
      assert.match(feishuSent[0]!.content, /Reply to your Feishu message/);

      assert.equal(dingtalkSent.length, 2);
      const dtReqText = String(dingtalkSent[1]!.msgParam.text ?? dingtalkSent[1]!.msgParam.content ?? '');
      assert.match(dtReqText, /待回复/);
      assert.match(dtReqText, /I1/);
      assert.match(dtReqText, /Q1/);
      assert.match(dtReqText, /是否确认灰度切流 10%/);

      // Verify the DingTalk issue.request inbox row was drained (not stuck permanently in pending!).
      const reqRow = stack.db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(reqSeq) as {
        drained_at: number | null;
      };
      assert.ok(reqRow.drained_at !== null, 'DingTalk issue.request row must be drained after delivery');

      // 3. An issue.request explicitly targeted at Feishu must still be deferred to Feishu sync watcher (no plain-text duplicate).
      const fsReqSeq = Number(
        stack.db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
             VALUES ('user', 'root', 'issue.request', 'I1', ?, 'now', ?, ?)`,
          )
          .run(
            JSON.stringify({
              channel: 'feishu',
              issueId: 'I1',
              requestRef: 'Q2',
              signal: 'needs_decision',
              needsReply: true,
              text: '飞书端卡片审批',
            }),
            now + 10,
            now + 10,
          ).lastInsertRowid,
      );
      assert.equal(await stack.gateway.outbound.pollOnce(), 0);
      assert.equal(feishuSent.length, 1, 'Feishu issue.request must remain handled by Feishu sync watcher');
      const fsReqRow = stack.db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(fsReqSeq) as {
        drained_at: number | null;
      };
      assert.equal(fsReqRow.drained_at, null);
    } finally {
      await stack.cleanup();
    }
  });

  it('recovers default Feishu & DingTalk conversation IDs after restart and reports true channel author.kind in GET /api/feed for 4-segment and legacy 3-segment IM rows', async () => {
    const dir = trackTmp('leaf-im-4seg-e2e-');
    const stack = await startGatewayStack({ dir });
    try {
      // 1. Seed a legacy 3-segment Feishu inbound row, then deliver real 4-segment Feishu & DingTalk rows via GatewayServer.
      const legacyTs = Date.now() - 5_000;
      stack.db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
           VALUES ('root', 'im:feishu:ou_legacy_owner', 'user_message', NULL, ?, 'now', ?, ?)`,
        )
        .run(
          JSON.stringify({ text: 'Legacy 3-segment Feishu msg', conversationId: 'oc_legacy_feishu_dm' }),
          legacyTs,
          legacyTs,
        );

      await stack.gateway.adapters.dispatchInbound({
        channel: 'feishu',
        externalMessageId: 'om_4seg_feishu_1',
        conversationId: 'oc_4seg_feishu_dm',
        senderId: 'ou_owner_feishu',
        senderName: 'Owner',
        text: 'Scoped 4-segment Feishu msg',
        receivedAt: Date.now(),
      });
      await stack.gateway.adapters.dispatchInbound({
        channel: 'dingtalk',
        externalMessageId: 'dt_4seg_dingtalk_1',
        conversationId: 'cid_4seg_dingtalk_dm',
        senderId: 'staff_owner_1',
        senderName: 'Owner',
        text: 'Scoped 4-segment DingTalk msg',
        receivedAt: Date.now(),
      });

      // Confirm GatewayServer persisted real 4-segment sender_id rows (`im:local:<channel>:<user>`).
      const persistedSenders = stack.db.raw
        .prepare(`SELECT sender_id FROM inbox ORDER BY seq ASC`)
        .all() as Array<{ sender_id: string }>;
      assert.deepEqual(
        persistedSenders.map((r) => r.sender_id),
        [
          'im:feishu:ou_legacy_owner',
          'im:local:feishu:ou_owner_feishu',
          'im:local:dingtalk:staff_owner_1',
        ],
      );

      // 2. Verify GET /api/feed attributes accurate channel author.kind ('feishu' / 'dingtalk'), never 'local'.
      const feedRes = await fetch(`${stack.baseUrl}/api/feed?limit=20`);
      assert.equal(feedRes.status, 200);
      const feedBody = (await feedRes.json()) as {
        feed: Array<{ text: string; author?: { kind: string; human: boolean } }>;
      };
      const feedByText = new Map(feedBody.feed.map((item) => [item.text, item]));
      assert.deepEqual(feedByText.get('Legacy 3-segment Feishu msg')?.author, { kind: 'feishu', human: true });
      assert.deepEqual(feedByText.get('Scoped 4-segment Feishu msg')?.author, { kind: 'feishu', human: true });
      assert.deepEqual(feedByText.get('Scoped 4-segment DingTalk msg')?.author, { kind: 'dingtalk', human: true });

      // 3. Verify store lookup recovers both channels from 4-segment rows (and legacy fallback when newer 4-seg absent).
      assert.equal(stack.gateway.store.getLatestInboundConversation('feishu'), 'oc_4seg_feishu_dm');
      assert.equal(stack.gateway.store.getLatestInboundConversation('dingtalk'), 'cid_4seg_dingtalk_dm');

      // 4. Simulate Gateway restart: brand-new OutboundDispatcher + fresh stateless adapters (no in-memory lastConversationId, no defaultChatId).
      const delivered: Array<{ channel: string; conversationId: string; text: string }> = [];
      const makeStatelessAdapter = (channel: string): OutboundChannelAdapter => ({
        channel,
        getLastConversationId: () => null,
        getDefaultConversationId: () => null,
        send: async (message: ImOutboundMessage): Promise<ImDeliveryReceipt> => {
          delivered.push({ channel, conversationId: message.conversationId, text: message.text });
          return { ok: true, channel, externalMessageId: `ext_${delivered.length}`, deliveredAt: Date.now() };
        },
      });

      const restartedDispatcher = new OutboundDispatcher({
        store: stack.gateway.store,
        bridge: stack.gateway.bridge,
        pollIntervalMs: 60_000,
      });
      restartedDispatcher.registerAdapter(makeStatelessAdapter('feishu'));
      restartedDispatcher.registerAdapter(makeStatelessAdapter('dingtalk'));

      await stack.gateway.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'root',
        kind: 'message',
        refId: null,
        readUrgency: 'now',
        payload: { channel: 'feishu', text: 'Post-restart Feishu outbound' },
      });
      await stack.gateway.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'root',
        kind: 'message',
        refId: null,
        readUrgency: 'now',
        payload: { channel: 'dingtalk', text: 'Post-restart DingTalk outbound' },
      });

      const sentCount = await restartedDispatcher.pollOnce();
      assert.equal(sentCount, 2, 'restarted OutboundDispatcher must recover default conversations for both channels');
      assert.deepEqual(delivered, [
        { channel: 'feishu', conversationId: 'oc_4seg_feishu_dm', text: 'Post-restart Feishu outbound' },
        { channel: 'dingtalk', conversationId: 'cid_4seg_dingtalk_dm', text: 'Post-restart DingTalk outbound' },
      ]);
    } finally {
      await stack.cleanup();
    }
  });
});
