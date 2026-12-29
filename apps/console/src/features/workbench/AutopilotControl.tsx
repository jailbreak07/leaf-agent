import { ChevronDown, Play, Square } from "lucide-react";
import { Suspense, createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ApiError } from "@/core/protocol/types.ts";
import { useActiveRuntimeConfigured } from "@/data/runtime-config.ts";
import { apiFetch } from "@/data/api.ts";
import { syncStore, useSyncSlice, type AutopilotSnapshot, type SyncStore } from "@/data/sync-store.ts";
import { dismissToast, showToast } from "@/ui/feedback/Toast.tsx";
import { PortalPopover } from "@/ui/primitives/Tooltip.tsx";
import { lazyWithReload } from "@/ui/lazy-with-reload.ts";

const endpoint = "/api/autopilot";
const AutopilotPanel = lazyWithReload(() => import("./AutopilotPanel.tsx"));
type TimedGear = "2h" | "8h" | "24h";
type Action = TimedGear | "continuous" | "once" | "stop" | "discovery";
const inferGear = (ms: number | null | undefined): TimedGear | undefined => ms && ms > 0 ? (ms <= 7_200_000 ? "2h" : ms <= 28_800_000 ? "8h" : "24h") : undefined;
function changeError(err: unknown) {
	if (err instanceof ApiError) {
		const reason = err.code === "NOT_IMPLEMENTED" ? "当前服务不支持主动推进，请更新后重启" : err.status === 401 ? "登录状态已失效，请重新登录后重试" :
			err.status === 403 ? "当前账号无权切换运行模式" : err.status === 429 ? "操作过于频繁，请稍后重试" :
			err.status >= 500 ? "服务暂时不可用，请稍后重试" : /[\u4e00-\u9fff]/.test(err.message) ? err.message : "";
		return reason ? `切换运行模式失败：${reason}` : "切换运行模式失败，请稍后重试";
	}
	return err instanceof TypeError ? "切换运行模式失败，无法连接服务，请检查连接后重试" : "切换运行模式失败，请稍后重试";
}
const titles = {
	daily: "查看或切换推进模式", once: "正在推进一轮，点击可切换运行时长",
	timed: "主动推进运行中，点击修改时长", continuous: "主动推进持续运行中，点击修改时长",
};
const stopLabel = "停止主动推进，回到日常模式";
export type AutopilotState = ReturnType<typeof useAutopilot>;
const Autopilot = createContext<AutopilotState | null>(null);

