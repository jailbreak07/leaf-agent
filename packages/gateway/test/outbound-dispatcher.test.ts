import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  KernelClient,
  KernelServer,
  RetentionGc,
  openKernelDb,
  type KernelDb,
} from '../../kernel/src/index.ts';
import {
  FeishuAdapter,
  feishuControlPlugin,
  formatFeishuIdempotencyUuid,
} from '../../adapter-feishu/src/index.ts';
import {
  GatewayServer,
  GatewayRoStore,
  ImStateStore,
  OutboundDispatcher,
  UnixKernelBridge,
  type KernelWriteBridge,
} from '../src/index.ts';
import { createStubKernelBridge } from './helpers/bridge.ts';

interface SentFeishuCall {
  receiveIdType: string | null;
  receiveId: string | null;
  msgType: string | null;
  text: string | null;
  uuid: string | null;
}

interface MockFeishuOutboundServer {
  baseUrl: string;
  sentCalls: SentFeishuCall[];
  failQueue: Array<number | { status: number; retryAfter?: string }>;
  close(): Promise<void>;
}

async function startMockFeishuOutboundServer(): Promise<MockFeishuOutboundServer> {
  let token = '';
  const sentCalls: SentFeishuCall[] = [];
  const failQueue: Array<number | { status: number; retryAfter?: string }> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const raw = Buffer.concat(chunks).toString('utf8');

      if (
        req.method === 'POST' &&
        url.pathname === '/open-apis/auth/v3/tenant_access_token/internal'
      ) {
        token = `t-out-${crypto.randomBytes(4).toString('hex')}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            tenant_access_token: token,
            expire: 7200,
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/open-apis/im/v1/messages') {
        const parsed = JSON.parse(raw || '{}') as {
          receive_id?: string;
          msg_type?: string;
          content?: string;
          uuid?: string;
        };
        let text: string | null = null;
        try {
          const contentObj = JSON.parse(parsed.content ?? '{}') as {
            text?: string;
            zh_cn?: { content?: Array<Array<{ tag?: string; text?: string }>> };
          };
          if (typeof contentObj.text === 'string') {
            text = contentObj.text;
          } else if (
            parsed.msg_type === 'post' &&
            contentObj.zh_cn?.content?.[0]?.[0]?.tag === 'md' &&
            typeof contentObj.zh_cn.content[0][0].text === 'string'
          ) {
            text = contentObj.zh_cn.content[0][0].text;
          }
        } catch {
          text = null;
        }
        sentCalls.push({
          receiveIdType: url.searchParams.get('receive_id_type'),
          receiveId: parsed.receive_id ?? null,
          msgType: parsed.msg_type ?? null,
          text,
          uuid: parsed.uuid ?? null,
        });

        const nextFail = failQueue.shift();
        if (nextFail) {
          const status = typeof nextFail === 'number' ? nextFail : nextFail.status;
          const retryAfter = typeof nextFail === 'number' ? undefined : nextFail.retryAfter;
          res.writeHead(status, {
            'Content-Type': 'application/json',
            ...(retryAfter ? { 'Retry-After': retryAfter } : {}),
          });
          res.end(JSON.stringify({ code: status, msg: `Simulated HTTP ${status}` }));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            data: { message_id: `om_out_${sentCalls.length}` },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${addr.port}/open-apis`,
    sentCalls,
    failQueue,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

describe('OutboundDispatcher (agent1 -> user Feishu delivery + retry + idempotency + /healthz)', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let socketPath: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let mockFeishu: MockFeishuOutboundServer;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-outbound-test-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    socketPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    kernelDb = openKernelDb(dbPath);
    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernelServer.start();
    mockFeishu = await startMockFeishuOutboundServer();
  });

  afterEach(async () => {
    await mockFeishu.close();
    await kernelServer.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('Console-only consumes seen rows through the kernel, preserving unread, IM, scheduled and active work', async () => {
    const gw = new GatewayServer({
      host: '127.0.0.1', port: 0, stateDbPath: dbPath, tracesDir, socketPath,
      requireAuth: false, autoDiscoverPlugins: false, outbound: { pollMs: 60_000 },
    });
    try {
      const addr = await gw.start();
      const now = Date.now();
      const post = kernelDb.raw.prepare(`INSERT INTO inbox
        (target_actor_id,sender_id,kind,ref_id,payload,created_at,deliver_at,console_seen_at,delivered_at)
        VALUES ('user','agent1',?,'I1',?,?,?,?,?)`);
      const add = (kind: string, seen: number | null, payload = '{}', due = now, delivered: number | null = now) =>
        Number(post.run(kind, payload, now, due, seen, delivered).lastInsertRowid);
      const chat = add('message', null, '{"text":"read me"}');
      const unread = add('message', null, '{"text":"unread"}');
      const alert = add('alert', now);
      const routed = add('message', now, '{"channel":"feishu"}');
      const future = add('message', now, '{}', now + 60_000, null);
      const active = add('issue.request', now);
      const periodic = add('alert', now, '{"_schedule":{"kind":"periodic","everyMs":60000}}');
      // A pre-due Console read is still a red dot after external delivery.
      const hole = add('alert', now - 1);
      kernelDb.raw.prepare('UPDATE inbox SET created_at = ?, drained_at = ? WHERE seq = ?').run(now - 100, now, hole);
      kernelDb.raw.prepare(`INSERT INTO owner_requests
        (inbox_seq, issue_id, request_num, sender_id, created_at) VALUES (?, 'I1', 1, 'agent1', ?)`).run(active, now);
      const seenRes = await gw.bridge.markInboxSeen([chat]);
      assert.equal(seenRes.seen, 1);
      await gw.outbound.pollOnce();
      const pending = () => kernelDb.raw.prepare('SELECT seq FROM inbox WHERE drained_at IS NULL ORDER BY seq')
        .all().map(row => Number(row.seq));
      assert.deepEqual(pending(), [unread, routed, future, active, periodic]);
      assert.equal(gw.outbound.getHealth().sentCount, 0);
      const gc = new RetentionGc(kernelDb);
      const result = kernelDb.inTransaction(() => gc.pruneConsumedInboxInTx(now + 30 * 86_400_000));
      assert.equal(result.pruned, 1);
      assert.equal(kernelDb.raw.prepare('SELECT 1 FROM inbox WHERE seq = ?').get(alert), undefined);
      assert.ok(gw.store.getInboxRowBySeq(chat), 'seen conversation remains available');
      const projection = gw.store.queryUnreadInfoByIssue(['I1']);
      assert.equal(projection.latestUnreadSeqs.get('I1'), hole);
      assert.ok(projection.unseenDelayedIssues.has('I1'));
      assert.deepEqual(pending(), [unread, routed, future, active, periodic]);

      gw.outbound.registerAdapter({ channel: 'mock', async send() { throw new Error('offline'); } });
      gw.outbound.unregisterAdapter('mock');
      const disconnected = add('message', now);
      await gw.outbound.pollOnce();
      assert.ok(pending().includes(disconnected), 'temporarily disconnected IM must retain its backlog');
    } finally {
      await gw.close();
    }
  });

  it('picks up agent1 -> user inbox row, retries on 500 without draining, drains on 200, updates /healthz, and never double-sends', async () => {
    const logs: Array<Record<string, unknown>> = [];
    // Simulate HTTP 500 on first send attempt, then HTTP 200 on retry
    mockFeishu.failQueue.push(500);

    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: false,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: 'cli_test_app',
            appSecret: 'sec_test_app',
            apiBase: mockFeishu.baseUrl,
            defaultChatId: 'oc_default_chat',
            inboundMode: 'webhook',
            syncPollMs: 60_000, // disable background reminder cards while driving pollOnce() deterministically
          },
        },
      ],
      outbound: {
        pollMs: 60_000, // drive explicitly via pollOnce for deterministic assertions
        baseBackoffMs: 25,
        maxBackoffMs: 200,
        log: (entry) => logs.push(entry),
      },
    });

    try {
      const addr = await gw.start();

      // Post an inbox row from agent1 -> user (matching live postmortem schema)
      const posted = await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: '你好，agent1 已完成排查。' },
        readUrgency: 'now',
        deliverAt: Date.now() - 1000,
      });

      // Healthz before delivery should show pendingUserInboxCount = 1
      const healthBefore = (await (await fetch(`${addr.url}/healthz`)).json()) as Record<
        string,
        unknown
      >;
      assert.equal(healthBefore.pendingUserInboxCount, 1);
      assert.equal(typeof healthBefore.oldestPendingUserMsgAgeMs, 'number');
      assert.ok((healthBefore.oldestPendingUserMsgAgeMs as number) >= 0);

      // Attempt 1: Feishu returns 500 -> must NOT drain inbox
      const delivered1 = await gw.outbound.pollOnce();
      assert.equal(delivered1, 0);
      assert.equal(mockFeishu.sentCalls.length, 1);
      assert.equal(mockFeishu.sentCalls[0].receiveId, 'oc_default_chat');
      assert.equal(mockFeishu.sentCalls[0].msgType, 'post');
      assert.equal(mockFeishu.sentCalls[0].text, '你好，agent1 已完成排查。');

      const rowAfter500 = kernelDb.raw
        .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
        .get(posted.inboxSeq) as { drained_at: number | null };
      assert.equal(rowAfter500.drained_at, null, 'Inbox row must remain undrained after 500');
      assert.ok(
        logs.some((l) => l.event === 'gateway.outbound.failed' && l.seq === posted.inboxSeq),
        'Expected gateway.outbound.failed structured log',
      );

      // Wait for exponential backoff window (25ms)
      await new Promise((r) => setTimeout(r, 40));

      // Attempt 2: Feishu returns 200 -> drains inbox and emits gateway.outbound.sent
      const delivered2 = await gw.outbound.pollOnce();
      assert.equal(delivered2, 1);
      assert.equal(mockFeishu.sentCalls.length, 2);

      const rowAfter200 = kernelDb.raw
        .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
        .get(posted.inboxSeq) as { drained_at: number | null };
      assert.ok(
        typeof rowAfter200.drained_at === 'number' && rowAfter200.drained_at > 0,
        'Inbox row must be drained after 200',
      );
      assert.ok(
        logs.some(
          (l) =>
            l.event === 'gateway.outbound.sent' &&
            l.seq === posted.inboxSeq &&
            l.externalMessageId === 'om_out_2',
        ),
        'Expected gateway.outbound.sent structured log',
      );

      // Healthz after delivery should show pendingUserInboxCount = 0
      const healthAfter = (await (await fetch(`${addr.url}/healthz`)).json()) as Record<
        string,
        unknown
      >;
      assert.equal(healthAfter.pendingUserInboxCount, 0);
      assert.equal(healthAfter.oldestPendingUserMsgAgeMs, 0);

      // Subsequent polls must NOT double-send
      const delivered3 = await gw.outbound.pollOnce();
      assert.equal(delivered3, 0);
      assert.equal(mockFeishu.sentCalls.length, 2);
    } finally {
      await gw.close();
    }
  });

  it('does NOT double-send to Feishu when kernel drainInbox fails transiently after a 200 send', async () => {
    const logs: Array<Record<string, unknown>> = [];
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: false,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: 'cli_test_app',
            appSecret: 'sec_test_app',
            apiBase: mockFeishu.baseUrl,
            defaultChatId: 'oc_default_chat',
            inboundMode: 'webhook',
            syncPollMs: 60_000, // disable background reminder cards while driving pollOnce() deterministically
          },
        },
      ],
      outbound: {
        pollMs: 60_000,
      },
    });

    try {
      await gw.start();

      const posted = await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: '幂等投递测试' },
        readUrgency: 'now',
        deliverAt: Date.now() - 500,
      });

      let drainAttempts = 0;
      const flakyBridge: KernelWriteBridge = {
        ...gw.bridge,
        ping: () => gw.bridge.ping(),
        createIssue: (i) => gw.bridge.createIssue(i),
        updateIssue: (i) => gw.bridge.updateIssue(i),
        addIssueDep: (a, b) => gw.bridge.addIssueDep(a, b),
        removeIssueDep: (a, b) => gw.bridge.removeIssueDep(a, b),
        postInbox: (m) => gw.bridge.postInbox(m),
        upsertActor: (a) => gw.bridge.upsertActor(a),
        interruptActor: (a, r) => gw.bridge.interruptActor(a, r),
        close: () => gw.bridge.close(),
        drainInbox: async (seqs: number[]) => {
          drainAttempts += 1;
          if (drainAttempts === 1) {
            throw new Error('simulated transient kernel socket drop');
          }
          return gw.bridge.drainInbox!(seqs);
        },
      };

      const dispatcher = new OutboundDispatcher({
        store: gw.store,
        bridge: flakyBridge,
        adapters: gw.adapters,
        defaultChatId: 'oc_default_chat',
        baseBackoffMs: 20,
        maxBackoffMs: 100,
        log: (entry) => logs.push(entry),
      });

      // First poll: Feishu send succeeds (1 call), drain fails
      await dispatcher.pollOnce();
      assert.equal(mockFeishu.sentCalls.length, 1);
      assert.equal(drainAttempts, 1);

      await new Promise((r) => setTimeout(r, 35));

      // Second poll: retries ONLY drainInbox; Feishu send count MUST stay 1!
      await dispatcher.pollOnce();
      assert.equal(mockFeishu.sentCalls.length, 1, 'Must never double-send to Feishu');
      assert.equal(drainAttempts, 2);

      const row = kernelDb.raw
        .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
        .get(posted.inboxSeq) as { drained_at: number | null };
      assert.ok(row.drained_at !== null);
    } finally {
      await gw.close();
    }
  });

  for (const [stage, failures] of [['upload', 1], ['send', 3]] as const) {
    it(`defers A's 400 until B recovers (${stage} HTTP 503 × ${failures}) and C is sent`, async (t) => {
      const store = new GatewayRoStore({ dbPath, tracesDir });
      const bridge = new UnixKernelBridge(socketPath);
      const stateStore = new ImStateStore(path.join(tmpDir, 'im-state.db'));
      t.after(async () => {
        stateStore.close();
        store.close();
        await bridge.close();
      });
      let now = Date.now();
      const attachments = ['A', 'B', 'C'].map(name => {
        const localPath = path.join(tmpDir, name);
        fs.writeFileSync(localPath, name);
        return { name, localPath };
      });
      let remaining = failures;
      const uploads: string[] = [];
      const sent: string[] = [];
      const adapter = new FeishuAdapter({
        appId: 'cli_test', appSecret: 'sec_test', uploadRoots: [tmpDir], stateStore,
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.includes('/auth/v3/tenant_access_token/internal')) {
            return Response.json({ code: 0, tenant_access_token: 'test', expire: 7200 });
          }
          const requestStage = url.endsWith('/im/v1/files') ? 'upload' : 'send';
          let name: string;
          if (requestStage === 'upload') {
            name = String((init?.body as FormData).get('file_name'));
            uploads.push(name);
            if (name === 'A') return Response.json({ code: 400, msg: 'invalid A' }, { status: 400 });
          } else {
            assert.ok(url.includes('/im/v1/messages'));
            const body = JSON.parse(String(init?.body));
            name = JSON.parse(body.content).file_key;
          }
          if (name === 'B' && requestStage === stage && remaining > 0) {
            remaining--;
            return Response.json({ code: 503, msg: 'busy B' }, { status: 503, headers: { 'Retry-After': '7' } });
          }
          if (requestStage === 'upload') return Response.json({ code: 0, data: { file_key: name } });
          sent.push(name);
          return Response.json({ code: 0, data: { message_id: `om_${name}` } });
        },
      });
      const logs: Record<string, unknown>[] = [];
      const dispatcher = new OutboundDispatcher({
        store, bridge, outboundAdapters: [adapter], workFileRoots: [tmpDir], maxPermanentAttempts: 3,
        now: () => now, log: entry => logs.push(entry),
      });
      await bridge.postInbox({
        targetActorId: 'user', senderId: 'agent1', kind: 'message', deliverAt: now - 100,
        payload: { channel: 'feishu', conversationId: 'oc_test', attachments },
      });
      const lastFailure = () => logs.findLast(entry => entry.event === 'gateway.outbound.failed')!;
      for (let i = 0; i < failures; i++) {
        await dispatcher.pollOnce();
        assert.equal(lastFailure().retryable, true);
        assert.match(String(lastFailure().error), /busy B/);
        assert.equal(lastFailure().nextRetryMs, 7000);
        assert.equal(dispatcher.getHealth().pendingUserInboxCount, 1);
        assert.equal(dispatcher.getHealth().deadLetterCount, 0);
        now += 7000;
      }
      await dispatcher.pollOnce();
      assert.deepEqual(sent, ['B', 'C']);
      assert.equal(lastFailure().retryable, false);
      assert.match(String(lastFailure().error), /invalid A/);
      if (failures === 1) {
        // A still has one attempt left. Already delivered B and C must be reused.
        assert.equal(dispatcher.getHealth().pendingUserInboxCount, 1);
        now += 30_000;
        await dispatcher.pollOnce();
        assert.deepEqual(uploads, ['A', 'B', 'A', 'B', 'C', 'A']);
        assert.deepEqual(sent, ['B', 'C']);
      }
      assert.equal(dispatcher.getHealth().sentCount, 0);
      assert.equal(dispatcher.getHealth().deadLetterCount, 1);
      assert.equal(dispatcher.getHealth().pendingUserInboxCount, 0);
    });
  }

  it('a first DM during a paginated scan cannot let the tail overtake waiting replies', async t => {
    const store = new GatewayRoStore({ dbPath, tracesDir });
    const bridge = new UnixKernelBridge(socketPath);
    const adapter = new FeishuAdapter({ appId: 'test', appSecret: 'test', ownerOpenId: 'ou_test', apiBase: mockFeishu.baseUrl });
    const dispatcher = new OutboundDispatcher({ store, bridge, outboundAdapters: [adapter], batchSize: 1, env: {}, log: () => {} });
    t.after(async () => {
      await dispatcher.stop();
      store.close();
      await bridge.close();
    });
    const insert = kernelDb.raw.prepare(`INSERT INTO inbox(target_actor_id,sender_id,kind,payload,created_at,deliver_at)
      VALUES('user','root','message',?,1,1)`);
    // A sweep pauses after 64 pages. The 65th row still needs to wait for the head.
    for (let i = 1; i <= 65; i++) insert.run(JSON.stringify({ text: 'reply ' + i }));
    assert.equal(await dispatcher.pollOnce(), 0);
    kernelDb.raw.exec(`INSERT INTO inbox(target_actor_id,sender_id,kind,payload,created_at,deliver_at)
      VALUES('root','im:feishu:ou_test','user_message','{"conversationId":"oc_dm","text":"hello"}',2,2)`);
    await dispatcher.pollOnce();
    await dispatcher.pollOnce();
    assert.equal(mockFeishu.sentCalls[0]?.text, 'reply 1');
    assert.equal(mockFeishu.sentCalls[0]?.receiveId, 'oc_dm');
  });

  it('resolves conversationId in precedence order: payload.conversationId > last inbound chat_id > defaultChatId', async () => {
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: false,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: 'cli_test_app',
            appSecret: 'sec_test_app',
            apiBase: mockFeishu.baseUrl,
            verificationToken: 'tok_verify',
            ownerOpenId: 'ou_1',
            defaultChatId: 'oc_fallback_env',
            inboundMode: 'webhook',
          },
        },
      ],
      outbound: {
        pollMs: 60_000,
        log: () => {},
      },
    });

    try {
      await gw.start();

      // 1. Explicit payload.conversationId wins
      await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'msg-explicit', conversationId: 'oc_explicit_chat' },
        deliverAt: Date.now() - 100,
      });
      await gw.outbound.pollOnce();
      assert.equal(mockFeishu.sentCalls[0].receiveId, 'oc_explicit_chat');

      // 2. Simulate an inbound Feishu webhook from oc_inbound_chat
      const feishu = gw.adapters.get('feishu') as FeishuAdapter;
      const webhookRes = await feishu.handleWebhook(
        {},
        JSON.stringify({
          schema: '2.0',
          header: {
            event_id: 'evt_conv_track_1',
            event_type: 'im.message.receive_v1',
            token: 'tok_verify',
            create_time: String(Date.now()),
          },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_1' } },
            message: {
              message_id: 'om_in_1',
              chat_id: 'oc_inbound_chat',
              chat_type: 'p2p',
              message_type: 'text',
              content: JSON.stringify({ text: 'hello' }),
            },
          },
        }),
      );
      assert.equal(webhookRes.status, 200);

      // Next outbound without payload.conversationId uses last inbound chat_id
      await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'msg-last-inbound' },
        deliverAt: Date.now() - 100,
      });
      await gw.outbound.pollOnce();
      assert.equal(mockFeishu.sentCalls[1].receiveId, 'oc_inbound_chat');
    } finally {
      await gw.close();
    }
  });

  it('suppresses quiet issue_say, payload.quiet=true, and issue.read rows, draining cleanly without sending to IM', async () => {
    const logs: Array<Record<string, unknown>> = [];
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: false,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: 'cli_test_app',
            appSecret: 'sec_test_app',
            apiBase: mockFeishu.baseUrl,
            defaultChatId: 'oc_default_chat',
            inboundMode: 'webhook',
            syncPollMs: 60_000, // disable background reminder cards while driving pollOnce() deterministically
          },
        },
      ],
      outbound: {
        pollMs: 60_000,
        log: (entry) => logs.push(entry),
      },
    });

    try {
      await gw.start();
      const past = Date.now() - 1000;

      // 1. Live bug shape: ctx issue say --quiet -> issue_say with payload.signal = 'quiet'
      const quietIssueSay = await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: 'I3727',
        payload: { issueId: 'I3727', text: 'quiet progress note', from: 'agent1', signal: 'quiet' },
        deliverAt: past,
      });

      // 2. Case-insensitive / padded signal value directly in DB
      const paddedQuietRes = kernelDb.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, created_at)
           VALUES ('user', 'agent1', 'issue_say', 'I3727', ?, 'normal', ?, NULL, ?)`,
        )
        .run(JSON.stringify({ issueId: 'I3727', text: 'padded quiet', signal: ' QUIET ' }), past, past);
      const paddedQuietSeq = Number(paddedQuietRes.lastInsertRowid);

      // 3. Explicit payload.quiet = true boolean flag
      const boolQuiet = await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'boolean quiet message', quiet: true },
        deliverAt: past,
      });

      // 4. Synthetic issue.read marker
      const issueRead = await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue.read',
        refId: 'I3727',
        payload: { issueId: 'I3727', text: 'marked read' },
        deliverAt: past,
      });

      const delivered = await gw.outbound.pollOnce();
      assert.equal(delivered, 0, 'Suppressed rows must not count as IM deliveries');
      assert.equal(mockFeishu.sentCalls.length, 0, 'Suppressed rows must never be sent to Feishu');

      const health = gw.outbound.getHealth();
      assert.equal(health.sentCount, 0);
      assert.equal(health.failedCount, 0);
      assert.equal(health.pendingUserInboxCount, 0);

      for (const seq of [quietIssueSay.inboxSeq, paddedQuietSeq, boolQuiet.inboxSeq, issueRead.inboxSeq]) {
        const row = kernelDb.raw
          .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
          .get(seq) as { drained_at: number | null };
        assert.ok(
          typeof row.drained_at === 'number' && row.drained_at > 0,
          `Suppressed row seq=${seq} must be drained cleanly`,
        );
      }

      const suppressedLogs = logs.filter((l) => l.event === 'gateway.outbound.suppressed');
      assert.equal(suppressedLogs.length, 4);
      assert.ok(
        suppressedLogs.some((l) => l.seq === quietIssueSay.inboxSeq && l.reason === 'quiet'),
      );
      assert.ok(
        suppressedLogs.some((l) => l.seq === issueRead.inboxSeq && l.reason === 'issue.read'),
      );
    } finally {
      await gw.close();
    }
  });

  it('drains suppressed quiet and issue.read rows before adapter/conversationId checks so they never fail or retry', async () => {
    const logs: Array<Record<string, unknown>> = [];
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: false,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: 'cli_test_app',
            appSecret: 'sec_test_app',
            apiBase: mockFeishu.baseUrl,
            // Deliberately omit defaultChatId so MISSING_CONVERSATION_ID would trigger if not suppressed first
            inboundMode: 'webhook',
          },
        },
      ],
      outbound: {
        pollMs: 60_000,
        log: (entry) => logs.push(entry),
      },
    });

    try {
      await gw.start();
      const past = Date.now() - 1000;

      // No conversationId AND nonexistent channel -> would fail ADAPTER_NOT_FOUND / MISSING_CONVERSATION_ID if not suppressed first
      const quietNoAdapter = await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: 'I3739',
        payload: {
          issueId: 'I3739',
          text: 'quiet on unknown channel',
          channel: 'nonexistent-channel',
          signal: 'quiet',
        },
        deliverAt: past,
      });

      const readNoChat = await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue.read',
        refId: 'I3739',
        payload: { issueId: 'I3739' },
        deliverAt: past,
      });

      const delivered = await gw.outbound.pollOnce();
      assert.equal(delivered, 0);
      assert.equal(mockFeishu.sentCalls.length, 0);

      const health = gw.outbound.getHealth();
      assert.equal(health.failedCount, 0, 'Suppressed rows must never record failures');
      assert.equal(health.sentCount, 0);
      assert.equal(health.pendingUserInboxCount, 0);
      assert.equal(
        logs.filter((l) => l.event === 'gateway.outbound.failed').length,
        0,
        'Suppressed rows must not log gateway.outbound.failed',
      );

      for (const seq of [quietNoAdapter.inboxSeq, readNoChat.inboxSeq]) {
        const row = kernelDb.raw
          .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
          .get(seq) as { drained_at: number | null };
        assert.ok(typeof row.drained_at === 'number' && row.drained_at > 0);
      }
    } finally {
      await gw.close();
    }
  });

  it('still delivers normal message and non-quiet issue_say (notify / needs_decision / unset) alongside suppressed rows', async () => {
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: false,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: 'cli_test_app',
            appSecret: 'sec_test_app',
            apiBase: mockFeishu.baseUrl,
            defaultChatId: 'oc_default_chat',
            inboundMode: 'webhook',
            syncPollMs: 60_000, // disable background reminder cards while driving pollOnce() deterministically
          },
        },
      ],
      outbound: {
        pollMs: 60_000,
        log: () => {},
      },
    });

    try {
      await gw.start();
      await gw.bridge.createIssue({id: 'I3739', num: 3739, title: 'Test request', createdBy: 'root'});
      const past = Date.now() - 1000;

      const seqs: number[] = [];
      seqs.push(
        (
          await gw.bridge.postInbox({
            targetActorId: 'user',
            senderId: 'agent1',
            kind: 'issue_say',
            refId: 'I3739',
            payload: { issueId: 'I3739', text: 'should-suppress-quiet', signal: 'quiet' },
            deliverAt: past,
          })
        ).inboxSeq,
      );
      seqs.push(
        (
          await gw.bridge.postInbox({
            targetActorId: 'user',
            senderId: 'agent1',
            kind: 'message',
            payload: { text: 'normal-message' },
            deliverAt: past,
          })
        ).inboxSeq,
      );
      seqs.push(
        (
          await gw.bridge.postInbox({
            targetActorId: 'user',
            senderId: 'agent1',
            kind: 'issue.read',
            refId: 'I3739',
            payload: { issueId: 'I3739', text: 'should-suppress-read' },
            deliverAt: past,
          })
        ).inboxSeq,
      );
      seqs.push(
        (
          await gw.bridge.postInbox({
            targetActorId: 'user',
            senderId: 'agent1',
            kind: 'issue_say',
            refId: 'I3739',
            payload: { issueId: 'I3739', text: 'issue-notify', signal: 'notify' },
            deliverAt: past,
          })
        ).inboxSeq,
      );
      seqs.push(
        (
          await gw.bridge.postInbox({
            targetActorId: 'user',
            senderId: 'agent1',
            kind: 'issue_say',
            refId: 'I3739',
            payload: { issueId: 'I3739', text: 'issue-needs-decision', signal: 'needs_decision' },
            deliverAt: past,
          })
        ).inboxSeq,
      );
      seqs.push(
        (
          await gw.bridge.postInbox({
            targetActorId: 'user',
            senderId: 'agent1',
            kind: 'issue_say',
            refId: 'I3739',
            payload: { issueId: 'I3739', text: 'issue-default-signal' },
            deliverAt: past,
          })
        ).inboxSeq,
      );

      const delivered = await gw.outbound.pollOnce();
      assert.equal(delivered, 4);
      assert.deepEqual(
        mockFeishu.sentCalls.map((c) => c.text),
        ['normal-message', 'issue-notify', 'issue-needs-decision', 'issue-default-signal'],
      );

      const health = gw.outbound.getHealth();
      assert.equal(health.sentCount, 4);
      assert.equal(health.failedCount, 0);
      assert.equal(health.pendingUserInboxCount, 0);

      for (const seq of seqs) {
        const row = kernelDb.raw
          .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
          .get(seq) as { drained_at: number | null };
        assert.ok(typeof row.drained_at === 'number' && row.drained_at > 0);
      }
    } finally {
      await gw.close();
    }
  });

  it('keys Feishu delivery idempotency on unique inbox seq (outbound:user:<seq>) so reusable alert dedupKey never permanently suppresses subsequent alerts after recovery', async () => {
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: false,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: 'cli_test_app',
            appSecret: 'sec_test_app',
            apiBase: mockFeishu.baseUrl,
            defaultChatId: 'oc_default_chat',
            inboundMode: 'webhook',
            syncPollMs: 60_000, // disable background reminder cards while driving pollOnce() deterministically
          },
        },
      ],
      outbound: {
        pollMs: 60_000,
        log: () => {},
      },
    });

    try {
      await gw.start();
      const past = Date.now() - 1000;

      // First outage: alert with reusable dedupKey is delivered & drained
      const first = await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'system',
        kind: 'alert',
        dedupKey: 'runtime_auth_required:slot-old',
        payload: {
          event: 'runner.runtime.auth_required',
          runtimeId: 'slot-old',
          remainingHealthy: 3,
          text: '运行槽位 slot-old（pool:agy）认证已失效，已临时隔离（AUTH_REQUIRED，剩余 3 个健康槽位）。',
        },
        readUrgency: 'soon',
        deliverAt: past,
      });
      const dbEpoch = gw.store.getDbEpoch();
      assert.ok(dbEpoch, 'expected non-empty dbEpoch on kernel DB');
      assert.equal(await gw.outbound.pollOnce(), 1);
      assert.equal(mockFeishu.sentCalls.length, 1);
      assert.equal(
        mockFeishu.sentCalls[0]!.uuid,
        formatFeishuIdempotencyUuid(`outbound:user:${dbEpoch}:${first.inboxSeq}`),
      );

      // Simulate recovery + later second outage using the EXACT SAME dedupKey
      const second = await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'system',
        kind: 'alert',
        dedupKey: 'runtime_auth_required:slot-old',
        payload: {
          event: 'runner.runtime.auth_required',
          runtimeId: 'slot-old',
          remainingHealthy: 0,
          text: '【号池全部失效】引擎 agy 全部健康运行槽位已耗尽（剩余 0 个健康槽位）。',
        },
        readUrgency: 'now',
        deliverAt: past + 100,
      });
      assert.notEqual(second.inboxSeq, first.inboxSeq);
      assert.equal(await gw.outbound.pollOnce(), 1, 'second alert after drain must NOT be swallowed by permanent im_delivery_keys');
      assert.equal(mockFeishu.sentCalls.length, 2);
      assert.equal(
        mockFeishu.sentCalls[1]!.uuid,
        formatFeishuIdempotencyUuid(`outbound:user:${dbEpoch}:${second.inboxSeq}`),
      );
      assert.notEqual(mockFeishu.sentCalls[1]!.uuid, mockFeishu.sentCalls[0]!.uuid);
      assert.match(mockFeishu.sentCalls[1]!.text ?? '', /号池全部失效/);
    } finally {
      await gw.close();
    }
  });

  it('R72 #4: suppresses already-answered owner_requests in 429 backoff instead of resending stale ask after newer cancellation notice', async () => {
    let now = 1_750_000_000_000;
    const logs: Array<Record<string, unknown>> = [];
    mockFeishu.failQueue.push({ status: 429, retryAfter: '30' });

    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: false,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: 'cli_test_app',
            appSecret: 'sec_test_app',
            apiBase: mockFeishu.baseUrl,
            defaultChatId: 'oc_release_chat',
            inboundMode: 'webhook',
            syncPollMs: 60_000,
          },
        },
      ],
      outbound: {
        pollMs: 60_000,
        log: () => {},
      },
    });

    try {
      await gw.start();
      const dispatcher = new OutboundDispatcher({
        store: gw.store,
        bridge: gw.bridge,
        adapters: gw.adapters,
        defaultChatId: 'oc_release_chat',
        baseBackoffMs: 500,
        maxBackoffMs: 60_000,
        now: () => now,
        log: (entry) => logs.push(entry),
      });
      await gw.bridge.upsertActor({ id: 'agent1', kind: 'root', name: 'Master' });
      await gw.bridge.createIssue({ id: 'I4349', num: 4349, title: '发布确认', assigneeId: 'agent1', createdBy: 'agent1' });

      // Row 1: needsReply question -> hits 429 with Retry-After: 30s
      const askPost = await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: 'I4349',
        needsReply: true,
        payload: { issueId: 'I4349', text: '可以按第一版发布吗', from: 'agent1' },
        deliverAt: now - 100,
      });

      assert.equal(await dispatcher.pollOnce(), 0);
      assert.equal(mockFeishu.sentCalls.length, 1);
      assert.equal(mockFeishu.sentCalls[0]!.text, '可以按第一版发布吗');

      // Row 2: Owner replies "不能发" in Console -> marks Q1 as answered
      now += 500;
      await gw.bridge.postInbox({
        targetActorId: 'agent1',
        senderId: 'user',
        kind: 'issue_say',
        refId: 'I4349',
        payload: { issueId: 'I4349', text: '不能发' },
        deliverAt: now,
      });

      // Row 3: Agent confirms cancellation
      now += 500;
      const cancelPost = await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: 'I4349',
        payload: { issueId: 'I4349', text: '已取消发布', from: 'agent1' },
        deliverAt: now,
      });

      // At t = 1s: answered Row 1 is suppressed & drained immediately, and Row 3 is delivered
      assert.equal(await dispatcher.pollOnce(), 1);
      assert.equal(mockFeishu.sentCalls.length, 2);
      assert.equal(mockFeishu.sentCalls[1]!.text, '已取消发布');
      assert.ok(
        logs.some(
          (l) =>
            l.event === 'gateway.outbound.suppressed' &&
            l.seq === askPost.inboxSeq &&
            l.reason === 'owner_request_answered',
        ),
      );

      // At t = 32s (past 30s Retry-After): stale Row 1 MUST NOT be resent
      now += 31_000;
      assert.equal(await dispatcher.pollOnce(), 0);
      assert.equal(mockFeishu.sentCalls.length, 2);
      assert.equal(dispatcher.getHealth().pendingUserInboxCount, 0);

      for (const seq of [askPost.inboxSeq, cancelPost.inboxSeq]) {
        const row = kernelDb.raw
          .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
          .get(seq) as { drained_at: number | null };
        assert.ok(typeof row.drained_at === 'number' && row.drained_at > 0);
      }
    } finally {
      await gw.close();
    }
  });

  it('R72 #4: preserves FIFO order per issue/conversation during 429 backoff without blocking unrelated conversations', async () => {
    let now = 1_750_000_000_000;
    mockFeishu.failQueue.push({ status: 429, retryAfter: '30' });

    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: false,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: 'cli_test_app',
            appSecret: 'sec_test_app',
            apiBase: mockFeishu.baseUrl,
            defaultChatId: 'oc_chat_a',
            inboundMode: 'webhook',
            syncPollMs: 60_000,
          },
        },
      ],
      outbound: {
        pollMs: 60_000,
        log: () => {},
      },
    });

    try {
      await gw.start();
      const dispatcher = new OutboundDispatcher({
        store: gw.store,
        bridge: gw.bridge,
        adapters: gw.adapters,
        defaultChatId: 'oc_chat_a',
        baseBackoffMs: 500,
        maxBackoffMs: 60_000,
        now: () => now,
        log: () => {},
      });
      await gw.bridge.upsertActor({ id: 'agent1', kind: 'root', name: 'Master' });
      await gw.bridge.createIssue({ id: 'I4349', num: 4349, title: '保序测试', assigneeId: 'agent1', createdBy: 'agent1' });
      await gw.bridge.createIssue({ id: 'I4350', num: 4350, title: '独立会话', assigneeId: 'agent1', createdBy: 'agent1' });

      // Row 1 on oc_chat_a / hits 429 (30s backoff)
      await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: 'I4349',
        payload: { issueId: 'I4349', conversationId: 'oc_chat_a', text: '第一步：准备发布' },
        deliverAt: now - 100,
      });
      assert.equal(await dispatcher.pollOnce(), 0);
      assert.equal(mockFeishu.sentCalls.length, 1);

      // At t = 1s: Row 2 on same issue/conversation AND Row 3 on an unrelated conversation arrive
      now += 1_000;
      await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: 'I4349',
        payload: { issueId: 'I4349', conversationId: 'oc_chat_a', text: '第二步：发布完成' },
        deliverAt: now,
      });
      await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: 'I4350',
        payload: { issueId: 'I4350', conversationId: 'oc_chat_b', text: '独立会话消息' },
        deliverAt: now,
      });

      // Only Row 3 (oc_chat_b) delivers; Row 2 (oc_chat_a) waits behind Row 1
      assert.equal(await dispatcher.pollOnce(), 1);
      assert.deepEqual(
        mockFeishu.sentCalls.slice(1).map((c) => c.text),
        ['独立会话消息'],
      );

      // At t = 32s: Row 1 retries & succeeds, then Row 2 delivers right after in exact FIFO order
      now += 31_000;
      assert.equal(await dispatcher.pollOnce(), 2);
      assert.deepEqual(
        mockFeishu.sentCalls.slice(1).map((c) => c.text),
        ['独立会话消息', '第一步：准备发布', '第二步：发布完成'],
      );
      assert.equal(dispatcher.getHealth().pendingUserInboxCount, 0);
    } finally {
      await gw.close();
    }
  });
});

it('delivers past 2048 backed-off rows and retries the undrained prefix', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-outbound-backlog-'));
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  fs.mkdirSync(tracesDir, { recursive: true });
  const kdb = openKernelDb(dbPath);
  const store = new GatewayRoStore({ dbPath, tracesDir });
  try {
    let now = 1_700_000_000_000;
    const backlog = 2049;
    kdb.inTransaction(() => {
      const ins = kdb.raw.prepare(
        `INSERT INTO inbox (seq, target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
         VALUES (?, 'user', 'agent1', 'message', ?, 'now', ?, ?)`,
      );
      for (let i = 0; i < backlog; i += 1) {
        ins.run(
          i + 1,
          JSON.stringify({ channel: 'down', conversationId: `chat-${i + 1}`, text: String(i + 1) }),
          now - 1000,
          now - 1000,
        );
      }
    });
    const drained: number[] = [];
    const attempts: string[] = [];
    const delivered: string[] = [];
    const dispatcher = new OutboundDispatcher({
      store,
      bridge: createStubKernelBridge({
        async drainInbox(seqs: number[]) {
          drained.push(...seqs);
          kdb.inTransaction(() => {
            for (const seq of seqs) {
              kdb.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(now, seq);
            }
          });
          return { drained: seqs.length, syncSeq: drained.length };
        },
      }),
      outboundAdapters: [
        { channel: 'down', async send(msg) {
          attempts.push(msg.text);
          return { ok: false, channel: 'down', deliveredAt: now, error: { code: 'BUSY', message: 'busy', retryable: true } };
        } },
        { channel: 'up', async send(msg) {
          delivered.push(msg.text);
          return { ok: true, channel: 'up', deliveredAt: now, externalMessageId: 'ok' };
        } },
      ],
      now: () => now,
      log: () => {},
    });

    // Hold time still until the entire prefix is in backoff.
    for (let i = 0; i < 33; i++) assert.equal(await dispatcher.pollOnce(), 0);
    kdb.raw
      .prepare(
        `INSERT INTO inbox (seq, target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
         VALUES (?, 'user', 'agent1', 'message', ?, 'now', ?, ?)`,
      )
      .run(
        backlog + 1,
        JSON.stringify({ channel: 'up', conversationId: 'chat', text: 'ready' }),
        now - 1000,
        now - 1000,
      );
    for (let i = 0; i < 2; i++) await dispatcher.pollOnce();
    assert.deepEqual(delivered, ['ready']);
    assert.deepEqual(drained, [backlog + 1]);
    assert.equal(attempts.length, backlog);

    now += 500;
    await dispatcher.pollOnce();
    assert.equal(attempts[backlog], '1');
    assert.deepEqual(drained, [backlog + 1]);
  } finally {
    store.close();
    kdb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

it('wires subscribeLive to outbound.wake(), relaxes idle poll interval when live wakeup is active, and cleans up timers on close', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-outbound-wake-'));
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  const socketPath = path.join(tmpDir, 'kernel.sock');
  fs.mkdirSync(tracesDir, { recursive: true });

  const kernelDb = openKernelDb(dbPath);
  const kernelServer = new KernelServer(kernelDb, {
    socketPath,
    groupCommitMs: 1,
    walCheckpointIntervalMs: 0,
  });
  await kernelServer.start();
  const mockFeishu = await startMockFeishuOutboundServer();

  const gw = new GatewayServer({
    host: '127.0.0.1',
    port: 0,
    stateDbPath: dbPath,
    tracesDir,
    socketPath,
    requireAuth: false,
    autoDiscoverPlugins: false,
    plugins: [
      {
        plugin: feishuControlPlugin,
        config: {
          appId: 'cli_wake_app',
          appSecret: 'sec_wake_app',
          apiBase: mockFeishu.baseUrl,
          defaultChatId: 'oc_wake_chat',
          inboundMode: 'webhook',
        },
      },
    ],
  });

  try {
    await gw.start();
    // With bridge.subscribeLive active and no explicit pollMs override, idle fallback poll is relaxed (>= 15s)
    assert.ok(
      gw.outbound.getEffectivePollMs() >= 15_000,
      `expected relaxed idle fallback pollMs >= 15000, got ${gw.outbound.getEffectivePollMs()}`,
    );
    const feishu = gw.adapters.get('feishu') as FeishuAdapter;
    assert.ok(
      feishu.getNextSyncPollDelayMs() >= 15_000,
      `expected relaxed Feishu sync poll delay >= 15000, got ${feishu.getNextSyncPollDelayMs()}`,
    );

    // Wait briefly so initial start() poll finishes cleanly before posting
    await new Promise((r) => setTimeout(r, 30));

    // Post an outbound message and emit a kernel live status event -> must deliver immediately via outbound.wake()
    await gw.bridge.postInbox({
      targetActorId: 'user',
      senderId: 'agent1',
      kind: 'message',
      payload: { text: '实时唤醒直达飞书' },
      readUrgency: 'now',
      deliverAt: Date.now() - 1000,
    });
    const t0 = Date.now();
    const livePub = new KernelClient(socketPath);
    try {
      await livePub.connect();
      await livePub.request({
        op: 'live.publish',
        event: {
          actorId: 'agent1',
          kind: 'status',
          ts: Date.now(),
          text: 'idle',
        },
      });
    } finally {
      await livePub.close();
    }

    const deadline = Date.now() + 2_000;
    while (mockFeishu.sentCalls.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const elapsedMs = Date.now() - t0;
    assert.equal(mockFeishu.sentCalls.length, 1);
    assert.equal(mockFeishu.sentCalls[0]!.text, '实时唤醒直达飞书');
    assert.ok(elapsedMs < 1_500, `expected immediate live-event outbound delivery (<1500ms), got ${elapsedMs}ms`);
  } finally {
    await gw.close();
    await mockFeishu.close();
    await kernelServer.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
