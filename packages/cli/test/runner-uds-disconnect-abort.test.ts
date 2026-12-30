import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelClient, startKernel } from '../../kernel/src/index.ts';
import { RunnerSlotManager, startRunnerLoop } from '../src/runner-daemon.ts';
import { waitFor } from './helpers/async.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}


describe('P0 Group 2: RunnerSlotManager & runner-daemon UDS disconnect abort', () => {
  it('RunnerSlotManager.abortInFlight aborts all active slots and invokes onAbortSlot while staying in running state', async () => {
    const slots = new RunnerSlotManager(4);
    const abortedByActor = new Map<string, unknown>();
    const onAbortSlotCalls: Array<{ actorId: string; reason: string }> = [];

    for (const actorId of ['a1', 'a2', 'a3']) {
      const launched = slots.launch(actorId, `sess-${actorId}`, async ({ abort }) => {
        await new Promise<void>((resolve) => {
          abort.signal.addEventListener(
            'abort',
            () => {
              abortedByActor.set(actorId, abort.signal.reason);
              resolve();
            },
            { once: true },
          );
        });
      });
      assert.equal(launched, true);
    }

    assert.equal(slots.inFlightCount, 3);
    const aborted = slots.abortInFlight('kernel_uds_disconnected:socket closed', async (slot, reason) => {
      onAbortSlotCalls.push({ actorId: slot.actorId, reason });
    });

    assert.deepEqual(aborted.sort(), ['a1', 'a2', 'a3']);
    assert.equal(slots.state, 'running', 'abortInFlight must keep runner in running state for reconnect');
    await waitFor(() => slots.inFlightCount === 0, 1000, 'all aborted slots settled');
    assert.equal(abortedByActor.size, 3);
    for (const actorId of ['a1', 'a2', 'a3']) {
      assert.equal(abortedByActor.get(actorId), 'kernel_uds_disconnected:socket closed');
    }
    assert.deepEqual(
      onAbortSlotCalls.map((c) => c.actorId).sort(),
      ['a1', 'a2', 'a3'],
    );
  });

  it('startRunnerLoop immediately aborts all in-flight turns on unexpected kernel UDS drop and reconnects cleanly once kernel returns', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-runner-uds-abort-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const cleanEnv = cleanCtxTestEnv({ HOME: tmpDir });
    let kernel = await startKernel(
      {
        stateDbPath: dbPath,
        tracesDir,
        socketPath,
        idleSweepIntervalMs: 0,
        groupCommitMs: 2,
      },
      cleanEnv,
    );
    let admin = new KernelClient(socketPath, { env: cleanEnv });
    await admin.connect();

    const startedActors = new Set<string>();
    const abortReasons = new Map<string, string>();
    const events: Array<Record<string, unknown>> = [];
    let postRestartHandled = false;

    const runner = await startRunnerLoop({
      dbPath,
      tracesDir,
      socketPath,
      runnerId: 'runner-uds-test',
      mode: 'local',
      pollMs: 25,
      autoDispatch: true,
      maxConcurrency: 4,
      emitLogs: false,
      env: cleanEnv,
      onEvent: (ev) => events.push(ev),
      runTurn: async (cfg) => {
        if (cfg.actorId === 'actor-after-restart') {
          postRestartHandled = true;
          const inbox = cfg.existingStore!.inbox.peek(cfg.actorId, 16);
          const turnId = `turn-${cfg.sessionId}`;
          const acq = await cfg.existingClient!.acquireTurn(cfg.actorId, turnId);
          assert.equal(acq.ok, true);
          const leaseEpoch = acq.ok ? acq.leaseEpoch : undefined;
          try {
            await cfg.existingClient!.commitBoundary({
              actorId: cfg.actorId,
              turnId,
              leaseEpoch,
              actorStatus: 'idle',
              drainInboxSeqs: inbox.map((i) => i.seq),
            });
          } finally {
            await cfg.existingClient!.releaseTurn(cfg.actorId, turnId, leaseEpoch).catch(() => {});
          }
          return {
            status: 'completed',
            actorId: cfg.actorId,
            sessionId: cfg.sessionId,
            turnId,
            stepsCompleted: 1,
            drainedInboxSeqs: inbox.map((i) => i.seq),
            readTraceBodies: {},
            sealedCalls: 0,
            storeStats: cfg.existingStore!.stats(),
            ipcSent: {},
            committedSeq: 1,
          };
        }

        startedActors.add(cfg.actorId);
        await new Promise<void>((resolve) => {
          const onAbort = () => {
            abortReasons.set(cfg.actorId, String(cfg.externalSignal?.reason ?? 'aborted'));
            resolve();
          };
          if (cfg.externalSignal?.aborted) onAbort();
          else cfg.externalSignal?.addEventListener('abort', onAbort, { once: true });
        });
        return {
          status: 'interrupted',
          reason: abortReasons.get(cfg.actorId) ?? 'aborted',
          actorId: cfg.actorId,
          sessionId: cfg.sessionId,
          turnId: `turn-${cfg.sessionId}`,
          stepsCompleted: 0,
          drainedInboxSeqs: [],
          readTraceBodies: {},
          sealedCalls: 0,
          storeStats: cfg.existingStore!.stats(),
          ipcSent: {},
          committedSeq: 0,
        };
      },
    });

    try {
      for (const id of ['actor-dc-1', 'actor-dc-2', 'actor-after-restart']) {
        await admin.request({
          op: 'actor.upsert',
          actor: { id, kind: 'worker', name: id, status: 'idle', model: 'mock/test', budgetCents: 1000 },
        });
      }
      for (const id of ['actor-dc-1', 'actor-dc-2']) {
        await admin.request({
          op: 'inbox.post',
          message: { targetActorId: id, senderId: 'user', kind: 'message', payload: { text: 'run' } },
        });
      }

      await waitFor(() => startedActors.size === 2, 3000, 'both turns started');
      assert.equal(runner.getSnapshot().inFlightCount, 2);

      // Abruptly stop kernel (unexpected UDS disconnect)
      await admin.close();
      await kernel.stop();

      // Both in-flight turns MUST be aborted immediately
      await waitFor(() => abortReasons.size === 2, 2000, 'both turns aborted on UDS drop');
      for (const id of ['actor-dc-1', 'actor-dc-2']) {
        assert.match(abortReasons.get(id) ?? '', /^kernel_uds_disconnected:/);
      }
      await waitFor(() => runner.getSnapshot().inFlightCount === 0, 2000, 'all aborted slots freed');
      assert.ok(
        events.some((ev) => ev.event === 'runner.uds_disconnected'),
        'must emit runner.uds_disconnected telemetry event',
      );
      assert.equal(runner.getSnapshot().state, 'running', 'runner must remain alive to reconnect');

      // Restart kernel on the same socket path and verify runner reconnects and processes new work
      kernel = await startKernel(
        {
          stateDbPath: dbPath,
          tracesDir,
          socketPath,
          idleSweepIntervalMs: 0,
          groupCommitMs: 2,
        },
        cleanEnv,
      );
      admin = new KernelClient(socketPath, { env: cleanEnv });
      await admin.connect();
      await admin.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'actor-after-restart',
          senderId: 'user',
          kind: 'message',
          payload: { text: 'reconnect ok' },
        },
      });
      await waitFor(() => postRestartHandled, 4000, 'runner reconnected and handled post-restart turn');
    } finally {
      await runner.stop('TEST_CLEANUP').catch(() => {});
      await admin.close().catch(() => {});
      await kernel.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
