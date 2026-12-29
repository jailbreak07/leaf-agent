import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelClient, KernelServer, openKernelDb } from '../src/index.ts';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('KernelServer IPC auth token enforcement', () => {
  it('accepts authenticated IPC frames and rejects unauthenticated or invalid tokens with UNAUTHORIZED without mutating state', async () => {
    const tmp = makeTmpDir('leaf-kernel-ipc-auth-');
    const dbPath = path.join(tmp, 'state.db');
    const socketPath = path.join(tmp, 'kernel.sock');
    const authToken = crypto.randomBytes(32).toString('hex');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath,
      authToken,
      groupCommitMs: 2,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });

    const authedClient = new KernelClient(socketPath, { authToken });
    const unauthedClient = new KernelClient(socketPath, { authToken: null });
    const wrongTokenClient = new KernelClient(socketPath, {
      authToken: `${authToken.slice(0, -1)}${authToken.endsWith('0') ? '1' : '0'}`,
    });
    const shortTokenClient = new KernelClient(socketPath, { authToken: 'short' });

    try {
      await server.start();
      assert.equal(server.authRequired, true);

      await Promise.all([
        authedClient.connect(),
        unauthedClient.connect(),
        wrongTokenClient.connect(),
        shortTokenClient.connect(),
      ]);

      // Authenticated client succeeds on ping, actor mutations/reads, autopilot, and inbox.post.
      const pong = await authedClient.request<{ ts: number; seq: number }>({ op: 'ping' });
      assert.equal(typeof pong.ts, 'number');

      await authedClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'root',
          kind: 'root',
          name: 'Root',
          status: 'idle',
          workDir: tmp,
        },
      });
      const actorList = await authedClient.request<{ actors: Array<{ id: string }> }>({
        op: 'actor.list',
      });
      assert.equal(actorList.actors.some((a) => a.id === 'root'), true);

      const initialAutopilot = db.raw
        .prepare(`SELECT val FROM kernel_meta WHERE key = 'autopilot_until'`)
        .get() as { val?: string } | undefined;
      assert.equal(initialAutopilot, undefined);

      // Unauthenticated, wrong-token, and different-length token clients must all be rejected.
      const rejectedClients = [
        { label: 'missing token', client: unauthedClient },
        { label: 'wrong same-length token', client: wrongTokenClient },
        { label: 'short token', client: shortTokenClient },
      ];

      for (const { label, client } of rejectedClients) {
        for (const req of [
          { op: 'ping' } as const,
          { op: 'actor.list' } as const,
          { op: 'autopilot.set', autopilotUntil: Date.now() + 60_000 } as const,
          {
            op: 'inbox.post',
            message: {
              targetActorId: 'root',
              senderId: 'forged-worker',
              kind: 'message',
              payload: { text: `unauthorized attempt (${label})` },
            },
          } as const,
        ]) {
          await assert.rejects(
            () => client.request(req as never),
            (err: unknown) => {
              const e = err as { code?: string; kernelRejected?: boolean } | null;
              assert.equal(e?.code, 'UNAUTHORIZED', `${label} ${req.op} must return UNAUTHORIZED`);
              assert.equal(e?.kernelRejected, true, `${label} ${req.op} must mark kernelRejected`);
              return true;
            },
          );
        }
      }

      // Verify zero side effects from any rejected direct IPC calls.
      const afterAutopilot = db.raw
        .prepare(`SELECT val FROM kernel_meta WHERE key = 'autopilot_until'`)
        .get() as { val?: string } | undefined;
      assert.equal(afterAutopilot, undefined, 'unauthorized autopilot.set must not mutate state');

      const inboxCount = db.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'root'`)
        .get() as { cnt: number };
      assert.equal(inboxCount.cnt, 0, 'unauthorized inbox.post must not enqueue messages');

      // Authenticated client can still mutate autopilot and post inbox normally after rejections.
      const futureTs = Date.now() + 120_000;
      const autoRes = await authedClient.request<{ autopilotUntil: number | null }>({
        op: 'autopilot.set',
        autopilotUntil: futureTs,
      });
      assert.equal(autoRes.autopilotUntil, futureTs);

      const postRes = await authedClient.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'user',
          kind: 'message',
          payload: { text: 'authorized message' },
        },
      });
      assert.ok(postRes.inboxSeq > 0);
    } finally {
      await Promise.all([
        authedClient.close().catch(() => {}),
        unauthedClient.close().catch(() => {}),
        wrongTokenClient.close().catch(() => {}),
        shortTokenClient.close().catch(() => {}),
      ]);
      await server.close().catch(() => {});
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves backward compatibility when authToken is not configured', async () => {
    const tmp = makeTmpDir('leaf-kernel-ipc-noauth-');
    const dbPath = path.join(tmp, 'state.db');
    const socketPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath,
      authToken: null,
      groupCommitMs: 2,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(socketPath, { authToken: null });

    try {
      await server.start();
      assert.equal(server.authRequired, false);
      await client.connect();
      const pong = await client.request<{ ts: number }>({ op: 'ping' });
      assert.equal(typeof pong.ts, 'number');
    } finally {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
