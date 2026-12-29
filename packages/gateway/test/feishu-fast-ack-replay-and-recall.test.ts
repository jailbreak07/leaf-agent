import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  FeishuAdapter,
  feishuControlPlugin,
  type FeishuInteractiveCard,
} from '../../adapter-feishu/src/index.ts';
import { decodeFrame, encodeFrame, type FeishuFrame } from '../../adapter-feishu/src/ws-frame.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { GatewayServer } from '../src/server.ts';

const SAMPLE_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000002050102a5968a5e0000000049454e44ae426082',
  'hex',
);

const realWebSocket = globalThis.WebSocket;
const tmpDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function jsonRes(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 6_000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  assert.ok(predicate(), `waitFor timed out after ${timeoutMs}ms`);
}

function wsFrame(data: string, patch: Partial<FeishuFrame> = {}): FeishuFrame {
  return {
    seqId: 1n,
    logId: 300n,
    service: 10001,
    method: 1,
    headers: [['type', 'event'], ['instance_id', 'i5308']],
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

function makeFeishuReceiveEvent(opts: {
  token?: string;
  appId?: string;
  eventId: string;
  messageId: string;
  chatId: string;
  chatType?: 'p2p' | 'group';
  senderOpenId: string;
  messageType?: string;
  content: Record<string, unknown>;
  parentId?: string;
  createTimeMs?: number;
}): string {
  return JSON.stringify({
    schema: '2.0',
    header: {
      event_id: opts.eventId,
      event_type: 'im.message.receive_v1',
      create_time: String(opts.createTimeMs ?? Date.now()),
      ...(opts.token ? { token: opts.token } : {}),
      ...(opts.appId ? { app_id: opts.appId } : {}),
    },
    event: {
      sender: {
        sender_type: 'user',
        sender_id: { open_id: opts.senderOpenId },
      },
      message: {
        message_id: opts.messageId,
        chat_id: opts.chatId,
        chat_type: opts.chatType ?? 'p2p',
        message_type: opts.messageType ?? 'text',
        create_time: String(opts.createTimeMs ?? Date.now()),
        content: JSON.stringify(opts.content),
        ...(opts.parentId ? { parent_id: opts.parentId } : {}),
      },
    },
  });
}

function makeFeishuRecallEvent(opts: {
  token?: string;
  appId?: string;
  eventId: string;
  messageId: string;
  chatId: string;
  recallTimeMs?: number;
}): string {
  return JSON.stringify({
    schema: '2.0',
    header: {
      event_id: opts.eventId,
      event_type: 'im.message.recalled_v1',
      create_time: String(opts.recallTimeMs ?? Date.now()),
      ...(opts.token ? { token: opts.token } : {}),
      ...(opts.appId ? { app_id: opts.appId } : {}),
    },
    event: {
      message_id: opts.messageId,
      chat_id: opts.chatId,
      recall_time: String(opts.recallTimeMs ?? Date.now()),
    },
  });
}

describe('real KernelServer + GatewayServer + FeishuAdapter E2E regressions', () => {
  afterEach(() => {
    MockWsSocket.instances.length = 0;
    globalThis.WebSocket = realWebSocket;
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('WS pairing-mode restart restores owner.json before replaying staged Fast-ACK events into real Kernel inbox without poisoning dedup', async () => {
    globalThis.WebSocket = MockWsSocket as unknown as typeof WebSocket;
    const dir = mkTmp('leaf-i5308-pair-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    const attDir = path.join(dir, 'attachments');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernelDb = openKernelDb(dbPath);
    const kernel = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await kernel.start();
    const kc = new KernelClient(socketPath);
    await kc.connect();

    let downloadEntered = false;
    let phase: 'hang' | 'ok' = 'hang';
    const sentReplies: Array<{ receiveId: string; msgType: string; content: string }> = [];

    const makeFetch = (): typeof fetch => async (input, init) => {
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
        return jsonRes({ code: 0, tenant_access_token: 'tok_i5308_pair', expire: 7200 });
      }
      if (url.includes('/im/v1/messages') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as {
          receive_id: string;
          msg_type: string;
          content: string;
        };
        sentReplies.push({ receiveId: body.receive_id, msgType: body.msg_type, content: body.content });
        return jsonRes({ code: 0, data: { message_id: `om_pair_reply_${sentReplies.length}` } });
      }
      if (url.includes('/resources/')) {
        if (phase === 'hang') {
          downloadEntered = true;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted during gw1 stop')), { once: true });
          });
        }
        return new Response(new Uint8Array(SAMPLE_PNG), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }
      return jsonRes({ code: 0, data: {} });
    };

    try {
      await kc.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master' } });

      // Boot Gateway #1 in WS pairing mode (NO hardcoded ownerOpenId / ownerUserId)
      const gw1 = new GatewayServer({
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
              appId: 'cli_ws_pair',
              appSecret: 'sec_ws_pair',
              inboundMode: 'ws',
              attachmentsDir: attDir,
              ackReactionEmoji: '',
              syncPollMs: 60_000,
              fetchImpl: makeFetch(),
            },
          },
        ],
        outbound: { pollMs: 60_000, log: () => {} },
      });
      await gw1.start();

      try {
        await waitFor(() => MockWsSocket.instances.length === 1 && MockWsSocket.instances[0]!.sent.length >= 1);
        const sock1 = MockWsSocket.instances[0]!;

        // Complete /pair binding using generated vault token
        const tokenFile = path.join(dir, 'vault', 'feishu', 'cli_ws_pair', 'pairing.token');
        const ownerFile = path.join(dir, 'vault', 'feishu', 'cli_ws_pair', 'owner.json');
        assert.equal(fs.existsSync(tokenFile), true, 'pairing.token must be created in vault');
        const token = fs.readFileSync(tokenFile, 'utf8').trim();

        sock1.push(
          wsFrame(
            makeFeishuReceiveEvent({
              appId: 'cli_ws_pair',
              eventId: 'evt_pair_1',
              messageId: 'om_pair_1',
              chatId: 'oc_paired_dm',
              chatType: 'p2p',
              senderOpenId: 'ou_paired_owner',
              content: { text: `/pair ${token}` },
            }),
            { seqId: 10n },
          ),
        );
        await waitFor(() => fs.existsSync(ownerFile) && sock1.sent.some((f) => f.seqId === 10n));

        // Push slow image message -> Fast-ACK 200 + staged in gateway-im-state.db while download hangs
        sock1.push(
          wsFrame(
            makeFeishuReceiveEvent({
              appId: 'cli_ws_pair',
              eventId: 'evt_img_staged',
              messageId: 'om_img_staged',
              chatId: 'oc_paired_dm',
              chatType: 'p2p',
              senderOpenId: 'ou_paired_owner',
              messageType: 'image',
              content: { image_key: 'img_staged_1' },
            }),
            { seqId: 11n },
          ),
        );
        await waitFor(() => downloadEntered && sock1.sent.some((f) => f.seqId === 11n));
        const fastAck = sock1.sent.find((f) => f.seqId === 11n)!;
        assert.deepEqual(JSON.parse(fastAck.payload.toString()), { code: 200 });
        assert.equal(
          gw1.imStateStore.listPluginKvKeysByPrefix('feishu', 'ws_fast_ack_stage:').length,
          1,
          'staged Fast-ACK entry must be persisted before gw1 stop',
        );
        const inboxBeforeRestart = Number(
          (kernelDb.raw.prepare(`SELECT COUNT(*) AS cnt FROM inbox`).get() as { cnt: number }).cnt,
        );
        assert.equal(inboxBeforeRestart, 0);
      } finally {
        await gw1.close();
      }

      // Boot Gateway #2 in WS pairing mode sharing the exact same state.db / gateway-im-state.db / owner.json
      phase = 'ok';
      const gw2 = new GatewayServer({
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
              appId: 'cli_ws_pair',
              appSecret: 'sec_ws_pair',
              inboundMode: 'ws',
              attachmentsDir: attDir,
              ackReactionEmoji: '',
              syncPollMs: 60_000,
              fetchImpl: makeFetch(),
            },
          },
        ],
        outbound: { pollMs: 60_000, log: () => {} },
      });
      await gw2.start();

      try {
        await waitFor(
          () =>
            Number((kernelDb.raw.prepare(`SELECT COUNT(*) AS cnt FROM inbox`).get() as { cnt: number }).cnt) === 1,
          6_000,
        );

        const inboxRow = kernelDb.raw
          .prepare(`SELECT seq, target_actor_id, sender_id, kind, payload FROM inbox ORDER BY seq DESC LIMIT 1`)
          .get() as { seq: number; target_actor_id: string; sender_id: string; kind: string; payload: string };
        assert.equal(inboxRow.sender_id, 'im:local:feishu:ou_paired_owner');
        assert.equal(inboxRow.kind, 'user_message');
        const payload = JSON.parse(inboxRow.payload) as { attachments?: Array<{ localPath?: string }> };
        assert.equal(payload.attachments?.length, 1);

        await waitFor(
          () => gw2.imStateStore.listPluginKvKeysByPrefix('feishu', 'ws_fast_ack_stage:').length === 0,
          3_000,
        );
        const dedupState = gw2.imStateStore.getPluginEventDedupState('feishu', ['evt_img_staged', 'om_img_staged']);
        assert.equal(dedupState.status, 'committed');
        assert.equal(dedupState.inboxSeq, inboxRow.seq, 'dedup must record real inbox_seq (never NULL)');
      } finally {
        await gw2.close();
      }
    } finally {
      await kc.close();
      await kernel.close();
      kernelDb.close();
    }
  });

  it('replays staged WS Fast-ACK events after >7.6s Kernel UDS outage recovers without losing or duplicating messages', async () => {
    globalThis.WebSocket = MockWsSocket as unknown as typeof WebSocket;
    const dir = mkTmp('leaf-i5308-outage-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    const attDir = path.join(dir, 'attachments');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernelDb1 = openKernelDb(dbPath);
    let kernel1: KernelServer | null = new KernelServer(kernelDb1, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await kernel1.start();
    const kc1 = new KernelClient(socketPath);
    await kc1.connect();
    await kc1.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master' } });
    await kc1.close();

    const makeFetch = (): typeof fetch => async (input) => {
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
        return jsonRes({ code: 0, tenant_access_token: 'tok_i5308_outage', expire: 7200 });
      }
      if (url.includes('/resources/')) {
        return new Response(new Uint8Array(SAMPLE_PNG), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }
      return jsonRes({ code: 0, data: {} });
    };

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
            appId: 'cli_ws_outage',
            appSecret: 'sec_ws_outage',
            inboundMode: 'ws',
            ownerOpenId: 'ou_owner_outage',
            attachmentsDir: attDir,
            ackReactionEmoji: '',
            syncPollMs: 60_000,
            inboundMaxBackoffMs: 200,
            fetchImpl: makeFetch(),
          },
        },
      ],
      outbound: { pollMs: 60_000, log: () => {} },
    });
    await gw.start();

    let kernel2: KernelServer | null = null;
    let kernelDb2: ReturnType<typeof openKernelDb> | null = null;
    try {
      await waitFor(() => MockWsSocket.instances.length === 1 && MockWsSocket.instances[0]!.sent.length >= 1);
      const sock = MockWsSocket.instances[0]!;

      // Take Kernel UDS completely offline before pushing Fast-ACK image event
      await kernel1.close();
      kernel1 = null;
      kernelDb1.close();

      sock.push(
        wsFrame(
          makeFeishuReceiveEvent({
            appId: 'cli_ws_outage',
            eventId: 'evt_outage_img',
            messageId: 'om_outage_img',
            chatId: 'oc_outage_dm',
            chatType: 'p2p',
            senderOpenId: 'ou_owner_outage',
            messageType: 'image',
            content: { image_key: 'img_outage_1' },
          }),
          { seqId: 21n },
        ),
      );
      await waitFor(() => sock.sent.some((f) => f.seqId === 21n));
      assert.deepEqual(JSON.parse(sock.sent.find((f) => f.seqId === 21n)!.payload.toString()), { code: 200 });
      assert.equal(gw.imStateStore.listPluginKvKeysByPrefix('feishu', 'ws_fast_ack_stage:').length, 1);

      // Wait > 7.6s so all inline FAST_ACK_INBOUND_RETRY_BACKOFF_MS retries are exhausted while Kernel is offline
      await waitFor(
        () => gw.imStateStore.getPluginEventDedupState('feishu', ['evt_outage_img', 'om_outage_img']).status === 'none',
        12_000,
        100,
      );
      assert.equal(
        gw.imStateStore.listPluginKvKeysByPrefix('feishu', 'ws_fast_ack_stage:').length,
        1,
        'staged event must remain queued after inline 7.6s retries exhaust',
      );

      // Bring Kernel UDS back online on the same DB & socketPath
      kernelDb2 = openKernelDb(dbPath);
      kernel2 = new KernelServer(kernelDb2, {
        socketPath,
        groupCommitMs: 1,
        walCheckpointIntervalMs: 0,
        idleSweepIntervalMs: 0,
      });
      await kernel2.start();

      // Periodic staged replay must deliver the message once into real Kernel inbox and clear stage queue
      await waitFor(
        () =>
          Number((kernelDb2!.raw.prepare(`SELECT COUNT(*) AS cnt FROM inbox`).get() as { cnt: number }).cnt) === 1,
        10_000,
        50,
      );
      await waitFor(
        () => gw.imStateStore.listPluginKvKeysByPrefix('feishu', 'ws_fast_ack_stage:').length === 0,
        3_000,
      );

      // Simulate WS reconnect + duplicate event push -> must remain strictly 1 inbox row (zero duplicates)
      sock.onclose?.();
      await waitFor(() => MockWsSocket.instances.length >= 2 && MockWsSocket.instances[1]!.sent.length >= 1, 5_000);
      MockWsSocket.instances[1]!.push(
        wsFrame(
          makeFeishuReceiveEvent({
            appId: 'cli_ws_outage',
            eventId: 'evt_outage_img',
            messageId: 'om_outage_img',
            chatId: 'oc_outage_dm',
            chatType: 'p2p',
            senderOpenId: 'ou_owner_outage',
            messageType: 'image',
            content: { image_key: 'img_outage_1' },
          }),
          { seqId: 22n },
        ),
      );
      await waitFor(() => MockWsSocket.instances[1]!.sent.some((f) => f.seqId === 22n));
      assert.equal(
        Number((kernelDb2.raw.prepare(`SELECT COUNT(*) AS cnt FROM inbox`).get() as { cnt: number }).cnt),
        1,
      );
    } finally {
      await gw.close();
      if (kernel1) {
        await kernel1.close();
        kernelDb1.close();
      }
      if (kernel2) await kernel2.close();
      if (kernelDb2) kernelDb2.close();
    }
  });

  it('issue-linked & non-issue recalls route cleanly over real Gateway->Kernel HTTP without 502, and GatewayServer passes store into ImAdapterRegistry', async () => {
    const dir = mkTmp('leaf-i5309-recall-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernelDb = openKernelDb(dbPath);
    const kernel = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await kernel.start();
    const kc = new KernelClient(socketPath);
    await kc.connect();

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
            appId: 'cli_i5309',
            appSecret: 'sec_i5309',
            verificationToken: 'vtok_i5309',
            ownerOpenId: 'ou_owner_i5309',
            defaultTargetActorId: 'worker-default',
            inboundMode: 'webhook',
            ackReactionEmoji: '',
            syncPollMs: 60_000,
            fetchImpl: async (input) => {
              if (String(input).includes('/tenant_access_token/')) {
                return jsonRes({ code: 0, tenant_access_token: 'tok_i5309', expire: 7200 });
              }
              return jsonRes({ code: 0, data: {} });
            },
          },
        },
      ],
      outbound: { pollMs: 60_000, log: () => {} },
    });
    const { url } = await gw.start();

    try {
      await kc.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master' } });
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'worker-1', kind: 'worker', name: 'Worker 1', parentId: 'agent1', status: 'idle' },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'worker-default', kind: 'worker', name: 'Default Worker', parentId: 'agent1', status: 'idle' },
      });
      await kc.request({
        op: 'issue.create',
        issue: { id: 'I1', num: 1, title: 'Deploy Script Audit', assigneeId: 'worker-1', priority: 1 },
      });

      // 1. Send issue-linked message `I1: 请帮我检查部署脚本` via real HTTP POST /api/webhooks/feishu
      const sendRes = await fetch(`${url}/api/webhooks/feishu`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: makeFeishuReceiveEvent({
          token: 'vtok_i5309',
          eventId: 'evt_b_1',
          messageId: 'om_b_1',
          chatId: 'oc_dm_b',
          chatType: 'p2p',
          senderOpenId: 'ou_owner_i5309',
          content: { text: 'I1: 请帮我检查部署脚本' },
        }),
      });
      assert.equal(sendRes.status, 200, await sendRes.text());

      // 2. Recall om_b_1 via real HTTP POST /api/webhooks/feishu -> must return HTTP 200 (NEVER 502)
      const recallRes = await fetch(`${url}/api/webhooks/feishu`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: makeFeishuRecallEvent({
          token: 'vtok_i5309',
          eventId: 'evt_b_recall_1',
          messageId: 'om_b_1',
          chatId: 'oc_dm_b',
        }),
      });
      assert.equal(recallRes.status, 200, `recall webhook must return 200, got: ${await recallRes.clone().text()}`);

      const recallRows = kernelDb.raw
        .prepare(
          `SELECT target_actor_id, kind, ref_id, read_urgency, payload
           FROM inbox
           WHERE dedup_key IN ('im:local:feishu:om_b_1:recalled', 'im:local:feishu:om_b_1:recalled:cc')
           ORDER BY seq ASC`,
        )
        .all() as Array<{
        target_actor_id: string;
        kind: string;
        ref_id: string | null;
        read_urgency: string;
        payload: string;
      }>;
      assert.equal(recallRows.length, 2, 'recall must deliver to worker-1 AND silent CC to Master (agent1)');
      assert.equal(recallRows[0]!.target_actor_id, 'worker-1');
      assert.equal(recallRows[0]!.kind, 'issue_say');
      assert.equal(recallRows[0]!.ref_id, 'I1');
      assert.match(JSON.parse(recallRows[0]!.payload).text, /撤回消息 om_b_1/);
      assert.equal(recallRows[1]!.target_actor_id, 'agent1');
      assert.equal(recallRows[1]!.kind, 'issue_say');
      assert.equal(recallRows[1]!.ref_id, 'I1');
      assert.equal(recallRows[1]!.read_urgency, 'next');
      assert.equal(JSON.parse(recallRows[1]!.payload).cc, true);

      // 3. Non-issue message routed to non-root defaultTargetActorId ('worker-default') preserves target on recall
      const nonIssueSend = await fetch(`${url}/api/webhooks/feishu`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: makeFeishuReceiveEvent({
          token: 'vtok_i5309',
          eventId: 'evt_b_plain',
          messageId: 'om_b_plain',
          chatId: 'oc_dm_b',
          chatType: 'p2p',
          senderOpenId: 'ou_owner_i5309',
          content: { text: '普通非工单消息' },
        }),
      });
      assert.equal(nonIssueSend.status, 200);
      const nonIssueRecall = await fetch(`${url}/api/webhooks/feishu`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: makeFeishuRecallEvent({
          token: 'vtok_i5309',
          eventId: 'evt_b_plain_recall',
          messageId: 'om_b_plain',
          chatId: 'oc_dm_b',
        }),
      });
      assert.equal(nonIssueRecall.status, 200);
      const plainRecallRow = kernelDb.raw
        .prepare(`SELECT target_actor_id, kind, ref_id FROM inbox WHERE dedup_key = 'im:local:feishu:om_b_plain:recalled'`)
        .get() as { target_actor_id: string; kind: string; ref_id: string | null } | undefined;
      assert.ok(plainRecallRow);
      assert.equal(plainRecallRow.target_actor_id, 'worker-default');
      assert.equal(plainRecallRow.kind, 'user_message');
      assert.equal(plainRecallRow.ref_id, null);

      // 4. GatewayServer's ImAdapterRegistry validates issue existence via real store: I99999 must NOT write orphan issue_say
      const missingIssueDelivered = await gw.adapters.dispatchInbound({
        channel: 'feishu',
        externalMessageId: 'om_missing_issue_99999',
        conversationId: 'oc_dm_b',
        senderId: 'ou_owner_i5309',
        text: 'Reply to missing issue',
        receivedAt: Date.now(),
        routeHint: { targetActorId: 'agent1', issueId: 'I99999' },
      });
      const missingRow = kernelDb.raw
        .prepare(`SELECT target_actor_id, kind, ref_id FROM inbox WHERE seq = ?`)
        .get(missingIssueDelivered.inboxSeq) as { target_actor_id: string; kind: string; ref_id: string | null };
      assert.equal(missingRow.target_actor_id, 'agent1');
      assert.equal(missingRow.kind, 'user_message');
      assert.equal(missingRow.ref_id, null);

      // 5. ImAdapterRegistry defensively handles a partial routeHint missing targetActorId without Kernel trim() TypeError
      const partialDelivered = await gw.adapters.dispatchInbound({
        channel: 'feishu',
        externalMessageId: 'om_partial_hint_1',
        conversationId: 'oc_dm_b',
        senderId: 'ou_owner_i5309',
        text: 'Partial route hint resilience',
        receivedAt: Date.now(),
        routeHint: { issueId: 'I1' } as unknown as { targetActorId: string; issueId: string },
      });
      const partialRow = kernelDb.raw
        .prepare(`SELECT target_actor_id, kind, ref_id FROM inbox WHERE seq = ?`)
        .get(partialDelivered.inboxSeq) as { target_actor_id: string; kind: string; ref_id: string | null };
      assert.equal(partialRow.target_actor_id, 'agent1');
      assert.equal(partialRow.kind, 'issue_say');
      assert.equal(partialRow.ref_id, 'I1');
    } finally {
      await gw.close();
      await kc.close();
      await kernel.close();
      kernelDb.close();
    }
  });

  it('deduplicates needs_reply across OutboundDispatcher and FeishuAdapter.pollSyncOnce in unified chat and syncs Console seen state on Feishu reply', async () => {
    const dir = mkTmp('leaf-i5310-sync-seen-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const sentOutbound: Array<{
      messageId: string;
      receiveId: string;
      msgType: string;
      uuid?: string;
      content: string;
    }> = [];

    // Real local loopback HTTP Mock Feishu server
    const mockFeishuServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const url = req.url ?? '';
        res.setHeader('Content-Type', 'application/json');
        if (url.includes('/auth/v3/tenant_access_token/internal')) {
          res.end(JSON.stringify({ code: 0, tenant_access_token: 'tok_i5310', expire: 7200 }));
          return;
        }
        if (url.includes('/im/v1/messages') && req.method === 'POST') {
          const parsed = JSON.parse(raw || '{}') as {
            receive_id: string;
            msg_type: string;
            content: string;
            uuid?: string;
          };
          const messageId = `om_out_${sentOutbound.length + 1}`;
          sentOutbound.push({
            messageId,
            receiveId: parsed.receive_id,
            msgType: parsed.msg_type,
            uuid: parsed.uuid,
            content: parsed.content,
          });
          res.end(JSON.stringify({ code: 0, data: { message_id: messageId } }));
          return;
        }
        res.end(JSON.stringify({ code: 0, data: {} }));
      });
    });
    await new Promise<void>((resolve) => mockFeishuServer.listen(0, '127.0.0.1', resolve));
    const feishuAddr = mockFeishuServer.address();
    assert.ok(feishuAddr && typeof feishuAddr === 'object');
    const mockFeishuBase = `http://127.0.0.1:${feishuAddr.port}/open-apis`;

    const kernelDb = openKernelDb(dbPath);
    const kernel = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await kernel.start();
    const kc = new KernelClient(socketPath);
    await kc.connect();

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
            appId: 'cli_i5310',
            appSecret: 'sec_i5310',
            apiBase: mockFeishuBase,
            verificationToken: 'vtok_i5310',
            ownerOpenId: 'ou_owner_1',
            defaultChatId: 'oc_default_chat',
            inboundMode: 'webhook',
            ackReactionEmoji: '',
            syncPollMs: 60_000,
          },
        },
      ],
      outbound: { pollMs: 60_000, log: () => {} },
    });
    const { url } = await gw.start();
    const feishu = gw.adapters.get('feishu') as FeishuAdapter;
    assert.ok(feishu);

    try {
      await kc.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master' } });
      await kc.request({
        op: 'issue.create',
        issue: { id: 'I1', num: 1, title: '切换新方案确认', assigneeId: 'agent1', priority: 1 },
      });

      // Owner establishes recent DM conversation `oc_latest_dm` (distinct from `defaultChatId: 'oc_default_chat'`)
      const dmSeed = await fetch(`${url}/api/webhooks/feishu`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: makeFeishuReceiveEvent({
          token: 'vtok_i5310',
          eventId: 'evt_c_dm0',
          messageId: 'om_c_dm0',
          chatId: 'oc_latest_dm',
          chatType: 'p2p',
          senderOpenId: 'ou_owner_1',
          content: { text: '你好' },
        }),
      });
      assert.equal(dmSeed.status, 200);
      assert.equal(feishu.getLastConversationId(), 'oc_latest_dm');

      // --- Order A: OutboundDispatcher runs first, then FeishuAdapter.pollSyncOnce ---
      const q1Post = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I1',
          needsReply: true,
          payload: { issueId: 'I1', text: 'Q1: 是否同意切换到新方案？' },
        },
      });
      assert.equal(gw.store.queryUnreadInfoByIssue(['I1']).latestUnreadSeqs.get('I1'), q1Post.inboxSeq);

      assert.equal(await gw.outbound.pollOnce(), 1);
      assert.equal(await feishu.pollSyncOnce(), 0, 'pollSyncOnce must NOT emit a duplicate card after OutboundDispatcher sent Q1');
      assert.equal(sentOutbound.length, 1, 'single needs_reply must send strictly 1 Feishu message');
      assert.equal(sentOutbound[0]!.receiveId, 'oc_latest_dm');
      assert.equal(sentOutbound[0]!.msgType, 'post');

      // Owner quotes om_out_1 in Feishu to answer Q1
      const replyQ1Res = await fetch(`${url}/api/webhooks/feishu`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: makeFeishuReceiveEvent({
          token: 'vtok_i5310',
          eventId: 'evt_c_reply_q1',
          messageId: 'om_c_reply_q1',
          chatId: 'oc_latest_dm',
          chatType: 'p2p',
          senderOpenId: 'ou_owner_1',
          parentId: sentOutbound[0]!.messageId,
          content: { text: '同意，切新方案' },
        }),
      });
      assert.equal(replyQ1Res.status, 200, await replyQ1Res.text());

      assert.equal(
        gw.store.queryUnreadInfoByIssue(['I1']).latestUnreadSeqs.has('I1'),
        false,
        'Console unread seq must clear after Owner replies in Feishu',
      );
      const ownerStateQ1 = kernelDb.raw
        .prepare(`SELECT last_read_seq, last_read_at FROM owner_issue_state WHERE issue_id = 'I1'`)
        .get() as { last_read_seq: number; last_read_at: number };
      assert.equal(ownerStateQ1.last_read_seq, q1Post.inboxSeq);
      assert.ok(ownerStateQ1.last_read_at > 0);
      const q1InboxRow = kernelDb.raw
        .prepare(`SELECT drained_at, console_seen_at FROM inbox WHERE seq = ?`)
        .get(q1Post.inboxSeq) as { drained_at: number | null; console_seen_at: number | null };
      assert.ok(q1InboxRow.drained_at !== null);
      assert.ok(q1InboxRow.console_seen_at !== null && q1InboxRow.console_seen_at > 0);

      // --- Order B: FeishuAdapter.pollSyncOnce runs first, then OutboundDispatcher ---
      const q2Post = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I1',
          needsReply: true,
          payload: { issueId: 'I1', text: 'Q2: 灰度比例是否先按 10% 起步？' },
        },
      });
      const q2ReplyAuthorTime = Date.now() + 50;

      assert.equal(await feishu.pollSyncOnce(), 1);
      assert.equal(await gw.outbound.pollOnce(), 0, 'OutboundDispatcher must drain without sending a second message after pollSyncOnce');
      assert.equal(sentOutbound.length, 2, 'Order B must also emit strictly 1 Feishu message for Q2');
      assert.equal(
        sentOutbound[1]!.receiveId,
        'oc_latest_dm',
        'pollSyncOnce must route to unified lastConversationId (oc_latest_dm) instead of splitting to defaultChatId',
      );
      assert.equal(sentOutbound[1]!.msgType, 'interactive');
      const q2Card = JSON.parse(sentOutbound[1]!.content) as FeishuInteractiveCard;
      assert.match(q2Card.header.title.content, /Q2/);

      const q2DrainedRow = kernelDb.raw
        .prepare(`SELECT drained_at, console_seen_at FROM inbox WHERE seq = ?`)
        .get(q2Post.inboxSeq) as { drained_at: number | null; console_seen_at: number | null };
      assert.ok(q2DrainedRow.drained_at !== null, 'OutboundDispatcher must still drain inbox row confirmed by pollSyncOnce');
      assert.equal(q2DrainedRow.console_seen_at, null, 'Q2 remains unseen in Console until Owner actually replies');

      // Simulate a newer concurrent AI update arriving AFTER Owner authored their Q2 reply
      await new Promise((r) => setTimeout(r, 80));
      const laterNotifyPost = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I1',
          ownerSignal: 'notify',
          payload: { issueId: 'I1', text: '补充监控指标告警（Owner 尚未看到）' },
        },
      });

      // Owner replies to Q2 via explicit `I1:` prefix (without quoting the card), authored at q2ReplyAuthorTime
      const replyQ2Res = await fetch(`${url}/api/webhooks/feishu`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: makeFeishuReceiveEvent({
          token: 'vtok_i5310',
          eventId: 'evt_c_reply_q2',
          messageId: 'om_c_reply_q2',
          chatId: 'oc_latest_dm',
          chatType: 'p2p',
          senderOpenId: 'ou_owner_1',
          createTimeMs: q2ReplyAuthorTime,
          content: { text: 'I1: 可以，按 10% 灰度起步' },
        }),
      });
      assert.equal(replyQ2Res.status, 200, await replyQ2Res.text());

      // Q2 is marked seen and owner_issue_state advances to q2Post.inboxSeq, while laterNotifyPost stays unread!
      const ownerStateQ2 = kernelDb.raw
        .prepare(`SELECT last_read_seq, last_read_at FROM owner_issue_state WHERE issue_id = 'I1'`)
        .get() as { last_read_seq: number; last_read_at: number };
      assert.equal(ownerStateQ2.last_read_seq, q2Post.inboxSeq);
      assert.ok(ownerStateQ2.last_read_at >= ownerStateQ1.last_read_at);

      const q2SeenRow = kernelDb.raw
        .prepare(`SELECT console_seen_at FROM inbox WHERE seq = ?`)
        .get(q2Post.inboxSeq) as { console_seen_at: number | null };
      assert.ok(q2SeenRow.console_seen_at !== null && q2SeenRow.console_seen_at > 0);

      const laterUnreadRow = kernelDb.raw
        .prepare(`SELECT console_seen_at FROM inbox WHERE seq = ?`)
        .get(laterNotifyPost.inboxSeq) as { console_seen_at: number | null };
      assert.equal(laterUnreadRow.console_seen_at, null, 'concurrent newer AI message must stay unread');
      assert.equal(gw.store.queryUnreadInfoByIssue(['I1']).latestUnreadSeqs.get('I1'), laterNotifyPost.inboxSeq);
    } finally {
      await gw.close();
      await kc.close();
      await kernel.close();
      kernelDb.close();
      await new Promise<void>((resolve) => mockFeishuServer.close(() => resolve()));
    }
  });
});
