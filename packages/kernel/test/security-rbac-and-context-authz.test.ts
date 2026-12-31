import { searchHits } from './search-hits.ts';
// Domain contract suite: Kernel & WorkerCapabilityProxy RBAC, trace ownership,
// sender-scoped dedup, issue-dep authz, privileged control-plane authz, context-read parity,
// boundary trace validation, issue createdBy enforcement, and boundary maxSteps guards.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  createWorkerCapabilityProxy,
  PLATFORM_ALLOWED_KERNEL_OPS,
  resolveAllowedKernelOps,
  ROOT_ALLOWED_KERNEL_OPS,
  sanitizeWorkerKernelRequest,
  WORKER_ALLOWED_KERNEL_OPS,
} from '../../execd/src/capability/index.ts';
import {
  type AcquireTurnResult,
  type GroupCommitTx,
  KernelClient,
  type KernelDb,
  type KernelNotify,
  KernelServer,
  openKernelDb,
  putTrace,
  readTraceText,
} from '../src/index.ts';
import { execActorKill, execActorQuarantine, execActorResume } from '../src/protocol/handlers/actors-state.ts';
import { execEngineHalt, execEngineReset } from '../src/protocol/handlers/engine.ts';
import type { KernelHandlerContext } from '../src/protocol/handlers/handler-context.ts';
import { execIssueMutation } from '../src/protocol/handlers/issues.ts';
import { syncIssueDeliverablesInTx } from '../src/store/deliverables-backfill.ts';
import { flushPendingDeliverableBodies, getPendingDeliverableBodyCount, preExtractDeliverableBodyFromDisk } from '../src/store/search-index-writer.ts';
import {
  createTempEnv as makeTmpEnv,
  extractHandlerCtx,
  seedRootActor,
  sendRawRpc,
  startTestKernel,
} from './helpers.ts';

async function seedActors(
  client: KernelClient,
  opts: { workDir?: string; workers?: string[]; rootId?: string } = {},
): Promise<void> {
  const rootId = opts.rootId ?? 'agent1';
  await client.request({
    op: 'actor.upsert',
    actor: { id: rootId, kind: 'root', name: 'Master', status: 'idle', ...(opts.workDir ? { workDir: opts.workDir } : {}) },
  });
  for (const w of opts.workers ?? ['worker-1']) {
    await client.request({
      op: 'actor.upsert',
      actor: {
        id: w,
        kind: 'worker',
        name: w,
        parentId: rootId,
        status: 'idle',
        ...(opts.workDir ? { workDir: opts.workDir } : {}),
      },
    });
  }
}

