/**
 * Transport adapter: turns any `invoke(command, args)` + `listen(event, cb)` pair into a
 * LeafDesktopHostBridge.
 *
 * - Tauri v2:   createInvokeHostBridge({ kind: "tauri", invoke: core.invoke, listen: (e, cb) => event.listen(e, (m) => cb(m.payload)) })
 *
 * Command names are the stable IPC contract implemented by the Tauri host.
 *
 * Fail-closed: every command result and every pushed event is shape-checked. Malformed results reject
 * with `fail_closed`; malformed events are dropped (and reported via `onError`) instead of reaching
 * subscribers that would otherwise throw on them.
 */
import {
	HostBridgeError,
	type HostBridgeErrorCode,
	type HostBridgeKind,
	type LeafDesktopHostBridge,
} from "./contracts.ts";
import {
	isCapabilityConfig,
	isDesktopDeepLinkList,
	isDesktopDeepLinkPayload,
	isHostBridgeEvent,
	isNodeRuntimeStatus,
	isScanSnapshot,
} from "./validate.ts";

export const NOTIFICATION_COMMANDS = {
	send: "leaf_desktop_send_notification",
	unread: "leaf_desktop_set_unread_count",
	focus: "leaf_desktop_focus_main_window",
} as const;
export const SAVE_TEXT_FILE_COMMAND = "leaf_desktop_save_text_file";
export const DEEP_LINK_COMMANDS = {
	takePending: "leaf_desktop_take_pending_deep_links",
} as const;
export const DEEP_LINK_EVENT_CHANNEL = "leaf-desktop://deep-link";

export const HOST_BRIDGE_COMMANDS = {
	scanLocalTools: "leaf_desktop_scan_local_tools",
	getCapabilityConfig: "leaf_desktop_get_capability_config",
	saveCapabilityConfig: "leaf_desktop_save_capability_config",
	pauseNode: "leaf_desktop_pause_node",
	panicStop: "leaf_desktop_panic_stop",
	getNodeStatus: "leaf_desktop_get_node_status",
	openQuickDispatch: "leaf_desktop_open_quick_dispatch",
} as const satisfies Partial<Record<keyof LeafDesktopHostBridge, string>>;

/** Single event channel the host emits `HostBridgeEvent` payloads on. */
export const HOST_BRIDGE_EVENT_CHANNEL = "leaf-desktop://event";

export type InvokeFn = (command: string, args?: Record<string, unknown>) => Promise<unknown>;
export type ListenFn = (channel: string, handler: (payload: unknown) => void) => (() => void) | Promise<() => void>;

export interface InvokeHostBridgeOptions {
	kind: Exclude<HostBridgeKind, "mock">;
	invoke: InvokeFn;
	listen?: ListenFn;
	/**
	 * Receives transport problems that have no caller to reject: a failing `listen()`, malformed
	 * pushed events. Defaults to a no-op so nothing ever surfaces as an unhandled rejection.
	 */
	onError?: (error: HostBridgeError) => void;
}

const KNOWN_CODES: readonly HostBridgeErrorCode[] = ["fail_closed", "not_found", "unavailable"];

/** Normalise host errors (Tauri serialises Rust errors as plain objects/strings) into HostBridgeError. */
export function toHostBridgeError(err: unknown): HostBridgeError {
	if (err instanceof HostBridgeError) return err;
	if (typeof err === "object" && err !== null) {
		const { code, message } = err as { code?: unknown; message?: unknown };
		const c = KNOWN_CODES.includes(code as HostBridgeErrorCode) ? (code as HostBridgeErrorCode) : "unavailable";
		return new HostBridgeError(c, typeof message === "string" ? message : "宿主没有响应");
	}
	return new HostBridgeError("unavailable", typeof err === "string" ? err : "宿主没有响应");
}

const MALFORMED = "宿主返回的数据格式不对，已按默认拒绝处理";

