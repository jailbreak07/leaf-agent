/** Browser/desktop lifecycle bindings and wake recovery coordination for SyncEngine. */
import type { ConnectionStatus } from "../../core/protocol/types.ts";
import { onUiEdit } from "../../core/state/ui-prefs.ts";
import { isLoopbackApiTarget } from "../../core/state/utils.ts";
import { recordRumSseDisconnect } from "../../core/telemetry/rum.ts";
import { subscribeDesktopWake } from "../desktop/native-transport.ts";
import type { SyncStore } from "../sync-store.ts";
import { EXPLICIT_SIGN_OUT_REASON, type CatchUpResult, type SyncBusMsg, type TabRole } from "./contracts.ts";

export interface SyncLifecycleHost {
	readonly store: SyncStore;
	readonly tabId: string;
	readonly isRunning: () => boolean;
	readonly isAuthed: () => boolean;
	readonly isPendingFullReset: () => boolean;
	readonly isForeignEpoch: (epoch?: string) => boolean;
	readonly getRole: () => TabRole;
	readonly getChannelName: () => string;
	readonly getLastFrameAt: () => number;
	readonly isFrameStale: () => boolean;
	readonly hasStream: () => boolean;
	readonly getStreamTag: () => string;
	readonly hasReconnectTimer: () => boolean;
	readonly hasResyncPromise: () => boolean;
	readonly hasCatchUpPromise: () => boolean;
	readonly getRecoverGen: () => number;
	readonly bumpRecoverGen: () => void;
	readonly resetFollowerGap: () => void;
	readonly closeStream: () => void;
	readonly clearReconnectTimer: () => void;
	readonly abortInflight: () => void;
	readonly resetAttempt: () => void;
	readonly setAndBroadcastStatus: (status: ConnectionStatus) => void;
	readonly emitBus: (type: SyncBusMsg["type"], extra?: Record<string, unknown>) => void;
	readonly syncUi: () => void;
	readonly markLeaderClosed: (clearIdentity: boolean) => void;
	readonly promoteToLeader: () => void;
	readonly resetLeaderWatchdog: () => void;
	readonly recoverNow: () => void;
	readonly resync: () => Promise<void>;
	readonly catchUpDelta: () => Promise<CatchUpResult>;
	readonly disconnectAndReconnect: () => void;
	readonly probeSessionOnWake: () => void;
	readonly signInLocal: (broadcast: boolean) => void;
	readonly signOutLocal: (reason: string | undefined, broadcast: boolean, clearUserData: boolean) => void;
}

function handleSyncWake(host: SyncLifecycleHost, reason: "force" | "visible" | "pageshow" | "focus"): void {
	if (!host.isRunning() || (typeof navigator !== "undefined" && navigator.onLine === false && !isLoopbackApiTarget())) return;
	if (!host.isAuthed()) {
		host.probeSessionOnWake();
		return;
	}
	if (reason === "focus") return;
	const lastFrameAt = host.getLastFrameAt();
	const silentMs = Date.now() - lastFrameAt;
	const stale = host.isFrameStale() || (lastFrameAt > 0 && silentMs >= 5_000);
	const leaderHeartbeatStale = lastFrameAt > 0 && silentMs > 2_500;
	const disconnected = host.hasReconnectTimer() || host.store.getConnectionStatus() !== "open";
	if (reason === "pageshow" && (host.hasResyncPromise() || (!disconnected && !stale))) return;
	if (reason === "force" || stale || (host.getRole() === "follower" && leaderHeartbeatStale)) host.abortInflight();
	if (host.getRole() === "follower") {
		host.resetAttempt();
		host.clearReconnectTimer();
		if (reason === "force" || stale || disconnected || leaderHeartbeatStale) {
			host.markLeaderClosed(stale || leaderHeartbeatStale);
			if (leaderHeartbeatStale) {
				host.promoteToLeader();
				return;
			}
			host.emitBus("hello");
			host.resetLeaderWatchdog();
		}
		void (host.store.epoch && !host.isPendingFullReset() ? host.catchUpDelta() : host.resync());
		return;
	}
	if (reason === "force" || disconnected || stale) {
		if (host.hasStream()) recordRumSseDisconnect(host.getStreamTag(), host.isFrameStale() ? "heartbeat_timeout" : "wake");
		host.resetAttempt();
		host.clearReconnectTimer();
		host.closeStream();
		host.recoverNow();
	} else if (host.store.epoch) {
		const gen = host.getRecoverGen();
		const joined = host.hasCatchUpPromise();
		const seqBefore = host.store.appliedSeq;
		const isFollower = () => host.getRole() === "follower";
		void host.catchUpDelta().then(async (res) => {
			if (gen !== host.getRecoverGen() || !host.isRunning() || !host.isAuthed() || isFollower()) return;
			const finalRes = res === "ok" && joined && host.store.appliedSeq <= seqBefore ? await host.catchUpDelta() : res;
			if (gen === host.getRecoverGen() && finalRes === "error" && host.isRunning() && host.isAuthed() && !isFollower()) {
				host.resetAttempt();
				host.disconnectAndReconnect();
			}
		});
	}
}

