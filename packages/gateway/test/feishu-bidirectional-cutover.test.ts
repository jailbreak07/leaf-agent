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
  computeFeishuSignature,
  FeishuAdapter,
  feishuControlPlugin,
  formatFeishuIdempotencyUuid,
} from '../../adapter-feishu/src/index.ts';
import {
  GatewayServer,
  ImStateStore,
  UnixKernelBridge,
  type ImInboundMessage,
} from '../src/index.ts';

type MockFailureMode = { kind: 'http'; status: number } | { kind: 'reset' };

interface RecordedOutboundCall {
  attempt: number;
  receiveId: string | null;
  msgType: string | null;
  text: string | null;
  uuid: string | null;
  outcome: 'ok' | 'dedup_ok' | 'http_error' | 'reset';
}

interface MockFeishuBidirectionalServer {
  baseUrl: string;
  calls: RecordedOutboundCall[];
  deliveredByUuid: Map<string, { messageId: string; text: string | null }>;
  failQueue: MockFailureMode[];
  close(): Promise<void>;
}

async function startMockFeishuServer(): Promise<MockFeishuBidirectionalServer> {
  let token = '';
  let attemptCounter = 0;
  const calls: RecordedOutboundCall[] = [];
  const deliveredByUuid = new Map<string, { messageId: string; text: string | null }>();
  const failQueue: MockFailureMode[] = [];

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
        token = `t-drill-${crypto.randomBytes(4).toString('hex')}`;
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
        attemptCounter += 1;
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

        const nextFail = failQueue.shift();
        if (nextFail?.kind === 'reset') {
          calls.push({
            attempt: attemptCounter,
            receiveId: parsed.receive_id ?? null,
            msgType: parsed.msg_type ?? null,
            text,
            uuid: parsed.uuid ?? null,
            outcome: 'reset',
          });
          // Simulate abrupt TCP connection reset (ECONNRESET / socket hang up)
          req.socket.destroy();
          return;
        }
        if (nextFail?.kind === 'http') {
          calls.push({
            attempt: attemptCounter,
            receiveId: parsed.receive_id ?? null,
            msgType: parsed.msg_type ?? null,
            text,
            uuid: parsed.uuid ?? null,
            outcome: 'http_error',
          });
          res.writeHead(nextFail.status, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              code: nextFail.status,
              msg: `Simulated Feishu outage HTTP ${nextFail.status}`,
            }),
          );
          return;
        }

        const uuid = parsed.uuid ?? null;
        if (uuid && deliveredByUuid.has(uuid)) {
          const existing = deliveredByUuid.get(uuid)!;
          calls.push({
            attempt: attemptCounter,
            receiveId: parsed.receive_id ?? null,
            msgType: parsed.msg_type ?? null,
            text,
            uuid,
            outcome: 'dedup_ok',
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              code: 0,
              msg: 'ok',
              data: { message_id: existing.messageId },
            }),
          );
          return;
        }

        const messageId = `om_feishu_out_${deliveredByUuid.size + 1}`;
        if (uuid) {
          deliveredByUuid.set(uuid, { messageId, text });
        }
        calls.push({
          attempt: attemptCounter,
          receiveId: parsed.receive_id ?? null,
          msgType: parsed.msg_type ?? null,
          text,
          uuid,
          outcome: 'ok',
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            data: { message_id: messageId },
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
    calls,
    deliveredByUuid,
    failQueue,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

function buildSignedFeishuWebhook(params: {
  encryptKey: string;
  verificationToken: string;
  eventId: string;
  messageId: string;
  chatId: string;
  senderOpenId: string;
  text: string;
}): { rawBody: string; headers: Record<string, string> } {
  const payload = {
    schema: '2.0',
    header: {
      event_id: params.eventId,
      event_type: 'im.message.receive_v1',
      create_time: String(Date.now()),
      token: params.verificationToken,
      app_id: 'cli_cutover_drill',
    },
    event: {
      sender: {
        sender_id: { open_id: params.senderOpenId },
        sender_type: 'user',
      },
      message: {
        message_id: params.messageId,
        chat_id: params.chatId,
        chat_type: 'p2p',
        message_type: 'text',
        create_time: String(Date.now()),
        content: JSON.stringify({ text: params.text }),
      },
    },
  };
  const rawBody = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = `nonce-${crypto.randomBytes(4).toString('hex')}`;
  const signature = computeFeishuSignature(timestamp, nonce, params.encryptKey, rawBody);
  return {
    rawBody,
    headers: {
      'content-type': 'application/json',
      'x-lark-request-timestamp': timestamp,
      'x-lark-request-nonce': nonce,
      'x-lark-signature': signature,
    },
  };
}

describe('Bidirectional Feishu Reliability & Recovery Drill', () => {
  const ENCRYPT_KEY = 'drill_encrypt_key_0123456789';
  const VERIFY_TOKEN = 'drill_verify_token_abcdef';

  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let socketPath: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let mockFeishu: MockFeishuBidirectionalServer;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-feishu-cutover-drill-'));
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
    mockFeishu = await startMockFeishuServer();
  });

  afterEach(async () => {
    await mockFeishu.close();
    await kernelServer.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function createGateway(overrides: { socketPath?: string } = {}): GatewayServer {
    return new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath: overrides.socketPath ?? socketPath,
      requireAuth: false,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: 'cli_cutover_drill',
            appSecret: 'sec_cutover_drill',
            encryptKey: ENCRYPT_KEY,
            verificationToken: VERIFY_TOKEN,
            apiBase: mockFeishu.baseUrl,
            ownerOpenId: 'ou_owner_01',
            defaultChatId: 'oc_cutover_chat',
            defaultTargetActorId: 'root',
            inboundMode: 'webhook',
            syncPollMs: 60_000,
          },
        },
      ],
      outbound: {
        pollMs: 60_000,
        baseBackoffMs: 15,
        maxBackoffMs: 60,
        log: () => {},
      },
    });
  }

  it('enforces inbound idempotency across 3x concurrent, 3x sequential, and cross-event_id duplicate webhooks (strictly 1 inbox row & 0 duplicate replies)', async () => {
    const gw = createGateway();
    try {
      const addr = await gw.start();

      const req1 = buildSignedFeishuWebhook({
        encryptKey: ENCRYPT_KEY,
        verificationToken: VERIFY_TOKEN,
        eventId: 'evt_cutover_dup_001',
        messageId: 'om_cutover_dup_001',
        chatId: 'oc_cutover_chat',
        senderOpenId: 'ou_owner_01',
        text: '请确认 I3470 切流演练状态',
      });

      const sendWebhook = async (req: { rawBody: string; headers: Record<string, string> }) => {
        const res = await fetch(`${addr.url}/api/webhooks/feishu`, {
          method: 'POST',
          headers: req.headers,
          body: req.rawBody,
        });
        return {
          status: res.status,
          body: (await res.json()) as Record<string, unknown>,
        };
      };

      // 1. Replay 3x concurrently
      const concurrentResults = await Promise.all([
        sendWebhook(req1),
        sendWebhook(req1),
        sendWebhook(req1),
      ]);
      const nonDedupConcurrent = concurrentResults.filter(
        (r) => r.status === 200 && r.body.ok === true && !r.body.deduplicated,
      );
      const suppressedConcurrent = concurrentResults.filter(
        (r) =>
          (r.status === 200 && r.body.deduplicated === true) ||
          (r.status === 503 && r.body.code === 'EVENT_IN_FLIGHT'),
      );
      assert.equal(nonDedupConcurrent.length, 1, 'Exactly 1 of 3 concurrent deliveries must dispatch');
      assert.equal(
        suppressedConcurrent.length,
        2,
        'Exactly 2 of 3 concurrent deliveries must be deduplicated or receive 503 EVENT_IN_FLIGHT',
      );

      // 2. Replay 3x sequentially
      for (let i = 0; i < 3; i++) {
        const seqRes = await sendWebhook(req1);
        assert.equal(seqRes.status, 200);
        assert.equal(seqRes.body.deduplicated, true);
      }

      // 3. Replay with a DIFFERENT event_id but the SAME message_id
      const reqSameMsgId = buildSignedFeishuWebhook({
        encryptKey: ENCRYPT_KEY,
        verificationToken: VERIFY_TOKEN,
        eventId: 'evt_cutover_dup_002_new_event',
        messageId: 'om_cutover_dup_001',
        chatId: 'oc_cutover_chat',
        senderOpenId: 'ou_owner_01',
        text: '请确认 I3470 切流演练状态',
      });
      const sameMsgRes = await sendWebhook(reqSameMsgId);
      assert.equal(sameMsgRes.status, 200);
      assert.equal(sameMsgRes.body.deduplicated, true);

      // Verify strictly 1 inbox row exists in kernel state.db
      const inboxRows = kernelDb.raw
        .prepare(
          `SELECT seq, target_actor_id, sender_id, dedup_key, payload
           FROM inbox WHERE target_actor_id = 'root'`,
        )
        .all() as Array<{
        seq: number;
        target_actor_id: string;
        sender_id: string;
        dedup_key: string;
        payload: string;
      }>;
      assert.equal(inboxRows.length, 1, 'Expected strictly 1 inbox row after 7 duplicate webhook deliveries');
      assert.equal(inboxRows[0]!.dedup_key, 'im:local:feishu:om_cutover_dup_001');

      // Simulate agent turn processing root's inbox and replying once per inbox row
      for (const row of inboxRows) {
        await gw.bridge.postInbox({
          targetActorId: 'user',
          senderId: 'root',
          kind: 'message',
          payload: { text: `收到消息 seq=${row.seq}，I3470 演练正常。` },
          readUrgency: 'now',
          deliverAt: Date.now() - 100,
        });
        await gw.bridge.drainInbox!([row.seq]);
      }

      const delivered = await gw.outbound.pollOnce();
      assert.equal(delivered, 1);
      assert.equal(
        mockFeishu.calls.filter((c) => c.outcome === 'ok').length,
        1,
        'Expected strictly 1 outbound agent reply (0 duplicate replies)',
      );
    } finally {
      await gw.close();
    }
  });

  it('recovers outbound delivery across 500 -> 503 -> TCP ECONNRESET outage and does not duplicate already-delivered messages after gateway restart', async () => {
    const gw1 = createGateway();
    let msgASeq = 0;
    let msgBSeq = 0;

    try {
      await gw1.start();

      // Msg A: delivered cleanly BEFORE the outage
      const postedA = await gw1.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'Msg-A: pre-outage healthy delivery' },
        readUrgency: 'now',
        deliverAt: Date.now() - 1000,
      });
      msgASeq = postedA.inboxSeq;

      assert.equal(await gw1.outbound.pollOnce(), 1);
      assert.equal(mockFeishu.deliveredByUuid.size, 1);

      // Inject 3-attempt Feishu outage: HTTP 500 -> HTTP 503 -> TCP socket reset -> recovery (200)
      mockFeishu.failQueue.push(
        { kind: 'http', status: 500 },
        { kind: 'http', status: 503 },
        { kind: 'reset' },
      );

      // Msg B: posted during outage
      const postedB = await gw1.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'Msg-B: must survive 500/503/ECONNRESET and deliver once' },
        readUrgency: 'now',
        deliverAt: Date.now() - 1000,
      });
      msgBSeq = postedB.inboxSeq;

      // Attempt 1 (HTTP 500)
      assert.equal(await gw1.outbound.pollOnce(), 0);
      await new Promise((r) => setTimeout(r, 25));

      // Attempt 2 (HTTP 503)
      assert.equal(await gw1.outbound.pollOnce(), 0);
      await new Promise((r) => setTimeout(r, 40));

      // Attempt 3 (TCP ECONNRESET)
      assert.equal(await gw1.outbound.pollOnce(), 0);

      // Verify Msg B is STILL undrained after all 3 failures
      const beforeRecovery = kernelDb.raw
        .prepare('SELECT drained_at FROM inbox WHERE seq = ?')
        .get(msgBSeq) as { drained_at: number | null };
      assert.equal(beforeRecovery.drained_at, null, 'Msg B must stay undrained during outage');

      await new Promise((r) => setTimeout(r, 70));

      // Attempt 4 (HTTP 200 recovery)
      assert.equal(await gw1.outbound.pollOnce(), 1);

      const afterRecovery = kernelDb.raw
        .prepare('SELECT drained_at FROM inbox WHERE seq = ?')
        .get(msgBSeq) as { drained_at: number | null };
      assert.ok(
        typeof afterRecovery.drained_at === 'number' && afterRecovery.drained_at > 0,
        'Msg B must be drained once Feishu recovers',
      );

      // Verify exact sequence of outbound attempts for Msg B used the SAME epoch-scoped idempotency uuid
      const dbEpoch = gw1.store.getDbEpoch();
      assert.ok(dbEpoch, 'expected non-empty dbEpoch on kernel DB');
      const expectedMsgBUuid = formatFeishuIdempotencyUuid(`outbound:user:${dbEpoch}:${msgBSeq}`);
      const msgBCalls = mockFeishu.calls.filter((c) => c.uuid === expectedMsgBUuid);
      assert.equal(msgBCalls.length, 4);
      assert.deepEqual(
        msgBCalls.map((c) => c.outcome),
        ['http_error', 'http_error', 'reset', 'ok'],
      );
    } finally {
      await gw1.close();
    }

    // --- SIMULATE GATEWAY RESTART / RECONNECT ---
    const callsBeforeRestart = mockFeishu.calls.length;
    const gw2 = createGateway();
    try {
      await gw2.start();

      // Poll immediately after restart: Msg A and Msg B are already drained -> 0 sends!
      assert.equal(await gw2.outbound.pollOnce(), 0);
      assert.equal(
        mockFeishu.calls.length,
        callsBeforeRestart,
        'Restarting gateway must NOT re-send already-delivered messages',
      );

      // New Msg C after restart delivers cleanly
      await gw2.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'Msg-C: post-restart delivery' },
        readUrgency: 'now',
        deliverAt: Date.now() - 1000,
      });
      assert.equal(await gw2.outbound.pollOnce(), 1);

      const okCalls = mockFeishu.calls.filter((c) => c.outcome === 'ok');
      assert.equal(okCalls.length, 3, 'Strictly 3 unique messages delivered (A, B, C)');
      assert.deepEqual(
        okCalls.map((c) => c.text),
        [
          'Msg-A: pre-outage healthy delivery',
          'Msg-B: must survive 500/503/ECONNRESET and deliver once',
          'Msg-C: post-restart delivery',
        ],
      );
      assert.ok(msgASeq > 0 && msgBSeq > msgASeq);
    } finally {
      await gw2.close();
    }
  });

  it('GAP #1 FIXED: releases in-flight dedup on transient onInbound failure so Feishu retry succeeds and delivers strictly 1 inbox row', async () => {
    // Point gateway at a transient kernel socket that is initially offline so attempt 1 fails with 502.
    const transientSocket = path.join(tmpDir, 'retry.sock');
    const gw = createGateway({ socketPath: transientSocket });
    let recoveredKernel: KernelServer | null = null;
    try {
      const addr = await gw.start();
      const req = buildSignedFeishuWebhook({
        encryptKey: ENCRYPT_KEY,
        verificationToken: VERIFY_TOKEN,
        eventId: 'evt_gap_premature_dedup',
        messageId: 'om_gap_premature_dedup',
        chatId: 'oc_cutover_chat',
        senderOpenId: 'ou_owner_01',
        text: 'Message sent during brief kernel socket hiccup',
      });

      // Attempt 1 fails with 502 Bad Gateway because kernel socket is unreachable
      const res1 = await fetch(`${addr.url}/api/webhooks/feishu`, {
        method: 'POST',
        headers: req.headers,
        body: req.rawBody,
      });
      assert.equal(res1.status, 502);

      const countAfterFail = (
        kernelDb.raw.prepare("SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'root'").get() as {
          c: number;
        }
      ).c;
      assert.equal(countAfterFail, 0, '0 inbox rows should exist after failed attempt 1');

      // Kernel socket recovers before Feishu retries the webhook
      recoveredKernel = new KernelServer(kernelDb, {
        socketPath: transientSocket,
        groupCommitMs: 1,
        walCheckpointIntervalMs: 0,
      });
      await recoveredKernel.start();

      // Attempt 2 succeeds and delivers strictly 1 inbox row (not silently dropped as deduplicated)
      const res2 = await fetch(`${addr.url}/api/webhooks/feishu`, {
        method: 'POST',
        headers: req.headers,
        body: req.rawBody,
      });
      const body2 = (await res2.json()) as Record<string, unknown>;
      assert.equal(res2.status, 200);
      assert.equal(body2.ok, true);
      assert.notEqual(body2.deduplicated, true, 'Retry after failed onInbound must not be deduplicated');
      assert.equal(typeof body2.inboxSeq, 'number');

      const inboxCountAfterRetry = (
        kernelDb.raw.prepare("SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'root'").get() as {
          c: number;
        }
      ).c;
      assert.equal(inboxCountAfterRetry, 1, 'Retry after transient failure must deliver strictly 1 inbox row');

      // Attempt 3 (duplicate after successful delivery) IS deduplicated
      const res3 = await fetch(`${addr.url}/api/webhooks/feishu`, {
        method: 'POST',
        headers: req.headers,
        body: req.rawBody,
      });
      const body3 = (await res3.json()) as Record<string, unknown>;
      assert.equal(res3.status, 200);
      assert.equal(body3.deduplicated, true, 'Subsequent replay after success must be deduplicated');

      const inboxCountFinal = (
        kernelDb.raw.prepare("SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'root'").get() as {
          c: number;
        }
      ).c;
      assert.equal(inboxCountFinal, 1, 'Inbox must still contain strictly 1 row');
    } finally {
      await gw.close();
      if (recoveredKernel) {
        await recoveredKernel.close();
      }
    }
  });

  it('GAP #2 FIXED: late webhook retry after drain + gateway restart is idempotent (strictly 1 inbox row, 0 duplicates)', async () => {
    const req = buildSignedFeishuWebhook({
      encryptKey: ENCRYPT_KEY,
      verificationToken: VERIFY_TOKEN,
      eventId: 'evt_gap_restart_replay',
      messageId: 'om_gap_restart_replay',
      chatId: 'oc_cutover_chat',
      senderOpenId: 'ou_owner_01',
      text: 'Delivered before restart, replayed by Feishu after restart',
    });

    // Gateway #1 receives webhook and agent drains the inbox row
    let originalInboxSeq = 0;
    let originalSyncSeq = 0;
    const gw1 = createGateway();
    try {
      const addr1 = await gw1.start();
      const res1 = await fetch(`${addr1.url}/api/webhooks/feishu`, {
        method: 'POST',
        headers: req.headers,
        body: req.rawBody,
      });
      assert.equal(res1.status, 200);
      const body1 = (await res1.json()) as { inboxSeq: number; syncSeq: number };
      originalInboxSeq = body1.inboxSeq;
      originalSyncSeq = body1.syncSeq;
      await gw1.bridge.drainInbox!([originalInboxSeq]);
    } finally {
      await gw1.close();
    }

    // Gateway #2 starts with a fresh in-memory EventDeduplicator; Feishu replays the same event
    const gw2 = createGateway();
    try {
      const addr2 = await gw2.start();
      const res2 = await fetch(`${addr2.url}/api/webhooks/feishu`, {
        method: 'POST',
        headers: req.headers,
        body: req.rawBody,
      });
      assert.equal(res2.status, 200);
      const body2 = (await res2.json()) as { ok: boolean; inboxSeq: number; syncSeq: number };
      assert.equal(body2.ok, true);
      assert.equal(
        body2.inboxSeq,
        originalInboxSeq,
        'Late replay after drain + restart must return the original inboxSeq',
      );
      assert.equal(
        body2.syncSeq,
        originalSyncSeq,
        'Late replay after drain + restart must return the original syncSeq',
      );

      // Kernel postInbox must treat im:* dedup_key as idempotent even when drained_at IS NOT NULL
      const rows = kernelDb.raw
        .prepare("SELECT seq, drained_at FROM inbox WHERE dedup_key = 'im:local:feishu:om_gap_restart_replay'")
        .all() as Array<{ seq: number; drained_at: number | null }>;
      assert.equal(
        rows.length,
        1,
        'Expected strictly 1 inbox row (0 duplicates) after drain + gateway restart',
      );
      assert.equal(rows[0]!.seq, originalInboxSeq);
      assert.ok(
        typeof rows[0]!.drained_at === 'number' && rows[0]!.drained_at > 0,
        'Original inbox row must remain drained',
      );
    } finally {
      await gw2.close();
    }
  });

  it('P0-4: concurrent webhook + poll race on the same message_id in inboundMode="both" delivers strictly once (and releases on poll failure)', async () => {
    const delivered: ImInboundMessage[] = [];
    let pollItems: Array<Record<string, unknown>> = [];
    let onInboundDelayMs = 40;
    let failNextInbound = false;

    const mockFetch: typeof fetch = async (input) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.includes('/auth/v3/tenant_access_token/internal')) {
        return new Response(
          JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 't-race-tok', expire: 7200 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr.includes('/im/v1/chats/')) {
        return new Response(
          JSON.stringify({ code: 0, msg: 'ok', data: { chat_mode: 'p2p' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr.includes('/im/v1/messages')) {
        return new Response(
          JSON.stringify({ code: 0, msg: 'ok', data: { items: pollItems, has_more: false } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const adapter = new FeishuAdapter({
      appId: 'cli_race_app',
      appSecret: 'sec_race_app',
      encryptKey: ENCRYPT_KEY,
      verificationToken: VERIFY_TOKEN,
      ownerOpenId: 'ou_owner_race',
      inboundMode: 'both',
      defaultChatId: 'oc_race_chat',
      defaultTargetActorId: 'root',
      inboundPollMs: 60_000,
      inboundInitialStartTimeSec: 1700000000,
      fetchImpl: mockFetch,
    });

    await adapter.start({
      resolveRoute: async () => ({ targetActorId: 'root' }),
      onInbound: async (msg) => {
        await new Promise((r) => setTimeout(r, onInboundDelayMs));
        if (failNextInbound) {
          failNextInbound = false;
          throw new Error('simulated transient onInbound failure');
        }
        delivered.push(msg);
        return { inboxSeq: delivered.length, syncSeq: delivered.length };
      },
    });

    try {
      // Case A: poll enters claim() first and awaits onInbound; webhook arrives mid-flight for SAME message_id
      const msg1Id = 'om_race_poll_first_001';
      pollItems = [
        {
          message_id: msg1Id,
          chat_id: 'oc_race_chat',
          msg_type: 'text',
          create_time: String(Date.now()),
          sender: { sender_type: 'user', id: 'ou_owner_race' },
          body: { content: JSON.stringify({ text: 'race poll first' }) },
        },
      ];
      const webhookReq1 = buildSignedFeishuWebhook({
        encryptKey: ENCRYPT_KEY,
        verificationToken: VERIFY_TOKEN,
        eventId: 'evt_race_poll_first_001',
        messageId: msg1Id,
        chatId: 'oc_race_chat',
        senderOpenId: 'ou_owner_race',
        text: 'race poll first',
      });

      const pollPromise1 = adapter.pollInboundOnce();
      // Yield briefly so poll finishes fetch and enters in-flight onInbound
      await new Promise((r) => setTimeout(r, 10));
      const webhookRes1 = await adapter.handleWebhook(webhookReq1.headers, webhookReq1.rawBody);
      const pollCount1 = await pollPromise1;

      assert.equal(pollCount1, 1, 'Poll winner must deliver once');
      assert.equal(webhookRes1.ok, false);
      assert.equal(webhookRes1.status, 503);
      assert.equal(
        webhookRes1.code,
        'EVENT_IN_FLIGHT',
        'Concurrent webhook must receive 503 EVENT_IN_FLIGHT while poll is uncommitted/in-flight',
      );
      assert.equal(delivered.filter((m) => m.externalMessageId === msg1Id).length, 1);

      // Case B: webhook enters claim() first and awaits onInbound; poll arrives mid-flight for SAME message_id
      const msg2Id = 'om_race_webhook_first_002';
      pollItems = [
        {
          message_id: msg2Id,
          chat_id: 'oc_race_chat',
          msg_type: 'text',
          create_time: String(Date.now()),
          sender: { sender_type: 'user', id: 'ou_owner_race' },
          body: { content: JSON.stringify({ text: 'race webhook first' }) },
        },
      ];
      const webhookReq2 = buildSignedFeishuWebhook({
        encryptKey: ENCRYPT_KEY,
        verificationToken: VERIFY_TOKEN,
        eventId: 'evt_race_webhook_first_002',
        messageId: msg2Id,
        chatId: 'oc_race_chat',
        senderOpenId: 'ou_owner_race',
        text: 'race webhook first',
      });

      const [webhookRes2, pollCount2] = await Promise.all([
        adapter.handleWebhook(webhookReq2.headers, webhookReq2.rawBody),
        (async () => {
          await new Promise((r) => setTimeout(r, 10));
          return adapter.pollInboundOnce();
        })(),
      ]);

      assert.equal(webhookRes2.ok, true);
      assert.notEqual(webhookRes2.deduplicated, true, 'Webhook winner must deliver once');
      assert.equal(pollCount2, 0, 'Concurrent poll must skip message while webhook is in-flight');
      assert.equal(delivered.filter((m) => m.externalMessageId === msg2Id).length, 1);

      // Case C: transient onInbound failure during pollInboundOnce releases dedup claim so retry succeeds
      const msg3Id = 'om_race_poll_retry_003';
      onInboundDelayMs = 5;
      failNextInbound = true;
      pollItems = [
        {
          message_id: msg3Id,
          chat_id: 'oc_race_chat',
          msg_type: 'text',
          create_time: String(Date.now()),
          sender: { sender_type: 'user', id: 'ou_owner_race' },
          body: { content: JSON.stringify({ text: 'retry after transient failure' }) },
        },
      ];
      assert.equal(await adapter.pollInboundOnce(), 0, 'Failed poll attempt delivers 0');
      assert.equal(await adapter.pollInboundOnce(), 1, 'Retry after release must deliver strictly once');
      assert.equal(delivered.filter((m) => m.externalMessageId === msg3Id).length, 1);
    } finally {
      await adapter.stop();
    }
  });

  it('P0-4: restarting OutboundDispatcher after Feishu send (before kernel drain) does NOT double-send', async () => {
    // 1. Gateway #1 sends to Feishu successfully, then fails kernel drain (simulating crash before drain)
    const failingDrainBridge = new UnixKernelBridge(socketPath);
    const wrappedBridge = Object.assign(Object.create(Object.getPrototypeOf(failingDrainBridge)), failingDrainBridge, {
      drainInbox: async () => {
        throw new Error('simulated kernel crash before drain');
      },
    });
    const gw1 = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      bridge: wrappedBridge,
      requireAuth: false,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: 'cli_cutover_drill',
            appSecret: 'sec_cutover_drill',
            encryptKey: ENCRYPT_KEY,
            verificationToken: VERIFY_TOKEN,
            apiBase: mockFeishu.baseUrl,
            ownerOpenId: 'ou_owner_01',
            defaultChatId: 'oc_cutover_chat',
            defaultTargetActorId: 'root',
            inboundMode: 'webhook',
            syncPollMs: 60_000,
          },
        },
      ],
      outbound: {
        pollMs: 60_000,
        baseBackoffMs: 15,
        maxBackoffMs: 60,
        log: () => {},
      },
    });

    let msgSeq = 0;
    try {
      await gw1.start();
      const posted = await gw1.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'Must not double-send across crash before drain' },
        readUrgency: 'now',
        deliverAt: Date.now() - 1000,
      });
      msgSeq = posted.inboxSeq;

      assert.equal(await gw1.outbound.pollOnce(), 0, 'Drain failed so delivered count is 0');
      assert.equal(mockFeishu.calls.length, 1, 'Feishu send succeeded once before drain failure');
      assert.equal(mockFeishu.calls[0]!.outcome, 'ok');

      // Verify row is still undrained in kernel DB, while gateway-im-state.db recorded confirmation
      const beforeRestart = kernelDb.raw
        .prepare('SELECT drained_at FROM inbox WHERE seq = ?')
        .get(msgSeq) as { drained_at: number | null };
      assert.equal(beforeRestart.drained_at, null, 'Inbox row must still be undrained before restart');
      assert.equal(
        fs.existsSync(path.join(tmpDir, 'gateway-im-state.db')),
        true,
        'gateway-im-state.db must exist alongside state.db',
      );
    } finally {
      await gw1.close();
      await failingDrainBridge.close();
    }

    // 2. Gateway #2 starts fresh (empty in-memory confirmedSeqs) with healthy drain -> MUST NOT re-send to Feishu
    const gw2 = createGateway();
    try {
      await gw2.start();
      // Wait for initial start() pollOnce or trigger an explicit pollOnce until drained
      for (let i = 0; i < 20; i += 1) {
        const row = kernelDb.raw
          .prepare('SELECT drained_at FROM inbox WHERE seq = ?')
          .get(msgSeq) as { drained_at: number | null };
        if (typeof row.drained_at === 'number' && row.drained_at > 0) break;
        await gw2.outbound.pollOnce();
        await new Promise((r) => setTimeout(r, 10));
      }

      assert.equal(
        mockFeishu.calls.length,
        1,
        'Restarted OutboundDispatcher must NOT re-send already-confirmed seq to Feishu',
      );

      const afterRestart = kernelDb.raw
        .prepare('SELECT drained_at FROM inbox WHERE seq = ?')
        .get(msgSeq) as { drained_at: number | null };
      assert.ok(
        typeof afterRestart.drained_at === 'number' && afterRestart.drained_at > 0,
        'Restarted OutboundDispatcher must complete kernel drain without re-sending',
      );
    } finally {
      await gw2.close();
    }
  });

  it('P0-4: restarting FeishuAdapter resumes syncCursor without dropping downtime issues, does not re-notify already-notified issues, and clamps on DB rollback', async () => {
    let issueBeforeId = '';
    let issueDowntimeId = '';

    // 1. Gateway #1 starts and notifies issue created while online
    const gw1 = createGateway();
    try {
      await gw1.start();
      const feishu1 = gw1.adapters.get('feishu') as FeishuAdapter;
      const created1 = await gw1.bridge.createIssue({
        title: 'Issue created before restart',
        body: 'Initial reminder should fire once',
        ownerSignal: 'needs_decision',
        priority: 1,
      });
      issueBeforeId = created1.id;

      assert.equal(await feishu1.pollSyncOnce(), 1, 'Initial user issue must send 1 reminder card');
      assert.equal(
        mockFeishu.calls.filter((c) => c.msgType === 'interactive').length,
        1,
      );
      await gw1.outbound.pollOnce();
    } finally {
      await gw1.close();
    }

    // 2. During Gateway downtime:
    //    (a) update already-notified issue (must NOT re-notify after restart)
    //    (b) create a new user-assigned issue (must NOT be dropped after restart)
    const downtimeBridge = new UnixKernelBridge(socketPath);
    try {
      await downtimeBridge.updateIssue({
        id: issueBeforeId,
        body: 'Updated body during gateway downtime',
      });
      const createdDowntime = await downtimeBridge.createIssue({
        title: 'Issue created during gateway downtime',
        body: 'Must be delivered when Gateway restarts',
        ownerSignal: 'needs_decision',
        priority: 1,
      });
      issueDowntimeId = createdDowntime.id;
    } finally {
      await downtimeBridge.close();
    }

    // 3. Gateway #2 restarts with fresh memory -> resumes persisted syncCursor & notifiedUserIssues
    const gw2 = createGateway();
    try {
      await gw2.start();
      const feishu2 = gw2.adapters.get('feishu') as FeishuAdapter;
      const pushedAfterRestart = await feishu2.pollSyncOnce();

      assert.equal(
        pushedAfterRestart,
        1,
        'Only the downtime issue should trigger a reminder card (not the already-notified updated issue)',
      );
      const cardCalls = mockFeishu.calls.filter((c) => c.msgType === 'interactive');
      assert.equal(cardCalls.length, 2, 'Total reminder cards must be 2 (before + downtime)');
      assert.equal(
        cardCalls.filter((c) => c.uuid?.includes(issueBeforeId)).length,
        1,
        'Already-notified issue must NOT be re-spammed after restart',
      );
      assert.equal(
        cardCalls.filter((c) => c.uuid?.includes(issueDowntimeId)).length,
        1,
        'Issue created during downtime must NOT be dropped after restart',
      );
      await gw2.outbound.pollOnce();

      // 4. Simulate DB rollback where latestSyncSeq < storedCursor
      gw2.imStateStore.setSyncCursor('feishu', 999_999);
    } finally {
      await gw2.close();
    }

    // 5. Gateway #3 starts -> auto-clamps syncCursor to latestSyncSeq so subsequent issues still notify
    const gw3 = createGateway();
    try {
      await gw3.start();
      const feishu3 = gw3.adapters.get('feishu') as FeishuAdapter;
      const latestSeq = gw3.store.getLatestSyncSeq();
      assert.equal(
        feishu3.getSyncCursor(),
        latestSeq,
        'Stored cursor above latestSyncSeq must auto-clamp safely on DB rollback',
      );

      const createdAfterRollback = await gw3.bridge.createIssue({
        title: 'Issue created after rollback clamp',
        body: 'Should notify normally after cursor auto-clamp',
        ownerSignal: 'needs_decision',
        priority: 1,
      });
      assert.equal(await feishu3.pollSyncOnce(), 1);
      const cardCallsAfter = mockFeishu.calls.filter((c) => c.msgType === 'interactive');
      assert.equal(cardCallsAfter.length, 3);
      assert.equal(
        cardCallsAfter.filter((c) => c.uuid?.includes(createdAfterRollback.id)).length,
        1,
      );
    } finally {
      await gw3.close();
    }
  });

  it('POST /api/workspace/reset + Kernel/Gateway restart delivers reused seq 1..3 to Feishu with zero silent drops while preserving same-epoch idempotency', async () => {
    const imDbPath = path.join(tmpDir, 'gateway-im-state.db');

    // 1. Epoch 1: send seq 1..3 to Feishu loopback server
    const gw1 = createGateway();
    let epoch1 = '';
    let epoch2 = '';
    try {
      const addr1 = await gw1.start();
      epoch1 = gw1.store.getDbEpoch() ?? '';
      assert.ok(epoch1.length > 0, 'epoch1 must be initialized in kernel_meta');

      const seqs1: number[] = [];
      for (let i = 1; i <= 3; i += 1) {
        const posted = await gw1.bridge.postInbox({
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'message',
          payload: { text: `Epoch1 message #${i}` },
          readUrgency: 'now',
          deliverAt: Date.now() - 1000,
        });
        seqs1.push(posted.inboxSeq);
      }
      assert.deepEqual(seqs1, [1, 2, 3], 'Epoch 1 inbox seqs should start at 1..3');

      assert.equal(await gw1.outbound.pollOnce(), 3, 'All 3 epoch 1 messages must be delivered');
      const epoch1Calls = mockFeishu.calls.filter((c) => c.outcome === 'ok');
      assert.equal(epoch1Calls.length, 3);
      assert.deepEqual(
        epoch1Calls.map((c) => c.text),
        ['Epoch1 message #1', 'Epoch1 message #2', 'Epoch1 message #3'],
      );

      // 2. Call real POST /api/workspace/reset to wipe inbox, reset sqlite_sequence, and rotate db_epoch
      const resetRes = await fetch(`${addr1.url}/api/workspace/reset?confirm=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
      });
      assert.equal(resetRes.status, 200, 'POST /api/workspace/reset must succeed');
      const resetJson = (await resetRes.json()) as { ok: boolean; dbEpoch: string };
      assert.equal(resetJson.ok, true);
      epoch2 = resetJson.dbEpoch;
      assert.ok(epoch2 && epoch2 !== epoch1, 'workspace/reset must rotate dbEpoch');
    } finally {
      await gw1.close();
    }

    // Also simulate residual prior-epoch & legacy confirmations remaining in gateway-im-state.db
    // (e.g., if history.reset ran offline via UDS or prior to upgrade).
    const residualStore = new ImStateStore(imDbPath);
    try {
      for (const seq of [1, 2, 3]) {
        residualStore.recordOutboundConfirmed('feishu', seq, Date.now(), 10_000, epoch1);
        residualStore.recordOutboundConfirmed('feishu', seq, Date.now(), 10_000, '');
      }
    } finally {
      residualStore.close();
    }

    // 3. Restart BOTH Kernel and Gateway against the same state.db & gateway-im-state.db
    await kernelServer.close();
    kernelDb.close();
    kernelDb = openKernelDb(dbPath);
    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernelServer.start();

    const gw2 = createGateway();
    try {
      await gw2.start();
      assert.equal(gw2.store.getDbEpoch(), epoch2, 'Restarted Kernel/Gateway must preserve epoch2');

      const seqs2: number[] = [];
      for (let i = 1; i <= 3; i += 1) {
        const posted = await gw2.bridge.postInbox({
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'message',
          payload: { text: `Epoch2 message #${i}` },
          readUrgency: 'now',
          deliverAt: Date.now() - 1000,
        });
        seqs2.push(posted.inboxSeq);
      }
      assert.deepEqual(seqs2, [1, 2, 3], 'Post-reset inbox seqs must restart at 1..3');

      assert.equal(
        await gw2.outbound.pollOnce(),
        3,
        'All 3 post-reset seq 1..3 messages must be delivered (zero silent drops)',
      );
      const okCalls = mockFeishu.calls.filter((c) => c.outcome === 'ok');
      const dedupCalls = mockFeishu.calls.filter((c) => c.outcome === 'dedup_ok');
      assert.equal(dedupCalls.length, 0, 'Post-reset messages must NOT collide with prior-epoch Feishu uuid dedup');
      assert.equal(okCalls.length, 6, 'Loopback Feishu server must receive all 3 epoch1 + all 3 epoch2 messages');
      assert.deepEqual(
        okCalls.slice(3).map((c) => c.text),
        ['Epoch2 message #1', 'Epoch2 message #2', 'Epoch2 message #3'],
      );
    } finally {
      await gw2.close();
    }

    // 4. Same-epoch idempotency: send seq 4 in epoch2, fail drain, restart Gateway -> MUST NOT double-send
    const failingDrainBridge = new UnixKernelBridge(socketPath);
    const wrappedBridge = Object.assign(Object.create(Object.getPrototypeOf(failingDrainBridge)), failingDrainBridge, {
      drainInbox: async () => {
        throw new Error('simulated crash before kernel drain in epoch2');
      },
    });
    const gw3 = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      bridge: wrappedBridge,
      requireAuth: false,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: 'cli_cutover_drill',
            appSecret: 'sec_cutover_drill',
            encryptKey: ENCRYPT_KEY,
            verificationToken: VERIFY_TOKEN,
            apiBase: mockFeishu.baseUrl,
            ownerOpenId: 'ou_owner_01',
            defaultChatId: 'oc_cutover_chat',
            defaultTargetActorId: 'root',
            inboundMode: 'webhook',
            syncPollMs: 60_000,
          },
        },
      ],
      outbound: {
        pollMs: 60_000,
        baseBackoffMs: 15,
        maxBackoffMs: 60,
        log: () => {},
      },
    });
    let seq4 = 0;
    try {
      await gw3.start();
      const posted4 = await gw3.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'Epoch2 idempotent message #4' },
        readUrgency: 'now',
        deliverAt: Date.now() - 1000,
      });
      seq4 = posted4.inboxSeq;
      assert.equal(seq4, 4);
      assert.equal(await gw3.outbound.pollOnce(), 0, 'Drain failed so delivered count is 0');
      assert.equal(mockFeishu.calls.length, 7, 'Seq 4 must be sent once to Feishu before drain failure');
      const undrained = kernelDb.raw
        .prepare('SELECT drained_at FROM inbox WHERE seq = ?')
        .get(seq4) as { drained_at: number | null };
      assert.equal(undrained.drained_at, null, 'Seq 4 must remain undrained prior to restart');
    } finally {
      await gw3.close();
      await failingDrainBridge.close();
    }

    // 5. Restart Gateway #4 in the SAME epoch2 -> drains seq 4 without re-sending; also verify online reset without restart
    const gw4 = createGateway();
    try {
      const addr4 = await gw4.start();
      for (let i = 0; i < 20; i += 1) {
        const row = kernelDb.raw
          .prepare('SELECT drained_at FROM inbox WHERE seq = ?')
          .get(seq4) as { drained_at: number | null };
        if (typeof row.drained_at === 'number' && row.drained_at > 0) break;
        await gw4.outbound.pollOnce();
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(
        mockFeishu.calls.length,
        7,
        'Same-epoch restart must strictly deduplicate already-confirmed seq 4 (zero duplicate Feishu sends)',
      );
      const drained = kernelDb.raw
        .prepare('SELECT drained_at FROM inbox WHERE seq = ?')
        .get(seq4) as { drained_at: number | null };
      assert.ok(typeof drained.drained_at === 'number' && drained.drained_at > 0);

      // Bonus: online POST /api/workspace/reset without restarting Gateway/Kernel -> new seq 1..3 also deliver cleanly
      const resetRes2 = await fetch(`${addr4.url}/api/workspace/reset?confirm=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
      });
      assert.equal(resetRes2.status, 200);
      const resetJson2 = (await resetRes2.json()) as { ok: boolean; dbEpoch: string };
      assert.ok(resetJson2.dbEpoch && resetJson2.dbEpoch !== epoch2);

      for (let i = 1; i <= 3; i += 1) {
        const posted = await gw4.bridge.postInbox({
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'message',
          payload: { text: `Epoch3 online message #${i}` },
          readUrgency: 'now',
          deliverAt: Date.now() - 1000,
        });
        assert.equal(posted.inboxSeq, i);
      }
      assert.equal(await gw4.outbound.pollOnce(), 3, 'Online post-reset seq 1..3 must all deliver without restart');
      assert.deepEqual(
        mockFeishu.calls.slice(7).map((c) => c.text),
        ['Epoch3 online message #1', 'Epoch3 online message #2', 'Epoch3 online message #3'],
      );
    } finally {
      await gw4.close();
    }
  });
});