export function createInvokeHostBridge(options: InvokeHostBridgeOptions): LeafDesktopHostBridge {
	const report = (err: unknown) => {
		try {
			options.onError?.(toHostBridgeError(err));
		} catch {
			// An error reporter must never become a new error source.
		}
	};

	/** Invoke + validate. `guard` rejects anything that is not the documented shape (fail closed). */
	const call = async <T>(command: string, args: Record<string, unknown> | undefined, guard: (v: unknown) => v is T): Promise<T> => {
		let result: unknown;
		try {
			result = await options.invoke(command, args);
		} catch (err) {
			throw toHostBridgeError(err);
		}
		if (!guard(result)) throw new HostBridgeError("fail_closed", MALFORMED);
		return result;
	};
	const isVoid = (v: unknown): v is void => v === undefined || v === null;
	const isOpened = (v: unknown): v is { opened: boolean } => typeof v === "object" && v !== null && typeof (v as { opened?: unknown }).opened === "boolean";
	const isOptionalPath = (v: unknown): v is string | null => v === null || typeof v === "string";

	const C = HOST_BRIDGE_COMMANDS;
	return {
		kind: options.kind,
		// AbortSignal is not serialisable; cancellation is best-effort on the JS side.
		scanLocalTools: async (opts) => {
			const cancelled = () => new HostBridgeError("unavailable", "扫描已取消");
			if (opts?.signal?.aborted) throw cancelled();
			const wireOpts = typeof opts?.quick === "boolean" ? { quick: opts.quick } : undefined;
			const result = await call(C.scanLocalTools, wireOpts ? { opts: wireOpts } : undefined, isScanSnapshot);
			if (opts?.signal?.aborted) throw cancelled();
			return result;
		},
		getCapabilityConfig: () => call(C.getCapabilityConfig, undefined, isCapabilityConfig),
		saveCapabilityConfig: (patch) => call(C.saveCapabilityConfig, { patch }, isCapabilityConfig),
		pauseNode: (request) => call(C.pauseNode, { request }, isNodeRuntimeStatus),
		panicStop: (request) => call(C.panicStop, { request }, isCapabilityConfig),
		getNodeStatus: () => call(C.getNodeStatus, undefined, isNodeRuntimeStatus),
		openQuickDispatch: (request) => call(C.openQuickDispatch, { request }, isOpened),
		...(options.kind === "tauri" ? {
			pickWorkspaceDirectory: () => call("leaf_desktop_pick_workspace_directory", undefined, isOptionalPath),
			sendNotification: (title, body, target) => call(NOTIFICATION_COMMANDS.send, { title, body, target }, isVoid),
			setUnreadCount: (count) => call(NOTIFICATION_COMMANDS.unread, { count }, isVoid),
			focusMainWindow: () => call(NOTIFICATION_COMMANDS.focus, undefined, isVoid),
			async saveBinaryFile(name, open) {
				const stream = crypto.randomUUID();
				const save = (phase: string, bytes?: number[]) => call(SAVE_TEXT_FILE_COMMAND,
					{ name, stream, phase, bytes }, (v): v is boolean => typeof v === "boolean");
				if (!await save("startBinary")) return false;
				let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
				try {
					reader = (await open()).getReader();
					// Tauri JSON IPC needs plain byte arrays. Bound each message and await disk backpressure.
					for (let r = await reader.read(); !r.done; r = await reader.read()) {
						for (let i = 0; i < r.value.length; i += 65536) {
							await save("append", Array.from(r.value.subarray(i, i + 65536)));
						}
					}
					return await save("finish");
				} catch (error) {
					await save("abort").catch(() => {});
					throw error;
				} finally {
					await reader?.cancel().catch(() => {});
				}
			},
			saveTextChunk: (name, stream, phase, text) => call(SAVE_TEXT_FILE_COMMAND, { name, stream, phase, text }, (v): v is boolean => typeof v === "boolean"),
			saveTextFile: (name: string, text: string) => call(SAVE_TEXT_FILE_COMMAND, { name, text }, (v): v is boolean => typeof v === "boolean"),
			takePendingDeepLinks: () => call(DEEP_LINK_COMMANDS.takePending, undefined, isDesktopDeepLinkList),
			subscribeDeepLinks(listener, onReady) {
				if (!options.listen) {
					onReady?.();
					return () => {};
				}
				let disposed = false;
				let unlisten: (() => void) | null = null;
				const safeUnlisten = (fn: () => void) => {
					try {
						fn();
					} catch (err) {
						report(err);
					}
				};
				let result: ReturnType<ListenFn>;
				try {
					result = options.listen(DEEP_LINK_EVENT_CHANNEL, (payload) => {
						if (disposed) return;
						if (!isDesktopDeepLinkPayload(payload)) {
							report(new HostBridgeError("fail_closed", MALFORMED));
							return;
						}
						listener(payload);
					});
				} catch (err) {
					report(err);
					return () => {
						disposed = true;
					};
				}
				if (typeof result === "function") {
					unlisten = result;
					onReady?.();
				} else if (result && typeof (result as Promise<unknown>).then === "function") {
					result.then(
						(fn) => {
							if (typeof fn === "function") {
								if (disposed) safeUnlisten(fn);
								else unlisten = fn;
							}
							if (!disposed) onReady?.();
						},
						(err: unknown) => report(err),
					);
				}
				return () => {
					disposed = true;
					const fn = unlisten;
					unlisten = null;
					if (fn) safeUnlisten(fn);
				};
			},
		} : {}),
		subscribe(listener) {
			if (!options.listen) return () => {};
			let disposed = false;
			let unlisten: (() => void) | null = null;
			const safeUnlisten = (fn: () => void) => {
				try {
					fn();
				} catch (err) {
					report(err);
				}
			};
			let result: ReturnType<ListenFn>;
			try {
				result = options.listen(HOST_BRIDGE_EVENT_CHANNEL, (payload) => {
					if (disposed) return;
					if (!isHostBridgeEvent(payload)) {
						report(new HostBridgeError("fail_closed", MALFORMED));
						return;
					}
					listener(payload);
				});
			} catch (err) {
				report(err);
				return () => {
					disposed = true;
				};
			}
			if (typeof result === "function") unlisten = result;
			else if (result && typeof (result as Promise<unknown>).then === "function") {
				result.then(
					(fn) => {
						if (typeof fn !== "function") return;
						if (disposed) safeUnlisten(fn);
						else unlisten = fn;
					},
					(err: unknown) => report(err),
				);
			}
			return () => {
				disposed = true;
				const fn = unlisten;
				unlisten = null;
				if (fn) safeUnlisten(fn);
			};
		},
	};
}
