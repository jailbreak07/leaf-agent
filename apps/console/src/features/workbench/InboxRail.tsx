import { stripMarkdown } from "@/core/markdown/ref-core.ts";
import { NavigationIcon } from "@/ui/primitives/NavigationIcon.tsx";
import { StatusRing } from "@/ui/primitives/IssueStatusIcon.tsx";
import { PriorityIcon } from "@/ui/primitives/PriorityIcon.tsx";
import { showToast } from "@/ui/feedback/Toast.tsx";
import { markIssueRead, markIssueUnread, toggleIssueFlag } from "@/data/issue-approval.ts";
import { Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
	AlertCircle, Bookmark, Inbox, Mail, MailOpen,
	PanelLeftClose, PanelLeftOpen, Plus, RefreshCw, Settings,
} from "lucide-react";
import type { WireIssueSummary, WireOwnerRailItem } from "@/core/protocol/types.ts";
import { isRootActor, resolveActorPauseState } from "@/core/state/actor-label.ts";
import { isMacOsTauriDesktop, modKeyLabel } from "@/core/state/platform.ts";
import { cx, errorMessage, hasOpenNativeDialog, isEditableTarget, isImeComposing, listenWindow, nextFocusIndex, rovingTabKey } from "@/core/state/utils.ts";
import { idleIssue, hasIssueRedDot, hasOpenOwnerRequests, isClosedIssueState, isIssueDeferred, isIssueFlagged, issueRecencyAt, normalizePriority } from "@/core/state/issue-classify.ts";
import { isDeliverableTabNew } from "@/core/state/issue-artifacts.ts";
import { formatRelativeTime } from "@/core/state/relative-time.ts";
import { findLatestMessageTimestamps, isStaleLiveTurn, normalizeTraceIssueId, scanLiveTurn, scopeLiveTurn } from "@/core/state/live-turn.ts";
import {
	HoverPrefetchController,
	RECENT_DONE_PAGE_LIMIT,
	selectChatLiveState,
	summarizeMainChatUnread,
	useIssueClassifier, useRunningIssues,
	useMissingFlaggedIssues,
	useRecentDoneIssuesState,
} from "@/data/issue-feeds.ts";
import { liveLane as defaultLiveLane, useActorLiveSlice, type LiveLaneStore } from "@/data/live-lane.ts";
import { loadMoreOwnerRail, refreshOwnerRail, useOwnerRail, useOwnerRailStatus } from "@/data/owner-rail.ts";
import { shallowEqual, syncStore, useClosedIssues, useFlaggedIssueIds, useOpenIssues, useSyncSlice, useThreadMessages, useUnreadCutoverAt, type SyncStore } from "@/data/sync-store.ts";
import { BoardHint } from "./WorkbenchChrome.tsx";
import { ContextualHint, markHintDone } from "@/ui/ContextualHint.tsx";
import { preloadable } from "@/ui/lazy-with-reload.ts";
import { dismissRailTooltip, LeafMark, RailTooltip } from "@/ui/primitives/index.ts";
import { hasMainChatReadOwner, useHasMainChatReadOwner, useMainChatSeen, useMinuteNow, usePageVisible, viewMemory, writeMainChatSeen } from "@/ui/view-memory.ts";
type InboxFilterTab = "pending" | "flag" | "done";
interface InboxRailRowItem {
	id: string; title: string; status: string; priority: number; deferUntil: number | null;
	openRequestCount: number; needsDecision: boolean; unread: boolean; hasUnreadDeliverable?: boolean; flagged: boolean; recency: number;
}
type InboxRow =
	| { kind: "divider"; id: string; label: string }
	| { kind: "issue"; id: string; item: InboxRailRowItem; zone?: "pending" | "recent" | "reading"; pending?: WireOwnerRailItem }
	| { kind: "load_more"; id: string };
