import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  GatewayRoStore,
  ImAdapterRegistry,
  ImStateStore,
  UnixKernelBridge,
  type WireIssue,
  type WireSyncAction,
} from '../../gateway/src/index.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { FeishuAdapter } from '../src/adapter.ts';
import { resolveFeishuConfig } from '../src/config.ts';
import {
  extractAllMentionedIssueIds,
  extractExplicitIssueIdFromText,
  resolveFeishuInboundRoute,
  resolveFeishuIssueReplyTargetActor,
} from '../src/issue-routing.ts';
import {
  buildOwnerRequestDedupKey,
  runFeishuSyncPollOnce,
} from '../src/poller.ts';
import type { FeishuInteractiveCard, FeishuSendOptions } from '../src/types.ts';
import {
  createTmpTracker,
  jsonRes,
  makeWebhookEvent as makeBaseWebhookEvent,
  makeWireIssue,
  testAdapterContext,
} from './helpers.ts';

function makeWebhookEvent(opts: Parameters<typeof makeBaseWebhookEvent>[0]): string {
  return makeBaseWebhookEvent({ token: 'vtok_fix', ...opts });
}

const tmp = createTmpTracker();
const mkTmp = tmp.mkTmp;
afterEach(() => tmp.cleanup());

function makeWebhookBody(opts: {
  eventId: string;
  messageId: string;
  chatId?: string;
  text: string;
  parentId?: string;
  rootId?: string;
  createTimeMs?: number;
}): string {
  return makeWebhookEvent({
    token: 'verify-tok-i4365',
    eventId: opts.eventId,
    messageId: opts.messageId,
    chatId: opts.chatId ?? 'oc_chat_1',
    senderOpenId: 'ou_owner_i4365',
    content: { text: opts.text },
    parentId: opts.parentId,
    rootId: opts.rootId,
    createTime: String(opts.createTimeMs ?? Date.now()),
  });
}

