/**
 * Native Desktop Host Bridge detection for Tauri v2 (`window.__TAURI__`) and
 * an injected shell bridge (`window.__LEAF_DESKTOP_BRIDGE__`).
 */
import type { LeafDesktopHostBridge } from "./contracts.ts";
import type { InvokeHostBridgeOptions, InvokeFn, ListenFn } from "./invoke-bridge.ts";

type NativeBridge = LeafDesktopHostBridge & { subscribeWake?: (listener: () => void) => () => void };

// Sync needs the wake listener immediately, even before the settings
// and notifications chunks load the full command adapter and validators.
export function subscribeDesktopWake(listener: () => void): (() => void) | undefined {
	const transport = detectNativeTransport();
	if (!transport) return;
	if ("bridge" in transport) return transport.bridge.subscribeWake?.(listener);
	const { listen } = transport;
	if (!listen) return;
	let disposed = false;
	try {
		const ready = Promise.resolve(listen("leaf-desktop-wake", () => { if (!disposed) listener(); })).catch(() => undefined);
		return () => { disposed = true; void ready.then(off => off?.()).catch(() => undefined); };
	} catch { return () => {}; }
}

/** Detect an injected native Desktop Host Bridge (Tauri v2 or an injected shell bridge). */
export function detectNativeTransport(): { bridge: NativeBridge } | InvokeHostBridgeOptions | null {
	if (typeof globalThis === "undefined") return null;
	const g = globalThis as Record<string, unknown>;

	// 1. Direct bridge injected by native host shell
	const direct = g.__LEAF_DESKTOP_BRIDGE__;
	if (direct && typeof direct === "object") {
		const candidate = direct as Partial<NativeBridge> & { invoke?: InvokeFn; listen?: ListenFn };
		if (typeof candidate.scanLocalTools === "function" && typeof candidate.getCapabilityConfig === "function") {
			return { bridge: candidate as NativeBridge };
		}
		if (typeof candidate.invoke === "function") {
			const listen = typeof candidate.listen === "function" ? candidate.listen.bind(candidate) : undefined;
			return { kind: "mac_helper", invoke: candidate.invoke, listen };
		}
	}

	// 2. Tauri v2 global IPC (`__TAURI__.core.invoke` + `__TAURI__.event.listen` or `__TAURI_INTERNALS__.invoke`)
	const tauri = g.__TAURI__ as
		| {
				core?: { invoke?: InvokeFn };
				event?: { listen?: (ch: string, cb: (e: { payload: unknown }) => void) => Promise<() => void> };
		  }
		| undefined;
	const tauriInternals = g.__TAURI_INTERNALS__ as { invoke?: InvokeFn } | undefined;
	const invoke = tauri?.core?.invoke ?? tauriInternals?.invoke;
	if (typeof invoke === "function") {
		const listen: ListenFn | undefined = tauri?.event?.listen
			? (channel, handler) => tauri.event!.listen!(channel, (ev) => handler(ev?.payload))
			: undefined;
		return { kind: "tauri", invoke, listen };
	}

	return null;
}
