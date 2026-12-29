import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it, type TestContext } from 'node:test';
import { ImStateStore, type ImInboundMessage } from '../../gateway/src/index.ts';
import { FeishuAdapter } from '../src/adapter.ts';
import { FeishuApiClient, FeishuApiError } from '../src/api-client.ts';
import { resolveFeishuConfig } from '../src/config.ts';
import { runFeishuInboundPollOnce } from '../src/poller.ts';
import { EventDeduplicator } from '../src/webhook.ts';
import {
  createTmpTracker,
  jsonRes,
  makeWebhookEvent as makeBaseWebhookEvent,
  testAdapterContext,
} from './helpers.ts';

const tmp = createTmpTracker();
const mkTmp = tmp.mkTmp;
afterEach(() => tmp.cleanup());

function makeWebhookEvent(opts: Parameters<typeof makeBaseWebhookEvent>[0]): string {
  return makeBaseWebhookEvent({
    token: opts.token ?? 'vtok_i4251',
    ...opts,
  });
}

describe('Feishu inbound poll missing chat_type fail-closed and knownGroupChatIds preservation', () => {
  it('preserves knownGroupChatIds across restart and enforces @bot gating when polled items omit chat_type', async () => {
    const dir = mkTmp('leaf-i4251-known-group-');
    const stateDbPath = path.join(dir, 'im-state.db');
    const dispatched: ImInboundMessage[] = [];
    const sentTargets: string[] = [];
    let chatInfoCalls = 0;
    let pollItems: Array<Record<string, unknown>> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/tenant_access_token/')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-i4251', expire: 7200 });
      }
      if (url.includes('/im/v1/chats/')) {
        chatInfoCalls += 1;
        return jsonRes({ code: 0, data: { chat_mode: 'group' } });
      }
      if (url.includes('/im/v1/messages?')) {
        return jsonRes({ code: 0, data: { has_more: false, items: pollItems } });
      }
      if (url.includes('/im/v1/messages')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { receive_id?: string };
        if (body.receive_id) sentTargets.push(body.receive_id);
        return jsonRes({ code: 0, data: { message_id: `om_out_${sentTargets.length}` } });
      }
      return jsonRes({ code: 0, data: {} });
    };

    // Boot 1: learn oc_owner_dm (p2p) and oc_work_group (group) via webhooks
    const a1 = new FeishuAdapter({
      appId: 'cli_i4251',
      appSecret: 'sec_i4251',
      verificationToken: 'vtok_i4251',
      ownerOpenId: 'ou_owner_1',
      botOpenId: 'ou_bot_self',
      defaultChatId: 'oc_work_group',
      inboundMode: 'both',
      inboundPollMs: 60_000,
      inboundInitialStartTimeSec: 1_700_000_000,
      ackReactionEmoji: '',
      stateDbPath,
      fetchImpl,
    });
    await a1.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        dispatched.push(msg);
        return { inboxSeq: dispatched.length, syncSeq: dispatched.length };
      },
    });
    await a1.handleWebhook(
      {},
      makeWebhookEvent({
        eventId: 'evt_dm_init',
        messageId: 'om_dm_init',
        chatId: 'oc_owner_dm',
        chatType: 'p2p',
        content: { text: 'dm hello' },
      }),
    );
    await a1.handleWebhook(
      {},
      makeWebhookEvent({
        eventId: 'evt_grp_init',
        messageId: 'om_grp_init',
        chatId: 'oc_work_group',
        chatType: 'group',
        content: { text: '普通群聊讨论' },
      }),
    );
    assert.equal(a1.getLastConversationId(), 'oc_owner_dm');
    await a1.stop();

    // Boot 2: poll oc_work_group where GET /im/v1/messages returns items WITHOUT chat_type
    const a2 = new FeishuAdapter({
      appId: 'cli_i4251',
      appSecret: 'sec_i4251',
      verificationToken: 'vtok_i4251',
      ownerOpenId: 'ou_owner_1',
      botOpenId: 'ou_bot_self',
      defaultChatId: 'oc_work_group',
      inboundMode: 'both',
      inboundPollMs: 60_000,
      inboundInitialStartTimeSec: 1_700_000_000,
      ackReactionEmoji: '',
      stateDbPath,
      fetchImpl,
    });
    await a2.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        dispatched.push(msg);
        return { inboxSeq: dispatched.length, syncSeq: dispatched.length };
      },
    });
    try {
      dispatched.length = 0;
      pollItems = [
        {
          message_id: 'om_poll_grp_plain',
          chat_id: 'oc_work_group',
          msg_type: 'text',
          create_time: '1700000010000',
          sender: { sender_type: 'user', id: 'ou_owner_1' },
          body: { content: JSON.stringify({ text: '未 @bot 的群发言' }) },
        },
        {
          message_id: 'om_poll_grp_colleague',
          chat_id: 'oc_work_group',
          msg_type: 'text',
          create_time: '1700000020000',
          sender: { sender_type: 'user', id: 'ou_owner_1' },
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_alice', user_id: 'u_alice' }, name: 'Alice' }],
          body: { content: JSON.stringify({ text: '@_user_1 看下文档' }) },
        },
        {
          message_id: 'om_poll_grp_bot',
          chat_id: 'oc_work_group',
          msg_type: 'text',
          create_time: '1700000030000',
          sender: { sender_type: 'user', id: 'ou_owner_1' },
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_self' }, name: 'Leaf' }],
          body: { content: JSON.stringify({ text: '@_user_1 检查服务状态' }) },
        },
      ];

      const delivered = await a2.pollInboundOnce();
      assert.equal(delivered, 1, 'only the @bot group message should be delivered');
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0]!.externalMessageId, 'om_poll_grp_bot');
      assert.equal(dispatched[0]!.text, '检查服务状态');
      assert.equal((dispatched[0]!.channelMeta as Record<string, unknown>).chatType, 'group');
      assert.equal(chatInfoCalls, 0, 'already-known group chat should not require extra /im/v1/chats call');
      assert.equal(
        a2.getLastConversationId(),
        'oc_owner_dm',
        'polling a known group chat must NEVER overwrite lastConversationId',
      );

      // Verify known_group_chat_ids persisted in SQLite still retains oc_work_group
      const checkStore = new ImStateStore(stateDbPath);
      try {
        const persistedGroups = checkStore.getPluginKv<string[]>('feishu', 'known_group_chat_ids');
        assert.ok(
          Array.isArray(persistedGroups) && persistedGroups.includes('oc_work_group'),
          'polling a known group chat must NEVER erase known_group_chat_ids',
        );
      } finally {
        checkStore.close();
      }
    } finally {
      await a2.stop();
    }
  });

  it('cold-start pure poll mode resolves brand-new group chat via GET /im/v1/chats/:chat_id, gates un-mentioned messages, and blocks DM hijacking', async () => {
    const dir = mkTmp('leaf-i4251-cold-group-');
    const stateDbPath = path.join(dir, 'im-state.db');
    const dispatched: ImInboundMessage[] = [];
    let chatInfoCalls = 0;

    const pollItems: Array<Record<string, unknown>> = [
      {
        message_id: 'om_cold_plain',
        chat_id: 'oc_brand_new_group',
        msg_type: 'text',
        create_time: '1700000010000',
        sender: { sender_type: 'user', id: 'ou_owner_1' },
        body: { content: JSON.stringify({ text: '大家晚上吃什么' }) },
      },
      {
        message_id: 'om_cold_at_bot',
        chat_id: 'oc_brand_new_group',
        msg_type: 'text',
        create_time: '1700000020000',
        sender: { sender_type: 'user', id: 'ou_owner_1' },
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_self' }, name: 'Leaf' }],
        body: { content: JSON.stringify({ text: '@_user_1 汇总今日进度' }) },
      },
    ];

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/tenant_access_token/')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-cold', expire: 7200 });
      }
      if (url.includes('/im/v1/chats/oc_brand_new_group')) {
        chatInfoCalls += 1;
        // Real Feishu returns chat_mode='group' and chat_type='private' for private groups
        return jsonRes({ code: 0, data: { chat_mode: 'group', chat_type: 'private' } });
      }
      if (url.includes('/im/v1/messages?')) {
        return jsonRes({ code: 0, data: { has_more: false, items: pollItems } });
      }
      return jsonRes({ code: 0, data: {} });
    };

    const adapter = new FeishuAdapter({
      appId: 'cli_i4251_cold',
      appSecret: 'sec_i4251_cold',
      ownerOpenId: 'ou_owner_1',
      botOpenId: 'ou_bot_self',
      defaultChatId: 'oc_brand_new_group',
      inboundMode: 'poll',
      inboundPollMs: 60_000,
      inboundInitialStartTimeSec: 1_700_000_000,
      ackReactionEmoji: '',
      stateDbPath,
      fetchImpl,
    });
    await adapter.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        dispatched.push(msg);
        return { inboxSeq: dispatched.length, syncSeq: dispatched.length };
      },
    });
    try {
      const count = await adapter.pollInboundOnce();
      assert.equal(count, 1);
      assert.equal(chatInfoCalls, 1);
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0]!.externalMessageId, 'om_cold_at_bot');
      assert.equal(adapter.getLastConversationId(), null, 'cold-start group poll must not set lastConversationId');

      // Second poll must reuse persisted/in-memory knownGroupChatIds without another /im/v1/chats call
      pollItems.push({
        message_id: 'om_cold_plain_2',
        chat_id: 'oc_brand_new_group',
        msg_type: 'text',
        create_time: '1700000030000',
        sender: { sender_type: 'user', id: 'ou_owner_1' },
        body: { content: JSON.stringify({ text: '又一条未 @bot 的群发言' }) },
      });
      assert.equal(await adapter.pollInboundOnce(), 0);
      assert.equal(chatInfoCalls, 1);
    } finally {
      await adapter.stop();
    }

    // Restart without defaultChatId: unaddressed outbound:user reply to oc_brand_new_group must be blocked
    const adapterAfterRestart = new FeishuAdapter({
      appId: 'cli_i4251_cold',
      appSecret: 'sec_i4251_cold',
      ownerOpenId: 'ou_owner_1',
      botOpenId: 'ou_bot_self',
      defaultChatId: null,
      ackReactionEmoji: '',
      stateDbPath,
      fetchImpl,
    });
    try {
      const blocked = await adapterAfterRestart.send({
        channel: 'feishu',
        conversationId: 'oc_brand_new_group',
        text: 'private web console output',
        idempotencyKey: 'outbound:user:4251',
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.error?.code, 'GROUP_OUTBOUND_BLOCKED');
    } finally {
      await adapterAfterRestart.stop();
    }
  });

  it('fails closed when chat_type is missing and GET /im/v1/chats/:chat_id permanently fails (403) or omits chat_mode, and in direct runFeishuInboundPollOnce', async () => {
    const warnings: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const dispatched: ImInboundMessage[] = [];
    let chatModeResponse: () => Response = () =>
      jsonRes({ code: 99991672, msg: 'Access denied: missing im:chat:readonly' }, 403);

    const makeAdapter = (chatId: string) =>
      new FeishuAdapter({
        appId: 'cli_i4251_fc',
        appSecret: 'sec_i4251_fc',
        ownerOpenId: 'ou_owner_1',
        botOpenId: 'ou_bot_self',
        defaultChatId: chatId,
        inboundMode: 'poll',
        inboundPollMs: 60_000,
        inboundInitialStartTimeSec: 1_700_000_000,
        ackReactionEmoji: '',
        log: (level, event, data) => {
          if (level === 'warn') warnings.push({ event, data });
        },
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes('/tenant_access_token/')) {
            return jsonRes({ code: 0, tenant_access_token: 'tok-fc', expire: 7200 });
          }
          if (url.includes('/im/v1/chats/')) {
            return chatModeResponse();
          }
          if (url.includes('/im/v1/messages?')) {
            return jsonRes({
              code: 0,
              data: {
                has_more: false,
                items: [
                  {
                    message_id: `om_unmentioned_${chatId}`,
                    chat_id: chatId,
                    msg_type: 'text',
                    create_time: '1700000010000',
                    sender: { sender_type: 'user', id: 'ou_owner_1' },
                    body: { content: JSON.stringify({ text: 'no mention' }) },
                  },
                  {
                    message_id: `om_mentioned_${chatId}`,
                    chat_id: chatId,
                    msg_type: 'text',
                    create_time: '1700000020000',
                    sender: { sender_type: 'user', id: 'ou_owner_1' },
                    mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_self' }, name: 'Leaf' }],
                    body: { content: JSON.stringify({ text: '@_user_1 run check' }) },
                  },
                ],
              },
            });
          }
          return jsonRes({ code: 0, data: {} });
        },
      });

    // 1. Permanent 403 -> fail closed (un-mentioned blocked, @bot delivered with chatType='unknown', no lastConversationId)
    const a403 = makeAdapter('oc_perm_403');
    await a403.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        dispatched.push(msg);
        return { inboxSeq: dispatched.length, syncSeq: dispatched.length };
      },
    });
    try {
      assert.equal(await a403.pollInboundOnce(), 1);
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0]!.externalMessageId, 'om_mentioned_oc_perm_403');
      assert.equal((dispatched[0]!.channelMeta as Record<string, unknown>).chatType, 'unknown');
      assert.equal(a403.getLastConversationId(), null);
      assert.ok(
        warnings.some((w) => w.event === 'feishu.chat_mode.fetch_failed' && w.data?.retryable === false),
        'permanent chat_mode lookup failure must emit structured warning',
      );
    } finally {
      await a403.stop();
    }

    // 2. HTTP 200 with only chat_type='private' (group visibility, NO chat_mode) -> must NOT treat as p2p
    dispatched.length = 0;
    chatModeResponse = () => jsonRes({ code: 0, data: { chat_type: 'private' } });
    const aPrivate = makeAdapter('oc_private_no_mode');
    await aPrivate.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        dispatched.push(msg);
        return { inboxSeq: dispatched.length, syncSeq: dispatched.length };
      },
    });
    try {
      assert.equal(await aPrivate.pollInboundOnce(), 1);
      assert.equal(dispatched[0]!.externalMessageId, 'om_mentioned_oc_private_no_mode');
      assert.equal((dispatched[0]!.channelMeta as Record<string, unknown>).chatType, 'unknown');
      assert.equal(aPrivate.getLastConversationId(), null);
    } finally {
      await aPrivate.stop();
    }

    // 3. Direct runFeishuInboundPollOnce without resolveChatType and missing chat_type -> fail closed & never call onConversationId
    const directConvCalls: string[] = [];
    const directInbound: ImInboundMessage[] = [];
    const cfg = resolveFeishuConfig({
      appId: 'cli_direct',
      appSecret: 'sec_direct',
      ownerOpenId: 'ou_owner_1',
      botOpenId: 'ou_bot_self',
      defaultChatId: 'oc_direct_unknown',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok-direct', expire: 7200 });
        }
        return jsonRes({
          code: 0,
          data: {
            has_more: false,
            items: [
              {
                message_id: 'om_direct_plain',
                chat_id: 'oc_direct_unknown',
                msg_type: 'text',
                create_time: '1700000010000',
                sender: { sender_type: 'user', id: 'ou_owner_1' },
                body: { content: JSON.stringify({ text: 'plain msg' }) },
              },
              {
                message_id: 'om_direct_bot',
                chat_id: 'oc_direct_unknown',
                msg_type: 'text',
                create_time: '1700000020000',
                sender: { sender_type: 'user', id: 'ou_owner_1' },
                mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_self' }, name: 'Leaf' }],
                body: { content: JSON.stringify({ text: '@_user_1 hi' }) },
              },
            ],
          },
        });
      },
    });
    let cursor = 1_700_000_000;
    const directDelivered = await runFeishuInboundPollOnce({
      channel: 'feishu',
      config: cfg,
      apiClient: new FeishuApiClient(cfg),
      dedup: new EventDeduplicator(100, 60_000),
      adapterCtx: {
        ...testAdapterContext,
        onInbound: async (msg) => {
          directInbound.push(msg);
          return { inboxSeq: directInbound.length, syncSeq: directInbound.length };
        },
      },
      getInboundStartTimeSec: () => cursor,
      setInboundStartTimeSec: (s) => {
        cursor = s;
      },
      buildInboundContent: async (_id, _type, raw) => ({ text: raw, attachments: [] }),
      onConversationId: (id) => directConvCalls.push(id),
      onEventAt: () => {},
      onInboundSuccess: () => {},
      onInboundError: () => {},
    });
    assert.equal(directDelivered, 1);
    assert.equal(directInbound[0]!.externalMessageId, 'om_direct_bot');
    assert.equal((directInbound[0]!.channelMeta as Record<string, unknown>).chatType, 'unknown');
    assert.deepEqual(directConvCalls, [], 'missing chat_type must never call onConversationId');
  });

  it('retries transient 503 on GET /im/v1/chats/:chat_id without dropping DM messages or negative-caching', async () => {
    let chatModeCalls = 0;
    const dispatched: ImInboundMessage[] = [];
    const warnings: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const now = 1_700_000_000_000;

    const adapter = new FeishuAdapter({
      appId: 'cli_i4251_retry',
      appSecret: 'sec_i4251_retry',
      ownerOpenId: 'ou_owner_1',
      defaultChatId: 'oc_transient_dm',
      inboundMode: 'poll',
      inboundPollMs: 60_000,
      inboundInitialStartTimeSec: 1_700_000_000,
      ackReactionEmoji: '',
      now: () => now,
      log: (level, event, data) => {
        if (level === 'warn') warnings.push({ event, data });
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok-tr', expire: 7200 });
        }
        if (url.includes('/im/v1/chats/oc_transient_dm')) {
          chatModeCalls += 1;
          if (chatModeCalls === 1) {
            return jsonRes({ code: 503, msg: 'upstream overloaded' }, 503);
          }
          return jsonRes({ code: 0, data: { chat_mode: 'p2p' } });
        }
        if (url.includes('/im/v1/messages?')) {
          return jsonRes({
            code: 0,
            data: {
              has_more: false,
              items: [
                {
                  message_id: 'om_dm_retry_1',
                  chat_id: 'oc_transient_dm',
                  msg_type: 'text',
                  create_time: '1700000015000',
                  sender: { sender_type: 'user', id: 'ou_owner_1' },
                  body: { content: JSON.stringify({ text: 'important dm' }) },
                },
              ],
            },
          });
        }
        return jsonRes({ code: 0, data: {} });
      },
    });
    await adapter.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        dispatched.push(msg);
        return { inboxSeq: dispatched.length, syncSeq: dispatched.length };
      },
    });
    try {
      // First poll: transient 503 on chat_mode lookup -> delivers 0, releases dedup, preserves cursor
      assert.equal(await adapter.pollInboundOnce(), 0);
      assert.equal(adapter.getInboundStartTimeSec(), 1_700_000_000);
      assert.ok(
        warnings.some((w) => w.event === 'feishu.chat_mode.fetch_failed' && w.data?.retryable === true),
      );

      // Second poll at the exact same timestamp (no negative cache!) -> recovers and delivers DM
      assert.equal(await adapter.pollInboundOnce(), 1);
      assert.equal(chatModeCalls, 2);
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0]!.externalMessageId, 'om_dm_retry_1');
      assert.equal(adapter.getLastConversationId(), 'oc_transient_dm');
      assert.equal(adapter.getInboundStartTimeSec(), 1_700_000_015);

      // Third poll uses cached p2p mode (no additional /im/v1/chats call)
      assert.equal(await adapter.pollInboundOnce(), 0);
      assert.equal(chatModeCalls, 2);
    } finally {
      await adapter.stop();
    }
  });
});

