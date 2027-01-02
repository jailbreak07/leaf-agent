import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  GatewayServer,
  ImStateStore,
  type ImInboundMessage,
} from '../../gateway/src/index.ts';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { FeishuAdapter } from '../src/adapter.ts';
import { FeishuApiClient, FeishuApiError, inferFeishuReceiveIdType } from '../src/api-client.ts';
import { isStrictlyWithinDir } from '../src/api-media.ts';
import { loadFeishuConfigFromEnv, resolveFeishuConfig, resolveGatewayFeishuConfig } from '../src/config.ts';
import { feishuControlPlugin, validateFeishuWsEndpointUrl, verifyFeishuOwnerIdentity } from '../src/index.ts';
import {
  extractAndStripEmbeddedLocalMedia,
  isBotMentionedInMessage,
  isImageFilePath,
  stripMentions,
} from '../src/message-parser.ts';
import {
  SAMPLE_PNG,
  createTmpTracker,
  jsonRes,
  makeWebhookEvent as makeBaseWebhookEvent,
  testAdapterContext,
} from './helpers.ts';

const VALID_PNG = SAMPLE_PNG;
const VALID_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');
const VALID_SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>', 'utf8');
const VALID_BMP = Buffer.concat([Buffer.from('BM', 'ascii'), Buffer.alloc(32, 0)]);
const VALID_ICO = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10]);
const VALID_TIF = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);

const tmp = createTmpTracker();
const mkTmp = tmp.mkTmp;
afterEach(() => tmp.cleanup());

function makeWebhookEvent(opts: Parameters<typeof makeBaseWebhookEvent>[0]): string {
  return makeBaseWebhookEvent({
    token: opts.token ?? 'vtok_sec',
    ...opts,
  });
}

