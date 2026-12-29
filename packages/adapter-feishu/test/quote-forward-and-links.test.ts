import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { ImInboundMessage } from '../../gateway/src/index.ts';
import {
  FeishuAdapter,
  extractFeishuMessageSummary,
  extractInteractiveCardText,
  formatFeishuMergeForwardSummary,
  formatFeishuQuotedContext,
  type FeishuApiMessageItem,
} from '../src/index.ts';
import {
  extractAndStripEmbeddedLocalMedia,
  extractFeishuMessageText,
} from '../src/message-parser.ts';
import { jsonRes, makeSignalAwareHang, SAMPLE_PNG } from './helpers.ts';

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRichWebhookBody(opts: {
  eventId: string;
  messageId: string;
  messageType?: string;
  content: string;
  chatId?: string;
  chatType?: 'p2p' | 'group';
  parentId?: string;
  mentions?: Array<Record<string, unknown>>;
}): string {
  return JSON.stringify({
    schema: '2.0',
    header: {
      event_id: opts.eventId,
      event_type: 'im.message.receive_v1',
      create_time: String(Date.now()),
      token: 'verify-tok-i5014',
    },
    event: {
      sender: {
        sender_type: 'user',
        sender_id: { open_id: 'ou_owner_i5014' },
      },
      message: {
        message_id: opts.messageId,
        chat_id: opts.chatId ?? 'oc_chat_i5014',
        chat_type: opts.chatType ?? 'p2p',
        message_type: opts.messageType ?? 'text',
        create_time: String(Date.now()),
        content: opts.content,
        ...(opts.parentId ? { parent_id: opts.parentId } : {}),
        ...(opts.mentions ? { mentions: opts.mentions } : {}),
      },
    },
  });
}

