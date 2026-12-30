/** Public IPC transport barrel. Runtime implementation is split by lifecycle domain. */
export * from './ipc-transport/server.ts';
export * from './ipc-transport/env.ts';

import { runSidecarMain } from './ipc-transport/startup.ts';
if (import.meta.main && !process.execArgv.some((arg) => ['-e', '--eval', '-p', '--print'].includes(arg))) {
  runSidecarMain();
}
export * from './ipc-transport/shutdown.ts';