describe('Feishu getBotInfo single-flight AbortSignal isolation, transient retryability, and structured logs', () => {
  it('isolates per-caller AbortSignal and timeoutMs in single-flight getBotInfo without killing peer waiters or setting negative cache', async () => {
    let botInfoCalls = 0;
    let firstFetchAborted = false;
    let secondFetchAborted = false;
    let resolveSharedFetch!: (res: Response) => void;
    let resolveTimeoutFetch!: (res: Response) => void;
    const warnings: Array<{ event: string; data?: Record<string, unknown> }> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/tenant_access_token/')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-bot-sf', expire: 7200 });
      }
      if (url.includes('/bot/v3/info')) {
        botInfoCalls += 1;
        const callNum = botInfoCalls;
        return new Promise<Response>((resolve, reject) => {
          if (callNum === 1) {
            init?.signal?.addEventListener(
              'abort',
              () => {
                firstFetchAborted = true;
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
              },
              { once: true },
            );
            return;
          }
          if (callNum === 2) {
            resolveSharedFetch = resolve;
            init?.signal?.addEventListener(
              'abort',
              () => {
                secondFetchAborted = true;
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
              },
              { once: true },
            );
            return;
          }
          resolveTimeoutFetch = resolve;
          init?.signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        });
      }
      return jsonRes({ code: 0, data: {} });
    };

    const client = new FeishuApiClient(
      resolveFeishuConfig({
        appId: 'cli_i4267_sf',
        appSecret: 'sec_i4267_sf',
        requestTimeoutMs: 5_000,
        log: (level, event, data) => {
          if (level === 'warn') warnings.push({ event, data });
        },
        fetchImpl,
      }),
    );

    // 1. Sole waiter abort cancels underlying fetch, throws FEISHU_ABORTED, and does NOT negative-cache
    const acSole = new AbortController();
    const solePromise = client.getBotInfo({ signal: acSole.signal });
    await new Promise((r) => setTimeout(r, 15));
    acSole.abort();
    await assert.rejects(
      () => solePromise,
      (err: unknown) => err instanceof FeishuApiError && err.code === 'FEISHU_ABORTED' && err.retryable === false,
    );
    assert.equal(firstFetchAborted, true, 'sole waiter abort must cancel underlying fetch');

    // 2. Concurrent callers A & B share ONE inflight request: aborting caller A must NOT abort caller B!
    const acA = new AbortController();
    const callerA = client.getBotInfo({ signal: acA.signal });
    const callerB = client.getBotInfo();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(botInfoCalls, 2, 'sole waiter abort must not negative-cache; concurrent callers must coalesce');

    acA.abort();
    await assert.rejects(
      () => callerA,
      (err: unknown) => err instanceof FeishuApiError && err.code === 'FEISHU_ABORTED',
    );
    assert.equal(secondFetchAborted, false, 'aborting first caller must NOT abort shared fetch while peer waits');

    resolveSharedFetch(jsonRes({ code: 0, bot: { open_id: 'ou_bot_shared', app_name: 'LeafShared' } }));
    const infoB = await callerB;
    assert.deepEqual(infoB, { openId: 'ou_bot_shared', appName: 'LeafShared' });

    // 3. Per-caller short timeoutMs must NOT kill peer caller on a fresh client
    const client2 = new FeishuApiClient(
      resolveFeishuConfig({
        appId: 'cli_i4267_to',
        appSecret: 'sec_i4267_to',
        requestTimeoutMs: 5_000,
        log: (level, event, data) => {
          if (level === 'warn') warnings.push({ event, data });
        },
        fetchImpl,
      }),
    );
    const shortCaller = client2.getBotInfo({ timeoutMs: 25 });
    const patientCaller = client2.getBotInfo({ timeoutMs: 5_000 });
    await assert.rejects(
      () => shortCaller,
      (err: unknown) => err instanceof FeishuApiError && err.code === 'FEISHU_TIMEOUT' && err.retryable === true,
    );
    resolveTimeoutFetch(jsonRes({ code: 0, bot: { open_id: 'ou_bot_patient', app_name: 'LeafPatient' } }));
    assert.deepEqual(await patientCaller, { openId: 'ou_bot_patient', appName: 'LeafPatient' });
    assert.ok(
      warnings.some((w) => w.event === 'feishu.bot_info.fetch_failed' && w.data?.code === 'FEISHU_TIMEOUT'),
    );
  });

  it('logs warnings and never negative-caches transient getBotInfo errors (503/429/network/timeout/non-JSON), while bounded negative-caching permanent 403', async () => {
    let clock = 1_700_000_000_000;
    let botInfoCalls = 0;
    let mode: '503' | '429' | 'network' | 'timeout' | 'non-json' | '403' | 'ok' = '503';
    const warnings: Array<{ event: string; data?: Record<string, unknown> }> = [];

    const client = new FeishuApiClient(
      resolveFeishuConfig({
        appId: 'cli_i4267_err',
        appSecret: 'sec_i4267_err',
        requestTimeoutMs: 30,
        now: () => clock,
        log: (level, event, data) => {
          if (level === 'warn') warnings.push({ event, data });
        },
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes('/tenant_access_token/')) {
            return jsonRes({ code: 0, tenant_access_token: 'tok-err', expire: 7200 });
          }
          if (url.includes('/bot/v3/info')) {
            botInfoCalls += 1;
            if (mode === '503') return jsonRes({ code: 503, msg: 'service unavailable' }, 503);
            if (mode === '429') return jsonRes({ code: 99991400, msg: 'rate limited' }, 429);
            if (mode === 'network') throw new Error('ECONNRESET');
            if (mode === 'timeout') return new Promise<Response>(() => {});
            if (mode === 'non-json') return new Response('<html>502</html>', { status: 200 });
            if (mode === '403') return jsonRes({ code: 99991672, msg: 'Access denied' }, 403);
            return jsonRes({ code: 0, bot: { open_id: 'ou_bot_ok', app_name: 'Leaf' } });
          }
          return jsonRes({ code: 0, data: {} });
        },
      }),
    );

    // Transient failures must reject with retryable FeishuApiError, log warning, and NOT negative-cache
    for (const m of ['503', '429', 'network', 'timeout', 'non-json'] as const) {
      mode = m;
      const beforeWarn = warnings.length;
      await assert.rejects(
        () => client.getBotInfo(),
        (err: unknown) => err instanceof FeishuApiError && err.retryable === true,
        `mode=${m} must reject with retryable FeishuApiError`,
      );
      assert.equal(warnings.length, beforeWarn + 1, `mode=${m} must log exactly 1 structured warning`);
      assert.equal(warnings.at(-1)?.event, 'feishu.bot_info.fetch_failed');
      assert.equal(warnings.at(-1)?.data?.retryable, true);
    }
    assert.equal(botInfoCalls, 5, 'transient failures must never be negative-cached');

    // Permanent 403 logs retryable=false and applies bounded 5-minute negative cache
    mode = '403';
    assert.deepEqual(await client.getBotInfo(), { openId: null, appName: null });
    assert.equal(botInfoCalls, 6);
    assert.equal(warnings.at(-1)?.data?.retryable, false);
    assert.equal(warnings.at(-1)?.data?.httpStatus, 403);
    assert.equal(warnings.at(-1)?.data?.feishuCode, 99991672);

    // Within 5-minute cooldown, permanent failure hits negative cache
    mode = 'ok';
    assert.deepEqual(await client.getBotInfo(), { openId: null, appName: null });
    assert.equal(botInfoCalls, 6);

    // After cooldown expires, retries and caches success
    clock += 300_001;
    assert.deepEqual(await client.getBotInfo(), { openId: 'ou_bot_ok', appName: 'Leaf' });
    assert.equal(botInfoCalls, 7);
    assert.deepEqual(await client.getBotInfo(), { openId: 'ou_bot_ok', appName: 'Leaf' });
    assert.equal(botInfoCalls, 7);
  });

  it('does not silently swallow or permanently deduplicate group @bot commands on transient getBotInfo errors in BOTH webhook and poll paths', async () => {
    let botInfoAvailable = false;
    let botInfoCalls = 0;
    const dispatched: ImInboundMessage[] = [];
    const warnings: Array<{ event: string; data?: Record<string, unknown> }> = [];

    const pollItems: Array<Record<string, unknown>> = [
      {
        message_id: 'om_poll_grp_at_bot_1',
        chat_id: 'oc_grp_retry',
        msg_type: 'text',
        create_time: '1700000025000',
        sender: { sender_type: 'user', id: 'ou_owner_1' },
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_retry' }, name: 'Leaf' }],
        body: { content: JSON.stringify({ text: '@_user_1 执行巡检' }) },
      },
    ];

    const adapter = new FeishuAdapter({
      appId: 'cli_i4267_e2e',
      appSecret: 'sec_i4267_e2e',
      verificationToken: 'vtok_i4251',
      ownerOpenId: 'ou_owner_1',
      defaultChatId: 'oc_grp_retry',
      inboundMode: 'both',
      inboundPollMs: 60_000,
      inboundInitialStartTimeSec: 1_700_000_000,
      ackReactionEmoji: '',
      log: (level, event, data) => {
        if (level === 'warn') warnings.push({ event, data });
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok-e2e', expire: 7200 });
        }
        if (url.includes('/im/v1/chats/oc_grp_retry')) {
          return jsonRes({ code: 0, data: { chat_mode: 'group' } });
        }
        if (url.includes('/bot/v3/info')) {
          botInfoCalls += 1;
          if (!botInfoAvailable) {
            return jsonRes({ code: 503, msg: 'temporary upstream outage' }, 503);
          }
          return jsonRes({ code: 0, bot: { open_id: 'ou_bot_retry', app_name: 'Leaf' } });
        }
        if (url.includes('/im/v1/messages?')) {
          return jsonRes({ code: 0, data: { has_more: false, items: pollItems } });
        }
        return jsonRes({ code: 0, data: {} });
      },
    });
    await adapter.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        dispatched.push(msg);
        return { inboxSeq: dispatched.length, syncSeq: dispatched.length };
      },
    });

    try {
      // 1. Webhook group @bot during transient /bot/v3/info 503 -> returns 503 & releases dedup (NOT 200 ignored!)
      const webhookPayload = makeWebhookEvent({
        eventId: 'evt_grp_bot_retry',
        messageId: 'om_wh_grp_bot_retry',
        chatId: 'oc_grp_retry',
        chatType: 'group',
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_retry' }, name: 'Leaf' }],
        content: { text: '@_user_1 查看告警' },
      });
      const whFail = await adapter.handleWebhook({}, webhookPayload);
      assert.equal(whFail.ok, false);
      assert.equal(whFail.status, 503);
      assert.equal(whFail.code, 'BOT_INFO_UNAVAILABLE');
      assert.equal(dispatched.length, 0);
      assert.ok(warnings.some((w) => w.event === 'feishu.bot_info.fetch_failed'));
      assert.ok(warnings.some((w) => w.event === 'feishu.inbound.bot_info_unavailable'));

      // 2. Poll group @bot during transient /bot/v3/info 503 -> returns 0, releases dedup, holds cursor
      const pollFail = await adapter.pollInboundOnce();
      assert.equal(pollFail, 0);
      assert.equal(adapter.getInboundStartTimeSec(), 1_700_000_000, 'cursor must NOT advance past failed @bot check');
      assert.equal(dispatched.length, 0);

      // 3. Upstream /bot/v3/info recovers immediately (zero 5-minute negative cache!)
      botInfoAvailable = true;

      // 3a. Feishu retries exact same webhook event_id & message_id -> succeeds!
      const whRetry = await adapter.handleWebhook({}, webhookPayload);
      assert.equal(whRetry.ok, true);
      assert.equal(whRetry.status, 200);
      assert.equal(whRetry.deduplicated, undefined);
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0]!.externalMessageId, 'om_wh_grp_bot_retry');
      assert.equal(dispatched[0]!.text, '查看告警');

      // 3b. Next poll tick retries the polled group @bot message -> succeeds (and hits cached botInfo)!
      const callsAfterWhRecovery = botInfoCalls;
      const pollRetry = await adapter.pollInboundOnce();
      assert.equal(pollRetry, 1);
      assert.equal(botInfoCalls, callsAfterWhRecovery, 'cached botInfo should be reused without extra HTTP call');
      assert.equal(dispatched.length, 2);
      assert.equal(dispatched[1]!.externalMessageId, 'om_poll_grp_at_bot_1');
      assert.equal(dispatched[1]!.text, '执行巡检');
      assert.equal(adapter.getInboundStartTimeSec(), 1_700_000_025);
      assert.equal(adapter.getLastConversationId(), null, 'group chat must never pollute lastConversationId');
    } finally {
      await adapter.stop();
    }
  });
});


