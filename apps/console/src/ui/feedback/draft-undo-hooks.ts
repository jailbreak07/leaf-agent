import { useLatest } from "@/ui/use-latest.ts";
import { clearDraftAttachments, readDraftAttachments, removeDraftAttachment, subscribeDraftAttachments, type DraftAttachment } from "@/core/state/draft-attachments.ts";
import type { DraftQuote } from "@/core/state/draft-quote.ts";
import { type DraftChoice, clearDraft, flushDraftPersistence, isDraftMemoryOnly, type DraftState, readDraftState, subscribeDraftState, writeDraftState } from "@/core/state/drafts.ts";
import { UNDO_WINDOW_MS, undoScheduler, type PendingUndoEntry } from "@/core/state/receipt-undo.ts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { dismissToast, showUndoToast } from "./Toast.tsx";

const undoToastIds = new Map<string, string>();
function dismissUndoToast(id: string): void { const tid = undoToastIds.get(id); if (tid) { undoToastIds.delete(id); dismissToast(tid, false); } }

function useSyncedChannel<T>(draftKey: string, read: (k: string) => T, subscribe: (k: string, fn: (v: T) => void) => () => void, clearStored: (key: string) => unknown, empty: () => T) {
	const [entry, setEntry] = useState<{ key: string; value: T }>(() => ({ key: draftKey, value: read(draftKey) }));
	const activeKeyRef = useLatest(draftKey);
	const value = entry.key === draftKey ? entry.value : read(draftKey);
	const setValueForKey = useCallback((key: string, next: T) => { if (activeKeyRef.current === key) setEntry({ key, value: next }); }, []);
	useEffect(() => {
		activeKeyRef.current = draftKey;
		setEntry((prev) => { const next = read(draftKey); return prev.key === draftKey && Object.is(prev.value, next) ? prev : { key: draftKey, value: next }; });
		return subscribe(draftKey, (next) => setValueForKey(draftKey, next));
	}, [draftKey, read, subscribe, setValueForKey]);
	const clear = useCallback(() => { clearStored(draftKey); setValueForKey(draftKey, empty()); }, [draftKey, clearStored, empty, setValueForKey]);
	return [value, setValueForKey, clear] as const;
}

const emptyDraft = (): DraftState => ({ text: "", choices: [], quote: null });
const emptyAttachments = (): DraftAttachment[] => [];

export function useSyncedDraft(draftKey: string) {
	const [state, setLocal, clear] = useSyncedChannel(draftKey, readDraftState, subscribeDraftState, clearDraft, emptyDraft);
	useEffect(() => () => { flushDraftPersistence(draftKey); }, [draftKey]);
	const displayed = useLatest({ draftKey, state });
	const refreshDraft = useCallback(() => {
		const next = readDraftState(draftKey);
		if (displayed.current.draftKey === draftKey) displayed.current.state = next;
		setLocal(draftKey, next);
	}, [draftKey, setLocal, displayed]);
	// While a storage event is queued, edits belong to the displayed revision.
	const edit = useCallback((change: { text: string } | { quote: DraftQuote | null }) => {
		const base = displayed.current.draftKey === draftKey ? displayed.current.state : state;
		writeDraftState(draftKey, { text: base.text, choices: base.choices, quote: base.quote, ...change });
		refreshDraft();
	}, [draftKey, state, displayed, refreshDraft]);
	const setDraft = useCallback((text: string) => edit({ text }), [edit]);
	const setQuote = useCallback((quote: DraftQuote) => edit({ quote }), [edit]);
	const clearQuote = useCallback(() => edit({ quote: null }), [edit]);
	return { draft: state.text, quote: state.quote, setQuote, clearQuote, refreshDraft, memoryOnly: isDraftMemoryOnly(draftKey), setDraft, clear };
}

