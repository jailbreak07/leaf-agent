import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { describe, it } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import { ImStateStore } from '../src/adapters/im-state-store.ts';
import { FeishuAdapter, feishuControlPlugin } from '../../adapter-feishu/src/index.ts';
import { EventDeduplicator, processFeishuWebhook } from '../../adapter-feishu/src/webhook.ts';
import type { ResolvedFeishuConfig } from '../../adapter-feishu/src/types.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import { GatewayServer } from '../src/server.ts';

function makeResolvedFeishuConfig(nowFn: () => number = () => Date.now()): ResolvedFeishuConfig {
  return {
    activeInboundPollMs: 1000,
    activePollWindowMs: 60000,
    appId: 'cli_test_app',
    ackReactionEmoji: 'OK',
    ackReactionTimeoutMs: 1000,
    appSecret: 'sec_test_app',
    apiBase: 'https://open.feishu.cn/open-apis',
    verificationToken: 'tok_test_verify',
    encryptKey: null,
    inboundMode: 'webhook',
    ownerOpenId: 'ou_test_user',
    ownerUserId: null,
    defaultChatId: 'oc_default_chat',
    defaultReceiveIdType: 'chat_id',
    defaultTargetActorId: 'agent1',
    consoleBaseUrl: null,
    dedupMaxEntries: 1024,
    dedupTtlMs: 600_000,
    syncPollMs: 5000,
    inboundPollMs: 5000,
    inboundMaxBackoffMs: 30_000,
    attachmentsDir: null,
    uploadRoots: [],
    maxInlineImageBytes: 5 * 1024 * 1024,
    alertChatId: null,
    alertWebhookUrl: null,
    alertCooldownMs: 60_000,
    now: nowFn,
    fetchImpl: fetch,
  };
}

function makeWebhookBody(eventId: string, messageId: string, text: string): string {
  return JSON.stringify({
    schema: '2.0',
    header: {
      event_id: eventId,
      event_type: 'im.message.receive_v1',
      token: 'tok_test_verify',
      create_time: String(Date.now()),
    },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_test_user' } },
      message: {
        message_id: messageId,
        chat_id: 'oc_test_chat',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text }),
      },
    },
  });
}

