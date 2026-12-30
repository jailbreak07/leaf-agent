// Resolve a client-side IPC address while applying the runtime resource guard.
// Kept separate from ipc-bind so lightweight clients do not load server locking code.

import { assertRuntimeResource } from './test-guard.ts';
import {
  resolveIpcEndpoint,
  type IpcRole,
} from './ipc-endpoint.ts';

export function resolveIpcClientAddress(
  explicit: string,
  role: IpcRole,
  options: { platform?: NodeJS.Platform; tmpDir?: string; cwd?: string } = {},
): string {
  assertRuntimeResource(explicit, 'socket', 'client');
  const { address } = resolveIpcEndpoint({ explicit, role, dataDir: options.cwd ?? process.cwd(), ...options });
  if (address !== explicit) assertRuntimeResource(address, 'socket', 'client');
  return address;
}
