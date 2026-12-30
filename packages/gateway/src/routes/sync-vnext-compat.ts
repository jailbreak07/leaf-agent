export type { SyncLiveEvent } from './sync-vnext-compat/types.ts';
export {
  SyncEpochChangedError,
  checkSyncResetRequired,
  clearSyncProjectionCache,
  getSyncEpoch,
  getSyncMinSeq,
  getSyncProjectionExpiresAt,
  normalizeLiveEvent,
  resetSyncEpoch,
} from './sync-vnext-compat/epoch-cache.ts';
export { buildCompatBootstrap } from './sync-vnext-compat/bootstrap.ts';
export { buildCompatSyncResponse, toCompatSyncActions } from './sync-vnext-compat/actions.ts';
