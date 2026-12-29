import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "@/core/state/utils.ts";
import { HOST_BRIDGE_COMMANDS, HOST_BRIDGE_EVENT_CHANNEL } from "@/data/desktop/invoke-bridge.ts";
import { Button, Icon } from "@/ui/desktop/primitives.tsx";
import { ContextualHint } from "@/ui/ContextualHint.tsx";

export const PANIC_ERROR_EVENT_CHANNEL = "leaf-desktop://panic-error";
export const SHORTCUT_WARNING_EVENT_CHANNEL = "leaf-desktop://shortcut-warning";

interface NativePanicErrorPayload {
	source?: string | null;
	action?: string | null;
	code?: string | null;
	message?: string | null;
}

interface NativeShortcutWarningPayload {
	type?: string | null;
	action?: string | null;
	registered: boolean;
	requestedShortcut?: string | null;
	activeShortcut?: string | null;
	error?: string | null;
}

interface NativePanicBannerState {
	engaged: boolean;
	engagedAt?: string | null;
	source?: string | null;
}

type TauriInvoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;
type TauriListen = (channel: string, handler: (payload: unknown) => void) => Promise<() => void>;

export interface NativePanicAlertsBannerProps {
	invoke?: TauriInvoke | null;
	listen?: TauriListen | null;
	macOverlay?: boolean;
}

function getDefaultInvoke(): TauriInvoke | null {
	if (typeof globalThis === "undefined") return null;
	const g = globalThis as Record<string, unknown>;
	const tauri = g.__TAURI__ as { core?: { invoke?: TauriInvoke } } | undefined;
	const internals = g.__TAURI_INTERNALS__ as { invoke?: TauriInvoke } | undefined;
	const fn = tauri?.core?.invoke ?? internals?.invoke;
	return typeof fn === "function" ? fn : null;
}

function getDefaultListen(): TauriListen | null {
	if (typeof globalThis === "undefined") return null;
	const g = globalThis as Record<string, unknown>;
	const tauri = g.__TAURI__ as
		| { event?: { listen?: (ch: string, cb: (ev: { payload: unknown }) => void) => Promise<() => void> } }
		| undefined;
	const listenFn = tauri?.event?.listen;
	if (typeof listenFn !== "function") return null;
	return (channel, handler) => listenFn(channel, (ev) => handler(ev.payload));
}

function isObjectRecord(v: unknown): v is Record<string, unknown> {
	return Boolean(v && typeof v === "object");
}

function nonEmptyString(v: unknown): string | null {
	return typeof v === "string" && v.trim() ? v.trim() : null;
}

function normalizePanicError(raw: unknown): NativePanicErrorPayload | null {
	if (!isObjectRecord(raw)) return null;
	const source = nonEmptyString(raw.source);
	const action = nonEmptyString(raw.action);
	const code = nonEmptyString(raw.code);
	const message = nonEmptyString(raw.message);
	if (!message && !code && !source && !action) return null;
	return { source, action, code, message };
}

function normalizeShortcutWarning(raw: unknown): NativeShortcutWarningPayload | null {
	if (!isObjectRecord(raw)) return null;
	const requestedShortcut = nonEmptyString(raw.requestedShortcut);
	const activeShortcut = nonEmptyString(raw.activeShortcut);
	const error = nonEmptyString(raw.error);
	const registered = raw.registered === true && Boolean(activeShortcut);
	if (!requestedShortcut && !activeShortcut && !error) return null;
	return {
		type: nonEmptyString(raw.type) ?? "shortcut_warning",
		action: nonEmptyString(raw.action) ?? "emergency_stop",
		registered,
		requestedShortcut,
		activeShortcut,
		error,
	};
}

function formatPanicSourceLabel(source?: string | null): string | null {
	switch (source) {
		case "hotkey":
			return "全局快捷键";
		case "menubar":
			return "系统托盘";
		case "panel":
			return "控制台面板";
		case "remote":
			return "远端急停指令";
		default:
			return source ? source : null;
	}
}

function formatPanicErrorTitle(payload: NativePanicErrorPayload): string {
	if (payload.action === "resume_panic") return "解除急停失败";
	if (payload.action === "pause" || payload.action === "resume") return "托盘暂停/恢复操作失败";
	return "紧急停止执行失败";
}

const panicFallback = "异常提示处理未完成，请稍后重试";
function formatPanicErrorDetail(payload: NativePanicErrorPayload): string {
	if (payload.message) return errorMessage(payload, panicFallback);
	if (payload.code) return `桌面应用返回错误（${payload.code}），请重试或检查本机服务状态。`;
	return "未能完成急停操作，请重试。";
}

export const nativeBannerProps = (macOverlay?: boolean) => ({
	className: "ldk-notice window-banner",
	"data-tauri-drag-region": macOverlay ? "" : undefined,
	style: { borderRadius: 0, borderLeft: "none", borderRight: "none", borderTop: "none" },
});

