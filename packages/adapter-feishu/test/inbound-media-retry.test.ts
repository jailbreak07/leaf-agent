import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ImStateStore, type ImInboundMessage } from '../../gateway/src/index.ts';
import { FeishuAdapter } from '../src/adapter.ts';
import { FeishuApiClient } from '../src/api-client.ts';
import { resolveFeishuConfig } from '../src/config.ts';
import { EventDeduplicator } from '../src/webhook.ts';
import {
  createTmpTracker, jsonRes, makeSignalAwareHang, makeWebhookEvent, SAMPLE_PNG, testAdapterContext, waitFor,
} from './helpers.ts';

const tmp = createTmpTracker();
afterEach(() => tmp.cleanup());
const chatId = 'oc_media';
const start = 1_700_000_000;
const credentials = { appId: 'cli_media', appSecret: 'secret' };
const token = () => jsonRes({ code: 0, tenant_access_token: 'tok', expire: 7200 });
const png = () => new Response(new Uint8Array(SAMPLE_PNG), { headers: { 'Content-Type': 'image/png' } });
const event = makeWebhookEvent({
  eventId: 'evt_image', messageId: 'om_image', chatId,
  messageType: 'image', content: { image_key: 'img_test' },
});

async function setup(resource: (signal?: AbortSignal | null) => Response | Promise<Response>) {
  const dir = tmp.mkTmp('feishu-media-');
  const store = new ImStateStore(path.join(dir, 'im.db'));
  const delivered: ImInboundMessage[] = [];
  const calls: string[] = [];
  const adapter = new FeishuAdapter({
    ...credentials, verificationToken: 'vtok_test', ownerOpenId: 'ou_owner_1',
    defaultChatId: chatId, inboundMode: 'both', inboundInitialStartTimeSec: start,
    inboundPollMs: 60_000, activeInboundPollMs: 60_000,
    attachmentsDir: path.join(dir, 'attachments'), stateStore: store,
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.includes('/tenant_access_token/')) return token();
      if (url.includes('/resources/')) {
        calls.push('download');
        return resource(init?.signal);
      }
      if (url.includes('/reactions')) {
        calls.push(init?.method === 'DELETE' ? 'unack' : 'ack');
        return jsonRes({ code: 0, data: { reaction_id: 'reaction' } });
      }
      if (url.includes('/messages?')) {
        const base = { chat_id: chatId, chat_type: 'p2p', sender: { sender_type: 'user', id: 'ou_owner_1' } };
        return jsonRes({ code: 0, data: { has_more: false, items: [
          { ...base, message_id: 'om_file', create_time: String((start + 1) * 1000), msg_type: 'file',
            body: { content: JSON.stringify({ file_key: 'fk_test', file_name: 'note.txt' }) } },
          { ...base, message_id: 'om_next', create_time: String((start + 2) * 1000), msg_type: 'text',
            body: { content: JSON.stringify({ text: 'next' }) } },
        ] } });
      }
      throw new Error('unexpected ' + url);
    },
  });
  await adapter.start({
    ...testAdapterContext,
    onInbound: async (msg) => {
      calls.push('dispatch');
      delivered.push(msg);
      return { inboxSeq: delivered.length, syncSeq: delivered.length };
    },
  });
  return { adapter, store, calls, delivered, close: async () => { await adapter.stop(); store.close(); } };
}

