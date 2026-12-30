import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { SpendLedgerMap } from '../../../kernel/src/index.ts';
import { BoundaryClient, type BoundaryRequestOptions, type KernelRequestPayload } from '../../src/boundary-client.ts';
import { createTestKernel } from './kernel.ts';

/** Keep the real RPC and store paths, including replies that the runner handles best-effort. */
export async function createRecordingKernel(t: TestContext, workerIds: string[], parentId = 'root') {
  const { client, store, cleanup } = await createTestKernel('leaf-rpc-', { idleSweepIntervalMs: 0 });
  const requests: KernelRequestPayload[] = [];
  const errors: unknown[] = [];
  t.after(async () => {
    await cleanup();
    assert.deepEqual(errors, [], 'runner RPCs must also succeed at the kernel');
  });
  await client.upsertActor({ id: parentId, kind: 'root', name: parentId, status: 'idle' });
  for (const id of workerIds) {
    await client.upsertActor({ id, kind: 'worker', parentId, name: id, status: 'idle' });
  }
  const request = client.request.bind(client);
  client.request = async <T>(payload: KernelRequestPayload, options?: BoundaryRequestOptions) => {
    requests.push(payload);
    try {
      return await request<T>(payload, options);
    } catch (error) {
      errors.push(error);
      throw error;
    }
  };
  return { client, store, requests };
}

type BoundaryOverrides = Partial<Pick<BoundaryClient,
  'publishLive' | 'isConnected' | 'commitBoundary' | 'releaseTurn' | 'haltEngine'
>>;

/** Allow only the named operations. An unconfigured RPC must never reach a socket. */
export function makeBoundaryClient({ socketPath = '', ...methods }: BoundaryOverrides & { socketPath?: string } = {}): BoundaryClient {
  const client = new BoundaryClient(socketPath, { authToken: null });
  client.request = async ({ op }) => { throw new Error(`Unexpected boundary RPC: ${op}`); };
  return Object.assign(client, methods);
}

export function makeBudgetClient(commit?: BoundaryClient['commitBoundary']): BoundaryClient {
  const ledger = new SpendLedgerMap();
  let seq = 0;
  const client = makeBoundaryClient();
  client.reserveBudget = async (actorId, reservationId, amountCents) => {
    ledger.upsertActor(actorId, -1);
    return ledger.reserve(actorId, reservationId, amountCents);
  };
  client.releaseBudget = async reservationId => ledger.releaseReservation(reservationId);
  client.commitBoundary = async boundary => {
    const result = await commit?.(boundary);
    const spentCents = ledger.applyCommittedSpend(boundary.actorId, boundary.actualCostCents ?? 0, boundary.reservationId);
    return result ?? { seq: ++seq, committedAt: Date.now(), spentCents, drained: boundary.drainInboxSeqs?.length ?? 0 };
  };
  return client;
}

export function makeHaltClient(siblingActorIds: string[] = []) {
  const calls: Parameters<BoundaryClient['haltEngine']>[0][] = [];
  const client = makeBoundaryClient({
    async haltEngine(input) {
      calls.push(input);
      const now = Date.now();
      return {
        engine: input.engine, state: 'halted_fatal', reason: input.reason, errorCode: input.errorCode ?? null,
        trippedByActor: input.trippedByActor ?? null, trippedAt: now, updatedAt: now, alreadyHalted: false,
        siblingActorIds, interruptedSiblings: [], seq: calls.length,
      };
    },
  });
  return { client, calls };
}