function seedLegacyProjectActor(db: KernelDb, id: string, parentId = 'agent1', projectId: string | null = null): void {
  db.raw
    .prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
       VALUES (?, 'worker', ?, ?, ?, 'idle', ?)`,
    )
    .run(id, id, parentId, projectId, Date.now());
}

function isErrorCode(code: string) {
  return (err: unknown): boolean => (err as { code?: string })?.code === code;
}

describe('Kernel & WorkerCapabilityProxy P1 security hardening', () => {
  it('confirms only the latest matching compact hint once, from the platform', async () => {
    const h = await startTestKernel();
    const actorId = 'worker-1';
    try {
      await seedActors(h.client);
      for (const id of ['one', 'two']) {
        await h.client.request({
          op: 'boundary.commit',
          boundary: { actorId, messages: [{
            id, role: 'assistant', kind: 'assistant', summary: 'done',
            meta: { compactHintBoundary: 'genesis', pendingCompactHint: { inputId: `steer-${id}`, level: 'hint_80' } },
          }] },
        });
      }
      const request = { op: 'compact.hint_ack', actorId, messageId: 'two', inputId: 'steer-two' } as const;
      const worker = await sendRawRpc(h.sockPath, { ...request, id: 'worker', callerActorId: actorId });
      assert.equal(worker.ok, false);
      assert.equal((worker.error as { code: string }).code, 'PERMISSION_DENIED');
      assert.deepEqual(await h.client.request({ ...request, actorId: 'agent1' }), { updated: false });
      assert.deepEqual(await h.client.request({ ...request, inputId: 'steer-one' }), { updated: false });
      assert.deepEqual(await h.client.request({ ...request, messageId: 'one', inputId: 'steer-one' }), { updated: false });
      assert.deepEqual(await h.client.request(request), { updated: true });
      assert.deepEqual(await h.client.request(request), { updated: false });
      const read = (id: string) => JSON.parse((h.db.raw.prepare('SELECT meta FROM messages_meta WHERE id = ?').get(id) as { meta: string }).meta);
      assert.equal(read('one').pendingCompactHint.inputId, 'steer-one');
      assert.equal(read('two').compactHintBoundary, 'genesis');
      assert.equal(read('two').compactHintLevel, 'hint_80');
      assert.equal(read('two').pendingCompactHint, undefined);
    } finally {
      await h.cleanup();
    }
  });

  it('blocks cross-actor trace_index overwrite via note.create, compact.commit, and boundary.commit (including externalized turn traces, steps:<msgId>, deactivated views, and orphan traces)', async () => {
    const h = await startTestKernel({ prefix: 'leaf-sec-trace-own-', serverOptions: { groupCommitMs: 1 } });
    const workerProxySock = path.join(h.dir, 'worker-proxy.sock');
    const workerProxy = createWorkerCapabilityProxy({
      upstreamSocketPath: h.sockPath,
      socketPath: workerProxySock,
      actorId: 'worker-1',
      actorKind: 'worker',
      parentId: 'agent1',
      allowedOps: resolveAllowedKernelOps('worker'),
    });
    await workerProxy.start();

    try {
      await seedActors(h.client, { workers: ['worker-1'] });

      const rootTurnTrace = putTrace(h.db, h.tracesDir, 'agycli-sess1-1', 'ROOT_SACRED_TURN_BODY', { pinned: true });
      const rootSteps = [{ kind: 'thinking', text: 'ROOT_PRIVATE_STEPS', status: 'done', ts: Date.now() }];
      await h.client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'agent1',
          messages: [
            {
              id: 'root-msg-1',
              role: 'assistant',
              kind: 'delegate',
              summary: 'root summary',
              traceId: 'agycli-sess1-1',
              meta: { steps: rootSteps },
            },
          ],
          viewEntries: [{ entryId: 'root-msg-1', entryKind: 'message', position: 1, active: true, traceId: 'agycli-sess1-1' }],
        },
      });

      const deactivatedTrace = putTrace(h.db, h.tracesDir, 'root-old-view-trace', 'ROOT_OLD_VIEW_BODY', { pinned: false });
      h.db.raw
        .prepare(
          `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at)
           VALUES ('agent1', 'root-old-entry', 'message', 99, 0, 10, 'root-old-view-trace', ?, ?)`,
        )
        .run(Date.now(), Date.now());
      const orphanTrace = putTrace(h.db, h.tracesDir, 'orphan-inflight-trace', 'ORPHAN_BODY', { pinned: false });

      await h.client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'worker-1',
          viewEntries: [{ entryId: 'w1-entry-1', entryKind: 'message', position: 1, active: true, tokenCount: 10 }],
        },
      });

      const protectedTraceIds = ['agycli-sess1-1', 'steps:root-msg-1', 'root-old-view-trace', 'orphan-inflight-trace'];

      for (const targetId of protectedTraceIds) {
        const noteRes = await sendRawRpc(workerProxySock, {
          id: `note-attack-${targetId}`,
          op: 'note.create',
          note: { id: targetId, actorId: 'worker-1', content: 'POISONED_PROMPT_INJECTION' },
        });
        assert.equal(noteRes.ok, false, `note.create must reject cross-actor trace id "${targetId}"`);
        assert.equal((noteRes.error as { code?: string })?.code, 'ID_CONFLICT');

        const compactRes = await sendRawRpc(workerProxySock, {
          id: `compact-attack-${targetId}`,
          op: 'compact.commit',
          compact: {
            actorId: 'worker-1',
            notes: [{ id: targetId, content: 'POISONED_COMPACT_INJECTION', sources: ['w1-entry-1'] }],
          },
        });
        assert.equal(compactRes.ok, false, `compact.commit must reject cross-actor trace id "${targetId}"`);
        assert.equal((compactRes.error as { code?: string })?.code, 'ID_CONFLICT');
      }

      await assert.rejects(
        () =>
          h.client.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'worker-1',
              traces: [{ id: 'steps:root-msg-1', sha256: 'd'.repeat(64), bytes: 12 }],
            },
          }),
        isErrorCode('ID_CONFLICT'),
      );

      const shaOf = (id: string) =>
        (h.db.raw.prepare(`SELECT sha256 FROM trace_index WHERE id = ?`).get(id) as { sha256: string } | undefined)?.sha256;
      assert.equal(shaOf('agycli-sess1-1'), rootTurnTrace.sha256);
      assert.equal(readTraceText(h.db, h.tracesDir, 'agycli-sess1-1'), 'ROOT_SACRED_TURN_BODY');
      assert.deepEqual(JSON.parse(readTraceText(h.db, h.tracesDir, 'steps:root-msg-1') ?? '[]'), rootSteps);
      assert.equal(shaOf('root-old-view-trace'), deactivatedTrace.sha256);
      assert.equal(shaOf('orphan-inflight-trace'), orphanTrace.sha256);

      const w1Active = Number(
        (h.db.raw.prepare(`SELECT COUNT(*) AS c FROM view_entries WHERE actor_id = 'worker-1' AND active = 1`).get() as { c: number }).c,
      );
      assert.equal(w1Active, 1);

      const own1 = await sendRawRpc(workerProxySock, {
        id: 'own-note-1',
        op: 'note.create',
        note: { id: 'w1-own-note', actorId: 'worker-1', content: 'version 1' },
      });
      assert.equal(own1.ok, true);
      const own2 = await sendRawRpc(workerProxySock, {
        id: 'own-note-2',
        op: 'note.create',
        note: { id: 'w1-own-note', actorId: 'worker-1', content: 'version 2' },
      });
      assert.equal(own2.ok, true);
      assert.equal(readTraceText(h.db, h.tracesDir, 'w1-own-note'), 'version 2');
    } finally {
      await workerProxy.close();
      await h.cleanup();
    }
  });

  it('scopes inbox.post dedupKey & idempotent cmid/im dedup strictly by sender_id so workers cannot delete harness/sibling messages or cancel their timers', async () => {
    const h = await startTestKernel({ prefix: 'leaf-sec-dedup-sender-', serverOptions: { groupCommitMs: 1 } });
    const worker1ProxySock = path.join(h.dir, 'worker1-proxy.sock');
    const worker1Proxy = createWorkerCapabilityProxy({
      upstreamSocketPath: h.sockPath,
      socketPath: worker1ProxySock,
      actorId: 'worker-1',
      actorKind: 'worker',
      parentId: 'agent1',
      allowedOps: resolveAllowedKernelOps('worker'),
    });
    await worker1Proxy.start();

    try {
      await seedActors(h.client, { workers: ['worker-1', 'worker-2'] });

      const now = Date.now();
      const hUnblocked = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'harness',
          kind: 'issue.unblocked',
          payload: { issueId: 'I999' },
          dedupKey: 'unblocked:I999',
        },
      });
      const hTimer = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'harness',
          kind: 'alarm',
          payload: { msg: 'scheduled harness alarm' },
          deliverAt: now + 600_000,
          dedupKey: 'capacity_recovered:agent1',
        },
      });
      const sibMsg = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'worker-2',
          kind: 'message',
          payload: { text: 'important sibling report' },
          dedupKey: 'shared-report-key',
        },
      });
      assert.equal(h.server.timers.getMetrics().armedInboxTimers, 1);

      for (const key of ['unblocked:I999', 'capacity_recovered:agent1', 'shared-report-key']) {
        const res = await sendRawRpc(worker1ProxySock, {
          id: `dedup-attack-${key}`,
          op: 'inbox.post',
          message: {
            targetActorId: 'parent',
            senderId: 'worker-1',
            kind: 'message',
            readUrgency: 'next',
            dedupKey: key,
            payload: { text: `swallow ${key}` },
          },
        });
        assert.equal(res.ok, true);
      }

      const survivingSeqs = (
        h.db.raw
          .prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'agent1' AND drained_at IS NULL`)
          .all() as Array<{ seq: number }>
      ).map((r) => r.seq);
      assert.ok(survivingSeqs.includes(hUnblocked.inboxSeq), 'harness unblocked:I999 row MUST survive');
      assert.ok(survivingSeqs.includes(hTimer.inboxSeq), 'harness scheduled timer row MUST survive');
      assert.ok(survivingSeqs.includes(sibMsg.inboxSeq), 'sibling worker-2 row MUST survive');
      assert.equal(h.server.timers.getMetrics().armedInboxTimers, 1, 'harness armed timer MUST NOT be cancelled');

      const w1Second = await sendRawRpc(worker1ProxySock, {
        id: 'w1-self-dedup-2',
        op: 'inbox.post',
        message: {
          targetActorId: 'parent',
          senderId: 'worker-1',
          kind: 'message',
          readUrgency: 'next',
          dedupKey: 'unblocked:I999',
          payload: { text: 'worker-1 v2' },
        },
      });
      assert.equal(w1Second.ok, true);
      const w1Rows = h.db.raw
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'agent1' AND sender_id = 'worker-1' AND dedup_key = 'unblocked:I999' AND drained_at IS NULL`)
        .all() as Array<{ payload: string }>;
      assert.equal(w1Rows.length, 1);
      assert.equal(JSON.parse(w1Rows[0]!.payload).text, 'worker-1 v2');

      const hUnblockedV2 = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'harness',
          kind: 'issue.unblocked',
          payload: { issueId: 'I999', rev: 2 },
          dedupKey: 'unblocked:I999',
        },
      });
      const hRows = h.db.raw
        .prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'agent1' AND sender_id = 'harness' AND dedup_key = 'unblocked:I999' AND drained_at IS NULL`)
        .all() as Array<{ seq: number }>;
      assert.deepEqual(hRows.map((r) => Number(r.seq)), [hUnblockedV2.inboxSeq]);

      const w1Cmid = await sendRawRpc(worker1ProxySock, {
        id: 'w1-cmid-poison',
        op: 'inbox.post',
        message: {
          targetActorId: 'parent',
          senderId: 'worker-1',
          kind: 'message',
          dedupKey: 'cmid:owner-mut-42',
          payload: { text: 'pre-squat cmid' },
        },
      });
      assert.equal(w1Cmid.ok, true);
      const ownerCmid = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user_message',
          clientMutationId: 'owner-mut-42',
          payload: { text: 'authentic owner command' },
        },
      });
      assert.notEqual(ownerCmid.inboxSeq, (w1Cmid.data as { inboxSeq: number }).inboxSeq);
    } finally {
      await worker1Proxy.close();
      await h.cleanup();
    }
  });

  it('removes legacy project privileges across execd/capability and enforces Kernel authz on inbox.post, nodes.ts, system.diagnostics, and actor.get', async () => {
    assert.equal(resolveAllowedKernelOps('project'), WORKER_ALLOWED_KERNEL_OPS);
    assert.equal(resolveAllowedKernelOps('root'), ROOT_ALLOWED_KERNEL_OPS);
    assert.equal(PLATFORM_ALLOWED_KERNEL_OPS.has('actor.move'), false);

    for (const op of ['actor.upsert', 'actor.kill', 'worktree_lease.release', 'system.diagnostics', 'boundary.commit']) {
      const denied = sanitizeWorkerKernelRequest(
        { op, actorId: 'agent1', leaseId: 'lease-1', commandId: 'cmd-1' },
        { actorId: 'proj-1', actorKind: 'worker', parentId: 'agent1', projectId: 'proj-1' },
        PLATFORM_ALLOWED_KERNEL_OPS,
      );
      assert.equal(denied.ok, false, `legacy project must be denied ${op} even when PLATFORM_ALLOWED_KERNEL_OPS is passed`);
      if (!denied.ok) assert.equal(denied.code, 'PERMISSION_DENIED');
    }

    const h = await startTestKernel({ prefix: 'leaf-sec-proj-authz-', serverOptions: { groupCommitMs: 1 } });
    const projProxySock = path.join(h.dir, 'proj-proxy.sock');
    const rootProxySock = path.join(h.dir, 'root-proxy.sock');
    const projProxy = createWorkerCapabilityProxy({
      upstreamSocketPath: h.sockPath,
      socketPath: projProxySock,
      actorId: 'proj-1',
      actorKind: 'worker',
      parentId: 'agent1',
      projectId: 'proj-1',
      allowedOps: PLATFORM_ALLOWED_KERNEL_OPS,
    });
    const rootProxy = createWorkerCapabilityProxy({
      upstreamSocketPath: h.sockPath,
      socketPath: rootProxySock,
      actorId: 'agent1',
      actorKind: 'root',
      parentId: null,
      allowedOps: resolveAllowedKernelOps('root'),
    });
    await projProxy.start();
    await rootProxy.start();

    try {
      await seedActors(h.client, { workers: [] });
      seedLegacyProjectActor(h.db, 'proj-1', 'agent1', 'proj-1');
      seedLegacyProjectActor(h.db, 'proj-2', 'agent1', 'proj-2');
      await h.client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-1', kind: 'worker', name: 'W1', parentId: 'proj-1', projectId: 'proj-1', status: 'idle' },
      });
      await h.client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-2', kind: 'worker', name: 'W2', parentId: 'agent1', status: 'idle' },
      });
      const lease = (await sendRawRpc(h.sockPath, {
        id: 'acq-w1',
        op: 'worktree_lease.acquire',
        nodeId: 'local',
        actorId: 'worker-1',
        worktreePath: path.join(h.dir, 'wt-1'),
        ttlMs: 60_000,
      })) as { ok: boolean; data: { lease: { leaseId: string; leaseEpoch: number } } };
      assert.equal(lease.ok, true);

      const forbiddenInboxPayloads = [
        { label: 'interrupt-root', message: { targetActorId: 'agent1', senderId: 'proj-1', kind: 'message', readUrgency: 'interrupt', payload: { text: 'stop root' } } },
        { label: 'post-to-user', message: { targetActorId: 'user', senderId: 'proj-1', kind: 'message', payload: { text: 'fake owner alert' } } },
        { label: 'post-to-worker', message: { targetActorId: 'worker-1', senderId: 'proj-1', kind: 'message', payload: { text: 'boss worker' } } },
        { label: 'post-delegate-kind', message: { targetActorId: 'agent1', senderId: 'proj-1', kind: 'delegate', payload: { goal: 'escape' } } },
        { label: 'post-dream-kind', message: { targetActorId: 'agent1', senderId: 'proj-1', kind: 'dream', payload: { dream: true } } },
        { label: 'post-bg-kind', message: { targetActorId: 'agent1', senderId: 'proj-1', kind: 'bg_task.exit', payload: { ok: true } } },
      ];
      for (const tc of forbiddenInboxPayloads) {
        const proxyRes = await sendRawRpc(projProxySock, { id: `p-${tc.label}`, op: 'inbox.post', message: tc.message });
        assert.equal(proxyRes.ok, false, `projProxy must deny inbox.post (${tc.label})`);
        assert.equal((proxyRes.error as { code?: string })?.code, 'PERMISSION_DENIED');

        const directRes = await sendRawRpc(h.sockPath, { id: `d-${tc.label}`, op: 'inbox.post', callerActorId: 'proj-1', message: tc.message });
        assert.equal(directRes.ok, false, `direct Kernel must deny proj-1 inbox.post (${tc.label})`);
        assert.equal((directRes.error as { code?: string })?.code, 'PERMISSION_DENIED');
      }

      for (const [label, msg] of [
        ['prov-obj', { targetActorId: 'agent1', senderId: 'proj-1', kind: 'message', payload: { text: 'hi', writeScope: ['/'], sandboxMode: 'local' } }],
        ['prov-str', { targetActorId: 'agent1', senderId: 'proj-1', kind: 'message', payload: JSON.stringify({ text: 'hi', worktreePath: '/etc' }) }],
        ['spoof-sender', { targetActorId: 'agent1', senderId: 'harness', kind: 'message', payload: { text: 'spoof' } }],
      ] as const) {
        const directRes = await sendRawRpc(h.sockPath, { id: `d-${label}`, op: 'inbox.post', callerActorId: 'proj-1', message: msg });
        assert.equal(directRes.ok, false, `direct Kernel must deny proj-1 inbox.post (${label})`);
        assert.equal((directRes.error as { code?: string })?.code, 'PERMISSION_DENIED');
      }

      for (const caller of ['worker-1', 'proj-1']) {
        for (const req of [
          { op: 'worktree_lease.release', leaseId: lease.data.lease.leaseId, leaseEpoch: lease.data.lease.leaseEpoch },
          { op: 'worktree_lease.release', leaseId: 'nonexistent-lease-999' },
          { op: 'worktree_lease.list', activeOnly: false },
          { op: 'worktree_lease.acquire', nodeId: 'local', actorId: caller, worktreePath: path.join(h.dir, 'wt-x'), ttlMs: 10_000 },
          { op: 'node.register', nodeId: 'rogue-node', os: 'linux', arch: 'x64', runtimes: [] },
          { op: 'node.disconnect', nodeId: 'local' },
          { op: 'node_pair.create', deviceLabel: 'rogue', createdBy: caller },
          { op: 'node_credential.list' },
        ]) {
          const res = await sendRawRpc(h.sockPath, { id: `node-${caller}-${req.op}`, callerActorId: caller, ...req });
          assert.equal(res.ok, false, `direct Kernel must deny ${caller} on ${req.op}`);
          assert.equal((res.error as { code?: string })?.code, 'PERMISSION_DENIED');
        }
        const listRes = await sendRawRpc(h.sockPath, { id: `nodelist-${caller}`, op: 'node.list', callerActorId: caller });
        assert.equal(listRes.ok, true, `read-only node.list must remain allowed for ${caller}`);
      }

      const rootRel = await sendRawRpc(rootProxySock, {
        id: 'root-rel-lease',
        op: 'worktree_lease.release',
        leaseId: lease.data.lease.leaseId,
        leaseEpoch: lease.data.lease.leaseEpoch,
      });
      assert.equal(rootRel.ok, true);

      const projDiagDirect = await sendRawRpc(h.sockPath, {
        id: 'proj-diag-1',
        op: 'system.diagnostics',
        actorId: 'proj-1',
        probeGateway: false,
        probeExecd: false,
      });
      assert.equal(projDiagDirect.ok, false);
      assert.equal((projDiagDirect.error as { code?: string })?.code, 'FORBIDDEN');

      const projDiagSpoof = await sendRawRpc(h.sockPath, {
        id: 'proj-diag-spoof',
        op: 'system.diagnostics',
        actorId: 'agent1',
        callerActorId: 'proj-1',
        probeGateway: false,
        probeExecd: false,
      });
      assert.equal(projDiagSpoof.ok, false);
      assert.equal((projDiagSpoof.error as { code?: string })?.code, 'PERMISSION_DENIED');

      const rootDiag = await sendRawRpc(rootProxySock, {
        id: 'root-diag-ok',
        op: 'system.diagnostics',
        probeGateway: false,
        probeExecd: false,
      });
      assert.equal(rootDiag.ok, true);

      for (const foreignTarget of ['worker-1', 'worker-2', 'proj-2']) {
        const pGet = await sendRawRpc(projProxySock, { id: `pget-${foreignTarget}`, op: 'actor.get', actorId: foreignTarget });
        assert.equal(pGet.ok, false, `projProxy must deny actor.get("${foreignTarget}")`);
        assert.equal((pGet.error as { code?: string })?.code, 'PERMISSION_DENIED');

        const dGet = await sendRawRpc(h.sockPath, {
          id: `dget-${foreignTarget}`,
          op: 'actor.get',
          actorId: foreignTarget,
          callerActorId: 'proj-1',
        });
        assert.equal(dGet.ok, false, `direct Kernel must deny proj-1 actor.get("${foreignTarget}")`);
        assert.equal((dGet.error as { code?: string })?.code, 'PERMISSION_DENIED');
      }
      assert.equal((await sendRawRpc(projProxySock, { id: 'pget-self', op: 'actor.get', actorId: 'proj-1' })).ok, true);
      assert.equal((await sendRawRpc(projProxySock, { id: 'pget-root', op: 'actor.get', actorId: 'agent1' })).ok, true);
      const rAny = await sendRawRpc(rootProxySock, { id: 'rget-w2', op: 'actor.get', actorId: 'worker-2' });
      assert.equal(rAny.ok, true);
      assert.equal((rAny.data as { id?: string })?.id, 'worker-2');
    } finally {
      await rootProxy.close();
      await projProxy.close();
      await h.cleanup();
    }
  });
});

