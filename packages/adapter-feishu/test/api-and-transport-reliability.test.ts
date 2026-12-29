import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ImStateStore, type GatewayRoStore, type ImInboundMessage } from '../../gateway/src/index.ts';
import {
  extractAllMentionedIssueIds,
  extractExplicitIssueIdFromText,
  FeishuAdapter,
  FeishuApiError,
} from '../src/index.ts';
import { decodeFrame, encodeFrame, type FeishuFrame } from '../src/ws-frame.ts';
import {
  createTmpTracker,
  jsonRes,
  makeWebhookEvent,
  makeWireIssue,
  SAMPLE_PNG,
  testAdapterContext,
  waitFor,
} from './helpers.ts';

const tmp = createTmpTracker();
const realWebSocket = globalThis.WebSocket;
const activeAdapters: FeishuAdapter[] = [];

function wsFrame(data: string, patch: Partial<FeishuFrame> = {}): FeishuFrame {
  return {
    seqId: 1n,
    logId: 100n,
    service: 10001,
    method: 1,
    headers: [['type', 'event'], ['instance_id', 'i5200']],
    payload: Buffer.from(data),
    ...patch,
  };
}

describe('Feishu adapter reliability fixes (F-02, F-04, F-06, F-07, F-08, F-12)', () => {
  afterEach(async () => {
    for (const adapter of activeAdapters.splice(0)) {
      await adapter.stop();
    }
    globalThis.WebSocket = realWebSocket;
    tmp.cleanup();
  });

  it('F-02: marks Feishu JSON rate-limit codes 99991400 and 11232 retryable across send, requestJson, media upload/download, and holds syncCursor', async () => {
    const dir = tmp.mkTmp('leaf-i5200-f02-');
    const imgPath = path.join(dir, 'chart.png');
    const pdfPath = path.join(dir, 'spec.pdf');
    fs.writeFileSync(imgPath, SAMPLE_PNG);
    fs.writeFileSync(pdfPath, '%PDF-1.4\nhello');

    let nextRateCode: number | null = 99991400;
    const adapter = new FeishuAdapter({
      appId: 'cli_i5200_f02',
      appSecret: 'sec_i5200_f02',
      ownerOpenId: 'ou_owner_1',
      defaultChatId: 'oc_dm_f02',
      attachmentsDir: path.join(dir, 'att'),
      uploadRoots: [dir],
      syncPollMs: 60_000,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok_f02', expire: 7200 });
        }
        if (nextRateCode !== null) {
          return jsonRes(
            { code: nextRateCode, msg: 'request trigger frequency limit' },
            400,
            { 'Retry-After': '12' },
          );
        }
        if (url.endsWith('/im/v1/images')) {
          return jsonRes({ code: 0, data: { image_key: 'img_uploaded_ok' } });
        }
        if (url.endsWith('/im/v1/files')) {
          return jsonRes({ code: 0, data: { file_key: 'file_uploaded_ok' } });
        }
        if (url.includes('/reactions')) {
          return jsonRes({ code: 0, data: { reaction_id: 'rx_1' } });
        }
        if (url.includes('/im/v1/messages')) {
          return jsonRes({ code: 0, data: { message_id: 'om_sent_f02' } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    activeAdapters.push(adapter);

    for (const code of [99991400, 11232]) {
      nextRateCode = code;

      // 1. postMessage (sendText / sendCard)
      const textRes = await adapter.sendText('oc_dm_f02', 'ping');
      assert.equal(textRes.ok, false);
      assert.equal(textRes.error?.code, `FEISHU_${code}`);
      assert.equal(textRes.error?.retryable, true);
      assert.equal(textRes.error?.retryAfterMs, 12_000);

      // 2. requestJson (addMessageReaction)
      await assert.rejects(
        () => adapter.addMessageReaction('om_target', 'THUMBSUP'),
        (err: unknown) => {
          assert.ok(err instanceof FeishuApiError);
          assert.equal(err.feishuCode, code);
          assert.equal(err.retryable, true);
          assert.equal(err.retryAfterMs, 12_000);
          return true;
        },
      );

      // 3. postFeishuMultipart (uploadImage & uploadFile via adapter.send)
      const mediaSend = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_dm_f02',
        text: '',
        attachments: [{ name: 'chart.png', localPath: imgPath, kind: 'image' }],
      });
      assert.equal(mediaSend.ok, false);
      assert.equal(mediaSend.error?.retryable, true);
      assert.equal(mediaSend.error?.retryAfterMs, 12_000);

      const fileSend = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_dm_f02',
        text: '',
        attachments: [{ name: 'spec.pdf', localPath: pdfPath, kind: 'file' }],
      });
      assert.equal(fileSend.ok, false);
      assert.equal(fileSend.error?.retryable, true);
    }

    // 4. pollSyncOnce MUST hold syncCursor when sendCard hits HTTP 400 + code 99991400 or 11232
    const issue = makeWireIssue({ id: 'I5200', title: 'Decision card rate-limit guard', assignee_id: 'user' });
    const roStore = {
      getLatestSyncSeq: () => 0,
      getSync: (since: number) =>
        since < 5
          ? {
              actions: [{ seq: 5, entity_type: 'issue', op: 'upsert', entity_id: 'I5200', payload: { issue } }],
              hasMore: false,
            }
          : { actions: [], hasMore: false },
      getIssueById: (id: string) => (id === 'I5200' ? issue : null),
      listIssueOwnerRequests: () => [
        { requestRef: 'Q1', requestNum: 1, inboxSeq: 10, senderId: 'agent1', summary: '确认灰度方案？', createdAt: 1_700_000_000_000 },
      ],
    } as unknown as GatewayRoStore;

    await adapter.start(testAdapterContext);
    adapter.attachSyncWatcher(roStore, { initialSeq: 0 });

    nextRateCode = 11232;
    assert.equal(await adapter.pollSyncOnce(), 0);
    assert.equal(adapter.getSyncCursor(), 0, 'syncCursor must not advance past rate-limited reminder card');

    nextRateCode = null;
    assert.equal(await adapter.pollSyncOnce(), 1);
    assert.equal(adapter.getSyncCursor(), 5, 'reminder card recovers and advances syncCursor once rate limit clears');
  });

  it('F-12: refreshes expired/invalidated tenant_access_token once on 99991661, 99991664, 99991668, and 99991677 across all API paths', async () => {
    const dir = tmp.mkTmp('leaf-i5200-f12-');
    const imgPath = path.join(dir, 'ok.png');
    fs.writeFileSync(imgPath, SAMPLE_PNG);

    for (const invalidCode of [99991661, 99991664, 99991668, 99991677]) {
      let tokenSeq = 0;
      const inbound: ImInboundMessage[] = [];
      const adapter = new FeishuAdapter({
        appId: 'cli_i5200_f12',
        appSecret: 'sec_i5200_f12',
        ownerOpenId: 'ou_owner_1',
        defaultChatId: 'oc_dm_f12',
        inboundMode: 'poll',
        inboundInitialStartTimeSec: 1_700_000_000,
        inboundPollMs: 60_000,
        ackReactionEmoji: '',
        attachmentsDir: path.join(dir, `att-${invalidCode}`),
        uploadRoots: [dir],
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.includes('/tenant_access_token/')) {
            tokenSeq += 1;
            return jsonRes({ code: 0, tenant_access_token: `tok_${tokenSeq}`, expire: 7200 });
          }
          const auth = new Headers(init?.headers).get('Authorization');
          if (auth === 'Bearer tok_1') {
            return jsonRes({ code: invalidCode, msg: 'invalid access token' }, 200);
          }
          if (url.endsWith('/im/v1/images')) {
            return jsonRes({ code: 0, data: { image_key: 'img_after_refresh' } });
          }
          if (url.includes('/reactions')) {
            return jsonRes({ code: 0, data: { reaction_id: 'rx_refreshed' } });
          }
          if (url.includes('/resources/')) {
            return new Response(new Uint8Array(SAMPLE_PNG), {
              status: 200,
              headers: { 'content-type': 'image/png' },
            });
          }
          if ((init?.method ?? 'GET') === 'GET' && url.includes('/im/v1/messages?')) {
            return jsonRes({
              code: 0,
              data: {
                has_more: false,
                items: [
                  {
                    message_id: `om_poll_${invalidCode}`,
                    chat_id: 'oc_dm_f12',
                    chat_type: 'p2p',
                    msg_type: 'text',
                    create_time: '1700000005000',
                    sender: { sender_type: 'user', id: 'ou_owner_1' },
                    body: { content: JSON.stringify({ text: `ok ${invalidCode}` }) },
                  },
                ],
              },
            });
          }
          if (url.includes('/im/v1/messages')) {
            return jsonRes({ code: 0, data: { message_id: `om_sent_${invalidCode}` } });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      });
      activeAdapters.push(adapter);

      // Warm tok_1 then verify postMessage forces refresh to tok_2 on invalidCode
      await adapter.getTenantAccessToken(false);
      assert.equal(tokenSeq, 1);
      const sent = await adapter.sendText('oc_dm_f12', 'hello');
      assert.equal(sent.ok, true, `sendText must refresh token on code ${invalidCode}`);
      assert.equal(tokenSeq, 2);

      // Force stale tok_1 behavior again by resetting via a second scenario on upload, requestJson, download, and poll
      let stalePhase = true;
      const adapter2 = new FeishuAdapter({
        appId: 'cli_i5200_f12_b',
        appSecret: 'sec_i5200_f12_b',
        ownerOpenId: 'ou_owner_1',
        defaultChatId: 'oc_dm_f12',
        inboundMode: 'poll',
        inboundInitialStartTimeSec: 1_700_000_000,
        inboundPollMs: 60_000,
        ackReactionEmoji: '',
        attachmentsDir: path.join(dir, `att-b-${invalidCode}`),
        uploadRoots: [dir],
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes('/tenant_access_token/')) {
            if (!stalePhase) stalePhase = false;
            return jsonRes({ code: 0, tenant_access_token: 'tok_fresh', expire: 7200 });
          }
          if (stalePhase) {
            stalePhase = false;
            return jsonRes({ code: invalidCode, msg: 'token expired' }, 400);
          }
          if (url.endsWith('/im/v1/images')) return jsonRes({ code: 0, data: { image_key: 'img_ok' } });
          if (url.includes('/reactions')) return jsonRes({ code: 0, data: { reaction_id: 'rx_ok' } });
          if (url.includes('/resources/')) {
            return new Response(new Uint8Array(SAMPLE_PNG), {
              status: 200,
              headers: { 'content-type': 'image/png' },
            });
          }
          if (url.includes('/im/v1/messages?')) {
            return jsonRes({
              code: 0,
              data: {
                has_more: false,
                items: [
                  {
                    message_id: `om_p_${invalidCode}`,
                    chat_id: 'oc_dm_f12',
                    chat_type: 'p2p',
                    msg_type: 'text',
                    create_time: '1700000006000',
                    sender: { sender_type: 'user', id: 'ou_owner_1' },
                    body: { content: JSON.stringify({ text: 'polled' }) },
                  },
                ],
              },
            });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      });
      activeAdapters.push(adapter2);

      assert.equal(await adapter2.uploadImage(imgPath), 'img_ok');
      stalePhase = true;
      assert.equal((await adapter2.addMessageReaction('om_1', 'OK')).reactionId, 'rx_ok');
      stalePhase = true;
      const dl = await adapter2.downloadMessageResource('om_1', 'img_k', 'image');
      assert.ok(dl?.localPath && fs.existsSync(dl.localPath));
      stalePhase = true;
      await adapter2.start({
        ...testAdapterContext,
        onInbound: async (m) => {
          inbound.push(m);
          return { inboxSeq: 1, syncSeq: 1 };
        },
      });
      assert.equal(await adapter2.pollInboundOnce(), 1);
      assert.equal(inbound.length, 1);
    }
  });

  it('F-04 & F-06: enriches quoted context + attachments on in-issue quote replies, enforces case-sensitive prose-only I\\d+ scan, and ignores attachment filenames', async () => {
    const dir = tmp.mkTmp('leaf-i5200-f04-f06-');
    // Unit-level F-06 checks
    assert.deepEqual(extractAllMentionedIssueIds('先在 i7 机器上测 arr[i0] 和 i18n'), []);
    assert.deepEqual(
      extractAllMentionedIssueIds('检查 `I4366`、https://host/I4366/log 和 ![compare-I4366.png](/api/attachments/x.png)'),
      [],
    );
    assert.deepEqual(extractAllMentionedIssueIds("```ts\nconst ref = 'I4366';\n```\n参考说明"), []);
    assert.deepEqual(extractAllMentionedIssueIds('同意，顺便把I4366也关掉'), ['I4366']);
    assert.equal(extractExplicitIssueIdFromText('i5100: 先在 i7 上跑 `I4366` https://x.test/I4366'), 'I5100');
    assert.equal(extractExplicitIssueIdFromText('I5100: 同时把 I4366 关掉'), null);

    const inbound: ImInboundMessage[] = [];
    let pollItems: Array<Record<string, unknown>> = [];
    const adapter = new FeishuAdapter({
      appId: 'cli_i5200_f04',
      appSecret: 'sec_i5200_f04',
      verificationToken: 'vtok_test',
      ownerOpenId: 'ou_owner_1',
      defaultChatId: 'oc_dm_f04',
      inboundMode: 'both',
      inboundInitialStartTimeSec: 1_700_000_000,
      inboundPollMs: 60_000,
      ackReactionEmoji: '',
      attachmentsDir: path.join(dir, 'att'),
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok_f04', expire: 7200 });
        }
        if (url.endsWith('/im/v1/messages/om_issue_img_msg')) {
          return jsonRes({
            code: 0,
            data: {
              items: [
                {
                  message_id: 'om_issue_img_msg',
                  msg_type: 'post',
                  sender: { id: 'cli_i5200_f04', sender_type: 'app' },
                  body: {
                    content: JSON.stringify({
                      title: '视觉稿 v2（历史背景 I9999）',
                      content: [
                        [{ tag: 'text', text: '右上角主按钮样式如下：' }],
                        [{ tag: 'img', image_key: 'img_quoted_design' }],
                      ],
                    }),
                  },
                },
              ],
            },
          });
        }
        if (url.includes('/im/v1/messages/om_issue_img_msg/resources/img_quoted_design')) {
          return new Response(new Uint8Array(SAMPLE_PNG), {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        }
        if (url.includes('/resources/file_compare_I4366')) {
          return new Response(Buffer.from('png-diff'), {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
          });
        }
        if (url.includes('/im/v1/messages?')) {
          return jsonRes({ code: 0, data: { items: pollItems, has_more: false } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    activeAdapters.push(adapter);

    const issue5100 = makeWireIssue({ id: 'I5100', assignee_id: 'agent1', status: 'doing' });
    const roStore = {
      getLatestSyncSeq: () => 0,
      getIssueById: (id: string) => (id === 'I5100' ? issue5100 : null),
      getAgent: () => ({ id: 'agent1', kind: 'root', status: 'idle' }),
      getRootActorId: () => 'agent1',
    } as unknown as GatewayRoStore;

    adapter.attachSyncWatcher(roStore);
    adapter.recordMessageIssue('om_issue_img_msg', 'I5100');
    await adapter.start({
      ...testAdapterContext,
      onInbound: async (m) => {
        inbound.push(m);
        return { inboxSeq: inbound.length, syncSeq: inbound.length };
      },
    });

    // 1. Webhook in-issue quote reply with lowercase `i7`, inline code `` `I42` ``, and attachment named `compare-I42.png`
    const whRes = await adapter.handleWebhook(
      {},
      makeWebhookEvent({
        eventId: 'evt_f04_1',
        messageId: 'om_reply_with_file',
        chatId: 'oc_dm_f04',
        parentId: 'om_issue_img_msg',
        messageType: 'post',
        content: {
          content: [
            [{ tag: 'text', text: '在 i7 机器上把右上角按钮改小（忽略 `I4366`）' }],
            [{ tag: 'media', file_key: 'file_compare_I4366', file_name: 'compare-I4366.png' }],
          ],
        },
      }),
    );
    assert.equal(whRes.ok, true);
    assert.equal(inbound.length, 1);
    const msg1 = inbound[0]!;
    assert.equal(msg1.routeHint?.issueId, 'I5100', 'attachment filename compare-I4366.png and lowercase i7 must not hijack quote route');
    assert.equal(msg1.channelMeta?.issueRouteSource, 'quote');
    assert.match(msg1.text, /> \[引用原消息\]/);
    assert.match(msg1.text, /视觉稿 v2（历史背景 I9999）/);
    assert.equal(msg1.attachments?.length, 2, 'both reply attachment and quoted design image must be preserved');

    // 2. Poll path in-issue quote reply ALSO enriches quoted summary + quoted image attachment
    pollItems = [
      {
        message_id: 'om_poll_f04_2',
        chat_id: 'oc_dm_f04',
        chat_type: 'p2p',
        msg_type: 'text',
        create_time: '1700000010000',
        parent_id: 'om_issue_img_msg',
        sender: { sender_type: 'user', id: 'ou_owner_1' },
        body: { content: JSON.stringify({ text: '按这张图直接改' }) },
      },
    ];
    assert.equal(await adapter.pollInboundOnce(), 1);
    const msg2 = inbound[1]!;
    assert.equal(msg2.routeHint?.issueId, 'I5100');
    assert.match(msg2.text, /右上角主按钮样式如下/);
    assert.equal(msg2.attachments?.length, 1);
  });

  it('F-07: WebSocket fast-ACKs slow media & duplicate re-pushes, catches malformed pong JSON, times out blackholed pong promptly, and self-heals after ReconnectCount exhaustion', async () => {
    const dir = tmp.mkTmp('leaf-i5200-f07-');
    const sockets: MockWs[] = [];

    class MockWs {
      readonly url: string;
      readonly sent: FeishuFrame[] = [];
      binaryType?: string;
      closed = false;
      onopen?: () => void;
      onmessage?: (ev: { data: ArrayBuffer }) => void;
      onclose?: () => void;
      onerror?: () => void;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
        queueMicrotask(() => this.onopen?.());
      }
      send(buf: Buffer) {
        this.sent.push(decodeFrame(buf));
      }
      close() {
        this.closed = true;
      }
      push(f: FeishuFrame) {
        this.onmessage?.({ data: Uint8Array.from(encodeFrame(f)).buffer });
      }
    }
    globalThis.WebSocket = MockWs as unknown as typeof WebSocket;

    // Part A: Fast-ACK + in-flight duplicate 200 ACK + malformed pong survival
    const releaseMedia = Promise.withResolvers<void>();
    let mediaStarted = false;
    const inbound: ImInboundMessage[] = [];
    const logs: Array<[string, string, unknown]> = [];
    const adapter1 = new FeishuAdapter({
      appId: 'cli_i5200_ws1',
      appSecret: 'sec_i5200_ws1',
      inboundMode: 'ws',
      ownerOpenId: 'ou_owner_1',
      stateDbPath: path.join(dir, 'ws1.db'),
      attachmentsDir: path.join(dir, 'att1'),
      ackReactionEmoji: '',
      log: (level, ev, data) => logs.push([level, ev, data]),
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/callback/ws/endpoint')) {
          return jsonRes({
            code: 0,
            data: {
              URL: 'wss://ws.invalid/connect?service_id=10001',
              ClientConfig: { PingInterval: 120, ReconnectInterval: 1, ReconnectNonce: 0, ReconnectCount: -1 },
            },
          });
        }
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok_ws1', expire: 7200 });
        }
        if (url.includes('/resources/')) {
          mediaStarted = true;
          await releaseMedia.promise;
          return new Response(new Uint8Array(SAMPLE_PNG), { headers: { 'content-type': 'image/png' } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    activeAdapters.push(adapter1);
    await adapter1.start({
      ...testAdapterContext,
      onInbound: async (m) => {
        inbound.push(m);
        return { inboxSeq: inbound.length, syncSeq: inbound.length };
      },
    });
    await waitFor(() => Boolean(sockets[0]?.sent.length));
    const ws1 = sockets[0]!;

    // Push malformed pong payload -> must not throw or close socket
    ws1.push(wsFrame('{malformed-pong-json', { method: 0, headers: [['type', 'pong']] }));
    await new Promise((r) => setImmediate(r));
    assert.equal(ws1.closed, false);
    assert.ok(logs.some(([, ev]) => ev === 'feishu.ws.invalid_pong_payload'));

    // Push slow image frame -> must ACK { code: 200 } BEFORE releaseMedia resolves
    const slowImgPayload = makeWebhookEvent({
      eventId: 'evt_slow_img',
      messageId: 'om_slow_img',
      chatId: 'oc_ws_dm',
      messageType: 'image',
      content: { image_key: 'img_slow_1' },
    });
    ws1.push(wsFrame(slowImgPayload, { seqId: 10n }));
    await waitFor(() => mediaStarted);
    await waitFor(() => ws1.sent.some((f) => f.method === 1 && f.seqId === 10n));
    const firstAck = ws1.sent.find((f) => f.method === 1 && f.seqId === 10n)!;
    assert.deepEqual(JSON.parse(firstAck.payload.toString()), { code: 200 });
    assert.equal(inbound.length, 0, 'download is still in progress after fast-ACK');

    // Early Feishu duplicate re-push while om_slow_img is still downloading -> MUST ACK 200 (never 500!)
    ws1.push(wsFrame(slowImgPayload, { seqId: 11n }));
    await waitFor(() => ws1.sent.some((f) => f.method === 1 && f.seqId === 11n));
    const dupAck = ws1.sent.find((f) => f.method === 1 && f.seqId === 11n)!;
    assert.deepEqual(JSON.parse(dupAck.payload.toString()), { code: 200 });

    releaseMedia.resolve();
    await waitFor(() => inbound.length === 1);
    assert.equal(inbound[0]!.externalMessageId, 'om_slow_img');
    assert.equal(inbound[0]!.attachments?.length, 1);
    await adapter1.stop();

    // Part B: Blackholed socket (no pong) closes within requestTimeoutMs, and ReconnectCount=1 self-heals after exhaustion!
    sockets.length = 0;
    let endpointCalls = 0;
    const inbound2: ImInboundMessage[] = [];
    const adapter2 = new FeishuAdapter({
      appId: 'cli_i5200_ws2',
      appSecret: 'sec_i5200_ws2',
      inboundMode: 'ws',
      ownerOpenId: 'ou_owner_1',
      stateDbPath: path.join(dir, 'ws2.db'),
      requestTimeoutMs: 60,
      inboundMaxBackoffMs: 60,
      ackReactionEmoji: '',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/callback/ws/endpoint')) {
          endpointCalls += 1;
          // Calls 2 & 3 simulate network outage exhausting ReconnectCount=1; call 4 recovers!
          if (endpointCalls === 2 || endpointCalls === 3) {
            return jsonRes({ code: 500, msg: 'outage' }, 503);
          }
          return jsonRes({
            code: 0,
            data: {
              URL: 'wss://ws.invalid/connect?service_id=10001',
              ClientConfig: { PingInterval: 120, ReconnectInterval: 1, ReconnectNonce: 0, ReconnectCount: 1 },
            },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    activeAdapters.push(adapter2);
    await adapter2.start({
      ...testAdapterContext,
      onInbound: async (m) => {
        inbound2.push(m);
        return { inboxSeq: 1, syncSeq: 1 };
      },
    });

    // Socket 0 receives no pong -> closes promptly via requestTimeoutMs (60ms, not 120s!), then exhausts ReconnectCount=1 on calls 2&3, enters cooldown, and self-heals on call 4 (Socket 1)!
    await waitFor(() => sockets.length >= 2, 3000);
    assert.equal(sockets[0]!.closed, true);
    const recoveredWs = sockets.at(-1)!;
    recoveredWs.push(wsFrame('{}', { method: 0, headers: [['type', 'pong']] }));
    recoveredWs.push(
      wsFrame(
        makeWebhookEvent({
          eventId: 'evt_after_heal',
          messageId: 'om_after_heal',
          chatId: 'oc_ws_dm2',
          content: { text: '断网自愈成功' },
        }),
        { seqId: 20n },
      ),
    );
    await waitFor(() => inbound2.length === 1, 2000);
    assert.equal(inbound2[0]!.text, '断网自愈成功');
  });

  it('F-08: Webhook fails closed when chat_type is missing (never polluting last_conversation_id) and rejects missing message_id or chat_id', async () => {
    const dir = tmp.mkTmp('leaf-i5200-f08-');
    const stateStore = new ImStateStore(path.join(dir, 'im-state.db'), { walCheckpointIntervalMs: 0 });
    const inbound: ImInboundMessage[] = [];
    let resolvedModes: Record<string, string | null> = {
      oc_unknown_chat: null,
      oc_resolved_group: 'group',
      oc_resolved_p2p: 'p2p',
    };

    const adapter = new FeishuAdapter({
      appId: 'cli_i5200_f08',
      appSecret: 'sec_i5200_f08',
      verificationToken: 'vtok_test',
      ownerOpenId: 'ou_owner_1',
      botOpenId: 'ou_bot_f08',
      ackReactionEmoji: '',
      stateStore,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok_f08', expire: 7200 });
        }
        const chatMatch = /\/im\/v1\/chats\/([^/?#]+)/.exec(url);
        if (chatMatch) {
          const cid = decodeURIComponent(chatMatch[1]!);
          const mode = resolvedModes[cid];
          if (!mode) return jsonRes({ code: 404, msg: 'not found' }, 404);
          return jsonRes({ code: 0, data: { chat_mode: mode } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    activeAdapters.push(adapter);
    await adapter.start({
      ...testAdapterContext,
      onInbound: async (m) => {
        inbound.push(m);
        return { inboxSeq: inbound.length, syncSeq: inbound.length };
      },
    });

    // Seed legitimate Owner p2p conversation
    const dmRes = await adapter.handleWebhook(
      {},
      makeWebhookEvent({
        eventId: 'evt_dm_seed',
        messageId: 'om_dm_seed',
        chatId: 'oc_real_owner_dm',
        chatType: 'p2p',
        content: { text: '你好' },
      }),
    );
    assert.equal(dmRes.ok, true);
    assert.equal(adapter.getLastConversationId(), 'oc_real_owner_dm');

    // 1. Webhook missing message_id or chat_id -> rejected with 400 INVALID_EVENT_PAYLOAD (no feishu-${now} bypass)
    const missingMsgIdRes = await adapter.handleWebhook(
      {},
      JSON.stringify({
        schema: '2.0',
        header: { token: 'vtok_test', event_type: 'im.message.receive_v1', create_time: String(Date.now()) },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
          message: { chat_id: 'oc_real_owner_dm', chat_type: 'p2p', content: '{"text":"no id"}' },
        },
      }),
    );
    assert.equal(missingMsgIdRes.ok, false);
    assert.equal(missingMsgIdRes.status, 400);
    assert.equal(missingMsgIdRes.code, 'INVALID_EVENT_PAYLOAD');

    const missingChatIdRes = await adapter.handleWebhook(
      {},
      JSON.stringify({
        schema: '2.0',
        header: { event_id: 'evt_no_chat', token: 'vtok_test', event_type: 'im.message.receive_v1', create_time: String(Date.now()) },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
          message: { message_id: 'om_no_chat', chat_type: 'p2p', content: '{"text":"no chat"}' },
        },
      }),
    );
    assert.equal(missingChatIdRes.ok, false);
    assert.equal(missingChatIdRes.status, 400);
    assert.equal(missingChatIdRes.code, 'INVALID_EVENT_PAYLOAD');

    // 2. Webhook missing chat_type when chat mode cannot be verified as p2p -> fail-closed:
    //    (a) unmentioned message is ignored (`group_not_mentioned`)
    const unmentionedNoType = await adapter.handleWebhook(
      {},
      JSON.stringify({
        schema: '2.0',
        header: { event_id: 'evt_unknown_1', token: 'vtok_test', event_type: 'im.message.receive_v1', create_time: String(Date.now()) },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
          message: {
            message_id: 'om_unknown_1',
            chat_id: 'oc_unknown_chat',
            message_type: 'text',
            content: JSON.stringify({ text: '群里普通发言但网关没收到 chat_type' }),
          },
        },
      }),
    );
    assert.equal(unmentionedNoType.ok, true);
    assert.equal(unmentionedNoType.body.ignored, true);
    assert.equal(unmentionedNoType.body.reason, 'group_not_mentioned');
    assert.equal(inbound.length, 1, 'unmentioned unknown-chatType webhook must not enter inbox');
    assert.equal(adapter.getLastConversationId(), 'oc_real_owner_dm');

    //    (b) @bot-mentioned message in unknown chat_type is accepted as non-p2p WITHOUT overwriting lastConversationId!
    const mentionedNoType = await adapter.handleWebhook(
      {},
      JSON.stringify({
        schema: '2.0',
        header: { event_id: 'evt_unknown_2', token: 'vtok_test', event_type: 'im.message.receive_v1', create_time: String(Date.now()) },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
          message: {
            message_id: 'om_unknown_2',
            chat_id: 'oc_unknown_chat',
            message_type: 'text',
            mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_f08' }, name: 'Leaf' }],
            content: JSON.stringify({ text: '@_user_1 查下状态' }),
          },
        },
      }),
    );
    assert.equal(mentionedNoType.ok, true);
    assert.equal(inbound.length, 2);
    assert.equal(inbound[1]!.channelMeta?.chatType, 'unknown');
    assert.equal(
      adapter.getLastConversationId(),
      'oc_real_owner_dm',
      'unconfirmed chat_type must never pollute lastConversationId',
    );
    assert.equal(
      stateStore.getPluginKv('feishu', 'last_p2p_conversation_id'),
      'oc_real_owner_dm',
    );

    // 3. Missing chat_type resolved via getChatMode as 'group' persists into known_group_chat_ids;
    //    resolved as 'p2p' updates lastConversationId cleanly.
    await adapter.handleWebhook(
      {},
      JSON.stringify({
        schema: '2.0',
        header: { event_id: 'evt_res_grp', token: 'vtok_test', event_type: 'im.message.receive_v1', create_time: String(Date.now()) },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
          message: {
            message_id: 'om_res_grp',
            chat_id: 'oc_resolved_group',
            message_type: 'text',
            content: JSON.stringify({ text: '不@机器人' }),
          },
        },
      }),
    );
    assert.deepEqual(stateStore.getPluginKv('feishu', 'known_group_chat_ids'), ['oc_resolved_group']);
    assert.equal(adapter.getLastConversationId(), 'oc_real_owner_dm');

    await adapter.handleWebhook(
      {},
      JSON.stringify({
        schema: '2.0',
        header: { event_id: 'evt_res_p2p', token: 'vtok_test', event_type: 'im.message.receive_v1', create_time: String(Date.now()) },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
          message: {
            message_id: 'om_res_p2p',
            chat_id: 'oc_resolved_p2p',
            message_type: 'text',
            content: JSON.stringify({ text: '确认私聊' }),
          },
        },
      }),
    );
    assert.equal(inbound.length, 3);
    assert.equal(adapter.getLastConversationId(), 'oc_resolved_p2p');

    await adapter.stop();
    stateStore.close();
  });
});
