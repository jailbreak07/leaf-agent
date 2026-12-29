import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { GatewayRoStore, ImInboundMessage } from '../../gateway/src/index.ts';
import {
  FeishuAdapter,
  FeishuApiClient,
  FeishuFirstReplyLatencyTracker,
  formatLatencySummaryLine,
  loadFeishuConfigFromEnv,
} from '../src/index.ts';
import { resolveFeishuConfig } from '../src/config.ts';
import { jsonRes, makeWebhookEvent, testAdapterContext } from './helpers.ts';

function makeWebhookBody(opts: {
  eventId: string;
  messageId: string;
  chatId?: string;
  text?: string;
  createTimeMs?: number;
  headerCreateTime?: string | null;
  senderType?: string;
  senderOpenId?: string;
}): string {
  return makeWebhookEvent({
    eventId: opts.eventId,
    messageId: opts.messageId,
    chatId: opts.chatId ?? 'oc_chat_1',
    senderType: opts.senderType,
    senderOpenId: opts.senderOpenId,
    content: { text: opts.text ?? 'hello' },
    createTime: opts.createTimeMs !== undefined ? String(opts.createTimeMs) : null,
    ...(opts.headerCreateTime !== undefined
      ? { headerCreateTime: opts.headerCreateTime }
      : opts.createTimeMs !== undefined
        ? { headerCreateTime: String(opts.createTimeMs) }
        : {}),
  });
}