describe('Feishu inbound quoted reply (parent_id) context enrichment', () => {
  it('fetches and prepends quoted non-issue-card message context in webhook (p2p & group @bot), poll, interactive cards, deleted messages, and length limits', async (t) => {
    const tmpDir = mkTmp('leaf-i5014-quote-');
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const fetchedMessageIds: string[] = [];
    const messageFixtures = new Map<string, FeishuApiMessageItem[]>([
      [
        'om_colleague_err',
        [
          {
            message_id: 'om_colleague_err',
            msg_type: 'text',
            sender: { id: 'ou_colleague_alice', sender_type: 'user' },
            body: { content: JSON.stringify({ text: '线上报错: ECONNREFUSED 127.0.0.1:5432' }) },
          },
        ],
      ],
      [
        'om_bot_card_alert',
        [
          {
            message_id: 'om_bot_card_alert',
            msg_type: 'interactive',
            sender: { id: 'cli_alert_bot', sender_type: 'app' },
            body: {
              content: JSON.stringify({
                header: { title: { tag: 'plain_text', content: '发布告警 P1' } },
                elements: [
                  { tag: 'div', text: { tag: 'lark_md', content: '节点 worker-02 内存超过 92%' } },
                  { tag: 'note', elements: [{ tag: 'plain_text', content: '请及时排查' }] },
                ],
              }),
            },
          },
        ],
      ],
      [
        'om_recalled_msg',
        [
          {
            message_id: 'om_recalled_msg',
            msg_type: 'text',
            deleted: true,
            sender: { id: 'ou_colleague_bob', sender_type: 'user' },
            body: { content: JSON.stringify({ text: 'secret' }) },
          },
        ],
      ],
      [
        'om_long_msg',
        [
          {
            message_id: 'om_long_msg',
            msg_type: 'text',
            sender: { id: 'ou_owner_i5014', sender_type: 'user' },
            body: { content: JSON.stringify({ text: `${'长文本测试😀'.repeat(350)}` }) },
          },
        ],
      ],
      [
        'om_quote_with_other_issue',
        [
          {
            message_id: 'om_quote_with_other_issue',
            msg_type: 'text',
            sender: { id: 'ou_colleague_alice', sender_type: 'user' },
            body: { content: JSON.stringify({ text: '背景信息提到了 I9999，但不是工单卡' }) },
          },
        ],
      ],
      [
        'om_known_issue_card_4365',
        [
          {
            message_id: 'om_known_issue_card_4365',
            msg_type: 'text',
            sender: { id: 'cli_i5014', sender_type: 'app' },
            body: { content: JSON.stringify({ text: '方案二选一（背景关联 I9999）：A 灰度发布 / B 全量上线' }) },
          },
        ],
      ],
    ]);

    let pollItems: Array<Record<string, unknown>> = [];
    const inboundReceived: ImInboundMessage[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-i5014', expire: 7200 });
      }
      if (url.includes('/im/v1/chats/')) {
        return jsonRes({ code: 0, data: { chat_mode: 'p2p' } });
      }
      if (url.includes('/im/v1/messages?')) {
        return jsonRes({ code: 0, data: { items: pollItems, has_more: false } });
      }
      const msgMatch = /\/im\/v1\/messages\/([^/?#]+)$/.exec(url);
      if (msgMatch) {
        const id = decodeURIComponent(msgMatch[1]!);
        fetchedMessageIds.push(id);
        const items = messageFixtures.get(id) ?? [];
        return jsonRes({ code: 0, data: { items } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const adapter = new FeishuAdapter({
      appId: 'cli_i5014',
      appSecret: 'sec_i5014',
      verificationToken: 'verify-tok-i5014',
      ownerOpenId: 'ou_owner_i5014',
      botOpenId: 'ou_bot_i5014',
      defaultChatId: 'oc_p2p_i5014',
      inboundMode: 'both',
      inboundInitialStartTimeSec: Math.floor(Date.now() / 1000) - 60,
      inboundPollMs: 60_000,
      ackReactionEmoji: '',
      attachmentsDir: path.join(tmpDir, 'att'),
      fetchImpl,
    });
    const fakeRoStore = {
      getIssueById: (id: string) =>
        id === 'I4365' ? { id: 'I4365', num: 4365, title: 'Test', status: 'doing', priority: 1, assignee_id: 'agent1' } : null,
      getAgent: () => ({ id: 'agent1', kind: 'root', status: 'idle' }),
      getRootActorId: () => 'agent1',
      getLatestSyncSeq: () => 0,
    } as unknown as Parameters<FeishuAdapter['attachSyncWatcher']>[0];
    adapter.attachSyncWatcher(fakeRoStore);

    await adapter.start({
      onInbound: async (msg) => {
        inboundReceived.push(msg);
        return { inboxSeq: inboundReceived.length, syncSeq: inboundReceived.length };
      },
      resolveRoute: async (msg) => ({
        targetActorId: msg.routeHint?.targetActorId ?? 'root',
        issueId: msg.routeHint?.issueId ?? null,
        readUrgency: 'now',
      }),
    });
    t.after(() => adapter.stop());

    // 1. Group chat @bot quoting a colleague's error message
    const groupRes = await adapter.handleWebhook(
      {},
      makeRichWebhookBody({
        eventId: 'ev_grp_quote_1',
        messageId: 'om_grp_reply_1',
        chatId: 'oc_grp_1',
        chatType: 'group',
        parentId: 'om_colleague_err',
        content: JSON.stringify({ text: '@_user_1 帮我查下这段报错' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_i5014' }, name: 'Leaf' }],
      }),
    );
    assert.equal(groupRes.ok, true);
    const groupMsg = inboundReceived.at(-1)!;
    assert.equal(groupMsg.replyToExternalId, 'om_colleague_err');
    assert.match(groupMsg.text, /> \[引用原消息\]（ou_colleague_alice）:/);
    assert.match(groupMsg.text, /> 线上报错: ECONNREFUSED 127\.0\.0\.1:5432/);
    assert.ok(groupMsg.text.endsWith('\n\n帮我查下这段报错'));
    assert.equal(groupMsg.channelMeta?.quotedMessageId, 'om_colleague_err');
    assert.equal(groupMsg.channelMeta?.quotedMessageType, 'text');

    // 2. Poll inbound quoting an interactive alert card + recalled message
    const nowMs = Date.now();
    pollItems = [
      {
        message_id: 'om_poll_quote_card',
        chat_id: 'oc_p2p_i5014',
        chat_type: 'p2p',
        msg_type: 'text',
        create_time: String(nowMs),
        parent_id: 'om_bot_card_alert',
        sender: { sender_type: 'user', id: 'ou_owner_i5014' },
        body: { content: JSON.stringify({ text: '帮我看下这台节点怎么了' }) },
      },
      {
        message_id: 'om_poll_quote_recalled',
        chat_id: 'oc_p2p_i5014',
        chat_type: 'p2p',
        msg_type: 'text',
        create_time: String(nowMs + 10),
        parent_id: 'om_recalled_msg',
        sender: { sender_type: 'user', id: 'ou_owner_i5014' },
        body: { content: JSON.stringify({ text: '刚才撤回的那条是什么' }) },
      },
    ];
    const polled = await adapter.pollInboundOnce();
    assert.equal(polled, 2);

    const cardQuoteMsg = inboundReceived.find((m) => m.externalMessageId === 'om_poll_quote_card')!;
    assert.match(cardQuoteMsg.text, /> \[引用原消息\]（应用）:/);
    assert.match(cardQuoteMsg.text, /发布告警 P1/);
    assert.match(cardQuoteMsg.text, /节点 worker-02 内存超过 92%/);
    assert.ok(cardQuoteMsg.text.endsWith('\n\n帮我看下这台节点怎么了'));

    const recalledQuoteMsg = inboundReceived.find((m) => m.externalMessageId === 'om_poll_quote_recalled')!;
    assert.match(recalledQuoteMsg.text, /\[原消息已撤回\]/);
    assert.ok(!recalledQuoteMsg.text.includes('secret'));

    // 3. Oversized quoted message is truncated safely with no broken surrogate pairs
    const longRes = await adapter.handleWebhook(
      {},
      makeRichWebhookBody({
        eventId: 'ev_long_quote',
        messageId: 'om_long_reply',
        parentId: 'om_long_msg',
        content: JSON.stringify({ text: '总结一下第三点' }),
      }),
    );
    assert.equal(longRes.ok, true);
    const longMsg = inboundReceived.at(-1)!;
    assert.match(longMsg.text, /…（引用内容过长已截断）/);
    assert.ok(longMsg.text.length < 1500, `quoted reply should be bounded, got ${longMsg.text.length}`);
    // Verify no lone surrogate code units
    assert.equal(Buffer.from(longMsg.text, 'utf8').toString('utf8'), longMsg.text);

    // 4. Explicit issue prefix (`...`) while quoting a non-issue-card message mentioning
    // Route resolution MUST run before quote enrichment so does NOT trigger multi-issue fallback,
    //    AND quoted context is still attached!
    const prefixQuoteRes = await adapter.handleWebhook(
      {},
      makeRichWebhookBody({
        eventId: 'ev_prefix_quote',
        messageId: 'om_prefix_quote',
        parentId: 'om_quote_with_other_issue',
        content: JSON.stringify({ text: 'I4365: 按这条背景同步推进' }),
      }),
    );
    assert.equal(prefixQuoteRes.ok, true);
    assert.equal(prefixQuoteRes.inbound?.routeHint?.issueId, 'I4365');
    assert.match(prefixQuoteRes.inbound!.text, /背景信息提到了 I9999/);

    // 5. Quoting a known in-issue message/card (`issueRouteSource === 'quote'`) MUST enrich quoted
    //    context AFTER route resolution so the quoted summary/attachments are preserved without
    //    derailing `routeHint.issueId` even when the quoted message mentions another issue ID.
    adapter.recordMessageIssue('om_known_issue_card_4365', 'I4365');
    const fetchesBefore = fetchedMessageIds.length;
    const issueCardQuoteRes = await adapter.handleWebhook(
      {},
      makeRichWebhookBody({
        eventId: 'ev_issue_card_quote',
        messageId: 'om_issue_card_reply',
        parentId: 'om_known_issue_card_4365',
        content: JSON.stringify({ text: '同意直接上线' }),
      }),
    );
    assert.equal(issueCardQuoteRes.ok, true);
    assert.equal(issueCardQuoteRes.inbound?.routeHint?.issueId, 'I4365');
    assert.equal(fetchedMessageIds.length, fetchesBefore + 1, 'known issue message quote must resolve quoted context');
    assert.match(issueCardQuoteRes.inbound!.text, /方案二选一（背景关联 I9999）/);
    assert.ok(issueCardQuoteRes.inbound!.text.endsWith('\n\n同意直接上线'));
  });

  it('downloads quoted image best-effort and degrades gracefully on Feishu API / resource failure without blocking inbound delivery', async (t) => {
    const tmpDir = mkTmp('leaf-i5014-quote-fallback-');
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const warnLogs: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const inboundReceived: ImInboundMessage[] = [];
    let failImageDownload = false;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-i5014', expire: 7200 });
      }
      if (url.includes('/im/v1/messages/om_quoted_img/resources/img_v3_quoted')) {
        if (failImageDownload) {
          return jsonRes({ code: 99991672, msg: 'no permission' }, 403);
        }
        return new Response(SAMPLE_PNG, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      if (url.endsWith('/im/v1/messages/om_quoted_img')) {
        return jsonRes({
          code: 0,
          data: {
            items: [
              {
                message_id: 'om_quoted_img',
                msg_type: 'image',
                sender: { id: 'ou_colleague_img', sender_type: 'user' },
                body: { content: JSON.stringify({ image_key: 'img_v3_quoted' }) },
              },
            ],
          },
        });
      }
      if (url.endsWith('/im/v1/messages/om_api_403')) {
        return jsonRes({ code: 99991672, msg: 'Access denied: im:message:readonly required' }, 403);
      }
      if (url.endsWith('/im/v1/messages/om_api_500')) {
        return jsonRes({ code: 50000, msg: 'internal error' }, 500);
      }
      if (url.endsWith('/im/v1/messages/om_api_net_err')) {
        throw new Error('ECONNRESET');
      }
      if (url.endsWith('/im/v1/messages/om_api_timeout')) {
        return makeSignalAwareHang(init?.signal);
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const adapter = new FeishuAdapter({
      appId: 'cli_i5014',
      appSecret: 'sec_i5014',
      verificationToken: 'verify-tok-i5014',
      ownerOpenId: 'ou_owner_i5014',
      requestTimeoutMs: 80,
      ackReactionEmoji: '',
      attachmentsDir: path.join(tmpDir, 'att'),
      fetchImpl,
      log: (level, event, data) => {
        if (level === 'warn') warnLogs.push({ event, data });
      },
    });

    await adapter.start({
      onInbound: async (msg) => {
        inboundReceived.push(msg);
        return { inboxSeq: inboundReceived.length, syncSeq: inboundReceived.length };
      },
      resolveRoute: async () => ({ targetActorId: 'root', readUrgency: 'now' }),
    });
    t.after(() => adapter.stop());

    // 1. Quoted image downloads cleanly and attaches to inbound message
    const imgOkRes = await adapter.handleWebhook(
      {},
      makeRichWebhookBody({
        eventId: 'ev_qimg_ok',
        messageId: 'om_qimg_ok',
        parentId: 'om_quoted_img',
        content: JSON.stringify({ text: '这张截图里为什么 502 了' }),
      }),
    );
    assert.equal(imgOkRes.ok, true);
    const imgOkMsg = inboundReceived.at(-1)!;
    assert.equal(imgOkMsg.attachments?.length, 1);
    assert.match(imgOkMsg.text, /!\[.*\]\(\/api\/attachments\//);
    assert.ok(imgOkMsg.text.endsWith('\n\n这张截图里为什么 502 了'));

    // 2. Quoted image resource download fails -> degrades to [图片] without blocking or polluting health
    failImageDownload = true;
    const imgFailRes = await adapter.handleWebhook(
      {},
      makeRichWebhookBody({
        eventId: 'ev_qimg_fail',
        messageId: 'om_qimg_fail',
        parentId: 'om_quoted_img',
        content: JSON.stringify({ text: '再帮我看下这张图' }),
      }),
    );
    assert.equal(imgFailRes.ok, true);
    const imgFailMsg = inboundReceived.at(-1)!;
    assert.equal(imgFailMsg.attachments, undefined);
    assert.match(imgFailMsg.text, /> \[图片\]/);
    assert.ok(imgFailMsg.text.endsWith('\n\n再帮我看下这张图'));
    assert.equal(adapter.health().status, 'ready');
    assert.equal(adapter.health().detail, undefined);

    // 3. Feishu API 403 / 500 / network error / timeout on GET /im/v1/messages/:id -> never blocks enqueueing
    for (const [idx, parentId] of ['om_api_403', 'om_api_500', 'om_api_net_err', 'om_api_timeout'].entries()) {
      const res = await adapter.handleWebhook(
        {},
        makeRichWebhookBody({
          eventId: `ev_fail_${idx}`,
          messageId: `om_fail_reply_${idx}`,
          parentId,
          content: JSON.stringify({ text: `原消息必须正常入队 #${idx}` }),
        }),
      );
      assert.equal(res.ok, true, `${parentId} failure must not reject webhook`);
      const delivered = inboundReceived.at(-1)!;
      assert.equal(delivered.text, `原消息必须正常入队 #${idx}`);
      assert.equal(delivered.replyToExternalId, parentId);
    }
    assert.equal(
      warnLogs.filter((w) => w.event === 'feishu.inbound_quote.fetch_failed').length,
      4,
      'each quote API failure must emit structured warning log',
    );
  });
});

describe('Feishu inbound merge_forward expansion and graceful degradation', () => {
  it('expands merge_forward child messages via API (webhook, poll, nested & quoted merge_forward) in chronological order', async (t) => {
    const tmpDir = mkTmp('leaf-i5014-mf-');
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const mergeForwardItems: FeishuApiMessageItem[] = [
      {
        message_id: 'om_mf_1',
        msg_type: 'merge_forward',
        create_time: '1700000010000',
        body: { content: 'Merged and Forwarded Message' },
      },
      // Deliberately out of chronological order
      {
        message_id: 'om_mf_child_3',
        upper_message_id: 'om_mf_1',
        msg_type: 'file',
        create_time: '1700000003000',
        sender: { id: 'ou_charlie', sender_type: 'user' },
        body: { content: JSON.stringify({ file_key: 'file_k1', file_name: 'error.log' }) },
      },
      {
        message_id: 'om_mf_child_1',
        upper_message_id: 'om_mf_1',
        msg_type: 'text',
        create_time: '1700000001000',
        sender: { id: 'ou_alice', sender_type: 'user' },
        body: { content: JSON.stringify({ text: '刚才网关报 504 超时' }) },
      },
      {
        message_id: 'om_mf_child_2',
        upper_message_id: 'om_mf_1',
        msg_type: 'post',
        create_time: '1700000002000',
        sender: { id: 'ou_bob', sender_type: 'user' },
        body: {
          content: JSON.stringify({
            title: '排查记录',
            content: [[{ tag: 'text', text: '发现连接池打满' }, { tag: 'img', image_key: 'img_nested_1' }]],
          }),
        },
      },
      {
        message_id: 'om_mf_nested',
        upper_message_id: 'om_mf_1',
        msg_type: 'merge_forward',
        create_time: '1700000004000',
        sender: { id: 'ou_alice', sender_type: 'user' },
        body: { content: 'Merged and Forwarded Message' },
      },
      {
        message_id: 'om_mf_nested_leaf',
        upper_message_id: 'om_mf_nested',
        msg_type: 'text',
        create_time: '1700000004500',
        sender: { id: 'ou_dave', sender_type: 'user' },
        body: { content: JSON.stringify({ text: '嵌套子转发里的根因结论' }) },
      },
    ];

    const inboundReceived: ImInboundMessage[] = [];
    let pollItems: Array<Record<string, unknown>> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-i5014-mf', expire: 7200 });
      }
      if (url.includes('/im/v1/chats/')) {
        return jsonRes({ code: 0, data: { chat_mode: 'p2p' } });
      }
      if (url.includes('/im/v1/messages?')) {
        return jsonRes({ code: 0, data: { items: pollItems, has_more: false } });
      }
      if (url.endsWith('/im/v1/messages/om_mf_1') || url.endsWith('/im/v1/messages/om_mf_poll')) {
        const id = url.endsWith('/om_mf_poll') ? 'om_mf_poll' : 'om_mf_1';
        const items = mergeForwardItems.map((it) => ({
          ...it,
          ...(it.message_id === 'om_mf_1' ? { message_id: id } : {}),
          ...(it.upper_message_id === 'om_mf_1' ? { upper_message_id: id } : {}),
        }));
        return jsonRes({ code: 0, data: { items } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const adapter = new FeishuAdapter({
      appId: 'cli_i5014',
      appSecret: 'sec_i5014',
      verificationToken: 'verify-tok-i5014',
      ownerOpenId: 'ou_owner_i5014',
      botOpenId: 'ou_bot_i5014',
      defaultChatId: 'oc_p2p_mf',
      inboundMode: 'both',
      inboundInitialStartTimeSec: Math.floor(Date.now() / 1000) - 60,
      inboundPollMs: 60_000,
      ackReactionEmoji: '',
      attachmentsDir: path.join(tmpDir, 'att'),
      fetchImpl,
    });

    await adapter.start({
      onInbound: async (msg) => {
        inboundReceived.push(msg);
        return { inboxSeq: inboundReceived.length, syncSeq: inboundReceived.length };
      },
      resolveRoute: async () => ({ targetActorId: 'root', readUrgency: 'now' }),
    });
    t.after(() => adapter.stop());

    // 1. Direct webhook merge_forward
    const mfWebhookRes = await adapter.handleWebhook(
      {},
      makeRichWebhookBody({
        eventId: 'ev_mf_1',
        messageId: 'om_mf_1',
        messageType: 'merge_forward',
        content: 'Merged and Forwarded Message',
      }),
    );
    assert.equal(mfWebhookRes.ok, true);
    const mfMsg = inboundReceived.at(-1)!;
    assert.ok(!mfMsg.text.includes('[feishu:merge_forward]'));
    assert.match(mfMsg.text, /\[合并转发消息（共 5 条）\]/);
    const idx1 = mfMsg.text.indexOf('刚才网关报 504 超时');
    const idx2 = mfMsg.text.indexOf('发现连接池打满[图片]');
    const idx3 = mfMsg.text.indexOf('[文件: error.log]');
    const idx4 = mfMsg.text.indexOf('嵌套子转发里的根因结论');
    assert.ok(idx1 > 0 && idx2 > idx1 && idx3 > idx2 && idx4 > idx3, `expected chronological order, got:\n${mfMsg.text}`);

    // 2. Poll inbound merge_forward
    pollItems = [
      {
        message_id: 'om_mf_poll',
        chat_id: 'oc_p2p_mf',
        chat_type: 'p2p',
        msg_type: 'merge_forward',
        create_time: String(Date.now()),
        sender: { sender_type: 'user', id: 'ou_owner_i5014' },
        body: { content: '{}' },
      },
    ];
    const polled = await adapter.pollInboundOnce();
    assert.equal(polled, 1);
    const mfPollMsg = inboundReceived.find((m) => m.externalMessageId === 'om_mf_poll')!;
    assert.match(mfPollMsg.text, /刚才网关报 504 超时/);
    assert.match(mfPollMsg.text, /\[文件: error\.log\]/);

    // 3. Group @bot quoting a merge_forward message expands its child summary into the quoted block
    const quoteMfRes = await adapter.handleWebhook(
      {},
      makeRichWebhookBody({
        eventId: 'ev_quote_mf',
        messageId: 'om_quote_mf_reply',
        chatId: 'oc_grp_mf',
        chatType: 'group',
        parentId: 'om_mf_1',
        content: JSON.stringify({ text: '@_user_1 帮我总结上面这段转发' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_i5014' }, name: 'Leaf' }],
      }),
    );
    assert.equal(quoteMfRes.ok, true);
    const quoteMfMsg = inboundReceived.at(-1)!;
    assert.match(quoteMfMsg.text, /> \[引用原消息\]/);
    assert.match(quoteMfMsg.text, /刚才网关报 504 超时/);
    assert.match(quoteMfMsg.text, /嵌套子转发里的根因结论/);
    assert.ok(quoteMfMsg.text.endsWith('\n\n帮我总结上面这段转发'));
  });

  it('degrades gracefully when merge_forward API is forbidden/unavailable and enforces item/char/cycle bounds', async (t) => {
    const warnLogs: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const inboundReceived: ImInboundMessage[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-mf-fail', expire: 7200 });
      }
      if (url.endsWith('/im/v1/messages/om_mf_403')) {
        return jsonRes({ code: 99991672, msg: 'missing im:message:readonly scope' }, 403);
      }
      if (url.endsWith('/im/v1/messages/om_mf_empty')) {
        return jsonRes({ code: 0, data: { items: [{ message_id: 'om_mf_empty', msg_type: 'merge_forward', body: { content: '{}' } }] } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const adapter = new FeishuAdapter({
      appId: 'cli_i5014',
      appSecret: 'sec_i5014',
      verificationToken: 'verify-tok-i5014',
      ownerOpenId: 'ou_owner_i5014',
      ackReactionEmoji: '',
      fetchImpl,
      log: (level, event, data) => {
        if (level === 'warn') warnLogs.push({ event, data });
      },
    });

    await adapter.start({
      onInbound: async (msg) => {
        inboundReceived.push(msg);
        return { inboxSeq: inboundReceived.length, syncSeq: inboundReceived.length };
      },
      resolveRoute: async () => ({ targetActorId: 'root', readUrgency: 'now' }),
    });
    t.after(() => adapter.stop());

    const r403 = await adapter.handleWebhook(
      {},
      makeRichWebhookBody({
        eventId: 'ev_mf_403',
        messageId: 'om_mf_403',
        messageType: 'merge_forward',
        content: '{}',
      }),
    );
    assert.equal(r403.ok, true);
    assert.equal(inboundReceived.at(-1)!.text, '[合并转发消息（暂无法展开子消息内容）]');
    assert.ok(warnLogs.some((w) => w.event === 'feishu.inbound_merge_forward.fetch_failed'));

    const rEmpty = await adapter.handleWebhook(
      {},
      makeRichWebhookBody({
        eventId: 'ev_mf_empty',
        messageId: 'om_mf_empty',
        messageType: 'merge_forward',
        content: 'Merged and Forwarded Message',
      }),
    );
    assert.equal(rEmpty.ok, true);
    assert.equal(inboundReceived.at(-1)!.text, '[合并转发消息（暂无法展开子消息内容）]');

    // Direct parser unit checks: inline items, bounds, cycle guard, and card extraction
    const inlineExpanded = extractFeishuMessageText(
      'merge_forward',
      JSON.stringify({
        items: [
          { msg_type: 'text', sender: { name: '张三' }, body: { content: JSON.stringify({ text: '第一条' }) } },
          { msg_type: 'audio', sender: { name: '李四' }, body: { content: JSON.stringify({ duration: 5200 }) } },
        ],
      }),
      undefined,
    );
    assert.match(inlineExpanded, /\[合并转发消息（共 2 条）\]/);
    assert.match(inlineExpanded, /- 张三: 第一条/);
    assert.match(inlineExpanded, /- 李四: \[语音消息 5s\]/);

    assert.equal(extractFeishuMessageText('merge_forward', '{}', undefined), '[合并转发消息（暂无法展开子消息内容）]');

    // Cycle & maxItems/maxChars bounds
    const cyclicItems: FeishuApiMessageItem[] = [
      { message_id: 'a', upper_message_id: 'b', msg_type: 'merge_forward', body: { content: '{}' } },
      { message_id: 'b', upper_message_id: 'a', msg_type: 'merge_forward', body: { content: '{}' } },
    ];
    const cyclicOut = formatFeishuMergeForwardSummary(cyclicItems, 'root');
    assert.ok(cyclicOut !== null);

    const manyItems: FeishuApiMessageItem[] = Array.from({ length: 12 }, (_, i) => ({
      message_id: `m_${i}`,
      upper_message_id: 'mf_cap',
      msg_type: 'text',
      create_time: String(1700000000000 + i * 1000),
      sender: { name: `U${i}` },
      body: { content: JSON.stringify({ text: `消息内容 #${i}` }) },
    }));
    const capped = formatFeishuMergeForwardSummary(manyItems, 'mf_cap', { maxItems: 5 });
    assert.ok(capped);
    assert.match(capped, /\[合并转发消息（共 12 条）\]/);
    assert.match(capped, /已省略剩余 7 条消息/);

    // Helper coverage: downgraded Feishu API card & summary & quote truncation
    assert.equal(
      extractInteractiveCardText({
        title: '旧版卡片',
        elements: [[{ tag: 'text', text: '内容 ' }, { tag: 'a', text: '链接', href: 'https://example.com' }]],
      }),
      '旧版卡片\n内容 [链接](https://example.com)',
    );
    assert.equal(
      extractFeishuMessageSummary({
        msg_type: 'media',
        body: { content: JSON.stringify({ file_name: 'demo.mp4' }) },
      }),
      '[视频消息: demo.mp4]',
    );
    assert.match(
      formatFeishuQuotedContext({ messageId: 'm1', summary: 'x'.repeat(200) }, { maxChars: 60 }),
      /…（引用内容过长已截断）/,
    );
  });
});

describe('Outbound deliverable Markdown links and unbanged [[...]] wiki-link cleanup', () => {
  it('extracts plain Markdown relative deliverable links and strips/replaces unbanged [[deliverables/...|title]] with readable titles while preserving security guards', () => {
    const base = mkTmp('leaf-i5014-links-');
    const workRoot = path.join(base, 'projects');
    const masterDir = path.join(workRoot, 'Master');
    const delivDir = path.join(masterDir, 'deliverables', 'I5005');
    const outsideFile = path.join(base, 'outside.html');
    fs.mkdirSync(delivDir, { recursive: true });

    const htmlReport = path.join(delivDir, 'report.html');
    const mdSummary = path.join(delivDir, 'summary.md');
    const envFile = path.join(delivDir, '.env');
    fs.writeFileSync(htmlReport, '<!doctype html><h1>架构体检简报</h1>', 'utf8');
    fs.writeFileSync(mdSummary, '# 总结报告\n', 'utf8');
    fs.writeFileSync(envFile, 'SECRET=1\n', 'utf8');
    fs.writeFileSync(outsideFile, '<h1>OUTSIDE</h1>', 'utf8');

    try {
      // 1. Line containing ONLY a standard Markdown relative deliverable link (previously short-circuited at line 706)
      const mdOnly = extractAndStripEmbeddedLocalMedia(
        '请查阅 [架构体检简报](deliverables/I5005/report.html) 了解详情。',
        { uploadRoots: [workRoot] },
      );
      assert.deepEqual(
        mdOnly.attachments.map((a) => ({ kind: a.kind, name: a.name, localPath: a.localPath })),
        [{ kind: 'file', name: 'report.html', localPath: htmlReport }],
      );
      assert.equal(mdOnly.cleanedText, '请查阅 架构体检简报 了解详情。');

      // 1b. Empty link label falls back to filename; nested brackets in label work cleanly
      const mdSpecial = extractAndStripEmbeddedLocalMedia(
        '附件：[](deliverables/I5005/report.html) 与 [架构体检简报 [终版]](deliverables/I5005/summary.md)',
        { uploadRoots: [workRoot] },
      );
      assert.equal(mdSpecial.attachments.length, 2);
      assert.equal(mdSpecial.cleanedText, '附件：report.html 与 架构体检简报 [终版]');

      // 2. Unbanged wiki-link with alias `[[deliverables/I42/report.html|架构体检简报]]`
      // and without alias `[[deliverables/I42/summary.md]]`
      const wikiUnbanged = extractAndStripEmbeddedLocalMedia(
        '已生成 [[deliverables/I5005/report.html|架构体检简报]] 及 [[deliverables/I5005/summary.md]]，请查收。',
        { uploadRoots: [workRoot] },
      );
      assert.deepEqual(
        wikiUnbanged.attachments.map((a) => a.localPath),
        [htmlReport, mdSummary],
      );
      assert.equal(wikiUnbanged.cleanedText, '已生成 架构体检简报 及 summary.md，请查收。');
      assert.ok(!wikiUnbanged.cleanedText.includes('[['), 'must not leave raw [[...]] markers');

      // 2b. Unbanged wiki-link with bracket-ending alias
      const wikiBracketAlias = extractAndStripEmbeddedLocalMedia(
        '报告：[[deliverables/I5005/report.html|体检简报[P0]]]',
        { uploadRoots: [workRoot] },
      );
      assert.equal(wikiBracketAlias.attachments.length, 1);
      assert.equal(wikiBracketAlias.cleanedText, '报告：体检简报[P0]');

      // 3. Issue references, external URLs, code spans/fences, traversal, sensitive files, missing files stay untouched
      const protectedInput = [
        '关联工单 [[I5005]] 与 [[I5005|架构体检]]',
        '外链 [控制台](https://console.example.com/deliverables/I5005/report.html)',
        '行内代码 `[架构体检简报](deliverables/I5005/report.html)` 与 `[[deliverables/I5005/report.html|简报]]`',
        '越界 [坏链](deliverables/../../outside.html) 与 [密钥](deliverables/I5005/.env) 与 [缺失](deliverables/I5005/missing.html)',
        '```md',
        '[架构体检简报](deliverables/I5005/report.html)',
        '[[deliverables/I5005/report.html|架构体检简报]]',
        '```',
      ].join('\n');
      const protectedRes = extractAndStripEmbeddedLocalMedia(protectedInput, { uploadRoots: [workRoot] });
      assert.deepEqual(protectedRes.attachments, []);
      assert.equal(protectedRes.cleanedText, protectedInput);

      // 4. Symlinks inside deliverables/ are still rejected for plain Markdown links too
      if (process.platform !== 'win32') {
        const symLink = path.join(delivDir, 'escape-link.html');
        fs.symlinkSync(outsideFile, symLink);
        const symText = '[逃逸](deliverables/I5005/escape-link.html)';
        const symRes = extractAndStripEmbeddedLocalMedia(symText, { uploadRoots: [workRoot] });
        assert.deepEqual(symRes.attachments, []);
        assert.equal(symRes.cleanedText, symText);
      }

      // 5. Pathological nested `[` + `](/a` input remains O(N) (< 100ms)
      const pathological = `${'['.repeat(2000)}${'](/a'.repeat(2000)})`;
      const t0 = performance.now();
      const pathRes = extractAndStripEmbeddedLocalMedia(pathological, { uploadRoots: [workRoot] });
      const elapsedMs = performance.now() - t0;
      assert.deepEqual(pathRes.attachments, []);
      assert.ok(elapsedMs < 100, `pathological plain-link scan took ${elapsedMs.toFixed(2)}ms (expected < 100ms)`);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('FeishuAdapter.send uploads attachments from both [title](deliverables/...) and [[deliverables/...|title]] and sends clean readable prose', async (t) => {
    const base = mkTmp('leaf-i5014-send-');
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));

    const workRoot = path.join(base, 'projects');
    const delivDir = path.join(workRoot, 'Master', 'deliverables', 'I5005');
    fs.mkdirSync(delivDir, { recursive: true });
    fs.writeFileSync(path.join(delivDir, 'report.html'), '<!doctype html><h1>架构体检简报</h1>', 'utf8');
    fs.writeFileSync(path.join(delivDir, 'summary.md'), '# 总结报告\n', 'utf8');

    const uploads: string[] = [];
    const sentMessages: Array<{ msg_type: string; content: string }> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-send', expire: 7200 });
      }
      if (url.includes('/im/v1/files')) {
        uploads.push(url);
        return jsonRes({ code: 0, data: { file_key: `file_k_${uploads.length}` } });
      }
      if (url.includes('/im/v1/messages')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { msg_type: string; content: string };
        sentMessages.push(body);
        return jsonRes({ code: 0, data: { message_id: `om_out_${sentMessages.length}` } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const adapter = new FeishuAdapter({
      appId: 'cli_i5014',
      appSecret: 'sec_i5014',
      uploadRoots: [workRoot],
      consoleBaseUrl: 'https://console.leaf.test',
      fetchImpl,
    });

    const receipt = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_i5014',
      text: '[[I5005]] 交付完成：请查收 [架构体检简报](deliverables/I5005/report.html) 与 [[deliverables/I5005/summary.md|总结报告]]。',
    });

    assert.equal(receipt.ok, true);
    assert.equal(uploads.length, 2, 'both markdown link and unbanged wiki-link deliverables must be uploaded');
    assert.equal(sentMessages.length, 3, 'must send 1 cleaned prose post + 2 file messages');
    assert.equal(sentMessages[0]!.msg_type, 'post');

    const postContent = JSON.parse(sentMessages[0]!.content) as {
      zh_cn: { content: Array<Array<{ tag: string; text: string }>> };
    };
    const sentText = postContent.zh_cn.content[0]![0]!.text;
    assert.equal(
      sentText,
      '[I5005](https://console.leaf.test/issue/I5005) 交付完成：请查收 架构体检简报 与 总结报告。',
    );
    assert.ok(!sentText.includes('deliverables/I5005/'));
    assert.ok(!sentText.includes('[['));
    assert.equal(sentMessages[1]!.msg_type, 'file');
    assert.equal(sentMessages[2]!.msg_type, 'file');
  });
});

describe('resolveQuotedContext downloads quoted file, media, audio, and post {tag:"media"} resources', () => {
  const SAMPLE_LOG = Buffer.from('2026-12-22 ERROR ECONNREFUSED 127.0.0.1:5432\n', 'utf8');
  const SAMPLE_MP4 = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
  ]);
  const SAMPLE_OGG = Buffer.from([
    0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00,
  ]);

  it('extractFeishuMessageSummary renders downloaded file/media/audio/post-media links and degrades cleanly without downloads', () => {
    const fileUrl = `/api/attachments/om_f_err.log?download=${'c'.repeat(64)}`;
    const fileMap = new Map([
      ['fk_log', { kind: 'file' as const, type: 'file' as const, name: 'err.log', url: fileUrl }],
    ]);
    assert.equal(
      extractFeishuMessageSummary(
        { msg_type: 'file', body: { content: JSON.stringify({ file_key: 'fk_log', file_name: 'err.log' }) } },
        { inlineImages: fileMap },
      ),
      `[file: err.log](${fileUrl})`,
    );
    assert.equal(fileMap.size, 0);
    assert.equal(
      extractFeishuMessageSummary({
        msg_type: 'file',
        body: { content: JSON.stringify({ file_key: 'fk_log', file_name: 'err.log' }) },
      }),
      '[文件: err.log]',
    );

    const mediaUrl = `/api/attachments/om_m_demo.mp4?download=${'d'.repeat(64)}`;
    const mediaMap = new Map([
      ['fk_vid', { kind: 'file' as const, type: 'file' as const, name: 'demo.mp4', url: mediaUrl }],
    ]);
    assert.equal(
      extractFeishuMessageSummary(
        { msg_type: 'media', body: { content: JSON.stringify({ file_key: 'fk_vid', file_name: 'demo.mp4' }) } },
        { inlineImages: mediaMap },
      ),
      `[file: demo.mp4](${mediaUrl})`,
    );

    const audioUrl = `/api/attachments/om_a_fk_aud.ogg?download=${'e'.repeat(64)}`;
    const audioMap = new Map([
      ['fk_aud', { kind: 'file' as const, type: 'file' as const, name: 'fk_aud.ogg', url: audioUrl }],
    ]);
    assert.equal(
      extractFeishuMessageSummary(
        { msg_type: 'audio', body: { content: JSON.stringify({ file_key: 'fk_aud', duration: 6400 }) } },
        { inlineImages: audioMap },
      ),
      `[语音消息 6s] [file: fk_aud.ogg](${audioUrl})`,
    );
  });

  it('downloads quoted file, media, audio, and post {tag:"media"} resources end-to-end (webhook & poll) and degrades cleanly on download failure', async (t) => {
    const tmpDir = mkTmp('leaf-i5033-quote-media-');
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const resourceCalls: Array<{ messageId: string; fileKey: string; type: string }> = [];
    const warnLogs: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const inboundReceived: ImInboundMessage[] = [];
    let failQuotedFile = false;
    let pollItems: Array<Record<string, unknown>> = [];

    const fixtures = new Map<string, FeishuApiMessageItem[]>([
      [
        'om_q_file',
        [
          {
            message_id: 'om_q_file',
            msg_type: 'file',
            sender: { id: 'ou_colleague_ops', sender_type: 'user' },
            body: { content: JSON.stringify({ file_key: 'fk_err_log', file_name: 'error.log' }) },
          },
        ],
      ],
      [
        'om_q_media',
        [
          {
            message_id: 'om_q_media',
            msg_type: 'media',
            sender: { id: 'ou_colleague_qa', sender_type: 'user' },
            body: { content: JSON.stringify({ file_key: 'fk_repro_mp4', file_name: 'repro.mp4', duration: 8000 }) },
          },
        ],
      ],
      [
        'om_q_audio',
        [
          {
            message_id: 'om_q_audio',
            msg_type: 'audio',
            sender: { id: 'ou_colleague_pm', sender_type: 'user' },
            body: { content: JSON.stringify({ file_key: 'fk_voice_ogg', duration: 6400 }) },
          },
        ],
      ],
      [
        'om_q_post_mixed',
        [
          {
            message_id: 'om_q_post_mixed',
            msg_type: 'post',
            sender: { id: 'ou_colleague_qa', sender_type: 'user' },
            body: {
              content: JSON.stringify({
                title: '录屏与截图',
                content: [
                  [
                    { tag: 'text', text: '见附图与视频：' },
                    { tag: 'img', image_key: 'img_q_1' },
                    { tag: 'media', file_key: 'fk_q_vid_1', file_name: 'step1.mp4' },
                  ],
                ],
              }),
            },
          },
        ],
      ],
    ]);

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-i5033-q', expire: 7200 });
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
        resourceCalls.push({ messageId, fileKey, type });
        if (fileKey === 'fk_err_log' && failQuotedFile) {
          return jsonRes({ code: 99991672, msg: 'no permission' }, 403);
        }
        if (type === 'image') {
          return new Response(new Uint8Array(SAMPLE_PNG), { status: 200, headers: { 'content-type': 'image/png' } });
        }
        if (fileKey === 'fk_err_log') {
          return new Response(new Uint8Array(SAMPLE_LOG), { status: 200, headers: { 'content-type': 'text/plain' } });
        }
        if (fileKey === 'fk_voice_ogg') {
          return new Response(new Uint8Array(SAMPLE_OGG), {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
          });
        }
        return new Response(new Uint8Array(SAMPLE_MP4), { status: 200, headers: { 'content-type': 'video/mp4' } });
      }
      const msgMatch = /\/im\/v1\/messages\/([^/?#]+)$/.exec(url);
      if (msgMatch) {
        const id = decodeURIComponent(msgMatch[1]!);
        return jsonRes({ code: 0, data: { items: fixtures.get(id) ?? [] } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const adapter = new FeishuAdapter({
      appId: 'cli_i5033_q',
      appSecret: 'sec_i5033_q',
      verificationToken: 'verify-tok-i5014',
      ownerOpenId: 'ou_owner_i5014',
      botOpenId: 'ou_bot_i5014',
      defaultChatId: 'oc_p2p_i5033',
      inboundMode: 'both',
      inboundInitialStartTimeSec: Math.floor(Date.now() / 1000) - 60,
      inboundPollMs: 60_000,
      ackReactionEmoji: '',
      attachmentsDir: path.join(tmpDir, 'att'),
      fetchImpl,
      log: (level, event, data) => {
        if (level === 'warn') warnLogs.push({ event, data });
      },
    });

    await adapter.start({
      onInbound: async (msg) => {
        inboundReceived.push(msg);
        return { inboxSeq: inboundReceived.length, syncSeq: inboundReceived.length };
      },
      resolveRoute: async () => ({ targetActorId: 'root', readUrgency: 'now' }),
    });
    t.after(() => adapter.stop());

    // 1. Webhook quoting historical `file` message -> downloads error.log & populates attachments
    const qFileRes = await adapter.handleWebhook(
      {},
      makeRichWebhookBody({
        eventId: 'ev_i5033_qf',
        messageId: 'om_i5033_qf_reply',
        parentId: 'om_q_file',
        content: JSON.stringify({ text: '帮我分析这份日志里的根因' }),
      }),
    );
    assert.equal(qFileRes.ok, true);
    const qFileMsg = inboundReceived.at(-1)!;
    assert.equal(qFileMsg.attachments?.length, 1);
    assert.equal(qFileMsg.attachments![0]!.name, 'error.log');
    assert.deepEqual(fs.readFileSync(qFileMsg.attachments![0]!.localPath!), SAMPLE_LOG);
    assert.match(qFileMsg.text, /> \[引用原消息\]（ou_colleague_ops）:/);
    assert.match(qFileMsg.text, /> \[file: error\.log\]\(\/api\/attachments\/.+\?download=[a-f0-9]{64}\)/);
    assert.ok(qFileMsg.text.endsWith('\n\n帮我分析这份日志里的根因'));
    assert.equal(qFileMsg.channelMeta?.quotedMessageType, 'file');

    // 2. Webhook quoting historical `media` (video) message
    const qMediaRes = await adapter.handleWebhook(
      {},
      makeRichWebhookBody({
        eventId: 'ev_i5033_qm',
        messageId: 'om_i5033_qm_reply',
        parentId: 'om_q_media',
        content: JSON.stringify({ text: '看下第 3 秒的闪退' }),
      }),
    );
    assert.equal(qMediaRes.ok, true);
    const qMediaMsg = inboundReceived.at(-1)!;
    assert.equal(qMediaMsg.attachments?.length, 1);
    assert.equal(qMediaMsg.attachments![0]!.name, 'repro.mp4');
    assert.deepEqual(fs.readFileSync(qMediaMsg.attachments![0]!.localPath!), SAMPLE_MP4);
    assert.match(qMediaMsg.text, /> \[file: repro\.mp4\]\(\/api\/attachments\//);

    // 3. Webhook quoting historical `audio` (voice) message
    const qAudioRes = await adapter.handleWebhook(
      {},
      makeRichWebhookBody({
        eventId: 'ev_i5033_qa',
        messageId: 'om_i5033_qa_reply',
        parentId: 'om_q_audio',
        content: JSON.stringify({ text: '把这条语音转成待办' }),
      }),
    );
    assert.equal(qAudioRes.ok, true);
    const qAudioMsg = inboundReceived.at(-1)!;
    assert.equal(qAudioMsg.attachments?.length, 1);
    assert.ok(qAudioMsg.attachments![0]!.localPath!.endsWith('.ogg'));
    assert.deepEqual(fs.readFileSync(qAudioMsg.attachments![0]!.localPath!), SAMPLE_OGG);
    assert.match(qAudioMsg.text, /> \[语音消息 6s\] \[file: .+\.ogg\]\(\/api\/attachments\//);

    // 4. Webhook quoting `post` containing both `{tag:"img"}` and `{tag:"media"}`
    const qPostRes = await adapter.handleWebhook(
      {},
      makeRichWebhookBody({
        eventId: 'ev_i5033_qp',
        messageId: 'om_i5033_qp_reply',
        parentId: 'om_q_post_mixed',
        content: JSON.stringify({ text: '按这条富文本里的图和视频排查' }),
      }),
    );
    assert.equal(qPostRes.ok, true);
    const qPostMsg = inboundReceived.at(-1)!;
    assert.equal(qPostMsg.attachments?.length, 2);
    assert.equal(qPostMsg.attachments![0]!.kind, 'image');
    assert.equal(qPostMsg.attachments![1]!.kind, 'file');
    assert.match(qPostMsg.text, /!\[.*\]\(\/api\/attachments\//);
    assert.match(qPostMsg.text, /\[file: step1\.mp4\]\(\/api\/attachments\//);

    // 5. Quoted `file` download fails (403) -> degrades cleanly to [文件: error.log], health stays ready
    failQuotedFile = true;
    const qFailRes = await adapter.handleWebhook(
      {},
      makeRichWebhookBody({
        eventId: 'ev_i5033_qf_fail',
        messageId: 'om_i5033_qf_fail_reply',
        parentId: 'om_q_file',
        content: JSON.stringify({ text: '再看下日志' }),
      }),
    );
    assert.equal(qFailRes.ok, true);
    const qFailMsg = inboundReceived.at(-1)!;
    assert.equal(qFailMsg.attachments, undefined);
    assert.match(qFailMsg.text, /> \[文件: error\.log\]/);
    assert.equal(adapter.health().status, 'ready');
    assert.equal(adapter.health().detail, undefined);
    assert.ok(warnLogs.some((w) => w.event === 'feishu.inbound_quote.resource_download_failed'));

    // 6. Poll inbound quoting historical `file` message
    failQuotedFile = false;
    pollItems = [
      {
        message_id: 'om_i5033_poll_qf',
        chat_id: 'oc_p2p_i5033',
        chat_type: 'p2p',
        msg_type: 'text',
        create_time: String(Date.now()),
        parent_id: 'om_q_file',
        sender: { sender_type: 'user', id: 'ou_owner_i5014' },
        body: { content: JSON.stringify({ text: 'poll 模式下引用日志文件' }) },
      },
    ];
    const polled = await adapter.pollInboundOnce();
    assert.equal(polled, 1);
    const pollQuoted = inboundReceived.find((m) => m.externalMessageId === 'om_i5033_poll_qf')!;
    assert.equal(pollQuoted.attachments?.length, 1);
    assert.equal(pollQuoted.attachments![0]!.name, 'error.log');
    assert.match(pollQuoted.text, /> \[file: error\.log\]\(\/api\/attachments\//);

    assert.ok(
      resourceCalls.some((c) => c.messageId === 'om_q_file' && c.fileKey === 'fk_err_log' && c.type === 'file'),
    );
    assert.ok(
      resourceCalls.some((c) => c.messageId === 'om_q_media' && c.fileKey === 'fk_repro_mp4' && c.type === 'file'),
    );
    assert.ok(
      resourceCalls.some((c) => c.messageId === 'om_q_audio' && c.fileKey === 'fk_voice_ogg' && c.type === 'file'),
    );
    assert.ok(
      resourceCalls.some((c) => c.messageId === 'om_q_post_mixed' && c.fileKey === 'img_q_1' && c.type === 'image'),
    );
    assert.ok(
      resourceCalls.some((c) => c.messageId === 'om_q_post_mixed' && c.fileKey === 'fk_q_vid_1' && c.type === 'file'),
    );
  });
});
