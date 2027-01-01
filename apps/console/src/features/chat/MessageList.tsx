import type { PendingVisit } from "@/core/state/reading-memory.ts";
import { useLatest } from "@/ui/use-latest.ts";
import { ROOT_ACTOR_LABEL, displayActorName, resolveActorPauseState } from "@/core/state/actor-label.ts";
import type { WireMessage, WireOwnerRailItem } from "@/core/protocol/types.ts";
import type { DraftQuote } from "@/core/state/draft-quote.ts";
import { isClosedIssue, isClosedIssueState, isIssueMessageUnread, matchesMessageId, resolveInboxMessageSeq } from "@/core/state/issue-classify.ts";
import { formatDayLabel } from "@/core/state/relative-time.ts";
import { attachHistoricalTurnTraces, extractMessageTurnId, filterParsedTurnsByIssue, findLatestMessageTimestamps, isActorRunningInThreadScope, normalizeTraceIssueId, parseLiveTurns, reportTrace, reconcileLiveTurns } from "@/core/state/turn-trace.ts";
import { positiveInt, toggleSetItem } from "@/core/state/utils.ts";
import { isAssistantReply } from "@/data/issue-replies.ts";
import { selectChatLiveState } from "@/data/issue-feeds.ts";
import { liveLane as defaultLiveLane, useActorLiveEvents, type LiveLaneStore } from "@/data/live-lane.ts";
import { shallowEqual, syncStore as defaultSyncStore, useSyncSlice, type SyncStore } from "@/data/sync-store.ts";
import { VirtualList } from "@/ui/markdown/VirtualList.tsx";
import { isDocumentVisible, subscribeVisibility, useLocalToday } from "@/ui/view-memory.ts";
import { Loader2, MessagesSquare } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { useLiveTurnKey, useTraceExpansion } from "./chat-helpers.ts";
import { MessageDivider, MessageRow, NoticeGroup } from "./MessageRow.tsx";
import { buildTimeline } from "./timeline.ts";

interface MessageListProps {
	recallableId?: string;
	onRecall?: (message: WireMessage) => Promise<void>;
	onEditResend?: (message: WireMessage) => void;
	messages: readonly WireMessage[]; foldNotices?: boolean; scrollKey?: string; jumpToBottomRef?: Ref<() => void>; activeIssueId?: string | null;
	store?: SyncStore; liveActorId?: string; liveActorName?: string; liveActorRunning?: boolean; liveActorPaused?: boolean;
	liveActorIssueId?: string | null; liveActorUpdatedAt?: number; awaitingReplySince?: number | null;
	suppressLiveTurn?: boolean; suppressLiveStatus?: boolean; liveLane?: LiveLaneStore; centered?: boolean;
	hasMoreHistory?: boolean; loadingOlderHistory?: boolean; loadingIssueReplies?: boolean; historyError?: string | null; onLoadOlderHistory?: () => void; onLoadNewerHistory?: () => void;
	onHistoryViewingChange?: (viewing: boolean) => void;
	streamingText?: string; emptyText?: string; emptyHint?: ReactNode; emptyAction?: ReactNode; emptyContent?: ReactNode;
	onRefClick?: (refTarget: string) => void; activeArtifactTarget?: string | null; onQuoteMessage?: (quote: DraftQuote) => void; onOpenSettings?: () => void;
	highlightedMessageId?: string | null; quoteJump?: { messageId: string; seq: number } | null;
	pendingVisit?: PendingVisit; openRequests?: WireOwnerRailItem["openRequests"];
	issueLastReadSeq?: number; issueLatestUnreadSeq?: number; issueManualUnread?: boolean; unreadCutoverAt?: number;
	onAdvanceReadSeq?: (seq: number) => void; onMarkClosedRead?: () => void; readSettleMs?: number; onScrollElement?: (el: HTMLDivElement | null) => void;
}

function useRafThrottledText(source: string): string {
	const [displayed, setDisplayed] = useState(source);
	const latestRef = useLatest(source), frameRef = useRef<number | null>(null);
	const cancelFrame = () => { if (frameRef.current !== null && typeof cancelAnimationFrame === "function") { cancelAnimationFrame(frameRef.current); frameRef.current = null; } };
	useEffect(() => {
		if (source === displayed) return;
		if (!source || typeof requestAnimationFrame !== "function") { cancelFrame(); setDisplayed(source); return; }
		if (frameRef.current !== null) return;
		frameRef.current = requestAnimationFrame(() => { frameRef.current = null; setDisplayed(latestRef.current); });
	}, [source, displayed]);
	useEffect(() => cancelFrame, []);
	return source ? displayed : "";
}

