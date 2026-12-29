import type { WireMessage } from "@/core/protocol/types.ts";
import { resolveMessageSeq } from "@/core/state/issue-classify.ts";
import { onReadingMemoryReset, readView, saveView } from "@/core/state/reading-memory.ts";
import { localDayStart } from "@/core/state/relative-time.ts";
import { readStorage, writeStorage } from "@/core/state/drafts.ts";
import { listenWindow } from "@/core/state/utils.ts";
import { useCallback, useSyncExternalStore } from "react";

import { BoundedMap } from "@/core/state/bounded-map.ts";
export { BoundedMap };

export const SCROLL_MEMORY_LIMIT = 50;

export const viewMemory = {
	overviewIssueId: null as string | null, inboxTab: "pending" as "pending" | "flag" | "done", inboxQuery: "",
	mainChatSeenAt: 0, mainChatSeenSeq: 0, scroll: new BoundedMap<string, number>(SCROLL_MEMORY_LIMIT),
};

const MAIN_SEEN_KEY = "leaf.mainChatSeen.v1";
function sharedSubscription(start: () => () => void) {
	const listeners = new Set<() => void>();
	let stop: () => void;
	const subscribe = (fn: () => void) => {
		if (!listeners.size) stop = start();
		listeners.add(fn);
		return () => { listeners.delete(fn); if (!listeners.size) stop(); };
	};
	return { subscribe, emit: () => { for (const fn of listeners) fn(); } };
}

const mainSeen = sharedSubscription(() => typeof window === "undefined" ? () => {} : listenWindow("storage", onMainSeenStorage));
let mainSeenSnap = { at: 0, seq: 0, dbEpoch: undefined as string | undefined };
function readMainChatSeen(dbEpoch?: string, raw = readStorage(MAIN_SEEN_KEY), at = 0, seq = 0) {
	if (dbEpoch === mainSeenSnap.dbEpoch) {
		at = Math.max(at, viewMemory.mainChatSeenAt); seq = Math.max(seq, viewMemory.mainChatSeenSeq);
	}
	try {
		const p = raw && JSON.parse(raw);
		if (p && p.dbEpoch === dbEpoch) {
			if (Number.isFinite(p.at)) at = Math.max(at, p.at);
			if (Number.isFinite(p.seq)) seq = Math.max(seq, p.seq);
		}
	} catch { /* ignore malformed storage */ }
	if (at !== mainSeenSnap.at || seq !== mainSeenSnap.seq || dbEpoch !== mainSeenSnap.dbEpoch) {
		viewMemory.mainChatSeenAt = at; viewMemory.mainChatSeenSeq = seq;
		mainSeenSnap = { at, seq, dbEpoch };
	}
	return mainSeenSnap;
}
function onMainSeenStorage(ev: StorageEvent): void {
	const prev = mainSeenSnap;
	if (ev.key === MAIN_SEEN_KEY && readMainChatSeen(prev.dbEpoch, ev.newValue) !== prev) mainSeen.emit();
}
export function writeMainChatSeen(at: number, seq: number, dbEpoch?: string): void {
	if (!isDocumentVisible()) return;
	const prev = mainSeenSnap, next = readMainChatSeen(dbEpoch, readStorage(MAIN_SEEN_KEY), at, seq);
	writeStorage(MAIN_SEEN_KEY, JSON.stringify(next));
	if (prev !== next) mainSeen.emit();
}
export function useMainChatSeen(dbEpoch?: string) {
	const read = () => readMainChatSeen(dbEpoch);
	return useSyncExternalStore(mainSeen.subscribe, read, read);
}
onReadingMemoryReset((clearStorage) => {
	viewMemory.overviewIssueId = null;
	viewMemory.inboxQuery = "";
	viewMemory.mainChatSeenAt = 0;
	viewMemory.mainChatSeenSeq = 0;
	viewMemory.scroll.clear();
	mainSeenSnap = { at: 0, seq: 0, dbEpoch: undefined };
	if (clearStorage) writeStorage(MAIN_SEEN_KEY, "");
	mainSeen.emit();
});
let mainReadOwners = 0;
const mainReadOwnerListeners = new Set<() => void>();
const notifyMainReadOwners = () => { for (const fn of mainReadOwnerListeners) fn(); };
export const hasMainChatReadOwner = (): boolean => mainReadOwners > 0;
export const registerMainChatReadOwner = (): (() => void) => {
	if (++mainReadOwners === 1) notifyMainReadOwners();
	return () => { if ((mainReadOwners = Math.max(0, mainReadOwners - 1)) === 0) notifyMainReadOwners(); };
};
export const useHasMainChatReadOwner = (): boolean => useSyncExternalStore((fn) => { mainReadOwnerListeners.add(fn); return () => { mainReadOwnerListeners.delete(fn); }; }, hasMainChatReadOwner, () => false);
export const subscribeVisibility = (cb: () => void) => {
	if (typeof document === "undefined") return () => {};
	document.addEventListener("visibilitychange", cb);
	return () => document.removeEventListener("visibilitychange", cb);
};
export const isDocumentVisible = () => typeof document === "undefined" || (document.visibilityState === "visible" && !document.hidden);
export const usePageVisible = (): boolean => useSyncExternalStore(subscribeVisibility, isDocumentVisible, () => true);

