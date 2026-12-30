import { searchHits } from './search-hits.ts';
import { seedAutopilot } from './helpers/fixtures.ts';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import type { Worker } from 'node:worker_threads';
import { DEFAULT_EMBEDDING_DIMS } from '../../platform/src/index.ts';
import {
  CONTEXT_READ_OPS,
  EXISTING_CONTEXT_READ_OPS,
  extractInboxIndexText,
  type GroupCommitTx,
  INBOX_FTS_V2_DELEGATE_GOAL_BACKFILL_SENTINEL,
  INBOX_FTS_V2_ISSUE_REVISIT_BACKFILL_SENTINEL,
  isContextRead,
  KernelClient,
  type KernelRequest,
  KernelServer,
  type NodeCredentialRevokeResponse,
  type NodeDisconnectResponse,
  type NodeHeartbeatResponse,
  type NodePairCreateResponse,
  type NodePairExchangeResponse,
  type NodeRegisterResponse,
  NodeRegistry,
  openKernelDb,
  RetentionGc,
  SCHEMA_DDL,
  SCHEMA_VERSION,
  SpendLedgerMap,
  TurnScheduler,
  type WakeupEvent,
  WalCheckpointer,
  type WorktreeLeaseAcquireResponse,
} from '../src/index.ts';
import { prepareIdleSweepStatements, wakeDueDeferredAndParkedIssues } from '../src/scheduler/idle-sweep-sql.ts';
import {
  extractInboxPayloadText,
  isTerminalActorStatus,
  normalizeReadUrgency,
  stripStaleFaultStatusLine,
} from '../src/store/schema.ts';
import {
  deterministicVec,
  generateEd25519PubPem,
  makeTmpDir,
  openTempKernelDb,
  pollUntil,
  sleep,
  startTestKernel,
  waitFor,
} from './helpers.ts';

function hermeticEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    'LEAF_STATE_DB',
    'LEAF_TRACES_DIR',
    'LEAF_DATA_DIR',
    'LEAF_EXECD_SOCK',
    'LEAF_EXECD_AUTH_TOKEN',
    'LEAF_EXECD_AUTH_TOKEN_FILE',
    'LEAF_CURRENT_DIR',
    'LEAF_CURRENT_RELEASE_SHA',
    'LEAF_LKG_LINK',
    'LEAF_LKG_RELEASE_SHA',
  ]) {
    delete env[key];
  }
  return { ...env, LEAF_MODE: 'local', ...overrides };
}

async function upsertActor(client: KernelClient, actor: Record<string, unknown>): Promise<unknown> {
  return client.request({ op: 'actor.upsert', actor });
}

