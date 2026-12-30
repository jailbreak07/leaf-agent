import {
  resolveCurrentReleaseSha,
  type EventLoopDelayTracker,
  type KeyedLatencyTracker,
} from '../../../../platform/src/index.ts';
import { collectDeliverableWorkspaceRoots } from '../../../../store/src/index.ts';
import type { NodeRegistry } from '../../scheduler/node-registry.ts';
import type { TimerScheduler } from '../../scheduler/timers.ts';
import type { TurnScheduler } from '../../scheduler/turn-scheduler.ts';
import type { KernelDb } from '../../store/db.ts';
import { extractLinks, preCheckLocalDeliverablePathsAsync } from '../../store/deliverables-sync.ts';
import {
  preExtractDeliverableBodiesForPathsAsync,
  preHashDeliverableFilesForPathsAsync,
  type PreExtractedDeliverableBody,
} from '../../store/search-index-writer.ts';
import type { GroupCommitQueue, GroupCommitTx, SpendLedgerMap } from '../../store/group-commit.ts';
import type { KernelHandlerContext } from '../handlers/handler-context.ts';
import type { KernelTransport } from '../transport.ts';
import type { KernelRequest } from '../types.ts';

export const UNHANDLED_RPC = Symbol('UNHANDLED_RPC');
export type RpcDispatchResult = unknown | typeof UNHANDLED_RPC;

export interface KernelSyncActionEvent {
  seq: number;
  ts: number;
  entityType: string;
  entityId: string;
  op: string;
  payload: unknown;
}

export function readCommittedSyncActionsSince(
  db: KernelDb,
  sinceSeq: number,
  uptoSeq: number,
): KernelSyncActionEvent[] {
  if (uptoSeq <= sinceSeq) return [];
  const rows = db.raw
    .prepare(
      `SELECT seq, ts, entity_type, entity_id, op, payload
       FROM sync_actions WHERE seq > ? AND seq <= ? ORDER BY seq ASC`,
    )
    .all(sinceSeq, uptoSeq) as Array<{
    seq: number;
    ts: number;
    entity_type: string;
    entity_id: string;
    op: string;
    payload: string;
  }>;
  return rows.map((r) => {
    let payload: unknown = r.payload;
    try {
      payload = JSON.parse(r.payload);
    } catch {
      // Keep raw string fallback
    }
    return {
      seq: Number(r.seq),
      ts: Number(r.ts),
      entityType: r.entity_type,
      entityId: r.entity_id,
      op: r.op,
      payload,
    };
  });
}

export interface RpcDispatcherDeps {
  readonly db: KernelDb;
  readonly ctx: KernelHandlerContext;
  readonly queue: GroupCommitQueue;
  readonly ledger: SpendLedgerMap;
  readonly scheduler: TurnScheduler;
  readonly timers: TimerScheduler;
  readonly nodeRegistry: NodeRegistry;
  readonly transport: KernelTransport;
  readonly rpcLatency: KeyedLatencyTracker;
  readonly eventLoopDelay: EventLoopDelayTracker;
  readonly execdSockPath: string | null;
  readonly execdAuthToken: string | undefined;
  readonly getMetrics: () => unknown;
  readonly getBackgroundErrorCounts: () => Record<string, number>;
  readonly syncActorRunningStatus: (
    actorId: string,
    next: 'running' | 'idle',
    now: number,
    tx?: GroupCommitTx,
  ) => void;
  readonly enqueueBoundaryCommit: (
    boundary: Extract<KernelRequest, { op: 'boundary.commit' }>['boundary'],
    connId: string,
  ) => Promise<unknown>;
  readonly hasPendingBoundaryCommitForActor?: (connId: string, actorId: string) => boolean;
  readonly getPendingCommitReservationIds?: () => Set<string> | undefined;
  readonly onBudgetReserve: () => void;
  readonly onBudgetRelease: () => void;
  readonly registerRunnerHello?: (
    connId: string,
    runnerId: string,
    maxConcurrency: number,
  ) => Promise<unknown>;
  readonly isClosed?: () => boolean;
}

const RELEASE_SHA_CACHE_TTL_MS = 2_000;

interface CachedReleaseShaEntry {
  cwd: string;
  sha: string;
  expiresAt: number;
}

let cachedFsReleaseSha: CachedReleaseShaEntry | null = null;

