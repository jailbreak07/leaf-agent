import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { errorMessage, focusableItems } from "@/core/state/utils.ts";
import {
	normalizeQuitPayload,
	QUIT_CONFIRMATION_EVENT_CHANNEL,
	type NativeQuitConfirmationPayload,
} from "@/data/desktop/quit-confirmation.ts";
import { nativeBannerProps } from "./NativePanicAlertsBanner.tsx";
import { Button, Icon } from "@/ui/desktop/primitives.tsx";
import { ContextualHint } from "@/ui/ContextualHint.tsx";

export { QUIT_CONFIRMATION_EVENT_CHANNEL } from "@/data/desktop/quit-confirmation.ts";

const UPGRADE_PENDING_EVENT_CHANNEL = "leaf-desktop://upgrade-pending";

/**
 * Plain-language Chinese fallback copy matching Rust `format_quit_confirmation_message`.
 * Unknown status is always rendered explicitly and never collapsed to zero active tasks.
 */
export function formatQuitConfirmationFallback(
	payload: Pick<NativeQuitConfirmationPayload, "activeTaskCount" | "unknown">,
): string {
	if (payload.unknown || payload.activeTaskCount === null) {
		return "暂时无法确认是否仍有任务在运行（本地服务未响应），强制退出会中断运行中的任务，重开后请查看工单进度。";
	}
	return `仍有 ${payload.activeTaskCount} 个任务在运行，强制退出会中断，重开后请查看工单进度。`;
}

type TauriInvoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;
type TauriListen = (channel: string, handler: (payload: unknown) => void) => Promise<() => void>;

interface NativeQuitConfirmationDialogProps {
	invoke?: TauriInvoke | null;
	listen?: TauriListen | null;
	/** Optional quit-confirmation payload captured before React mounted (e.g. from lightweight boot shell). */
	initialPrompt?: NativeQuitConfirmationPayload | null;
	/** True when rendered inside macOS Tauri overlay titlebar (`titleBarStyle: "Overlay"` at desktop width). */
	macOverlay?: boolean;
}

