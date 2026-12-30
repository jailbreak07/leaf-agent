import { withPinnedDbSchema, type WireSyncAction } from '../../../../store/src/index.ts';
import type { DeliverablePathNormOptions } from '../../deliverables.ts';
import type { GatewayRoStore } from '../../ro-store.ts';
import { asObj, toCompatActor, type ActorWorkBasisBatch } from '../sync-vnext-mappers.ts';
import {
  clearSyncProjectionCache,
  cloneForCache,
  freezeCacheValue,
  freezeDeep,
  getSharedSyncProjectionCache,
  getSharedSyncProjectionEntry,
  getSyncMinSeq,
  sameSyncEpoch,
  snapshotSyncEpoch,
  storeSharedSyncProjection,
  SyncEpochChangedError,
} from './epoch-cache.ts';
import { toCompatSyncActionWithCache } from './hydrate.ts';
import { isReleaseCanarySyncAction, prefetchSyncBatch } from './prefetch.ts';
import type { CompatOptions, SharedSyncProjectionEntry } from './types.ts';

function materializeSharedSyncProjection(
  entry: SharedSyncProjectionEntry,
  workBasis?: ActorWorkBasisBatch,
): Record<string, unknown> | null {
  if (entry.skipped) return null;
  if (!entry.actor) return entry.value ?? null;
  // Only the actor work basis can vary between readers of the same projection.
  return {
    ...entry.value,
    payload: toCompatActor(
      entry.actor,
      entry.actorRuntimeState ?? null,
      workBasis,
      entry.actorPayload,
      entry.actorActiveTurnStartedAt ?? null,
    ),
  };
}

function emitCachedSharedEntry(
  out: Array<Record<string, unknown>>,
  shared: SharedSyncProjectionEntry,
  readOnly: boolean,
  workBasis?: ActorWorkBasisBatch,
): void {
  if (shared.skipped) return;
  if (readOnly) {
    if (!shared.actor) {
      if (shared.value) out.push(shared.value);
    } else if (workBasis) {
      const projected = materializeSharedSyncProjection(shared, workBasis);
      if (projected) out.push(projected);
    } else {
      let staticVal = shared.actorStaticValue;
      if (!staticVal) {
        const built = materializeSharedSyncProjection(shared, undefined);
        if (built) {
          staticVal = freezeDeep(built);
          shared.actorStaticValue = staticVal;
        }
      }
      if (staticVal) out.push(staticVal);
    }
    return;
  }
  const projected = materializeSharedSyncProjection(shared, workBasis);
  if (projected) {
    // Actor projections register the returned payload as a WorkBasis
    // target. Keep that identity while Git metadata is resolved. Other
    // payloads are cloned so mutable callers cannot tamper with cache state.
    out.push(shared.actor && workBasis ? projected : cloneForCache(projected));
  }
}

