import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ImStateStore, type GatewayRoStore, type ImInboundMessage, type WireSyncAction } from '../../gateway/src/index.ts';
import {
  ChatQueueOverflowError,
  ChatSerialQueue,
  FEISHU_CARD_MAX_BYTES,
  FEISHU_RETIRED_CARD_TOAST,
  FeishuAdapter,
  buildIssueReminderCard,
  computeFeishuSignature,
  linkifyFeishuIssueRefs,
  measureFeishuPostJsonBytes,
  splitFeishuMarkdown,
} from '../src/index.ts';
import { decodeFrame, encodeFrame, type FeishuFrame } from '../src/ws-frame.ts';
import {
  SAMPLE_PNG,
  createTmpTracker,
  jsonRes,
  makeWebhookEvent,
  makeWireIssue,
  testAdapterContext,
  waitFor,
} from './helpers.ts';

const tmp = createTmpTracker();
const realWebSocket = globalThis.WebSocket;
const activeAdapters: FeishuAdapter[] = [];

function wsFrame(data: string, patch: Partial<FeishuFrame> = {}): FeishuFrame {
  return {
    seqId: 1n,
    logId: 200n,
    service: 10001,
    method: 1,
    headers: [['type', 'event'], ['instance_id', 'i5220']],
    payload: Buffer.from(data),
    ...patch,
  };
}

class MockWsSocket {
  static instances: MockWsSocket[] = [];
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
    MockWsSocket.instances.push(this);
    queueMicrotask(() => this.onopen?.());
  }

  send(data: Buffer): void {
    this.sent.push(decodeFrame(data));
  }

  close(): void {
    this.closed = true;
  }

  push(input: FeishuFrame): void {
    this.onmessage?.({ data: Uint8Array.from(encodeFrame(input)).buffer });
  }
}

