/** Shared contracts, timing defaults, channel scoping, and low-level helpers for SyncEngine. */
import type { UiSnapshot } from "@leaf/platform/ui-prefs";
import type { ConnectionStatus, LiveEvent, SyncAction, WireMessage } from "../../core/protocol/types.ts";
import { hasPersistedWorkspaceDrafts } from "../../core/state/draft-attachments.ts";
import { hasPersistedReadingMemory } from "../../core/state/reading-memory.ts";
import { getApiBase } from "../../core/state/utils.ts";
import type { ColdCache } from "../cold-cache.ts";
import type { LiveLaneStore } from "../live-lane.ts";
import type { AutopilotSnapshot, SyncStore } from "../sync-store.ts";

export interface EventSourceLike {
	addEventListener(type: string, listener: (ev: { data?: string }) => void): void;
	onopen: (() => void) | null;
	onerror: (() => void) | null;
	close(): void;
	readyState?: number;
}

export interface BroadcastChannelLike {
	postMessage(message: unknown): void;
	addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
	removeEventListener?(type: "message", listener: (ev: { data: unknown }) => void): void;
	close(): void;
}

export interface SyncEngineDeps {
	store?: SyncStore;
	live?: LiveLaneStore;
	cache?: ColdCache;
	fetchJson?: <T>(path: string, signal?: AbortSignal) => Promise<T>;
	createEventSource?: (url: string) => EventSourceLike;
	createChannel?: (name: string) => BroadcastChannelLike | null;
	channelName?: string;
	baseBackoffMs?: number;
	maxBackoffMs?: number;
	heartbeatTimeoutMs?: number;
	requestTimeoutMs?: number;
	leaderHeartbeatMs?: number;
	leaderTimeoutMs?: number;
}

export type CatchUpResult = "ok" | "reset" | "auth_required" | "error" | "aborted";
export type TabRole = "standalone" | "leader" | "follower";
export type OptimisticChange =
	| { kind: "add"; clientMutationId: string; message: WireMessage }
	| { kind: "confirm"; clientMutationId: string; seq?: number; inboxSeq?: number }
	| { kind: "remove"; clientMutationId: string };

export type SyncBusMsg =
	| { type: "optimistic"; from: string; to?: string; epoch: string; change: OptimisticChange }
	| { type: "hello" | "bye" | "ping" | "reset" | "live_sync" | "settings_updated" | "auth_restored"; from: string; epoch?: string }
	| { type: "ui_prefs"; from: string; epoch: string; snapshot: UiSnapshot }
	| { type: "autopilot_updated"; from: string; epoch: string; status: AutopilotSnapshot }
	| { type: "db_epoch"; from: string; epoch: string; dbEpoch?: string }
	| { type: "logout"; from: string; reason?: string; epoch?: string; clearUserData?: boolean }
	| { type: "leader"; from: string; claim: string; status: ConnectionStatus; epoch: string; seq: number; open: boolean; to?: string; force?: boolean }
	| { type: "leader_hb"; from: string; status: ConnectionStatus; epoch: string; seq: number }
	| { type: "status"; from: string; status: ConnectionStatus; epoch?: string }
	| { type: "sync"; from: string; epoch: string; action: SyncAction }
	| { type: "sync_batch"; from: string; epoch: string; actions: SyncAction[] }
	| { type: "live_batch"; from: string; epoch: string; events: LiveEvent[] }
	| { type: "live"; from: string; epoch?: string; event: LiveEvent }
	| { type: "live_snapshot"; from: string; to?: string; epoch?: string; events: LiveEvent[] };