export function toCompatSyncActions(
  store: GatewayRoStore,
  actions: readonly WireSyncAction[],
  opts?: CompatOptions,
): Array<Record<string, unknown>> {
  const len = actions.length;
  if (len === 0) return [];
  const expectedDbEpoch = opts?.expectedDbEpoch;
  const readOnly = opts?.readOnly === true;
  const workBasis = opts?.workBasis;
  // Reads `data_version` and validates `expectedDbEpoch` in a single pass
  // before touching or populating the shared projection cache.
  const sharedProjection = getSharedSyncProjectionCache(store, opts);
  const cachedEntries = new Array<SharedSyncProjectionEntry | undefined>(len);
  let uncachedActions: WireSyncAction[] | null = null;
  for (let i = 0; i < len; i += 1) {
    const action = actions[i]!;
    const entry = getSharedSyncProjectionEntry(sharedProjection, action);
    if (entry) {
      cachedEntries[i] = entry;
    } else {
      if (!uncachedActions) uncachedActions = [];
      uncachedActions.push(action);
    }
  }
  if (!uncachedActions) {
    // 100% cache hit: skip SQLite schema pinning and emit directly.
    const out: Array<Record<string, unknown>> = [];
    for (let i = 0; i < len; i += 1) {
      emitCachedSharedEntry(out, cachedEntries[i]!, readOnly, workBasis);
    }
    return out;
  }

  return withPinnedDbSchema(store.db, () => {
    const normOpts: DeliverablePathNormOptions | undefined = opts?.workPathAliases
      ? { aliases: opts.workPathAliases }
      : undefined;
    const cache = prefetchSyncBatch(store, uncachedActions!, normOpts, sharedProjection);
    if (expectedDbEpoch) {
      const postHydrateEpoch = snapshotSyncEpoch(store);
      if (postHydrateEpoch.dbEpoch !== expectedDbEpoch) {
        throw new SyncEpochChangedError(postHydrateEpoch);
      }
    }
    cache.workBasis = workBasis;
    for (const [id, actor] of cache.actors) sharedProjection.actors.set(id, freezeDeep(actor));
    for (const [id, state] of cache.actorRuntimeStates) sharedProjection.actorRuntimeStates.set(id, freezeDeep(state));
    sharedProjection.expiresAt = Math.min(sharedProjection.expiresAt, cache.expiresAt);
    const emittedIssueIds = readOnly ? null : new Set<string>();
    const out: Array<Record<string, unknown>> = [];
    for (let i = 0; i < len; i += 1) {
      const action = actions[i]!;
      const shared = cachedEntries[i];
      if (shared) {
        emitCachedSharedEntry(out, shared, readOnly, workBasis);
        continue;
      }
      if (isReleaseCanarySyncAction(action, cache)) {
        storeSharedSyncProjection(sharedProjection, action, { skipped: true });
        continue;
      }
      const projected = toCompatSyncActionWithCache(cache, action);
      const actor = projected.entityType === 'actor' && projected.op === 'upsert'
        ? cache.actors.get(action.entity_id)
        : undefined;
      if (actor) {
        // Only cache the envelope fields for actor actions; `payload` is rebuilt
        // from the frozen actor/runtime inputs when a WorkBasis target is needed.
        const header: Record<string, unknown> = {
          seq: projected.seq,
          ts: projected.ts,
          entityType: projected.entityType,
          entityId: projected.entityId,
          op: projected.op,
          ...(projected.clientMutationId !== undefined ? { clientMutationId: projected.clientMutationId } : {}),
        };
        const actorStaticValue = readOnly && !workBasis ? freezeDeep(projected) : undefined;
        storeSharedSyncProjection(sharedProjection, action, {
          value: header,
          actor,
          actorRuntimeState: cache.actorRuntimeStates.get(actor.id) ?? null,
          actorActiveTurnStartedAt: cache.activeTurnStartedAtByActor.get(actor.id) ?? null,
          actorPayload: asObj(action.payload),
          ...(actorStaticValue ? { actorStaticValue } : {}),
        });
        out.push(workBasis || readOnly ? projected : cloneForCache(projected));
      } else if (readOnly) {
        const frozen = freezeDeep(projected);
        storeSharedSyncProjection(sharedProjection, action, { value: frozen });
        out.push(frozen);
      } else {
        const cachedValue = freezeCacheValue(projected);
        storeSharedSyncProjection(sharedProjection, action, { value: cachedValue });
        if (projected.entityType === 'issue' && projected.op === 'upsert') {
          const issueId = String(projected.entityId);
          if (emittedIssueIds!.has(issueId)) {
            out.push(cloneForCache(projected));
          } else {
            emittedIssueIds!.add(issueId);
            out.push(projected);
          }
        } else {
          out.push(projected);
        }
      }
    }
    return out;
  });
}

export function buildCompatSyncResponse(
  store: GatewayRoStore,
  since: number,
  limit: number,
  opts?: CompatOptions,
): Record<string, unknown> {
  return withPinnedDbSchema(store.db, () => {
    let nextSnapshot = snapshotSyncEpoch(store);
    let lastSnapshot = nextSnapshot;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const snapshot = nextSnapshot;
      lastSnapshot = snapshot;
      const page = store.getSync(since, limit);
      let actions: Array<Record<string, unknown>>;
      if (page.actions.length === 0) {
        actions = [];
      } else {
        try {
          actions = toCompatSyncActions(store, page.actions, {
            ...opts,
            expectedDbEpoch: snapshot.dbEpoch,
          });
        } catch (error) {
          if (error instanceof SyncEpochChangedError) {
            clearSyncProjectionCache(store);
            nextSnapshot = { epoch: error.oldEpoch, dbEpoch: error.oldDbEpoch };
            continue;
          }
          throw error;
        }
      }
      const minSeq = getSyncMinSeq(store);
      const afterMinSeq = snapshotSyncEpoch(store);
      if (!sameSyncEpoch(snapshot, afterMinSeq)) {
        clearSyncProjectionCache(store);
        nextSnapshot = afterMinSeq;
        continue;
      }
      return {
        ...snapshot,
        minSeq,
        seq: page.seq,
        hasMore: page.hasMore,
        actions,
      };
    }
    clearSyncProjectionCache(store);
    throw new SyncEpochChangedError(lastSnapshot);
  });
}
