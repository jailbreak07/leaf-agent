import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Readable, Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { KernelClient, KernelServer, openKernelDb, runCasGcAsync } from '../../kernel/src/index.ts';
import {
  computeSha256,
  generateNodeEd25519Keypair,
  signLeafSigRequest,
  type BridgeTurnAssignInput,
  type DispatchTurnResult,
  type RegisteredNodeState,
  type TurnLeaseRecord,
} from '../../node/src/index.ts';
import { ReadOnlyStoreContext, queryHumanEmbeddedArtifacts } from '../../store/src/index.ts';
import { UnixKernelBridge } from '../src/kernel-bridge.ts';
import {
  GatewayNodeTurnDispatcher,
  type NodeTurnDispatchBridge,
} from '../../node/src/index.ts';
import { OutboundDispatcher, type OutboundChannelAdapter } from '../src/outbound-dispatcher.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import {
  CasConcurrencyGate,
  streamCasBlobGetAsync,
  streamCasBlobPutPrepareAsync,
} from '../src/routes/node-cas-io.ts';
import { invalidateResponseCacheDomain, sendCachedJson } from '../src/routes/response-cache.ts';
import { buildCompatBootstrap, buildCompatSyncResponse } from '../src/routes/sync-vnext-compat.ts';
import { extractIssueArtifactTabs } from '../src/routes/sync-vnext-mappers.ts';
import { startGateway, type GatewayServer } from '../src/server.ts';
import { waitFor } from './helpers/async.ts';
import { createStubKernelBridge } from './helpers/bridge.ts';
import { seedDefaultActors as seedActors } from './helpers/fixtures.ts';
import { loginOwner } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir, makeTmpEnv } from './helpers/tmp.ts';


function makeFakeRes(): { res: http.ServerResponse; body: () => string } {
  const chunks: Buffer[] = [];
  const res = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    setHeader() { return res; },
    getHeader() { return undefined; },
    writeHead(code: number) { res.statusCode = code; return res; },
    end(chunk?: Buffer | string) {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      res.writableEnded = true;
      return res;
    },
  };
  return { res: res as unknown as http.ServerResponse, body: () => Buffer.concat(chunks).toString('utf8') };
}