export const DEFAULT_BASE_BACKOFF_MS = 500;
export const DEFAULT_MAX_BACKOFF_MS = 30_000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 35_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_BOOTSTRAP_TIMEOUT_MS = 8_000;
export const DEFAULT_LEADER_HEARTBEAT_MS = 2_000;
export const DEFAULT_LEADER_TIMEOUT_MS = 15_000;
export const DEFAULT_CHANNEL_NAME = "leaf-console-sync-v1";
export const MAX_CATCHUP_PAGES = 20;
export const AUTH_WAKE_PROBE_MIN_INTERVAL_MS = 2_000;
export const SESSION_EXPIRED_REASON = "会话已失效，请重新登录";
export const EXPLICIT_SIGN_OUT_REASON = "已退出登录，请重新输入口令";

const GENERIC_SIGNIN_REASON_RE = /^(?:sign in required|请先登录(?:后继续)?)$/i;
export const isGenericSignInReason = (reason?: string): boolean => !reason?.trim() || GENERIC_SIGNIN_REASON_RE.test(reason.trim());
export const hasSavedWorkspaceContext = (): boolean => hasPersistedWorkspaceDrafts() || hasPersistedReadingMemory();
export const posMs = (ms: number): boolean => ms > 0 && Number.isFinite(ms);

let tabInstanceSeq = 0;
let authSignalSeq = 0;

export function nextTabIdentity(): { tabId: string; claim: string } {
	const seq = ++tabInstanceSeq;
	const rand = Math.random().toString(36).slice(2, 8);
	return {
		tabId: `t-${seq}-${rand}`,
		claim: `${String(Date.now()).padStart(14, "0")}:${String(seq).padStart(6, "0")}:${rand}`,
	};
}

export const nextAuthSignalSeq = (): number => ++authSignalSeq;

function normalizeApiBaseScope(raw: string): string {
	const trimmed = raw.trim().replace(/\/+$/, "");
	if (!trimmed || trimmed.startsWith("/")) return trimmed;
	try {
		const parsed = new URL(trimmed);
		const pathname = parsed.pathname.replace(/\/+$/, "");
		const origin =
			typeof location !== "undefined" && (location.protocol === "http:" || location.protocol === "https:")
				? location.origin
				: "";
		return origin && parsed.origin === origin ? pathname : `${parsed.origin}${pathname}`;
	} catch {
		return trimmed;
	}
}

export function resolveSyncChannelName(explicit?: string): string {
	if (explicit) return explicit;
	const scope = normalizeApiBaseScope(getApiBase());
	return scope ? `${DEFAULT_CHANNEL_NAME}:${scope}` : DEFAULT_CHANNEL_NAME;
}

export function defaultEventSourceFactory(url: string): EventSourceLike {
	if (typeof EventSource === "undefined") throw new Error("EventSource unavailable");
	return new EventSource(url, { withCredentials: true }) as unknown as EventSourceLike;
}

export function syncProgress(actions: readonly SyncAction[], applied: number): [boolean, number] {
	let gap = false;
	let maxSeq = 0;
	for (const { seq } of actions) {
		if (seq > Math.max(applied, maxSeq) + 1) gap = true;
		maxSeq = Math.max(seq, maxSeq);
	}
	return [gap, maxSeq];
}

export function fetchJsonWithTimeout<T>(
	fetchJson: <R>(path: string, signal?: AbortSignal) => Promise<R>,
	path: string,
	parentSignal: AbortSignal,
	timeoutMs: number,
): Promise<T> {
	const reqCtrl = new AbortController();
	const onParentAbort = () => reqCtrl.abort(parentSignal.reason);
	if (parentSignal.aborted) reqCtrl.abort(parentSignal.reason);
	else parentSignal.addEventListener("abort", onParentAbort, { once: true });
	let timer: ReturnType<typeof setTimeout> | null = null;
	const cleanup = () => {
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
		parentSignal.removeEventListener("abort", onParentAbort);
	};
	if (posMs(timeoutMs)) {
		timer = setTimeout(() => {
			cleanup();
			reqCtrl.abort(new Error("timeout"));
		}, timeoutMs);
	}
	const req = fetchJson<T>(path, reqCtrl.signal);
	req.then(cleanup, cleanup);
	return req;
}
