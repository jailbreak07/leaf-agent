/** App owns one sync lifecycle. Tabs share SSE via leader election when available.
 * Recover gaps via delta sync, reset on 410, and route live frames outside the durable sequence. */
import type { UiSnapshot } from "@leaf/platform/ui-prefs";
import { flushUi, hydrateUi, onUiEdit } from "../core/state/ui-prefs.ts";
import { ApiError, type BootstrapResponse, type ConnectionStatus, type LiveEvent, type SyncAction, type SyncResponse, type WireMessage } from "../core/protocol/types.ts";
import { hasPersistedWorkspaceDrafts, resetWorkspaceDrafts, suspendWorkspaceDrafts } from "../core/state/draft-attachments.ts";
import { clearLocalBlobCache } from "../core/state/local-blob-cache.ts";
import { flushReadingMemory, hasPersistedReadingMemory, resetReadingMemory } from "../core/state/reading-memory.ts";
import { getApiBase, isLoopbackApiTarget } from "../core/state/utils.ts";
import { recordRumSseDisconnect, recordRumSseOpen, recordRumUx, setRumAuthState, type SseCause } from "../core/telemetry/rum.ts";
import { notifySettingsUpdated, publishActiveRuntimeConfig, refreshActiveRuntimeConfig } from "./runtime-config.ts";
import { apiFetch, clearAuthRequiredHandler, resolveApiUrl, setAuthRequiredHandler } from "./api.ts";
import { subscribeDesktopWake } from "./desktop/native-transport.ts";
import { coldCache, type ColdCache } from "./cold-cache.ts";
import { liveLane, type LiveLaneStore } from "./live-lane.ts";
import { OWNER_RAIL_PATH, refreshOwnerRail, resetOwnerRailRuntime } from "./owner-rail.ts";
import { syncEpoch, syncStore, type AutopilotSnapshot, type SyncStore } from "./sync-store.ts";
import { parseActorRuntimeState } from "./sync-store-normalizers.ts";

export interface EventSourceLike { addEventListener(type: string, listener: (ev: { data?: string }) => void): void; onopen: (() => void) | null; onerror: (() => void) | null; close(): void; readyState?: number; }
interface BroadcastChannelLike { postMessage(message: unknown): void; addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void; removeEventListener?(type: "message", listener: (ev: { data: unknown }) => void): void; close(): void; }
interface SyncEngineDeps {
	store?: SyncStore; live?: LiveLaneStore; cache?: ColdCache; fetchJson?: <T>(path: string, signal?: AbortSignal) => Promise<T>;
	createEventSource?: (url: string) => EventSourceLike; createChannel?: (name: string) => BroadcastChannelLike | null;
	channelName?: string; baseBackoffMs?: number; maxBackoffMs?: number; heartbeatTimeoutMs?: number; requestTimeoutMs?: number; leaderHeartbeatMs?: number; leaderTimeoutMs?: number;
}
type CatchUpResult = "ok" | "reset" | "auth_required" | "error" | "aborted";
type TabRole = "standalone" | "leader" | "follower";
type OptimisticChange =
	| { kind: "add"; clientMutationId: string; message: WireMessage }
	| { kind: "confirm"; clientMutationId: string; seq?: number; inboxSeq?: number }
	| { kind: "remove"; clientMutationId: string };
type SyncBusMsg =
	| { type: "optimistic"; from: string; to?: string; epoch: string; change: OptimisticChange }
	| { type: "hello" | "bye" | "ping" | "reset" | "live_sync" | "settings_updated" | "auth_restored"; from: string; epoch?: string }
	| { type: "ui_prefs"; from: string; epoch: string; snapshot: UiSnapshot } | { type: "autopilot_updated"; from: string; epoch: string; status: AutopilotSnapshot }
	| { type: "db_epoch"; from: string; epoch: string; dbEpoch?: string } | { type: "logout"; from: string; reason?: string; epoch?: string; clearUserData?: boolean }
	| { type: "leader"; from: string; claim: string; status: ConnectionStatus; epoch: string; seq: number; open: boolean; to?: string; force?: boolean }
	| { type: "leader_hb"; from: string; status: ConnectionStatus; epoch: string; seq: number } | { type: "status"; from: string; status: ConnectionStatus; epoch?: string }
	| { type: "sync"; from: string; epoch: string; action: SyncAction } | { type: "sync_batch"; from: string; epoch: string; actions: SyncAction[] }
	| { type: "live_batch"; from: string; epoch: string; events: LiveEvent[] }
	| { type: "live"; from: string; epoch?: string; event: LiveEvent } | { type: "live_snapshot"; from: string; to?: string; epoch?: string; events: LiveEvent[] };

const DEFAULT_BASE_BACKOFF_MS = 500, DEFAULT_MAX_BACKOFF_MS = 30_000, DEFAULT_HEARTBEAT_TIMEOUT_MS = 35_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000, DEFAULT_BOOTSTRAP_TIMEOUT_MS = 8_000, DEFAULT_LEADER_HEARTBEAT_MS = 2_000, DEFAULT_LEADER_TIMEOUT_MS = 15_000;
const DEFAULT_CHANNEL_NAME = "leaf-console-sync-v1", MAX_CATCHUP_PAGES = 20, AUTH_WAKE_PROBE_MIN_INTERVAL_MS = 2_000;
// Keep explicit API callers backward-compatible while the cold console boot
// asks for only the first actionable rail window. The response still includes
// total counts and the existing sync stream fills later mutations.
const COLD_OWNER_RAIL_PATH = `${OWNER_RAIL_PATH}?limitPending=40&limitRecent=40`;
export const SESSION_EXPIRED_REASON = "会话已失效，请重新登录";
const EXPLICIT_SIGN_OUT_REASON = "已退出登录，请重新输入口令";
const GENERIC_SIGNIN_REASON_RE = /^(?:sign in required|请先登录(?:后继续)?)$/i;
const isGenericSignInReason = (reason?: string): boolean => !reason?.trim() || GENERIC_SIGNIN_REASON_RE.test(reason.trim());
const hasSavedWorkspaceContext = (): boolean => hasPersistedWorkspaceDrafts() || hasPersistedReadingMemory();
let tabInstanceSeq = 0, authSignalSeq = 0;

function normalizeApiBaseScope(raw: string): string {
	const trimmed = raw.trim().replace(/\/+$/, "");
	if (!trimmed || trimmed.startsWith("/")) return trimmed;
	try {
		const parsed = new URL(trimmed), pathname = parsed.pathname.replace(/\/+$/, "");
		const origin = typeof location !== "undefined" && (location.protocol === "http:" || location.protocol === "https:") ? location.origin : "";
		return origin && parsed.origin === origin ? pathname : `${parsed.origin}${pathname}`;
	} catch { return trimmed; }
}
export function resolveSyncChannelName(explicit?: string): string {
	if (explicit) return explicit;
	const scope = normalizeApiBaseScope(getApiBase());
	return scope ? `${DEFAULT_CHANNEL_NAME}:${scope}` : DEFAULT_CHANNEL_NAME;
}
const posMs = (ms: number) => ms > 0 && Number.isFinite(ms);
function defaultEventSourceFactory(url: string): EventSourceLike {
	if (typeof EventSource === "undefined") throw new Error("EventSource unavailable");
	return new EventSource(url, { withCredentials: true }) as unknown as EventSourceLike;
}
function syncProgress(actions: readonly SyncAction[], applied: number): [boolean, number] {
	let gap = false, maxSeq = 0;
	for (const { seq } of actions) { if (seq > Math.max(applied, maxSeq) + 1) gap = true; maxSeq = Math.max(seq, maxSeq); }
	return [gap, maxSeq];
}

