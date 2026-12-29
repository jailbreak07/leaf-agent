import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  KernelServer,
  openKernelDb,
  type KernelDb,
} from '../../kernel/src/index.ts';
import {
  FeishuAdapter,
  feishuControlPlugin,
  loadFeishuConfigFromEnv,
  resolveGatewayFeishuConfig,
} from '../../adapter-feishu/src/index.ts';
import { GatewayServer } from '../src/index.ts';
import { waitFor } from './helpers/async.ts';

interface MockPollQuery {
  container_id_type: string | null;
  container_id: string | null;
  sort_type: string | null;
  page_size: string | null;
  start_time: string | null;
  page_token: string | null;
}

interface MockFeishuPollServer {
  baseUrl: string;
  tokenCalls: number;
  pollQueries: MockPollQuery[];
  items: Array<Record<string, unknown>>;
  failNextPollStatus: number | null;
  expireNextPollTokenOnce: boolean;
  close(): Promise<void>;
}

async function startMockFeishuPollServer(): Promise<MockFeishuPollServer> {
  const state = {
    tokenCalls: 0,
    currentToken: '',
    pollQueries: [] as MockPollQuery[],
    items: [] as Array<Record<string, unknown>>,
    failNextPollStatus: null as number | null,
    expireNextPollTokenOnce: false,
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (
        req.method === 'POST' &&
        parsedUrl.pathname === '/open-apis/auth/v3/tenant_access_token/internal'
      ) {
        state.tokenCalls += 1;
        state.currentToken = `t-poll-${state.tokenCalls}-${crypto.randomBytes(4).toString('hex')}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            tenant_access_token: state.currentToken,
            expire: 7200,
          }),
        );
        return;
      }

      if (
        req.method === 'GET' &&
        parsedUrl.pathname.startsWith('/open-apis/im/v1/chats/')
      ) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            msg: 'success',
            data: { chat_mode: 'p2p' },
          }),
        );
        return;
      }

      if (
        req.method === 'GET' &&
        parsedUrl.pathname === '/open-apis/im/v1/messages'
      ) {
        if (state.expireNextPollTokenOnce) {
          state.expireNextPollTokenOnce = false;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              code: 99991663,
              msg: 'Invalid access token for authorization',
            }),
          );
          return;
        }

        if (req.headers.authorization !== `Bearer ${state.currentToken}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 99991663, msg: 'Unauthorized' }));
          return;
        }

        const startTimeStr = parsedUrl.searchParams.get('start_time');
        state.pollQueries.push({
          container_id_type: parsedUrl.searchParams.get('container_id_type'),
          container_id: parsedUrl.searchParams.get('container_id'),
          sort_type: parsedUrl.searchParams.get('sort_type'),
          page_size: parsedUrl.searchParams.get('page_size'),
          start_time: startTimeStr,
          page_token: parsedUrl.searchParams.get('page_token'),
        });

        if (state.failNextPollStatus !== null) {
          const status = state.failNextPollStatus;
          state.failNextPollStatus = null;
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: status, msg: `Transient HTTP ${status}` }));
          return;
        }

        const startSec = startTimeStr ? Number(startTimeStr) : 0;
        const filtered = state.items.filter((item) => {
          const ct = Number(item.create_time ?? 0);
          const itemSec = ct < 1e12 ? Math.floor(ct) : Math.floor(ct / 1000);
          return itemSec >= startSec;
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            msg: 'success',
            data: {
              has_more: false,
              items: filtered,
            },
          }),
        );
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 404, msg: `Not found: ${parsedUrl.pathname}` }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${addr.port}/open-apis`,
    get tokenCalls() {
      return state.tokenCalls;
    },
    get pollQueries() {
      return state.pollQueries;
    },
    get items() {
      return state.items;
    },
    set items(val) {
      state.items = val;
    },
    get failNextPollStatus() {
      return state.failNextPollStatus;
    },
    set failNextPollStatus(val) {
      state.failNextPollStatus = val;
    },
    get expireNextPollTokenOnce() {
      return state.expireNextPollTokenOnce;
    },
    set expireNextPollTokenOnce(val) {
      state.expireNextPollTokenOnce = val;
    },
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

describe('FeishuAdapter NAT-friendly inbound polling & env config alignment', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let sockPath: string;
  let kdb: KernelDb;
  let kernel: KernelServer;
  let mockFeishu: MockFeishuPollServer;
  let gw: GatewayServer | null;

  let testAppId: string;
  let testAppSecret: string;
  let testChatId: string;
  let testOwnerOpenId: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-feishu-poll-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    testAppId = `cli_${crypto.randomBytes(6).toString('hex')}`;
    testAppSecret = crypto.randomBytes(16).toString('hex');
    testChatId = `oc_${crypto.randomBytes(8).toString('hex')}`;
    testOwnerOpenId = `ou_${crypto.randomBytes(8).toString('hex')}`;

    kdb = openKernelDb(dbPath);
    kernel = new KernelServer(kdb, {
      socketPath: sockPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    mockFeishu = await startMockFeishuPollServer();
    gw = null;
  });

  afterEach(async () => {
    if (gw) {
      await gw.close();
      gw = null;
    }
    await mockFeishu.close();
    await kernel.close();
    kdb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('polls /open-apis/im/v1/messages, deduplicates by message_id, ignores bot/non-user messages, advances start_time cursor, and posts into leaf-kernel inbox without public webhook', async () => {
    const initialSec = 1_765_000_000;

    gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath: sockPath,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: testAppId,
            appSecret: testAppSecret,
            apiBase: mockFeishu.baseUrl,
            inboundMode: 'poll',
            defaultChatId: testChatId,
            ownerOpenId: testOwnerOpenId,
            // Long interval so we drive pollInboundOnce deterministically
            inboundPollMs: 60_000,
            inboundInitialStartTimeSec: initialSec,
          },
        },
      ],
    });
    const addr = await gw.start();
    const adapter = gw.adapters.get('feishu') as FeishuAdapter;
    assert.ok(adapter instanceof FeishuAdapter);

    // Populate mocked chat history with:
    // 1) A bot/app self-message (must be ignored)
    // 2) An anonymous system message (must be ignored)
    // 3) A real user text message (must be delivered to root inbox)
    mockFeishu.items = [
      {
        message_id: 'om_bot_self_1',
        msg_type: 'text',
        create_time: String((initialSec + 2) * 1000),
        chat_id: testChatId,
        sender: {
          id: testAppId,
          id_type: 'app_id',
          sender_type: 'app',
        },
        body: { content: JSON.stringify({ text: 'Bot reply should be ignored' }) },
      },
      {
        message_id: 'om_sys_1',
        msg_type: 'text',
        create_time: String((initialSec + 3) * 1000),
        chat_id: testChatId,
        sender: {
          id: 'anon_1',
          sender_type: 'anonymous',
        },
        body: { content: JSON.stringify({ text: 'System notice ignored' }) },
      },
      {
        message_id: 'om_user_1',
        msg_type: 'text',
        create_time: String((initialSec + 5) * 1000 + 456),
        chat_id: testChatId,
        thread_id: 'omt_thread_1',
        sender: {
          id: testOwnerOpenId,
          id_type: 'open_id',
          sender_type: 'user',
        },
        body: { content: JSON.stringify({ text: '@_user_1 部署状态如何？' }) },
        mentions: [{ key: '@_user_1', name: 'LeafBot' }],
      },
    ];

    // First poll
    const delivered1 = await adapter.pollInboundOnce();
    assert.equal(delivered1, 1);
    assert.equal(mockFeishu.tokenCalls, 1);
    assert.equal(mockFeishu.pollQueries.length, 1);
    assert.deepEqual(mockFeishu.pollQueries[0], {
      container_id_type: 'chat',
      container_id: testChatId,
      sort_type: 'ByCreateTimeAsc',
      page_size: '20',
      start_time: String(initialSec),
      page_token: null,
    });
    // Cursor advanced to item create_time in seconds (initialSec + 5)
    assert.equal(adapter.getInboundStartTimeSec(), initialSec + 5);

    // Verify leaf-kernel root inbox received exactly 1 normalized user message
    const inboxRows1 = kdb.raw
      .prepare('SELECT target_actor_id, sender_id, kind, dedup_key, payload FROM inbox ORDER BY seq ASC')
      .all() as Array<{
      target_actor_id: string;
      sender_id: string;
      kind: string;
      dedup_key: string;
      payload: string;
    }>;
    assert.equal(inboxRows1.length, 1);
    assert.equal(inboxRows1[0].target_actor_id, 'root');
    assert.equal(inboxRows1[0].sender_id, `im:local:feishu:${testOwnerOpenId}`);
    assert.equal(inboxRows1[0].kind, 'user_message');
    assert.equal(inboxRows1[0].dedup_key, 'im:local:feishu:om_user_1');
    const payload1 = JSON.parse(inboxRows1[0].payload) as Record<string, unknown>;
    assert.equal(payload1.text, '部署状态如何？');
    assert.equal(payload1.conversationId, testChatId);
    assert.equal(payload1.threadId, 'omt_thread_1');

    // Second poll with identical messages: must deduplicate om_user_1 and query with advanced start_time
    const delivered2 = await adapter.pollInboundOnce();
    assert.equal(delivered2, 0);
    assert.equal(mockFeishu.pollQueries.length, 2);
    assert.equal(mockFeishu.pollQueries[1].start_time, String(initialSec + 5));

    // Add a new user message + simulate token expiry (99991663) to verify automatic token refresh
    mockFeishu.expireNextPollTokenOnce = true;
    mockFeishu.items.push({
      message_id: 'om_user_2',
      msg_type: 'text',
      create_time: String((initialSec + 12) * 1000),
      chat_id: testChatId,
      sender: {
        id: testOwnerOpenId,
        id_type: 'open_id',
        sender_type: 'user',
      },
      body: { content: JSON.stringify({ text: '继续执行切流' }) },
    });

    const delivered3 = await adapter.pollInboundOnce();
    assert.equal(delivered3, 1);
    assert.equal(mockFeishu.tokenCalls, 2); // Refreshed after 99991663
    assert.equal(adapter.getInboundStartTimeSec(), initialSec + 12);

    const inboxCount = (
      kdb.raw.prepare('SELECT COUNT(*) AS cnt FROM inbox').get() as { cnt: number }
    ).cnt;
    assert.equal(inboxCount, 2);

    // Webhook endpoint MUST remain fail-closed (503) when encryptKey/verificationToken are unconfigured
    const webhookRes = await fetch(`${addr.url}/api/webhooks/feishu`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'url_verification', challenge: 'no-auth' }),
    });
    assert.equal(webhookRes.status, 503);
  });

  it('runs background poll loop in start() and backs off cleanly on transient errors before recovering', async () => {
    const initialSec = 1_765_001_000;
    mockFeishu.failNextPollStatus = 502;
    mockFeishu.items = [
      {
        message_id: 'om_bg_1',
        msg_type: 'text',
        create_time: String((initialSec + 4) * 1000),
        chat_id: testChatId,
        sender: {
          id: testOwnerOpenId,
          id_type: 'open_id',
          sender_type: 'user',
        },
        body: { content: JSON.stringify({ text: 'background poll ok' }) },
      },
    ];

    gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath: sockPath,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: testAppId,
            appSecret: testAppSecret,
            apiBase: mockFeishu.baseUrl,
            inboundMode: 'poll',
            defaultChatId: testChatId,
            ownerOpenId: testOwnerOpenId,
            inboundPollMs: 40,
            inboundMaxBackoffMs: 120,
            inboundInitialStartTimeSec: initialSec,
          },
        },
      ],
    });
    await gw.start();

    // The inbox write can be visible before the successful retry clears the 502 in onInboundSuccess.
    const adapter = gw.adapters.get('feishu') as FeishuAdapter;
    await waitFor(() => {
      const cnt = (
        kdb.raw.prepare('SELECT COUNT(*) AS cnt FROM inbox').get() as { cnt: number }
      ).cnt;
      return cnt === 1 && adapter.health().detail === undefined;
    }, 3000, 'Feishu retry to deliver om_bg_1 and clear the transient error');

    assert.ok(mockFeishu.pollQueries.length >= 2);
    assert.equal(adapter.health().status, 'ready');
    assert.equal(adapter.health().detail, undefined);
  });

  it('loads LARKSUITE_CLI_APP_ID / LARKSUITE_CLI_APP_SECRET fallback env vars and LEAF_FEISHU_INBOUND_MODE / OWNER_OPEN_ID', () => {
    const fallbackAppId = `cli_${crypto.randomBytes(6).toString('hex')}`;
    const fallbackSecret = crypto.randomBytes(12).toString('hex');
    const primaryAppId = `cli_${crypto.randomBytes(6).toString('hex')}`;
    const primarySecret = crypto.randomBytes(12).toString('hex');

    // 1. Fallback to LARKSUITE_CLI_* when LEAF_FEISHU_* is absent
    const fallbackCfg = loadFeishuConfigFromEnv({
      LARKSUITE_CLI_APP_ID: fallbackAppId,
      LARKSUITE_CLI_APP_SECRET: fallbackSecret,
      LEAF_FEISHU_INBOUND_MODE: 'poll',
      LEAF_FEISHU_DEFAULT_CHAT_ID: testChatId,
      LEAF_FEISHU_OWNER_OPEN_ID: testOwnerOpenId,
      LEAF_FEISHU_INBOUND_POLL_MS: '1500',
    });
    assert.ok(fallbackCfg);
    assert.equal(fallbackCfg.appId, fallbackAppId);
    assert.equal(fallbackCfg.appSecret, fallbackSecret);
    assert.equal(fallbackCfg.inboundMode, 'poll');
    assert.equal(fallbackCfg.defaultChatId, testChatId);
    assert.equal(fallbackCfg.ownerOpenId, testOwnerOpenId);
    assert.equal(fallbackCfg.inboundPollMs, 1500);

    // 2. LEAF_FEISHU_* takes precedence over LARKSUITE_CLI_*
    const primaryCfg = loadFeishuConfigFromEnv({
      LEAF_FEISHU_APP_ID: primaryAppId,
      LEAF_FEISHU_APP_SECRET: primarySecret,
      LARKSUITE_CLI_APP_ID: fallbackAppId,
      LARKSUITE_CLI_APP_SECRET: fallbackSecret,
    });
    assert.ok(primaryCfg);
    assert.equal(primaryCfg.appId, primaryAppId);
    assert.equal(primaryCfg.appSecret, primarySecret);
    assert.equal(primaryCfg.inboundMode, 'webhook'); // default

    // 3. resolveGatewayFeishuConfig propagates fallback Feishu env cleanly
    const gwCfg = resolveGatewayFeishuConfig({
      env: {
        LARKSUITE_CLI_APP_ID: fallbackAppId,
        LARKSUITE_CLI_APP_SECRET: fallbackSecret,
        LEAF_FEISHU_INBOUND_MODE: 'both',
        LEAF_FEISHU_DEFAULT_CHAT_ID: testChatId,
      },
      attachmentsDir: '/tmp/a',
      uploadsDir: '/tmp/u',
      workFileRoots: [],
    });
    assert.ok(gwCfg.feishu);
    assert.equal(gwCfg.feishu.appId, fallbackAppId);
    assert.equal(gwCfg.feishu.appSecret, fallbackSecret);
    assert.equal(gwCfg.feishu.inboundMode, 'both');

    // 4. Rejects invalid LEAF_FEISHU_INBOUND_MODE
    assert.throws(
      () =>
        loadFeishuConfigFromEnv({
          LARKSUITE_CLI_APP_ID: fallbackAppId,
          LARKSUITE_CLI_APP_SECRET: fallbackSecret,
          LEAF_FEISHU_INBOUND_MODE: 'invalid_mode',
        }),
      /Invalid env LEAF_FEISHU_INBOUND_MODE/,
    );
  });
});