describe('Feishu delivery and post-message regressions', () => {
  function tempDir(t: TestContext) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-delivery-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }
  
  function mockApi(request: (url: string) => Response) {
    return {
      appId: 'cli_test', appSecret: 'test',
      fetchImpl: async (input) => String(input).includes('/auth/v3/')
        ? Response.json({ code: 0, tenant_access_token: 'token', expire: 7200 })
        : request(String(input)),
    } satisfies Parameters<typeof resolveFeishuConfig>[0];
  }
  
  it('only confirmed webhook or fallback delivery starts the cooldown', async () => {
    const alertWebhookUrl = 'https://example.invalid/webhook';
    const alert = { severity: 'error', title: 'test', source: 'test', cooldownMs: 60000 } as const;
    let calls = 0;
    const adapter = new FeishuAdapter({
      alertWebhookUrl, alertChatId: 'oc_test',
      ...mockApi(url => {
        calls++;
        return url === alertWebhookUrl ? new Response('<html>unavailable</html>')
          : Response.json({ code: 0, data: { message_id: 'fallback' } });
      }),
    });
    assert.deepEqual(await adapter.sendSystemAlert(alert), { ok: true, target: 'chat_id', externalMessageId: 'fallback' });
    assert.equal((await adapter.sendSystemAlert(alert)).deduplicated, true);
    assert.equal(calls, 2);
  
    for (const success of [{ code: 0 }, { StatusCode: 0 }]) {
      const bodies = ['<html>unavailable</html>', '{}', 'null', '{"code":"0"}', '{"code":0,"StatusCode":1}', JSON.stringify(success)];
      const webhook = new FeishuAdapter({ alertWebhookUrl, ...mockApi(() => new Response(bodies.shift())) });
      for (let i = 0; i < 5; i++) assert.equal((await webhook.sendSystemAlert(alert)).ok, false);
      assert.deepEqual(await webhook.sendSystemAlert(alert), { ok: true, target: 'webhook' });
      assert.equal((await webhook.sendSystemAlert(alert)).deduplicated, true);
    }
  });
  
  it('explicit JSON attachments retain business codes, even the token expiry code', async t => {
    const attachmentsDir = tempDir(t);
    for (const code of [1, 99991663]) {
      const body = JSON.stringify({ code, items: [1, 2] });
      let calls = 0;
      const client = new FeishuApiClient(resolveFeishuConfig({
        attachmentsDir, ...mockApi(() => {
          calls++;
          return new Response(body, { headers: {
            'content-type': 'application/json', 'content-disposition': 'attachment; filename=report.json',
          } });
        }),
      }));
      const file = await client.downloadMessageResource('om_test', 'fk_' + code, 'file', 'report.json');
      assert.ok(file?.localPath);
      assert.equal(fs.readFileSync(file.localPath, 'utf8'), body);
      assert.equal(calls, 1);
    }
  });
  
  it('send reports permanent file rejection and preserves transient retries and token refresh', async t => {
    const dir = tempDir(t);
    const localPath = path.join(dir, 'report.json');
    fs.writeFileSync(localPath, '{}');
    let status = 400;
    let uploads = 0;
    const adapter = new FeishuAdapter({
      uploadRoots: [dir],
      ...mockApi(url => {
        if (!url.includes('/im/v1/files')) return Response.json({ code: 0, data: { message_id: 'sent' } });
        uploads++;
        if (!status) throw new TypeError('connection reset');
        if (status === 401) {
          status = 200;
          return Response.json({ code: 99991663 });
        }
        return status === 200 ? Response.json({ code: 0, data: { file_key: 'fk_test' } })
          : Response.json({ code: 123, msg: 'invalid file' }, { status });
      }),
    });
    const send = () => adapter.send({
      channel: 'feishu', conversationId: 'oc_test', text: '',
      attachments: [{ kind: 'file', name: 'report.json', localPath }],
    });
    const rejected = await send();
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error?.code, 'FEISHU_MEDIA_UPLOAD_ERROR');
    assert.equal(rejected.error.retryable, false);
    assert.match(rejected.error.message, /http=400.*invalid file/);
    assert.equal(uploads, 1);
    for (status of [0, 408, 429, 503]) assert.equal((await send()).error?.retryable, true);
    status = 401;
    uploads = 0;
    assert.equal((await send()).ok, true);
    assert.equal(uploads, 2);
  });
  
  it('idle poll skips committed attachments beyond TTL and restart, retries failures and accepts same-second arrivals', async t => {
    const dir = tempDir(t);
    let now = 1700000000555;
    const ids = ['m'];
    let downloads = 0;
    const received: string[] = [];
    const start = async () => {
      const adapter = new FeishuAdapter({
        ownerOpenId: 'ou_test', defaultChatId: 'oc_test', inboundMode: 'poll', inboundPollMs: 60000,
        ackReactionEmoji: '', now: () => now, attachmentsDir: dir, stateDbPath: path.join(dir, 'state.db'),
        ...mockApi(url => {
          if (url.includes('/im/v1/chats/')) {
            return Response.json({ code: 0, data: { chat_mode: 'p2p' } });
          }
          if (url.includes('/resources/')) {
            downloads++;
            return new Response('attachment');
          }
          const startSec = Number(new URL(url).searchParams.get('start_time'));
          return Response.json({ code: 0, data: { items: startSec > 1700000000 ? [] : ids.map(id => ({
            message_id: id, create_time: '1700000000555', msg_type: 'file',
            sender: { sender_type: 'user', id: 'ou_test' },
            body: { content: JSON.stringify({ file_key: 'fk_' + id, file_name: 'test.txt' }) },
          })) } });
        }),
      });
      await adapter.start({
        ...testAdapterContext,
        onInbound: async message => {
          received.push(message.externalMessageId);
          if (received.length === 2) throw new Error('temporary failure');
          return { inboxSeq: 1, syncSeq: 1 };
        },
      });
      return adapter;
    };
    let adapter = await start();
    t.after(async () => adapter.stop());
    assert.equal(await adapter.pollInboundOnce(), 1);
    now += 500;
    assert.equal(await adapter.pollInboundOnce(), 0);
    now += 28_800_001;
    assert.equal(await adapter.pollInboundOnce(), 0);
    await adapter.stop();
    adapter = await start();
    assert.equal(await adapter.pollInboundOnce(), 0);
    assert.equal(downloads, 1);
    ids.push('late');
    assert.equal(await adapter.pollInboundOnce(), 0);
    assert.equal(await adapter.pollInboundOnce(), 1);
    assert.deepEqual(received, ['m', 'late', 'late']);
    assert.equal(downloads, 3);
  });
  
  for (const wrapped of [false, true]) {
    it(`poll and webhook preserve links in ${wrapped ? 'localized' : 'direct'} posts`, async t => {
      const dir = tempDir(t);
      const post = {
        title: '资料',
        content: [[
          { tag: 'text', text: '比较' },
          { tag: 'a', text: '方案', href: 'https://example.org/A' },
          { tag: 'text', text: '和' },
          { tag: 'a', text: '方案', href: 'https://example.org/B' },
          { tag: 'text', text: '的区别' },
        ], [
          { tag: 'a', text: '', href: 'https://example.org/C' },
          { tag: 'a', href: 'https://example.org/D' },
          { tag: 'a', text: 'https://example.org/E', href: 'https://example.org/E' },
          { tag: 'text', text: '供参考' },
        ]],
      };
      const content = JSON.stringify(wrapped ? { zh_cn: post } : post);
      const expected = '资料\n比较[方案](https://example.org/A)和[方案](https://example.org/B)的区别\n'
        + '<https://example.org/C><https://example.org/D><https://example.org/E>供参考';
      const received: string[] = [];
      const adapter = new FeishuAdapter({
        ownerOpenId: 'ou_test', defaultChatId: 'oc_test', inboundMode: 'both', inboundPollMs: 60000,
        verificationToken: 'test', ackReactionEmoji: '', stateDbPath: path.join(dir, 'state.db'),
        ...mockApi(url => url.includes('/im/v1/chats/')
          ? Response.json({ code: 0, data: { chat_mode: 'p2p' } })
          : Response.json({ code: 0, data: { items: [{
          message_id: 'om_poll', create_time: String(Date.now()), msg_type: 'post',
          sender: { sender_type: 'user', id: 'ou_test' }, body: { content },
        }] } })),
      });
      t.after(() => adapter.stop());
      await adapter.start({
        ...testAdapterContext,
        onInbound: async message => {
          received.push(message.text);
          return { inboxSeq: 1, syncSeq: 1 };
        },
      });
      assert.equal(await adapter.pollInboundOnce(), 1);
      const result = await adapter.handleWebhook({}, JSON.stringify({
        schema: '2.0',
        header: { event_id: 'evt_post', event_type: 'im.message.receive_v1', create_time: String(Date.now()), token: 'test' },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_test' } },
          message: { message_id: 'om_hook', chat_id: 'oc_test', chat_type: 'p2p', message_type: 'post', content },
        },
      }));
      assert.equal(result.status, 200);
      assert.deepEqual(received, [expected, expected]);
    });
  }
  
  it('post images stay under their original headings and between inline text nodes', async t => {
    const adapter = new FeishuAdapter({
      appId: 'cli_test', appSecret: 'test', verificationToken: 'test', ownerOpenId: 'ou_test',
      stateDbPath: path.join(tempDir(t), 'state.db'),
    });
    t.after(() => adapter.stop());
    adapter.downloadMessageResource = async (_, fileKey, kind) => fileKey === 'missing'
      ? null : { kind, fileKey, name: fileKey + '.png', localPath: '/tmp/' + fileKey + '.png' };
    let seq = 0;
    const normalize = async (post: object) => {
      seq += 1;
      const message = await adapter.normalizeWebhook({}, JSON.stringify({
        schema: '2.0',
        header: { event_id: 'evt_post_' + seq, event_type: 'im.message.receive_v1', create_time: String(Date.now()), token: 'test' },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_test' } },
          message: { message_id: 'om_hook_' + seq, chat_id: 'oc_test', chat_type: 'p2p',
            message_type: 'post', content: JSON.stringify(post) },
        },
      }));
      assert.ok(message);
      return message;
    };
    const img = (image_key: string) => ({ tag: 'img', image_key });
    const text = (text: string) => ({ tag: 'text', text });
    const allow = [text('允许发布')];
    const deny = [text('禁止发布')];
    const a = [img('A')], b = [img('B')], c = [img('C')];
    const link = (key: string) => `![${key}.png](/api/attachments/${key}.png)`;
    const first = await normalize({ content: [allow, a, deny, b, c] });
    const second = await normalize({ content: [allow, a, b, deny, c] });
    assert.equal(first.text, ['允许发布', link('A'), '禁止发布', link('B'), link('C')].join('\n'));
    assert.equal(second.text, ['允许发布', link('A'), link('B'), '禁止发布', link('C')].join('\n'));
    assert.deepEqual(first.attachments?.map(att => att.fileKey), ['A', 'B', 'C']);
    assert.deepEqual(second.attachments, first.attachments);
  
    const partial = await normalize({ zh_cn: { content: [
      [text('前'), img('missing'), text('中'), img('A'), text('后')], a,
    ] } });
    assert.equal(partial.text, `前中${link('A')}后\n\n[附件下载失败 (image): missing]`);
    assert.deepEqual(partial.attachments?.map(att => att.fileKey), ['A']);
  });
});