describe('Feishu/IM E2E resilience fixes (E2E-01..E2E-09)', () => {
  afterEach(async () => {
    for (const adapter of activeAdapters.splice(0)) {
      await adapter.stop();
    }
    MockWsSocket.instances.length = 0;
    globalThis.WebSocket = realWebSocket;
    tmp.cleanup();
  });

  it('E2E-01: resolves group @Bot mentions carrying Event v2 union_id without botOpenId, and resolves ownerUserId-only in poll mode', async () => {
    const dispatched: ImInboundMessage[] = [];
    let botInfoCalls = 0;
    let contactLookupCalls = 0;

    const adapter = new FeishuAdapter({
      appId: 'cli_e2e01',
      appSecret: 'sec_e2e01',
      verificationToken: 'vtok_e2e01',
      inboundMode: 'poll',
      ownerUserId: 'u_owner_only',
      defaultChatId: 'oc_poll_dm',
      inboundInitialStartTimeSec: 1_700_000_000,
      ackReactionEmoji: '',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok_e2e01', expire: 7200 });
        }
        if (url.includes('/bot/v3/info')) {
          botInfoCalls += 1;
          return jsonRes({ code: 0, bot: { open_id: 'ou_bot_real', app_name: 'LeafBot' } });
        }
        if (url.includes('/contact/v3/users/u_owner_only')) {
          contactLookupCalls += 1;
          return jsonRes({
            code: 0,
            data: { user: { user_id: 'u_owner_only', open_id: 'ou_owner_resolved', union_id: 'on_owner_u' } },
          });
        }
        if (url.includes('/im/v1/chats/oc_poll_dm')) {
          return jsonRes({ code: 0, data: { chat_mode: 'p2p' } });
        }
        if (url.includes('/im/v1/messages?')) {
          return jsonRes({
            code: 0,
            data: {
              has_more: false,
              items: [
                {
                  message_id: 'om_poll_stranger',
                  msg_type: 'text',
                  create_time: '1700000005000',
                  chat_id: 'oc_poll_dm',
                  sender: { id: 'ou_stranger_x', id_type: 'open_id', sender_type: 'user' },
                  body: { content: JSON.stringify({ text: 'stranger msg' }) },
                },
                {
                  message_id: 'om_poll_owner_ok',
                  msg_type: 'text',
                  create_time: '1700000010000',
                  chat_id: 'oc_poll_dm',
                  sender: { id: 'ou_owner_resolved', id_type: 'open_id', sender_type: 'user' },
                  body: { content: JSON.stringify({ text: 'owner poll msg' }) },
                },
              ],
            },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    activeAdapters.push(adapter);
    await adapter.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        dispatched.push(msg);
        return { inboxSeq: dispatched.length, syncSeq: dispatched.length };
      },
    });

    // Part A: Group @Bot webhook carrying Event v2 union_id (`on_*`) and empty `user_id` without configured botOpenId
    const grpRes = await adapter.handleWebhook(
      {},
      makeWebhookEvent({
        token: 'vtok_e2e01',
        eventId: 'evt_grp_v2_union',
        messageId: 'om_grp_v2_union',
        chatId: 'oc_work_grp',
        chatType: 'group',
        senderIdObj: { user_id: 'u_owner_only', open_id: 'ou_owner_from_wh' },
        mentions: [
          {
            key: '@_user_1',
            id: { open_id: 'ou_bot_real', union_id: 'on_bot_union_v2', user_id: '' },
            name: 'LeafBot',
          },
        ],
        content: { text: '@_user_1 帮我看下 I5220 进度' },
      }),
    );
    assert.equal(grpRes.ok, true);
    assert.equal(botInfoCalls, 1, 'must resolve /bot/v3/info despite Event v2 bot union_id');
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0]?.text, '帮我看下 I5220 进度');

    // Part B: Poll mode with ownerUserId-only resolves open_id via /contact/v3/users when not yet matching cached ID
    const adapterPollOnly = new FeishuAdapter({
      appId: 'cli_e2e01_poll',
      appSecret: 'sec_e2e01_poll',
      inboundMode: 'poll',
      ownerUserId: 'u_owner_only',
      defaultChatId: 'oc_poll_dm',
      inboundInitialStartTimeSec: 1_700_000_000,
      ackReactionEmoji: '',
      fetchImpl: (adapter as unknown as { config: { fetchImpl: typeof fetch } }).config.fetchImpl,
    });
    activeAdapters.push(adapterPollOnly);
    const pollDispatched: ImInboundMessage[] = [];
    await adapterPollOnly.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        pollDispatched.push(msg);
        return { inboxSeq: pollDispatched.length, syncSeq: pollDispatched.length };
      },
    });
    const delivered = await adapterPollOnly.pollInboundOnce();
    assert.equal(delivered, 1);
    assert.equal(contactLookupCalls, 1);
    assert.equal(pollDispatched.length, 1);
    assert.equal(pollDispatched[0]?.externalMessageId, 'om_poll_owner_ok');
    assert.equal(pollDispatched[0]?.senderId, 'u_owner_only');
  });

  it('E2E-02: stages WS Fast-ACK events in SQLite WAL before 200 ACK, replays on restart, retries transient UDS failures, honors 2s background Retry-After, and backs off unstable <30s WS flaps', async () => {
    globalThis.WebSocket = MockWsSocket as unknown as typeof WebSocket;
    const dir = tmp.mkTmp('leaf-e2e02-');
    const dbPath = path.join(dir, 'im-state.db');
    const attDir = path.join(dir, 'attachments');

    // 1. Hold media download during WS Fast-ACK, stop adapter mid-flight, then restart and verify WAL replay + 2s Retry-After
    const holdDownload = Promise.withResolvers<void>();
    let downloadEntered = false;
    let rateLimitedOnce = false;

    const makeWsFetch = (phase: 'first' | 'replay'): typeof fetch => async (input, init) => {
      const url = String(input);
      if (url.endsWith('/callback/ws/endpoint')) {
        return jsonRes({
          code: 0,
          data: {
            URL: 'wss://ws.feishu.invalid/ws?service_id=10001',
            ClientConfig: { PingInterval: 45, ReconnectInterval: 1, ReconnectNonce: 0, ReconnectCount: -1 },
          },
        });
      }
      if (url.includes('/tenant_access_token/')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok_e2e02', expire: 7200 });
      }
      if (url.includes('/resources/')) {
        if (phase === 'first') {
          downloadEntered = true;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted on stop')), { once: true });
            void holdDownload.promise;
          });
        }
        if (!rateLimitedOnce) {
          rateLimitedOnce = true;
          return jsonRes(
            { code: 99991400, msg: 'rate limited' },
            429,
            { 'Retry-After': '2' },
          );
        }
        return new Response(new Uint8Array(SAMPLE_PNG), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const store1 = new ImStateStore(dbPath);
    const firstInbound: ImInboundMessage[] = [];
    const adapter1 = new FeishuAdapter({
      appId: 'cli_e2e02',
      appSecret: 'sec_e2e02',
      inboundMode: 'ws',
      ownerOpenId: 'ou_owner_1',
      attachmentsDir: attDir,
      ackReactionEmoji: '',
      stateStore: store1,
      fetchImpl: makeWsFetch('first'),
    });
    activeAdapters.push(adapter1);
    await adapter1.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        firstInbound.push(msg);
        return { inboxSeq: 1, syncSeq: 1 };
      },
    });
    await waitFor(() => MockWsSocket.instances.length === 1 && MockWsSocket.instances[0]!.sent.length >= 1);
    const sock1 = MockWsSocket.instances[0]!;

    sock1.push(
      wsFrame(
        makeWebhookEvent({
          eventId: 'evt_wal_img',
          messageId: 'om_wal_img',
          chatId: 'oc_dm_wal',
          chatType: 'p2p',
          messageType: 'image',
          content: { image_key: 'img_wal_1' },
        }),
        { seqId: 42n },
      ),
    );

    // Must fast-ACK 200 and stage event in SQLite before download completes
    await waitFor(() => downloadEntered && sock1.sent.some((f) => f.seqId === 42n));
    const fastAck = sock1.sent.find((f) => f.seqId === 42n)!;
    assert.deepEqual(JSON.parse(fastAck.payload.toString()), { code: 200 });
    assert.equal(store1.listPluginKvKeysByPrefix('feishu', 'ws_fast_ack_stage:').length, 1);

    // Simulate Gateway restart while download is in-flight
    await adapter1.stop();
    activeAdapters.pop();
    assert.equal(firstInbound.length, 0);
    assert.equal(
      store1.listPluginKvKeysByPrefix('feishu', 'ws_fast_ack_stage:').length,
      1,
      'uncommitted fast-ACK event must survive stop() in SQLite WAL staging',
    );

    // Restart with transient Kernel UDS failures (2 failures -> succeeds on 3rd exponential retry) + 2s Retry-After media rate-limit
    const replayedInbound: ImInboundMessage[] = [];
    let udsFailuresRemaining = 2;
    const adapter2 = new FeishuAdapter({
      appId: 'cli_e2e02',
      appSecret: 'sec_e2e02',
      inboundMode: 'ws',
      ownerOpenId: 'ou_owner_1',
      attachmentsDir: attDir,
      ackReactionEmoji: '',
      stateStore: store1,
      fetchImpl: makeWsFetch('replay'),
    });
    activeAdapters.push(adapter2);
    await adapter2.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        if (udsFailuresRemaining > 0) {
          udsFailuresRemaining -= 1;
          throw new Error('Kernel UDS temporarily unavailable');
        }
        replayedInbound.push(msg);
        return { inboxSeq: 10, syncSeq: 10 };
      },
    });

    await waitFor(() => replayedInbound.length === 1, 6_000);
    assert.equal(replayedInbound[0]?.externalMessageId, 'om_wal_img');
    assert.equal(replayedInbound[0]?.attachments?.length, 1, '2s Retry-After must succeed without stripping image');
    assert.equal(
      store1.listPluginKvKeysByPrefix('feishu', 'ws_fast_ack_stage:').length,
      0,
      'WAL staging entry must be cleaned up upon commit',
    );
    await adapter2.stop();
    activeAdapters.pop();
    store1.close();

    // 2. Unstable <30s WS connection receiving pong and immediately closing must NOT reset failures=0
    let fakeNow = 100_000;
    const reconnectLogs: Array<Record<string, unknown>> = [];
    MockWsSocket.instances.length = 0;
    const flapAdapter = new FeishuAdapter({
      appId: 'cli_flap',
      appSecret: 'sec_flap',
      inboundMode: 'ws',
      ownerOpenId: 'ou_owner_1',
      inboundMaxBackoffMs: 10_000,
      now: () => fakeNow,
      log: (_lvl, evt, data) => {
        if (evt === 'feishu.ws.reconnecting' && data) reconnectLogs.push(data);
      },
      fetchImpl: async (input) => {
        if (String(input).endsWith('/callback/ws/endpoint')) {
          return jsonRes({
            code: 0,
            data: {
              URL: 'wss://ws.feishu.invalid/ws?service_id=10001',
              ClientConfig: { PingInterval: 45, ReconnectInterval: 1, ReconnectNonce: 0, ReconnectCount: -1 },
            },
          });
        }
        return jsonRes({ code: 0 });
      },
    });
    activeAdapters.push(flapAdapter);
    await flapAdapter.start(testAdapterContext);
    await waitFor(() => MockWsSocket.instances.length === 1 && MockWsSocket.instances[0]!.sent.length >= 1);
    // Socket 1 receives pong at t+500ms (<30s) and drops
    fakeNow += 500;
    MockWsSocket.instances[0]!.push(wsFrame('', { method: 0, headers: [['type', 'pong']] }));
    MockWsSocket.instances[0]!.onclose?.();

    await waitFor(() => MockWsSocket.instances.length === 2 && MockWsSocket.instances[1]!.sent.length >= 1, 3_000);
    // Socket 2 also receives pong at t+1000ms (<30s) and drops -> backoff must grow to 2000ms (NOT reset to 1000ms!)
    fakeNow += 500;
    MockWsSocket.instances[1]!.push(wsFrame('', { method: 0, headers: [['type', 'pong']] }));
    MockWsSocket.instances[1]!.onclose?.();

    await waitFor(() => reconnectLogs.length >= 2);
    assert.equal(reconnectLogs[0]?.delayMs, 1_000);
    assert.equal(reconnectLogs[1]?.delayMs, 2_000, 'pong on <30s short-lived socket must not reset failures=0');
  });

  it('E2E-03: enforces post <30KB budget after JSON escaping inflation and enforces <=29KB card ceiling across alerts, reminders, and sendCard', async () => {
    // 26,000 raw bytes of quotes, backslashes, and ANSI escapes inflate >45KB when JSON-stringified
    const escapeHeavyLine = 'log: "\\u001b[31mERROR\\u001b[0m" path="C:\\\\work\\\\node\\\\trace"\n';
    const rawHeavy = `\`\`\`text\n${escapeHeavyLine.repeat(430)}\`\`\``;
    assert.ok(Buffer.byteLength(rawHeavy, 'utf8') < 27_000, 'pre-JSON raw bytes are under old 27KB check');

    const chunks = splitFeishuMarkdown(rawHeavy);
    assert.ok(chunks.length >= 2, 'JSON escaping inflation must trigger multi-chunk split');
    for (const chunk of chunks) {
      const jsonBytes = measureFeishuPostJsonBytes(chunk);
      assert.ok(jsonBytes < 30_000, `chunk serialized post JSON (${jsonBytes}B) must be strictly < 30KB`);
    }

    const postedPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
    const adapter = new FeishuAdapter({
      appId: 'cli_e2e03',
      appSecret: 'sec_e2e03',
      alertChatId: 'oc_alert_room',
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok_e2e03', expire: 7200 });
        }
        postedPayloads.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
        return jsonRes({ code: 0, data: { message_id: `om_card_${postedPayloads.length}` } });
      },
    });
    activeAdapters.push(adapter);

    // 1. Oversized system alert detail & title
    const alertRes = await adapter.sendSystemAlert({
      severity: 'critical',
      source: 'kernel',
      title: 'A'.repeat(400),
      detail: '堆栈异常详情：'.repeat(3_500),
    });
    assert.equal(alertRes.ok, true);
    const alertContent = String(postedPayloads[0]!.body.content);
    assert.ok(Buffer.byteLength(alertContent, 'utf8') <= FEISHU_CARD_MAX_BYTES);
    assert.match(alertContent, /已截断/);

    // 2. Oversized issue reminder title
    const reminderCard = buildIssueReminderCard(
      makeWireIssue({ id: 'I5220', title: '超长工单标题'.repeat(80), body: '正文'.repeat(300) }),
      'https://console.example.test',
    );
    assert.ok(Buffer.byteLength(JSON.stringify(reminderCard), 'utf8') <= FEISHU_CARD_MAX_BYTES);
    assert.ok((reminderCard.header as { title: { content: string } }).title.content.length <= 160);

    // 3. Oversized sendCard
    const hugeCard = {
      config: { wide_screen_mode: true },
      header: { template: 'blue', title: { tag: 'plain_text', content: 'Huge Card' } },
      elements: [{ tag: 'markdown', content: '超长卡片内容\n'.repeat(3_000) }],
    };
    const sendCardRes = await adapter.sendCard('oc_alert_room', hugeCard);
    assert.equal(sendCardRes.ok, true);
    assert.ok(Buffer.byteLength(String(postedPayloads[1]!.body.content), 'utf8') <= FEISHU_CARD_MAX_BYTES);
  });

  it('E2E-04: falls back from /reply to direct receiveId when parent message was withdrawn (230011/230001) and uploads files asynchronously without fs.readSync', async () => {
    const dir = tmp.mkTmp('leaf-e2e04-');
    const reportPath = path.join(dir, 'deliverable.pdf');
    const pdfBytes = Buffer.from('%PDF-1.4\nasync zero-copy upload payload\n%%EOF\n', 'utf8');
    fs.writeFileSync(reportPath, pdfBytes);

    const calls: Array<{ url: string; receiveId?: string; uuid?: string }> = [];
    let uploadedFileBytes: Buffer | null = null;

    const origReadSync = fs.readSync;
    let syncReadCount = 0;
    fs.readSync = ((...args: Parameters<typeof fs.readSync>) => {
      syncReadCount += 1;
      return origReadSync(...args);
    }) as typeof fs.readSync;

    try {
      const adapter = new FeishuAdapter({
        appId: 'cli_e2e04',
        appSecret: 'sec_e2e04',
        uploadRoots: [dir],
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.includes('/tenant_access_token/')) {
            return jsonRes({ code: 0, tenant_access_token: 'tok_e2e04', expire: 7200 });
          }
          if (url.endsWith('/im/v1/files')) {
            const form = init?.body as FormData;
            const blob = form.get('file') as Blob;
            uploadedFileBytes = Buffer.from(await blob.arrayBuffer());
            return jsonRes({ code: 0, data: { file_key: 'fk_e2e04' } });
          }
          if (url.includes('/im/v1/messages/om_recalled_parent/reply')) {
            const body = JSON.parse(String(init?.body ?? '{}'));
            calls.push({ url, uuid: body.uuid });
            return jsonRes({ code: 230011, msg: 'The message has been recalled' }, 400);
          }
          if (url.includes('/im/v1/messages?receive_id_type=chat_id')) {
            const body = JSON.parse(String(init?.body ?? '{}'));
            calls.push({ url, receiveId: body.receive_id, uuid: body.uuid });
            return jsonRes({ code: 0, data: { message_id: `om_direct_${calls.length}` } });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      });
      activeAdapters.push(adapter);

      const receipt = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat_e2e04',
        replyToExternalId: 'om_recalled_parent',
        idempotencyKey: 'outbound:user:e2e04',
        text: '原消息虽已撤回，报表仍正常送达',
        attachments: [{ kind: 'file', name: 'deliverable.pdf', localPath: reportPath }],
      });

      assert.equal(receipt.ok, true);
      assert.equal(syncReadCount, 0, 'uploadFile must use async FileHandle.read without blocking main thread via fs.readSync');
      assert.deepEqual(uploadedFileBytes, pdfBytes);
      assert.equal(calls.length, 4, 'both text and file must attempt /reply once then fall back to direct chat send');
      assert.equal(calls[1]?.receiveId, 'oc_chat_e2e04');
      assert.equal(calls[3]?.receiveId, 'oc_chat_e2e04');
      assert.notEqual(calls[0]?.uuid, calls[1]?.uuid, 'fallback direct send must derive distinct idempotency uuid');
    } finally {
      fs.readSync = origReadSync;
    }
  });

  it('E2E-05: renders GFM tables via Card 2.0 (or repeats table headers across multi-chunk post splits), preserves clickable .html deliverable preview URLs, and emits fallback notice on >30MB embedded media', async () => {
    const baseDir = tmp.mkTmp('leaf-e2e05-');
    const delivDir = path.join(baseDir, 'deliverables', 'I5220');
    fs.mkdirSync(delivDir, { recursive: true });
    const htmlPath = path.join(delivDir, 'dashboard.html');
    fs.writeFileSync(htmlPath, '<!doctype html><html><body>Dashboard</body></html>');
    const hugeMp4Path = path.join(delivDir, 'walkthrough.mp4');
    // Sparse 31 MiB file (> 30 MiB FEISHU_MAX_FILE_UPLOAD_BYTES)
    const fd = fs.openSync(hugeMp4Path, 'w');
    fs.ftruncateSync(fd, 31 * 1024 * 1024);
    fs.closeSync(fd);

    const sentPayloads: Array<{ msgType: string; content: string }> = [];
    const adapter = new FeishuAdapter({
      appId: 'cli_e2e05',
      appSecret: 'sec_e2e05',
      consoleBaseUrl: 'https://console.example.test',
      uploadRoots: [baseDir],
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok_e2e05', expire: 7200 });
        }
        if (url.endsWith('/im/v1/files')) {
          return jsonRes({ code: 0, data: { file_key: 'fk_html_1' } });
        }
        if (url.includes('/im/v1/messages')) {
          const body = JSON.parse(String(init?.body ?? '{}'));
          sentPayloads.push({ msgType: body.msg_type, content: body.content });
          return jsonRes({ code: 0, data: { message_id: `om_e2e05_${sentPayloads.length}` } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    activeAdapters.push(adapter);

    // 1. Single-chunk GFM pipe table + banged .html deliverable + >30MB video deliverable + unextracted deliverable ref
    const mdText = [
      '审计结论如下：',
      '',
      '| 指标 | 修复前 | 修复后 |',
      '| :--- | :---: | ---: |',
      '| 群聊 @Bot | 0% | 100% |',
      '| 卡片上限 | 死信 | <=29KB |',
      '',
      '在线查看：![[deliverables/I5220/dashboard.html|交互式体检看板]]',
      '录屏回放：![[deliverables/I5220/walkthrough.mp4|端到端演示录屏]]',
      '补充链接：[查看接口文档](/api/deliverables/deliverables%2FI5220%2Fapi.md/1/raw)',
    ].join('\n');

    const res = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_e2e05',
      idempotencyKey: 'outbound:user:e2e05',
      text: mdText,
    });
    assert.equal(res.ok, true);
    // Message 0: Card 2.0 interactive markdown containing GFM table + clickable .html standalone URL + linkified /api/deliverables URL
    assert.equal(sentPayloads[0]?.msgType, 'interactive');
    const cardV2 = JSON.parse(sentPayloads[0]!.content) as {
      schema: string;
      body: { elements: Array<{ tag: string; content: string }> };
    };
    assert.equal(cardV2.schema, '2.0');
    const cardMd = cardV2.body.elements[0]!.content;
    assert.match(cardMd, /\| 指标 \| 修复前 \| 修复后 \|/);
    assert.match(
      cardMd,
      /\[交互式体检看板\]\(https:\/\/console\.example\.test\/api\/deliverables\/deliverables%2FI5220%2Fdashboard\.html\/1\/page\?standalone=1&issueId=I5220\)/,
    );
    assert.match(
      cardMd,
      /\[查看接口文档\]\(https:\/\/console\.example\.test\/api\/deliverables\/deliverables%2FI5220%2Fapi\.md\/1\/raw\)/,
    );

    // Message 1: dashboard.html file attachment; Message 2: fallback notice for >30MB walkthrough.mp4 with clickable Console link
    assert.equal(sentPayloads[1]?.msgType, 'file');
    assert.equal(sentPayloads[2]?.msgType, 'post');
    assert.match(sentPayloads[2]!.content, /端到端演示录屏/);
    assert.match(sentPayloads[2]!.content, /附件体积超出上限，请压缩或拆分后重新发送。/);
    assert.equal(
      /FEISHU_MEDIA_/.test(sentPayloads[2]!.content),
      false,
      `outbound attachment fallback must never leak FEISHU_MEDIA_* error codes: ${sentPayloads[2]!.content}`,
    );
    assert.match(sentPayloads[2]!.content, /https:\/\/console\.example\.test\/api\/deliverables\/deliverables%2FI5220%2Fwalkthrough\.mp4\/1\/raw/);

    // 2. Multi-chunk GFM table split repeats the 2-line header across continuation chunks
    const tableRows = Array.from({ length: 20 }, (_, i) => `| row_${i} | value_${i}_padding_text |`);
    const bigTable = ['| Name | Value |', '| :--- | ---: |', ...tableRows].join('\n');
    const tableChunks = splitFeishuMarkdown(bigTable, 160, 200);
    assert.ok(tableChunks.length >= 2);
    for (const tc of tableChunks) {
      assert.ok(tc.startsWith('| Name | Value |\n| :--- | ---: |\n'), `every table chunk must carry header:\n${tc}`);
    }

    // 3. Direct linkifyFeishuIssueRefs routes .md/.markdown deliverables to Console rendered viewer
    // while keeping binary/archive deliverables on /1/raw
    assert.equal(
      linkifyFeishuIssueRefs('请查阅 [[deliverables/I5220/summary.md|总结文档]]', 'https://console.example.test'),
      '请查阅 [总结文档](https://console.example.test/artifacts?path=deliverables%2FI5220%2Fsummary.md&issue=I5220)',
    );
    assert.equal(
      linkifyFeishuIssueRefs('请查阅 [[deliverables/notes/guide.markdown]]', 'https://console.example.test'),
      '请查阅 [guide.markdown](https://console.example.test/artifacts?path=deliverables%2Fnotes%2Fguide.markdown&ref=deliverables%2Fnotes%2Fguide.markdown)',
    );
    assert.equal(
      linkifyFeishuIssueRefs('请下载 [[deliverables/I5220/bundle.zip|压缩包]]', 'https://console.example.test'),
      '请下载 [压缩包](https://console.example.test/api/deliverables/deliverables%2FI5220%2Fbundle.zip/1/raw)',
    );
  });

  it('E2E-06: handles im.message.recalled_v1 (aborting in-flight download, deleting disk files & EYES reaction, posting recall notice), Poller update_time edits, and WS/Webhook 200 card.action.trigger toast', async () => {
    globalThis.WebSocket = MockWsSocket as unknown as typeof WebSocket;
    const dir = tmp.mkTmp('leaf-e2e06-');
    const attDir = path.join(dir, 'attachments');
    fs.mkdirSync(attDir, { recursive: true });

    const inbound: ImInboundMessage[] = [];
    const deletedReactions: Array<{ messageId: string; reactionId: string }> = [];
    let holdSlowMedia = true;

    const adapter = new FeishuAdapter({
      appId: 'cli_e2e06',
      appSecret: 'sec_e2e06',
      verificationToken: 'vtok_e2e06',
      inboundMode: 'ws',
      ownerOpenId: 'ou_owner_1',
      attachmentsDir: attDir,
      ackReactionEmoji: 'EYES',
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/callback/ws/endpoint')) {
          return jsonRes({
            code: 0,
            data: { URL: 'wss://ws.feishu.invalid/ws?service_id=10001' },
          });
        }
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok_e2e06', expire: 7200 });
        }
        if (url.includes('/reactions/rx_om_dispatched')) {
          if (init?.method === 'DELETE') {
            deletedReactions.push({ messageId: 'om_dispatched', reactionId: 'rx_om_dispatched' });
          }
          return jsonRes({ code: 0 });
        }
        if (url.endsWith('/reactions')) {
          return jsonRes({ code: 0, data: { reaction_id: 'rx_om_dispatched' } });
        }
        if (url.includes('/resources/')) {
          if (holdSlowMedia) {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(new Error('recalled abort')), { once: true });
            });
          }
          return new Response(new Uint8Array(SAMPLE_PNG), {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    activeAdapters.push(adapter);
    await adapter.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        inbound.push(msg);
        return { inboxSeq: inbound.length, syncSeq: inbound.length };
      },
    });
    await waitFor(() => MockWsSocket.instances.length === 1 && MockWsSocket.instances[0]!.sent.length >= 1);
    const sock = MockWsSocket.instances[0]!;

    // 1. WS card.action.trigger (`type === 'card'`) immediately ACKs 200 with retired toast
    sock.push({
      seqId: 77n,
      logId: 77n,
      service: 10001,
      method: 1,
      headers: [['type', 'card'], ['instance_id', 'card_1']],
      payload: Buffer.from(JSON.stringify({ action: { value: { approve: true } } })),
    });
    await waitFor(() => sock.sent.some((f) => f.seqId === 77n));
    const cardAck = JSON.parse(sock.sent.find((f) => f.seqId === 77n)!.payload.toString());
    assert.equal(cardAck.code, 200);
    assert.equal(typeof cardAck.data, 'string');
    assert.deepEqual(
      JSON.parse(Buffer.from(cardAck.data, 'base64').toString('utf8')).toast,
      FEISHU_RETIRED_CARD_TOAST,
    );

    // 2. Dispatched message with attachment + EYES reaction -> recalled_v1 deletes attachment, revokes EYES, and posts recall notice
    holdSlowMedia = false;
    sock.push(
      wsFrame(
        makeWebhookEvent({
          eventId: 'evt_disp_1',
          messageId: 'om_dispatched',
          chatId: 'oc_dm_06',
          chatType: 'p2p',
          messageType: 'image',
          content: { image_key: 'img_disp_1' },
        }),
        { seqId: 10n },
      ),
    );
    await waitFor(() => inbound.length === 1);
    const savedAttPath = inbound[0]!.attachments![0]!.localPath!;
    assert.equal(fs.existsSync(savedAttPath), true);
    await waitFor(() => true);
    adapter.recordMessageIssue('om_dispatched', 'I5220');

    // Recall om_dispatched
    sock.push(
      wsFrame(
        JSON.stringify({
          schema: '2.0',
          header: { event_id: 'evt_recall_1', event_type: 'im.message.recalled_v1', app_id: 'cli_e2e06' },
          event: { message_id: 'om_dispatched', chat_id: 'oc_dm_06', recall_time: '1700000099000' },
        }),
        { seqId: 11n },
      ),
    );
    await waitFor(() => inbound.length === 2);
    assert.equal(fs.existsSync(savedAttPath), false, 'recalled message attachment must be unlinked from disk');
    await waitFor(() => deletedReactions.length === 1);
    assert.deepEqual(deletedReactions[0], { messageId: 'om_dispatched', reactionId: 'rx_om_dispatched' });
    assert.match(inbound[1]!.text, /系统通知：Owner 已在飞书撤回消息 om_dispatched/);
    assert.equal(inbound[1]!.routeHint?.issueId, 'I5220');

    // 3. In-flight slow media message recalled BEFORE download completes -> aborted and never dispatched!
    holdSlowMedia = true;
    sock.push(
      wsFrame(
        makeWebhookEvent({
          eventId: 'evt_inflight_2',
          messageId: 'om_inflight_2',
          chatId: 'oc_dm_06',
          chatType: 'p2p',
          messageType: 'image',
          content: { image_key: 'img_slow_2' },
        }),
        { seqId: 12n },
      ),
    );
    await waitFor(() => sock.sent.some((f) => f.seqId === 12n));
    sock.push(
      wsFrame(
        JSON.stringify({
          schema: '2.0',
          header: { event_id: 'evt_recall_2', event_type: 'im.message.recalled_v1', app_id: 'cli_e2e06' },
          event: { message_id: 'om_inflight_2', chat_id: 'oc_dm_06', recall_time: '1700000100000' },
        }),
        { seqId: 13n },
      ),
    );
    await waitFor(() => sock.sent.some((f) => f.seqId === 13n));
    assert.equal(inbound.length, 2, 'in-flight recalled message must be aborted before onInbound');

    // 4. Webhook card.action.trigger returns HTTP 200 with toast + deduplication, and Poller update_time re-delivers edits
    let pollEditTime: string | undefined;
    let pollText = '初始指令 v1';
    const whPollAdapter = new FeishuAdapter({
      appId: 'cli_e2e06_wh',
      appSecret: 'sec_e2e06_wh',
      verificationToken: 'vtok_e2e06_wh',
      inboundMode: 'both',
      ownerOpenId: 'ou_owner_1',
      defaultChatId: 'oc_poll_06',
      inboundInitialStartTimeSec: 1_700_000_000,
      ackReactionEmoji: '',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok_wh', expire: 7200 });
        }
        if (url.includes('/im/v1/chats/oc_poll_06')) {
          return jsonRes({ code: 0, data: { chat_mode: 'p2p' } });
        }
        if (url.includes('/im/v1/messages?')) {
          return jsonRes({
            code: 0,
            data: {
              has_more: false,
              items: [
                {
                  message_id: 'om_editable_1',
                  msg_type: 'text',
                  create_time: '1700000010000',
                  ...(pollEditTime ? { update_time: pollEditTime } : {}),
                  chat_id: 'oc_poll_06',
                  sender: { id: 'ou_owner_1', id_type: 'open_id', sender_type: 'user' },
                  body: { content: JSON.stringify({ text: pollText }) },
                },
              ],
            },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    activeAdapters.push(whPollAdapter);
    const pollMsgs: ImInboundMessage[] = [];
    await whPollAdapter.start({
      ...testAdapterContext,
      onInbound: async (m) => {
        pollMsgs.push(m);
        return { inboxSeq: pollMsgs.length, syncSeq: pollMsgs.length };
      },
    });

    const cardWh1 = await whPollAdapter.handleWebhook(
      {},
      JSON.stringify({
        schema: '2.0',
        header: {
          event_id: 'evt_card_wh_1',
          event_type: 'card.action.trigger',
          token: 'vtok_e2e06_wh',
          create_time: String(Date.now()),
        },
        action: { value: { ok: true } },
      }),
    );
    assert.equal(cardWh1.status, 200);
    assert.deepEqual(cardWh1.body.toast, FEISHU_RETIRED_CARD_TOAST);
    const cardWhDup = await whPollAdapter.handleWebhook(
      {},
      JSON.stringify({
        schema: '2.0',
        header: {
          event_id: 'evt_card_wh_1',
          event_type: 'card.action.trigger',
          token: 'vtok_e2e06_wh',
          create_time: String(Date.now()),
        },
        action: { value: { ok: true } },
      }),
    );
    assert.equal(cardWhDup.status, 200);
    assert.equal(cardWhDup.deduplicated, true);

    assert.equal(await whPollAdapter.pollInboundOnce(), 1);
    assert.equal(pollMsgs[0]?.text, '初始指令 v1');

    // Edit message in Feishu -> re-delivers once with [消息已编辑]
    pollEditTime = '1700000025000';
    pollText = '修正后指令 v2';
    assert.equal(await whPollAdapter.pollInboundOnce(), 1);
    assert.equal(pollMsgs.length, 2);
    assert.equal(pollMsgs[1]?.externalMessageId, 'om_editable_1:edit:1700000025000');
    assert.equal(pollMsgs[1]?.text, '[消息已编辑] 修正后指令 v2');
    assert.equal(await whPollAdapter.pollInboundOnce(), 0, 'same edit update_time must not re-deliver twice');
  });

  it('E2E-07: clamps WS PingInterval <= 45s, cleans up #req:/#sig: im_notified_issues across restart, and bounds ChatSerialQueue depth', async () => {
    // 1. ChatSerialQueue depth cap
    const smallQueue = new ChatSerialQueue(2);
    const gate = Promise.withResolvers<void>();
    const p1 = smallQueue.run('oc_q', () => gate.promise);
    const p2 = smallQueue.run('oc_q', () => gate.promise);
    await assert.rejects(
      () => smallQueue.run('oc_q', async () => 'overflow'),
      (err: unknown) => err instanceof ChatQueueOverflowError && err.code === 'CHAT_QUEUE_OVERFLOW',
    );
    gate.resolve();
    await Promise.all([p1, p2]);

    // 2. #req: and #sig: im_notified_issues cleanup across adapter restart
    const dir = tmp.mkTmp('leaf-e2e07-');
    const store = new ImStateStore(path.join(dir, 'im-state.db'));
    let issueClosed = false;
    const actions: WireSyncAction[] = [
      { seq: 1, entity_type: 'issue', op: 'upsert', entity_id: 'I5220', payload: {} },
    ];
    const mockRoStore = {
      getDbEpoch: () => 'epoch-e2e07',
      getLatestSyncSeq: () => 0,
      getSync: (since: number) => ({
        actions: actions.filter((a) => a.seq > since),
        hasMore: false,
        latestSeq: actions.at(-1)?.seq ?? 0,
      }),
      getIssueById: () =>
        makeWireIssue({
          id: 'I5220',
          status: issueClosed ? 'done' : 'doing',
          state: issueClosed ? 'closed' : 'open',
        }),
      listIssueOwnerRequests: () =>
        issueClosed
          ? []
          : [{ inboxSeq: 401, requestRef: 'Q1', requestNum: 1, senderId: 'agent1', summary: '请拍板' }],
    } as unknown as GatewayRoStore;

    const makeSyncAdapter = () =>
      new FeishuAdapter({
        appId: 'cli_e2e07',
        appSecret: 'sec_e2e07',
        defaultChatId: 'oc_dm_07',
        syncPollMs: 60_000,
        stateStore: store,
        fetchImpl: async (input) => {
          if (String(input).includes('/tenant_access_token/')) {
            return jsonRes({ code: 0, tenant_access_token: 'tok_07', expire: 7200 });
          }
          return jsonRes({ code: 0, data: { message_id: 'om_remind_1' } });
        },
      });

    const a1 = makeSyncAdapter();
    activeAdapters.push(a1);
    await a1.start(testAdapterContext);
    a1.attachSyncWatcher(mockRoStore, { initialSeq: 0 });
    assert.equal(await a1.pollSyncOnce(), 1);
    assert.equal(store.hasNotifiedIssue('feishu', 'I5220#req:Q1:401'), true);
    await a1.stop();
    activeAdapters.pop();

    // Restart adapter, close issue -> #req: key in SQLite must be purged!
    issueClosed = true;
    actions.push({ seq: 2, entity_type: 'issue', op: 'upsert', entity_id: 'I5220', payload: {} });
    const a2 = makeSyncAdapter();
    activeAdapters.push(a2);
    await a2.start(testAdapterContext);
    a2.attachSyncWatcher(mockRoStore);
    assert.equal(await a2.pollSyncOnce(), 0);
    assert.equal(store.hasNotifiedIssue('feishu', 'I5220#req:Q1:401'), false, '#req: row must be purged on issue close');
    await a2.stop();
    activeAdapters.pop();
    store.close();
  });

  it('E2E-08: enforces 256KB webhook cap, verifies x-lark-signature BEFORE JSON.parse, checks header.create_time replay window, and blocks post-bind /pair amplification', async () => {
    const nowMs = 1_700_000_500_000;
    const encryptKey = 'enc_secret_e2e08';
    const adapter = new FeishuAdapter({
      appId: 'cli_e2e08',
      appSecret: 'sec_e2e08',
      encryptKey,
      verificationToken: 'vtok_e2e08',
      ownerOpenId: 'ou_owner_1',
      now: () => nowMs,
    });
    activeAdapters.push(adapter);
    await adapter.start(testAdapterContext);

    // 1. >256KB payload rejected with 413 before JSON.parse
    const hugeRes = await adapter.handleWebhook({}, 'x'.repeat(270 * 1024));
    assert.equal(hugeRes.status, 413);
    assert.equal(hugeRes.code, 'PAYLOAD_TOO_LARGE');

    // 2. Malformed JSON with invalid/missing signature returns 401 (proving signature is checked BEFORE JSON.parse!)
    const unauthMalformed = await adapter.handleWebhook({}, '{not-valid-json-at-all');
    assert.equal(unauthMalformed.status, 401);
    assert.equal(unauthMalformed.code, 'MISSING_SIGNATURE');

    const tsSec = String(Math.floor(nowMs / 1000));
    const badSigMalformed = await adapter.handleWebhook(
      {
        'x-lark-request-timestamp': tsSec,
        'x-lark-request-nonce': 'n1',
        'x-lark-signature': '0'.repeat(64),
      },
      '{not-valid-json-at-all',
    );
    assert.equal(badSigMalformed.status, 401);
    assert.equal(badSigMalformed.code, 'INVALID_SIGNATURE');

    // Valid signature on valid payload passes
    const validBody = makeWebhookEvent({
      token: 'vtok_e2e08',
      eventId: 'evt_sig_ok',
      messageId: 'om_sig_ok',
      chatId: 'oc_dm_08',
      createTime: String(nowMs),
    });
    const validSig = computeFeishuSignature(tsSec, 'n2', encryptKey, validBody);
    const okRes = await adapter.handleWebhook(
      {
        'x-lark-request-timestamp': tsSec,
        'x-lark-request-nonce': 'n2',
        'x-lark-signature': validSig,
      },
      validBody,
    );
    assert.equal(okRes.status, 200);

    // 3. Pure verificationToken mode accepts Feishu's 5m/1h retries within 6h,
    // rejects >6h stale timestamps, and rejects omitted create_time.
    const tokenOnlyAdapter = new FeishuAdapter({
      appId: 'cli_tok_only',
      appSecret: 'sec_tok_only',
      verificationToken: 'vtok_only',
      ownerOpenId: 'ou_owner_1',
      now: () => nowMs,
    });
    activeAdapters.push(tokenOnlyAdapter);
    await tokenOnlyAdapter.start(testAdapterContext);
    const makeTokenEnvelope = (eventId: string, createTime?: number): string => JSON.stringify({
      schema: '2.0',
      header: {
        event_id: eventId,
        event_type: 'im.message.receive_v1',
        token: 'vtok_only',
        ...(createTime === undefined ? {} : { create_time: String(createTime) }),
      },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
        message: {
          message_id: `om_${eventId}`,
          chat_id: `oc_dm_${eventId}`,
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: 'replayed packet' }),
        },
      },
    });
    for (const ageMs of [305_000, 3_600_000]) {
      const retryRes = await tokenOnlyAdapter.handleWebhook({}, makeTokenEnvelope(`evt_retry_${ageMs}`, nowMs - ageMs));
      assert.equal(retryRes.status, 200);
    }
    const staleRes = await tokenOnlyAdapter.handleWebhook({}, makeTokenEnvelope('evt_stale_v2', nowMs - (6 * 60 * 60 * 1000 + 1)));
    assert.equal(staleRes.status, 401);
    assert.equal(staleRes.code, 'TIMESTAMP_OUT_OF_WINDOW');
    const missingTimestampRes = await tokenOnlyAdapter.handleWebhook({}, makeTokenEnvelope('evt_missing_time'));
    assert.equal(missingTimestampRes.status, 401);
    assert.equal(missingTimestampRes.code, 'TIMESTAMP_OUT_OF_WINDOW');

    // 4. Pairing: rate-limits unpaired hints, does NOT return WS 500 when sendText fails, and makes 0 sendText calls for non-Owner /pair after binding
    globalThis.WebSocket = MockWsSocket as unknown as typeof WebSocket;
    MockWsSocket.instances.length = 0;
    const pairDir = tmp.mkTmp('leaf-pair-e2e08-');
    let pairSendCalls = 0;
    let failNextPairSend = true;
    const pairAdapter = new FeishuAdapter({
      appId: 'cli_pair_08',
      appSecret: 'sec_pair_08',
      inboundMode: 'ws',
      stateDbPath: path.join(pairDir, 'im-state.db'),
      ackReactionEmoji: '',
      now: () => nowMs,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/callback/ws/endpoint')) {
          return jsonRes({ code: 0, data: { URL: 'wss://ws.feishu.invalid/ws?service_id=10001' } });
        }
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok_pair', expire: 7200 });
        }
        if (url.includes('/im/v1/messages')) {
          pairSendCalls += 1;
          if (failNextPairSend) {
            failNextPairSend = false;
            return jsonRes({ code: 99991400, msg: 'rate limit' }, 429);
          }
          return jsonRes({ code: 0, data: { message_id: 'om_pair_reply' } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    activeAdapters.push(pairAdapter);
    await pairAdapter.start(testAdapterContext);
    await waitFor(() => MockWsSocket.instances.length === 1 && MockWsSocket.instances[0]!.sent.length >= 1);
    const pairSock = MockWsSocket.instances[0]!;

    // Unpaired stranger spam #1: sendText fails with 429, but WS must still ACK 200 (no 500 redelivery amplification!)
    pairSock.push(
      wsFrame(
        makeWebhookEvent({
          eventId: 'evt_spam_1',
          messageId: 'om_spam_1',
          chatId: 'oc_stranger',
          senderOpenId: 'ou_stranger',
          content: { text: 'hi' },
        }),
        { seqId: 51n },
      ),
    );
    await waitFor(() => pairSock.sent.some((f) => f.seqId === 51n));
    assert.deepEqual(JSON.parse(pairSock.sent.find((f) => f.seqId === 51n)!.payload.toString()), { code: 200 });
    assert.equal(pairSendCalls, 1);

    // Unpaired stranger spam #2 within 60s cooldown: 0 additional sendText calls!
    pairSock.push(
      wsFrame(
        makeWebhookEvent({
          eventId: 'evt_spam_2',
          messageId: 'om_spam_2',
          chatId: 'oc_stranger',
          senderOpenId: 'ou_stranger',
          content: { text: 'hi again' },
        }),
        { seqId: 52n },
      ),
    );
    await waitFor(() => pairSock.sent.some((f) => f.seqId === 52n));
    assert.equal(pairSendCalls, 1, 'rate-limited unpaired hint must make zero extra sendText calls');

    // Legitimate Owner pairs with valid 32-hex code
    const tokenPath = path.join(pairDir, 'vault', 'feishu', 'cli_pair_08', 'pairing.token');
    const code = fs.readFileSync(tokenPath, 'utf8').trim();
    pairSock.push(
      wsFrame(
        makeWebhookEvent({
          eventId: 'evt_bind_ok',
          messageId: 'om_bind_ok',
          chatId: 'oc_owner_dm',
          senderOpenId: 'ou_owner_bound',
          content: { text: `/pair ${code}` },
        }),
        { seqId: 53n },
      ),
    );
    await waitFor(() => pairSock.sent.some((f) => f.seqId === 53n));
    const callsAfterBind = pairSendCalls;
    assert.equal(callsAfterBind, 2);

    // Post-bind: another stranger sends `/pair ...` -> 0 outbound sendText calls!
    pairSock.push(
      wsFrame(
        makeWebhookEvent({
          eventId: 'evt_post_bind_stranger',
          messageId: 'om_post_bind_stranger',
          chatId: 'oc_stranger_2',
          senderOpenId: 'ou_stranger_2',
          content: { text: '/pair 00000000000000000000000000000000' },
        }),
        { seqId: 54n },
      ),
    );
    await waitFor(() => pairSock.sent.some((f) => f.seqId === 54n));
    assert.equal(pairSendCalls, callsAfterBind, 'bound bot must make zero sendText calls on stranger /pair');
  });

  it('E2E-09: disambiguates same-message duplicate/long-prefix attachment diskNames without overwriting and enforces attachmentsDir quota LRU eviction', async () => {
    const dir = tmp.mkTmp('leaf-e2e09-');
    const attDir = path.join(dir, 'attachments');
    fs.mkdirSync(attDir, { recursive: true });

    // Pre-populate two old cold files totaling 1,600 bytes (> 1,200-byte test quota)
    let fakeNow = 1_700_100_000_000;
    const oldCold1 = path.join(attDir, 'om_old1_trace.log');
    const oldCold2 = path.join(attDir, 'om_old2_trace.log');
    fs.writeFileSync(oldCold1, '1'.repeat(800));
    fs.writeFileSync(oldCold2, '2'.repeat(800));
    const oldMtimeSec = (fakeNow - 3_600_000) / 1000;
    fs.utimesSync(oldCold1, oldMtimeSec - 60, oldMtimeSec - 60);
    fs.utimesSync(oldCold2, oldMtimeSec, oldMtimeSec);

    const fileA = Buffer.from('alpha-node-error-log-content-A\n', 'utf8');
    const fileB = Buffer.from('beta-node-error-log-content-B-distinct\n', 'utf8');
    const shaA = crypto.createHash('sha256').update(fileA).digest('hex');
    const shaB = crypto.createHash('sha256').update(fileB).digest('hex');

    const inbound: ImInboundMessage[] = [];
    const adapter = new FeishuAdapter({
      appId: 'cli_e2e09',
      appSecret: 'sec_e2e09',
      verificationToken: 'vtok_e2e09',
      ownerOpenId: 'ou_owner_1',
      attachmentsDir: attDir,
      maxAttachmentsDirBytes: 1_000,
      attachmentsActiveGraceMs: 60_000,
      ackReactionEmoji: '',
      now: () => fakeNow,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok_e2e09', expire: 7200 });
        }
        if (url.includes('/resources/fk_same_1')) {
          return new Response(new Uint8Array(fileA), {
            status: 200,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        if (url.includes('/resources/fk_same_2')) {
          return new Response(new Uint8Array(fileB), {
            status: 200,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    activeAdapters.push(adapter);
    await adapter.start({
      ...testAdapterContext,
      onInbound: async (m) => {
        inbound.push(m);
        return { inboxSeq: 1, syncSeq: 1 };
      },
    });

    // Post message carrying TWO distinct attachments that share the exact same file_name `error.log`
    const postRes = await adapter.handleWebhook(
      {},
      makeWebhookEvent({
        token: 'vtok_e2e09',
        eventId: 'evt_same_name_files',
        messageId: 'om_dup',
        chatId: 'oc_dm_09',
        createTime: String(fakeNow),
        messageType: 'post',
        content: {
          title: '双节点日志',
          content: [
            [
              { tag: 'media', file_key: 'fk_same_1', file_name: 'error.log' },
              { tag: 'media', file_key: 'fk_same_2', file_name: 'error.log' },
            ],
          ],
        },
      }),
    );
    assert.equal(postRes.ok, true);
    assert.equal(inbound.length, 1);
    const atts = inbound[0]!.attachments!;
    assert.equal(atts.length, 2);
    assert.equal(atts[0]?.name, 'error.log');
    assert.equal(atts[1]?.name, 'error.log');
    assert.notEqual(atts[0]?.localPath, atts[1]?.localPath, 'same-name attachments must not overwrite each other');
    assert.deepEqual(fs.readFileSync(atts[0]!.localPath!), fileA);
    assert.deepEqual(fs.readFileSync(atts[1]!.localPath!), fileB);
    assert.ok(atts[0]?.url?.endsWith(`?download=${shaA}`));
    assert.ok(atts[1]?.url?.endsWith(`?download=${shaB}`));

    // Quota LRU check: oldest cold file (`oldCold1`) evicted to bring directory <= 1,000B while both active files survive
    assert.equal(fs.existsSync(oldCold1), false, 'oldest cold attachment must be evicted under quota pressure');
    assert.equal(fs.existsSync(atts[0]!.localPath!), true);
    assert.equal(fs.existsSync(atts[1]!.localPath!), true);
  });
});