describe('inbound media retries', () => {
  it('retries 503 before dispatch and fires immediate EYES ack before download completes', async () => {
    let attempts = 0;
    const { adapter, calls, delivered, close } = await setup(() => ++attempts === 1 ? new Response(null, { status: 503 }) : png());
    try {
      assert.equal((await adapter.handleWebhook({}, event)).status, 200);
      await waitFor(() => calls.includes('ack'));
      assert.deepEqual(calls.filter((c) => c !== 'ack'), ['download', 'download', 'dispatch']);
      assert.equal(calls.filter((c) => c === 'ack').length, 1);
      assert.equal(calls.includes('unack'), false);
      assert.ok(calls.indexOf('ack') < calls.indexOf('dispatch'), `expected immediate ack before dispatch, got ${JSON.stringify(calls)}`);
      assert.deepEqual(fs.readFileSync(delivered[0]!.attachments![0]!.localPath!), SAMPLE_PNG);
    } finally { await close(); }
  });

  it('returns webhook 503, revokes EYES ack, releases both IDs and allows exactly one successful replay', async () => {
    let recovered = false;
    const { adapter, calls, delivered, store, close } = await setup(() => recovered ? png() : jsonRes({ msg: 'busy' }, 503));
    try {
      const failed = await adapter.handleWebhook({}, event);
      assert.equal(failed.status, 503);
      assert.equal(failed.code, 'RESOURCE_UNAVAILABLE');
      await waitFor(() => calls.includes('unack'));
      assert.deepEqual(calls.filter((c) => c === 'download'), ['download', 'download', 'download']);
      assert.equal(calls.filter((c) => c === 'ack').length, 1);
      assert.equal(calls.filter((c) => c === 'unack').length, 1);
      assert.equal(store.getPluginEventDedupState('feishu', ['evt_image', 'om_image']).status, 'none');
      assert.equal(store.getPluginKv('feishu', 'poll_commits:' + chatId), null);
      assert.equal(adapter.getFirstReplyLatencySummary().pendingCount, 0);
      recovered = true;
      assert.equal((await adapter.handleWebhook({}, event)).status, 200);
      assert.equal((await adapter.handleWebhook({}, event)).deduplicated, true);
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0]!.attachments?.length, 1);
    } finally { await close(); }
  });

  it('stops the poll page at a failed file, revokes EYES ack, and retries before later messages', async () => {
    let recovered = false;
    const { adapter, calls, delivered, store, close } = await setup(() => recovered ? new Response('ok') : new Response(null, { status: 503 }));
    try {
      assert.equal(await adapter.pollInboundOnce(), 0);
      await waitFor(() => calls.includes('unack'));
      assert.deepEqual(calls.filter((c) => c === 'download'), ['download', 'download', 'download']);
      assert.equal(calls.filter((c) => c === 'ack').length, 1);
      assert.equal(calls.filter((c) => c === 'unack').length, 1);
      assert.equal(adapter.getInboundStartTimeSec(), start);
      assert.equal(store.getPluginKv('feishu', 'inbound_poll_start_time_sec:' + chatId), start);
      assert.equal(store.getPluginKv('feishu', 'poll_commits:' + chatId), null);
      assert.equal(store.getPluginEventDedupState('feishu', ['om_file', 'om_next']).status, 'none');
      recovered = true;
      assert.equal(await adapter.pollInboundOnce(), 2);
      assert.deepEqual(delivered.map(m => m.externalMessageId), ['om_file', 'om_next']);
      assert.equal(delivered[0]!.attachments?.[0]?.name, 'note.txt');
      assert.equal(adapter.getInboundStartTimeSec(), start + 2);
      assert.equal(await adapter.pollInboundOnce(), 0);
    } finally { await close(); }
  });

  it('delivers a failure notice once for 404 and advances the poll cursor', async () => {
    const { adapter, calls, delivered, close } = await setup(() => new Response(null, { status: 404 }));
    try {
      assert.equal(await adapter.pollInboundOnce(), 2);
      assert.equal(await adapter.pollInboundOnce(), 0);
      assert.equal(calls.filter(c => c === 'download').length, 1);
      assert.match(delivered[0]!.text, /附件下载失败.*note.txt.*404/);
      assert.equal(adapter.getInboundStartTimeSec(), start + 2);
    } finally { await close(); }
  });
});

function mediaClient(resource: typeof fetch, timeoutMs = 3000) {
  const dir = tmp.mkTmp('feishu-download-');
  const client = new FeishuApiClient(resolveFeishuConfig({
    ...credentials, attachmentsDir: dir, resourceDownloadTimeoutMs: timeoutMs,
    fetchImpl: async (input, init) => String(input).includes('/tenant_access_token/') ? token() : resource(input, init),
  }));
  return { client, dir };
}