test('P0-1: GatewayServer fails fast on ImStateStore open error when Feishu is enabled, and logs structured stderr warning on permitted fallback', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-im-state-p0-1-'));
  const stateDbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  fs.mkdirSync(tracesDir, { recursive: true });

  const kernelDb = openKernelDb(stateDbPath);
  kernelDb.close();

  // Create a directory at gateway-im-state.db so ImStateStore open reliably throws
  const badImStatePath = path.join(tmpDir, 'gateway-im-state.db');
  fs.mkdirSync(badImStatePath, { recursive: true });

  const roStore = new GatewayRoStore({ dbPath: stateDbPath, tracesDir });
  t.after(() => {
    roStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // (a) Feishu enabled on non-RO path -> MUST fail fast (rethrow), NEVER silently fall back to :memory:
  assert.throws(
    () => {
      new GatewayServer({
        stateDbPath,
        tracesDir,
        settingsPath: path.join(tmpDir, 'settings.json'),
        socketPath: path.join(tmpDir, 'kernel.sock'),
        store: roStore,
        plugins: [
          {
            plugin: feishuControlPlugin,
            config: {
              appId: 'cli_fail_fast',
              appSecret: 'sec_fail_fast',
              verificationToken: 'tok_fail_fast',
            },
          },
        ],
      });
    },
    /unable to open|SQLITE|EISDIR|database/i,
    'GatewayServer must fail fast when ImStateStore fails to open with Feishu enabled',
  );

  // (b) Permitted fallback (no configured channels) -> falls back to :memory: AND writes structured JSON warning to stderr
  const stderrChunks: string[] = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stderr.write;

  let fallbackServer: GatewayServer | null = null;
  try {
    fallbackServer = new GatewayServer({
      stateDbPath,
      tracesDir,
      settingsPath: path.join(tmpDir, 'settings.json'),
      socketPath: path.join(tmpDir, 'kernel.sock'),
      store: roStore,
    });
  } finally {
    process.stderr.write = origWrite;
    await fallbackServer?.close().catch(() => {});
  }

  assert.equal(fallbackServer.imStateStore.dbPath, ':memory:');
  const stderrLine = stderrChunks.join('').trim().split('\n').find((l) => l.startsWith('{'));
  assert.ok(stderrLine, `Expected structured JSON warning on stderr, got: ${stderrChunks.join('')}`);
  const parsed = JSON.parse(stderrLine) as Record<string, unknown>;
  assert.equal(parsed.dbPath, badImStatePath);
  assert.equal(typeof parsed.error, 'string');
  assert.ok((parsed.error as string).length > 0, 'Structured warning must include error message');
});

test('P0-2: Uncommitted Feishu dedup reservation returns 503 EVENT_IN_FLIGHT during short lease and succeeds after lease expires (SIGKILL recovery)', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-im-state-p0-2-'));
  const dbPath = path.join(tmpDir, 'gateway-im-state.db');

  // Seed a legacy feishu_event_dedup table WITHOUT committed column to verify safe ALTER TABLE migration
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(
    'CREATE TABLE feishu_event_dedup (event_key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, inbox_seq INTEGER, sync_seq INTEGER);',
  );
  legacyDb.close();

  const storeA = new ImStateStore(dbPath);
  const storeB = new ImStateStore(dbPath);
  t.after(() => {
    storeA.close();
    storeB.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const eventId = 'evt_sigkill_001';
  const messageId = 'om_sigkill_001';
  const rawBody = makeWebhookBody(eventId, messageId, 'hello after sigkill');
  const shortLeaseMs = 80;
  const fullTtlMs = 600_000;

  // Process A reserves the event (simulating claim() right before SIGKILL)
  const reserved = storeA.createPluginStoreScope('feishu').reserveDedup([eventId, messageId], Date.now(), fullTtlMs, 1024, shortLeaseMs);
  assert.equal(reserved, true);

  // Process B (after SIGKILL/restart) receives a retry while Process A's short lease is still active -> MUST return 503 EVENT_IN_FLIGHT
  let dispatchCalls = 0;
  const dedupB = new EventDeduplicator(1024, fullTtlMs, storeB);
  const deps = {
    config: makeResolvedFeishuConfig(),
    dedup: dedupB,
    adapterCtx: {
      resolveRoute: async () => ({ targetActorId: 'agent1' }),
      onInbound: async () => {
        dispatchCalls += 1;
        return { inboxSeq: 77, syncSeq: 88 };
      },
    },
    buildInboundContent: async (_mid: string, _mt: string, content: string) => ({
      text: (JSON.parse(content) as { text: string }).text,
      attachments: [],
    }),
    onEventAt: () => {},
    onConversationId: () => {},
  };

  const inFlightRes = await processFeishuWebhook(deps, {}, rawBody, { dispatch: true });
  assert.equal(inFlightRes.status, 503, `Expected 503 EVENT_IN_FLIGHT while uncommitted lease is active, got ${inFlightRes.status}`);
  assert.equal(inFlightRes.ok, false);
  assert.equal(inFlightRes.code, 'EVENT_IN_FLIGHT');
  assert.equal(inFlightRes.body.ok, false);
  assert.equal(inFlightRes.body.code, 'EVENT_IN_FLIGHT');
  assert.equal(dispatchCalls, 0);

  // Wait for short reservation lease to expire (simulating Process A having been SIGKILL'd)
  await new Promise((r) => setTimeout(r, shortLeaseMs + 40));

  // Retry after short lease expiry -> cleanly reserves, dispatches to Kernel, and commits
  const deliveredRes = await processFeishuWebhook(deps, {}, rawBody, { dispatch: true });
  assert.equal(deliveredRes.status, 200);
  assert.equal(deliveredRes.ok, true);
  assert.equal(deliveredRes.deduplicated, undefined);
  assert.equal(deliveredRes.body.inboxSeq, 77);
  assert.equal(deliveredRes.body.syncSeq, 88);
  assert.equal(dispatchCalls, 1);

  // Subsequent duplicate after commit -> returns 200 deduplicated: true with persisted inboxSeq/syncSeq
  const dedupRes = await processFeishuWebhook(deps, {}, rawBody, { dispatch: true });
  assert.equal(dedupRes.status, 200);
  assert.equal(dedupRes.ok, true);
  assert.equal(dedupRes.deduplicated, true);
  assert.equal(dedupRes.body.deduplicated, true);
  assert.equal(dedupRes.body.inboxSeq, 77);
  assert.equal(dedupRes.body.syncSeq, 88);
  assert.equal(dispatchCalls, 1);
});

test('Feishu webhook refuses to commit dedup and returns 503 when adapterCtx is null (no silent drop)', async () => {
  const adapter = new FeishuAdapter({
    appId: 'app', appSecret: 'secret',
    verificationToken: 'tok_feishu_not_ready',
    ownerOpenId: 'ou_test_1',
    inboundMode: 'webhook',
  });

  const rawBody = JSON.stringify({
    schema: '2.0',
    header: {
      event_id: 'evt_null_ctx_1',
      event_type: 'im.message.receive_v1',
      token: 'tok_feishu_not_ready',
      create_time: String(Date.now()),
    },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_test_1' } },
      message: {
        message_id: 'om_null_ctx_1',
        chat_id: 'oc_chat_1',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: 'do not drop me' }),
      },
    },
  });

  // Before start(), adapterCtx is null -> must return 503 and NOT commit dedup
  const firstRes = await adapter.handleWebhook({}, rawBody, { dispatch: true });
  assert.equal(firstRes.ok, false);
  assert.equal(firstRes.status, 503);
  assert.equal(firstRes.code, 'ADAPTER_NOT_READY');

  // Once started, retrying the exact same event must NOT be deduplicated and must deliver
  const delivered: string[] = [];
  await adapter.start({
    onInbound: async (msg) => {
      delivered.push(msg.externalMessageId);
      return { inboxSeq: 1, syncSeq: 1 };
    },
    resolveRoute: async () => ({ targetActorId: 'root', readUrgency: 'now' }),
  });
  try {
    const retryRes = await adapter.handleWebhook({}, rawBody, { dispatch: true });
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.status, 200);
    assert.notEqual(retryRes.deduplicated, true);
    assert.deepEqual(delivered, ['om_null_ctx_1']);
  } finally {
    await adapter.stop();
  }
});

