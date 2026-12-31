import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "@/core/state/utils.ts";
import { redactSecretLike } from "@/data/desktop/secrets.ts";
import { isLocalRuntimeAutoRestarting, LOCAL_RUNTIME_BOOT_EVENT_CHANNEL, LOCAL_RUNTIME_EXITED_EVENT_CHANNEL } from "./runtime-events.ts";
import type { ResolvedDesktopDeepLink } from "@/data/desktop/deep-link.ts";
import { NativeDeepLinkBridge } from "./NativeDeepLinkBridge.tsx";
import { nativeBannerProps, NativePanicAlertsBanner, type NativePanicAlertsBannerProps } from "./NativePanicAlertsBanner.tsx";
import { Button, Icon } from "@/ui/desktop/primitives.tsx";
import { ContextualHint } from "@/ui/ContextualHint.tsx";
import { copyTextWithFallback } from "@/data/desktop/platform-ui.ts";

interface NativeRuntimeRecoveryStatusPayload {
	phase?: "starting" | "ready" | "error" | "crashed" | string;
	errorCode?: string | null;
	detail?: string | null;
	logPath?: string | null;
	gatewayUrl?: string | null;
	generation?: number;
	launchGeneration?: number;
	exitCode?: number | null;
	signal?: string | null;
	canRestart?: boolean | null;
	autoRestarting?: boolean | null;
	circuitOpen?: boolean | null;
	restartAttempt?: number | null;
	maxRestartAttempts?: number | null;
	nextRetryDelayMs?: number | null;
}

type TauriInvoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;
type TauriListen = (channel: string, handler: (payload: unknown) => void) => Promise<() => void>;