describe('UnixKernelBridge connection ownership', () => {
  it('reconnects before writing, ignores stale failures and drains a concurrent dial on close', async () => {
    const dir = makeTmpDir();
    const socketPath = path.join(dir, 'bridge.sock');
    const sockets = new Set<net.Socket>();
    let connections = 0;
    const server = net.createServer((sock) => {
      const ts = ++connections;
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
      createInterface({ input: sock }).on('line', (line) => {
        const { id } = JSON.parse(line);
        sock.write(JSON.stringify({ id, ok: true, data: { pong: true, ts } }) + '\n');
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const bridge = new UnixKernelBridge(socketPath);
    const state = bridge as unknown as { client: KernelClient | null };
    const closing = new UnixKernelBridge(socketPath);
    try {
      assert.equal((await bridge.ping()).ts, 1);
      const old = state.client!;
      // Delay the first error until after the replacement connection is in use.
      const delayed = Promise.withResolvers<never>();
      old.request = () => delayed.promise;
      const failed = assert.rejects(bridge.ping(), /socket closed/);
      await new Promise<void>((resolve) => setImmediate(resolve));
      for (const sock of sockets) sock.destroy();
      await waitFor(() => state.client === null);
      const replies = await Promise.all([bridge.ping(), bridge.ping()]);
      assert.deepEqual(replies.map(r => r.ts), [2, 2]);
      delayed.reject(new Error('socket closed'));
      await failed;
      assert.equal((await bridge.ping()).ts, 2);

      // Drop the socket between ensureClient() and the actual write.
      const next = bridge.ping();
      await state.client!.close();
      assert.equal((await next).ts, 3);
      await bridge.close();
      const pending = assert.rejects(closing.ping(), /closed/);
      await closing.close();
      await pending;
      await assert.rejects(closing.ping(), /closed/);
      await waitFor(() => connections === 4 && sockets.size === 0);
    } finally {
      await Promise.all([bridge.close(), closing.close()]);
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Gateway P0 regressions', () => {
  it('extractIssueArtifactTabs and IssuesStore.getIssueDetail emit stable path:<canonical> tab IDs that change on in-place replacement', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i3695-tabs-');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
             VALUES ('agent1', 'root', 'Root', NULL, NULL, 'idle', 'm1', '/tmp', 1000, 0, ?)`,
          )
          .run(now);
        kdb.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, owner_exposed_at, parent_id, created_at, updated_at, meta)
             VALUES ('I685', 685, 'Replaceable deliverable', 'See ![[~/LeafAgent/deliver/report-v1.html]]', 'doing', 1, 1, NULL, ?, ?, '{}')`,
          )
          .run(now, now);
      });

      const store = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const boot1 = buildCompatBootstrap(store) as {
          openIssues: Array<{ id: string; artifactTabs: Array<{ id: string; path: string }> }>;
        };
        const bootTab1 = boot1.openIssues.find((i) => i.id === 'I685')?.artifactTabs[0];
        const detail1 = store.getIssueDetail('I685') as { artifactTabs: Array<{ id: string; path: string }> } | null;
        const detailTab1 = detail1?.artifactTabs[0];

        assert.equal(bootTab1?.id, 'path:local:~/LeafAgent/deliver/report-v1.html');
        assert.equal(detailTab1?.id, 'path:local:~/LeafAgent/deliver/report-v1.html');
        assert.equal(bootTab1?.id, detailTab1?.id);

        // Replace deliverable in place (still position #1) -> tab ID MUST change!
        kdb.inTransaction(() => {
          kdb.raw
            .prepare(`UPDATE issues SET body = 'See ![[~/LeafAgent/deliver/report-v2.html]]', updated_at = ? WHERE id = 'I685'`)
            .run(now + 1000);
        });
        const boot2 = buildCompatBootstrap(store) as {
          openIssues: Array<{ id: string; artifactTabs: Array<{ id: string; path: string }> }>;
        };
        const bootTab2 = boot2.openIssues.find((i) => i.id === 'I685')?.artifactTabs[0];
        const detail2 = store.getIssueDetail('I685') as { artifactTabs: Array<{ id: string; path: string }> } | null;
        const detailTab2 = detail2?.artifactTabs[0];

        assert.equal(bootTab2?.id, 'path:local:~/LeafAgent/deliver/report-v2.html');
        assert.equal(detailTab2?.id, 'path:local:~/LeafAgent/deliver/report-v2.html');
        assert.notEqual(bootTab1?.id, bootTab2?.id);

        // Direct mapper sanity check
        const direct = extractIssueArtifactTabs({
          id: 'I685', num: 685, title: 'T', body: '![[~/LeafAgent/deliver/a.md]]', status: 'todo', priority: 2,
          project_id: 'agent1', assignee_id: 'user', parent_id: null, created_at: now, updated_at: now, meta: {},
          project: 'agent1', assignee: 'user', parent: null, sources: [],
        });
        assert.equal(direct[0]?.id, 'path:local:~/LeafAgent/deliver/a.md');
      } finally {
        store.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sync-vnext-compat: SSE/sync issue upsert preserves blockedBy from issue_deps', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i3695-blockedby-');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
             VALUES ('agent1', 'root', 'Root', NULL, NULL, 'idle', 'm1', '/tmp', 1000, 0, ?)`,
          )
          .run(now);
        const insIssue = kdb.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
           VALUES (?, ?, ?, '', 'todo', 2, 'agent1', NULL, ?, ?, '{}')`,
        );
        insIssue.run('I1', 1, 'Blocker', now, now);
        insIssue.run('I2', 2, 'Blocked issue', now, now);
        kdb.raw
          .prepare(`INSERT INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES ('I2', 'I1', ?)`)
          .run(now);
        // Simulate an unrelated issue upsert sync action (e.g. title update on I2)
        kdb.raw
          .prepare(
            `INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload)
             VALUES (?, 'issue', 'I2', 'upsert', '{"title":"Blocked issue updated"}')`,
          )
          .run(now + 500);
      });

      const store = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const sync = buildCompatSyncResponse(store, 0, 50) as {
          actions: Array<{ entityType: string; entityId: string; payload: { blockedBy?: string[] } }>;
        };
        const issueAction = sync.actions.find((a) => a.entityType === 'issue' && a.entityId === 'I2');
        assert.ok(issueAction, 'expected hydrated issue sync action for I2');
        assert.deepEqual(issueAction.payload.blockedBy, ['I1']);
        assert.ok(!Object.hasOwn(issueAction.payload, 'dependsOn'));
      } finally {
        store.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('response-cache: invalidateResponseCacheDomain never skips invalidation during a severe write storm (no stale cache forever)', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-cache-storm-');
    const kdb = openKernelDb(dbPath);
    const store = new GatewayRoStore({ dbPath, tracesDir });
    try {
      let value = 'v0';
      const bumpDataVersion = (tick: number) => {
        kdb.raw
          .prepare(`INSERT OR REPLACE INTO kernel_meta (key, val, updated_at) VALUES ('storm_tick', ?, ?)`)
          .run(String(tick), Date.now());
      };

      const read = async () => {
        const { res, body } = makeFakeRes();
        await sendCachedJson(store, res, 'settings:snapshot', () => ({ value }), {
          domain: 'settings',
          coalesceMs: 0,
        });
        return (JSON.parse(body()) as { value: string }).value;
      };

      // Drive >=10 dv changes and >=25 reads within 500ms to enter severe write storm state
      for (let i = 1; i <= 12; i += 1) {
        bumpDataVersion(i);
        value = `v${i}`;
        await read();
      }
      for (let i = 0; i < 20; i += 1) {
        await read();
      }
      assert.equal(await read(), 'v12');

      // Mutate non-SQLite domain state (dv stays unchanged!) and call invalidateResponseCacheDomain with default force=false
      value = 'v13-fresh';
      invalidateResponseCacheDomain(store, 'settings');

      // Must immediately see v13-fresh instead of being stuck on v12 forever!
      assert.equal(await read(), 'v13-fresh');
    } finally {
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('node-turn-dispatcher: remote-cas path drains actor inbox after onTurnComplete(ok) and prevents infinite re-dispatch', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i3695-remotec-');
    const kdb = openKernelDb(dbPath);
    const now = 1_700_000_000_000;
    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
             VALUES ('worker-cas', 'worker', 'CAS Worker', NULL, NULL, 'idle', 'agy-cli/gemini-4-neon', '/tmp', 1000, 0, ?)`,
          )
          .run(now);
        kdb.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
             VALUES ('worker-cas', 'user', 'message', NULL, '{"text":"run remote cas"}', 'now', ?, NULL, ?)`,
          )
          .run(now - 1000, now - 1000);
      });
      const inboxRow = kdb.raw.prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'worker-cas'`).get() as { seq: number };
      const seq = Number(inboxRow.seq);
      assert.ok(seq > 0);

      const store = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const remoteNode: RegisteredNodeState = {
          nodeId: 'mac-remote-1',
          os: 'darwin',
          arch: 'arm64',
          runtimes: [{ agentType: 'agy', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
          status: 'online',
          placement: 'desktop',
          transportMode: 'remote-cas',
          connected: true,
          sessionId: 'sess-remote',
          connectedAt: now - 5000,
          lastSeenAt: now - 1000,
        };
        const dispatches: BridgeTurnAssignInput[] = [];
        const leases = new Map<string, TurnLeaseRecord>();
        const bridge: NodeTurnDispatchBridge = {
          connectedNodeIds: () => [remoteNode.nodeId],
          listNodes: () => [remoteNode],
          getNode: () => remoteNode,
          getTurnLease: (turnId) => leases.get(turnId) ?? null,
          dispatchTurn: (_nodeId, frame): DispatchTurnResult => {
            dispatches.push(frame);
            const lease: TurnLeaseRecord = {
              turnId: frame.turnId, nodeId: remoteNode.nodeId, leaseEpoch: 1, state: 'connected',
              createdAt: now, updatedAt: now, disconnectedAt: null, graceExpiresAt: null, completedAt: null,
            };
            leases.set(frame.turnId, lease);
            return { ok: true, lease };
          },
        };

        const drainCalls: Array<{ op: string; seqs: number[]; ownerActorId?: string }> = [];
        const dispatcher = new GatewayNodeTurnDispatcher({
          nodeBridge: bridge,
          store,
          getNodeDispatchPolicy: () => ({ mode: 'active' }),
          getSchedulerState: () => ({ draining: false }),
          listRunnable: () => {
            const undrained = store.db.prepare(`SELECT MIN(seq) AS s FROM inbox WHERE target_actor_id = 'worker-cas' AND drained_at IS NULL`).get() as { s: number | null };
            if (!undrained?.s) return [];
            return [{
              actorId: 'worker-cas',
              kind: 'worker',
              model: 'agy-cli/gemini-4-neon',
              oldestInboxSeq: Number(undrained.s),
              blobRefs: ['a'.repeat(64)],
            }];
          },
          kernelRequest: async <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> => {
            if (req.op === 'inbox.drain') {
              const seqs = req.seqs as number[];
              drainCalls.push({ op: req.op, seqs, ownerActorId: req.ownerActorId as string | undefined });
              kdb.inTransaction(() => {
                for (const s of seqs) {
                  kdb.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(now + 500, s);
                }
              });
              return { drained: seqs.length, syncSeq: 1 } as T;
            }
            return {} as T;
          },
          now: () => now,
          env: {},
        });

        // 1. First dispatch succeeds
        assert.equal(await dispatcher.tickOnce(), 1);
        assert.equal(dispatches.length, 1);
        const turn1 = dispatches[0]!.turnId;

        // 2. Completing with outcome='error' must NOT drain inbox
        leases.get(turn1)!.state = 'completed';
        leases.get(turn1)!.outcome = 'error';
        dispatcher.onTurnComplete(turn1, 'error');
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(drainCalls.length, 0);

        // 3. Re-dispatch after backoff and complete with outcome='ok' -> MUST drain inbox via kernel RPC
        let nowCursor = now + 10_000;
        const dispatcherOk = new GatewayNodeTurnDispatcher({
          nodeBridge: bridge,
          store,
          getNodeDispatchPolicy: () => ({ mode: 'active' }),
          getSchedulerState: () => ({ draining: false }),
          listRunnable: () => {
            const undrained = store.db.prepare(`SELECT MIN(seq) AS s FROM inbox WHERE target_actor_id = 'worker-cas' AND drained_at IS NULL`).get() as { s: number | null };
            if (!undrained?.s) return [];
            return [{
              actorId: 'worker-cas',
              kind: 'worker',
              model: 'agy-cli/gemini-4-neon',
              oldestInboxSeq: Number(undrained.s),
              blobRefs: ['b'.repeat(64)],
            }];
          },
          kernelRequest: async <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> => {
            if (req.op === 'inbox.drain') {
              const seqs = req.seqs as number[];
              drainCalls.push({ op: req.op, seqs, ownerActorId: req.ownerActorId as string | undefined });
              kdb.inTransaction(() => {
                for (const s of seqs) {
                  kdb.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(nowCursor + 100, s);
                }
              });
              return { drained: seqs.length, syncSeq: 2 } as T;
            }
            return {} as T;
          },
          now: () => nowCursor,
          env: {},
        });

        assert.equal(await dispatcherOk.tickOnce(), 1);
        const turn2 = dispatches[1]!.turnId;
        leases.get(turn2)!.state = 'completed';
        leases.get(turn2)!.outcome = 'ok';
        dispatcherOk.onTurnComplete(turn2, 'ok');
        await dispatcherOk.stop();

        assert.equal(drainCalls.length, 1);
        assert.deepEqual(drainCalls[0]!.seqs, [seq]);
        assert.equal(drainCalls[0]!.ownerActorId, 'worker-cas');

        // Inbox row is drained -> zero infinite re-dispatch!
        const remaining = kdb.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(seq) as { drained_at: number | null };
        assert.ok(remaining.drained_at !== null, 'expected inbox row to be drained after remote-cas onTurnComplete(ok)');
        assert.equal(await dispatcherOk.tickOnce(), 0);
      } finally {
        store.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('catches drainRow failure after system_alert send without unhandled rejection', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i3695-outbound-drain-');
    const kdb = openKernelDb(dbPath);
    const nowMs = Date.now();
    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
             VALUES ('user', 'agent1', 'system_alert', ?, 'now', ?, ?)`,
          )
          .run(JSON.stringify({ text: 'disk warning', alert: true, channel: 'feishu' }), nowMs - 1000, nowMs - 1000);
      });
      const store = new GatewayRoStore({ dbPath, tracesDir });
      try {
        let alertSent = 0;
        let drainAttempts = 0;
        const dispatcher = new OutboundDispatcher({
          store,
          channel: 'feishu',
          bridge: createStubKernelBridge({
            drainInbox: async () => {
              drainAttempts += 1;
              throw new Error('ECONNREFUSED kernel restarting');
            },
          }),
          outboundAdapters: [{
            channel: 'feishu',
            send: async () => ({ ok: true, channel: 'feishu', deliveredAt: Date.now() }),
            sendSystemAlert: async () => {
              alertSent += 1;
              return { ok: true, target: 'feishu' };
            },
          }],
          log: () => {},
        });
        const delivered = await dispatcher.pollOnce();
        assert.equal(delivered, 0);
        assert.equal(alertSent, 1);
        assert.equal(drainAttempts, 1);
        assert.equal(dispatcher.getHealth().failedCount, 1);
      } finally {
        store.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Gateway query plan, bounded Maps, streaming CAS, and outbound error hardening', () => {
  it('Item 2 (gateway): getDeliverableOrigin reads authoritative deliverables table directly with zero messages_meta scan', () => {
    const dir = makeTmpDir('leaf-i3756-deliv-plan-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    try {
      const baseTs = 1_700_000_000_000;
      db.inTransaction(() => {
        db.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('a1', 'root', 'Master', 'idle', ?)`)
          .run(baseTs);
        db.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
             VALUES ('m_legacy', 'a1', 'assistant', 'note', 'see [[~/LeafAgent/projects/unindexed-legacy.md]]', ?, '{}')`,
          )
          .run(baseTs + 1);
        db.raw
          .prepare(
            `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, removed_from_source)
             VALUES ('issue', 'I1', 0, '~/LeafAgent/projects/authoritative.md', 'authoritative.md', 'md', 'link', 'body:I1', 'a1', ?, 0, 'Auth', 0)`,
          )
          .run(baseTs + 2);
      });

      const ro = new GatewayRoStore({ dbPath, tracesDir });
      try {
        assert.equal(ro.getDeliverableOrigin('~/LeafAgent/projects/authoritative.md').message, 'body:I1');
        assert.equal(ro.getDeliverableOrigin('~/LeafAgent/projects/unindexed-legacy.md').origin, undefined);
      } finally {
        ro.close();
      }
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Item 4 (gateway): GatewayNodeTurnDispatcher bounds stickyNodeByActor/actorBackoff and prunes actors on delete/terminal sync actions', async () => {
    let now = 10_000;
    let seq = 1;
    let runnableActors: Array<{ actorId: string; kind: string; oldestInboxSeq: number }> = [];

    const bridge: import('../src/index.ts').NodeTurnDispatchBridge = {
      connectedNodeIds: () => ['node-1'],
      listNodes: () => [
        {
          nodeId: 'node-1', os: 'linux', arch: 'x64', sessionId: 'session-1', connectedAt: now,
          connected: true,
          status: 'online' as const,
          lastSeenAt: now,
          transportMode: 'local-fs' as const,
          runtimes: [{ agentType: 'default', maxConcurrency: 100, availableConcurrency: 100, health: 'healthy' as const }],
        },
      ],
      getTurnLease: () => null,
      dispatchTurn: (nodeId, { turnId }) => ({
        ok: true,
        lease: {
          nodeId, turnId, leaseEpoch: 1, state: 'connected', createdAt: now, updatedAt: now,
          disconnectedAt: null, graceExpiresAt: null, completedAt: null,
        },
      }),
    };

    let syncDv = 0;
    let syncSeq = 0;
    const syncActions: Array<{ seq: number; entity_type?: string; entity_id?: string; op?: string; payload?: unknown }> = [];
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      store: {
        db: undefined as unknown as import('node:sqlite').DatabaseSync,
        getDataVersion: () => syncDv,
        getLatestSyncSeq: () => syncSeq,
        getSync: (since = 0, limit = 100) => ({
          seq: syncSeq,
          actions: syncActions.filter((a) => a.seq > since).slice(0, limit),
          hasMore: false,
        }),
      },
      getNodeDispatchPolicy: () => ({ mode: 'active', fallbackDelayMs: 0, canaryActorKinds: ['worker'] }),
      getSchedulerState: () => ({ draining: false, activeTurnActors: [], quarantinedActorIds: [] }),
      listRunnable: () => runnableActors,
      maxTrackedActors: 5,
      claimGraceMs: 100,
      baseBackoffMs: 100,
      maxBackoffMs: 500,
      tickMs: 60_000,
      syncPollMs: 60_000,
      now: () => now,
      generateTurnId: (actorId) => `t-${actorId}-${seq++}`,
      log: () => {},
    });

    // Dispatch 10 distinct actors -> stickyNodeByActor must stay bounded at 5
    for (let i = 0; i < 10; i += 1) {
      runnableActors = [{ actorId: `worker-${i}`, kind: 'worker', oldestInboxSeq: i + 1 }];
      const count = await dispatcher.tickOnce();
      assert.equal(count, 1);
      // Settle error on even actors to exercise actorBackoff boundedness too
      if (i % 2 === 0) {
        dispatcher.onTurnComplete(`t-worker-${i}-${i + 1}`, 'error');
      }
      now += 200;
    }

    assert.equal(dispatcher.getMetrics().stickyActors, 5);
    assert.ok(dispatcher.getMetrics().backedOffActors <= 5);

    // Sync action actor delete/closed immediately prunes actor from sticky & backoff maps
    runnableActors = [];
    dispatcher.start();
    try {
      await dispatcher['runtime'].inFlightTickPromise;
      syncSeq += 1; syncDv += 1;
      syncActions.push({ seq: syncSeq, entity_type: 'actor', entity_id: 'worker-8', op: 'upsert', payload: { id: 'worker-8', status: 'closed' } });
      syncSeq += 1; syncDv += 1;
      syncActions.push({ seq: syncSeq, entity_type: 'actor', entity_id: 'worker-9', op: 'delete', payload: { id: 'worker-9' } });
      dispatcher['runtime'].polling.pollSyncActions();
      assert.equal(dispatcher.getMetrics().stickyActors, 3);
      await dispatcher['runtime'].inFlightTickPromise;

      // Advancing clock beyond backoff expiry grace prunes stale actorBackoff entries
      now += 400_000;
      runnableActors = [];
      await dispatcher.tickOnce();
      assert.equal(dispatcher.getMetrics().backedOffActors, 0);
    } finally {
      await dispatcher.stop();
    }
  });

  it('a slow PUT can commit when Kernel GC runs mid-stream', async t => {
    const { dir, dbPath, tracesDir } = makeTmpEnv();
    const db = openKernelDb(dbPath);
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const data = Buffer.from('slow upload');
    const sha = computeSha256(data);
    async function* chunks() {
      yield data.subarray(0, 4);
      const stats = await runCasGcAsync(db, tracesDir, { now: Date.now() + 20 * 60_000 });
      assert.equal(stats.sweptTmpFiles, 0);
      yield data.subarray(4);
    }
    const req = Object.assign(Readable.from(chunks()), { headers: {} }) as http.IncomingMessage;
    const prepared = await streamCasBlobPutPrepareAsync(tracesDir, sha, req, data.length);
    await prepared.commit();
    assert.deepEqual(fs.readFileSync(prepared.targetPath), data);
  });

  it('Item 4 (gateway CAS): streams >256 KiB raw & zstd blobs in a single pass, detects corruption, and enforces 503 concurrency gate', async () => {
    const dir = makeTmpDir('leaf-i3756-cas-stream-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 1 });
    await kernel.start();

    const gateway = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      socketPath: sockPath,
      tracesDir,
      settingsPath: path.join(dir, 'settings.json'),
      consoleDistDir: null,
      authPassphrase: 'test-passphrase',
      requireAuth: true,
      autoDiscoverPlugins: false,
      nodeTokens: { 'n1': 'cas-secret-token' },
      nodeCasMaxBytes: 1024 * 1024,
      env: { ...process.env, LEAF_NODE_CAS_MAX_CONCURRENCY: '2', LEAF_NODE_CAS_MAX_QUEUE: '0' },
    });

    try {
      const baseUrl = gateway.address().url;
      const authHeaders = { Authorization: 'Bearer cas-secret-token' };

      // 1) Large (>256 KiB) raw PUT + GET streaming round-trip
      const largeRaw = Buffer.alloc(400 * 1024);
      for (let i = 0; i < largeRaw.length; i += 1) largeRaw[i] = (i * 31) & 0xff;
      const largeSha = computeSha256(largeRaw);

      const putRes = await fetch(`${baseUrl}/api/node/cas/${largeSha}`, {
        method: 'PUT',
        headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
        body: largeRaw,
      });
      assert.equal(putRes.status, 200);
      const putJson = (await putRes.json()) as { ok: boolean; bytes: number; deduplicated: boolean };
      assert.equal(putJson.ok, true);
      assert.equal(putJson.bytes, largeRaw.byteLength);
      assert.equal(putJson.deduplicated, false);

      // Deduplicated PUT of same blob
      const dedupRes = await fetch(`${baseUrl}/api/node/cas/${largeSha}`, {
        method: 'PUT',
        headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
        body: largeRaw,
      });
      assert.equal(dedupRes.status, 200);
      assert.equal(((await dedupRes.json()) as { deduplicated: boolean }).deduplicated, true);

      // Streaming GET of >256 KiB raw blob returns exact Content-Length & bytes
      const getRes = await fetch(`${baseUrl}/api/node/cas/${largeSha}`, { headers: authHeaders });
      assert.equal(getRes.status, 200);
      assert.equal(Number(getRes.headers.get('content-length')), largeRaw.byteLength);
      assert.deepEqual(Buffer.from(await getRes.arrayBuffer()), largeRaw);

      // 2) Large (>256 KiB) zstd GET streaming round-trip
      const largeZstRaw = Buffer.alloc(384 * 1024, 0x42);
      for (let i = 0; i < 1024; i += 1) largeZstRaw[i] = i & 0xff;
      const largeZstSha = computeSha256(largeZstRaw);
      gateway.nodeBridge.wssServer.leaseMachine.assignTurn('fixture-largeZstSha', 'n1', Date.now(), 1, { blobRefs: [largeZstSha] });
      const zstDir = path.join(tracesDir, largeZstSha.slice(0, 2));
      fs.mkdirSync(zstDir, { recursive: true });
      fs.writeFileSync(path.join(zstDir, `${largeZstSha}.zst`), zstdCompressSync(largeZstRaw), { mode: 0o600 });

      const zstGet = await fetch(`${baseUrl}/api/node/cas/${largeZstSha}`, { headers: authHeaders });
      assert.equal(zstGet.status, 200);
      assert.equal(Number(zstGet.headers.get('content-length')), largeZstRaw.byteLength);
      assert.deepEqual(Buffer.from(await zstGet.arrayBuffer()), largeZstRaw);

      // 3a) Corrupted small blob (<=256 KiB) still returns 500 BLOB_INTEGRITY_ERROR pre-header
      const smallRaw = Buffer.alloc(64 * 1024, 0x31);
      const smallSha = computeSha256(smallRaw);
      gateway.nodeBridge.wssServer.leaseMachine.assignTurn('fixture-smallSha', 'n1', Date.now(), 1, { blobRefs: [smallSha] });
      const smallDir = path.join(tracesDir, smallSha.slice(0, 2));
      fs.mkdirSync(smallDir, { recursive: true });
      const smallCorrupt = Buffer.from(smallRaw);
      smallCorrupt[smallCorrupt.length - 1] ^= 0xff;
      fs.writeFileSync(path.join(smallDir, smallSha), smallCorrupt, { mode: 0o600 });
      const smallCorruptGet = await fetch(`${baseUrl}/api/node/cas/${smallSha}`, { headers: authHeaders });
      assert.equal(smallCorruptGet.status, 500);
      const smallCorruptBody = (await smallCorruptGet.json()) as { code: string };
      assert.equal(smallCorruptBody.code, 'BLOB_INTEGRITY_ERROR');

      // 3b) Corrupted large blob (>256 KiB, last byte flipped) is detected during single-pass
      //     streaming before EOF: the server destroys the response before finishing Content-Length
      //     so the client never receives a complete 200 payload.
      const storedLargePath = path.join(tracesDir, largeSha.slice(0, 2), largeSha);
      const corrupted = Buffer.from(largeRaw);
      corrupted[corrupted.length - 1] ^= 0xff;
      fs.writeFileSync(storedLargePath, corrupted, { mode: 0o600 });
      await assert.rejects(async () => {
        const corruptGet = await fetch(`${baseUrl}/api/node/cas/${largeSha}`, { headers: authHeaders });
        await corruptGet.arrayBuffer();
      }, 'single-pass GET must abort truncated stream when trailing byte is corrupted');

      // 4) Concurrency gate overload check (maxConcurrency=1, maxQueue=0)
      const gate = new CasConcurrencyGate(1, 0);
      const r1 = await gate.acquire();
      assert.ok(r1, 'First slot should be acquired');
      const r2 = await gate.acquire();
      assert.equal(r2, null, 'Second slot must be rejected when maxConcurrency=1 and maxQueue=0');
      r1!();
      const r3 = await gate.acquire();
      assert.ok(r3, 'Slot must be reusable after release');
      r3!();

      // 5) P0 regression: aborted/destroyed PUT never hangs, leaks semaphore slots, or leaves .tmp.* files
      const preAbortedReq = Object.assign(new Readable({ read() {} }), {
        headers: { 'content-length': '128' },
        aborted: true,
        complete: false,
      }) as unknown as http.IncomingMessage;
      assert.equal(await gate.acquire(preAbortedReq), null, 'acquire() must refuse already-aborted req');
      assert.equal(gate.getActiveCount(), 0, 'gate active count must remain 0 after aborted req');

      const dummySha = 'd'.repeat(64);
      await assert.rejects(
        streamCasBlobPutPrepareAsync(tracesDir, dummySha, preAbortedReq, 1024 * 1024),
        /aborted/i,
      );

      // Mid-upload close without end (client TCP drop) must reject promptly and clean up .tmp.*
      const midDropStream = new Readable({ read() {} });
      const midDropReq = Object.assign(midDropStream, {
        headers: { 'content-length': '65536' },
        aborted: false,
        complete: false,
      }) as unknown as http.IncomingMessage;
      const midDropPromise = streamCasBlobPutPrepareAsync(tracesDir, dummySha, midDropReq, 1024 * 1024);
      setTimeout(() => {
        midDropStream.push(Buffer.from('partial-chunk'));
        midDropStream.emit('close');
      }, 15);
      await assert.rejects(midDropPromise, /closed|aborted/i);

      // End-to-end TCP disconnects exceeding maxConcurrency=2 must NEVER leak semaphore slots or .tmp.* files
      const addr = gateway.address();
      for (let i = 0; i < 4; i += 1) {
        const dropSha = computeSha256(Buffer.from(`drop-body-${i}`));
        await new Promise<void>((resolve) => {
          const req = http.request({
            host: '127.0.0.1',
            port: addr.port,
            method: 'PUT',
            path: `/api/node/cas/${dropSha}`,
            headers: {
              ...authHeaders,
              'Content-Type': 'application/octet-stream',
              'Content-Length': '65536',
            },
          });
          req.on('error', () => resolve());
          req.write(Buffer.alloc(1024, 0x33));
          setTimeout(() => {
            req.destroy();
            resolve();
          }, 15);
        });
      }
      await new Promise((r) => setTimeout(r, 50));

      // Verify zero .tmp.* leftovers anywhere under tracesDir
      const tmpFiles: string[] = [];
      for (const entry of fs.readdirSync(tracesDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        for (const f of fs.readdirSync(path.join(tracesDir, entry.name))) {
          if (f.includes('.tmp.')) tmpFiles.push(path.join(entry.name, f));
        }
      }
      assert.deepEqual(tmpFiles, [], `Expected zero .tmp.* files after aborted PUTs, found: ${tmpFiles.join(', ')}`);

      // Subsequent healthy PUT + GET must still succeed with 200 (zero semaphore leak / 503 deadlock)
      const healthyPayload = Buffer.from('healthy-after-aborted-puts');
      const healthySha = computeSha256(healthyPayload);
      const healthyPut = await fetch(`${baseUrl}/api/node/cas/${healthySha}`, {
        method: 'PUT',
        headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
        body: healthyPayload,
      });
      assert.equal(healthyPut.status, 200);
      const healthyGet = await fetch(`${baseUrl}/api/node/cas/${healthySha}`, { headers: authHeaders });
      assert.equal(healthyGet.status, 200);
      assert.deepEqual(Buffer.from(await healthyGet.arrayBuffer()), healthyPayload);

      // 6) P1 regression: >256 KiB GET where client disconnects before writeHead (or mid-stream) closes FileHandle with zero FD leak
      const freshLarge = Buffer.alloc(320 * 1024, 0x55);
      for (let i = 0; i < 512; i += 1) freshLarge[i] = i & 0xff;
      const freshLargeSha = computeSha256(freshLarge);
      const freshDir = path.join(tracesDir, freshLargeSha.slice(0, 2));
      fs.mkdirSync(freshDir, { recursive: true });
      fs.writeFileSync(path.join(freshDir, freshLargeSha), freshLarge, { mode: 0o600 });

      let openCount = 0;
      let closeCount = 0;
      const origOpen = fsp.open;
      (fsp as unknown as { open: typeof fsp.open }).open = (async (...args: Parameters<typeof fsp.open>) => {
        const fh = await origOpen(...args);
        openCount += 1;
        const origClose = fh.close.bind(fh);
        let counted = false;
        fh.close = async () => {
          if (!counted) {
            counted = true;
            closeCount += 1;
          }
          return origClose();
        };
        return fh;
      }) as typeof fsp.open;

      try {
        // Case A: res destroyed BEFORE writeHead(200) (e.g. client disconnected during verify pass)
        let writeHeadCalled = false;
        const destroyedRes = Object.assign(new Writable({ write(_c, _e, cb) { cb(); } }), {
          writeHead: () => { writeHeadCalled = true; },
        }) as unknown as http.ServerResponse;
        destroyedRes.destroy();
        const resA = await streamCasBlobGetAsync(tracesDir, freshLargeSha, 1024 * 1024, destroyedRes);
        assert.equal(resA, 'sent');
        assert.equal(writeHeadCalled, false, 'writeHead must not be called when res is already destroyed');
        assert.equal(openCount, 1);
        assert.equal(closeCount, 1, 'FileHandle must be closed when client disconnects before writeHead');

        // Case B: res errors/aborts mid-stream during pipeline on >256 KiB blob
        const failingRes = Object.assign(
          new Writable({
            write(_chunk, _enc, cb) {
              cb(new Error('client disconnected mid-stream'));
            },
          }),
          {
            writeHead: () => {},
          },
        ) as unknown as http.ServerResponse;
        await assert.rejects(
          streamCasBlobGetAsync(tracesDir, freshLargeSha, 1024 * 1024, failingRes),
          /client disconnected mid-stream/,
        );
        assert.equal(openCount, 2);
        assert.equal(closeCount, 2, 'FileHandle must be closed when client disconnects mid-stream');
      } finally {
        (fsp as unknown as { open: typeof fsp.open }).open = origOpen;
      }

      // 7) P1 regression: rename EPERM/EACCES when targetPath does NOT exist MUST fail with 500
      //    and clean up .tmp.* (never silently return HTTP 200 deduplicated=true); only genuine concurrent
      //    commit verified via O_RDONLY|O_NOFOLLOW + fstat (regular file + matching size) may deduplicate.
      const listTmpFiles = (): string[] => {
        const found: string[] = [];
        for (const entry of fs.readdirSync(tracesDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          for (const f of fs.readdirSync(path.join(tracesDir, entry.name))) {
            if (f.includes('.tmp.')) found.push(path.join(entry.name, f));
          }
        }
        return found;
      };

      const origRename = fsp.rename;
      try {
        // Case 7a: EPERM when targetPath does NOT exist -> HTTP 500 + zero .tmp.* leftovers
        const epermPayload = Buffer.from('i3761-eperm-absent-target');
        const epermSha = computeSha256(epermPayload);
        const epermTarget = path.join(tracesDir, epermSha.slice(0, 2), epermSha);
        (fsp as unknown as { rename: typeof fsp.rename }).rename = (async () => {
          const err = new Error('EPERM: operation not permitted, rename') as NodeJS.ErrnoException;
          err.code = 'EPERM';
          throw err;
        }) as typeof fsp.rename;

        const epermRes = await fetch(`${baseUrl}/api/node/cas/${epermSha}`, {
          method: 'PUT',
          headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
          body: epermPayload,
        });
        assert.equal(epermRes.status, 500, 'rename EPERM with absent target must return HTTP 500, never 200');
        const epermBody = (await epermRes.json()) as { ok: boolean; code: string };
        assert.equal(epermBody.ok, false);
        assert.equal(epermBody.code, 'CAS_STORAGE_ERROR');
        assert.equal(fs.existsSync(epermTarget), false, 'target blob must not exist after EPERM');
        assert.deepEqual(listTmpFiles(), [], 'zero .tmp.* files may remain after rename EPERM');

        // Case 7b: EACCES when targetPath does NOT exist -> HTTP 500 + zero .tmp.* leftovers
        const eaccesPayload = Buffer.from('i3761-eacces-absent-target');
        const eaccesSha = computeSha256(eaccesPayload);
        (fsp as unknown as { rename: typeof fsp.rename }).rename = (async () => {
          const err = new Error('EACCES: permission denied, rename') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }) as typeof fsp.rename;

        const eaccesRes = await fetch(`${baseUrl}/api/node/cas/${eaccesSha}`, {
          method: 'PUT',
          headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
          body: eaccesPayload,
        });
        assert.equal(eaccesRes.status, 500, 'rename EACCES with absent target must return HTTP 500');
        assert.deepEqual(listTmpFiles(), [], 'zero .tmp.* files may remain after rename EACCES');

        // Case 7c: EPERM when targetPath IS concurrently committed with mismatched/truncated size -> HTTP 500
        const badSizePayload = Buffer.from('i3761-eperm-bad-size-target');
        const badSizeSha = computeSha256(badSizePayload);
        const badSizeTarget = path.join(tracesDir, badSizeSha.slice(0, 2), badSizeSha);
        (fsp as unknown as { rename: typeof fsp.rename }).rename = (async () => {
          fs.writeFileSync(badSizeTarget, Buffer.from('short'), { mode: 0o600 });
          const err = new Error('EPERM: operation not permitted, rename') as NodeJS.ErrnoException;
          err.code = 'EPERM';
          throw err;
        }) as typeof fsp.rename;

        const badSizeRes = await fetch(`${baseUrl}/api/node/cas/${badSizeSha}`, {
          method: 'PUT',
          headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
          body: badSizePayload,
        });
        assert.equal(badSizeRes.status, 500, 'rename EPERM with size-mismatched target must return HTTP 500');
        assert.deepEqual(listTmpFiles(), [], 'zero .tmp.* files may remain after size-mismatched EPERM');

        // Case 7d: Genuine concurrent race where targetPath IS committed as valid regular file of matching size -> HTTP 200 deduplicated=true
        const racePayload = Buffer.from('i3761-eperm-genuine-concurrent-dedup');
        const raceSha = computeSha256(racePayload);
        const raceTarget = path.join(tracesDir, raceSha.slice(0, 2), raceSha);
        (fsp as unknown as { rename: typeof fsp.rename }).rename = (async () => {
          fs.writeFileSync(raceTarget, racePayload, { mode: 0o600 });
          const err = new Error('EPERM: simulated concurrent target lock') as NodeJS.ErrnoException;
          err.code = 'EPERM';
          throw err;
        }) as typeof fsp.rename;

        const raceRes = await fetch(`${baseUrl}/api/node/cas/${raceSha}`, {
          method: 'PUT',
          headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
          body: racePayload,
        });
        assert.equal(raceRes.status, 200);
        const raceBody = (await raceRes.json()) as { ok: boolean; deduplicated: boolean };
        assert.equal(raceBody.ok, true);
        assert.equal(raceBody.deduplicated, true);
        assert.deepEqual(listTmpFiles(), [], 'zero .tmp.* files may remain after concurrent dedup');
      } finally {
        (fsp as unknown as { rename: typeof fsp.rename }).rename = origRename;
      }
    } finally {
      await gateway.close();
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Item 5b: OutboundDispatcher isolates adapter throws & transform throws, dead-letters permanent poison pills, and prunes retryStates', async () => {
    const dir = makeTmpDir('leaf-i3756-outbound-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const kernelDb = openKernelDb(dbPath);
    const kernel = new KernelServer(kernelDb, { socketPath: sockPath, groupCommitMs: 1, walCheckpointIntervalMs: 0 });
    await kernel.start();
    const roStore = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
    const bridge = new UnixKernelBridge(sockPath);

    try {
      let now = 1_700_000_000_000;
      const sentTexts: string[] = [];
      const logs: Array<Record<string, unknown>> = [];
      let throwAttempts = 0;

      const flakyAdapter: OutboundChannelAdapter = {
        channel: 'mock',
        async send(msg) {
          if (msg.text === 'THROW_RETRYABLE') {
            throwAttempts += 1;
            throw new Error('ECONNRESET socket hang up');
          }
          if (msg.text === 'PERMANENT_POISON') {
            return { ok: false, channel: 'mock', deliveredAt: now, error: { code: 'INVALID_CHAT', message: 'chat deleted', retryable: false } };
          }
          sentTexts.push(msg.text);
          return { ok: true, channel: 'mock', deliveredAt: now, externalMessageId: `ext_${sentTexts.length}` };
        },
      };

      const dispatcher = new OutboundDispatcher({
        store: roStore,
        bridge,
        outboundAdapters: [flakyAdapter],
        channel: 'mock',
        defaultChatId: 'chat_1',
        baseBackoffMs: 1_000,
        maxBackoffMs: 5_000,
        maxPermanentAttempts: 2,
        now: () => now,
        log: (entry) => logs.push(entry),
        transformOutbound: (text) => {
          if (text === 'THROW_TRANSFORM') throw new Error('transform crashed');
          return text;
        },
      });

      // Use distinct conversations so R72 #4 per-conversation FIFO blocking does not intentionally
      // hold later rows behind THROW_RETRYABLE while verifying throw/poison isolation & dead-lettering.
      const rThrow = await bridge.postInbox({
        targetActorId: 'user', senderId: 'agent1', kind: 'message',
        payload: { channel: 'mock', conversationId: 'chat_throw', text: 'THROW_RETRYABLE' }, deliverAt: now - 100,
      });
      const rTransform = await bridge.postInbox({
        targetActorId: 'user', senderId: 'agent1', kind: 'message',
        payload: { channel: 'mock', conversationId: 'chat_transform', text: 'THROW_TRANSFORM' }, deliverAt: now - 100,
      });
      const rPoison = await bridge.postInbox({
        targetActorId: 'user', senderId: 'agent1', kind: 'message',
        payload: { channel: 'mock', conversationId: 'chat_poison', text: 'PERMANENT_POISON' }, deliverAt: now - 100,
      });
      await bridge.postInbox({
        targetActorId: 'user', senderId: 'agent1', kind: 'message',
        payload: { channel: 'mock', conversationId: 'chat_healthy', text: 'HEALTHY_AFTER_THROWS' }, deliverAt: now - 100,
      });

      // Poll 1: adapter throw + transform throw + permanent failure must NOT starve HEALTHY_AFTER_THROWS in another conversation
      const delivered1 = await dispatcher.pollOnce();
      assert.equal(delivered1, 1);
      assert.deepEqual(sentTexts, ['HEALTHY_AFTER_THROWS']);
      assert.equal(throwAttempts, 1);

      // Immediate Poll 2 (within backoff window): THROW_RETRYABLE must be backed off (no 500ms spin loop!)
      now += 200;
      assert.equal(await dispatcher.pollOnce(), 0);
      assert.equal(throwAttempts, 1, 'Throwing row must respect exponential backoff');

      // Advance past maxBackoffMs -> Poll 3: permanent poison pills reach maxPermanentAttempts=2 and get dead-lettered & drained
      now += 6_000;
      await dispatcher.pollOnce();
      assert.equal(throwAttempts, 2);

      const deadLetterLogs = logs.filter((e) => e.event === 'gateway.outbound.dead_lettered');
      assert.equal(deadLetterLogs.length, 2, 'Both THROW_TRANSFORM and PERMANENT_POISON must be dead-lettered at attempt 2');
      assert.equal(dispatcher.getHealth().deadLetterCount, 2);

      const drainedPoison = kernelDb.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE seq IN (?, ?) AND drained_at IS NOT NULL`)
        .get(rTransform.inboxSeq, rPoison.inboxSeq) as { cnt: number };
      assert.equal(Number(drainedPoison.cnt), 2);

      // Externally drain the remaining throwing row -> next pollOnce prunes retryStates back to 0
      await bridge.drainInbox([rThrow.inboxSeq]);
      await dispatcher.pollOnce();
      assert.equal(dispatcher.getHealth().retryStateCount, 0);
    } finally {
      await bridge.close();
      roStore.close();
      await kernel.close();
      kernelDb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function listAllFilesRecursively(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listAllFilesRecursively(full));
    else out.push(full);
  }
  return out;
}


async function setupGatewayStack(opts: {
  nodeCasMaxBytes?: number;
  env?: NodeJS.ProcessEnv;
} = {}) {
  return startGatewayStack({
    prefix: 'leaf-i3807-i3810-',
    gatewayOptions: {
      authPassphrase: 'test-admin-passphrase',
      requireAuth: true,
      ...(opts.nodeCasMaxBytes !== undefined ? { nodeCasMaxBytes: opts.nodeCasMaxBytes } : {}),
      ...(opts.env ? { env: opts.env } : {}),
    },
  });
}

async function pairNode(
  baseUrl: string,
  sessionToken: string,
  publicKeyPem: string,
): Promise<string> {
  const start = (await (
    await fetch(`${baseUrl}/api/nodes/pair/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify({ deviceLabel: 'I3807-Node' }),
    })
  ).json()) as { code: string };
  const exch = (await (
    await fetch(`${baseUrl}/api/nodes/pair/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: start.code, publicKeyPem, os: 'linux', arch: 'x64' }),
    })
  ).json()) as { nodeId: string };
  assert.ok(exch.nodeId);
  return exch.nodeId;
}

function sendStalledPut(
  port: number,
  reqPath: string,
  headers: Record<string, string>,
  contentLength: number,
): Promise<{ status: number; connection: string | undefined }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      req.destroy();
      reject(
        new Error(
          `Timed out waiting for pre-body rejection on ${reqPath} (server tried to hold slot or read body)`,
        ),
      );
    }, 2_000);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'PUT',
        path: reqPath,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(contentLength),
          ...headers,
        },
      },
      (res) => {
        clearTimeout(timer);
        res.resume();
        resolve({ status: res.statusCode ?? 0, connection: res.headers.connection });
        req.destroy();
      },
    );
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.flushHeaders();
  });
}

describe('PUT /api/node/cas/:sha256 verifies LeafSig Ed25519 + nonce BEFORE slot acquisition & disk writes', () => {
  it('rejects forged 64-byte LeafSig PUTs for an active nodeId with 401 before touching CAS slots or disk, without burning nonces', async () => {
    const stack = await setupGatewayStack({
      nodeCasMaxBytes: 1024 * 1024,
      env: {
        ...process.env,
        // Strictly 1 slot & 0 queue: even a single unauthenticated slot acquisition would starve valid uploads (503).
        LEAF_NODE_CAS_MAX_CONCURRENCY: '1',
        LEAF_NODE_CAS_MAX_QUEUE: '0',
      },
    });
    try {
      const sessionToken = await loginOwner(stack.baseUrl);
      const legitimateKp = generateNodeEd25519Keypair();
      const attackerKp = generateNodeEd25519Keypair();
      const nodeId = await pairNode(stack.baseUrl, sessionToken, legitimateKp.publicKeyPem);
      const port = stack.gateway.address().port;

      const payload = Buffer.from('authentic-cas-blob-payload-i3807');
      const sha = computeSha256(payload);
      const casPath = `/api/node/cas/${sha}`;

      // 1) Burst of 12 concurrent forged LeafSig PUTs using the active nodeId + attacker's Ed25519 key
      //    and stalled within-limit Content-Length (512 KiB). Must ALL return 401 immediately with
      //    Connection: close, zero files/dirs created in tracesDir, and zero slot exhaustion.
      const reusedNonce = crypto.randomBytes(16).toString('hex');
      const forgedPromises = Array.from({ length: 12 }, (_, idx) => {
        const forgedAuth = signLeafSigRequest({
          method: 'PUT',
          path: casPath,
          nodeId,
          privateKeyPem: attackerKp.privateKeyPem,
          bodySha256Hex: sha,
          nonce: idx === 0 ? reusedNonce : undefined,
        }).authorization;
        return sendStalledPut(port, casPath, { Authorization: forgedAuth }, 512 * 1024);
      });
      const forgedResults = await Promise.all(forgedPromises);
      for (const r of forgedResults) {
        assert.equal(r.status, 401);
        assert.equal(r.connection?.toLowerCase(), 'close');
      }
      assert.deepEqual(
        listAllFilesRecursively(stack.tracesDir),
        [],
        'forged LeafSig PUTs must write zero temp/blob files to tracesDir',
      );
      assert.deepEqual(
        fs.readdirSync(stack.tracesDir),
        [],
        'forged LeafSig PUTs must not even create shard directories in tracesDir',
      );

      // 2) Forged LeafSig with actual streamed body bytes also returns 401 and writes zero files
      const rawForgedSig = crypto.randomBytes(64).toString('base64url');
      const rawForgedAuth = `LeafSig nodeId=${nodeId},ts=${Date.now()},nonce=${crypto.randomBytes(16).toString('hex')},sig=${rawForgedSig}`;
      const streamedForged = await fetch(`${stack.baseUrl}${casPath}`, {
        method: 'PUT',
        headers: { Authorization: rawForgedAuth, 'Content-Type': 'application/octet-stream' },
        body: Buffer.alloc(64 * 1024, 0x42),
      });
      assert.equal(streamedForged.status, 401);
      assert.deepEqual(fs.readdirSync(stack.tracesDir), []);

      // 3) LeafSig validly signed by the paired node for a DIFFERENT bodySha256Hex != :sha256
      //    must ALSO be rejected with 401 BEFORE acquiring a slot or reading the body.
      const otherBody = Buffer.from('other-body-digest');
      const mismatchedBodySig = signLeafSigRequest({
        method: 'PUT',
        path: casPath,
        nodeId,
        privateKeyPem: legitimateKp.privateKeyPem,
        body: otherBody,
      }).authorization;
      const mismatchedRes = await sendStalledPut(
        port,
        casPath,
        { Authorization: mismatchedBodySig },
        otherBody.byteLength,
      );
      assert.equal(mismatchedRes.status, 401);
      assert.equal(mismatchedRes.connection?.toLowerCase(), 'close');
      assert.deepEqual(fs.readdirSync(stack.tracesDir), []);

      // 4) Legitimate signed PUT reusing `reusedNonce` (from the forged attempt) succeeds with 200:
      //    proves forged attempt neither held a CAS slot nor polluted the nonce cache.
      const validSigned = signLeafSigRequest({
        method: 'PUT',
        path: casPath,
        nodeId,
        privateKeyPem: legitimateKp.privateKeyPem,
        bodySha256Hex: sha,
        nonce: reusedNonce,
      });
      const validPut = await fetch(`${stack.baseUrl}${casPath}`, {
        method: 'PUT',
        headers: { Authorization: validSigned.authorization, 'Content-Type': 'application/octet-stream' },
        body: payload,
      });
      assert.equal(validPut.status, 200);

      // 5) Replaying the exact same valid LeafSig header with a stalled body is rejected with 401
      //    BEFORE slot acquisition or temp-file creation.
      const replayRes = await sendStalledPut(
        port,
        casPath,
        { Authorization: validSigned.authorization },
        payload.byteLength,
      );
      assert.equal(replayRes.status, 401);
      assert.equal(replayRes.connection?.toLowerCase(), 'close');
      const storedFiles = listAllFilesRecursively(stack.tracesDir).sort();
      assert.deepEqual(storedFiles, [
        path.join(stack.tracesDir, '.node-uploads.jsonl'),
        path.join(stack.tracesDir, sha.slice(0, 2), sha),
      ].sort());

      // 6) Validly signed PUT for a new :sha256 whose body bytes are corrupted -> 422 DIGEST_MISMATCH
      //    and temporary file is cleaned up cleanly.
      const target2 = Buffer.from('expected-second-payload');
      const sha2 = computeSha256(target2);
      const casPath2 = `/api/node/cas/${sha2}`;
      const validSig2 = signLeafSigRequest({
        method: 'PUT',
        path: casPath2,
        nodeId,
        privateKeyPem: legitimateKp.privateKeyPem,
        bodySha256Hex: sha2,
      }).authorization;
      const corruptedPut = await fetch(`${stack.baseUrl}${casPath2}`, {
        method: 'PUT',
        headers: { Authorization: validSig2, 'Content-Type': 'application/octet-stream' },
        body: Buffer.from('corrupted-bytes-in-transit'),
      });
      assert.equal(corruptedPut.status, 422);
      assert.deepEqual(listAllFilesRecursively(stack.tracesDir).sort(), storedFiles,
        'corrupted upload must not commit or leave .tmp files');
    } finally {
      await stack.cleanup();
    }
  });
});

describe('GET /api/artifacts aligns with canonical deliverables, owner_exposed_at, and issue_close_events', () => {
  it('surfaces canonical issue_close_events.summary embeds (even when meta.result is deleted) and honors F16 precedence over stale meta.result', async () => {
    const stack = await setupGatewayStack();
    const now = Date.now();
    try {
      stack.db.inTransaction(() => {
        seedActors(stack.db, now);
      });
      const token = await loginOwner(stack.baseUrl);
      const ownerHeaders = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      };

      // 1) Create an Owner-exposed issue with NO body embeds
      const createRes = await fetch(`${stack.baseUrl}/api/issues`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          id: 'I8101',
          num: 8101,
          title: 'Canonical Close Summary Issue',
          project_id: 'proj1',
          body: 'Initial task description without embeds.',
        }),
      });
      assert.equal(createRes.status, 201);

      // 2) Close via canonical `summary` (issues-verbs.ts explicitly deletes `meta.result`!)
      const closeRes = await fetch(`${stack.baseUrl}/api/issues/I8101/close`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          summary: 'Shipped deliverable: ![[deliverables/I8101/final-deck.html|Final Deck]]',
        }),
      });
      assert.equal(closeRes.status, 200);

      // Confirm meta.result was indeed removed by canonical close path
      const rawIssue = stack.db.raw
        .prepare(`SELECT meta FROM issues WHERE id = 'I8101'`)
        .get() as { meta: string };
      assert.equal(JSON.parse(rawIssue.meta).result, undefined);

      // GET /api/artifacts MUST return the canonical close summary embed
      const artRes = await fetch(`${stack.baseUrl}/api/artifacts`, { headers: ownerHeaders });
      assert.equal(artRes.status, 200);
      const artJson = (await artRes.json()) as {
        ok: boolean;
        items: Array<{ path: string; label: string; kind: string; issueId: string; issueStatus: string }>;
      };
      const found = artJson.items.find((it) => it.path === 'deliverables/I8101/final-deck.html');
      assert.ok(found, 'canonical issue_close_events.summary embed must appear in GET /api/artifacts');
      assert.equal(found.label, 'Final Deck');
      assert.equal(found.kind, 'html');
      assert.equal(found.issueId, 'I8101');
      assert.equal(found.issueStatus, 'done');

      // 3) F16 precedence: if legacy meta.result still holds a stale embed, a canonical
      //    issue_close_events row with empty summary MUST supersede and suppress stale meta.result.
      stack.db.inTransaction(() => {
        stack.db.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, owner_exposed_at, meta)
             VALUES ('I102', 102, 'Superseded Legacy Result', 'Plain body', 'done', 1, 'agent1', ?, ?, ?, ?)`,
          )
          .run(now, now + 10, now, JSON.stringify({ result: 'Stale: ![[/tmp/stale-meta-result.md]]' }));
        stack.db.raw
          .prepare(
            `INSERT INTO issue_close_events (issue_id, status, summary, closed_by, inbox_seq, created_at)
             VALUES ('I102', 'done', '', 'agent1', NULL, ?)`,
          )
          .run(now + 20);
      });

      const ro = new GatewayRoStore({ dbPath: stack.dbPath, tracesDir: stack.tracesDir });
      try {
        const items = ro.listHumanEmbeddedArtifacts();
        assert.equal(
          items.some((it) => it.path === '/tmp/stale-meta-result.md'),
          false,
          'canonical issue_close_events row must supersede stale legacy meta.result',
        );
      } finally {
        ro.close();
      }
    } finally {
      await stack.cleanup();
    }
  });

  it('aligns issue exposure with owner_exposed_at + kind=message, excludes signal=quiet AI->user rows, and honors canonical deliverables active/retired state', () => {
    const dir = makeTmpDir('leaf-i3810-parity-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    try {
      kdb.inTransaction(() => {
        seedActors(kdb, now);
        const insIssue = kdb.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, parent_id, created_at, updated_at, owner_exposed_at, meta)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, NULL, ?, ?, ?, '{}')`,
        );
        const insInbox = kdb.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES (?, ?, ?, ?, ?, 'normal', ?, ?, ?)`,
        );
        const insDeliv = kdb.raw.prepare(
          `INSERT INTO deliverables
             (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
           VALUES ('issue', ?, ?, ?, ?, ?, ?, ?, 'agent1', ?, 0, ?, ?, ?)`,
        );

        // 1) Issue exposed ONLY via explicit `owner_exposed_at` (assignee/created_by are internal agent1, zero inbox rows)
        insIssue.run(
          'I901',
          901,
          'Owner Exposed Column Only',
          'Report: ![[/tmp/i901-exposed-col.html|Exposed Col Report]]',
          'doing',
          'agent1',
          'agent1',
          now,
          now + 100,
          now + 50,
        );

        // 2) Issue exposed via `kind = 'message'` targeting `'user'` (matches shouldExposeIssueForInboxMessage)
        insIssue.run(
          'I902',
          902,
          'Exposed Via Kind Message',
          'Spec: ![[/tmp/i902-msg-exposed.md|Msg Exposed Spec]]',
          'doing',
          'agent1',
          'agent1',
          now,
          now + 200,
          null,
        );
        insInbox.run(
          'user',
          'agent1',
          'message',
          'I902',
          JSON.stringify({ text: 'Heads up, I902 spec is ready for your review.' }),
          now + 210,
          now + 210,
          now + 210,
        );

        // 3) Internal issue with ONLY a `signal = 'quiet'` AI->user `issue_say` (MUST NOT expose issue or reply!)
        insIssue.run(
          'I903',
          903,
          'Quiet Internal Issue',
          'Secret draft: ![[/tmp/i903-quiet-body.md]]',
          'doing',
          'agent1',
          'agent1',
          now,
          now + 300,
          null,
        );
        const quietSeq = Number(
          insInbox.run(
            'user',
            'agent1',
            'issue_say',
            'I903',
            JSON.stringify({
              text: 'Quiet internal update: ![[/tmp/i903-quiet-reply.html]]',
              signal: 'quiet',
            }),
            now + 310,
            now + 310,
            now + 310,
          ).lastInsertRowid,
        );
        // Even if deliverables table was prematurely latched with human_exposed_at, quiet gating MUST hold!
        insDeliv.run(
          'I903',
          0,
          '/tmp/i903-quiet-body.md',
          'i903-quiet-body.md',
          'md',
          'embed',
          'body:I903',
          now + 300,
          'Quiet Internal Issue',
          now + 310,
          0,
        );
        insDeliv.run(
          'I903',
          10001,
          '/tmp/i903-quiet-reply.html',
          'i903-quiet-reply.html',
          'html',
          'embed',
          `inbox:${quietSeq}`,
          now + 310,
          'Quiet Internal Issue',
          now + 310,
          0,
        );

        // 4) Already-exposed issue receiving a `signal = 'quiet'` AI->user `issue_say` embed (reply MUST NOT leak)
        insInbox.run(
          'user',
          'agent1',
          'issue_say',
          'I901',
          JSON.stringify({
            text: 'Quiet addendum: ![[/tmp/i901-quiet-addendum.md]]',
            signal: 'quiet',
          }),
          now + 320,
          now + 320,
          now + 320,
        );

        // 5) Canonical `deliverables` active row (human_exposed_at IS NOT NULL, removed_from_source = 0, file_role = 'embed')
        //    vs plain link (`file_role = 'link'`) vs retired (`removed_from_source = 1`) vs body-retired+comment-active
        insIssue.run(
          'I904',
          904,
          'Deliverables Canonical Projection',
          'Stale body text: ![[/tmp/i904-retired.md]] and ![[/tmp/i904-comment-survives.html]]',
          'doing',
          'agent1',
          'agent1',
          now,
          now + 400,
          now + 400,
        );
        // Active embed indexed in deliverables (e.g. retroactive exposure)
        insDeliv.run(
          'I904',
          0,
          '/tmp/i904-canonical-active.html',
          'i904-canonical-active.html',
          'html',
          'embed',
          'body:I904',
          now + 410,
          'Deliverables Canonical Projection',
          now + 410,
          0,
        );
        // Active plain link -> MUST be excluded (non-embed)
        insDeliv.run(
          'I904',
          1,
          '/tmp/i904-plain-link.md',
          'i904-plain-link.md',
          'md',
          'link',
          'body:I904',
          now + 410,
          'Deliverables Canonical Projection',
          now + 410,
          0,
        );
        // Soft-retired body embed (removed_from_source = 1, no active comment) -> MUST be excluded
        insDeliv.run(
          'I904',
          2,
          '/tmp/i904-retired.md',
          'i904-retired.md',
          'md',
          'embed',
          'body:I904',
          now + 400,
          'Deliverables Canonical Projection',
          now + 400,
          1,
        );
        // Soft-retired body embed + active Owner-visible comment row -> MUST survive via active comment!
        const surviveSeq = Number(
          insInbox.run(
            'user',
            'agent1',
            'issue_say',
            'I904',
            JSON.stringify({ text: 'Kept in reply: ![[/tmp/i904-comment-survives.html|Survived Reply]]' }),
            now + 420,
            now + 420,
            now + 420,
          ).lastInsertRowid,
        );
        insDeliv.run(
          'I904',
          3,
          '/tmp/i904-comment-survives.html',
          'i904-comment-survives.html',
          'html',
          'embed',
          'body:I904',
          now + 400,
          'Deliverables Canonical Projection',
          now + 400,
          1,
        );
        insDeliv.run(
          'I904',
          10002,
          '/tmp/i904-comment-survives.html',
          'i904-comment-survives.html',
          'html',
          'embed',
          `inbox:${surviveSeq}`,
          now + 420,
          'Deliverables Canonical Projection',
          now + 420,
          0,
        );

        // 6) Future-scheduled inbox comment must NOT leak via deliverables merge onto a body plain link
        const futureSeq = Number(
          insInbox.run(
            'user',
            'agent1',
            'issue_say',
            'I904',
            JSON.stringify({ text: 'Scheduled: ![[/tmp/i904-future-promoted.html]]' }),
            now + 60_000,
            null,
            now + 430,
          ).lastInsertRowid,
        );
        insDeliv.run(
          'I904',
          4,
          '/tmp/i904-future-promoted.html',
          'i904-future-promoted.html',
          'html',
          'link',
          'body:I904',
          now + 400,
          'Deliverables Canonical Projection',
          now + 400,
          0,
        );
        insDeliv.run(
          'I904',
          10003,
          '/tmp/i904-future-promoted.html',
          'i904-future-promoted.html',
          'html',
          'embed',
          `inbox:${futureSeq}`,
          now + 430,
          'Deliverables Canonical Projection',
          now + 430,
          0,
        );
      });

      const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir, excludeClosedFromUnread: true });
      try {
        const beforeFuture = queryHumanEmbeddedArtifacts(ctx, { nowMs: now + 1_000 });
        const paths = beforeFuture.map((it) => it.path);

        assert.deepEqual(paths, [
          '/tmp/i904-comment-survives.html',
          '/tmp/i904-canonical-active.html',
          '/tmp/i902-msg-exposed.md',
          '/tmp/i901-exposed-col.html',
        ]);

        const byPath = new Map(beforeFuture.map((it) => [it.path, it]));
        assert.equal(byPath.get('/tmp/i901-exposed-col.html')?.label, 'Exposed Col Report');
        assert.equal(byPath.get('/tmp/i902-msg-exposed.md')?.label, 'Msg Exposed Spec');
        assert.equal(byPath.get('/tmp/i904-comment-survives.html')?.label, 'Survived Reply');
        assert.equal(byPath.get('/tmp/i904-canonical-active.html')?.kind, 'html');

        // Excluded assertions
        assert.equal(byPath.has('/tmp/i903-quiet-body.md'), false, 'quiet issue_say must not expose issue body');
        assert.equal(byPath.has('/tmp/i903-quiet-reply.html'), false, 'quiet issue_say reply must not leak');
        assert.equal(byPath.has('/tmp/i901-quiet-addendum.md'), false, 'quiet reply on exposed issue must not leak');
        assert.equal(byPath.has('/tmp/i904-plain-link.md'), false, 'file_role=link must be excluded');
        assert.equal(byPath.has('/tmp/i904-retired.md'), false, 'removed_from_source=1 body deliverable must be excluded');
        assert.equal(byPath.has('/tmp/i904-future-promoted.html'), false, 'future inbox row must not promote body link before deliver_at');

        // Once scheduled deliver_at passes, future-promoted.html becomes visible!
        const afterFuture = queryHumanEmbeddedArtifacts(ctx, { nowMs: now + 60_000 });
        assert.ok(
          afterFuture.some((it) => it.path === '/tmp/i904-future-promoted.html'),
          'scheduled deliverable must appear once deliver_at <= nowMs',
        );
      } finally {
        ctx.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('single-pass 1.0x CAS GET & POST /api/node/cas/missing batch dedup', () => {
  it('reads >256 KiB raw and zstd CAS blobs from disk exactly 1.0x on GET and rejects zstd bombs pre-header with 413', async () => {
    const stack = await setupGatewayStack({
      nodeCasMaxBytes: 1024 * 1024,
      env: { ...process.env },
    });
    try {
      const sessionToken = await loginOwner(stack.baseUrl);
      const kp = generateNodeEd25519Keypair();
      const nodeId = await pairNode(stack.baseUrl, sessionToken, kp.publicKeyPem);

      // 1) Raw 512 KiB blob
      const rawPayload = Buffer.alloc(512 * 1024);
      for (let i = 0; i < rawPayload.length; i += 1) rawPayload[i] = (i * 17 + 3) & 0xff;
      const rawSha = computeSha256(rawPayload);
      const rawPutSig = signLeafSigRequest({
        method: 'PUT',
        path: `/api/node/cas/${rawSha}`,
        nodeId,
        privateKeyPem: kp.privateKeyPem,
        bodySha256Hex: rawSha,
      });
      const rawPutRes = await fetch(`${stack.baseUrl}/api/node/cas/${rawSha}`, {
        method: 'PUT',
        headers: { Authorization: rawPutSig.authorization, 'Content-Type': 'application/octet-stream' },
        body: rawPayload,
      });
      assert.equal(rawPutRes.status, 200);

      // 2) Zstd 512 KiB blob stored as .zst (authorized via active turn blobRefs)
      const zstRaw = Buffer.alloc(512 * 1024, 0x61);
      for (let i = 0; i < 4096; i += 1) zstRaw[i] = (i * 13) & 0xff;
      const zstSha = computeSha256(zstRaw);
      const zstCompressed = zstdCompressSync(zstRaw);
      const zstDir = path.join(stack.tracesDir, zstSha.slice(0, 2));
      fs.mkdirSync(zstDir, { recursive: true });
      const zstPath = path.join(zstDir, `${zstSha}.zst`);
      fs.writeFileSync(zstPath, zstCompressed, { mode: 0o600 });

      // 3) Zstd bomb (2 MiB uncompressed > 1 MiB nodeCasMaxBytes)
      const bombRaw = Buffer.alloc(2 * 1024 * 1024, 0x00);
      const bombSha = computeSha256(bombRaw);
      const bombDir = path.join(stack.tracesDir, bombSha.slice(0, 2));
      fs.mkdirSync(bombDir, { recursive: true });
      fs.writeFileSync(path.join(bombDir, `${bombSha}.zst`), zstdCompressSync(bombRaw), { mode: 0o600 });

      stack.gateway.nodeBridge.wssServer.leaseMachine.assignTurn('i4867-get-turn', nodeId, Date.now(), 1, {
        blobRefs: [zstSha, bombSha],
      });

      const origOpen = fsp.open;
      let openCount = 0;
      let totalBytesRead = 0;
      const targetPrefix = stack.tracesDir + path.sep;
      (fsp as unknown as { open: typeof fsp.open }).open = (async (...args: Parameters<typeof fsp.open>) => {
        const fh = await origOpen(...args);
        if (String(args[0]).startsWith(targetPrefix)) {
          openCount += 1;
          const origRead = fh.read.bind(fh);
          fh.read = (async (...readArgs: Parameters<typeof fh.read>) => {
            const res = await origRead(...readArgs);
            totalBytesRead += res.bytesRead;
            return res;
          }) as typeof fh.read;
        }
        return fh;
      }) as typeof fsp.open;

      try {
        // Raw GET: exact 1.0x disk read & 1 open
        openCount = 0;
        totalBytesRead = 0;
        const rawGetSig = signLeafSigRequest({
          method: 'GET',
          path: `/api/node/cas/${rawSha}`,
          nodeId,
          privateKeyPem: kp.privateKeyPem,
        });
        const rawGetRes = await fetch(`${stack.baseUrl}/api/node/cas/${rawSha}`, {
          headers: { Authorization: rawGetSig.authorization },
        });
        assert.equal(rawGetRes.status, 200);
        assert.equal(Number(rawGetRes.headers.get('content-length')), rawPayload.byteLength);
        assert.deepEqual(Buffer.from(await rawGetRes.arrayBuffer()), rawPayload);
        assert.equal(openCount, 1, 'raw >256 KiB GET must open the CAS blob exactly once');
        assert.equal(totalBytesRead, rawPayload.byteLength, 'raw >256 KiB GET must read exact 1.0x bytes from disk');

        // Zstd GET: exact 1.0x compressed disk read & 1 open
        openCount = 0;
        totalBytesRead = 0;
        const zstGetSig = signLeafSigRequest({
          method: 'GET',
          path: `/api/node/cas/${zstSha}`,
          nodeId,
          privateKeyPem: kp.privateKeyPem,
        });
        const zstGetRes = await fetch(`${stack.baseUrl}/api/node/cas/${zstSha}`, {
          headers: { Authorization: zstGetSig.authorization },
        });
        assert.equal(zstGetRes.status, 200);
        assert.equal(Number(zstGetRes.headers.get('content-length')), zstRaw.byteLength);
        assert.deepEqual(Buffer.from(await zstGetRes.arrayBuffer()), zstRaw);
        assert.equal(openCount, 1, 'zstd >256 KiB GET must open the .zst blob exactly once');
        assert.equal(totalBytesRead, zstCompressed.byteLength, 'zstd >256 KiB GET must read exact 1.0x compressed bytes from disk');

        // Zstd bomb GET: rejected pre-header with 413 DECOMPRESS_LIMIT_EXCEEDED
        const bombGetSig = signLeafSigRequest({
          method: 'GET',
          path: `/api/node/cas/${bombSha}`,
          nodeId,
          privateKeyPem: kp.privateKeyPem,
        });
        const bombGetRes = await fetch(`${stack.baseUrl}/api/node/cas/${bombSha}`, {
          headers: { Authorization: bombGetSig.authorization },
        });
        assert.equal(bombGetRes.status, 413);
        const bombBody = (await bombGetRes.json()) as { code: string };
        assert.equal(bombBody.code, 'DECOMPRESS_LIMIT_EXCEEDED');
      } finally {
        (fsp as unknown as { open: typeof fsp.open }).open = origOpen;
      }
    } finally {
      await stack.cleanup();
    }
  });

  it('POST /api/node/cas/missing authenticates LeafSig, isolates cross-node blobs, and deduplicates existing raw/zst blobs', async () => {
    const stack = await setupGatewayStack({
      nodeCasMaxBytes: 1024 * 1024,
      env: { ...process.env },
    });
    try {
      const sessionToken = await loginOwner(stack.baseUrl);
      const kpA = generateNodeEd25519Keypair();
      const kpB = generateNodeEd25519Keypair();
      const nodeA = await pairNode(stack.baseUrl, sessionToken, kpA.publicKeyPem);
      const nodeB = await pairNode(stack.baseUrl, sessionToken, kpB.publicKeyPem);

      const blobA = Buffer.from('node-a-owned-blob');
      const shaA = computeSha256(blobA);
      const blobB = Buffer.from('node-b-private-blob');
      const shaB = computeSha256(blobB);
      const blobZstRaw = Buffer.from('node-a-assigned-zst-blob'.repeat(20));
      const shaZst = computeSha256(blobZstRaw);
      const shaAbsent = computeSha256(Buffer.from('never-uploaded-blob'));

      // Node A uploads blobA; Node B uploads blobB
      for (const [nId, kp, sha, body] of [
        [nodeA, kpA, shaA, blobA],
        [nodeB, kpB, shaB, blobB],
      ] as const) {
        const sig = signLeafSigRequest({
          method: 'PUT',
          path: `/api/node/cas/${sha}`,
          nodeId: nId,
          privateKeyPem: kp.privateKeyPem,
          bodySha256Hex: sha,
        });
        const putRes = await fetch(`${stack.baseUrl}/api/node/cas/${sha}`, {
          method: 'PUT',
          headers: { Authorization: sig.authorization, 'Content-Type': 'application/octet-stream' },
          body,
        });
        assert.equal(putRes.status, 200);
      }

      // Write shaZst as .zst and authorize it for nodeA via an active turn
      const zstDir = path.join(stack.tracesDir, shaZst.slice(0, 2));
      fs.mkdirSync(zstDir, { recursive: true });
      fs.writeFileSync(path.join(zstDir, `${shaZst}.zst`), zstdCompressSync(blobZstRaw), { mode: 0o600 });
      stack.gateway.nodeBridge.wssServer.leaseMachine.assignTurn('i4867-missing-turn', nodeA, Date.now(), 1, {
        blobRefs: [shaZst],
      });

      // Valid signed POST /api/node/cas/missing by nodeA
      const reqBody = Buffer.from(JSON.stringify({ digests: [shaA, shaZst, shaB, shaAbsent, shaA] }), 'utf8');
      const validSig = signLeafSigRequest({
        method: 'POST',
        path: '/api/node/cas/missing',
        nodeId: nodeA,
        privateKeyPem: kpA.privateKeyPem,
        body: reqBody,
      });
      const res = await fetch(`${stack.baseUrl}/api/node/cas/missing`, {
        method: 'POST',
        headers: { Authorization: validSig.authorization, 'Content-Type': 'application/json' },
        body: reqBody,
      });
      assert.equal(res.status, 200);
      const json = (await res.json()) as { ok: boolean; missing: string[] };
      assert.equal(json.ok, true);
      // nodeA sees shaA and shaZst as present; shaB (owned only by nodeB) and shaAbsent must be reported missing
      assert.deepEqual(json.missing, [shaB, shaAbsent]);

      // Tampered body with valid signature for different body must return 401
      const tamperedRes = await fetch(`${stack.baseUrl}/api/node/cas/missing`, {
        method: 'POST',
        headers: {
          Authorization: signLeafSigRequest({
            method: 'POST',
            path: '/api/node/cas/missing',
            nodeId: nodeA,
            privateKeyPem: kpA.privateKeyPem,
            body: Buffer.from(JSON.stringify({ digests: [shaA] }), 'utf8'),
          }).authorization,
          'Content-Type': 'application/json',
        },
        body: Buffer.from(JSON.stringify({ digests: [shaB] }), 'utf8'),
      });
      assert.equal(tamperedRes.status, 401);

      // Invalid digest entry returns 400
      const invalidBody = Buffer.from(JSON.stringify({ digests: ['not-a-sha256'] }), 'utf8');
      const invalidRes = await fetch(`${stack.baseUrl}/api/node/cas/missing`, {
        method: 'POST',
        headers: {
          Authorization: signLeafSigRequest({
            method: 'POST',
            path: '/api/node/cas/missing',
            nodeId: nodeA,
            privateKeyPem: kpA.privateKeyPem,
            body: invalidBody,
          }).authorization,
          'Content-Type': 'application/json',
        },
        body: invalidBody,
      });
      assert.equal(invalidRes.status, 400);
    } finally {
      await stack.cleanup();
    }
  });

  it('streamCasBlobGetAsync coalesces full chunks with zero 1-byte holdback splits while preserving SHA-256 tail verification', async () => {
    const dir = makeTmpDir('leaf-cas-coalesce-');
    try {
      const rawPayload = Buffer.alloc(256 * 1024 + 137);
      for (let i = 0; i < rawPayload.length; i += 1) rawPayload[i] = (i * 31 + 7) & 0xff;
      const rawSha = computeSha256(rawPayload);
      const rawShard = path.join(dir, rawSha.slice(0, 2));
      fs.mkdirSync(rawShard, { recursive: true });
      fs.writeFileSync(path.join(rawShard, rawSha), rawPayload, { mode: 0o600 });

      const zstPayload = Buffer.alloc(256 * 1024 + 211);
      for (let i = 0; i < zstPayload.length; i += 1) zstPayload[i] = (i * 19 + 5) & 0xff;
      const zstSha = computeSha256(zstPayload);
      const zstShard = path.join(dir, zstSha.slice(0, 2));
      fs.mkdirSync(zstShard, { recursive: true });
      fs.writeFileSync(path.join(zstShard, `${zstSha}.zst`), zstdCompressSync(zstPayload), { mode: 0o600 });

      for (const [label, sha, expectedPayload] of [
        ['raw', rawSha, rawPayload],
        ['zstd', zstSha, zstPayload],
      ] as const) {
        const writeSizes: number[] = [];
        const chunks: Buffer[] = [];
        const mockRes = Object.assign(new Writable({
          write(chunk, _enc, cb) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            writeSizes.push(buf.byteLength);
            chunks.push(buf);
            cb();
          },
        }), {
          statusCode: 200,
          headersSent: false,
          setHeader() { return mockRes; },
          getHeader() { return undefined; },
          writeHead(code: number) {
            mockRes.statusCode = code;
            mockRes.headersSent = true;
            return mockRes;
          },
        }) as unknown as http.ServerResponse;

        const outcome = await streamCasBlobGetAsync(dir, sha, 1024 * 1024, mockRes);
        assert.equal(outcome, 'sent', `${label} stream must succeed`);
        assert.deepEqual(Buffer.concat(chunks), expectedPayload, `${label} streamed bytes must match payload exactly`);
        assert.equal(
          writeSizes.filter((sz) => sz === 1).length,
          0,
          `${label} stream must emit zero 1-byte holdback splits (sizes=${writeSizes.join(',')})`,
        );
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('times out stalled CAS PUT and /api/node/cas/missing bodies after LEAF_NODE_CAS_BODY_IDLE_TIMEOUT_MS, releasing slots, quota, and temp files', async () => {
    const dir = makeTmpDir('leaf-cas-idle-timeout-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      disableTimers: true,
    });
    await kernel.start();

    const gateway = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      socketPath: sockPath,
      tracesDir,
      settingsPath: path.join(dir, 'settings.json'),
      consoleDistDir: null,
      authPassphrase: 'test-passphrase',
      requireAuth: true,
      autoDiscoverPlugins: false,
      nodeTokens: { 'n-idle': 'cas-idle-token' },
      nodeCasMaxBytes: 1024 * 1024,
      env: {
        ...process.env,
        LEAF_NODE_CAS_MAX_CONCURRENCY: '2',
        LEAF_NODE_CAS_MAX_QUEUE: '0',
        LEAF_NODE_CAS_BODY_IDLE_TIMEOUT_MS: '150',
      },
    });

    const openStalledRequest = (
      baseUrl: string,
      method: 'PUT' | 'POST',
      reqPath: string,
      headers: Record<string, string>,
      initialChunk: Buffer | string,
    ): { req: http.ClientRequest; response: Promise<{ status: number; body: string }> } => {
      const parsed = new URL(reqPath, baseUrl);
      let req!: http.ClientRequest;
      const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
        req = http.request(
          {
            hostname: parsed.hostname,
            port: Number(parsed.port),
            path: parsed.pathname + parsed.search,
            method,
            headers: {
              'Transfer-Encoding': 'chunked',
              ...headers,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
          },
        );
        req.on('error', reject);
        req.write(initialChunk);
      });
      return { req, response };
    };

    try {
      const baseUrl = gateway.address().url;
      const authHeaders = { Authorization: 'Bearer cas-idle-token' };

      const blob1 = Buffer.from('stalled-cas-payload-one');
      const blob2 = Buffer.from('stalled-cas-payload-two');
      const blob3 = Buffer.from('valid-cas-payload-after-timeout');
      const sha1 = computeSha256(blob1);
      const sha2 = computeSha256(blob2);
      const sha3 = computeSha256(blob3);

      // Hold both CAS concurrency slots with partial stalled PUT streams.
      const stalled1 = openStalledRequest(
        baseUrl,
        'PUT',
        `/api/node/cas/${sha1}`,
        { ...authHeaders, 'Content-Type': 'application/octet-stream' },
        blob1.subarray(0, 6),
      );
      const stalled2 = openStalledRequest(
        baseUrl,
        'PUT',
        `/api/node/cas/${sha2}`,
        { ...authHeaders, 'Content-Type': 'application/octet-stream' },
        blob2.subarray(0, 6),
      );

      // Wait until both stalled PUTs are occupying the 2 slots so a 3rd PUT sees 503 CAS_OVERLOADED.
      let overloadedCode: string | undefined;
      await waitFor(async () => {
        const probe = await fetch(`${baseUrl}/api/node/cas/${sha3}`, {
          method: 'PUT',
          headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
          body: blob3,
        });
        if (probe.status === 503) {
          const json = (await probe.json()) as { code?: string };
          overloadedCode = json.code;
          return true;
        }
        return false;
      }, 2000, 15);
      assert.equal(overloadedCode, 'CAS_OVERLOADED');

      // Both stalled PUTs must time out with 408 REQUEST_TIMEOUT instead of holding slots forever.
      const [r1, r2] = await Promise.all([stalled1.response, stalled2.response]);
      assert.equal(r1.status, 408, r1.body);
      assert.equal((JSON.parse(r1.body) as { code?: string }).code, 'REQUEST_TIMEOUT');
      assert.equal(r2.status, 408, r2.body);
      assert.equal((JSON.parse(r2.body) as { code?: string }).code, 'REQUEST_TIMEOUT');
      stalled1.req.destroy();
      stalled2.req.destroy();

      // Verify temp files from timed-out uploads were cleaned up.
      for (const sha of [sha1, sha2]) {
        const shardDir = path.join(tracesDir, sha.slice(0, 2));
        if (fs.existsSync(shardDir)) {
          const leftovers = fs.readdirSync(shardDir).filter((name) => name.includes('.tmp.'));
          assert.deepEqual(leftovers, [], `expected zero leftover .tmp files in ${shardDir}`);
        }
      }

      // Immediately after timeout, a valid CAS PUT acquires a released slot and succeeds.
      const recoveredPut = await fetch(`${baseUrl}/api/node/cas/${sha3}`, {
        method: 'PUT',
        headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
        body: blob3,
      });
      assert.equal(recoveredPut.status, 200);
      const recoveredJson = (await recoveredPut.json()) as { ok: boolean; bytes: number };
      assert.equal(recoveredJson.ok, true);
      assert.equal(recoveredJson.bytes, blob3.byteLength);

      // Stalled POST /api/node/cas/missing body must also fail closed with 408 REQUEST_TIMEOUT.
      const stalledMissing = openStalledRequest(
        baseUrl,
        'POST',
        '/api/node/cas/missing',
        { ...authHeaders, 'Content-Type': 'application/json' },
        '{"digests":[',
      );
      const missingRes = await stalledMissing.response;
      assert.equal(missingRes.status, 408, missingRes.body);
      assert.equal((JSON.parse(missingRes.body) as { code?: string }).code, 'REQUEST_TIMEOUT');
      stalledMissing.req.destroy();
    } finally {
      await gateway.close();
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('eliminates active-nodeId 401 vs 413 oracle on /api/node/cas/missing and enforces per-IP auth failure rate limits on /api/node/cas/*', async () => {
    const dir = makeTmpDir('leaf-cas-oracle-rl-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      disableTimers: true,
    });
    await kernel.start();

    const kpReal = generateNodeEd25519Keypair();
    const kpForged = generateNodeEd25519Keypair();
    const activeNodeId = 'cas-active-node';
    const unknownNodeId = 'cas-unknown-node';
    db.raw.prepare(
      `INSERT INTO node_credentials (credential_id, node_id, public_key_pem, key_alg, status, created_at) VALUES (?, ?, ?, 'ed25519', 'active', ?)`,
    ).run('cred-active-1', activeNodeId, kpReal.publicKeyPem, Date.now());

    const gateway = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      socketPath: sockPath,
      tracesDir,
      settingsPath: path.join(dir, 'settings.json'),
      consoleDistDir: null,
      requireAuth: true,
      authPassphrase: 'test-passphrase',
      trustProxy: 'loopback',
      autoDiscoverPlugins: false,
      env: {
        ...process.env,
        LEAF_NODE_CAS_AUTH_FAIL_RATE_MAX: '3',
        LEAF_NODE_CAS_AUTH_FAIL_RATE_WINDOW_MS: '60000',
      },
    });

    try {
      const baseUrl = gateway.address().url;
      const oversizeBody = Buffer.alloc(300 * 1024, 0x61);

      // 1. Oversize forged LeafSig to /api/node/cas/missing produces identical 413 for both active and unknown nodeId (zero oracle)
      const forgedActiveSig = signLeafSigRequest({
        method: 'POST',
        path: '/api/node/cas/missing',
        nodeId: activeNodeId,
        privateKeyPem: kpForged.privateKeyPem,
        body: oversizeBody,
      }).authorization;
      const forgedUnknownSig = signLeafSigRequest({
        method: 'POST',
        path: '/api/node/cas/missing',
        nodeId: unknownNodeId,
        privateKeyPem: kpForged.privateKeyPem,
        body: oversizeBody,
      }).authorization;

      const resActiveOversize = await fetch(`${baseUrl}/api/node/cas/missing`, {
        method: 'POST',
        headers: {
          Authorization: forgedActiveSig,
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.10',
        },
        body: oversizeBody,
      });
      const resUnknownOversize = await fetch(`${baseUrl}/api/node/cas/missing`, {
        method: 'POST',
        headers: {
          Authorization: forgedUnknownSig,
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.11',
        },
        body: oversizeBody,
      });
      assert.equal(resActiveOversize.status, 413);
      assert.equal(resUnknownOversize.status, 413);

      // 2. Legitimate signed POST /api/node/cas/missing from paired node remains 100% compatible
      const validBody = Buffer.from(JSON.stringify({ digests: ['a'.repeat(64)] }), 'utf8');
      const validSig = signLeafSigRequest({
        method: 'POST',
        path: '/api/node/cas/missing',
        nodeId: activeNodeId,
        privateKeyPem: kpReal.privateKeyPem,
        body: validBody,
      }).authorization;
      const okMissing = await fetch(`${baseUrl}/api/node/cas/missing`, {
        method: 'POST',
        headers: {
          Authorization: validSig,
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.20',
        },
        body: validBody,
      });
      assert.equal(okMissing.status, 200);
      assert.deepEqual(((await okMissing.json()) as { missing: string[] }).missing, ['a'.repeat(64)]);

      // 3. Per-IP auth failure rate limit (max=3) blocks 4th request with 429 + Retry-After across both /api/node/cas/:sha and /api/node/cas/missing
      const attackerIp = '198.51.100.99';
      for (let i = 0; i < 3; i += 1) {
        const bad = await fetch(`${baseUrl}/api/node/cas/${'b'.repeat(64)}`, {
          method: 'HEAD',
          headers: { Authorization: 'Bearer wrong-token', 'X-Forwarded-For': attackerIp },
        });
        assert.equal(bad.status, 401);
      }
      const blockedCas = await fetch(`${baseUrl}/api/node/cas/${'b'.repeat(64)}`, {
        method: 'HEAD',
        headers: { Authorization: 'Bearer wrong-token', 'X-Forwarded-For': attackerIp },
      });
      assert.equal(blockedCas.status, 429);
      assert.ok(Number(blockedCas.headers.get('retry-after')) >= 1);

      const blockedMissing = await fetch(`${baseUrl}/api/node/cas/missing`, {
        method: 'POST',
        headers: { Authorization: validSig, 'Content-Type': 'application/json', 'X-Forwarded-For': attackerIp },
        body: validBody,
      });
      assert.equal(blockedMissing.status, 429);

      // Independent IP is unaffected
      const otherIpValid = await fetch(`${baseUrl}/api/node/cas/${'c'.repeat(64)}`, {
        method: 'HEAD',
        headers: {
          Authorization: signLeafSigRequest({
            method: 'HEAD',
            path: `/api/node/cas/${'c'.repeat(64)}`,
            nodeId: activeNodeId,
            privateKeyPem: kpReal.privateKeyPem,
          }).authorization,
          'X-Forwarded-For': '198.51.100.21',
        },
      });
      assert.equal(otherIpValid.status, 404);
    } finally {
      await gateway.close();
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
