import { jsonRes, makeWebhookEvent as makeBaseWebhookEvent, testAdapterContext, waitFor } from './helpers.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { ImInboundMessage } from '../../gateway/src/index.ts';
import {
  FeishuAdapter,
  FeishuApiClient,
  FeishuApiError,
} from '../src/index.ts';
import { resolveFeishuConfig } from '../src/config.ts';

interface CapturedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  body: Record<string, unknown> | null;
}

interface MockServerControls {
  expireNextTokenOnce: boolean;
  reactionStatus: number;
  reactionFeishuCode: number;
  reactionDelayMs: number;
  pollItems: Array<Record<string, unknown>>;
}

async function startMockFeishu() {
  let tokenSeq = 0;
  let currentToken = '';
  let reactionSeq = 0;
  const requests: CapturedRequest[] = [];
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  const controls: MockServerControls = {
    expireNextTokenOnce: false,
    reactionStatus: 200,
    reactionFeishuCode: 0,
    reactionDelayMs: 0,
    pollItems: [],
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
      const url = req.url ?? '/';
      const method = req.method ?? 'GET';

      if (method === 'POST' && url === '/auth/v3/tenant_access_token/internal') {
        tokenSeq += 1;
        currentToken = `t-mock-${tokenSeq}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            tenant_access_token: currentToken,
            expire: 7200,
          }),
        );
        return;
      }

      requests.push({
        method,
        url,
        authorization: req.headers.authorization,
        body,
      });

      const respondWithTokenCheck = (onAuthorized: () => void) => {
        if (controls.expireNextTokenOnce) {
          controls.expireNextTokenOnce = false;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 99991663, msg: 'Invalid access token for authorization' }));
          return;
        }
        if (req.headers.authorization !== `Bearer ${currentToken}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 99991663, msg: 'Unauthorized' }));
          return;
        }
        onAuthorized();
      };

      if (method === 'POST' && /^\/im\/v1\/messages\/[^/]+\/reactions$/.test(url)) {
        const finish = () => {
          if (res.writableEnded || res.destroyed) return;
          respondWithTokenCheck(() => {
            if (controls.reactionStatus !== 200 || controls.reactionFeishuCode !== 0) {
              res.writeHead(controls.reactionStatus, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  code: controls.reactionFeishuCode || controls.reactionStatus,
                  msg: 'reaction failed',
                }),
              );
              return;
            }
            reactionSeq += 1;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                code: 0,
                msg: 'success',
                data: { reaction_id: `rxn_${reactionSeq}` },
              }),
            );
          });
        };

        if (controls.reactionDelayMs > 0) {
          const timer = setTimeout(() => {
            pendingTimers.delete(timer);
            finish();
          }, controls.reactionDelayMs);
          timer.unref?.();
          pendingTimers.add(timer);
        } else {
          finish();
        }
        return;
      }

      if (method === 'DELETE' && /^\/im\/v1\/messages\/[^/]+\/reactions\/[^/]+$/.test(url)) {
        respondWithTokenCheck(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 0, msg: 'success', data: {} }));
        });
        return;
      }

      if (method === 'GET' && url.startsWith('/im/v1/chats/')) {
        respondWithTokenCheck(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 0, msg: 'success', data: { chat_mode: 'p2p' } }));
        });
        return;
      }

      if (method === 'GET' && url.startsWith('/im/v1/messages?')) {
        respondWithTokenCheck(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              code: 0,
              msg: 'success',
              data: { items: controls.pollItems, has_more: false },
            }),
          );
        });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 404, msg: `Not found: ${method} ${url}` }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${addr.port}`,
    controls,
    requests,
    get tokenCalls() {
      return tokenSeq;
    },
    async close() {
      for (const t of pendingTimers) clearTimeout(t);
      pendingTimers.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

function makeWebhookEvent(opts: {
  eventId: string;
  messageId: string;
  senderType?: string;
  senderOpenId?: string;
  text?: string;
  token?: string;
}): string {
  return makeBaseWebhookEvent({
    ...opts,
    chatId: 'oc_chat_1',
    senderOpenId: opts.senderOpenId ?? 'ou_owner_01',
    content: { text: opts.text ?? 'status check' },
  });
}

describe('adapter-feishu: reactions, PATCH card physical layer, and inbound <300ms EYES ack', () => {
  let mock: Awaited<ReturnType<typeof startMockFeishu>>;

  beforeEach(async () => {
    mock = await startMockFeishu();
  });

  afterEach(async () => {
    await mock.close();
  });

  it('addMessageReaction & deleteMessageReaction call exact Feishu endpoints, retry on 99991663, and honor timeoutMs', async () => {
    const client = new FeishuApiClient(
      resolveFeishuConfig({
        appId: 'cli_test',
        appSecret: 'sec_test',
        apiBase: mock.url,
      }),
    );

    const added = await client.addMessageReaction('om_msg/01');
    assert.equal(added.reactionId, 'rxn_1');
    assert.equal(mock.tokenCalls, 1);
    assert.equal(mock.requests.length, 1);
    assert.equal(mock.requests[0].method, 'POST');
    assert.equal(mock.requests[0].url, '/im/v1/messages/om_msg%2F01/reactions');
    assert.equal(mock.requests[0].authorization, 'Bearer t-mock-1');
    assert.deepEqual(mock.requests[0].body, { reaction_type: { emoji_type: 'EYES' } });

    // Token expiry (99991663) triggers a single refresh retry
    mock.controls.expireNextTokenOnce = true;
    const added2 = await client.addMessageReaction('om_msg_02', 'DONE');
    assert.equal(added2.reactionId, 'rxn_2');
    assert.equal(mock.tokenCalls, 2);
    assert.equal(mock.requests.length, 3);
    assert.equal(mock.requests[2].authorization, 'Bearer t-mock-2');
    assert.deepEqual(mock.requests[2].body, { reaction_type: { emoji_type: 'DONE' } });

    // Delete reaction companion
    mock.controls.expireNextTokenOnce = true;
    await client.deleteMessageReaction('om_msg_02', 'rxn_2');
    assert.equal(mock.tokenCalls, 3);
    const delReq = mock.requests[mock.requests.length - 1];
    assert.equal(delReq.method, 'DELETE');
    assert.equal(delReq.url, '/im/v1/messages/om_msg_02/reactions/rxn_2');
    assert.equal(delReq.authorization, 'Bearer t-mock-3');

    // Fast timeout bounds slow Feishu reaction API
    mock.controls.reactionDelayMs = 400;
    await assert.rejects(
      () => client.addMessageReaction('om_slow', 'EYES', { timeoutMs: 60 }),
      (err: unknown) => err instanceof FeishuApiError && err.code === 'FEISHU_TIMEOUT' && err.retryable === true,
    );

    // Fail-closed on empty arguments
    await assert.rejects(
      () => client.addMessageReaction('   '),
      (err: unknown) => err instanceof FeishuApiError && err.code === 'FEISHU_INVALID_ARGUMENT',
    );
    await assert.rejects(
      () => client.deleteMessageReaction('om_1', ' '),
      (err: unknown) => err instanceof FeishuApiError && err.code === 'FEISHU_INVALID_ARGUMENT',
    );
  });

  it('responds once to over-budget webhook and poll messages without inbox delivery', async () => {
    const adapter = new FeishuAdapter({
      appId: 'cli_bot_self', appSecret: 'sec_test', apiBase: mock.url, verificationToken: 'vtok_test',
      ownerOpenId: 'ou_owner_01', defaultChatId: 'oc_chat_1', inboundMode: 'both', inboundPollMs: 60_000, inboundInitialStartTimeSec: 1_765_000_000,
    });
    const reason = '工作区已达到每日 API 预算上限';
    const notices: string[] = [];
    adapter.sendText = async (_, text) => {
      notices.push(text);
      return { ok: true, channel: 'feishu', deliveredAt: Date.now() };
    };
    let delivered = 0;
    await adapter.start({ ...testAdapterContext, workspaceBudgetBlock: () => reason,
      onInbound: async () => ({ inboxSeq: ++delivered, syncSeq: 1 }) });
    try {
      const event = makeWebhookEvent({ eventId: 'evt_budget', messageId: 'om_budget' });
      assert.equal((await adapter.handleWebhook({}, event)).body.reason, reason);
      await adapter.handleWebhook({}, event);
      mock.controls.pollItems = [{
        message_id: 'om_poll_budget', msg_type: 'text', create_time: '1765000012000', chat_id: 'oc_chat_1',
        sender: { id: 'ou_owner_01', sender_type: 'user' }, body: { content: JSON.stringify({ text: 'hello' }) },
      }];
      assert.equal(await adapter.pollInboundOnce(), 0);
      assert.equal(await adapter.pollInboundOnce(), 0);
      assert.equal(delivered, 0);
      assert.deepEqual(notices, [reason, reason]);
    } finally {
      await adapter.stop();
    }
  });

  it('inbound webhook fires EYES reaction asynchronously without blocking ingest on slow/500 reaction API and skips duplicates/bots', async () => {
    const warnings: Array<{ level: string; event: string; data?: Record<string, unknown> }> = [];
    const delivered: ImInboundMessage[] = [];

    const adapter = new FeishuAdapter({
      appId: 'cli_bot_self',
      appSecret: 'sec_test',
      apiBase: mock.url,
      verificationToken: 'vtok_test',
      ownerOpenId: 'ou_owner_01',
      log: (level, event, data) => warnings.push({ level, event, data }),
    });
    await adapter.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        delivered.push(msg);
        return { inboxSeq: delivered.length, syncSeq: delivered.length };
      },
    });

    try {
      // 1. Slow reaction endpoint (350ms) must NOT block webhook ingest
      mock.controls.reactionDelayMs = 350;
      const t0 = Date.now();
      const res1 = await adapter.handleWebhook(
        {},
        makeWebhookEvent({ eventId: 'evt_1', messageId: 'om_user_1' }),
      );
      const elapsedMs = Date.now() - t0;
      assert.equal(res1.ok, true);
      assert.equal(delivered.length, 1);
      assert.ok(elapsedMs < 200, `Expected non-blocking webhook ingest (<200ms), got ${elapsedMs}ms`);

      await waitFor(() =>
        mock.requests.some((r) => r.method === 'POST' && r.url === '/im/v1/messages/om_user_1/reactions'),
      );
      const rxnReq = mock.requests.find((r) => r.url === '/im/v1/messages/om_user_1/reactions');
      assert.deepEqual(rxnReq?.body, { reaction_type: { emoji_type: 'EYES' } });

      // 2. Duplicate replay must NOT fire another reaction
      mock.controls.reactionDelayMs = 0;
      const countBeforeDup = mock.requests.length;
      const dupRes = await adapter.handleWebhook(
        {},
        makeWebhookEvent({ eventId: 'evt_1', messageId: 'om_user_1' }),
      );
      assert.equal(dupRes.ok, true);
      assert.equal(dupRes.deduplicated, true);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(mock.requests.length, countBeforeDup);

      // 3. Bot / non-user / self sender must NOT fire reaction
      const botRes = await adapter.handleWebhook(
        {},
        makeWebhookEvent({
          eventId: 'evt_bot',
          messageId: 'om_bot_1',
          senderType: 'app',
          senderOpenId: 'cli_other_bot',
        }),
      );
      assert.equal(botRes.ok, true);
      const selfRes = await adapter.handleWebhook(
        {},
        makeWebhookEvent({
          eventId: 'evt_self',
          messageId: 'om_self_1',
          senderType: 'user',
          senderOpenId: 'cli_bot_self',
        }),
      );
      assert.equal(selfRes.ok, true);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(
        mock.requests.some((r) => r.url.includes('om_bot_1') || r.url.includes('om_self_1')),
        false,
      );

      // 4. Reaction endpoint HTTP 500 must NOT fail ingest; logs structured warning
      mock.controls.reactionStatus = 500;
      const errRes = await adapter.handleWebhook(
        {},
        makeWebhookEvent({ eventId: 'evt_2', messageId: 'om_user_2' }),
      );
      assert.equal(errRes.ok, true);
      assert.equal(delivered.some((m) => m.externalMessageId === 'om_user_2'), true);

      await waitFor(() =>
        warnings.some(
          (w) =>
            w.level === 'warn' &&
            w.event === 'feishu.ack_reaction.failed' &&
            w.data?.messageId === 'om_user_2',
        ),
      );
    } finally {
      await adapter.stop();
    }
  });

  it('inbound ack reaction can be disabled via ackReactionEmoji: "" and works on poll inbound too', async () => {
    const delivered: ImInboundMessage[] = [];
    const disabledAdapter = new FeishuAdapter({
      appId: 'cli_test',
      appSecret: 'sec_test',
      apiBase: mock.url,
      verificationToken: 'vtok_test',
      ownerOpenId: 'ou_owner_01',
      ackReactionEmoji: '',
    });
    await disabledAdapter.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        delivered.push(msg);
        return { inboxSeq: delivered.length, syncSeq: delivered.length };
      },
    });
    try {
      const res = await disabledAdapter.handleWebhook(
        {},
        makeWebhookEvent({ eventId: 'evt_off', messageId: 'om_off_1' }),
      );
      assert.equal(res.ok, true);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(mock.requests.length, 0);
    } finally {
      await disabledAdapter.stop();
    }

    // Poll inbound path also fires EYES reaction for valid user messages only
    const pollAdapter = new FeishuAdapter({
      appId: 'cli_poll_bot',
      appSecret: 'sec_test',
      apiBase: mock.url,
      inboundMode: 'poll',
      ownerOpenId: 'ou_owner_01',
      defaultChatId: 'oc_poll_chat',
      inboundPollMs: 60_000,
      inboundInitialStartTimeSec: 1_765_000_000,
    });
    await pollAdapter.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        delivered.push(msg);
        return { inboxSeq: delivered.length, syncSeq: delivered.length };
      },
    });
    try {
      mock.controls.pollItems = [
        {
          message_id: 'om_poll_bot_1',
          msg_type: 'text',
          create_time: String(1_765_000_010 * 1000),
          chat_id: 'oc_poll_chat',
          sender: { id: 'cli_poll_bot', sender_type: 'app' },
          body: { content: JSON.stringify({ text: 'self' }) },
        },
        {
          message_id: 'om_poll_user_1',
          msg_type: 'text',
          create_time: String(1_765_000_012 * 1000),
          chat_id: 'oc_poll_chat',
          sender: { id: 'ou_owner_01', sender_type: 'user' },
          body: { content: JSON.stringify({ text: 'hello' }) },
        },
      ];
      const count = await pollAdapter.pollInboundOnce();
      assert.equal(count, 1);
      await waitFor(() =>
        mock.requests.some((r) => r.method === 'POST' && r.url === '/im/v1/messages/om_poll_user_1/reactions'),
      );
      assert.equal(
        mock.requests.some((r) => r.url.includes('om_poll_bot_1')),
        false,
      );
    } finally {
      await pollAdapter.stop();
    }
  });

  it('fires EYES ack reaction immediately before slow attachment and quoted parent downloads complete, and revokes on abort', async () => {
    const tmpAttachmentsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-feishu-ack-att-'));
    const reactionFired = Promise.withResolvers<void>();
    const releaseDownload = Promise.withResolvers<void>();
    let downloadStarted = false;
    let reactionBeforeDownloadDone = false;
    let deliveredCount = 0;

    const adapter = new FeishuAdapter({
      appId: 'cli_immediate_ack',
      appSecret: 'sec_test',
      verificationToken: 'vtok_test',
      ownerOpenId: 'ou_owner_01',
      ackReactionEmoji: 'EYES',
      attachmentsDir: tmpAttachmentsDir,
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok_ack', expire: 7200 });
        }
        if (url.endsWith('/im/v1/messages/om_slow_media/reactions') && init?.method === 'POST') {
          if (!deliveredCount) reactionBeforeDownloadDone = true;
          reactionFired.resolve();
          return jsonRes({ code: 0, data: { reaction_id: 'rx_fast_1' } });
        }
        if (url.includes('/resources/img_slow_ack')) {
          downloadStarted = true;
          await releaseDownload.promise;
          return new Response(
            Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
            { status: 200, headers: { 'content-type': 'image/png' } },
          );
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    });
    await adapter.start({
      ...testAdapterContext,
      onInbound: async () => ({ inboxSeq: ++deliveredCount, syncSeq: deliveredCount }),
    });
    try {
      const ingestPromise = adapter.handleWebhook(
        {},
        makeBaseWebhookEvent({
          eventId: 'evt_slow_media',
          messageId: 'om_slow_media',
          chatId: 'oc_chat_1',
          senderOpenId: 'ou_owner_01',
          messageType: 'image',
          content: { image_key: 'img_slow_ack' },
        }),
      );
      await waitFor(() => downloadStarted);
      await reactionFired.promise;
      assert.equal(reactionBeforeDownloadDone, true, 'EYES reaction must fire before slow media download finishes');
      assert.equal(deliveredCount, 0, 'inbound dispatch must still be waiting on slow media download');
      releaseDownload.resolve();
      const res = await ingestPromise;
      assert.equal(res.ok, true);
      assert.equal(deliveredCount, 1);
    } finally {
      releaseDownload.resolve();
      await adapter.stop();
      fs.rmSync(tmpAttachmentsDir, { recursive: true, force: true });
    }
  });
});
