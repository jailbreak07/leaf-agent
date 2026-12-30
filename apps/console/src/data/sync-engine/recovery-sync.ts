/** Bootstrap hydration resync and paged delta catch-up orchestration for SyncEngine. */
import type { UiSnapshot } from "@leaf/platform/ui-prefs";
import { ApiError, type BootstrapResponse, type ConnectionStatus, type SyncResponse } from "../../core/protocol/types.ts";
import { recordRumUx } from "../../core/telemetry/rum.ts";
import { OWNER_RAIL_PATH, refreshOwnerRail } from "../owner-rail.ts";
import { publishActiveRuntimeConfig } from "../runtime-config.ts";
import { syncEpoch, type SyncStore } from "../sync-store.ts";
import {
	DEFAULT_BOOTSTRAP_TIMEOUT_MS,
	MAX_CATCHUP_PAGES,
	fetchJsonWithTimeout,
	type CatchUpResult,
	type SyncBusMsg,
	type TabRole,
} from "./contracts.ts";

export interface RecoverySyncHost {
	readonly store: SyncStore;
	readonly fetchJson: <T>(path: string, signal?: AbortSignal) => Promise<T>;
	readonly requestTimeoutMs: number;
	readonly isRunning: () => boolean;
	readonly isAuthed: () => boolean;
	readonly clearPendingFullReset: () => void;
	readonly getAttempt: () => number;
	readonly resetAttempt: () => void;
	readonly resetPendingRetryAfter: () => void;
	readonly noteRateLimit: (ms?: number) => void;
	readonly isFrameStale: () => boolean;
	readonly isForeignEpoch: (epoch?: string) => boolean;
	readonly getRole: () => TabRole;
	readonly getLeaderId: () => string | null;
	readonly getLeaderOpen: () => boolean;
	readonly getLeaderStatus: () => ConnectionStatus;
	readonly getLeaderEpoch: () => string;
	readonly getLeaderSeq: () => number;
	readonly resetLeaderWatchdog: () => void;
	readonly clearLeaderWatchdog: () => void;
	readonly clearLeaderState: () => void;
	readonly resetFollowerGap: () => void;
	readonly triggerFollowerGapCatchUp: () => Promise<void>;
	readonly emitBus: (type: SyncBusMsg["type"], extra?: Record<string, unknown>) => void;
	readonly assumeLeaderAndOpenStream: (force?: boolean) => void;
	readonly syncUi: (snapshot?: Partial<UiSnapshot>) => void;
	readonly reconcileLiveLaneWithStore: () => void;
	readonly teardownTransport: () => void;
	readonly abortInflight: () => void;
	readonly getAbortController: () => AbortController | null;
	readonly setAbortController: (controller: AbortController) => AbortController;
	readonly getResyncPromise: () => Promise<void> | null;
	readonly setResyncPromise: (p: Promise<void> | null) => void;
	readonly getCatchUpPromise: () => Promise<CatchUpResult> | null;
	readonly setCatchUpPromise: (p: Promise<CatchUpResult> | null) => void;
	readonly onAuthRequired: (reason?: string) => void;
	readonly scheduleReconnect: () => void;
	readonly resetAndResync: () => Promise<"reset">;
}

