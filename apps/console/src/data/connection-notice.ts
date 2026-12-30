import { useEffect, useSyncExternalStore } from "react";
import type { ConnectionStatus } from "../core/protocol/types.ts";
import { recordRumReconnectBanner } from "../core/telemetry/rum.ts";
import type { SyncStore } from "./sync-store.ts";

const recovering = (status: ConnectionStatus) => status === "reconnecting" || status === "resetting";
const browserOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;

// Keep transport state intact for the engine and followers. Only the notice
// bypasses reconnect grace when the browser explicitly goes offline.
export class ConnectionNotice {
	#status: ConnectionStatus = "idle";
	#grace: ReturnType<typeof setTimeout> | null = null;
	#bannerSeen = false;
	#offline = false;
	#watchers = 0;
	readonly #notify: () => void;

	constructor(notify: () => void) { this.#notify = notify; }
	get status(): ConnectionStatus { return this.#status; }
	snapshot = (): ConnectionStatus => {
		if (this.#status !== "auth_required" && (this.#offline || browserOffline())) return "offline";
		return this.#grace === null ? this.#status : "open";
	};

	#clearGrace(): void {
		if (this.#grace !== null) clearTimeout(this.#grace);
		this.#grace = null;
	}

	#onNetworkChange = (event?: Event): void => {
		const offline = event ? event.type === "offline" : browserOffline();
		if (this.#offline === offline) return;
		this.#offline = offline;
		if (offline) this.#clearGrace();
		this.#notify();
	};

	watchNetwork = () => {
		if (++this.#watchers === 1) {
			window.addEventListener("offline", this.#onNetworkChange);
			window.addEventListener("online", this.#onNetworkChange);
			this.#onNetworkChange();
		}
		return () => {
			if (--this.#watchers !== 0) return;
			window.removeEventListener("offline", this.#onNetworkChange);
			window.removeEventListener("online", this.#onNetworkChange);
			this.#offline = false;
		};
	};

	update(status: ConnectionStatus): void {
		const rec = recovering(status);
		if (this.#status === status) return;
		if (!rec || this.#offline || browserOffline()) {
			this.#clearGrace();
			this.#bannerSeen = false;
		} else if ((this.#status === "open" || this.#status === "connecting") && this.#grace === null) {
			this.#grace = setTimeout(() => { this.#grace = null; this.#notify(); }, 45_000);
		}
		this.#status = status;
		this.#notify();
	}

	noteVisible = (): void => {
		if (this.#bannerSeen || document.hidden || !recovering(this.snapshot())) return;
		this.#bannerSeen = true;
		recordRumReconnectBanner();
	};
}

export function useConnectionNotice(store: SyncStore, rendersBanner = true): ConnectionStatus {
	const { snapshot, noteVisible, watchNetwork } = store.connectionNotice;
	useEffect(watchNetwork, [watchNetwork]);
	const status = useSyncExternalStore(store.subscribe, snapshot, snapshot);
	useEffect(() => {
		if (!rendersBanner || !recovering(status)) return;
		noteVisible();
		document.addEventListener("visibilitychange", noteVisible);
		return () => document.removeEventListener("visibilitychange", noteVisible);
	}, [rendersBanner, status, noteVisible]);
	return status;
}
