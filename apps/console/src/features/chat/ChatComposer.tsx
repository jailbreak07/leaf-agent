import { createImeGuard } from "@/core/state/ime-composition.ts";
import { BoundedMap } from "@/core/state/bounded-map.ts";
import { flushDraftPersistence, readDraftState, shiftChoices, writeDraftState } from "@/core/state/drafts.ts";
import { toggleComposerDraftItem } from "@/core/state/draft-injection.ts";
import { resolveActorPauseState } from "@/core/state/actor-label.ts";
import { getLatestLiveTurnIssueId, normalizeTraceIssueId } from "@/core/state/live-turn.ts";
import type { LiveLaneStore } from "@/data/live-lane.ts";
import { useLatest } from "@/ui/use-latest.ts";
import type { WireActor, WireMessage } from "@/core/protocol/types.ts";
import { useComposerSession, withoutKey } from "./chat-helpers.ts";
import { AWAITING_NO_TURN_TIMEOUT_MS, INTERRUPT_RESTART_WINDOW_MS, findSettledAwaitingKeys, isInactiveActor,
	type AwaitingReplyMeta, type ChatRetryExtra, type SentMessage } from "./chat-pane-helpers.ts";
import { ChatRuntimeStatusStrip, type ChatRuntimeStatusStripProps } from "./ChatRuntimeStatusStrip.tsx";
import { detectAccidentalSecret } from "@/core/security/secret-detect.ts";
import { appendDraftAttachments, readDraftAttachments, clearDraftAttachments, onWorkspaceDraftsReset, type DraftAttachment } from "@/core/state/draft-attachments.ts";
import type { DraftQuote } from "@/core/state/draft-quote.ts";
import { registerLocalImageDimensions, resolveLocalBlobUrl } from "@/core/state/local-blob-cache.ts";
import { hasOpenNativeDialog, isEditableTarget, listenWindow, isImeComposing, resolveApiPathUrl } from "@/core/state/utils.ts";
import { modKeyLabel, readSendShortcut, subscribeSendShortcut, writeSendShortcut } from "@/core/state/platform.ts";
import type { ColdCache } from "@/data/cold-cache.ts";
import { useInlineRefAutocomplete } from "@/data/inline-ref-autocomplete.ts";
import { useSyncSlice, type SyncStore } from "@/data/sync-store.ts";
import { accessibleFrameDocument, extractClipboardUploadFiles, extractDataTransferFiles, hasDraggedFiles, insertPastedPlainText, isOtherEditablePasteTarget, readPastedPng, toDomElement } from "@/data/upload-attachment.ts";
import { loadTimeline } from "./ChatTimeline.tsx";
import { UndoCountdownBar, type UndoCountdownEntry } from "@/ui/feedback/UndoCountdownBar.tsx";
import { useCopyFeedback } from "@/ui/feedback/draft-undo-hooks.ts";
import { ContextualHint } from "@/ui/ContextualHint.tsx";
import { lazyWithReload, preloadable } from "@/ui/lazy-with-reload.ts";
import { Button } from "@/ui/primitives/Button.tsx";
import { ArrowUp, ArrowLeftRight, Clock, FileText, Loader2, Paperclip, RotateCcw, Sparkles, Square, X } from "lucide-react";
import { Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type ClipboardEvent, type KeyboardEvent, type ReactNode, type RefObject } from "react";

const COMPOSER_UPLOAD_LIMIT_LABEL = "25 MB", MODAL_SEL = 'dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]';
const SECRET_SCAN_LIMIT = 16_384;
// Uploads outlive the dock. Keep only the send mode, never a stale draft, callback or attachment.
const queuedDrafts = new Map<string, boolean>();
const MAX_SENT_HISTORY = 50;
const sentComposerHistory = new BoundedMap<string, string[]>(32);
const readSentHistory = (key: string): string[] => {
	const entries = sentComposerHistory.get(key);
	if (entries) sentComposerHistory.set(key, entries);
	return entries ?? [];
};
onWorkspaceDraftsReset(() => { queuedDrafts.clear(); sentComposerHistory.clear(); });
const [preloadRefMenu, InlineRefMenu] = preloadable(() => import("@/ui/feedback/InlineRefMenu.tsx"), m => m.InlineRefMenu);
export { preloadRefMenu };
const ImageCropDialog = lazyWithReload(() => import("@/ui/feedback/ImageCropDialog.tsx").then((m) => ({ default: m.ImageCropDialog })));
function isVisibleComposerSurface(bar: HTMLElement | null, textarea: HTMLTextAreaElement | null): boolean {
	if (!bar?.isConnected || !textarea?.isConnected || textarea.disabled || hasOpenNativeDialog(bar)) return false;
	for (let cur: HTMLElement | null = bar; cur; cur = cur.parentElement) {
		if (cur.hidden || cur.getAttribute("aria-hidden") === "true" || cur.hasAttribute("inert")) return false;
		if (typeof getComputedStyle === "function") { const cs = getComputedStyle(cur); if (cs.display === "none" || cs.visibility === "hidden") return false; }
	}
	return true;
}
function isTargetInUploadZone(target: EventTarget | null, bar: HTMLElement): boolean {
	const raw = toDomElement(target), el = raw && raw.ownerDocument !== bar.ownerDocument ? (raw.ownerDocument?.defaultView?.frameElement ?? null) : raw;
	if (!el || bar.contains(el)) return true;
	const modal = bar.closest(MODAL_SEL);
	return modal ? modal.contains(el) : !el.closest('[data-pane="inbox"]');
}

export interface ComposerAttachment extends DraftAttachment { uploading?: boolean; remote?: boolean; thumbnail?: string; }
export interface PendingComposerMessage { id: string; body: string; }

/** Keep queued-message previews human-readable without leaking transport markdown or API paths. */
function formatPendingComposerPreview(body: string): string {
	return body
		.replace(/!\[[^\]\n]*\]\(\s*\/api\/(?:images|attachments)\/[^)\s]+(?:\s+"[^"]*")?\s*\)/gi, "[图片]")
		.replace(/\[[^\]\n]*\]\(\s*\/api\/(?:files|attachments)\/[^)\s]+(?:\s+"[^"]*")?\s*\)/gi, "[附件]")
		.replace(/\s+/g, " ")
		.trim();
}

interface ChatComposerProps {
	draftKey?: string; ferryFrom?: string; onFerry?: () => void; runtime?: ChatRuntimeStatusStripProps;
	textareaRef: RefObject<HTMLTextAreaElement | null>; draft: string; draftMemoryOnly?: boolean; issueTag: string | null; error: string | null;
	onRetrySend?: (id: string) => void;
	failedSends?: readonly { id: string; message: string; quote: DraftQuote | null; preview: string; retry?: () => void; retryLabel?: string; reselect?: boolean; dismiss: () => void; blocksSend?: boolean }[];
	pendingUndo?: UndoCountdownEntry | null; attachments?: readonly ComposerAttachment[]; quote?: DraftQuote | null; onClearQuote?: () => void; onJumpToQuote?: (messageId: string) => void;
	centered?: boolean; placeholder?: string; showMainChatDockHint?: boolean; pulse?: boolean; draftHint?: boolean; hint?: ReactNode;
	quickFill?: string | null; sending?: boolean; sendDisabled?: boolean; sendLabel?: string; canStop?: boolean; stopping?: boolean; onStop?: () => void;
	pendingQueue?: readonly PendingComposerMessage[]; onRecallPending?: (id: string) => void | Promise<void>; onJumpPending?: (id: string) => void | Promise<void>; onSendImmediate?: () => void;
	onDraftChange: (value: string) => void;
	onUploadFiles?: (files: readonly File[], replaceFailedId?: string) => void; onRemoveAttachment?: (id: string) => void; onReplaceAttachment?: (id: string, file: File) => Promise<void> | void; onSend: () => void; onUndo?: (id: string) => void;
	store?: SyncStore; cache?: ColdCache; fetchImpl?: typeof fetch;
}