const viewport = sharedSubscription(() => listenWindow("resize", viewport.emit));
export const useViewportBelow = (width: number) => useSyncExternalStore(viewport.subscribe, () => window.innerWidth < width, () => false);

let minuteNow = Date.now();
const minute = sharedSubscription(() => {
	let midnight: ReturnType<typeof setTimeout>;
	const tick = () => {
		const next = Date.now();
		// Keep the relative-time cadence, with one extra tick if midnight falls between ticks.
		const untilMidnight = new Date(next).setHours(24, 0, 0, 0) - next;
		clearTimeout(midnight);
		if (untilMidnight < 60_000) midnight = setTimeout(tick, untilMidnight);
		if (next !== minuteNow) { minuteNow = next; minute.emit(); }
	};
	tick();
	const timer = setInterval(tick, 60_000);
	const unsubscribe = subscribeVisibility(() => { if (isDocumentVisible()) tick(); });
	return () => { clearInterval(timer); clearTimeout(midnight); unsubscribe(); };
});
export const useMinuteNow = (): number => useSyncExternalStore(minute.subscribe, () => minuteNow, () => minuteNow);
const readToday = () => localDayStart(minuteNow);
export const useLocalToday = (): number => useSyncExternalStore(minute.subscribe, readToday, readToday);

/** Keep retrying while the issue body is loading, stopping on success or user input. */
export function useScrollMemory<T extends HTMLElement>(key: string | null): (el: T | null) => void {
	return useCallback((el: T | null) => {
		if (!el || !key) return;
		const saved = readView(key)?.body ?? 0;
		let pending = true, width = 0, top = 0, offset = 0, ratio = 0;
		let anchor: Element | null = null;
		const stop = () => { pending = false; };
		const remember = (box: DOMRect, target?: Element) => {
			if (!box.width || !box.height) return;
			width = box.width;
			top = el.scrollTop; ratio = top / (el.scrollHeight || 1);
			const hit = target ?? (top ? document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) : null);
			anchor = hit?.closest("[data-ref-embed-card], p, li, pre, tr, h2, h3") ?? null;
			if (anchor && el.contains(anchor)) offset = anchor.getBoundingClientRect().top - box.top;
			else anchor = null;
		};
		const restore = () => {
			if (pending) { el.scrollTop = saved; if (el.scrollTop >= saved) stop(); }
			const box = el.getBoundingClientRect();
			if (!box.width || !box.height || pending) return;
			// Keep the clicked card or reading block at its old offset across line wrapping.
			if (width && width !== box.width) {
				if (anchor && el.contains(anchor)) el.scrollTop += anchor.getBoundingClientRect().top - box.top - offset;
				else el.scrollTop = ratio * el.scrollHeight;
			}
			remember(box, anchor && el.contains(anchor) ? anchor : undefined);
		};
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(restore);
		if (el.firstElementChild) observer?.observe(el.firstElementChild);
		restore();
		const onScroll = () => {
			if (pending) return;
			saveView(key, { body: el.scrollTop });
			// Widening can clamp scrollTop before ResizeObserver gets the new layout.
			const box = el.getBoundingClientRect();
			if (box.width === width && el.scrollTop !== top) remember(box);
		};
		const onClick = (event: MouseEvent) => remember(el.getBoundingClientRect(), event.target as Element);
		el.addEventListener("click", onClick, true);
		el.addEventListener("scroll", onScroll);
		for (const event of ["wheel", "pointerdown", "keydown"]) el.addEventListener(event, stop);
		return () => {
			observer?.disconnect(); el.removeEventListener("scroll", onScroll); el.removeEventListener("click", onClick, true);
			for (const event of ["wheel", "pointerdown", "keydown"]) el.removeEventListener(event, stop);
		};
	}, [key]);
}

