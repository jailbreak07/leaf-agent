import { DESKTOP_UI_CONTRACT_VERSION, type LeafDesktopHostBridge, type NodeScanSnapshot } from "@/data/desktop/contracts.ts";
import { createMockHostBridge } from "./mock-bridge.ts";

export function createLiveTauriBridge(
	overrides: Partial<LeafDesktopHostBridge> = {},
): { bridge: LeafDesktopHostBridge; mock: ReturnType<typeof createMockHostBridge> } {
	const mock = createMockHostBridge({ latencyMs: 0 });
	const bridge: LeafDesktopHostBridge = {
		kind: "tauri",
		scanLocalTools: mock.scanLocalTools,
		getCapabilityConfig: mock.getCapabilityConfig,
		saveCapabilityConfig: mock.saveCapabilityConfig,
		pauseNode: mock.pauseNode,
		panicStop: mock.panicStop,
		getNodeStatus: mock.getNodeStatus,
		openQuickDispatch: mock.openQuickDispatch,
		subscribe: mock.subscribe,
		...overrides,
	};
	return { bridge, mock };
}

export function makeScanSnapshot(overrides: Partial<NodeScanSnapshot> = {}): NodeScanSnapshot {
	return {
		contractVersion: DESKTOP_UI_CONTRACT_VERSION,
		nodeId: "node-test",
		nodeName: "Test Mac",
		platform: "macos",
		scannedAt: "2026-12-19T10:00:00.000Z",
		scanLatencyMs: 12,
		codingClis: [],
		localModels: [],
		secretsUploaded: 0,
		warnings: [],
		...overrides,
	};
}
