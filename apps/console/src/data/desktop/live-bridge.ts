/** Same-origin Gateway requests plus native OS and execution controls when available. */
import type { LeafDesktopHostBridge } from "./contracts.ts";
import { createGatewayHostBridge, type GatewayHostBridgeOptions } from "./gateway-host-bridge.ts";
import { detectNativeDesktopHostBridge } from "./native-bridge-detect.ts";

export {
	createGatewayHostBridge,
};

/**
 * Primary production entry point: automatically picks the native Tauri/Desktop Host Bridge
 * when running inside the desktop shell, otherwise binds to the real live Gateway HTTP/SSE bridge.
 * Never silently falls back to mock data.
 */
export function createAutoDesktopHostBridge(options: GatewayHostBridgeOptions = {}): LeafDesktopHostBridge {
	const native = detectNativeDesktopHostBridge();
	if (!native) return createGatewayHostBridge(options);
	if (native.listPairedNodes || native.createNodePairCode || native.joinHostAsNode) return native;

	const gateway = createGatewayHostBridge(options, native.scanLocalTools);
	return {
		...gateway,
		...native,
		scanLocalTools: gateway.scanLocalTools,
		async saveCapabilityConfig(patch) {
			if (!patch.imports) return native.saveCapabilityConfig(patch);
			const config = await gateway.saveCapabilityConfig({
				imports: patch.imports,
				switchToPrimaryCli: patch.switchToPrimaryCli,
			});
			return patch.desktopControl ? native.saveCapabilityConfig({ desktopControl: patch.desktopControl }) : config;
		},
	};
}