describe('Feishu sync poller owner_requests coverage & per-round dedup', () => {
  it('pushes cards for open owner_requests on non-user-assigned issues and deduplicates multi-round Q1->Q2->Q3 follow-ups via real Kernel + GatewayRoStore + ImStateStore', async () => {
    const tmp = mkTmp('i3763-feishu-e2e-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const imDbPath = path.join(tmp, 'im-state.db');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();

    const roStore = new GatewayRoStore({ dbPath, tracesDir });
    const sentCards: Array<{
      receiveId: string;
      uuid: string | undefined;
      card: FeishuInteractiveCard;
    }> = [];

    const mkFetch = (): typeof fetch => async (input, init) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-i3763', expire: 7200 });
      }
      const parsed = JSON.parse(String(init?.body ?? '{}')) as {
        receive_id: string;
        msg_type: string;
        content: string;
        uuid?: string;
      };
      if (parsed.msg_type === 'interactive') {
        sentCards.push({
          receiveId: parsed.receive_id,
          uuid: parsed.uuid,
          card: JSON.parse(parsed.content) as FeishuInteractiveCard,
        });
      }
      return jsonRes({ code: 0, data: { message_id: `om_card_${sentCards.length}` } });
    };

    const imState1 = new ImStateStore(imDbPath);
    const adapter1 = new FeishuAdapter({
      appId: 'cli_i3763',
      appSecret: 'sec_i3763',
      defaultChatId: 'oc_owner_chat',
      consoleBaseUrl: 'https://console.leaf.test',
      syncPollMs: 60_000,
      stateStore: imState1,
      fetchImpl: mkFetch(),
    });
    await adapter1.start(testAdapterContext);
    adapter1.attachSyncWatcher(roStore);

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master' },
      });

      // 1. Create an issue assigned to `agent1` (NOT `user`) -> 0 cards initially
      await kc.request({
        op: 'issue.create',
        issue: {
          id: 'I3725',
          num: 3725,
          title: 'Open Discovery Tradeoffs',
          body: 'Background context',
          assigneeId: 'agent1',
          priority: 1,
        },
      });
      assert.equal(await adapter1.pollSyncOnce(), 0);
      assert.equal(sentCards.length, 0);

      // 2. Agent asks Q1 with `--to user --needs-reply` while `assignee_id` stays `agent1`
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I3725',
          needsReply: true,
          payload: { text: 'Q1: Should we ship wave 1 before frontend?' },
        },
      });
      const pushedQ1 = await adapter1.pollSyncOnce();
      assert.equal(pushedQ1, 1, 'open owner_request Q1 on agent1-assigned issue MUST push 1 Feishu card');
      assert.equal(sentCards.length, 1);
      assert.match(String(sentCards[0]!.card.header?.title?.content ?? ''), /\[待你拍板 Q1\].*I3725/);
      assert.match(JSON.stringify(sentCards[0]!.card.elements), /Should we ship wave 1/);

      // Re-polling without new actions produces 0 duplicates
      assert.equal(await adapter1.pollSyncOnce(), 0);

      // 3. Agent asks Q2 on the SAME issue (while Q1 is still open and assignee is still agent1)
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I3725',
          needsReply: true,
          payload: { text: 'Q2: Keep Feishu as primary mobile decision channel?' },
        },
      });
      const pushedQ2 = await adapter1.pollSyncOnce();
      assert.equal(pushedQ2, 1, 'second open owner_request Q2 on the SAME issue MUST push without being swallowed by bare issueId dedup');
      assert.equal(sentCards.length, 2);
      assert.match(String(sentCards[1]!.card.header?.title?.content ?? ''), /\[待你拍板 Q2\].*I3725/);
      assert.match(JSON.stringify(sentCards[1]!.card.elements), /primary mobile decision channel/);

      // 4. Unrelated update on while Q1 & Q2 are still open MUST NOT re-spam Q1 or Q2
      await kc.request({
        op: 'issue.update',
        issue: { id: 'I3725', body: 'Updated body while waiting for Owner' },
      });
      assert.equal(await adapter1.pollSyncOnce(), 0, 'unrelated issue update must not re-send already-notified Q1/Q2');
      assert.equal(sentCards.length, 2);

      // 5. Same-issue multi-round follow-ups on a newly created issue (Q1 -> Q2 -> Q3):
      //    each open owner_request sends its own card (not swallowed by bare issueId)
      await kc.request({
        op: 'issue.create',
        issue: {
          id: 'I3800',
          num: 3800,
          title: 'Owner Multi-Round Decision Issue',
          body: 'Initial issue body',
          assigneeId: 'agent1',
          priority: 0,
        },
      });
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I3800',
          needsReply: true,
          payload: { text: 'Initial Q1 question for Owner decision' },
        },
      });
      assert.equal(await adapter1.pollSyncOnce(), 1, 'initial Q1 request sends 1 card');
      assert.match(String(sentCards[2]!.card.header?.title?.content ?? ''), /\[待你拍板 Q1\].*I3800/);

      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I3800',
          needsReply: true,
          payload: { text: 'Follow-up round 1 question on user-assigned issue' },
        },
      });
      assert.equal(await adapter1.pollSyncOnce(), 1, 'Q2 follow-up on --needs-decision issue MUST push');
      assert.match(String(sentCards[3]!.card.header?.title?.content ?? ''), /\[待你拍板 Q2\].*I3800/);

      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I3800',
          needsReply: true,
          payload: { text: 'Follow-up round 2 question on user-assigned issue' },
        },
      });
      assert.equal(await adapter1.pollSyncOnce(), 1, 'Q3 follow-up on --needs-decision issue MUST push');
      assert.match(String(sentCards[4]!.card.header?.title?.content ?? ''), /\[待你拍板 Q3\].*I3800/);

      // 6. Owner replies on -> auto-resolves Q1 & Q2; re-polling sends 0 cards.
      //    Then restart a fresh adapter sharing ImStateStore + ask Q3 -> pushes ONLY Q3!
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'issue_say',
          refId: 'I3725',
          payload: { text: 'Approved both Q1 and Q2' },
        },
      });
      assert.equal(await adapter1.pollSyncOnce(), 0);
      await adapter1.stop();
      imState1.close();

      // While adapter is down: Q3 is asked on, and an already-answered issue is touched
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I3725',
          needsReply: true,
          payload: { text: 'Q3: Confirm final release window' },
        },
      });

      const imState2 = new ImStateStore(imDbPath);
      const adapter2 = new FeishuAdapter({
        appId: 'cli_i3763',
        appSecret: 'sec_i3763',
        defaultChatId: 'oc_owner_chat',
        consoleBaseUrl: 'https://console.leaf.test',
        syncPollMs: 60_000,
        stateStore: imState2,
        fetchImpl: mkFetch(),
      });
      await adapter2.start(testAdapterContext);
      adapter2.attachSyncWatcher(roStore);
      try {
        const pushedQ3 = await adapter2.pollSyncOnce();
        assert.equal(pushedQ3, 1, 'restarted adapter must push Q3 and skip already-notified Q1/Q2');
        assert.equal(sentCards.length, 6);
        assert.match(String(sentCards[5]!.card.header?.title?.content ?? ''), /\[待你拍板 Q3\].*I3725/);
      } finally {
        await adapter2.stop();
        imState2.close();
      }
    } finally {
      roStore.close();
      await kc.close();
      await kernel.close();
      db.close();
    }
  });

  it('ignores bare legacy signals without openRequests, skips already-resolved downtime requests, preserves retryable cursor halt, and deduplicates per-request keys', async () => {
    const notified = new Set<string>();
    const sent: Array<{ card: FeishuInteractiveCard; opts?: FeishuSendOptions }> = [];
    let cursor = 0;
    let failOnceOnSeq = 0;

    let currentIssue = makeWireIssue({
      id: 'I4001',
      num: 4001,
      assignee_id: 'agent1',
      status: 'doing',
    });
    let currentActions: WireSyncAction[] = [
      {
        seq: 10,
        ts: 1_700_000_001_000,
        entity_type: 'issue',
        entity_id: 'I4001',
        op: 'event',
        payload: {},
      },
    ];
    let currentOpenRequests: Array<{
      inboxSeq: number;
      issueId: string;
      requestNum: number;
      requestRef: string;
      senderId: string;
      summary: string;
      createdAt: number;
      resolvedAt: null;
      resolvedReason: null;
      resolvedBy: null;
      resolvedSourceSeq: null;
    }> = [];

    const mockStore = {
      getSync: (since: number) => ({
        seq: currentActions.at(-1)?.seq ?? since,
        hasMore: false,
        actions: currentActions.filter((a) => a.seq > since),
      }),
      getIssueById: (id: string) => (id === currentIssue.id ? currentIssue : null),
      listIssueOwnerRequests: (issueId: string) => (issueId === currentIssue.id ? currentOpenRequests : []),
    } as unknown as GatewayRoStore;

    const config = resolveFeishuConfig({
      appId: 'cli_unit',
      appSecret: 'sec_unit',
      defaultChatId: 'oc_unit',
      now: () => 1_700_000_010_000,
    });

    const runOnce = () =>
      runFeishuSyncPollOnce({
        config,
        roStore: mockStore,
        getSyncCursor: () => cursor,
        advanceSyncCursor: (seq) => {
          cursor = seq;
        },
        isIssueNotified: (key) => notified.has(key),
        markIssueNotified: (key) => {
          notified.add(key);
        },
        clearIssueNotified: (key) => {
          notified.delete(key);
        },
        sendCard: async (_receiveId, card, opts) => {
          if (failOnceOnSeq > 0) {
            failOnceOnSeq = 0;
            return {
              ok: false,
              channel: 'feishu',
              deliveredAt: Date.now(),
              error: { code: 'FEISHU_503', message: 'transient 503', retryable: true },
            };
          }
          sent.push({ card, opts });
          return { ok: true, channel: 'feishu', deliveredAt: Date.now(), externalMessageId: `om_${sent.length}` };
        },
        onErrorDetail: () => {},
      });

    // 1. Bare legacy signals (owner_signal='needs_decision', need_approval=true, meta.approval='pending')
    //    WITHOUT openRequests push 0 cards and advance cursor cleanly
    currentIssue = makeWireIssue({
      id: 'I4001',
      num: 4001,
      assignee_id: 'agent1',
      owner_signal: 'needs_decision',
      need_approval: true,
      meta: { approval: 'pending', requiresApproval: true },
    } as unknown as Partial<WireIssue>);
    assert.equal(await runOnce(), 0);
    assert.equal(cursor, 10);

    // 2. Real open owner_request Q1 pushes 1 card and deduplicates on subsequent updates
    currentOpenRequests = [
      {
        inboxSeq: 70,
        issueId: 'I4001',
        requestNum: 1,
        requestRef: 'Q1',
        senderId: 'agent1',
        summary: 'Confirm initial architecture',
        createdAt: 1_700_000_002_000,
        resolvedAt: null,
        resolvedReason: null,
        resolvedBy: null,
        resolvedSourceSeq: null,
      },
    ];
    currentActions = [
      { seq: 11, ts: 1_700_000_002_000, entity_type: 'inbox', entity_id: '70', op: 'upsert', payload: { seq: 70, targetActorId: 'user', refId: 'I4001', needsReply: true, requestRef: 'Q1' } },
    ];
    assert.equal(await runOnce(), 1);
    assert.equal(
      notified.has(buildOwnerRequestDedupKey('I4001', { inboxSeq: 70, requestRef: 'Q1', requestNum: 1 })),
      true,
    );

    currentActions = [
      { seq: 12, ts: 1_700_000_005_000, entity_type: 'issue', entity_id: 'I4001', op: 'update', payload: {} },
    ];
    assert.equal(await runOnce(), 0);

    // 3. Downtime inbox action for a request that was ALREADY resolved before poll -> 0 cards pushed
    currentOpenRequests = [];
    currentActions = [
      {
        seq: 13,
        ts: 1_700_000_006_000,
        entity_type: 'inbox',
        entity_id: '77',
        op: 'upsert',
        payload: { seq: 77, targetActorId: 'user', refId: 'I4001', needsReply: true, requestRef: 'Q1' },
      },
    ];
    assert.equal(await runOnce(), 0);
    assert.equal(cursor, 13);

    // 4. Retryable failure on open owner_request Q2 preserves cursor and retries cleanly on next poll
    currentOpenRequests = [
      {
        inboxSeq: 88,
        issueId: 'I4001',
        requestNum: 2,
        requestRef: 'Q2',
        senderId: 'agent1',
        summary: 'Confirm rollback threshold',
        createdAt: 1_700_000_009_000,
        resolvedAt: null,
        resolvedReason: null,
        resolvedBy: null,
        resolvedSourceSeq: null,
      },
    ];
    currentActions = [
      {
        seq: 14,
        ts: 1_700_000_009_000,
        entity_type: 'inbox',
        entity_id: '88',
        op: 'upsert',
        payload: { seq: 88, targetActorId: 'user', refId: 'I4001', needsReply: true, requestRef: 'Q2' },
      },
    ];
    failOnceOnSeq = 14;
    assert.equal(await runOnce(), 0, 'retryable 503 halts delivery');
    assert.equal(cursor, 13, 'cursor must NOT advance on retryable failure');

    assert.equal(await runOnce(), 1, 'next poll retries and delivers Q2');
    assert.equal(cursor, 14);
    assert.equal(
      notified.has(buildOwnerRequestDedupKey('I4001', { inboxSeq: 88, requestRef: 'Q2', requestNum: 2 })),
      true,
    );
    assert.equal(sent.at(-1)?.opts?.idempotencyKey, 'issue-remind:I4001:req:88');
  });
});