export function useSyncedDraftAttachments(draftKey: string) {
	const [attachments, setLocal, clearAttachments] = useSyncedChannel(draftKey, readDraftAttachments, subscribeDraftAttachments, clearDraftAttachments, emptyAttachments);
	const removeAttachment = useCallback((id: string) => { removeDraftAttachment(draftKey, id); setLocal(draftKey, readDraftAttachments(draftKey)); }, [draftKey, setLocal]);
	const refreshAttachments = useCallback(() => setLocal(draftKey, readDraftAttachments(draftKey)), [draftKey, setLocal]);
	return { attachments, refreshAttachments, removeAttachment, clearAttachments };
}

interface EnqueueUndoOptions<TPayload> {
	id: string; draftKey: string; draftText: string; choices?: DraftChoice[]; quote?: DraftQuote | null;
	label: string; payload: TPayload; windowMs?: number; toastMessage?: string; showToast?: boolean;
	commit: (entry: PendingUndoEntry<TPayload>) => Promise<void> | void; onCancel?: (entry: PendingUndoEntry<TPayload>) => void;
}

/** Shared undo action queue backed by module-level `undoScheduler` (survives component unmounts). */
export function useUndoActionQueue(draftKey?: string) {
	const allPending = useSyncExternalStore(undoScheduler.subscribe, () => undoScheduler.getPending(), () => undoScheduler.getPending());
	const pending = useMemo(() => (draftKey ? allPending.filter((entry) => entry.draftKey === draftKey) : allPending), [allPending, draftKey]);

	const cancel = useCallback((id: string): PendingUndoEntry | null => { dismissUndoToast(id); return undoScheduler.cancel(id); }, []);

	const enqueue = useCallback(<TPayload,>(opts: EnqueueUndoOptions<TPayload>): void => {
		const delayMs = opts.windowMs ?? UNDO_WINDOW_MS;
		clearDraft(opts.draftKey);
		if (delayMs <= 0) {
			const now = Date.now();
			void opts.commit({ id: opts.id, draftKey: opts.draftKey, draftText: opts.draftText, choices: opts.choices, label: opts.label, payload: opts.payload, createdAt: now, commitAt: now });
			return;
		}
		if (opts.showToast) { dismissUndoToast(opts.id); undoToastIds.set(opts.id, showUndoToast(opts.toastMessage ?? opts.label, () => { cancel(opts.id); }, undefined, delayMs)); }
		undoScheduler.enqueue(
			{ id: opts.id, draftKey: opts.draftKey, draftText: opts.draftText, choices: opts.choices, label: opts.label, payload: opts.payload },
			{
				windowMs: delayMs,
				commit: async (item) => { dismissUndoToast(item.id); await opts.commit(item); },
				onCancel: (item) => { dismissUndoToast(item.id); writeDraftState(item.draftKey, { text: item.draftText, choices: item.choices ?? [], quote: opts.quote ?? null }); opts.onCancel?.(item); },
			},
		);
	}, [cancel]);

	return { pending, latestPending: pending[pending.length - 1] ?? null, enqueue, cancel };
}

export async function copyText(text: string | Promise<string>): Promise<boolean> {
	try {
		// WebKit requires starting the write during the click, before the fetch resolves.
		if (typeof text !== "string" && navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
			const blob = text.then(value => new Blob([value], { type: "text/plain" }));
			await Promise.all([blob, navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })])]);
			return true;
		}
		if (typeof text !== "string") text = await text;
		if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
		// A modal dialog makes the rest of the page inert.
		const active = document.activeElement, field = document.createElement("textarea");
		field.value = text; field.readOnly = true; field.style.cssText = "position:fixed;top:0;opacity:0";
		(active?.closest("dialog") ?? document.querySelector("dialog[open]") ?? document.body).append(field);
		try { field.focus({ preventScroll: true }); field.select(); return document.execCommand("copy") === true; }
		finally { field.remove(); if (active instanceof HTMLElement) active.focus({ preventScroll: true }); }
	} catch { return false; }
}

export function useCopyFeedback(resetMs = 1_500) {
	const [state, setState] = useState<"idle" | "copied" | "error">("idle");
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	const reset = useCallback(() => { clearTimeout(timer.current); setState("idle"); }, []);
	const copy = useCallback(async (text: string | Promise<string>) => {
		reset();
		if (!text) return false;
		const ok = await copyText(text);
		setState(ok ? "copied" : "error");
		timer.current = setTimeout(reset, resetMs);
		return ok;
	}, [reset, resetMs]);
	return { copyState: state, copy, reset };
}

