import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { ExecdClient } from '../../execd/src/index.ts';
import {
  BoundaryClient,
  DEFAULT_MAX_BOUNDARY_FRAME_BYTES,
  ProtocolError,
} from '../src/boundary-client.ts';
import {
  HostTurnExecutor,
  PersistentWorkerLifecycleManager,
  type PersistentCliSessionHandle,
} from '../src/index.ts';
import {
  consumeOneShotCompactHint,
  hasEmittedCompactHint,
} from '../src/pi-core/compact.ts';
import { createTestKernel } from './helpers/kernel.ts';
import { withTmpDir } from './helpers/tmp.ts';

function emitCompactHint65(scopeKey: string): void {
  consumeOneShotCompactHint({
    scopeKey,
    compactBoundary: 'genesis',
    currentTokens: 70_000,
    compactAtTokens: 100_000,
  });
}

function makeSessionHandle(
  worktreeRoot: string,
  overrides: Partial<PersistentCliSessionHandle> = {},
): PersistentCliSessionHandle & { readonly closedCount: number } {
  let closed = false;
  let closedCount = 0;
  return {
    driverId: 'oar-claude',
    continuationKey: 'claude',
    runtimeId: 'rt-evict',
    worktreeRoot,
    model: 'claude-sonnet-4-6',
    effort: 'medium',
    sandboxMode: 'full_access',
    permissionMode: 'full_access',
    pid: 52240,
    externalSessionId: 'ext-evict',
    get closedCount() {
      return closedCount;
    },
    isExited: () => closed,
    abortTurn: async () => {},
    closeProcess: async () => {
      closed = true;
      closedCount += 1;
    },
    ...overrides,
  };
}

