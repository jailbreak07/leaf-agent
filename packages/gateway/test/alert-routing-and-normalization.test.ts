import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { openKernelDb } from '../../kernel/src/index.ts';
import { buildRuntimeAuthRequiredAlert } from '../../runner/src/harness-turn-settlement.ts';
import { classifySystemFeedItem, INBOX_SEQ_BASE } from '../../store/src/index.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import { buildCompatBootstrap, buildCompatSyncResponse } from '../src/routes/sync-vnext-compat.ts';
import { startGatewayStack } from './helpers/stack.ts';

describe('Bug 2 regression: runtime auth_required & kind=alert routing/normalization', () => {
  it('classifies kind=alert and structured runner.runtime.auth_required across store, bootstrap, and incremental sync', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-bug2-alert-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    try {
      const now = Date.now();
      kdb.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('agent1', 'root', 'Master', null, null, 'idle', 'agy/gemini-3-pro', tmpDir, -1, 0, now);
      kdb.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('del-sim-w1', 'worker', 'Worker One', 'agent1', null, 'idle', 'delegate:agy', tmpDir, -1, 0, now);

      // 1. Fresh alert built by buildRuntimeAuthRequiredAlert
      const newAlert = buildRuntimeAuthRequiredAlert({
        actor: { id: 'del-sim-w1', parentId: 'agent1' },
        engine: 'pool:agy',
        rawCli: 'agy',
        runtimeId: 'acct-1',
        reason: "Error: authentication required. Run 'agy' to log in, then retry.",
        errorCode: 'AUTH_REQUIRED',
        remainingHealthy: 2,
        quarantinedUntil: now + 600_000,
        nowMs: now + 10,
      });
      assert.equal(newAlert.kind, 'alert');
      assert.equal(newAlert.senderId, 'system');
      assert.ok(newAlert.payload && typeof newAlert.payload === 'object');
      const payload = newAlert.payload as Record<string, unknown>;
      assert.equal(payload.event, 'runner.runtime.auth_required');
      assert.equal(payload.actorId, 'del-sim-w1');
      assert.equal(payload.severity, 'warn');
      assert.ok(String(payload.reason).includes('authentication required'), 'raw diagnostic reason preserved in payload.reason');
      assert.ok(!String(payload.text).includes('WARN: Runtime'), 'human text must not dump raw English WARN stderr');

      const insInbox = kdb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, console_seen_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      );
      const insSync = kdb.raw.prepare(
        `INSERT INTO sync_actions (entity_type, entity_id, op, payload, ts) VALUES (?, ?, ?, ?, ?)`,
      );

      // Insert 1) new alert, 2) legacy historical worker-sent WARN alert, 3) engine_halt_alert, 4) normal agent reply
      const r1 = insInbox.run(newAlert.targetActorId, newAlert.senderId, newAlert.kind, null, JSON.stringify(newAlert.payload), 'soon', now + 10, now + 10);
      insSync.run('inbox', `inbox:${Number(r1.lastInsertRowid)}`, 'upsert', JSON.stringify({ targetActorId: 'user', senderId: newAlert.senderId, kind: 'alert' }), now + 10);

      const legacyPayload = {
        priority: 'normal',
        event: 'runner.runtime.auth_required',
        engine: 'pool:agy',
        runtimeId: 'acct-2',
        text: "WARN: Runtime acct-2 (pool:agy) quarantined (AUTH_REQUIRED): Error: authentication required. Run 'agy' to log in. 1 healthy runtime(s) remaining.",
      };
      const r2 = insInbox.run('user', 'del-sim-w1', 'alert', null, JSON.stringify(legacyPayload), 'soon', now + 20, now + 20);
      insSync.run('inbox', `inbox:${Number(r2.lastInsertRowid)}`, 'upsert', JSON.stringify({ targetActorId: 'user', senderId: 'del-sim-w1', kind: 'alert' }), now + 20);

      const fatalPayload = {
        priority: 'high',
        event: 'runner.runtime.halted_fatal',
        engine: 'pool:agy',
        runtimeId: 'acct-3',
        text: 'CRITICAL: Runtime acct-3 (pool:agy) halted_fatal (ACCOUNT_FATAL_403)',
      };
      const r3 = insInbox.run('user', 'agent1', 'engine_halt_alert', null, JSON.stringify(fatalPayload), 'now', now + 30, now + 30);
      insSync.run('inbox', `inbox:${Number(r3.lastInsertRowid)}`, 'upsert', JSON.stringify({ targetActorId: 'user', senderId: 'agent1', kind: 'engine_halt_alert' }), now + 30);

      const r4 = insInbox.run('user', 'agent1', 'message', null, JSON.stringify({ text: '主对话正常回复' }), 'now', now + 40, now + 40);
      insSync.run('inbox', `inbox:${Number(r4.lastInsertRowid)}`, 'upsert', JSON.stringify({ targetActorId: 'user', senderId: 'agent1', kind: 'message' }), now + 40);

      const failure = { event: 'turn.retry_exhausted', text: '重试已停止', reason: 'agy_cli_exit_code:1', detail: 'Refusing linked or invalid\nagy login directory', inboxPreview: ['private'] };
      const retry = insInbox.run('user', 'agent1', 'alert', null, JSON.stringify(failure), 'now', now, now);
      insSync.run('inbox', 'inbox:' + retry.lastInsertRowid, 'upsert', JSON.stringify({ targetActorId: 'user', senderId: 'agent1', kind: 'alert' }), now);

      // Direct classifySystemFeedItem assertions
      assert.equal(classifySystemFeedItem('arbitrary text', {}, 'del-sim-w1', 'alert'), 'system');
      assert.equal(classifySystemFeedItem('arbitrary text', { event: 'runner.runtime.auth_required' }, 'del-sim-w1', 'message'), 'system');
      assert.equal(classifySystemFeedItem('WARN: Runtime acct-1 quarantined', {}, 'del-sim-w1'), 'system');

      const ro = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const boot = buildCompatBootstrap(ro) as {
          recentMessages: Array<Record<string, unknown>>;
        };

        const findBootMsg = (seq: number) =>
          boot.recentMessages.find((m) => m.id === `inbox:${seq}`);

        for (const [seq, expectedEvent] of [
          [Number(r1.lastInsertRowid), 'runner.runtime.auth_required'],
          [Number(r2.lastInsertRowid), 'runner.runtime.auth_required'],
          [Number(r3.lastInsertRowid), 'runner.runtime.halted_fatal'],
        ] as const) {
          const msg = findBootMsg(seq);
          assert.ok(msg, `bootstrap must include inbox:${seq}`);
          assert.equal(msg.role, 'system', `bootstrap inbox:${seq} must have role=system (never agent bubble)`);
          assert.equal(msg.kind, 'alert', `bootstrap inbox:${seq} must carry kind=alert`);
          assert.equal(msg.senderId, 'alert');
          assert.equal((msg.meta as Record<string, unknown> | undefined)?.kind, 'alert');
          assert.equal((msg.meta as Record<string, unknown> | undefined)?.event, expectedEvent);
        }

        const normalBoot = findBootMsg(Number(r4.lastInsertRowid));
        assert.ok(normalBoot);
        assert.equal(normalBoot.role, 'agent');
        assert.equal(normalBoot.text, '主对话正常回复');

        // 2. Incremental /api/sync (SSE) must emit the exact same structured role=system + kind=alert + meta.event
        const sync = buildCompatSyncResponse(ro, 0, 50) as {
          actions: Array<{ entityType: string; entityId: string; op: string; payload: Record<string, unknown> }>;
        };
        const findSyncMsg = (seq: number) =>
          sync.actions.find((a) => a.entityType === 'message' && a.entityId === `inbox:${seq}` && a.op === 'upsert')?.payload;

        for (const find of [findBootMsg, findSyncMsg]) {
          assert.deepEqual(find(Number(retry.lastInsertRowid))?.meta, {
            event: failure.event, kind: 'alert', detail: 'Refusing linked or invalid agy login directory',
          });
          const r1Msg = find(Number(r1.lastInsertRowid));
          assert.equal(r1Msg?.seq, INBOX_SEQ_BASE + Number(r1.lastInsertRowid));
          assert.equal((r1Msg?.meta as Record<string, unknown>).detail, payload.reason);
          assert.equal((r1Msg?.meta as Record<string, unknown>).severity, 'warn');
        }
        assert.deepEqual(
          findBootMsg(Number(r1.lastInsertRowid)),
          findSyncMsg(Number(r1.lastInsertRowid)),
          'bootstrap and sync must emit identical alert payloads including seq and meta.severity',
        );
        for (const [seq, expectedEvent] of [
          [Number(r1.lastInsertRowid), 'runner.runtime.auth_required'],
          [Number(r2.lastInsertRowid), 'runner.runtime.auth_required'],
          [Number(r3.lastInsertRowid), 'runner.runtime.halted_fatal'],
        ] as const) {
          const msg = findSyncMsg(seq);
          assert.ok(msg, `sync must include inbox:${seq}`);
          assert.equal(msg.seq, INBOX_SEQ_BASE + seq, `sync inbox:${seq} must include composite feed seq`);
          assert.equal(msg.role, 'system', `sync inbox:${seq} must have role=system`);
          assert.equal(msg.kind, 'alert', `sync inbox:${seq} must carry kind=alert`);
          assert.equal((msg.meta as Record<string, unknown> | undefined)?.kind, 'alert');
          assert.equal((msg.meta as Record<string, unknown> | undefined)?.event, expectedEvent);
        }
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves both seq and meta consistently across /api/bootstrap, /api/sync, and /api/sync/stream SSE for system.alert items', async (t) => {
    const now = Date.now();
    let alertSeq = 0;
    const stack = await startGatewayStack({
      seed(db) {
        db.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('agent1', 'root', 'Master', NULL, NULL, 'idle', 'mock/model', '.', -1, 0, ?)`,
        ).run(now);
        const alertPayload = {
          text: '系统磁盘空间偏低，请及时清理临时文件',
          event: 'system.alert',
          severity: 'warn',
        };
        const inserted = db.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, console_seen_at, created_at)
           VALUES ('user', 'system', 'system.alert', NULL, ?, 'now', ?, NULL, NULL, ?)`,
        ).run(JSON.stringify(alertPayload), now, now);
        alertSeq = Number(inserted.lastInsertRowid);
        db.raw.prepare(
          `INSERT INTO sync_actions (entity_type, entity_id, op, payload, ts)
           VALUES ('inbox', ?, 'upsert', ?, ?)`,
        ).run(`inbox:${alertSeq}`, JSON.stringify({ targetActorId: 'user', senderId: 'system', kind: 'system.alert' }), now);

        // Also seed a historical messages_meta system.alert row to verify bootstrap does not drop meta.
        db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('hist-alert-1', 'agent1', 'system', 'input', '历史系统告警', ?, ?)`,
        ).run(now - 5000, JSON.stringify({ event: 'system.alert', severity: 'error' }));
        db.raw.prepare(
          `INSERT INTO sync_actions (entity_type, entity_id, op, payload, ts)
           VALUES ('message', 'hist-alert-1', 'upsert', ?, ?)`,
        ).run(JSON.stringify({ actorId: 'agent1', kind: 'input' }), now - 5000);
      },
    });
    t.after(stack.cleanup);

    const boot = (await (await fetch(`${stack.baseUrl}/api/bootstrap`)).json()) as {
      epoch: string;
      recentMessages: Array<Record<string, unknown>>;
    };
    const sync = (await (await fetch(`${stack.baseUrl}/api/sync?since=0&epoch=${encodeURIComponent(boot.epoch)}`)).json()) as {
      actions: Array<{ entityType: string; entityId: string; op: string; payload: Record<string, unknown> }>;
    };

    const bootInbox = boot.recentMessages.find((m) => m.id === `inbox:${alertSeq}`);
    const syncInbox = sync.actions.find((a) => a.entityType === 'message' && a.entityId === `inbox:${alertSeq}`)?.payload;
    assert.ok(bootInbox, 'bootstrap must contain inbox system.alert');
    assert.ok(syncInbox, 'sync must contain inbox system.alert');
    assert.equal(bootInbox.seq, INBOX_SEQ_BASE + alertSeq);
    assert.equal(syncInbox.seq, INBOX_SEQ_BASE + alertSeq);
    assert.deepEqual(bootInbox.meta, { kind: 'alert', event: 'system.alert', severity: 'warn' });
    assert.deepEqual(syncInbox.meta, { kind: 'alert', event: 'system.alert', severity: 'warn' });
    assert.deepEqual(bootInbox, syncInbox);

    const bootHist = boot.recentMessages.find((m) => m.id === 'hist-alert-1');
    const syncHist = sync.actions.find((a) => a.entityType === 'message' && a.entityId === 'hist-alert-1')?.payload;
    assert.ok(bootHist && syncHist);
    assert.equal(typeof bootHist.seq, 'number');
    assert.equal(typeof syncHist.seq, 'number');
    assert.deepEqual(bootHist.meta, { kind: 'alert', event: 'system.alert', severity: 'error' });
    assert.deepEqual(syncHist.meta, { kind: 'alert', event: 'system.alert', severity: 'error' });

    // Verify /api/sync/stream SSE emits the exact same seq + meta payload
    const controller = new AbortController();
    const sseRes = await fetch(`${stack.baseUrl}/api/sync/stream?since=0&epoch=${encodeURIComponent(boot.epoch)}`, {
      signal: controller.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let sseInboxPayload: Record<string, unknown> | undefined;
    try {
      while (!sseInboxPayload) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        for (const chunk of buf.split('\n\n')) {
          if (!chunk.includes('event: sync')) continue;
          const dataLine = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (!dataLine) continue;
          const parsed = JSON.parse(dataLine.slice(6)) as { entityType?: string; entityId?: string; payload?: Record<string, unknown> };
          if (parsed.entityType === 'message' && parsed.entityId === `inbox:${alertSeq}`) {
            sseInboxPayload = parsed.payload;
          }
        }
      }
    } finally {
      controller.abort();
      await reader.cancel().catch(() => {});
    }
    assert.deepEqual(sseInboxPayload, bootInbox);
  });
});
