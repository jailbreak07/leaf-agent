import type { GatewayHostBridgeOptions } from "./gateway-host-bridge.ts";
import { type HostBridgeEvent, type LeafDesktopHostBridge } from "./contracts.ts";

export const DEFAULT_SSE_HEARTBEAT_TIMEOUT_MS = 37_500;
export const DEFAULT_SSE_WAKE_FOLLOWUP_DELAY_MS = 2_000;

export function createGatewayEvents(
	options: GatewayHostBridgeOptions,
	urlFor: (path: string) => string,
	requestJson: <T>(path: string, init?: { signal?: AbortSignal }) => Promise<T>,
	getCapabilityConfig: LeafDesktopHostBridge["getCapabilityConfig"],
) {
	const eventSourceCtor =
		options.eventSourceImpl === undefined
			? typeof EventSource !== "undefined"
				? EventSource
				: null
			: options.eventSourceImpl;
	const heartbeatTimeoutMs = options.sseHeartbeatTimeoutMs ?? DEFAULT_SSE_HEARTBEAT_TIMEOUT_MS;
	const wakeFollowUpDelayMs = options.wakeFollowUpDelayMs ?? DEFAULT_SSE_WAKE_FOLLOWUP_DELAY_MS;
	const listeners = new Set<(event: HostBridgeEvent) => void>();
	let sharedEventSource: EventSource | null = null;
	let sharedEventSourceOpened = false;
	let lastStreamActivityAt = 0;
	let streamGeneration = 0;
	let streamBootstrapping = false;
	let bootstrapAbort: AbortController | null = null;
	let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
	let wakeFollowUpTimer: ReturnType<typeof setTimeout> | null = null;
	let detachLifecycleListeners: (() => void) | null = null;
	let resetBackoffMs = 0;
	let bootstrapRetryDelayMs = 500;
	let configRefreshInFlight = false;
	let configRefreshQueued = false;
	const emit = (event: HostBridgeEvent) => {
		for (const l of [...listeners]) {
			try {
				l(event);
			} catch {
				// isolate subscriber exceptions
			}
		}
	};

	const clearReconnectTimer = () => {
		if (reconnectTimer !== null) {
			clearTimeout(reconnectTimer);
			reconnectTimer = null;
		}
	};

	const clearHeartbeatTimer = () => {
		if (heartbeatTimer !== null) {
			clearTimeout(heartbeatTimer);
			heartbeatTimer = null;
		}
	};

	const clearWakeFollowUpTimer = () => {
		if (wakeFollowUpTimer !== null) {
			clearTimeout(wakeFollowUpTimer);
			wakeFollowUpTimer = null;
		}
	};

	const isStreamStale = () =>
		heartbeatTimeoutMs > 0 &&
		Number.isFinite(heartbeatTimeoutMs) &&
		lastStreamActivityAt > 0 &&
		Date.now() - lastStreamActivityAt >= heartbeatTimeoutMs;

	const reconnectSyncStreamNow = (refreshOnConnect = true) => {
		if (!eventSourceCtor || listeners.size === 0) return;
		const nextGen = ++streamGeneration;
		streamBootstrapping = false;
		if (bootstrapAbort) {
			bootstrapAbort.abort();
			bootstrapAbort = null;
		}
		clearReconnectTimer();
		clearHeartbeatTimer();
		if (sharedEventSource) {
			sharedEventSource.close();
			sharedEventSource = null;
		}
		sharedEventSourceOpened = false;
		resetBackoffMs = 0;
		bootstrapRetryDelayMs = 500;
		void openBootstrappedSyncStream(nextGen, refreshOnConnect);
	};

	const armHeartbeatWatchdog = (gen: number, es: EventSource) => {
		lastStreamActivityAt = Date.now();
		clearHeartbeatTimer();
		if (heartbeatTimeoutMs > 0 && Number.isFinite(heartbeatTimeoutMs)) {
			heartbeatTimer = setTimeout(() => {
				heartbeatTimer = null;
				if (gen !== streamGeneration || sharedEventSource !== es || listeners.size === 0) return;
				reconnectSyncStreamNow(true);
			}, heartbeatTimeoutMs);
		}
	};

	const handleStreamWake = () => {
		if (!eventSourceCtor || listeners.size === 0) return;
		reconnectSyncStreamNow(true);
		clearWakeFollowUpTimer();
		if (wakeFollowUpDelayMs > 0 && Number.isFinite(wakeFollowUpDelayMs)) {
			// Under Clash TUN / Tailscale utun / virtual NICs, `navigator.onLine` stays `true` even while
			// physical Wi-Fi takes 1-3s after lid-open to re-associate (so no subsequent `online` event fires).
			// Re-probe once after 2s if the immediate wake reconnect has not established an open stream.
			wakeFollowUpTimer = setTimeout(() => {
				wakeFollowUpTimer = null;
				if (!eventSourceCtor || listeners.size === 0) return;
				const isHealthyOpenStream =
					sharedEventSource !== null &&
					(sharedEventSourceOpened ||
						(typeof sharedEventSource.readyState === "number"
							? sharedEventSource.readyState === 1
							: true));
				if (!isHealthyOpenStream) {
					reconnectSyncStreamNow(true);
				}
			}, wakeFollowUpDelayMs);
		}
	};

	const attachLifecycleListenersIfNeeded = () => {
		if (detachLifecycleListeners || !eventSourceCtor) return;
		const cleanups: Array<() => void> = [];
		const on = (target: EventTarget | undefined, type: string, fn: (ev: Event) => void) => {
			if (target && typeof target.addEventListener === "function") {
				target.addEventListener(type, fn);
				cleanups.push(() => target.removeEventListener(type, fn));
			}
		};
		const win = typeof window !== "undefined" ? window : undefined;
		const doc = typeof document !== "undefined" ? document : undefined;
		on(doc, "visibilitychange", () => {
			if (doc && (doc.visibilityState === "visible" || doc.hidden === false)) {
				handleStreamWake();
			}
		});
		on(win, "online", () => handleStreamWake());
		on(win, "leaf-desktop-wake", () => handleStreamWake());
		on(win, "pageshow", (ev) => {
			if ((ev as PageTransitionEvent)?.persisted || !sharedEventSource || isStreamStale()) {
				handleStreamWake();
			}
		});
		type Unlisten = () => void | Promise<void>;
		const tauri = (
			win as { __TAURI__?: { event?: { listen?: (name: string, fn: () => void) => Promise<Unlisten> } } } | undefined
		)?.__TAURI__;
		if (typeof tauri?.event?.listen === "function") {
			let disposed = false;
			const unlistenPromise = tauri.event
				.listen("leaf-desktop-wake", () => {
					if (!disposed) handleStreamWake();
				})
				.catch(() => undefined);
			cleanups.push(() => {
				disposed = true;
				void unlistenPromise.then((off) => off?.()).catch(() => undefined);
			});
		}
		detachLifecycleListeners = () => {
			for (const fn of cleanups) fn();
		};
	};

	const teardownSyncStream = () => {
		streamGeneration += 1;
		streamBootstrapping = false;
		if (bootstrapAbort) {
			bootstrapAbort.abort();
			bootstrapAbort = null;
		}
		clearReconnectTimer();
		clearHeartbeatTimer();
		clearWakeFollowUpTimer();
		if (detachLifecycleListeners) {
			detachLifecycleListeners();
			detachLifecycleListeners = null;
		}
		if (sharedEventSource) {
			sharedEventSource.close();
			sharedEventSource = null;
		}
		sharedEventSourceOpened = false;
		lastStreamActivityAt = 0;
		resetBackoffMs = 0;
		bootstrapRetryDelayMs = 500;
	};

	const scheduleConfigRefresh = () => {
		if (configRefreshInFlight) {
			configRefreshQueued = true;
			return;
		}
		configRefreshInFlight = true;
		const run = () => {
			configRefreshQueued = false;
			void getCapabilityConfig().then(
				(config) => {
					if (listeners.size > 0) emit({ type: "config", config });
				},
				() => undefined,
			).finally(() => {
				if (configRefreshQueued && listeners.size > 0) {
					run();
				} else {
					configRefreshInFlight = false;
				}
			});
		};
		run();
	};

	const scheduleStreamRetry = (refreshOnConnect = true) => {
		if (listeners.size === 0) return;
		const delay = bootstrapRetryDelayMs;
		bootstrapRetryDelayMs = Math.min(15_000, bootstrapRetryDelayMs * 2);
		clearReconnectTimer();
		const nextGen = ++streamGeneration;
		reconnectTimer = setTimeout(() => {
			reconnectTimer = null;
			if (nextGen === streamGeneration && listeners.size > 0 && !sharedEventSource && !streamBootstrapping) {
				void openBootstrappedSyncStream(nextGen, refreshOnConnect);
			}
		}, delay);
	};

	const openBootstrappedSyncStream = async (gen: number, refreshOnConnect = false) => {
		if (!eventSourceCtor || listeners.size === 0 || gen !== streamGeneration) return;
		streamBootstrapping = true;
		const abortCtrl = new AbortController();
		bootstrapAbort = abortCtrl;
		let seq = 0;
		let epoch = "";
		let dbEpoch = "";
		try {
			const boot = await requestJson<{ seq?: unknown; epoch?: unknown; dbEpoch?: unknown }>("/api/bootstrap", {
				signal: abortCtrl.signal,
			});
			if (bootstrapAbort === abortCtrl) {
				bootstrapAbort = null;
				streamBootstrapping = false;
			}
			if (gen !== streamGeneration || listeners.size === 0) return;
			seq = typeof boot.seq === "number" && Number.isFinite(boot.seq) && boot.seq >= 0 ? Math.floor(boot.seq) : 0;
			epoch = typeof boot.epoch === "string" ? boot.epoch.trim() : "";
			dbEpoch = typeof boot.dbEpoch === "string" ? boot.dbEpoch.trim() : "";
		} catch {
			if (bootstrapAbort === abortCtrl) {
				bootstrapAbort = null;
				streamBootstrapping = false;
			}
			if (gen !== streamGeneration || listeners.size === 0) return;
			scheduleStreamRetry(refreshOnConnect);
			return;
		}
		if (gen !== streamGeneration || listeners.size === 0 || sharedEventSource) return;

		const params = new URLSearchParams();
		params.set("since", String(seq));
		if (epoch) params.set("epoch", epoch);
		if (dbEpoch) params.set("dbEpoch", dbEpoch);
		const streamUrl = urlFor(`/api/sync/stream?${params.toString()}`);

		let es: EventSource | null = null;
		try {
			const activeEs = new eventSourceCtor(streamUrl, { withCredentials: true });
			es = activeEs;
			sharedEventSource = activeEs;
			sharedEventSourceOpened = false;
			armHeartbeatWatchdog(gen, activeEs);
			const onStreamAlive = () => {
				if (gen !== streamGeneration || sharedEventSource !== activeEs) return;
				sharedEventSourceOpened = true;
				resetBackoffMs = 0;
				bootstrapRetryDelayMs = 500;
				armHeartbeatWatchdog(gen, activeEs);
			};
			const onConfigUpdated = () => {
				if (gen !== streamGeneration || sharedEventSource !== activeEs) return;
				sharedEventSourceOpened = true;
				resetBackoffMs = 0;
				bootstrapRetryDelayMs = 500;
				armHeartbeatWatchdog(gen, activeEs);
				scheduleConfigRefresh();
			};
			const onStreamResetOrDbEpoch = () => {
				if (gen !== streamGeneration || sharedEventSource !== activeEs) return;
				// Close immediately so EventSource does not auto-reconnect with stale since/epoch/dbEpoch
				clearHeartbeatTimer();
				activeEs.close();
				sharedEventSource = null;
				sharedEventSourceOpened = false;
				scheduleConfigRefresh();
				if (listeners.size === 0) return;
				const delayMs = resetBackoffMs;
				resetBackoffMs = Math.min(5_000, resetBackoffMs === 0 ? 50 : resetBackoffMs * 2);
				clearReconnectTimer();
				const nextGen = ++streamGeneration;
				if (delayMs === 0) {
					void openBootstrappedSyncStream(nextGen, false);
				} else {
					reconnectTimer = setTimeout(() => {
						reconnectTimer = null;
						if (nextGen === streamGeneration && listeners.size > 0 && !sharedEventSource && !streamBootstrapping) {
							void openBootstrappedSyncStream(nextGen, false);
						}
					}, delayMs);
				}
			};
			const onStreamError = () => {
				if (gen !== streamGeneration || sharedEventSource !== activeEs) return;
				clearHeartbeatTimer();
				activeEs.close();
				sharedEventSource = null;
				sharedEventSourceOpened = false;
				scheduleStreamRetry(true);
			};
			activeEs.addEventListener("open", onStreamAlive);
			activeEs.addEventListener("ping", onStreamAlive);
			// Gateway sync/sync_batch frames carry issue/issueDep/actor/message entities only; keep heartbeat fresh without spurious config reloads.
			activeEs.addEventListener("sync", onStreamAlive);
			activeEs.addEventListener("sync_batch", onStreamAlive);
			// Settings, node pairing/revocation, and runtime pool mutations emit unsequenced settings_updated events.
			activeEs.addEventListener("settings_updated", onConfigUpdated);
			activeEs.addEventListener("db_epoch", onStreamResetOrDbEpoch);
			activeEs.addEventListener("reset", onStreamResetOrDbEpoch);
			activeEs.addEventListener("error", onStreamError);
			activeEs.onerror = onStreamError;
			if (refreshOnConnect) {
				scheduleConfigRefresh();
			}
		} catch {
			clearHeartbeatTimer();
			try {
				es?.close();
			} catch {
				// ignore close failure on partially constructed EventSource
			}
			if (sharedEventSource === es) {
				sharedEventSource = null;
				sharedEventSourceOpened = false;
			}
			if (gen === streamGeneration && listeners.size > 0) {
				scheduleStreamRetry(true);
			}
		}
	};

	// The inline runner treats desktop holds separately from software update drains.
	return {
		emit,
		subscribe(listener: (event: HostBridgeEvent) => void) {
			listeners.add(listener);
			if (eventSourceCtor) {
				attachLifecycleListenersIfNeeded();
				if (!sharedEventSource && !streamBootstrapping && reconnectTimer === null) {
					void openBootstrappedSyncStream(++streamGeneration);
				}
			}
			let active = true;
			return () => {
				if (!active) return;
				active = false;
				listeners.delete(listener);
				if (listeners.size === 0) {
					teardownSyncStream();
				}
			};
		},
	};
}