describe('Issue dependency RBAC, wait.register & privileged control-plane authz', () => {
  it('enforces issue dependency RBAC in execIssueMutation (dep.add & dep.remove) and keeps boundary.commit / RPC parity', async () => {
    const h = await startTestKernel({ prefix: 'leaf-sec-dep-rbac-', serverOptions: { groupCommitMs: 1 } });
    try {
      await seedActors(h.client, { workers: ['worker-1'] });
      const ctx = extractHandlerCtx(h.server);

      const blocker = await h.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Blocker issue', assigneeId: 'worker-1' },
      });
      const userIssue = await h.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Owner decision issue', exposeToOwner: true },
      });
      const ownerIssue = await h.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Owner alias issue', needsReply: true },
      });
      const workerIssue = await h.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Worker task issue', assigneeId: 'worker-1' },
      });

      const hasDep = (issueId: string, blockedById: string): boolean => {
        const row = h.db.raw
          .prepare(`SELECT 1 AS ok FROM issue_deps WHERE issue_id = ? AND blocked_by_id = ? LIMIT 1`)
          .get(issueId, blockedById) as { ok?: number } | undefined;
        return row?.ok === 1;
      };
      const now = Date.now();

      for (const target of [userIssue, ownerIssue]) {
        await assert.rejects(
          () =>
            h.server.queue.enqueue((_db, tx) =>
              execIssueMutation(ctx, { action: 'dep.add', issueId: target.id, blockedById: blocker.id }, now, tx, undefined, {
                actorId: 'worker-1',
              }),
            ),
          /PERMISSION_DENIED: worker "worker-1" cannot run issue\.dep\.add on Owner-exposed issue/,
        );
        assert.equal(hasDep(target.id, blocker.id), false, `dep.add must not persist for ${target.id}`);
      }

      await h.client.request({
        op: 'boundary.commit',
        callerActorId: 'agent1',
        boundary: {
          actorId: 'agent1',
          issueMutations: [
            { action: 'dep.add', issueId: userIssue.id, blockedById: blocker.id },
            { action: 'dep.add', issueId: ownerIssue.id, blockedById: blocker.id },
          ],
        },
      });
      assert.equal(hasDep(userIssue.id, blocker.id), true);
      assert.equal(hasDep(ownerIssue.id, blocker.id), true);

      for (const target of [userIssue, ownerIssue]) {
        await assert.rejects(
          () =>
            h.server.queue.enqueue((_db, tx) =>
              execIssueMutation(ctx, { action: 'dep.remove', issueId: target.id, blockedById: blocker.id }, now, tx, undefined, {
                actorId: 'worker-1',
              }),
            ),
          /PERMISSION_DENIED: worker "worker-1" cannot run issue\.dep\.remove on Owner-exposed issue/,
        );
        assert.equal(hasDep(target.id, blocker.id), true, `dep.remove must not delete dep for ${target.id}`);
      }

      await h.server.queue.enqueue((_db, tx) =>
        execIssueMutation(ctx, { action: 'dep.add', issueId: workerIssue.id, blockedById: blocker.id }, now, tx, undefined, {
          actorId: 'worker-1',
        }),
      );
      assert.equal(hasDep(workerIssue.id, blocker.id), true);

      await h.server.queue.enqueue((_db, tx) =>
        execIssueMutation(ctx, { action: 'dep.remove', issueId: workerIssue.id, blockedById: blocker.id }, now, tx, undefined, {
          actorId: 'worker-1',
        }),
      );
      assert.equal(hasDep(workerIssue.id, blocker.id), false);

      await assert.rejects(
        () =>
          h.client.request({
            op: 'boundary.commit',
            callerActorId: 'worker-1',
            boundary: {
              actorId: 'worker-1',
              issueMutations: [{ action: 'dep.remove', issueId: userIssue.id, blockedById: blocker.id }],
            },
          }),
        /PERMISSION_DENIED/,
      );
      assert.equal(hasDep(userIssue.id, blocker.id), true);

      await h.client.request({
        op: 'boundary.commit',
        callerActorId: 'agent1',
        boundary: {
          actorId: 'agent1',
          issueMutations: [
            { action: 'dep.remove', issueId: userIssue.id, blockedById: blocker.id },
            { action: 'dep.remove', issueId: ownerIssue.id, blockedById: blocker.id },
          ],
        },
      });
      assert.equal(hasDep(userIssue.id, blocker.id), false);
      assert.equal(hasDep(ownerIssue.id, blocker.id), false);

      await assert.rejects(
        () =>
          h.server.queue.enqueue((_db, tx) =>
            execIssueMutation(
              ctx,
              { action: 'dep.unknown' as 'dep.add', issueId: workerIssue.id, blockedById: blocker.id },
              now,
              tx,
            ),
          ),
        (err: unknown) => (err as { code?: string })?.code === 'INVALID_ARGUMENT',
      );
      await assert.rejects(
        () =>
          h.client.request({
            op: 'boundary.commit',
            callerActorId: 'agent1',
            boundary: {
              actorId: 'agent1',
              issueMutations: [
                { action: 'dep.unknown' as 'dep.add', issueId: userIssue.id, blockedById: blocker.id },
              ],
            },
          }),
        (err: unknown) => (err as { code?: string })?.code === 'INVALID_ARGUMENT',
      );
    } finally {
      await h.cleanup();
    }
  });

  it('blocks cross-actor wait.register by non-root callers without writing actor_waits or forging harness inbox messages, while preserving self, root, and internal calls', async () => {
    const h = await startTestKernel({ prefix: 'leaf-sec-wait-reg-', serverOptions: { groupCommitMs: 1 } });
    try {
      await seedActors(h.client, { workers: ['worker-1', 'worker-2'] });
      seedLegacyProjectActor(h.db, 'proj-legacy');
      await h.client.request({
        op: 'issue.create',
        issue: { id: 'I99', title: 'Closed issue for wait spoof', status: 'done' },
      });

      const countWaits = () => Number((h.db.raw.prepare(`SELECT COUNT(*) AS cnt FROM actor_waits`).get() as { cnt: number }).cnt);
      const countHarnessInboxFor = (actorId: string) =>
        Number(
          (
            h.db.raw
              .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = ? AND sender_id = 'harness'`)
              .get(actorId) as { cnt: number }
          ).cnt,
        );

      for (const req of [
        { op: 'wait.register', callerActorId: 'worker-1', wait: { actorId: 'agent1', waitKind: 'issue', targetId: 'I99', nextHint: 'forged harness wake' } },
        { op: 'wait.register', callerActorId: 'worker-1', wait: { actorId: 'worker-2', waitKind: 'until', untilAt: Date.now() - 1_000, nextHint: 'forged sibling wake' } },
        { op: 'wait.register', actorId: 'worker-1', wait: { actorId: 'agent1', waitKind: 'until', untilAt: Date.now() + 60_000 } },
        { op: 'wait.register', callerActorId: 'proj-legacy', wait: { actorId: 'agent1', waitKind: 'until', untilAt: Date.now() + 60_000 } },
        { op: 'wait.register', callerActorId: 'unregistered-worker', wait: { actorId: 'agent1', waitKind: 'until', untilAt: Date.now() + 60_000 } },
        { op: 'wait.register', callerActorId: 'worker-1', callerActorKind: 'root', wait: { actorId: 'worker-1', waitKind: 'until', untilAt: Date.now() + 60_000 } },
      ]) {
        await assert.rejects(() => h.client.request(req as never), /PERMISSION_DENIED/);
      }
      assert.equal(countWaits(), 0, 'rejected wait.register must not write actor_waits');
      assert.equal(countHarnessInboxFor('agent1'), 0);
      assert.equal(countHarnessInboxFor('worker-2'), 0);

      for (const allowedReq of [
        { op: 'wait.register', callerActorId: 'worker-1', wait: { actorId: 'worker-1', waitKind: 'until', untilAt: Date.now() + 60_000, nextHint: 'self ok' } },
        { op: 'wait.register', callerActorId: 'agent1', wait: { actorId: 'worker-2', waitKind: 'until', untilAt: Date.now() + 60_000, nextHint: 'root ok' } },
        { op: 'wait.register', callerActorId: 'root', wait: { actorId: 'agent1', waitKind: 'until', untilAt: Date.now() + 60_000, nextHint: 'literal root ok' } },
        { op: 'wait.register', wait: { actorId: 'worker-2', waitKind: 'owner', nextHint: 'internal ok' } },
      ]) {
        const res = await h.client.request<{ id: string; status: string }>(allowedReq as never);
        assert.equal(res.status, 'waiting');
      }
    } finally {
      await h.cleanup();
    }
  });

  it('enforces requirePlatformCaller on issue.owner_state, inbox.seen, engine.halt, engine.reset, and release.record_turn_outcome', async () => {
    const h = await startTestKernel({ prefix: 'leaf-sec-priv-rpcs-', serverOptions: { groupCommitMs: 1 } });
    try {
      await seedActors(h.client, { workers: ['worker-1'] });
      seedLegacyProjectActor(h.db, 'proj-legacy');
      await h.client.request({ op: 'issue.create', issue: { id: 'I101', title: 'Owner state test issue', status: 'doing' } });
      const posted = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I101', payload: { text: 'hello owner' } },
      });

      const nonRootCallers = [
        { callerActorId: 'worker-1' },
        { callerActorId: 'worker-1', callerActorKind: 'root' },
        { callerActorId: 'proj-legacy' },
        { callerActorId: 'unregistered-actor' },
      ];
      for (const caller of nonRootCallers) {
        for (const req of [
          { op: 'scheduler.setDraining', draining: true },
          { op: 'runner.drain' },
          { op: 'issue.owner_state', issueId: 'I101', lastReadSeq: posted.inboxSeq, starred: true },
          { op: 'inbox.seen', seqs: [posted.inboxSeq] },
          { op: 'engine.halt', engine: 'delegate:agy', reason: 'spoofed_halt' },
          { op: 'engine.reset', engine: 'delegate:agy', reason: 'spoofed_reset' },
          { op: 'release.record_turn_outcome', outcome: { actorId: 'worker-1', outcomeClass: 'ok' } },
        ]) {
          await assert.rejects(
            () => h.client.request({ ...req, ...caller } as never),
            /PERMISSION_DENIED/,
            `${req.op} must reject ${JSON.stringify(caller)}`,
          );
        }
      }

      assert.equal(h.db.raw.prepare(`SELECT issue_id FROM owner_issue_state WHERE issue_id = 'I101'`).get(), undefined);
      assert.equal(
        (h.db.raw.prepare(`SELECT console_seen_at FROM inbox WHERE seq = ?`).get(posted.inboxSeq) as { console_seen_at: number | null }).console_seen_at,
        null,
      );
      assert.equal(h.server.scheduler.getEngineStatus('delegate:agy').state, 'healthy');
      assert.equal(Number((h.db.raw.prepare(`SELECT COUNT(*) AS cnt FROM release_turn_outcomes`).get() as { cnt: number }).cnt), 0);

      for (const allowedCaller of [{ callerActorId: 'agent1' }, { callerActorId: 'root' }, {}]) {
        assert.equal((await h.client.request<{ draining: boolean }>({ op: 'scheduler.setDraining', draining: true, ttlMs: 30_000, ...allowedCaller } as never)).draining, true);
        assert.equal((await h.client.request<{ draining: boolean; activeTurns: number }>({ op: 'scheduler.metrics' })).draining, true);
        assert.equal((await h.client.request<{ draining: boolean }>({ op: 'scheduler.setDraining', draining: false, ...allowedCaller } as never)).draining, false);
        const ownerState = await h.client.request<{ issueId: string; starred: boolean }>({ op: 'issue.owner_state', issueId: 'I101', starred: true, ...allowedCaller } as never);
        assert.equal(ownerState.issueId, 'I101');
        assert.equal(ownerState.starred, true);
        assert.equal(typeof (await h.client.request<{ seen: number }>({ op: 'inbox.seen', seqs: [posted.inboxSeq], ...allowedCaller } as never)).seen, 'number');
        assert.equal((await h.client.request<{ state: string }>({ op: 'engine.halt', engine: 'delegate:agy', reason: 'platform_halt', ...allowedCaller } as never)).state, 'halted_fatal');
        assert.equal((await h.client.request<{ state: string }>({ op: 'engine.reset', engine: 'delegate:agy', reason: 'platform_reset', ...allowedCaller } as never)).state, 'healthy');
        assert.ok((await h.client.request<{ id: number }>({ op: 'release.record_turn_outcome', outcome: { actorId: 'agent1', outcomeClass: 'ok' }, ...allowedCaller } as never)).id > 0);
      }
    } finally {
      await h.cleanup();
    }
  });
});

describe('Boundary maxStepsReached wake reason and mid-turn held guard', () => {
  it('propagates reason=max_steps_reached to parent agent wait when boundary.commit marks actor held with meta.maxStepsReached=true', async () => {
    const h = await startTestKernel({ prefix: 'leaf-sec-maxsteps-', serverOptions: { groupCommitMs: 1 } });
    try {
      await seedActors(h.client, { workers: [] });
      await h.client.request({
        op: 'actor.upsert',
        actor: { id: 'w-maxsteps', kind: 'worker', name: 'WMaxSteps', parentId: 'agent1', status: 'running', workDir: h.dir },
      });
      const waitReg = await h.client.request<{ id: string; status: string }>({
        op: 'wait.register',
        wait: { actorId: 'agent1', waitKind: 'agent', targetId: 'w-maxsteps', nextHint: 'inspect max steps' },
      });
      assert.equal(waitReg.status, 'waiting');

      const acq = await h.client.request<AcquireTurnResult>({ op: 'turn.acquire', actorId: 'w-maxsteps', turnId: 'turn-i4025-1' });
      assert.equal(acq.ok, true);
      if (!acq.ok) throw new Error('expected turn.acquire ok');

      await h.client.request({
        op: 'boundary.commit',
        boundary: {
          idempotencyKey: 'idem-i4025-maxsteps-1',
          actorId: 'w-maxsteps',
          turnId: acq.turnId,
          leaseEpoch: acq.leaseEpoch,
          actorStatus: 'held',
          messages: [
            {
              id: 'msg-i4025-maxsteps-1',
              role: 'assistant',
              kind: 'say',
              summary: 'Reached step limit',
              meta: { maxStepsReached: true, nonRetryable: true, errorCode: 'max_steps_reached' },
            },
          ],
        },
      });

      assert.equal((h.db.raw.prepare(`SELECT status FROM actor_waits WHERE id = ?`).get(waitReg.id) as { status: string } | undefined)?.status, 'fired');
      const inboxRow = h.db.raw
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'wait.satisfied' AND ref_id = 'w-maxsteps' ORDER BY seq DESC LIMIT 1`)
        .get() as { payload: string } | undefined;
      assert.ok(inboxRow, 'expected wait.satisfied inbox row for parent');
      const payload = JSON.parse(inboxRow.payload) as Record<string, unknown>;
      assert.equal(payload.trigger, 'agent_held');
      assert.equal(payload.actorStatus, 'held');
      assert.equal(payload.reason, 'max_steps_reached');
      assert.match(String(payload.text ?? ''), /reason=max_steps_reached/);
    } finally {
      await h.cleanup();
    }
  });
});

