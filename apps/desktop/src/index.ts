/** Node 24 desktop sidecar and host bridge. */
export {
  HostBridgeError,
  type CapabilityConfig,
  type HostBridgeEvent,
  type WindowCraftState,
} from '../../../packages/platform/src/desktop-contracts/contracts.ts';

export { HOST_BRIDGE_COMMANDS } from '../../../packages/platform/src/desktop-contracts/invoke-bridge.ts';

export {
  resolveDesktopIpcEndpoint,
  validateWindowsNamedPipeAddress,
} from '../../../packages/platform/src/index.ts';

export { DesktopSidecarHost } from './sidecar-host.ts';

export {
  DesktopNodeWssSupervisor,
  createSidecarWssSupervisorFromEnv,
} from './node-wss-supervisor.ts';

export {
  DesktopIpcClient,
  DesktopIpcServer,
  SIDECAR_SHELL_METHODS,
} from './ipc-transport.ts';

export { type DesktopUpdateStatus } from './lifecycle.ts';

export { REDACTION_MARK, redactOutboundPayload } from './redact.ts';