export class SyncEngine {
	readonly #store: SyncStore; readonly #live: LiveLaneStore; readonly #cache: ColdCache;
	readonly #fetchJson: Required<SyncEngineDeps>["fetchJson"];
	readonly #windowedBootstrap: boolean;
	#backfill: AbortController | null = null;
	readonly #probeSession: (signal?: AbortSignal) => Promise<{ signedIn?: boolean }>;
	readonly #createEventSource: Required<SyncEngineDeps>["createEventSource"];
	readonly #createChannel: Required<SyncEngineDeps>["createChannel"];
	readonly #explicitChannelName?: string; #activeChannelName = DEFAULT_CHANNEL_NAME;
	readonly #baseBackoffMs: number; readonly #maxBackoffMs: number;
	readonly #heartbeatTimeoutMs: number; readonly #requestTimeoutMs: number;
	readonly #leaderHeartbeatMs: number; readonly #leaderTimeoutMs: number;
	readonly #tabId: string; readonly #claim: string;

	#running = false; #authed = true; #attempt = 0; #hasOpenedStream = false;
	#highestSeenSseSeq = 0; #lastFrameAt = 0;
	#gapCatchUpSource: EventSourceLike | null = null; #stream: EventSourceLike | null = null;
	#streamTag = "";
	#reconnectTimer: ReturnType<typeof setTimeout> | null = null; #heartbeatTimer: ReturnType<typeof setInterval> | null = null;
	#leaderHeartbeatTimer: ReturnType<typeof setInterval> | null = null; #leaderWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
	#abortController: AbortController | null = null;
	#resyncPromise: Promise<void> | null = null; #catchUpPromise: Promise<CatchUpResult> | null = null;
	#authProbeController: AbortController | null = null; #authProbeTimer: ReturnType<typeof setTimeout> | null = null;
	#authProbePromise: Promise<void> | null = null; #lastAuthProbeAt = 0;
	#authHandler: ((reason?: string) => void) | null = null; #detachLifecycle: (() => void) | null = null;
	#channel: BroadcastChannelLike | null = null; #channelListener: ((ev: { data: unknown }) => void) | null = null;
	#queuedLive: LiveEvent[] = [];
	#liveFrame: number | null = null;
	#liveTimer: ReturnType<typeof setTimeout> | null = null;
	readonly #localOptimistic = new Map<string, WireMessage>();
	#offOptimistic: (() => void) | null = null;
	#role: TabRole = "standalone"; #leaderId: string | null = null; #leaderClaim = ""; #leaderForced = false;
	#leaderOpen = false; #leaderStatus: ConnectionStatus = "connecting"; #leaderEpoch = "";
	#leaderSeq = 0; #recoverGen = 0; #followerGapGen = 0; #followerCatchingUp = false;
	#pendingFullReset: boolean | string = false; #pendingRetryAfterMs = 0;

	constructor(deps: SyncEngineDeps = {}) {
		this.#store = deps.store ?? syncStore; this.#live = deps.live ?? liveLane; this.#cache = deps.cache ?? coldCache;
		this.#fetchJson = deps.fetchJson ?? ((path, signal) => apiFetch(path, { signal }));
		// Embedded transports own their snapshot size and accept the canonical paths.
		this.#windowedBootstrap = !deps.fetchJson;
		this.#probeSession = deps.fetchJson
			? (signal) => deps.fetchJson!<{ signedIn?: boolean }>("/api/session", signal)
			: (signal) => apiFetch<{ signedIn?: boolean }>("/api/session", { reauth: false, signal });
		this.#createEventSource = deps.createEventSource ?? defaultEventSourceFactory;
		this.#createChannel = deps.createChannel ?? (name => typeof window === "undefined" || typeof BroadcastChannel !== "function" ? null : new BroadcastChannel(name));
		this.#explicitChannelName = deps.channelName;
		this.#baseBackoffMs = deps.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS; this.#maxBackoffMs = deps.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
		this.#heartbeatTimeoutMs = deps.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
		this.#requestTimeoutMs = deps.requestTimeoutMs ?? (posMs(this.#heartbeatTimeoutMs) ? Math.min(this.#heartbeatTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS) : 0);
		this.#leaderHeartbeatMs = deps.leaderHeartbeatMs ?? DEFAULT_LEADER_HEARTBEAT_MS; this.#leaderTimeoutMs = deps.leaderTimeoutMs ?? DEFAULT_LEADER_TIMEOUT_MS;
		const seq = ++tabInstanceSeq, rand = Math.random().toString(36).slice(2, 8);
		this.#tabId = `t-${seq}-${rand}`; this.#claim = `${String(Date.now()).padStart(14, "0")}:${String(seq).padStart(6, "0")}:${rand}`;
	}

