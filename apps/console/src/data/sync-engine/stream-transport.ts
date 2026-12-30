/** SSE stream lifecycle, heartbeat watchdog, gap catch-up loops, and reconnect backoff scheduling. */
import type { UiSnapshot } from "@leaf/platform/ui-prefs";
import type { ConnectionStatus, LiveEvent, SyncAction } from "../../core/protocol/types.ts";
import { recordRumSseDisconnect, recordRumSseOpen, type SseCause } from "../../core/telemetry/rum.ts";
import { resolveApiUrl } from "../api.ts";
import type { LiveLaneStore } from "../live-lane.ts";
import type { AutopilotSnapshot, SyncStore } from "../sync-store.ts";
import { posMs, syncProgress, type CatchUpResult, type EventSourceLike, type SyncBusMsg, type TabRole } from "./contracts.ts";

export interface StreamTransportHost {
	readonly store: SyncStore;
	readonly live: LiveLaneStore;
	readonly baseBackoffMs: number;
	readonly maxBackoffMs: number;
	readonly heartbeatTimeoutMs: number;
	readonly createEventSource: (url: string) => EventSourceLike;
	readonly isRunning: () => boolean;
	readonly isAuthed: () => boolean;
	readonly getRole: () => TabRole;
	readonly getLeaderSeq: () => number;
	readonly hasCatchUpPromise: () => boolean;
	readonly bumpRecoverGen: () => number;
	readonly emitBus: (type: SyncBusMsg["type"], extra?: Record<string, unknown>) => void;
	readonly setAndBroadcastStatus: (status: ConnectionStatus) => void;
	readonly announceLeader: () => void;
	readonly syncUi: (snapshot?: Partial<UiSnapshot>) => void;
	readonly onSettingsUpdated: (relay: boolean) => void;
	readonly workspaceChanged: (dbEpoch?: string) => void;
	readonly flushLive: () => void;
	readonly queueLive: (event: LiveEvent) => void;
	readonly applyLiveEvent: (event: LiveEvent) => void;
	readonly handleSyncBatch: (actions: readonly SyncAction[]) => number;
	readonly resetAndResync: () => Promise<unknown>;
	readonly catchUpDelta: () => Promise<CatchUpResult>;
	readonly runRecovery: (gen: number) => Promise<void>;
}

export class StreamTransport {
	readonly #host: StreamTransportHost;
	#attempt = 0;
	#hasOpenedStream = false;
	#highestSeenSseSeq = 0;
	#lastFrameAt = 0;
	#gapCatchUpSource: EventSourceLike | null = null;
	#stream: EventSourceLike | null = null;
	#streamTag = "";
	#reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	#heartbeatTimer: ReturnType<typeof setInterval> | null = null;
	#followerGapGen = 0;
	#followerCatchingUp = false;
	#pendingRetryAfterMs = 0;

	constructor(host: StreamTransportHost) {
		this.#host = host;
	}

