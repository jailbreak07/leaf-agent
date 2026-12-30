/** Authentication sign-in/sign-out signaling and wake-driven session probing for SyncEngine. */
import { flushReadingMemory } from "../../core/state/reading-memory.ts";
import { setRumAuthState } from "../../core/telemetry/rum.ts";
import type { SyncStore } from "../sync-store.ts";
import {
	AUTH_WAKE_PROBE_MIN_INTERVAL_MS,
	DEFAULT_BOOTSTRAP_TIMEOUT_MS,
	EXPLICIT_SIGN_OUT_REASON,
	SESSION_EXPIRED_REASON,
	hasSavedWorkspaceContext,
	isGenericSignInReason,
	nextAuthSignalSeq,
	posMs,
	type SyncBusMsg,
	type TabRole,
} from "./contracts.ts";

export class AuthSessionProber {
	readonly #probeSession: (signal?: AbortSignal) => Promise<{ signedIn?: boolean }>;
	readonly #requestTimeoutMs: number;
	#controller: AbortController | null = null;
	#timer: ReturnType<typeof setTimeout> | null = null;
	#promise: Promise<void> | null = null;
	#lastProbeAt = 0;

	constructor(probeSession: (signal?: AbortSignal) => Promise<{ signedIn?: boolean }>, requestTimeoutMs: number) {
		this.#probeSession = probeSession;
		this.#requestTimeoutMs = requestTimeoutMs;
	}

	cancel(): void {
		if (this.#timer !== null) {
			clearTimeout(this.#timer);
			this.#timer = null;
		}
		this.#controller?.abort();
		this.#controller = null;
		this.#promise = null;
	}

	resetLastProbeAt(): void {
		this.#lastProbeAt = 0;
	}

	probeOnWake(isRunning: () => boolean, isAuthed: () => boolean, onSignedIn: () => void): void {
		if (!isRunning() || isAuthed() || this.#promise) return;
		const now = Date.now();
		if (this.#lastProbeAt > 0 && now - this.#lastProbeAt < AUTH_WAKE_PROBE_MIN_INTERVAL_MS) return;
		this.#lastProbeAt = now;
		const controller = new AbortController();
		this.#controller = controller;
		const timeoutMs = posMs(this.#requestTimeoutMs)
			? Math.min(DEFAULT_BOOTSTRAP_TIMEOUT_MS, this.#requestTimeoutMs)
			: DEFAULT_BOOTSTRAP_TIMEOUT_MS;
		this.#timer = setTimeout(() => {
			this.#timer = null;
			controller.abort(new Error("timeout"));
		}, timeoutMs);
		let settled = false;
		let run: Promise<void> | null = null;
		run = this.#probeSession(controller.signal)
			.then((session) => {
				if (controller.signal.aborted || !isRunning() || isAuthed()) return;
				if (session && session.signedIn === true) onSignedIn();
			})
			.catch(() => { /* still unauthenticated or offline */ })
			.finally(() => {
				settled = true;
				if (this.#controller === controller) {
					if (this.#timer !== null) {
						clearTimeout(this.#timer);
						this.#timer = null;
					}
					this.#controller = null;
				}
				if (this.#promise === run) this.#promise = null;
			});
		if (!settled) this.#promise = run;
	}
}

export interface AuthTransitionHost {
	readonly store: SyncStore;
	readonly tabId: string;
	readonly authProber: AuthSessionProber;
	readonly isRunning: () => boolean;
	readonly isAuthed: () => boolean;
	readonly setAuthed: (authed: boolean) => void;
	readonly hasResyncPromise: () => boolean;
	readonly hasStream: () => boolean;
	readonly getRole: () => TabRole;
	readonly getChannelName: () => string;
	readonly ensureChannel: () => void;
	readonly openChannel: () => void;
	readonly suspendChannel: () => void;
	readonly postBus: (msg: SyncBusMsg) => void;
	readonly teardownTransport: () => void;
	readonly clearStreamTag: () => void;
	readonly clearLocalState: (clearUserData: boolean) => void;
	readonly resync: () => Promise<void>;
}

export function applyLocalSignIn(host: AuthTransitionHost, broadcast: boolean): void {
	const wasAuthed = host.isAuthed();
	host.setAuthed(true);
	setRumAuthState(true);
	host.authProber.cancel();
	host.authProber.resetLastProbeAt();
	host.store.setAuthState({ authenticated: true, checked: true });
	if (broadcast && !wasAuthed && host.isRunning()) {
		host.ensureChannel();
		const payload = { from: host.tabId };
		host.postBus({ type: "auth_restored", ...payload });
		try {
			if (typeof window !== "undefined") {
				window.localStorage?.setItem(
					`${host.getChannelName()}:login`,
					JSON.stringify({ ...payload, ts: Date.now(), seq: nextAuthSignalSeq() }),
				);
			}
		} catch { /* ignore */ }
	}
	if (wasAuthed && (host.hasResyncPromise() || host.store.appliedSeq > 0 || host.hasStream() || host.getRole() === "follower")) {
		return;
	}
	if (host.isRunning()) {
		host.openChannel();
		void host.resync();
	}
}

export function applyLocalSignOut(
	host: AuthTransitionHost,
	reason: string | undefined,
	broadcast: boolean,
	clearUserData: boolean,
): void {
	const wasAuthed = host.isAuthed();
	host.setAuthed(false);
	setRumAuthState(false);
	host.authProber.cancel();
	host.authProber.resetLastProbeAt();
	if (!clearUserData) flushReadingMemory();
	const prevAuth = host.store.getAuthState();
	const incoming = reason?.trim();
	const expired = prevAuth.authenticated || (!prevAuth.checked && hasSavedWorkspaceContext());
	const nextReason = clearUserData
		? incoming || EXPLICIT_SIGN_OUT_REASON
		: isGenericSignInReason(incoming)
			? expired
				? SESSION_EXPIRED_REASON
				: !prevAuth.authenticated && prevAuth.reason
					? prevAuth.reason
					: reason
			: reason ?? (!prevAuth.authenticated ? prevAuth.reason : undefined);
	if (broadcast && (wasAuthed || clearUserData)) {
		const payload = {
			from: host.tabId,
			clearUserData,
			...(host.store.epoch ? { epoch: host.store.epoch } : {}),
			...(nextReason !== undefined ? { reason: nextReason } : {}),
		};
		host.postBus({ type: "logout", ...payload });
		try {
			if (typeof window !== "undefined") {
				window.localStorage?.setItem(
					`${host.getChannelName()}:logout`,
					JSON.stringify({ ...payload, ts: Date.now(), seq: nextAuthSignalSeq() }),
				);
			}
		} catch { /* ignore */ }
	}
	host.suspendChannel();
	if (host.isRunning()) host.ensureChannel();
	host.teardownTransport();
	host.clearStreamTag();
	host.store.setAuthState({
		authenticated: false,
		checked: true,
		...(nextReason !== undefined ? { reason: nextReason } : {}),
	});
	host.store.setConnectionStatus("auth_required");
	if (wasAuthed || prevAuth.authenticated || clearUserData) host.clearLocalState(clearUserData);
}