describe('4-state issue model, assignee guards, terminal wakeups, defer_until & legacy parked hygiene', () => {
  it('defaults assignee_id to created_by, enforces required assignee on doing, and allows null only on todo', async () => {
    const k = await startTestKernel({ prefix: 'leaf-sm-assignee-' });
    try {
      const c1 = await k.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Default owner', createdBy: 'worker-1' } });
      const r1 = k.db.raw.prepare(`SELECT status, assignee_id, created_by FROM issues WHERE id = ?`).get(c1.id) as { status: string; assignee_id: string | null; created_by: string };
      assert.equal(r1.status, 'todo');
      assert.equal(r1.created_by, 'worker-1');
      assert.equal(r1.assignee_id, 'worker-1');

      const c2 = await k.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Shared pool task', createdBy: 'worker-1', assigneeId: null, status: 'todo' } });
      const r2 = k.db.raw.prepare(`SELECT status, assignee_id FROM issues WHERE id = ?`).get(c2.id) as { status: string; assignee_id: string | null };
      assert.equal(r2.status, 'todo');
      assert.equal(r2.assignee_id, null);

      await assert.rejects(() => k.client.request({ op: 'issue.update', issue: { id: c2.id, status: 'doing' } }), /assignee_id is required/);
      await assert.rejects(() => k.client.request({ op: 'issue.update', issue: { id: c2.id, status: 'review' } }), /Invalid issue status/);

      await k.client.request({ op: 'issue.update', issue: { id: c2.id, status: 'doing', assigneeId: 'worker-2' } });
      await assert.rejects(() => k.client.request({ op: 'issue.update', issue: { id: c2.id, assigneeId: null } }), /assignee_id is required/);
    } finally {
      await k.cleanup();
    }
  });

  it('triggers onIssueClosed, issue.unblocked, and issue.children_closed for BOTH done and cancelled on flat-tree issues (project_id=null)', async () => {
    const k = await startTestKernel({ prefix: 'leaf-sm-terminal-' });
    const wakeups: WakeupEvent[] = [];
    k.server.scheduler.onWakeup((ev) => wakeups.push(ev));

    try {
      await upsertActor(k.client, { id: 'root', kind: 'root', name: 'Master' });
      await upsertActor(k.client, { id: 'w-creator', kind: 'worker', name: 'Creator' });
      await upsertActor(k.client, { id: 'w-down', kind: 'worker', name: 'Downstream' });

      await k.client.request({ op: 'issue.create', issue: { id: 'FP1', num: 1, title: 'Flat parent', projectId: null, exposeToOwner: true, createdBy: 'w-creator' } });
      await k.client.request({ op: 'issue.create', issue: { id: 'FC1', num: 2, title: 'Child 1', projectId: null, parentId: 'FP1', createdBy: 'w-creator' } });
      await k.client.request({ op: 'issue.create', issue: { id: 'FC2', num: 3, title: 'Child 2', projectId: null, parentId: 'FP1', createdBy: 'w-creator' } });
      await k.client.request({ op: 'issue.create', issue: { id: 'FD1', num: 4, title: 'Downstream', projectId: null, assigneeId: 'w-down', createdBy: 'w-creator' } });
      await k.client.request({ op: 'issue.dep.add', issueId: 'FD1', blockedById: 'FC1' });
      await k.client.request({ op: 'issue.dep.add', issueId: 'FD1', blockedById: 'FC2' });

      await k.client.request({ op: 'wait.register', wait: { actorId: 'root', waitKind: 'issue', targetId: 'FC2', nextHint: 'handle cancel' } });

      await k.client.request({ op: 'issue.update', issue: { id: 'FC1', status: 'done' } });
      assert.equal(wakeups.filter((w) => w.refId === 'FD1').length, 0);

      await k.client.request({ op: 'issue.update', issue: { id: 'FC2', status: 'cancelled' } });
      assert.ok(wakeups.some((w) => w.actorId === 'root' && w.reason === 'wait.satisfied' && w.refId === 'FC2'));
      assert.ok(wakeups.some((w) => w.actorId === 'w-down' && w.reason === 'issue.unblocked' && w.refId === 'FD1'));
      assert.ok(wakeups.some((w) => w.actorId === 'w-creator' && w.reason === 'issue.children_closed' && w.refId === 'FP1'));

      const unblockedMsg = k.db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'w-down' AND kind = 'issue.unblocked'`).get() as { payload: string };
      assert.deepEqual(JSON.parse(unblockedMsg.payload).cancelledBlockers, ['FC2']);
    } finally {
      await k.cleanup();
    }
  });

  it('wakes defer_until issues when due across todo/doing while preserving status and clearing defer_until', async () => {
    const k = await startTestKernel({ prefix: 'leaf-sm-defer-' });
    const wakeups: WakeupEvent[] = [];
    k.server.scheduler.onWakeup((ev) => wakeups.push(ev));

    try {
      await upsertActor(k.client, { id: 'w-defer', kind: 'worker', name: 'DeferWorker' });
      const now = Date.now();
      await k.client.request({ op: 'issue.create', issue: { id: 'IDEF1', num: 10, title: 'Deferred doing issue', status: 'doing', assigneeId: 'w-defer', createdBy: 'w-defer', deferUntil: now + 5_000 } });
      await k.client.request({ op: 'issue.create', issue: { id: 'IDEF2', num: 11, title: 'Indefinitely deferred review issue', status: 'doing', assigneeId: 'w-defer', createdBy: 'w-defer', deferUntil: -1 } });

      assert.deepEqual((await k.server.timers.sweepIdleProjects(now + 1_000)).revisitedIssues, []);
      assert.deepEqual((await k.server.timers.sweepIdleProjects(now + 6_000)).revisitedIssues, ['IDEF1']);
      assert.ok(wakeups.some((w) => w.actorId === 'w-defer' && w.refId === 'IDEF1'));

      assert.deepEqual(
        { ...(k.db.raw.prepare(`SELECT status, defer_until FROM issues WHERE id = 'IDEF1'`).get() as { status: string; defer_until: number | null }) },
        { status: 'doing', defer_until: null },
      );
      assert.deepEqual(
        { ...(k.db.raw.prepare(`SELECT status, defer_until FROM issues WHERE id = 'IDEF2'`).get() as { status: string; defer_until: number | null }) },
        { status: 'doing', defer_until: -1 },
      );
    } finally {
      await k.cleanup();
    }
  });

  it('strips meta.stage="parked" on issue.update status transitions and explicit deferUntil: null', async () => {
    const k = await startTestKernel({ prefix: 'leaf-sm-parked-update-' });
    try {
      const readMeta = (id: string): Record<string, unknown> =>
        JSON.parse((k.db.raw.prepare(`SELECT meta FROM issues WHERE id = ?`).get(id) as { meta: string }).meta) as Record<string, unknown>;

      const c1 = await k.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Stuck parked review', status: 'todo', assigneeId: 'worker-1', meta: { stage: 'parked', note: 'keep-me' } } });
      assert.equal(readMeta(c1.id).stage, 'parked');
      await k.client.request({ op: 'issue.update', issue: { id: c1.id, status: 'doing', exposeToOwner: true } });
      const m1 = readMeta(c1.id);
      assert.equal('stage' in m1, false);
      assert.equal(m1.note, 'keep-me');

      const c2 = await k.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Echoed meta on status change', status: 'todo', assigneeId: 'worker-1', meta: { stage: 'parked', custom: 42 } } });
      await k.client.request({ op: 'issue.update', issue: { id: c2.id, status: 'doing', meta: { stage: 'parked', custom: 42 } } });
      const m2 = readMeta(c2.id);
      assert.equal('stage' in m2, false);
      assert.equal(m2.custom, 42);

      const c3 = await k.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Deferred then unparked', status: 'todo', assigneeId: 'worker-1', deferUntil: Date.now() + 3_600_000, meta: { stage: 'parked', keep: true } } });
      assert.equal(readMeta(c3.id).stage, 'parked');
      await k.client.request({ op: 'issue.update', issue: { id: c3.id, deferUntil: null } });
      const m3 = readMeta(c3.id);
      assert.equal('stage' in m3, false);
      assert.equal(m3.keep, true);
      assert.equal((k.db.raw.prepare(`SELECT defer_until FROM issues WHERE id = ?`).get(c3.id) as { defer_until: number | null }).defer_until, null);

      for (const targetStatus of ['todo', 'done', 'cancelled'] as const) {
        const created = await k.client.request<{ id: string }>({ op: 'issue.create', issue: { title: `Transition to ${targetStatus}`, status: 'todo', assigneeId: 'worker-1', meta: { stage: 'parked' } } });
        await k.client.request({ op: 'issue.update', issue: { id: created.id, status: targetStatus } });
        assert.equal('stage' in readMeta(created.id), false);
      }
    } finally {
      await k.cleanup();
    }
  });

 it('Dimension 1a: isolates hold_reason (user vs circuit_breaker vs recovery_gate) so resuming a user-held actor never resets an active global provider circuit breaker', async () => {
    for (const s of ['exited', 'closed', 'killed']) assert.equal(isTerminalActorStatus(s), true);
    for (const s of ['idle', 'running', 'held', 'waiting', null]) assert.equal(isTerminalActorStatus(s), false);

    const k = await startTestKernel({
      prefix: 'leaf-sm-d1-hold-',
      serverOptions: {
        groupCommitMs: 1,
        env: { ...process.env, LEAF_PROVIDER_CB_WINDOW_MS: '60000', LEAF_PROVIDER_CB_THRESHOLD: '2', LEAF_PROVIDER_CB_PAUSE_MS: '60000' },
        logStream: { write: () => {} },
      },
    });
    try {
      for (const a of [
        { id: 'proj-user', kind: 'worker', name: 'UserPaused' },
        { id: 'w-cb', kind: 'worker', name: 'CbBroken' },
        { id: 'w-legacy-cb', kind: 'worker', name: 'LegacyCb' },
        { id: 'w-recovery', kind: 'worker', name: 'RecoveryGated' },
        { id: 'w-healthy', kind: 'worker', name: 'Healthy' },
      ]) {
        await upsertActor(k.client, { ...a, status: 'idle', budgetCents: 1000 });
      }

      const holdUser = await k.client.request<{ status: string; holdReason: string }>({ op: 'actor.hold', actorId: 'proj-user', reason: 'paused_by_owner' });
      assert.equal(holdUser.status, 'held');
      assert.equal(holdUser.holdReason, 'user');
      assert.equal((await k.client.request<{ holdReason: string | null }>({ op: 'actor.get', actorId: 'proj-user' })).holdReason, 'user');

      await k.client.request({ op: 'actor.quarantine', actorId: 'w-cb', reason: 'HTTP 400 invalid_request_error', fatal: true });
      const cbRow = k.db.raw.prepare(`SELECT status, hold_reason FROM actors WHERE id = 'w-cb'`).get() as { status: string; hold_reason: string | null };
      assert.equal(cbRow.status, 'held');
      assert.equal(cbRow.hold_reason, 'circuit_breaker');

      const holdRec = await k.client.request<{ holdReason: string }>({ op: 'actor.hold', actorId: 'w-recovery', reason: 'awaiting_master_recovery_resume' });
      assert.equal(holdRec.holdReason, 'recovery_gate');

      for (const id of ['w-cb', 'w-recovery']) {
        await k.client.request({ op: 'actor.quarantine', actorId: id, reason: 'HTTP 503 service_unavailable', fatal: false, backoffMs: 1000, faultDomain: 'provider_outage' });
      }
      const blockedBefore = await k.client.request<{ ok: boolean; reason?: string }>({ op: 'turn.acquire', actorId: 'w-healthy', turnId: 't-before' });
      assert.equal(blockedBefore.ok, false);
      assert.equal(blockedBefore.reason, 'provider_circuit_open');

      const resumeUser = await k.client.request<{ status: string; previousHoldReason: string | null; circuitReset: boolean }>({ op: 'actor.resume', actorId: 'proj-user' });
      assert.deepEqual({ status: resumeUser.status, previousHoldReason: resumeUser.previousHoldReason, circuitReset: resumeUser.circuitReset }, { status: 'idle', previousHoldReason: 'user', circuitReset: false });
      const userRowAfter = k.db.raw.prepare(`SELECT status, hold_reason FROM actors WHERE id = 'proj-user'`).get() as { status: string; hold_reason: string | null };
      assert.equal(userRowAfter.status, 'idle');
      assert.equal(userRowAfter.hold_reason, null);

      const stillBlocked = await k.client.request<{ ok: boolean; reason?: string }>({ op: 'turn.acquire', actorId: 'w-healthy', turnId: 't-still-blocked' });
      assert.equal(stillBlocked.ok, false);
      assert.equal(stillBlocked.reason, 'provider_circuit_open');

      const resumeCb = await k.client.request<{ status: string; previousHoldReason: string | null; circuitReset: boolean }>({ op: 'actor.resume', actorId: 'w-cb' });
      assert.deepEqual({ status: resumeCb.status, previousHoldReason: resumeCb.previousHoldReason, circuitReset: resumeCb.circuitReset }, { status: 'idle', previousHoldReason: 'circuit_breaker', circuitReset: true });

      const unblocked = await k.client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'w-healthy', turnId: 't-unblocked' });
      assert.equal(unblocked.ok, true);
      await k.client.request({ op: 'turn.release', actorId: 'w-healthy', turnId: 't-unblocked', leaseEpoch: unblocked.leaseEpoch });

      // Pre-migration legacy fallback: hold_reason=NULL + status_line='[circuit_open] ...'
      k.db.raw.prepare(`UPDATE actors SET status = 'held', hold_reason = NULL, status_line = '[circuit_open] provider_circuit_open' WHERE id = 'w-legacy-cb'`).run();
      for (let i = 0; i < 2; i += 1) {
        await k.client.request({ op: 'actor.quarantine', actorId: 'w-legacy-cb', reason: 'HTTP 503 service_unavailable', fatal: false, backoffMs: 1000, faultDomain: 'provider_outage' });
      }
      assert.equal((await k.client.request<{ ok: boolean; reason?: string }>({ op: 'turn.acquire', actorId: 'w-healthy', turnId: 't-blocked-2' })).reason, 'provider_circuit_open');
      assert.equal((await k.client.request<{ circuitReset: boolean }>({ op: 'actor.resume', actorId: 'w-legacy-cb' })).circuitReset, true);
      const legacyAfter = k.db.raw.prepare(`SELECT status, hold_reason, status_line FROM actors WHERE id = 'w-legacy-cb'`).get() as { status: string; hold_reason: string | null; status_line: string | null };
      assert.deepEqual({ ...legacyAfter }, { status: 'idle', hold_reason: null, status_line: null });
    } finally {
      await k.cleanup();
    }
  });

  it('Dimension 1b: strips stale active-fault status_line prefixes on resume and terminal transitions while preserving custom status_line', async () => {
    assert.equal(stripStaleFaultStatusLine('[turn_failed x3] timeout'), null);
    assert.equal(stripStaleFaultStatusLine('[circuit_open] outage'), null);
    assert.equal(stripStaleFaultStatusLine('Custom milestone note'), 'Custom milestone note');

    const k = await startTestKernel({ prefix: 'leaf-sm-d1-statusline-', serverOptions: { groupCommitMs: 1, env: { ...process.env, LEAF_MODE: 'local' } } });
    try {
      const readActor = (id: string) => ({
        ...(k.db.raw.prepare(`SELECT status, hold_reason, status_line FROM actors WHERE id = ?`).get(id) as { status: string; hold_reason: string | null; status_line: string | null }),
      });

      await upsertActor(k.client, { id: 'w-kill-fault', kind: 'worker', name: 'kf', status: 'idle', statusLine: '[turn_failed_exhausted x3] boom' });
      await k.client.request({ op: 'actor.hold', actorId: 'w-kill-fault', reason: 'paused' });
      await k.client.request({ op: 'actor.kill', actorId: 'w-kill-fault', reason: 'done' });
      assert.deepEqual(readActor('w-kill-fault'), { status: 'killed', hold_reason: null, status_line: null });

      await upsertActor(k.client, { id: 'w-kill-custom', kind: 'worker', name: 'kc', status: 'idle', statusLine: 'Finished PR #42' });
      await k.client.request({ op: 'actor.kill', actorId: 'w-kill-custom', reason: 'done' });
      assert.deepEqual(readActor('w-kill-custom'), { status: 'killed', hold_reason: null, status_line: 'Finished PR #42' });

      await upsertActor(k.client, { id: 'w-patch-close', kind: 'worker', name: 'pc', status: 'idle', statusLine: '[circuit_open] 503' });
      await k.client.request({ op: 'actor.hold', actorId: 'w-patch-close', reason: 'paused' });
      await k.client.request({ op: 'actor.patch', actorId: 'w-patch-close', patch: { status: 'closed' } });
      assert.deepEqual(readActor('w-patch-close'), { status: 'closed', hold_reason: null, status_line: null });

      await upsertActor(k.client, { id: 'w-boundary-exit', kind: 'worker', name: 'be', status: 'idle', statusLine: '[fatal_4xx] 400' });
      await k.client.request({ op: 'actor.hold', actorId: 'w-boundary-exit', reason: 'paused' });
      await k.client.request({ op: 'boundary.commit', boundary: { actorId: 'w-boundary-exit', actorStatus: 'exited' } });
      assert.deepEqual(readActor('w-boundary-exit'), { status: 'exited', hold_reason: null, status_line: null });

      await upsertActor(k.client, { id: 'w-upsert-close', kind: 'worker', name: 'uc', status: 'idle', statusLine: '[model_404] missing' });
      await upsertActor(k.client, { id: 'w-upsert-close', kind: 'worker', name: 'uc', status: 'closed' });
      assert.deepEqual(readActor('w-upsert-close'), { status: 'closed', hold_reason: null, status_line: null });

      await upsertActor(k.client, { id: 'proj-resume-custom', kind: 'worker', name: 'rc', status: 'idle', statusLine: 'Waiting on Q4 release' });
      await k.client.request({ op: 'actor.hold', actorId: 'proj-resume-custom', reason: 'manual' });
      await k.client.request({ op: 'actor.resume', actorId: 'proj-resume-custom' });
      assert.deepEqual(readActor('proj-resume-custom'), { status: 'idle', hold_reason: null, status_line: 'Waiting on Q4 release' });
    } finally {
      await k.cleanup();
    }
  });

  it('Dimension 2: rejects terminal inbox posts (allowing held/user/allowTerminal), validates canonical read_urgency (rejecting retired "later" and invalid urgencies), and drains dead-actor timers', async () => {
    assert.equal(normalizeReadUrgency(undefined), 'normal');
    assert.equal(normalizeReadUrgency('next'), 'next');
    assert.equal(normalizeReadUrgency(' NEXT '), 'next');
    assert.equal(normalizeReadUrgency('interrupt'), 'interrupt');
    assert.throws(() => normalizeReadUrgency('later'), /INVALID_ARGUMENT|Invalid read_urgency/i);
    assert.throws(() => normalizeReadUrgency('urgent_bogus'), /INVALID_ARGUMENT|Invalid read_urgency/i);

    assert.equal(extractInboxPayloadText({ body: 'from-body', text: 'from-text' }), 'from-body');
    assert.equal(extractInboxPayloadText({ text: 'from-text', goal: 'from-goal' }), 'from-text');
    assert.equal(extractInboxPayloadText({ goal: 'from-goal', message: 'from-msg' }), 'from-goal');
    assert.equal(extractInboxPayloadText({ message: 'from-msg' }), 'from-msg');
    assert.equal(extractInboxPayloadText('raw-string'), 'raw-string');

    const k = await startTestKernel({ prefix: 'leaf-sm-d2-inbox-', serverOptions: { groupCommitMs: 1, env: { ...process.env, LEAF_MODE: 'local' } } });
    const wakeups: WakeupEvent[] = [];
    k.server.scheduler.onWakeup((ev) => wakeups.push(ev));

    try {
      for (const [id, status] of [['a-live', 'idle'], ['a-held', 'held'], ['a-closed', 'closed'], ['a-killed', 'killed'], ['a-exited', 'exited']] as const) {
        await upsertActor(k.client, { id, kind: 'worker', name: id, status });
      }

      for (const deadId of ['a-closed', 'a-killed', 'a-exited']) {
        await assert.rejects(
          () => k.client.request({ op: 'inbox.post', message: { targetActorId: deadId, senderId: 'user', kind: 'message', payload: { text: 'dead letter' } } }),
          (err: Error & { code?: string }) => err.code === 'FAILED_PRECONDITION',
        );
        assert.equal((k.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = ?`).get(deadId) as { c: number }).c, 0);
      }

      assert.ok((await k.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'a-closed', senderId: 'harness', kind: 'audit', payload: { text: 'audit trail' }, allowTerminal: true } as unknown as Record<string, unknown> })).inboxSeq > 0);
      assert.ok((await k.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'a-held', senderId: 'user', kind: 'message', payload: { text: 'queued while paused' } } })).inboxSeq > 0);
      assert.ok((await k.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'user', senderId: 'a-live', kind: 'report', payload: { body: 'Owner report' } } })).inboxSeq > 0);
      assert.ok((await k.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'root', senderId: 'user', kind: 'message', payload: { text: 'bootstrap root' } } })).inboxSeq > 0);

      const nextPost = await k.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'a-live', senderId: 'user', kind: 'note', readUrgency: 'next', payload: { text: 'passive next' } } });
      assert.equal((k.db.raw.prepare(`SELECT read_urgency FROM inbox WHERE seq = ?`).get(nextPost.inboxSeq) as { read_urgency: string }).read_urgency, 'next');
      assert.equal(wakeups.filter((w) => w.actorId === 'a-live').length, 0);

      await assert.rejects(
        () => k.client.request({ op: 'inbox.post', message: { targetActorId: 'a-live', senderId: 'user', kind: 'note', readUrgency: 'later', payload: { text: 'retired later' } } }),
        (err: Error & { code?: string }) => err.code === 'INVALID_ARGUMENT',
      );

      await assert.rejects(
        () => k.client.request({ op: 'inbox.post', message: { targetActorId: 'a-live', senderId: 'user', kind: 'note', readUrgency: 'whenever', payload: { text: 'bad urgency' } } }),
        (err: Error & { code?: string }) => err.code === 'INVALID_ARGUMENT',
      );

      await upsertActor(k.client, { id: 'a-timer-die', kind: 'worker', name: 'td', status: 'idle' });
      const alarmPost = await k.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'a-timer-die', senderId: 'a-timer-die', kind: 'alarm', deliverAt: Date.now() + 120, payload: { text: 'wake me later' } } });
      await k.client.request({ op: 'actor.kill', actorId: 'a-timer-die', reason: 'killed_before_alarm' });
      await waitFor(() => (k.db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(alarmPost.inboxSeq) as { drained_at: number | null }).drained_at !== null, 2000);
      assert.equal(wakeups.filter((w) => w.actorId === 'a-timer-die').length, 0);
    } finally {
      await k.cleanup();
    }
  });

  it('Dimension 3: fixes actor_waits NULL dedup (owner & until), cancels dead-waiter waits on exit, and gives onInboxFromOwner full sync_actions parity without redundant inbox rows', async () => {
    const k = await startTestKernel({ prefix: 'leaf-sm-d3-waits-', serverOptions: { groupCommitMs: 1, env: { ...process.env, LEAF_MODE: 'local' } } });
    try {
      await upsertActor(k.client, { id: 'proj-owner', kind: 'root', name: 'po', status: 'idle' });
      await upsertActor(k.client, { id: 'w-dying', kind: 'worker', name: 'wd', status: 'running' });
      await upsertActor(k.client, { id: 'w-observer', kind: 'worker', name: 'wo', status: 'idle' });
      await k.client.request({ op: 'issue.create', issue: { id: 'I77', num: 77, title: 'Tracked' } });

      const o1 = await k.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'proj-owner', waitKind: 'owner', targetId: null, nextHint: 'first owner hint' } });
      const o2 = await k.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'proj-owner', waitKind: 'owner', targetId: null, nextHint: 'updated owner hint' } });
      const o3 = await k.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'proj-owner', waitKind: 'owner', nextHint: '' } });
      assert.equal(o1.id, o2.id);
      assert.equal(o2.id, o3.id);

      const ownerRows = k.db.raw.prepare(`SELECT id, target_id, next_hint FROM actor_waits WHERE actor_id = 'proj-owner' AND wait_kind = 'owner' AND status = 'waiting'`).all() as Array<{ id: string; target_id: string | null; next_hint: string }>;
      assert.equal(ownerRows.length, 1);
      assert.equal(ownerRows[0]!.target_id, 'user');
      assert.equal(ownerRows[0]!.next_hint, 'updated owner hint');

      for (const [id, target] of [['sql-dup-owner', null], ['sql-dup-owner-user', 'user']] as const) {
        assert.throws(() => {
          k.db.raw.prepare(`INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at, fired_at) VALUES (?, 'proj-owner', 'owner', ?, NULL, 'dup', 'waiting', ?, NULL)`).run(id, target, Date.now());
        }, /UNIQUE constraint failed/);
      }

      const deadlineA = Date.now() + 60_000;
      const deadlineB = deadlineA + 5_000;
      const u1 = await k.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'proj-owner', waitKind: 'until', untilAt: deadlineA, nextHint: 'until-1' } });
      const u2 = await k.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'proj-owner', waitKind: 'until', untilAt: deadlineA, nextHint: 'until-2' } });
      const u3 = await k.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'proj-owner', waitKind: 'until', untilAt: deadlineB, nextHint: 'until-B' } });
      assert.equal(u1.id, u2.id);
      assert.notEqual(u1.id, u3.id);
      const untilRows = k.db.raw.prepare(`SELECT id, until_at, next_hint FROM actor_waits WHERE actor_id = 'proj-owner' AND wait_kind = 'until' AND status = 'waiting' ORDER BY until_at ASC`).all() as Array<{ id: string; until_at: number; next_hint: string }>;
      assert.equal(untilRows.length, 2);
      assert.equal(untilRows[0]!.next_hint, 'until-2');
      assert.equal(untilRows[1]!.next_hint, 'until-B');

      await k.client.request({ op: 'inbox.post', message: { targetActorId: 'proj-owner', senderId: 'user', kind: 'user_message', payload: { text: 'Owner approved!' } } });
      const ownerWaitAfter = k.db.raw.prepare(`SELECT status, fired_at FROM actor_waits WHERE id = ?`).get(o1.id) as { status: string; fired_at: number | null };
      assert.equal(ownerWaitAfter.status, 'fired');
      assert.ok((ownerWaitAfter.fired_at ?? 0) > 0);

      const ownerSyncEvents = k.db.raw.prepare(`SELECT payload FROM sync_actions WHERE entity_type = 'wait' AND entity_id = ? AND op = 'event'`).all(o1.id) as Array<{ payload: string }>;
      assert.equal(ownerSyncEvents.length, 1);
      const ownerSyncPayload = JSON.parse(ownerSyncEvents[0]!.payload) as Record<string, unknown>;
      assert.equal(ownerSyncPayload.status, 'fired');
      assert.equal(ownerSyncPayload.nextHint, 'updated owner hint');
      assert.equal(ownerSyncPayload.trigger, 'owner_inbox');
      assert.equal((k.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'proj-owner' AND kind = 'wait.satisfied'`).get() as { c: number }).c, 0);

      const dyingIssue = await k.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'w-dying', waitKind: 'issue', targetId: 'I77', nextHint: 'should cancel issue' } });
      const dyingOwner = await k.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'w-dying', waitKind: 'owner', nextHint: 'should cancel owner' } });
      const observerWait = await k.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'w-observer', waitKind: 'agent', targetId: 'w-dying', nextHint: 'observer wakes' } });
      const dyingUntil = await k.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'w-dying', waitKind: 'until', untilAt: Date.now() + 400, nextHint: 'should cancel' } });

      const armedBeforeKill = k.server.timers.getMetrics().armedWaitTimers;
      assert.ok(armedBeforeKill >= 3);

      await k.client.request({ op: 'actor.kill', actorId: 'w-dying', reason: 'test_death' });
      for (const wid of [dyingUntil.id, dyingIssue.id, dyingOwner.id]) {
        assert.equal((k.db.raw.prepare(`SELECT status FROM actor_waits WHERE id = ?`).get(wid) as { status: string }).status, 'cancelled');
        const cancelEv = k.db.raw.prepare(`SELECT payload FROM sync_actions WHERE entity_type = 'wait' AND entity_id = ? AND op = 'event'`).get(wid) as { payload: string } | undefined;
        assert.ok(cancelEv);
        assert.equal(JSON.parse(cancelEv!.payload).status, 'cancelled');
      }
      assert.equal(k.server.timers.getMetrics().armedWaitTimers, armedBeforeKill - 1);
      assert.equal((k.db.raw.prepare(`SELECT status FROM actor_waits WHERE id = ?`).get(observerWait.id) as { status: string }).status, 'fired');

      await k.client.request({ op: 'issue.update', issue: { id: 'I77', status: 'done' } });
      await sleep(450);
      assert.equal((k.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'w-dying'`).get() as { c: number }).c, 0);
    } finally {
      await k.cleanup();
    }
  });

  it('B5 & NB1-NB4: manual RPC reset of non-fatal provider_circuit_open, immediate terminal inbox drain, patch holdReason guard, and terminal waiter rejection', async () => {
    const k = await startTestKernel({
      prefix: 'leaf-sm-b5-nb-',
      serverOptions: {
        groupCommitMs: 1,
        env: { ...process.env, LEAF_PROVIDER_CB_WINDOW_MS: '60000', LEAF_PROVIDER_CB_THRESHOLD: '2', LEAF_PROVIDER_CB_PAUSE_MS: '60000' },
        logStream: { write: () => {} },
      },
    });
    try {
      await upsertActor(k.client, { id: 'root-b5', kind: 'root', name: 'Root', status: 'idle' });
      await upsertActor(k.client, { id: 'w-outage', kind: 'worker', name: 'Outage', status: 'idle' });
      await upsertActor(k.client, { id: 'w-user-held', kind: 'worker', name: 'UserHeld', status: 'idle' });
      await upsertActor(k.client, { id: 'w-healthy', kind: 'worker', name: 'Healthy', status: 'idle' });
      await k.client.request({ op: 'actor.hold', actorId: 'w-user-held', reason: 'manual_pause' });

      const tripNonFatalCb = async () => {
        for (let i = 0; i < 2; i += 1) {
          await k.client.request({ op: 'actor.quarantine', actorId: 'w-outage', reason: 'HTTP 503 service_unavailable', fatal: false, backoffMs: 60_000, faultDomain: 'provider_outage' });
        }
        const acq = await k.client.request<{ ok: boolean; reason?: string }>({ op: 'turn.acquire', actorId: 'w-healthy', turnId: `t-check-${Math.random()}` });
        assert.equal(acq.ok, false);
        assert.equal(acq.reason, 'provider_circuit_open');
      };

      for (const [label, req] of [
        ['t-ok-1', { op: 'actor.resume', actorId: 'w-user-held', resetCircuit: true }],
        ['t-ok-2', { op: 'actor.resume', actorId: 'w-outage' }],
        ['t-ok-3', { op: 'actor.resume', actorId: 'root-b5' }],
      ] as const) {
        await tripNonFatalCb();
        assert.equal((await k.client.request<{ circuitReset: boolean }>(req)).circuitReset, true);
        const acq = await k.client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'w-healthy', turnId: label });
        assert.equal(acq.ok, true);
        await k.client.request({ op: 'turn.release', actorId: 'w-healthy', turnId: label, leaseEpoch: acq.leaseEpoch });
      }

      const explicitHold = await k.client.request<{ holdReason: string }>({ op: 'actor.hold', actorId: 'w-outage', reason: 'custom_label', holdReason: 'circuit_breaker' });
      assert.equal(explicitHold.holdReason, 'circuit_breaker');

      await k.client.request({ op: 'actor.patch', actorId: 'w-outage', patch: { status: 'idle', holdReason: 'user' } as unknown as Record<string, unknown> });
      assert.deepEqual({ ...(k.db.raw.prepare(`SELECT status, hold_reason FROM actors WHERE id = 'w-outage'`).get() as { status: string; hold_reason: string | null }) }, { status: 'idle', hold_reason: null });

      await k.client.request({ op: 'actor.patch', actorId: 'w-outage', patch: { holdReason: 'circuit_breaker' } as unknown as Record<string, unknown> });
      assert.equal((k.db.raw.prepare(`SELECT hold_reason FROM actors WHERE id = 'w-outage'`).get() as { hold_reason: string | null }).hold_reason, null);

      await upsertActor(k.client, { id: 'w-sync-test', kind: 'worker', name: 'ST', status: 'idle', statusLine: '[turn_failed] err' });
      await k.client.request({ op: 'actor.hold', actorId: 'w-sync-test', reason: 'paused' });
      const upClosed = await k.client.request<{ seq: number }>({ op: 'actor.upsert', actor: { id: 'w-sync-test', kind: 'worker', name: 'ST', status: 'closed' } });
      const syncPayload = JSON.parse((k.db.raw.prepare(`SELECT payload FROM sync_actions WHERE seq = ?`).get(upClosed.seq) as { payload: string }).payload) as Record<string, unknown>;
      assert.equal(syncPayload.statusLine, null);
      assert.equal(syncPayload.holdReason, null);

      await upsertActor(k.client, { id: 'w-drain-now', kind: 'worker', name: 'DN', status: 'idle' });
      const dueMsg = await k.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'w-drain-now', senderId: 'user', kind: 'user_message', payload: { text: 'already due' } } });
      assert.equal((k.db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(dueMsg.inboxSeq) as { drained_at: number | null }).drained_at, null);
      await k.client.request({ op: 'actor.kill', actorId: 'w-drain-now', reason: 'done' });
      assert.ok((k.db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(dueMsg.inboxSeq) as { drained_at: number | null }).drained_at !== null);

      const armedBefore = k.server.timers.getMetrics().armedWaitTimers;
      const deadWaitRes = await k.client.request<{ id: string; status: string }>({ op: 'wait.register', wait: { actorId: 'w-drain-now', waitKind: 'until', untilAt: Date.now() + 60_000, nextHint: 'dead waiter' } });
      assert.equal(deadWaitRes.status, 'cancelled');
      assert.equal(k.server.timers.getMetrics().armedWaitTimers, armedBefore);
      assert.equal((k.db.raw.prepare(`SELECT COUNT(*) AS c FROM actor_waits WHERE actor_id = 'w-drain-now'`).get() as { c: number }).c, 0);
    } finally {
      await k.cleanup();
    }
  });

  it('NB1: sweepIdleProjects catches TOCTOU FAILED_PRECONDITION per item without aborting remaining projects or deferred issues', async () => {
    // Exercise the fallback in isolation. The precise timer would consume the overdue row first.
    const k = await startTestKernel({ prefix: 'leaf-sm-nb1-sweep-', serverOptions: { disableTimers: true, groupCommitMs: 1, env: { ...process.env, LEAF_MODE: 'local' } } });
    seedAutopilot(k.db.raw);
    try {
      const past = Date.now() - 10_000;
      await upsertActor(k.client, { id: 'proj-a-die', kind: 'root', name: 'Die', status: 'idle' });
      await upsertActor(k.client, { id: 'proj-b-live', kind: 'root', name: 'Live', status: 'idle' });
      await k.client.request({ op: 'issue.create', issue: { id: 'INB1A', num: 911, title: 'Proj A ready', projectId: 'proj-a-die', assigneeId: 'proj-a-die' } });
      await k.client.request({ op: 'issue.create', issue: { id: 'INB1B', num: 912, title: 'Proj B ready', projectId: 'proj-b-live', assigneeId: 'proj-b-live' } });
      await k.client.request({ op: 'issue.create', issue: { id: 'INB1D', num: 913, title: 'Deferred due on B', projectId: 'proj-b-live', assigneeId: 'proj-b-live', deferUntil: past } });

      const sweeper = (k.server.timers as unknown as { idleSweeper: { cb: { postInboxInTx: (...args: unknown[]) => unknown } } }).idleSweeper;
      const origPost = sweeper.cb.postInboxInTx;
      sweeper.cb.postInboxInTx = (...args: unknown[]) => {
        if ((args[0] as { targetActorId: string }).targetActorId === 'proj-a-die') {
          k.db.raw.prepare(`UPDATE actors SET status = 'closed' WHERE id = 'proj-a-die'`).run();
        }
        return origPost(...args);
      };

      const sweepRes = await k.server.timers.sweepIdleProjects(Date.now());
      assert.ok(!sweepRes.wokenProjects.includes('proj-a-die'));
      assert.ok(sweepRes.wokenProjects.includes('proj-b-live'));
      assert.ok(sweepRes.revisitedIssues.includes('INB1D'));
    } finally {
      await k.cleanup();
    }
  });
});

