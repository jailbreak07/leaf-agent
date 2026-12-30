/** App owns one sync lifecycle. Tabs share SSE via leader election when available.
 * Recover gaps via delta sync, reset on 410, and route live frames outside the durable sequence. */
import type { UiSnapshot } from "@leaf/platform/ui-prefs";
import type { ConnectionStatus, SyncAction } from "../core/protocol/types.ts";
import { resetWorkspaceDrafts, suspendWorkspaceDrafts } from "../core/state/draft-attachments.ts";
import { clearLocalBlobCache } from "../core/state/local-blob-cache.ts";
import { resetReadingMemory } from "../core/state/reading-memory.ts";
import { flushUi, hydrateUi } from "../core/state/ui-prefs.ts";
import { apiFetch, clearAuthRequiredHandler, setAuthRequiredHandler } from "./api.ts";
import { coldCache, type ColdCache } from "./cold-cache.ts";
import { liveLane, type LiveLaneStore } from "./live-lane.ts";
import { resetOwnerRailRuntime } from "./owner-rail.ts";
import { notifySettingsUpdated, refreshActiveRuntimeConfig } from "./runtime-config.ts";
import { syncStore, type SyncStore } from "./sync-store.ts";
import { applyLocalSignIn, applyLocalSignOut, AuthSessionProber, type AuthTransitionHost } from "./sync-engine/auth-session.ts";
import {
	DEFAULT_BASE_BACKOFF_MS,
	DEFAULT_HEARTBEAT_TIMEOUT_MS,
	DEFAULT_LEADER_HEARTBEAT_MS,
	DEFAULT_LEADER_TIMEOUT_MS,
	DEFAULT_MAX_BACKOFF_MS,
	DEFAULT_REQUEST_TIMEOUT_MS,
	EXPLICIT_SIGN_OUT_REASON,
	SESSION_EXPIRED_REASON,
	defaultEventSourceFactory,
	nextTabIdentity,
	posMs,
	resolveSyncChannelName,
	type CatchUpResult,
	type EventSourceLike,
	type SyncEngineDeps,
} from "./sync-engine/contracts.ts";
import { attachSyncLifecycle, type SyncLifecycleHost } from "./sync-engine/lifecycle.ts";
import { LiveLaneBridge } from "./sync-engine/live-lane-bridge.ts";
import { runCatchUpDelta, runResync, type RecoverySyncHost } from "./sync-engine/recovery-sync.ts";
import { StreamTransport } from "./sync-engine/stream-transport.ts";
import { SyncTabBus } from "./sync-engine/tab-bus.ts";

export { resolveSyncChannelName, SESSION_EXPIRED_REASON };
export type { EventSourceLike };

export class SyncEngine {
	readonly #store: SyncStore;
	readonly #live: LiveLaneStore;
	readonly #cache: ColdCache;
	readonly #fetchJson: Required<SyncEngineDeps>["fetchJson"];
	readonly #requestTimeoutMs: number;
	readonly #tabId: string;
	readonly #liveBridge: LiveLaneBridge;
	readonly #bus: SyncTabBus;
	readonly #transport: StreamTransport;
	readonly #authProber: AuthSessionProber;

	#running = false;
	#authed = true;
	#abortController: AbortController | null = null;
	#resyncPromise: Promise<void> | null = null;
	#catchUpPromise: Promise<CatchUpResult> | null = null;
	#authHandler: ((reason?: string) => void) | null = null;
	#detachLifecycle: (() => void) | null = null;
	#recoverGen = 0;
	#pendingFullReset: boolean | string = false;

