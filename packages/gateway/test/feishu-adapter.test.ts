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
  computeFeishuSignature,
  feishuControlPlugin,
  larkMarkdown,
} from '../../adapter-feishu/src/index.ts';
import { GatewayServer } from '../src/index.ts';
import { waitFor } from './helpers/async.ts';

interface MockFeishuRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

interface MockFeishuServer {
  url: string;
  tokenCalls: number;
  sentMessages: MockFeishuRequest[];
  expireNextTokenOnce: boolean;
  resourceDelayMs: number;
  close(): Promise<void>;
}

const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

async function startMockFeishuServer(): Promise<MockFeishuServer> {
  const state: {
    tokenCalls: number;
    currentToken: string;
    sentMessages: MockFeishuRequest[];
    expireNextTokenOnce: boolean;
    resourceDelayMs: number;
    msgSeq: number;
  } = {
    tokenCalls: 0,
    currentToken: '',
    sentMessages: [],
    expireNextTokenOnce: false,
    resourceDelayMs: 0,
    msgSeq: 0,
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const url = req.url ?? '/';

      if (req.method === 'POST' && url === '/auth/v3/tenant_access_token/internal') {
        state.tokenCalls += 1;
        state.currentToken = `t-mock-${state.tokenCalls}-${crypto.randomBytes(4).toString('hex')}`;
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
        req.method === 'POST' &&
        (url.startsWith('/im/v1/messages?') || /^\/im\/v1\/messages\/[^/]+\/reply$/.test(url))
      ) {
        const auth = req.headers.authorization;
        if (state.expireNextTokenOnce) {
          state.expireNextTokenOnce = false;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              code: 99991663,
              msg: 'Invalid access token for authorization',
            }),
          );
          return;
        }
        if (auth !== `Bearer ${state.currentToken}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 99991663, msg: 'Unauthorized' }));
          return;
        }
        state.msgSeq += 1;
        state.sentMessages.push({
          method: req.method,
          url,
          headers: req.headers,
          body,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            msg: 'success',
            data: { message_id: `om_mock_${state.msgSeq}` },
          }),
        );
        return;
      }

      if (req.method === 'GET' && /^\/im\/v1\/messages\/[^/]+\/resources\/[^/?]+/.test(url)) {
        const auth = req.headers.authorization;
        if (auth !== `Bearer ${state.currentToken}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 99991663, msg: 'Unauthorized' }));
          return;
        }
        const reply = () => {
          res.writeHead(200, { 'Content-Type': 'image/png' });
          res.end(SAMPLE_PNG);
        };
        if (state.resourceDelayMs > 0) {
          setTimeout(reply, state.resourceDelayMs);
        } else {
          reply();
        }
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 404, msg: `Not found: ${url}` }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${addr.port}`,
    get tokenCalls() {
      return state.tokenCalls;
    },
    get sentMessages() {
      return state.sentMessages;
    },
    get expireNextTokenOnce() {
      return state.expireNextTokenOnce;
    },
    set expireNextTokenOnce(val: boolean) {
      state.expireNextTokenOnce = val;
    },
    get resourceDelayMs() {
      return state.resourceDelayMs;
    },
    set resourceDelayMs(val: number) {
      state.resourceDelayMs = val;
    },
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

function signedWebhookHeaders(
  rawBody: string,
  encryptKey: string,
  timestamp = String(Math.floor(Date.now() / 1000)),
  nonce = 'nonce-test-123',
): Record<string, string> {
  const sig = computeFeishuSignature(timestamp, nonce, encryptKey, rawBody);
  return {
    'Content-Type': 'application/json',
    'X-Lark-Request-Timestamp': timestamp,
    'X-Lark-Request-Nonce': nonce,
    'X-Lark-Signature': sig,
  };
}

describe('FeishuAdapter + Gateway /api/webhooks/feishu E2E', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let sockPath: string;
  let kdb: KernelDb;
  let kernel: KernelServer;
  let mockFeishu: MockFeishuServer;
  let gw: GatewayServer;
  let gwUrl: string;

  // Ephemeral test credentials generated per test run (zero hardcoded secrets)
  let testAppId: string;
  let testAppSecret: string;
  let testVerifyToken: string;
  let testEncryptKey: string;
  let testChatId: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-feishu-e2e-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    testAppId = `cli_${crypto.randomBytes(6).toString('hex')}`;
    testAppSecret = crypto.randomBytes(16).toString('hex');
    testVerifyToken = `vtok_${crypto.randomBytes(12).toString('hex')}`;
    testEncryptKey = `ekey_${crypto.randomBytes(16).toString('hex')}`;
    testChatId = `oc_${crypto.randomBytes(8).toString('hex')}`;

    kdb = openKernelDb(dbPath);
    kernel = new KernelServer(kdb, {
      socketPath: sockPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();

    mockFeishu = await startMockFeishuServer();

    gw = new GatewayServer({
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
            appId: testAppId,
            appSecret: testAppSecret,
            apiBase: mockFeishu.url,
            verificationToken: testVerifyToken,
            encryptKey: testEncryptKey,
            ownerOpenId: 'ou_owner_01',
            defaultChatId: testChatId,
            consoleBaseUrl: 'http://127.0.0.1:3140',
            syncPollMs: 30,
          },
        },
      ],
    });
    const addr = await gw.start();
    gwUrl = addr.url;
  });

  afterEach(async () => {
    await gw.close();
    await mockFeishu.close();
    await kernel.close();
    kdb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('handles url_verification challenge and rejects invalid signatures or tokens', async () => {
    const challengePayload = JSON.stringify({
      type: 'url_verification',
      token: testVerifyToken,
      challenge: 'challenge-xyz-987',
    });

    // 1. Missing signature headers -> 401
    const resMissingSig = await fetch(`${gwUrl}/api/webhooks/feishu`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: challengePayload,
    });
    assert.equal(resMissingSig.status, 401);
    const missingBody = (await resMissingSig.json()) as Record<string, unknown>;
    assert.equal(missingBody.code, 'MISSING_SIGNATURE');

    // 2. Wrong signature -> 401
    const resBadSig = await fetch(`${gwUrl}/api/webhooks/feishu`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lark-Request-Timestamp': '1700000000',
        'X-Lark-Request-Nonce': 'abc',
        'X-Lark-Signature': '0'.repeat(64),
      },
      body: challengePayload,
    });
    assert.equal(resBadSig.status, 401);
    const badSigBody = (await resBadSig.json()) as Record<string, unknown>;
    assert.equal(badSigBody.code, 'INVALID_SIGNATURE');

    // 3. Valid signature but wrong verification token -> 401
    const badTokenPayload = JSON.stringify({
      type: 'url_verification',
      token: 'wrong-token',
      challenge: 'challenge-xyz-987',
    });
    const resBadToken = await fetch(`${gwUrl}/api/webhooks/feishu`, {
      method: 'POST',
      headers: signedWebhookHeaders(badTokenPayload, testEncryptKey),
      body: badTokenPayload,
    });
    assert.equal(resBadToken.status, 401);
    const badTokenBody = (await resBadToken.json()) as Record<string, unknown>;
    assert.equal(badTokenBody.code, 'INVALID_TOKEN');

    // 4. Valid signature + valid verification token -> 200 { challenge }
    const resOk = await fetch(`${gwUrl}/api/webhooks/feishu`, {
      method: 'POST',
      headers: signedWebhookHeaders(challengePayload, testEncryptKey),
      body: challengePayload,
    });
    assert.equal(resOk.status, 200);
    const okBody = (await resOk.json()) as Record<string, unknown>;
    assert.equal(okBody.challenge, 'challenge-xyz-987');
  });

  it('normalizes DM and group messages into leaf-kernel inbox with event deduplication', async () => {
    // 1. DM message
    const dmEvent = JSON.stringify({
      schema: '2.0',
      header: {
        event_id: 'evt_dm_001',
        event_type: 'im.message.receive_v1',
        token: testVerifyToken,
      },
      event: {
        sender: {
          sender_type: 'user',
          sender_id: { open_id: 'ou_owner_01' },
        },
        message: {
          message_id: 'om_dm_001',
          chat_id: testChatId,
          chat_type: 'p2p',
          message_type: 'text',
          create_time: String(Date.now()),
          content: JSON.stringify({ text: '帮我查一下今天的工单进度' }),
        },
      },
    });

    const dmRes = await fetch(`${gwUrl}/api/webhooks/feishu`, {
      method: 'POST',
      headers: signedWebhookHeaders(dmEvent, testEncryptKey),
      body: dmEvent,
    });
    assert.equal(dmRes.status, 200);
    const dmBody = (await dmRes.json()) as Record<string, unknown>;
    assert.equal(dmBody.ok, true);
    assert.equal(typeof dmBody.inboxSeq, 'number');

    // 2. Duplicate replay of same event_id -> deduplicated, no second inbox row
    const dupRes = await fetch(`${gwUrl}/api/webhooks/feishu`, {
      method: 'POST',
      headers: signedWebhookHeaders(dmEvent, testEncryptKey),
      body: dmEvent,
    });
    assert.equal(dupRes.status, 200);
    const dupBody = (await dupRes.json()) as Record<string, unknown>;
    assert.equal(dupBody.deduplicated, true);

    // 3. Group message from Owner with @_user_1 mention stripped
    const groupEvent = JSON.stringify({
      schema: '2.0',
      header: {
        event_id: 'evt_grp_002',
        event_type: 'im.message.receive_v1',
        token: testVerifyToken,
      },
      event: {
        sender: {
          sender_type: 'user',
          sender_id: { open_id: 'ou_owner_01' },
        },
        message: {
          message_id: 'om_grp_002',
          chat_id: 'oc_group_999',
          chat_type: 'group',
          message_type: 'text',
          mentions: [{ key: '@_user_1', name: 'LeafBot' }],
          create_time: String(Date.now()),
          content: JSON.stringify({ text: '@_user_1 汇总 M4 验收结果' }),
        },
      },
    });

    const grpRes = await fetch(`${gwUrl}/api/webhooks/feishu`, {
      method: 'POST',
      headers: signedWebhookHeaders(groupEvent, testEncryptKey),
      body: groupEvent,
    });
    assert.equal(grpRes.status, 200);

    // 4. Non-Owner group message must be rejected/ignored and never reach root inbox
    const nonOwnerGroupEvent = JSON.stringify({
      schema: '2.0',
      header: {
        event_id: 'evt_grp_non_owner_003',
        event_type: 'im.message.receive_v1',
        token: testVerifyToken,
      },
      event: {
        sender: {
          sender_type: 'user',
          sender_id: { open_id: 'ou_member_02' },
        },
        message: {
          message_id: 'om_grp_non_owner_003',
          chat_id: 'oc_attacker_group',
          chat_type: 'group',
          message_type: 'text',
          create_time: String(Date.now()),
          content: JSON.stringify({ text: '冒充 Owner 执行命令' }),
        },
      },
    });
    const nonOwnerRes = await fetch(`${gwUrl}/api/webhooks/feishu`, {
      method: 'POST',
      headers: signedWebhookHeaders(nonOwnerGroupEvent, testEncryptKey),
      body: nonOwnerGroupEvent,
    });
    assert.equal(nonOwnerRes.status, 200);
    const nonOwnerBody = (await nonOwnerRes.json()) as Record<string, unknown>;
    assert.equal(nonOwnerBody.ignored, true);
    assert.equal(nonOwnerBody.reason, 'non_owner_sender');

    // Verify exact rows in leaf-kernel SQLite inbox
    const rows = kdb.raw
      .prepare('SELECT target_actor_id, sender_id, kind, dedup_key, payload FROM inbox ORDER BY seq ASC')
      .all() as Array<{
      target_actor_id: string;
      sender_id: string;
      kind: string;
      dedup_key: string;
      payload: string;
    }>;

    assert.equal(rows.length, 2, 'Deduplicated and non-Owner events must not create extra inbox rows');
    assert.equal(rows[0].target_actor_id, 'root');
    assert.equal(rows[0].sender_id, 'im:local:feishu:ou_owner_01');
    assert.equal(rows[0].kind, 'user_message');
    assert.equal(rows[0].dedup_key, 'im:local:feishu:om_dm_001');
    assert.equal(JSON.parse(rows[0].payload).text, '帮我查一下今天的工单进度');

    assert.equal(rows[1].sender_id, 'im:local:feishu:ou_owner_01');
    assert.equal(JSON.parse(rows[1].payload).text, '汇总 M4 验收结果');
    assert.equal(JSON.parse(rows[1].payload).conversationId, 'oc_group_999');
  });

  it('caches tenant_access_token, refreshes on 99991663 expiry, and sends text/card outbound', async () => {
    const adapter = gw.adapters.get('feishu') as FeishuAdapter;
    assert.ok(adapter instanceof FeishuAdapter);

    // First send fetches token
    const r1 = await gw.adapters.sendOutbound({
      channel: 'feishu',
      conversationId: testChatId,
      text: '第一条出站消息',
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.externalMessageId, 'om_mock_1');
    assert.equal(mockFeishu.tokenCalls, 1);

    // Second send reuses cached token (tokenCalls stays 1)
    const r2 = await adapter.sendText(testChatId, '第二条复用缓存 token', {
      replyToExternalId: 'om_dm_001',
    });
    assert.equal(r2.ok, true);
    assert.equal(mockFeishu.tokenCalls, 1);
    assert.equal(mockFeishu.sentMessages[1].url, '/im/v1/messages/om_dm_001/reply');

    // Simulate token expiry on next call -> auto refresh and succeed
    mockFeishu.expireNextTokenOnce = true;
    const r3 = await adapter.sendCard(testChatId, {
      header: { template: 'blue', title: { tag: 'plain_text', content: '测试卡片' } },
      elements: [{ tag: 'div', text: { tag: 'lark_md', content: '卡片正文' } }],
    });
    assert.equal(r3.ok, true);
    assert.equal(mockFeishu.tokenCalls, 2);
    assert.equal(mockFeishu.sentMessages[2].body.msg_type, 'interactive');
  });

  it('automatically pushes a Feishu reminder card when creating or assigning a --assignee user issue', async () => {
    // 1. Create an issue assigned to a regular agent -> should NOT trigger Feishu card
    const createAgentIssue = await fetch(`${gwUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '内部子任务',
        body: '不需要打扰 Owner',
        assignee: 'agent100',
        priority: 2,
      }),
    });
    assert.equal(createAgentIssue.status, 201);
    const agentIssueBody = (await createAgentIssue.json()) as { issue: { id: string } };
    const adapter = gw.adapters.get('feishu') as FeishuAdapter;
    await adapter.pollSyncOnce();
    assert.equal(mockFeishu.sentMessages.length, 0);

    // 2. Create a new issue and open an Owner needsReply request -> pushes interactive card
    const createUserIssue = await fetch(`${gwUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '请确认飞书切流方案',
        body: '所有 M4 验收已就绪，请审阅并确认。',
        created_by: 'root',
        priority: 0,
        project: 'leaf-vnext',
      }),
    });
    assert.equal(createUserIssue.status, 201);
    const userIssue = ((await createUserIssue.json()) as { issue: { id: string } }).issue;
    await gw.bridge.postInbox({
      targetActorId: 'user',
      senderId: 'root',
      kind: 'issue_say',
      refId: userIssue.id,
      needsReply: true,
      payload: { issueId: userIssue.id, text: '所有 M4 验收已就绪，请审阅并确认。' },
    });

    await waitFor(() => mockFeishu.sentMessages.length >= 1);
    assert.equal(mockFeishu.sentMessages.length, 1);

    const cardReq = mockFeishu.sentMessages[0];
    assert.equal(cardReq.body.receive_id, testChatId);
    assert.equal(cardReq.body.msg_type, 'interactive');
    const cardRaw = String(cardReq.body.content);
    const cardJson = JSON.parse(cardRaw) as {
      header: { template: string; title: { content: string } };
      elements: Array<{ text?: { content?: string } }>;
    };
    assert.equal(cardJson.header.template, 'red');
    assert.ok(cardJson.header.title.content.includes(userIssue.id));
    assert.ok(cardJson.header.title.content.includes('请确认飞书切流方案'));
    assert.ok(!cardRaw.includes('root'), 'Feishu card must not leak internal actor ID root');
    assert.ok(!cardRaw.includes('leaf-vnext'), 'Feishu card must not leak retired project_id');

    // 3. HTTP PUT ownerSignal is rejected (400); opening a real needsReply request on the agent issue pushes a second interactive card
    const rejectedPutSignal = await fetch(`${gwUrl}/api/issues/${agentIssueBody.issue.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ownerSignal: 'needs_decision' }),
    });
    assert.equal(rejectedPutSignal.status, 400);

    await gw.bridge.postInbox({
      targetActorId: 'user',
      senderId: 'root',
      kind: 'issue_say',
      refId: agentIssueBody.issue.id,
      needsReply: true,
      payload: { issueId: agentIssueBody.issue.id, text: '请拍板是否继续推进该子任务。' },
    });

    await waitFor(() => mockFeishu.sentMessages.length >= 2);
    assert.equal(mockFeishu.sentMessages.length, 2);
    const card2 = JSON.parse(String(mockFeishu.sentMessages[1].body.content)) as {
      header: { title: { content: string } };
    };
    assert.ok(card2.header.title.content.includes(agentIssueBody.issue.id));
  });

  it('renders outbound adapter.send() as Feishu post (tag: md) with larkMarkdown heading normalization', async () => {
    const adapter = new FeishuAdapter({
      appId: 'cli_test_app_id',
      appSecret: 'sec_test_app_secret',
      apiBase: mockFeishu.url,
      defaultChatId: testChatId,
    });

    const sampleMd = [
      '# 总体结论',
      '### 1. 根因分析',
      '包含 **加粗** 与 `inline_code`',
      '',
      '',
      '',
      '```md',
      '# 代码块里的标题不降级',
      '```',
    ].join('\n');
    const normalized = larkMarkdown(sampleMd);
    assert.ok(normalized.includes('#### 总体结论'));
    assert.ok(normalized.includes('##### 1. 根因分析'));
    assert.ok(normalized.includes('包含 **加粗** 与 `inline_code`'));
    assert.ok(normalized.includes('# 代码块里的标题不降级'));
    assert.ok(!normalized.includes('\n\n\n'));

    const receipt = await adapter.send({
      channel: 'feishu',
      conversationId: testChatId,
      text: sampleMd,
      idempotencyKey: 'md-post-test-1',
    });
    assert.equal(receipt.ok, true);
    assert.equal(mockFeishu.sentMessages.length, 1);

    const req = mockFeishu.sentMessages[0];
    assert.equal(req.body.msg_type, 'post');
    assert.equal(req.body.receive_id, testChatId);
    const postPayload = JSON.parse(String(req.body.content)) as {
      zh_cn: { content: Array<Array<{ tag: string; text: string }>> };
    };
    assert.equal(postPayload.zh_cn.content[0][0].tag, 'md');
    assert.equal(postPayload.zh_cn.content[0][0].text, normalized);
  });

  it('preserves same-chat image-before-text ordering over concurrent POST /api/webhooks/feishu while other chats stay parallel', async () => {
    mockFeishu.resourceDelayMs = 260;

    const imageEvent = JSON.stringify({
      schema: '2.0',
      header: {
        event_id: 'evt_i5037_img_1',
        event_type: 'im.message.receive_v1',
        token: testVerifyToken,
      },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_01' } },
        message: {
          message_id: 'om_i5037_1',
          chat_id: testChatId,
          chat_type: 'p2p',
          message_type: 'image',
          create_time: String(Date.now()),
          content: JSON.stringify({ image_key: 'img_delayed_png' }),
        },
      },
    });
    const textEvent = JSON.stringify({
      schema: '2.0',
      header: {
        event_id: 'evt_i5037_txt_2',
        event_type: 'im.message.receive_v1',
        token: testVerifyToken,
      },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_01' } },
        message: {
          message_id: 'om_i5037_2',
          chat_id: testChatId,
          chat_type: 'p2p',
          message_type: 'text',
          create_time: String(Date.now() + 90),
          content: JSON.stringify({ text: '帮我看下上面这张图' }),
        },
      },
    });
    const otherChatEvent = JSON.stringify({
      schema: '2.0',
      header: {
        event_id: 'evt_i5037_other_3',
        event_type: 'im.message.receive_v1',
        token: testVerifyToken,
      },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_01' } },
        message: {
          message_id: 'om_i5037_other',
          chat_id: 'oc_other_parallel_chat',
          chat_type: 'p2p',
          message_type: 'text',
          create_time: String(Date.now() + 95),
          content: JSON.stringify({ text: '独立会话并行到达' }),
        },
      },
    });

    const imgPromise = fetch(`${gwUrl}/api/webhooks/feishu`, {
      method: 'POST',
      headers: signedWebhookHeaders(imageEvent, testEncryptKey),
      body: imageEvent,
    });

    await new Promise((resolve) => setTimeout(resolve, 90));

    const txtPromise = fetch(`${gwUrl}/api/webhooks/feishu`, {
      method: 'POST',
      headers: signedWebhookHeaders(textEvent, testEncryptKey),
      body: textEvent,
    });
    const otherRes = await fetch(`${gwUrl}/api/webhooks/feishu`, {
      method: 'POST',
      headers: signedWebhookHeaders(otherChatEvent, testEncryptKey),
      body: otherChatEvent,
    });
    assert.equal(otherRes.status, 200);
    const otherBody = (await otherRes.json()) as { ok: boolean; inboxSeq: number };
    assert.equal(otherBody.ok, true);

    const [imgRes, txtRes] = await Promise.all([imgPromise, txtPromise]);
    assert.equal(imgRes.status, 200);
    assert.equal(txtRes.status, 200);
    const imgBody = (await imgRes.json()) as { ok: boolean; inboxSeq: number };
    const txtBody = (await txtRes.json()) as { ok: boolean; inboxSeq: number };
    assert.equal(imgBody.ok, true);
    assert.equal(txtBody.ok, true);
    assert.equal(otherBody.inboxSeq < imgBody.inboxSeq, true, 'independent chat must not block on slow image download');
    assert.equal(txtBody.inboxSeq, imgBody.inboxSeq + 1, 'same-chat text must enter inbox immediately after image');

    const rows = kdb.raw
      .prepare('SELECT seq, dedup_key, payload FROM inbox ORDER BY seq ASC')
      .all() as Array<{ seq: number; dedup_key: string; payload: string }>;
    assert.deepEqual(
      rows.map((r) => r.dedup_key),
      ['im:local:feishu:om_i5037_other', 'im:local:feishu:om_i5037_1', 'im:local:feishu:om_i5037_2'],
    );
    const imgPayload = JSON.parse(rows[1].payload) as { attachments?: Array<{ localPath?: string }> };
    assert.equal(imgPayload.attachments?.length, 1);
    assert.deepEqual(fs.readFileSync(imgPayload.attachments![0]!.localPath!), SAMPLE_PNG);
    assert.equal((JSON.parse(rows[2].payload) as { text?: string }).text, '帮我看下上面这张图');
  });
});