describe('Feishu download retry bounds', () => {
  it('keeps a persisted claim across the default resource timeout', () => {
    const store = new ImStateStore(path.join(tmp.mkTmp('feishu-lease-'), 'im.db'));
    try {
      const dedup = new EventDeduplicator(100, 3_600_000, store);
      const now = Date.now();
      assert.ok(dedup.claim(['om_image'], now));
      assert.equal(store.getPluginEventDedupState('feishu', ['om_image'], now + 30_000).status, 'in_flight');
    } finally { store.close(); }
  });

  it('caps Retry-After and retries even if cancelling the 429 body stalls', { timeout: 4000 }, async () => {
    let attempts = 0;
    const { client } = mediaClient(async () => ++attempts === 1
      ? new Response(new ReadableStream({ cancel: () => new Promise<void>(() => {}) }), {
          status: 429, headers: { 'Retry-After': '3600' },
        })
      : png());
    const before = performance.now();
    assert.ok(await client.downloadMessageResource('om_image', 'img', 'image'));
    assert.equal(attempts, 2);
    assert.ok(performance.now() - before >= 950);
  });

  it('does not start another transfer when Retry-After exceeds the remaining budget', async () => {
    let attempts = 0;
    const { client } = mediaClient(async () => {
      attempts++;
      return jsonRes({ code: 99991400 }, 429, { 'Retry-After': '1' });
    }, 500);
    let retryable = false;
    const result = await client.downloadMessageResource('om_image', 'img', 'image', undefined, (_, r) => { retryable = r; });
    assert.equal(result, null);
    assert.ok(retryable);
    assert.equal(attempts, 1);
  });

  it('recovers from disconnects before headers and mid-body without appending to partial data', async () => {
    let attempts = 0;
    const { client, dir } = mediaClient(async () => {
      if (++attempts === 1) throw new TypeError('fetch failed');
      if (attempts === 2) return new Response(new ReadableStream({
        start(controller) { controller.enqueue(Uint8Array.of(1, 2)); },
        pull(controller) { controller.error(new Error('ECONNRESET')); },
      }));
      return png();
    });
    const attachment = await client.downloadMessageResource('om_image', 'img', 'image');
    assert.equal(attempts, 3);
    assert.deepEqual(fs.readFileSync(attachment!.localPath!), SAMPLE_PNG);
    assert.equal(fs.readdirSync(dir).length, 1);
  });

  it('aborts a stalled first request and retries within one resource deadline', { timeout: 2500 }, async () => {
    let attempts = 0;
    let aborted = false;
    const { client } = mediaClient(async (_, init) => ++attempts === 1
      ? makeSignalAwareHang(init?.signal, () => { aborted = true; })
      : png(), 900);
    assert.ok(await client.downloadMessageResource('om_image', 'img', 'image'));
    assert.equal(attempts, 2);
    assert.ok(aborted);
  });

  it('distinguishes token service unavailability from a credential rejection', async () => {
    let calls = 0;
    const client = new FeishuApiClient(resolveFeishuConfig({
      ...credentials,
      fetchImpl: async () => new Response(null, { status: ++calls === 1 ? 503 : 403 }),
    }));
    const errors: boolean[] = [];
    const result = await client.downloadMessageResource('om', 'img', 'image', undefined, (_, retryable) => {
      errors.push(retryable);
    });
    assert.equal(result, null);
    assert.equal(calls, 2);
    assert.deepEqual(errors, [false]);
  });

  it('does not reset token refresh on a transient failure or retry a permanent 403', async () => {
    let tokenCalls = 0;
    let attempts = 0;
    const client = new FeishuApiClient(resolveFeishuConfig({
      ...credentials, attachmentsDir: tmp.mkTmp('feishu-refresh-'),
      fetchImpl: async (input) => {
        if (String(input).includes('/tenant_access_token/')) {
          tokenCalls++;
          return token();
        }
        attempts++;
        if (attempts === 1) return new Response(null, { status: 401 });
        if (attempts === 2) return new Response(null, { status: 502 });
        return jsonRes({ msg: 'denied' }, 403);
      },
    }));
    let retryable = true;
    assert.equal(await client.downloadMessageResource('om', 'img', 'image', undefined, (_, r) => { retryable = r; }), null);
    assert.equal(attempts, 3);
    assert.equal(tokenCalls, 2);
    assert.equal(retryable, false);
  });

  it('allows a progressing stream to use the full deadline without restarting', async () => {
    let attempts = 0;
    const { client } = mediaClient(async () => {
      attempts++;
      let sent = 0;
      return new Response(new ReadableStream({
        async pull(controller) {
          await new Promise(resolve => setTimeout(resolve, 150));
          controller.enqueue(Uint8Array.of(1));
          if (++sent === 4) controller.close();
        },
      }));
    }, 800);
    const result = await client.downloadMessageResource('om', 'fk', 'file');
    assert.equal(result?.sizeBytes, 4);
    assert.equal(attempts, 1);
  });

  it('cancels backoff promptly on adapter stop without dispatch', async () => {
    const { adapter, calls, store, close } = await setup(() => jsonRes({}, 503, { 'Retry-After': '1' }));
    try {
      const request = assert.rejects(adapter.handleWebhook({}, event), { code: 'FEISHU_ABORTED' });
      await waitFor(() => calls.includes('download'));
      await adapter.stop();
      await request;
      assert.deepEqual(calls.filter((c) => c !== 'ack'), ['download']);
      assert.equal(store.getPluginEventDedupState('feishu', ['evt_image', 'om_image']).status, 'none');
    } finally { await close(); }
  });
});

