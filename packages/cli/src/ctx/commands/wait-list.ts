// Command compatibility facade. Implementations live in cohesive submodules.
export {
  computeWaitPollDelayMs,
  WAIT_POLL_BACKOFF_MS,
  formatWaitDetail,
  formatWaitLine,
  mapRawActorWaitRow,
  normalizeWaitSpecArg,
  queryActorWaitById,
  queryActorWaits,
  type QueryActorWaitsOptions,
  type RawActorWaitRow,
  type WaitListItem,
} from './wait-list/core.ts';
export { cmdWait } from './wait-list/command.ts';
export { cmdWaitList } from './wait-list/list.ts';
export { cmdBgExtend, cmdBgList, cmdBgStatus, killBgTask } from './wait-list/background.ts';