// The controller outlives individual headers, including navigation away from main chat during a POST.
function useAutopilot(store: SyncStore) {
	const configured = useActiveRuntimeConfigured();
	const onboardingDone = useSyncSlice(s => s.onboardingDone, Object.is, store);
	const canStart = configured ?? onboardingDone === true;
	const [status, setStatus] = useState<AutopilotSnapshot & { gear?: TimedGear; rawUntil?: number | null }>();
	const [pending, setPending] = useState<Action>();
	const revision = useRef(0), posting = useRef(false), toast = useRef(""), lastPushed = useRef<AutopilotSnapshot | null>(store.getAutopilot());
	const connection = useSyncSlice(s => s.getConnectionStatus(), Object.is, store), pushed = useSyncSlice(s => s.getAutopilot(), Object.is, store);
	const apply = useCallback((next: AutopilotSnapshot, gear?: TimedGear) => {
		if (!next?.ok) throw new Error();
		const now = Date.now(), until = next.mode === "timed" && next.remainingMs != null ? now + next.remainingMs : next.autopilotUntil;
		setStatus(prev => next.mode === "timed" && (!until || until <= now) ? undefined : {
			...next, autopilotUntil: until, rawUntil: next.autopilotUntil,
			gear: next.mode !== "timed" ? undefined : gear ?? (prev?.gear && (next.autopilotUntil == null || prev.rawUntil === next.autopilotUntil) ? prev.gear : inferGear(next.remainingMs ?? (until ? until - now : null))),
		});
	}, []);
	const sync = useCallback(() => {
		if (posting.current) return;
		const id = ++revision.current;
		void apiFetch<AutopilotSnapshot>(endpoint).then(data => { if (id === revision.current) apply(data); }).catch(() => {});
	}, [apply]);
	useEffect(() => { if (pushed !== lastPushed.current) { lastPushed.current = pushed; if (pushed?.ok && !posting.current) { revision.current++; apply(pushed); } } }, [pushed, apply]);
	useEffect(() => {
		sync();
		const visible = () => { if (!document.hidden) sync(); };
		document.addEventListener("visibilitychange", visible);
		return () => document.removeEventListener("visibilitychange", visible);
	}, [sync]);
	// A root returning idle can still have delegated work in flight. Recheck
	// membership on actor transitions, including completion between renders.
	// The kernel may also switch off discovery when the last worker finishes.
	const mode = status?.mode ?? "daily";
	const trackQueue = (mode === "continuous" || mode === "timed") && !status?.allowDiscovery;
	const actors = useSyncSlice(s => (mode === "once" || status?.allowDiscovery) && s.getActors(), Object.is, store, store.subscribeActors);
	const running = useSyncSlice(s => trackQueue && s.getExecution().running, Object.is, store, store.subscribeActors);
	const standby = trackQueue && !running && status?.hasReadyTodo === false;
	// The ready queue is a server projection (including issues outside the bootstrap page).
	useEffect(() => {
		if (trackQueue) {
			let timer: ReturnType<typeof setTimeout>;
			const schedule = () => {
				clearTimeout(timer);
				if (!store.getExecution().running) timer = setTimeout(sync, 250);
			};
			const unsubscribe = store.subscribeIssues(schedule);
			const off = store.subscribeActors(schedule);
			return () => { unsubscribe(); off(); clearTimeout(timer); };
		}
		if (!actors) return;
		const timer = setTimeout(sync, 250);
		return () => clearTimeout(timer);
	}, [actors, trackQueue, store, sync]);
	const recovering = useRef(false);
	useEffect(() => {
		if (connection === "open") {
			if (recovering.current) sync();
			recovering.current = false;
		} else if (connection !== "idle" && connection !== "connecting") recovering.current = true;
	}, [connection, sync]);
	const until = status?.mode === "timed" ? status.autopilotUntil : null;
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		if (!until) return;
		let timer: ReturnType<typeof setTimeout>;
		const tick = () => {
			const time = Date.now();
			setNow(time);
			if (time >= until) { setStatus(undefined); sync(); }
			else timer = setTimeout(tick, Math.min(1000, until - time));
		};
		tick();
		return () => clearTimeout(timer);
	}, [until, sync]);

	async function change(action: Action, allowDiscovery?: boolean) {
		if (posting.current || (action !== "stop" && !canStart && !(action === "discovery" && !allowDiscovery))) return;
		posting.current = true; if (toast.current) dismissToast(toast.current); revision.current++; setPending(action);
		try {
			const body = { action, allowDiscovery, autopilotUntil: action === "discovery" ? status?.rawUntil : undefined };
			const response = await apiFetch<AutopilotSnapshot>(endpoint, { method: "POST", body });
			apply(response, action === "2h" || action === "8h" || action === "24h" ? action : undefined);
			if (action === "discovery") return;
			toast.current = showToast({ message: action === "once" ? "已开始推进一轮，完成后自动回到日常模式" :
				action === "stop" && status?.mode === "once" ? "已回到日常模式" :
				action === "stop" ? "已回到日常模式，已交代的在途任务会正常收尾" :
				action === "continuous" ? "已开启主动推进，可随时在主对话右上角停止" : `已开启主动推进（${parseInt(action)} 小时）` });
		} catch (err) {
			toast.current = showToast({ message: changeError(err), tone: "danger" });
		} finally { posting.current = false; setPending(undefined); }
	}
	return { mode, standby, canStart, allowDiscovery: status?.allowDiscovery === true, pending, selected: mode === "timed" ? status?.gear : mode, change, seconds: Math.max(0, Math.ceil(((until ?? 0) - now) / 1000)) };
}

export const AutopilotProvider = ({ children, store = syncStore }: { children: ReactNode; store?: SyncStore }) => <Autopilot.Provider value={useAutopilot(store)}>{children}</Autopilot.Provider>;

