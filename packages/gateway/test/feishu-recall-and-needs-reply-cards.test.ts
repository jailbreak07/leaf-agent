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
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { GatewayServer } from '../src/server.ts';

const tmpDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeFeishuReceiveEvent(opts: {
  token: string;
  eventId: string;
  messageId: string;
  chatId: string;
  senderOpenId: string;
  content: Record<string, unknown>;
  parentId?: string;
  rootId?: string;
  createTimeMs?: number;
}): string {
  const ts = String(opts.createTimeMs ?? Date.now());
  return JSON.stringify({
    schema: '2.0',
    header: {
      event_id: opts.eventId,
      event_type: 'im.message.receive_v1',
      create_time: ts,
      token: opts.token,
    },
    event: {
      sender: {
        sender_type: 'user',
        sender_id: { open_id: opts.senderOpenId },
      },
      message: {
        message_id: opts.messageId,
        chat_id: opts.chatId,
        chat_type: 'p2p',
        message_type: 'text',
        create_time: ts,
        content: JSON.stringify(opts.content),
        ...(opts.parentId ? { parent_id: opts.parentId } : {}),
        ...(opts.rootId ? { root_id: opts.rootId } : {}),
      },
    },
  });
}

function makeFeishuRecallEvent(opts: {
  token: string;
  eventId: string;
  messageId: string;
  chatId: string;
  recallTimeMs?: number;
}): string {
  const ts = String(opts.recallTimeMs ?? Date.now());
  return JSON.stringify({
    schema: '2.0',
    header: {
      event_id: opts.eventId,
      event_type: 'im.message.recalled_v1',
      create_time: ts,
      token: opts.token,
    },
    event: {
      message_id: opts.messageId,
      chat_id: opts.chatId,
      recall_time: ts,
    },
  });
}

interface MockOutboundRecord {
  messageId: string;
  receiveId: string;
  msgType: string;
  uuid?: string;
  content: string;
}