describe('Issue-close cascade & node/worktree lease fencing', () => {
  it('Closing issues updates status and syncs changes', async () => {
    const k = await startTestKernel({ prefix: 'leaf-sm-issue-cascade-', serverOptions: { groupCommitMs: 1, env: hermeticEnv() } });
    try {
      await upsertActor(k.client, { id: 'root', kind: 'root', name: 'root', status: 'idle' });

      const issueDone = await k.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Close done cascade', assigneeId: 'root', createdBy: 'root' } });

      const syncBefore = k.db.getLatestSyncSeq();
      await k.client.request({ op: 'issue.update', issue: { id: issueDone.id, status: 'done' } });

      const doneIssueRow = await k.client.request<{ status: string; meta: Record<string, unknown> }>({ op: 'issue.get', issueId: issueDone.id });
      assert.equal(doneIssueRow.status, 'done');
      assert.equal(doneIssueRow.meta.approval, undefined);

      const syncEvents = k.db.raw.prepare(`SELECT entity_type, entity_id, payload FROM sync_actions WHERE seq > ? ORDER BY seq ASC`).all(syncBefore) as Array<{ entity_type: string; entity_id: string; payload: string }>;
      const issueSync = syncEvents.find((e) => e.entity_type === 'issue' && e.entity_id === issueDone.id);
      assert.ok(issueSync);
      assert.equal(JSON.parse(issueSync!.payload).status, 'done');

      const issueCancelled = await k.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Close cancelled cascade', assigneeId: 'root', createdBy: 'root' } });
      await k.client.request({ op: 'issue.update', issue: { id: issueCancelled.id, status: 'cancelled' } });

      const cancelled = await k.client.request<{ status: string }>({ op: 'issue.get', issueId: issueCancelled.id });
      assert.equal(cancelled.status, 'cancelled');

      const standalone = await k.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Owner exposure alone', exposeToOwner: true, createdBy: 'root' } });
    } finally {
      await k.cleanup();
    }
  });

  it('Part B1-B3: clears owner_conn_id/connected_at/drain_reason on offline transitions, enforces strict heartbeat fence & blocks offline resurrection, and persists drain_reason', () => {
    const h = openTempKernelDb('leaf-sm-nodes-fence-');
    const registry = new NodeRegistry(h.db, { disableReapTimer: true, staleNodeMs: 10_000 });
    try {
      const t0 = 1_700_800_000_000;
      const reg = registry.registerNode({ nodeId: 'mac-1', os: 'darwin', arch: 'arm64', status: 'draining', ownerConnId: 'conn-1', drainReason: 'battery_low', runtimes: [{ agentType: 'claude', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }] }, t0);
      assert.equal(reg.node.status, 'draining');
      assert.equal(reg.node.ownerConnId, 'conn-1');
      assert.equal(reg.node.drainReason, 'battery_low');
      assert.equal(reg.node.connectedAt, t0);
      assert.equal(registry.getNode('mac-1')?.drainReason, 'battery_low');
      assert.equal(registry.listNodes().nodes[0]?.drainReason, 'battery_low');

      for (const badConn of [undefined, '   ', 'conn-wrong']) {
        assert.deepEqual(registry.heartbeatNode({ nodeId: 'mac-1', ownerConnId: badConn, status: 'online' }, t0 + 100), { ok: false, reason: 'stale_owner_conn' });
      }

      const hbDrain2 = registry.heartbeatNode({ nodeId: 'mac-1', ownerConnId: 'conn-1', status: 'draining', drainReason: 'maintenance_window' }, t0 + 200);
      assert.equal(hbDrain2.ok, true);
      if (hbDrain2.ok) assert.equal(hbDrain2.node.drainReason, 'maintenance_window');

      const hbOnline = registry.heartbeatNode({ nodeId: 'mac-1', ownerConnId: 'conn-1', status: 'online' }, t0 + 300);
      assert.equal(hbOnline.ok, true);
      if (hbOnline.ok) {
        assert.equal(hbOnline.node.status, 'online');
        assert.equal(hbOnline.node.drainReason, null);
      }

      const nodeSyncs = h.db.raw.prepare(`SELECT payload FROM sync_actions WHERE entity_type = 'node' AND entity_id = 'mac-1' ORDER BY seq ASC`).all() as Array<{ payload: string }>;
      assert.deepEqual(nodeSyncs.map((r) => JSON.parse(r.payload).drainReason), ['battery_low', 'maintenance_window', null]);

      registry.heartbeatNode({ nodeId: 'mac-1', ownerConnId: 'conn-1', status: 'draining', drainReason: 'sleep_pending' }, t0 + 400);
      assert.deepEqual(registry.reapStaleNodes(t0 + 20_000, 10_000).offlineNodeIds, ['mac-1']);
      const afterReap = registry.getNode('mac-1')!;
      assert.equal(afterReap.status, 'offline');
      assert.equal(afterReap.ownerConnId, null);
      assert.equal(afterReap.connectedAt, null);
      assert.equal(afterReap.drainReason, null);

      assert.deepEqual(registry.heartbeatNode({ nodeId: 'mac-1', status: 'online', ownerConnId: 'conn-1' }, t0 + 21_000), { ok: false, reason: 'node_offline' });
      assert.deepEqual(registry.heartbeatNode({ nodeId: 'mac-1', status: 'draining', drainReason: 'ghost' }, t0 + 21_000), { ok: false, reason: 'node_offline' });
      assert.equal(registry.getNode('mac-1')?.status, 'offline');

      const reg2 = registry.registerNode({ nodeId: 'mac-1', os: 'darwin', arch: 'arm64', ownerConnId: 'conn-2', runtimes: [] }, t0 + 22_000);
      assert.equal(reg2.node.status, 'online');
      assert.equal(reg2.node.ownerConnId, 'conn-2');
      assert.equal(reg2.node.connectedAt, t0 + 22_000);

      const disc = registry.disconnectNode('mac-1', { ownerConnId: 'conn-2', closeReason: 'manual_stop' }, t0 + 23_000);
      assert.equal(disc.ok, true);
      if (disc.ok) {
        assert.equal(disc.node?.status, 'offline');
        assert.equal(disc.node?.ownerConnId, null);
        assert.equal(disc.node?.connectedAt, null);
        assert.equal(disc.node?.drainReason, null);
      }

      registry.registerNode({ nodeId: 'legacy-local', os: 'linux', arch: 'x64', runtimes: [] }, t0 + 24_000);
      const legacyHb = registry.heartbeatNode({ nodeId: 'legacy-local', status: 'draining', drainReason: 'test' }, t0 + 25_000);
      assert.equal(legacyHb.ok, true);
      if (legacyHb.ok) assert.equal(legacyHb.node.drainReason, 'test');
    } finally {
      registry.close();
      h.cleanup();
    }
  });

  it('Part B4-B5: cascades node_credential.revoke atomically to node offline + lease fast-release, and enforces acquireWorktreeLease target node liveness guard', async () => {
    const k = await startTestKernel({ prefix: 'leaf-sm-revoke-lease-', serverOptions: { groupCommitMs: 1, env: hermeticEnv() } });
    try {
      assert.deepEqual(
        await k.client.request<WorktreeLeaseAcquireResponse>({ op: 'worktree_lease.acquire', nodeId: 'ghost-remote-node', actorId: 'actor-1', worktreePath: '/wt/ghost' }),
        { ok: false, reason: 'node_not_found', nodeId: 'ghost-remote-node' },
      );
      assert.equal((await k.client.request<WorktreeLeaseAcquireResponse>({ op: 'worktree_lease.acquire', leaseId: 'wl-local-implicit', nodeId: 'local', actorId: 'actor-local', worktreePath: '/wt/local-implicit' })).ok, true);

      await k.client.request<NodeRegisterResponse>({ op: 'node.register', nodeId: 'node-draining', os: 'linux', arch: 'x64', status: 'draining', drainReason: 'upgrading', runtimes: [] });
      assert.deepEqual(
        await k.client.request<WorktreeLeaseAcquireResponse>({ op: 'worktree_lease.acquire', nodeId: 'node-draining', actorId: 'actor-1', worktreePath: '/wt/draining' }),
        { ok: false, reason: 'node_not_online', nodeId: 'node-draining', nodeStatus: 'draining' },
      );

      for (const nodeId of ['node-offline', 'local']) {
        await k.client.request<NodeRegisterResponse>({ op: 'node.register', nodeId, os: 'linux', arch: 'x64', status: 'offline', runtimes: [] });
        assert.deepEqual(
          await k.client.request<WorktreeLeaseAcquireResponse>({ op: 'worktree_lease.acquire', nodeId, actorId: 'actor-1', worktreePath: `/wt/${nodeId}` }),
          { ok: false, reason: 'node_not_online', nodeId, nodeStatus: 'offline' },
        );
      }

      const pair = await k.client.request<NodePairCreateResponse>({ op: 'node_pair.create', deviceLabel: 'Compromised Mac', createdBy: 'owner' });
      const exch = await k.client.request<NodePairExchangeResponse>({ op: 'node_pair.exchange', code: pair.code, publicKeyPem: generateEd25519PubPem(), nodeId: 'mac-compromised', os: 'darwin', arch: 'arm64' });
      assert.equal(exch.ok, true);

      await k.client.request<NodeRegisterResponse>({ op: 'node.register', nodeId: 'mac-compromised', os: 'darwin', arch: 'arm64', placement: 'desktop', transportMode: 'remote-cas', ownerConnId: 'conn-comp-1', runtimes: [{ agentType: 'claude', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }] });
      assert.equal((await k.client.request<WorktreeLeaseAcquireResponse>({ op: 'worktree_lease.acquire', leaseId: 'wl-comp-1', nodeId: 'mac-compromised', actorId: 'actor-comp', turnId: 'turn-comp-1', worktreePath: '/Users/dev/secret-repo' })).ok, true);

      const syncBeforeRevoke = k.db.getLatestSyncSeq();
      const rev = await k.client.request<NodeCredentialRevokeResponse>({ op: 'node_credential.revoke', nodeId: 'mac-compromised', reason: 'laptop_stolen' });
      assert.equal(rev.ok, true);
      if (rev.ok) {
        assert.equal(rev.revoked, true);
        assert.equal(rev.credential.status, 'revoked');
        assert.equal(rev.credential.revokeReason, 'laptop_stolen');
      }

      const nodeAfterRevoke = k.server.nodeRegistry.getNode('mac-compromised')!;
      assert.equal(nodeAfterRevoke.status, 'offline');
      assert.equal(nodeAfterRevoke.ownerConnId, null);
      assert.equal(nodeAfterRevoke.connectedAt, null);

      const leasesAfterRevoke = k.server.nodeRegistry.listWorktreeLeases({ nodeId: 'mac-compromised' }).leases;
      assert.equal(leasesAfterRevoke.length, 1);
      assert.equal(leasesAfterRevoke[0]!.leaseId, 'wl-comp-1');
      assert.equal(leasesAfterRevoke[0]!.status, 'released');

      assert.deepEqual(await k.client.request<NodeHeartbeatResponse>({ op: 'node.heartbeat', nodeId: 'mac-compromised', ownerConnId: 'conn-comp-1', status: 'online' }), { ok: false, reason: 'node_offline' });
      assert.deepEqual(await k.client.request<WorktreeLeaseAcquireResponse>({ op: 'worktree_lease.acquire', nodeId: 'mac-compromised', actorId: 'actor-new', worktreePath: '/Users/dev/secret-repo' }), { ok: false, reason: 'node_not_online', nodeId: 'mac-compromised', nodeStatus: 'offline' });

      const revokeSyncs = k.db.raw.prepare(`SELECT entity_type, entity_id, payload FROM sync_actions WHERE seq > ? ORDER BY seq ASC`).all(syncBeforeRevoke) as Array<{ entity_type: string; entity_id: string; payload: string }>;
      const nodeDiscSync = revokeSyncs.find((s) => s.entity_type === 'node' && s.entity_id === 'mac-compromised');
      assert.ok(nodeDiscSync);
      assert.equal(JSON.parse(nodeDiscSync!.payload).closeReason, 'credential_revoked');
      assert.equal(JSON.parse(nodeDiscSync!.payload).fastRelease, true);
      const leaseRelSync = revokeSyncs.find((s) => s.entity_type === 'worktree_lease' && s.entity_id === 'wl-comp-1');
      assert.ok(leaseRelSync);
      assert.equal(JSON.parse(leaseRelSync!.payload).status, 'released');

      assert.equal((await k.client.request<NodeDisconnectResponse>({ op: 'node.disconnect', nodeId: 'mac-compromised' })).ok, true);
    } finally {
      await k.cleanup();
    }
  });
});

