import { readUi } from "@/core/state/ui-prefs.ts";
import { createListeners } from "@/core/state/utils.ts";
import { ContextualHint } from "@/ui/ContextualHint.tsx";
import { RotateCcw, X } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";

type ToastTone = "neutral" | "ok" | "warn" | "danger";
interface ToastItem { id: string; message: string; tone: ToastTone; undoLabel?: string; onUndo?: () => void; durationMs: number; }
interface ShowToastOptions { message: string; tone?: ToastTone; durationMs?: number; undoLabel?: string; onUndo?: () => void; onExpire?: () => void; }
const DEFAULT_DURATION_MS = 3000, UNDO_DURATION_MS = 5000;
const bus = createListeners(), timers = new Map<string, ReturnType<typeof setTimeout>>(), deadlines = new Map<string, number>(), remaining = new Map<string, number>(), expireCallbacks = new Map<string, () => void>();
let toasts: ToastItem[] = [], seq = 0, paused = false;
const getSnapshot = (): readonly ToastItem[] => toasts;

function armTimer(id: string, ms: number): void {
	if (ms <= 0) return;
	if (paused) { remaining.set(id, ms); return; }
	remaining.delete(id); deadlines.set(id, Date.now() + ms); timers.set(id, setTimeout(() => dismissToast(id, true), ms));
}
function setTimersPaused(next: boolean): void {
	if (paused === next) return;
	paused = next;
	if (!next) { for (const [id, ms] of [...remaining]) armTimer(id, ms); return; }
	const now = Date.now();
	for (const [id, timer] of timers) { clearTimeout(timer); remaining.set(id, Math.max(2000, (deadlines.get(id) ?? now) - now)); deadlines.delete(id); }
	timers.clear();
}

export function dismissToast(id: string, runExpire = false): void {
	const timer = timers.get(id); if (timer !== undefined) { clearTimeout(timer); timers.delete(id); }
	deadlines.delete(id); remaining.delete(id);
	const onExpire = expireCallbacks.get(id); expireCallbacks.delete(id);
	toasts = toasts.filter((t) => t.id !== id); if (toasts.length === 0) paused = false;
	bus.emit(); if (runExpire && onExpire) onExpire();
}

export function showToast(options: ShowToastOptions): string {
	const tone = options.tone ?? "neutral";
	if (!(tone === "danger" || Boolean(options.onUndo)) && !readUi("toastNotify")) { options.onExpire?.(); return ""; }
	const id = `toast-${++seq}`, durationMs = options.durationMs ?? (options.onUndo ? UNDO_DURATION_MS : DEFAULT_DURATION_MS);
	toasts = [...toasts, { id, message: options.message, tone, undoLabel: options.undoLabel, onUndo: options.onUndo, durationMs }];
	if (options.onExpire) expireCallbacks.set(id, options.onExpire);
	armTimer(id, durationMs); bus.emit(); return id;
}

export const showUndoToast = (message: string, onUndo: () => void, onCommit?: () => void, durationMs = UNDO_DURATION_MS): string =>
	showToast({ message, tone: "neutral", durationMs, undoLabel: "撤回", onUndo, onExpire: onCommit });

const TONE_BORDER: Record<ToastTone, string> = {
	neutral: "border-card-edge bg-sheet text-ink", ok: "border-ok-edge bg-ok-surface text-ok-ink",
	warn: "border-warn-edge bg-warn-surface text-warn-ink", danger: "border-danger-edge bg-danger-surface text-danger-ink",
};

export function ToastHost({ dockWidth = 0 }: { dockWidth?: number }) {
	const items = useSyncExternalStore(bus.subscribe, getSnapshot, getSnapshot);
	useEffect(() => {
		const listen = (window as { __TAURI__?: { event?: { listen?: (e: string, cb: (ev: { payload?: { ok?: boolean; fileName?: string } }) => void) => Promise<() => void> } } }).__TAURI__?.event?.listen;
		let off: (() => void) | undefined, dead = false;
		if (typeof listen === "function") void listen("leaf-desktop://download-result", ({ payload }) => { const n = payload?.fileName || "文件"; showToast({ message: payload?.ok ? `已保存 ${n}` : `下载失败：${n}，请检查保存位置和写入权限`, tone: payload?.ok ? "ok" : "danger" }); }).then((fn) => (dead ? fn() : (off = fn))).catch(() => {});
		return () => { dead = true; off?.(); setTimersPaused(false); };
	}, []);
	return <div data-toast-host="" style={dockWidth ? { right: dockWidth + 20 } : undefined} onMouseEnter={() => setTimersPaused(true)} onMouseLeave={() => setTimersPaused(false)}
		onFocusCapture={() => setTimersPaused(true)} onBlurCapture={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setTimersPaused(false); }}
		className="pointer-events-none fixed inset-x-4 bottom-[calc(5rem+env(safe-area-inset-bottom))] max-md:bottom-[calc(11rem+env(safe-area-inset-bottom))] md:left-auto md:right-5 md:bottom-[calc(7rem+env(safe-area-inset-bottom))] md:items-end z-[60] flex flex-col items-center gap-2 empty:hidden">
		{items.some(t => t.tone === "danger" || t.tone === "warn") && <ContextualHint kind="blocked" />}
		{items.map((item) => <div key={item.id} role={item.tone === "danger" ? "alert" : "status"} data-toast-card="" style={{ pointerEvents: "auto" }} className={`flex max-w-full items-center gap-3 rounded-md border px-3.5 py-2.5 text-meta shadow-menu sm:max-w-sm ${TONE_BORDER[item.tone]}`}>
			<span className="min-w-0 flex-1">{item.message}</span>
			{item.onUndo &&
				<button
					type="button" onClick={() => { const undo = item.onUndo; dismissToast(item.id, false); undo?.(); }}
					className="pointer-events-auto inline-flex shrink-0 items-center gap-1 rounded-sm bg-inverse px-2 py-1 text-caption font-medium text-inverse-ink hover:opacity-90">
					<RotateCcw className="h-3 w-3" /><span>{item.undoLabel ?? "撤回"}</span>
				</button>}
			<button type="button" aria-label="关闭提示" onClick={() => dismissToast(item.id, false)} className="pointer-events-auto inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-muted hover:bg-hover hover:text-ink"><X className="h-3.5 w-3.5" /></button>
		</div>)}
	</div>;
}