describe('Phase 0 Wave 2 Part C: Feishu message loss & .json attachment regressions', () => {
  it('C.1: postMessage, requestJson, and fetchMessagesPage reject HTTP 200 non-JSON, missing code, and missing message_id', async () => {
    let mode: 'html' | 'emptyObj' | 'noMsgId' = 'html';
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-1', expire: 7200 });
      }
      if (mode === 'html') {
        return new Response('<html>502 Bad Gateway</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (mode === 'emptyObj') {
        return jsonRes({});
      }
      return jsonRes({ code: 0, data: {} });
    };

    const client = new FeishuApiClient(
      resolveFeishuConfig({ appId: 'cli_1', appSecret: 'sec_1', fetchImpl }),
    );

    mode = 'html';
    const rHtml = await client.postMessage('oc_1', 'text', '{"text":"hi"}');
    assert.equal(rHtml.ok, false);
    assert.equal(rHtml.error?.code, 'FEISHU_INVALID_JSON');

    await assert.rejects(() => client.addMessageReaction('om_1', 'EYES'), /non-JSON/i);
    const pageHtml = await client.fetchMessagesPage('oc_1', 1000, false);
    assert.notEqual(pageHtml.data.code, 0);

    mode = 'emptyObj';
    const rEmpty = await client.postMessage('oc_1', 'text', '{"text":"hi"}');
    assert.equal(rEmpty.ok, false);
    assert.equal(rEmpty.error?.code, 'FEISHU_MISSING_CODE');
    await assert.rejects(() => client.addMessageReaction('om_1', 'EYES'), /code=undefined/);

    mode = 'noMsgId';
    const rNoId = await client.postMessage('oc_1', 'text', '{"text":"hi"}');
    assert.equal(rNoId.ok, false);
    assert.equal(rNoId.error?.code, 'FEISHU_MISSING_MESSAGE_ID');
  });

  it('C.2: downloadMessageResource downloads .json attachments without Body is unusable and validates JSON error after 99991663 retry', async () => {
    const dir = mkTmp('leaf-w2-feishu-json-att-');
    let resourceCalls = 0;
    let scenario: 'validJson' | 'retryThenError' = 'validJson';

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: `tok-${resourceCalls + 1}`, expire: 7200 });
      }
      resourceCalls += 1;
      if (scenario === 'validJson') {
        return new Response(JSON.stringify({ hello: 'world', items: [1, 2, 3] }), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      }
      if (resourceCalls === 1) {
        return jsonRes({ code: 99991663, msg: 'token expired' }, 200);
      }
      return jsonRes({ code: 99991672, msg: 'permission denied after retry' }, 200);
    };

    const client = new FeishuApiClient(
      resolveFeishuConfig({
        appId: 'cli_1',
        appSecret: 'sec_1',
        attachmentsDir: dir,
        fetchImpl,
      }),
    );

    const att = await client.downloadMessageResource('om_json_1', 'fk_cfg', 'file', 'config.json');
    assert.ok(att, '.json attachment must download cleanly via res.clone()');
    assert.equal(att.name, 'config.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(att.localPath!, 'utf8')), { hello: 'world', items: [1, 2, 3] });

    scenario = 'retryThenError';
    resourceCalls = 0;
    let errDetail = '';
    const failedAtt = await client.downloadMessageResource(
      'om_json_2',
      'fk_denied',
      'file',
      'secret.json',
      (d) => {
        errDetail = d;
      },
    );
    assert.equal(failedAtt, null, 'JSON error after 99991663 retry must NOT be saved as attachment');
    assert.equal(resourceCalls, 2);
    assert.match(errDetail, /permission denied after retry/);
  });

  it('C.3: persists inbound poll cursor across restarts, surfaces attachment download failure notice, waits for in-flight poll on stop(), and deduplicates multi-chunk Markdown', async () => {
    const dir = mkTmp('leaf-w2-feishu-adapter-');
    const stateDbPath = path.join(dir, 'im-state.db');

    // 1. Cursor persistence + attachment failure notice + stop() waits for in-flight poll
    let releaseSlowDispatch!: () => void;
    let slowDispatchStarted!: () => void;
    const slowDispatchEntered = new Promise<void>((r) => {
      slowDispatchStarted = r;
    });
    const slowDispatchGate = new Promise<void>((r) => {
      releaseSlowDispatch = r;
    });

    const warnings: Array<{ event: string; data: Record<string, unknown> }> = [];
    const received: ImInboundMessage[] = [];
    const seenStartTimes: string[] = [];

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-1', expire: 7200 });
      }
      if (url.includes('/im/v1/chats/')) {
        return jsonRes({ code: 0, data: { chat_mode: 'p2p' } });
      }
      if (url.includes('/resources/')) {
        return new Response('forbidden', { status: 403 });
      }
      if (url.includes('/im/v1/messages?')) {
        const parsed = new URL(url);
        seenStartTimes.push(parsed.searchParams.get('start_time') ?? '');
        return jsonRes({
          code: 0,
          data: {
            has_more: false,
            items: [
              {
                message_id: 'om_file_fail_1',
                create_time: '1700000200000',
                chat_id: 'oc_chat_1',
                msg_type: 'file',
                sender: { sender_type: 'user', id: 'ou_1' },
                body: { content: JSON.stringify({ file_key: 'fk_missing', file_name: 'report.json' }) },
              },
            ],
          },
        });
      }
      return jsonRes({ code: 0, data: { message_id: 'om_out_1' } });
    };

    const adapter1 = new FeishuAdapter({
      appId: 'cli_1',
      appSecret: 'sec_1',
      ownerOpenId: 'ou_1',
      defaultChatId: 'oc_chat_1',
      inboundMode: 'poll',
      inboundPollMs: 60_000,
      inboundInitialStartTimeSec: 1700000100,
      ackReactionEmoji: '',
      stateDbPath,
      fetchImpl,
      log: (level, event, data) => {
        if (level === 'warn') warnings.push({ event, data: data ?? {} });
      },
    });
    await adapter1.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        slowDispatchStarted();
        await slowDispatchGate;
        received.push(msg);
        return { inboxSeq: 1, syncSeq: 1 };
      },
    });

    const pollPromise = adapter1.pollInboundOnce();
    await slowDispatchEntered;

    // Call stop() while pollInboundOnce is in flight; stop() must wait before closing stateStore!
    let stopResolved = false;
    const stopPromise = adapter1.stop().then(() => {
      stopResolved = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(stopResolved, false, 'stop() must wait for in-flight pollInboundOnce');

    releaseSlowDispatch();
    await Promise.all([pollPromise, stopPromise]);
    assert.equal(stopResolved, true);
    assert.equal(received.length, 1);
    assert.match(received[0]!.text, /附件下载失败.*report\.json/);
    assert.ok(warnings.some((w) => w.event === 'feishu.inbound_attachment.download_failed'));

    // Restart a fresh adapter pointing at the same stateDbPath WITHOUT inboundInitialStartTimeSec
    const adapter2 = new FeishuAdapter({
      appId: 'cli_1',
      appSecret: 'sec_1',
      defaultChatId: 'oc_chat_1',
      inboundMode: 'poll',
      inboundPollMs: 60_000,
      ackReactionEmoji: '',
      stateDbPath,
      fetchImpl,
    });
    assert.equal(
      adapter2.getInboundStartTimeSec(),
      1700000200,
      'restarted adapter must resume from persisted inbound cursor in ImStateStore',
    );
    await adapter2.stop();

    // 2. Multi-chunk sendMarkdown records per-chunk keys in im_delivery_keys and skips sent chunks on retry
    const store = new ImStateStore(path.join(dir, 'chunk-dedup.db'));
    let sendAttempt = 0;
    const sentBodies: string[] = [];
    const chunkFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-1', expire: 7200 });
      }
      sendAttempt += 1;
      const bodyStr = String(init?.body ?? '');
      if (sendAttempt === 2) {
        return new Response('server error', { status: 500 });
      }
      sentBodies.push(bodyStr);
      return jsonRes({ code: 0, data: { message_id: `om_chunk_${sendAttempt}` } });
    };

    const chunkAdapter = new FeishuAdapter({
      appId: 'cli_1',
      appSecret: 'sec_1',
      defaultChatId: 'oc_chat_1',
      stateStore: store,
      fetchImpl: chunkFetch,
    });
    const bigMd = `${'段落一内容\n'.repeat(1200)}\n${'段落二内容\n'.repeat(1200)}`;
    const firstTry = await chunkAdapter.sendMarkdown('oc_chat_1', bigMd, { idempotencyKey: 'msg-multi-1' });
    assert.equal(firstTry.ok, false);
    assert.equal(sentBodies.length, 1, 'chunk 1 succeeded before chunk 2 failed');

    const secondTry = await chunkAdapter.sendMarkdown('oc_chat_1', bigMd, { idempotencyKey: 'msg-multi-1' });
    assert.equal(secondTry.ok, true);
    assert.equal(
      sentBodies.length,
      2,
      'retry must skip already-delivered chunk 1 via im_delivery_keys and only send chunk 2',
    );
    store.close();
  });

  it('C.4: poller blocks cursor on in_flight dedup conflict, keeps start_time constant across pages, and fails on has_more without page_token', async () => {
    // 1. in_flight dedup conflict must NOT advance cursor
    const dedup = new EventDeduplicator(100, 60_000);
    assert.equal(dedup.claim(['om_inflight_1'], 1_700_000_100_000), true);

    let cursor = 1_700_000_050;
    const errors: string[] = [];
    let successCount = 0;
    const observedQueryStartTimes: number[] = [];

    const mkClient = (pages: Array<Record<string, unknown>>) => {
      let idx = 0;
      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes('/auth/v3/tenant_access_token/internal')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok-1', expire: 7200 });
        }
        const u = new URL(url);
        observedQueryStartTimes.push(Number(u.searchParams.get('start_time')));
        const payload = pages[idx++] ?? { code: 0, data: { items: [], has_more: false } };
        return jsonRes(payload);
      };
      return new FeishuApiClient(
        resolveFeishuConfig({ appId: 'cli_1', appSecret: 'sec_1', defaultChatId: 'oc_1', fetchImpl }),
      );
    };

    const config = resolveFeishuConfig({
      appId: 'cli_1',
      appSecret: 'sec_1',
      ownerOpenId: 'ou_1',
      defaultChatId: 'oc_1',
      now: () => 1_700_000_200_000,
    });

    const inFlightClient = mkClient([
      {
        code: 0,
        data: {
          has_more: false,
          items: [
            {
              message_id: 'om_inflight_1',
              create_time: '1700000100000',
              chat_id: 'oc_1',
              msg_type: 'text',
              sender: { sender_type: 'user', id: 'ou_1' },
              body: { content: '{"text":"hello"}' },
            },
            {
              message_id: 'om_after_inflight_2',
              create_time: '1700000150000',
              chat_id: 'oc_1',
              msg_type: 'text',
              sender: { sender_type: 'user', id: 'ou_1' },
              body: { content: '{"text":"world"}' },
            },
          ],
        },
      },
    ]);

    const delivered1 = await runFeishuInboundPollOnce({
      channel: 'feishu',
      config,
      apiClient: inFlightClient,
      dedup,
      adapterCtx: testAdapterContext,
      getInboundStartTimeSec: () => cursor,
      setInboundStartTimeSec: (sec) => {
        cursor = sec;
      },
      buildInboundContent: async () => ({ text: 'hi', attachments: [] }),
      resolveChatType: async () => 'p2p',
      onConversationId: () => {},
      onEventAt: () => {},
      onInboundSuccess: () => {
        successCount += 1;
      },
      onInboundError: (d) => errors.push(d),
    });
    assert.equal(delivered1, 1);
    assert.equal(cursor, 1_700_000_050, 'cursor must NOT advance past an in_flight message');

    // 2. Multi-page pagination keeps start_time constant across all pages
    observedQueryStartTimes.length = 0;
    const dedup2 = new EventDeduplicator(100, 60_000);
    let cursor2 = 1_700_000_050;
    const multiPageClient = mkClient([
      {
        code: 0,
        data: {
          has_more: true,
          page_token: 'pt_page_2',
          items: [
            {
              message_id: 'om_p1',
              create_time: '1700000110000',
              chat_id: 'oc_1',
              msg_type: 'text',
              sender: { sender_type: 'user', id: 'ou_1' },
              body: { content: '{"text":"page1"}' },
            },
          ],
        },
      },
      {
        code: 0,
        data: {
          has_more: false,
          items: [
            {
              message_id: 'om_p2',
              create_time: '1700000120000',
              chat_id: 'oc_1',
              msg_type: 'text',
              sender: { sender_type: 'user', id: 'ou_1' },
              body: { content: '{"text":"page2"}' },
            },
          ],
        },
      },
    ]);
    await runFeishuInboundPollOnce({
      channel: 'feishu',
      config,
      apiClient: multiPageClient,
      dedup: dedup2,
      adapterCtx: testAdapterContext,
      getInboundStartTimeSec: () => cursor2,
      setInboundStartTimeSec: (sec) => {
        cursor2 = sec;
      },
      buildInboundContent: async () => ({ text: 'ok', attachments: [] }),
      resolveChatType: async () => 'p2p',
      onConversationId: () => {},
      onEventAt: () => {},
      onInboundSuccess: () => {},
      onInboundError: (d) => errors.push(d),
    });
    assert.deepEqual(
      observedQueryStartTimes,
      [1_700_000_050, 1_700_000_050],
      'start_time must remain identical across paginated requests',
    );
    assert.equal(cursor2, 1_700_000_120);

    // 3. has_more=true without page_token reports error and does NOT advance cursor or call onInboundSuccess
    let cursor3 = 1_700_000_050;
    successCount = 0;
    errors.length = 0;
    const brokenPageClient = mkClient([
      {
        code: 0,
        data: {
          has_more: true,
          page_token: '',
          items: [
            {
              message_id: 'om_broken_1',
              create_time: '1700000180000',
              chat_id: 'oc_1',
              msg_type: 'text',
              sender: { sender_type: 'user', id: 'ou_1' },
              body: { content: '{"text":"partial"}' },
            },
          ],
        },
      },
    ]);
    await runFeishuInboundPollOnce({
      channel: 'feishu',
      config,
      apiClient: brokenPageClient,
      dedup: new EventDeduplicator(100, 60_000),
      adapterCtx: testAdapterContext,
      getInboundStartTimeSec: () => cursor3,
      setInboundStartTimeSec: (sec) => {
        cursor3 = sec;
      },
      buildInboundContent: async () => ({ text: 'ok', attachments: [] }),
      resolveChatType: async () => 'p2p',
      onConversationId: () => {},
      onEventAt: () => {},
      onInboundSuccess: () => {
        successCount += 1;
      },
      onInboundError: (d) => errors.push(d),
    });
    assert.equal(successCount, 0, 'has_more=true without page_token must NOT call onInboundSuccess');
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /has_more=true without a valid page_token/);
    assert.equal(cursor3, 1_700_000_050, 'cursor must NOT advance when pagination is truncated');
  });
});