	start(): void {
		if (this.#running) return;
		this.#running = true;
		setAuthRequiredHandler((this.#authHandler = (reason?: string) => this.onAuthChange(false, reason, { clearUserData: false })));
		this.#attachLifecycle();
		if (this.#authed) { this.#openChannel(); void this.resync(); } else { this.#ensureChannel(); this.#store.setConnectionStatus("auth_required"); }
	}

	stop(): void {
		const wasAuthed = this.#authed;
		this.#running = false; this.#authed = true; this.#hasOpenedStream = false; this.#streamTag = ""; this.#pendingFullReset = false; this.#pendingRetryAfterMs = 0;
		this.#cancelAuthProbe(); this.#lastAuthProbeAt = 0;
		clearAuthRequiredHandler(this.#authHandler); this.#authHandler = null;
		this.#detachLifecycle?.(); this.#detachLifecycle = null;
		this.#closeChannel(wasAuthed); this.#teardownTransport(); this.#store.setConnectionStatus("idle");
	}

	onAuthChange(authed: boolean, reason?: string, opts?: { clearUserData?: boolean }): void {
		if (!authed) {
			const clearUserData = opts?.clearUserData ?? (reason?.trim() === EXPLICIT_SIGN_OUT_REASON);
			this.#signOutLocal(reason, true, clearUserData);
			return;
		}
		this.#signInLocal(true);
	}

	#signInLocal(broadcast: boolean): void {
		const wasAuthed = this.#authed;
		this.#authed = true; setRumAuthState(true);
		this.#cancelAuthProbe(); this.#lastAuthProbeAt = 0;
		this.#store.setAuthState({ authenticated: true, checked: true });
		if (broadcast && !wasAuthed && this.#running) {
			this.#ensureChannel();
			const payload = { from: this.#tabId };
			this.#postBus({ type: "auth_restored", ...payload });
			try { if (typeof window !== "undefined") window.localStorage?.setItem(`${this.#getChannelName()}:login`, JSON.stringify({ ...payload, ts: Date.now(), seq: ++authSignalSeq })); } catch { /* ignore */ }
		}
		if (wasAuthed && (this.#resyncPromise !== null || this.#store.appliedSeq > 0 || this.#stream !== null || this.#role === "follower")) return;
		if (this.#running) { this.#openChannel(); void this.resync(); }
	}

	#signOutLocal(reason: string | undefined, broadcast: boolean, clearUserData: boolean): void {
		const wasAuthed = this.#authed;
		this.#authed = false; setRumAuthState(false);
		this.#cancelAuthProbe(); this.#lastAuthProbeAt = 0;
		if (!clearUserData) flushReadingMemory();
		const prevAuth = this.#store.getAuthState(), incoming = reason?.trim();
		const expired = prevAuth.authenticated || (!prevAuth.checked && hasSavedWorkspaceContext());
		const nextReason = clearUserData
			? (incoming || EXPLICIT_SIGN_OUT_REASON)
			: isGenericSignInReason(incoming)
				? (expired ? SESSION_EXPIRED_REASON : (!prevAuth.authenticated && prevAuth.reason ? prevAuth.reason : reason))
				: (reason ?? (!prevAuth.authenticated ? prevAuth.reason : undefined));
		if (broadcast && (wasAuthed || clearUserData)) {
			const payload = { from: this.#tabId, clearUserData, ...(this.#store.epoch ? { epoch: this.#store.epoch } : {}), ...(nextReason !== undefined ? { reason: nextReason } : {}) };
			this.#postBus({ type: "logout", ...payload });
			try { if (typeof window !== "undefined") window.localStorage?.setItem(`${this.#getChannelName()}:logout`, JSON.stringify({ ...payload, ts: Date.now(), seq: ++authSignalSeq })); } catch { /* ignore */ }
		}
		this.#suspendChannel(); if (this.#running) this.#ensureChannel(); this.#teardownTransport(); this.#streamTag = "";
		this.#store.setAuthState({ authenticated: false, checked: true, ...(nextReason !== undefined ? { reason: nextReason } : {}) });
		this.#store.setConnectionStatus("auth_required");
		if (wasAuthed || prevAuth.authenticated || clearUserData) this.#clearLocalState(clearUserData);
	}

	// Either tab may complete a restore. Supersede older bootstraps, but coalesce HTTP and SSE for the same DB.
	workspaceChanged(dbEpoch?: string, broadcast = true): void {
		if (!this.#running || !this.#authed || (dbEpoch && (dbEpoch === this.#store.dbEpoch || dbEpoch === this.#pendingFullReset))) return;
		if (broadcast) this.#emit("db_epoch", { dbEpoch });
		this.#abortInflight(); resetOwnerRailRuntime(this.#store);
		this.#prepareAtomicReset(dbEpoch || true); void this.resync();
	}

	async resync(opts?: { silent?: boolean }): Promise<void> {
		if (!this.#authed) { this.#store.setConnectionStatus("auth_required"); return; }
		const status = this.#store.getConnectionStatus();
		const coldStart = this.#store.appliedSeq === 0 && !this.#store.epoch;

		if (this.#resyncPromise) {
			// A retry shown while reconnecting must supersede the previous request.
			// Otherwise a half-open fetch keeps the button attached to its stale promise.
			if (status === "reconnecting" || status === "offline") this.#abortInflight();
			else return this.#resyncPromise;
		}
		let settled = false, run: Promise<void> | null = null;
		run = (async () => {
			this.#teardownTransport();
			const controller = (this.#abortController = new AbortController());
			const keepReconnecting = coldStart && (this.#attempt > 0 || status === "reconnecting" || status === "offline" || status === "resetting");
			if (!opts?.silent || this.#store.getConnectionStatus() !== "open") this.#store.setConnectionStatus(coldStart ? (keepReconnecting ? "reconnecting" : "connecting") : "resetting");
			try {
				const bootT0 = typeof performance !== "undefined" ? performance.now() : 0;
				let prefetchedOwnerRail: Promise<unknown> | null = this.#fetchJsonWithTimeout<unknown>(this.#windowedBootstrap ? COLD_OWNER_RAIL_PATH : OWNER_RAIL_PATH, controller.signal); prefetchedOwnerRail.catch(() => {});
				const bootstrapTimeoutMs = Math.min(DEFAULT_BOOTSTRAP_TIMEOUT_MS, this.#requestTimeoutMs);
				const path = this.#windowedBootstrap ? `/api/bootstrap?limit=${coldStart ? 100 : 5000}` : "/api/bootstrap";
				const bootstrap = await this.#fetchJsonWithTimeout<BootstrapResponse>(path, controller.signal, bootstrapTimeoutMs);
				if (controller.signal.aborted) return;
				this.#pendingFullReset = false;
				this.#store.setAuthState({ authenticated: true, checked: true });
				this.#store.hydrate(bootstrap); publishActiveRuntimeConfig({ managedRuntime: bootstrap.managedRuntime, managedQuota: bootstrap.managedQuota }); this.#syncUi(bootstrap);
				if (bootstrap.hasOlderIssues && bootstrap.openIssues.length < 5000) this.#scheduleIssueBackfill(bootstrap.seq);
				if (bootT0 > 0) recordRumUx("bootstrap", performance.now() - bootT0, coldStart ? "cold" : "resync");
				void refreshOwnerRail(this.#store, {
					loadJson: (p, sig) => p === OWNER_RAIL_PATH && prefetchedOwnerRail ? ((hit => (prefetchedOwnerRail = null, hit))(prefetchedOwnerRail)) : this.#fetchJsonWithTimeout<unknown>(p, sig),
					signal: controller.signal, bypassEtag: true,
				});
				this.#reconcileLiveLaneWithStore(); this.#attempt = 0; this.#pendingRetryAfterMs = 0;

				if (this.#running && this.#authed) {
					const leaderActive = !this.#isFrameStale() && ((this.#leaderOpen && this.#leaderStatus === "open") || this.#leaderStatus === "connecting" || this.#leaderStatus === "resetting");
					const epochCompatible = !this.#isForeignEpoch(this.#leaderEpoch);
					if (this.#role === "follower" && this.#leaderId && leaderActive && epochCompatible) {
						this.#store.setConnectionStatus(this.#leaderStatus); this.#resetLeaderWatchdog();
						if (this.#leaderOpen) this.#emit("live_sync");
						if (this.#leaderSeq > this.#store.appliedSeq) void this.#triggerFollowerGapCatchUp();
					} else {
						const forcePromote = !epochCompatible || (this.#role === "follower" && Boolean(this.#leaderId));
						if (!epochCompatible) { this.#clearLeaderWatchdog(); this.#resetFollowerGap(); this.#clearLeaderState(); }
						this.#assumeLeaderAndOpenStream(forcePromote);
					}
				}
			} catch (err) {
				if (controller.signal.aborted) return;
				if (err instanceof ApiError && err.status === 401) { this.onAuthChange(false, err.message, { clearUserData: false }); return; }
				if (err instanceof ApiError && err.status === 429) this.#noteRateLimit(err.retryAfterMs);
				this.#scheduleReconnect();
			} finally { settled = true; if (this.#resyncPromise === run) this.#resyncPromise = null; }
		})();
		if (!settled) this.#resyncPromise = run;
		return run;
	}

	// A delta recovery can abort the stream transport without replacing the
	// hydrated workspace. Keep its issue backfill alive until the next hydrate.
	#scheduleIssueBackfill(seq: number): void {
		const controller = this.#backfill = new AbortController();
		const { signal } = controller, generation = this.#store.getHydrateGen();
		let attempt = 0;
		const load = async () => {
			try {
				const snapshot = await this.#fetchJsonWithTimeout<BootstrapResponse>("/api/bootstrap?limit=5000", signal);
				if (signal.aborted || generation !== this.#store.getHydrateGen()) return;
				if (syncEpoch(snapshot) !== this.#store.epoch || snapshot.seq < seq) {
					void this.#resetAndResync();
					return;
				}
				this.#store.backfillIssues(snapshot);
			} catch (error) {
				if (signal.aborted || generation !== this.#store.getHydrateGen()) return;
				if (error instanceof ApiError && error.status === 401) {
					this.onAuthChange(false, error.message, { clearUserData: false });
					return;
				}
				const retryAfter = error instanceof ApiError ? error.retryAfterMs ?? 0 : 0;
				timer = setTimeout(load, Math.max(retryAfter, this.computeBackoffMs(attempt++)));
			}
		};
		// Yield the first frame before requesting and parsing the large response.
		let timer = setTimeout(load, 50);
		signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
	}

	async catchUpDelta(): Promise<CatchUpResult> {
		if (!this.#authed) return "auth_required";
		if (this.#catchUpPromise) return this.#catchUpPromise;
		let settled = false, run: Promise<CatchUpResult> | null = null;
		run = (async (): Promise<CatchUpResult> => {
			let controller: AbortController | null = null;
			try {
				if (this.#store.appliedSeq <= 0) return await this.#resetAndResync();
				if (!this.#abortController || this.#abortController.signal.aborted) this.#abortController = new AbortController();
				controller = this.#abortController;
				let hasMore = true, pages = 0;
				while (hasMore && pages < MAX_CATCHUP_PAGES) {
					pages += 1;
					const prevSeq = this.#store.appliedSeq;
					const res = await this.#fetchJsonWithTimeout<SyncResponse>(`/api/sync?${this.#store.syncQuery}&limit=500`, controller.signal);
					if (controller.signal.aborted) return "aborted";
					if ((this.#store.epoch && syncEpoch(res) !== this.#store.epoch) || (typeof res.seq === "number" && Number.isFinite(res.seq) && res.seq < prevSeq)) return await this.#resetAndResync();
					if (res.actions.length > 0) this.#store.applyBatch(res.actions);
					if (typeof res.seq === "number" && Number.isFinite(res.seq) && res.seq > this.#store.appliedSeq) this.#store.appliedSeq = res.seq;
					hasMore = res.hasMore && this.#store.appliedSeq > prevSeq;
				}
				if (hasMore) return await this.#resetAndResync();
				this.#reconcileLiveLaneWithStore(); this.#pendingRetryAfterMs = 0;
				return "ok";
			} catch (err) {
				if (controller?.signal.aborted) return "aborted";
				if (err instanceof ApiError) {
					if (err.status === 401) { this.onAuthChange(false, err.message, { clearUserData: false }); return "auth_required"; }
					if (err.status === 410 || err.code === "reset_required") return await this.#resetAndResync();
					if (err.status === 429) this.#noteRateLimit(err.retryAfterMs);
				}
				return "error";
			} finally { settled = true; if (this.#catchUpPromise === run) this.#catchUpPromise = null; }
		})();
		if (!settled) this.#catchUpPromise = run;
		return run;
	}

	handleSyncBatch(actions: readonly SyncAction[]): number {
		const applied = this.#store.applyBatch(actions);
		if (applied > 0) for (const a of actions) if (a.entityType === "actor") this.#reconcileActorFromStore(a.entityId);
		return applied;
	}
	computeBackoffMs(attempt: number): number { return Math.min(this.#maxBackoffMs, this.#baseBackoffMs * 2 ** Math.min(attempt, 10)); }

	#openStream(): void {
		if (this.#role === "follower") return;
		this.#recoverGen += 1; this.#clearReconnectTimer(); this.#closeStream(); this.#highestSeenSseSeq = 0;
		const reconnecting = this.#hasOpenedStream || this.#store.getConnectionStatus() === "reconnecting" || this.#store.getConnectionStatus() === "resetting";
		if (this.#hasOpenedStream) this.#live.onStreamReconnect();
		this.#hasOpenedStream = true;

		let source: EventSourceLike;
		// A delayed RUM batch must still identify the exact connection that closed.
		this.#streamTag = Math.random().toString(36).slice(2, 14).padEnd(10, "0");
		try { source = this.#createEventSource(resolveApiUrl(`/api/sync/stream?${this.#store.syncQuery}&batch=1&liveBatch=1&streamTag=${this.#streamTag}`)); }
		catch { recordRumSseDisconnect(); this.#scheduleReconnect(); return; }
		this.#stream = source; this.#noteFrameActivity(source);

		source.onopen = () => {
			if (this.#stream !== source) return;
			this.#attempt = 0; this.#noteFrameActivity(source); recordRumSseOpen(); this.#syncUi();
			if (reconnecting) this.#onSettingsUpdated(true);
			this.#setAndBroadcastStatus("open");
			if (this.#role === "leader") this.#announceLeader();
		};
		source.onerror = () => {
			if (this.#stream !== source) return;
			// Native EventSource reports CONNECTING/CLOSED for a dropped stream.
			// Do not wait for the heartbeat watchdog when the transport already
			// told us it is gone. Test doubles may omit readyState, so those still
			// follow the same immediate recovery path.
			if (source.readyState === undefined || source.readyState !== 1) this.#disconnectAndReconnect("transport");
		};
		const onFrame = (type: string, handler: (ev: { data?: string }) => void) => source.addEventListener(type, (ev) => {
			if (this.#stream === source) { this.#noteFrameActivity(source); handler(ev); }
		});
		const onJsonEvent = <T,>(type: string, handler: (data: T) => void) => onFrame(type, ({ data }) => {
			if (data) try { handler(JSON.parse(data) as T); } catch { /* Ignore malformed frame */ }
		});
		onFrame("server_drain", () => this.#disconnectAndReconnect("server_drain"));
		onFrame("ping", () => { if (this.#role === "leader") this.#emit("ping"); });
		onJsonEvent<UiSnapshot>("ui_prefs", snapshot => { this.#syncUi(snapshot); this.#emit("ui_prefs", { snapshot }); });
		onFrame("settings_updated", () => this.#onSettingsUpdated(true));
		onJsonEvent<AutopilotSnapshot>("autopilot_updated", status => { this.#store.setAutopilot(status); this.#emit("autopilot_updated", { status }); });
		onJsonEvent<{ dbEpoch: string }>("db_epoch", ({ dbEpoch }) => this.workspaceChanged(dbEpoch));
		const onSync = (actions: SyncAction[]) => {
			if (!Array.isArray(actions) || actions.length === 0) return;
			this.#flushLive(); // Keep durable updates behind earlier live frames.
			const [gap, maxSeq] = syncProgress(actions, this.#store.appliedSeq);
			if (this.#role === "leader") this.#emit(actions.length === 1 ? "sync" : "sync_batch", actions.length === 1 ? { action: actions[0]! } : { actions });
			this.#highestSeenSseSeq = Math.max(this.#highestSeenSseSeq, maxSeq);
			if (gap) void this.#triggerSseGapCatchUp(source); else this.handleSyncBatch(actions);
		};
		onJsonEvent<SyncAction>("sync", action => onSync([action]));
		onJsonEvent<SyncAction[]>("sync_batch", onSync);
		onFrame("reset", () => void this.#resetAndResync());
		const onLive = (liveEvent: LiveEvent) => {
			if (!liveEvent?.actorId || !liveEvent.kind) return;
			if (this.#role === "leader") this.#queueLive(liveEvent);
			this.#applyLiveEvent(liveEvent);
		};
		onJsonEvent<LiveEvent>("live", onLive);
		onJsonEvent<LiveEvent[]>("live_batch", events => { if (Array.isArray(events)) events.forEach(onLive); });
	}

	// The leader batches sends. Followers batch delivery using their own frame clock.
	#queueLive(event: LiveEvent): void {
		this.#queuedLive.push(event);
		if (this.#liveTimer !== null) return;
		if (typeof requestAnimationFrame !== "function") { this.#flushLive(); return; }
		// A background leader may not get another animation frame.
		this.#liveTimer = setTimeout(() => this.#flushLive(), 100);
		this.#liveFrame = requestAnimationFrame(() => this.#flushLive());
	}

	#flushLive(discard = false): void {
		if (!this.#queuedLive.length) return;
		if (this.#liveFrame !== null) cancelAnimationFrame(this.#liveFrame);
		if (this.#liveTimer !== null) clearTimeout(this.#liveTimer);
		this.#liveFrame = this.#liveTimer = null;
		const events = this.#queuedLive;
		this.#queuedLive = [];
		if (discard) return;
		if (this.#role === "leader") this.#emit("live_batch", { events });
		else if (this.#role === "follower") for (const event of events) this.#applyLiveEvent(event);
	}

	#applyLiveEvent(liveEvent: LiveEvent): void {
		this.#live.push(liveEvent); this.#syncLiveStatusToStore(liveEvent);
		// A live start can arrive before (or without) its durable actor upsert. Recover from cursor without advancing seq.
		if (liveEvent.kind === "status" && liveEvent.text === "running" && this.#store.epoch && this.#store.appliedSeq > 0 && this.#store.actors.get(liveEvent.actorId)?.status !== "running") {
			void this.catchUpDelta();
		}
	}

	#syncLiveStatusToStore(liveEvent: LiveEvent): void {
		if (liveEvent.kind !== "status" || !liveEvent.actorId) return;
		const rt = parseActorRuntimeState(liveEvent.meta?.runtimeState, liveEvent.ts);
		if (rt) this.#store.patchActorRuntimeState(liveEvent.actorId, rt);
		else if (/^(?:running|idle|completed|done|exited|killed)$/i.test((liveEvent.text ?? "").trim())) this.#store.patchActorRuntimeState(liveEvent.actorId, null);
	}

	#broadcastLiveSnapshot(to?: string): void {
		this.#flushLive();
		const events = this.#live.getActiveTurnEvents((id) => { const actor = this.#store.actors.get(id); return !actor || actor.status === "running"; });
		if (events.length > 0) this.#emit("live_snapshot", { ...(to ? { to } : {}), events });
	}

	#noteFrameActivity(source: EventSourceLike): void {
		this.#lastFrameAt = Date.now();
		if (this.#heartbeatTimer !== null || !posMs(this.#heartbeatTimeoutMs)) return;
		const intervalMs = Math.max(1, Math.min(2_000, Math.floor(this.#heartbeatTimeoutMs / 5)));
		this.#heartbeatTimer = setInterval(() => {
			if (this.#stream !== source || !this.#running || !this.#authed) return;
			if (Date.now() - this.#lastFrameAt >= this.#heartbeatTimeoutMs) this.#disconnectAndReconnect("heartbeat_timeout");
		}, intervalMs);
	}

	#attachLifecycle(): void {
		this.#detachLifecycle?.();
		const cleanups: Array<() => void> = [];
		const on = (target: EventTarget | undefined, type: string, fn: (ev: Event) => void) => {
			if (target && typeof target.addEventListener === "function") { target.addEventListener(type, fn); cleanups.push(() => target.removeEventListener(type, fn)); }
		};
		const win = typeof window !== "undefined" ? window : undefined, doc = typeof document !== "undefined" ? document : undefined;
		on(win, "offline", () => {
			if (!this.#running || !this.#authed || isLoopbackApiTarget()) return;
			if (this.#stream) recordRumSseDisconnect(this.#streamTag, "offline");
			this.#recoverGen += 1; this.#resetFollowerGap(); this.#closeStream(); this.#clearReconnectTimer(); this.#abortInflight();
			this.#setAndBroadcastStatus("reconnecting");
		});
		const reconnect = () => this.#handleWake("force"), flush = () => this.#syncUi();
		on(win, "online", reconnect); cleanups.push(onUiEdit(flush)); on(win, "online", flush);
		const unsubscribeWake = subscribeDesktopWake(reconnect);
		if (unsubscribeWake) cleanups.push(unsubscribeWake);
		on(doc, "visibilitychange", () => { if (doc?.visibilityState === "visible") this.#handleWake("visible"); });
		on(win, "focus", () => { if (!this.#authed) this.#handleWake("focus"); });
		on(win, "pageshow", (ev) => this.#handleWake((ev as PageTransitionEvent).persisted ? "force" : "pageshow"));
		const onUnload = () => { if (this.#authed) this.#emit("bye"); };
		on(win, "pagehide", onUnload); on(win, "beforeunload", onUnload);
		on(win, "storage", (ev) => {
			const se = ev as StorageEvent;
			if (!se.newValue || !this.#running) return;
			const chName = this.#getChannelName();
			if (se.key === `${chName}:logout` && this.#authed) {
				try {
					const data = JSON.parse(se.newValue) as { from?: string; reason?: string; epoch?: string; clearUserData?: boolean };
					if (data?.from && data.from !== this.#tabId && !this.#isForeignEpoch(data.epoch)) {
						this.#signOutLocal(data.reason, false, data.clearUserData ?? data.reason?.trim() === EXPLICIT_SIGN_OUT_REASON);
					}
				} catch { /* ignore */ }
			} else if (se.key === `${chName}:login` && !this.#authed) {
				try {
					const data = JSON.parse(se.newValue) as { from?: string };
					if (data?.from && data.from !== this.#tabId) this.#signInLocal(false);
				} catch { /* ignore */ }
			}
		});
		this.#detachLifecycle = () => { for (const fn of cleanups) fn(); };
	}

	#handleWake(reason: "force" | "visible" | "pageshow" | "focus"): void {
		if (!this.#running || (typeof navigator !== "undefined" && navigator.onLine === false && !isLoopbackApiTarget())) return;
		if (!this.#authed) { this.#probeSessionOnWake(); return; }
		if (reason === "focus") return;
		const silentMs = Date.now() - this.#lastFrameAt;
		const stale = this.#isFrameStale() || (this.#lastFrameAt > 0 && silentMs >= 5_000);
		const leaderHeartbeatStale = this.#lastFrameAt > 0 && silentMs > 2_500;
		const disconnected = this.#reconnectTimer !== null || this.#store.getConnectionStatus() !== "open";
		if (reason === "pageshow" && (this.#resyncPromise !== null || (!disconnected && !stale))) return;
		if (reason === "force" || stale || (this.#role === "follower" && leaderHeartbeatStale)) this.#abortInflight();
		if (this.#role === "follower") {
			this.#attempt = 0; this.#clearReconnectTimer();
			if (reason === "force" || stale || disconnected || leaderHeartbeatStale) {
				this.#leaderOpen = false;
				if (stale || leaderHeartbeatStale) { this.#leaderId = null; this.#leaderClaim = ""; }
				if (leaderHeartbeatStale) { this.#promoteToLeader(); return; }
				this.#emit("hello");
				this.#resetLeaderWatchdog();
			}
			void (this.#store.epoch && !this.#pendingFullReset ? this.catchUpDelta() : this.resync());
			return;
		}
		if (reason === "force" || disconnected || stale) {
			if (this.#stream) recordRumSseDisconnect(this.#streamTag, this.#isFrameStale() ? "heartbeat_timeout" : "wake");
			this.#attempt = 0; this.#clearReconnectTimer(); this.#closeStream(); this.#recoverNow();
		} else if (this.#store.epoch) {
			const gen = this.#recoverGen, joined = Boolean(this.#catchUpPromise), seqBefore = this.#store.appliedSeq;
			const isFollower = () => this.#role === "follower";
			void this.catchUpDelta().then(async (res) => {
				if (gen !== this.#recoverGen || !this.#running || !this.#authed || isFollower()) return;
				const finalRes = res === "ok" && joined && this.#store.appliedSeq <= seqBefore ? await this.catchUpDelta() : res;
				if (gen === this.#recoverGen && finalRes === "error" && this.#running && this.#authed && !isFollower()) { this.#attempt = 0; this.#disconnectAndReconnect(); }
			});
		}
	}

	#recoverNow(): void {
		if (!this.#running || !this.#authed || this.#role === "follower") return;
		const gen = ++this.#recoverGen;
		this.#setAndBroadcastStatus("reconnecting"); void this.#runRecovery(gen);
	}
	async #runRecovery(gen: number): Promise<void> {
		if (!this.#store.epoch || this.#pendingFullReset) { await this.resync(); return; }
		const result = await this.catchUpDelta();
		if (gen !== this.#recoverGen || result === "aborted" || !this.#running || !this.#authed) return;
		if (result === "ok") { if (this.#role === "follower") this.#store.setConnectionStatus(this.#leaderStatus); else this.#openStream(); }
		else if (result === "error") this.#scheduleReconnect();
	}

	#fetchJsonWithTimeout<T>(path: string, parentSignal: AbortSignal, timeoutMs = this.#requestTimeoutMs): Promise<T> {
		const reqCtrl = new AbortController(), onParentAbort = () => reqCtrl.abort(parentSignal.reason);
		if (parentSignal.aborted) reqCtrl.abort(parentSignal.reason); else parentSignal.addEventListener("abort", onParentAbort, { once: true });
		let timer: ReturnType<typeof setTimeout> | null = null;
		const cleanup = () => { if (timer !== null) { clearTimeout(timer); timer = null; } parentSignal.removeEventListener("abort", onParentAbort); };
		if (posMs(timeoutMs)) timer = setTimeout(() => { cleanup(); reqCtrl.abort(new Error("timeout")); }, timeoutMs);
		const req = this.#fetchJson<T>(path, reqCtrl.signal);
		req.then(cleanup, cleanup);
		return req;
	}

	#getChannelName(): string { return this.#channel ? this.#activeChannelName : resolveSyncChannelName(this.#explicitChannelName); }
	#isForeignEpoch(epoch?: string): boolean { return Boolean(epoch && this.#store.epoch && epoch !== this.#store.epoch); }

	#cancelAuthProbe(): void {
		if (this.#authProbeTimer !== null) { clearTimeout(this.#authProbeTimer); this.#authProbeTimer = null; }
		this.#authProbeController?.abort(); this.#authProbeController = null; this.#authProbePromise = null;
	}

	#probeSessionOnWake(): void {
		if (!this.#running || this.#authed || this.#authProbePromise) return;
		const now = Date.now();
		if (this.#lastAuthProbeAt > 0 && now - this.#lastAuthProbeAt < AUTH_WAKE_PROBE_MIN_INTERVAL_MS) return;
		this.#lastAuthProbeAt = now;
		const controller = new AbortController();
		this.#authProbeController = controller;
		const timeoutMs = posMs(this.#requestTimeoutMs) ? Math.min(DEFAULT_BOOTSTRAP_TIMEOUT_MS, this.#requestTimeoutMs) : DEFAULT_BOOTSTRAP_TIMEOUT_MS;
		this.#authProbeTimer = setTimeout(() => { this.#authProbeTimer = null; controller.abort(new Error("timeout")); }, timeoutMs);
		let settled = false, run: Promise<void> | null = null;
		run = this.#probeSession(controller.signal).then((session) => {
			if (controller.signal.aborted || !this.#running || this.#authed) return;
			if (session && session.signedIn === true) this.#signInLocal(true);
		}).catch(() => { /* still unauthenticated or offline */ }).finally(() => {
			settled = true;
			if (this.#authProbeController === controller) {
				if (this.#authProbeTimer !== null) { clearTimeout(this.#authProbeTimer); this.#authProbeTimer = null; }
				this.#authProbeController = null;
			}
			if (this.#authProbePromise === run) this.#authProbePromise = null;
		});
		if (!settled) this.#authProbePromise = run;
	}

	#ensureChannel(): void {
		const targetName = resolveSyncChannelName(this.#explicitChannelName);
		if (this.#channel && this.#activeChannelName === targetName) return;
		if (this.#channel) {
			if (this.#channelListener) this.#channel.removeEventListener?.("message", this.#channelListener);
			try { this.#channel.close(); } catch { /* ignore */ }
			this.#channel = null; this.#channelListener = null;
		}
		this.#activeChannelName = targetName;
		let ch: BroadcastChannelLike | null = null;
		try { ch = this.#createChannel(this.#activeChannelName); } catch { ch = null; }
		if (!ch) return;
		this.#channel = ch; this.#channelListener = (ev) => this.#handleBusMessage(ev.data);
		ch.addEventListener("message", this.#channelListener);
	}

	#openChannel(): void {
		this.#ensureChannel();
		if (!this.#channel) { this.#role = "standalone"; return; }
		if (!this.#offOptimistic) this.#offOptimistic = this.#store.subscribeMessages(() => this.#broadcastOptimisticChanges());
		this.#broadcastOptimisticChanges();
		this.#emit("hello");
	}

	#clearLeaderState(): void { this.#role = "standalone"; this.#leaderId = null; this.#leaderClaim = ""; this.#leaderForced = false; this.#leaderOpen = false; this.#leaderEpoch = ""; this.#leaderSeq = 0; }
	#suspendChannel(): void {
		this.#flushLive(true);
		this.#offOptimistic?.(); this.#offOptimistic = null; this.#localOptimistic.clear(); this.#clearPeerOptimistic();
		this.#clearLeaderHeartbeat(); this.#clearLeaderWatchdog();
		this.#clearLeaderState(); this.#resetFollowerGap();
	}
	#closeChannel(sendBye: boolean): void {
		this.#suspendChannel();
		if (sendBye) this.#emit("bye");
		if (this.#channel) {
			if (this.#channelListener) this.#channel.removeEventListener?.("message", this.#channelListener);
			try { this.#channel.close(); } catch { /* ignore */ }
			this.#channel = null; this.#channelListener = null;
		}
	}
	#postBus(msg: SyncBusMsg): void { if (this.#channel) try { this.#channel.postMessage(msg); } catch { /* ignore */ } }
	#emit(type: SyncBusMsg["type"], extra?: Record<string, unknown>): void {
		this.#postBus({ type, from: this.#tabId, ...(this.#store.epoch ? { epoch: this.#store.epoch } : {}), ...extra } as SyncBusMsg);
	}
	#setAndBroadcastStatus(status: ConnectionStatus): void {
		this.#store.setConnectionStatus(status);
		if (this.#role === "leader") this.#emit("status", { status });
	}
	#becomeLeader(force = false): void {
		this.#flushLive();
		this.#role = "leader"; this.#leaderId = this.#tabId; this.#leaderClaim = this.#claim; this.#leaderForced = force; this.#leaderOpen = false;
		this.#clearLeaderWatchdog(); this.#startLeaderHeartbeat(); this.#announceLeader(undefined, force);
	}
	#assumeLeaderAndOpenStream(force = false): void {
		if (this.#channel) this.#becomeLeader(force); else this.#role = "standalone";
		this.#openStream();
	}
	#isFrameStale(): boolean { return this.#lastFrameAt > 0 && this.#heartbeatTimeoutMs > 0 && Date.now() - this.#lastFrameAt >= this.#heartbeatTimeoutMs; }
	#hasOpenOwnStream(): boolean { return this.#stream !== null && this.#store.getConnectionStatus() === "open" && !this.#isFrameStale(); }

	#announceLeader(to?: string, force = false): void {
		const open = this.#hasOpenOwnStream();
		// A half-open EventSource can leave the store green until the watchdog or
		// the next wake runs. Never tell another tab that this leader is open while
		// the transport is already stale. Keep the claim visible as reconnecting so
		// followers do not adopt a false green light.
		const status = !open && this.#store.getConnectionStatus() === "open" ? "reconnecting" : this.#store.getConnectionStatus();
		if (status !== this.#store.getConnectionStatus()) this.#store.setConnectionStatus(status);
		this.#emit("leader", { claim: this.#claim, ...(to ? { to } : {}), ...(force ? { force: true } : {}), status, epoch: this.#store.epoch, seq: this.#store.appliedSeq, open });
		if (to) this.#broadcastLiveSnapshot(to);
		if (!open && this.#stream && this.#isFrameStale() && this.#role === "leader") this.#recoverNow();
	}
	#startLeaderHeartbeat(): void {
		this.#clearLeaderHeartbeat();
		if (!posMs(this.#leaderHeartbeatMs)) return;
		this.#leaderHeartbeatTimer = setInterval(() => {
			if (this.#role !== "leader" || !this.#running || !this.#authed) return;
			const open = this.#hasOpenOwnStream();
			const status = !open && this.#store.getConnectionStatus() === "open" ? "reconnecting" : this.#store.getConnectionStatus();
			if (status !== this.#store.getConnectionStatus()) this.#store.setConnectionStatus(status);
			this.#emit("leader_hb", { status, epoch: this.#store.epoch, seq: this.#store.appliedSeq });
		}, this.#leaderHeartbeatMs);
	}
	#noteLeaderProgress(epoch: string, seq: number): void {
		if (epoch && this.#leaderEpoch && epoch !== this.#leaderEpoch) { this.#leaderEpoch = epoch; this.#leaderSeq = seq; }
		else { if (epoch) this.#leaderEpoch = epoch; if (seq > this.#leaderSeq) this.#leaderSeq = seq; }
	}
	#stepDownToFollower(leaderId: string, claim: string, open: boolean, status: ConnectionStatus, epoch: string, seq: number, snapshotImminent = false): void {
		const switchedLeader = this.#role !== "follower" || this.#leaderId !== leaderId;
		if (switchedLeader) this.#flushLive();
		this.#recoverGen += 1; this.#clearLeaderHeartbeat(); this.#closeStream();
		this.#role = "follower"; this.#leaderId = leaderId; this.#leaderClaim = claim; this.#leaderForced = false; this.#leaderOpen = open; this.#leaderStatus = status;
		this.#noteLeaderProgress(epoch, seq); this.#lastFrameAt = Date.now(); this.#resetLeaderWatchdog();
		if (switchedLeader && open && !snapshotImminent && this.#store.epoch && (!epoch || epoch === this.#store.epoch)) this.#emit("live_sync");
		if (this.#store.epoch) {
			this.#clearReconnectTimer();
			if (epoch && epoch !== this.#store.epoch) void this.#resetAndResync();
			else { this.#store.setConnectionStatus(status); if (this.#leaderSeq > this.#store.appliedSeq) void this.#triggerFollowerGapCatchUp(); }
		} else if (status === "open" && !this.#resyncPromise) { this.#clearReconnectTimer(); void this.resync(); }
	}
	#promoteToLeader(): void {
		if (!this.#running || !this.#authed || this.#role === "leader") return;
		this.#resetFollowerGap(); this.#store.setConnectionStatus("reconnecting");
		// Wake-driven promotion must outrank an incumbent whose stream is no
		// longer healthy. A healthy incumbent still wins because its open stream
		// takes precedence in the claim arbitration below.
		this.#becomeLeader(true); this.#attempt = 0; this.#recoverNow();
	}
	#resetLeaderWatchdog(): void {
		this.#clearLeaderWatchdog();
		if (this.#role !== "follower" || !posMs(this.#leaderTimeoutMs)) return;
		this.#leaderWatchdogTimer = setTimeout(() => { this.#leaderWatchdogTimer = null; if (this.#role === "follower" && this.#running && this.#authed) this.#promoteToLeader(); }, this.#leaderTimeoutMs);
	}
	#syncUi(snapshot?: Partial<UiSnapshot>) {
		if (!this.#authed || !this.#running) return;
		// An uninitialized server has nothing to apply. Hydrating it would
		// mark cached, non-default values as edits even on a read-only visit.
		if (snapshot?.uiPrefsUpdatedAt) hydrateUi(snapshot);
		void flushUi(async uiPrefs => (await apiFetch<{ settings: UiSnapshot }>("/api/settings", { method: "PUT", signal: AbortSignal.timeout(15_000), body: { settings: { uiPrefs } } })).settings);
	}
	#onSettingsUpdated(relay: boolean) { if (relay) this.#emit("settings_updated"); void refreshActiveRuntimeConfig(true); notifySettingsUpdated(true); }

	#broadcastOptimisticChanges(): void {
		const { epoch, optimisticMessages, messages } = this.#store;
		if (!epoch || this.#pendingFullReset) { this.#localOptimistic.clear(); return; }
		if (!optimisticMessages.size && !this.#localOptimistic.size) return;
		const send = (change: OptimisticChange) => this.#emit("optimistic", { epoch, change });
		for (const clientMutationId of this.#localOptimistic.keys()) {
			if (optimisticMessages.has(clientMutationId)) continue;
			this.#localOptimistic.delete(clientMutationId);
			send({ kind: "remove", clientMutationId });
		}
		for (const [clientMutationId, pending] of optimisticMessages) {
			if (pending.sourceTab) continue;
			const message = messages.get(pending.tempId);
			if (!message || message === this.#localOptimistic.get(clientMutationId)) continue;
			this.#localOptimistic.set(clientMutationId, message);
			if (message.pending) send({ kind: "add", clientMutationId, message });
			else send({ kind: "confirm", clientMutationId, seq: pending.confirmedSeq, inboxSeq: Number(message.meta?.inboxSeq) || undefined });
		}
	}

	#applyPeerOptimistic(change: OptimisticChange, sourceTab: string): void {
		const id = change.clientMutationId;
		if (!id || !sourceTab) return;
		if (change.kind === "add") {
			if (change.message?.role !== "user" || change.message.id !== `opt:${id}` || typeof change.message.text !== "string") return;
			this.#store.addOptimisticMessage(id, change.message, sourceTab);
			return;
		}
		if (this.#store.optimisticMessages.get(id)?.sourceTab !== sourceTab) return;
		if (change.kind === "confirm") this.#store.confirmOptimistic(id, change.seq, change.inboxSeq);
		else if (change.kind === "remove") this.#store.rollbackOptimistic(id);
	}

	#clearPeerOptimistic(sourceTab?: string): void {
		for (const [id, pending] of this.#store.optimisticMessages) {
			if (pending.sourceTab && (!sourceTab || sourceTab === pending.sourceTab)) this.#store.rollbackOptimistic(id);
		}
	}

	#handleBusMessage(raw: unknown): void {
		if (!this.#running || !raw || typeof raw !== "object") return;
		const msg = raw as SyncBusMsg;
		if (msg.from === this.#tabId) return;
		if (!this.#authed) {
			if (msg.type === "auth_restored") this.#signInLocal(false);
			return;
		}
		if (msg.type === "auth_restored") return;
		if (msg.type === "optimistic") {
			if ((!msg.to || msg.to === this.#tabId) && this.#store.epoch && msg.epoch === this.#store.epoch && msg.change) this.#applyPeerOptimistic(msg.change, msg.from);
			return;
		}
		if (msg.type === "ui_prefs") { if (!this.#isForeignEpoch(msg.epoch) && msg.snapshot?.uiPrefsUpdatedAt) hydrateUi(msg.snapshot); return; }
		if (msg.type === "settings_updated") { if (!this.#isForeignEpoch(msg.epoch)) this.#onSettingsUpdated(false); return; }
		if (msg.type === "autopilot_updated") { if (!this.#isForeignEpoch(msg.epoch) && msg.status) this.#store.setAutopilot(msg.status); return; }
		if (msg.type === "db_epoch") { if (!this.#isForeignEpoch(msg.epoch)) this.workspaceChanged(msg.dbEpoch, false); return; }
		if (msg.type === "logout") {
			if (!this.#isForeignEpoch(msg.epoch)) this.#signOutLocal(msg.reason, false, msg.clearUserData ?? msg.reason?.trim() === EXPLICIT_SIGN_OUT_REASON);
			return;
		}
		if (msg.type === "hello") { if (this.#role === "leader" && !this.#isForeignEpoch(msg.epoch)) this.#announceLeader(msg.from); return; }
		if (msg.type === "live_sync") {
			if (this.#role === "leader" && !this.#isForeignEpoch(msg.epoch)) this.#broadcastLiveSnapshot(msg.from);
			// A new tab asks for a snapshot once it knows the workspace epoch.
			if (msg.epoch && msg.epoch === this.#store.epoch) {
				for (const [clientMutationId, message] of this.#localOptimistic) {
					if (message.pending) this.#emit("optimistic", { to: msg.from, epoch: msg.epoch, change: { kind: "add", clientMutationId, message } });
				}
			}
			return;
		}
		if (msg.type === "leader") {
			if (this.#isForeignEpoch(msg.epoch) && (this.#role !== "follower" || msg.from !== this.#leaderId)) return;
			const snapImminent = msg.to === this.#tabId;
			const beats = (curOpen: boolean, curClaim: string) => {
				if (msg.open && !curOpen) return true;
				// A forced wake claim must displace a stale ordinary incumbent. If
				// two stale followers promote at the same time, compare their forced
				// claims so exactly one remains leader instead of both stepping down.
				if (!curOpen && msg.force) return !this.#leaderForced || msg.claim > curClaim;
				return msg.open === curOpen && msg.claim < curClaim;
			};
			if (this.#role === "leader") {
				if (beats(this.#hasOpenOwnStream(), this.#claim)) this.#stepDownToFollower(msg.from, msg.claim, msg.open, msg.status, msg.epoch, msg.seq, snapImminent);
				else this.#announceLeader(msg.from);
			} else {
				const leaderSilent = this.#leaderHeartbeatMs > 0 && this.#lastFrameAt > 0 && Date.now() - this.#lastFrameAt >= this.#leaderHeartbeatMs * 2;
				if (!this.#leaderId || msg.from === this.#leaderId || beats(this.#leaderOpen && !leaderSilent, this.#leaderClaim)) this.#stepDownToFollower(msg.from, msg.claim, msg.open, msg.status, msg.epoch, msg.seq, snapImminent);
			}
			return;
		}
		if (msg.type === "bye") {
			this.#clearPeerOptimistic(msg.from);
			if (this.#role === "follower" && msg.from === this.#leaderId) { this.#leaderId = null; this.#leaderClaim = ""; this.#leaderOpen = false; this.#promoteToLeader(); }
			return;
		}
		if (this.#role !== "follower" || (this.#leaderId && msg.from !== this.#leaderId)) return;
		if (msg.type === "ping") { if (!this.#isForeignEpoch(msg.epoch)) { this.#lastFrameAt = Date.now(); this.#resetLeaderWatchdog(); } return; }

		this.#lastFrameAt = Date.now(); this.#resetLeaderWatchdog();
		if (this.#pendingFullReset && (msg.type === "live" || msg.type === "live_batch" || msg.type === "live_snapshot")) return;
		if (msg.type === "leader_hb" || msg.type === "status") {
			if (msg.type === "status" && this.#isForeignEpoch(msg.epoch)) return;
			this.#leaderStatus = msg.status; this.#leaderOpen = msg.status === "open";
			if (msg.type === "leader_hb") this.#noteLeaderProgress(msg.epoch, msg.seq);
			if (this.#store.epoch) {
				if (msg.type === "leader_hb" && (this.#pendingFullReset || this.#isForeignEpoch(msg.epoch))) void this.#resetAndResync();
				else { this.#store.setConnectionStatus(msg.status); if (msg.type === "leader_hb" && this.#leaderSeq > this.#store.appliedSeq) void this.#triggerFollowerGapCatchUp(); }
			}
		} else if (msg.type === "reset") {
			if (!this.#isForeignEpoch(msg.epoch)) this.workspaceChanged(undefined, false);
		} else if (msg.type === "live" || msg.type === "live_batch") {
			if (!this.#store.epoch || this.#isForeignEpoch(msg.epoch)) return;
			if (msg.type === "live") this.#queueLive(msg.event);
			else if (Array.isArray(msg.events)) for (const event of msg.events) this.#queueLive(event);
		} else if (msg.type === "live_snapshot" && (!msg.to || msg.to === this.#tabId) && Array.isArray(msg.events)) {
			if (!this.#store.epoch || this.#isForeignEpoch(msg.epoch)) return;
			this.#flushLive();
			this.#live.mergeTurnSnapshot(msg.events);
			for (const ev of msg.events) this.#syncLiveStatusToStore(ev);
		} else if (msg.type === "sync" || (msg.type === "sync_batch" && Array.isArray(msg.actions) && msg.actions.length > 0)) {
			const actions = msg.type === "sync" ? [msg.action] : msg.actions;
			this.#flushLive(); // Keep durable updates behind earlier live frames.
			const [gap, maxSeq] = syncProgress(actions, this.#store.appliedSeq);
			this.#noteLeaderProgress(msg.epoch, maxSeq);
			if (!this.#store.epoch || this.#pendingFullReset) return;
			if (this.#isForeignEpoch(msg.epoch)) void this.#resetAndResync();
			else if (gap) void this.#triggerFollowerGapCatchUp();
			else this.handleSyncBatch(actions);
		}
	}

	async #triggerFollowerGapCatchUp(): Promise<void> {
		if (this.#followerCatchingUp) return;
		const gen = ++this.#followerGapGen;
		this.#followerCatchingUp = true;
		try {
			let retriedJoin = false;
			while (gen === this.#followerGapGen && this.#running && this.#authed && this.#role === "follower" && this.#store.epoch && this.#leaderSeq > this.#store.appliedSeq) {
				const seqBefore = this.#store.appliedSeq, joined = Boolean(this.#catchUpPromise);
				if (await this.catchUpDelta() !== "ok") return;
				if (this.#store.appliedSeq > seqBefore) { retriedJoin = false; continue; }
				if (joined && !retriedJoin) { retriedJoin = true; continue; }
				return;
			}
		} finally { if (gen === this.#followerGapGen) this.#followerCatchingUp = false; }
	}

	async #triggerSseGapCatchUp(source: EventSourceLike): Promise<void> {
		if (this.#gapCatchUpSource === source) return;
		this.#gapCatchUpSource = source;
		try {
			let retriedJoin = false;
			while (this.#running && this.#authed && this.#stream === source) {
				const seqBefore = this.#store.appliedSeq, joined = Boolean(this.#catchUpPromise), result = await this.catchUpDelta();
				if (this.#stream !== source || !this.#running || !this.#authed) return;
				if (result === "error") { this.#disconnectAndReconnect(); return; }
				if (result !== "ok" || this.#highestSeenSseSeq <= this.#store.appliedSeq) return;
				if (this.#store.appliedSeq > seqBefore) { retriedJoin = false; continue; }
				if (joined && !retriedJoin) { retriedJoin = true; continue; }
				this.#disconnectAndReconnect(); return;
			}
		} finally { if (this.#gapCatchUpSource === source) this.#gapCatchUpSource = null; }
	}

	#noteRateLimit(ms?: number): void {
		if (typeof ms === "number" && ms > 0) this.#pendingRetryAfterMs = Math.max(this.#pendingRetryAfterMs, Math.min(ms, 120_000));
	}
	#scheduleReconnect(): void {
		if (!this.#running || !this.#authed) return;
		this.#clearReconnectTimer();
		const delay = Math.max(this.computeBackoffMs(this.#attempt++), this.#pendingRetryAfterMs);
		this.#pendingRetryAfterMs = 0;
		this.#setAndBroadcastStatus("reconnecting");
		this.#reconnectTimer = setTimeout(() => { this.#reconnectTimer = null; if (this.#running && this.#authed) void this.#runRecovery(++this.#recoverGen); }, delay);
	}

	#reconcileActorFromStore(actorId: string): void {
		const actor = this.#store.actors.get(actorId);
		if (!actor) this.#live.clearActor(actorId);
		else if (actor.status !== "running") this.#live.settleActor(actorId, actor.status || "idle");
	}
	#reconcileLiveLaneWithStore(): void { for (const actorId of this.#live.getTrackedActors()) this.#reconcileActorFromStore(actorId); }
	#clearLocalState(clearUserData: boolean): void {
		this.#pendingFullReset = false; this.#highestSeenSseSeq = 0; this.#leaderEpoch = ""; this.#leaderSeq = 0;
		this.#cache.clear(); resetOwnerRailRuntime(this.#store); this.#store.reset(); this.#live.clearAll(); clearLocalBlobCache();
		if (clearUserData) { resetReadingMemory(true); resetWorkspaceDrafts(true); } else suspendWorkspaceDrafts();
	}
	#prepareAtomicReset(target?: string | true): void {
		this.#flushLive(true);
		this.#pendingFullReset = target ?? true; this.#highestSeenSseSeq = 0;
		if (target || !this.#leaderEpoch || this.#leaderEpoch === this.#store.epoch) { this.#leaderEpoch = ""; this.#leaderSeq = 0; }
		this.#cache.clear(); this.#live.clearAll();
	}
	#disconnectAndReconnect(cause?: SseCause): void { recordRumSseDisconnect(this.#streamTag, cause); this.#closeStream(); if (this.#running && this.#authed) this.#scheduleReconnect(); }
	async #resetAndResync(): Promise<"reset"> { if (this.#role === "leader") this.#emit("reset"); this.#prepareAtomicReset(); await this.resync(); return "reset"; }
	#resetFollowerGap(): void { this.#followerGapGen += 1; this.#followerCatchingUp = false; }
	#abortInflight(): void { this.#abortController?.abort(); this.#abortController = null; this.#resyncPromise = null; this.#catchUpPromise = null; }
	#teardownTransport(): void { this.#backfill?.abort(); this.#backfill = null; this.#flushLive(); this.#recoverGen += 1; this.#resetFollowerGap(); this.#clearReconnectTimer(); this.#closeStream(); this.#highestSeenSseSeq = 0; this.#gapCatchUpSource = null; this.#abortInflight(); }
	#closeStream(): void {
		if (this.#heartbeatTimer !== null) { clearInterval(this.#heartbeatTimer); this.#heartbeatTimer = null; }
		if (this.#stream) { this.#stream.close(); this.#stream = null; }
	}
	#clearReconnectTimer(): void { if (this.#reconnectTimer !== null) { clearTimeout(this.#reconnectTimer); this.#reconnectTimer = null; } }
	#clearLeaderHeartbeat(): void { if (this.#leaderHeartbeatTimer !== null) { clearInterval(this.#leaderHeartbeatTimer); this.#leaderHeartbeatTimer = null; } }
	#clearLeaderWatchdog(): void { if (this.#leaderWatchdogTimer !== null) { clearTimeout(this.#leaderWatchdogTimer); this.#leaderWatchdogTimer = null; } }
}

export const syncEngine = new SyncEngine();