describe('Kernel state-machine races & TOCTOU hardening', () => {
  it('P1-1: resuming a provider-outage-affected non-root actor never re-holds it as recovery_gate while still holding other affected actors', async () => {
    const k = await startTestKernel({
      prefix: 'leaf-sm-race-p1-1-',
      serverOptions: {
        groupCommitMs: 5,
        env: { ...process.env, LEAF_PROVIDER_CB_THRESHOLD: '2', LEAF_PROVIDER_CB_WINDOW_MS: '60000', LEAF_PROVIDER_CB_PAUSE_MS: '300000' },
      },
    });
    const wakeups: WakeupEvent[] = [];
    const unsub = k.server.scheduler.onWakeup((ev) => wakeups.push(ev));

    try {
      await upsertActor(k.client, { id: 'root', kind: 'root', name: 'Root', status: 'idle' });
      await k.client.request({ op: 'issue.create', issue: { id: 'I3673', num: 3673, title: 'Kernel state race test issue', status: 'doing', assigneeId: 'root' } });
      await upsertActor(k.client, { id: 'w-resumed', kind: 'worker', name: 'Resumed Worker', parentId: 'root', status: 'idle', issueId: 'I3673' });
      await upsertActor(k.client, { id: 'w-other', kind: 'worker', name: 'Other Worker', parentId: 'root', status: 'idle' });

      for (const actorId of ['w-resumed', 'w-other']) {
        await k.client.request({ op: 'actor.quarantine', actorId, reason: 'HTTP 503 service_unavailable', fatal: false, backoffMs: 60_000, faultDomain: 'provider_outage' });
      }
      assert.equal(k.server.scheduler.isProviderCircuitOpen(), true);
      assert.equal(k.server.scheduler.isProviderCircuitAffectedActor('w-resumed'), true);
      assert.equal(k.server.scheduler.isProviderCircuitAffectedActor('w-other'), true);

      await k.client.request({ op: 'inbox.post', message: { targetActorId: 'w-resumed', senderId: 'root', kind: 'delegate', refId: 'I3673', readUrgency: 'now', payload: { text: 'continue after manual resume' } } });
      wakeups.length = 0;

      const resumed = await k.client.request<{ status: string; circuitReset: boolean }>({ op: 'actor.resume', actorId: 'w-resumed' });
      assert.equal(resumed.status, 'idle');
      assert.equal(resumed.circuitReset, true);
      assert.equal(k.server.scheduler.isProviderCircuitOpen(), false);

      await sleep(40);
      await upsertActor(k.client, { id: 'w-flush', kind: 'worker', name: 'Flush Marker', parentId: 'root', status: 'idle' });

      assert.deepEqual({ ...(k.db.raw.prepare(`SELECT status, hold_reason FROM actors WHERE id = 'w-resumed'`).get() as { status: string; hold_reason: string | null }) }, { status: 'idle', hold_reason: null });
      assert.equal(k.server.scheduler.checkActorSchedulable('w-resumed'), null);
      assert.ok(wakeups.some((w) => w.actorId === 'w-resumed'));

      const acq = await k.client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'w-resumed', turnId: 'turn-after-resume' });
      assert.equal(acq.ok, true);
      await k.client.request({ op: 'turn.release', actorId: 'w-resumed', turnId: 'turn-after-resume', leaseEpoch: acq.leaseEpoch });

      assert.deepEqual({ ...(k.db.raw.prepare(`SELECT status, hold_reason FROM actors WHERE id = 'w-other'`).get() as { status: string; hold_reason: string | null }) }, { status: 'held', hold_reason: 'recovery_gate' });

      const rootCapRows = k.db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'root' AND kind = 'capacity_recovered'`).all() as Array<{ payload: string }>;
      assert.equal(rootCapRows.length, 1);
      const capPayload = JSON.parse(rootCapRows[0]!.payload) as { affectedActors: string[]; heldActors: string[] };
      assert.deepEqual(capPayload.affectedActors, ['w-other']);
      assert.deepEqual(capPayload.heldActors, ['w-other']);
    } finally {
      unsub();
      await k.cleanup();
    }
  });

  it('P1-1b: TurnScheduler.clearQuarantine removes providerOutageAffectedActors and resetProviderCircuit(excludeActorId) excludes the actor directly', () => {
    const h = openTempKernelDb('leaf-sm-race-p1-1b-');
    const recoveredEvents: Array<{ affectedActors: string[] }> = [];
    const now = Date.now();
    h.db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES ('root', 'root', 'Root', NULL, NULL, 'idle', NULL, '.', -1, 0, ?),
                ('w-1', 'worker', 'W1', 'root', NULL, 'idle', NULL, '.', -1, 0, ?),
                ('w-2', 'worker', 'W2', 'root', NULL, 'idle', NULL, '.', -1, 0, ?),
                ('w-3', 'worker', 'W3', 'root', NULL, 'idle', NULL, '.', -1, 0, ?)`,
      )
      .run(now, now, now, now);

    const scheduler = new TurnScheduler(h.db, new SpendLedgerMap(), {
      providerCbThreshold: 2,
      providerCbWindowMs: 60_000,
      providerCbPauseMs: 300_000,
      onProviderCircuitRecovered: (ev) => recoveredEvents.push({ affectedActors: ev.affectedActors }),
    });
    try {
      scheduler.quarantineActor('w-1', { reason: 'HTTP 503', faultDomain: 'provider_outage', now });
      scheduler.quarantineActor('w-2', { reason: 'HTTP 503', faultDomain: 'provider_outage', now: now + 1 });
      scheduler.quarantineActor('w-3', { reason: 'HTTP 503', faultDomain: 'provider_outage', now: now + 2 });
      assert.equal(scheduler.isProviderCircuitOpen(now + 2), true);

      assert.equal(scheduler.clearQuarantine('w-1'), true);
      assert.equal(scheduler.isProviderCircuitAffectedActor('w-1'), false);
      assert.equal(scheduler.isProviderCircuitAffectedActor('w-2'), true);

      scheduler.resetProviderCircuit('w-2');
      assert.equal(recoveredEvents.length, 1);
      assert.deepEqual(recoveredEvents[0]!.affectedActors, ['w-3']);
      assert.equal(scheduler.checkActorSchedulable('w-1', now + 10), null);
      assert.equal(scheduler.checkActorSchedulable('w-3', now + 10)?.reason, 'actor_quarantined');
    } finally {
      scheduler.close();
      h.cleanup();
    }
  });

  it('P1-2: turn.release never overwrites actors.status to idle when a subsequent turn is acquired synchronously or before GroupCommit flushes', async () => {
    const k = await startTestKernel({ prefix: 'leaf-sm-race-p1-2-', connectClient: false, serverOptions: { groupCommitMs: 40 } });
    try {
      await k.server.handleRequest({ id: crypto.randomUUID(), op: 'issue.create', issue: { id: 'I3674', num: 3674, title: 'Turn release race test issue', status: 'doing' } });
      await k.server.handleRequest({ id: crypto.randomUUID(), op: 'actor.upsert', actor: { id: 'w-race', kind: 'worker', name: 'Race Worker', status: 'idle', issueId: 'I3674' } });
      await k.server.handleRequest({ id: crypto.randomUUID(), op: 'inbox.post', message: { targetActorId: 'w-race', senderId: 'harness', kind: 'delegate', refId: 'I3674', readUrgency: 'now', payload: { text: 'back-to-back turn' } } });

      const acq1 = (await k.server.handleRequest({ id: crypto.randomUUID(), op: 'turn.acquire', actorId: 'w-race', turnId: 'turn-1' }, 'conn-1')) as { ok: boolean; leaseEpoch?: number };
      assert.equal(acq1.ok, true);
      assert.equal((k.db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-race'`).get() as { status: string }).status, 'running');

      let handoffAcquirePromise: Promise<unknown> | null = null;
      const unsub = k.server.scheduler.onWakeup((ev) => {
        if (ev.actorId === 'w-race' && ev.reason === 'turn_released_pending_inbox' && !handoffAcquirePromise) {
          handoffAcquirePromise = k.server.handleRequest({ id: crypto.randomUUID(), op: 'turn.acquire', actorId: 'w-race', turnId: 'turn-2' }, 'conn-2');
        }
      });

      const seqBeforeHandoff = k.db.getLatestSyncSeq();
      const rel1 = (await k.server.handleRequest({ id: crypto.randomUUID(), op: 'turn.release', actorId: 'w-race', turnId: 'turn-1', leaseEpoch: acq1.leaseEpoch }, 'conn-1')) as { released: boolean };
      unsub();
      assert.equal(rel1.released, true);
      assert.ok(handoffAcquirePromise);
      const acq2 = (await handoffAcquirePromise) as { ok: boolean; leaseEpoch?: number };
      assert.equal(acq2.ok, true);

      assert.equal(k.server.scheduler.getActiveTurn('w-race')?.turnId, 'turn-2');
      assert.equal((k.db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-race'`).get() as { status: string }).status, 'running');
      assert.equal(
        (k.db.raw.prepare(`SELECT json_extract(payload, '$.status') AS status FROM sync_actions WHERE seq > ? AND entity_type = 'actor' AND entity_id = 'w-race' ORDER BY seq DESC LIMIT 1`).get(seqBeforeHandoff) as { status: string } | undefined)?.status,
        'running',
      );

      // Scenario B: release enqueues idle write, then turn-3 acquires before batch flushes
      const seqBeforeBatchRace = k.db.getLatestSyncSeq();
      k.db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'w-race'`).run(Date.now());
      const [rel2Res, acq3Res, staleRelRes] = (await Promise.all([
        k.server.handleRequest({ id: crypto.randomUUID(), op: 'turn.release', actorId: 'w-race', turnId: 'turn-2', leaseEpoch: acq2.leaseEpoch }, 'conn-2'),
        k.server.handleRequest({ id: crypto.randomUUID(), op: 'turn.acquire', actorId: 'w-race', turnId: 'turn-3' }, 'conn-3'),
        k.server.handleRequest({ id: crypto.randomUUID(), op: 'turn.release', actorId: 'w-race', turnId: 'turn-2', leaseEpoch: acq2.leaseEpoch }, 'conn-2'),
      ])) as [{ released: boolean }, { ok: boolean; leaseEpoch?: number }, { released: boolean }];
      assert.equal(rel2Res.released, true);
      assert.equal(acq3Res.ok, true);
      assert.equal(staleRelRes.released, false);

      assert.equal(k.server.scheduler.getActiveTurn('w-race')?.turnId, 'turn-3');
      assert.equal((k.db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-race'`).get() as { status: string }).status, 'running');
      assert.equal(
        (k.db.raw.prepare(`SELECT json_extract(payload, '$.status') AS status FROM sync_actions WHERE seq > ? AND entity_type = 'actor' AND entity_id = 'w-race' ORDER BY seq DESC LIMIT 1`).get(seqBeforeBatchRace) as { status: string } | undefined)?.status,
        'running',
      );

      const rel3 = (await k.server.handleRequest({ id: crypto.randomUUID(), op: 'turn.release', actorId: 'w-race', turnId: 'turn-3', leaseEpoch: acq3Res.leaseEpoch }, 'conn-3')) as { released: boolean };
      assert.equal(rel3.released, true);
      assert.equal((k.db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-race'`).get() as { status: string }).status, 'idle');
    } finally {
      await k.cleanup();
    }
  });

  it('P1-3: wakeDueDeferredAndParkedIssues re-reads fresh in-tx row to prevent concurrent meta lost updates and spurious wakeups of closed or rescheduled issues', async () => {
    const h = openTempKernelDb('leaf-sm-race-p1-3-');
    const scheduler = new TurnScheduler(h.db, new SpendLedgerMap());
    const stmts = prepareIdleSweepStatements(h.db);
    const now = 1_760_000_000_000;

    try {
      h.db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at) VALUES ('root', 'root', 'Root', NULL, NULL, 'idle', NULL, '.', -1, 0, ?)`).run(now);

      const insIssue = h.db.raw.prepare(`INSERT INTO issues (id, num, title, status, priority, assignee_id, created_by, participants, defer_until, meta, created_at, updated_at) VALUES (?, ?, ?, 'todo', 1, 'root', 'root', '[]', ?, ?, ?, ?)`);
      insIssue.run('I-def-closed', 1, 'Deferred Closed', now - 1_000, '{}', now - 10_000, now - 10_000);
      insIssue.run('I-def-pushed', 2, 'Deferred Pushed', now - 1_000, '{}', now - 10_000, now - 10_000);
      insIssue.run('I-park-meta', 3, 'Parked Meta Race', null, JSON.stringify({ stage: 'parked', revisitAt: now - 1_000, initialTag: 'v1' }), now - 10_000, now - 10_000);
      insIssue.run('I-park-closed', 4, 'Parked Closed', null, JSON.stringify({ stage: 'parked', revisitAt: now - 1_000, keep: true }), now - 10_000, now - 10_000);
      insIssue.run('I-park-pushed', 5, 'Parked Pushed', null, JSON.stringify({ stage: 'parked', revisitAt: now - 1_000 }), now - 10_000, now - 10_000);

      let injected = false;
      const postedInbox: Array<{ refId?: string | null; targetActorId: string; kind: string }> = [];

      const res = await wakeDueDeferredAndParkedIssues(
        {
          db: h.db,
          scheduler,
          stmts,
          enqueueWrite: async <T>(fn: (tx: GroupCommitTx) => T): Promise<T> => {
            if (!injected) {
              injected = true;
              h.db.inTransaction(() => {
                h.db.raw.prepare(`UPDATE issues SET status = 'done', updated_at = ? WHERE id = 'I-def-closed'`).run(now - 10);
                h.db.raw.prepare(`UPDATE issues SET defer_until = ?, updated_at = ? WHERE id = 'I-def-pushed'`).run(now + 60_000, now - 10);
                h.db.raw.prepare(`UPDATE issues SET meta = ?, updated_at = ? WHERE id = 'I-park-meta'`).run(JSON.stringify({ stage: 'parked', revisitAt: now - 1_000, initialTag: 'v1', concurrentField: 'preserved-in-tx' }), now - 10);
                h.db.raw.prepare(`UPDATE issues SET status = 'done', updated_at = ? WHERE id = 'I-park-closed'`).run(now - 10);
                h.db.raw.prepare(`UPDATE issues SET meta = ?, updated_at = ? WHERE id = 'I-park-pushed'`).run(JSON.stringify({ stage: 'parked', revisitAt: now + 60_000 }), now - 10);
              });
            }
            const onCommits: Array<() => void> = [];
            const out = h.db.inTransaction(() => fn({ onCommit: (cb) => onCommits.push(cb) }));
            for (const cb of onCommits) cb();
            return out;
          },
          postInboxInTx: (msg) => {
            postedInbox.push({ refId: msg.refId, targetActorId: msg.targetActorId, kind: msg.kind });
            return { inboxSeq: postedInbox.length, syncSeq: postedInbox.length };
          },
        },
        now,
      );

      assert.deepEqual(res.revisitedIssues, ['I-park-meta']);
      assert.equal(res.wakeups, 1);
      assert.deepEqual(postedInbox.map((m) => m.refId), ['I-park-meta']);

      const finalMeta = JSON.parse((h.db.raw.prepare(`SELECT meta FROM issues WHERE id = 'I-park-meta'`).get() as { meta: string }).meta) as Record<string, unknown>;
      assert.deepEqual(finalMeta, { stage: 'todo', initialTag: 'v1', concurrentField: 'preserved-in-tx', revisitedAt: now, lastRevisitAt: now - 1_000 });

      assert.deepEqual({ ...(h.db.raw.prepare(`SELECT status, defer_until FROM issues WHERE id = 'I-def-closed'`).get() as { status: string; defer_until: number | null }) }, { status: 'done', defer_until: now - 1_000 });
      const parkClosedRow = h.db.raw.prepare(`SELECT status, meta FROM issues WHERE id = 'I-park-closed'`).get() as { status: string; meta: string };
      assert.equal(parkClosedRow.status, 'done');
      assert.equal((JSON.parse(parkClosedRow.meta) as { stage?: string }).stage, 'parked');
      assert.equal((h.db.raw.prepare(`SELECT defer_until FROM issues WHERE id = 'I-def-pushed'`).get() as { defer_until: number | null }).defer_until, now + 60_000);
      assert.deepEqual(JSON.parse((h.db.raw.prepare(`SELECT meta FROM issues WHERE id = 'I-park-pushed'`).get() as { meta: string }).meta), { stage: 'parked', revisitAt: now + 60_000 });
    } finally {
      scheduler.close();
      h.cleanup();
    }
  });

    it('(1): passes startupTx to recoverInterruptedActorsInTx so completed worker waits fire and interrupted work wakes post-commit', async () => {
      const dir = makeTmpDir('leaf-i4140-startup-');
      const dbPath = path.join(dir, 'state.db');
      const sockPath = path.join(dir, 'kernel.sock');
      const db = openKernelDb(dbPath);
      const now = Date.now();

      db.inTransaction(() => {
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, status, updated_at)
             VALUES ('agent1', 'root', 'Master', NULL, 'idle', ?),
                    ('worker-stale', 'worker', 'WorkerStale', 'agent1', 'running', ?),
                    ('worker-done', 'worker', 'WorkerDone', 'agent1', 'running', ?)`,
          )
          .run(now, now, now);

        const inboxRes = db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
             VALUES ('worker-stale', 'agent1', 'message', NULL, ?, 'now', ?, ?)`,
          )
          .run(JSON.stringify({ text: 'stuck job' }), now, now);
        const inboxSeq = Number(inboxRes.lastInsertRowid);

        db.raw
          .prepare(
            `INSERT INTO turn_attempts (
               attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts,
               status, started_at, updated_at
             ) VALUES ('att-running', 'worker-stale', 'turn-1', 1, 1, 1, 'running', ?, ?)`,
          )
          .run(now - 5000, now - 1000);
        db.raw
          .prepare(
            `INSERT INTO turn_attempt_inbox (
               attempt_id, actor_id, inbox_seq, attempt_num, status, updated_at
             ) VALUES ('att-running', 'worker-stale', ?, 1, 'running', ?)`,
          )
          .run(inboxSeq, now - 1000);

        // Only the worker with no pending deliveries may satisfy the parent wait.
        db.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
             VALUES ('msg-prev-1', 'worker-done', 'turn-prev', 'assistant', 'assistant', 'prior turn', ?, '{}')`,
          )
          .run(now - 6000);

        // Agent wait on 'worker-done' MUST fire during startup recovery via timers.onActorExited(..., startupTx)
        db.raw
          .prepare(
            `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, status, created_at)
             VALUES ('wait-stale-1', 'agent1', 'agent', 'worker-done', 'waiting', ?)`,
          )
          .run(now - 2000);
      });

      const server = new KernelServer(db, {
        socketPath: sockPath,
        groupCommitMs: 1,
        walCheckpointIntervalMs: 0,
        idleSweepIntervalMs: 0,
        disableTimers: true,
      });

      // Track whether wakeups fired before transport/server finished starting (startupTx must defer until post-commit & post-start!)
      const wakeupObservedStarted: Array<{ actorId: string; started: boolean }> = [];
      server.scheduler.onWakeup((evt) => {
        wakeupObservedStarted.push({
          actorId: evt.actorId,
          started: Boolean((server as unknown as { started: boolean }).started),
        });
      });

      try {
        await server.start();

        const actorRow = db.raw
          .prepare(`SELECT status FROM actors WHERE id = 'worker-stale'`)
          .get() as { status: string };
        assert.equal(actorRow.status, 'idle', 'interrupted actor must be reset to idle');

        const waitFired = await pollUntil(() => {
          const row = db.raw
            .prepare(`SELECT status, fired_at FROM actor_waits WHERE id = 'wait-stale-1'`)
            .get() as { status: string; fired_at: number | null } | undefined;
          return row?.status === 'fired' && row.fired_at !== null && row.fired_at > 0;
        }, 3000);
        assert.equal(
          waitFired,
          true,
          'startupTx must trigger timers.onActorExited so agent waits on interrupted actors fire post-commit',
        );

        const alerts = db.raw
          .prepare(`SELECT kind, payload FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'alert'`)
          .all() as Array<{ kind: string; payload: string }>;
        assert.equal(alerts.length, 0, 'a restart cannot exhaust even a one-attempt claim');
        assert.ok(wakeupObservedStarted.some(w => w.actorId === 'worker-stale'));
        assert.ok(
          wakeupObservedStarted.length > 0 && wakeupObservedStarted.every((w) => w.started === true),
          `all startup recovery wakeups must run post-commit after server.started=true, got ${JSON.stringify(wakeupObservedStarted)}`,
        );
      } finally {
        await server.close();
        db.close();
      }
    });

    it('WalCheckpointer detects unexpected Worker exit, reports error, restarts worker, and resumes WAL truncation', async () => {
      const walSizeBytes = (p: string): number => {
        try {
          return fs.statSync(`${p}-wal`).size;
        } catch {
          return 0;
        }
      };
      const writeBurst = (targetDb: ReturnType<typeof openKernelDb>, rows: number, payloadBytes = 4096): void => {
        const payload = 'x'.repeat(payloadBytes);
        const now = Date.now();
        const stmt = targetDb.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES (?, 'root', 'system', 'note', ?, ?, ?)`,
        );
        targetDb.raw.exec('BEGIN IMMEDIATE');
        try {
          for (let i = 0; i < rows; i += 1) {
            stmt.run(
              `note-${now}-${i}-${Math.random().toString(36).slice(2, 8)}`,
              `topic-${i}`,
              now,
              JSON.stringify({ systemPin: true, scope: 'global', topic: `topic-${i}`, content: payload }),
            );
          }
          targetDb.raw.exec('COMMIT');
        } catch (err) {
          try {
            targetDb.raw.exec('ROLLBACK');
          } catch {
            // ignore rollback errors
          }
          throw err;
        }
      };
      const dir = makeTmpDir('leaf-wal-restart-');
      const dbPath = path.join(dir, 'state.db');
      const db = openKernelDb(dbPath, { walAutoCheckpoint: 0 });
      const reportedErrors: Error[] = [];
      const cp = new WalCheckpointer(dbPath, {
        intervalMs: 30,
        truncateThresholdBytes: 64 * 1024,
        truncateThresholdFrames: 2000,
        idleTicksForTruncate: 100,
        restartDelayMs: 30,
        maxRestartDelayMs: 200,
        onError: (err) => reportedErrors.push(err),
      });

      try {
        cp.start();
        const started = await pollUntil(() => cp.getStats().runs >= 1, 4000);
        assert.equal(started, true, 'expected initial WAL checkpoint run');

        // Simulate unexpected background worker crash/exit (e.g. OOM or uncaught exception)
        const internal = cp as unknown as { worker: Worker | null };
        assert.ok(internal.worker, 'expected live worker instance');
        await internal.worker.terminate();

        const restarted = await pollUntil(
          () => cp.getStats().restarts >= 1 && cp.getStats().errors >= 1 && internal.worker !== null,
          4000,
        );
        assert.equal(restarted, true, 'expected WalCheckpointer to observe exit and respawn worker');
        assert.ok(reportedErrors.length >= 1, 'expected onError callback on unexpected worker exit');

        // Verify the respawned worker still truncates WAL after a burst write
        writeBurst(db, 80, 4096);
        assert.ok(walSizeBytes(dbPath) > 64 * 1024, 'expected WAL growth after burst write');
        const truncated = await pollUntil(
          () => walSizeBytes(dbPath) === 0 && cp.getStats().truncateSucceeded >= 1,
          5000,
        );
        assert.equal(truncated, true, 'respawned worker must truncate .db-wal back to 0');
      } finally {
        await cp.stop();
        db.close();
      }
    });

    it('(3): TimerScheduler.onActorTerminal cleans inboxDedupSeq entries for terminal actors', async () => {
      const dir = makeTmpDir('leaf-i4140-dedup-');
      const dbPath = path.join(dir, 'state.db');
      const sockPath = path.join(dir, 'kernel.sock');
      const db = openKernelDb(dbPath);
      const server = new KernelServer(db, {
        socketPath: sockPath,
        groupCommitMs: 1,
        walCheckpointIntervalMs: 0,
        idleSweepIntervalMs: 0,
      });
      await server.start();
      const client = new KernelClient(sockPath);
      await client.connect();

      try {
        await client.request({
          op: 'actor.upsert',
          actor: { id: 'worker-ephemeral', kind: 'worker', name: 'Ephemeral', status: 'idle' },
        });

        const futureDeliverAt = Date.now() + 600_000;
        await client.request({
          op: 'inbox.post',
          message: {
            targetActorId: 'worker-ephemeral',
            senderId: 'agent1',
            kind: 'message',
            dedupKey: 'reminder-1',
            deliverAt: futureDeliverAt,
            payload: { text: 'scheduled reminder 1' },
          },
        });
        await client.request({
          op: 'inbox.post',
          message: {
            targetActorId: 'worker-ephemeral',
            senderId: 'agent1',
            kind: 'message',
            dedupKey: 'reminder-2',
            deliverAt: futureDeliverAt + 1000,
            payload: { text: 'scheduled reminder 2' },
          },
        });

        const dedupMap = (server.timers as unknown as { inboxDedupSeq: Map<string, Set<number>> }).inboxDedupSeq;
        assert.equal(dedupMap.size, 2, 'expected 2 armed dedup entries before actor termination');

        await client.request({
          op: 'actor.kill',
          actorId: 'worker-ephemeral',
          reason: 'done',
        });

        assert.equal(
          dedupMap.size,
          0,
          'onActorTerminal must purge all inboxDedupSeq entries for the terminated actor',
        );
      } finally {
        await client.close();
        await server.close();
        db.close();
      }
    });

    // =========================================================================
    // Kernel UDS execd command executor killOnTimeout & backgrounded guard
    // =========================================================================
    // =========================================================================
    // delegate inbox FTS indexing, historical backfill, redaction, RBAC
    // =========================================================================
   it('(1): embedding indexer drains multi-batch backlog in O(N) without rescanning and survives inbox Retention GC', async () => {
      const dir = makeTmpDir('leaf-i4167-emb-');
      const dbPath = path.join(dir, 'state.db');
      const sockPath = path.join(dir, 'kernel.sock');
      const tracesDir = path.join(dir, 'traces');
      fs.mkdirSync(tracesDir, { recursive: true });
      const dims = DEFAULT_EMBEDDING_DIMS;
      const db = openKernelDb(dbPath);
      const t0 = 1_786_000_000_000;

      db.inTransaction(() => {
        const insIssue = db.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES (?, ?, ?, ?, 'todo', 2, ?, ?, '{}')`,
        );
        for (let i = 1; i <= 20; i += 1) {
          insIssue.run(`I${i}`, i, `Issue ${i}`, `Body ${i}`, t0, t0);
        }
        const insInbox = db.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, created_at)
           VALUES ('agent1', 'user', 'user_message', NULL, ?, ?, ?, ?)`,
        );
        for (let i = 1; i <= 10; i += 1) {
          insInbox.run(JSON.stringify({ text: `Consumed inbox ${i}` }), t0, t0, t0);
        }
      });

      const server = new KernelServer(db, {
        socketPath: sockPath,
        tracesDir,
        disableTimers: true,
        walCheckpointIntervalMs: 0,
        groupCommitMs: 1,
        env: {},
        embeddingIndexer: {
          enabled: true,
          model: 'local-i4167-test',
          dims,
          batchSize: 10,
          maxDocsPerRun: 10,
          intervalMs: 0,
          pruneOrphans: true,
          embedBatch: async (texts, opts) => texts.map((t) => deterministicVec(t, opts.dims)),
          env: {},
        },
      });
      await server.start();

      try {
        // Run 1: single full scan discovers all 30 docs, embeds first 10, caches remaining 20
        const r1 = await server.triggerEmbeddingIndex();
        assert.ok(r1);
        assert.equal(r1.scanMode, 'full');
        assert.equal(r1.scanned, 30);
        assert.equal(r1.hashedDocs, 30);
        assert.equal(r1.indexed, 10);
        assert.equal(r1.remainingPending, 20);

        // Run 2 & 3: MUST drain remaining 20 docs in O(1) scan / 0 rehashing (NO O(N²) full rescan!)
        const r2 = await server.triggerEmbeddingIndex();
        assert.ok(r2);
        assert.equal(r2.scanMode, 'incremental');
        assert.equal(r2.scanned, 0, 'backlog drain must not rescan base tables');
        assert.equal(r2.hashedDocs, 0, 'backlog drain must not rehash corpus');
        assert.equal(r2.indexed, 10);
        assert.equal(r2.remainingPending, 10);

        const r3 = await server.triggerEmbeddingIndex();
        assert.ok(r3);
        assert.equal(r3.scanMode, 'incremental');
        assert.equal(r3.scanned, 0);
        assert.equal(r3.hashedDocs, 0);
        assert.equal(r3.indexed, 10);
        assert.equal(r3.remainingPending, 0);

        // Run 4: clean noop
        const r4 = await server.triggerEmbeddingIndex();
        assert.ok(r4);
        assert.equal(r4.scanMode, 'noop');
        assert.equal(r4.scanned, 0);
        assert.equal(r4.hashedDocs, 0);
        assert.equal(r4.skippedUnchanged, 30);
        assert.equal(server.getMetrics().embeddingIndexer.fullScans, 1);

        // Simulate Retention GC trimming 5 old consumed inbox rows (trigger deletes their context_embeddings too)
        db.raw.prepare(`DELETE FROM inbox WHERE seq IN (SELECT seq FROM inbox ORDER BY seq ASC LIMIT 5)`).run();

        // Run 5: MUST stay noop (0 scanned, 0 hashed, NO full rescan!)
        const r5 = await server.triggerEmbeddingIndex();
        assert.ok(r5);
        assert.equal(r5.scanMode, 'noop', 'Retention GC inbox deletion must NOT bust incremental watermark');
        assert.equal(r5.scanned, 0);
        assert.equal(r5.hashedDocs, 0);
        assert.equal(r5.skippedUnchanged, 25);
        assert.equal(server.getMetrics().embeddingIndexer.fullScans, 1);

        // Simultaneously trim 2 more inbox rows AND insert 1 new inbox row -> incremental scan of ONLY 1 doc!
        db.raw.prepare(`DELETE FROM inbox WHERE seq IN (SELECT seq FROM inbox ORDER BY seq ASC LIMIT 2)`).run();
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
             VALUES ('agent1', 'user', 'user_message', NULL, ?, ?, ?)`,
          )
          .run(JSON.stringify({ text: 'Fresh post-GC inbox message' }), t0 + 1000, t0 + 1000);

        const r6 = await server.triggerEmbeddingIndex();
        assert.ok(r6);
        assert.equal(r6.scanMode, 'incremental');
        assert.equal(r6.scanned, 1);
        assert.equal(r6.hashedDocs, 1);
        assert.equal(r6.indexed, 1);
        assert.equal(server.getMetrics().embeddingIndexer.fullScans, 1);

        // External non-GC mutation of context_embeddings still self-heals via full scan
        db.raw.prepare(`DELETE FROM context_embeddings WHERE doc_id = 'issue:I1'`).run();
        const r7 = await server.triggerEmbeddingIndex();
        assert.ok(r7);
        assert.equal(r7.scanMode, 'full');
        assert.equal(r7.indexed, 1);
        assert.equal(server.getMetrics().embeddingIndexer.fullScans, 2);
      } finally {
        await server.close();
        db.close();
      }
    });

    it('(2): RetentionGc prunes worktree_leases & node_pairing_tokens, drops 5 unused indexes, and eliminates full-table GC/snapshot scans', async () => {
      const dir = makeTmpDir('leaf-i4167-gc-');
      const dbPath = path.join(dir, 'state.db');

      let db = openKernelDb(dbPath);
      // Recreate all 5 obsolete write-amplification indexes to verify migration actively drops them
      db.raw.exec(`
        CREATE INDEX IF NOT EXISTS idx_messages_feed_hist ON messages_meta(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_messages_dream_created ON messages_meta(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_issues_has_links ON issues(updated_at);
        CREATE INDEX IF NOT EXISTS idx_search_temporal_invalid ON search_temporal(entity_kind, invalid_at);
        CREATE INDEX IF NOT EXISTS idx_owner_issue_state_unread ON owner_issue_state(manual_unread);
      `);
      db.close();

      db = openKernelDb(dbPath);
      try {
        const remainingUnused = db.raw
          .prepare(
            `SELECT name FROM sqlite_master
             WHERE type = 'index'
               AND name IN (
                 'idx_messages_feed_hist',
                 'idx_messages_dream_created',
                 'idx_issues_has_links',
                 'idx_search_temporal_invalid',
                 'idx_owner_issue_state_unread'
               )`,
          )
          .all();
        assert.deepEqual(remainingUnused, [], 'all 5 zero-use write-amplification indexes must be dropped');

        // Verify EXPLAIN QUERY PLAN for all 4 existing GC probes + 2 new GC probes + deliverables snapshot
        const planText = (sql: string): string =>
          (db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>)
            .map((r) => r.detail)
            .join(' | ');

        assert.match(
          planText(`SELECT 1 AS ok FROM provider_spend_accounting WHERE created_at < 100 LIMIT 1`),
          /SEARCH provider_spend_accounting USING COVERING INDEX idx_provider_spend_accounting_created/,
        );
        assert.match(
          planText(`SELECT 1 AS ok FROM release_turn_outcomes WHERE settled_at < 100 LIMIT 1`),
          /SEARCH release_turn_outcomes USING COVERING INDEX idx_release_turn_outcomes_settled/,
        );
        assert.match(
          planText(
            `SELECT ta.actor_id, ta.attempt_id FROM turn_attempts ta
             WHERE ta.status != 'running' AND ta.settled_at IS NOT NULL AND ta.settled_at < 100
               AND ta.lease_epoch < (SELECT COALESCE(MAX(lease_epoch), 0) FROM turn_attempts) LIMIT 1`,
          ),
          /SEARCH ta USING INDEX idx_turn_attempts_settled_gc/,
        );
        assert.match(
          planText(
            `SELECT 1 AS ok FROM actor_waits WHERE status IN ('fired', 'cancelled') AND COALESCE(fired_at, created_at) < 100 LIMIT 1`,
          ),
          /SEARCH actor_waits USING COVERING INDEX idx_actor_waits_settled_gc/,
        );
        assert.match(
          planText(
            `SELECT 1 AS ok FROM worktree_leases WHERE status IN ('released', 'expired') AND COALESCE(released_at, expires_at) < 100 LIMIT 1`,
          ),
          /SEARCH worktree_leases USING INDEX idx_worktree_leases_settled_gc/,
        );
        assert.match(
          planText(`SELECT 1 AS ok FROM node_pairing_tokens WHERE expires_at < 100 LIMIT 1`),
          /SEARCH node_pairing_tokens USING COVERING INDEX idx_node_pairing_tokens_expires/,
        );
        assert.match(
          planText(`SELECT COALESCE(MAX(content_mtime), 0) FROM deliverables WHERE content_mtime IS NOT NULL`),
          /SEARCH deliverables USING COVERING INDEX idx_deliverables_content_mtime/,
        );
        assert.match(
          planText(`SELECT COUNT(*) FROM deliverables`),
          /USING COVERING INDEX idx_deliverables_at/,
        );

        // Seed worktree_leases & node_pairing_tokens and verify bounded RetentionGc pruning
        const now = Date.now();
        const oldTs = now - 10 * 24 * 60 * 60 * 1000;
        const freshTs = now - 60 * 1000;

        db.inTransaction(() => {
          const insLease = db.raw.prepare(
            `INSERT INTO worktree_leases (
               lease_id, node_id, actor_id, worktree_path, lease_epoch, status,
               acquired_at, heartbeat_at, expires_at, released_at
             ) VALUES (?, 'local', ?, ?, 1, ?, ?, ?, ?, ?)`,
          );
          insLease.run('wl-old-released', 'w1', '/wt/1', 'released', oldTs, oldTs, oldTs + 1000, oldTs + 500);
          insLease.run('wl-old-expired', 'w2', '/wt/2', 'expired', oldTs, oldTs, oldTs + 1000, null);
          insLease.run('wl-fresh-released', 'w3', '/wt/3', 'released', freshTs, freshTs, freshTs + 1000, freshTs);
          insLease.run('wl-old-active', 'w4', '/wt/4', 'active', oldTs, now, now + 60_000, null);
          insLease.run('wl-old-waiting', 'w5', '/wt/5', 'waiting_node', oldTs, now, now + 60_000, null);

          const insTok = db.raw.prepare(
            `INSERT INTO node_pairing_tokens (
               pair_id, code_hash_sha256, created_at, expires_at, used_at
             ) VALUES (?, ?, ?, ?, ?)`,
          );
          insTok.run('pair-old-1', 'hash-old-1', oldTs, oldTs + 300_000, oldTs + 10_000);
          insTok.run('pair-old-2', 'hash-old-2', oldTs, oldTs + 300_000, null);
          insTok.run('pair-fresh', 'hash-fresh', freshTs, now + 300_000, null);
        });

        const gc = new RetentionGc(db, {
          worktreeLeasesRetentionMs: 7 * 24 * 60 * 60 * 1000,
          nodePairingTokensRetentionMs: 7 * 24 * 60 * 60 * 1000,
        });
        const res = await gc.runCycle(async (fn) => db.inTransaction(() => fn({ onCommit: () => {} })), now);

        assert.equal(res.worktreeLeasesPruned, 2);
        assert.equal(res.nodePairingTokensPruned, 2);

        const remainingLeaseIds = (
          db.raw.prepare(`SELECT lease_id FROM worktree_leases ORDER BY lease_id ASC`).all() as Array<{ lease_id: string }>
        ).map((r) => r.lease_id);
        assert.deepEqual(remainingLeaseIds, ['wl-fresh-released', 'wl-old-active', 'wl-old-waiting']);

        const remainingTokenIds = (
          db.raw.prepare(`SELECT pair_id FROM node_pairing_tokens ORDER BY pair_id ASC`).all() as Array<{ pair_id: string }>
        ).map((r) => r.pair_id);
        assert.deepEqual(remainingTokenIds, ['pair-fresh']);
      } finally {
        db.close();
      }
    });

    // =========================================================================
    // (Kernel side): Barrel re-export of context-read symbols
    // =========================================================================
    it('exports CONTEXT_READ_OPS, EXISTING_CONTEXT_READ_OPS, and isContextRead from packages/kernel/src/index.ts barrel', () => {
      assert.ok(CONTEXT_READ_OPS instanceof Set);
      assert.ok(EXISTING_CONTEXT_READ_OPS instanceof Set);
      assert.equal(CONTEXT_READ_OPS.has('issue.list'), true);
      assert.equal(CONTEXT_READ_OPS.has('search.query'), true);
      assert.equal(EXISTING_CONTEXT_READ_OPS.has('issue.get'), true);
      assert.equal(EXISTING_CONTEXT_READ_OPS.has('actor.list'), true);
      assert.equal(isContextRead({ id: '1', op: 'search.query', query: 'x' } as KernelRequest), true);
      assert.equal(isContextRead({ id: '2', op: 'ping' } as KernelRequest), false);
    });
  });