const timelineKey = (item: { key: string }) => item.key;
const UNREAD_BOTTOM_THRESHOLD_PX = 48, HANDOFF_CLOCK_SKEW_MS = 2_000;
const SILENT_STANDALONE_STATUSES = new Set(["", "completed", "done", "settled", "ok", "idle", "stopped", "aborted", "cancelled", "canceled", "interrupted"]);
const isScrollAtBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight <= UNREAD_BOTTOM_THRESHOLD_PX;

// Show the first update immediately. Only subsequent updates to the same tail
// within the frame need coalescing. Never delay navigation, history or local sends.
export function MessageList(props: MessageListProps) {
	const { messages, scrollKey, activeIssueId, highlightedMessageId, quoteJump } = props;
	const previous = useRef(props);
	const frame = useRef<number | null>(null);
	const [, flush] = useState(0);
	const prev = previous.current;
	const streaming = messages !== prev.messages && scrollKey === prev.scrollKey && activeIssueId === prev.activeIssueId &&
		!highlightedMessageId && !quoteJump && !props.loadingOlderHistory && !props.loadingIssueReplies &&
		prev.messages.length > 0 && messages.length >= prev.messages.length && messages[0]?.id === prev.messages[0]?.id &&
		messages.at(-1)?.role !== "user" && !prev.messages.at(-1)?.pending &&
		(messages.length > prev.messages.length || messages.at(-1)?.text !== prev.messages.at(-1)?.text);
	const defer = streaming && frame.current !== null;
	const pending = useRef(false);
	useLayoutEffect(() => {
		pending.current = defer;
		if (defer) return;
		previous.current = props;
		if (!streaming || typeof requestAnimationFrame !== "function" || frame.current !== null) return;
		frame.current = requestAnimationFrame(() => {
			frame.current = null;
			if (pending.current) flush(n => n + 1);
		});
	});
	useLayoutEffect(() => () => {
		if (frame.current !== null) cancelAnimationFrame(frame.current);
		frame.current = null;
	}, []);
	return <MessageTimeline {...(defer ? prev : props)} />;
}