const idle: ChatRuntimeStatusStripProps = { actor: null, allActors: [], activeIssueId: null, messages: [], awaitingReplySince: null };

export function useAwaitingReply(
	draftKey: string, store: SyncStore, liveLane: LiveLaneStore, effectiveLiveActorId: string | undefined, mountedRef: RefObject<boolean>,
	allActors: readonly WireActor[], visibleMessages: readonly WireMessage[], messagesProp?: readonly WireMessage[],
) {
	const [awaitingReplyByKey, setAwaitingReplyByKey] = useState<Record<string, number>>({}), awaitingReplySince = awaitingReplyByKey[draftKey] ?? null;
	const runningActorIds = useMemo(() => new Set(allActors.filter(a => a.status === "running").map(a => a.id)), [allActors]);
	const runningActorIdsRef = useLatest(runningActorIds), prevActorRunningRef = useRef(runningActorIds);
	const idleSettleTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
	const awaitMetaByKeyRef = useRef(new Map<string, AwaitingReplyMeta>());
	const clearIdleSettleTimer = useCallback((key?: string) => {
		if (key === undefined) { for (const t of idleSettleTimersRef.current.values()) clearTimeout(t); idleSettleTimersRef.current.clear(); return; }
		const t = idleSettleTimersRef.current.get(key); if (t) { clearTimeout(t); idleSettleTimersRef.current.delete(key); }
	}, []);
	const clearAwaitingReply = useCallback((key: string) => {
		clearIdleSettleTimer(key);
		awaitMetaByKeyRef.current.delete(key);
		setAwaitingReplyByKey(prev => key in prev ? withoutKey(prev, key) : prev);
	}, [clearIdleSettleTimer]);
	const markAwaitingReply = useCallback((key: string, actorId: string | undefined, issueId: string | null, sent: SentMessage) => {
		clearIdleSettleTimer(key);
		const now = Date.now(), wasRunningAtSend = Boolean(actorId && runningActorIdsRef.current.has(actorId));
		awaitMetaByKeyRef.current.set(key, { actorId, issueId, wasRunningAtSend, sawRunningAfterIdle: false, ...sent });
		setAwaitingReplyByKey((prev) => ({ ...prev, [key]: now }));
		if (!wasRunningAtSend) idleSettleTimersRef.current.set(key, setTimeout(() => {
			idleSettleTimersRef.current.delete(key);
			const meta = awaitMetaByKeyRef.current.get(key);
			if (mountedRef.current && meta && !meta.sawRunningAfterIdle && (!actorId || !runningActorIdsRef.current.has(actorId))) clearAwaitingReply(key);
		}, AWAITING_NO_TURN_TIMEOUT_MS));
	}, [clearAwaitingReply, clearIdleSettleTimer, mountedRef]);
	useEffect(() => clearIdleSettleTimer, [clearIdleSettleTimer]);
	const hasOtherAwait = Object.keys(awaitingReplyByKey).some((k) => k !== draftKey);
	const otherAwaitRev = useSyncSlice((s) => (hasOtherAwait ? s.getMessagesRev() : 0), Object.is, store, hasOtherAwait ? store.subscribeMessages : () => () => {});
	useEffect(() => {
		void otherAwaitRev; if (!Object.keys(awaitingReplyByKey).length) return;
		const toClear = findSettledAwaitingKeys({
			awaitingReplyByKey, awaitMetaByKey: awaitMetaByKeyRef.current, draftKey, visibleMessages, messagesProp,
			getStoreThreadMessages: (tid) => store.getThreadMessages(tid), runningActorIds: runningActorIdsRef.current,
		});
		for (const key of toClear) clearAwaitingReply(key);
	}, [allActors, awaitingReplyByKey, clearAwaitingReply, draftKey, messagesProp, otherAwaitRev, store, visibleMessages]);
	useEffect(() => {
		const previous = prevActorRunningRef.current, timers = idleSettleTimersRef.current, metas = awaitMetaByKeyRef.current;
		const allKeys = Object.keys(awaitingReplyByKey), now = Date.now();
		const armSettle = (key: string, actorId: string, ms: number) => {
			clearIdleSettleTimer(key);
			timers.set(key, setTimeout(() => {
				timers.delete(key);
				if (mountedRef.current && !runningActorIdsRef.current.has(actorId)) clearAwaitingReply(key);
			}, ms));
		};
		for (const actor of allActors) {
			const isRunning = actor.status === "running", isPaused = resolveActorPauseState(actor).paused, isInactive = isPaused || isInactiveActor(actor);
			const wasRunning = previous.has(actor.id);
			if (!isInactive && wasRunning === isRunning) continue;
			const keys = allKeys.filter(key => metas.get(key)?.actorId === actor.id);
			const settle = actor.id === effectiveLiveActorId || keys.length > 0;
			if (isInactive) {
				for (const key of keys) clearAwaitingReply(key);
				if (wasRunning && settle) liveLane.settleActor(actor.id, isPaused ? "held" : "completed");
			} else if (isRunning) {
				for (const key of keys) {
					clearIdleSettleTimer(key);
					metas.get(key)!.sawRunningAfterIdle = true;
				}
			} else {
				const endedIssue = getLatestLiveTurnIssueId(liveLane.getActorEvents(actor.id));
				if (settle) liveLane.settleActor(actor.id, "completed");
				for (const key of keys) {
					const meta = metas.get(key), since = awaitingReplyByKey[key]!;
					if (!meta) continue;
					const handoff = (endedIssue != null && endedIssue !== normalizeTraceIssueId(meta.issueId)) || (meta.wasRunningAtSend && !meta.sawRunningAfterIdle);
					const elapsed = now - since;
					if (!handoff && elapsed >= INTERRUPT_RESTART_WINDOW_MS) clearAwaitingReply(key);
					else armSettle(key, actor.id, handoff ? INTERRUPT_RESTART_WINDOW_MS : Math.max(2_500, INTERRUPT_RESTART_WINDOW_MS - elapsed));
				}
			}
		}
		for (const key of allKeys) {
			const meta = metas.get(key), since = awaitingReplyByKey[key];
			if (!meta?.actorId || !since || timers.has(key) || runningActorIds.has(meta.actorId)) continue;
			const left = INTERRUPT_RESTART_WINDOW_MS - (now - since);
			if (left <= 0) clearAwaitingReply(key); else armSettle(key, meta.actorId, left);
		}
		prevActorRunningRef.current = runningActorIds;
	}, [allActors, awaitingReplyByKey, clearAwaitingReply, clearIdleSettleTimer, effectiveLiveActorId, liveLane, mountedRef, runningActorIds]);
	return { awaitingReplySince, awaitMetaByKeyRef, markAwaitingReply, clearAwaitingReply };
}