describe('Feishu 3-segment first-reply latency telemetry, token pre-warm, and fast-poll cadence', () => {
  it('computes exact 3-segment durations, skew-safe totals, ackReactionMs, and p50/p90 percentiles deterministically', () => {
    let clock = 1_770_000_000_000;
    const tracker = new FeishuFirstReplyLatencyTracker({ now: () => clock });

    // 10 deterministic samples with known ascending distributions:
    // For i = 1..10:
    //   feishu -> accepted = 100 * i
    //   accepted -> dispatched (adapterIngressMs) = 10 * i
    //   ingressMs = 110 * i
    //   turnWaitMs = 200 * i
    //   feishuWriteMs = 50 * i
    //   totalMs = 360 * i
    //   serverTotalMs = 260 * i
    //   ackReactionMs = 20 * i (recorded for odd i only -> 5 samples: 20, 60, 100, 140, 180)
    for (let i = 1; i <= 10; i += 1) {
      const base = 1_770_000_000_000 + i * 10_000;
      const msgId = `om_${i}`;
      const feishuCreatedAtMs = base;
      const acceptedAtMs = base + 100 * i;
      const dispatchedAtMs = acceptedAtMs + 10 * i;
      const sendStartedAtMs = dispatchedAtMs + 200 * i;
      const deliveredAtMs = sendStartedAtMs + 50 * i;
      clock = deliveredAtMs;

      tracker.recordInboundAccepted({
        externalMessageId: msgId,
        conversationId: 'oc_main',
        source: 'webhook',
        feishuCreatedAtMs,
        acceptedAtMs,
      });
      if (i % 2 === 1) {
        tracker.recordAckReactionCompleted(msgId, acceptedAtMs + 20 * i);
      }
      tracker.recordInboundDispatched(msgId, dispatchedAtMs);
      const sample = tracker.recordOutboundDelivered({
        conversationId: 'oc_main',
        replyToExternalId: msgId,
        outboundExternalMessageId: `om_out_${i}`,
        sendStartedAtMs,
        deliveredAtMs,
      });

      assert.ok(sample);
      assert.equal(sample.matchedBy, 'replyToExternalId');
      assert.equal(sample.ingressMs, 110 * i);
      assert.equal(sample.adapterIngressMs, 10 * i);
      assert.equal(sample.turnWaitMs, 200 * i);
      assert.equal(sample.feishuWriteMs, 50 * i);
      assert.equal(sample.totalMs, 360 * i);
      assert.equal(sample.serverTotalMs, 260 * i);
      assert.equal(sample.ackReactionMs, i % 2 === 1 ? 20 * i : null);
    }

    const summary = tracker.getSummary();
    assert.equal(summary.sampleCount, 10);
    assert.equal(summary.pendingCount, 0);
    assert.equal(summary.windowStartedAt, summary.recentSamples[0]!.deliveredAtMs);
    assert.equal(summary.lastSampleAt, summary.recentSamples[9]!.deliveredAtMs);

    // Nearest-rank percentiles over 1..10: p50 = index 4 (5th), p90 = index 8 (9th)
    assert.deepEqual(summary.ingressMs, { p50: 550, p90: 990, min: 110, max: 1100 });
    assert.deepEqual(summary.adapterIngressMs, { p50: 50, p90: 90, min: 10, max: 100 });
    assert.deepEqual(summary.turnWaitMs, { p50: 1000, p90: 1800, min: 200, max: 2000 });
    assert.deepEqual(summary.feishuWriteMs, { p50: 250, p90: 450, min: 50, max: 500 });
    assert.deepEqual(summary.totalMs, { p50: 1800, p90: 3240, min: 360, max: 3600 });
    assert.deepEqual(summary.serverTotalMs, { p50: 1300, p90: 2340, min: 260, max: 2600 });
    assert.deepEqual(summary.ackReactionMs, { p50: 100, p90: 180, min: 20, max: 180, count: 5 });

    const line = formatLatencySummaryLine(summary);
    assert.match(line, /n=10/);
    assert.match(line, /total=1800\/3240ms/);
    assert.match(line, /ingress=550\/990ms/);
    assert.match(line, /turn=1000\/1800ms/);
    assert.match(line, /write=250\/450ms/);
    assert.match(line, /ack=100\/180ms/);
  });

  it('guards against Feishu clock skew (future create_time never produces negative or under-reported totals)', () => {
    const tracker = new FeishuFirstReplyLatencyTracker();
    // Case A: feishuCreatedAtMs is in the future (> dispatchedAtMs)
    tracker.recordInboundAccepted({
      externalMessageId: 'om_skew_future',
      conversationId: 'oc_skew',
      source: 'webhook',
      feishuCreatedAtMs: 1_770_000_050_000,
      acceptedAtMs: 1_770_000_001_000,
    });
    tracker.recordInboundDispatched('om_skew_future', 1_770_000_001_030);
    const s1 = tracker.recordOutboundDelivered({
      conversationId: 'oc_skew',
      replyToExternalId: 'om_skew_future',
      sendStartedAtMs: 1_770_000_002_030,
      deliveredAtMs: 1_770_000_002_130,
    });
    assert.ok(s1);
    assert.equal(s1.adapterIngressMs, 30);
    assert.equal(s1.ingressMs, 30);
    assert.equal(s1.turnWaitMs, 1000);
    assert.equal(s1.feishuWriteMs, 100);
    assert.equal(s1.serverTotalMs, 1130);
    assert.equal(s1.totalMs, 1130);

    // Case B: feishuCreatedAtMs slightly ahead of acceptedAtMs but <= dispatchedAtMs
    tracker.recordInboundAccepted({
      externalMessageId: 'om_skew_mid',
      conversationId: 'oc_skew',
      source: 'webhook',
      feishuCreatedAtMs: 1_770_000_010_010,
      acceptedAtMs: 1_770_000_010_000,
    });
    tracker.recordInboundDispatched('om_skew_mid', 1_770_000_010_040);
    const s2 = tracker.recordOutboundDelivered({
      conversationId: 'oc_skew',
      replyToExternalId: 'om_skew_mid',
      sendStartedAtMs: 1_770_000_010_540,
      deliveredAtMs: 1_770_000_010_640,
    });
    assert.ok(s2);
    assert.equal(s2.adapterIngressMs, 40);
    assert.equal(s2.ingressMs, 40); // clamped >= adapterIngressMs
    assert.equal(s2.serverTotalMs, 640);
    assert.equal(s2.totalMs, 640); // clamped >= serverTotalMs
  });

  it('matches by replyToExternalId first, falls back to per-chat FIFO, ignores duplicate follow-ups & background notifications, and enforces TTL + ring caps', () => {
    let clock = 1_770_000_000_000;
    const tracker = new FeishuFirstReplyLatencyTracker({
      maxPending: 3,
      pendingTtlMs: 10_000,
      maxSamples: 4,
      now: () => clock,
    });

    // Two pending inbounds in oc_a, one in oc_b
    tracker.recordInboundAccepted({ externalMessageId: 'om_a1', conversationId: 'oc_a', source: 'webhook', acceptedAtMs: clock });
    tracker.recordInboundDispatched('om_a1', clock + 10);
    tracker.recordInboundAccepted({ externalMessageId: 'om_a2', conversationId: 'oc_a', source: 'webhook', acceptedAtMs: clock + 50 });
    tracker.recordInboundDispatched('om_a2', clock + 60);
    tracker.recordInboundAccepted({ externalMessageId: 'om_b1', conversationId: 'oc_b', source: 'poll', acceptedAtMs: clock + 100 });
    tracker.recordInboundDispatched('om_b1', clock + 110);

    // Background notification must NOT consume any pending slot
    const bgSample = tracker.recordOutboundDelivered({
      conversationId: 'oc_a',
      sendStartedAtMs: clock + 200,
      deliveredAtMs: clock + 250,
      isBackgroundNotification: true,
    });
    assert.equal(bgSample, null);
    assert.equal(tracker.getSummary().pendingCount, 3);

    // Reply explicitly targeting om_a2 matches om_a2 (not om_a1)
    const sA2 = tracker.recordOutboundDelivered({
      conversationId: 'oc_a',
      replyToExternalId: 'om_a2',
      sendStartedAtMs: clock + 300,
      deliveredAtMs: clock + 340,
    });
    assert.equal(sA2?.inboundExternalMessageId, 'om_a2');
    assert.equal(sA2?.matchedBy, 'replyToExternalId');

    // Second follow-up reply explicitly targeting already-matched om_a2 must NOT steal om_a1's slot
    const sA2FollowUp = tracker.recordOutboundDelivered({
      conversationId: 'oc_a',
      replyToExternalId: 'om_a2',
      sendStartedAtMs: clock + 350,
      deliveredAtMs: clock + 390,
    });
    assert.equal(sA2FollowUp, null);
    assert.equal(tracker.getSummary().pendingCount, 2);

    // Reply without replyToExternalId in oc_a falls back to FIFO (om_a1), never touching oc_b
    const sA1 = tracker.recordOutboundDelivered({
      conversationId: 'oc_a',
      sendStartedAtMs: clock + 400,
      deliveredAtMs: clock + 450,
    });
    assert.equal(sA1?.inboundExternalMessageId, 'om_a1');
    assert.equal(sA1?.matchedBy, 'conversationFifo');
    assert.equal(tracker.getSummary().pendingCount, 1);

    // Capacity eviction: maxPending=3 with 1 existing (om_b1) + 3 new -> oldest (om_b1) evicted
    tracker.recordInboundAccepted({ externalMessageId: 'om_c1', conversationId: 'oc_c', source: 'webhook', acceptedAtMs: clock + 500 });
    tracker.recordInboundAccepted({ externalMessageId: 'om_c2', conversationId: 'oc_c', source: 'webhook', acceptedAtMs: clock + 510 });
    tracker.recordInboundAccepted({ externalMessageId: 'om_c3', conversationId: 'oc_c', source: 'webhook', acceptedAtMs: clock + 520 });
    assert.equal(tracker.getSummary().pendingCount, 3);
    // om_b1 was evicted, so sending to oc_b matches nothing
    assert.equal(
      tracker.recordOutboundDelivered({ conversationId: 'oc_b', sendStartedAtMs: clock + 600, deliveredAtMs: clock + 620 }),
      null,
    );

    // TTL eviction: advance clock past pendingTtlMs (10_000ms)
    clock += 15_000;
    assert.equal(tracker.getSummary().pendingCount, 0);

    // Ring buffer cap: maxSamples=4; add 5 more completed samples (total 7) -> retains last 4
    for (let i = 1; i <= 5; i += 1) {
      const id = `om_ring_${i}`;
      tracker.recordInboundAccepted({ externalMessageId: id, conversationId: 'oc_ring', source: 'webhook', acceptedAtMs: clock });
      tracker.recordInboundDispatched(id, clock + 5);
      tracker.recordOutboundDelivered({
        conversationId: 'oc_ring',
        replyToExternalId: id,
        sendStartedAtMs: clock + 100 * i,
        deliveredAtMs: clock + 100 * i + 20,
      });
      clock += 1000;
    }
    const finalSummary = tracker.getSummary();
    assert.equal(finalSummary.sampleCount, 4);
    assert.deepEqual(
      finalSummary.recentSamples.map((s) => s.inboundExternalMessageId),
      ['om_ring_2', 'om_ring_3', 'om_ring_4', 'om_ring_5'],
    );
  });

  it('wires end-to-end webhook + send() + pollSyncOnce reminder card isolation + health().detail precedence', async () => {
    let clock = 1_770_001_000_000;
    const logs: Array<{ level: string; event: string; data?: Record<string, unknown> }> = [];
    let sendSeq = 0;

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok_warm_1', expire: 7200 });
      }
      if (url.includes('/reactions')) {
        // Simulate 45ms reaction completion
        clock += 45;
        return jsonRes({ code: 0, data: { reaction_id: 'rxn_1' } });
      }
      if (url.includes('/im/v1/messages')) {
        sendSeq += 1;
        // Simulate 120ms Feishu write RTT
        clock += 120;
        return jsonRes({ code: 0, data: { message_id: `om_bot_${sendSeq}` } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const adapter = new FeishuAdapter({
      appId: 'cli_test',
      appSecret: 'sec_test',
      apiBase: 'https://mock.feishu.local/open-apis',
      verificationToken: 'vtok_test',
      ownerOpenId: 'ou_owner_1',
      defaultChatId: 'oc_chat_1',
      ackReactionEmoji: 'EYES',
      now: () => clock,
      log: (level, event, data) => logs.push({ level, event, data }),
      fetchImpl,
    });

    const inbounds: ImInboundMessage[] = [];
    await adapter.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        inbounds.push(msg);
        // Simulate 35ms kernel ingest/dispatch time
        clock += 35;
        return { inboxSeq: inbounds.length, syncSeq: inbounds.length };
      },
    });

    // Attach mock roStore with an open owner request ready to push reminder card
    let syncReturnedOnce = false;
    const mockRoStore = {
      getLatestSyncSeq: () => 0,
      getSync: () => {
        if (syncReturnedOnce) return { actions: [], hasMore: false };
        syncReturnedOnce = true;
        return {
          actions: [{ seq: 1, entity_type: 'issue', entity_id: 'I9001', op: 'create', payload: {} }],
          hasMore: false,
        };
      },
      getIssueById: (id: string) =>
        id === 'I9001'
          ? { id: 'I9001', title: 'Owner review needed', status: 'doing', assignee_id: 'agent1', priority: 1 }
          : null,
      listIssueOwnerRequests: (id: string) =>
        id === 'I9001'
          ? [{ inboxSeq: 901, issueId: 'I9001', requestNum: 1, requestRef: 'Q1', senderId: 'agent1', summary: '请拍板发布方案' }]
          : [],
      db: { prepare: () => ({ get: () => undefined }) },
    } as unknown as GatewayRoStore;
    adapter.attachSyncWatcher(mockRoStore, { initialSeq: 0 });

    try {
      // Before any samples, health().detail is undefined
      assert.equal(adapter.health().status, 'ready');
      assert.equal(adapter.health().detail, undefined);

      // Owner sends message at feishuCreateTime = clock - 80ms
      const feishuCreateTime = clock - 80;
      const whRes = await adapter.handleWebhook(
        {},
        makeWebhookBody({
          eventId: 'evt_lat_1',
          messageId: 'om_owner_1',
          chatId: 'oc_chat_1',
          createTimeMs: feishuCreateTime,
          text: 'check status',
        }),
      );
      assert.equal(whRes.ok, true);
      // Let background ack reaction microtasks settle
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(adapter.getFirstReplyLatencySummary().pendingCount, 1);

      // Automated background issue reminder card fires BEFORE Owner reply — must NOT consume om_owner_1 slot!
      const pushed = await adapter.pollSyncOnce();
      assert.equal(pushed, 1);
      assert.equal(adapter.getFirstReplyLatencySummary().sampleCount, 0);
      assert.equal(adapter.getFirstReplyLatencySummary().pendingCount, 1);

      // Simulate 500ms model + harness turn wait, then deliver first reply via adapter.send()
      clock += 500;
      const sendReceipt = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat_1',
        text: 'All green!',
      });
      assert.equal(sendReceipt.ok, true);

      const summary = adapter.getFirstReplyLatencySummary();
      assert.equal(summary.sampleCount, 1);
      assert.equal(summary.pendingCount, 0);
      const sample = summary.recentSamples[0]!;
      assert.equal(sample.inboundExternalMessageId, 'om_owner_1');
      assert.equal(sample.outboundExternalMessageId, 'om_bot_2');
      assert.equal(sample.matchedBy, 'conversationFifo');
      assert.equal(sample.feishuWriteMs, 120);
      assert.ok(sample.ingressMs >= sample.adapterIngressMs);
      assert.equal(sample.totalMs, sample.ingressMs + sample.turnWaitMs + sample.feishuWriteMs);
      assert.equal(sample.serverTotalMs, sample.adapterIngressMs + sample.turnWaitMs + sample.feishuWriteMs);
      assert.ok(sample.ackReactionMs !== null && sample.ackReactionMs >= 0);

      // Structured info log emitted
      const latLog = logs.find((l) => l.level === 'info' && l.event === 'feishu.first_reply.latency');
      assert.ok(latLog, 'Expected feishu.first_reply.latency structured info log');
      assert.equal(latLog.data?.inboundExternalMessageId, 'om_owner_1');
      assert.equal(latLog.data?.feishuWriteMs, 120);

      // health().detail displays compact summary when ready & no error
      const readyHealth = adapter.health();
      assert.equal(readyHealth.status, 'ready');
      assert.equal(readyHealth.detail, adapter.formatFirstReplyLatencySummary());
      assert.match(readyHealth.detail!, /first-reply p50\/p90 \(n=1\)/);

      // Error detail must take precedence over latency summary in health().detail
      const errAdapter = new FeishuAdapter({
        appId: 'cli_test',
        appSecret: 'sec_test',
        apiBase: 'https://mock.feishu.local/open-apis',
        verificationToken: 'vtok_test',
        ownerOpenId: 'ou_owner_1',
        defaultChatId: 'oc_chat_1',
        ackReactionEmoji: '',
        now: () => clock,
        fetchImpl,
      });
      await errAdapter.start({
        ...testAdapterContext,
        onInbound: async () => ({ inboxSeq: 1, syncSeq: 1 }),
      });
      await errAdapter.handleWebhook(
        {},
        makeWebhookBody({ eventId: 'evt_err_1', messageId: 'om_err_1', createTimeMs: clock - 50 }),
      );
      await errAdapter.send({ channel: 'feishu', conversationId: 'oc_chat_1', text: 'ok' });
      assert.match(errAdapter.health().detail ?? '', /first-reply p50\/p90/);
      // Trigger a dispatch error to set lastErrorDetail
      await errAdapter.stop();
      await errAdapter.start({
        ...testAdapterContext,
        onInbound: async () => {
          throw new Error('kernel uds down');
        },
      });
      await assert.rejects(() =>
        errAdapter.handleWebhook(
          {},
          makeWebhookBody({ eventId: 'evt_err_2', messageId: 'om_err_2', createTimeMs: clock }),
        ),
      );
      assert.equal(errAdapter.health().detail, 'kernel uds down');
      await errAdapter.stop();
    } finally {
      await adapter.stop();
    }
  });

  it('deduplicates concurrent warmTenantAccessToken() calls and eliminates token fetch during send()', async () => {
    let tokenFetches = 0;
    let messagePosts = 0;
    let releaseToken!: () => void;
    const tokenGate = new Promise<void>((resolve) => {
      releaseToken = resolve;
    });

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/auth/v3/tenant_access_token/internal')) {
        tokenFetches += 1;
        await tokenGate;
        return jsonRes({ code: 0, tenant_access_token: `tok_${tokenFetches}`, expire: 7200 });
      }
      if (url.includes('/im/v1/messages')) {
        messagePosts += 1;
        return jsonRes({ code: 0, data: { message_id: `om_reply_${messagePosts}` } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    // 1. Direct FeishuApiClient single-flight deduplication across 5 concurrent calls
    const client = new FeishuApiClient(
      resolveFeishuConfig({
        appId: 'cli_warm',
        appSecret: 'sec_warm',
        apiBase: 'https://mock.feishu.local/open-apis',
        fetchImpl,
      }),
    );
    const p1 = client.warmTenantAccessToken();
    const p2 = client.warmTenantAccessToken();
    const p3 = client.getTenantAccessToken();
    const p4 = client.warmTenantAccessToken();
    releaseToken();
    const [, , tok] = await Promise.all([p1, p2, p3, p4]);
    assert.equal(tok, 'tok_1');
    assert.equal(tokenFetches, 1, 'Concurrent warm + get calls must share one HTTP request');

    // Warm again while cached -> 0 extra HTTP fetches
    await client.warmTenantAccessToken();
    assert.equal(tokenFetches, 1);

    // 2. Empty credentials -> safe no-op
    const emptyClient = new FeishuApiClient(
      resolveFeishuConfig({ appId: '', appSecret: '', fetchImpl }),
    );
    await emptyClient.warmTenantAccessToken();
    assert.equal(tokenFetches, 1);

    // 3. Adapter webhook inbound pre-warms token in parallel with onInbound (even when ackReactionEmoji: "")
    let adapterTokenFetches = 0;
    let tokenFetchedDuringSend = false;
    let inSend = false;
    const adapterFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/auth/v3/tenant_access_token/internal')) {
        adapterTokenFetches += 1;
        if (inSend) tokenFetchedDuringSend = true;
        return jsonRes({ code: 0, tenant_access_token: 'tok_prewarmed', expire: 7200 });
      }
      if (url.includes('/im/v1/messages')) {
        return jsonRes({ code: 0, data: { message_id: 'om_fast_reply' } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const adapter = new FeishuAdapter({
      appId: 'cli_prewarm',
      appSecret: 'sec_prewarm',
      apiBase: 'https://mock.feishu.local/open-apis',
      verificationToken: 'vtok_test',
      ownerOpenId: 'ou_owner_1',
      ackReactionEmoji: '',
      fetchImpl: adapterFetch,
    });
    await adapter.start({
      ...testAdapterContext,
      onInbound: async () => {
        // Yield a tick so parallel pre-warm finishes while turn is running
        await new Promise((r) => setTimeout(r, 15));
        return { inboxSeq: 1, syncSeq: 1 };
      },
    });
    try {
      const whRes = await adapter.handleWebhook(
        {},
        makeWebhookBody({ eventId: 'evt_pw_1', messageId: 'om_pw_1', chatId: 'oc_pw' }),
      );
      assert.equal(whRes.ok, true);
      assert.equal(adapterTokenFetches, 1, 'Inbound acceptance must pre-warm tenant_access_token');

      inSend = true;
      const receipt = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_pw',
        replyToExternalId: 'om_pw_1',
        text: 'zero-token-rtt reply',
      });
      inSend = false;
      assert.equal(receipt.ok, true);
      assert.equal(tokenFetchedDuringSend, false, 'send() must hit already-warm token cache');
      assert.equal(adapterTokenFetches, 1);
    } finally {
      await adapter.stop();
    }
  });

  it('accelerates inbound poll cadence during active conversation window, relaxes when idle, backs off on error, and skips polling in webhook mode', async () => {
    let clock = 1_770_005_000_000;
    let pollShouldFail = false;
    let pollItems: Array<Record<string, unknown>> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok_poll', expire: 7200 });
      }
      if (method === 'GET' && url.includes('/im/v1/chats/')) {
        return jsonRes({ code: 0, data: { chat_mode: 'p2p' } });
      }
      if (method === 'GET' && url.includes('/im/v1/messages?')) {
        if (pollShouldFail) {
          return jsonRes({ code: 500, msg: 'upstream 502' }, 502);
        }
        return jsonRes({ code: 0, data: { items: pollItems, has_more: false } });
      }
      if (method === 'POST' && url.includes('/im/v1/messages')) {
        clock += 50;
        return jsonRes({ code: 0, data: { message_id: 'om_poll_reply_1' } });
      }
      throw new Error(`Unexpected ${method} URL: ${url}`);
    };

    const adapter = new FeishuAdapter({
      appId: 'cli_poll',
      appSecret: 'sec_poll',
      apiBase: 'https://mock.feishu.local/open-apis',
      inboundMode: 'poll',
      ownerOpenId: 'ou_owner',
      defaultChatId: 'oc_poll_fast',
      inboundPollMs: 5_000,
      activeInboundPollMs: 1_000,
      activePollWindowMs: 120_000,
      inboundMaxBackoffMs: 60_000,
      inboundInitialStartTimeSec: Math.floor(clock / 1000) - 10,
      ackReactionEmoji: '',
      now: () => clock,
      fetchImpl,
    });

    await adapter.start({
      ...testAdapterContext,
      onInbound: async () => {
        clock += 20;
        return { inboxSeq: 1, syncSeq: 1 };
      },
    });

    try {
      // 1. Idle before any activity -> full inboundPollMs (5000ms)
      assert.equal(adapter.getNextInboundPollDelayMs(), 5_000);

      // 2. Inbound user message received via poll -> enters fast-poll burst (1000ms)
      pollItems = [
        {
          message_id: 'om_poll_u1',
          msg_type: 'text',
          create_time: String(clock - 300),
          chat_id: 'oc_poll_fast',
          sender: { id: 'ou_owner', sender_type: 'user' },
          body: { content: JSON.stringify({ text: 'hi' }) },
        },
      ];
      const count = await adapter.pollInboundOnce();
      assert.equal(count, 1);
      assert.equal(adapter.getNextInboundPollDelayMs(), 1_000);

      // 3. Outbound reply refreshes the active window and records poll-path 3-segment latency
      clock += 60_000; // 60s later, still within 120s window
      assert.equal(adapter.getNextInboundPollDelayMs(), 1_000);
      const sendRes = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_poll_fast',
        text: 'hello from poll mode',
      });
      assert.equal(sendRes.ok, true);
      const pollSample = adapter.getFirstReplyLatencySummary().recentSamples[0]!;
      assert.equal(pollSample.source, 'poll');
      assert.equal(pollSample.ingressMs, 320); // 300ms poll lag + 20ms dispatch
      assert.equal(pollSample.adapterIngressMs, 20);
      assert.equal(pollSample.feishuWriteMs, 50);

      // 4. Advance 100s after outbound reply -> STILL active because outbound reply refreshed window!
      clock += 100_000;
      assert.equal(adapter.getNextInboundPollDelayMs(), 1_000);

      // 5. Advance past 120s active window -> relaxes back to idle 5000ms
      clock += 25_000;
      assert.equal(adapter.getNextInboundPollDelayMs(), 5_000);

      // 6. Trigger activity again, then simulate error -> exponential backoff takes precedence over fast-poll!
      pollItems = [
        {
          message_id: 'om_poll_u2',
          msg_type: 'text',
          create_time: String(clock - 100),
          chat_id: 'oc_poll_fast',
          sender: { id: 'ou_owner', sender_type: 'user' },
          body: { content: JSON.stringify({ text: 'second' }) },
        },
      ];
      await adapter.pollInboundOnce();
      assert.equal(adapter.getNextInboundPollDelayMs(), 1_000);

      pollShouldFail = true;
      await adapter.pollInboundOnce();
      assert.equal(adapter.getNextInboundPollDelayMs(), 10_000); // 5000 * 2^1
      await adapter.pollInboundOnce();
      assert.equal(adapter.getNextInboundPollDelayMs(), 20_000); // 5000 * 2^2

      // Recovery restores fast-poll within active window
      pollShouldFail = false;
      pollItems = [];
      await adapter.pollInboundOnce();
      assert.equal(adapter.getNextInboundPollDelayMs(), 1_000);
    } finally {
      await adapter.stop();
    }

    // 7. Never slows down when inboundPollMs < activeInboundPollMs
    const fastBaseAdapter = new FeishuAdapter({
      appId: 'cli_fast',
      appSecret: 'sec_fast',
      inboundMode: 'poll',
      defaultChatId: 'oc_fast',
      inboundPollMs: 400,
      activeInboundPollMs: 1_000,
      activePollWindowMs: 120_000,
      verificationToken: 'vtok_test',
      ackReactionEmoji: '',
      now: () => clock,
      fetchImpl,
    });
    await fastBaseAdapter.start(testAdapterContext);
    await fastBaseAdapter.send({ channel: 'feishu', conversationId: 'oc_fast', text: 'fast' });
    assert.equal(fastBaseAdapter.getNextInboundPollDelayMs(), 400);
    await fastBaseAdapter.stop();

    // 8. Webhook-only mode performs zero polling even when pollInboundOnce() is invoked
    let pollCallsInWebhookMode = 0;
    const webhookOnly = new FeishuAdapter({
      appId: 'cli_wh',
      appSecret: 'sec_wh',
      inboundMode: 'webhook',
      defaultChatId: 'oc_wh',
      verificationToken: 'vtok_test',
      fetchImpl: async () => {
        pollCallsInWebhookMode += 1;
        return jsonRes({ code: 0, data: { items: [] } });
      },
    });
    await webhookOnly.start(testAdapterContext);
    assert.equal(await webhookOnly.pollInboundOnce(), 0);
    assert.equal(pollCallsInWebhookMode, 0);
    await webhookOnly.stop();

    // 9. Env loader parses activeInboundPollMs & activePollWindowMs
    const envCfg = loadFeishuConfigFromEnv({
      LEAF_FEISHU_APP_ID: 'cli_env',
      LEAF_FEISHU_APP_SECRET: 'sec_env',
      LEAF_FEISHU_INBOUND_POLL_MS: '4000',
      LEAF_FEISHU_ACTIVE_INBOUND_POLL_MS: '750',
      LEAF_FEISHU_ACTIVE_POLL_WINDOW_MS: '90000',
    });
    assert.equal(envCfg?.inboundPollMs, 4000);
    assert.equal(envCfg?.activeInboundPollMs, 750);
    assert.equal(envCfg?.activePollWindowMs, 90_000);
  });

  it('does not consume a second queued inbound FIFO latency slot on chunk i > 0 of multi-chunk sendMarkdown without replyToExternalId', async () => {
    let clock = 1_770_010_000_000;
    let postCount = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok_chunk', expire: 7200 });
      }
      if (method === 'POST' && url.includes('/im/v1/messages')) {
        postCount += 1;
        clock += 25;
        return jsonRes({ code: 0, data: { message_id: `om_chunk_out_${postCount}` } });
      }
      throw new Error(`Unexpected ${method} URL: ${url}`);
    };

    const adapter = new FeishuAdapter({
      appId: 'cli_chunk',
      appSecret: 'sec_chunk',
      apiBase: 'https://mock.feishu.local/open-apis',
      verificationToken: 'vtok_test',
      ownerOpenId: 'ou_owner_1',
      defaultChatId: 'oc_multi',
      ackReactionEmoji: '',
      now: () => clock,
      fetchImpl,
    });

    await adapter.start({
      ...testAdapterContext,
      onInbound: async () => {
        clock += 10;
        return { inboxSeq: 1, syncSeq: 1 };
      },
    });

    try {
      // Queue TWO distinct user inbound messages in the same conversation
      const r1 = await adapter.handleWebhook(
        {},
        makeWebhookBody({
          eventId: 'evt_mc_1',
          messageId: 'om_mc_1',
          chatId: 'oc_multi',
          createTimeMs: clock - 50,
          text: 'first question',
        }),
      );
      assert.equal(r1.ok, true);
      clock += 100;
      const r2 = await adapter.handleWebhook(
        {},
        makeWebhookBody({
          eventId: 'evt_mc_2',
          messageId: 'om_mc_2',
          chatId: 'oc_multi',
          createTimeMs: clock - 50,
          text: 'second question',
        }),
      );
      assert.equal(r2.ok, true);
      assert.equal(adapter.getFirstReplyLatencySummary().pendingCount, 2);

      // Send ONE oversized markdown reply without replyToExternalId that splits into >= 3 chunks
      const longMarkdown = Array.from(
        { length: 400 },
        (_, i) => `Paragraph ${i + 1}: ${'x'.repeat(160)}`,
      ).join('\n\n');
      clock += 200;
      const receipt1 = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_multi',
        text: longMarkdown,
      });
      assert.equal(receipt1.ok, true);
      assert.ok(postCount >= 2, `expected multi-chunk post (>= 2 POSTs), got ${postCount}`);

      // Only chunk i === 0 may attribute first-reply latency; om_mc_2 MUST remain pending!
      const afterFirstReply = adapter.getFirstReplyLatencySummary();
      assert.equal(afterFirstReply.sampleCount, 1);
      assert.equal(afterFirstReply.pendingCount, 1);
      assert.equal(afterFirstReply.recentSamples[0]!.inboundExternalMessageId, 'om_mc_1');
      assert.equal(afterFirstReply.recentSamples[0]!.outboundExternalMessageId, 'om_chunk_out_1');
      assert.equal(afterFirstReply.recentSamples[0]!.matchedBy, 'conversationFifo');

      // Now send the actual reply to om_mc_2 -> consumes om_mc_2 cleanly
      clock += 300;
      const receipt2 = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_multi',
        text: 'reply to second question',
      });
      assert.equal(receipt2.ok, true);
      const afterSecondReply = adapter.getFirstReplyLatencySummary();
      assert.equal(afterSecondReply.sampleCount, 2);
      assert.equal(afterSecondReply.pendingCount, 0);
      assert.equal(afterSecondReply.recentSamples[1]!.inboundExternalMessageId, 'om_mc_2');
    } finally {
      await adapter.stop();
    }
  });

  it('normalizes webhook create_time (seconds or ms) into millisecond receivedAt matching poller parity', async () => {
    const fixedNow = 1_770_020_000_123;
    const inbounds: ImInboundMessage[] = [];

    const adapter = new FeishuAdapter({
      appId: 'cli_ts',
      appSecret: 'sec_ts',
      apiBase: 'https://mock.feishu.local/open-apis',
      verificationToken: 'vtok_test',
      ownerOpenId: 'ou_owner_1',
      ackReactionEmoji: '',
      now: () => fixedNow,
      fetchImpl: async () => jsonRes({ code: 0, tenant_access_token: 'tok_ts', expire: 7200 }),
    });

    await adapter.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        inbounds.push(msg);
        return { inboxSeq: inbounds.length, syncSeq: inbounds.length };
      },
    });

    try {
      // 10-digit Unix seconds create_time -> normalized to 13-digit ms (matching poller.ts)
      const secRes = await adapter.handleWebhook(
        {},
        makeWebhookBody({
          eventId: 'evt_ts_sec',
          messageId: 'om_ts_sec',
          chatId: 'oc_ts',
          createTimeMs: 1_770_019_999,
          text: 'seconds timestamp',
        }),
      );
      assert.equal(secRes.ok, true);
      assert.equal(inbounds[0]!.receivedAt, 1_770_019_999_000);

      // 13-digit ms create_time -> preserved as floored ms
      const msRes = await adapter.handleWebhook(
        {},
        makeWebhookBody({
          eventId: 'evt_ts_ms',
          messageId: 'om_ts_ms',
          chatId: 'oc_ts',
          createTimeMs: 1_770_019_999_456,
          text: 'ms timestamp',
        }),
      );
      assert.equal(msRes.ok, true);
      assert.equal(inbounds[1]!.receivedAt, 1_770_019_999_456);

      // Missing header.create_time fails closed in plain token mode.
      const missingRes = await adapter.handleWebhook(
        {},
        makeWebhookBody({
          eventId: 'evt_ts_missing',
          messageId: 'om_ts_missing',
          chatId: 'oc_ts',
          text: 'no timestamp',
          headerCreateTime: null,
        }),
      );
      assert.equal(missingRes.status, 401);
      assert.equal(inbounds.length, 2);
    } finally {
      await adapter.stop();
    }
  });
});