	constructor(deps: SyncEngineDeps = {}) {
		this.#store = deps.store ?? syncStore;
		this.#live = deps.live ?? liveLane;
		this.#cache = deps.cache ?? coldCache;
		this.#fetchJson = deps.fetchJson ?? ((path, signal) => apiFetch(path, { signal }));
		const probeSession = deps.fetchJson
			? (signal?: AbortSignal) => deps.fetchJson!<{ signedIn?: boolean }>("/api/session", signal)
			: (signal?: AbortSignal) => apiFetch<{ signedIn?: boolean }>("/api/session", { reauth: false, signal });
		const createEventSource = deps.createEventSource ?? defaultEventSourceFactory;
		const createChannel =
			deps.createChannel ??
			((name) => (typeof window === "undefined" || typeof BroadcastChannel !== "function" ? null : new BroadcastChannel(name)));
		const baseBackoffMs = deps.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
		const maxBackoffMs = deps.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
		const heartbeatTimeoutMs = deps.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
		this.#requestTimeoutMs = deps.requestTimeoutMs ?? (posMs(heartbeatTimeoutMs) ? Math.min(heartbeatTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS) : 0);
		const leaderHeartbeatMs = deps.leaderHeartbeatMs ?? DEFAULT_LEADER_HEARTBEAT_MS;
		const leaderTimeoutMs = deps.leaderTimeoutMs ?? DEFAULT_LEADER_TIMEOUT_MS;
		const { tabId, claim } = nextTabIdentity();
		this.#tabId = tabId;

		this.#authProber = new AuthSessionProber(probeSession, this.#requestTimeoutMs);
		this.#liveBridge = new LiveLaneBridge({
			store: this.#store,
			live: this.#live,
			getRole: () => this.#bus.role,
			emitLiveBatch: (events) => this.#bus.emit("live_batch", { events }),
			emitLiveSnapshot: (events, to) => this.#bus.emit("live_snapshot", { ...(to ? { to } : {}), events }),
			catchUpDelta: () => this.catchUpDelta(),
		});
		this.#transport = new StreamTransport({
			store: this.#store, live: this.#live, baseBackoffMs, maxBackoffMs, heartbeatTimeoutMs, createEventSource,
			isRunning: () => this.#running, isAuthed: () => this.#authed, getRole: () => this.#bus.role,
			getLeaderSeq: () => this.#bus.leaderSeq, hasCatchUpPromise: () => Boolean(this.#catchUpPromise),
			bumpRecoverGen: () => ++this.#recoverGen, emitBus: (type, extra) => this.#bus.emit(type, extra),
			setAndBroadcastStatus: (status) => this.#setAndBroadcastStatus(status), announceLeader: () => this.#bus.announceLeader(),
			syncUi: (snapshot) => this.#syncUi(snapshot), onSettingsUpdated: (relay) => this.#onSettingsUpdated(relay),
			workspaceChanged: (dbEpoch) => this.workspaceChanged(dbEpoch), flushLive: () => this.#liveBridge.flush(),
			queueLive: (event) => this.#liveBridge.queue(event), applyLiveEvent: (event) => this.#liveBridge.applyLiveEvent(event),
			handleSyncBatch: (actions) => this.handleSyncBatch(actions), resetAndResync: () => this.#resetAndResync(),
			catchUpDelta: () => this.catchUpDelta(), runRecovery: (gen) => this.#runRecovery(gen),
		});
		this.#bus = new SyncTabBus({
			store: this.#store, live: this.#live, tabId, claim, explicitChannelName: deps.channelName,
			leaderHeartbeatMs, leaderTimeoutMs, createChannel,
			isRunning: () => this.#running, isAuthed: () => this.#authed, isPendingFullReset: () => Boolean(this.#pendingFullReset),
			isForeignEpoch: (epoch) => this.#isForeignEpoch(epoch), hasResyncPromise: () => this.#resyncPromise !== null,
			getLastFrameAt: () => this.#transport.lastFrameAt, touchFrameActivity: () => this.#transport.touchFrameActivity(),
			isFrameStale: () => this.#transport.isFrameStale(), hasOpenOwnStream: () => this.#transport.hasOpenOwnStream(),
			hasStream: () => this.#transport.hasStream, flushLive: (discard) => this.#liveBridge.flush(discard),
			queueLive: (event) => this.#liveBridge.queue(event), syncLiveStatusToStore: (event) => this.#liveBridge.syncLiveStatusToStore(event),
			broadcastLiveSnapshot: (to) => this.#liveBridge.broadcastLiveSnapshot(to), bumpRecoverGen: () => { this.#recoverGen += 1; },
			closeStream: () => this.#transport.closeStream(), clearReconnectTimer: () => this.#transport.clearReconnectTimer(),
			resetAttempt: () => this.#transport.resetAttempt(), resetFollowerGap: () => this.#transport.resetFollowerGap(),
			recoverNow: () => this.#recoverNow(), resync: () => this.resync(), resetAndResync: () => this.#resetAndResync(),
			triggerFollowerGapCatchUp: () => this.#transport.triggerFollowerGapCatchUp(),
			handleSyncBatch: (actions) => this.handleSyncBatch(actions), workspaceChanged: (dbEpoch, broadcast) => this.workspaceChanged(dbEpoch, broadcast),
			onSettingsUpdated: (relay) => this.#onSettingsUpdated(relay),
			signInLocal: (broadcast) => this.#signInLocal(broadcast),
			signOutLocal: (reason, broadcast, clearUserData) => this.#signOutLocal(reason, broadcast, clearUserData),
		});
	}

	start(): void {
		if (this.#running) return;
		this.#running = true;
		setAuthRequiredHandler((this.#authHandler = (reason?: string) => this.onAuthChange(false, reason, { clearUserData: false })));
		this.#detachLifecycle?.();
		this.#detachLifecycle = attachSyncLifecycle(this.#buildLifecycleHost());
		if (this.#authed) { this.#bus.openChannel(); void this.resync(); }
		else { this.#bus.ensureChannel(); this.#store.setConnectionStatus("auth_required"); }
	}

	stop(): void {
		const wasAuthed = this.#authed;
		this.#running = false; this.#authed = true; this.#pendingFullReset = false;
		this.#transport.resetLifecycleFlags();
		this.#authProber.cancel(); this.#authProber.resetLastProbeAt();
		clearAuthRequiredHandler(this.#authHandler); this.#authHandler = null;
		this.#detachLifecycle?.(); this.#detachLifecycle = null;
		this.#bus.closeChannel(wasAuthed); this.#teardownTransport(); this.#store.setConnectionStatus("idle");
	}

	onAuthChange(authed: boolean, reason?: string, opts?: { clearUserData?: boolean }): void {
		if (!authed) {
			const clearUserData = opts?.clearUserData ?? reason?.trim() === EXPLICIT_SIGN_OUT_REASON;
			this.#signOutLocal(reason, true, clearUserData);
			return;
		}
		this.#signInLocal(true);
	}

	// Either tab may complete a restore. Supersede older bootstraps, but coalesce HTTP and SSE for the same DB.
	workspaceChanged(dbEpoch?: string, broadcast = true): void {
		if (!this.#running || !this.#authed || (dbEpoch && (dbEpoch === this.#store.dbEpoch || dbEpoch === this.#pendingFullReset))) return;
		if (broadcast) this.#bus.emit("db_epoch", { dbEpoch });
		this.#abortInflight(); resetOwnerRailRuntime(this.#store);
		this.#prepareAtomicReset(dbEpoch || true); void this.resync();
	}

	resync(opts?: { silent?: boolean }): Promise<void> { return runResync(this.#buildRecoveryHost(), opts); }
	catchUpDelta(): Promise<CatchUpResult> { return runCatchUpDelta(this.#buildRecoveryHost()); }

	handleSyncBatch(actions: readonly SyncAction[]): number {
		const applied = this.#store.applyBatch(actions);
		if (applied > 0) for (const a of actions) if (a.entityType === "actor") this.#liveBridge.reconcileActorFromStore(a.entityId);
		return applied;
	}

	computeBackoffMs(attempt: number): number { return this.#transport.computeBackoffMs(attempt); }

	#signInLocal(broadcast: boolean): void { applyLocalSignIn(this.#buildAuthHost(), broadcast); }
	#signOutLocal(reason: string | undefined, broadcast: boolean, clearUserData: boolean): void {
		applyLocalSignOut(this.#buildAuthHost(), reason, broadcast, clearUserData);
	}

	#buildAuthHost(): AuthTransitionHost {
		return {
			store: this.#store, tabId: this.#tabId, authProber: this.#authProber,
			isRunning: () => this.#running, isAuthed: () => this.#authed, setAuthed: (v) => { this.#authed = v; },
			hasResyncPromise: () => this.#resyncPromise !== null, hasStream: () => this.#transport.hasStream,
			getRole: () => this.#bus.role, getChannelName: () => this.#bus.getChannelName(),
			ensureChannel: () => this.#bus.ensureChannel(), openChannel: () => this.#bus.openChannel(),
			suspendChannel: () => this.#bus.suspendChannel(), postBus: (msg) => this.#bus.postBus(msg),
			teardownTransport: () => this.#teardownTransport(), clearStreamTag: () => this.#transport.clearStreamTag(),
			clearLocalState: (clearUserData) => this.#clearLocalState(clearUserData), resync: () => this.resync(),
		};
	}

	#buildRecoveryHost(): RecoverySyncHost {
		return {
			store: this.#store, fetchJson: this.#fetchJson, requestTimeoutMs: this.#requestTimeoutMs,
			isRunning: () => this.#running, isAuthed: () => this.#authed, clearPendingFullReset: () => { this.#pendingFullReset = false; },
			getAttempt: () => this.#transport.attempt, resetAttempt: () => this.#transport.resetAttempt(),
			resetPendingRetryAfter: () => this.#transport.resetPendingRetryAfter(),
			noteRateLimit: (ms) => this.#transport.noteRateLimit(ms), isFrameStale: () => this.#transport.isFrameStale(),
			isForeignEpoch: (epoch) => this.#isForeignEpoch(epoch), getRole: () => this.#bus.role,
			getLeaderId: () => this.#bus.leaderId, getLeaderOpen: () => this.#bus.leaderOpen,
			getLeaderStatus: () => this.#bus.leaderStatus, getLeaderEpoch: () => this.#bus.leaderEpoch,
			getLeaderSeq: () => this.#bus.leaderSeq, resetLeaderWatchdog: () => this.#bus.resetLeaderWatchdog(),
			clearLeaderWatchdog: () => this.#bus.clearLeaderWatchdog(), clearLeaderState: () => this.#bus.clearLeaderState(),
			resetFollowerGap: () => this.#transport.resetFollowerGap(),
			triggerFollowerGapCatchUp: () => this.#transport.triggerFollowerGapCatchUp(),
			emitBus: (type, extra) => this.#bus.emit(type, extra),
			assumeLeaderAndOpenStream: (force) => this.#assumeLeaderAndOpenStream(force),
			syncUi: (snapshot) => this.#syncUi(snapshot),
			reconcileLiveLaneWithStore: () => this.#liveBridge.reconcileLiveLaneWithStore(),
			teardownTransport: () => this.#teardownTransport(), abortInflight: () => this.#abortInflight(),
			getAbortController: () => this.#abortController, setAbortController: (c) => (this.#abortController = c),
			getResyncPromise: () => this.#resyncPromise, setResyncPromise: (p) => { this.#resyncPromise = p; },
			getCatchUpPromise: () => this.#catchUpPromise, setCatchUpPromise: (p) => { this.#catchUpPromise = p; },
			onAuthRequired: (reason) => this.onAuthChange(false, reason, { clearUserData: false }),
			scheduleReconnect: () => this.#transport.scheduleReconnect(), resetAndResync: () => this.#resetAndResync(),
		};
	}

	#buildLifecycleHost(): SyncLifecycleHost {
		return {
			store: this.#store, tabId: this.#tabId,
			isRunning: () => this.#running, isAuthed: () => this.#authed, isPendingFullReset: () => Boolean(this.#pendingFullReset),
			isForeignEpoch: (epoch) => this.#isForeignEpoch(epoch), getRole: () => this.#bus.role,
			getChannelName: () => this.#bus.getChannelName(), getLastFrameAt: () => this.#transport.lastFrameAt,
			isFrameStale: () => this.#transport.isFrameStale(), hasStream: () => this.#transport.hasStream,
			getStreamTag: () => this.#transport.streamTag, hasReconnectTimer: () => this.#transport.hasReconnectTimer,
			hasResyncPromise: () => this.#resyncPromise !== null, hasCatchUpPromise: () => Boolean(this.#catchUpPromise),
			getRecoverGen: () => this.#recoverGen, bumpRecoverGen: () => { this.#recoverGen += 1; },
			resetFollowerGap: () => this.#transport.resetFollowerGap(), closeStream: () => this.#transport.closeStream(),
			clearReconnectTimer: () => this.#transport.clearReconnectTimer(), abortInflight: () => this.#abortInflight(),
			resetAttempt: () => this.#transport.resetAttempt(), setAndBroadcastStatus: (s) => this.#setAndBroadcastStatus(s),
			emitBus: (type, extra) => this.#bus.emit(type, extra), syncUi: () => this.#syncUi(),
			markLeaderClosed: (clearId) => this.#bus.markLeaderClosed(clearId), promoteToLeader: () => this.#bus.promoteToLeader(),
			resetLeaderWatchdog: () => this.#bus.resetLeaderWatchdog(), recoverNow: () => this.#recoverNow(),
			resync: () => this.resync(), catchUpDelta: () => this.catchUpDelta(),
			disconnectAndReconnect: () => this.#transport.disconnectAndReconnect(),
			probeSessionOnWake: () => this.#authProber.probeOnWake(() => this.#running, () => this.#authed, () => this.#signInLocal(true)),
			signInLocal: (broadcast) => this.#signInLocal(broadcast),
			signOutLocal: (reason, broadcast, clearUserData) => this.#signOutLocal(reason, broadcast, clearUserData),
		};
	}

	#recoverNow(): void {
		if (!this.#running || !this.#authed || this.#bus.role === "follower") return;
		const gen = ++this.#recoverGen;
		this.#setAndBroadcastStatus("reconnecting");
		void this.#runRecovery(gen);
	}

	async #runRecovery(gen: number): Promise<void> {
		if (!this.#store.epoch || this.#pendingFullReset) { await this.resync(); return; }
		const result = await this.catchUpDelta();
		if (gen !== this.#recoverGen || result === "aborted" || !this.#running || !this.#authed) return;
		if (result === "ok") {
			if (this.#bus.role === "follower") this.#store.setConnectionStatus(this.#bus.leaderStatus);
			else this.#transport.openStream();
		} else if (result === "error") {
			this.#transport.scheduleReconnect();
		}
	}

	#isForeignEpoch(epoch?: string): boolean { return Boolean(epoch && this.#store.epoch && epoch !== this.#store.epoch); }
	#setAndBroadcastStatus(status: ConnectionStatus): void {
		this.#store.setConnectionStatus(status);
		if (this.#bus.role === "leader") this.#bus.emit("status", { status });
	}
	#assumeLeaderAndOpenStream(force = false): void {
		if (this.#bus.hasChannel) this.#bus.becomeLeader(force); else this.#bus.setStandaloneRole();
		this.#transport.openStream();
	}
	#syncUi(snapshot?: Partial<UiSnapshot>): void {
		if (!this.#authed || !this.#running) return;
		// An uninitialized server has nothing to apply. Hydrating it would
		// mark cached, non-default values as edits even on a read-only visit.
		if (snapshot?.uiPrefsUpdatedAt) hydrateUi(snapshot);
		void flushUi(async (uiPrefs) =>
			(await apiFetch<{ settings: UiSnapshot }>("/api/settings", { method: "PUT", signal: AbortSignal.timeout(15_000), body: { settings: { uiPrefs } } })).settings,
		);
	}
	#onSettingsUpdated(relay: boolean): void {
		if (relay) this.#bus.emit("settings_updated");
		void refreshActiveRuntimeConfig(true);
		notifySettingsUpdated(true);
	}
	#clearLocalState(clearUserData: boolean): void {
		this.#pendingFullReset = false; this.#transport.resetHighestSeenSeq(); this.#bus.clearLeaderEpochProgress();
		this.#cache.clear(); resetOwnerRailRuntime(this.#store); this.#store.reset(); this.#live.clearAll(); clearLocalBlobCache();
		if (clearUserData) { resetReadingMemory(true); resetWorkspaceDrafts(true); } else suspendWorkspaceDrafts();
	}
	#prepareAtomicReset(target?: string | true): void {
		this.#liveBridge.flush(true);
		this.#pendingFullReset = target ?? true; this.#transport.resetHighestSeenSeq();
		if (target || !this.#bus.leaderEpoch || this.#bus.leaderEpoch === this.#store.epoch) this.#bus.clearLeaderEpochProgress();
		this.#cache.clear(); this.#live.clearAll();
	}
	async #resetAndResync(): Promise<"reset"> {
		if (this.#bus.role === "leader") this.#bus.emit("reset");
		this.#prepareAtomicReset();
		await this.resync();
		return "reset";
	}
	#abortInflight(): void {
		this.#abortController?.abort(); this.#abortController = null;
		this.#resyncPromise = null; this.#catchUpPromise = null;
	}
	#teardownTransport(): void {
		this.#liveBridge.flush(); this.#recoverGen += 1;
		this.#transport.teardown(); this.#abortInflight();
	}
}

export const syncEngine = new SyncEngine();
