import assert from 'node:assert/strict';
import type { ActorRecord, InboxRecord } from '@leaf/store';
import type { BoundaryClient, TurnWatchdogHandle } from '../../src/index.ts';

/** Narrow untyped kernel payloads before checking individual fields. */
export function assertRecord(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), 'expected a record');
  return value as Record<string, unknown>;
}

export function makeRoleActor(
  kind: 'root' | 'worker' | 'command' = 'worker',
  id = `actor-${kind}`,
  overrides: Partial<ActorRecord> = {},
): ActorRecord {
  return {
    id,
    kind,
    name: `Actor-${kind}`,
    parentId: kind === 'root' ? null : 'root',
    projectId: kind === 'root' ? null : 'proj-1',
    status: 'idle',
    model: 'test-model',
    workDir: null,
    budgetCents: -1,
    spentCents: 0,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

export function makeActor(
  overrides: Partial<ActorRecord> & Pick<ActorRecord, 'id' | 'kind'>,
): ActorRecord {
  return {
    name: overrides.name ?? overrides.id,
    parentId: null,
    projectId: null,
    status: 'idle',
    model: 'gemini-3-pro',
    workDir: '/tmp/example-workspace/work/app',
    budgetCents: -1,
    spentCents: 0,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

export function makeInbox(
  overrides: Partial<InboxRecord> & Pick<InboxRecord, 'seq' | 'targetActorId' | 'senderId' | 'kind'>,
): InboxRecord {
  return {
    refId: null,
    payload: {},
    readUrgency: 'now',
    deliverAt: Date.now(),
    dedupKey: null,
    drainedAt: null,
    createdAt: Date.now(),
    ...overrides,
  };
}

export function makeFakeWatchdog(): TurnWatchdogHandle {
  const active = new Set<string>();
  return {
    onActivity() {},
    onToolStart(k) {
      active.add(k);
    },
    onToolEnd(k) {
      active.delete(k);
    },
    activeToolCount: () => active.size,
    getTimedOutReason: () => null,
    dispose() {},
  };
}

export function makeStubBoundaryClient(opts?: {
  onCommit?: (
    req: Record<string, unknown>,
  ) =>
    | { seq: number; committedAt: number; spentCents?: number; drained?: number }
    | Promise<{ seq: number; committedAt: number; spentCents?: number; drained?: number }>;
}): BoundaryClient {
  const sent = new Map<string, number>();
  let resSeq = 0;
  return {
    socketPath: undefined,
    sent,
    reserveBudget: async (_actorId: string, estimateCents = 0) => ({
      ok: true,
      reservationId: `stub-res-${++resSeq}`,
      reservedCents: estimateCents,
      remainingCents: null,
    }),
    releaseBudget: async () => ({ ok: true, releasedCents: 0 }),
    commitBoundary: async (req: Record<string, unknown>) => {
      if (opts?.onCommit) {
        const res = await opts.onCommit(req);
        return {
          seq: res.seq,
          committedAt: res.committedAt,
          spentCents: res.spentCents ?? 0,
          drained: res.drained ?? 1,
        };
      }
      return { seq: 1, committedAt: Date.now(), spentCents: 0, drained: 1 };
    },
  } as unknown as BoundaryClient;
}
