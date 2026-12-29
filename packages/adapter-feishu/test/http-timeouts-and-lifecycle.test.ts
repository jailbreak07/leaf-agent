import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { GatewayRoStore, ImInboundMessage, WireIssue, WireSyncAction } from '../../gateway/src/index.ts';
import {
  DEFAULT_MEDIA_UPLOAD_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_RESOURCE_DOWNLOAD_TIMEOUT_MS,
  FeishuAdapter,
  FeishuApiClient,
  FeishuApiError,
  loadFeishuConfigFromEnv,
} from '../src/index.ts';
import { FeishuAlertChannel } from '../src/alerts.ts';
import { DEFAULT_DEDUP_TTL_MS, resolveFeishuConfig } from '../src/config.ts';
import { computeFeishuSignature } from '../src/webhook-security.ts';
import {
  SAMPLE_PNG,
  createTmpTracker,
  jsonRes,
  makeHangingJsonBodyResponse,
  makeSignalAwareHang,
  testAdapterContext,
  waitFor,
} from './helpers.ts';

const tmp = createTmpTracker();
const mkTmp = tmp.mkTmp;
afterEach(() => tmp.cleanup());

describe('Feishu HTTP request timeouts, AbortSignal composition, and lock recovery', () => {
  it('parses and resolves requestTimeoutMs and mediaUploadTimeoutMs with safe defaults', () => {
    const defaults = resolveFeishuConfig({ appId: 'cli_1', appSecret: 'sec_1' });
    assert.equal(defaults.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
    assert.equal(defaults.mediaUploadTimeoutMs, DEFAULT_MEDIA_UPLOAD_TIMEOUT_MS);
    assert.equal(defaults.dedupTtlMs, 28_800_000);
    assert.equal(DEFAULT_DEDUP_TTL_MS, 28_800_000);

    const fromEnv = loadFeishuConfigFromEnv({
      LEAF_FEISHU_APP_ID: 'cli_env',
      LEAF_FEISHU_APP_SECRET: 'sec_env',
      LEAF_FEISHU_REQUEST_TIMEOUT_MS: '4500',
      LEAF_FEISHU_MEDIA_UPLOAD_TIMEOUT_MS: '12000',
    });
    assert.ok(fromEnv);
    assert.equal(fromEnv.requestTimeoutMs, 4500);
    assert.equal(fromEnv.mediaUploadTimeoutMs, 12000);

    // Non-positive values fall back to defaults rather than clamping to 10ms
    const invalid = resolveFeishuConfig({
      appId: 'cli_1',
      appSecret: 'sec_1',
      requestTimeoutMs: 0,
      mediaUploadTimeoutMs: -5,
    });
    assert.equal(invalid.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
    assert.equal(invalid.mediaUploadTimeoutMs, DEFAULT_MEDIA_UPLOAD_TIMEOUT_MS);
  });

  it('default 8h dedupTtlMs deduplicates signed Feishu webhook retries across the full ~7.1h retry tail', async () => {
    let nowMs = 1_700_000_000_000;
    const dispatched: ImInboundMessage[] = [];
    const encryptKey = 'enc_i5311_8h_dedup';
    const adapter = new FeishuAdapter({
      appId: 'cli_i5311',
      appSecret: 'sec_i5311',
      encryptKey,
      verificationToken: 'vtok_i5311',
      ownerOpenId: 'ou_owner_i5311',
      ackReactionEmoji: '',
      now: () => nowMs,
    });
    await adapter.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        dispatched.push(msg);
        return { inboxSeq: dispatched.length, syncSeq: dispatched.length };
      },
    });
    try {
      const originalCreateMs = nowMs;
      const body = JSON.stringify({
        schema: '2.0',
        header: {
          event_id: 'evt_i5311_tail_1',
          event_type: 'im.message.receive_v1',
          create_time: String(originalCreateMs),
          token: 'vtok_i5311',
        },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_i5311' } },
          message: {
            message_id: 'om_i5311_tail_1',
            chat_id: 'oc_i5311_dm',
            chat_type: 'p2p',
            message_type: 'text',
            content: JSON.stringify({ text: 'hello retry tail' }),
          },
        },
      });
      const deliverSigned = async (nonce: string) => {
        const tsSec = String(Math.floor(nowMs / 1000));
        const sig = computeFeishuSignature(tsSec, nonce, encryptKey, body);
        return await adapter.handleWebhook(
          {
            'x-lark-request-timestamp': tsSec,
            'x-lark-request-nonce': nonce,
            'x-lark-signature': sig,
          },
          body,
        );
      };

      const first = await deliverSigned('n0');
      assert.equal(first.status, 200);
      assert.equal(first.deduplicated, undefined);
      assert.equal(dispatched.length, 1);

      // Simulate Feishu's 15s + 5m + 1h + 6h (~7.1h = 25,575s) retry tail up to 7.5h (27,000,000ms)
      for (const [idx, elapsedMs] of [3_600_001, 25_575_000, 27_000_000].entries()) {
        nowMs = originalCreateMs + elapsedMs;
        const retry = await deliverSigned(`n_retry_${idx}`);
        assert.equal(retry.status, 200);
        assert.equal(retry.deduplicated, true, `expected retry at +${elapsedMs}ms to remain deduplicated`);
        assert.equal(dispatched.length, 1);
      }
    } finally {
      await adapter.stop();
    }
  });

  it('getTenantAccessToken times out on hung fetch (signal-aware, signal-ignoring, and stalled body), clears inflightToken, and recovers', async () => {
    let mode: 'hang-signal' | 'hang-ignore' | 'hang-body' | 'ok' = 'hang-signal';
    let tokenCalls = 0;
    let observedSignalAborted = false;

    const fetchImpl: typeof fetch = async (_input, init) => {
      tokenCalls += 1;
      assert.ok(init?.signal instanceof AbortSignal, 'getTenantAccessToken must pass AbortSignal to fetchImpl');
      if (mode === 'hang-signal') {
        return makeSignalAwareHang(init.signal, () => {
          observedSignalAborted = true;
        });
      }
      if (mode === 'hang-ignore') {
        return new Promise<Response>(() => {});
      }
      if (mode === 'hang-body') {
        return makeHangingJsonBodyResponse();
      }
      return jsonRes({ code: 0, tenant_access_token: `tok-${tokenCalls}`, expire: 7200 });
    };

    const client = new FeishuApiClient(
      resolveFeishuConfig({
        appId: 'cli_1',
        appSecret: 'sec_1',
        requestTimeoutMs: 50,
        fetchImpl,
      }),
    );

    // 1. Concurrent callers coalesced on hung signal-aware fetch both fail with FEISHU_TIMEOUT
    const [r1, r2] = await Promise.allSettled([
      client.getTenantAccessToken(),
      client.getTenantAccessToken(),
    ]);
    assert.equal(tokenCalls, 1, 'concurrent callers must coalesce onto a single inflight token request');
    assert.equal(observedSignalAborted, true, 'timeout must abort signal passed to fetchImpl');
    for (const r of [r1, r2]) {
      assert.equal(r.status, 'rejected');
      assert.ok(r.reason instanceof FeishuApiError);
      assert.equal(r.reason.code, 'FEISHU_TIMEOUT');
      assert.equal(r.reason.retryable, true);
    }

    // 2. Hung fetch that ignores init.signal STILL times out and releases inflightToken
    mode = 'hang-ignore';
    await assert.rejects(
      () => client.getTenantAccessToken(),
      (err: unknown) => err instanceof FeishuApiError && err.code === 'FEISHU_TIMEOUT' && err.retryable === true,
    );
    assert.equal(tokenCalls, 2);

    // 3. Stalled response body after HTTP 200 headers times out and releases inflightToken
    mode = 'hang-body';
    await assert.rejects(
      () => client.getTenantAccessToken(),
      (err: unknown) => err instanceof FeishuApiError && err.code === 'FEISHU_TIMEOUT' && err.retryable === true,
    );
    assert.equal(tokenCalls, 3);

    // 4. Subsequent call recovers cleanly and caches token
    mode = 'ok';
    const tok = await client.getTenantAccessToken();
    assert.equal(tok, 'tok-4');
    assert.equal(tokenCalls, 4);
    assert.equal(await client.getTenantAccessToken(), 'tok-4');
    assert.equal(tokenCalls, 4, 'recovered token must be cached');
  });

  it('getTenantAccessToken composes external AbortSignal without killing shared inflight fetch for other waiters', async () => {
    let tokenCalls = 0;
    let firstFetchAborted = false;
    let resolveSecondFetch!: (res: Response) => void;

    const fetchImpl: typeof fetch = async (_input, init) => {
      tokenCalls += 1;
      if (tokenCalls === 1) {
        return makeSignalAwareHang(init?.signal, () => {
          firstFetchAborted = true;
        });
      }
      return new Promise<Response>((resolve, reject) => {
        resolveSecondFetch = resolve;
        init?.signal?.addEventListener(
          'abort',
          () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true },
        );
      });
    };

    const client = new FeishuApiClient(
      resolveFeishuConfig({
        appId: 'cli_1',
        appSecret: 'sec_1',
        requestTimeoutMs: 5000,
        fetchImpl,
      }),
    );

    // Single waiter with external signal: aborting immediately aborts underlying fetch & releases inflightToken
    const ac1 = new AbortController();
    const p1 = client.getTenantAccessToken(false, { signal: ac1.signal });
    setTimeout(() => ac1.abort(), 20);
    await assert.rejects(
      () => p1,
      (err: unknown) => err instanceof FeishuApiError && err.code === 'FEISHU_ABORTED' && err.retryable === false,
    );
    assert.equal(firstFetchAborted, true, 'sole waiter abort must abort underlying fetchImpl signal');

    // Two concurrent waiters sharing inflightToken: aborting caller A must NOT abort caller B
    const acA = new AbortController();
    const callerA = client.getTenantAccessToken(false, { signal: acA.signal });
    const callerB = client.getTenantAccessToken(false);
    assert.equal(tokenCalls, 2);

    acA.abort();
    await assert.rejects(
      () => callerA,
      (err: unknown) => err instanceof FeishuApiError && err.code === 'FEISHU_ABORTED',
    );

    resolveSecondFetch(jsonRes({ code: 0, tenant_access_token: 'tok-shared-ok', expire: 7200 }));
    assert.equal(await callerB, 'tok-shared-ok');
  });

  it('fetchMessagesPage enforces timeout and external AbortSignal without swallowing timeout as non-JSON', async () => {
    let mode: 'hang-ignore' | 'hang-body' | 'hang-signal' | 'ok' = 'hang-ignore';
    let msgSignalAborted = false;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-1', expire: 7200 });
      }
      assert.ok(init?.signal instanceof AbortSignal, 'fetchMessagesPage must pass AbortSignal to fetchImpl');
      if (mode === 'hang-ignore') {
        return new Promise<Response>(() => {});
      }
      if (mode === 'hang-body') {
        return makeHangingJsonBodyResponse();
      }
      if (mode === 'hang-signal') {
        return makeSignalAwareHang(init.signal, () => {
          msgSignalAborted = true;
        });
      }
      return jsonRes({ code: 0, data: { items: [], has_more: false } });
    };

    const client = new FeishuApiClient(
      resolveFeishuConfig({
        appId: 'cli_1',
        appSecret: 'sec_1',
        requestTimeoutMs: 50,
        fetchImpl,
      }),
    );

    await assert.rejects(
      () => client.fetchMessagesPage('oc_1', 1000, false),
      (err: unknown) => err instanceof FeishuApiError && err.code === 'FEISHU_TIMEOUT' && err.retryable === true,
    );

    mode = 'hang-body';
    await assert.rejects(
      () => client.fetchMessagesPage('oc_1', 1000, false),
      (err: unknown) => err instanceof FeishuApiError && err.code === 'FEISHU_TIMEOUT' && err.retryable === true,
    );

    mode = 'hang-signal';
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(
      () => client.fetchMessagesPage('oc_1', 1000, false, undefined, { timeoutMs: 5000, signal: ac.signal }),
      (err: unknown) => err instanceof FeishuApiError && err.code === 'FEISHU_ABORTED' && err.retryable === false,
    );
    assert.equal(msgSignalAborted, true);

    mode = 'ok';
    const okPage = await client.fetchMessagesPage('oc_1', 1000, false);
    assert.equal(okPage.data.code, 0);
  });

  it('postMessage returns retryable FEISHU_TIMEOUT on hung token or send fetch, supports external AbortSignal, and recovers next outbound send', async () => {
    let phase: 'hang-token' | 'hang-send' | 'hang-signal' | 'ok' = 'hang-token';
    let tokenAttempts = 0;
    let sendAttempts = 0;
    let sendAborted = false;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        tokenAttempts += 1;
        if (phase === 'hang-token') {
          return new Promise<Response>(() => {});
        }
        return jsonRes({ code: 0, tenant_access_token: `tok-${tokenAttempts}`, expire: 7200 });
      }
      sendAttempts += 1;
      assert.ok(init?.signal instanceof AbortSignal, 'postMessage must pass AbortSignal to fetchImpl');
      if (phase === 'hang-send') {
        return new Promise<Response>(() => {});
      }
      if (phase === 'hang-signal') {
        return makeSignalAwareHang(init.signal, () => {
          sendAborted = true;
        });
      }
      return jsonRes({ code: 0, data: { message_id: `om_ok_${sendAttempts}` } });
    };

    const adapter = new FeishuAdapter({
      appId: 'cli_1',
      appSecret: 'sec_1',
      defaultChatId: 'oc_chat_1',
      requestTimeoutMs: 50,
      fetchImpl,
    });

    // 1. Token hang -> postMessage returns retryable FEISHU_TIMEOUT and frees inflightToken
    const rTokenTimeout = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text: 'msg 1',
    });
    assert.equal(rTokenTimeout.ok, false);
    assert.equal(rTokenTimeout.error?.code, 'FEISHU_TIMEOUT');
    assert.equal(rTokenTimeout.error?.retryable, true);

    // 2. Send endpoint hang -> returns retryable FEISHU_TIMEOUT so outbound queue can advance/retry
    phase = 'hang-send';
    const rSendTimeout = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text: 'msg 2',
    });
    assert.equal(rSendTimeout.ok, false);
    assert.equal(rSendTimeout.error?.code, 'FEISHU_TIMEOUT');
    assert.equal(rSendTimeout.error?.retryable, true);

    // 3. External signal abort -> returns non-retryable FEISHU_ABORTED
    phase = 'hang-signal';
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    const rAborted = await adapter.sendText('oc_chat_1', 'msg 3', { timeoutMs: 5000, signal: ac.signal });
    assert.equal(rAborted.ok, false);
    assert.equal(rAborted.error?.code, 'FEISHU_ABORTED');
    assert.equal(rAborted.error?.retryable, false);
    assert.equal(sendAborted, true);

    // 4. Subsequent outbound send recovers cleanly
    phase = 'ok';
    const rOk = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text: 'msg 4 recovered',
    });
    assert.equal(rOk.ok, true);
    assert.ok(rOk.externalMessageId?.startsWith('om_ok_'));
  });

  it('postFeishuMultipart (uploadImage & uploadFile) enforces timeout and external AbortSignal and recovers cleanly', async () => {
    const dir = mkTmp('leaf-i4084-upload-');
    const imgPath = path.join(dir, 'sample.png');
    const filePath = path.join(dir, 'notes.txt');
    fs.writeFileSync(imgPath, SAMPLE_PNG);
    fs.writeFileSync(filePath, 'hello feishu');

    let mode: 'hang-ignore' | 'hang-signal' | 'ok' = 'hang-ignore';
    let uploadSignalAborted = false;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-upload', expire: 7200 });
      }
      assert.ok(init?.signal instanceof AbortSignal, 'postFeishuMultipart must pass AbortSignal to fetchImpl');
      if (mode === 'hang-ignore') {
        return new Promise<Response>(() => {});
      }
      if (mode === 'hang-signal') {
        return makeSignalAwareHang(init.signal, () => {
          uploadSignalAborted = true;
        });
      }
      if (url.includes('/im/v1/images')) {
        return jsonRes({ code: 0, data: { image_key: 'img_recovered' } });
      }
      if (url.includes('/im/v1/files')) {
        return jsonRes({ code: 0, data: { file_key: 'file_recovered' } });
      }
      return jsonRes({ code: 0, data: { message_id: 'om_media_1' } });
    };

    const adapter = new FeishuAdapter({
      appId: 'cli_1',
      appSecret: 'sec_1',
      uploadRoots: [dir],
      requestTimeoutMs: 50,
      mediaUploadTimeoutMs: 50,
      fetchImpl,
    });

    // Hung uploadImage -> FeishuApiError('FEISHU_TIMEOUT', retryable: true)
    await assert.rejects(
      () => adapter.uploadImage(imgPath),
      (err: unknown) => err instanceof FeishuApiError && err.code === 'FEISHU_TIMEOUT' && err.retryable === true,
    );

    // Hung sendFile -> ImDeliveryReceipt with FEISHU_TIMEOUT & retryable: true
    const fileReceipt = await adapter.sendFile('oc_chat_1', { filePath });
    assert.equal(fileReceipt.ok, false);
    assert.equal(fileReceipt.error?.code, 'FEISHU_TIMEOUT');
    assert.equal(fileReceipt.error?.retryable, true);

    // External signal abort on uploadFile
    mode = 'hang-signal';
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(
      () => adapter.uploadFile(filePath, undefined, undefined, { timeoutMs: 5000, signal: ac.signal }),
      (err: unknown) => err instanceof FeishuApiError && err.code === 'FEISHU_ABORTED' && err.retryable === false,
    );
    assert.equal(uploadSignalAborted, true);

    // Recovers once upstream responds
    mode = 'ok';
    assert.equal(await adapter.uploadImage(imgPath), 'img_recovered');
    assert.equal(await adapter.uploadFile(filePath), 'file_recovered');
  });

  it('alertWebhook honors default requestTimeoutMs, times out cleanly, and falls back to alertChatId', async () => {
    let webhookAborted = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('https://alert.example.test/hook')) {
        assert.ok(init?.signal instanceof AbortSignal, 'alert webhook must receive AbortSignal');
        return makeSignalAwareHang(init.signal, () => {
          webhookAborted = true;
        });
      }
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-alert', expire: 7200 });
      }
      return jsonRes({ code: 0, data: { message_id: 'om_alert_fallback' } });
    };

    const adapter = new FeishuAdapter({
      appId: 'cli_1',
      appSecret: 'sec_1',
      requestTimeoutMs: 50,
      alertWebhookUrl: 'https://alert.example.test/hook',
      alertChatId: 'oc_alert_chat',
      fetchImpl,
    });

    const alertRes = await adapter.sendSystemAlert({
      severity: 'error',
      source: 'test',
      title: 'hung webhook fallback',
    });
    assert.equal(webhookAborted, true);
    assert.equal(alertRes.ok, true);
    assert.equal(alertRes.target, 'chat_id');
    assert.equal(alertRes.externalMessageId, 'om_alert_fallback');
  });

  it('inbound polling recovers automatically after hung token & poll fetches, marks health degraded after 3 timeouts, and stop() aborts hung poll promptly', async () => {
    let phase: 'hang-token' | 'hang-poll' | 'ok' = 'hang-token';
    let tokenCalls = 0;
    let pollCalls = 0;
    const received: ImInboundMessage[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        tokenCalls += 1;
        if (phase === 'hang-token') {
          return new Promise<Response>(() => {});
        }
        return jsonRes({ code: 0, tenant_access_token: `tok-poll-${tokenCalls}`, expire: 7200 });
      }
      if (url.includes('/im/v1/chats/')) {
        return jsonRes({ code: 0, data: { chat_mode: 'p2p' } });
      }
      if (url.includes('/im/v1/messages?')) {
        pollCalls += 1;
        if (phase === 'hang-poll') {
          return makeSignalAwareHang(init?.signal);
        }
        return jsonRes({
          code: 0,
          data: {
            has_more: false,
            items: [
              {
                message_id: 'om_recovered_1',
                create_time: '1700000105000',
                chat_id: 'oc_poll_chat',
                msg_type: 'text',
                sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
                body: { content: JSON.stringify({ text: 'hello after recovery' }) },
              },
            ],
          },
        });
      }
      return jsonRes({ code: 0, data: {} });
    };

    const adapter = new FeishuAdapter({
      appId: 'cli_1',
      appSecret: 'sec_1',
      ownerOpenId: 'ou_owner_1',
      defaultChatId: 'oc_poll_chat',
      inboundMode: 'poll',
      inboundPollMs: 25,
      inboundMaxBackoffMs: 50,
      inboundInitialStartTimeSec: 1700000100,
      requestTimeoutMs: 40,
      ackReactionEmoji: '',
      fetchImpl,
    });

    await adapter.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        received.push(msg);
        return { inboxSeq: 1, syncSeq: 1 };
      },
    });

    try {
      // Wait for at least 1 hung token timeout, then switch to hung poll fetch so both failure paths are exercised
      await waitFor(() => tokenCalls >= 1 && Boolean(adapter.health().detail), 2000);
      assert.match(adapter.health().detail ?? '', /timed out/i);

      phase = 'hang-poll';
      // Scheduled polling must continue running and reach degraded status after 3 consecutive errors
      await waitFor(() => adapter.health().status === 'degraded' && pollCalls >= 2, 2500);
      assert.equal(adapter.health().status, 'degraded');

      // Recover upstream -> scheduleInboundPoll() must automatically pick up message and restore 'ready'
      phase = 'ok';
      await waitFor(() => received.length === 1 && adapter.health().status === 'ready', 2500);
      assert.equal(received[0]!.externalMessageId, 'om_recovered_1');
      assert.equal(received[0]!.text, 'hello after recovery');
      assert.equal(adapter.health().status, 'ready');
    } finally {
      await adapter.stop();
    }

    // Verify stop() aborts an actively hung poll HTTP request immediately (does not wait 10s requestTimeoutMs)
    let pollRequestStarted!: () => void;
    const pollEntered = new Promise<void>((r) => {
      pollRequestStarted = r;
    });
    let stopAbortedFetch = false;

    const adapter2 = new FeishuAdapter({
      appId: 'cli_1',
      appSecret: 'sec_1',
      ownerOpenId: 'ou_owner_1',
      defaultChatId: 'oc_poll_chat',
      inboundMode: 'poll',
      inboundPollMs: 60_000,
      requestTimeoutMs: 10_000,
      ackReactionEmoji: '',
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.includes('/auth/v3/tenant_access_token/internal')) {
          return jsonRes({ code: 0, tenant_access_token: 'tok-stop-test', expire: 7200 });
        }
        pollRequestStarted();
        return makeSignalAwareHang(init?.signal, () => {
          stopAbortedFetch = true;
        });
      },
    });

    await adapter2.start({
      ...testAdapterContext,
      onInbound: async () => ({ inboxSeq: 1, syncSeq: 1 }),
    });
    const inFlightPoll = adapter2.pollInboundOnce();
    await pollEntered;

    const t0 = Date.now();
    await adapter2.stop();
    await inFlightPoll;
    assert.equal(stopAbortedFetch, true, 'adapter.stop() must abort in-flight poll HTTP request');
    assert.ok(Date.now() - t0 < 1500, 'adapter.stop() must return promptly instead of waiting for 10s timeout');
  });
});