export async function runResync(host: RecoverySyncHost, opts?: { silent?: boolean }): Promise<void> {
	if (!host.isAuthed()) {
		host.store.setConnectionStatus("auth_required");
		return;
	}
	const status = host.store.getConnectionStatus();
	const coldStart = host.store.appliedSeq === 0 && !host.store.epoch;

	const existing = host.getResyncPromise();
	if (existing) {
		// A retry shown while reconnecting must supersede the previous request.
		// Otherwise a half-open fetch keeps the button attached to its stale promise.
		if (status === "reconnecting" || status === "offline") host.abortInflight();
		else return existing;
	}
	let settled = false;
	let run: Promise<void> | null = null;
	run = (async () => {
		host.teardownTransport();
		const controller = host.setAbortController(new AbortController());
		const keepReconnecting =
			coldStart && (host.getAttempt() > 0 || status === "reconnecting" || status === "offline" || status === "resetting");
		if (!opts?.silent || host.store.getConnectionStatus() !== "open") {
			host.store.setConnectionStatus(coldStart ? (keepReconnecting ? "reconnecting" : "connecting") : "resetting");
		}
		try {
			const bootT0 = typeof performance !== "undefined" ? performance.now() : 0;
			let prefetchedOwnerRail: Promise<unknown> | null = fetchJsonWithTimeout<unknown>(
				host.fetchJson,
				OWNER_RAIL_PATH,
				controller.signal,
				host.requestTimeoutMs,
			);
			prefetchedOwnerRail.catch(() => {});
			const bootstrapTimeoutMs = Math.min(DEFAULT_BOOTSTRAP_TIMEOUT_MS, host.requestTimeoutMs);
			const bootstrap = await fetchJsonWithTimeout<BootstrapResponse>(
				host.fetchJson,
				"/api/bootstrap",
				controller.signal,
				bootstrapTimeoutMs,
			);
			if (controller.signal.aborted) return;
			host.clearPendingFullReset();
			host.store.setAuthState({ authenticated: true, checked: true });
			host.store.hydrate(bootstrap);
			publishActiveRuntimeConfig({ managedRuntime: bootstrap.managedRuntime, managedQuota: bootstrap.managedQuota });
			host.syncUi(bootstrap);
			if (bootT0 > 0) recordRumUx("bootstrap", performance.now() - bootT0, coldStart ? "cold" : "resync");
			void refreshOwnerRail(host.store, {
				loadJson: (p, sig) =>
					p === OWNER_RAIL_PATH && prefetchedOwnerRail
						? ((hit) => ((prefetchedOwnerRail = null), hit))(prefetchedOwnerRail)
						: fetchJsonWithTimeout<unknown>(host.fetchJson, p, sig, host.requestTimeoutMs),
				signal: controller.signal,
				bypassEtag: true,
			});
			host.reconcileLiveLaneWithStore();
			host.resetAttempt();
			host.resetPendingRetryAfter();

			if (host.isRunning() && host.isAuthed()) {
				const leaderStatus = host.getLeaderStatus();
				const leaderActive =
					!host.isFrameStale() &&
					((host.getLeaderOpen() && leaderStatus === "open") || leaderStatus === "connecting" || leaderStatus === "resetting");
				const epochCompatible = !host.isForeignEpoch(host.getLeaderEpoch());
				if (host.getRole() === "follower" && host.getLeaderId() && leaderActive && epochCompatible) {
					host.store.setConnectionStatus(leaderStatus);
					host.resetLeaderWatchdog();
					if (host.getLeaderOpen()) host.emitBus("live_sync");
					if (host.getLeaderSeq() > host.store.appliedSeq) void host.triggerFollowerGapCatchUp();
				} else {
					const forcePromote = !epochCompatible || (host.getRole() === "follower" && Boolean(host.getLeaderId()));
					if (!epochCompatible) {
						host.clearLeaderWatchdog();
						host.resetFollowerGap();
						host.clearLeaderState();
					}
					host.assumeLeaderAndOpenStream(forcePromote);
				}
			}
		} catch (err) {
			if (controller.signal.aborted) return;
			if (err instanceof ApiError && err.status === 401) {
				host.onAuthRequired(err.message);
				return;
			}
			if (err instanceof ApiError && err.status === 429) host.noteRateLimit(err.retryAfterMs);
			host.scheduleReconnect();
		} finally {
			settled = true;
			if (host.getResyncPromise() === run) host.setResyncPromise(null);
		}
	})();
	if (!settled) host.setResyncPromise(run);
	return run;
}

export async function runCatchUpDelta(host: RecoverySyncHost): Promise<CatchUpResult> {
	if (!host.isAuthed()) return "auth_required";
	const existing = host.getCatchUpPromise();
	if (existing) return existing;
	let settled = false;
	let run: Promise<CatchUpResult> | null = null;
	run = (async (): Promise<CatchUpResult> => {
		let controller: AbortController | null = null;
		try {
			if (host.store.appliedSeq <= 0) return await host.resetAndResync();
			const existingCtrl = host.getAbortController();
			controller = !existingCtrl || existingCtrl.signal.aborted ? host.setAbortController(new AbortController()) : existingCtrl;
			let hasMore = true;
			let pages = 0;
			while (hasMore && pages < MAX_CATCHUP_PAGES) {
				pages += 1;
				const prevSeq = host.store.appliedSeq;
				const res = await fetchJsonWithTimeout<SyncResponse>(
					host.fetchJson,
					`/api/sync?${host.store.syncQuery}&limit=500`,
					controller.signal,
					host.requestTimeoutMs,
				);
				if (controller.signal.aborted) return "aborted";
				if (
					(host.store.epoch && syncEpoch(res) !== host.store.epoch) ||
					(typeof res.seq === "number" && Number.isFinite(res.seq) && res.seq < prevSeq)
				) {
					return await host.resetAndResync();
				}
				if (res.actions.length > 0) host.store.applyBatch(res.actions);
				if (typeof res.seq === "number" && Number.isFinite(res.seq) && res.seq > host.store.appliedSeq) {
					host.store.appliedSeq = res.seq;
				}
				hasMore = res.hasMore && host.store.appliedSeq > prevSeq;
			}
			if (hasMore) return await host.resetAndResync();
			host.reconcileLiveLaneWithStore();
			host.resetPendingRetryAfter();
			return "ok";
		} catch (err) {
			if (controller?.signal.aborted) return "aborted";
			if (err instanceof ApiError) {
				if (err.status === 401) {
					host.onAuthRequired(err.message);
					return "auth_required";
				}
				if (err.status === 410 || err.code === "reset_required") return await host.resetAndResync();
				if (err.status === 429) host.noteRateLimit(err.retryAfterMs);
			}
			return "error";
		} finally {
			settled = true;
			if (host.getCatchUpPromise() === run) host.setCatchUpPromise(null);
		}
	})();
	if (!settled) host.setCatchUpPromise(run);
	return run;
}
