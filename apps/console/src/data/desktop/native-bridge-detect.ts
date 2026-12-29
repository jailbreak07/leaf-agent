/**
 * Native Desktop Host Bridge detection for Tauri v2 (`window.__TAURI__`) and
 * an injected shell bridge (`window.__LEAF_DESKTOP_BRIDGE__`).
 */
import type { LeafDesktopHostBridge } from "./contracts.ts";
import { createInvokeHostBridge, type InvokeFn, type ListenFn } from "./invoke-bridge.ts";

type NativeBridge = LeafDesktopHostBridge & { subscribeWake?: (listener: () => void) => () => void };

function wakeSubscription(listen?: ListenFn): NativeBridge["subscribeWake"] {
	if (!listen) return;
	return listener => {
		let disposed = false;
		try {
			const ready = Promise.resolve(listen("leaf-desktop-wake", () => { if (!disposed) listener(); })).catch(() => undefined);
			return () => { disposed = true; void ready.then(off => off?.()).catch(() => undefined); };
		} catch { return () => {}; }
	};
}

/** Detect an injected native Desktop Host Bridge (Tauri v2 or an injected shell bridge). */
export function detectNativeDesktopHostBridge(): NativeBridge | null {
	if (typeof globalThis === "undefined") return null;
	const g = globalThis as Record<string, unknown>;

	// 1. Direct bridge injected by native host shell
	const direct = g.__LEAF_DESKTOP_BRIDGE__;
	if (direct && typeof direct === "object") {
		const candidate = direct as Partial<NativeBridge> & { invoke?: InvokeFn; listen?: ListenFn };
		if (typeof candidate.scanLocalTools === "function" && typeof candidate.getCapabilityConfig === "function") {
			return candidate as NativeBridge;
		}
		if (typeof candidate.invoke === "function") {
			const listen = typeof candidate.listen === "function" ? candidate.listen.bind(candidate) : undefined;
			return { ...createInvokeHostBridge({ kind: "mac_helper", invoke: candidate.invoke, listen }), subscribeWake: wakeSubscription(listen) };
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
		return { ...createInvokeHostBridge({ kind: "tauri", invoke, listen }), subscribeWake: wakeSubscription(listen) };
	}

	return null;
}