describe('Feishu inbound issue_say reply loop & owner_requests resolution', () => {
  it('enforces safe explicit text issue-prefix boundaries without misrouting ordinary main chat', () => {
    // Explicit single-issue addressing -> matched
    assert.equal(extractExplicitIssueIdFromText('I4365: 同意，按方案A执行'), 'I4365');
    assert.equal(extractExplicitIssueIdFromText('i4365：通过'), 'I4365');
    assert.equal(extractExplicitIssueIdFromText('  回复 I4365: 可以上线'), 'I4365');
    assert.equal(extractExplicitIssueIdFromText('回复I4365：收到，直接合并'), 'I4365');
    assert.equal(extractExplicitIssueIdFromText('reply I4365: ship it'), 'I4365');
    assert.equal(extractExplicitIssueIdFromText('I4365: 同意，I4365 按方案A'), 'I4365');
    assert.equal(extractExplicitIssueIdFromText('I4365: 同意，API200 和 i18n 正常'), 'I4365');

    // Mention extraction ignores alphanumeric identifiers while catching CJK-adjacent issue IDs
    assert.deepEqual(extractAllMentionedIssueIds('顺便把I4366和I4367合了，API200/i18n/I4365_foo忽略'), [
      'I4366',
      'I4367',
    ]);

    // Ordinary main chat & multi-issue messages -> MUST NOT route into a single issue
    assert.equal(extractExplicitIssueIdFromText('帮我看一下今天整体进度'), null);
    assert.equal(extractExplicitIssueIdFromText('顺便看一下 I4365 的进展怎么样了'), null);
    assert.equal(extractExplicitIssueIdFromText('I4365 进度怎么样了'), null);
    assert.equal(extractExplicitIssueIdFromText('I4365 的 PR 合并了吗'), null);
    assert.equal(extractExplicitIssueIdFromText('I4365'), null);
    assert.equal(extractExplicitIssueIdFromText('I4365:   '), null);
    assert.equal(extractExplicitIssueIdFromText('I4365 和 I4366: 都先暂停'), null);
    assert.equal(extractExplicitIssueIdFromText('看一下 I4365: 这里报错了'), null);
    assert.equal(extractExplicitIssueIdFromText('I4365: 同意\nI4366: 拒绝'), null);
    assert.equal(extractExplicitIssueIdFromText('I4365: 同意，I4366: 拒绝'), null);
    assert.equal(extractExplicitIssueIdFromText('I4365: 同时处理 I4366'), null);
    assert.equal(extractExplicitIssueIdFromText('I4365：同意，把I4366也关了'), null);
  });

  it('closes the Feishu card -> quote reply (webhook & poll across restart) -> issue_say -> owner_requests resolved loop, preserves main chat, and degrades safely on missing issues', async () => {
    const tmp = mkTmp('i4365-feishu-e2e-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const imDbPath = path.join(tmp, 'im-state.db');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const bridge = new UnixKernelBridge(sockPath);
    const roStore = new GatewayRoStore({ dbPath, tracesDir });

    const sentMsgIds: string[] = [];
    const sentCardPayloads: Array<Record<string, unknown>> = [];
    let pollItems: Array<Record<string, unknown>> = [];
    const warnLogs: Array<{ event: string; data?: Record<string, unknown> }> = [];

    const mkFetch = (): typeof fetch => async (input, init) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-i4365', expire: 7200 });
      }
      if (url.includes('/reactions')) {
        return jsonRes({ code: 0, data: { reaction_id: 'rx_1' } });
      }
      if (url.includes('/im/v1/chats/')) {
        return jsonRes({ code: 0, data: { chat_mode: 'p2p' } });
      }
      if (url.includes('/im/v1/messages') && (!init?.method || init.method === 'GET')) {
        return jsonRes({ code: 0, data: { items: pollItems, has_more: false } });
      }
      if (url.includes('/im/v1/messages') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as {
          msg_type?: string;
          content?: string;
        };
        const msgId = `om_bot_${sentMsgIds.length + 1}`;
        sentMsgIds.push(msgId);
        if (body.msg_type === 'interactive' && body.content) {
          sentCardPayloads.push(JSON.parse(body.content) as Record<string, unknown>);
        }
        return jsonRes({ code: 0, data: { message_id: msgId } });
      }
      return jsonRes({ code: 0, data: {} });
    };

    const registry = new ImAdapterRegistry({
      sink: (post) => bridge.postInbox(post),
      store: roStore,
    });
    const adapterCtx = {
      onInbound: (msg: Parameters<ImAdapterRegistry['dispatchInbound']>[0]) =>
        registry.dispatchInbound(msg),
      resolveRoute: async (msg: Parameters<ImAdapterRegistry['dispatchInbound']>[0]) => ({
        targetActorId: msg.routeHint?.targetActorId ?? 'root',
        issueId: msg.routeHint?.issueId ?? null,
        readUrgency: msg.routeHint?.readUrgency ?? 'now',
      }),
    };

    const imState1 = new ImStateStore(imDbPath);
    const adapter1 = new FeishuAdapter({
      appId: 'cli_i4365',
      appSecret: 'sec_i4365',
      verificationToken: 'verify-tok-i4365',
      ownerOpenId: 'ou_owner_i4365',
      defaultChatId: 'oc_owner_p2p',
      consoleBaseUrl: 'https://console.leaf.test',
      inboundMode: 'both',
      inboundPollMs: 60_000,
      syncPollMs: 60_000,
      ackReactionEmoji: '',
      stateStore: imState1,
      fetchImpl: mkFetch(),
      log: (level, event, data) => {
        if (level === 'warn') warnLogs.push({ event, data });
      },
    });
    await adapter1.start(adapterCtx);
    adapter1.attachSyncWatcher(roStore);

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master' },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'worker-live', kind: 'worker', name: 'Live Worker', parentId: 'agent1', status: 'idle' },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'worker-dead', kind: 'worker', name: 'Dead Worker', parentId: 'agent1', status: 'killed' },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'worker-exited', kind: 'worker', name: 'Exited Worker', parentId: 'agent1', status: 'exited' },
      });

      // 1. Create issue assigned to worker-live + open Q1 owner_request
      await kc.request({
        op: 'issue.create',
        issue: {
          id: 'I4365',
          num: 4365,
          title: 'Feishu reply loop',
          body: 'Fix unidirectional card gap',
          assigneeId: 'worker-live',
          priority: 1,
        },
      });
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I4365',
          needsReply: true,
          payload: { text: 'Q1: 是否允许引用卡片回复直接消解待回复？' },
        },
      });

      const pushed1 = await adapter1.pollSyncOnce();
      assert.equal(pushed1, 1);
      const q1CardMsgId = sentMsgIds[0]!;
      assert.equal(q1CardMsgId, 'om_bot_1');
      assert.equal(imState1.getMessageIssue('feishu', q1CardMsgId), 'I4365');
      assert.match(JSON.stringify(sentCardPayloads[0]), /直接引用本卡片回复/);
      assert.equal(roStore.listIssueOwnerRequests('I4365', { openOnly: true }).length, 1);

      // 2. Owner quotes Q1 card via WEBHOOK (even with +5s Feishu clock skew) -> issue_say + resolves Q1!
      const webhookRes = await adapter1.handleWebhook(
        {},
        makeWebhookBody({
          eventId: 'ev_quote_q1',
          messageId: 'om_owner_reply_q1',
          parentId: q1CardMsgId,
          text: '同意，按方案A直接推进',
          createTimeMs: Date.now() + 5_000,
        }),
      );
      assert.equal(webhookRes.ok, true);
      assert.equal(webhookRes.inbound?.routeHint?.issueId, 'I4365');
      assert.equal(webhookRes.inbound?.routeHint?.targetActorId, 'worker-live');
      assert.equal(webhookRes.inbound?.routeHint?.ccTargetActorId, 'root');
      assert.equal(webhookRes.inbound?.routeHint?.fallbackTargetActorId, 'root');

      const q1InboxSeq = Number(webhookRes.body.inboxSeq);
      assert.ok(q1InboxSeq > 0);
      const q1Row = db.raw
        .prepare(`SELECT target_actor_id, sender_id, kind, ref_id, payload FROM inbox WHERE seq = ?`)
        .get(q1InboxSeq) as {
        target_actor_id: string;
        sender_id: string;
        kind: string;
        ref_id: string | null;
        payload: string;
      };
      assert.equal(q1Row.kind, 'issue_say');
      assert.equal(q1Row.ref_id, 'I4365');
      assert.equal(q1Row.target_actor_id, 'worker-live');
      assert.equal(q1Row.sender_id, 'im:feishu:ou_owner_i4365');
      assert.equal(JSON.parse(q1Row.payload).issueId, 'I4365');

      // Master (agent1) MUST receive a silent CC copy (single sync point) without duplicating timeline
      const q1CcRow = db.raw
        .prepare(`SELECT target_actor_id, sender_id, kind, ref_id, read_urgency, payload FROM inbox WHERE dedup_key = ?`)
        .get('im:feishu:om_owner_reply_q1:cc') as
        | {
            target_actor_id: string;
            sender_id: string;
            kind: string;
            ref_id: string | null;
            read_urgency: string;
            payload: string;
          }
        | undefined;
      assert.ok(q1CcRow, 'Master (agent1) must receive silent CC copy when primary target is a worker');
      assert.equal(q1CcRow.target_actor_id, 'agent1');
      assert.equal(q1CcRow.kind, 'issue_say');
      assert.equal(q1CcRow.ref_id, 'I4365');
      assert.equal(q1CcRow.read_urgency, 'next');
      const q1CcPayload = JSON.parse(q1CcRow.payload) as Record<string, unknown>;
      assert.equal(q1CcPayload.cc, true);
      assert.equal(q1CcPayload.routedTo, 'worker-live');

      // Kernel atomically resolved Q1 and cleared owner_signal
      assert.equal(
        roStore.listIssueOwnerRequests('I4365', { openOnly: true }).length,
        0,
        'Quoting Feishu Q1 card must atomically resolve open owner_requests',
      );
      const i4365AfterQ1 = roStore.getIssueById('I4365');
      assert.equal(i4365AfterQ1?.owner_signal, 'quiet');
      const detailAfterQ1 = roStore.getIssueDetail('I4365');
      assert.ok(
        detailAfterQ1?.replies.some((r) => String(r.text).includes('同意，按方案A直接推进')),
        'Owner Feishu reply must appear in Console issue detail replies',
      );

      // 3. Ordinary main-chat message (no quote, mentions in prose) MUST stay user_message
      const mainChatRes = await adapter1.handleWebhook(
        {},
        makeWebhookBody({
          eventId: 'ev_main_chat',
          messageId: 'om_owner_main_1',
          text: '顺便帮我看下 I4365 和其他工单的整体节奏',
        }),
      );
      assert.equal(mainChatRes.ok, true);
      assert.equal(mainChatRes.inbound?.routeHint?.issueId, undefined);
      const mainRow = db.raw
        .prepare(`SELECT kind, ref_id, target_actor_id FROM inbox WHERE seq = ?`)
        .get(Number(mainChatRes.body.inboxSeq)) as {
        kind: string;
        ref_id: string | null;
        target_actor_id: string;
      };
      assert.equal(mainRow.kind, 'user_message');
      assert.equal(mainRow.ref_id, null);
      assert.equal(mainRow.target_actor_id, 'agent1');

      // 4. Ask Q2 on, push card, then RESTART adapter with fresh instance sharing ImStateStore
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I4365',
          needsReply: true,
          payload: { text: 'Q2: 是否同时开放显式前缀 Ixxxx: 回复？' },
        },
      });
      assert.equal(await adapter1.pollSyncOnce(), 1);
      const q2CardMsgId = sentMsgIds[1]!;
      assert.equal(q2CardMsgId, 'om_bot_2');
      assert.equal(roStore.listIssueOwnerRequests('I4365', { openOnly: true }).length, 1);

      // Also send an outbound issue_say prose message with refId: ''
      const outReceipt = await adapter1.send({
        channel: 'feishu',
        conversationId: 'oc_owner_p2p',
        text: '补充说明：这是工单 I4365 的进展同步',
        refId: 'I4365',
        idempotencyKey: 'out-i4365-1',
      });
      assert.equal(outReceipt.ok, true);
      const outboundIssueMsgId = outReceipt.externalMessageId!;
      assert.equal(imState1.getMessageIssue('feishu', outboundIssueMsgId), 'I4365');

      await adapter1.stop();
      imState1.close();

      // Restart with fresh ImStateStore + FeishuAdapter
      const imState2 = new ImStateStore(imDbPath);
      const adapter2 = new FeishuAdapter({
        appId: 'cli_i4365',
        appSecret: 'sec_i4365',
        verificationToken: 'verify-tok-i4365',
        ownerOpenId: 'ou_owner_i4365',
        defaultChatId: 'oc_owner_p2p',
        inboundMode: 'both',
        inboundInitialStartTimeSec: Math.floor(Date.now() / 1000) - 60,
        inboundPollMs: 60_000,
        syncPollMs: 60_000,
        ackReactionEmoji: '',
        stateStore: imState2,
        fetchImpl: mkFetch(),
        log: (level, event, data) => {
          if (level === 'warn') warnLogs.push({ event, data });
        },
      });
      await adapter2.start(adapterCtx);
      adapter2.attachSyncWatcher(roStore);

      try {
        // 5. Owner quotes Q2 card via INBOUND POLL after restart -> resolves from SQLite -> issue_say + resolves Q2!
        const nowMs = Date.now();
        pollItems = [
          {
            message_id: 'om_owner_poll_q2',
            chat_id: 'oc_owner_p2p',
            chat_type: 'p2p',
            msg_type: 'text',
            create_time: String(nowMs),
            parent_id: q2CardMsgId,
            root_id: q2CardMsgId,
            sender: { sender_type: 'user', id: 'ou_owner_i4365' },
            body: { content: JSON.stringify({ text: '可以，但必须有冒号边界防误路由' }) },
          },
          // Chained quote: quoting Owner's own previous reply (recorded during same poll)
          {
            message_id: 'om_owner_poll_q2_followup',
            chat_id: 'oc_owner_p2p',
            chat_type: 'p2p',
            msg_type: 'text',
            create_time: String(nowMs + 10),
            parent_id: 'om_owner_poll_q2',
            sender: { sender_type: 'user', id: 'ou_owner_i4365' },
            body: { content: JSON.stringify({ text: '顺便把单元测试补全' }) },
          },
          // Quoting outbound issue_say prose message also routes to
          {
            message_id: 'om_owner_poll_prose_quote',
            chat_id: 'oc_owner_p2p',
            chat_type: 'p2p',
            msg_type: 'text',
            create_time: String(nowMs + 20),
            parent_id: outboundIssueMsgId,
            sender: { sender_type: 'user', id: 'ou_owner_i4365' },
            body: { content: JSON.stringify({ text: '收到这个进展同步了' }) },
          },
        ];

        const polled = await adapter2.pollInboundOnce();
        assert.equal(polled, 3);
        assert.equal(
          roStore.listIssueOwnerRequests('I4365', { openOnly: true }).length,
          0,
          'Poll quote reply across restart must resolve open Q2 owner_request',
        );

        const pollRows = db.raw
          .prepare(
            `SELECT dedup_key, kind, ref_id, target_actor_id FROM inbox
             WHERE dedup_key IN ('im:feishu:om_owner_poll_q2', 'im:feishu:om_owner_poll_q2_followup', 'im:feishu:om_owner_poll_prose_quote')
             ORDER BY seq ASC`,
          )
          .all() as Array<{
          dedup_key: string;
          kind: string;
          ref_id: string | null;
          target_actor_id: string;
        }>;
        assert.equal(pollRows.length, 3);
        for (const r of pollRows) {
          assert.equal(r.kind, 'issue_say');
          assert.equal(r.ref_id, 'I4365');
          assert.equal(r.target_actor_id, 'worker-live');
        }

        // 6. Explicit text prefix (`...`) on a fresh Q3 resolves Q3 into issue_say
        await kc.request({
          op: 'inbox.post',
          message: {
            targetActorId: 'user',
            senderId: 'agent1',
            kind: 'issue_say',
            refId: 'I4365',
            needsReply: true,
            payload: { text: 'Q3: 确认可以发版吗？' },
          },
        });
        assert.equal(roStore.listIssueOwnerRequests('I4365', { openOnly: true }).length, 1);

        const explicitPrefixRes = await adapter2.handleWebhook(
          {},
          makeWebhookBody({
            eventId: 'ev_explicit_prefix',
            messageId: 'om_owner_explicit_q3',
            text: 'I4365: 确认，直接发版',
          }),
        );
        assert.equal(explicitPrefixRes.ok, true);
        assert.equal(explicitPrefixRes.inbound?.routeHint?.issueId, 'I4365');
        assert.equal(roStore.listIssueOwnerRequests('I4365', { openOnly: true }).length, 0);

        // 7. Non-existent issue safe degradation:
        // (a) Quoted card mapped to deleted/missing issue -> degrades to user_message (ref_id = NULL)
        adapter2.recordMessageIssue('om_stale_card_9999', 'I9999');
        const staleQuoteRes = await adapter2.handleWebhook(
          {},
          makeWebhookBody({
            eventId: 'ev_stale_quote',
            messageId: 'om_owner_stale_quote',
            parentId: 'om_stale_card_9999',
            text: '这个旧工单怎么回事',
          }),
        );
        assert.equal(staleQuoteRes.ok, true);
        assert.equal(staleQuoteRes.inbound?.routeHint?.issueId, undefined);
        const staleQuoteRow = db.raw
          .prepare(`SELECT kind, ref_id, target_actor_id FROM inbox WHERE seq = ?`)
          .get(Number(staleQuoteRes.body.inboxSeq)) as {
          kind: string;
          ref_id: string | null;
          target_actor_id: string;
        };
        assert.equal(staleQuoteRow.kind, 'user_message');
        assert.equal(staleQuoteRow.ref_id, null);
        assert.equal(staleQuoteRow.target_actor_id, 'agent1');
        assert.ok(
          warnLogs.some((w) => w.event === 'feishu.inbound.stale_issue_ref' && w.data?.issueId === 'I9999'),
          'stale issue reference should log structured warning on safe degradation',
        );

        // (b) Explicit text prefix for non-existent issue -> degrades to user_message (ref_id = NULL)
        const missingPrefixRes = await adapter2.handleWebhook(
          {},
          makeWebhookBody({
            eventId: 'ev_missing_prefix',
            messageId: 'om_owner_missing_prefix',
            text: 'I8888: 同意执行',
          }),
        );
        assert.equal(missingPrefixRes.ok, true);
        assert.equal(missingPrefixRes.inbound?.routeHint?.issueId, undefined);
        const missingPrefixRow = db.raw
          .prepare(`SELECT kind, ref_id FROM inbox WHERE seq = ?`)
          .get(Number(missingPrefixRes.body.inboxSeq)) as {
          kind: string;
          ref_id: string | null;
        };
        assert.equal(missingPrefixRow.kind, 'user_message');
        assert.equal(missingPrefixRow.ref_id, null);

        // 8. Issue assigned to an `exited` (real Kernel terminal status) or `stopped` worker
        //    safely falls back to root (agent1) and atomically resolves open owner_requests
        await kc.request({
          op: 'issue.create',
          issue: {
            id: 'I4370',
            num: 4370,
            title: 'Issue with exited worker assignee',
            body: 'Worker already exited',
            assigneeId: 'worker-exited',
            priority: 2,
          },
        });
        await kc.request({
          op: 'inbox.post',
          message: {
            targetActorId: 'user',
            senderId: 'agent1',
            kind: 'issue_say',
            refId: 'I4370',
            needsReply: true,
            payload: { text: 'Q1 on exited-worker issue: 确认继续由主控接手？' },
          },
        });
        assert.equal(roStore.listIssueOwnerRequests('I4370', { openOnly: true }).length, 1);
        adapter2.recordMessageIssue('om_card_exited_worker', 'I4370');
        const exitedWorkerRes = await adapter2.handleWebhook(
          {},
          makeWebhookBody({
            eventId: 'ev_exited_worker',
            messageId: 'om_owner_exited_worker',
            parentId: 'om_card_exited_worker',
            text: '继续跟进这个工单',
          }),
        );
        assert.equal(exitedWorkerRes.ok, true);
        assert.equal(exitedWorkerRes.inbound?.routeHint?.issueId, 'I4370');
        assert.equal(exitedWorkerRes.inbound?.routeHint?.targetActorId, 'root');
        const exitedWorkerRow = db.raw
          .prepare(`SELECT kind, ref_id, target_actor_id FROM inbox WHERE seq = ?`)
          .get(Number(exitedWorkerRes.body.inboxSeq)) as {
          kind: string;
          ref_id: string | null;
          target_actor_id: string;
        };
        assert.equal(exitedWorkerRow.kind, 'issue_say');
        assert.equal(exitedWorkerRow.ref_id, 'I4370');
        assert.equal(exitedWorkerRow.target_actor_id, 'agent1');
        assert.equal(
          roStore.listIssueOwnerRequests('I4370', { openOnly: true }).length,
          0,
          'Replying to exited-worker issue must fall back to root and resolve owner_requests',
        );

        // 9. Multi-issue & quote-conflict guards MUST fall back to main chat and NEVER clear open owner_requests
        await kc.request({
          op: 'issue.create',
          issue: {
            id: 'I4366',
            num: 4366,
            title: 'Second issue for multi-issue boundary',
            body: 'Has open request',
            assigneeId: 'agent1',
            priority: 1,
          },
        });
        await kc.request({
          op: 'inbox.post',
          message: {
            targetActorId: 'user',
            senderId: 'agent1',
            kind: 'issue_say',
            refId: 'I4365',
            needsReply: true,
            payload: { text: 'Q4 on I4365: 确认方案？' },
          },
        });
        await kc.request({
          op: 'inbox.post',
          message: {
            targetActorId: 'user',
            senderId: 'agent1',
            kind: 'issue_say',
            refId: 'I4366',
            needsReply: true,
            payload: { text: 'Q1 on I4366: 确认方案？' },
          },
        });
        assert.equal(roStore.listIssueOwnerRequests('I4365', { openOnly: true }).length, 1);
        assert.equal(roStore.listIssueOwnerRequests('I4366', { openOnly: true }).length, 1);

        // (a) Same-line multi-issue explicit prefix: "同意，拒绝"
        const sameLineMultiRes = await adapter2.handleWebhook(
          {},
          makeWebhookBody({
            eventId: 'ev_same_line_multi',
            messageId: 'om_same_line_multi',
            text: 'I4365: 同意，I4366: 拒绝',
          }),
        );
        assert.equal(sameLineMultiRes.ok, true);
        assert.equal(sameLineMultiRes.inbound?.routeHint?.issueId, undefined);
        const sameLineRow = db.raw
          .prepare(`SELECT kind, ref_id FROM inbox WHERE seq = ?`)
          .get(Number(sameLineMultiRes.body.inboxSeq)) as { kind: string; ref_id: string | null };
        assert.equal(sameLineRow.kind, 'user_message');
        assert.equal(sameLineRow.ref_id, null);

        // (b) Explicit prefix referencing another issue: "同时处理 "
        const crossRefTextRes = await adapter2.handleWebhook(
          {},
          makeWebhookBody({
            eventId: 'ev_cross_ref_text',
            messageId: 'om_cross_ref_text',
            text: 'I4365: 同时处理 I4366',
          }),
        );
        assert.equal(crossRefTextRes.ok, true);
        assert.equal(crossRefTextRes.inbound?.routeHint?.issueId, undefined);
        const crossRefRow = db.raw
          .prepare(`SELECT kind, ref_id FROM inbox WHERE seq = ?`)
          .get(Number(crossRefTextRes.body.inboxSeq)) as { kind: string; ref_id: string | null };
        assert.equal(crossRefRow.kind, 'user_message');
        assert.equal(crossRefRow.ref_id, null);

        // (c) Quoting card while explicitly targeting ("拒绝")
        const quoteConflictRes = await adapter2.handleWebhook(
          {},
          makeWebhookBody({
            eventId: 'ev_quote_conflict',
            messageId: 'om_quote_conflict',
            parentId: q2CardMsgId,
            text: 'I4366: 拒绝',
          }),
        );
        assert.equal(quoteConflictRes.ok, true);
        assert.equal(quoteConflictRes.inbound?.routeHint?.issueId, undefined);
        const quoteConflictRow = db.raw
          .prepare(`SELECT kind, ref_id FROM inbox WHERE seq = ?`)
          .get(Number(quoteConflictRes.body.inboxSeq)) as { kind: string; ref_id: string | null };
        assert.equal(quoteConflictRow.kind, 'user_message');
        assert.equal(quoteConflictRow.ref_id, null);
        assert.ok(
          warnLogs.some(
            (w) =>
              w.event === 'feishu.inbound.ambiguous_issue_ref' &&
              w.data?.issueId === 'I4365' &&
              Array.isArray(w.data?.otherIssueIds) &&
              w.data.otherIssueIds.includes('I4366'),
          ),
          'quote/body conflict must log feishu.inbound.ambiguous_issue_ref',
        );

        // (d) Quoting card while also instructing CJK-adjacent ("同意，顺便把也关掉")
        const quoteMultiRes = await adapter2.handleWebhook(
          {},
          makeWebhookBody({
            eventId: 'ev_quote_multi',
            messageId: 'om_quote_multi',
            parentId: q2CardMsgId,
            text: '同意，顺便把I4366也关掉',
          }),
        );
        assert.equal(quoteMultiRes.ok, true);
        assert.equal(quoteMultiRes.inbound?.routeHint?.issueId, undefined);
        const quoteMultiRow = db.raw
          .prepare(`SELECT kind, ref_id FROM inbox WHERE seq = ?`)
          .get(Number(quoteMultiRes.body.inboxSeq)) as { kind: string; ref_id: string | null };
        assert.equal(quoteMultiRow.kind, 'user_message');
        assert.equal(quoteMultiRow.ref_id, null);

        // Assert BOTH open owner_requests remained UNTOUCHED across all 4 multi-issue messages!
        assert.equal(
          roStore.listIssueOwnerRequests('I4365', { openOnly: true }).length,
          1,
          'I4365 open owner_request must NOT be prematurely cleared by multi-issue or conflicted messages',
        );
        assert.equal(
          roStore.listIssueOwnerRequests('I4366', { openOnly: true }).length,
          1,
          'I4366 open owner_request must NOT be prematurely cleared by multi-issue or conflicted messages',
        );
      } finally {
        await adapter2.stop();
        imState2.close();
      }
    } finally {
      await adapter1.stop();
      imState1.close();
      roStore.close();
      await kc.close();
      await kernel.close();
      db.close();
    }
  });
});


