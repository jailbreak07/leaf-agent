import { useEffect, useSyncExternalStore } from "react";
import type { ConnectionStatus } from "../core/protocol/types.ts";
import { recordRumReconnectBanner } from "../core/telemetry/rum.ts";
import type { SyncStore } from "./sync-store.ts";

const recovering = (status: ConnectionStatus) => status === "reconnecting" || status === "resetting";

// The engine and followers always see the raw status. Only the two warning
// surfaces share a grace period, including when a view mounts during a retry.
export class ConnectionNotice {
	#status: ConnectionStatus = "idle";
	#grace: ReturnType<typeof setTimeout> | null = null;
	#bannerSeen = false;
	readonly #notify: () => void;

	constructor(notify: () => void) { this.#notify = notify; }
	get status(): ConnectionStatus { return this.#status; }
	snapshot = (): ConnectionStatus => this.#grace === null ? this.#status : "open";

	update(status: ConnectionStatus): void {
		const rec = recovering(status);
		if (this.#status === status) return;
		if (!rec) {
			if (this.#grace !== null) clearTimeout(this.#grace);
			this.#grace = null;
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
	const { snapshot, noteVisible } = store.connectionNotice;
	const status = useSyncExternalStore(store.subscribe, snapshot, snapshot);
	useEffect(() => {
		if (!rendersBanner || !recovering(status)) return;
		noteVisible();
		document.addEventListener("visibilitychange", noteVisible);
		return () => document.removeEventListener("visibilitychange", noteVisible);
	}, [rendersBanner, status, noteVisible]);
	return status;
}