async function startMockFeishuServer(opts?: {
  shouldFailPost?: (parsed: { receive_id: string; msg_type: string; content: string }) => { status: number; body: unknown } | null;
}): Promise<{
  baseUrl: string;
  sent: MockOutboundRecord[];
  close: () => Promise<void>;
}> {
  const sent: MockOutboundRecord[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = req.url ?? '';
      res.setHeader('Content-Type', 'application/json');
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        res.end(JSON.stringify({ code: 0, tenant_access_token: 'tok_i5394', expire: 7200 }));
        return;
      }
      if (url.includes('/im/v1/messages') && req.method === 'POST') {
        const parsed = JSON.parse(raw || '{}') as {
          receive_id: string;
          msg_type: string;
          content: string;
          uuid?: string;
        };
        const failure = opts?.shouldFailPost?.(parsed) ?? null;
        if (failure) {
          res.statusCode = failure.status;
          res.end(JSON.stringify(failure.body));
          return;
        }
        const messageId = `om_i5394_out_${sent.length + 1}`;
        sent.push({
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
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/open-apis`,
    sent,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('real KernelServer + GatewayServer + FeishuAdapter E2E regressions', () => {
  afterEach(() => {
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Scenario A: Feishu system_recall_notice must NOT auto-resolve unsent needsReply or advance last_read_seq/console_seen_at', async () => {
    const dir = mkTmp('leaf-i5394-recall-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const mockFeishu = await startMockFeishuServer();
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
            appId: 'cli_i5394_a',
            appSecret: 'sec_i5394_a',
            apiBase: mockFeishu.baseUrl,
            verificationToken: 'vtok_i5394_a',
            ownerOpenId: 'ou_owner_a',
            defaultChatId: 'oc_dm_a',
            inboundMode: 'webhook',
            ackReactionEmoji: '',
            syncPollMs: 60_000,
          },
        },
      ],
      outbound: { pollMs: 60_000, log: () => {} },
    });
    const { url } = await gw.start();

    try {
      await kc.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master' } });
      await kc.request({
        op: 'issue.create',
        issue: { id: 'I1', num: 1, title: 'Recall Guard Issue', assigneeId: 'agent1', priority: 1 },
      });

      // 1. Owner sends an earlier issue-linked message
      const firstMsgRes = await fetch(`${url}/api/webhooks/feishu`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: makeFeishuReceiveEvent({
          token: 'vtok_i5394_a',
          eventId: 'evt_a_1',
          messageId: 'om_old_owner_msg',
          chatId: 'oc_dm_a',
          senderOpenId: 'ou_owner_a',
          content: { text: 'I1: 先前发错的一条留言' },
        }),
      });
      assert.equal(firstMsgRes.status, 200, await firstMsgRes.text());

      // 2. Agent posts a brand-new unsent needsReply question (drained_at IS NULL)
      const newAsk = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I1',
          needsReply: true,
          payload: { issueId: 'I1', text: 'Q1: 是否确认切流？' },
        },
      });

      // 3. Owner recalls the earlier message before Q1 is sent outbound
      const recallRes = await fetch(`${url}/api/webhooks/feishu`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: makeFeishuRecallEvent({
          token: 'vtok_i5394_a',
          eventId: 'evt_a_recall',
          messageId: 'om_old_owner_msg',
          chatId: 'oc_dm_a',
          recallTimeMs: Date.now() + 100,
        }),
      });
      assert.equal(recallRes.status, 200, await recallRes.text());

      // Recall notice MUST be recorded, but Q1 MUST remain open, unseen, and undrained!
      const recallRow = kernelDb.raw
        .prepare(`SELECT kind, ref_id, payload FROM inbox WHERE dedup_key = 'im:local:feishu:om_old_owner_msg:recalled'`)
        .get() as { kind: string; ref_id: string | null; payload: string } | undefined;
      assert.ok(recallRow);
      assert.equal(recallRow.kind, 'issue_say');
      assert.equal(recallRow.ref_id, 'I1');
      assert.equal(JSON.parse(recallRow.payload).messageType, 'system_recall_notice');

      const q1Req = kernelDb.raw
        .prepare(`SELECT resolved_at, resolved_reason FROM owner_requests WHERE inbox_seq = ?`)
        .get(newAsk.inboxSeq) as { resolved_at: number | null; resolved_reason: string | null };
      assert.equal(q1Req.resolved_at, null, 'system_recall_notice must NOT resolve unsent owner_request');
      assert.equal(q1Req.resolved_reason, null);

      const q1InboxBefore = kernelDb.raw
        .prepare(`SELECT drained_at, console_seen_at FROM inbox WHERE seq = ?`)
        .get(newAsk.inboxSeq) as { drained_at: number | null; console_seen_at: number | null };
      assert.equal(q1InboxBefore.drained_at, null);
      assert.equal(q1InboxBefore.console_seen_at, null, 'system_recall_notice must NOT mark unsent Q1 seen');

      const ownerState = kernelDb.raw
        .prepare(`SELECT last_read_seq FROM owner_issue_state WHERE issue_id = 'I1'`)
        .get() as { last_read_seq: number } | undefined;
      assert.ok(
        (ownerState?.last_read_seq ?? 0) < newAsk.inboxSeq,
        `last_read_seq (${ownerState?.last_read_seq ?? 0}) must stay below unsent Q1 seq (${newAsk.inboxSeq})`,
      );

      const issueSig = kernelDb.raw
        .prepare(`SELECT owner_signal FROM issues WHERE id = 'I1'`)
        .get() as { owner_signal: string | null };
      assert.equal(issueSig.owner_signal, 'needs_decision');

      // 4. OutboundDispatcher MUST still send Q1 (never suppressed as owner_request_answered)
      assert.equal(await gw.outbound.pollOnce(), 1);
      assert.equal(mockFeishu.sent.length, 1);
      assert.match(mockFeishu.sent[0]!.content, /是否确认切流/);
    } finally {
      await gw.close();
      await kc.close();
      await kernel.close();
      kernelDb.close();
      await mockFeishu.close();
    }
  });

  it('Scenario B: Quote-reply to sent Q1 (and unquoted I1: reply) must NOT resolve or drain unsent Q2/Q3 or advance last_read_seq past seen boundary', async () => {
    const dir = mkTmp('leaf-i5394-quote-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const mockFeishu = await startMockFeishuServer();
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
            appId: 'cli_i5394_b',
            appSecret: 'sec_i5394_b',
            apiBase: mockFeishu.baseUrl,
            verificationToken: 'vtok_i5394_b',
            ownerOpenId: 'ou_owner_b',
            defaultChatId: 'oc_dm_b',
            inboundMode: 'webhook',
            ackReactionEmoji: '',
            syncPollMs: 60_000,
          },
        },
      ],
      outbound: { pollMs: 60_000, log: () => {} },
    });
    const { url } = await gw.start();

    try {
      await kc.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master' } });
      await kc.request({
        op: 'issue.create',
        issue: { id: 'I1', num: 1, title: 'Quoted Reply Ceiling', assigneeId: 'agent1', priority: 1 },
      });

      // 1. Create and deliver Q1 outbound
      const q1 = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I1',
          needsReply: true,
          payload: { issueId: 'I1', text: 'Q1: 是否同意先发灰度？' },
        },
      });
      assert.equal(await gw.outbound.pollOnce(), 1);
      assert.equal(mockFeishu.sent.length, 1);
      const q1FeishuMsgId = mockFeishu.sent[0]!.messageId;

      // 2. Create Q2 (NOT yet sent outbound: drained_at IS NULL)
      const q2 = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I1',
          needsReply: true,
          payload: { issueId: 'I1', text: 'Q2: 顺便确认回滚窗口长度？' },
        },
      });

      // 3. Owner quote-replies specifically to Q1 with timestamp AFTER Q2 creation
      const replyQ1Res = await fetch(`${url}/api/webhooks/feishu`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: makeFeishuReceiveEvent({
          token: 'vtok_i5394_b',
          eventId: 'evt_b_quote_q1',
          messageId: 'om_owner_quote_q1',
          chatId: 'oc_dm_b',
          senderOpenId: 'ou_owner_b',
          parentId: q1FeishuMsgId,
          createTimeMs: Date.now() + 100,
          content: { text: '同意，先发 10% 灰度' },
        }),
      });
      assert.equal(replyQ1Res.status, 200, await replyQ1Res.text());

      // Q1 MUST be answered, while unsent Q2 MUST stay open, unseen, and undrained!
      const q1Req = kernelDb.raw
        .prepare(`SELECT resolved_at, resolved_reason FROM owner_requests WHERE inbox_seq = ?`)
        .get(q1.inboxSeq) as { resolved_at: number | null; resolved_reason: string | null };
      assert.ok(q1Req.resolved_at !== null);
      assert.equal(q1Req.resolved_reason, 'answered');

      const q2Req = kernelDb.raw
        .prepare(`SELECT resolved_at, resolved_reason FROM owner_requests WHERE inbox_seq = ?`)
        .get(q2.inboxSeq) as { resolved_at: number | null; resolved_reason: string | null };
      assert.equal(q2Req.resolved_at, null, 'quoting Q1 must NOT resolve unsent Q2');
      assert.equal(q2Req.resolved_reason, null);

      const ownerStateAfterQ1 = kernelDb.raw
        .prepare(`SELECT last_read_seq FROM owner_issue_state WHERE issue_id = 'I1'`)
        .get() as { last_read_seq: number };
      assert.equal(ownerStateAfterQ1.last_read_seq, q1.inboxSeq, 'last_read_seq must stop at quoted Q1 seq');

      const q2InboxBefore = kernelDb.raw
        .prepare(`SELECT drained_at, console_seen_at FROM inbox WHERE seq = ?`)
        .get(q2.inboxSeq) as { drained_at: number | null; console_seen_at: number | null };
      assert.equal(q2InboxBefore.drained_at, null);
      assert.equal(q2InboxBefore.console_seen_at, null);
      assert.equal(gw.store.queryUnreadInfoByIssue(['I1']).latestUnreadSeqs.get('I1'), q2.inboxSeq);

      // 4. OutboundDispatcher MUST deliver Q2 (total sent = 2, NOT stuck at 1!)
      assert.equal(await gw.outbound.pollOnce(), 1);
      assert.equal(mockFeishu.sent.length, 2);
      assert.match(mockFeishu.sent[1]!.content, /回滚窗口长度/);

      // 5. Create unsent Q3, then Owner sends an unquoted `I1:` reply (timestamp AFTER Q3 creation)
      //    -> already-delivered Q2 resolves, while unsent Q3 stays open & is delivered outbound!
      const q3 = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I1',
          needsReply: true,
          payload: { issueId: 'I1', text: 'Q3: 是否需要同步发公告？' },
        },
      });
      const unquotedReplyRes = await fetch(`${url}/api/webhooks/feishu`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: makeFeishuReceiveEvent({
          token: 'vtok_i5394_b',
          eventId: 'evt_b_unquoted_q2',
          messageId: 'om_owner_unquoted_q2',
          chatId: 'oc_dm_b',
          senderOpenId: 'ou_owner_b',
          createTimeMs: Date.now() + 200,
          content: { text: 'I1: 回滚窗口设 30 分钟' },
        }),
      });
      assert.equal(unquotedReplyRes.status, 200, await unquotedReplyRes.text());

      const q2ReqAfter = kernelDb.raw
        .prepare(`SELECT resolved_reason FROM owner_requests WHERE inbox_seq = ?`)
        .get(q2.inboxSeq) as { resolved_reason: string | null };
      assert.equal(q2ReqAfter.resolved_reason, 'answered');

      const q3ReqBefore = kernelDb.raw
        .prepare(`SELECT resolved_at, resolved_reason FROM owner_requests WHERE inbox_seq = ?`)
        .get(q3.inboxSeq) as { resolved_at: number | null; resolved_reason: string | null };
      assert.equal(q3ReqBefore.resolved_at, null, 'unquoted IM reply must NOT resolve unsent Q3');

      const ownerStateAfterQ2 = kernelDb.raw
        .prepare(`SELECT last_read_seq FROM owner_issue_state WHERE issue_id = 'I1'`)
        .get() as { last_read_seq: number };
      assert.equal(ownerStateAfterQ2.last_read_seq, q2.inboxSeq);

      assert.equal(await gw.outbound.pollOnce(), 1);
      assert.equal(mockFeishu.sent.length, 3);
      assert.match(mockFeishu.sent[2]!.content, /同步发公告/);

      // 6. Chained quote: Owner quotes their own earlier reply to Q1 with root_id=q1FeishuMsgId while Q3 is open
      //    -> preserves seenSeq = q1.inboxSeq and must NOT resolve open Q3!
      const chainedQuoteRes = await fetch(`${url}/api/webhooks/feishu`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: makeFeishuReceiveEvent({
          token: 'vtok_i5394_b',
          eventId: 'evt_b_chained_q1',
          messageId: 'om_owner_chained_q1',
          chatId: 'oc_dm_b',
          senderOpenId: 'ou_owner_b',
          parentId: 'om_owner_quote_q1',
          rootId: q1FeishuMsgId,
          createTimeMs: Date.now() + 300,
          content: { text: '补充一下，灰度仅限北京机房' },
        }),
      });
      assert.equal(chainedQuoteRes.status, 200, await chainedQuoteRes.text());
      const q3StillOpen = kernelDb.raw
        .prepare(`SELECT resolved_at FROM owner_requests WHERE inbox_seq = ?`)
        .get(q3.inboxSeq) as { resolved_at: number | null };
      assert.equal(q3StillOpen.resolved_at, null, 'chained quote of Q1 thread must NOT resolve newer Q3');
    } finally {
      await gw.close();
      await kc.close();
      await kernel.close();
      kernelDb.close();
      await mockFeishu.close();
    }
  });

  it('Defect 2: interactive needsReply reminder card delivers BOTH card AND file attachments before draining, survives 429 retry + restart without duplicates', async () => {
    const dir = mkTmp('leaf-i5394-att-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    let failFirstFileSend = true;
    let filePostAttempts = 0;
    const mockFeishu = await startMockFeishuServer({
      shouldFailPost: (parsed) => {
        if (parsed.msg_type === 'file') {
          filePostAttempts += 1;
          if (failFirstFileSend) {
            failFirstFileSend = false;
            return { status: 429, body: { code: 99991400, msg: 'rate limited' } };
          }
        }
        return null;
      },
    });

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

    const makeGateway = () =>
      new GatewayServer({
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
              appId: 'cli_i5394_att',
              appSecret: 'sec_i5394_att',
              apiBase: mockFeishu.baseUrl,
              verificationToken: 'vtok_i5394_att',
              ownerOpenId: 'ou_owner_att',
              defaultChatId: 'oc_dm_att',
              inboundMode: 'webhook',
              ackReactionEmoji: '',
              syncPollMs: 60_000,
            },
          },
        ],
        outbound: { pollMs: 60_000, baseBackoffMs: 10, maxBackoffMs: 20, log: () => {} },
      });

    try {
      await kc.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master' } });
      await kc.request({
        op: 'issue.create',
        issue: { id: 'I1', num: 1, title: '方案附件确认', assigneeId: 'agent1', priority: 1 },
      });

      const gw1 = makeGateway();
      await gw1.start();
      let askSeq = 0;
      try {
        const feishu1 = gw1.adapters.get('feishu') as FeishuAdapter;
        assert.ok(feishu1);

        // Post a needsReply message carrying a file attachment ({ kind: 'file', fileKey })
        const ask = await kc.request<{ inboxSeq: number }>({
          op: 'inbox.post',
          message: {
            targetActorId: 'user',
            senderId: 'agent1',
            kind: 'issue_say',
            refId: 'I1',
            needsReply: true,
            payload: {
              issueId: 'I1',
              text: 'Q1: 请查看附件中的变更清单并确认是否放行？',
              attachments: [{ kind: 'file', fileKey: 'file_v2_i5394_checklist' }],
            },
          },
        });
        askSeq = ask.inboxSeq;

        // 1. pollSyncOnce runs FIRST -> sends interactive reminder card ONLY, MUST NOT mark full row confirmed or drained
        assert.equal(await feishu1.pollSyncOnce(), 1);
        assert.equal(mockFeishu.sent.length, 1);
        assert.equal(mockFeishu.sent[0]!.msgType, 'interactive');
        const card = JSON.parse(mockFeishu.sent[0]!.content) as FeishuInteractiveCard;
        assert.match(card.header.title.content, /Q1/);
        assert.equal(feishu1.hasDeliveredInboxSeq(askSeq), false, 'card alone must NOT mark attachment row fully delivered');

        const rowAfterCard = kernelDb.raw
          .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
          .get(askSeq) as { drained_at: number | null };
        assert.equal(rowAfterCard.drained_at, null, 'inbox row must stay undrained until attachment is sent');

        // Repeated pollSyncOnce must NOT duplicate the card
        assert.equal(await feishu1.pollSyncOnce(), 0);
        assert.equal(mockFeishu.sent.length, 1);

        // 2. First OutboundDispatcher poll attempts file send (skipping duplicate text), hits 429 -> stays undrained!
        assert.equal(await gw1.outbound.pollOnce(), 0);
        assert.equal(filePostAttempts, 1, 'OutboundDispatcher must attempt file attachment delivery instead of skipping');
        assert.equal(mockFeishu.sent.length, 1, 'no duplicate markdown/post text may be sent before file retry');
        const rowAfter429 = kernelDb.raw
          .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
          .get(askSeq) as { drained_at: number | null };
        assert.equal(rowAfter429.drained_at, null, 'row must stay undrained after transient 429 on file attachment');
      } finally {
        await gw1.close();
      }

      // 3. Restart GatewayServer on the same state.db & gateway-im-state.db
      const gw2 = makeGateway();
      await gw2.start();
      try {
        const feishu2 = gw2.adapters.get('feishu') as FeishuAdapter;
        assert.ok(feishu2);

        // Ensure outbound delivery completes (either via startup poll or explicit pollOnce)
        const deadline = Date.now() + 4_000;
        while (Date.now() < deadline) {
          const check = kernelDb.raw
            .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
            .get(askSeq) as { drained_at: number | null };
          if (check.drained_at !== null) break;
          await gw2.outbound.pollOnce();
          await new Promise((r) => setTimeout(r, 20));
        }

        // Restarted pollSyncOnce must NOT re-emit a duplicate interactive card
        assert.equal(await feishu2.pollSyncOnce(), 0);
        // Subsequent OutboundDispatcher poll must NOT resend anything
        assert.equal(await gw2.outbound.pollOnce(), 0);

        assert.equal(filePostAttempts, 2);
        assert.equal(mockFeishu.sent.length, 2, 'must deliver strictly 1 interactive card + 1 file attachment');
        assert.equal(mockFeishu.sent[0]!.msgType, 'interactive');
        assert.equal(mockFeishu.sent[1]!.msgType, 'file');
        assert.deepEqual(JSON.parse(mockFeishu.sent[1]!.content), { file_key: 'file_v2_i5394_checklist' });

        const rowAfterFile = kernelDb.raw
          .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
          .get(askSeq) as { drained_at: number | null };
        assert.ok(rowAfterFile.drained_at !== null, 'inbox row must be drained once BOTH card and file succeed');
        assert.equal(feishu2.hasDeliveredInboxSeq(askSeq), true);

        // 4. Verify in-process synchronous flow on a second needsReply row with file attachment (no restart):
        //    pollSyncOnce -> interactive card -> outbound.pollOnce() -> file attachment -> drained
        const ask2 = await kc.request<{ inboxSeq: number }>({
          op: 'inbox.post',
          message: {
            targetActorId: 'user',
            senderId: 'agent1',
            kind: 'issue_say',
            refId: 'I1',
            needsReply: true,
            payload: {
              issueId: 'I1',
              text: 'Q2: 再附一份压测报告，请确认？',
              attachments: [{ kind: 'file', fileKey: 'file_v2_i5394_bench' }],
            },
          },
        });
        assert.equal(await feishu2.pollSyncOnce(), 1);
        assert.equal(mockFeishu.sent.length, 3);
        assert.equal(mockFeishu.sent[2]!.msgType, 'interactive');
        assert.equal(feishu2.hasDeliveredInboxSeq(ask2.inboxSeq), false);
        assert.equal(
          (kernelDb.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(ask2.inboxSeq) as { drained_at: number | null }).drained_at,
          null,
        );

        assert.equal(await gw2.outbound.pollOnce(), 1);
        assert.equal(mockFeishu.sent.length, 4);
        assert.equal(mockFeishu.sent[3]!.msgType, 'file');
        assert.deepEqual(JSON.parse(mockFeishu.sent[3]!.content), { file_key: 'file_v2_i5394_bench' });
        assert.ok(
          (kernelDb.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(ask2.inboxSeq) as { drained_at: number | null }).drained_at !== null,
        );
        assert.equal(feishu2.hasDeliveredInboxSeq(ask2.inboxSeq), true);
      } finally {
        await gw2.close();
      }
    } finally {
      await kc.close();
      await kernel.close();
      kernelDb.close();
      await mockFeishu.close();
    }
  });
});