export function resolveCachedReleaseSha(env: NodeJS.ProcessEnv): string {
  const envSha = env.LEAF_RELEASE_SHA?.trim();
  if (envSha) return envSha;
  const now = Date.now();
  const cwd = process.cwd();
  if (cachedFsReleaseSha && cachedFsReleaseSha.cwd === cwd && now < cachedFsReleaseSha.expiresAt) {
    return cachedFsReleaseSha.sha;
  }
  const sha = resolveCurrentReleaseSha(env);
  cachedFsReleaseSha = { cwd, sha, expiresAt: now + RELEASE_SHA_CACHE_TTL_MS };
  return sha;
}

interface PendingMutationTracker {
  readonly byActor: Map<string, number>;
  globalCount: number;
}

const pendingMutationsByScheduler = new WeakMap<TurnScheduler, PendingMutationTracker>();

function getPendingMutationTracker(scheduler: TurnScheduler): PendingMutationTracker {
  let tracker = pendingMutationsByScheduler.get(scheduler);
  if (!tracker) {
    tracker = { byActor: new Map<string, number>(), globalCount: 0 };
    pendingMutationsByScheduler.set(scheduler, tracker);
  }
  return tracker;
}

export function hasPendingMutationForActor(deps: RpcDispatcherDeps, actorId: string): boolean {
  const tracker = pendingMutationsByScheduler.get(deps.scheduler);
  if (!tracker) return false;
  return tracker.globalCount > 0 || (tracker.byActor.get(actorId) ?? 0) > 0;
}

export function trackActorMutation<T>(
  deps: RpcDispatcherDeps,
  actorId: string | undefined | null,
  promise: Promise<T>,
): Promise<T> {
  const id = typeof actorId === 'string' ? actorId.trim() : '';
  if (!id) return promise;
  const tracker = getPendingMutationTracker(deps.scheduler);
  tracker.byActor.set(id, (tracker.byActor.get(id) ?? 0) + 1);
  return promise.finally(() => {
    const next = (tracker.byActor.get(id) ?? 0) - 1;
    if (next > 0) tracker.byActor.set(id, next);
    else tracker.byActor.delete(id);
  });
}

export function trackGlobalMutation<T>(deps: RpcDispatcherDeps, promise: Promise<T>): Promise<T> {
  const tracker = getPendingMutationTracker(deps.scheduler);
  tracker.globalCount += 1;
  return promise.finally(() => {
    tracker.globalCount = Math.max(0, tracker.globalCount - 1);
  });
}

function collectDeliverablePathsFromTexts(
  texts: readonly (string | null | undefined)[],
  preCheckedLocalPaths?: ReadonlyMap<string, boolean>,
): Set<string> {
  const paths = new Set<string>();
  const extractOpts = preCheckedLocalPaths ? { preCheckedLocalPaths } : undefined;
  for (const t of texts) {
    if (!t || !t.includes('[[')) continue;
    for (const link of extractLinks(t, extractOpts)) {
      paths.add(link.path);
    }
  }
  return paths;
}

export async function prePrepareDeliverablesAsync(
  deps: RpcDispatcherDeps,
  extractTexts: readonly (string | null | undefined)[],
  hashTexts: readonly (string | null | undefined)[],
): Promise<{
  preExtracted: Map<string, PreExtractedDeliverableBody | null> | undefined;
  preHashed: Map<string, string | null> | undefined;
  preCheckedLocalPaths: Map<string, boolean> | undefined;
}> {
  const allTexts = hashTexts === extractTexts ? extractTexts : [...extractTexts, ...hashTexts];
  const preCheckedLocalPaths = await preCheckLocalDeliverablePathsAsync(allTexts);
  const extractPaths = collectDeliverablePathsFromTexts(extractTexts, preCheckedLocalPaths);
  const hashPaths =
    hashTexts === extractTexts
      ? extractPaths
      : collectDeliverablePathsFromTexts(hashTexts, preCheckedLocalPaths);
  if (extractPaths.size === 0 && hashPaths.size === 0) {
    return { preExtracted: undefined, preHashed: undefined, preCheckedLocalPaths };
  }
  const workspaceRoots = collectDeliverableWorkspaceRoots(deps.ctx.db.raw);
  const [preExtracted, preHashed] = await Promise.all([
    extractPaths.size > 0
      ? preExtractDeliverableBodiesForPathsAsync(extractPaths, { workspaceRoots })
      : Promise.resolve(undefined),
    hashPaths.size > 0
      ? preHashDeliverableFilesForPathsAsync(hashPaths, { workspaceRoots })
      : Promise.resolve(undefined),
  ]);
  if (deps.isClosed?.()) {
    throw Object.assign(new Error('Kernel server is closed'), { code: 'KERNEL_CLOSED' });
  }
  return { preExtracted, preHashed, preCheckedLocalPaths };
}