interface NativeRuntimeRecoveryBannerProps extends NativePanicAlertsBannerProps {
	onRecovered?: (gatewayUrl?: string | null) => void;
	onDeepLink?: (resolved: ResolvedDesktopDeepLink) => void;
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

function generationOf(payload: NativeRuntimeRecoveryStatusPayload): number | null {
	const raw = typeof payload.generation === "number" ? payload.generation : payload.launchGeneration;
	return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

function isObjectRecord(v: unknown): v is Record<string, unknown> {
	return Boolean(v && typeof v === "object");
}

function normalizeExitPayload(raw: unknown, defaultPhase: "crashed" | "error"): NativeRuntimeRecoveryStatusPayload {
	if (!isObjectRecord(raw)) return { phase: defaultPhase };
	const phase = typeof raw.phase === "string" && raw.phase.trim() ? raw.phase.trim() : defaultPhase;
	return {
		phase,
		errorCode: typeof raw.errorCode === "string" ? raw.errorCode : null,
		detail: typeof raw.detail === "string" ? raw.detail : typeof raw.reason === "string" ? raw.reason : null,
		logPath: typeof raw.logPath === "string" ? raw.logPath : null,
		gatewayUrl: typeof raw.gatewayUrl === "string" ? raw.gatewayUrl : null,
		generation: typeof raw.generation === "number" ? raw.generation : undefined,
		launchGeneration: typeof raw.launchGeneration === "number" ? raw.launchGeneration : undefined,
		exitCode: typeof raw.exitCode === "number" ? raw.exitCode : null,
		signal: typeof raw.signal === "string" ? raw.signal : null,
		canRestart: typeof raw.canRestart === "boolean" ? raw.canRestart : null,
		autoRestarting: typeof raw.autoRestarting === "boolean" ? raw.autoRestarting : null,
		circuitOpen: typeof raw.circuitOpen === "boolean" ? raw.circuitOpen : null,
		restartAttempt:
			typeof raw.restartAttempt === "number" && Number.isFinite(raw.restartAttempt) ? raw.restartAttempt : null,
		maxRestartAttempts:
			typeof raw.maxRestartAttempts === "number" && Number.isFinite(raw.maxRestartAttempts)
				? raw.maxRestartAttempts
				: null,
		nextRetryDelayMs:
			typeof raw.nextRetryDelayMs === "number" && Number.isFinite(raw.nextRetryDelayMs)
				? raw.nextRetryDelayMs
				: null,
	};
}

export const AUTO_RESTART_QUIET_GRACE_MS = 15_000;

/**
 * Persistent native runtime crash/exit recovery banner mounted inside the desktop Console shell.
 * Listens for `leaf-desktop://runtime-exited` & `leaf-desktop://boot-status`, guards against stale
 * launch generations, and surfaces a restart CTA invoking `leaf_desktop_retry_local_runtime`.
 */
export function NativeRuntimeRecoveryBanner({ invoke, listen, onRecovered, onDeepLink, macOverlay }: NativeRuntimeRecoveryBannerProps = {}) {
	const [status, setStatus] = useState<NativeRuntimeRecoveryStatusPayload | null>(null);
	const [restarting, setRestarting] = useState(false);
	const [retryError, setRetryError] = useState<string | null>(null);
	const [copiedLogPath, setCopiedLogPath] = useState(false);
	const [autoRestartGraceElapsed, setAutoRestartGraceElapsed] = useState(false);
	const latestGenRef = useRef<number>(-1);
	const recoveryPending = useRef(false);
	const aliveRef = useRef(true);
	const onRecoveredRef = useRef(onRecovered);
	onRecoveredRef.current = onRecovered;

	const applyPayload = useCallback((raw: unknown, fromExitEvent = false) => {
		if (!aliveRef.current) return;
		const payload = normalizeExitPayload(raw, fromExitEvent ? "crashed" : "error");
		const gen = generationOf(payload);
		// P1-13: Once a tagged launch generation (> 0) has been observed, ignore both older
		// generations AND untagged crash/exit payloads so stale replays cannot reopen the banner.
		if (latestGenRef.current > 0 && (gen === null || gen < latestGenRef.current)) return;
		if (gen !== null && latestGenRef.current >= 0 && gen < latestGenRef.current) return;
		if (gen !== null && gen > latestGenRef.current) latestGenRef.current = gen;

		if (payload.phase === "ready") {
			setRestarting(false);
			setRetryError(null);
			setStatus(null);
			if (recoveryPending.current) {
				recoveryPending.current = false;
				onRecoveredRef.current?.(payload.gatewayUrl);
			}
			return;
		}
		if (payload.phase === "crashed" || payload.phase === "error" || fromExitEvent) {
			recoveryPending.current = true;
			setRestarting(false);
			setStatus({ ...payload, phase: payload.phase === "error" ? "error" : "crashed" });
			return;
		}
		if (payload.phase === "starting") {
			// A manual restart has no crash banner, but still needs a resync on ready.
			recoveryPending.current = true;
			setStatus((prev) =>
				prev
					? {
							...prev,
							...payload,
							phase: "starting",
							detail: payload.detail ?? prev.detail,
							logPath: payload.logPath ?? prev.logPath,
							autoRestarting: payload.autoRestarting ?? prev.autoRestarting,
							circuitOpen: payload.circuitOpen ?? prev.circuitOpen,
							restartAttempt: payload.restartAttempt ?? prev.restartAttempt,
							maxRestartAttempts: payload.maxRestartAttempts ?? prev.maxRestartAttempts,
							nextRetryDelayMs: payload.nextRetryDelayMs ?? prev.nextRetryDelayMs,
						}
					: null,
			);
		}
	}, []);

	useEffect(() => {
		aliveRef.current = true;
		const invokeFn = invoke === undefined ? getDefaultInvoke() : invoke;
		const listenFn = listen === undefined ? getDefaultListen() : listen;
		if (!invokeFn && !listenFn) return;

		let cancelled = false;
		const unlisteners: Array<() => void> = [];

		const register = (channel: string, fromExit: boolean) => {
			if (!listenFn) return;
			void listenFn(channel, (payload) => {
				if (!cancelled) applyPayload(payload, fromExit);
			})
				.then((off) => {
					if (cancelled) off();
					else unlisteners.push(off);
				})
				.catch(() => undefined);
		};

		register(LOCAL_RUNTIME_BOOT_EVENT_CHANNEL, false);
		register(LOCAL_RUNTIME_EXITED_EVENT_CHANNEL, true);

		if (invokeFn) {
			void invokeFn("leaf_desktop_get_local_runtime_status")
				.then((res) => {
					if (!cancelled && isObjectRecord(res)) applyPayload(res, false);
				})
				.catch(() => undefined);
		}

		return () => {
			cancelled = true;
			aliveRef.current = false;
			for (const off of unlisteners) off();
		};
	}, [applyPayload, invoke, listen]);

	const isAutoRestarting = status ? isLocalRuntimeAutoRestarting(status) : false;
	const isStarting = status ? status.phase === "starting" || restarting : false;
	const isBusy = isStarting || isAutoRestarting || status?.canRestart === false;

	useEffect(() => {
		if (!isAutoRestarting) {
			setAutoRestartGraceElapsed(false);
			return;
		}
		const timer = setTimeout(() => {
			setAutoRestartGraceElapsed(true);
		}, AUTO_RESTART_QUIET_GRACE_MS);
		return () => {
			clearTimeout(timer);
		};
	}, [isAutoRestarting]);

	const showRecoveryBanner = Boolean(status && (!isAutoRestarting || autoRestartGraceElapsed));

	const handleRestart = useCallback(async () => {
		const invokeFn = invoke === undefined ? getDefaultInvoke() : invoke;
		if (!invokeFn || restarting || isBusy) return;
		setRestarting(true);
		setRetryError(null);
		try {
			const res = await invokeFn("leaf_desktop_retry_local_runtime");
			if (!aliveRef.current) return;
			if (isObjectRecord(res)) applyPayload(res, false);
		} catch (err) {
			if (!aliveRef.current) return;
			setRestarting(false);
			setRetryError(errorMessage(err, "本地运行环境未能自动恢复，请重试"));
		}
	}, [applyPayload, invoke, isBusy, restarting]);

	const attemptText =
		status && typeof status.restartAttempt === "number" && typeof status.maxRestartAttempts === "number"
			? `（第 ${status.restartAttempt}/${status.maxRestartAttempts} 次）`
			: "";
	const titleText = !status
		? ""
		: isAutoRestarting
			? `正在自动重启本地 Leaf 服务${attemptText}…`
			: isStarting
				? "正在重启本地 Leaf 服务…"
				: status.circuitOpen
					? "本地 Leaf 服务连续异常，请手动重启"
					: status.phase === "crashed"
						? "本地 Leaf 服务意外退出"
						: "本地 Leaf 服务启动受阻";
	const rawDetailText = status
		? retryError || status.detail || (status.exitCode != null ? `退出码 ${status.exitCode}` : null)
		: null;
	const detailText = rawDetailText ? redactSecretLike(rawDetailText) : null;
	const safeLogPath = status?.logPath ? redactSecretLike(status.logPath) : null;
	const copyLogPath = useCallback(async () => {
		if (!safeLogPath) return;
		if (await copyTextWithFallback(safeLogPath)) {
			setCopiedLogPath(true);
			window.setTimeout(() => setCopiedLogPath(false), 2_000);
		}
	}, [safeLogPath]);

	return (
		<>
			<NativeDeepLinkBridge invoke={invoke} listen={listen} onDeepLink={onDeepLink} />
			<NativePanicAlertsBanner invoke={invoke} listen={listen} macOverlay={macOverlay} />
			{showRecoveryBanner && status ? (
				<div
					role="alert"
					data-native-runtime-recovery=""
					data-native-runtime-crashed=""
					data-runtime-phase={isAutoRestarting ? "restarting" : isStarting ? "starting" : status.phase}
					data-auto-restarting={isAutoRestarting ? "true" : undefined}
					data-tone={isAutoRestarting ? "warn" : "danger"}
					{...nativeBannerProps(macOverlay)}
				>
					<ContextualHint kind="blocked" />
					<div className="ldk-notice-body" data-tauri-drag-region="false">
						<p className="ldk-notice-title">{titleText}</p>
						{detailText ? <div className="ldk-notice-text">{detailText}</div> : null}
						{safeLogPath ? <div className="ldk-notice-text flex flex-wrap items-center gap-2" data-tauri-drag-region="false">
							<span className="select-text" data-runtime-log-path="">日志：{safeLogPath}</span>
							<Button type="button" variant="secondary" data-runtime-copy-log-path="" data-tauri-drag-region="false" onClick={() => void copyLogPath()}>
								{copiedLogPath ? "已复制路径" : "复制日志路径"}
							</Button>
						</div> : null}
					</div>
					<div className="ldk-notice-action" data-tauri-drag-region="false">
						<Button
							variant="primary"
							busy={isBusy}
							disabled={isBusy}
							data-native-runtime-restart=""
							onClick={() => void handleRestart()}
						>
							<Icon name="refresh" />
							<span>{isAutoRestarting ? "自动重启中…" : isStarting ? "重启中…" : "重启本地服务"}</span>
						</Button>
					</div>
				</div>
			) : null}
		</>
	);
}