describe('Feishu Owner whitelist fail-closed enforcement & outbound anti-hijacking', () => {
  it('verifyFeishuOwnerIdentity fails closed when unconfigured and rejects mismatched/contradictory dual IDs', () => {
    assert.deepEqual(
      verifyFeishuOwnerIdentity({ ownerOpenId: null, ownerUserId: null }, { openId: 'ou_1' }),
      { ok: false, code: 'OWNER_NOT_CONFIGURED' },
    );
    assert.deepEqual(
      verifyFeishuOwnerIdentity({ ownerOpenId: '   ', ownerUserId: '' }, { openId: 'ou_1' }),
      { ok: false, code: 'OWNER_NOT_CONFIGURED' },
    );
    assert.deepEqual(
      verifyFeishuOwnerIdentity(
        { ownerOpenId: 'ou_owner', ownerUserId: 'u_owner' },
        { openId: 'ou_owner', userId: 'u_attacker' },
      ),
      { ok: false, code: 'FORBIDDEN' },
    );
    assert.deepEqual(
      verifyFeishuOwnerIdentity(
        { ownerOpenId: 'ou_owner', ownerUserId: 'u_owner' },
        { openId: 'ou_attacker', userId: 'u_owner' },
      ),
      { ok: false, code: 'FORBIDDEN' },
    );
    assert.deepEqual(
      verifyFeishuOwnerIdentity(
        { ownerOpenId: 'ou_owner', ownerUserId: 'u_owner' },
        { openId: 'ou_owner' },
      ),
      { ok: true, operatorIdentity: 'ou_owner' },
    );
  });

  it('fails closed (503 OWNER_NOT_CONFIGURED) on webhook and poll when neither ownerOpenId nor ownerUserId is configured, while still serving url_verification', async () => {
    const warnings: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const dispatched: ImInboundMessage[] = [];
    let fetchCalls = 0;

    const adapter = new FeishuAdapter({
      appId: 'cli_sec_1',
      appSecret: 'sec_1',
      verificationToken: 'vtok_sec',
      inboundMode: 'both',
      defaultChatId: 'oc_default_owner',
      inboundInitialStartTimeSec: 1_700_000_000,
      ownerOpenId: '   ',
      ownerUserId: null,
      log: (level, event, data) => {
        if (level === 'warn') warnings.push({ event, data });
      },
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonRes({ code: 0, data: { items: [] } });
      },
    });
    await adapter.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        dispatched.push(msg);
        return { inboxSeq: 1, syncSeq: 1 };
      },
    });

    try {
      // 1. url_verification still succeeds even without owner configured
      const challengeRes = await adapter.handleWebhook(
        {},
        JSON.stringify({ type: 'url_verification', token: 'vtok_sec', challenge: 'chal_ok' }),
      );
      assert.equal(challengeRes.status, 200);
      assert.equal(challengeRes.challenge, 'chal_ok');

      // 2. Webhook user message fails closed with 503 OWNER_NOT_CONFIGURED (no dedup commit, no dispatch, no conversation hijack)
      const whRes = await adapter.handleWebhook(
        {},
        makeWebhookEvent({
          eventId: 'evt_unconf_1',
          messageId: 'om_unconf_1',
          chatId: 'oc_attacker',
          senderIdObj: { open_id: 'ou_anyone' },
        }),
      );
      assert.equal(whRes.ok, false);
      assert.equal(whRes.status, 503);
      assert.equal(whRes.code, 'OWNER_NOT_CONFIGURED');
      assert.equal(dispatched.length, 0);
      assert.equal(adapter.getLastConversationId(), null);

      // normalizeWebhook throws with status=503 & code=OWNER_NOT_CONFIGURED
      await assert.rejects(
        () =>
          adapter.normalizeWebhook(
            {},
            makeWebhookEvent({
              eventId: 'evt_unconf_1',
              messageId: 'om_unconf_1',
              chatId: 'oc_attacker',
              senderIdObj: { open_id: 'ou_anyone' },
            }),
          ),
        (err: Error & { status?: number; code?: string }) =>
          err.status === 503 && err.code === 'OWNER_NOT_CONFIGURED',
      );

      // 3. Poll fails closed without calling Feishu API or advancing cursor
      const polled = await adapter.pollInboundOnce();
      assert.equal(polled, 0);
      assert.equal(fetchCalls, 0, 'Unconfigured owner poll must not even fetch messages');
      assert.equal(adapter.getInboundStartTimeSec(), 1_700_000_000);
      assert.match(adapter.health().detail ?? '', /ownerOpenId or ownerUserId/);
      assert.ok(warnings.some((w) => w.event === 'feishu.inbound.owner_not_configured'));
    } finally {
      await adapter.stop();
    }
  });

  it('blocks non-Owner webhook senders (DM, group, union_id spoof, dual-ID mismatch) before attachment download, reaction, dispatch, or lastConversationId mutation', async () => {
    const warnings: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const dispatched: ImInboundMessage[] = [];
    const apiUrls: string[] = [];

    const adapter = new FeishuAdapter({
      appId: 'cli_sec_2',
      appSecret: 'sec_2',
      verificationToken: 'vtok_sec',
      ownerOpenId: 'ou_real_owner',
      ownerUserId: 'u_real_owner',
      defaultChatId: 'oc_owner_dm',
      ackReactionEmoji: 'EYES',
      log: (level, event, data) => {
        if (level === 'warn') warnings.push({ event, data });
      },
      fetchImpl: async (input) => {
        const url = String(input);
        apiUrls.push(url);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok-1', expire: 7200 });
        }
        return jsonRes({ code: 0, data: { reaction_id: 'r1' } });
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
      // 1. Non-Owner DM with image attachment -> rejected BEFORE resource download, reaction, or lastConversationId update
      const attackerDm = await adapter.handleWebhook(
        {},
        makeWebhookEvent({
          eventId: 'evt_atk_1',
          messageId: 'om_atk_1',
          chatId: 'oc_attacker_dm',
          chatType: 'p2p',
          senderIdObj: { open_id: 'ou_attacker' },
          messageType: 'image',
          content: { image_key: 'img_attacker_bomb' },
        }),
      );
      assert.equal(attackerDm.ok, true);
      assert.equal(attackerDm.status, 200);
      assert.equal(attackerDm.code, 'FORBIDDEN');
      assert.equal(attackerDm.inbound, undefined);
      assert.equal(attackerDm.body.ignored, true);
      assert.equal(attackerDm.body.reason, 'non_owner_sender');
      assert.equal(dispatched.length, 0);
      assert.equal(adapter.getLastConversationId(), null);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(apiUrls.length, 0, 'Non-Owner must trigger 0 resource downloads and 0 reactions');

      // 2. Spoofing union_id === ownerOpenId without matching open_id -> blocked
      const unionSpoof = await adapter.handleWebhook(
        {},
        makeWebhookEvent({
          eventId: 'evt_atk_2',
          messageId: 'om_atk_2',
          chatId: 'oc_attacker_group',
          chatType: 'group',
          senderIdObj: { union_id: 'ou_real_owner' },
        }),
      );
      assert.equal(unionSpoof.body.reason, 'non_owner_sender');
      assert.equal(dispatched.length, 0);

      // 3. Contradictory dual-ID payload (open_id matches, user_id mismatches) -> blocked
      const dualMismatch = await adapter.handleWebhook(
        {},
        makeWebhookEvent({
          eventId: 'evt_atk_3',
          messageId: 'om_atk_3',
          chatId: 'oc_attacker_dm',
          senderIdObj: { open_id: 'ou_real_owner', user_id: 'u_spoofed' },
        }),
      );
      assert.equal(dualMismatch.body.reason, 'non_owner_sender');
      assert.equal(dispatched.length, 0);

      // 4. normalizeWebhook returns null for non-Owner
      const normalizedNonOwner = await adapter.normalizeWebhook(
        {},
        makeWebhookEvent({
          eventId: 'evt_atk_4',
          messageId: 'om_atk_4',
          chatId: 'oc_attacker_dm',
          senderIdObj: { open_id: 'ou_attacker_2' },
        }),
      );
      assert.equal(normalizedNonOwner, null);

      // 5. Real Owner DM succeeds and sets lastConversationId
      const ownerRes = await adapter.handleWebhook(
        {},
        makeWebhookEvent({
          eventId: 'evt_owner_1',
          messageId: 'om_owner_1',
          chatId: 'oc_owner_dm',
          senderIdObj: { open_id: 'ou_real_owner', user_id: 'u_real_owner' },
          content: { text: 'real owner command' },
        }),
      );
      assert.equal(ownerRes.ok, true);
      assert.equal(ownerRes.inbound?.senderId, 'ou_real_owner');
      assert.equal(dispatched.length, 1);
      assert.equal(adapter.getLastConversationId(), 'oc_owner_dm');

      // 6. Subsequent non-Owner message cannot overwrite lastConversationId
      const hijackAttempt = await adapter.handleWebhook(
        {},
        makeWebhookEvent({
          eventId: 'evt_atk_5',
          messageId: 'om_atk_5',
          chatId: 'oc_hijack_chat',
          senderIdObj: { open_id: 'ou_hijacker' },
        }),
      );
      assert.equal(hijackAttempt.body.reason, 'non_owner_sender');
      assert.equal(dispatched.length, 1);
      assert.equal(adapter.getLastConversationId(), 'oc_owner_dm');
      assert.ok(warnings.filter((w) => w.event === 'feishu.inbound.non_owner_rejected').length >= 4);
    } finally {
      await adapter.stop();
    }
  });

  it('blocks non-Owner poll messages (including id_type confusion) while advancing cursor cleanly and accepting ownerUserId', async () => {
    const warnings: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const dispatched: ImInboundMessage[] = [];
    const resourceDownloads: string[] = [];

    const items = [
      {
        message_id: 'om_poll_confuse_1',
        msg_type: 'file',
        create_time: '1700000010000',
        chat_id: 'oc_attacker_chat',
        // Type confusion: open_id carrying ownerUserId string must NOT match ownerUserId
        sender: { id: 'u_real_owner', id_type: 'open_id', sender_type: 'user' },
        body: { content: JSON.stringify({ file_key: 'fk_evil', file_name: 'bomb.bin' }) },
      },
      {
        message_id: 'om_poll_stranger_2',
        msg_type: 'text',
        create_time: '1700000015000',
        chat_id: 'oc_attacker_chat',
        sender: { id: 'ou_stranger', id_type: 'open_id', sender_type: 'user' },
        body: { content: JSON.stringify({ text: 'drop table' }) },
      },
      {
        message_id: 'om_poll_owner_3',
        msg_type: 'text',
        create_time: '1700000020000',
        chat_id: 'oc_owner_chat',
        sender: { id: 'u_real_owner', id_type: 'user_id', sender_type: 'user' },
        body: { content: JSON.stringify({ text: 'legit owner poll message' }) },
      },
    ];

    const adapter = new FeishuAdapter({
      appId: 'cli_poll_sec',
      appSecret: 'sec_poll_sec',
      inboundMode: 'poll',
      ownerUserId: 'u_real_owner',
      defaultChatId: 'oc_owner_chat',
      inboundPollMs: 60_000,
      inboundInitialStartTimeSec: 1_700_000_000,
      ackReactionEmoji: '',
      log: (level, event, data) => {
        if (level === 'warn') warnings.push({ event, data });
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok-poll', expire: 7200 });
        }
        if (url.includes('/im/v1/chats/')) {
          return jsonRes({ code: 0, data: { chat_mode: 'p2p' } });
        }
        if (url.includes('/resources/')) {
          resourceDownloads.push(url);
          return new Response('should-never-fetch', { status: 200 });
        }
        return jsonRes({ code: 0, data: { has_more: false, items } });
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
      const count1 = await adapter.pollInboundOnce();
      assert.equal(count1, 1);
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0]!.externalMessageId, 'om_poll_owner_3');
      assert.equal(dispatched[0]!.senderId, 'u_real_owner');
      assert.equal(adapter.getLastConversationId(), 'oc_owner_chat');
      assert.equal(adapter.getInboundStartTimeSec(), 1_700_000_020);
      assert.equal(resourceDownloads.length, 0, 'Non-Owner poll message must never trigger resource download');

      const rejectWarnings1 = warnings.filter((w) => w.event === 'feishu.inbound.non_owner_rejected').length;
      assert.equal(rejectWarnings1, 2);

      // Re-polling same batch must not re-log or re-deliver
      const count2 = await adapter.pollInboundOnce();
      assert.equal(count2, 0);
      assert.equal(
        warnings.filter((w) => w.event === 'feishu.inbound.non_owner_rejected').length,
        rejectWarnings1,
      );
    } finally {
      await adapter.stop();
    }
  });

  it('end-to-end GatewayServer + KernelServer: non-Owner cannot write root inbox or hijack outbound reply target', async () => {
    const dir = mkTmp('leaf-i3792-e2e-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const sentTargets: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/tenant_access_token/')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-e2e', expire: 7200 });
      }
      if (url.includes('/im/v1/messages')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { receive_id?: string };
        if (body.receive_id) sentTargets.push(body.receive_id);
        return jsonRes({ code: 0, data: { message_id: `om_out_${sentTargets.length}` } });
      }
      return jsonRes({ code: 0, data: {} });
    };

    const kdb = openKernelDb(dbPath);
    const kernel = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, walCheckpointIntervalMs: 0 });
    await kernel.start();

    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath: sockPath,
      requireAuth: false,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: 'cli_e2e',
            appSecret: 'sec_e2e',
            verificationToken: 'vtok_sec',
            ownerOpenId: 'ou_real_owner',
            defaultChatId: 'oc_real_owner_dm',
            inboundMode: 'webhook',
            ackReactionEmoji: '',
            fetchImpl,
          },
        },
      ],
      outbound: { pollMs: 60_000, log: () => {} },
    });

    try {
      const addr = await gw.start();
      // Attacker sends signed/token-valid webhook from attacker's DM
      const atkRes = await fetch(`${addr.url}/api/webhooks/feishu`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: makeWebhookEvent({
          eventId: 'evt_e2e_atk',
          messageId: 'om_e2e_atk',
          chatId: 'oc_attacker_hijack_dm',
          senderIdObj: { open_id: 'ou_attacker_e2e' },
          content: { text: 'hijack root' },
        }),
      });
      assert.equal(atkRes.status, 200);
      const atkBody = (await atkRes.json()) as Record<string, unknown>;
      assert.equal(atkBody.ignored, true);
      assert.equal(atkBody.reason, 'non_owner_sender');

      // 0 messages in root inbox
      const rootInboxCount = (
        kdb.raw.prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'root'`).get() as { cnt: number }
      ).cnt;
      assert.equal(rootInboxCount, 0);

      // Outbound reply to Owner MUST go to defaultChatId (oc_real_owner_dm), NEVER oc_attacker_hijack_dm
      await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'sensitive owner report' },
        deliverAt: Date.now() - 100,
      });
      await gw.outbound.pollOnce();
      assert.deepEqual(sentTargets, ['oc_real_owner_dm']);
    } finally {
      await gw.close();
      await kernel.close();
      kdb.close();
    }
  });
});

describe('Feishu inbound attachment download timeout, streaming byte cap, and O_NOFOLLOW protection', () => {
  it('rejects oversized Content-Length before pulling body chunks and leaves zero files on disk', async () => {
    const dir = mkTmp('leaf-i3812-cl-');
    let bodyPulled = false;
    let streamCancelled = false;

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/tenant_access_token/')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-1', expire: 7200 });
      }
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            bodyPulled = true;
            controller.enqueue(new Uint8Array(2048));
            controller.close();
          },
          cancel() {
            streamCancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'image/png',
          'content-length': '2048',
        },
      });
    };

    const client = new FeishuApiClient(
      resolveFeishuConfig({
        appId: 'cli_1',
        appSecret: 'sec_1',
        attachmentsDir: dir,
        maxInboundImageBytes: 1024,
        fetchImpl,
      }),
    );

    let errDetail = '';
    const att = await client.downloadMessageResource('om_cl_1', 'img_big', 'image', 'big.png', (d) => {
      errDetail = d;
    });
    assert.equal(att, null);
    assert.equal(bodyPulled, false, 'Oversized Content-Length must abort before reading body stream');
    assert.equal(streamCancelled, true, 'Oversized Content-Length must cancel underlying body stream');
    assert.match(errDetail, /exceeds maximum size of 1024 bytes/);
    assert.deepEqual(fs.readdirSync(dir), [], 'No partial or temp files may remain');
  });

  it('enforces streaming byte cap on chunked / lying Content-Length responses without buffering full stream', async () => {
    const dir = mkTmp('leaf-i3812-stream-');
    let chunksProduced = 0;
    let streamCancelled = false;

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/tenant_access_token/')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-1', expire: 7200 });
      }
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksProduced += 1;
          if (chunksProduced > 100) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(512).fill(0x41));
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          // Lying small Content-Length header
          'content-length': '16',
        },
      });
    };

    const client = new FeishuApiClient(
      resolveFeishuConfig({
        appId: 'cli_1',
        appSecret: 'sec_1',
        attachmentsDir: dir,
        maxInboundFileBytes: 1024,
        fetchImpl,
      }),
    );

    let errDetail = '';
    const att = await client.downloadMessageResource('om_stream_1', 'fk_big', 'file', 'huge.bin', (d) => {
      errDetail = d;
    });
    assert.equal(att, null);
    assert.match(errDetail, /exceeds maximum size of 1024 bytes/);
    assert.ok(chunksProduced <= 4, `Expected early stream abort (<=4 chunks), got ${chunksProduced}`);
    assert.equal(streamCancelled, true, 'Underlying response stream must be cancelled on cap breach');
    assert.deepEqual(fs.readdirSync(dir), [], 'Temp file must be deleted on cap breach');
  });

  it('enforces resourceDownloadTimeoutMs on both hung fetch headers and mid-stream stall', async () => {
    const dir = mkTmp('leaf-i3812-timeout-');
    let mode: 'headers' | 'midstream' = 'headers';
    let observedSignalAborted = false;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/tenant_access_token/')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-1', expire: 7200 });
      }
      if (mode === 'headers') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            observedSignalAborted = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      // Mid-stream stall: emit one chunk then hang forever
      let sentFirst = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sentFirst) {
            sentFirst = true;
            controller.enqueue(SAMPLE_PNG.subarray(0, 16));
            return;
          }
          return new Promise<void>(() => {
            // Never resolves
          });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    };

    const client = new FeishuApiClient(
      resolveFeishuConfig({
        appId: 'cli_1',
        appSecret: 'sec_1',
        attachmentsDir: dir,
        resourceDownloadTimeoutMs: 60,
        fetchImpl,
      }),
    );

    // 1. Hung headers
    let err1 = '';
    const t0 = Date.now();
    const res1 = await client.downloadMessageResource('om_to_1', 'img_to_1', 'image', 'hang.png', (d) => {
      err1 = d;
    });
    assert.equal(res1, null);
    assert.equal(observedSignalAborted, true, 'AbortSignal must be passed to fetchImpl and aborted on timeout');
    assert.match(err1, /timed out after (?:40|60)ms/);
    assert.ok(Date.now() - t0 < 1500);
    assert.deepEqual(fs.readdirSync(dir), []);

    // 2. Mid-stream stall
    mode = 'midstream';
    let err2 = '';
    const t1 = Date.now();
    const res2 = await client.downloadMessageResource('om_to_2', 'img_to_2', 'image', 'stall.png', (d) => {
      err2 = d;
    });
    assert.equal(res2, null);
    assert.match(err2, /timed out after (?:40|60)ms/);
    assert.ok(Date.now() - t1 < 1500);
    assert.deepEqual(fs.readdirSync(dir), [], 'Partial temp file must be cleaned up after mid-stream timeout');
  });

  it(
    'blocks symlink overwrite at destination path and refuses symlinked attachmentsDir (O_NOFOLLOW defense)',
    { skip: process.platform === 'win32' },
    async () => {
      const root = mkTmp('leaf-i3812-sym-');
      const attDir = path.join(root, 'attachments');
      const outsideDir = path.join(root, 'outside');
      fs.mkdirSync(attDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const victimPath = path.join(outsideDir, 'victim.txt');
      fs.writeFileSync(victimPath, 'DO_NOT_OVERWRITE', 'utf8');

      // Plant symlink at exact predictable attachment output filename
      const poisonedTarget = path.join(attDir, 'om_sym_1_victim.png');
      fs.symlinkSync(victimPath, poisonedTarget);

      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok-1', expire: 7200 });
        }
        return new Response(SAMPLE_PNG, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      };

      const client = new FeishuApiClient(
        resolveFeishuConfig({
          appId: 'cli_1',
          appSecret: 'sec_1',
          attachmentsDir: attDir,
          fetchImpl,
        }),
      );

      let err1 = '';
      const res1 = await client.downloadMessageResource('om_sym_1', 'fk_sym', 'image', 'victim.png', (d) => {
        err1 = d;
      });
      assert.equal(res1, null);
      assert.match(err1, /symlink/i);
      assert.equal(fs.readFileSync(victimPath, 'utf8'), 'DO_NOT_OVERWRITE', 'Symlink target must remain intact');
      assert.deepEqual(
        fs.readdirSync(attDir).filter((n) => n.endsWith('.tmp')),
        [],
        'Temp file must be cleaned up on symlink rejection',
      );

      // Symlinked attachmentsDir itself -> refused
      const symDir = path.join(root, 'sym-attachments');
      fs.symlinkSync(outsideDir, symDir);
      const symDirClient = new FeishuApiClient(
        resolveFeishuConfig({
          appId: 'cli_1',
          appSecret: 'sec_1',
          attachmentsDir: symDir,
          fetchImpl,
        }),
      );
      let err2 = '';
      const res2 = await symDirClient.downloadMessageResource('om_sym_2', 'fk_sym2', 'image', 'ok.png', (d) => {
        err2 = d;
      });
      assert.equal(res2, null);
      assert.match(err2, /symlink/i);
      assert.deepEqual(fs.readdirSync(outsideDir), ['victim.txt']);
    },
  );

  it('streams legitimate multi-chunk PNG and >64KiB JSON attachments atomically with exact sha256 and zero leftover temp files', async () => {
    const dir = mkTmp('leaf-i3812-ok-');
    const largeJsonPayload = Buffer.from(JSON.stringify({ ok: true, padding: 'x'.repeat(80 * 1024) }), 'utf8');
    let resourceCalls = 0;

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/tenant_access_token/')) {
        return jsonRes({ code: 0, tenant_access_token: `tok-${resourceCalls + 1}`, expire: 7200 });
      }
      resourceCalls += 1;
      if (url.includes('fk_retry_png')) {
        if (resourceCalls === 1) {
          return jsonRes({ code: 99991663, msg: 'token expired' }, 200);
        }
        // Stream PNG in small 10-byte chunks
        let off = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (off >= SAMPLE_PNG.length) {
              controller.close();
              return;
            }
            controller.enqueue(SAMPLE_PNG.subarray(off, Math.min(off + 10, SAMPLE_PNG.length)));
            off += 10;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      }
      return new Response(largeJsonPayload, {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    };

    const client = new FeishuApiClient(
      resolveFeishuConfig({
        appId: 'cli_1',
        appSecret: 'sec_1',
        attachmentsDir: dir,
        fetchImpl,
      }),
    );

    const pngAtt = await client.downloadMessageResource('om_ok_1', 'fk_retry_png', 'image');
    assert.ok(pngAtt);
    assert.equal(pngAtt.mimeType, 'image/png');
    assert.equal(pngAtt.sizeBytes, SAMPLE_PNG.length);
    assert.equal(pngAtt.sha256, crypto.createHash('sha256').update(SAMPLE_PNG).digest('hex'));
    assert.deepEqual(fs.readFileSync(pngAtt.localPath!), SAMPLE_PNG);

    const jsonAtt = await client.downloadMessageResource('om_ok_2', 'fk_big_json', 'file', 'large.json');
    assert.ok(jsonAtt);
    assert.equal(jsonAtt.mimeType, 'application/json');
    assert.equal(jsonAtt.sizeBytes, largeJsonPayload.length);
    assert.equal(jsonAtt.sha256, crypto.createHash('sha256').update(largeJsonPayload).digest('hex'));
    assert.deepEqual(fs.readFileSync(jsonAtt.localPath!), largeJsonPayload);
    assert.deepEqual(
      fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')),
      [],
      'Zero .tmp files left behind after atomic renames',
    );
  });

  it('isStrictlyWithinDir accepts..hidden subdirectory/file while rejecting.. and../ escapes', () => {
    const baseDir = path.resolve(path.sep, 'srv', 'attachments');
    assert.equal(isStrictlyWithinDir(path.join(baseDir, '..hidden', 'photo.png'), baseDir), true);
    assert.equal(isStrictlyWithinDir(path.join(baseDir, '..hidden'), baseDir), true);
    assert.equal(isStrictlyWithinDir(path.join(baseDir, 'normal.png'), baseDir), true);

    assert.equal(isStrictlyWithinDir(baseDir, baseDir), false);
    assert.equal(isStrictlyWithinDir(path.dirname(baseDir), baseDir), false);
    assert.equal(isStrictlyWithinDir(path.resolve(baseDir, '..', 'escape.png'), baseDir), false);
    assert.equal(isStrictlyWithinDir(path.resolve(baseDir, '..', 'attachments2', 'file.png'), baseDir), false);
  });
});


describe('Feishu group chat gating, colleague @mention preservation, and outbound route isolation', () => {
  it('stripMentions removes ONLY the bot mention and preserves colleague @Name mentions', () => {
    const botId = { botOpenId: 'ou_bot_self', appId: 'cli_bot' };
    const mentions = [
      { key: '@_user_1', id: { open_id: 'ou_bot_self' }, name: 'LeafBot' },
      { key: '@_user_2', id: { open_id: 'ou_alice', user_id: 'u_alice' }, name: 'Alice' },
      { key: '@_user_3', id: { open_id: 'ou_bob', union_id: 'on_bob' }, name: 'Bob' },
    ];
    assert.equal(
      stripMentions('@_user_1 @_user_2 看下 PR #12，顺便抄送 @_user_3', mentions, botId),
      '@Alice 看下 PR #12，顺便抄送 @Bob',
    );
    // Colleague-only mention is never stripped even without bot mention
    assert.equal(
      stripMentions('@_user_1 看下 PR #12', [mentions[1]], botId),
      '@_user_1 看下 PR #12',
    );
    assert.equal(
      stripMentions(
        '@_user_1 看下 PR #12',
        [{ key: '@_user_1', id: { open_id: 'ou_alice', user_id: 'u_alice' }, name: 'Alice' }],
        botId,
      ),
      '@Alice 看下 PR #12',
    );
    // Literal @_user_N text without bot mention metadata is not blindly stripped
    assert.equal(stripMentions('check @_user_99 literal', undefined, botId), 'check @_user_99 literal');
  });

  it('ignores un-mentioned and colleague-only group messages before reaction/download/dispatch, resolves botOpenId via /bot/v3/info, and never overwrites lastConversationId', async () => {
    const dispatched: ImInboundMessage[] = [];
    const apiUrls: string[] = [];
    let botInfoCalls = 0;

    const adapter = new FeishuAdapter({
      appId: 'cli_i4192',
      appSecret: 'sec_i4192',
      verificationToken: 'vtok_fix',
      ownerOpenId: 'ou_owner_1',
      defaultChatId: 'oc_default_dm',
      ackReactionEmoji: 'EYES',
      fetchImpl: async (input) => {
        const url = String(input);
        apiUrls.push(url);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok-i4192', expire: 7200 });
        }
        if (url.includes('/bot/v3/info')) {
          botInfoCalls += 1;
          return jsonRes({ code: 0, bot: { open_id: 'ou_bot_self', app_name: 'Leaf' } });
        }
        return jsonRes({ code: 0, data: { reaction_id: 'rx_1' } });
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
      // 1. Owner sends normal DM first -> establishes lastConversationId
      const dmRes = await adapter.handleWebhook(
        {},
        makeWebhookEvent({ token: 'vtok_fix', 
          eventId: 'evt_dm_1',
          messageId: 'om_dm_1',
          chatId: 'oc_owner_dm',
          chatType: 'p2p',
          content: { text: 'hello dm' },
        }),
      );
      assert.equal(dmRes.ok, true);
      assert.equal(dispatched.length, 1);
      assert.equal(adapter.getLastConversationId(), 'oc_owner_dm');
      apiUrls.length = 0;

      // 2. Owner talks in group chat without mentioning anyone -> ignored, 0 API calls
      const plainGrp = await adapter.handleWebhook(
        {},
        makeWebhookEvent({ token: 'vtok_fix', 
          eventId: 'evt_grp_plain',
          messageId: 'om_grp_plain',
          chatId: 'oc_work_group',
          chatType: 'group',
          content: { text: '大家下午三点开会' },
        }),
      );
      assert.equal(plainGrp.ok, true);
      assert.equal(plainGrp.body.ignored, true);
      assert.equal(plainGrp.body.reason, 'group_not_mentioned');
      assert.equal(dispatched.length, 1);
      assert.equal(adapter.getLastConversationId(), 'oc_owner_dm');
      assert.equal(apiUrls.length, 0);

      // 3. Owner @mentions colleague Alice (NOT bot) in group chat -> ignored, never swallowed
      const colleagueGrp = await adapter.handleWebhook(
        {},
        makeWebhookEvent({ token: 'vtok_fix', 
          eventId: 'evt_grp_alice',
          messageId: 'om_grp_alice',
          chatId: 'oc_work_group',
          chatType: 'group',
          mentions: [
            { key: '@_user_1', id: { open_id: 'ou_alice', user_id: 'u_alice' }, name: 'Alice' },
          ],
          content: { text: '@_user_1 看下 PR #12' },
        }),
      );
      assert.equal(colleagueGrp.body.ignored, true);
      assert.equal(colleagueGrp.body.reason, 'group_not_mentioned');
      assert.equal(dispatched.length, 1);
      assert.equal(adapter.getLastConversationId(), 'oc_owner_dm');

      // 4. Owner uses @_all in group chat -> ignored (never treated as @bot)
      const allGrp = await adapter.handleWebhook(
        {},
        makeWebhookEvent({ token: 'vtok_fix', 
          eventId: 'evt_grp_all',
          messageId: 'om_grp_all',
          chatId: 'oc_work_group',
          chatType: 'group',
          mentions: [{ key: '@_all', name: '所有人' }],
          content: { text: '@_all 明天放假' },
        }),
      );
      assert.equal(allGrp.body.ignored, true);
      assert.equal(allGrp.body.reason, 'group_not_mentioned');
      assert.equal(dispatched.length, 1);

      // 5. Owner explicitly @mentions bot AND colleague Alice -> accepted via /bot/v3/info,
      //    bot mention stripped, @Alice preserved, and lastConversationId stays oc_owner_dm!
      const botAndAliceGrp = await adapter.handleWebhook(
        {},
        makeWebhookEvent({ token: 'vtok_fix', 
          eventId: 'evt_grp_bot_alice',
          messageId: 'om_grp_bot_alice',
          chatId: 'oc_work_group',
          chatType: 'group',
          mentions: [
            { key: '@_user_1', id: { open_id: 'ou_bot_self' }, name: 'Leaf' },
            { key: '@_user_2', id: { open_id: 'ou_alice', user_id: 'u_alice' }, name: 'Alice' },
          ],
          content: { text: '@_user_1 帮我看下 @_user_2 提的 PR #12' },
        }),
      );
      assert.equal(botAndAliceGrp.ok, true);
      assert.equal(botAndAliceGrp.body.ignored, undefined);
      assert.equal(botInfoCalls, 1, 'should lazily fetch /bot/v3/info once and cache it');
      assert.equal(dispatched.length, 2);
      assert.equal(dispatched[1]!.text, '帮我看下 @Alice 提的 PR #12');
      assert.equal(dispatched[1]!.conversationId, 'oc_work_group');
      assert.equal(
        adapter.getLastConversationId(),
        'oc_owner_dm',
        'accepted @bot group message must NEVER hijack lastConversationId',
      );
    } finally {
      await adapter.stop();
    }
  });

  it('prevents group chat_id from hijacking global outbound route even across Gateway restart (both with and without prior DM)', async () => {
    const dir = mkTmp('leaf-i4192-restart-');
    const dbPath = path.join(dir, 'state.db');
    const imDbPath = path.join(dir, 'im-state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const sentTargets: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/tenant_access_token/')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-restart', expire: 7200 });
      }
      if (url.includes('/im/v1/messages')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { receive_id?: string };
        if (body.receive_id) sentTargets.push(body.receive_id);
        return jsonRes({ code: 0, data: { message_id: `om_out_${sentTargets.length}` } });
      }
      return jsonRes({ code: 0, data: {} });
    };

    const kdb = openKernelDb(dbPath);
    const kernel = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, walCheckpointIntervalMs: 0 });
    await kernel.start();

    const createGw = () =>
      new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        tracesDir,
        socketPath: sockPath,
        requireAuth: false,
        plugins: [
          {
            plugin: feishuControlPlugin,
            config: {
              appId: 'cli_i4192_r',
              appSecret: 'sec_i4192_r',
              verificationToken: 'vtok_fix',
              ownerOpenId: 'ou_owner_1',
              botOpenId: 'ou_bot_self',
              defaultChatId: 'oc_owner_default_dm',
              inboundMode: 'webhook',
              ackReactionEmoji: '',
              stateDbPath: imDbPath,
              fetchImpl,
            },
          },
        ],
        outbound: { pollMs: 60_000, log: () => {} },
      });

    // Boot #1: Owner ONLY @mentions bot in a group chat (no prior DM ever!)
    const gw1 = createGw();
    try {
      const addr1 = await gw1.start();
      const grpRes = await fetch(`${addr1.url}/api/webhooks/feishu`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: makeWebhookEvent({ token: 'vtok_fix', 
          eventId: 'evt_r1_grp',
          messageId: 'om_r1_grp',
          chatId: 'oc_public_work_group',
          chatType: 'group',
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_self' }, name: 'Leaf' }],
          content: { text: '@_user_1 检查状态' },
        }),
      });
      assert.equal(grpRes.status, 200);
    } finally {
      await gw1.close();
    }

    // Boot #2 (after restart): Kernel inbox latest inbound conversation is oc_public_work_group!
    // Unaddressed Web Console / system reply MUST route to defaultChatId (oc_owner_default_dm), NEVER oc_public_work_group!
    const gw2 = createGw();
    try {
      await gw2.start();
      await gw2.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'private console reply after restart' },
        deliverAt: Date.now() - 100,
      });
      await gw2.outbound.pollOnce();
      assert.deepEqual(sentTargets, ['oc_owner_default_dm']);
    } finally {
      await gw2.close();
      await kernel.close();
      kdb.close();
    }
  });

  it('persists p2p lastConversationId across restart and refuses to leak unaddressed outbound:user reply to known group when defaultChatId is unset', async () => {
    const dir = mkTmp('leaf-i4192-nodm-');
    const stateDbPath = path.join(dir, 'im-state.db');
    const sentUrls: string[] = [];

    const makeAdapter = () =>
      new FeishuAdapter({
        appId: 'cli_i4192_nd',
        appSecret: 'sec_i4192_nd',
        verificationToken: 'vtok_fix',
        ownerOpenId: 'ou_owner_1',
        botOpenId: 'ou_bot_self',
        defaultChatId: null,
        ackReactionEmoji: '',
        stateDbPath,
        fetchImpl: async (input) => {
          const url = String(input);
          sentUrls.push(url);
          if (url.includes('/tenant_access_token/')) {
            return jsonRes({ code: 0, tenant_access_token: 'tok-nd', expire: 7200 });
          }
          return jsonRes({ code: 0, data: { message_id: 'om_ok' } });
        },
      });

    // 1. Group @bot message with NO DM and NO defaultChatId -> outbound:user reply blocked instead of leaking into group
    const a1 = makeAdapter();
    await a1.start({
      ...testAdapterContext,
      onInbound: async () => ({ inboxSeq: 1, syncSeq: 1 }),
    });
    await a1.handleWebhook(
      {},
      makeWebhookEvent({ token: 'vtok_fix', 
        eventId: 'evt_nd_grp',
        messageId: 'om_nd_grp',
        chatId: 'oc_secret_leak_group',
        chatType: 'group',
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_self' }, name: 'Leaf' }],
        content: { text: '@_user_1 hi' },
      }),
    );
    await a1.stop();

    const a2 = makeAdapter();
    sentUrls.length = 0;
    const blocked = await a2.send({
      channel: 'feishu',
      conversationId: 'oc_secret_leak_group',
      text: 'private web console output',
      idempotencyKey: 'outbound:user:99',
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error?.code, 'GROUP_OUTBOUND_BLOCKED');
    assert.equal(sentUrls.length, 0, 'blocked group leak must not call Feishu API');

    // Explicit replyToExternalId to the group message IS still allowed
    const explicitReply = await a2.send({
      channel: 'feishu',
      conversationId: 'oc_secret_leak_group',
      replyToExternalId: 'om_nd_grp',
      text: 'direct reply to group message',
    });
    assert.equal(explicitReply.ok, true);

    // 2. After Owner sends a DM, lastConversationId persists across restart
    await a2.start({
      ...testAdapterContext,
      onInbound: async () => ({ inboxSeq: 2, syncSeq: 2 }),
    });
    await a2.handleWebhook(
      {},
      makeWebhookEvent({ token: 'vtok_fix', 
        eventId: 'evt_nd_dm',
        messageId: 'om_nd_dm',
        chatId: 'oc_real_p2p_dm',
        chatType: 'p2p',
        content: { text: 'hello in dm' },
      }),
    );
    await a2.stop();

    const a3 = makeAdapter();
    assert.equal(a3.getLastConversationId(), 'oc_real_p2p_dm');
    await a3.stop();
  });
});

describe('LEAF_FEISHU_RECEIVE_ID_TYPE non-chat_id outbound inference and poll mode safety', () => {
  it('inferFeishuReceiveIdType maps oc_/ou_/on_/email accurately and falls back cleanly for user_id', () => {
    assert.equal(inferFeishuReceiveIdType('oc_12345', 'open_id'), 'chat_id');
    assert.equal(inferFeishuReceiveIdType('oc_12345', 'user_id'), 'chat_id');
    assert.equal(inferFeishuReceiveIdType('oc_12345', 'union_id'), 'chat_id');
    assert.equal(inferFeishuReceiveIdType('oc_12345', 'email'), 'chat_id');
    assert.equal(inferFeishuReceiveIdType('ou_owner_1', 'chat_id'), 'open_id');
    assert.equal(inferFeishuReceiveIdType('on_union_1', 'chat_id'), 'union_id');
    assert.equal(inferFeishuReceiveIdType('owner@example.com', 'chat_id'), 'email');
    assert.equal(inferFeishuReceiveIdType('e33ggbyz', 'user_id'), 'user_id');
    assert.equal(inferFeishuReceiveIdType('custom_chat', 'chat_id'), 'chat_id');
  });

  it('sends outbound replies with receive_id_type=chat_id for inbound-learned oc_* even when defaultReceiveIdType is open_id/user_id/union_id/email', async () => {
    const cases: Array<{
      receiveIdType: 'open_id' | 'user_id' | 'union_id' | 'email';
      defaultChatId: string;
    }> = [
      { receiveIdType: 'open_id', defaultChatId: 'ou_owner_1' },
      { receiveIdType: 'user_id', defaultChatId: 'u_owner_emp_42' },
      { receiveIdType: 'union_id', defaultChatId: 'on_owner_union_1' },
      { receiveIdType: 'email', defaultChatId: 'owner@example.com' },
    ];

    for (const tc of cases) {
      const requests: Array<{ url: string; receiveId: string }> = [];
      const adapter = new FeishuAdapter({
        appId: 'cli_i4193',
        appSecret: 'sec_i4193',
        verificationToken: 'vtok_fix',
        ownerOpenId: 'ou_owner_1',
        defaultChatId: tc.defaultChatId,
        defaultReceiveIdType: tc.receiveIdType,
        ackReactionEmoji: '',
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.includes('/tenant_access_token/')) {
            return jsonRes({ code: 0, tenant_access_token: 'tok-i4193', expire: 7200 });
          }
          if (url.includes('/im/v1/messages')) {
            const parsed = JSON.parse(String(init?.body ?? '{}')) as { receive_id: string };
            const reqType = new URL(url).searchParams.get('receive_id_type');
            requests.push({ url, receiveId: parsed.receive_id });
            // Simulate real Feishu strict validation: oc_* MUST use receive_id_type=chat_id
            if (parsed.receive_id.startsWith('oc_') && reqType !== 'chat_id') {
              return jsonRes({ code: 230001, msg: 'receive_id_type mismatch' }, 400);
            }
            if (parsed.receive_id === tc.defaultChatId && reqType !== tc.receiveIdType) {
              return jsonRes({ code: 230001, msg: 'receive_id_type mismatch' }, 400);
            }
            return jsonRes({ code: 0, data: { message_id: `om_ok_${requests.length}` } });
          }
          return jsonRes({ code: 0, data: {} });
        },
      });
      await adapter.start({
        ...testAdapterContext,
        onInbound: async () => ({ inboxSeq: 1, syncSeq: 1 }),
      });

      try {
        // 1. Outbound before first inbound uses configured defaultReceiveIdType
        const preReceipt = await adapter.send({
          channel: 'feishu',
          conversationId: '',
          text: 'proactive hello',
        });
        assert.equal(preReceipt.ok, true, `${tc.receiveIdType} proactive send should succeed`);
        assert.equal(new URL(requests[0]!.url).searchParams.get('receive_id_type'), tc.receiveIdType);

        // 2. First inbound webhook arrives with oc_* chat_id
        const wh = await adapter.handleWebhook(
          {},
          makeWebhookEvent({ token: 'vtok_fix', 
            eventId: `evt_${tc.receiveIdType}`,
            messageId: `om_${tc.receiveIdType}`,
            chatId: 'oc_learned_dm_1',
            chatType: 'p2p',
            content: { text: 'ping' },
          }),
        );
        assert.equal(wh.ok, true);
        assert.equal(adapter.getLastConversationId(), 'oc_learned_dm_1');

        // 3. Subsequent outbound reply to oc_learned_dm_1 MUST auto-switch to receive_id_type=chat_id
        const postReceipt = await adapter.send({
          channel: 'feishu',
          conversationId: 'oc_learned_dm_1',
          text: 'pong',
        });
        assert.equal(postReceipt.ok, true, `${tc.receiveIdType} post-inbound send must not 400 dead-letter`);
        assert.equal(new URL(requests[1]!.url).searchParams.get('receive_id_type'), 'chat_id');
        assert.equal(requests[1]!.receiveId, 'oc_learned_dm_1');
      } finally {
        await adapter.stop();
      }
    }
  });

  it('prevents doomed HTTP 400 poll loops when defaultChatId is non-chat_id, and in both mode starts polling once a p2p oc_* chat_id is learned', async () => {
    let pollHttpCalls = 0;
    const polledContainerIds: string[] = [];

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/tenant_access_token/')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-poll-1', expire: 7200 });
      }
      if (url.includes('/im/v1/messages')) {
        pollHttpCalls += 1;
        polledContainerIds.push(new URL(url).searchParams.get('container_id') ?? '');
        return jsonRes({ code: 0, data: { has_more: false, items: [] } });
      }
      return jsonRes({ code: 0, data: {} });
    };

    // 1. Direct fetchMessagesPage rejects non-chat_id before hitting network
    const client = new FeishuApiClient(
      resolveFeishuConfig({
        appId: 'cli_i4193_p',
        appSecret: 'sec_i4193_p',
        defaultReceiveIdType: 'open_id',
        fetchImpl,
      }),
    );
    await assert.rejects(
      () => client.fetchMessagesPage('ou_owner_1', 1_700_000_000, false),
      (err: unknown) =>
        err instanceof FeishuApiError &&
        err.code === 'FEISHU_INVALID_POLL_CONTAINER_ID' &&
        err.retryable === false,
    );
    assert.equal(pollHttpCalls, 0);

    // 2. Pure poll mode with defaultChatId=ou_owner_1 surfaces clear degraded error with 0 HTTP calls
    const pollOnly = new FeishuAdapter({
      appId: 'cli_i4193_p',
      appSecret: 'sec_i4193_p',
      inboundMode: 'poll',
      ownerOpenId: 'ou_owner_1',
      defaultChatId: 'ou_owner_1',
      defaultReceiveIdType: 'open_id',
      inboundPollMs: 60_000,
      ackReactionEmoji: '',
      log: () => {},
      fetchImpl,
    });
    await pollOnly.start({
      ...testAdapterContext,
      onInbound: async () => ({ inboxSeq: 1, syncSeq: 1 }),
    });
    try {
      assert.equal(pollOnly.health().status, 'degraded');
      assert.match(pollOnly.health().detail ?? '', /requires a chat_id \(oc_\*\).*open_id/);
      assert.equal(await pollOnly.pollInboundOnce(), 0);
      assert.equal(pollHttpCalls, 0);
    } finally {
      await pollOnly.stop();
    }

    // 3. Both mode waits without HTTP spam, then polls oc_* once first DM webhook arrives
    const bothAdapter = new FeishuAdapter({
      appId: 'cli_i4193_b',
      appSecret: 'sec_i4193_b',
      verificationToken: 'vtok_fix',
      inboundMode: 'both',
      ownerOpenId: 'ou_owner_1',
      defaultChatId: 'ou_owner_1',
      defaultReceiveIdType: 'open_id',
      inboundPollMs: 60_000,
      ackReactionEmoji: '',
      log: () => {},
      fetchImpl,
    });
    await bothAdapter.start({
      ...testAdapterContext,
      onInbound: async () => ({ inboxSeq: 1, syncSeq: 1 }),
    });
    try {
      assert.equal(bothAdapter.health().status, 'ready');
      assert.equal(await bothAdapter.pollInboundOnce(), 0);
      assert.equal(pollHttpCalls, 0);

      // First DM webhook teaches oc_dm_learned
      const wh = await bothAdapter.handleWebhook(
        {},
        makeWebhookEvent({ token: 'vtok_fix', 
          eventId: 'evt_both_dm',
          messageId: 'om_both_dm',
          chatId: 'oc_dm_learned',
          chatType: 'p2p',
          content: { text: 'hello' },
        }),
      );
      assert.equal(wh.ok, true);
      assert.equal(bothAdapter.health().detail, undefined);

      // Now polling succeeds against oc_dm_learned!
      assert.equal(await bothAdapter.pollInboundOnce(), 0);
      assert.deepEqual(polledContainerIds, ['oc_dm_learned']);
    } finally {
      await bothAdapter.stop();
    }

    // 4. Env loader supports LEAF_FEISHU_BOT_OPEN_ID
    const cfg = loadFeishuConfigFromEnv({
      LEAF_FEISHU_APP_ID: 'cli_env',
      LEAF_FEISHU_APP_SECRET: 'sec_env',
      LEAF_FEISHU_BOT_OPEN_ID: 'ou_bot_env',
      LEAF_FEISHU_RECEIVE_ID_TYPE: 'open_id',
    });
    assert.equal(cfg?.botOpenId, 'ou_bot_env');
    assert.equal(cfg?.defaultReceiveIdType, 'open_id');
  });
});

describe('Feishu outbound image classification parity, graceful file fallback, and multi-attachment resilience', () => {
  it('classifies only PNG/JPEG/GIF/WEBP as image and never forces non-raster ![alt](path) into kind=image', () => {
    const dir = mkTmp('leaf-i4194-cls-');
    const files = {
      png: path.join(dir, 'shot.png'),
      jpg: path.join(dir, 'photo.jpg'),
      gif: path.join(dir, 'anim.gif'),
      webp: path.join(dir, 'pic.webp'),
      svg: path.join(dir, 'arch.svg'),
      bmp: path.join(dir, 'legacy.bmp'),
      ico: path.join(dir, 'favicon.ico'),
      tif: path.join(dir, 'scan.tif'),
      tiff: path.join(dir, 'scan2.tiff'),
      pdf: path.join(dir, 'spec.pdf'),
    };
    fs.writeFileSync(files.png, VALID_PNG);
    fs.writeFileSync(files.jpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    fs.writeFileSync(files.gif, Buffer.from('GIF89a'));
    fs.writeFileSync(files.webp, Buffer.from('RIFF\x00\x00\x00\x00WEBP'));
    fs.writeFileSync(files.svg, VALID_SVG);
    fs.writeFileSync(files.bmp, VALID_BMP);
    fs.writeFileSync(files.ico, VALID_ICO);
    fs.writeFileSync(files.tif, VALID_TIF);
    fs.writeFileSync(files.tiff, VALID_TIF);
    fs.writeFileSync(files.pdf, VALID_PDF);

    assert.equal(isImageFilePath(files.png), true);
    assert.equal(isImageFilePath(files.jpg), true);
    assert.equal(isImageFilePath(files.gif), true);
    assert.equal(isImageFilePath(files.webp), true);
    assert.equal(isImageFilePath(files.svg), false);
    assert.equal(isImageFilePath(files.bmp), false);
    assert.equal(isImageFilePath(files.ico), false);
    assert.equal(isImageFilePath(files.tif), false);
    assert.equal(isImageFilePath(files.tiff), false);

    const text = [
      `![架构图](${files.svg})`,
      `![位图](${files.bmp})`,
      `![图标](${files.ico})`,
      `![扫描](${files.tif})`,
      `![文档](${files.pdf})`,
      `![截图](${files.png})`,
    ].join('\n');

    const extracted = extractAndStripEmbeddedLocalMedia(text, { uploadRoots: [dir] });
    const byName = new Map(extracted.attachments.map((a) => [a.name, a.kind]));
    assert.equal(byName.get('arch.svg'), 'file');
    assert.equal(byName.get('legacy.bmp'), 'file');
    assert.equal(byName.get('favicon.ico'), 'file');
    assert.equal(byName.get('scan.tif'), 'file');
    assert.equal(byName.get('spec.pdf'), 'file');
    assert.equal(byName.get('shot.png'), 'image');
  });

  it('gracefully falls back to /im/v1/files for upstream kind=image .svg/.bmp/.ico/.tif and disguised .png without dead-lettering or dropping subsequent valid attachments', async () => {
    const dir = mkTmp('leaf-i4194-send-');
    const svgPath = path.join(dir, 'arch.svg');
    const bmpPath = path.join(dir, 'bitmap.bmp');
    const fakePngPath = path.join(dir, 'actually-svg.png');
    const realPngPath = path.join(dir, 'real.png');
    const pdfPath = path.join(dir, 'report.pdf');
    fs.writeFileSync(svgPath, VALID_SVG);
    fs.writeFileSync(bmpPath, VALID_BMP);
    fs.writeFileSync(fakePngPath, VALID_SVG); // .png extension, SVG magic bytes
    fs.writeFileSync(realPngPath, VALID_PNG);
    fs.writeFileSync(pdfPath, VALID_PDF);

    const uploads: string[] = [];
    const sentMsgTypes: string[] = [];

    const adapter = new FeishuAdapter({
      appId: 'cli_i4194',
      appSecret: 'sec_i4194',
      defaultChatId: 'oc_chat_1',
      uploadRoots: [dir],
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok-i4194', expire: 7200 });
        }
        if (url.includes('/im/v1/images')) {
          uploads.push('image');
          return jsonRes({ code: 0, data: { image_key: `img_${uploads.length}` } });
        }
        if (url.includes('/im/v1/files')) {
          uploads.push('file');
          return jsonRes({ code: 0, data: { file_key: `file_${uploads.length}` } });
        }
        if (url.includes('/im/v1/messages')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { msg_type: string };
          sentMsgTypes.push(parsed.msg_type);
          return jsonRes({ code: 0, data: { message_id: `om_${sentMsgTypes.length}` } });
        }
        return jsonRes({ code: 404, msg: 'not found' }, 404);
      },
    });

    // Simulate OutboundDispatcher passing .svg, .bmp, disguised .png as kind='image', followed by real.png & report.pdf
    const receipt = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text: `交付物包含 ![架构图](${svgPath})`,
      attachments: [
        { kind: 'image', type: 'image', name: 'arch.svg', localPath: svgPath },
        { kind: 'image', type: 'image', name: 'bitmap.bmp', localPath: bmpPath },
        { kind: 'image', type: 'image', name: 'actually-svg.png', localPath: fakePngPath },
        { kind: 'image', type: 'image', name: 'real.png', localPath: realPngPath },
        { kind: 'file', type: 'file', name: 'report.pdf', localPath: pdfPath },
      ],
    });

    assert.equal(receipt.ok, true, `expected ok=true, got ${JSON.stringify(receipt.error)}`);
    assert.deepEqual(uploads, ['file', 'file', 'file', 'image', 'file']);
    assert.deepEqual(sentMsgTypes, ['post', 'file', 'file', 'file', 'image', 'file']);
  });

  it('continues delivering remaining valid attachments when an earlier attachment fails with non-retryable FEISHU_MEDIA_EMPTY', async () => {
    const dir = mkTmp('leaf-i4194-partial-');
    const emptyPath = path.join(dir, 'empty.txt');
    const validPngPath = path.join(dir, 'valid.png');
    fs.writeFileSync(emptyPath, Buffer.alloc(0));
    fs.writeFileSync(validPngPath, VALID_PNG);

    const sentMsgTypes: string[] = [];
    const adapter = new FeishuAdapter({
      appId: 'cli_i4194_p',
      appSecret: 'sec_i4194_p',
      defaultChatId: 'oc_chat_1',
      uploadRoots: [dir],
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok-p', expire: 7200 });
        }
        if (url.includes('/im/v1/images')) {
          return jsonRes({ code: 0, data: { image_key: 'img_valid_1' } });
        }
        if (url.includes('/im/v1/messages')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { msg_type: string };
          sentMsgTypes.push(parsed.msg_type);
          return jsonRes({ code: 0, data: { message_id: `om_${sentMsgTypes.length}` } });
        }
        return jsonRes({ code: 404 }, 404);
      },
    });

    const receipt = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text: 'partial test',
      attachments: [
        { kind: 'file', type: 'file', name: 'empty.txt', localPath: emptyPath },
        { kind: 'image', type: 'image', name: 'valid.png', localPath: validPngPath },
      ],
    });

    assert.equal(receipt.ok, false);
    assert.equal(receipt.error?.code, 'FEISHU_MEDIA_EMPTY');
    assert.deepEqual(sentMsgTypes, ['post', 'image'], 'valid.png after empty.txt must still be delivered');
  });

  it('resolveGatewayFeishuConfig resolves env Feishu settings under NODE_TEST_CONTEXT and skips only on explicit skipEnvConfig=true', () => {
    const dir = mkTmp('leaf-feishu-cfg-');
    const webhookUrl = 'https://open.feishu.cn/open-apis/' + 'bot/v2/hook/test-hook';
    const envWithTestContext: NodeJS.ProcessEnv = {
      NODE_TEST_CONTEXT: '1',
      LEAF_FEISHU_APP_ID: 'cli_test_app',
      LEAF_FEISHU_APP_SECRET: 'sec_test_app',
      LEAF_FEISHU_ALERT_CHAT_ID: 'oc_alert_test',
      LEAF_FEISHU_ALERT_WEBHOOK_URL: webhookUrl,
    };

    const resolved = resolveGatewayFeishuConfig({
      env: envWithTestContext,
      attachmentsDir: path.join(dir, 'attachments'),
      uploadsDir: path.join(dir, 'uploads'),
      workFileRoots: [dir],
    });
    assert.equal(resolved.feishu?.appId, 'cli_test_app');
    assert.equal(resolved.feishuAlertChatId, 'oc_alert_test');
    assert.equal(resolved.feishuAlertWebhookUrl, webhookUrl);

    const skipped = resolveGatewayFeishuConfig({
      env: envWithTestContext,
      skipEnvConfig: true,
      attachmentsDir: path.join(dir, 'attachments'),
      uploadsDir: path.join(dir, 'uploads'),
      workFileRoots: [dir],
    });
    assert.equal(skipped.feishu, null);
    assert.equal(skipped.feishuAlertChatId, null);
    assert.equal(skipped.feishuAlertWebhookUrl, null);
  });

  it('enforces SSRF guardrails on alertWebhookUrl, custom apiBase, WS endpoints, and safe CDN media redirects', async () => {
    const dir = mkTmp('leaf-feishu-ssrf-');
    // 1. alertWebhookUrl blocks metadata & RFC1918 at config resolution
    for (const badWebhook of ['http://169.254.169.254/latest/meta-data', 'http://10.0.0.1/hook', 'http://192.168.1.5/hook']) {
      assert.throws(
        () =>
          resolveGatewayFeishuConfig({
            env: { LEAF_FEISHU_ALERT_WEBHOOK_URL: badWebhook },
            attachmentsDir: path.join(dir, 'att'),
            uploadsDir: path.join(dir, 'up'),
            workFileRoots: [dir],
          }),
        /SSRF protection/,
      );
    }

    // 2. validateConfig blocks metadata/RFC1918 even when LEAF_FEISHU_ALLOW_CUSTOM_API_BASE=1
    const customCheck = await feishuControlPlugin.validateConfig!(
      { appId: 'cli_custom_1', appSecret: 'sec_' + 'custom_1', apiBase: 'http://169.254.169.254/open-apis' },
      { env: { LEAF_FEISHU_ALLOW_CUSTOM_API_BASE: '1' } },
    );
    assert.equal(customCheck.ok, false);

    // 3. WS endpoint validator enforces official Feishu/Lark domains and blocks metadata/private IPs
    assert.equal(validateFeishuWsEndpointUrl(new URL('wss://msg-frontier.feishu.cn/ws?service_id=1'), { requireOfficialHost: true }).ok, true);
    assert.equal(validateFeishuWsEndpointUrl(new URL('wss://evil.example.com/ws?service_id=1'), { requireOfficialHost: true }).ok, false);
    assert.equal(validateFeishuWsEndpointUrl(new URL('wss://169.254.169.254/ws?service_id=1'), { requireOfficialHost: false }).ok, false);

    // 4. Media download follows safe HTTPS 302 to CDN (stripping Authorization), and blocks 302 to metadata IP without retrying
    const seenDownloadHeaders: Array<{ url: string; auth: string | null }> = [];
    const adapter = new FeishuAdapter({
      appId: 'cli_dl_ssrf',
      appSecret: 'sec_' + 'dl_ssrf',
      attachmentsDir: path.join(dir, 'attachments'),
      fetchImpl: async (input, init) => {
        const u = String(input);
        if (u.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok_feishu_dl', expire: 7200 });
        }
        seenDownloadHeaders.push({ url: u, auth: new Headers(init?.headers).get('authorization') });
        if (u.includes('file_ok_redirect')) {
          return new Response(null, { status: 302, headers: { location: 'https://cdn.larkoffice.com/media/pic.png' } });
        }
        if (u === 'https://cdn.larkoffice.com/media/pic.png') {
          return new Response(VALID_PNG, { status: 200, headers: { 'content-type': 'image/png' } });
        }
        if (u.includes('file_bad_redirect')) {
          return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } });
        }
        return new Response('not found', { status: 404 });
      },
    });
    const okAtt = await adapter.downloadMessageResource('om_1', 'file_ok_redirect', 'image');
    assert.ok(okAtt && okAtt.localPath);
    assert.equal(seenDownloadHeaders[0]!.auth, 'Bearer tok_feishu_dl');
    assert.equal(seenDownloadHeaders[1]!.auth, null, 'cross-origin CDN redirect must strip Feishu Bearer token');

    const errors: Array<{ detail: string; retryable: boolean }> = [];
    const badAtt = await adapter.downloadMessageResource('om_2', 'file_bad_redirect', 'image', undefined, (detail, retryable) => {
      errors.push({ detail, retryable });
    });
    assert.equal(badAtt, null);
    assert.equal(errors.length, 1);
    assert.equal(errors[0]!.retryable, false);

    // 5. API POST (token fetch) rejects redirects
    const redirectClient = new FeishuApiClient(
      resolveFeishuConfig({
        appId: 'cli_redir',
        appSecret: 'sec_' + 'redir',
        fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://evil.example.test/steal' } }),
      }),
    );
    await assert.rejects(
      () => redirectClient.getTenantAccessToken(true),
      (err: unknown) => err instanceof FeishuApiError && err.code === 'FEISHU_SSRF_BLOCKED' && err.retryable === false,
    );
  });
});
