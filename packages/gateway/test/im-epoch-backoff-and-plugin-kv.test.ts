import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { FeishuAdapter, feishuControlPlugin } from '../../adapter-feishu/src/index.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { GatewayRoStore, GatewayServer, type ImDeliveryReceipt, ImStateStore, type OutboundChannelAdapter, OutboundDispatcher } from '../src/index.ts';
import { handleWebhookError } from '../src/routes/context.ts';
import { createStubKernelBridge } from './helpers/bridge.ts';

describe('Gateway IM reliability fixes (F-02 Retry-After & F-03 workspace db_epoch reset/import)', () => {
  it('F-02: OutboundDispatcher honors Retry-After > maxBackoffMs (up to 300s cap) and never lets small Retry-After undercut exponential backoff', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-outbound-retry-after-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    let now = 1_700_000_000_000;
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(
          `INSERT INTO inbox (seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
           VALUES (1, 'user', 'agent1', 'message', NULL, ?, 'now', ?, ?)`,
        )
        .run(JSON.stringify({ channel: 'feishu', conversationId: 'oc_1', text: 'hello' }), now - 1000, now - 1000);
    });
    const store = new GatewayRoStore({ dbPath, tracesDir });
    t.after(() => {
      try { store.close(); } catch { /* ignore */ }
      try { kdb.close(); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const drained: number[] = [];
    const logs: Array<Record<string, unknown>> = [];
    let nextReceipt: () => ImDeliveryReceipt = () => ({
      ok: true,
      channel: 'feishu',
      externalMessageId: 'om_ok',
      deliveredAt: now,
    });

    const mockAdapter: OutboundChannelAdapter = {
      channel: 'feishu',
      displayName: 'Mock Feishu',
      send: async () => nextReceipt(),
    };
    const dispatcher = new OutboundDispatcher({
      store,
      bridge: createStubKernelBridge({
        drainInbox: async (seqs: number[]) => {
          drained.push(...seqs);
          kdb.inTransaction(() => {
            for (const seq of seqs) {
              kdb.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(now, seq);
            }
          });
          return { drained: seqs.length, syncSeq: 1 };
        },
      }),
      outboundAdapters: [mockAdapter],
      baseBackoffMs: 1_000,
      maxBackoffMs: 30_000,
      now: () => now,
      log: (e) => logs.push(e),
    });

    const lastFailureDelay = (): number =>
      Number(logs.findLast((e) => e.event === 'gateway.outbound.failed')?.nextRetryMs);

    // 1. Attempt 1 (exp backoff = 1s) with Retry-After = 60s -> MUST wait full 60s (not truncated to 30s!)
    nextReceipt = () => ({
      ok: false,
      channel: 'feishu',
      deliveredAt: now,
      error: { code: 'FEISHU_429', message: 'rate limited', retryable: true, retryAfterMs: 60_000 },
    });
    assert.equal(await dispatcher.pollOnce(), 0);
    assert.equal(lastFailureDelay(), 60_000);

    // At +35s (< 60s), row is still in backoff and not prematurely retried
    let sendCount = 0;
    nextReceipt = () => {
      sendCount += 1;
      return {
        ok: false,
        channel: 'feishu',
        deliveredAt: now,
        error: { code: 'FEISHU_99991400', message: 'freq limit', retryable: true, retryAfterMs: 500 },
      };
    };
    now += 35_000;
    assert.equal(await dispatcher.pollOnce(), 0);
    assert.equal(sendCount, 0, 'must not retry before 60s Retry-After expires');

    // 2. At +60s: Attempt 2 (exp backoff = 2_000ms) with tiny Retry-After = 500ms -> MUST wait 2_000ms (not undercut to 500ms!)
    now += 25_000;
    assert.equal(await dispatcher.pollOnce(), 0);
    assert.equal(sendCount, 1);
    assert.equal(lastFailureDelay(), 2_000);

    // 3. Attempt 3 (exp backoff = 4_000ms) with Retry-After = 0ms -> MUST wait 4_000ms
    nextReceipt = () => ({
      ok: false,
      channel: 'feishu',
      deliveredAt: now,
      error: { code: 'FEISHU_11232', message: 'freq limit', retryable: true, retryAfterMs: 0 },
    });
    now += 2_000;
    assert.equal(await dispatcher.pollOnce(), 0);
    assert.equal(lastFailureDelay(), 4_000);

    // 4. Extreme Retry-After (e.g. 999s) is bounded at 300s cap, then recovers and drains
    nextReceipt = () => ({
      ok: false,
      channel: 'feishu',
      deliveredAt: now,
      error: { code: 'FEISHU_429', message: 'cooldown', retryable: true, retryAfterMs: 999_000 },
    });
    now += 4_000;
    assert.equal(await dispatcher.pollOnce(), 0);
    assert.equal(lastFailureDelay(), 300_000);

    nextReceipt = () => ({
      ok: true,
      channel: 'feishu',
      externalMessageId: 'om_recovered',
      deliveredAt: now,
    });
    now += 300_000;
    assert.equal(await dispatcher.pollOnce(), 1);
    assert.deepEqual(drained, [1]);
  });

  it('F-03a: ImStateStore migrates legacy 4 tables cleanly, adopts initial epoch on upgrade, and purges stale epochs on reset', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5200-imstore-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'gateway-im-state.db');

    // Seed legacy legacy schemas without db_epoch (including legacy idx_im_message_issue_map_recent)
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`
        CREATE TABLE im_outbound_confirmed (channel TEXT NOT NULL, seq INTEGER NOT NULL, confirmed_at INTEGER NOT NULL, PRIMARY KEY (channel, seq));
        CREATE TABLE im_sync_cursor (channel TEXT PRIMARY KEY, seq INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE im_notified_issues (channel TEXT NOT NULL, issue_id TEXT NOT NULL, notified_at INTEGER NOT NULL, PRIMARY KEY (channel, issue_id));
        CREATE TABLE im_delivery_keys (channel TEXT NOT NULL, delivery_key TEXT NOT NULL, delivered_at INTEGER NOT NULL, PRIMARY KEY (channel, delivery_key));
        CREATE TABLE im_message_issue_map (channel TEXT NOT NULL, message_id TEXT NOT NULL, issue_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (channel, message_id));
        CREATE INDEX idx_im_message_issue_map_recent ON im_message_issue_map (channel, created_at DESC);

        INSERT INTO im_sync_cursor VALUES ('feishu', 420, 1000);
        INSERT INTO im_notified_issues VALUES ('feishu', 'I1#req:Q1:2', 1000);
        INSERT INTO im_delivery_keys VALUES ('feishu', 'issue-remind:I1:req:2', 1000);
        INSERT INTO im_message_issue_map VALUES ('feishu', 'om_legacy_card', 'I1', 1000);
      `);
    } finally {
      legacy.close();
    }

    const store = new ImStateStore(dbPath, { walCheckpointIntervalMs: 0 });
    t.after(() => store.close());

    // First upgrade sync adopts legacy '' rows seamlessly into epoch-A without losing live state
    const firstSync = store.syncWorkspaceEpoch('epoch-A');
    assert.equal(firstSync.changed, false);
    assert.equal(store.getActiveDbEpoch(), 'epoch-A');
    assert.equal(store.getSyncCursor('feishu'), 420);
    assert.equal(store.hasNotifiedIssue('feishu', 'I1#req:Q1:2'), true);
    assert.equal(store.hasDeliveryKey('feishu', 'issue-remind:I1:req:2'), true);
    assert.equal(store.getMessageIssue('feishu', 'om_legacy_card'), 'I1');

    // Channel-level pairing / p2p conversation KV survives workspace epoch rotation
    store.setPluginKv('feishu', 'last_p2p_conversation_id', 'oc_paired_dm', undefined, 2000);
    store.setPluginKv('feishu', 'known_group_chat_ids', ['oc_grp_1'], undefined, 2000);

    // Rotate workspace epoch to epoch-B -> all 4 workspace tables reset cleanly while pairing KV remains intact
    const secondSync = store.syncWorkspaceEpoch('epoch-B');
    assert.equal(secondSync.changed, true);
    assert.equal(store.getActiveDbEpoch(), 'epoch-B');
    assert.equal(store.getSyncCursor('feishu'), null);
    assert.equal(store.hasNotifiedIssue('feishu', 'I1#req:Q1:2'), false);
    assert.equal(store.hasDeliveryKey('feishu', 'issue-remind:I1:req:2'), false);
    assert.equal(store.getMessageIssue('feishu', 'om_legacy_card'), null);
    assert.equal(store.getPluginKv('feishu', 'last_p2p_conversation_id'), 'oc_paired_dm');
    assert.deepEqual(store.getPluginKv('feishu', 'known_group_chat_ids'), ['oc_grp_1']);
  });

  it('F-03b: online POST /api/workspace/reset and /api/workspace/import reset FeishuAdapter.syncCursor, push new I1 cards, and prevent stale quote cross-talk', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5200-reset-e2e-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const stateDbPath = path.join(dir, 'state.db');
    const socketPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(stateDbPath);
    t.after(() => db.close());

    const kernel = new KernelServer(db, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    t.after(() => kernel.close());

    const sentCards: Array<{ msgId: string; cardJson: string }> = [];
    let msgCounter = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/tenant_access_token/')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok_e2e', expire: 7200 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/im/v1/messages/om_card_1')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              items: [
                {
                  message_id: 'om_card_1',
                  msg_type: 'text',
                  sender: { id: 'cli_i5200_e2e', sender_type: 'app' },
                  body: { content: JSON.stringify({ text: '旧工作区 I1 拍板卡' }) },
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/im/v1/messages')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { msg_type?: string; content?: string };
        msgCounter += 1;
        const msgId = `om_card_${msgCounter}`;
        if (body.msg_type === 'interactive') {
          sentCards.push({ msgId, cardJson: String(body.content ?? '') });
        }
        return new Response(JSON.stringify({ code: 0, data: { message_id: msgId } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected Feishu API URL: ${url}`);
    };

    const gateway = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath,
      socketPath,
      tracesDir: path.join(dir, 'traces'),
      uploadsDir: path.join(dir, 'uploads'),
      attachmentsDir: path.join(dir, 'attachments'),
      requireAuth: true,
      authPassphrase: 'test-owner-passphrase',
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: 'cli_i5200_e2e',
            appSecret: 'sec_i5200_e2e',
            verificationToken: 'vtok_i5200',
            ownerOpenId: 'ou_owner_i5200',
            inboundMode: 'webhook',
            syncPollMs: 60_000,
            ackReactionEmoji: '',
            fetchImpl: mockFetch,
          },
        },
      ],
      outbound: { pollMs: 60_000, log: () => {} },
    });
    const { url } = await gateway.start();
    t.after(() => gateway.close());
    const feishu = gateway.adapters.get('feishu') as FeishuAdapter;
    assert.ok(feishu, 'feishu adapter should be registered on GatewayServer');

    const kc = new KernelClient(socketPath);
    await kc.connect();
    t.after(() => kc.close());

    await kc.request({
      op: 'actor.upsert',
      actor: { id: 'root', kind: 'root', name: 'Master', workDir: dir },
    });

    // 1. Seed Owner DM via webhook so lastConversationId is learned
    const seedDm = await feishu.handleWebhook(
      {},
      JSON.stringify({
        schema: '2.0',
        header: { event_id: 'ev_seed_dm', event_type: 'im.message.receive_v1', token: 'vtok_i5200', create_time: String(Date.now()) },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_i5200' } },
          message: {
            message_id: 'om_seed_dm',
            chat_id: 'oc_owner_dm_e2e',
            chat_type: 'p2p',
            message_type: 'text',
            create_time: String(Date.now()),
            content: JSON.stringify({ text: '初始化私聊绑定' }),
          },
        },
      }),
    );
    assert.equal(seedDm.ok, true);
    assert.equal(feishu.getLastConversationId(), 'oc_owner_dm_e2e');

    // 2. Create I1 + several extra issues/actions so pre-reset syncCursor advances to a high seq,
    //    and push a reminder card for I1 (recording om_card_1 -> I1, im_notified_issues, im_delivery_keys)
    await kc.request({ op: 'issue.create', issue: { title: 'Old workspace I1', assigneeId: 'root' } });
    await kc.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'root',
        kind: 'issue_say',
        refId: 'I1',
        needsReply: true,
        payload: { issueId: 'I1', text: 'Old Q1: 确认旧方案？' },
      },
    });
    for (let i = 2; i <= 6; i += 1) {
      await kc.request({ op: 'issue.create', issue: { title: `Padding issue ${i}`, assigneeId: 'root' } });
    }
    assert.equal(await feishu.pollSyncOnce(), 1);
    assert.equal(sentCards.length, 1);
    assert.equal(sentCards[0]!.msgId, 'om_card_1');
    assert.ok(feishu.getSyncCursor() >= 7, `expected high pre-reset syncCursor, got ${feishu.getSyncCursor()}`);
    assert.equal(feishu.resolveIssueByMessageId('om_card_1'), 'I1');

    const headers = {
      Authorization: 'Bearer test-owner-passphrase',
      Origin: new URL(url).origin,
    };

    // Export pre-reset backup (with open Q1 on I1) so we can also test /api/workspace/import later!
    const exportRes = await fetch(`${url}/api/workspace/export`, { headers });
    assert.equal(exportRes.status, 200);
    const exportedBackup = await exportRes.text();

    // 3. Online reset via POST /api/workspace/reset?confirm=true
    const resetRes = await fetch(`${url}/api/workspace/reset?confirm=true`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(resetRes.status, 200, await resetRes.text());

    assert.equal(feishu.getSyncCursor(), 0, 'online workspace reset must reset FeishuAdapter.syncCursor to 0');
    assert.equal(feishu.resolveIssueByMessageId('om_card_1'), null, 'stale pre-reset card mapping must be cleared');
    assert.equal(feishu.getLastConversationId(), 'oc_owner_dm_e2e', 'paired Owner DM must survive workspace reset');

    // 4. Create brand-new I1 in the reset workspace (colliding with old I1 and low sync/inbox seqs!)
    await kc.request({ op: 'issue.create', issue: { title: 'Fresh workspace I1', assigneeId: 'root' } });
    await kc.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'root',
        kind: 'issue_say',
        refId: 'I1',
        needsReply: true,
        payload: { issueId: 'I1', text: 'Fresh Q1: 新工作区首个拍板能收到吗？' },
      },
    });
    assert.equal(
      await feishu.pollSyncOnce(),
      1,
      'post-reset I1 reminder card must push immediately without hitting old syncCursor or old dedup keys',
    );
    assert.equal(sentCards.length, 2);
    assert.match(sentCards[1]!.cardJson, /Fresh workspace I1/);

    // 5. Quoting pre-reset card om_card_1 MUST NOT cross-talk into the new workspace's I1!
    const staleQuoteReply = await feishu.handleWebhook(
      {},
      JSON.stringify({
        schema: '2.0',
        header: { event_id: 'ev_quote_old_card', event_type: 'im.message.receive_v1', token: 'vtok_i5200', create_time: String(Date.now() + 1000) },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_i5200' } },
          message: {
            message_id: 'om_quote_old_card',
            chat_id: 'oc_owner_dm_e2e',
            chat_type: 'p2p',
            parent_id: 'om_card_1',
            message_type: 'text',
            create_time: String(Date.now() + 1000),
            content: JSON.stringify({ text: '针对重置前旧卡的回复' }),
          },
        },
      }),
    );
    assert.equal(staleQuoteReply.ok, true);
    assert.equal(
      staleQuoteReply.inbound?.routeHint?.issueId,
      undefined,
      'quoting pre-reset card must fall back to main chat instead of hijacking post-reset I1',
    );

    // 6. Advance syncCursor high in the post-reset workspace, then reset + POST /api/workspace/import:
    //    /api/workspace/import MUST reset FeishuAdapter.syncCursor to 0 and clear stale epoch state so
    //    new sync_actions starting at seq=1 in the imported workspace push immediately!
    for (let i = 2; i <= 8; i += 1) {
      await kc.request({ op: 'issue.create', issue: { title: `Extra post-reset ${i}`, assigneeId: 'root' } });
    }
    await feishu.pollSyncOnce();
    assert.ok(feishu.getSyncCursor() >= 8);
    const postResetCardId = sentCards[1]!.msgId;
    assert.equal(feishu.resolveIssueByMessageId(postResetCardId), 'I1');

    const reset2 = await fetch(`${url}/api/workspace/reset?confirm=true`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(reset2.status, 200);
    // Artificially advance cursor before import to prove /api/workspace/import itself also resets it to 0
    await kc.request({ op: 'issue.create', issue: { title: 'Temp pre-import', assigneeId: 'root' } });
    await feishu.pollSyncOnce();
    assert.ok(feishu.getSyncCursor() >= 1);
    const reset3 = await fetch(`${url}/api/workspace/reset?confirm=true`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(reset3.status, 200);

    const importRes = await fetch(`${url}/api/workspace/import`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: exportedBackup,
    });
    assert.equal(importRes.status, 200, await importRes.text());
    assert.equal(feishu.getSyncCursor(), 0, 'online workspace import must keep syncCursor at 0 for imported epoch');
    assert.equal(feishu.resolveIssueByMessageId(postResetCardId), null, 'previous epoch card map must not bleed into imported epoch');

    // Post a new follow-up request in the imported workspace (whose sync_actions starts from seq=1)
    await kc.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'root',
        kind: 'issue_say',
        refId: 'I1',
        needsReply: true,
        payload: { issueId: 'I1', text: 'Imported workspace Q2: 导入后新提问' },
      },
    });
    const pushedAfterImport = await feishu.pollSyncOnce();
    assert.ok(pushedAfterImport >= 1, 'new sync_actions in imported workspace must push reminder cards');
    assert.ok(sentCards.some((c) => c.cardJson.includes('Imported workspace Q2')));
  });
});

describe('Feishu protocol and IM state hardening', () => {
  it('prunes expired plugin_kv entries during periodic writes', () => {
    const store = new ImStateStore(':memory:');
    try {
      store.setPluginKv('feishu', 'ws_fast_ack_stage:expired', { staged: true }, 1, 1_000);
      for (let i = 0; i < 256; i += 1) {
        store.setPluginKv('feishu', `retained:${i}`, i, undefined, 2_000);
      }
      assert.equal(store.getPluginKv('feishu', 'ws_fast_ack_stage:expired', 2_000), null);
      assert.equal(store.getPluginKv('feishu', 'retained:255', 2_000), 255);
    } finally {
      store.close();
    }
  });

  it('adopts outbound epoch rows and clears workspace plugin keys on rotation', () => {
    const store = new ImStateStore(':memory:');
    try {
      store.recordOutboundConfirmed('feishu', 42, 1_000, 10_000, '');
      store.setSyncCursor('feishu', 99, 1_000, '');
      const adopted = store.syncWorkspaceEpoch('epoch_1');
      assert.equal(adopted.activeEpoch, 'epoch_1');
      assert.equal(store.hasOutboundConfirmed('feishu', 42, 'epoch_1'), true);
      assert.equal(store.getSyncCursor('feishu', 'epoch_1'), 99);

      store.setPluginKv('feishu', 'ws_fast_ack_stage:old', 1);
      store.setPluginKv('feishu', 'inbound_poll_start_time_sec:old', 1);
      store.setPluginKv('feishu', 'quarantine:old', 1);
      store.setPluginKv('feishu', 'owner.json', 1);
      store.onWorkspaceEpochChange('epoch_2');
      assert.equal(store.getPluginKv('feishu', 'ws_fast_ack_stage:old'), null);
      assert.equal(store.getPluginKv('feishu', 'inbound_poll_start_time_sec:old'), null);
      assert.equal(store.getPluginKv('feishu', 'quarantine:old'), null);
      assert.equal(store.getPluginKv('feishu', 'owner.json'), 1);
    } finally {
      store.close();
    }
  });

  it('redacts kernel UDS transport details from public webhook 502 responses', () => {
    let body = '';
    const response = {
      statusCode: 0,
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      writeHead: (status: number) => {
        response.statusCode = status;
      },
      setHeader: () => undefined,
      end: (value?: string) => {
        body = value ?? '';
      },
    } as unknown as ServerResponse;
    const error = Object.assign(new Error('connect ENOENT /private/host/kernel.sock'), { code: 'ENOENT' });
    handleWebhookError(response, error);
    assert.equal(response.statusCode, 502);
    assert.equal(body.includes('/private/host/kernel.sock'), false);
    assert.match(body, /WEBHOOK_UNAVAILABLE/);
  });
});