describe('Feishu sync poll backoff + Retry-After, target chat fallback + cursor hold, and health error recovery', () => {
  it('backs off exponentially on 5xx, honors HTTP 429 Retry-After without 250ms tight loop, and clears lastErrorDetail after recovery', async () => {
    let mode: '429' | '500' | 'ok' = '429';
    let cardAttempts = 0;

    const issue = makeWireIssue({
      id: 'I4217',
      status: 'doing',
    });
    const actions: WireSyncAction[] = [
      { seq: 5, ts: 1_700_000_001_000, entity_type: 'issue', entity_id: issue.id, op: 'create', payload: {} },
    ];
    const mockRoStore = {
      getLatestSyncSeq: () => 0,
      getSync: (since: number) => ({
        seq: 5,
        hasMore: false,
        actions: actions.filter((a) => a.seq > since),
      }),
      getIssueById: (id: string) => (id === issue.id ? issue : null),
      listIssueOwnerRequests: (id: string) =>
        id === issue.id
          ? [{ inboxSeq: 501, issueId: issue.id, requestNum: 1, requestRef: 'Q1', senderId: 'agent1', summary: 'Q1: 请确认发布窗口' }]
          : [],
    } as unknown as GatewayRoStore;

    const adapter = new FeishuAdapter({
      appId: 'cli_i4217',
      appSecret: 'sec_i4217',
      defaultChatId: 'oc_owner_dm',
      syncPollMs: 40,
      inboundMaxBackoffMs: 10_000,
      ackReactionEmoji: '',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/tenant_access_token/')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok-i4217', expire: 7200 });
        }
        cardAttempts += 1;
        if (mode === '429') {
          return jsonRes({ code: 99991400, msg: 'rate limited' }, 429, { 'retry-after': '2' });
        }
        if (mode === '500') {
          return jsonRes({ code: 50000, msg: 'upstream 500' }, 500);
        }
        return jsonRes({ code: 0, data: { message_id: `om_card_${cardAttempts}` } });
      },
    });
    adapter.attachSyncWatcher(mockRoStore, { initialSeq: 0 });
    await adapter.start(testAdapterContext);

    try {
      // Initial healthy delay equals syncPollMs
      assert.equal(adapter.getNextSyncPollDelayMs(), 40);

      // 1. 429 with Retry-After: 2 -> cursor preserved, delay >= 2000ms (no 40ms/250ms tight loop!)
      assert.equal(await adapter.pollSyncOnce(), 0);
      assert.equal(adapter.getSyncCursor(), 0);
      assert.equal(adapter.getNextSyncPollDelayMs(), 2000);
      assert.match(adapter.health().detail ?? '', /rate limited/);

      // Wait 120ms under background timer — with 2000ms Retry-After backoff, 0 extra timer attempts may fire
      const attemptsAfterFirst = cardAttempts;
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(cardAttempts, attemptsAfterFirst, 'Retry-After backoff must prevent 40ms/250ms retry storm');

      // 2. Subsequent 500 errors increase exponential backoff (40 * 2^2 = 160, 40 * 2^3 = 320)
      mode = '500';
      assert.equal(await adapter.pollSyncOnce(), 0);
      assert.equal(adapter.getNextSyncPollDelayMs(), 160);
      assert.equal(await adapter.pollSyncOnce(), 0);
      assert.equal(adapter.getNextSyncPollDelayMs(), 320);
      assert.match(adapter.health().detail ?? '', /upstream 500/);

      // 3. Recovery: sendCard succeeds -> advances cursor, resets backoff to 40ms, clears lastErrorDetail
      mode = 'ok';
      assert.equal(await adapter.pollSyncOnce(), 1);
      assert.equal(adapter.getSyncCursor(), 5);
      assert.equal(adapter.getNextSyncPollDelayMs(), 40);
      assert.equal(adapter.health().detail, undefined, 'lastErrorDetail must clear after sync recovery');
    } finally {
      await adapter.stop();
    }
  });

  it('holds syncCursor when defaultChatId is unset until a p2p conversation is learned, and falls back to lastConversationId / roStore without leaking to groups', async () => {
    const tmp = mkTmp('leaf-i4217-target-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 1, walCheckpointIntervalMs: 0 });
    await kernel.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const roStore = new GatewayRoStore({ dbPath, tracesDir });

    const sentCards: Array<{ receiveId: string; title: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/tenant_access_token/')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-target', expire: 7200 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        receive_id: string;
        msg_type: string;
        content: string;
      };
      if (body.msg_type === 'interactive') {
        const card = JSON.parse(body.content) as { header?: { title?: { content?: string } } };
        sentCards.push({ receiveId: body.receive_id, title: card.header?.title?.content ?? '' });
      }
      return jsonRes({ code: 0, data: { message_id: `om_c_${sentCards.length}` } });
    };

    const adapter = new FeishuAdapter({
      appId: 'cli_i4217_t',
      appSecret: 'sec_i4217_t',
      verificationToken: 'vtok_fix',
      ownerOpenId: 'ou_owner_1',
      botOpenId: 'ou_bot_self',
      defaultChatId: null,
      syncPollMs: 60_000,
      ackReactionEmoji: '',
      log: () => {},
      fetchImpl,
    });
    await adapter.start({
      ...testAdapterContext,
      onInbound: async () => ({ inboxSeq: 1, syncSeq: 1 }),
    });
    adapter.attachSyncWatcher(roStore, { initialSeq: 0 });

    try {
      await kc.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master' } });
      await kc.request({
        op: 'issue.create',
        issue: {
          id: 'I4217',
          num: 4217,
          title: 'Decision card while defaultChatId unset',
          body: 'Needs decision',
          assigneeId: 'agent1',
          priority: 1,
        },
      });
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I4217',
          needsReply: true,
          payload: { text: 'Q1: Ship now?' },
        },
      });

      // 1. No defaultChatId and no DM yet -> 0 cards sent, cursor HELD before the pending Q1 action!
      const cursorBefore = adapter.getSyncCursor();
      assert.equal(await adapter.pollSyncOnce(), 0);
      assert.equal(sentCards.length, 0);
      const latestSeq = roStore.getLatestSyncSeq();
      assert.ok(
        adapter.getSyncCursor() < latestSeq,
        `syncCursor (${adapter.getSyncCursor()}) must stay below latestSeq (${latestSeq}) instead of swallowing Q1`,
      );
      assert.ok(adapter.getSyncCursor() >= cursorBefore);

      // 2. Owner @mentions bot in a GROUP chat -> must NOT send reminder card into the group!
      await adapter.handleWebhook(
        {},
        makeWebhookEvent({
          eventId: 'evt_grp_only',
          messageId: 'om_grp_only',
          chatId: 'oc_work_group',
          chatType: 'group',
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_self' }, name: 'Leaf' }],
          content: { text: '@_user_1 status' },
        }),
      );
      assert.equal(await adapter.pollSyncOnce(), 0);
      assert.equal(sentCards.length, 0);

      // 3. Owner sends a DM via webhook -> learns oc_owner_p2p -> held Q1 reminder card delivers cleanly!
      await adapter.handleWebhook(
        {},
        makeWebhookEvent({
          eventId: 'evt_dm_learn',
          messageId: 'om_dm_learn',
          chatId: 'oc_owner_p2p',
          chatType: 'p2p',
          content: { text: 'hi' },
        }),
      );
      // Give immediate rescheduled poll or manual pollSyncOnce a chance
      await adapter.pollSyncOnce();
      assert.equal(sentCards.length, 1);
      assert.equal(sentCards[0]!.receiveId, 'oc_owner_p2p');
      assert.match(sentCards[0]!.title, /\[待你拍板 Q1\].*I4217/);
      assert.equal(adapter.getSyncCursor(), latestSeq);

      // 4. Fresh adapter with defaultChatId=null & empty lastConversationId falls back to roStore.getLatestInboundConversation('feishu')
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'im:feishu:ou_owner_1',
          kind: 'user_message',
          payload: { text: 'from p2p', conversationId: 'oc_rostore_dm' },
        },
      });
      await kc.request({
        op: 'issue.create',
        issue: {
          id: 'I4218',
          num: 4218,
          title: 'Fallback to roStore conversation',
          body: 'Needs decision',
          assigneeId: 'agent1',
          priority: 1,
        },
      });
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I4218',
          needsReply: true,
          payload: { text: 'Q1: Confirm rollback?' },
        },
      });
      const freshAdapter = new FeishuAdapter({
        appId: 'cli_i4217_f',
        appSecret: 'sec_i4217_f',
        defaultChatId: null,
        syncPollMs: 60_000,
        ackReactionEmoji: '',
        log: () => {},
        fetchImpl,
      });
      await freshAdapter.start(testAdapterContext);
      freshAdapter.attachSyncWatcher(roStore, { initialSeq: latestSeq });
      try {
        assert.equal(freshAdapter.getLastConversationId(), null);
        assert.equal(await freshAdapter.pollSyncOnce(), 1);
        assert.equal(sentCards.length, 2);
        assert.equal(sentCards[1]!.receiveId, 'oc_rostore_dm');
        assert.match(sentCards[1]!.title, /\[待你拍板 Q1\].*I4218/);
      } finally {
        await freshAdapter.stop();
      }
    } finally {
      await adapter.stop();
      roStore.close();
      await kc.close();
      await kernel.close();
      db.close();
    }
  });

  it('clears lastErrorDetail in webhook mode after a transient dispatch failure recovers', async () => {
    let failDispatch = true;
    const adapter = new FeishuAdapter({
      appId: 'cli_i4217_wh',
      appSecret: 'sec_i4217_wh',
      verificationToken: 'vtok_fix',
      ownerOpenId: 'ou_owner_1',
      defaultChatId: 'oc_owner_dm',
      inboundMode: 'webhook',
      ackReactionEmoji: '',
      fetchImpl: async () => jsonRes({ code: 0, tenant_access_token: 'tok-wh', expire: 7200 }),
    });
    await adapter.start({
      ...testAdapterContext,
      onInbound: async () => {
        if (failDispatch) throw new Error('Kernel UDS temporarily unavailable');
        return { inboxSeq: 1, syncSeq: 1 };
      },
    });

    try {
      await assert.rejects(
        () =>
          adapter.handleWebhook(
            {},
            makeWebhookEvent({
              eventId: 'evt_wh_err_1',
              messageId: 'om_wh_err_1',
              chatId: 'oc_owner_dm',
              content: { text: 'first try' },
            }),
          ),
        /Kernel UDS temporarily unavailable/,
      );
      assert.equal(adapter.health().detail, 'Kernel UDS temporarily unavailable');

      // Transient error clears on next successful webhook dispatch
      failDispatch = false;
      const okRes = await adapter.handleWebhook(
        {},
        makeWebhookEvent({
          eventId: 'evt_wh_err_1',
          messageId: 'om_wh_err_1',
          chatId: 'oc_owner_dm',
          content: { text: 'first try' },
        }),
      );
      assert.equal(okRes.ok, true);
      assert.equal(adapter.health().detail, undefined, 'webhook recovery must clear stale lastErrorDetail');
    } finally {
      await adapter.stop();
    }
  });

  it('R72 #3: webhook propagates reliable Feishu create_time as sourceCreatedAt and omits it when missing', async () => {
    const received: Array<{ externalMessageId: string; receivedAt: number; sourceCreatedAt?: number | null }> = [];
    const fixedNow = 1_750_000_000_500;
    const adapter = new FeishuAdapter({
      appId: 'cli_r72_p3',
      appSecret: 'sec_r72_p3',
      verificationToken: 'vtok_r72_p3',
      ownerOpenId: 'ou_owner_1',
      defaultChatId: 'oc_owner_dm',
      inboundMode: 'webhook',
      ackReactionEmoji: '',
      now: () => fixedNow,
      fetchImpl: async () => jsonRes({ code: 0, tenant_access_token: 'tok-r72', expire: 7200 }),
    });
    await adapter.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        received.push({
          externalMessageId: msg.externalMessageId,
          receivedAt: msg.receivedAt,
          sourceCreatedAt: msg.sourceCreatedAt,
        });
        return { inboxSeq: received.length, syncSeq: received.length };
      },
    });

    try {
      const withTsRes = await adapter.handleWebhook(
        {},
        JSON.stringify({
          schema: '2.0',
          header: { event_id: 'evt_r72_with_ts', event_type: 'im.message.receive_v1', token: 'vtok_r72_p3', create_time: String(fixedNow) },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
            message: {
              message_id: 'om_r72_with_ts',
              chat_id: 'oc_owner_dm',
              chat_type: 'p2p',
              message_type: 'text',
              create_time: '1750000000018',
              content: JSON.stringify({ text: 'Q1 好' }),
            },
          },
        }),
      );
      assert.equal(withTsRes.ok, true);

      const withoutTsRes = await adapter.handleWebhook(
        {},
        JSON.stringify({
          schema: '2.0',
          header: { event_id: 'evt_r72_no_ts', event_type: 'im.message.receive_v1', token: 'vtok_r72_p3', create_time: String(fixedNow) },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
            message: {
              message_id: 'om_r72_no_ts',
              chat_id: 'oc_owner_dm',
              chat_type: 'p2p',
              message_type: 'text',
              content: JSON.stringify({ text: '无时间戳回复' }),
            },
          },
        }),
      );
      assert.equal(withoutTsRes.ok, true);

      assert.equal(received.length, 2);
      assert.equal(received[0]!.sourceCreatedAt, 1_750_000_000_018);
      assert.equal(received[0]!.receivedAt, 1_750_000_000_018);
      assert.equal(received[1]!.sourceCreatedAt, undefined);
      assert.equal(received[1]!.receivedAt, fixedNow);
    } finally {
      await adapter.stop();
    }
  });

  it('resolveFeishuInboundRoute inherits seenSeq from same-issue root/upper quote when parent reply lacks inboxSeq, and rejects cross-issue root seenSeq', () => {
    const issueMap: Record<string, string> = {
      om_q1_card: 'I5394',
      om_owner_reply: 'I5394',
      om_other_issue_root: 'I9999',
    };
    const seqMap: Record<string, number> = {
      om_q1_card: 12,
      om_other_issue_root: 99,
    };
    const sameIssueChained = resolveFeishuInboundRoute({
      parentMessageId: 'om_owner_reply',
      rootMessageId: 'om_q1_card',
      text: '补充说明',
      defaultTargetActorId: 'root',
      lookupIssueByMessageId: (id) => issueMap[id] ?? null,
      lookupInboxSeqByMessageId: (id) => seqMap[id] ?? null,
    });
    assert.equal(sameIssueChained.matchedSource, 'quote');
    assert.equal(sameIssueChained.routeHint.issueId, 'I5394');
    assert.equal(sameIssueChained.routeHint.seenSeq, 12);

    const crossIssueRoot = resolveFeishuInboundRoute({
      parentMessageId: 'om_owner_reply',
      rootMessageId: 'om_other_issue_root',
      text: '补充说明',
      defaultTargetActorId: 'root',
      lookupIssueByMessageId: (id) => issueMap[id] ?? null,
      lookupInboxSeqByMessageId: (id) => seqMap[id] ?? null,
    });
    assert.equal(crossIssueRoot.routeHint.issueId, 'I5394');
    assert.equal(crossIssueRoot.routeHint.seenSeq, undefined);
  });

  it('resolveFeishuIssueReplyTargetActor ignores retired project_id / kind=project and falls back to defaultTargetActorId', () => {
    const fakeStore = {
      getRootActorId: () => 'agent1',
      getAgent: (id: string) => {
        if (id === 'worker-exited') return { id: 'worker-exited', kind: 'worker', status: 'exited' };
        if (id === 'worker-live') return { id: 'worker-live', kind: 'worker', status: 'idle' };
        if (id === 'proj-legacy') return { id: 'proj-legacy', kind: 'project', status: 'idle' };
        return null;
      },
    } as unknown as GatewayRoStore;

    const lead = resolveFeishuInboundRoute({
      text: 'I1: Continue', defaultTargetActorId: 'root',
      roStore: { ...fakeStore, getIssueById: () => makeWireIssue({ id: 'I1', assignee_id: 'root', lead_actor_id: 'worker-live' }) } as GatewayRoStore,
    });
    assert.equal(lead.routeHint.targetActorId, 'worker-live');
    assert.equal(lead.routeHint.issueReplyRoute, 'assignee');

    // Live worker assignee -> routes directly to live worker
    assert.equal(
      resolveFeishuIssueReplyTargetActor(
        fakeStore,
        makeWireIssue({ id: 'I5508', assignee_id: 'worker-live', project_id: 'proj-legacy' }),
        'agent1',
      ),
      'worker-live',
    );

    // Exited worker assignee with stale project_id -> must NOT route to proj-legacy, falls back to defaultTargetActorId
    assert.equal(
      resolveFeishuIssueReplyTargetActor(
        fakeStore,
        makeWireIssue({ id: 'I5508', assignee_id: 'worker-exited', project_id: 'proj-legacy' }),
        'agent1',
      ),
      'agent1',
    );

    // User-assigned issue with stale project_id -> must NOT route to proj-legacy, falls back to defaultTargetActorId
    assert.equal(
      resolveFeishuIssueReplyTargetActor(
        fakeStore,
        makeWireIssue({ id: 'I5508', assignee_id: 'user', project_id: 'proj-legacy' }),
        'agent1',
      ),
      'agent1',
    );
  });
});
