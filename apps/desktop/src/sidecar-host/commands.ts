import { HostBridgeError, type CapabilityConfigPatch, type PanicSource, type QuickDispatchOpenRequest } from '../../../../packages/platform/src/desktop-contracts/contracts.ts';
import { HOST_BRIDGE_COMMANDS } from '../../../../packages/platform/src/desktop-contracts/invoke-bridge.ts';
import { sanitizeFreeText } from '../redact.ts';
const isPlainRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export async function invokeCommand(host: any, command: string, args?: Record<string, unknown>): Promise<unknown> {
  const C = HOST_BRIDGE_COMMANDS;
  const unwrap = (key: string): unknown => args === undefined ? undefined : !isPlainRecord(args) ? args : Object.hasOwn(args, key) ? args[key] : args;
  switch (command) {
    case C.scanLocalTools: { const raw = args === undefined ? undefined : unwrap('opts'); const quick = isPlainRecord(raw) && typeof raw.quick === 'boolean' ? raw.quick : undefined; return host.scanLocalTools(quick !== undefined ? { quick } : undefined); }
    case C.getCapabilityConfig: return host.getCapabilityConfig();
    case C.saveCapabilityConfig: return host.saveCapabilityConfig(unwrap('patch') as CapabilityConfigPatch);
    case C.pauseNode: return host.pauseNode(unwrap('request') as { paused: boolean });
    case C.panicStop: return host.panicStop(unwrap('request') as { source: PanicSource });
    case C.getNodeStatus: return host.getNodeStatus();
    case C.openQuickDispatch: return host.openQuickDispatch(unwrap('request') as QuickDispatchOpenRequest);
    default: throw new HostBridgeError('not_found', `未知的桌面宿主命令：${sanitizeFreeText(String(command))}`);
  }
}