type Session = typeof useComposerSession<ChatRetryExtra>;
type ComposerSessionOut = ReturnType<Session>;
export type ComposerCtrl = Omit<ComposerSessionOut, "composerProps"> & { quote: DraftQuote | null; hasAttachments: boolean };

export function ChatPaneComposer(p: {
	draftKey: string; textareaRef: RefObject<HTMLTextAreaElement | null>; queue: Parameters<Session>[2]; quoteJumpCtrl: Parameters<Session>[3];
	ctrlRef: RefObject<ComposerCtrl | null>; store: SyncStore; visibleMessages: readonly WireMessage[]; onLateEcho: (extra: ChatRetryExtra) => void;
	onStoppingChange: (stopping: boolean) => void; onJumpToQuote: (messageId: string) => void; draftHintKey?: string;
	composerRest: Omit<ChatComposerProps, keyof ComposerSessionOut["composerProps"] | "draftHint">;
}) {
	const hasDelivered = useCallback((id: string, key: string) => key === p.draftKey &&
		p.visibleMessages.some((m) => m.role === "user" && !m.pending && m.clientMutationId === id), [p.draftKey, p.visibleMessages]);
	const { composerProps, ...session } = useComposerSession(p.draftKey, p.textareaRef, p.queue, p.quoteJumpCtrl, {
		store: p.store, fetchImpl: p.composerRest.fetchImpl, onLateEcho: p.onLateEcho, hasDelivered,
	});
	p.ctrlRef.current = { ...session, quote: composerProps.quote ?? null, hasAttachments: !!composerProps.attachments.length };
	useEffect(() => { p.onStoppingChange(Boolean(composerProps.stopping)); }, [composerProps.stopping, p.onStoppingChange]);
	return <ChatComposer draftKey={p.draftKey} {...composerProps} {...p.composerRest} onJumpToQuote={p.onJumpToQuote}
		draftHint={p.draftHintKey === p.draftKey && !!composerProps.draft} />;
}