describe('exited worker session eviction and BoundaryClient IPC framing', () => {
  it('PersistentWorkerLifecycleManager.evictExitedWorker evicts warm CLI session & MutableWorkerEntry while strictly preserving git worktree', async () => {
    await withTmpDir('leaf-evict-lifecycle-', async (tmp) => {
      const worktreeDir = path.join(tmp, '.worktrees', 'del-sim-exited-1');
      await fsp.mkdir(worktreeDir, { recursive: true });
      const committedFile = path.join(worktreeDir, 'feature.ts');
      await fsp.writeFile(committedFile, 'export const readyForParentMerge = true;\n', 'utf8');

      const archivedCalls: string[] = [];
      const lifecycle = new PersistentWorkerLifecycleManager({
        archiveAndRemoveWorktree: async (req) => {
          archivedCalls.push(`${req.actorId}:${req.reason}`);
          await fsp.rm(req.worktreeRoot, { recursive: true, force: true });
        },
      });

      const actorId = 'del-sim-exited-1';
      const scopedHintKey = `${path.join(tmp, 'state.db')}::${actorId}`;
      emitCompactHint65(actorId);
      emitCompactHint65(scopedHintKey);

      lifecycle.beginTurn(actorId, {
        turnId: 'turn-1',
        worktreeRoot: worktreeDir,
        worktreeBranch: 'leaf/del-sim-exited-1/head',
        leaseEpoch: 1,
      });
      const handle = makeSessionHandle(worktreeDir);
      await lifecycle.onTurnEnd(actorId, { turnId: 'turn-1', leaseEpoch: 1, sessionHandle: handle });

      assert.ok(lifecycle.get(actorId), 'worker entry exists before exited eviction');
      assert.equal(handle.closedCount, 0);

      const evicted = await lifecycle.evictExitedWorker(actorId);
      assert.equal(evicted, true);
      assert.equal(handle.closedCount, 1, 'persistent CLI session handle must be closed immediately');
      assert.equal(lifecycle.get(actorId), null, 'MutableWorkerEntry must be reclaimed from memory immediately');
      assert.deepEqual(archivedCalls, [], 'archiveAndRemoveWorktree must NEVER run on exited worker');
      assert.equal(fs.existsSync(committedFile), true, 'git worktree file must remain intact for parent merge');
      assert.equal(hasEmittedCompactHint(actorId, 'genesis', 'hint_65'), false);
      assert.equal(hasEmittedCompactHint(scopedHintKey, 'genesis', 'hint_65'), false);
    });
  });

  it('HostTurnExecutor evicts CLI session & execd warm-pool slot on terminal exited turn and periodic sweep without deleting worktree until explicit closeWorker', async () => {
    const k = await createTestKernel('leaf-evict-host-');
    try {
      const wtBase = path.join(k.dir, '.worktrees');
      const exitedActorId = 'del-sim-exited-turn';
      const sweepActorId = 'del-sim-exited-sweep';
      const exitedWt = path.join(wtBase, exitedActorId);
      const sweepWt = path.join(wtBase, sweepActorId);
      await Promise.all([fsp.mkdir(exitedWt, { recursive: true }), fsp.mkdir(sweepWt, { recursive: true })]);
      await fsp.writeFile(path.join(exitedWt, 'patch.txt'), 'turn-output\n', 'utf8');
      await fsp.writeFile(path.join(sweepWt, 'sweep.txt'), 'sweep-output\n', 'utf8');

      await k.client.upsertActor({
        id: 'agent1',
        kind: 'root',
        name: 'Master',
        model: 'mock/leaf-agent',
        workDir: k.workDir,
      });
      await k.client.upsertActor({
        id: exitedActorId,
        kind: 'worker',
        name: exitedActorId,
        parentId: 'agent1',
        model: 'mock/leaf-agent',
        workDir: exitedWt,
        workspace: {
          kind: 'worktree',
          id: 'wt-exited-1',
          root: exitedWt,
          repo: k.workDir,
          branch: `leaf/${exitedActorId}/head`,
          writeScope: ['**'],
        },
      });
      await k.client.upsertActor({
        id: sweepActorId,
        kind: 'worker',
        name: sweepActorId,
        parentId: 'agent1',
        model: 'mock/leaf-agent',
        workDir: sweepWt,
        workspace: {
          kind: 'worktree',
          id: 'wt-exited-2',
          root: sweepWt,
          repo: k.workDir,
          branch: `leaf/${sweepActorId}/head`,
          writeScope: ['**'],
        },
      });

      const cancelCalls: Array<{ actorId: string; reason: string; terminal?: boolean }> = [];
      const archiveCalls: Array<{ actorId: string; worktreePath: string; reason?: string }> = [];
      const stubExecdClient = {
        cancelDelegate: async (req: { actorId: string; reason: string; terminal?: boolean }) => {
          cancelCalls.push(req);
          return { cancelled: true };
        },
        archiveAndRemoveWorktree: async (req: { actorId: string; worktreePath: string; reason?: string }) => {
          archiveCalls.push(req);
          await fsp.rm(req.worktreePath, { recursive: true, force: true });
          return { archived: true };
        },
        close: async () => {},
      } as unknown as ExecdClient;

      let attachedHandle!: PersistentCliSessionHandle & { readonly closedCount: number };
      const host = await HostTurnExecutor.create({
        dbPath: k.dbPath,
        tracesDir: k.tracesDir,
        socketPath: k.sockPath,
        policyFilePath: path.join(k.dir, 'policy.json'),
        workerId: 'runner-evict',
        idleSweepIntervalMs: 35,
        execdClient: stubExecdClient,
        env: { LEAF_DATA_DIR: k.dir, LEAF_WORKTREE_BASE_DIR: wtBase },
        runTurn: (async (cfg) => {
          attachedHandle = makeSessionHandle(exitedWt);
          host.workerLifecycle.beginTurn(cfg.actorId, {
            turnId: cfg.turnId ?? 't-exited',
            worktreeRoot: exitedWt,
            worktreeBranch: `leaf/${cfg.actorId}/head`,
          });
          await host.workerLifecycle.onTurnEnd(cfg.actorId, {
            turnId: cfg.turnId ?? 't-exited',
            sessionHandle: attachedHandle,
          });
          emitCompactHint65(`${k.dbPath}::${cfg.actorId}`);
          // Simulate `ctx post --to parent --end` marking the worker status = 'exited'
          await k.client.upsertActor({
            id: cfg.actorId,
            kind: 'worker',
            name: cfg.actorId,
            parentId: 'agent1',
            status: 'exited',
            workDir: exitedWt,
          });
          return {
            status: 'completed',
            actorId: cfg.actorId,
            sessionId: cfg.sessionId,
            turnId: cfg.turnId ?? 't-exited',
            stepsCompleted: 1,
            drainedInboxSeqs: [],
            readTraceBodies: {},
            sealedCalls: 0,
          };
        }) as Parameters<typeof HostTurnExecutor.create>[0]['runTurn'],
      });

      try {
        await host.connect();
        const res = await host.executeTurn({ actorId: exitedActorId, sessionId: 'sess-exited' });
        assert.equal(res.summary.status, 'completed');

        // 1. Exited worker immediately evicted CLI process, execd warm-pool slot, MutableWorkerEntry, and compact hints
        assert.equal(attachedHandle.closedCount, 1);
        assert.equal(host.workerLifecycle.get(exitedActorId), null);
        assert.equal(hasEmittedCompactHint(`${k.dbPath}::${exitedActorId}`, 'genesis', 'hint_65'), false);
        assert.ok(
          cancelCalls.some((c) => c.actorId === exitedActorId && c.reason === 'actor_exited' && c.terminal !== true),
          `expected non-terminal actor_exited cancelDelegate call, got ${JSON.stringify(cancelCalls)}`,
        );

        // 2. Worktree MUST remain untouched on disk for parent merge
        assert.deepEqual(archiveCalls, []);
        assert.equal(fs.existsSync(path.join(exitedWt, 'patch.txt')), true);

        // 3. Out-of-band exited worker attached to workerLifecycle is also evicted by periodic sweep without worktree deletion
        const sweepHandle = makeSessionHandle(sweepWt);
        host.workerLifecycle.beginTurn(sweepActorId, {
          turnId: 't-sweep',
          worktreeRoot: sweepWt,
          worktreeBranch: `leaf/${sweepActorId}/head`,
        });
        await host.workerLifecycle.onTurnEnd(sweepActorId, {
          turnId: 't-sweep',
          sessionHandle: sweepHandle,
        });
        await k.client.upsertActor({
          id: sweepActorId,
          kind: 'worker',
          name: sweepActorId,
          parentId: 'agent1',
          status: 'exited',
          workDir: sweepWt,
        });

        for (let i = 0; i < 20 && host.workerLifecycle.get(sweepActorId) !== null; i += 1) {
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.equal(sweepHandle.closedCount, 1);
        assert.equal(host.workerLifecycle.get(sweepActorId), null);
        assert.equal(fs.existsSync(path.join(sweepWt, 'sweep.txt')), true);
        assert.deepEqual(archiveCalls, []);

        // 4. Subsequent explicit parent closeWorker('actor_merged') STILL archives & removes the preserved worktree
        await host.closeWorker(exitedActorId, 'actor_merged');
        assert.equal(archiveCalls.length, 1);
        assert.equal(archiveCalls[0]!.actorId, exitedActorId);
        assert.equal(archiveCalls[0]!.worktreePath, exitedWt);
        assert.equal(fs.existsSync(exitedWt), false);
      } finally {
        await host.close();
      }
    } finally {
      await k.cleanup();
    }
  });

  it('BoundaryClient enforces 16 MiB maxFrameBytes (FRAME_TOO_LARGE), reconnects cleanly, and detaches trailing partial frames from multi-MB chunks', async () => {
    assert.equal(DEFAULT_MAX_BOUNDARY_FRAME_BYTES, 16 * 1024 * 1024);
    await withTmpDir('leaf-boundary-frame-', async (tmp) => {
      const sockPath = path.join(tmp, 'boundary-test.sock');
      const serverSockets: net.Socket[] = [];

      const server = net.createServer((sock) => {
        serverSockets.push(sock);
        sock.setEncoding('utf8');
        let buf = '';
        sock.on('data', (chunk: string) => {
          buf += chunk;
          let nl = buf.indexOf('\n');
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line) {
              const req = JSON.parse(line) as { id: string; op: string; mode?: string };
              if (req.mode === 'oversized') {
                sock.write(`{"id":"${req.id}","ok":true,"data":"${'x'.repeat(80 * 1024)}"}\n`);
              } else if (req.mode === 'big_with_partial_tail') {
                const bigPayload = 'B'.repeat(256 * 1024);
                // Emit large response + partial notify frame in a single write (no trailing newline yet)
                sock.write(
                  `${JSON.stringify({ id: req.id, ok: true, data: { size: bigPayload.length, blob: bigPayload } })}\n` +
                    '{"event":"inbox.wake","actorId":',
                );
                setTimeout(() => {
                  if (!sock.destroyed) {
                    sock.write('"del-tail-ok"}\n');
                  }
                }, 15);
              } else {
                sock.write(`${JSON.stringify({ id: req.id, ok: true, data: { ts: 123, seq: 1 } })}\n`);
              }
            }
            nl = buf.indexOf('\n');
          }
        });
      });

      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(sockPath, () => resolve());
      });

      const client = new BoundaryClient(sockPath, { maxFrameBytes: 64 * 1024 });
      const notifies: Array<Record<string, unknown>> = [];
      client.onNotify((n) => notifies.push(n));

      try {
        await client.connect();

        // 1. Oversized frame exceeds 64 KiB client limit -> FRAME_TOO_LARGE
        await assert.rejects(
          client.request({ op: 'ping', mode: 'oversized' }),
          (err: unknown) => err instanceof ProtocolError && err.code === 'FRAME_TOO_LARGE',
        );

        // 2. Client automatically reconnects on next request after FRAME_TOO_LARGE teardown
        const pingAfter = await client.ping();
        assert.deepEqual(pingAfter, { ts: 123, seq: 1 });

        // 3. Large multi-100KB chunk with trailing partial notify frame detaches tail cleanly and delivers both frames
        const client2 = new BoundaryClient(sockPath);
        const notifies2: Array<Record<string, unknown>> = [];
        client2.onNotify((n) => notifies2.push(n));
        try {
          await client2.connect();
          const bigRes = await client2.request<{ size: number; blob: string }>({
            op: 'ping',
            mode: 'big_with_partial_tail',
          });
          assert.equal(bigRes.size, 256 * 1024);
          assert.equal(bigRes.blob.length, 256 * 1024);

          for (let i = 0; i < 20 && notifies2.length === 0; i += 1) {
            await new Promise((r) => setTimeout(r, 10));
          }
          assert.equal(notifies2.length, 1);
          assert.equal(notifies2[0]!.event, 'inbox.wake');
          assert.equal(notifies2[0]!.actorId, 'del-tail-ok');
        } finally {
          await client2.close();
        }
      } finally {
        await client.close();
        for (const s of serverSockets) {
          try {
            s.destroy();
          } catch {
            /* ignore */
          }
        }
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });
});