describe('FeishuAdapter.stop() aborts hung resource downloads and sync reminder card sends in milliseconds', () => {
  it('1. stop() immediately aborts hung downloadMessageResource in buildInboundContent, skips subsequent messages in poll loop, and releases dedup', async () => {
    const dir = mkTmp('leaf-i4202-feishu-dl-');
    let resourceDownloadStarted!: () => void;
    const downloadStartedPromise = new Promise<void>((r) => { resourceDownloadStarted = r; });
    let downloadSignalAborted = false;
    let resourceFetchCount = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-i4202-dl', expire: 7200 });
      }
      if (url.includes('/im/v1/messages?')) {
        return jsonRes({
          code: 0,
          data: {
            has_more: false,
            items: [
              {
                message_id: 'om_dl_1',
                chat_id: 'oc_i4202_chat',
                chat_type: 'p2p',
                msg_type: 'file',
                create_time: '1750000100000',
                sender: { sender_type: 'user', id: 'ou_owner_1', sender_id: { open_id: 'ou_owner_1' } },
                body: { content: JSON.stringify({ file_key: 'file_hung_1', file_name: 'big.pdf' }) },
              },
              {
                message_id: 'om_dl_2',
                chat_id: 'oc_i4202_chat',
                chat_type: 'p2p',
                msg_type: 'text',
                create_time: '1750000200000',
                sender: { sender_type: 'user', id: 'ou_owner_1', sender_id: { open_id: 'ou_owner_1' } },
                body: { content: JSON.stringify({ text: 'second message must not be processed after abort' }) },
              },
            ],
          },
        });
      }
      if (url.includes('/resources/file_hung_1')) {
        resourceFetchCount += 1;
        assert.ok(init?.signal instanceof AbortSignal, 'downloadMessageResource must receive AbortSignal from FeishuAdapter');
        resourceDownloadStarted();
        return makeSignalAwareHang(init.signal, () => {
          downloadSignalAborted = true;
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const delivered: ImInboundMessage[] = [];
    const adapter = new FeishuAdapter({
      appId: 'cli_i4202',
      appSecret: 'sec_i4202',
      defaultChatId: 'oc_i4202_chat',
      ownerOpenId: 'ou_owner_1',
      inboundMode: 'poll',
      inboundPollMs: 60_000,
      inboundInitialStartTimeSec: 1_750_000_000,
      resourceDownloadTimeoutMs: 60_000,
      requestTimeoutMs: 60_000,
      attachmentsDir: dir,
      ackReactionEmoji: '',
      fetchImpl,
      log: () => {},
    });

    await adapter.start({
      ...testAdapterContext,
      onInbound: async (msg) => {
        delivered.push(msg);
        return { inboxSeq: delivered.length, syncSeq: delivered.length };
      },
    });

    const pollPromise = adapter.pollInboundOnce();
    await downloadStartedPromise;

    const t0 = Date.now();
    await adapter.stop();
    const stopElapsedMs = Date.now() - t0;
    const count = await pollPromise;

    assert.equal(resourceFetchCount, 1);
    assert.equal(downloadSignalAborted, true, 'stop() must abort lifecycle signal passed to downloadMessageResource');
    assert.ok(stopElapsedMs < 500, `stop() must abort hung download in milliseconds, took ${stopElapsedMs}ms`);
    assert.equal(count, 0);
    assert.equal(delivered.length, 0, 'Aborted download must not dispatch corrupted message or process later messages');
    assert.equal(
      adapter.getInboundStartTimeSec(),
      1_750_000_000,
      'Inbound cursor must not advance past aborted messages',
    );
  });

  it('2. stop() immediately aborts hung sendCard() during pollSyncOnce(), preserves syncCursor, and skips remaining actions', async () => {
    let cardSendStarted!: () => void;
    const cardStartedPromise = new Promise<void>((r) => { cardSendStarted = r; });
    let cardSignalAborted = false;
    let cardFetchCount = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return jsonRes({ code: 0, tenant_access_token: 'tok-i4202-sync', expire: 7200 });
      }
      if (url.includes('/im/v1/messages?receive_id_type=')) {
        cardFetchCount += 1;
        assert.ok(init?.signal instanceof AbortSignal, 'pollSyncOnce sendCard must receive AbortSignal');
        cardSendStarted();
        return makeSignalAwareHang(init.signal, () => {
          cardSignalAborted = true;
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const actions: WireSyncAction[] = [
      { seq: 11, entity_type: 'issue', entity_id: 'I9001', op: 'upsert', payload: {}, ts: Date.now() },
      { seq: 12, entity_type: 'issue', entity_id: 'I9002', op: 'upsert', payload: {}, ts: Date.now() },
    ];
    const issues = new Map<string, WireIssue>([
      ['I9001', { id: 'I9001', num: 9001, title: 'Needs Owner Decision 1', status: 'doing', state: 'open', assignee_id: 'agent1', priority: 1 } as WireIssue],
      ['I9002', { id: 'I9002', num: 9002, title: 'Needs Owner Decision 2', status: 'doing', state: 'open', assignee_id: 'agent1', priority: 1 } as WireIssue],
    ]);

    const mockRoStore = {
      getLatestSyncSeq: () => 10,
      getSync: (cursor: number) => ({
        actions: actions.filter((a) => a.seq > cursor),
        hasMore: false,
      }),
      getIssueById: (id: string) => issues.get(id) ?? null,
      listIssueOwnerRequests: (issueId: string) =>
        issueId === 'I9001'
          ? [{ inboxSeq: 501, requestRef: 'Q1', requestNum: 1, senderId: 'worker-1', summary: 'Approve?' }]
          : issueId === 'I9002'
            ? [{ inboxSeq: 502, requestRef: 'Q1', requestNum: 1, senderId: 'worker-2', summary: 'Approve 2?' }]
            : [],
    } as unknown as GatewayRoStore;

    const adapter = new FeishuAdapter({
      appId: 'cli_i4202',
      appSecret: 'sec_i4202',
      defaultChatId: 'oc_i4202_sync',
      ownerOpenId: 'ou_owner_1',
      inboundMode: 'webhook',
      syncPollMs: 60_000,
      requestTimeoutMs: 60_000,
      fetchImpl,
      log: () => {},
    });

    adapter.attachSyncWatcher(mockRoStore, { initialSeq: 10 });
    await adapter.start(testAdapterContext);

    const syncPromise = adapter.pollSyncOnce();
    await cardStartedPromise;

    const t0 = Date.now();
    await adapter.stop();
    const stopElapsedMs = Date.now() - t0;
    const pushed = await syncPromise;

    assert.equal(cardFetchCount, 1, 'Must abort first card send and never start second card send');
    assert.equal(cardSignalAborted, true, 'stop() must abort lifecycle signal passed to pollSyncOnce sendCard');
    assert.ok(stopElapsedMs < 500, `stop() must abort hung sync card push in milliseconds, took ${stopElapsedMs}ms`);
    assert.equal(pushed, 0);
    assert.equal(
      adapter.getSyncCursor(),
      10,
      'syncCursor must NOT advance past an aborted reminder card push',
    );
  });

  it('3. ignores retired need_approval / meta.approval / owner_signal=needs_decision when openRequests is empty and advances syncCursor without sending cards', async () => {
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error('Must not send any Feishu card when openRequests is empty');
    };

    const mockRoStore = {
      getLatestSyncSeq: () => 20,
      getSync: (cursor: number) => ({
        actions: cursor < 21
          ? [{ seq: 21, entity_type: 'issue', entity_id: 'I9003', op: 'upsert', payload: {}, ts: Date.now() }]
          : [],
        hasMore: false,
      }),
      getIssueById: (id: string) =>
        id === 'I9003'
          ? ({
              id: 'I9003',
              num: 9003,
              title: 'Legacy Signal Row Without Owner Request',
              status: 'todo',
              state: 'open',
              assignee_id: 'user',
              need_approval: true,
              owner_signal: 'needs_decision',
              meta: { approval: 'pending', requiresApproval: true },
            } as unknown as WireIssue)
          : null,
      listIssueOwnerRequests: () => [],
    } as unknown as GatewayRoStore;

    const adapter = new FeishuAdapter({
      appId: 'cli_i4202',
      appSecret: 'sec_i4202',
      defaultChatId: 'oc_i4202_sync2',
      ownerOpenId: 'ou_owner_1',
      inboundMode: 'webhook',
      syncPollMs: 60_000,
      requestTimeoutMs: 60_000,
      fetchImpl,
      log: () => {},
    });

    adapter.attachSyncWatcher(mockRoStore, { initialSeq: 20 });
    await adapter.start(testAdapterContext);
    try {
      const pushed = await adapter.pollSyncOnce();
      assert.equal(pushed, 0);
      assert.equal(fetchCalls, 0);
      assert.equal(adapter.getSyncCursor(), 21);
    } finally {
      await adapter.stop();
    }
  });
});