const MIN_VISIBLE_MSG_PX = 16;
const hasRect = (r?: DOMRect) => Boolean(r && (r.width > 0 || r.height > 0 || r.top !== 0 || r.bottom !== 0));
function isMessageBodyVisible(scrollEl: HTMLElement, msgEl: HTMLElement): boolean {
	if (!scrollEl.isConnected || !msgEl.isConnected) return false;
	const rr = scrollEl.getBoundingClientRect(), br = msgEl.querySelector<HTMLElement>("[data-turn-answer]")?.getBoundingClientRect();
	return isMainMessageInViewport(rr, hasRect(br) ? br! : msgEl.getBoundingClientRect());
}
export function isMainMessageInViewport(rr: DOMRectReadOnly, tr: DOMRectReadOnly): boolean {
	if (rr.width <= 0 || rr.height <= 0 || tr.width <= 0 || tr.height <= 0) return false;
	const vv = typeof window !== "undefined" ? window.visualViewport : null;
	const clipTop = vv && vv.height > 0 ? Math.max(rr.top, vv.offsetTop) : typeof window !== "undefined" && window.innerHeight > 0 ? Math.max(rr.top, 0) : rr.top;
	const clipBottom = vv && vv.height > 0 ? Math.min(rr.bottom, vv.offsetTop + vv.height) : typeof window !== "undefined" && window.innerHeight > 0 ? Math.min(rr.bottom, window.innerHeight) : rr.bottom;
	return Math.min(tr.bottom, clipBottom) - Math.max(tr.top, clipTop) >= Math.min(tr.height, MIN_VISIBLE_MSG_PX);
}
export function scanVisibleMainSeen(scrollEl: HTMLElement, unreadById: ReadonlyMap<string, WireMessage>): { at: number; seq: number } {
	const rows = [...scrollEl.querySelectorAll<HTMLElement>("[data-message-id]")];
	const laidOut = typeof IntersectionObserver === "function" || hasRect(scrollEl.getBoundingClientRect()) || scrollEl.clientHeight > 0 || scrollEl.clientWidth > 0 || scrollEl.scrollHeight > 0
		|| hasRect(scrollEl.closest<HTMLElement>("[data-chat-pane]")?.getBoundingClientRect()) || hasRect(document.body?.getBoundingClientRect())
		|| rows.some(el => unreadById.has(el.dataset.messageId ?? "") && (hasRect(el.getBoundingClientRect()) || hasRect(el.querySelector<HTMLElement>("[data-turn-answer]")?.getBoundingClientRect())));
	let at = 0, seq = 0;
	const take = (m: WireMessage) => { at = Math.max(at, m.createdAt); seq = Math.max(seq, resolveMessageSeq(m)); };
	if (!laidOut) { for (const m of unreadById.values()) take(m); return { at, seq }; }
	for (const el of rows) {
		const m = unreadById.get(el.dataset.messageId ?? "");
		if (m && isMessageBodyVisible(scrollEl, el)) take(m);
	}
	return { at, seq };
}
