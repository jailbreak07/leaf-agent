export { KernelClient } from './transport.ts';
export type { KernelSyncActionEvent } from './rpc-dispatcher.ts';
export {
  DEFAULT_CAS_GC_INTERVAL_MS,
  type CasGcMetrics,
} from './server/background-maintenance.ts';
export type {
  KernelServerMetrics,
  KernelServerOptions,
} from './server/config-and-types.ts';
export { KernelServer } from './server/kernel-server.ts';