const [preloadInboxList, VirtualList] = preloadable(() => import("@/ui/markdown/VirtualList.tsx"), m => m.VirtualList<InboxRow>);
export { preloadInboxList };
const EMPTY_RAIL_ITEMS: readonly WireOwnerRailItem[] = [];
interface InboxRailProps {
	onIssueIntent?: () => void;
	selectedIssueId: string | null;
	onSelectIssue: (issueId: string, list?: readonly string[]) => void;
	onSelectPending?: (item: WireOwnerRailItem, list: readonly string[]) => void;
	onSelectMainChat?: () => void;
	mainChatVisible?: boolean;
	mainChatHistoryOpen?: boolean;
	mainChatReadManaged?: boolean;
	onOrderChange?: (issueIds: readonly string[]) => void;
	onCreateIssue?: () => void;
	onOpenKanban?: () => void;
	onOpenArtifacts?: () => void;
	onOpenSettings?: () => void;
	onOpenSearch?: () => void;
	activeNav?: "overview" | "board" | "artifacts" | "settings" | "resources" | "chat" | null;
	collapsed?: boolean;
	onToggleCollapse?: () => void;
	mobileRoot?: boolean;
	hideMobileHeader?: boolean;
	store?: SyncStore;
	liveLane?: LiveLaneStore;
	fetchImpl?: typeof fetch;
}
const RAIL_ROW_HEIGHT = 56, MOBILE_ROW_HEIGHT = 64, RECENT_DIVIDER_HEIGHT = 40;
const FILTER_TABS: readonly { id: InboxFilterTab; label: string }[] = [{ id: "pending", label: "待处理" }, { id: "flag", label: "标记" }, { id: "done", label: "已完成" }];
const ACTIVE_ITEM_CLS = "bg-selected text-ink", MUTED_HOVER_CLS = "text-muted hover:bg-hover hover:text-ink", INK_HOVER_CLS = "text-ink-2 hover:bg-hover hover:text-ink";
export function InboxRail({
	onIssueIntent, selectedIssueId, onSelectIssue, onSelectPending, onSelectMainChat, mainChatVisible = true, mainChatHistoryOpen = false, mainChatReadManaged = false, onOrderChange,
	onCreateIssue, onOpenKanban, onOpenArtifacts, onOpenSettings, onOpenSearch, activeNav,
	collapsed = false, onToggleCollapse, mobileRoot = false, hideMobileHeader = false, store = syncStore, liveLane = defaultLiveLane, fetchImpl,
}: InboxRailProps) {
	const isCollapsedDesktop = collapsed && !mobileRoot;
	const [selectedTab, setTab] = useState<InboxFilterTab>(() => (viewMemory.inboxTab === "flag" || viewMemory.inboxTab === "done" ? viewMemory.inboxTab : "pending"));
	const [railLoadingMore, setRailLoadingMore] = useState(false);
	const tab = isCollapsedDesktop ? "pending" : selectedTab;
	const ownerRail = useOwnerRail(store, { fetchImpl }), railStatus = useOwnerRailStatus(store), openIssues = useOpenIssues(store), closedIssues = useClosedIssues(store);
	const {
		items: remoteDoneIssues,
		total: remoteDoneTotal,
		hasMore: doneHasMore,
		loading: doneLoading,
		settled: doneSettled,
		loadingMore: doneLoadingMore,
		error: doneError,
		loadMoreError: doneLoadMoreError,
		retry: retryDone,
		loadMore: loadMoreDone,
	} = useRecentDoneIssuesState(store, undefined, RECENT_DONE_PAGE_LIMIT, tab === "done" || tab === "flag", true, fetchImpl);
	const flaggedIds = useFlaggedIssueIds();
	const mainMessages = useThreadMessages("main", store), unreadCutoverAt = useUnreadCutoverAt(store);
	const rootMeta = useSyncSlice((s) => {
		const root = s.getActors().find(isRootActor), pause = resolveActorPauseState(root);
		return root ? { id: root.id, running: root.status === "running", paused: pause.paused, authRequired: pause.authRequired, issueId: normalizeTraceIssueId(root.issueId) } : null;
	}, shallowEqual, store, store.subscribeActors);
	const mainPaused = Boolean(rootMeta?.paused), mainAuthRequired = Boolean(rootMeta?.authRequired);
	const mainRunning = useActorLiveSlice(rootMeta?.id, liveLane, (rootLiveEvents) => {
		if (mainPaused) return false;
		const turn = scopeLiveTurn(scanLiveTurn(rootLiveEvents), null);
		const liveTurn = turn && !isStaleLiveTurn(turn, { actorRunning: Boolean(rootMeta?.running && rootMeta.issueId === null), ...findLatestMessageTimestamps(mainMessages) }) ? turn : null;
		return selectChatLiveState({ messages: mainMessages, liveTurn, actorRunning: Boolean(rootMeta?.running) }).sidebarActive;
	});
	const isWorkbenchNav = activeNav === undefined || activeNav === "overview" || activeNav === "chat";
	const mainChatSelected = isWorkbenchNav && selectedIssueId === null, mainChatViewed = mainChatSelected && mainChatVisible && !mainChatHistoryOpen;
	const mainReadManaged = useHasMainChatReadOwner() || mainChatReadManaged;
	const mainSeen = useMainChatSeen(useSyncSlice(s => s.dbEpoch, Object.is, store)), pageVisible = usePageVisible(), now = useMinuteNow();
	const { unreadCount: mainUnreadCount, latestAt: latestMainAt, latestSeq: latestMainSeq } = useMemo(() => summarizeMainChatUnread(mainMessages, unreadCutoverAt, mainSeen), [mainMessages, unreadCutoverAt, mainSeen]);
	useEffect(() => {
		if (mainReadManaged || hasMainChatReadOwner() || !mainChatViewed || !pageVisible || (latestMainAt <= mainSeen.at && latestMainSeq <= mainSeen.seq)) return;
		writeMainChatSeen(latestMainAt, latestMainSeq, mainSeen.dbEpoch);
	}, [mainReadManaged, mainChatViewed, pageVisible, latestMainAt, latestMainSeq, mainSeen]);
	useEffect(() => { viewMemory.inboxTab = selectedTab; }, [selectedTab]);
	const pendingRailItems = ownerRail?.pending ?? EMPTY_RAIL_ITEMS, recentRailItems = ownerRail?.recent ?? EMPTY_RAIL_ITEMS, pendingCount = ownerRail?.counts.pending ?? 0;
	const board = useRef<HTMLButtonElement>(null), decision = useRef<HTMLButtonElement>(null), first = pendingRailItems.find(it => it.attentionKind === "needs_reply");
	const classify = useIssueClassifier(store), running = useRunningIssues(store, liveLane);
	const doing = !pendingCount && tab === "pending" ? openIssues.filter(i => running.has(i.id) && classify(i).column === "doing" && !hasOpenOwnerRequests(i)).length : 0;
	const openBoard = () => { markHintDone("kanban"); onOpenKanban?.(); };
	const mergedClosedIssues = useMemo(() => {
		if ((tab !== "done" && tab !== "flag") || remoteDoneIssues.length === 0) return closedIssues;
		const byId = new Map([...remoteDoneIssues, ...closedIssues].map((issue) => [issue.id, issue]));
		if (byId.size === closedIssues.length) return closedIssues;
		return [...byId.values()].sort((a, b) => issueRecencyAt(b) - issueRecencyAt(a) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.id.localeCompare(b.id));
	}, [tab, remoteDoneIssues, closedIssues]);
	const knownClosedIds = useMemo(() => new Set(mergedClosedIssues.map((issue) => issue.id)), [mergedClosedIssues]);
	const { items: backfilledFlaggedIssues, loading: backfillLoading, retry: retryBackfill } = useMissingFlaggedIssues(
		flaggedIds,
		knownClosedIds,
		store,
		undefined,
		tab === "flag",
		fetchImpl,
	);
	const isRailItemFlagged = useCallback((item: WireOwnerRailItem) => store.getIssueById(item.id)?.flagged ?? item.starred, [store]);
	const isSummaryFlagged = useCallback(
		(issue: WireIssueSummary) =>
			store.getIssueById(issue.id)?.flagged ??
			store.getOwnerRailItemById(issue.id)?.starred ??
			issue.flagged ??
			(isIssueFlagged(issue) || flaggedIds.has(issue.id)),
		[store, flaggedIds],
	);
	const toRailRow = useCallback(
		(it: WireOwnerRailItem, needsDecision: boolean): InboxRailRowItem => ({
			id: it.id, title: stripMarkdown(it.title), status: it.status, priority: it.priority, deferUntil: it.deferUntil,
			openRequestCount: it.openRequestCount, needsDecision, unread: it.isUnread, flagged: isRailItemFlagged(it), recency: it.lastActivityAt,
			hasUnreadDeliverable: it.hasUnreadDeliverable,
		}),
		[isRailItemFlagged],
	);
	const toSummaryRow = useCallback(
		(i: WireIssueSummary, needsDecision: boolean): InboxRailRowItem => ({
			id: i.id, title: stripMarkdown(i.title), status: i.status ?? i.state, priority: i.priority, deferUntil: i.deferUntil ?? i.defer_until ?? null,
			openRequestCount: i.openRequestCount ?? 0, needsDecision, unread: hasIssueRedDot(i),
			hasUnreadDeliverable: Boolean(i.artifactTabs?.some((tab) => isDeliverableTabNew(tab, i.tabSeenAt, unreadCutoverAt))), flagged: isSummaryFlagged(i), recency: issueRecencyAt(i),
		}),
		[isSummaryFlagged, unreadCutoverAt],
	);

	// Auto-read changes the counts immediately. Keep just the selected FYI in
	// its slot until navigation, even if it has no history qualifying for recent.
	const readingId = isWorkbenchNav && tab === "pending" && !mobileRoot ? selectedIssueId : null;
	const pendingIndex = readingId ? pendingRailItems.findIndex(it => it.id === readingId) : -1;
	const selectedPending = pendingRailItems[pendingIndex];
	const [anchor, setAnchor] = useState<{ id: string; index: number }>();
	useLayoutEffect(() => {
		if (selectedPending?.attentionKind === "unread" && !selectedPending.manualUnread) {
			setAnchor({ id: selectedPending.id, index: pendingIndex });
		} else setAnchor(prev => !selectedPending && readingId === prev?.id ? prev : undefined);
	}, [selectedPending, pendingIndex, readingId]);
	const reading = !selectedPending && anchor?.id === readingId ? anchor : undefined;
	const rows = useMemo<InboxRow[]>(() => {
		if (tab === "flag") {
			const byId = new Map<string, InboxRailRowItem>();
			for (const it of [...pendingRailItems, ...recentRailItems]) {
				if (isRailItemFlagged(it) && !byId.has(it.id)) byId.set(it.id, toRailRow(it, it.attentionKind === "needs_reply"));
			}
			for (const i of [...openIssues, ...mergedClosedIssues, ...backfilledFlaggedIssues]) {
				if (isSummaryFlagged(i) && !byId.has(i.id)) byId.set(i.id, toSummaryRow(i, hasOpenOwnerRequests(i)));
			}
			const list = [...byId.values()].sort((a, b) => b.recency - a.recency || a.id.localeCompare(b.id));
			return list.map((item) => ({ kind: "issue", id: item.id, item }));
		}
		if (tab === "done") {
			const list: InboxRow[] = mergedClosedIssues.map((i) => ({ kind: "issue", id: i.id, item: toSummaryRow(i, false) }));
			if (list.length > 0 && (doneHasMore || doneLoadingMore || Boolean(doneLoadMoreError))) list.push({ kind: "load_more", id: "row:load-more" });
			return list;
		}
		const list: InboxRow[] = pendingRailItems.map((it) => ({
			kind: "issue", id: it.id, item: toRailRow(it, it.attentionKind === "needs_reply"), zone: "pending", pending: it,
		}));
		if (reading) {
			const recent = recentRailItems.find(it => it.id === reading.id);
			const issue = store.getIssueById(reading.id);
			const item = recent ? toRailRow(recent, false) : issue && toSummaryRow(issue, false);
			if (item) list.splice(reading.index, 0, { kind: "issue", id: item.id, item, zone: "reading" });
		}
		if (!isCollapsedDesktop && pendingCount > pendingRailItems.length) list.push({ kind: "load_more", id: "row:pending-load-more" });
		const exposedRecentItems = recentRailItems.filter((it) => it.ownerExposedAt > 0 && it.id !== reading?.id);
		if (exposedRecentItems.length > 0) {
			if (!isCollapsedDesktop || list.length > 0) list.push({ kind: "divider", id: "div:recent", label: "近期处理" });
			for (const it of exposedRecentItems) list.push({ kind: "issue", id: it.id, item: toRailRow(it, false), zone: "recent" });
		}
		if (!isCollapsedDesktop && ownerRail?.hasMoreRecent) list.push({ kind: "load_more", id: "row:owner-rail-load-more" });
		return list;
	}, [tab, isCollapsedDesktop, reading, store, pendingCount, ownerRail?.hasMoreRecent, pendingRailItems, recentRailItems, openIssues, mergedClosedIssues, backfilledFlaggedIssues, doneHasMore, doneLoadingMore, doneLoadMoreError, isRailItemFlagged, isSummaryFlagged, toRailRow, toSummaryRow]);
	const orderedIds = useMemo(() => rows.filter(r => r.kind === "issue").map(r => r.id), [rows]);
	useEffect(() => { onOrderChange?.(orderedIds); }, [onOrderChange, orderedIds]);

	const hoverPrefetchRef = useRef<HoverPrefetchController | null>(null);
	hoverPrefetchRef.current ??= new HoverPrefetchController();
	const hoverPrefetch = hoverPrefetchRef.current;
	useEffect(() => () => hoverPrefetch.dispose(), [hoverPrefetch]);
	useEffect(() => { hoverPrefetch.yieldToSelection(selectedIssueId); }, [hoverPrefetch, selectedIssueId, tab]);

	// Returning the previous selection to recent removes a row above the
	// next click. Adjust after VirtualList's active-index scroll has run.
	const clicked = useRef<{ button: HTMLButtonElement; top: number } | null>(null);
	useEffect(() => {
		const hit = clicked.current;
		clicked.current = null;
		if (!hit?.button.isConnected || hit.button.dataset.inboxItem !== selectedIssueId) return;
		const list = hit.button.closest<HTMLElement>('[role="listbox"]');
		if (list) list.scrollTop += hit.button.getBoundingClientRect().top - hit.top;
	}, [selectedIssueId, tab]);
	const openRow = (row: Extract<InboxRow, { kind: "issue" }>, button: HTMLButtonElement) => {
		hoverPrefetch.yieldToSelection(row.id);
		if (reading && reading.id !== row.id) clicked.current = { button, top: button.getBoundingClientRect().top };
		const { pending } = row;
		if (pending?.attentionKind === "needs_reply") markHintDone("pending");
		if (pending && onSelectPending && !isClosedIssueState(pending.status) &&
			(pending.openRequestCount > 0 || (pending.isUnread && pending.latestVisibleSeq > 0 && (!pending.manualUnread || pending.latestVisibleSeq > pending.lastReadSeq)))) {
			onSelectPending(pending, orderedIds);
		} else onSelectIssue(row.id, orderedIds);
	};
	const [cursor, setCursor] = useState<string>(), listRef = useRef<HTMLDivElement>(null), navigating = useRef(false);
	// Preserve scroll and focus across empty filters once the virtual list is in use.
	const [listMounted, setListMounted] = useState(false);
	if (rows.length && !listMounted) setListMounted(true);
	const activeIndex = rows.findIndex(r => r.id === selectedIssueId);
	const focusId = cursor && orderedIds.includes(cursor) ? cursor : rows[activeIndex]?.id ?? orderedIds[0];
	useEffect(() => setCursor(undefined), [tab, selectedIssueId]);
	useLayoutEffect(dismissRailTooltip, [selectedIssueId, activeNav, tab, collapsed, mobileRoot]);
	useLayoutEffect(() => {
		if (navigating.current) listRef.current?.querySelector<HTMLElement>('[data-inbox-item][tabindex="0"]')?.focus();
		navigating.current = false;
	}, [focusId]);
	const handleAction = (item: InboxRailRowItem, flag: boolean, advance = false) => {
		const { id } = item, issue = store.getIssueById(id), rail = store.getOwnerRailItemById(id);
		const seq = Math.max(rail?.latestVisibleSeq ?? 0, issue?.latestUnreadSeq ?? 0);
		const action = flag ? toggleIssueFlag(id, !item.flagged, { store, fetchImpl, issue })
			: advance || item.unread
				? markIssueRead(id, { clearManualUnread: true, ...(seq > 0 ? { lastReadSeq: seq } : {}) }, { store, fetchImpl })
				: markIssueUnread(id, { store, fetchImpl });
		void action.catch(err => showToast({ message: errorMessage(err, flag ? "更新标记状态失败" : "更新未读状态失败"), tone: "danger" }));
		const next = orderedIds[orderedIds.indexOf(id) + 1];
		if (advance && next) onSelectIssue(next, orderedIds);
	};
	const [railLoadMoreError, setRailLoadMoreError] = useState<{ section: string; message: string } | null>(null);
	const loadMoreRail = useCallback((section: "pending" | "recent") => {
		if (railLoadingMore) return;
		setRailLoadingMore(true);
		setRailLoadMoreError(null);
		void loadMoreOwnerRail(store, { fetchImpl, section }).catch((error) => {
			setRailLoadMoreError({ section, message: errorMessage(error, "加载工单失败，请稍后重试") });
		}).finally(() => setRailLoadingMore(false));
	}, [fetchImpl, railLoadingMore, store]);
	const onShortcut = useEffectEvent((e: KeyboardEvent) => {
		if (!isWorkbenchNav || e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || isImeComposing(e) || e.repeat ||
			isEditableTarget(e.target) || isEditableTarget(document.activeElement) || hasOpenNativeDialog() || listRef.current?.closest("[inert]") ||
			document.querySelector('[data-collaboration-drawer], [data-portal-popover]:not([role="tooltip"],[role="status"]), [data-issue-more-menu]')) return;
		const key = e.key.toLowerCase();
		const id = (e.target instanceof HTMLElement && e.target.dataset.inboxItem) || selectedIssueId;
		const row = rows.find(r => r.id === id);
		if (row?.kind !== "issue") return;
		e.preventDefault();
		handleAction(row.item, key === "f", key === "e" && row.id === selectedIssueId);
	});
	useEffect(() => listenWindow("keydown", e => { if (/^[ef]$/i.test(e.key)) onShortcut(e); }), []);
	const showPendingGuide = tab === "pending" && Boolean(first) && isWorkbenchNav && !isCollapsedDesktop && (!mobileRoot || !mainChatVisible);
	const rowHeight = mobileRoot ? MOBILE_ROW_HEIGHT : isCollapsedDesktop ? RAIL_ROW_HEIGHT : 62;
	const dotClass = cx("size-1.5 shrink-0 rounded-pill bg-accent", isCollapsedDesktop && "pointer-events-none absolute top-1 right-1");
	const macOverlay = isMacOsTauriDesktop() && !mobileRoot;
	const tabError = tab === "pending" ? railStatus.error : tab === "done" ? doneError : railStatus.error ?? doneError;
	const doneTotalCount = remoteDoneTotal !== null ? Math.max(remoteDoneTotal, orderedIds.length) : orderedIds.length;
	const activeCount = tab === "pending"
		? (ownerRail === null && railStatus.error ? "—" : pendingCount)
		: (tabError && orderedIds.length === 0 ? "—" : tab === "done" ? doneTotalCount : orderedIds.length);

	const filters = !isCollapsedDesktop && FILTER_TABS.map(({ id, label }) => {
		const active = tab === id;
		const count = active ? activeCount : id === "pending" && pendingCount > 0 ? pendingCount : null;
		return (
			<button key={id} type="button" data-inbox-tab={id} onClick={() => setTab(id)}
				role="tab" aria-selected={active} tabIndex={active ? 0 : -1}
				className={cx("flex h-8 min-w-0 items-center gap-1 rounded-sm px-1.5 whitespace-nowrap text-[13px] font-medium transition-colors @max-[272px]:px-1 max-md:h-10",
					active ? ACTIVE_ITEM_CLS : MUTED_HOVER_CLS)}>
				<span className="shrink-0">{label}</span>
				{count !== null && (
					<span data-inbox-count={active ? "" : undefined} className={cx("truncate text-[11px] text-faint num-tabular", !active && "@max-[272px]:hidden")}>
						{count}
					</span>
				)}
			</button>
		);
	});
	const renderRow = (row: InboxRow) => {
		if (row.kind === "divider") {
			if (isCollapsedDesktop) return <div className="rail-strip-divider"><span className="sr-only">{row.label}</span></div>;
			return (
				<div data-inbox-recent-divider="" style={{ height: RECENT_DIVIDER_HEIGHT }} className="flex items-center gap-2 px-4.5 text-[11.5px] font-medium text-muted select-none @max-[240px]:px-4">
					<span className="shrink-0">{row.label}</span>
					<span className="h-0 flex-1 border-t border-dashed border-rule" aria-hidden="true" />
				</div>
			);
		}
		if (row.kind === "load_more") {
			if (row.id === "row:owner-rail-load-more" || row.id === "row:pending-load-more") {
				const section = row.id === "row:pending-load-more" ? "pending" : "recent";
				const error = railLoadMoreError?.section === section ? railLoadMoreError.message : null;
				return (
					<div className="flex flex-col items-stretch gap-1 px-2 py-1.5">
						{error && (
							<p role="alert" data-inbox-load-more-error="owner-rail" className="px-1 text-[11.5px] text-danger-ink">
								{error}
							</p>
						)}
						<button
							type="button"
							data-inbox-owner-rail-load-more=""
							disabled={railLoadingMore}
							onClick={() => loadMoreRail(section)}
							className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-rule bg-sheet px-2.5 text-[12px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
						>
							{railLoadingMore && <RefreshCw className="size-3 animate-spin" aria-hidden="true" />}
							<span>{railLoadingMore ? "正在加载…" : error ? "重试加载更多" : section === "pending" ? `加载更多待处理（还剩 ${pendingCount - pendingRailItems.length} 条）` : "加载更多近期处理"}</span>
						</button>
					</div>
				);
			}
			const totalCount = doneTotalCount;
			const loadMoreLabel = doneLoadingMore
				? "正在加载…"
				: doneLoadMoreError
					? "重试加载更多"
					: totalCount !== null && totalCount > orderedIds.length
						? `加载更多（已显示 ${orderedIds.length} / ${totalCount}）`
						: "加载更多";
			return (
				<div className="flex flex-col items-stretch gap-1 px-2 py-1.5">
					{doneLoadMoreError && (
						<p role="alert" data-inbox-load-more-error="" className="px-1 text-[11.5px] text-danger-ink">
							{doneLoadMoreError}
						</p>
					)}
					<button
						type="button"
						data-inbox-load-more=""
						disabled={doneLoadingMore}
						onClick={loadMoreDone}
						className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-rule bg-sheet px-2.5 text-[12px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
					>
						{doneLoadingMore && <RefreshCw className="size-3 animate-spin" aria-hidden="true" />}
						<span>{loadMoreLabel}</span>
					</button>
				</div>
			);
		}
		const { item, zone } = row;
		const guide = showPendingGuide && zone === "pending" && item.id === first?.id;
		const { needsDecision, unread, flagged, recency } = item;
		const selected = isWorkbenchNav && item.id === selectedIssueId;
		const showUnread = unread && (!selected || mobileRoot);
		const unreadDot = showUnread && <span data-inbox-unread-dot={item.id} aria-label="未读" className={dotClass} />;
		const rawStatus = item.status.trim().toLowerCase(), isDeferred = isIssueDeferred(item);
		const closedTag = isClosedIssueState(item.status) ? (rawStatus === "cancelled" || rawStatus === "not_planned" ? "已取消" : "已完成") : null;
		const liveIssue = !closedTag ? store.getIssueById(item.id) : undefined;
		const isDoing =
			!closedTag &&
			(rawStatus === "doing" || rawStatus === "in_progress") &&
			!isDeferred &&
			(!liveIssue ||
				classify({
					...liveIssue,
					status: item.status as WireIssueSummary["status"],
					state: item.status as WireIssueSummary["state"],
					deferUntil: item.deferUntil,
				}).column === "doing");
		// A read todo remains a todo.  Reading an item moves it into the recent
		// section, but must not erase the status label from its card.
		const todo = rawStatus === "todo" && !isDeferred;
		const executing = isDoing && running.has(item.id);
		const statusTag = needsDecision ? "等你拍板" : unread ? (item.hasUnreadDeliverable ? "新交付待看" : "新回复待看") : closedTag ?? (isDeferred ? "已搁置" : isDoing ? (executing ? "推进中" : idleIssue.label) : todo ? "待办" : null);
		const hideForActions = !mobileRoot && "group-hover:opacity-0 group-focus-within:opacity-0";
		const readLabel = unread ? "标为已读 (E)" : "标为未读 (E)", flagLabel = flagged ? "取消标记 (F)" : "标记工单 (F)";
		const ReadIcon = unread ? MailOpen : Mail;
		const request = row.pending?.openRequests[0]?.summary;
		const prio = normalizePriority(item.priority);
		const showBookmark = isCollapsedDesktop && !needsDecision && flagged && !isDoing && !isDeferred && !closedTag && !unread;
		const glyph = closedTag === "已取消" ? "cancelled" : closedTag ? "done" : needsDecision ? "decision" : showUnread ? "unread"
			: isDeferred ? "parked" : executing ? "running" : isDoing ? "idle" : "todo";
		const iconTone = needsDecision || showBookmark ? "text-warn-ink" : glyph === "unread" ? "text-accent" : glyph === "done" ? "text-ok" : executing ? "text-live-ink" : "text-muted";
		const status = showBookmark ? <Bookmark className={iconTone} aria-hidden="true" />
			: <StatusRing glyph={glyph} className={cx("shrink-0", iconTone)} unreadId={item.id} />;
		const label = `${item.title} (${item.id})`;
		const tip = isCollapsedDesktop || request ? (
			<div>
				<div className="font-medium">{item.title}</div>
				{request && <div className="line-clamp-3">{stripMarkdown(request)}</div>}
				<div className="mt-0.5 font-mono text-[11px] opacity-75">
					P{prio} · {item.id}{statusTag ? ` · ${statusTag}` : ""}
				</div>
			</div>
		) : label;
		return (
			<div style={{ height: rowHeight }} className={isCollapsedDesktop ? "grid grid-cols-[minmax(0,1fr)] place-items-center" : "group relative flex min-w-0 items-center px-2"}>
				<RailTooltip content={tip} enabled={!mobileRoot} delay={isCollapsedDesktop ? 80 : 350}>
					{(bind) => (
						<button
							ref={guide ? decision : null}
							{...bind}
							type="button"
							role="option"
							tabIndex={item.id === focusId ? 0 : -1}
							aria-selected={selected}
							aria-setsize={orderedIds.length}
							aria-posinset={orderedIds.indexOf(item.id) + 1}
							data-inbox-item={item.id}
							data-inbox-zone={zone}
							title={isCollapsedDesktop || request ? undefined : label}
							aria-label={[label, `P${prio}`, statusTag].filter(Boolean).join(" · ")}
							data-inbox-strip-item={isCollapsedDesktop ? item.id : undefined}
							data-inbox-unread={String(unread)}
							onPointerEnter={(e) => {
								if (isCollapsedDesktop || request) bind.onPointerEnter(e);
								if (item.id !== selectedIssueId) {
									onIssueIntent?.();
									hoverPrefetch.schedule(item.id, { includeReplies: true, fetchImpl });
								}
							}}
							onPointerLeave={() => { bind.onPointerLeave(); hoverPrefetch.cancel(item.id); }}
							onPointerDown={() => hoverPrefetch.cancelExcept(item.id)}
							onClick={e => openRow(row, e.currentTarget)}
							onFocus={(e) => {
								onIssueIntent?.();
								setCursor(item.id);
								const title = e.currentTarget.querySelector<HTMLElement>("[data-inbox-title]");
								if (isCollapsedDesktop || (title && title.scrollWidth > title.clientWidth)) bind.onFocus(e);
							}}
							className={isCollapsedDesktop
								? cx("rail-action content-center transition-colors", selected ? ACTIVE_ITEM_CLS : MUTED_HOVER_CLS)
								: cx("flex h-14 gap-2.5 w-full min-w-0 items-center overflow-hidden rounded-md px-2.5 text-left transition-colors focus-visible:outline-1 focus-visible:-outline-offset-1 @max-[240px]:px-2 max-md:h-[56px]",
									selected ? ACTIVE_ITEM_CLS : INK_HOVER_CLS)}
						>
							{isCollapsedDesktop ? (
								<>
									{status}
									{!closedTag && <span data-priority={`P${prio}`} aria-hidden="true"
										className={cx("text-[11px] leading-3 font-semibold num-tabular", prio === 0 ? "text-urgent" : prio === 1 ? "text-high" : "text-muted")}>
										P{prio}
									</span>}
									{glyph !== "unread" && unreadDot}
								</>
							) : (
								<>
								{status}
								<span className="flex min-w-0 flex-1 flex-col gap-1">
									<span className="flex min-w-0 items-center gap-2">
										<span data-inbox-title={item.id} title={item.title} className={cx("min-w-0 flex-1 truncate text-[13px] leading-5 text-ink", (unread || selected) && "font-medium")}>{item.title}</span>
										{glyph !== "unread" && unreadDot}
									</span>
									<span className="flex items-center gap-1.5 whitespace-nowrap text-[11.5px] leading-4 text-faint @max-[240px]:gap-1">
										{prio < 2 && <span data-inbox-priority={item.id}><PriorityIcon priority={prio} compact /></span>}
										{(needsDecision || statusTag) && (
											<span data-inbox-status={item.id} title={statusTag === idleIssue.label ? idleIssue.title : undefined} className={cx("truncate", executing && !needsDecision && !unread ? "text-live-ink" : "text-muted")}>
												{needsDecision && item.openRequestCount > 1 ? `${statusTag} · ${item.openRequestCount}` : statusTag}
											</span>
										)}
										{flagged && <Bookmark className={cx("size-3 shrink-0 fill-current text-warn-ink", hideForActions)} aria-label="已标记" />}
										{recency > 0 && <span className={cx("ml-auto shrink-0 num-tabular", hideForActions)}>{formatRelativeTime(recency, now)}</span>}
									</span>
								</span>
								</>
							)}
						</button>
					)}
				</RailTooltip>
				{!isCollapsedDesktop && !mobileRoot &&
					<div className="pointer-events-none absolute right-3 bottom-1 flex rounded-md border border-rule bg-sheet opacity-0 transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
						<button type="button" aria-label={readLabel} tabIndex={item.id === focusId ? 0 : -1} onClick={() => handleAction(item, false)}
							className="grid size-6 place-items-center rounded-md text-muted hover:bg-hover hover:text-ink"><ReadIcon className="size-3.5" /></button>
						<button type="button" aria-label={flagLabel} tabIndex={item.id === focusId ? 0 : -1} onClick={() => handleAction(item, true)}
							className="grid size-6 place-items-center rounded-md text-muted hover:bg-hover hover:text-ink"><Bookmark className={cx("size-3.5", flagged && "fill-current text-warn-ink")} /></button>
					</div>}
			</div>
		);
	};

	const emptyTitle = tab === "flag" ? "暂无标记工单" : tab === "done" ? "暂无已完成工单" : "暂无待处理工单";
	const tabLoading = tab === "pending" ? railStatus.loading : !doneSettled || doneLoading || (tab === "flag" && (railStatus.loading || backfillLoading));
	const errorLabel = tab === "done" ? "已完成工单加载失败" : tab === "flag" ? "标记工单加载失败" : "工单列表加载失败";
	const retryTab = () => {
		if (tab !== "done") void refreshOwnerRail(store, { fetchImpl, bypassEtag: true });
		if (tab !== "pending") retryDone();
		if (tab === "flag") retryBackfill();
	};
	const pausedLabel = mainAuthRequired ? "需要登录，已暂停" : "会话已暂停";
	const unreadLabel = (mainReadManaged || !mainChatViewed) && mainUnreadCount > 0 ? `${mainUnreadCount} 条未读` : "";
	const mainDot = unreadLabel && <span data-inbox-main-unread={mainUnreadCount} className={dotClass} aria-label={unreadLabel} />;
	const mainLabel = ["主对话", unreadLabel, mainRunning ? "运行中" : mainPaused ? pausedLabel : ""].filter(Boolean).join(" · ");
	const footerNav = [
		{ id: "artifacts", label: "交付物", active: activeNav === "artifacts", onClick: onOpenArtifacts, attr: "data-rail-artifacts", icon: "book" as const },
		{ id: "kanban", label: "看板", active: activeNav === "board", onClick: openBoard, attr: "data-rail-kanban", icon: "board" as const },
		{ id: "settings", label: "设置", active: activeNav === "settings", onClick: onOpenSettings, attr: "data-rail-settings", icon: null },
	];

	const emptyNode = tabLoading && !tabError ? <div role="status" aria-busy="true" className="h-1 w-6 animate-pulse rounded-pill bg-skeleton" /> : tabError ? (
		<div role="alert" data-inbox-error={tab} className="flex flex-col items-center gap-2 px-4 py-10 text-center">
			<AlertCircle className="size-4 text-danger" aria-hidden="true" />
			<p className="text-[13px] font-medium text-danger-ink">{errorLabel}</p>
			<p className="text-caption text-muted">{tabError}</p>
			<button type="button" data-inbox-retry="" disabled={tabLoading} onClick={retryTab}
				className="mt-1 inline-flex h-7 items-center gap-1 rounded-sm border border-rule bg-sheet px-2.5 text-[12px] font-medium text-ink transition-colors hover:bg-hover disabled:opacity-50">
				<RefreshCw className="size-3" aria-hidden="true" />
				<span>重试</span>
			</button>
		</div>
	) : (
		<div className="flex flex-col items-center gap-1.5 px-4 py-10 text-center">
			<Inbox className="size-4 text-faint" aria-hidden="true" />
			<p className="text-[13px] text-muted">{emptyTitle}</p>
			{tab === "pending" && (
				<>
					<p className="text-pretty text-caption text-muted">需你拍板或查阅进展的工单会汇总于此。</p>
					{doing > 0 && onOpenKanban && (
						<button type="button" className="text-caption text-accent" onClick={openBoard}>
							有 {doing} 张工单正在后台推进 → 去看板
						</button>
					)}
				</>
			)}
		</div>
	);
	const colStr = String(isCollapsedDesktop), mainSelStr = String(mainChatSelected);
	return (
		<div data-inbox-rail="" data-inbox-collapsed={colStr} data-macos-traffic-inset={macOverlay ? "true" : undefined}
			className={cx("@container", mobileRoot ? "flex h-full min-h-0 w-full min-w-0 flex-col bg-bg" : "inbox-rail overscroll-contain",
				macOverlay && isCollapsedDesktop && "pt-[38px]")}>
			{!(mobileRoot && hideMobileHeader) && (
				<div data-inbox-header="" data-macos-traffic-inset={macOverlay ? "true" : undefined} data-tauri-drag-region={macOverlay ? "" : undefined}
					className={mobileRoot
						? "mobile-header relative flex min-w-0 shrink-0 items-center justify-between px-4"
						: macOverlay && !isCollapsedDesktop
							? "sb-head flex h-full min-w-0 shrink-0 items-center justify-between pl-[92px] pr-3"
							: "sb-head flex h-full min-w-0 shrink-0 items-center justify-between px-3"}>
					<span data-tauri-drag-region={macOverlay ? "" : undefined} className="rail-brand inline-flex [&>*]:pointer-events-none min-w-0 items-center gap-2 select-none">
						<LeafMark data-leaf-logo="" aria-hidden="true" className="h-[18px] text-accent" />
						<span className="text-[15px] font-semibold tracking-[-0.02em] text-ink">Leaf</span>
					</span>
					{mobileRoot ? (
						onOpenSearch ? (
							<button type="button" data-rail-search="" aria-label="搜索" onClick={onOpenSearch} className={`inline-flex size-11 items-center justify-center rounded-md ${MUTED_HOVER_CLS}`}>
								<NavigationIcon name="search" size={18} />
							</button>
						) : null
					) : onToggleCollapse ? (
						<RailTooltip content="展开侧栏" enabled={isCollapsedDesktop}>
							{(bind) => (
								<button {...bind} type="button" data-inbox-collapse-toggle="" data-inbox-expand={isCollapsedDesktop ? "" : undefined} aria-label={`${isCollapsedDesktop ? "展开" : "收起"}侧栏`} onClick={onToggleCollapse} className={`rail-action transition-colors ${MUTED_HOVER_CLS}`}>
									{isCollapsedDesktop ? <PanelLeftOpen aria-hidden="true" /> : <PanelLeftClose aria-hidden="true" />}
								</button>
							)}
						</RailTooltip>
					) : null}
				</div>
			)}

			{!mobileRoot && !isCollapsedDesktop && (onOpenSearch ? (
				<div className="flex h-[40px] min-w-0 shrink-0 items-center px-2">
					<button type="button" data-rail-search="" aria-label="搜索" onClick={onOpenSearch}
						className="flex h-8 w-full min-w-0 items-center justify-between gap-2 rounded-md px-2.5 text-[13px] text-muted transition-colors hover:bg-hover hover:text-ink">
						<span className="inline-flex min-w-0 items-center gap-1.5"><NavigationIcon name="search" className="shrink-0" /><span className="truncate">搜索</span></span>
						<kbd className="shrink-0 px-1 font-mono text-[11px] leading-[17px] text-faint">{modKeyLabel()}K</kbd>
					</button>
				</div>
			) : <div aria-hidden="true" className="h-0 overflow-hidden" />)}

			<div className={mobileRoot ? `min-w-0 shrink-0 px-3 pb-2 ${hideMobileHeader ? "pt-2.5" : ""}` : "main-slot flex h-full min-w-0 shrink-0 items-center px-2"}>
				{isCollapsedDesktop ? (
					<CollapsedRailBtn tip={mainLabel} label={mainLabel} active={mainChatSelected} onClick={() => onSelectMainChat?.()} attrs={{ "data-inbox-main-chat": "", "data-active": mainSelStr }}>
						<NavigationIcon name="chat" size={18} className={mainChatSelected ? "text-accent" : ""} />
						{mainDot}
					</CollapsedRailBtn>
				) : (
					<button type="button" data-inbox-main-chat="" data-active={mainSelStr} aria-current={mainChatSelected ? "page" : undefined} onClick={() => onSelectMainChat?.()}
						className={cx("flex h-10 w-full min-w-0 items-center gap-2 rounded-md px-2.5 text-left transition-colors focus-visible:outline-1 focus-visible:-outline-offset-1 max-md:h-11", mainChatSelected ? ACTIVE_ITEM_CLS : INK_HOVER_CLS)}>
						<NavigationIcon name="chat" className={cx("shrink-0", mainChatSelected ? "text-accent" : "text-muted")} />
						<span className="shrink-0 text-[13px] font-medium text-ink">主对话</span>
						{mainDot}
						{(mainRunning || mainPaused) && (
							<span data-inbox-main-running={mainRunning ? "" : undefined} data-inbox-main-paused={mainPaused ? (mainAuthRequired ? "auth_required" : "held") : undefined}
								className={cx("truncate text-[11.5px]", mainPaused ? "text-warn-ink" : "text-live-ink")}>{mainRunning ? "正在处理…" : pausedLabel}</span>
						)}
						{latestMainAt > 0 && (
							<span className={cx("ml-auto shrink-0 text-[11.5px] text-faint num-tabular", (mainRunning || mainPaused) && "@max-[272px]:hidden")}>
								{formatRelativeTime(latestMainAt, now)}
							</span>
						)}
					</button>
				)}
			</div>

			{!isCollapsedDesktop && (
				<div className={mobileRoot ? "min-w-0 shrink-0 px-3 pb-2" : "sec relative flex h-full min-w-0 shrink-0 flex-col justify-center px-2"}>
					<div data-inbox-filter-row="" data-touch-compact="" className="flex items-center gap-1">
						<div role="tablist" aria-label="工单筛选" className="flex min-w-0 items-center gap-0.5"
							onKeyDown={(e) => rovingTabKey(e, FILTER_TABS.findIndex((t) => t.id === tab), FILTER_TABS.length, (i) => setTab(FILTER_TABS[i]!.id))}>
							{filters}
						</div>
						{onCreateIssue && (
							<button type="button" data-inbox-create="" onClick={onCreateIssue} aria-label="新建工单" title="新建工单"
								className={cx("ml-auto flex h-8 shrink-0 items-center justify-center gap-0.5 rounded-sm px-1 text-[12px] font-medium transition-colors @max-[272px]:w-8 max-md:h-10", INK_HOVER_CLS)}>
								<Plus className="size-3.5" aria-hidden="true" />
								<span className="@max-[272px]:hidden">新建<span className="@max-[310px]:hidden">工单</span></span>
							</button>
						)}
					</div>
				</div>
			)}

			<div ref={listRef} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" onKeyDown={(e) => {
				const id = (e.target as HTMLElement).dataset.inboxItem;
				if (!id) return;
				const next = orderedIds[nextFocusIndex(e.nativeEvent, orderedIds.indexOf(id), orderedIds.length)];
				if (next && next !== id) { navigating.current = true; setCursor(next); }
			}}>
				{tabError && rows.length > 0 && !isCollapsedDesktop && (
					<div role="alert" data-inbox-error={tab} className="mx-2 mb-1.5 flex items-center justify-between gap-2 rounded-md border border-danger-edge bg-danger-surface px-2.5 py-1.5 text-[11.5px] text-danger-ink">
						<span className="min-w-0 truncate" title={tabError}>{errorLabel}：{tabError}</span>
						<button type="button" data-inbox-retry="" disabled={tabLoading} onClick={retryTab}
							className="shrink-0 rounded-sm border border-danger-edge bg-sheet px-2 py-0.5 font-medium text-ink transition-colors hover:bg-hover disabled:opacity-50">
							重试
						</button>
					</div>
				)}
				{showPendingGuide && (
					<ContextualHint key={first?.id} kind="pending" anchorRef={decision} className="mx-2 mb-1.5 border border-accent-edge">
						<span className="block font-medium text-ink">有工单等你拍板</span>
						<span className="block text-pretty text-muted">点开标记「等你拍板」的工单查看进展，回复决定后助手会继续推进。</span>
					</ContextualHint>
				)}
				{!listMounted && !rows.length ? (
					<div role="listbox" aria-label={isCollapsedDesktop ? "工单列表项" : "工单列表"} className="flex min-h-0 flex-1 flex-col overflow-y-auto scroll-stable pb-2">
						<div className="flex min-h-full items-center justify-center">{!isCollapsedDesktop && emptyNode}</div>
					</div>
				) : (
					<Suspense fallback={<div aria-busy="true" className="flex min-h-0 flex-1 items-center justify-center"><span role="status" className="h-1 w-6 animate-pulse rounded-pill bg-skeleton" /></div>}>
						<VirtualList items={rows} pinnedIndex={rows.findIndex((r) => r.id === focusId)} getKey={(row) => row.id} estimateSize={rowHeight} overscan={6} scrollKey={`inbox:${tab}`} persistScroll role="listbox"
							ariaLabel={isCollapsedDesktop ? "工单列表项" : "工单列表"} activeIndex={activeIndex}
							className={cx("w-full min-w-0", isCollapsedDesktop && "rail-strip")}
							scrollClassName={cx("overscroll-contain", isCollapsedDesktop ? "no-scrollbar" : "pb-2")}
							empty={isCollapsedDesktop ? undefined : emptyNode} renderItem={renderRow} />
					</Suspense>
				)}
			</div>

			{!mobileRoot && (
				<div data-inbox-footer="" className={isCollapsedDesktop ? "sb-foot relative min-w-0 shrink-0" : "sb-foot relative grid h-[56px] min-w-0 shrink-0 grid-cols-3 items-center gap-1 px-2"}>
					{mainChatViewed && onOpenKanban && <BoardHint key={colStr} store={store} anchorRef={board} />}
					{footerNav.map(({ id, label, active, onClick, attr, icon }) =>
						isCollapsedDesktop ? (
							<CollapsedRailBtn btnRef={id === "kanban" ? (el) => { board.current = el; } : undefined} key={id} tip={label} label={label} active={active} onClick={onClick} attrs={{ [attr]: "", "aria-current": active ? "page" : undefined }}>
								{icon ? <NavigationIcon name={icon} size={18} /> : <Settings aria-hidden="true" />}
							</CollapsedRailBtn>
						) : (
							<button ref={id === "kanban" ? board : null} key={id} type="button" {...{ [attr]: "" }} aria-current={active ? "page" : undefined} onClick={onClick}
								className={cx("inline-flex h-9 w-full min-w-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-1.5 text-[13px] font-medium transition-colors", active ? ACTIVE_ITEM_CLS : MUTED_HOVER_CLS)}>
								{icon ? <NavigationIcon name={icon} /> : <Settings className="size-4 shrink-0" aria-hidden="true" />}<span>{label}</span>
							</button>
						),
					)}
				</div>
			)}
		</div>
	);
}

function CollapsedRailBtn({ tip, label, active, onClick, attrs, btnRef, children }: {
	tip: ReactNode; label: string; active?: boolean; onClick?: () => void; attrs?: Record<string, string | undefined>;
	btnRef?: (el: HTMLButtonElement | null) => void; children: ReactNode;
}) {
	return (
		<RailTooltip content={tip}>
			{(bind) => (
				<button {...bind} ref={btnRef} type="button" aria-label={label} onClick={onClick} className={cx("rail-action transition-colors", active ? ACTIVE_ITEM_CLS : MUTED_HOVER_CLS)} {...attrs}>
					{children}
				</button>
			)}
		</RailTooltip>
	);
}