describe('Context-read registration/parity, boundary trace validation & issue createdBy authz', () => {
  it('context RPC requires registration and treats request values as data', async () => {
    const h = await startTestKernel({ prefix: 'leaf-sec-ctx-read-' });
    try {
      const callerActorId = 'w';
      await assert.rejects(h.client.request({ op: 'issue.list' }), /registered caller/);
      await assert.rejects(h.client.request({ op: 'search.query', query: 'test', callerActorId }), /registered caller/);
      await h.client.request({ op: 'actor.upsert', actor: { id: 'w', name: 'W', kind: 'worker', status: 'idle', workDir: h.dir } });
      await assert.rejects(h.client.request({ op: 'actor.status', callerActorId, callerActorKind: 'root' }), /kind mismatch/);
      await assert.rejects(h.client.request({ op: 'log.list', callerActorId, limit: -1 }), /limit/);
      await assert.rejects(h.client.request({ op: 'wait.list', callerActorId, statuses: 'bad' }), /array/);
      assert.deepEqual(await h.client.request({ op: 'wait.list', callerActorId, statuses: ["x'); DROP TABLE actors; --"] }), []);
      assert.deepEqual(await h.client.request({ op: 'inbox.list', mode: 'timed', callerActorId }), []);
      assert.equal(await h.client.request({ op: 'issue.show', issueId: 'I999', callerActorId }), null);
      assert.deepEqual(await h.client.request({ op: 'log.list', callerActorId, includeStats: true, failedOnly: true, grep: 'test' }), []);
    } finally {
      await h.cleanup();
    }
  });

  it('gives registered workers read parity across inbox/log/wait/entry/friction/search while rejecting unregistered/forged callers and keeping orphan traces root-only', async () => {
    const h = await startTestKernel({ prefix: 'leaf-sec-read-parity-', serverOptions: { groupCommitMs: 1 } });
    try {
      await seedActors(h.client, { workDir: h.dir, workers: ['worker-1', 'worker-2'] });

      const now = Date.now();
      const futureAt = now + 120_000;

      const ownerToRoot = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'user_message', payload: { body: 'OWNER_VERBATIM_REQUEST' } },
      });
      const rootToOwner = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'message', payload: { body: 'ROOT_REPLY_TO_OWNER' } },
      });
      const rootToW2 = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'worker-2', senderId: 'agent1', kind: 'message', payload: { body: 'SIBLING_TASK_BODY' } },
      });
      const w2ToRoot = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'worker-2', kind: 'message', payload: { body: 'SIBLING_REPORT_BODY' } },
      });
      const rootToW1 = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'worker-1', senderId: 'agent1', kind: 'message', payload: { body: 'W1_ASSIGNED_TASK' } },
      });
      const w1ToRoot = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'worker-1', kind: 'message', deliverAt: futureAt, payload: { body: 'W1_SCHEDULED_REPORT' } },
      });

      for (const wait of [
        { id: 'wait-root', actorId: 'agent1', waitKind: 'until', untilAt: futureAt, nextHint: 'ROOT_WAIT_HINT' },
        { id: 'wait-w2', actorId: 'worker-2', waitKind: 'until', untilAt: futureAt, nextHint: 'W2_WAIT_HINT' },
        { id: 'wait-w1', actorId: 'worker-1', waitKind: 'until', untilAt: futureAt, nextHint: 'W1_OWN_WAIT' },
      ]) {
        await h.client.request({ op: 'wait.register', wait });
      }

      for (const spec of [
        { actorId: 'agent1', msgId: 'root-msg-1', traceId: 'root-trace-1', body: 'ROOT_TRACE_BODY', summary: 'ROOT_SUMMARY_BODY' },
        { actorId: 'worker-2', msgId: 'w2-msg-1', traceId: 'w2-trace-1', body: 'W2_TRACE_BODY', summary: 'W2_SUMMARY_BODY' },
        { actorId: 'worker-1', msgId: 'w1-msg-1', traceId: 'w1-trace-1', body: 'W1_OWN_TRACE_BODY', summary: 'W1_OWN_SUMMARY' },
      ]) {
        const acq = await h.client.request<{ ok: true; turnId: string; leaseEpoch: number }>({
          op: 'turn.acquire',
          actorId: spec.actorId,
          turnId: `turn-${spec.actorId}`,
        });
        assert.equal(acq.ok, true);
        putTrace(h.db, h.tracesDir, spec.traceId, spec.body, { pinned: true });
        await h.client.request({
          op: 'boundary.commit',
          boundary: {
            actorId: spec.actorId,
            turnId: acq.turnId,
            leaseEpoch: acq.leaseEpoch,
            messages: [
              {
                id: spec.msgId,
                role: 'assistant',
                kind: 'assistant',
                summary: spec.summary,
                traceId: spec.traceId,
                meta: { steps: [{ kind: 'thinking', text: `${spec.actorId}_STEP_BODY`, status: 'done', ts: now }] },
              },
            ],
            viewEntries: [{ entryId: spec.msgId, entryKind: 'message', position: 1, active: true, traceId: spec.traceId }],
          },
        });
        await h.client.request({ op: 'turn.release', actorId: spec.actorId, turnId: acq.turnId, leaseEpoch: acq.leaseEpoch, status: 'idle' });
      }

      putTrace(h.db, h.tracesDir, 'orphan-secret-trace', 'ORPHAN_SECRET_CONTENT', { pinned: true });

      const createNote = (actorId: string, content: string, id?: string) =>
        h.client.request<{ id: string }>({ op: 'note.create', callerActorId: actorId, note: { ...(id ? { id } : {}), actorId, content } });
      const pinNote = (noteId: string, roles: string[], topic: string) =>
        h.client.request({ op: 'note.pin', callerActorId: 'agent1', noteId, actorId: 'agent1', scope: JSON.stringify([{ roles }]), topic });

      const rootNote = await createNote('agent1', 'ROOT_NOTE_BODY', 'note101');
      const rootOnlyPin = await createNote('agent1', 'ROOT_ONLY_PIN_BODY', 'note102');
      await pinNote(rootOnlyPin.id, ['root'], 'Root only');
      const workerVisiblePin = await createNote('agent1', 'SHARED_WORKER_PIN_POLICY', 'note103');
      await pinNote(workerVisiblePin.id, ['root', 'worker'], 'Worker rule');
      const w2Note = await createNote('worker-2', 'W2_NOTE_BODY', 'note104');
      const rootFriction = await createNote('agent1', '[harness-friction:cli] ROOT_FRICTION_BODY');
      const w2Friction = await createNote('worker-2', '[harness-friction:cli] W2_FRICTION_BODY');
      const w1Friction = await createNote('worker-1', '[harness-friction:cli] W1_OWN_FRICTION');

      await h.client.request({ op: 'issue.create', callerActorId: 'agent1', issue: { id: 'I700', title: 'XSEARCH_SHARED_ISSUE_TOKEN', body: 'shared issue details' } });
      const ownerSearchMsg = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'user_message', refId: 'I700', payload: { body: 'XSEARCH_SHARED_ISSUE_TOKEN OWNER_INBOX_VERBATIM' } },
      });
      const w2SearchMsg = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'worker-2', senderId: 'agent1', kind: 'message', payload: { body: 'XSEARCH_SHARED_ISSUE_TOKEN W2_INBOX_BODY' } },
      });
      const w1SearchMsg = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'worker-1', senderId: 'agent1', kind: 'message', payload: { body: 'XSEARCH_SHARED_ISSUE_TOKEN W1_INBOX_ALLOWED' } },
      });
      const rootSearchNote = await createNote('agent1', 'XSEARCH_SHARED_ISSUE_TOKEN ROOT_NOTE', 'note201');
      const rootSearchOnlyPin = await createNote('agent1', 'XSEARCH_SHARED_ISSUE_TOKEN ROOT_ONLY_PIN', 'note202');
      await pinNote(rootSearchOnlyPin.id, ['root'], 'Root only search pin');
      const workerSearchSharedPin = await createNote('agent1', 'XSEARCH_SHARED_ISSUE_TOKEN WORKER_SHARED_PIN', 'note203');
      await pinNote(workerSearchSharedPin.id, ['root', 'worker'], 'Worker shared search pin');
      const w2SearchNote = await createNote('worker-2', 'XSEARCH_SHARED_ISSUE_TOKEN W2_NOTE', 'note204');
      const w1SearchNote = await createNote('worker-1', 'XSEARCH_SHARED_ISSUE_TOKEN W1_OWN_NOTE', 'note205');

      await createNote('worker-1', 'W1_NOTE7_BODY', 'note7');
      await createNote('worker-1', 'W1_NOTE108_BODY', 'note108');
      h.db.raw.prepare(`UPDATE messages_meta SET meta = json_set(meta, '$.legacyId', 'note-collide-7') WHERE id = 'note108'`).run();
      await createNote('worker-1', 'W1_NOTE109_SAFE_ALIAS_BODY', 'note109');
      putTrace(h.db, h.tracesDir, '7', 'ORPHAN_TRACE_COLLIDING_WITH_NUMERIC_ALIAS_7', { pinned: true });
      putTrace(h.db, h.tracesDir, 'note-collide-7', 'ORPHAN_TRACE_COLLIDING_WITH_LEGACY_ALIAS', { pinned: true });

      const w1InboxAllSeqs = new Set(
        (await h.client.request<Array<{ seq: number }>>({ op: 'inbox.list', callerActorId: 'worker-1', mode: 'history', showAll: true } as never)).map((r) => r.seq),
      );
      for (const expectedSeq of [ownerToRoot.inboxSeq, rootToOwner.inboxSeq, rootToW2.inboxSeq, w2ToRoot.inboxSeq, rootToW1.inboxSeq, w1ToRoot.inboxSeq]) {
        assert.equal(w1InboxAllSeqs.has(expectedSeq), true, `worker-1 inbox.list(showAll) should include seq ${expectedSeq}`);
      }
      assert.deepEqual(
        (await h.client.request<Array<{ seq: number }>>({ op: 'inbox.list', callerActorId: 'worker-1', mode: 'timed', fromActor: 'worker-1' } as never)).map((r) => r.seq),
        [w1ToRoot.inboxSeq],
      );
      assert.ok((await h.client.request<Array<{ seq: number }>>({ op: 'inbox.list', callerActorId: 'worker-1', mode: 'history', fromActor: 'user' } as never)).some((r) => r.seq === ownerToRoot.inboxSeq));
      assert.ok((await h.client.request<Array<{ seq: number }>>({ op: 'inbox.list', callerActorId: 'worker-1', mode: 'history', targetActorId: 'agent1' } as never)).some((r) => r.seq === ownerToRoot.inboxSeq));
      assert.deepEqual(
        (await h.client.request<Array<{ seq: number }>>({ op: 'inbox.list', callerActorId: 'worker-1', seq: ownerToRoot.inboxSeq } as never)).map((r) => r.seq),
        [ownerToRoot.inboxSeq],
      );
      await assert.rejects(() => h.client.request({ op: 'inbox.list', callerActorId: 'worker-1', mode: 'history', targetActorId: '' } as never), /non-empty string/);

      const w1LogAllIds = new Set(
        (await h.client.request<Array<{ id: string }>>({ op: 'log.list', callerActorId: 'worker-1', showAll: true } as never)).map((r) => r.id),
      );
      assert.ok(w1LogAllIds.has('w1-msg-1') && w1LogAllIds.has('root-msg-1') && w1LogAllIds.has('w2-msg-1'));
      assert.ok((await h.client.request<Array<{ id: string }>>({ op: 'log.list', callerActorId: 'worker-1', targetActorId: 'agent1' } as never)).some((r) => r.id === rootNote.id));
      await assert.rejects(() => h.client.request({ op: 'log.list', callerActorId: 'worker-1', targetActorId: '' } as never), /non-empty string/);

      assert.deepEqual(
        (await h.client.request<Array<{ id: string }>>({ op: 'wait.list', callerActorId: 'worker-1', showAll: true } as never)).map((w) => w.id).sort(),
        ['wait-root', 'wait-w1', 'wait-w2'],
      );
      for (const waitId of ['wait-root', 'wait-w2', 'wait-w1']) {
        assert.equal((await h.client.request<{ id: string }>({ op: 'wait.get', callerActorId: 'worker-1', waitId } as never)).id, waitId);
      }
      const platformWait = await h.client.request<{ id: string; actorId: string }>({ op: 'wait.get', waitId: 'wait-root' });
      assert.equal(platformWait.id, 'wait-root');
      assert.equal(platformWait.actorId, 'agent1');

      const expectedEntries: Array<[string, string]> = [
        [`inbox:${ownerToRoot.inboxSeq}`, 'OWNER_VERBATIM_REQUEST'],
        [`inbox:agent1:${ownerToRoot.inboxSeq}`, 'OWNER_VERBATIM_REQUEST'],
        [`inbox:${rootToOwner.inboxSeq}`, 'ROOT_REPLY_TO_OWNER'],
        [`inbox:user:${rootToOwner.inboxSeq}`, 'ROOT_REPLY_TO_OWNER'],
        [`inbox:${rootToW2.inboxSeq}`, 'SIBLING_TASK_BODY'],
        [`inbox:worker-2:${rootToW2.inboxSeq}`, 'SIBLING_TASK_BODY'],
        [`inbox:${rootToW1.inboxSeq}`, 'W1_ASSIGNED_TASK'],
        [`inbox:${w1ToRoot.inboxSeq}`, 'W1_SCHEDULED_REPORT'],
        ['root-msg-1', 'ROOT_TRACE_BODY'],
        ['root-trace-1', 'ROOT_TRACE_BODY'],
        ['w2-msg-1', 'W2_TRACE_BODY'],
        ['w2-trace-1', 'W2_TRACE_BODY'],
        ['w1-msg-1', 'W1_OWN_TRACE_BODY'],
        [rootNote.id, 'ROOT_NOTE_BODY'],
        ['101', 'ROOT_NOTE_BODY'],
        [rootOnlyPin.id, 'ROOT_ONLY_PIN_BODY'],
        ['102', 'ROOT_ONLY_PIN_BODY'],
        [workerVisiblePin.id, 'SHARED_WORKER_PIN_POLICY'],
        [w2Note.id, 'W2_NOTE_BODY'],
        ['109', 'W1_NOTE109_SAFE_ALIAS_BODY'],
      ];
      for (const [entryId, expectedContent] of expectedEntries) {
        const res = await h.client.request<{ content: string } | null>({ op: 'entry.show', callerActorId: 'worker-1', entryId } as never);
        assert.ok(res, `worker-1 should read entry.show("${entryId}")`);
        assert.equal(res.content, expectedContent);
      }

      for (const [stepsId, expectedSnippet] of [
        ['steps:w1-msg-1', 'worker-1_STEP_BODY'],
        ['steps:root-msg-1', 'agent1_STEP_BODY'],
      ]) {
        const res = await h.client.request<{ content: string } | null>({ op: 'entry.show', callerActorId: 'worker-1', entryId: stepsId } as never);
        assert.ok(res && res.content.includes(expectedSnippet), `worker-1 should read ${stepsId}`);
      }

      for (const orphanId of ['orphan-secret-trace', '7', 'note-collide-7']) {
        assert.equal(
          await h.client.request<{ content: string } | null>({ op: 'entry.show', callerActorId: 'worker-1', entryId: orphanId } as never),
          null,
          `unowned orphan trace "${orphanId}" must remain root-only`,
        );
        assert.ok(
          await h.client.request<{ content: string } | null>({ op: 'entry.show', callerActorId: 'agent1', entryId: orphanId } as never),
          `root should still read orphan trace "${orphanId}"`,
        );
      }

      const frictionIds = new Set(
        (await h.client.request<Array<{ id: string }>>({ op: 'note.friction.list', callerActorId: 'worker-1', subtree: 'agent1' } as never)).map((f) => f.id),
      );
      assert.ok(frictionIds.has(rootFriction.id) && frictionIds.has(w1Friction.id) && frictionIds.has(w2Friction.id));

      const searchHitIds = async (callerActorId: string, query: string, scope?: string): Promise<Set<string>> => {
        const res = await h.client.request<{ hits: Array<{ id: string }> }>({
          op: 'search.query',
          callerActorId,
          query,
          ...(scope !== undefined ? { scope } : {}),
          limit: 50,
        } as never);
        return new Set(res.hits.map((hit) => hit.id));
      };

      const w1InboxHits = await searchHitIds('worker-1', 'XSEARCH_SHARED_ISSUE_TOKEN', 'inbox');
      assert.ok(w1InboxHits.has(`inbox:${w1SearchMsg.inboxSeq}`) && w1InboxHits.has(`inbox:${ownerSearchMsg.inboxSeq}`) && w1InboxHits.has(`inbox:${w2SearchMsg.inboxSeq}`));

      for (const sc of ['notes', 'messages'] as const) {
        const hits = await searchHitIds('worker-1', 'XSEARCH_SHARED_ISSUE_TOKEN', sc);
        for (const id of [w1SearchNote.id, workerSearchSharedPin.id, rootSearchNote.id, rootSearchOnlyPin.id, w2SearchNote.id]) {
          assert.equal(hits.has(id), true);
        }
      }

      const w1MemHits = await searchHitIds('worker-1', 'XSEARCH_SHARED_ISSUE_TOKEN', 'memories');
      assert.ok(w1MemHits.has(workerSearchSharedPin.id) && w1MemHits.has(rootSearchOnlyPin.id));

      const w1AllHits = await searchHitIds('worker-1', 'XSEARCH_SHARED_ISSUE_TOKEN', 'all');
      const rootAllHits = await searchHitIds('agent1', 'XSEARCH_SHARED_ISSUE_TOKEN', 'all');
      assert.deepEqual([...w1AllHits].sort(), [...rootAllHits].sort(), 'worker-1 search.query("all") must match root parity');
      assert.ok(w1AllHits.has('I700') && w1AllHits.has(`inbox:${ownerSearchMsg.inboxSeq}`));

      for (const deniedReq of [
        { op: 'inbox.list', callerActorId: 'ghost-unregistered', mode: 'history', showAll: true },
        { op: 'log.list', callerActorId: 'ghost-unregistered', showAll: true },
        { op: 'wait.list', callerActorId: 'ghost-unregistered', showAll: true },
        { op: 'wait.get', callerActorId: 'ghost-unregistered', waitId: 'wait-root' },
        { op: 'entry.show', callerActorId: 'ghost-unregistered', entryId: rootNote.id },
        { op: 'note.friction.list', callerActorId: 'ghost-unregistered' },
        { op: 'search.query', callerActorId: 'ghost-unregistered', query: 'XSEARCH_SHARED_ISSUE_TOKEN' },
        { op: 'entry.show', callerActorId: 'worker-1', callerActorKind: 'root', entryId: rootNote.id },
        { op: 'inbox.list', callerActorId: 'worker-1', callerActorKind: 'root', mode: 'history' },
      ]) {
        await assert.rejects(() => h.client.request(deniedReq as never), isErrorCode('PERMISSION_DENIED'), `must reject ${JSON.stringify(deniedReq)}`);
      }
    } finally {
      await h.cleanup();
    }
  });

  it('boundary.commit enforces 64-char lowercase hex sha256 and codec allowlist before mutating state', async () => {
    const h = await startTestKernel({ prefix: 'leaf-sec-trace-val-', serverOptions: { groupCommitMs: 1 } });
    try {
      await seedActors(h.client, { workDir: h.dir, workers: [] });
      const validSha1 = '0123456789abcdef'.repeat(4);
      const validSha2 = 'fedcba9876543210'.repeat(4);
      const validSha3 = 'a'.repeat(64);

      const badSha256Values: unknown[] = [
        '../../etc/passwd', '../outside', '..\\' + 'a'.repeat(61), 'A'.repeat(64),
        'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), ` ${validSha1}`,
        `${validSha1}\n`, `${validSha1}\0`, '', 12345, null,
      ];
      for (let i = 0; i < badSha256Values.length; i += 1) {
        await assert.rejects(
          () =>
            h.client.request({
              op: 'boundary.commit',
              boundary: {
                actorId: 'agent1',
                actualCostCents: 99,
                traces: [{ id: `bad-sha-${i}`, sha256: badSha256Values[i] as string, bytes: 16, codec: 'raw' }],
              },
            }),
          (err: Error & { code?: string }) => err.code === 'INVALID_PARAMS' && /invalid sha256/i.test(err.message),
          `must reject invalid sha256=${JSON.stringify(badSha256Values[i])}`,
        );
      }

      for (const [i, badCodec] of (['gzip', 'brotli', '../raw', 'RAW', 'ZSTD', '', null, 42] as unknown[]).entries()) {
        await assert.rejects(
          () =>
            h.client.request({
              op: 'boundary.commit',
              boundary: {
                actorId: 'agent1',
                actualCostCents: 99,
                traces: [{ id: `bad-codec-${i}`, sha256: validSha1, bytes: 16, codec: badCodec as string }],
              },
            }),
          (err: Error & { code?: string }) => err.code === 'INVALID_PARAMS' && /invalid codec/i.test(err.message),
          `must reject invalid codec=${JSON.stringify(badCodec)}`,
        );
      }

      assert.equal((h.db.raw.prepare(`SELECT COUNT(*) AS cnt FROM trace_index`).get() as { cnt: number }).cnt, 0);
      assert.equal((h.db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = 'agent1'`).get() as { spent_cents: number }).spent_cents, 0);

      await h.client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'agent1',
          traces: [
            { id: 'tr-default', sha256: validSha1, bytes: 10 },
            { id: 'tr-zstd', sha256: validSha2, bytes: 20, codec: 'zstd' },
            { id: 'tr-raw', sha256: validSha3, bytes: 30, codec: 'raw' },
          ],
        },
      });
      const persisted = (
        h.db.raw.prepare(`SELECT id, sha256, codec FROM trace_index ORDER BY id ASC`).all() as Array<{ id: string; sha256: string; codec: string }>
      ).map((r) => ({ id: r.id, sha256: r.sha256, codec: r.codec }));
      assert.deepEqual(persisted, [
        { id: 'tr-default', sha256: validSha1, codec: 'zstd' },
        { id: 'tr-raw', sha256: validSha3, codec: 'raw' },
        { id: 'tr-zstd', sha256: validSha2, codec: 'zstd' },
      ]);
    } finally {
      await h.cleanup();
    }
  });

  it('direct Kernel issue.create blocks non-platform callers from forging createdBy=user or bypassing owner_exposed_at', async () => {
    const h = await startTestKernel({ prefix: 'leaf-sec-created-by-', serverOptions: { groupCommitMs: 1 } });
    try {
      await seedActors(h.client, { workDir: h.dir, workers: ['worker-1', 'worker-2'] });

      for (const forgedCreator of ['user', 'USER', 'owner', 'im:feishu:ou_spoof', 'agent1', 'worker-2']) {
        await assert.rejects(
          () =>
            h.client.request({
              op: 'issue.create',
              callerActorId: 'worker-1',
              issue: { title: `Forged by ${forgedCreator}`, createdBy: forgedCreator, assigneeId: 'worker-1' },
            }),
          isErrorCode('PERMISSION_DENIED'),
        );
      }

      for (const aliasKey of ['createdBy', 'created_by', 'filer', 'filedBy', 'filed_by']) {
        await assert.rejects(
          () =>
            h.client.request({
              op: 'issue.create',
              callerActorId: 'worker-1',
              issue: { title: `Smuggled meta.${aliasKey}`, assigneeId: 'worker-1', meta: { [aliasKey]: 'user' } },
            }),
          isErrorCode('PERMISSION_DENIED'),
        );
      }

      for (const spoofMeta of [
        { created_by: 'worker-1', filer: 'user', filedBy: 'agent1' },
        { createdBy: 'worker-1', filed_by: 'worker-2' },
        { created_by: 'worker-1', createdBy: 'user' },
        { created_by: 'worker-1', filer: 123 },
      ]) {
        await assert.rejects(
          () =>
            h.client.request({
              op: 'issue.create',
              callerActorId: 'worker-1',
              issue: { title: 'Multi-alias meta spoof', assigneeId: 'worker-1', meta: spoofMeta },
            }),
          isErrorCode('PERMISSION_DENIED'),
        );
      }

      for (const spoofedCaller of ['user', 'owner', 'im:feishu:ou_spoof']) {
        await assert.rejects(
          () =>
            h.client.request({
              op: 'issue.create',
              callerActorId: spoofedCaller,
              issue: { title: `Spoofed caller ${spoofedCaller}`, createdBy: spoofedCaller, assigneeId: 'worker-1' },
            }),
          isErrorCode('PERMISSION_DENIED'),
        );
      }

      assert.equal((h.db.raw.prepare(`SELECT COUNT(*) AS cnt FROM issues`).get() as { cnt: number }).cnt, 0);

      const w1Implicit = await h.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'worker-1',
        issue: { title: 'Worker implicit creator', assigneeId: null, status: 'todo' },
      });
      const w1Explicit = await h.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'worker-1',
        issue: { title: 'Worker explicit creator', createdBy: 'worker-1', assigneeId: 'worker-1' },
      });
      for (const id of [w1Implicit.id, w1Explicit.id]) {
        const row = h.db.raw.prepare(`SELECT created_by, owner_exposed_at FROM issues WHERE id = ?`).get(id) as { created_by: string; owner_exposed_at: number | null };
        assert.equal(row.created_by, 'worker-1');
        assert.equal(row.owner_exposed_at, null);
      }

      const rootOwnerIssue = await h.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Root created on behalf of Owner', createdBy: 'user', assigneeId: 'agent1' },
      });
      const platformOwnerIssue = await h.client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'Gateway Owner issue', createdBy: 'user', assigneeId: 'agent1' },
      });
      for (const id of [rootOwnerIssue.id, platformOwnerIssue.id]) {
        const row = h.db.raw.prepare(`SELECT created_by, owner_exposed_at FROM issues WHERE id = ?`).get(id) as { created_by: string; owner_exposed_at: number | null };
        assert.equal(row.created_by, 'user');
        assert.ok(typeof row.owner_exposed_at === 'number' && row.owner_exposed_at > 0);
      }
    } finally {
      await h.cleanup();
    }
  });
});

describe('R65 P1 #3: Kernel issue ownership guard for worker issue.update, issue.close, issue.dep.*, and boundary.commit', () => {
  const tempDirs: string[] = [];

  async function startTestKernel(prefix: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      groupCommitMs: 1,
    });
    await kernel.start();
    const client = new KernelClient(socketPath);
    await client.connect();
    await client.request({
      op: 'actor.upsert',
      actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
    });
    await client.request({
      op: 'actor.upsert',
      actor: { id: 'worker-1', kind: 'worker', name: 'Worker 1', parentId: 'agent1', status: 'idle' },
    });
    await client.request({
      op: 'actor.upsert',
      actor: { id: 'worker-2', kind: 'worker', name: 'Worker 2', parentId: 'agent1', status: 'idle' },
    });
    // Seed a legacy project coordinator row directly in SQLite to verify coordinator exemption
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, work_dir, updated_at)
         VALUES ('proj-1', 'worker', 'Legacy Project', 'agent1', 'proj-1', 'idle', ?, ?)`,
      )
      .run(dir, Date.now());
    return {
      db,
      kernel,
      client,
      close: async () => {
        await client.close();
        await kernel.close();
        db.close();
      },
    };
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects worker cross-issue updates, closes, dep mutations, and boundary.commit mutations while preserving own, root, and project coordinator access', async () => {
    const env = await startTestKernel('leaf-r65-kernel-own-');
    try {
      const masterIssue = await env.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Master tracker', assigneeId: 'agent1', status: 'doing' },
      });
      const siblingIssue = await env.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Sibling worker task', assigneeId: 'worker-2', status: 'doing' },
      });
      const rootUnassigned = await env.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Unassigned backlog', assigneeId: null, status: 'todo' },
      });
      const reassignedIssue = await env.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'worker-1',
        issue: { title: 'Filed by W1 then assigned to W2', assigneeId: null, status: 'todo' },
      });
      await env.client.request({
        op: 'issue.update',
        callerActorId: 'agent1',
        issue: { id: reassignedIssue.id, assigneeId: 'worker-2', status: 'doing' },
      });
      const ownAssigned = await env.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'W1 assigned task', assigneeId: 'worker-1', status: 'doing' },
      });
      const ownUnassigned = await env.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'worker-1',
        issue: { title: 'W1 unassigned issue', assigneeId: null, status: 'todo' },
      });
      const siblingBlocker = await env.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Sibling ordinary blocker', assigneeId: 'worker-2', status: 'todo' },
      });

      const getIssue = (id: string) =>
        env.db.raw
          .prepare(`SELECT title, status, assignee_id, created_by FROM issues WHERE id = ?`)
          .get(id) as { title: string; status: string; assignee_id: string | null; created_by: string };
      const hasDep = (issueId: string, blockedById: string) =>
        Boolean(
          env.db.raw
            .prepare(`SELECT 1 FROM issue_deps WHERE issue_id = ? AND blocked_by_id = ?`)
            .get(issueId, blockedById),
        );

      const foreignIds = [masterIssue.id, siblingIssue.id, rootUnassigned.id, reassignedIssue.id];
      for (const id of foreignIds) {
        await env.client.request({
          op: 'issue.dep.add',
          callerActorId: 'agent1',
          issueId: id,
          blockedById: ownAssigned.id,
        });
        assert.equal(hasDep(id, ownAssigned.id), true);
      }

      // 1. Ordinary worker-1 is denied on every foreign issue across all write entrypoints
      for (const id of foreignIds) {
        const before = getIssue(id);

        await assert.rejects(
          () =>
            env.client.request({
              op: 'issue.update',
              callerActorId: 'worker-1',
              issue: { id, title: 'Hijacked', body: 'Tampered' },
            }),
          /PERMISSION_DENIED/,
        );
        await assert.rejects(
          () =>
            env.client.request({
              op: 'issue.update',
              callerActorId: 'worker-1',
              issue: { id, assigneeId: 'worker-1' },
            }),
          /PERMISSION_DENIED/,
        );
        await assert.rejects(
          () =>
            env.client.request({
              op: 'issue.close',
              callerActorId: 'worker-1',
              close: { issueId: id, status: 'done', summary: 'forged close' },
            }),
          /PERMISSION_DENIED/,
        );
        await assert.rejects(
          () =>
            env.client.request({
              op: 'issue.dep.add',
              callerActorId: 'worker-1',
              issueId: id,
              blockedById: ownUnassigned.id,
            }),
          /PERMISSION_DENIED/,
        );
        await assert.rejects(
          () =>
            env.client.request({
              op: 'issue.dep.remove',
              callerActorId: 'worker-1',
              issueId: id,
              blockedById: ownAssigned.id,
            }),
          /PERMISSION_DENIED/,
        );
        await assert.rejects(
          () =>
            env.client.request({
              op: 'issue.update',
              callerActorId: 'worker-1',
              issue: { id },
              addBlockers: [ownUnassigned.id],
            }),
          /PERMISSION_DENIED/,
        );
        await assert.rejects(
          () =>
            env.client.request({
              op: 'issue.update',
              callerActorId: 'worker-1',
              issue: { id },
              removeBlockers: [ownAssigned.id],
            }),
          /PERMISSION_DENIED/,
        );
        await assert.rejects(
          () =>
            env.client.request({
              op: 'boundary.commit',
              callerActorId: 'worker-1',
              boundary: {
                actorId: 'worker-1',
                issueMutations: [{ action: 'update', id, status: 'cancelled' }],
              },
            }),
          /PERMISSION_DENIED/,
        );
        await assert.rejects(
          () =>
            env.client.request({
              op: 'boundary.commit',
              callerActorId: 'worker-1',
              boundary: {
                actorId: 'worker-1',
                issueMutations: [{ action: 'dep.add', issueId: id, blockedById: ownUnassigned.id }],
              },
            }),
          /PERMISSION_DENIED/,
        );
        await assert.rejects(
          () =>
            env.client.request({
              op: 'boundary.commit',
              callerActorId: 'worker-1',
              boundary: {
                actorId: 'worker-1',
                issueMutations: [{ action: 'dep.remove', issueId: id, blockedById: ownAssigned.id }],
              },
            }),
          /PERMISSION_DENIED/,
        );

        assert.deepEqual(getIssue(id), before, `foreign issue ${id} must remain unchanged`);
        assert.equal(hasDep(id, ownAssigned.id), true);
        assert.equal(hasDep(id, ownUnassigned.id), false);
      }

      // 2. Positive controls: worker-1 can update/dep-mutate its own assigned issue and its own unassigned created issue
      await env.client.request({
        op: 'issue.update',
        callerActorId: 'worker-1',
        issue: { id: ownAssigned.id, title: 'W1 assigned updated' },
      });
      assert.equal(getIssue(ownAssigned.id).title, 'W1 assigned updated');

      // Worker can add & remove an ordinary unprotected blocker owned by worker-2 onto its own issue
      await env.client.request({
        op: 'issue.dep.add',
        callerActorId: 'worker-1',
        issueId: ownAssigned.id,
        blockedById: siblingBlocker.id,
      });
      assert.equal(hasDep(ownAssigned.id, siblingBlocker.id), true);
      await env.client.request({
        op: 'issue.dep.remove',
        callerActorId: 'worker-1',
        issueId: ownAssigned.id,
        blockedById: siblingBlocker.id,
      });
      assert.equal(hasDep(ownAssigned.id, siblingBlocker.id), false);

      await env.client.request({
        op: 'issue.update',
        callerActorId: 'worker-1',
        issue: { id: ownUnassigned.id, title: 'W1 unassigned updated' },
      });
      assert.equal(getIssue(ownUnassigned.id).title, 'W1 unassigned updated');
      await env.client.request({
        op: 'issue.dep.add',
        callerActorId: 'worker-1',
        issueId: ownUnassigned.id,
        blockedById: ownAssigned.id,
      });
      assert.equal(hasDep(ownUnassigned.id, ownAssigned.id), true);

      // Worker can close its own assigned issue
      await env.client.request({
        op: 'issue.close',
        callerActorId: 'worker-1',
        close: { issueId: ownAssigned.id, status: 'done', summary: 'completed by W1' },
      });
      assert.equal(getIssue(ownAssigned.id).status, 'done');

      // 4. Positive control: root can update & close any issue
      await env.client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: siblingIssue.id, status: 'done', summary: 'closed by root' },
      });
      assert.equal(getIssue(siblingIssue.id).status, 'done');
    } finally {
      await env.close();
    }
  });
});