	get hasStream(): boolean { return this.#stream !== null; }
	get streamTag(): string { return this.#streamTag; }
	get lastFrameAt(): number { return this.#lastFrameAt; }
	get attempt(): number { return this.#attempt; }
	get hasReconnectTimer(): boolean { return this.#reconnectTimer !== null; }

	touchFrameActivity(): void { this.#lastFrameAt = Date.now(); }
	resetAttempt(): void { this.#attempt = 0; }
	resetPendingRetryAfter(): void { this.#pendingRetryAfterMs = 0; }
	resetHighestSeenSeq(): void { this.#highestSeenSseSeq = 0; }
	clearStreamTag(): void { this.#streamTag = ""; }
	resetLifecycleFlags(): void {
		this.#hasOpenedStream = false;
		this.#streamTag = "";
		this.#pendingRetryAfterMs = 0;
	}

	isFrameStale(): boolean {
		return this.#lastFrameAt > 0 && this.#host.heartbeatTimeoutMs > 0 && Date.now() - this.#lastFrameAt >= this.#host.heartbeatTimeoutMs;
	}

	hasOpenOwnStream(): boolean {
		return this.#stream !== null && this.#host.store.getConnectionStatus() === "open" && !this.isFrameStale();
	}

	computeBackoffMs(attempt: number): number {
		return Math.min(this.#host.maxBackoffMs, this.#host.baseBackoffMs * 2 ** Math.min(attempt, 10));
	}

	noteRateLimit(ms?: number): void {
		if (typeof ms === "number" && ms > 0) {
			this.#pendingRetryAfterMs = Math.max(this.#pendingRetryAfterMs, Math.min(ms, 120_000));
		}
	}

	openStream(): void {
		if (this.#host.getRole() === "follower") return;
		this.#host.bumpRecoverGen();
		this.clearReconnectTimer();
		this.closeStream();
		this.#highestSeenSseSeq = 0;
		const status = this.#host.store.getConnectionStatus();
		const reconnecting = this.#hasOpenedStream || status === "reconnecting" || status === "resetting";
		if (this.#hasOpenedStream) this.#host.live.onStreamReconnect();
		this.#hasOpenedStream = true;

		let source: EventSourceLike;
		// A delayed RUM batch must still identify the exact connection that closed.
		this.#streamTag = Math.random().toString(36).slice(2, 14).padEnd(10, "0");
		try {
			source = this.#host.createEventSource(
				resolveApiUrl(`/api/sync/stream?${this.#host.store.syncQuery}&batch=1&liveBatch=1&streamTag=${this.#streamTag}`),
			);
		} catch {
			recordRumSseDisconnect();
			this.scheduleReconnect();
			return;
		}
		this.#stream = source;
		this.#noteFrameActivity(source);

		source.onopen = () => {
			if (this.#stream !== source) return;
			this.#attempt = 0;
			this.#noteFrameActivity(source);
			recordRumSseOpen();
			this.#host.syncUi();
			if (reconnecting) this.#host.onSettingsUpdated(true);
			this.#host.setAndBroadcastStatus("open");
			if (this.#host.getRole() === "leader") this.#host.announceLeader();
		};
		source.onerror = () => {
			if (this.#stream !== source) return;
			// Native EventSource reports CONNECTING/CLOSED for a dropped stream.
			// Do not wait for the heartbeat watchdog when the transport already
			// told us it is gone. Test doubles may omit readyState, so those still
			// follow the same immediate recovery path.
			if (source.readyState === undefined || source.readyState !== 1) this.disconnectAndReconnect("transport");
		};
		const onFrame = (type: string, handler: (ev: { data?: string }) => void) =>
			source.addEventListener(type, (ev) => {
				if (this.#stream === source) {
					this.#noteFrameActivity(source);
					handler(ev);
				}
			});
		const onJsonEvent = <T,>(type: string, handler: (data: T) => void) =>
			onFrame(type, ({ data }) => {
				if (data) {
					try { handler(JSON.parse(data) as T); } catch { /* Ignore malformed frame */ }
				}
			});

		onFrame("server_drain", () => this.disconnectAndReconnect("server_drain"));
		onFrame("ping", () => { if (this.#host.getRole() === "leader") this.#host.emitBus("ping"); });
		onJsonEvent<UiSnapshot>("ui_prefs", (snapshot) => {
			this.#host.syncUi(snapshot);
			this.#host.emitBus("ui_prefs", { snapshot });
		});
		onFrame("settings_updated", () => this.#host.onSettingsUpdated(true));
		onJsonEvent<AutopilotSnapshot>("autopilot_updated", (autopilot) => {
			this.#host.store.setAutopilot(autopilot);
			this.#host.emitBus("autopilot_updated", { status: autopilot });
		});
		onJsonEvent<{ dbEpoch: string }>("db_epoch", ({ dbEpoch }) => this.#host.workspaceChanged(dbEpoch));
		const onSync = (actions: SyncAction[]) => {
			if (!Array.isArray(actions) || actions.length === 0) return;
			this.#host.flushLive(); // Keep durable updates behind earlier live frames.
			const [gap, maxSeq] = syncProgress(actions, this.#host.store.appliedSeq);
			if (this.#host.getRole() === "leader") {
				this.#host.emitBus(
					actions.length === 1 ? "sync" : "sync_batch",
					actions.length === 1 ? { action: actions[0]! } : { actions },
				);
			}
			this.#highestSeenSseSeq = Math.max(this.#highestSeenSseSeq, maxSeq);
			if (gap) void this.#triggerSseGapCatchUp(source);
			else this.#host.handleSyncBatch(actions);
		};
		onJsonEvent<SyncAction>("sync", (action) => onSync([action]));
		onJsonEvent<SyncAction[]>("sync_batch", onSync);
		onFrame("reset", () => void this.#host.resetAndResync());
		const onLive = (liveEvent: LiveEvent) => {
			if (!liveEvent?.actorId || !liveEvent.kind) return;
			if (this.#host.getRole() === "leader") this.#host.queueLive(liveEvent);
			this.#host.applyLiveEvent(liveEvent);
		};
		onJsonEvent<LiveEvent>("live", onLive);
		onJsonEvent<LiveEvent[]>("live_batch", (events) => { if (Array.isArray(events)) events.forEach(onLive); });
	}

	#noteFrameActivity(source: EventSourceLike): void {
		this.#lastFrameAt = Date.now();
		if (this.#heartbeatTimer !== null || !posMs(this.#host.heartbeatTimeoutMs)) return;
		const intervalMs = Math.max(1, Math.min(2_000, Math.floor(this.#host.heartbeatTimeoutMs / 5)));
		this.#heartbeatTimer = setInterval(() => {
			if (this.#stream !== source || !this.#host.isRunning() || !this.#host.isAuthed()) return;
			if (Date.now() - this.#lastFrameAt >= this.#host.heartbeatTimeoutMs) {
				this.disconnectAndReconnect("heartbeat_timeout");
			}
		}, intervalMs);
	}

	async triggerFollowerGapCatchUp(): Promise<void> {
		if (this.#followerCatchingUp) return;
		const gen = ++this.#followerGapGen;
		this.#followerCatchingUp = true;
		try {
			let retriedJoin = false;
			while (
				gen === this.#followerGapGen &&
				this.#host.isRunning() &&
				this.#host.isAuthed() &&
				this.#host.getRole() === "follower" &&
				this.#host.store.epoch &&
				this.#host.getLeaderSeq() > this.#host.store.appliedSeq
			) {
				const seqBefore = this.#host.store.appliedSeq;
				const joined = this.#host.hasCatchUpPromise();
				if ((await this.#host.catchUpDelta()) !== "ok") return;
				if (this.#host.store.appliedSeq > seqBefore) {
					retriedJoin = false;
					continue;
				}
				if (joined && !retriedJoin) {
					retriedJoin = true;
					continue;
				}
				return;
			}
		} finally {
			if (gen === this.#followerGapGen) this.#followerCatchingUp = false;
		}
	}

	async #triggerSseGapCatchUp(source: EventSourceLike): Promise<void> {
		if (this.#gapCatchUpSource === source) return;
		this.#gapCatchUpSource = source;
		try {
			let retriedJoin = false;
			while (this.#host.isRunning() && this.#host.isAuthed() && this.#stream === source) {
				const seqBefore = this.#host.store.appliedSeq;
				const joined = this.#host.hasCatchUpPromise();
				const result = await this.#host.catchUpDelta();
				if (this.#stream !== source || !this.#host.isRunning() || !this.#host.isAuthed()) return;
				if (result === "error") {
					this.disconnectAndReconnect();
					return;
				}
				if (result !== "ok" || this.#highestSeenSseSeq <= this.#host.store.appliedSeq) return;
				if (this.#host.store.appliedSeq > seqBefore) {
					retriedJoin = false;
					continue;
				}
				if (joined && !retriedJoin) {
					retriedJoin = true;
					continue;
				}
				this.disconnectAndReconnect();
				return;
			}
		} finally {
			if (this.#gapCatchUpSource === source) this.#gapCatchUpSource = null;
		}
	}

	scheduleReconnect(): void {
		if (!this.#host.isRunning() || !this.#host.isAuthed()) return;
		this.clearReconnectTimer();
		const delay = Math.max(this.computeBackoffMs(this.#attempt++), this.#pendingRetryAfterMs);
		this.#pendingRetryAfterMs = 0;
		this.#host.setAndBroadcastStatus("reconnecting");
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = null;
			if (this.#host.isRunning() && this.#host.isAuthed()) void this.#host.runRecovery(this.#host.bumpRecoverGen());
		}, delay);
	}

	disconnectAndReconnect(cause?: SseCause): void {
		recordRumSseDisconnect(this.#streamTag, cause);
		this.closeStream();
		if (this.#host.isRunning() && this.#host.isAuthed()) this.scheduleReconnect();
	}

	resetFollowerGap(): void {
		this.#followerGapGen += 1;
		this.#followerCatchingUp = false;
	}

	teardown(): void {
		this.resetFollowerGap();
		this.clearReconnectTimer();
		this.closeStream();
		this.#highestSeenSseSeq = 0;
		this.#gapCatchUpSource = null;
	}

	closeStream(): void {
		if (this.#heartbeatTimer !== null) {
			clearInterval(this.#heartbeatTimer);
			this.#heartbeatTimer = null;
		}
		if (this.#stream) {
			this.#stream.close();
			this.#stream = null;
		}
	}

	clearReconnectTimer(): void {
		if (this.#reconnectTimer !== null) {
			clearTimeout(this.#reconnectTimer);
			this.#reconnectTimer = null;
		}
	}
}