/** Tracks non-empty text selection strictly bounded inside `containerRef`, resetting on `resetKey` change. */
export function useElementSelection(containerRef: RefObject<HTMLElement | null>, enabled: boolean, resetKey?: string) {
	const [selectedText, setSelectedText] = useState<string | null>(null);
	const syncSelection = useCallback(() => {
		const root = containerRef.current;
		if (!enabled || !root || typeof window === "undefined") { setSelectedText(null); return; }
		const sel = window.getSelection();
		if (!sel || sel.isCollapsed || sel.rangeCount === 0) { setSelectedText(null); return; }
		const range = sel.getRangeAt(0);
		if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) { setSelectedText(null); return; }
		const text = sel.toString().trim();
		setSelectedText(text.length > 0 ? text : null);
	}, [containerRef, enabled]);
	useEffect(() => { setSelectedText(null); }, [resetKey, enabled]);
	useEffect(() => {
		if (!enabled || typeof document === "undefined") return;
		document.addEventListener("selectionchange", syncSelection);
		return () => document.removeEventListener("selectionchange", syncSelection);
	}, [enabled, syncSelection]);
	const clearSelection = useCallback(() => setSelectedText(null), []);
	return { selectedText, syncSelection, clearSelection };
}

export function useSelectionQuotePosition(active: boolean) {
	const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
	useLayoutEffect(() => {
		if (!active) { setPosition(null); return; }
		const place = () => {
			const selection = window.getSelection();
			if (!selection?.rangeCount || selection.isCollapsed) { setPosition(null); return; }
			const range = selection.getRangeAt(0);
			const rect = range.getBoundingClientRect?.();
			if (!rect?.height) { setPosition(null); return; }
			let top = 0, bottom = window.innerHeight;
			// A virtualized row may be transformed or clipped. Constrain the portal to the scroll pane.
			for (let el = range.startContainer.parentElement; el; el = el.parentElement) {
				if (!/auto|scroll|hidden|clip/.test(getComputedStyle(el).overflowY)) continue;
				const bounds = el.getBoundingClientRect();
				top = Math.max(top, bounds.top);
				bottom = Math.min(bottom, bounds.bottom);
			}
			if (bottom <= top || rect.bottom <= top || rect.top >= bottom) { setPosition(null); return; }
			const y = rect.top >= top + 44 ? rect.top - 40 : rect.bottom + 8;
			setPosition({
				top: Math.max(8, top + 4, Math.min(window.innerHeight - 44, bottom - 36, y)),
				left: Math.max(8, Math.min(window.innerWidth - 124, rect.left)),
			});
		};
		place();
		document.addEventListener("selectionchange", place);
		window.addEventListener("scroll", place, true);
		window.addEventListener("resize", place);
		return () => {
			document.removeEventListener("selectionchange", place);
			window.removeEventListener("scroll", place, true);
			window.removeEventListener("resize", place);
		};
	}, [active]);
	return position;
}

export function useQuoteJump(scopeKey: string, durationMs = 1_300) {
	const [state, setState] = useState<{ key: string; messageId: string; seq: number } | null>(null);
	const scopeRef = useRef(scopeKey), seqRef = useRef(0), timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	scopeRef.current = scopeKey;
	const clearTimer = () => { if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; } };
	useEffect(() => { clearTimer(); setState((p) => (p && p.key !== scopeKey ? null : p)); return clearTimer; }, [scopeKey]);
	const jump = useCallback((messageId: string) => {
		if (!messageId) return;
		clearTimer(); setState({ key: scopeRef.current, messageId, seq: ++seqRef.current });
		timerRef.current = setTimeout(() => { timerRef.current = null; setState(null); }, durationMs);
	}, [durationMs]);
	const quoteJump = useMemo(() => (state?.key === scopeKey ? { messageId: state.messageId, seq: state.seq } : null), [scopeKey, state]);
	return { quoteJump, highlightedMessageId: quoteJump?.messageId ?? null, jump };
}