function getWalBytes(dbPath: string): number {
  try {
    return fs.statSync(`${dbPath}-wal`).size;
  } catch {
    return 0;
  }
}

describe('ImStateStore periodic and shutdown WAL checkpointing', () => {
  it('periodically runs PASSIVE checkpoint and escalates to non-blocking TRUNCATE when WAL exceeds threshold', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r61-wal-periodic-'));
    const dbPath = path.join(dir, 'gateway-im-state.db');
    const store = new ImStateStore(dbPath, {
      walCheckpointIntervalMs: 30,
      walTruncateThresholdBytes: 4096,
    });
    t.after(() => {
      if (!store.isClosed()) store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const payload = 'x'.repeat(2048);
    for (let i = 0; i < 40; i += 1) {
      store.setPluginKv('node_turn_results', `turn:${i}`, { payload, idx: i });
    }
    assert.ok(getWalBytes(dbPath) >= 4096, 'expected WAL to grow past truncate threshold before periodic tick');

    // Wait for periodic timer to checkpoint and truncate WAL
    const deadline = Date.now() + 2000;
    while (getWalBytes(dbPath) > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(getWalBytes(dbPath), 0, 'periodic WAL checkpoint must reclaim bloated -wal file');
    assert.deepEqual(store.getPluginKv<{ idx: number }>('node_turn_results', 'turn:39')?.idx, 39);
  });

  it('runs checkpoint on close() so WAL is drained and truncated before closing DB handle', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r61-wal-close-'));
    const dbPath = path.join(dir, 'gateway-im-state.db');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const store = new ImStateStore(dbPath, { walCheckpointIntervalMs: 0 });
    const payload = 'y'.repeat(1024);
    for (let i = 0; i < 20; i += 1) {
      store.setPluginKv('feishu', `k:${i}`, payload);
      store.recordOutboundConfirmed('feishu', i + 1);
    }
    assert.ok(getWalBytes(dbPath) > 0, 'expected non-empty WAL prior to close()');

    store.close();
    assert.equal(store.isClosed(), true);
    assert.equal(store.checkpointWal(), null);
    assert.equal(getWalBytes(dbPath), 0, 'WAL must be drained and truncated on close()');

    // Verify all data landed in the main DB file
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const cnt = ro.prepare('SELECT COUNT(*) AS c FROM im_outbound_confirmed WHERE channel = ?').get('feishu') as { c: number };
      assert.equal(Number(cnt.c), 20);
    } finally {
      ro.close();
    }
  });

  it('never blocks when a concurrent reader holds a read transaction during checkpointWal()', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r61-wal-busy-'));
    const dbPath = path.join(dir, 'gateway-im-state.db');
    const store = new ImStateStore(dbPath, {
      walCheckpointIntervalMs: 0,
      walTruncateThresholdBytes: 4096,
    });
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    t.after(() => {
      try { reader.exec('ROLLBACK'); } catch {}
      try { reader.close(); } catch {}
      if (!store.isClosed()) store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    store.setPluginKv('p', 'init', 'v0');
    reader.exec('BEGIN;');
    reader.prepare('SELECT value FROM plugin_kv WHERE plugin_id = ? AND key = ?').get('p', 'init');

    const payload = 'z'.repeat(2048);
    for (let i = 0; i < 16; i += 1) {
      store.setPluginKv('p', `k:${i}`, payload);
    }

    const startMs = Date.now();
    const passiveRes = store.checkpointWal('PASSIVE');
    const truncRes = store.checkpointWal('TRUNCATE');
    const elapsedMs = Date.now() - startMs;

    assert.ok(passiveRes !== null);
    assert.ok(elapsedMs < 1000, `checkpointWal must stay non-blocking under active reader (took ${elapsedMs}ms)`);
    if (truncRes) {
      assert.equal(truncRes.truncated, false);
    }

    // Release reader -> subsequent PASSIVE checkpoint escalates to TRUNCATE and reclaims WAL
    reader.exec('COMMIT;');
    const afterRelease = store.checkpointWal('PASSIVE');
    assert.ok(afterRelease !== null);
    assert.equal(afterRelease.busy, 0);
    assert.equal(afterRelease.truncated, true);
    assert.equal(getWalBytes(dbPath), 0);
  });

  it('returns null from checkpointWal() and closes cleanly for :memory: store', () => {
    const store = new ImStateStore(':memory:');
    store.setPluginKv('p', 'k', 'v');
    assert.equal(store.checkpointWal('PASSIVE'), null);
    assert.equal(store.checkpointWal('TRUNCATE'), null);
    store.close();
    assert.equal(store.isClosed(), true);
  });

  it('migrates legacy im_outbound_confirmed schema, isolates confirmations by db_epoch, and clears stale epochs', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5008-im-epoch-'));
    const dbPath = path.join(dir, 'gateway-im-state.db');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    // Seed a legacy 3-column im_outbound_confirmed table (without db_epoch)
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`
        CREATE TABLE im_outbound_confirmed (channel TEXT NOT NULL, seq INTEGER NOT NULL, confirmed_at INTEGER NOT NULL, PRIMARY KEY (channel, seq));
        INSERT INTO im_outbound_confirmed (channel, seq, confirmed_at) VALUES ('feishu', 1, 1000), ('feishu', 2, 1001);
      `);
    } finally {
      legacy.close();
    }

    const store = new ImStateStore(dbPath, { walCheckpointIntervalMs: 0 });
    t.after(() => store.close());

    // Legacy rows remain accessible under default empty epoch, but never match a non-empty db_epoch
    assert.equal(store.hasOutboundConfirmed('feishu', 1), true);
    assert.equal(store.hasOutboundConfirmed('feishu', 1, ''), true);
    assert.equal(store.hasOutboundConfirmed('feishu', 1, 'epoch-1'), false);

    // Confirmations are strictly isolated per db_epoch
    store.recordOutboundConfirmed('feishu', 1, 2000, 100, 'epoch-1');
    store.recordOutboundConfirmed('feishu', 2, 2001, 100, 'epoch-1');
    assert.equal(store.hasOutboundConfirmed('feishu', 1, 'epoch-1'), true);
    assert.equal(store.hasOutboundConfirmed('feishu', 2, 'epoch-1'), true);
    assert.equal(store.hasOutboundConfirmed('feishu', 1, 'epoch-2'), false);
    assert.equal(store.hasOutboundConfirmed('feishu', 2, 'epoch-2'), false);

    store.recordOutboundConfirmed('feishu', 1, 3000, 100, 'epoch-2');
    assert.equal(store.hasOutboundConfirmed('feishu', 1, 'epoch-2'), true);

    // clearStaleOutboundConfirmed(epoch-2) removes legacy '' and epoch-1 rows while preserving epoch-2
    const cleared = store.clearStaleOutboundConfirmed('epoch-2');
    assert.equal(cleared, 4);
    assert.equal(store.hasOutboundConfirmed('feishu', 1, ''), false);
    assert.equal(store.hasOutboundConfirmed('feishu', 1, 'epoch-1'), false);
    assert.equal(store.hasOutboundConfirmed('feishu', 1, 'epoch-2'), true);
  });

  it('defers SQLite open and WAL creation in lazy mode until first write (both ENOENT and 0-byte placeholder)', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-im-lazy-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    // Case 1: missing file stays absent across read-only queries and opens on first write
    const missingPath = path.join(dir, 'lazy-missing.db');
    const lazyMissing = new ImStateStore(missingPath, { lazy: true });
    t.after(() => lazyMissing.close());

    assert.equal(fs.existsSync(missingPath), false);
    assert.equal(fs.existsSync(`${missingPath}-wal`), false);
    assert.equal(lazyMissing.getPluginKv('test', 'k1'), null);
    assert.equal(lazyMissing.countPluginKvByPrefix('test', 'k'), 0);
    assert.equal(lazyMissing.hasOutboundConfirmed('feishu', 1), false);
    assert.equal(fs.existsSync(missingPath), false);

    lazyMissing.setPluginKv('test', 'k1', { ok: true }, Date.now());
    assert.equal(fs.existsSync(missingPath), true);
    assert.deepEqual(lazyMissing.getPluginKv('test', 'k1'), { ok: true });

    // Case 2: 0-byte placeholder stays unopened on reads and materializes cleanly on write
    const placeholderPath = path.join(dir, 'lazy-placeholder.db');
    fs.writeFileSync(placeholderPath, '', { mode: 0o600 });
    const lazyPlaceholder = new ImStateStore(placeholderPath, { lazy: true });
    t.after(() => lazyPlaceholder.close());

    assert.equal(fs.statSync(placeholderPath).size, 0);
    assert.equal(fs.existsSync(`${placeholderPath}-wal`), false);
    assert.equal(lazyPlaceholder.getPluginKv('test', 'k2'), null);
    assert.equal(fs.statSync(placeholderPath).size, 0);
    assert.equal(fs.existsSync(`${placeholderPath}-wal`), false);

    lazyPlaceholder.setPluginKv('test', 'k2', { value: 42 }, Date.now());
    assert.ok(fs.statSync(placeholderPath).size > 0);
    assert.deepEqual(lazyPlaceholder.getPluginKv('test', 'k2'), { value: 42 });
  });
});
