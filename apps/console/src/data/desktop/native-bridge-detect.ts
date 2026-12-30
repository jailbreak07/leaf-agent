import type { LeafDesktopHostBridge } from "./contracts.ts";
import { createInvokeHostBridge } from "./invoke-bridge.ts";
import { detectNativeTransport } from "./native-transport.ts";

export function detectNativeDesktopHostBridge(): LeafDesktopHostBridge | null {
	const transport = detectNativeTransport();
	if (!transport) return null;
	return "bridge" in transport ? transport.bridge : createInvokeHostBridge(transport);
}
