import type { WireActor } from "@/core/protocol/types.ts";

type QuickDispatchUnlisten = () => void;
export interface QuickDispatchRequest { prefill?: string; }
export const TERMINAL_WORKER_STATUSES = new Set(["exited", "killed", "closed", "stopped"]);
export const isTerminalWorkerActor = (a?: Pick<WireActor, "kind" | "status"> | null): boolean => Boolean(a && a.kind === "worker" && TERMINAL_WORKER_STATUSES.has(a.status));
const HOST_EVENT_CHANNEL = "leaf-desktop://event";
export function subscribeQuickDispatchRequested(onRequest: (req: QuickDispatchRequest) => void): QuickDispatchUnlisten {
	if (typeof globalThis === "undefined") return () => {};
	const g = globalThis as Record<string, unknown>;
	const bridge = g.__LEAF_DESKTOP_BRIDGE__ as { subscribe?: (cb: (ev: unknown) => void) => QuickDispatchUnlisten; listen?: (ch: string, cb: (p: unknown) => void) => QuickDispatchUnlisten | Promise<QuickDispatchUnlisten> } | undefined;
	const tauriListen = (g.__TAURI__ as { event?: { listen?: (ch: string, cb: (ev: { payload?: unknown }) => void) => QuickDispatchUnlisten | Promise<QuickDispatchUnlisten> } } | undefined)?.event?.listen;
	let disposed = false, unlisten: QuickDispatchUnlisten | undefined;
	const handle = (raw: unknown) => {
		if (disposed || !raw || typeof raw !== "object") return;
		const ev = raw as { type?: unknown; request?: unknown };
		if (ev.type !== "quick_dispatch_requested") return;
		const req = ev.request && typeof ev.request === "object" ? (ev.request as { prefill?: unknown }) : null;
		onRequest(typeof req?.prefill === "string" ? { prefill: req.prefill } : {});
	};
	const bind = (res: QuickDispatchUnlisten | Promise<QuickDispatchUnlisten> | undefined) => {
		if (typeof res === "function") unlisten = res;
		else if (res && typeof res.then === "function") void res.then((off) => { if (typeof off === "function") { if (disposed) off(); else unlisten = off; } }).catch(() => undefined);
	};
	try {
		if (typeof bridge?.subscribe === "function") bind(bridge.subscribe(handle));
		else if (typeof bridge?.listen === "function") bind(bridge.listen(HOST_EVENT_CHANNEL, handle));
		else if (typeof tauriListen === "function") bind(tauriListen(HOST_EVENT_CHANNEL, (ev) => handle(ev && typeof ev === "object" && "payload" in ev ? ev.payload : ev)));
	} catch { /* ignore unavailable host listener */ }
	return () => { disposed = true; const fn = unlisten; unlisten = undefined; try { fn?.(); } catch { /* ignore */ } };
}
