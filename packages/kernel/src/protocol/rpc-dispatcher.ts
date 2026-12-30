// Extracted Kernel RPC switchboard routed from `KernelServer.handleRequest`.

export {
  readCommittedSyncActionsSince,
  type KernelSyncActionEvent,
  type RpcDispatcherDeps,
} from './rpc-dispatcher/dispatcher-context.ts';
export {
  getWakeupSubscriberCounts,
  unregisterWakeupSubscriberConn,
} from './rpc-dispatcher/wakeup-subscribers.ts';
export { dispatchKernelRequest } from './rpc-dispatcher/dispatch.ts';