describe('per-chat inbound ordering', () => {
  for (const [inboundMode, imageSource, textSource] of [
    ['webhook', 'webhook', 'webhook'],
    ['both', 'webhook', 'webhook'],
    ['both', 'webhook', 'poll'],
    ['both', 'poll', 'webhook'],
  ] as const) {
    it(`${inboundMode} mode keeps ${imageSource} image before ${textSource} text while other chats run in parallel`, { timeout: 5000 }, async () => {
      const dir = tmp.mkTmp(`feishu-order-${inboundMode}-`);
      const store = new ImStateStore(path.join(dir, 'im.db'));
      const delivered: Array<{ msg: ImInboundMessage; inboxSeq: number; atMs: number }> = [];
      let imageDownloadStarted = false;
      const imageReady = Promise.withResolvers<void>();

      const adapter = new FeishuAdapter({
        ...credentials,
        verificationToken: 'vtok_test',
        ownerOpenId: 'ou_owner_1',
        defaultChatId: 'oc_order',
        inboundMode,
        inboundInitialStartTimeSec: start,
        inboundPollMs: 60_000,
        activeInboundPollMs: 60_000,
        ackReactionEmoji: '',
        attachmentsDir: path.join(dir, 'attachments'),
        stateStore: store,
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.includes('/tenant_access_token/')) return token();
          if (url.includes('/resources/img_slow_1')) {
            imageDownloadStarted = true;
            await imageReady.promise;
            if (init?.signal?.aborted) throw new Error('aborted');
            return png();
          }
          if (url.includes('/messages?')) {
            const base = { chat_id: 'oc_order', chat_type: 'p2p', sender: { sender_type: 'user', id: 'ou_owner_1' } };
            return jsonRes({
              code: 0,
              data: {
                has_more: false,
                items: [
                  {
                    ...base,
                    message_id: 'om_1',
                    create_time: String((start + 1) * 1000),
                    msg_type: 'image',
                    body: { content: JSON.stringify({ image_key: 'img_slow_1' }) },
                  },
                  {
                    ...base,
                    message_id: 'om_2',
                    create_time: String((start + 2) * 1000),
                    msg_type: 'text',
                    body: { content: JSON.stringify({ text: '请按上图处理' }) },
                  },
                ],
              },
            });
          }
          throw new Error('unexpected ' + url);
        },
      });

      // Simulate a controller turn that starts on the first message for `oc_order` and drains
      // any back-to-back queued messages in a short coalescing window (like real inbox batching).
      const orderChatTurns: string[][] = [];
      let activeOrderTurn: string[] | null = null;
      let finishTurnTimer: ReturnType<typeof setTimeout> | null = null;

      await adapter.start({
        ...testAdapterContext,
        onInbound: async (msg) => {
          const inboxSeq = delivered.length + 1;
          delivered.push({ msg, inboxSeq, atMs: performance.now() });
          if (msg.conversationId === 'oc_order') {
            if (!activeOrderTurn) {
              activeOrderTurn = [];
              orderChatTurns.push(activeOrderTurn);
            }
            activeOrderTurn.push(msg.externalMessageId);
            if (finishTurnTimer) clearTimeout(finishTurnTimer);
            finishTurnTimer = setTimeout(() => { activeOrderTurn = null; }, 40);
          }
          return { inboxSeq, syncSeq: inboxSeq };
        },
      });

      const headerCreateTime = String(Date.now());
      const imageEventWithCurrentHeader = makeWebhookEvent({
        eventId: 'evt_img_1',
        messageId: 'om_1',
        createTime: String((start + 1) * 1000),
        headerCreateTime,
        chatId: 'oc_order',
        messageType: 'image',
        content: { image_key: 'img_slow_1' },
      });
      const textEventWithCurrentHeader = makeWebhookEvent({
        eventId: 'evt_txt_2',
        messageId: 'om_2',
        createTime: String((start + 2) * 1000),
        headerCreateTime,
        chatId: 'oc_order',
        messageType: 'text',
        content: { text: '请按上图处理' },
      });
      const otherChatEvent = makeWebhookEvent({
        eventId: 'evt_other_1',
        messageId: 'om_other',
        chatId: 'oc_other',
        messageType: 'text',
        content: { text: '另一会话消息' },
      });

      const receive = (source: 'webhook' | 'poll', event: string) =>
        source === 'poll' ? adapter.pollInboundOnce() : adapter.handleWebhook({}, event);
      const pending = [receive(imageSource, imageEventWithCurrentHeader)];
      try {
        await waitFor(() => imageDownloadStarted);

        // Wait for the second entry point to claim the text before sending duplicates.
        await new Promise((resolve) => setTimeout(resolve, 90));
        pending.push(receive(textSource, textEventWithCurrentHeader));
        await waitFor(() => store.getPluginEventDedupState('feishu', ['om_2']).status !== 'none');

        // A different chat must NOT be blocked behind `oc_order`'s slow PNG download.
        const otherRes = await adapter.handleWebhook({}, otherChatEvent);
        assert.equal(otherRes.status, 200);
        assert.deepEqual(delivered.map((d) => d.msg.externalMessageId), ['om_other']);

        // Duplicate retries while in-flight/queued must return 503 EVENT_IN_FLIGHT immediately.
        const dupImg = await adapter.handleWebhook({}, imageEventWithCurrentHeader);
        const dupTxt = await adapter.handleWebhook({}, textEventWithCurrentHeader);
        assert.equal(dupImg.status, 503);
        assert.equal(dupImg.code, 'EVENT_IN_FLIGHT');
        assert.equal(dupTxt.status, 503);
        assert.equal(dupTxt.code, 'EVENT_IN_FLIGHT');

        // In `both` mode, a concurrent poll must NOT hijack queued `om_2` ahead of `om_1`.
        if (inboundMode === 'both') {
          assert.equal(await adapter.pollInboundOnce(), 0);
          assert.equal(adapter.getInboundStartTimeSec(), start);
        }

        // Wait an extra 80ms (> turn window) while PNG is still downloading: `om_2` must NOT have entered onInbound.
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.deepEqual(delivered.map((d) => d.msg.externalMessageId), ['om_other']);
        assert.equal(orderChatTurns.length, 0);

        // Each entry point should have delivered exactly the message it claimed.
        imageReady.resolve();
        for (const result of await Promise.all(pending)) {
          if (typeof result === 'number') assert.equal(result, 1);
          else assert.equal(result.status, 200);
        }
        if (inboundMode === 'both') {
          assert.equal((await adapter.handleWebhook({}, textEventWithCurrentHeader)).deduplicated, true);
          assert.equal(await adapter.pollInboundOnce(), 0);
          assert.equal(adapter.getInboundStartTimeSec(), start + 2);
        }

        const orderDelivered = delivered.filter((d) => d.msg.conversationId === 'oc_order');
        assert.deepEqual(orderDelivered.map((d) => d.msg.externalMessageId), ['om_1', 'om_2']);
        assert.equal(orderDelivered[0]!.inboxSeq < orderDelivered[1]!.inboxSeq, true);
        assert.deepEqual(fs.readFileSync(orderDelivered[0]!.msg.attachments![0]!.localPath!), SAMPLE_PNG);
        assert.equal(orderDelivered[1]!.msg.text, '请按上图处理');
        // Back-to-back delivery keeps both messages in a single turn instead of splitting turns.
        assert.deepEqual(orderChatTurns, [['om_1', 'om_2']]);
      } finally {
        imageReady.resolve();
        await Promise.allSettled(pending);
        if (finishTurnTimer) clearTimeout(finishTurnTimer);
        await adapter.stop();
        store.close();
      }
    });
  }

  it('releases a poll claim queued behind a webhook on stop without downloading or advancing the cursor', { timeout: 5000 }, async () => {
    const { adapter, store, calls, close } = await setup(makeSignalAwareHang);
    try {
      const image = assert.rejects(adapter.handleWebhook({}, event), { code: 'FEISHU_ABORTED' });
      await waitFor(() => calls.includes('download'));
      const poll = adapter.pollInboundOnce();
      await waitFor(() => store.getPluginEventDedupState('feishu', ['om_file']).status === 'in_flight');
      await adapter.stop();
      await image;
      assert.equal(await poll, 0);
      assert.deepEqual(calls.filter((c) => c !== 'ack'), ['download']);
      assert.equal(adapter.getInboundStartTimeSec(), start);
      assert.equal(store.getPluginEventDedupState('feishu', ['evt_image', 'om_image', 'om_file', 'om_next']).status, 'none');
      assert.equal(store.getPluginKv('feishu', 'poll_commits:' + chatId), null);
    } finally { await close(); }
  });

  it('never wedges a chat queue after resource download timeout/503 or onInbound exception, and allows retry', async () => {
    const dir = tmp.mkTmp('feishu-order-recovery-');
    const store = new ImStateStore(path.join(dir, 'im.db'));
    const delivered: ImInboundMessage[] = [];
    let failDownload = true;
    let failDispatchOnce = true;
    let dlStarted = false;
    const dlRelease = Promise.withResolvers<void>();

    const adapter = new FeishuAdapter({
      ...credentials,
      verificationToken: 'vtok_test',
      ownerOpenId: 'ou_owner_1',
      inboundMode: 'webhook',
      resourceDownloadTimeoutMs: 400,
      ackReactionEmoji: '',
      attachmentsDir: path.join(dir, 'attachments'),
      stateStore: store,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) return token();
        if (url.includes('/resources/img_fail')) {
          dlStarted = true;
          await dlRelease.promise;
          return failDownload ? new Response(null, { status: 503 }) : png();
        }
        throw new Error('unexpected ' + url);
      },
    });

    await adapter.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        if (msg.externalMessageId === 'om_throw' && failDispatchOnce) {
          failDispatchOnce = false;
          throw new Error('transient kernel dispatch error');
        }
        delivered.push(msg);
        return { inboxSeq: delivered.length, syncSeq: delivered.length };
      },
    });

    const imgFailEvent = makeWebhookEvent({
      eventId: 'evt_img_fail',
      messageId: 'om_img_fail',
      chatId: 'oc_recover',
      messageType: 'image',
      content: { image_key: 'img_fail' },
    });
    const txtAfter503 = makeWebhookEvent({
      eventId: 'evt_txt_after_503',
      messageId: 'om_txt_after_503',
      chatId: 'oc_recover',
      messageType: 'text',
      content: { text: '紧随 503 之后' },
    });
    const throwEvent = makeWebhookEvent({
      eventId: 'evt_throw',
      messageId: 'om_throw',
      chatId: 'oc_recover',
      messageType: 'text',
      content: { text: '首次抛错' },
    });
    const txtAfterThrow = makeWebhookEvent({
      eventId: 'evt_txt_after_throw',
      messageId: 'om_txt_after_throw',
      chatId: 'oc_recover',
      messageType: 'text',
      content: { text: '紧随抛错之后' },
    });

    try {
      // 1. 503 RESOURCE_UNAVAILABLE on first message must NOT wedge the queued text message.
      const imgP = adapter.handleWebhook({}, imgFailEvent);
      await waitFor(() => dlStarted);
      const txt1P = adapter.handleWebhook({}, txtAfter503);
      dlRelease.resolve();

      const [imgRes, txt1Res] = await Promise.all([imgP, txt1P]);
      assert.equal(imgRes.status, 503);
      assert.equal(imgRes.code, 'RESOURCE_UNAVAILABLE');
      assert.equal(txt1Res.status, 200);
      assert.deepEqual(delivered.map((m) => m.externalMessageId), ['om_txt_after_503']);

      // Retry of the failed image succeeds once backend recovers.
      failDownload = false;
      const imgRetryRes = await adapter.handleWebhook({}, imgFailEvent);
      assert.equal(imgRetryRes.status, 200);
      assert.deepEqual(delivered.map((m) => m.externalMessageId), ['om_txt_after_503', 'om_img_fail']);

      // 2. Exception thrown by onInbound must NOT wedge the next queued message in the same chat.
      const throwP = adapter.handleWebhook({}, throwEvent);
      const txt2P = adapter.handleWebhook({}, txtAfterThrow);
      await assert.rejects(throwP, /transient kernel dispatch error/);
      const txt2Res = await txt2P;
      assert.equal(txt2Res.status, 200);
      assert.deepEqual(delivered.map((m) => m.externalMessageId), ['om_txt_after_503', 'om_img_fail', 'om_txt_after_throw']);

      // Retry of the thrown message succeeds cleanly.
      const throwRetryRes = await adapter.handleWebhook({}, throwEvent);
      assert.equal(throwRetryRes.status, 200);
      assert.deepEqual(delivered.map((m) => m.externalMessageId), [
        'om_txt_after_503', 'om_img_fail', 'om_txt_after_throw', 'om_throw',
      ]);
    } finally {
      dlRelease.resolve();
      await adapter.stop();
      store.close();
    }
  });

  it('aborts queued webhook messages on adapter.stop() without dispatching them out of order and releases dedup', async () => {
    const dir = tmp.mkTmp('feishu-order-stop-');
    const store = new ImStateStore(path.join(dir, 'im.db'));
    const delivered: ImInboundMessage[] = [];
    let downloadStarted = false;

    const adapter = new FeishuAdapter({
      ...credentials,
      verificationToken: 'vtok_test',
      ownerOpenId: 'ou_owner_1',
      inboundMode: 'webhook',
      ackReactionEmoji: '',
      attachmentsDir: path.join(dir, 'attachments'),
      stateStore: store,
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) return token();
        if (url.includes('/resources/img_hang')) {
          downloadStarted = true;
          return makeSignalAwareHang(init?.signal);
        }
        throw new Error('unexpected ' + url);
      },
    });

    await adapter.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        delivered.push(msg);
        return { inboxSeq: delivered.length, syncSeq: delivered.length };
      },
    });

    const imgEvent = makeWebhookEvent({
      eventId: 'evt_stop_img',
      messageId: 'om_stop_img',
      chatId: 'oc_stop',
      messageType: 'image',
      content: { image_key: 'img_hang' },
    });
    const txtEvent = makeWebhookEvent({
      eventId: 'evt_stop_txt',
      messageId: 'om_stop_txt',
      chatId: 'oc_stop',
      messageType: 'text',
      content: { text: 'stop 时不得抢先入队' },
    });

    try {
      const imgP = assert.rejects(adapter.handleWebhook({}, imgEvent), { code: 'FEISHU_ABORTED' });
      await waitFor(() => downloadStarted);
      const txtP = assert.rejects(adapter.handleWebhook({}, txtEvent), { code: 'FEISHU_ABORTED' });

      await adapter.stop();
      await Promise.all([imgP, txtP]);

      assert.deepEqual(delivered, []);
      assert.equal(store.getPluginEventDedupState('feishu', ['evt_stop_img', 'om_stop_img']).status, 'none');
      assert.equal(store.getPluginEventDedupState('feishu', ['evt_stop_txt', 'om_stop_txt']).status, 'none');
    } finally {
      await adapter.stop();
      store.close();
    }
  });
});