export function AutopilotControl({ children }: { children?: ReactNode }) {
	const state = useContext(Autopilot), [open, setOpen] = useState(false), trigger = useRef<HTMLButtonElement>(null);
	const active = state ? state.mode !== "daily" : false;
	useEffect(() => {
		if (!open) return;
		const dismiss = () => setOpen(false);
		const outside = (event: PointerEvent) => {
			if (event.target instanceof Element && !trigger.current?.contains(event.target) && !event.target.closest("[data-autopilot-panel]")) dismiss();
		};
		window.addEventListener("pointerdown", outside, true);
		window.addEventListener("popstate", dismiss);
		return () => {
			window.removeEventListener("pointerdown", outside, true);
			window.removeEventListener("popstate", dismiss);
		};
	}, [open]);
	if (!state) return children ?? null;
	const { mode, standby, change, pending, seconds } = state;
	const busy = !!pending, title = standby ? "当前无待办且无运行中任务，有新任务会自动继续" : titles[mode];
	const stop = mode === "once" ? "停止本次推进，回到日常模式" : stopLabel;
	const close = () => setOpen(false);
	const clock = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(n => String(n).padStart(2, "0")).join(":");
	return <>
		<div role="group" aria-label={children ? "协作与推进" : "推进模式"} data-autopilot={mode} data-touch-compact=""
			className="inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-md bg-well/75 p-0.5 text-caption text-ink [&>button]:h-full [&>button]:rounded-sm">
			{children && <>{children}<span aria-hidden="true" className="h-3.5 w-px bg-rule" /></>}
			<button type="button" ref={trigger} data-autopilot-trigger="" disabled={busy} title={title} aria-label={title} aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(!open)}
				className="inline-flex items-center gap-1.5 px-2 font-medium transition-colors hover:bg-sheet aria-expanded:bg-sheet aria-expanded:shadow-xs">
				{!active && <span className="hidden @[480px]:inline-flex items-center gap-2 font-normal text-muted">日常模式<span className="h-3.5 w-px bg-rule" /></span>}
				{active ? <span aria-hidden="true" className={standby ? "size-[6px] rounded-full bg-muted" : "size-[6px] rounded-full bg-ok motion-safe:animate-heartbeat"} /> : <Play className="size-3 fill-current" />}
				{mode === "daily" ? "主动推进" : mode === "continuous" ? "一直推进" : mode === "once" ? <>
					<span className="hidden @[480px]:inline">正在推进一轮…</span>
					<span className="@[480px]:hidden">推进一轮…</span>
				</> : <>
					<span className="hidden @[480px]:inline">主动推进 · 剩余 <span className="num-tabular font-mono text-[12px]">{clock}</span></span>
					<span className="@[480px]:hidden"><span className="hidden @[360px]:inline">推进中 · </span><span className="num-tabular font-mono text-[12px]">{seconds >= 3600 ? clock.slice(0, 5) : clock.slice(3)}</span></span>
				</>}
				{standby && " · 待命中"}
				<ChevronDown className="size-3.5 text-muted" />
			</button>
			{active &&
				<>
					<span aria-hidden="true" className="h-3.5 w-px bg-rule" />
					<button
						type="button" data-autopilot-stop="" title={stop} aria-label={stop} disabled={busy} onClick={() => { close(); void change("stop"); }}
						className="inline-flex items-center gap-1 px-2 text-muted transition-colors hover:bg-danger-surface hover:text-danger-ink"><Square className="size-2.5 fill-current" />停止推进
					</button>
				</>}
		</div>
		<PortalPopover keyboardRestoreOnly open={open} anchorRef={trigger} placement="bottom-end" estWidth={336} onClose={close} ariaLabel="运行模式与主动推进" dataAttrs={{ "data-autopilot-panel": "" }}
			className="z-50 empty:invisible max-h-[calc(100dvh-64px)] w-[336px] max-w-[calc(100vw-24px)] overflow-auto rounded-[12px] border border-edge bg-sheet p-3.5 text-[13px] text-ink shadow-menu">
			<Suspense fallback={null}><AutopilotPanel state={state} close={close} stopLabel={stopLabel} /></Suspense>
		</PortalPopover>
	</>;
}