export function ChatComposer({
	draftKey, ferryFrom, onFerry, runtime = idle,
	textareaRef, draft, draftMemoryOnly = false, issueTag, error, failedSends = [], onRetrySend, pendingUndo = null, attachments = [], quote = null, onClearQuote, onJumpToQuote,
	centered = false, placeholder, pulse = false, draftHint = false, hint, quickFill = null, sending = false, sendDisabled = false,
	sendLabel = "发送", canStop = false, stopping = false, onStop, showMainChatDockHint = false,
	pendingQueue = [], onRecallPending, onJumpPending, onSendImmediate,
	onDraftChange, onUploadFiles, onRemoveAttachment, onReplaceAttachment, onSend, onUndo, store, cache, fetchImpl,
}: ChatComposerProps) {
	const choices = draftKey ? readDraftState(draftKey).choices.filter(c => c.itemId) : [];
	const moveDraft = () => {
		if (!draftKey || !ferryFrom || draftKey === ferryFrom) return;
		onFerry?.();
		const from = readDraftState(ferryFrom), to = readDraftState(draftKey), fromAttachments = readDraftAttachments(ferryFrom);
		if (from.pending?.length || (!from.text.trim() && fromAttachments.length === 0)) return;
		const prefix = to.text && from.text ? to.text + "\n\n" : "";
		const quote = from.quote && !to.quote ? { ...from.quote, scopeKey: draftKey } : to.quote;
		const moved = shiftChoices(from.choices, 0, prefix.length);
		const saved = writeDraftState(draftKey, { ...to, text: from.text ? prefix + from.text : to.text, choices: [...to.choices, ...moved], quote });
		if (saved && flushDraftPersistence(draftKey)) {
			if (fromAttachments.length && appendDraftAttachments(draftKey, fromAttachments)) clearDraftAttachments(ferryFrom);
			writeDraftState(ferryFrom, { text: "", choices: [], quote: to.quote ? from.quote : null });
		}
		textareaRef.current?.focus();
	};
	const queueRef = useRef<HTMLDivElement>(null);
	const latestQueuedId = pendingQueue.at(-1)?.id;
	useLayoutEffect(() => {
		const list = queueRef.current;
		if (list) list.scrollTop = list.scrollHeight;
	}, [latestQueuedId]);
	const barRef = useRef<HTMLDivElement>(null), fileInputRef = useRef<HTMLInputElement>(null), replaceFailedIdRef = useRef<string | null>(null), dragDepthRef = useRef(0), draggingRef = useRef(false), pendingCaretRef = useRef<number | null>(null);
	const [ime] = useState(createImeGuard), composingRef = useRef(false);
	useEffect(() => listenWindow("keydown", e => {
		if (!/^[rR]$/.test(e.key) || e.defaultPrevented || e.repeat || e.metaKey || e.altKey || e.ctrlKey || e.shiftKey || isImeComposing(e) ||
			isEditableTarget(e.target) || isEditableTarget(document.activeElement) || !isVisibleComposerSurface(barRef.current, textareaRef.current) ||
			document.querySelector('[data-collaboration-drawer],[data-portal-popover]:not([role="tooltip"],[role="status"]),[data-issue-more-menu]')) return;
		e.preventDefault();
		textareaRef.current?.focus();
	}), [textareaRef]);
	const [isDraggingFiles, setIsDraggingFiles] = useState(false);
	const setDragging = useCallback((v: boolean) => { draggingRef.current = v; setIsDraggingFiles(v); }, []);
	const [cropId, setCropId] = useState<string | null>(null), [allowSecretText, setAllowSecretText] = useState<string | null>(null);
	const cropTarget = cropId ? attachments.find(a => a.id === cropId) : null;
	useEffect(() => { if (!cropTarget) setCropId(null); }, [cropTarget]);
	const historyTarget = issueTag?.trim() || "main";
	const historyRef = useRef<{ target: string; entries: string[]; cursor: number; unsentDraft: string; applied: string | null }>({ target: historyTarget, entries: readSentHistory(historyTarget), cursor: -1, unsentDraft: "", applied: null });
	const ensureHistory = () => {
		const state = historyRef.current;
		if (state.target !== historyTarget) {
			state.target = historyTarget;
			state.entries = readSentHistory(historyTarget);
			state.cursor = -1;
			state.unsentDraft = "";
			state.applied = null;
		}
		if (state.applied !== null && state.applied !== draft) {
			state.cursor = -1;
			state.unsentDraft = "";
			state.applied = null;
		}
		return state;
	};
	const rememberSentMessage = () => {
		const message = draft;
		if (!message.trim()) return;
		const state = ensureHistory();
		const next = state.entries.filter((entry) => entry !== message);
		next.push(message);
		state.entries = next.slice(-MAX_SENT_HISTORY);
		sentComposerHistory.set(historyTarget, state.entries);
		state.cursor = -1;
		state.unsentDraft = "";
		state.applied = null;
	};
	const refAuto = useInlineRefAutocomplete({ value: draft, onChange: onDraftChange, textareaRef, composingRef, issueId: issueTag ? issueTag.replace(/^#/, "") : null, store, cache, fetchImpl });
	const { copyState, copy } = useCopyFeedback();
	const largeDraft = draft.length > SECRET_SCAN_LIMIT;
	const [checked, setChecked] = useState<{ draft: string; hit: string | null } | null>(null);
	useEffect(() => {
		if (!largeDraft) { setChecked(null); return; }
		const timer = setTimeout(() => setChecked({ draft, hit: detectAccidentalSecret(draft) }), 120);
		return () => clearTimeout(timer);
	}, [draft, largeDraft]);
	const secretHit = useMemo(() => largeDraft ? (checked?.draft === draft ? checked.hit : null)
		: draft.length >= 12 ? detectAccidentalSecret(draft) : null, [draft, largeDraft, checked]);
	const secretBlocked = Boolean(secretHit) && allowSecretText !== draft;
	const isUploading = attachments.some(a => a.uploading), hasFailedUpload = failedSends.some(f => f.blocksSend);
	const hasPayload = Boolean(draft.trim()) || attachments.some(a => a.uploading || a.url);
	const threadKey = draftKey ?? issueTag ?? "__main__";
	const localQueue = useRef(new Map<string, boolean>());
	const queue = draftKey ? queuedDrafts : localQueue.current;
	const [queuedSend, setQueuedSend] = useState(false), [cropReplacing, setCropReplacing] = useState(false);
	const uploadInProgress = isUploading || cropReplacing;
	const canSend = !cropTarget && !cropReplacing && hasPayload && !sendDisabled && !sending && !hasFailedUpload && !secretBlocked;
	const clearQueuedSend = useCallback(() => {
		queue.delete(threadKey);
		setQueuedSend(false);
	}, [queue, threadKey]);
	const sendMessage = useCallback((immediate = false) => {
		if (!canSend) return;
		// Manual and queued sends both check the latest edit, even inside the debounce window.
		if (largeDraft && checked?.draft !== draft && allowSecretText !== draft) {
			const hit = detectAccidentalSecret(draft);
			if (hit) { setChecked({ draft, hit }); return; }
		}
		if (uploadInProgress) {
			queue.set(threadKey, immediate || queue.get(threadKey) === true);
			setQueuedSend(true);
			return;
		}
		clearQueuedSend();
		if (draftKey) flushDraftPersistence(draftKey);
		rememberSentMessage();
		if (immediate && onSendImmediate) onSendImmediate(); else onSend();
	}, [canSend, largeDraft, checked, draft, allowSecretText, uploadInProgress, queue, threadKey, draftKey, clearQueuedSend, historyTarget, onSendImmediate, onSend]);
	useEffect(() => {
		const immediate = queue.get(threadKey);
		if (immediate === undefined) { setQueuedSend(false); return; }
		if (!hasPayload && !hasFailedUpload) clearQueuedSend();
		else if (uploadInProgress) setQueuedSend(true);
		else sendMessage(immediate);
	}, [queue, threadKey, hasPayload, hasFailedUpload, uploadInProgress, clearQueuedSend, sendMessage]);
	const previousFailedUpload = useRef(false);
	useEffect(() => {
		if (hasFailedUpload && !previousFailedUpload.current) clearQueuedSend();
		previousFailedUpload.current = hasFailedUpload;
	}, [hasFailedUpload, clearQueuedSend]);
	const queuedUploadHint = attachments.some(a => a.uploading && a.kind !== "image" && !a.mime?.toLowerCase().startsWith("image/"))
		? "附件上传完成后自动发送" : "图片上传完成后将自动发送";
	const errors = failedSends.map(f => ({
		...f,
		retry: f.reselect ? (onUploadFiles ? () => { replaceFailedIdRef.current = f.id; fileInputRef.current?.click(); } : undefined) : (f.retry ?? (() => onRetrySend?.(f.id))),
		dismiss: f.dismiss ? () => { if (f.blocksSend) clearQueuedSend(); f.dismiss(); } : f.dismiss,
	}));
	const rows = error ? [{ id: "error", message: error, preview: "", quote: null, retry: undefined, retryLabel: undefined, dismiss: undefined, blocksSend: false }, ...errors] : errors;
	const mod = modKeyLabel(), sendShortcut = useSyncExternalStore(subscribeSendShortcut, readSendShortcut, readSendShortcut);

	const prevDraftRef = useRef({ len: 0, nl: 0, capped: false });
	const syncTextareaHeight = useCallback((force = false) => {
		const el = textareaRef.current;
		if (!el) return;
		const val = el.value, prev = prevDraftRef.current;
		// Once capped, growing a large draft does not require counting every newline or reading layout.
		if (!force && val.length > SECRET_SCAN_LIMIT && val.length >= prev.len && prev.capped) {
			prev.len = val.length;
			return;
		}
		const nl = val.length > SECRET_SCAN_LIMIT ? 0 : (val.match(/\n/g) ?? []).length;
		const grewOnly = !force && el.clientHeight > 0 && val.length > 0 && val.length >= prev.len && nl >= prev.nl;
		prevDraftRef.current = { len: val.length, nl, capped: false };
		// Leave empty or hidden composers at their native rows={2} height.
		if (!val || !el.clientWidth) { if (el.style.height) el.style.height = ""; return; }
		if (grewOnly && !el.style.height && nl === 0 && val.length * 18 < el.clientWidth) return;
		const isMobile = typeof window !== "undefined" && window.innerWidth < 768, vv = typeof window !== "undefined" ? window.visualViewport : null;
		const vh = vv?.height ?? (typeof window !== "undefined" ? window.innerHeight : 0);
		const keyboardOpen = isMobile && (document.documentElement.dataset.keyboardOpen === "true" || vh <= 500 || (vv != null && vv.scale <= 1.02 && window.innerHeight - vv.height > 40 && vv.height > 180));
		const maxH = isMobile ? (keyboardOpen ? 72 : Math.min(160, Math.round(vh * 0.32))) : 240;
		if (grewOnly && el.style.height === `${maxH}px`) { prevDraftRef.current.capped = true; return; }
		if (grewOnly && el.style.height && el.clientHeight <= maxH) {
			const height = el.scrollHeight;
			prevDraftRef.current.capped = height >= maxH;
			if (height > el.clientHeight) el.style.height = `${Math.min(height, maxH)}px`;
			return;
		}
		el.style.height = "";
		const height = el.scrollHeight;
		prevDraftRef.current.capped = height >= maxH;
		if (height > 0) el.style.height = `${Math.min(height, maxH)}px`;
	}, [textareaRef]);

	useLayoutEffect(() => {
		syncTextareaHeight(false);
		const caret = pendingCaretRef.current, el = textareaRef.current;
		if (caret !== null && el) { pendingCaretRef.current = null; const p = Math.min(caret, el.value.length); el.setSelectionRange?.(p, p); }
	}, [draft, syncTextareaHeight, textareaRef]);
	useEffect(() => {
		const el = textareaRef.current;
		if (!el) return;
		let width = -1, frame: number | null = null, resizePending = false;
		const body = el.parentElement!;
		const shell = el.closest<HTMLElement>("[data-workbench-shell]");
		const resizing = () => document.documentElement.dataset.resizing === "true" || shell?.dataset.resizing === "true";
		const measure = () => {
			frame = null;
			if (resizing()) return;
			if (resizePending) { resizePending = false; syncTextareaHeight(true); }
			if (document.activeElement === el && body.scrollHeight > body.clientHeight) { el.scrollIntoView?.({ block: "nearest" }); if (el.selectionStart === el.value.length) el.scrollTop = el.scrollHeight; }
		};
		const schedule = () => {
			if (frame !== null || resizing()) return;
			if (typeof requestAnimationFrame === "function") frame = requestAnimationFrame(measure);
			else measure();
		};
		const onResize = () => { resizePending = true; schedule(); };
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(([entry]) => {
			if (!entry) return;
			if (entry.contentRect.width !== width) { width = entry.contentRect.width; onResize(); }
			else schedule();
		});
		observer?.observe(body);
		const drag = new MutationObserver(() => { if (resizePending && !resizing()) schedule(); });
		for (const host of [document.documentElement, shell]) if (host) drag.observe(host, { attributeFilter: ["data-resizing"] });
		window.addEventListener("resize", onResize); window.visualViewport?.addEventListener("resize", onResize);
		return () => { drag.disconnect(); observer?.disconnect(); if (frame !== null) cancelAnimationFrame(frame); window.removeEventListener("resize", onResize); window.visualViewport?.removeEventListener("resize", onResize); };
	}, [syncTextareaHeight, textareaRef]);

	const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (ime.guard(event) || refAuto.onKeyDown(event)) return;
		if (event.key === "Escape" && !event.defaultPrevented && (queuedSend || !event.currentTarget.closest("[data-chat-overlay='true']"))
			&& !document.querySelector("[data-portal-popover],[data-issue-more-menu]") && !hasOpenNativeDialog(event.currentTarget)) {
			event.preventDefault(); clearQueuedSend(); event.currentTarget.blur(); return;
		}
		if ((event.key === "ArrowUp" || event.key === "ArrowDown") && refAuto.items.length === 0) {
			const el = event.currentTarget, up = event.key === "ArrowUp";
			if (el.selectionStart !== el.selectionEnd) return;
			const state = ensureHistory();
			if (up) {
				if (!state.entries.length || el.value.slice(0, el.selectionStart).includes("\n")) return;
				if (state.cursor < 0) state.unsentDraft = el.value;
				state.cursor = state.cursor < 0 ? state.entries.length - 1 : Math.max(0, state.cursor - 1);
			} else {
				if (state.cursor < 0 || el.value.includes("\n", el.selectionEnd)) return;
				state.cursor = state.cursor + 1 < state.entries.length ? state.cursor + 1 : -1;
			}
			event.preventDefault();
			state.applied = state.entries[state.cursor] ?? state.unsentDraft;
			onDraftChange(state.applied);
			queueMicrotask(() => {
				const node = textareaRef.current;
				if (node) { node.focus({ preventScroll: true }); node.setSelectionRange(node.value.length, node.value.length); }
			});
			return;
		}
		if (event.key !== "Enter") return;
		if (event.shiftKey && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			if (!event.repeat) sendMessage(true);
			return;
		}
		if (!(sendShortcut === "enter" ? !event.shiftKey && !event.altKey : event.metaKey || event.ctrlKey)) return;
		event.preventDefault();
		if (!event.repeat) sendMessage();
	};
	const applyClipboardPaste = useEffectEvent((dt: DataTransfer | null, fromTextarea: boolean): boolean => {
		const files = onUploadFiles ? extractClipboardUploadFiles(dt) : [];
		if (!files.length) return false;
		onUploadFiles!(files); refAuto.dismiss();
		const el = textareaRef.current, focused = fromTextarea || (typeof document !== "undefined" && document.activeElement === el);
		const inserted = insertPastedPlainText(dt, draft, el, focused);
		if (inserted) { pendingCaretRef.current = inserted.caret; onDraftChange(inserted.value); }
		if (!focused && el) { el.focus({ preventScroll: true }); if (!inserted) el.setSelectionRange?.(el.value.length, el.value.length); }
		return true;
	});
	const onGlobalPaste = useEffectEvent((event: globalThis.ClipboardEvent) => {
		const el = textareaRef.current, targetEl = toDomElement(event.target);
		if (event.defaultPrevented || !onUploadFiles || (el && (event.target === el || (targetEl && el.contains(targetEl))))) return;
		if (isVisibleComposerSurface(barRef.current, el) && !isOtherEditablePasteTarget(event.target, el) && applyClipboardPaste(event.clipboardData, false)) { event.preventDefault(); event.returnValue = false; }
	});
	const routeDrag = useEffectEvent((event: { defaultPrevented: boolean; preventDefault(): void; target: EventTarget | null; dataTransfer: DataTransfer | null }, kind: "enter" | "over" | "leave" | "drop", global: boolean) => {
		const bar = barRef.current;
		if ((global && event.defaultPrevented) || !onUploadFiles || (global && kind !== "leave" && !isVisibleComposerSurface(bar, textareaRef.current))) return;
		const inZone = !global || !bar || isTargetInUploadZone(event.target, bar);
		if (kind === "leave") {
			if (dragDepthRef.current === 0 || !inZone) return;
			event.preventDefault(); if ((dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)) === 0) setDragging(false);
			return;
		}
		if (kind === "drop") {
			const files = extractDataTransferFiles(event.dataTransfer), hasFiles = dragDepthRef.current > 0 || draggingRef.current || files.length > 0 || hasDraggedFiles(event.dataTransfer);
			dragDepthRef.current = 0; if (draggingRef.current) setDragging(false);
			if (!hasFiles) return;
			event.preventDefault();
			if (inZone && files.length > 0) { onUploadFiles(files); if (global) textareaRef.current?.focus({ preventScroll: true }); }
			return;
		}
		if (!hasDraggedFiles(event.dataTransfer)) return;
		event.preventDefault();
		if (!inZone) { if (kind === "over" && event.dataTransfer) event.dataTransfer.dropEffect = "none"; return; }
		if (kind === "enter") dragDepthRef.current += 1;
		else if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
		if (!draggingRef.current) setDragging(true);
	});
	useEffect(() => {
		if (!onUploadFiles || typeof window === "undefined" || typeof document === "undefined") return;
		const resetDrag = () => { if (dragDepthRef.current > 0 || draggingRef.current) { dragDepthRef.current = 0; setDragging(false); } };
		const listeners: readonly [string, EventListener][] = [
			["paste", (e) => onGlobalPaste(e as globalThis.ClipboardEvent)],
			["dragenter", (e) => { if (dragDepthRef.current === 0) syncFrames(); routeDrag(e as globalThis.DragEvent, "enter", true); }], ["dragover", (e) => routeDrag(e as globalThis.DragEvent, "over", true)],
			["dragleave", (e) => routeDrag(e as globalThis.DragEvent, "leave", true)], ["drop", (e) => routeDrag(e as globalThis.DragEvent, "drop", true)],
		];
		const toggle = (t: EventTarget, add: boolean) => { for (const [k, fn] of listeners) (add ? t.addEventListener : t.removeEventListener).call(t, k, fn); };
		const bindings = new Map<HTMLIFrameElement, Document | null>();
		const unbindFrame = (f: HTMLIFrameElement) => {
			const doc = bindings.get(f);
			if (doc === undefined) return;
			f.removeEventListener("load", onFrameLoad);
			if (doc) { try { toggle(doc, false); } catch { /* detached */ } }
			bindings.delete(f);
		};
		const bindFrame = (f: HTMLIFrameElement) => {
			if (!bindings.has(f)) { bindings.set(f, null); f.addEventListener("load", onFrameLoad); }
			const nextDoc = accessibleFrameDocument(f);
			const previous = bindings.get(f);
			if (nextDoc === previous) return;
			bindings.set(f, nextDoc);
			if (previous) toggle(previous, false);
			if (nextDoc) toggle(nextDoc, true);
		};
		const onFrameLoad = (event: Event) => bindFrame(event.currentTarget as HTMLIFrameElement);
		const syncFrames = () => {
			for (const f of document.querySelectorAll<HTMLIFrameElement>("iframe")) bindFrame(f);
			for (const f of bindings.keys()) if (!f.isConnected) unbindFrame(f);
		};
		const onFocusIn = (event: FocusEvent) => {
			const target = event.target;
			if (target instanceof Element && target.tagName === "IFRAME") bindFrame(target as HTMLIFrameElement);
		};
		const onWindowBlur = () => {
			resetDrag();
			const active = document.activeElement;
			if (active?.tagName === "IFRAME") bindFrame(active as HTMLIFrameElement);
		};
		toggle(window, true); window.addEventListener("dragend", resetDrag); window.addEventListener("blur", onWindowBlur); document.addEventListener("focusin", onFocusIn); syncFrames();
		return () => {
			resetDrag(); toggle(window, false); window.removeEventListener("dragend", resetDrag); window.removeEventListener("blur", onWindowBlur); document.removeEventListener("focusin", onFocusIn);
			for (const f of bindings.keys()) unbindFrame(f);
		};
	}, [onUploadFiles, setDragging]);
	const currentThread = useLatest(threadKey);
	const handlePaste = async (event: ClipboardEvent<HTMLTextAreaElement>) => {
		const { clipboardData: dt, currentTarget } = event;
		if (applyClipboardPaste(dt, true)) return event.preventDefault();
		if (!onUploadFiles) return;
		const file = await readPastedPng(event);
		if (file && textareaRef.current === currentTarget && currentThread.current === threadKey) onUploadFiles([file]);
	};
	const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
		const files = Array.from(event.target.files ?? []), replaceId = replaceFailedIdRef.current;
		replaceFailedIdRef.current = null;
		if (files.length > 0 && onUploadFiles) onUploadFiles(files, replaceId ?? undefined);
		event.target.value = "";
	};
	return (
		<div ref={barRef} data-chat-composer-bar="" className="mobile-composer flex min-h-0 max-h-[75%] flex-col bg-sheet px-3 pt-1.5 pb-3">
			<div data-composer-shell="" className={`flex min-h-0 w-full flex-col${centered ? " mx-auto max-w-[768px]" : ""}`}>
				<ChatRuntimeStatusStrip {...runtime} suppressQueued={pendingQueue.length > 0} blockHints={Boolean(runtime.blockHints || secretHit || rows.length || (draftMemoryOnly && draft))}
					undo={pendingUndo && onUndo && <UndoCountdownBar entry={pendingUndo} onUndo={onUndo} className="h-7 [&>div:first-child]:h-6 [&>div:first-child]:py-0" />}
				hints={<>{hint}{draftHint && choices.length > 0 && <ContextualHint kind="draft" className="mb-1.5"><span data-draft-hint="">已填入草稿，再点可取消</span></ContextualHint>}</>}
				suggestion={quickFill && !draft && (
					<button
						type="button"
						data-quick-fill=""
						onClick={() => onDraftChange(quickFill)}
						className="inline-flex h-7 self-start items-center gap-1 rounded-pill border border-rule bg-sheet px-2.5 text-[12px] text-ink-2 transition-colors hover:border-edge hover:text-ink"
					>
						<Sparkles className="size-3 text-muted" aria-hidden="true" />
						{quickFill}
					</button>
				)} />
				{pendingQueue.length > 0 && <div role="status" data-chat-pending-queue="" className="flex min-w-0 flex-col rounded-t-md border border-b-0 border-input-edge bg-well/60 px-3 pt-2.5 pb-2 text-[13px] text-muted">
					<div ref={queueRef} className="flex max-h-36 min-w-0 flex-col gap-1.5 overflow-y-auto overscroll-contain">
						{pendingQueue.map((item) => <div key={item.id} data-chat-pending-item={item.id} className="flex min-w-0 items-start gap-2 rounded-lg border border-rule bg-sheet px-2.5 py-1.5">
							<Clock className="mt-0.5 size-3.5 shrink-0 text-muted" aria-hidden="true" />
							<span className="min-w-0 flex-1 line-clamp-2 text-[13px] leading-5 text-ink">{formatPendingComposerPreview(item.body) || "[附件]"}</span>
							<div className="flex shrink-0 items-center gap-1">
								{onRecallPending && <button type="button" data-chat-pending-recall={item.id} aria-label="撤回编辑" title="撤回到输入框修改" onClick={() => void onRecallPending(item.id)} className="rounded-pill px-1.5 py-0.5 text-[11.5px] font-medium text-muted hover:bg-hover hover:text-ink">编辑</button>}
								{onJumpPending && <button type="button" data-chat-pending-jump={item.id} aria-label="立即发送" title="打断当前回复并立即发送" onClick={() => void onJumpPending(item.id)} className="rounded-pill px-1.5 py-0.5 text-[11.5px] font-medium text-accent hover:bg-hover">立即发送</button>}
							</div>
						</div>)}
					</div>
					<div className="mt-1.5 text-[12px] leading-4 text-muted">等待发送…</div>
				</div>}
				<div data-unified-composer={issueTag ? "issue" : "main"} data-composer-pulse={pulse ? "" : undefined} data-composer-dragging={isDraggingFiles ? "" : undefined}
					onDragEnter={(e) => routeDrag(e, "enter", false)} onDragOver={(e) => routeDrag(e, "over", false)} onDragLeave={(e) => routeDrag(e, "leave", false)} onDrop={(e) => routeDrag(e, "drop", false)}
					className={[
						"relative flex min-h-0 flex-col",
						pendingQueue.length > 0 ? "rounded-b-md" : "rounded-md",
						"border transition-[border-color,box-shadow] duration-150 focus-within:border-edge",
						isDraggingFiles
							? "border-accent ring-2 ring-accent/25 bg-input-surface"
							: pulse
								? "border-accent ring-2 ring-accent/20 bg-input-surface"
								: "border-input-edge bg-input-surface",
					].join(" ")}>
					{(ferryFrom || showMainChatDockHint) && <div data-chat-context="" className="flex h-7 min-w-0 shrink-0 items-center gap-2 px-3 text-caption text-muted">
						{showMainChatDockHint && <span className="min-w-0 flex-1 truncate" title="发往主对话 · 不写入当前工单">发往主对话 · 不写入当前工单</span>}
						{ferryFrom && <button type="button" data-draft-ferry="" onClick={moveDraft} className="ml-auto shrink-0 rounded-md px-1 font-medium text-accent hover:bg-hover">{issueTag ? "带回本单" : "带去主对话"}</button>}
					</div>}
					{draftKey && choices.length > 0 && <div className="flex shrink-0 gap-1.5 overflow-x-auto px-2.5 pt-2">
						{choices.map(c => <button type="button" key={JSON.stringify([c.sourceId, c.group, c.itemId])} data-draft-choice={c.itemId} title={c.text}
							className="inline-flex h-7 max-w-[80%] shrink-0 items-center gap-1 rounded-pill border border-rule bg-well px-2 text-caption text-ink-2 hover:bg-hover"
							onClick={() => {
								const current = readDraftState(draftKey);
								if (current.choices.some(item => item.sourceId === c.sourceId && item.group === c.group && item.itemId === c.itemId && item.text === c.text))
									toggleComposerDraftItem(draftKey, c.itemId, c.text, c.sourceId, c.group);
							}}><span className="truncate">{c.text}</span><X className="size-3 shrink-0" /></button>)}
					</div>}
					{refAuto.items.length > 0 && <Suspense fallback={null}><InlineRefMenu items={refAuto.items} activeIndex={refAuto.activeIndex} listId={refAuto.listId} onSelect={refAuto.selectIndex} /></Suspense>}
					{isDraggingFiles && <div data-composer-drop-hint="" className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-md bg-input-surface/90 text-[13px] font-medium text-accent">松开以上传图片或文件（单个最大 {COMPOSER_UPLOAD_LIMIT_LABEL}）</div>}
					<div className="min-h-0 overflow-y-auto overscroll-contain">
						{quote && <div data-quote-strip="" className="mx-3 mt-2.5 flex items-start justify-between gap-2 border-l border-reply-edge pl-[9px]">
							<button type="button" data-quote-jump={quote.sourceMessageId} onClick={() => onJumpToQuote?.(quote.sourceMessageId)} className="min-w-0 flex-1 text-left transition-opacity hover:opacity-80">
								<div data-quote-author="" className="text-[12px] leading-[18px] font-medium text-ink-2">{quote.authorLabel}</div>
								<p data-quote-excerpt="" className="line-clamp-2 text-[12.5px] leading-[19px] text-muted">{quote.excerpt}</p>
							</button>
							{onClearQuote && <button type="button" data-quote-clear="" aria-label="取消引用" onClick={onClearQuote} className="inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-muted transition-colors hover:bg-hover hover:text-ink max-md:size-11"><X className="size-3.5" aria-hidden="true" /></button>}
						</div>}
						{attachments.length > 0 &&
							<div data-touch-compact="" className="mx-2.5 mt-2.5 mb-1.5 flex max-h-[min(144px,20dvh)] flex-wrap items-center gap-1.5 overflow-y-auto" data-composer-attachments="">
								{attachments.map((att) => {
									const canCrop = Boolean(att.kind === "image" && att.url && !att.remote && onReplaceAttachment);
									const thumb = att.kind === "image" && att.url ? (
										<><img src={att.thumbnail ?? resolveApiPathUrl(resolveLocalBlobUrl(att.url))} alt=""
											onLoad={e => registerLocalImageDimensions(e.currentTarget.src, { width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
											className={`size-full object-cover ${att.uploading ? "opacity-75" : ""}`} />
										{(att.uploading || cropId === att.id) && <span className="absolute inset-0 flex items-center justify-center bg-sheet/40"><Loader2 className="size-3.5 animate-spin text-ink" aria-hidden="true" /></span>}</>
									) : att.uploading ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <FileText className="size-4" aria-hidden="true" />;
									return <span key={att.id} data-composer-attachment={att.id} className="inline-flex h-11 max-w-[220px] min-w-0 flex-[1_1_156px] items-center gap-1.5 rounded-[calc(var(--radius-sm)-2px)] border border-rule bg-well pl-1 text-[12px] text-ink-2">
										{canCrop ? (
											<span
												role="button"
												tabIndex={0}
												data-composer-crop={att.id}
												aria-label={`裁剪图片 ${att.name}`}
												onClick={() => setCropId(att.id)}
												onKeyDown={(e) => {
													if (e.key === "Enter" || e.key === " ") {
														e.preventDefault();
														setCropId(att.id);
													}
												}}
														className="relative inline-flex size-9 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-[calc(var(--radius-sm)-4px)] bg-sheet text-muted ring-1 ring-rule transition-shadow hover:ring-accent focus-visible:outline-2 focus-visible:outline-focus"
											>
												{thumb}
											</span>
										)
										: <span className="relative inline-flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-[calc(var(--radius-sm)-4px)] bg-sheet text-muted ring-1 ring-rule">{thumb}</span>}
										<span className="min-w-0 flex-1">
											<span title={att.name} className="block truncate font-medium text-ink">{att.name}</span>
											<span className="block truncate text-[11px] text-faint">{att.remote ? "其他页面上传中…" : att.uploading ? "上传中…" : canCrop ? "图片 · 点击裁剪" : att.kind === "image" ? "图片" : "文件"}{att.size ? ` · ${Math.max(1, Math.round(att.size / 1024))} KB` : ""}</span>
										</span>
										{onRemoveAttachment && (
											<button
												type="button"
												aria-label={`移除附件 ${att.name}`}
								onClick={() => { if (failedSends.some((failed) => failed.blocksSend && failed.id === att.id)) clearQueuedSend(); onRemoveAttachment(att.id); }}
												className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-offset-[-3px] max-md:size-11"
											>
												<X className="size-4" aria-hidden="true" />
											</button>
										)}
									</span>;
								})}
							</div>}
						<textarea
							onPointerDown={() => { void loadTimeline().catch(() => undefined); }}
							{...refAuto.inputProps}
							ref={textareaRef}
							value={draft}
							onChange={(e) => {
								pendingCaretRef.current = null;
								if (!e.target.value.trim()) clearQueuedSend();
								onDraftChange(e.target.value);
								refAuto.sync(e.currentTarget);
							}}
							onSelect={(e) => refAuto.sync(e.currentTarget)}
							onKeyUp={(e) => {
								if (e.key !== "Escape" && e.key !== "Enter") refAuto.sync(e.currentTarget);
							}}
							onClick={(e) => {
								pendingCaretRef.current = null;
								refAuto.sync(e.currentTarget);
							}}
							onCompositionStart={() => {
								ime.props.onCompositionStart();
								composingRef.current = true;
							}}
							onCompositionEnd={(e) => {
								ime.props.onCompositionEnd();
								composingRef.current = false;
								refAuto.sync(e.currentTarget);
							}}
							onBlur={() => {
								ime.props.onBlur();
								composingRef.current = false;
								refAuto.dismiss();
							}}
							onKeyDown={handleKeyDown}
							onPaste={handlePaste}
							rows={2}
							aria-label={placeholder ?? (issueTag ? `回复 ${issueTag.replace(/^#/, "")}` : "输入主对话消息")}
							placeholder={placeholder ?? (issueTag ? `回复 ${issueTag.replace(/^#/, "")}…` : "输入消息，可粘贴或拖拽图片/文件…")}
							className="block max-h-[240px] min-h-[52px] w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-body leading-[24px] text-ink placeholder:text-placeholder focus:outline-none max-md:text-[16px]" />
						{secretHit &&
							<div role="alert" data-secret-warning={secretHit} className="mx-2.5 mb-1.5 flex items-center justify-between gap-2 rounded-md border border-warn-edge bg-warn-surface px-2.5 py-1.5 text-[12px] text-warn-ink">
								<span>
									检测到疑似明文密钥（{secretHit}）：直接发送会写入对话记录与模型；API 密钥与渠道凭证请前往「设置」配置，请勿在对话中粘贴明文。
								</span>
								{secretBlocked && <button type="button" data-secret-bypass="" onClick={() => setAllowSecretText(draft)} className="shrink-0 underline">仍以明文发送</button>}
							</div>}
						{draftMemoryOnly && draft && !secretHit &&
							<div role="status" data-draft-memory-only="" className="mx-2.5 mb-1.5 flex items-center justify-between gap-2 rounded-md border border-warn-edge bg-warn-surface px-2.5 py-1 text-[12px] text-warn-ink">
								<span>存储空间已满，草稿仅保留在本窗口</span>
								<button type="button" data-draft-copy="" onClick={() => void copy(draft)} className="shrink-0 font-medium underline">{copyState === "copied" ? "已复制" : "复制"}</button>
							</div>}
						{rows.length > 0 && <div className="max-h-[20dvh] overflow-y-auto overscroll-contain">
							{rows.map(row =>
								<div key={row.id} role="alert" data-composer-error="" data-failed-upload={row.blocksSend ? row.id : undefined} className="flex items-start justify-between gap-2 px-3.5 pb-1.5 text-[12px] text-danger-ink">
									<div className="min-w-0 flex-1 [overflow-wrap:anywhere]">{row.message}
										{row.quote && <div className="line-clamp-2 text-muted">回复「{row.quote.excerpt}」</div>}
										{row.preview && <div className="whitespace-pre-wrap text-ink-2">{row.preview}</div>}
									</div>
									{row.retry && (
										<button
											type="button"
											data-chat-error-retry=""
											disabled={sending}
											onClick={row.retry}
											className="inline-flex shrink-0 items-center gap-1 rounded-sm border border-danger-edge bg-danger-surface px-2 py-0.5 text-[11.5px] font-medium text-danger-ink transition-colors hover:opacity-85"
										>
											<RotateCcw className="size-3" aria-hidden="true" />
											<span>{row.retryLabel ?? "重试"}</span>
										</button>
									)}
									{row.dismiss && <button type="button" aria-label="移除此重试记录" title="移除此重试记录" onClick={row.dismiss} className="inline-flex size-7 shrink-0 items-center justify-center text-muted hover:text-ink max-md:size-11"><X className="size-3.5" aria-hidden="true" /></button>}
								</div>)}
						</div>}
						{hasFailedUpload && <div role="status" data-upload-send-blocked="" className="px-3.5 pb-1.5 text-[11.5px] text-warn-ink">存在上传失败的附件，请先重试或移除后再发送</div>}
						{queuedSend && uploadInProgress && <div role="status" data-upload-queued-send="" className="px-3.5 pb-1.5 text-[11.5px] text-muted">{queuedUploadHint}</div>}
					</div>
					<div data-touch-compact="" className="flex min-w-0 shrink-0 items-center justify-between gap-2 px-2 pb-2 @max-[380px]:gap-1.5">
						{onUploadFiles && <div className="flex shrink-0 items-center gap-0.5">
							<input ref={fileInputRef} type="file" multiple data-chat-file-input="" onChange={handleFileChange} className="hidden" />
							<Button size="icon" variant="ghost" onClick={() => { replaceFailedIdRef.current = null; fileInputRef.current?.click(); }} data-chat-attach="" aria-label="上传图片或文件" title={`上传图片或文件（支持粘贴或拖拽，单个最大 ${COMPOSER_UPLOAD_LIMIT_LABEL}）`} className="size-8 text-muted max-md:size-11"><Paperclip className="size-4" /></Button>
						</div>}
						<div className="ml-auto flex min-w-0 items-center gap-2 @max-[380px]:gap-1.5">
							<button type="button" data-send-shortcut-hint={sendShortcut} className="h-7 min-w-0 truncate rounded-sm px-1 text-[11.5px] text-muted hover:bg-hover hover:text-ink max-md:hidden"
								title={`切换为 ${sendShortcut === "enter" ? mod : ""}Enter ${sendLabel}`} onMouseDown={e => e.preventDefault()} onClick={() => writeSendShortcut(sendShortcut === "enter" ? "mod-enter" : "enter")}>
								<ArrowLeftRight className="mr-1 inline size-3" aria-hidden="true" /><kbd className="font-sans">{sendShortcut === "enter" ? "" : mod}Enter</kbd> {sendLabel}{sendShortcut === "enter" && <span className="@max-[420px]:hidden"> · Shift+Enter 换行</span>}
							</button>
							{canStop && onStop &&
								<button
									type="button"
									disabled={stopping}
									onClick={() => { clearQueuedSend(); onStop(); }}
									data-chat-stop=""
									aria-label="停止当前回复"
									title="停止当前回复"
									className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md border border-danger-edge bg-danger-surface px-3 text-[13px] font-medium text-danger-ink transition-colors hover:opacity-90 disabled:opacity-60 @max-[380px]:px-2.5 max-md:h-11 max-md:px-4"
								>
									<Square className="size-3 fill-current" aria-hidden="true" /><span>{stopping ? "停止中…" : "停止回复"}</span>
								</button>}
								<button type="button" disabled={!canSend} onClick={() => sendMessage()} data-chat-send="" aria-label={sendLabel} title={hasFailedUpload ? "存在上传失败的附件，请先重试或移除后再发送" : `${sendLabel}（${sendShortcut === "enter" ? "" : mod}Enter）`}
								className="inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-md bg-sig px-3 text-[13px] font-medium text-sig-ink transition-colors hover:bg-sig-hover disabled:cursor-not-allowed disabled:bg-active disabled:text-faint @max-[380px]:px-2.5 max-md:h-11 max-md:px-4">
								<span>{sendLabel}</span>{sending ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <ArrowUp className="size-3.5" strokeWidth={2.25} aria-hidden="true" />}
							</button>
						</div>
					</div>
				</div>
			</div>
			{cropTarget && onReplaceAttachment && <Suspense fallback={null}>
				<ImageCropDialog open src={resolveApiPathUrl(resolveLocalBlobUrl(cropTarget.url))} name={cropTarget.name} mime={cropTarget.mime}
						 onClose={() => setCropId(null)} onConfirm={(file) => {
							setCropReplacing(true);
							const pending = Promise.resolve().then(() => onReplaceAttachment(cropTarget.id, file));
							void pending.then(() => setCropReplacing(false), () => setCropReplacing(false));
							return pending;
						}} />
			</Suspense>}
		</div>
	);
}