describe('R72: dual-channel ownerUserId gating and webhook-to-poll cross-TTL dedup', () => {
  it('R72 #1: poll rejecting open_id-only item under ownerUserId-only config does not suppress subsequent webhook with matching user_id', async () => {
    const dir = mkTmp('leaf-r72-1-');
    const store = new ImStateStore(path.join(dir, 'im-state.db'));
    const warnings: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const dispatched: ImInboundMessage[] = [];
    const pollItems = [
      {
        message_id: 'om_r72_owner_1',
        msg_type: 'text',
        create_time: '1700000010000',
        chat_id: 'oc_r72_dm',
        chat_type: 'p2p',
        sender: { id: 'ou_real_owner', id_type: 'open_id', sender_type: 'user' },
        body: { content: JSON.stringify({ text: 'owner command' }) },
      },
      {
        message_id: 'om_r72_stranger_2',
        msg_type: 'text',
        create_time: '1700000012000',
        chat_id: 'oc_r72_dm',
        chat_type: 'p2p',
        sender: { id: 'ou_stranger', id_type: 'open_id', sender_type: 'user' },
        body: { content: JSON.stringify({ text: 'stranger command' }) },
      },
    ];

    const adapter = new FeishuAdapter({
      appId: 'cli_r72_1',
      appSecret: 'sec_r72_1',
      verificationToken: 'vtok_r72_1',
      inboundMode: 'both',
      ownerOpenId: null,
      ownerUserId: 'u_real_owner',
      defaultChatId: 'oc_r72_dm',
      inboundPollMs: 60_000,
      inboundInitialStartTimeSec: 1_700_000_000,
      ackReactionEmoji: '',
      now: () => 1_700_000_015_000,
      log: (level, event, data) => {
        if (level === 'warn') warnings.push({ event, data });
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok-r72-1', expire: 7200 });
        }
        return jsonRes({ code: 0, data: { has_more: false, items: pollItems } });
      },
    });
    adapter.attachStateStore(store);
    await adapter.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        dispatched.push(msg);
        return { inboxSeq: dispatched.length, syncSeq: dispatched.length };
      },
    });

    try {
      // 1. Poll arrives first with open_id only -> cannot verify ownerUserId, rejects & advances cursor
      const polled1 = await adapter.pollInboundOnce();
      assert.equal(polled1, 0);
      assert.equal(dispatched.length, 0);
      assert.equal(adapter.getInboundStartTimeSec(), 1_700_000_012);
      const rejectWarnsAfterPoll1 = warnings.filter((w) => w.event === 'feishu.inbound.non_owner_rejected').length;
      assert.equal(rejectWarnsAfterPoll1, 2);

      // Re-polling same batch must not spam duplicate warnings
      const polled2 = await adapter.pollInboundOnce();
      assert.equal(polled2, 0);
      assert.equal(
        warnings.filter((w) => w.event === 'feishu.inbound.non_owner_rejected').length,
        rejectWarnsAfterPoll1,
      );

      // 2. Webhook arrives for owner message with full sender_id (open_id + matching user_id)
      const ownerWebhookBody = makeWebhookEvent({
        token: 'vtok_r72_1',
        eventId: 'ev_r72_owner_1',
        messageId: 'om_r72_owner_1',
        chatId: 'oc_r72_dm',
        chatType: 'p2p',
        createTime: '1700000010000',
        senderIdObj: { open_id: 'ou_real_owner', user_id: 'u_real_owner' },
        content: { text: 'owner command' },
      });
      const ownerRes = await adapter.handleWebhook({}, ownerWebhookBody);
      assert.equal(ownerRes.ok, true);
      assert.equal(ownerRes.status, 200);
      assert.equal(ownerRes.deduplicated, undefined);
      assert.equal((ownerRes.body as Record<string, unknown>).inboxSeq, 1);
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0]!.externalMessageId, 'om_r72_owner_1');
      assert.equal(dispatched[0]!.senderId, 'u_real_owner');

      // 3. Replaying the same owner webhook is properly deduplicated with original inboxSeq
      const dupRes = await adapter.handleWebhook({}, ownerWebhookBody);
      assert.equal(dupRes.ok, true);
      assert.equal(dupRes.deduplicated, true);
      assert.equal((dupRes.body as Record<string, unknown>).inboxSeq, 1);
      assert.equal(dispatched.length, 1);

      // 4. Stranger webhook is still rejected as FORBIDDEN
      const strangerWebhookBody = makeWebhookEvent({
        token: 'vtok_r72_1',
        eventId: 'ev_r72_stranger_2',
        messageId: 'om_r72_stranger_2',
        chatId: 'oc_r72_dm',
        chatType: 'p2p',
        createTime: '1700000012000',
        senderIdObj: { open_id: 'ou_stranger', user_id: 'u_stranger' },
        content: { text: 'stranger command' },
      });
      const strangerRes = await adapter.handleWebhook({}, strangerWebhookBody);
      assert.equal(strangerRes.ok, true);
      assert.equal(strangerRes.code, 'FORBIDDEN');
      assert.equal(dispatched.length, 1);
    } finally {
      await adapter.stop();
      store.close();
    }
  });

  it('R72 #2: webhook-delivered message is not re-dispatched by poll after 1h dedup TTL expiry even after issue reassignment and restart', async () => {
    const dir = mkTmp('leaf-r72-dedup-');
    const stateDbPath = path.join(dir, 'im-state.db');
    let nowMs = 1_700_000_010_000;
    let currentAssignee = 'agent_root';
    const dispatched: ImInboundMessage[] = [];
    const warnings: Array<{ event: string; data?: Record<string, unknown> }> = [];

    const mockRoStore = {
      getIssueById: (id: string) =>
        id === 'I100'
          ? { id: 'I100', title: 'Test Issue', status: 'doing', assignee_id: currentAssignee }
          : null,
      getAgent: (id: string) => ({ id, status: 'idle', kind: id === 'agent_root' ? 'root' : 'worker' }),
      getRootActorId: () => 'agent_root',
    } as unknown as Parameters<FeishuAdapter['attachSyncWatcher']>[0];

    const pollItems = [
      {
        message_id: 'om_r72_issue_123',
        msg_type: 'text',
        create_time: '1700000010000',
        chat_id: 'oc_r72_dm',
        chat_type: 'p2p',
        sender: { id: 'ou_real_owner', id_type: 'open_id', sender_type: 'user' },
        body: { content: JSON.stringify({ text: 'I100: 请继续推进' }) },
      },
    ];

    const createAdapter = (store: ImStateStore) => {
      const adapter = new FeishuAdapter({
        appId: 'cli_r72_2',
        appSecret: 'sec_r72_2',
        verificationToken: 'vtok_r72_2',
        inboundMode: 'both',
        ownerOpenId: 'ou_real_owner',
        defaultChatId: 'oc_r72_dm',
        inboundPollMs: 60_000,
        inboundInitialStartTimeSec: 1_700_000_000,
        dedupTtlMs: 3_600_000,
        ackReactionEmoji: '',
        now: () => nowMs,
        log: (level, event, data) => {
          if (level === 'warn') warnings.push({ event, data });
        },
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes('/tenant_access_token/')) {
            return jsonRes({ code: 0, tenant_access_token: 'tok-r72-2', expire: 7200 });
          }
          return jsonRes({ code: 0, data: { has_more: false, items: pollItems } });
        },
      });
      adapter.attachStateStore(store);
      adapter.attachSyncWatcher(mockRoStore, { initialSeq: 0 });
      return adapter;
    };

    const store1 = new ImStateStore(stateDbPath);
    const adapter1 = createAdapter(store1);
    await adapter1.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        dispatched.push(msg);
        return { inboxSeq: dispatched.length, syncSeq: dispatched.length };
      },
    });

    try {
      // 1. Webhook delivers the issue message to agent_root while poller has not yet fetched it
      const webhookBody = makeWebhookEvent({
        token: 'vtok_r72_2',
        eventId: 'ev_r72_issue_123',
        messageId: 'om_r72_issue_123',
        chatId: 'oc_r72_dm',
        chatType: 'p2p',
        createTime: '1700000010000',
        senderOpenId: 'ou_real_owner',
        content: { text: 'I100: 请继续推进' },
      });
      const res = await adapter1.handleWebhook({}, webhookBody);
      assert.equal(res.ok, true);
      assert.equal(res.status, 200);
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0]!.externalMessageId, 'om_r72_issue_123');
      assert.equal(dispatched[0]!.routeHint?.issueId, 'I100');
      assert.equal(dispatched[0]!.routeHint?.targetActorId, 'agent_root');
    } finally {
      await adapter1.stop();
      store1.close();
    }

    // 2. Issue is reassigned to agent_worker_2 and > 1 hour (dedupTtlMs) elapses before poll catches up
    currentAssignee = 'agent_worker_2';
    nowMs += 3_600_001;

    const store2 = new ImStateStore(stateDbPath);
    const adapter2 = createAdapter(store2);
    await adapter2.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        dispatched.push(msg);
        return { inboxSeq: dispatched.length, syncSeq: dispatched.length };
      },
    });

    try {
      // Poller resumes from old cursor 1_700_000_000 and sees om_r72_issue_123 after dedup TTL expired
      const polled = await adapter2.pollInboundOnce();
      assert.equal(polled, 0, 'poller must not re-deliver webhook-committed message after 1h dedup TTL');
      assert.equal(dispatched.length, 1, 'kernel must not receive a duplicate inbound message for new assignee');
      assert.equal(adapter2.getInboundStartTimeSec(), 1_700_000_010);
      assert.equal(
        warnings.filter((w) => w.event === 'feishu.inbound.non_owner_rejected').length,
        0,
      );
    } finally {
      await adapter2.stop();
      store2.close();
    }
  });
});