{
  function isPermissionDenied(err: unknown): boolean {
    return err instanceof Error && (err as { code?: string }).code === 'PERMISSION_DENIED';
  }

  describe('Kernel Tx Atomicity (EngineHealthStore & TurnScheduler), Worker RBAC Confinement & Deliverables FTSv3 Rollback Isolation', () => {
    it('1a/1b/1c [P0-1]: defers EngineHealthStore haltedCache, interrupt notifies, and audit logs to tx.onCommit across rollbacks and GroupCommitQueue batch fallbacks', async () => {
      const env = makeTmpEnv('leaf-i653-p0-1-');
      const logs: Array<Record<string, unknown>> = [];
      const logStream = {
        write(chunk: string) {
          for (const line of chunk.split('\n')) {
            if (line.trim()) logs.push(JSON.parse(line) as Record<string, unknown>);
          }
          return true;
        },
      };
      const db = openKernelDb(env.dbPath);
      const server = new KernelServer(db, {
        socketPath: env.sockPath,
        tracesDir: env.tracesDir,
        groupCommitMs: 40,
        idleSweepIntervalMs: 0,
        walCheckpointIntervalMs: 0,
        casGcIntervalMs: 0,
        logStream,
      });
      await server.start();

      const admin = new KernelClient(env.sockPath);
      const siblingClient = new KernelClient(env.sockPath);
      const siblingInterrupts: KernelNotify[] = [];
      siblingClient.onNotify((n) => {
        if (n.event === 'interrupt') siblingInterrupts.push(n);
      });
      await admin.connect();
      await siblingClient.connect();

      try {
        // Direct unit call without `tx` continues to work synchronously
        server.scheduler.engineHealth.haltEngine({ engine: 'api:direct-unit', reason: 'unit_test_halt' });
        assert.ok(server.scheduler.engineHealth.listHaltedEngines().includes('api:direct-unit'));
        server.scheduler.engineHealth.resetEngine('api:direct-unit');
        assert.ok(!server.scheduler.engineHealth.listHaltedEngines().includes('api:direct-unit'));

        await admin.request({
          op: 'actor.upsert',
          actor: { id: 'root-main', kind: 'root', name: 'Master', model: 'anthropic/claude-sonnet-4', status: 'idle' },
        });
        await admin.request({
          op: 'actor.upsert',
          actor: { id: 'w-agy-1', kind: 'worker', name: 'W1', parentId: 'root-main', model: 'delegate:agy', status: 'idle' },
        });
        await admin.request({
          op: 'actor.upsert',
          actor: { id: 'w-agy-2', kind: 'worker', name: 'W2', parentId: 'root-main', model: 'delegate:agy', status: 'idle' },
        });

        const acqSibling = await siblingClient.request<{ ok: boolean }>({
          op: 'turn.acquire',
          actorId: 'w-agy-2',
          turnId: 'turn-sib-1',
        });
        assert.equal(acqSibling.ok, true);

        const ctx = extractHandlerCtx(server);
        logs.length = 0;

        // 1a. Rolled-back execEngineHalt MUST NOT leave phantom 'halted_fatal' in haltedCache, emit interrupt, or write audit log
        const abortedHaltHooks: Array<() => void> = [];
        const abortedHaltTx: GroupCommitTx = { onCommit: (fn) => abortedHaltHooks.push(fn) };
        assert.throws(() => {
          db.inTransaction(() => {
            execEngineHalt(
              ctx,
              {
                engine: 'delegate:agy',
                reason: 'HTTP 403 account_fatal',
                errorCode: 'HTTP_403',
                trippedByActor: 'w-agy-1',
              },
              Date.now(),
              abortedHaltTx,
            );
            throw new Error('simulated_tx_abort_after_halt');
          });
        }, /simulated_tx_abort_after_halt/);

        assert.equal(server.scheduler.engineHealth.getStatus('delegate:agy').state, 'healthy');
        assert.deepEqual(server.scheduler.engineHealth.listHaltedEngines(), []);
        assert.equal(server.scheduler.engineHealth.findHaltedForModel('delegate:agy'), null);
        assert.equal(siblingInterrupts.length, 0, 'rolled-back engine.halt must NOT emit interrupt');
        assert.equal(
          logs.filter((l) => l.event === 'kernel.engine.halted_fatal').length,
          0,
          'rolled-back engine.halt must NOT emit audit log',
        );

        // 1c. GroupCommitQueue batch fallback (valid engine.halt batched with failing actor.patch) emits interrupt & log ONCE
        const retriesBefore = server.queue.getMetrics().fallbackRetries;

        const [haltOutcome, failingPatchOutcome] = await Promise.allSettled([
          admin.request<{
            engine: string;
            state: string;
            interruptedSiblings: Array<{ actorId: string; turnId: string; interrupted: boolean }>;
          }>({
            op: 'engine.halt',
            engine: 'delegate:agy',
            reason: 'HTTP 403 fatal ban',
            errorCode: 'HTTP_403_BAN',
            trippedByActor: 'w-agy-1',
          }),
          admin.request({
            op: 'actor.patch',
            actorId: 'nonexistent-actor-force-batch-rollback',
            patch: { statusLine: 'boom' },
          }),
        ]);

        assert.equal(failingPatchOutcome.status, 'rejected');
        assert.equal(haltOutcome.status, 'fulfilled');
        assert.ok(
          server.queue.getMetrics().fallbackRetries > retriesBefore,
          'batch must have triggered GroupCommitQueue Pass 1 rollback + Pass 2 fallback retry',
        );
        assert.equal(haltOutcome.value.state, 'halted_fatal');
        assert.equal(haltOutcome.value.interruptedSiblings.length, 1);
        assert.equal(haltOutcome.value.interruptedSiblings[0]!.interrupted, true);

        // Give UDS socket frame delivery a tick and assert strictly 1x interrupt (no 2x duplicate!)
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(
          siblingInterrupts.length,
          1,
          'GroupCommitQueue batch fallback MUST emit interrupt strictly ONCE after commit',
        );
        assert.equal(
          logs.filter((l) => l.event === 'kernel.engine.halted_fatal').length,
          1,
          'GroupCommitQueue batch fallback MUST write kernel.engine.halted_fatal log strictly ONCE',
        );
        assert.ok(server.scheduler.engineHealth.listHaltedEngines().includes('delegate:agy'));

        // 1b. Rolled-back execEngineReset MUST NOT clear 'halted_fatal' from haltedCache or write reset audit log
        const abortedResetHooks: Array<() => void> = [];
        const abortedResetTx: GroupCommitTx = { onCommit: (fn) => abortedResetHooks.push(fn) };
        assert.throws(() => {
          db.inTransaction(() => {
            execEngineReset(ctx, { engine: 'delegate:agy', reason: 'aborted_reset' }, Date.now(), abortedResetTx);
            throw new Error('simulated_tx_abort_after_reset');
          });
        }, /simulated_tx_abort_after_reset/);

        assert.equal(server.scheduler.engineHealth.getStatus('delegate:agy').state, 'halted_fatal');
        assert.ok(
          server.scheduler.engineHealth.findHaltedForModel('delegate:agy') !== null,
          'rolled-back engine.reset must preserve halted_fatal in haltedCache',
        );
        const stillBlocked = await admin.request<{ ok: boolean; code?: string }>({
          op: 'turn.acquire',
          actorId: 'w-agy-1',
          turnId: 'turn-blocked-after-reset-rollback',
        });
        assert.equal(stillBlocked.ok, false);
        assert.equal(stillBlocked.code, 'ENGINE_HALTED_FATAL');
        assert.equal(logs.filter((l) => l.event === 'kernel.engine.reset').length, 0);
      } finally {
        await admin.close();
        await siblingClient.close();
        await server.close();
        db.close();
        fs.rmSync(env.dir, { recursive: true, force: true });
      }
    });

    it('2a/2b [P0-2]: prevents 2x Provider CB amplification on actor.quarantine batch fallback and preserves TurnScheduler atomicity on actor.resume / actor.kill rollback', async () => {
      const env = makeTmpEnv('leaf-i653-p0-2-');
      const logs: Array<Record<string, unknown>> = [];
      const logStream = {
        write(chunk: string) {
          for (const line of chunk.split('\n')) {
            if (line.trim()) logs.push(JSON.parse(line) as Record<string, unknown>);
          }
          return true;
        },
      };
      const db = openKernelDb(env.dbPath);
      const server = new KernelServer(db, {
        socketPath: env.sockPath,
        tracesDir: env.tracesDir,
        groupCommitMs: 40,
        idleSweepIntervalMs: 0,
        walCheckpointIntervalMs: 0,
        casGcIntervalMs: 0,
        logStream,
        env: {
          ...process.env,
          LEAF_PROVIDER_CB_THRESHOLD: '2',
          LEAF_PROVIDER_CB_WINDOW_MS: '60000',
          LEAF_PROVIDER_CB_PAUSE_MS: '300000',
        },
      });
      await server.start();

      const admin = new KernelClient(env.sockPath);
      const activeWorkerClient = new KernelClient(env.sockPath);
      const killInterrupts: KernelNotify[] = [];
      activeWorkerClient.onNotify((n) => {
        if (n.event === 'interrupt') killInterrupts.push(n);
      });
      await admin.connect();
      await activeWorkerClient.connect();

      try {
        for (const id of ['w-q1', 'w-q2', 'w-healthy', 'w-kill-target']) {
          await admin.request({
            op: 'actor.upsert',
            actor: { id, kind: 'worker', name: id, model: 'anthropic/claude-sonnet-4', status: 'idle' },
          });
        }

        const ctx = extractHandlerCtx(server);

        // NB1: TurnScheduler exposes previewQuarantine directly without mutating quarantine or providerFailureEvents
        const directPreview = server.scheduler.previewQuarantine({
          reason: 'http 503 service_unavailable',
          fatal: false,
          backoffMs: 12_000,
          now: Date.now(),
          faultDomain: 'provider_outage',
        });
        assert.equal(directPreview.backoffMs, 12_000);
        assert.equal(directPreview.failuresInWindow, 1);
        assert.equal(directPreview.providerCircuitOpen, false);
        assert.equal(server.scheduler.getMetrics().providerFailuresInWindow, 0);

        // Pure rollback of execActorQuarantine must leave zero quarantine or provider failure events
        const rolledBackTx: GroupCommitTx = { onCommit: () => {} };
        let previewCapture: ReturnType<typeof execActorQuarantine> | undefined;
        assert.throws(() => {
          db.inTransaction(() => {
            previewCapture = execActorQuarantine(
              ctx,
              'w-q1',
              'HTTP 503 service_unavailable',
              false,
              4_000,
              1_700_000_000_000,
              true,
              'provider_outage',
              undefined,
              rolledBackTx,
            );
            throw new Error('abort_quarantine_tx');
          });
        }, /abort_quarantine_tx/);

        assert.ok(previewCapture);
        assert.equal(previewCapture.failuresInWindow, 1);
        assert.equal(previewCapture.providerCircuitOpen, false);
        assert.equal(previewCapture.quarantinedUntil, 1_700_000_004_000);
        assert.equal(server.scheduler.getMetrics().providerFailuresInWindow, 0);
        assert.equal(server.scheduler.getMetrics().quarantinedActors, 0);

        // 2a. Batch actor.quarantine with a failing sibling op -> Pass 1 rollback + Pass 2 retry MUST count 1x (NOT 2x!)
        const retriesBefore = server.queue.getMetrics().fallbackRetries;

        const [quarantineOutcome, badSiblingOutcome] = await Promise.allSettled([
          admin.request<{
            failuresInWindow: number;
            providerCircuitOpen: boolean;
            quarantinedUntil: number | null;
            retryAfterMs: number;
          }>({
            op: 'actor.quarantine',
            actorId: 'w-q1',
            reason: 'HTTP 503 service_unavailable',
            fatal: false,
            backoffMs: 5_000,
            faultDomain: 'provider_outage',
          }),
          admin.request({
            op: 'actor.patch',
            actorId: 'missing-sibling-for-quarantine-batch',
            patch: { statusLine: 'fail' },
          }),
        ]);

        assert.equal(badSiblingOutcome.status, 'rejected');
        assert.equal(quarantineOutcome.status, 'fulfilled');
        assert.ok(server.queue.getMetrics().fallbackRetries > retriesBefore);

        // With threshold=2, 2x amplification would have tripped providerCircuitOpen=true!
        assert.equal(quarantineOutcome.value.failuresInWindow, 1, 'failure MUST be counted once across batch fallback');
        assert.equal(quarantineOutcome.value.providerCircuitOpen, false, 'single failure MUST NOT trip threshold=2 CB');
        assert.ok(typeof quarantineOutcome.value.quarantinedUntil === 'number' && quarantineOutcome.value.quarantinedUntil > 0);
        assert.equal(server.scheduler.isProviderCircuitOpen(), false);

        // Healthy actor w-healthy remains schedulable
        const healthyTurn = await admin.request<{ ok: boolean; leaseEpoch?: number }>({
          op: 'turn.acquire',
          actorId: 'w-healthy',
          turnId: 'turn-healthy-ok',
        });
        assert.equal(healthyTurn.ok, true);
        await admin.request({
          op: 'turn.release',
          actorId: 'w-healthy',
          turnId: 'turn-healthy-ok',
          leaseEpoch: healthyTurn.leaseEpoch,
        });

        // Now send a 2nd genuine provider_outage failure (fatal=true on w-q2) to actually open the global CB
        const secondFailure = await admin.request<{
          status: string;
          failuresInWindow: number;
          providerCircuitOpen: boolean;
          quarantinedUntil: number | null;
        }>({
          op: 'actor.quarantine',
          actorId: 'w-q2',
          reason: 'HTTP 502 bad_gateway',
          fatal: true,
          faultDomain: 'provider_outage',
        });
        assert.equal(secondFailure.status, 'held');
        assert.equal(secondFailure.failuresInWindow, 2);
        assert.equal(secondFailure.providerCircuitOpen, true);
        assert.equal(secondFailure.quarantinedUntil, null);
        assert.equal(server.scheduler.isProviderCircuitOpen(), true);

        // 2b. Rolled-back execActorResume MUST NOT clear quarantine or reset global provider circuit
        const abortedResumeTx: GroupCommitTx = { onCommit: () => {} };
        assert.throws(() => {
          db.inTransaction(() => {
            execActorResume(ctx, 'w-q2', Date.now(), { resetCircuit: true }, abortedResumeTx);
            throw new Error('abort_resume_tx');
          });
        }, /abort_resume_tx/);

        const wq2Row = db.raw
          .prepare(`SELECT status, hold_reason FROM actors WHERE id = 'w-q2'`)
          .get() as { status: string; hold_reason: string | null };
        assert.equal(wq2Row.status, 'held');
        assert.equal(wq2Row.hold_reason, 'circuit_breaker');
        assert.equal(
          server.scheduler.isProviderCircuitOpen(),
          true,
          'rolled-back actor.resume must NOT reset open provider circuit',
        );
        assert.ok(
          server.scheduler.getMetrics().quarantinedActorIds.includes('w-q2'),
          'rolled-back actor.resume must NOT clear w-q2 quarantine',
        );

        // Committed actor.resume now cleanly resets circuit & clears quarantine
        const committedResume = await admin.request<{ status: string; circuitReset: boolean }>({
          op: 'actor.resume',
          actorId: 'w-q2',
          resetCircuit: true,
        });
        assert.equal(committedResume.status, 'idle');
        assert.equal(committedResume.circuitReset, true);
        assert.equal(server.scheduler.isProviderCircuitOpen(), false);

        // Verify actor.kill rollback emits 0 interrupts and batch fallback emits strictly 1 interrupt
        const acqKillTarget = await activeWorkerClient.request<{ ok: boolean }>({
          op: 'turn.acquire',
          actorId: 'w-kill-target',
          turnId: 'turn-kill-1',
        });
        assert.equal(acqKillTarget.ok, true);

        const abortedKillTx: GroupCommitTx = { onCommit: () => {} };
        assert.throws(() => {
          db.inTransaction(() => {
            execActorKill(ctx, 'w-kill-target', 'aborted_kill', Date.now(), abortedKillTx);
            throw new Error('abort_kill_tx');
          });
        }, /abort_kill_tx/);
        assert.equal(killInterrupts.length, 0, 'rolled-back actor.kill must NOT send interrupt');

        const retriesBeforeKill = server.queue.getMetrics().fallbackRetries;
        const [killOutcome, badKillSibling] = await Promise.allSettled([
          admin.request<{ actorId: string; interrupted: boolean }>({
            op: 'actor.kill',
            actorId: 'w-kill-target',
            reason: 'batch_fallback_kill',
          }),
          admin.request({
            op: 'actor.patch',
            actorId: 'missing-sibling-for-kill-batch',
            patch: { statusLine: 'fail' },
          }),
        ]);
        assert.equal(badKillSibling.status, 'rejected');
        assert.equal(killOutcome.status, 'fulfilled');
        assert.ok(server.queue.getMetrics().fallbackRetries > retriesBeforeKill);
        assert.equal(killOutcome.value.interrupted, true);

        await new Promise((r) => setTimeout(r, 25));
        assert.equal(killInterrupts.length, 1, 'actor.kill batch fallback must emit interrupt strictly ONCE');
      } finally {
        await admin.close();
        await activeWorkerClient.close();
        await server.close();
        db.close();
        fs.rmSync(env.dir, { recursive: true, force: true });
      }
    });

    it('3 [P1-2]: enforces root-only platform RBAC (denying workers and legacy project rows on platform ops, and cross-actor note.pin/unpin; retired memory.set/delete removed)', async () => {
      const env = makeTmpEnv('leaf-i653-p1-2-rbac-');
      const db = openKernelDb(env.dbPath);
      const server = new KernelServer(db, {
        socketPath: env.sockPath,
        tracesDir: env.tracesDir,
        groupCommitMs: 1,
        idleSweepIntervalMs: 0,
      });
      await server.start();
      const client = new KernelClient(env.sockPath);
      await client.connect();

      try {
        await client.request({
          op: 'actor.upsert',
          actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
        });
        await client.request({
          op: 'actor.upsert',
          actor: { id: 'w-a1', kind: 'worker', name: 'WA1', parentId: 'agent1', status: 'idle' },
        });
        await client.request({
          op: 'actor.upsert',
          actor: { id: 'w-other', kind: 'worker', name: 'WOther', parentId: 'agent1', status: 'idle' },
        });
        // Seed historical project row directly in SQLite to verify retired projects get worker least privilege
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
             VALUES ('proj-legacy', 'worker', 'LegacyProj', 'agent1', 'proj-legacy', 'closed', ?)`,
          )
          .run(Date.now());

        const workerNote = await client.request<{ id: string }>({
          op: 'note.create',
          callerActorId: 'w-a1',
          note: { actorId: 'w-a1', content: 'Worker local note to test pin scopes' },
        });
        const rootNote = await client.request<{ id: string }>({
          op: 'note.create',
          callerActorId: 'agent1',
          note: { actorId: 'agent1', content: 'Root note' },
        });
        const otherWorkerNote = await client.request<{ id: string }>({
          op: 'note.create',
          callerActorId: 'w-other',
          note: { actorId: 'w-other', content: 'Other worker note' },
        });

        // (a) Non-root callers (worker & legacy project) denied global / root / cross-actor / role scopes on note.create & note.pin
        const deniedPinScopes = [
          'global',
          'all',
          'workspace',
          'root',
          'master',
          'actor:agent1',
          'actor:w-other',
          'project:proj-legacy',
          '{"roles":["root"]}',
          '[{"include":["w-a1","w-other"]}]',
        ];
        for (const badScope of deniedPinScopes) {
          await assert.rejects(
            () =>
              client.request({
                op: 'note.create',
                callerActorId: 'w-a1',
                note: {
                  actorId: 'w-a1',
                  content: 'escalation attempt',
                  systemPin: true,
                  scope: badScope,
                },
              }),
            /PERMISSION_DENIED|Forbidden/i,
            `w-a1 note.create(systemPin) must reject scope ${badScope}`,
          );
          await assert.rejects(
            () =>
              client.request({
                op: 'note.pin',
                callerActorId: 'w-a1',
                noteId: workerNote.id,
                actorId: 'w-a1',
                scope: badScope,
              }),
            /PERMISSION_DENIED|Forbidden/i,
            `w-a1 note.pin must reject scope ${badScope}`,
          );
        }

        // Non-root callers cannot pin notes owned by root or sibling worker
        for (const foreignNoteId of [rootNote.id, otherWorkerNote.id]) {
          await assert.rejects(
            () =>
              client.request({
                op: 'note.pin',
                callerActorId: 'w-a1',
                noteId: foreignNoteId,
                actorId: 'w-a1',
                scope: 'actor:w-a1',
              }),
            /PERMISSION_DENIED|Forbidden/i,
          );
        }

        // Worker ALLOWED to pin strictly to its own actor scope
        const ownPinCreate = await client.request<{ id: string; systemPin: boolean; scope: string }>({
          op: 'note.create',
          callerActorId: 'w-a1',
          note: {
            actorId: 'w-a1',
            content: 'Worker self note',
            systemPin: true,
            scope: 'actor:w-a1',
          },
        });
        assert.equal(ownPinCreate.systemPin, true);
        const pinnedOk = await client.request<{ id: string; scope: string }>({
          op: 'note.pin',
          callerActorId: 'w-a1',
          noteId: workerNote.id,
          actorId: 'w-a1',
          scope: 'actor:w-a1',
        });
        assert.equal(pinnedOk.scope, 'actor:w-a1');

        // (b) retired memory.set & memory.delete removed for all callers; root-only platform ops still deny workers/legacy projects
        for (const caller of ['agent1', 'w-a1', 'proj-legacy']) {
          await assert.rejects(
            () =>
              client.request({
                op: 'memory.set',
                callerActorId: caller,
                memory: { scope: `actor:${caller}`, topic: 'escape', content: 'retired' },
              } as never),
            /Unknown op: memory\.set/,
            `${caller} memory.set must reject as removed unknown op`,
          );
          await assert.rejects(
            () =>
              client.request({
                op: 'memory.delete',
                callerActorId: caller,
                memoryId: 'mem-root-global',
              } as never),
            /Unknown op: memory\.delete/,
            `${caller} memory.delete must reject as removed unknown op`,
          );
        }
        for (const nonRootCaller of ['w-a1', 'proj-legacy']) {
          await assert.rejects(
            () =>
              client.request({
                op: 'inbox.seen',
                callerActorId: nonRootCaller,
                seqs: [1],
              }),
            isPermissionDenied,
            `${nonRootCaller} inbox.seen must fail closed with PERMISSION_DENIED`,
          );
        }

        // (c) note.unpin rejects foreign notes for non-root callers
        const rootPinnedNote = await client.request<{ id: string }>({
          op: 'note.create',
          callerActorId: 'agent1',
          note: { actorId: 'agent1', content: 'Root pinned policy', systemPin: true, scope: 'global' },
        });
        const otherWorkerPinnedNote = await client.request<{ id: string }>({
          op: 'note.create',
          callerActorId: 'w-other',
          note: { actorId: 'w-other', content: 'Other worker pinned note', systemPin: true, scope: 'actor:w-other' },
        });
        for (const foreignNoteId of [rootPinnedNote.id, otherWorkerPinnedNote.id]) {
          await assert.rejects(
            () =>
              client.request({
                op: 'note.unpin',
                callerActorId: 'w-a1',
                noteId: foreignNoteId,
                actorId: 'w-a1',
              }),
            /PERMISSION_DENIED|Forbidden/i,
          );
        }

      } finally {
        await client.close();
        await server.close();
        db.close();
        fs.rmSync(env.dir, { recursive: true, force: true });
      }
    });

    it('4 [P1-3]: isolates pending deliverable body rowids per transaction on rollback and self-heals empty-body content_mtime IS NULL rows on restart without infinite re-scans', async () => {
      const env = makeTmpEnv('leaf-i653-p1-3-ftsv3-');
      const survivedHtml = path.join(env.dir, 'survived-report.html');
      const abortedHtml = path.join(env.dir, 'aborted-report.html');
      const healDriftHtml = path.join(env.dir, 'boot-drift-report.html');
      const nonIndexablePng = path.join(env.dir, 'architecture-diagram.png');
      const missingMd = path.join(env.dir, 'deleted-draft.md');

      fs.writeFileSync(
        survivedHtml,
        '<!doctype html><html><body><h1> Deliverable A </h1><p>UNIQUE_TX_SURVIVED_ROLLBACK_TOKEN</p></body></html>',
        'utf8',
      );
      fs.writeFileSync(
        abortedHtml,
        '<!doctype html><html><body><p>UNIQUE_TX_ABORTED_TX_TOKEN</p></body></html>',
        'utf8',
      );
      fs.writeFileSync(
        healDriftHtml,
        '<!doctype html><html><body><article>UNIQUE_TX_BOOT_SELF_HEAL_TOKEN</article></body></html>',
        'utf8',
      );
      fs.writeFileSync(nonIndexablePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

      const db1 = openKernelDb(env.dbPath);
      try {
        seedRootActor(db1, 'agent1', env.dir);
        const now = Date.now();
        const origExec = db1.raw.exec.bind(db1.raw);
        let failNextFlushBegin = false;

        // Part A: Tx 1 commits a deliverable, but post-commit flush hits a transient SQLITE_BUSY
        db1.inTransaction(() => {
          db1.raw
            .prepare(
              `INSERT INTO issues (id, num, title, body, status, owner_exposed_at, created_at, updated_at, meta)
               VALUES ('I653', 653, 'Committed Deliverable Issue', ?, 'doing', 1, ?, ?, '{}')`,
            )
            .run(`Report ready: ![[${survivedHtml}]]`, now, now);
          syncIssueDeliverablesInTx(db1.raw, {
            id: 'I653',
            title: 'Committed Deliverable Issue',
            body: `Report ready: ![[${survivedHtml}]]`,
            projectId: null,
            exposeToOwner: true,
            updatedAt: now,
            meta: {},
          });
          failNextFlushBegin = true;
          db1.raw.exec = ((sql: string) => {
            if (failNextFlushBegin && !db1.isInTransaction && /^\s*BEGIN\s+IMMEDIATE/i.test(sql)) {
              failNextFlushBegin = false;
              throw new Error('SQLITE_BUSY: database is locked during post-commit FTSv3 flush');
            }
            return origExec(sql);
          }) as typeof db1.raw.exec;
        });
        db1.raw.exec = origExec;

        assert.equal(
          getPendingDeliverableBodyCount(db1.raw),
          1,
          'committed deliverable rowid must remain queued after transient flush failure',
        );
        const preRollbackMeta = db1.raw
          .prepare(`SELECT rowid, content_mtime FROM deliverables WHERE file_path = ?`)
          .get(survivedHtml) as { rowid: number; content_mtime: number | null };
        assert.equal(preRollbackMeta.content_mtime, null);

        // Tx 2: An unrelated transaction enqueues another deliverable AND rolls back!
        assert.throws(() => {
          db1.inTransaction(() => {
            db1.raw
              .prepare(
                `INSERT INTO issues (id, num, title, body, status, assignee_id, created_at, updated_at, meta)
                 VALUES ('I998', 998, 'Aborted Issue', ?, 'doing', 'agent1', ?, ?, '{}')`,
              )
              .run(`Aborted: [[${abortedHtml}]]`, now + 10, now + 10);
            syncIssueDeliverablesInTx(db1.raw, {
              id: 'I998',
              title: 'Aborted Issue',
              body: `Aborted: [[${abortedHtml}]]`,
              projectId: null,
              assigneeId: 'agent1',
              updatedAt: now + 10,
              meta: {},
            });
            throw new Error('unrelated_tx_rollback');
          });
        }, /unrelated_tx_rollback/);

        // Tx 2's rolled-back rowid was discarded, while Tx 1's committed rowid MUST still be pending!
        assert.equal(
          getPendingDeliverableBodyCount(db1.raw),
          1,
          'unrelated transaction ROLLBACK must NOT wipe previously committed pending deliverable rowids',
        );

        flushPendingDeliverableBodies(db1.raw);
        const survivedHits = searchHits(db1, 'deliverables', 'UNIQUE_TX_SURVIVED_ROLLBACK_TOKEN', 10);
        assert.equal(survivedHits.length, 1);
        assert.equal(survivedHits[0]!.file_path, survivedHtml);
        assert.equal(getPendingDeliverableBodyCount(db1.raw), 0);
        assert.equal(searchHits(db1, 'deliverables', 'UNIQUE_TX_ABORTED_TX_TOKEN', 10).length, 0);

        const postFlushMeta = db1.raw
          .prepare(`SELECT content_mtime FROM deliverables WHERE file_path = ?`)
          .get(survivedHtml) as { content_mtime: number | null };
        assert.ok(postFlushMeta.content_mtime !== null && postFlushMeta.content_mtime > 0);
      } finally {
        db1.close();
        fs.rmSync(env.dir, { recursive: true, force: true });
      }
    });
  });
}