export function attachSyncLifecycle(host: SyncLifecycleHost): () => void {
	const cleanups: Array<() => void> = [];
	const on = (target: EventTarget | undefined, type: string, fn: (ev: Event) => void) => {
		if (target && typeof target.addEventListener === "function") {
			target.addEventListener(type, fn);
			cleanups.push(() => target.removeEventListener(type, fn));
		}
	};
	const win = typeof window !== "undefined" ? window : undefined;
	const doc = typeof document !== "undefined" ? document : undefined;
	on(win, "offline", () => {
		if (!host.isRunning() || !host.isAuthed() || isLoopbackApiTarget()) return;
		if (host.hasStream()) recordRumSseDisconnect(host.getStreamTag(), "offline");
		host.bumpRecoverGen();
		host.resetFollowerGap();
		host.closeStream();
		host.clearReconnectTimer();
		host.abortInflight();
		host.setAndBroadcastStatus("reconnecting");
	});
	const reconnect = () => handleSyncWake(host, "force");
	const flush = () => host.syncUi();
	on(win, "online", reconnect);
	cleanups.push(onUiEdit(flush));
	on(win, "online", flush);
	const unsubscribeWake = subscribeDesktopWake(reconnect);
	if (unsubscribeWake) cleanups.push(unsubscribeWake);
	on(doc, "visibilitychange", () => { if (doc?.visibilityState === "visible") handleSyncWake(host, "visible"); });
	on(win, "focus", () => { if (!host.isAuthed()) handleSyncWake(host, "focus"); });
	on(win, "pageshow", (ev) => handleSyncWake(host, (ev as PageTransitionEvent).persisted ? "force" : "pageshow"));
	const onUnload = () => { if (host.isAuthed()) host.emitBus("bye"); };
	on(win, "pagehide", onUnload);
	on(win, "beforeunload", onUnload);
	on(win, "storage", (ev) => {
		const se = ev as StorageEvent;
		if (!se.newValue || !host.isRunning()) return;
		const chName = host.getChannelName();
		if (se.key === `${chName}:logout` && host.isAuthed()) {
			try {
				const data = JSON.parse(se.newValue) as { from?: string; reason?: string; epoch?: string; clearUserData?: boolean };
				if (data?.from && data.from !== host.tabId && !host.isForeignEpoch(data.epoch)) {
					host.signOutLocal(data.reason, false, data.clearUserData ?? data.reason?.trim() === EXPLICIT_SIGN_OUT_REASON);
				}
			} catch { /* ignore */ }
		} else if (se.key === `${chName}:login` && !host.isAuthed()) {
			try {
				const data = JSON.parse(se.newValue) as { from?: string };
				if (data?.from && data.from !== host.tabId) host.signInLocal(false);
			} catch { /* ignore */ }
		}
	});
	return () => { for (const fn of cleanups) fn(); };
}