/**
 * Native desktop panic & shortcut alert banners mounted inside `NativeDesktopOverlays`.
 *
 * - Hydrates and tracks `panic.engaged` via `leaf_desktop_get_capability_config` and
 *   `leaf-desktop://event` (`type: "config"`), surfacing a prominent Chinese panic banner
 *   with a one-click「解除急停」CTA.
 * - Subscribes to `leaf-desktop://panic-error` and `leaf-desktop://shortcut-warning` so
 *   hotkey conflicts/failures and tray/hotkey panic/resume errors are never silent.
 */
export function NativePanicAlertsBanner({ invoke, listen, macOverlay }: NativePanicAlertsBannerProps = {}) {
	const [panicState, setPanicState] = useState<NativePanicBannerState>({ engaged: false });
	const [resuming, setResuming] = useState(false);
	const [resumeError, setResumeError] = useState<string | null>(null);
	const [panicError, setPanicError] = useState<NativePanicErrorPayload | null>(null);
	const [shortcutWarning, setShortcutWarning] = useState<NativeShortcutWarningPayload | null>(null);
	const aliveRef = useRef(true);
	const panicEpochRef = useRef(0);
	const lastPanicKeyRef = useRef<string | null>(null);
	const dismissedUnboundShortcutRef = useRef(false);

	const applyCapabilityConfig = useCallback((rawConfig: unknown) => {
		if (!aliveRef.current || !isObjectRecord(rawConfig)) return;

		if (isObjectRecord(rawConfig.panic)) {
			const engaged = rawConfig.panic.engaged === true;
			const engagedAt = nonEmptyString(rawConfig.panic.engagedAt);
			const source = nonEmptyString(rawConfig.panic.source);
			const nextKey = engaged ? `engaged|${engagedAt ?? ""}|${source ?? ""}` : "clear";
			if (lastPanicKeyRef.current !== null && engaged && lastPanicKeyRef.current !== nextKey) {
				panicEpochRef.current += 1;
			}
			lastPanicKeyRef.current = nextKey;
			setPanicState({ engaged, engagedAt, source });
			if (!engaged) {
				setResuming(false);
				setResumeError(null);
				setPanicError((prev) => (prev?.action === "resume_panic" ? null : prev));
			}
		}

		if (isObjectRecord(rawConfig.desktopControl)) {
			const registered = rawConfig.desktopControl.panicHotkeyRegistered;
			const requestedShortcut = nonEmptyString(rawConfig.desktopControl.panicHotkey);
			if (registered === false && requestedShortcut && requestedShortcut !== "未绑定" && !dismissedUnboundShortcutRef.current) {
				setShortcutWarning((prev) =>
					prev ?? {
						type: "shortcut_warning",
						action: "emergency_stop",
						registered: false,
						requestedShortcut,
						activeShortcut: null,
						error: null,
					},
				);
			} else if (registered === true) {
				setShortcutWarning((prev) => (prev && prev.action !== "quick_dispatch" && !prev.registered ? null : prev));
			}
			if (rawConfig.desktopControl.quickDispatchHotkeyEnabled === false) {
				setShortcutWarning((prev) => (prev?.action === "quick_dispatch" ? null : prev));
			}
		}
	}, []);

	useEffect(() => {
		aliveRef.current = true;
		const invokeFn = invoke === undefined ? getDefaultInvoke() : invoke;
		const listenFn = listen === undefined ? getDefaultListen() : listen;
		if (!invokeFn && !listenFn) return;

		let cancelled = false;
		const unlisteners: Array<() => void> = [];

		const register = (channel: string, handler: (payload: unknown) => void) => {
			if (!listenFn) return;
			void listenFn(channel, (payload) => {
				if (!cancelled && aliveRef.current) handler(payload);
			})
				.then((off) => {
					if (cancelled) off();
					else unlisteners.push(off);
				})
				.catch(() => undefined);
		};

		register(PANIC_ERROR_EVENT_CHANNEL, (raw) => {
			const parsed = normalizePanicError(raw);
			if (parsed) setPanicError(parsed);
		});

		register(SHORTCUT_WARNING_EVENT_CHANNEL, (raw) => {
			const parsed = normalizeShortcutWarning(raw);
			if (parsed) {
				dismissedUnboundShortcutRef.current = false;
				setShortcutWarning(parsed);
			}
		});

		register(HOST_BRIDGE_EVENT_CHANNEL, (raw) => {
			if (!isObjectRecord(raw)) return;
			if (raw.type === "config" && isObjectRecord(raw.config)) {
				applyCapabilityConfig(raw.config);
			}
		});

		if (invokeFn) {
			void invokeFn(HOST_BRIDGE_COMMANDS.getCapabilityConfig)
				.then((res) => {
					if (!cancelled && aliveRef.current && isObjectRecord(res)) {
						applyCapabilityConfig(res);
					}
				})
				.catch(() => undefined);
		}

		return () => {
			cancelled = true;
			aliveRef.current = false;
			for (const off of unlisteners) off();
		};
	}, [applyCapabilityConfig, invoke, listen]);

	const handleResumePanic = useCallback(async () => {
		const invokeFn = invoke === undefined ? getDefaultInvoke() : invoke;
		if (!invokeFn || resuming) return;
		const startEpoch = panicEpochRef.current;
		const stale = () => !aliveRef.current || panicEpochRef.current !== startEpoch;

		setResuming(true);
		setResumeError(null);
		try {
			await invokeFn(HOST_BRIDGE_COMMANDS.pauseNode, { request: { paused: false } });

			if (stale()) {
				if (aliveRef.current) setResumeError("急停状态已更新，请重新确认。");
				return;
			}
			setPanicState({ engaged: false, engagedAt: null, source: null });
			setResumeError(null);
			setPanicError((prev) => (prev?.action === "resume_panic" ? null : prev));
		} catch (err) {
			if (stale()) return;
			setResumeError(errorMessage(err, panicFallback));
		} finally {
			if (aliveRef.current) setResuming(false);
		}
	}, [invoke, resuming]);

	if (!panicState.engaged && !panicError && !shortcutWarning) return null;

	const sourceLabel = formatPanicSourceLabel(panicState.source);

	return (
		<>
			{panicState.engaged ? (
				<div
					role="alert"
					data-native-panic-banner=""
					data-panic-source={panicState.source ?? ""}
					data-tone="danger"
					{...nativeBannerProps(macOverlay)}
				>
					<ContextualHint kind="blocked" />
					<div className="ldk-notice-body" data-tauri-drag-region="false">
						<p className="ldk-notice-title" data-tauri-drag-region="false">已触发紧急停止</p>
						<div className="ldk-notice-text" data-tauri-drag-region="false">
							已请求中止运行中的本机任务
							{sourceLabel ? `（触发来源：${sourceLabel}）` : ""}
							。请检查任务状态，确认安全后再解除急停。
						</div>
						{resumeError ? (
							<div className="ldk-notice-text" data-native-panic-resume-error="" data-tauri-drag-region="false">
								{resumeError}
							</div>
						) : null}
					</div>
					<div className="ldk-notice-action" data-tauri-drag-region="false">
						<Button
							variant="primary"
							busy={resuming}
							disabled={resuming}
							data-native-panic-resume=""
							data-tauri-drag-region="false"
							onClick={() => void handleResumePanic()}
						>
							<Icon name="refresh" />
							<span>{resuming ? "解除中…" : "解除急停"}</span>
						</Button>
					</div>
				</div>
			) : null}

			{panicError ? (
				<div
					role="alert"
					data-native-panic-error=""
					data-panic-error-code={panicError.code ?? ""}
					data-tone="danger"
					{...nativeBannerProps(macOverlay)}
				>
					<ContextualHint kind="blocked" />
					<div className="ldk-notice-body" data-tauri-drag-region="false">
						<p className="ldk-notice-title" data-tauri-drag-region="false">{formatPanicErrorTitle(panicError)}</p>
						<div className="ldk-notice-text" data-tauri-drag-region="false">{formatPanicErrorDetail(panicError)}</div>
					</div>
					<div className="ldk-notice-action" data-tauri-drag-region="false">
						<Button
							variant="secondary"
							data-native-panic-error-dismiss=""
							data-tauri-drag-region="false"
							onClick={() => setPanicError(null)}
						>
							知道了
						</Button>
					</div>
				</div>
			) : null}

			{shortcutWarning ? (
				<div
					role="status"
					data-native-shortcut-warning=""
					data-shortcut-registered={shortcutWarning.registered ? "true" : "false"}
					data-tone="warn"
					{...nativeBannerProps(macOverlay)}
				>
					<ContextualHint kind="blocked" />
					<div className="ldk-notice-body" data-tauri-drag-region="false">
						<p className="ldk-notice-title" data-tauri-drag-region="false">
							{shortcutWarning.action === "quick_dispatch"
								? "全局快速派发快捷键未注册"
								: shortcutWarning.registered && shortcutWarning.activeShortcut
									? `全局急停快捷键已切换为 ${shortcutWarning.activeShortcut}`
									: "全局急停快捷键未注册"}
						</p>
						<div className="ldk-notice-text" data-tauri-drag-region="false">
							{shortcutWarning.action === "quick_dispatch"
								? `快捷键 ${shortcutWarning.requestedShortcut ?? "全局快速派发快捷键"} 注册失败（可能被系统或其他应用占用），可通过系统托盘触发快速派发，或直接在主界面发送消息。`
								: shortcutWarning.registered && shortcutWarning.activeShortcut
									? `原快捷键 ${shortcutWarning.requestedShortcut ?? "默认快捷键"} 已被系统或其他应用占用，已自动降级为 ${shortcutWarning.activeShortcut}，也可随时通过系统托盘触发急停。`
									: `快捷键 ${shortcutWarning.requestedShortcut ?? "全局急停快捷键"} 注册失败（可能被系统或其他应用占用），请通过系统托盘菜单或主界面操作急停。`}
						</div>
					</div>
					<div className="ldk-notice-action" data-tauri-drag-region="false">
						<Button
							variant="secondary"
							data-native-shortcut-warning-dismiss=""
							data-tauri-drag-region="false"
							onClick={() => {
								dismissedUnboundShortcutRef.current = true;
								setShortcutWarning(null);
							}}
						>
							知道了
						</Button>
					</div>
				</div>
			) : null}
		</>
	);
}