function detectMacOverlayDesktop(): boolean {
	if (typeof window !== "undefined" && typeof window.innerWidth === "number" && window.innerWidth > 0 && window.innerWidth < 768) {
		return false;
	}
	if (typeof document !== "undefined") {
		const explicit = document.documentElement?.dataset?.leafPlatform;
		if (explicit) return explicit === "macos-desktop";
	}
	if (typeof window === "undefined") return false;
	const win = window as unknown as Record<string, unknown>;
	if (win.__TAURI_INTERNALS__ == null && win.__TAURI__ == null) return false;
	const nav = typeof navigator !== "undefined"
		? (navigator as Navigator & { userAgentData?: { platform?: string } })
		: null;
	const text = `${nav?.userAgentData?.platform ?? ""} ${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`;
	return !/iphone|ipad|ipod/i.test(text) && /mac|darwin/i.test(text);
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

/**
 * Native desktop quit confirmation dialog (P1-14).
 * Listens for `leaf-desktop://quit-confirmation-needed` from the Tauri host whenever tray quit,
 * OS quit (Cmd+Q), or Linux window close detects active background tasks OR an unknown/unreachable
 * runtime state, letting the owner explicitly force-quit or cancel and keep running.
 */
export function NativeQuitConfirmationDialog({ invoke, listen, initialPrompt, macOverlay }: NativeQuitConfirmationDialogProps = {}) {
	const [prompt, setPrompt] = useState<NativeQuitConfirmationPayload | null>(() => normalizeQuitPayload(initialPrompt));
	const [upgradePending, setUpgradePending] = useState(prompt?.source === "package_upgrade");
	const [autoMacOverlay, setAutoMacOverlay] = useState<boolean>(() =>
		typeof macOverlay === "boolean" ? macOverlay : detectMacOverlayDesktop(),
	);
	const [busy, setBusy] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const aliveRef = useRef(true);
	const promptOpenRef = useRef(Boolean(initialPrompt));
	const dialogRef = useRef<HTMLDialogElement | null>(null);
	const previousFocusRef = useRef<HTMLElement | null>(null);
	const effectiveMacOverlay = typeof macOverlay === "boolean" ? macOverlay : autoMacOverlay;

	useEffect(() => {
		if (typeof macOverlay === "boolean" || typeof window === "undefined") return;
		const sync = () => setAutoMacOverlay(detectMacOverlayDesktop());
		sync();
		window.addEventListener("resize", sync);
		return () => window.removeEventListener("resize", sync);
	}, [macOverlay]);

	useEffect(() => {
		aliveRef.current = true;
		const listenFn = listen === undefined ? getDefaultListen() : listen;
		if (!listenFn) return;

		let cancelled = false;
		const unlisteners: Array<() => void> = [];
		const register = (off: () => void) => {
			if (cancelled) off();
			else unlisteners.push(off);
		};

		void listenFn(QUIT_CONFIRMATION_EVENT_CHANNEL, (raw) => {
			if (cancelled || !aliveRef.current) return;
			const parsed = normalizeQuitPayload(raw);
			if (!parsed) return;
			setBusy(false);
			setActionError(null);
			if (parsed.source === "package_upgrade") setUpgradePending(true);
			promptOpenRef.current = true;
			setPrompt(parsed);
		})
			.then(register)
			.catch(() => undefined);

		const showPending = (pending: unknown) => {
			if (!cancelled && pending === true) setUpgradePending(true);
		};
		void listenFn(UPGRADE_PENDING_EVENT_CHANNEL, showPending)
			.then(async (off) => {
				register(off);
				// Recover events missed during boot or a Gateway port change.
				const invokeFn = invoke === undefined ? getDefaultInvoke() : invoke;
				if (!cancelled && invokeFn) showPending(await invokeFn("leaf_desktop_upgrade_pending"));
			})
			.catch(() => undefined);

		return () => {
			cancelled = true;
			aliveRef.current = false;
			for (const off of unlisteners) off();
		};
	}, [invoke, listen]);

	const handleCancel = useCallback(async () => {
		if (busy || !promptOpenRef.current) return;
		promptOpenRef.current = false;
		setPrompt(null);
		setActionError(null);
		const invokeFn = invoke === undefined ? getDefaultInvoke() : invoke;
		if (invokeFn) {
			await invokeFn("leaf_desktop_cancel_quit").catch(() => undefined);
		}
	}, [busy, invoke]);

	const handleConfirmQuit = useCallback(async () => {
		const invokeFn = invoke === undefined ? getDefaultInvoke() : invoke;
		if (!invokeFn || busy) return;
		setBusy(true);
		setActionError(null);
		try {
			await invokeFn("leaf_desktop_confirm_quit");
		} catch (err) {
			if (!aliveRef.current) return;
			setBusy(false);
			setActionError(errorMessage(err, "退出前停服未完成，请重试"));
		}
	}, [busy, invoke]);

	const isOpen = prompt !== null;

	const focusInitialTarget = useCallback((dialog: HTMLDialogElement) => {
		const initialTarget =
			dialog.querySelector<HTMLElement>("[data-quit-cancel]:not([disabled])") ??
			dialog.querySelector<HTMLElement>('button:not([disabled]), [tabindex]:not([tabindex="-1"])') ??
			dialog;
		initialTarget.focus?.();
	}, []);

	useLayoutEffect(() => {
		if (!isOpen || typeof document === "undefined") return;
		const dialog = dialogRef.current;
		if (!dialog) return;
		if (document.activeElement instanceof HTMLElement && !dialog.contains(document.activeElement)) {
			previousFocusRef.current = document.activeElement;
		}
		if (!dialog.open) {
			if (typeof dialog.showModal === "function") {
				try {
					dialog.showModal();
				} catch {
					dialog.setAttribute("open", "");
				}
			} else {
				dialog.setAttribute("open", "");
			}
		}
		focusInitialTarget(dialog);
		return () => {
			if (dialog.open || dialog.hasAttribute("open")) {
				if (typeof dialog.close === "function") dialog.close();
				else dialog.removeAttribute("open");
			}
			const prev = previousFocusRef.current;
			previousFocusRef.current = null;
			if (prev?.isConnected) prev.focus?.();
		};
	}, [focusInitialTarget, isOpen]);

	useEffect(() => {
		if (!isOpen || typeof window === "undefined") return;
		const dialog = dialogRef.current;
		const onCancel = (event: Event) => {
			event.preventDefault();
			if (!busy) void handleCancel();
		};
		const onKeyDown = (event: KeyboardEvent) => {
			const currentDialog = dialogRef.current;
			if (!currentDialog) return;
			if (event.key === "Escape") {
				if (event.isComposing || event.keyCode === 229) return;
				event.preventDefault();
				event.stopPropagation();
				if (!busy) void handleCancel();
				return;
			}
			if (event.key === "Tab") {
				// WebKit can skip buttons even in the middle of the dialog's Tab order.
				event.preventDefault();
				event.stopPropagation();
				const focusables = focusableItems(currentDialog);
				const count = focusables.length;
				if (!count) {
					currentDialog.focus();
					return;
				}
				const index = focusables.findIndex(el => el === document.activeElement);
				const next = index < 0 ? (event.shiftKey ? count - 1 : 0) : (index + (event.shiftKey ? -1 : 1) + count) % count;
				focusables[next]!.focus();
				return;
			}
			// Strictly isolate keyboard input from underlying modals/inputs (e.g. Enter submitting "新建工单" or Cmd+K).
			if (event.target instanceof Node && !currentDialog.contains(event.target)) {
				event.preventDefault();
				event.stopPropagation();
				focusInitialTarget(currentDialog);
			}
		};
		dialog?.addEventListener("cancel", onCancel);
		window.addEventListener("keydown", onKeyDown, true);
		return () => {
			dialog?.removeEventListener("cancel", onCancel);
			window.removeEventListener("keydown", onKeyDown, true);
		};
	}, [busy, focusInitialTarget, handleCancel, isOpen]);

	async function restartAfterUpgrade() {
		const invokeFn = invoke === undefined ? getDefaultInvoke() : invoke;
		if (!invokeFn || busy) return;
		setBusy(true);
		setActionError(null);
		try {
			// Ask the host to check live tasks again before starting shutdown.
			await invokeFn("leaf_desktop_restart_after_upgrade");
		} catch {
			if (aliveRef.current) setActionError("重启请求失败，请重试。");
		} finally {
			if (aliveRef.current) setBusy(false);
		}
	}

	if (!prompt) {
		if (!upgradePending) return null;
		return (
			<div
				role="status"
				data-native-upgrade-pending=""
				{...nativeBannerProps(effectiveMacOverlay)}
			>
				<ContextualHint kind="blocked" />
				<div className="ldk-notice-body">
					<p className="ldk-notice-title">新版已安装，重启后生效</p>
					{actionError ? (
						<div className="ldk-notice-text">
							<span role="alert">{actionError}</span>
						</div>
					) : null}
				</div>
				<div className="ldk-notice-action">
					<Button variant="primary" busy={busy} onClick={() => void restartAfterUpgrade()}>
						重启切换新版
					</Button>
				</div>
			</div>
		);
	}

	// A later tray or window-close request may still carry ordinary quit copy.
	const description = upgradePending && prompt.source !== "package_upgrade"
		? formatQuitConfirmationFallback(prompt) + "退出后将自动重启并切换到新版。"
		: prompt.message ?? formatQuitConfirmationFallback(prompt);

	return (
		<dialog
			ref={dialogRef}
			role="alertdialog"
			aria-modal="true"
			aria-labelledby="leaf-quit-confirm-title"
			aria-describedby="leaf-quit-confirm-desc"
			tabIndex={-1}
			data-native-quit-confirmation=""
			data-quit-unknown={prompt.unknown ? "true" : "false"}
			data-quit-active-count={prompt.activeTaskCount !== null ? String(prompt.activeTaskCount) : ""}
			style={{
				position: "fixed",
				inset: 0,
				zIndex: 9999,
				width: "100%",
				height: "100%",
				maxWidth: "none",
				maxHeight: "none",
				margin: 0,
				border: 0,
				boxSizing: "border-box",
				overflow: "auto",
				display: "flex",
				alignItems: "center",
				justifyContent: "center",
				background: "var(--scrim, rgba(15, 23, 42, 0.56))",
				color: "inherit",
				padding: "16px",
			}}
		>
			<div
				style={{
					width: "100%",
					maxWidth: "440px",
					borderRadius: "var(--radius-md, 12px)",
					background: "var(--sheet)",
					color: "var(--ink)",
					border: "1px solid var(--edge)",
					boxShadow: "var(--shadow-dialog, 0 20px 45px rgba(15, 23, 42, 0.25))",
					padding: "20px",
					display: "flex",
					flexDirection: "column",
					gap: "12px",
				}}
			>
				<div style={{ display: "flex", alignItems: "center", gap: "8px", fontWeight: 600, fontSize: "15px" }}>
					<Icon name="alert" size={18} />
					<span id="leaf-quit-confirm-title">
						{prompt.unknown ? "无法确认后台任务状态，是否强制退出？" : "仍有后台任务正在运行，确认退出？"}
					</span>
				</div>
				<div id="leaf-quit-confirm-desc" className="space-y-2 text-meta leading-relaxed text-ink-2">
					{description.split(/(?<=。)(?=.)/u).map((sentence, index) => (
						<p key={index} className={index === 0 ? "font-medium text-ink" : undefined}>{sentence}</p>
					))}
				</div>
				{actionError && (
					<p role="alert" style={{ margin: 0, fontSize: "12px", color: "var(--danger-ink, var(--danger))" }}>
						{actionError}
					</p>
				)}
				<div className="mt-1 flex flex-wrap justify-end gap-3">
					<Button
						variant="primary"
						className="focus:outline-2 focus:outline-offset-2 focus:outline-focus"
						data-quit-cancel=""
						disabled={busy}
						onClick={() => void handleCancel()}
					>
						取消（继续运行）
					</Button>
					<Button
						variant="quiet-danger"
						className="text-danger-ink! shadow-none! hover:bg-danger-surface!"
						data-quit-confirm=""
						disabled={busy}
						onClick={() => void handleConfirmQuit()}
					>
						{busy ? "正在退出…" : upgradePending ? "强制退出并重启" : "强制退出"}
					</Button>
				</div>
			</div>
		</dialog>
	);
}