const MessageTimeline = memo(function MessageTimeline({
	messages, foldNotices = true, scrollKey, jumpToBottomRef, activeIssueId = null,
	store = defaultSyncStore, liveActorId, liveActorName, liveActorRunning = false, liveActorPaused, liveActorIssueId,
	liveActorUpdatedAt = 0, awaitingReplySince = null, suppressLiveTurn = false, suppressLiveStatus = false,
	liveLane = defaultLiveLane, centered = false, hasMoreHistory = false, loadingOlderHistory = false,
	loadingIssueReplies = false, historyError = null, onLoadOlderHistory, onLoadNewerHistory, streamingText = "",
	emptyText = "暂无对话记录，直接输入即可开始。", emptyHint, emptyAction, onRefClick, activeArtifactTarget = null, onQuoteMessage, onOpenSettings, highlightedMessageId = null, quoteJump = null,
	recallableId, onRecall, onEditResend, emptyContent,
	pendingVisit, openRequests, issueLastReadSeq = 0, issueLatestUnreadSeq = 0, issueManualUnread = false, unreadCutoverAt = 0,
	onAdvanceReadSeq, onMarkClosedRead, readSettleMs = 250, onScrollElement, onHistoryViewingChange,
}: MessageListProps) {
	const liveEvents = useActorLiveEvents(liveActorId, liveLane);
	const normalizedActiveIssueId = normalizeTraceIssueId(activeIssueId);
	// Store snapshots also change on unrelated metadata and rail timestamps.
	// Subscribe only to fields that affect this timeline and its read receipts.
	const { p: actorPaused, i: actorIssueId, t: actorTurnStartedAt, w: isWorker, c: isActiveClosed, d: delayed, u: unreadActivity } = useSyncSlice(s => {
		const actor = liveActorId ? s.actors.get(liveActorId) : null;
		const issue = s.getIssueById(normalizedActiveIssueId ?? undefined);
		const rail = s.getOwnerRailItemById(normalizedActiveIssueId ?? undefined);
		const c = isClosedIssue(issue) || isClosedIssueState(rail?.status);
		return {
			p: liveActorPaused ?? resolveActorPauseState(actor).paused,
			i: liveActorIssueId !== undefined ? liveActorIssueId : actor?.issueId,
			t: actor?.activeTurnStartedAt ?? 0,
			w: actor?.kind === "worker", c, d: issue?.hasUnseenDelayed === true,
			u: c && rail?.isUnread ? rail.lastActivityAt : undefined,
		};
	}, shallowEqual, store);
	const effectiveLiveActorRunning = liveActorRunning && !actorPaused;
	const effectiveAwaitingReplySince = actorPaused || isActiveClosed ? null : awaitingReplySince;
	const trackIssueUnread = Boolean(normalizedActiveIssueId && (!isActiveClosed || onAdvanceReadSeq));
	const hasUnseenDelayed = trackIssueUnread && delayed;
	const rawParsedTurns = useMemo(() => parseLiveTurns(liveEvents), [liveEvents]);
	const normalizedLiveActorIssueId = normalizeTraceIssueId(actorIssueId);
	const scopedRawTurns = useMemo(() => filterParsedTurnsByIssue(rawParsedTurns, normalizedActiveIssueId), [rawParsedTurns, normalizedActiveIssueId]);
	const scopedActorRunning = useMemo(
		() =>
			isActorRunningInThreadScope({
				events: liveEvents, activeIssueId: normalizedActiveIssueId, actorRunning: effectiveLiveActorRunning, actorIssueId: normalizedLiveActorIssueId, actorUpdatedAt: liveActorUpdatedAt,
				parsedTurns: rawParsedTurns }),
		[liveEvents, normalizedActiveIssueId, effectiveLiveActorRunning, normalizedLiveActorIssueId, liveActorUpdatedAt, rawParsedTurns]);
	const msgTimes = useMemo(() => findLatestMessageTimestamps(messages), [messages]);
	const parsedTurns = useMemo(() => reconcileLiveTurns(scopedRawTurns, { actorRunning: effectiveLiveActorRunning, awaitingReplySince: effectiveAwaitingReplySince, ...msgTimes }), [scopedRawTurns, effectiveLiveActorRunning, effectiveAwaitingReplySince, msgTimes]);
	// A root turn awakened by a worker report or timer can legitimately have no
	// main-input ownership marker. Keep that coordination work visible in the
	// main chat while preserving strict issue-surface scoping above.
	const latestMessageAt = messages.reduce((latest, message) => Math.max(latest, message.createdAt || 0), 0);
	const hasUndrainedDelivery = messages.some((message) => message.receipt?.deliveredAt != null && !message.receipt?.repliedAt && !message.receipt?.failed);
	const backgroundRunning = !normalizedActiveIssueId && scopedActorRunning && !parsedTurns.liveTurn &&
		liveActorUpdatedAt != null && liveActorUpdatedAt > latestMessageAt && !hasUndrainedDelivery;
	const nextTurnStartedAt = parsedTurns.completedTurns.length > 0 ? parsedTurns.liveTurn?.startedAt : undefined;
	const attachedTraces = useMemo(() => attachHistoricalTurnTraces(messages, parsedTurns.completedTurns, { activeIssueId: normalizedActiveIssueId, nextTurnStartedAt }), [messages, parsedTurns.completedTurns, nextTurnStartedAt, normalizedActiveIssueId]);
	// User-facing replies arrive exclusively via `ctx post` / `ctx issue say`; never render internal assistant `token` streams as a live reply body.
	const combinedStream = suppressLiveTurn || actorPaused ? "" : streamingText;
	const throttledStream = useRafThrottledText(combinedStream);

	const scopeKey = normalizedActiveIssueId ?? "main";
	const liveName = displayActorName(liveActorName ?? liveActorId, liveActorId) || ROOT_ACTOR_LABEL;
	const chatLive = useMemo(() => selectChatLiveState({
		messages, liveTurn: parsedTurns.liveTurn, actorRunning: effectiveLiveActorRunning, actorPaused: actorPaused || isActiveClosed,
		awaitingReplySince: effectiveAwaitingReplySince, workerRunning: Boolean(normalizedActiveIssueId && scopedActorRunning && isWorker), backgroundRunning,
	}), [messages, parsedTurns.liveTurn, effectiveLiveActorRunning, actorPaused, isActiveClosed, effectiveAwaitingReplySince, normalizedActiveIssueId, scopedActorRunning, isWorker, backgroundRunning, latestMessageAt, hasUndrainedDelivery, liveActorUpdatedAt]);
	const effectiveLiveTurn = chatLive.liveTurn, showLiveTurn = !suppressLiveTurn && chatLive.showTail;
	const statusLine = effectiveLiveTurn ? undefined : backgroundRunning ? "正在处理后台任务…" : suppressLiveStatus ? undefined : "已发送，等待回复…";
	const hasLiveTail = showLiveTurn || Boolean(throttledStream);

	const liveTurnId = effectiveLiveTurn?.turnId?.trim() || null;
	const { liveTurnKey: turnKey, turnKeyAliases } = useLiveTurnKey(scopeKey, hasLiveTail, liveTurnId, effectiveLiveTurn?.id);
	// The first report already owns the original live row.
	const liveTurnKey = chatLive.afterReport ? `${turnKey}:after:${chatLive.afterReport}` : turnKey;

	const visibleStandaloneTraces = useMemo(() => {
		if (normalizedActiveIssueId !== null) return attachedTraces.standaloneTraces;
		// Owner main chat: suppress zero-reply completed and historical stopped/aborted/cancelled/
		// interrupted turns; preserve live runs, active awaitingReplySince handoffs, and errors.
		return attachedTraces.standaloneTraces.filter((trace) => {
			if (trace.live) return chatLive.active;
			const status = (trace.status ?? "").trim().toLowerCase();
			if (!SILENT_STANDALONE_STATUSES.has(status)) return true;
			return chatLive.active && awaitingReplySince != null && awaitingReplySince > 0 && trace.updatedAt >= awaitingReplySince - HANDOFF_CLOCK_SKEW_MS;
		});
	}, [normalizedActiveIssueId, attachedTraces.standaloneTraces, awaitingReplySince, chatLive.active]);

	const hasAssistantReply = useMemo(() => messages.some(isAssistantReply), [messages]);
	const timeline = useMemo(() => buildTimeline(messages, foldNotices, visibleStandaloneTraces, attachedTraces.byMessageId, turnKeyAliases),
		[messages, foldNotices, visibleStandaloneTraces, attachedTraces.byMessageId, turnKeyAliases, liveTurnKey]);
	const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(() => new Set());
	const { openTraces, openTraceGroups, openTraceSteps, toggleTrace, toggleTraceGroup, toggleTraceStep } = useTraceExpansion();
	const listRootRef = useRef<HTMLDivElement | null>(null);
	const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
	const handleScrollElement = useCallback((el: HTMLDivElement | null) => { setScrollEl(el); onScrollElement?.(el); }, [onScrollElement]);

	const autoJumpRef = useRef<{ id: string | null; seq: number }>({ id: null, seq: 0 });
	const jumpMsgId = quoteJump?.messageId ?? highlightedMessageId;
	if (quoteJump) autoJumpRef.current = { id: quoteJump.messageId, seq: quoteJump.seq };
	else if (highlightedMessageId && highlightedMessageId !== autoJumpRef.current.id) autoJumpRef.current = { id: highlightedMessageId, seq: autoJumpRef.current.seq + 1 };
	else if (!highlightedMessageId) autoJumpRef.current.id = null;
	const jumpSeq = autoJumpRef.current.seq;

	const isMessageUnread = useCallback(
		(msg: WireMessage): boolean => isIssueMessageUnread(msg, issueLastReadSeq, unreadCutoverAt) || (hasUnseenDelayed && isIssueMessageUnread(msg, 0, unreadCutoverAt)),
		[issueLastReadSeq, unreadCutoverAt, hasUnseenDelayed],
	);

	// Freeze both anchors on entry. Reading can dismiss the divider without changing the initial scroll target.
	const pendingItem = pendingVisit?.item;
	const visit = useRef<{ issueId: string | null; baseline: number; first?: string; target?: string; resolved?: boolean }>({ issueId: null, baseline: 0 });
	if (visit.current.issueId !== normalizedActiveIssueId) visit.current = { issueId: normalizedActiveIssueId, baseline: pendingItem?.lastReadSeq ?? issueLastReadSeq };
	const anchor = visit.current;
	const requests = trackIssueUnread ? (openRequests ?? []) : [];
	const latestRequest = requests.reduce<typeof requests[number] | undefined>((last, r) => !last || r.inboxSeq > last.inboxSeq ? r : last, undefined);
	if (trackIssueUnread && !anchor.resolved && !(pendingItem && loadingIssueReplies)) {
		for (const it of timeline) {
			if (it.kind !== "message" || it.msg.role === "user") continue;
			if (isIssueMessageUnread(it.msg, anchor.baseline, unreadCutoverAt) || (hasUnseenDelayed && isIssueMessageUnread(it.msg, 0, unreadCutoverAt))) {
				anchor.first ??= it.msg.id;
				if (!pendingItem) break;
				anchor.target = it.msg.id;
			} else if (pendingItem && !anchor.first && resolveInboxMessageSeq(it.msg) === latestRequest?.inboxSeq) anchor.target = it.msg.id;
		}
		anchor.resolved = Boolean(anchor.first || anchor.target || (!hasUnseenDelayed && issueLatestUnreadSeq <= anchor.baseline) || (!loadingIssueReplies && timeline.length));
	}
	const firstUnreadMsgId = trackIssueUnread ? anchor.first : undefined;
	const scrollId = pendingItem && trackIssueUnread ? anchor.target : firstUnreadMsgId;
	const scrollIndex = scrollId ? timeline.findIndex(it => it.kind === "message" && it.msg.id === scrollId) : -1;
	const missingRequest = pendingItem && !loadingIssueReplies && latestRequest &&
		!timeline.some(it => it.kind === "message" && resolveInboxMessageSeq(it.msg) === latestRequest.inboxSeq);
	const maxTimelineUnreadSeq = useMemo(() => {
		if (!trackIssueUnread) return 0;
		let max = 0;
		for (const it of timeline) {
			const list = it.kind === "message" ? [it.msg] : it.kind === "notices" ? it.msgs : [];
			for (const m of list) if (isMessageUnread(m)) max = Math.max(max, resolveInboxMessageSeq(m));
		}
		return max;
	}, [timeline, trackIssueUnread, isMessageUnread]);

	const readInputs = useLatest({ isActiveClosed, issueLastReadSeq, issueLatestUnreadSeq, maxTimelineUnreadSeq, hasUnseenDelayed, issueManualUnread, onAdvanceReadSeq, onMarkClosedRead });
	const canObserveRead = Boolean(trackIssueUnread && onAdvanceReadSeq);
	const closedDeliverableReadKey =
		isActiveClosed &&
		unreadActivity !== undefined &&
		!issueManualUnread &&
		!loadingIssueReplies &&
		!hasUnseenDelayed &&
		maxTimelineUnreadSeq === 0 &&
		issueLatestUnreadSeq <= issueLastReadSeq &&
		Boolean(onMarkClosedRead) &&
		normalizedActiveIssueId
			? `${normalizedActiveIssueId}:${unreadActivity}`
			: null;
	const flushedClosedReadKeyRef = useRef<string | null>(null);
	useEffect(() => {
		if (!closedDeliverableReadKey || flushedClosedReadKeyRef.current === closedDeliverableReadKey) return;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const clear = () => { if (timer) { clearTimeout(timer); timer = null; } };
		const canFlush = () => isDocumentVisible() && flushedClosedReadKeyRef.current !== closedDeliverableReadKey;
		const arm = () => {
			clear();
			if (!canFlush()) return;
			timer = setTimeout(() => {
				timer = null;
				if (!canFlush()) return;
				flushedClosedReadKeyRef.current = closedDeliverableReadKey;
				readInputs.current.onMarkClosedRead?.();
			}, readSettleMs);
		};
		arm();
		const unbind = subscribeVisibility(() => (isDocumentVisible() ? arm() : clear()));
		return () => { unbind(); clear(); };
	}, [closedDeliverableReadKey, readSettleMs]);
	const initialRead = { issueId: normalizedActiveIssueId, maxObserved: issueLastReadSeq, flushed: issueLastReadSeq,
		pendingDelayed: false, delayedSeq: 0, flushedDelayed: false, userInteracted: false };
	const viewportReadRef = useRef(initialRead);
	if (viewportReadRef.current.issueId !== normalizedActiveIssueId) viewportReadRef.current = initialRead;
	if (!hasUnseenDelayed && viewportReadRef.current.flushedDelayed) viewportReadRef.current.flushedDelayed = false;
	const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const scanVisibleRef = useRef<(() => void) | null>(null);
	const clearFlush = useCallback(() => { if (flushTimerRef.current) { clearTimeout(flushTimerRef.current); flushTimerRef.current = null; } }, []);
	const resetObserved = useCallback(() => {
		clearFlush();
		const state = viewportReadRef.current;
		state.maxObserved = Math.max(readInputs.current.issueLastReadSeq, state.flushed);
		state.pendingDelayed = false; state.delayedSeq = 0;
	}, [clearFlush]);
	const scheduleFlush = useCallback((rawSeq: number) => {
		if (!isDocumentVisible()) return;
		const state = viewportReadRef.current, input = readInputs.current;
		if (!input.onAdvanceReadSeq || input.issueManualUnread || state.issueId !== normalizedActiveIssueId) return;
		const maxTl = input.maxTimelineUnreadSeq;
		// The latest unread sequence may belong to a request outside a historical
		// slice. Only the sequence that actually entered the viewport is evidence.
		const seq = rawSeq;
		const baseline = Math.max(input.issueLastReadSeq, state.flushed), delayedTarget = Math.max(maxTl, input.issueLatestUnreadSeq);
		const acksDelayed = input.hasUnseenDelayed && !state.flushedDelayed && seq > 0 && (delayedTarget === 0 || seq >= delayedTarget);
		if (seq <= baseline && !acksDelayed) return;
		if ((!acksDelayed && seq <= state.maxObserved && flushTimerRef.current) || (acksDelayed && state.pendingDelayed && state.delayedSeq === seq && flushTimerRef.current)) return;
		if (seq > state.maxObserved) state.maxObserved = seq;
		if (acksDelayed) { state.pendingDelayed = true; state.delayedSeq = seq; }
		clearFlush();
		flushTimerRef.current = setTimeout(() => {
			flushTimerRef.current = null;
			const cur = viewportReadRef.current;
			if (!isDocumentVisible()) { resetObserved(); return; }
			const input = readInputs.current;
			if (!input.onAdvanceReadSeq || input.issueManualUnread || cur.issueId !== normalizedActiveIssueId) return;
			if (cur.maxObserved > Math.max(input.issueLastReadSeq, cur.flushed)) {
				cur.flushed = cur.maxObserved;
				if (cur.pendingDelayed) { cur.pendingDelayed = false; cur.delayedSeq = 0; cur.flushedDelayed = true; }
				input.onAdvanceReadSeq?.(cur.maxObserved);
			} else if (cur.pendingDelayed && input.hasUnseenDelayed && !cur.flushedDelayed && cur.delayedSeq > 0) {
				const flushSeq = cur.delayedSeq; cur.pendingDelayed = false; cur.delayedSeq = 0; cur.flushedDelayed = true;
				input.onAdvanceReadSeq?.(flushSeq);
			}
		}, readSettleMs);
	}, [normalizedActiveIssueId, readSettleMs, clearFlush, resetObserved]);
	const checkExplicitBottomRead = useCallback(() => {
		const input = readInputs.current;
		if (!scrollEl || !normalizedActiveIssueId || !input.onAdvanceReadSeq || input.issueManualUnread || input.isActiveClosed || !isDocumentVisible() || !viewportReadRef.current.userInteracted || input.maxTimelineUnreadSeq !== 0) return;
		const targetSeq = input.issueLatestUnreadSeq, needsDelayedClear = input.hasUnseenDelayed && !viewportReadRef.current.flushedDelayed;
		if ((targetSeq <= input.issueLastReadSeq && !needsDelayedClear) || !isScrollAtBottom(scrollEl)) return;
		const flushSeq = targetSeq > 0 ? targetSeq : input.issueLastReadSeq;
		if (flushSeq > 0) scheduleFlush(flushSeq);
	}, [scrollEl, normalizedActiveIssueId, scheduleFlush]);
	useEffect(() => {
		if (issueManualUnread) resetObserved();
		else { scanVisibleRef.current?.(); checkExplicitBottomRead(); }
	}, [issueManualUnread, resetObserved, checkExplicitBottomRead]);
	useEffect(() => {
		if (!scrollEl || !normalizedActiveIssueId || !canObserveRead) return;
		const rootNode = listRootRef.current ?? scrollEl;
		const markInteractedAndCheck = () => { if (!isDocumentVisible()) return; viewportReadRef.current.userInteracted = true; checkExplicitBottomRead(); };
		const interactEvents = ["pointerdown", "wheel", "touchstart", "keydown"] as const;
		for (const ev of interactEvents) rootNode.addEventListener(ev, markInteractedAndCheck, { passive: true });
		scrollEl.addEventListener("scroll", checkExplicitBottomRead, { passive: true });
		return () => {
			for (const ev of interactEvents) rootNode.removeEventListener(ev, markInteractedAndCheck);
			scrollEl.removeEventListener("scroll", checkExplicitBottomRead);
		};
	}, [scrollEl, normalizedActiveIssueId, canObserveRead, checkExplicitBottomRead]);
	useEffect(() => {
		if (!scrollEl || !normalizedActiveIssueId || !canObserveRead) return;
		const bindVisibility = (onVisible: () => void) => subscribeVisibility(() => { if (!isDocumentVisible()) return resetObserved(); onVisible(); checkExplicitBottomRead(); });
		const observeSeq = (el: Element) => { const seq = positiveInt(Number((el as HTMLElement).dataset.unreadSeq)); if (seq !== undefined) scheduleFlush(seq); };
		if (typeof IntersectionObserver === "function") {
			const observed = new WeakSet<Element>(), intersecting = new Set<Element>();
			const flushIntersecting = () => {
				if (!isDocumentVisible()) return;
				let maxSeq = 0;
				for (const el of intersecting) {
					if (!el.isConnected) { intersecting.delete(el); continue; }
					const seq = Number((el as HTMLElement).dataset.unreadSeq);
					if (Number.isFinite(seq) && seq > maxSeq) maxSeq = seq;
				}
				if (maxSeq > 0) scheduleFlush(maxSeq);
			};
			// A single delivery can span more than ten viewports. Observe its first intersection.
			const io = new IntersectionObserver((entries) => {
				for (const e of entries) {
					if (e.isIntersecting || e.intersectionRatio > 0) intersecting.add(e.target);
					else intersecting.delete(e.target);
				}
				flushIntersecting();
			}, { root: scrollEl, threshold: 0 });
			const syncObserved = () => {
				if (document.documentElement.dataset.resizing === "true") return;
				for (const n of scrollEl.querySelectorAll("[data-unread-seq]")) {
					if (!observed.has(n)) { observed.add(n); io.observe(n); } else if (intersecting.has(n) && isDocumentVisible()) observeSeq(n);
				}
			};
			const rescan = () => { syncObserved(); flushIntersecting(); };
			scanVisibleRef.current = rescan; syncObserved();
			const mo = typeof MutationObserver === "function" ? new MutationObserver(syncObserved) : null;
			mo?.observe(document.documentElement, { attributeFilter: ["data-resizing"] });
			const unbindVisibility = bindVisibility(rescan);
			return () => { scanVisibleRef.current = null; unbindVisibility(); clearFlush(); mo?.disconnect(); io.disconnect(); };
		}
		const scanVisible = () => {
			if (document.documentElement.dataset.resizing === "true" || !isDocumentVisible() || scrollEl.clientHeight <= 0) return;
			const rr = scrollEl.getBoundingClientRect(); if (rr.height <= 0) return;
			for (const n of scrollEl.querySelectorAll<HTMLElement>("[data-unread-seq]")) {
				const r = n.getBoundingClientRect(); if (r.height > 0 && r.bottom > rr.top && r.top < rr.bottom) observeSeq(n);
			}
		};
		scanVisibleRef.current = scanVisible; scanVisible();
		scrollEl.addEventListener("scroll", scanVisible, { passive: true });
		const unbindVisibility = bindVisibility(scanVisible);
		return () => { scanVisibleRef.current = null; unbindVisibility(); clearFlush(); scrollEl.removeEventListener("scroll", scanVisible); };
	}, [scrollEl, normalizedActiveIssueId, canObserveRead, scheduleFlush, clearFlush, resetObserved, checkExplicitBottomRead]);
	useEffect(() => { scanVisibleRef.current?.(); }, [timeline.length, issueLastReadSeq, issueLatestUnreadSeq, hasUnseenDelayed]);

	const scanRows = useCallback(() => scanVisibleRef.current?.(), []);
	const toggleGroup = useCallback((key: string) => setOpenGroups((prev) => toggleSetItem(prev, key)), []);

	const appendLiveTail = useMemo(() => hasLiveTail && !timeline.some(it => it.key === liveTurnKey), [hasLiveTail, timeline, liveTurnKey]);
	const liveFallbackTs = chatLive.since || actorTurnStartedAt;

	const centeredClass = centered ? "mx-auto w-full max-w-[768px]" : undefined;
	const loadOlderSlot = onLoadOlderHistory && (hasMoreHistory || loadingOlderHistory || historyError) ?
		<div data-chat-load-older-wrap="" className="flex justify-center px-5 pt-3 pb-1">
			<button type="button" disabled={loadingOlderHistory} onClick={onLoadOlderHistory} data-chat-load-older=""
				className="inline-flex h-7 items-center gap-1.5 rounded-pill border border-card-edge bg-well/80 px-3 text-caption font-medium text-muted transition-colors hover:border-edge hover:bg-hover hover:text-ink disabled:cursor-default disabled:opacity-70">
				{loadingOlderHistory ? (<><Loader2 className="size-3 animate-spin" aria-hidden="true" /><span>正在加载更早消息…</span></>) : (<span>{historyError ? "加载更早消息失败，点击重试" : "加载更早消息"}</span>)}
			</button>
		</div> : undefined;

	// Astra §4.2: Keep live turn as a deduplicated tail item inside VirtualList items (same parent + stable key) so live->history transition never collides or bounces.
	const listItems = useMemo(() => (appendLiveTail ? [...timeline, { kind: "live" as const, key: liveTurnKey, at: liveFallbackTs || Date.now() }] : timeline), [timeline, appendLiveTail, liveTurnKey, liveFallbackTs]);
	const jumpTarget = useMemo(() => {
		if (!jumpMsgId) return null;
		const index = listItems.findIndex((it) => it.kind === "message" && matchesMessageId(it.msg, jumpMsgId));
		return index >= 0 ? { index, seq: jumpSeq } : null;
	}, [listItems, jumpMsgId, jumpSeq]);
	const today = useLocalToday();

	return (
		<div ref={listRootRef} data-message-list="" data-pending-target={pendingItem ? scrollId : undefined} data-message-list-centered={centered ? "true" : "false"} className="flex min-h-0 flex-1 flex-col overflow-hidden">
			{missingRequest && <div className="max-h-28 overflow-auto bg-well px-4 py-2 text-caption">
				<span className="text-muted">请求摘要</span> {latestRequest.summary}
			</div>}
			<VirtualList key={scrollKey} persistScroll="anchor" skipResume={pendingVisit && !pendingVisit.resume} loadingHistory={loadingIssueReplies}
				preservePrependAnchor={timeline.length > 0} getReplyId={item => item.kind === "message" ? item.replyId : undefined}
				items={listItems} getKey={timelineKey} estimateSize={96} stickToBottom
				initialScrollIndex={scrollIndex >= 0 ? scrollIndex : null} jumpTarget={jumpTarget}
				onScrollElement={handleScrollElement} onRowsChanged={canObserveRead ? scanRows : undefined} onHistoryViewingChange={onHistoryViewingChange} jumpToBottomRef={jumpToBottomRef} scrollKey={scrollKey} scrollClassName="pt-1 pb-4"
				contentClassName={centeredClass} topSlot={loadOlderSlot}
				onReachBottom={onLoadNewerHistory} onReachTop={hasMoreHistory && !loadingOlderHistory ? onLoadOlderHistory : undefined}
					empty={emptyContent ??
					<div data-message-list-empty="" className={`flex flex-col items-center gap-2 px-6 py-6 text-center ${emptyAction ? (centered ? "w-full max-w-[580px]" : "w-full max-w-[340px]") : "max-w-[280px]"}`}>
						<span className="inline-flex size-10 items-center justify-center rounded-pill bg-well text-faint"><MessagesSquare className="size-5" aria-hidden="true" /></span>
						<p className="text-meta font-medium text-ink-2">{emptyText}</p>
						{emptyHint && <p className="max-w-[340px] text-caption text-muted">{emptyHint}</p>}
						{emptyAction}
					</div>}
				renderItem={(item, index) => {
					const dayLabel = item.kind === "live" ? "" : formatDayLabel(item.at, today, listItems[index - 1]?.at);
					const showUnreadDivider = item.kind === "message" && item.msg.id === firstUnreadMsgId && isMessageUnread(item.msg);
					const msg = item.kind === "message" ? item.msg : null;
					if (msg?.kind === "issue_session_transition") return <MessageDivider label={msg.text} />;
					const unreadSeq = msg && trackIssueUnread && isMessageUnread(msg) ? resolveInboxMessageSeq(msg) : undefined;
					let msgTrace = msg ? attachedTraces.byMessageId.get(msg.id) : undefined;
					const live = parsedTurns.liveTurn;
					if (msg && !msgTrace && live?.turnId && extractMessageTurnId(msg) === live.turnId.trim()) {
						// Mid-turn reports arrive before their persisted `messages_meta` row.
						// Partition each report by the previous and current report timestamps.
						const turnKey = live.turnId.trim();
						const sameTurnReport = (candidate: typeof listItems[number]): candidate is Extract<typeof candidate, { kind: "message" }> =>
							candidate.kind === "message" && candidate.msg.role !== "user" && extractMessageTurnId(candidate.msg) === turnKey;
						const prevTurnMessage = listItems.slice(0, index).reverse().find(sameTurnReport);
						msgTrace = reportTrace(live, prevTurnMessage?.msg.createdAt, msg.createdAt);
					}
					const k = item.key;
					const sharedRowProps = {
						store, rowKey: k, onRefClick, activeArtifactTarget, issueId: msg?.issueId ?? normalizedActiveIssueId,
						traceOpen: openTraces.has(k), onToggleTrace: toggleTrace,
						traceOpenGroups: openTraceGroups.get(k), onToggleTraceGroup: toggleTraceGroup,
						traceOpenSteps: openTraceSteps.get(k), onToggleTraceStep: toggleTraceStep,
					};
					const messageRow = msg && <MessageRow {...sharedRowProps} today={today} message={msg} hasAssistantReply={hasAssistantReply} turnTrace={msgTrace}
						onQuoteMessage={onQuoteMessage} onOpenSettings={onOpenSettings}
						onRecall={msg.id === recallableId ? onRecall : undefined} onEditResend={onEditResend}
						highlighted={matchesMessageId(msg, highlightedMessageId)} unreadSeq={unreadSeq} />;
					return <>
						{dayLabel && <MessageDivider label={dayLabel} />}
						{showUnreadDivider && <MessageDivider unread label="以下为新消息" />}
						{item.kind === "live" ?
							<MessageRow {...sharedRowProps} liveState={{ showLiveTurn, streamedTokens: throttledStream, trace: effectiveLiveTurn, actorId: liveActorId, actorName: liveName, statusLine, fallbackTs: liveFallbackTs }} /> :
						item.kind === "message" ? messageRow : item.kind === "trace" ?
							<MessageRow {...sharedRowProps} traceOnly={item.trace} traceActorId={liveActorId} /> :
							<NoticeGroup
								groupKey={k} messages={item.msgs} today={today} open={openGroups.has(k)} onToggle={toggleGroup} store={store} onRefClick={onRefClick} activeArtifactTarget={activeArtifactTarget}
								onOpenSettings={onOpenSettings}
								unreadSeq={trackIssueUnread ? item.msgs.reduce((m, cur) => (isMessageUnread(cur) ? Math.max(m, resolveInboxMessageSeq(cur)) : m), 0) || undefined : undefined} />}
					</>;
				}}
			/>
		</div>
	);
});
