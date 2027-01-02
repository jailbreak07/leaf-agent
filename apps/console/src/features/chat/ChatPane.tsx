import { IssueSessionPill, withSessionEvents } from "./IssueSessionPill.tsx";
import { saveView, type PendingVisit } from "@/core/state/reading-memory.ts";
import { ApiError, type WireIssueSummary, type WireMessage } from "@/core/protocol/types.ts";
import { ROOT_ACTOR_LABEL, displayActorName, isRootActor, resolveActorPauseState } from "@/core/state/actor-label.ts";
import type { DraftQuote } from "@/core/state/draft-quote.ts";
import { onWorkspaceDraftsReset, readDraftAttachments, reconcilePendingDraftEcho, restoreDraftAttachments } from "@/core/state/draft-attachments.ts";
import { clearDraftIfUnchanged, draftKeyForIssue, draftKeyForThread, readDraftState, writeDraftState } from "@/core/state/drafts.ts";
import { registerComposerDraftKey, subscribeDraftInjection } from "@/core/state/draft-injection.ts";
import { countIssuePendingReplies, hasIssueRedDot, isClosedIssue, isClosedIssueState, matchesMessageId, resolveInboxMessageSeq,
	resolveMessageSeq, resolveRunningIssueWorkers, type ReplyAnchor } from "@/core/state/issue-classify.ts";
import { cx, errorMessage, isAbortError, isEditableTarget, isImeComposing, listenWindow, raceWithAbort } from "@/core/state/utils.ts";
import { apiFetch, downloadDiagnostics } from "@/data/api.ts";
import { coldCache as defaultColdCache, type ColdCache } from "@/data/cold-cache.ts";
import { markIssueRead, unreadArtifactVersions } from "@/data/issue-approval.ts";
import { reconcileOwnerRailAfterReply, snapshotRequestSeqs, useOwnerRailItem } from "@/data/owner-rail.ts";
import { isMainChatMessageUnread, summarizeMainChatUnread } from "@/data/issue-feeds.ts";
import { matchesReplyAnchor, mergeIssueMessages, useIssueReplies } from "@/data/issue-replies.ts";
import { findLatestMessageTimestamps, isActorRunningInThreadScope, isStaleLiveTurn, matchesTurnDestination, normalizeTraceIssueId, scanLiveTurn } from "@/core/state/live-turn.ts";
import { confirmedChatSeq, liveLane as defaultLiveLane, useActorLiveEvents, type LiveLaneStore } from "@/data/live-lane.ts";
import type { HistoryWindow } from "./history-window.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore as defaultSyncStore, useActors, useActorsMap, useIssueById, useMessageHistoryState, useSyncSlice,
	useThreadMessages, useUnreadCutoverAt, type SyncStore } from "@/data/sync-store.ts";
import { useConnectionNotice } from "@/data/connection-notice.ts";
import { buildSayBody } from "@/data/upload-attachment.ts";

import FeishuWelcomeEntry from "@/ui/integrations/FeishuWelcomeEntry.tsx";
import { useActiveRuntimeSummary } from "@/data/active-runtime.ts";
import { ContextualHint, markHintDone } from "@/ui/ContextualHint.tsx";
import { Button } from "@/ui/primitives/Button.tsx";
import { showToast } from "@/ui/feedback/Toast.tsx";
import { useQuoteJump, useUndoActionQueue } from "@/ui/feedback/draft-undo-hooks.ts";
import { useLatest } from "@/ui/use-latest.ts";
import { registerMainChatReadOwner, useMainChatSeen, usePageVisible } from "@/ui/view-memory.ts";
import { ArrowUpRight, FileChartColumn, GitBranch, ListChecks, KeyRound, RefreshCw, Square, WifiOff, Wrench } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
	type ReactNode, type Ref } from "react";
import { ChatPaneComposer, useAwaitingReply, type ComposerCtrl } from "./ChatComposer.tsx";
import { ChatHeaderBar, type DockChatTab } from "./ChatHeaderBar.tsx";
import {
	createMutationId, createRetryQueues, createSendQueues, createOptimisticUserMessage, formatChatErrorMessage, formatIssueTag, isCancelledSendError, isTransientConnectionError,
	restoreDraftSnapshot, type ChatSendPayload, type DraftSendSnapshot, type InflightSend, type QueuedSendEntry, type SlowSend } from "./chat-helpers.ts";
import {
	SLOW_SEND_MS, buildClosedReadPayload, collectSeenTerminalIds, computeClosedReadBounds, computeLatestMessageState, computeStreamingReplyText,
	formatSlowSendPreview, isQueuedMessageSettled, isInactiveActor, parseSayResponse, resolveAwaitActorId, resolveChatTargetActor, sanitizeChatExtra, threadMessages, useQuoteNavigation,
	type ChatRetryExtra } from "./chat-pane-helpers.ts";
import { appendRevision, recallDeliveredMessage } from "./message-revision.ts";
import { ChatTimeline } from "./ChatTimeline.tsx";
import { usePendingComposerQueue } from "./use-pending-queue.ts";
import { useMainChatReadTracking } from "./use-main-chat-read.ts";
import { MainChatDispatchCapsule } from "./DispatchCapsule.tsx";
export type { ChatSendPayload };
interface ChatPaneProps {
	mainSearch?: { id: string; seq: number; close: () => void }; issueSearch?: ReplyAnchor & { nonce: number; close: () => void };
		onRevealSearch?: () => void; onRevealIssue?: () => void; onMainHistoryChange?: (open: boolean) => void; mainHistoryResetSeq?: number;
	pendingVisit?: PendingVisit; selectedIssue?: WireIssueSummary | null; issueId?: string | null; issueTitle?: string;
	messages?: readonly WireMessage[]; store?: SyncStore; liveLane?: LiveLaneStore; cache?: ColdCache; fetchImpl?: typeof fetch;
	liveActorId?: string; undoWindowMs?: number; className?: string;
	onSendMessage?: (payload: ChatSendPayload) => Promise<void>; onRefClick?: (refTarget: string) => void; activeArtifactTarget?: string | null;
	onBack?: () => void; title?: string; minimalHeader?: boolean; centered?: boolean;
	quoteRef?: Ref<(quote: DraftQuote) => void>;
	headerLeading?: ReactNode; headerTrailing?: ReactNode; headerExtra?: ReactNode; inlineOffline?: boolean; dockedTabs?: boolean;
	stageChat?: { nav: "board" | "artifacts"; resumeMain: boolean; setResumeMain: (main: boolean) => void; mainHeaderTrailing: ReactNode };
	mobileMode?: boolean; onMobileSegmentChange?: (segment: "detail" | "chat") => void; onMobileBack?: () => void;
	onCollapseDock?: () => void; onExpand?: () => void; expanded?: boolean; onOpenSettings?: () => void; onOpenSetup?: (sendAfterSetup?: () => void) => void; onOpenDiscovery?: () => void;
}
const retriesFor = createRetryQueues<ChatRetryExtra>("chat", sanitizeChatExtra);
const ManagedRuntimeWelcome = lazy(() => import("./ManagedRuntimeWelcome.tsx"));
const LazyDialog = lazy(() => import("@/ui/primitives/Dialog.tsx").then(({ Dialog }) => ({ default: Dialog })));
const RevisionDialogFallback = ({ onClose, onAppend, onOverwrite }: { onClose: () => void; onAppend: () => void; onOverwrite: () => void }) => <dialog open><button onClick={onClose}>取消</button><button onClick={onAppend}>追加到末尾</button><button onClick={onOverwrite}>覆盖当前草稿</button></dialog>;

const sendQueuesFor = createSendQueues<ChatRetryExtra>();
const quotaErrorPattern = /\[partner-quota\]|达到每日.*上限|达到滚动小时.*上限|共享额度已用满/u;
type WelcomeChannel = { id: string; configured?: boolean; capabilities?: { deviceSetup?: boolean } };
type WelcomeChannelsResponse = { channels?: WelcomeChannel[] };
function shouldShowChannelWelcome(channels: readonly WelcomeChannel[] | undefined): boolean {
	let canScan = false, configured = false;
	for (const channel of channels ?? []) {
		const id = channel.id.toLowerCase();
		if (id !== "feishu" && id !== "dingtalk") continue;
		canScan ||= channel.capabilities?.deviceSetup === true;
		configured ||= channel.configured === true;
	}
	return canScan && !configured;
}
const starters = [
	[ListChecks, "盘点本机在做的项目", "帮我扫一眼这台电脑上最近用 Claude Code 或 Codex 跑过的项目，理一份未收尾事项清单。"],
	[FileChartColumn, "拆解技术选型真实取舍", "对比本地优先桌面应用在 SQLite、DuckDB 与 PGlite 之间的真实读写边界与迁移成本，直接给出推荐默认方案。"],
	[GitBranch, "多路并行深挖技术问题", "分派两路独立视角帮我拆解长周期 Agent 上下文压缩最容易丢信息的三个环节，并附上可验证的小实验设计。"],
] as const;
export function ChatPane({
	mainSearch, issueSearch, onRevealSearch, onRevealIssue, onMainHistoryChange, mainHistoryResetSeq = 0, pendingVisit, selectedIssue = null, issueId: issueIdProp, issueTitle: issueTitleProp,
	messages: messagesProp, store = defaultSyncStore, liveLane = defaultLiveLane, cache = defaultColdCache, fetchImpl, liveActorId, undoWindowMs, className = "",
	onSendMessage, onRefClick, activeArtifactTarget = null, onBack, title = "主对话", minimalHeader = false, centered = false,
	headerLeading, headerTrailing, headerExtra, inlineOffline = false, dockedTabs = false, quoteRef, stageChat,
	mobileMode = false, onMobileSegmentChange, onMobileBack, onCollapseDock, onExpand, expanded = false, onOpenSettings, onOpenSetup: requestSetup, onOpenDiscovery,
}: ChatPaneProps) {
	const contextIssueId = issueIdProp !== undefined ? issueIdProp : (selectedIssue?.id ?? null), [dockTab, setDockTab] = useState<DockChatTab>(stageChat?.resumeMain ? "main" : "issue");
	const [ferry, setFerry] = useState<{ from: string; to: string; issue: string }>();
	const visit = pendingVisit?.seq, search = issueSearch?.nonce;
	const [dockContext, setDockContext] = useState({ contextIssueId, visit, search, activeArtifactTarget });
	const navigated = dockContext.contextIssueId !== contextIssueId || dockContext.visit !== visit || dockContext.search !== search;
	if (navigated || dockContext.activeArtifactTarget !== activeArtifactTarget) {
		setDockContext({ contextIssueId, visit, search, activeArtifactTarget });
		if (navigated || activeArtifactTarget) { setDockTab("issue"); setFerry(undefined); }
	}
	const effectiveDockTab: DockChatTab = dockedTabs && contextIssueId && !mobileMode ? dockTab : contextIssueId ? "issue"
		: "main", activeIssueId = effectiveDockTab === "issue" ? contextIssueId : null;
	const storeIssue = useIssueById(activeIssueId ?? "", store), resolvedIssue = activeIssueId ? (storeIssue ?? (selectedIssue?.id === activeIssueId ? selectedIssue : null)) : null;
	const contextStoreIssue = useIssueById(contextIssueId ?? "", store), contextIssueTitle = contextIssueId
		? (issueTitleProp ?? contextStoreIssue?.title ?? selectedIssue?.title ?? "") : "";
	const issueTag = activeIssueId ? formatIssueTag(activeIssueId) : null, contextIssueTag = contextIssueId ? formatIssueTag(contextIssueId) : null;
	const allActors = useActors(store), actorsMap = useActorsMap(store), rootActor = useMemo(() => allActors.find(isRootActor) ?? null, [allActors]);
	const issueHistory = useIssueReplies(activeIssueId, { enabled: Boolean(activeIssueId) && messagesProp === undefined, store, cache, fetchImpl });
	const current = (resolvedIssue?.leadEpoch ?? 0) > (issueHistory.issue?.leadEpoch ?? 0) ? resolvedIssue : issueHistory.issue ?? resolvedIssue;
	const leadId = current?.leadActorId;
	const lead = current?.issueSessions?.find(s => s.role === "lead" && s.id === leadId);
	const leadModel = lead?.model ?? (leadId ? actorsMap.get(leadId)?.model : null);
	const sessionKey = leadId ? `${activeIssueId}:${leadId}:${current?.leadEpoch}` : null;
	const [rootTarget, setRootTarget] = useState<string | null>(null);
	const toRoot = !!sessionKey && rootTarget === sessionKey;
	const { effectiveLiveActorId, targetActor, isNonRootActorTarget } = resolveChatTargetActor({ activeIssueId,
		liveActorId: toRoot ? rootActor?.id ?? "root" : leadId ?? liveActorId, resolvedIssue, rootActor, actorsMap });
	const activeRuntime = useActiveRuntimeSummary({ fetchImpl: !activeIssueId ? fetchImpl : undefined, actorModel: isNonRootActorTarget ? (targetActor?.model ?? null)
		: (targetActor?.model ?? rootActor?.model ?? null), useProjectRuntime: isNonRootActorTarget });
	const managedRuntime = activeRuntime?.managedRuntime === true;
	const startSetup = managedRuntime ? undefined : isNonRootActorTarget && activeRuntime?.configured ? undefined : requestSetup, onOpenSetup = startSetup && (() => startSetup());
	const [feishuWelcomeVisible, setFeishuWelcomeVisible] = useState(false);
	useEffect(() => {
		if (managedRuntime || activeIssueId || !activeRuntime?.configured || !onOpenSettings) {
			setFeishuWelcomeVisible(false);
			return;
		}
		let alive = true;
		void apiFetch<WelcomeChannelsResponse>("/api/settings/channels", { fetchImpl }).then((result) => {
			if (!alive) return;
			setFeishuWelcomeVisible(shouldShowChannelWelcome(result.channels));
		}).catch(() => { if (alive) setFeishuWelcomeVisible(false); });
		return () => { alive = false; };
	}, [activeIssueId, activeRuntime?.configured, fetchImpl, managedRuntime, onOpenSettings]);
	const threadId = activeIssueId ? `issue:${activeIssueId}` : "main", draftKey = activeIssueId ? draftKeyForIssue(activeIssueId) : draftKeyForThread("main");
	const changeDockTab = (tab: DockChatTab) => {
		if (!contextIssueId || tab === effectiveDockTab) return;
		const target = tab === "main" ? draftKeyForThread("main") : draftKeyForIssue(contextIssueId);
		const source = readDraftState(draftKey), destination = readDraftState(target), sourceAttachments = readDraftAttachments(draftKey);
		setFerry((source.text.trim() || sourceAttachments.length > 0) && !source.pending?.length ? { from: draftKey, to: target, issue: contextIssueId } : undefined);
		if (source.quote && !source.text.trim() && !destination.quote) {
			writeDraftState(target, { ...destination, quote: { ...source.quote, sourceScopeKey: source.quote.sourceScopeKey ?? draftKey, scopeKey: target } });
			writeDraftState(draftKey, { ...source, quote: null });
		}
		setDockTab(tab);
	};
	const contextRailItem = useOwnerRailItem(contextIssueId, store), activeRailItem = useOwnerRailItem(activeIssueId, store);
	const activeClosed = isClosedIssue(resolvedIssue) || Boolean(activeRailItem && isClosedIssueState(activeRailItem.status));
	const activeTrackUnread = Boolean(activeIssueId && (!activeClosed || (activeRailItem ? activeRailItem.isUnread : hasIssueRedDot(resolvedIssue))));
	const storeThreadMessages = useThreadMessages(threadId, store), mainStoreMessages = useThreadMessages("main", store);
	const unreadCutoverAt = useUnreadCutoverAt(store), historyState = useMessageHistoryState(store);
	const [quoteAnchor, setQuoteAnchor] = useState<typeof mainSearch>(), [seenHistoryReset, setSeenHistoryReset] = useState(mainHistoryResetSeq);
	if (seenHistoryReset !== mainHistoryResetSeq) { setSeenHistoryReset(mainHistoryResetSeq); if (quoteAnchor) setQuoteAnchor(undefined); }
	const historyAnchor = activeIssueId ? undefined : (mainSearch ?? quoteAnchor), isMainHistory = Boolean(historyAnchor);
	useEffect(() => { if (mainSearch || activeIssueId) setQuoteAnchor(undefined); }, [mainSearch, activeIssueId]);
	useLayoutEffect(() => { if (!onMainHistoryChange) return; onMainHistoryChange(isMainHistory); return () => onMainHistoryChange(false); }, [isMainHistory, onMainHistoryChange]);
	const canPaginateMainHistory = !messagesProp && !activeIssueId && !historyAnchor, canPaginateIssueHistory = !messagesProp && Boolean(activeIssueId);
	const visibleMessages = useMemo(() => {
		const scoped = messagesProp ? threadMessages(messagesProp, activeIssueId) : storeThreadMessages;
		const messages = activeIssueId && messagesProp === undefined ? mergeIssueMessages(issueHistory.replies, scoped) : scoped;
		return withSessionEvents(messages, current);
	}, [messagesProp, storeThreadMessages, activeIssueId, issueHistory.replies, current]);
	const visibleRequestSeqs = messagesProp !== undefined || visibleMessages.length > 0 ? new Set(visibleMessages.map(resolveInboxMessageSeq)) : undefined;
	const visibleProposal = !!activeRailItem?.openRequests.some(r => (!visibleRequestSeqs || visibleRequestSeqs.has(r.inboxSeq)) && /推荐/u.test(r.summary));
	const hasWorkspaceIssues = useSyncSlice(s => s.issues.size > 0 || !!s.getOwnerRail()?.recent.length || !!s.getOwnerRail()?.pending.length, Object.is, store);
	const showDiscovery = !managedRuntime && !activeIssueId && onOpenDiscovery && !hasWorkspaceIssues &&
		visibleMessages.filter(m => m.role === "user" || m.role === "assistant").length <= 1;
	const hasIssueRepliesError = messagesProp === undefined && Boolean(issueHistory.error);
	const closedRepliesLoadedOk = messagesProp !== undefined || issueHistory.loadedOk;
	const renderedClosedBounds = useMemo(
		() => computeClosedReadBounds({
			issueUpdatedAt: resolvedIssue?.updatedAt, artifactTabs: resolvedIssue?.artifactTabs,
			historyIssueUpdatedAt: issueHistory.issueUpdatedAt, historyMaxArtifactUpdatedAt: issueHistory.maxArtifactUpdatedAt,
			visibleMessages, closedRepliesLoadedOk, railLastActivityAt: activeRailItem?.lastActivityAt,
		}),
		[resolvedIssue?.updatedAt, resolvedIssue?.artifactTabs, issueHistory.issueUpdatedAt, issueHistory.maxArtifactUpdatedAt,
			visibleMessages, closedRepliesLoadedOk, activeRailItem?.lastActivityAt],
	);
	const renderedClosedBoundsRef = useLatest(renderedClosedBounds);
	const handleAdvanceReadSeq = useCallback((seq: number) => {
		if (!activeIssueId) return;
		if (activeClosed) {
			const { maxSeq, maxAt } = renderedClosedBoundsRef.current;
			void markIssueRead(activeIssueId, buildClosedReadPayload(maxSeq > 0 ? Math.min(seq, maxSeq) : seq, maxAt), { store, fetchImpl }).catch(() => undefined);
			return;
		}
		void markIssueRead(activeIssueId, { lastReadSeq: seq }, { store, fetchImpl }).catch(() => undefined);
	}, [activeIssueId, activeClosed, store, fetchImpl]);
	const handleMarkClosedRead = useCallback(() => {
		if (!activeIssueId || !activeClosed) return;
		const { maxSeq, maxAt } = renderedClosedBoundsRef.current;
		const boundedSeq = Math.max(maxSeq, resolvedIssue?.lastReadSeq ?? activeRailItem?.lastReadSeq ?? 0);
		void markIssueRead(activeIssueId, buildClosedReadPayload(boundedSeq, maxAt), { store, fetchImpl }).catch(() => undefined);
	}, [activeIssueId, activeClosed, resolvedIssue?.lastReadSeq, activeRailItem?.lastReadSeq, store, fetchImpl]);
	const showQuickFill = Boolean(resolvedIssue && visibleProposal);
	useEffect(() => {
		if (!readDraftState(draftKey).pending?.length) return;
		for (const m of visibleMessages) if (m.role === "user" && !m.pending && m.clientMutationId) reconcilePendingDraftEcho(draftKey, m.clientMutationId);
	}, [draftKey, visibleMessages]);
	const mainSeen = useMainChatSeen(useSyncSlice(s => s.dbEpoch, Object.is, store)), pageVisible = usePageVisible();
	const mainSummary = useMemo(() => summarizeMainChatUnread(messagesProp ? threadMessages(messagesProp, null) : mainStoreMessages,
		unreadCutoverAt, mainSeen), [messagesProp, mainStoreMessages, unreadCutoverAt, mainSeen]);
	const [mainScrollEl, setMainScrollEl] = useState<HTMLDivElement | null>(null), ownsMainRead = !activeIssueId;
	useLayoutEffect(() => (ownsMainRead ? registerMainChatReadOwner() : undefined), [ownsMainRead]);
	const unreadMainById = useMemo(() => {
		const map = new Map<string, WireMessage>();
		if (ownsMainRead && !historyAnchor) for (const m of visibleMessages) if (isMainChatMessageUnread(m, unreadCutoverAt, mainSeen)) map.set(m.id, m);
		return map;
	}, [ownsMainRead, historyAnchor, visibleMessages, unreadCutoverAt, mainSeen]);
	useMainChatReadTracking({ pageVisible, unreadMainById, mainScrollEl, mainSeen });
	const handleHistoryViewingChange = useCallback((viewing: boolean) => store.setMainHistoryViewing(viewing), [store]);
	const railUnreadSeq = activeRailItem?.isUnread ? activeRailItem.latestVisibleSeq : 0;
	const mainUnread = mainSummary.unreadCount > 0, issueUnread = Boolean(contextIssueId && (contextRailItem ? contextRailItem.isUnread
		: hasIssueRedDot(contextStoreIssue ?? (selectedIssue?.id === contextIssueId ? selectedIssue : null))));
	const paneRef = useRef<HTMLElement>(null), textareaRef = useRef<HTMLTextAreaElement>(null), jumpToBottomRef = useRef<() => void>(null),
		queue = retriesFor(store), sendQueue = sendQueuesFor(store);
	const mountedRef = useRef(true), draftKeyRef = useLatest(draftKey), composerCtrlRef = useRef<ComposerCtrl | null>(null), [stopping, setStopping] = useState(false);
	useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
	const quoteJumpCtrl = useQuoteJump(draftKey), { highlightedMessageId, quoteJump, jump } = quoteJumpCtrl;
	const handleQuoteMessage = useCallback((q: DraftQuote) => { composerCtrlRef.current?.handleQuoteMessage({ ...q, sourceScopeKey: q.sourceScopeKey ?? draftKey }); }, [draftKey]);
	useImperativeHandle(quoteRef, () => handleQuoteMessage, [handleQuoteMessage]);
	const deletedMessages = useSyncSlice(s => s.deletedMessages, Object.is, store, store.subscribeMessages), [searchPage,
		setSearchPage] = useState<HistoryWindow>();
	const searchMessages = useMemo(() => {
		if (!historyAnchor || searchPage?.anchor !== historyAnchor) return;
		let rows = searchPage.messages;
		if (!searchPage.newer) {
			const last = rows.at(-1)?.id, overlap = mainStoreMessages.findIndex(m => m.id === last);
			if (overlap >= 0) rows = [...rows.slice(0, -1), ...mainStoreMessages.slice(overlap)];
		}
		return deletedMessages.size ? rows.filter(m => !deletedMessages.has(m.id)) : rows;
	}, [historyAnchor, searchPage, deletedMessages, mainStoreMessages]);
	const revealSearch = useEffectEvent(() => onRevealSearch?.());
	useEffect(() => {
		if (!historyAnchor) { setSearchPage(undefined); return; }
		revealSearch();
		const { id, close } = historyAnchor;
		if (store.getThreadMessages("main").some(m => matchesMessageId(m, id))) { jump(id); close(); return; }
		const controller = new AbortController(), { signal } = controller;
		import("./history-window.ts").then(({ loadHistoryWindow }) => {
			if (!signal.aborted) return loadHistoryWindow(historyAnchor, store, signal, setSearchPage, fetchImpl);
		}).then(() => { if (!signal.aborted) jump(id); }).catch((err: unknown) => {
			if (signal.aborted || isAbortError(err)) return;
			const missing = (err instanceof Error && err.message === "missing") || (err instanceof ApiError && err.status === 404);
			showToast({ message: missing ? (mainSearch ? "未能定位这条历史消息，请重新搜索" : "未能定位被引用的历史消息，可能已被删除") : `加载历史消息失败：${errorMessage(err, "请检查网络或稍后重试")}`, tone: "danger" });
			close();
		});
		return () => controller.abort();
	}, [historyAnchor, mainSearch, store, fetchImpl, jump]);
	const [issueQuote, setIssueQuote] = useState<typeof issueSearch>();
	const handleQuoteJump = useCallback((messageId: string, sourceSeq?: number) => {
		if (!messageId) return;
		const section = /^issue-(body|result):(I\d+)$/.exec(messageId);
		if (section) {
			const [, part, issueId] = section;
			if (activeIssueId !== issueId) { onRefClick?.(issueId!); return; }
			onRevealIssue?.();
			requestAnimationFrame(() => {
				const pane = document.querySelector(`[data-issue-detail-pane="${issueId}"]`);
				(pane?.querySelector(`[data-issue-${part}]`) ?? pane)?.scrollIntoView?.({ block: "start" });
			});
			return;
		}
		if (searchMessages?.some(m => matchesMessageId(m, messageId))) { jump(messageId); return; }
		if (visibleMessages.some(m => matchesMessageId(m, messageId))) { historyAnchor?.close(); jump(messageId); return; }
		if (messagesProp) { jump(messageId); return; }
		if (activeIssueId) { setIssueQuote({ id: messageId, seq: sourceSeq ?? 0, nonce: Date.now(), close: () => setIssueQuote(undefined) }); return; }
		if (deletedMessages.has(messageId)) { showToast({ message: "被引用的历史消息已删除", tone: "danger" }); return; }
		const seq = sourceSeq || resolveMessageSeq({ id: messageId });
		if (!seq) { jump(messageId); return; }
		if (historyAnchor?.id === messageId && historyAnchor.seq === seq) return;
		mainSearch?.close(); setQuoteAnchor({ id: messageId, seq, close: () => setQuoteAnchor(undefined) });
	}, [activeIssueId, deletedMessages, historyAnchor, jump, mainSearch, messagesProp, onRefClick, onRevealIssue, searchMessages, visibleMessages]);
	const jumpedIssueSearchRef = useRef(0), issueTarget = issueSearch ?? issueQuote;
	useEffect(() => { setIssueQuote(undefined); }, [activeIssueId, issueSearch?.nonce]);
	useEffect(() => {
		if (!issueTarget || !activeIssueId || jumpedIssueSearchRef.current === issueTarget.nonce) return;
		const hit = visibleMessages.find((m) => matchesReplyAnchor(m, issueTarget));
		if (hit) { jumpedIssueSearchRef.current = issueTarget.nonce; jump(hit.id); issueTarget.close(); return; }
		if (issueHistory.loading || issueHistory.loadingOlderReplies) return;
		if (issueHistory.hasMoreReplies && !issueHistory.olderRepliesError) issueHistory.loadOlderReplies();
		else issueTarget.close();
	}, [issueTarget, activeIssueId, visibleMessages, issueHistory.loading, issueHistory.loadingOlderReplies,
		issueHistory.hasMoreReplies, issueHistory.olderRepliesError, issueHistory.loadOlderReplies, jump]);
	const quoteNav = useQuoteNavigation(draftKey, handleQuoteJump, dockedTabs && !mobileMode ? contextIssueId : null, setDockTab);
	const handleLoadOlderHistory = useCallback(async () => {
		if (!canPaginateMainHistory) return;
		const beforeCount = store.getThreadMessages("main").length;
		for (let page = 0; page < 5; page += 1) {
			const res = await store.loadOlderMessages({ limit: 40, scope: "main", fetchImpl });
			if (!mountedRef.current || !res.hasMore || !res.added || store.getThreadMessages("main").length > beforeCount) break;
		}
	}, [canPaginateMainHistory, fetchImpl, store]);
	const { latestPending, enqueue, cancel } = useUndoActionQueue(draftKey);
	const { awaitingReplySince, awaitMetaByKeyRef, markAwaitingReply, clearAwaitingReply } = useAwaitingReply(
		draftKey, store, liveLane, effectiveLiveActorId, mountedRef, allActors, visibleMessages, messagesProp,
	);
	const [slowSends, setSlowSends] = useState<SlowSend[]>([]), threadSlowSends = slowSends.filter((s) => s.draftKey === draftKey);
	const resolvedSlowRef = useRef(new WeakSet<SlowSend>());
	const inflightCounts = useSyncExternalStore(sendQueue.subscribe, sendQueue.readCounts, sendQueue.readCounts), currentInflightCount = inflightCounts[draftKey] ?? 0;
	const connectionStatus = useConnectionNotice(store, inlineOffline), authRequired = connectionStatus === "auth_required";
	const isDisconnected = authRequired || connectionStatus === "offline" || connectionStatus === "reconnecting" || connectionStatus === "resetting";
	const issueWorkers = useMemo(() => isClosedIssue(resolvedIssue) ? [] : resolveRunningIssueWorkers(activeIssueId, actorsMap,
		effectiveLiveActorId), [resolvedIssue, activeIssueId, actorsMap, effectiveLiveActorId]);
	const targetActorRunning = targetActor?.status === "running", targetActorPaused = resolveActorPauseState(targetActor).paused;
	const targetActorIssueId = activeIssueId && !isNonRootActorTarget ? null : targetActor?.issueId ?? targetActor?.issue_id ?? null,
		targetActorUpdatedAt = targetActor?.updatedAt ?? 0;
	const liveEvents = useActorLiveEvents(effectiveLiveActorId, liveLane),
		scopedActorRunning = useMemo(
			() => isActorRunningInThreadScope({ events: liveEvents, activeIssueId, actorRunning: targetActorRunning,
				actorIssueId: targetActorIssueId, actorUpdatedAt: targetActorUpdatedAt }),
			[liveEvents, activeIssueId, targetActorRunning, targetActorIssueId, targetActorUpdatedAt]);
	const streamingText = useMemo(
		() => activeClosed ? "" : computeStreamingReplyText({ liveEvents, activeIssueId, targetActorPaused, resolvedIssue: null, visibleMessages,
			targetActorRunning, awaitingReplySince, scopedActorRunning, targetActorKind: targetActor?.kind }),
		[liveEvents, activeIssueId, targetActorPaused, activeClosed, visibleMessages, targetActorRunning, awaitingReplySince, scopedActorRunning, targetActor?.kind],
	);
	const [insertion, revealInsertion] = useState<{ key: string; end?: number }>(), [draftHintKey, setDraftHintKey] = useState<string>();
	useEffect(() => registerComposerDraftKey(contextIssueId ? draftKeyForIssue(contextIssueId) : draftKey), [contextIssueId, draftKey]);
	useEffect(() => subscribeDraftInjection((key, result) => {
		if (contextIssueId && key === draftKeyForIssue(contextIssueId) && dockedTabs && effectiveDockTab === "main") setDockTab("issue");
		else if (key !== draftKey) return;
		if (result.status === "quoted") { revealInsertion({ key }); return; }
		revealInsertion({ key, end: result.range.end });
		if (result.status === "removed") setDraftHintKey(undefined);
		else if (markHintDone("artifactDraft")) setDraftHintKey(key);
	}), [contextIssueId, dockedTabs, draftKey, effectiveDockTab]);
	// Wait for the target dock tab and the controlled textarea's height to commit.
	useLayoutEffect(() => {
		if (!insertion) return;
		const el = textareaRef.current, active = document.activeElement;
		let revealFrame: number | null = null;
		const revealLatest = () => {
			if (insertion.key !== draftKey || !el || !el.isConnected || el.closest("[inert], [aria-hidden=true]")) return;
			const end = Math.min(insertion.end ?? el.value.length, el.value.length);
			el.focus({ preventScroll: true });
			el.setSelectionRange(end, end);
			if (end === el.value.length) el.scrollTop = el.scrollHeight;
			el.scrollIntoView?.({ block: "nearest" });
		};
		if (insertion.key === draftKey && el && !el.closest("[inert], [aria-hidden=true]") && (active === el || !isEditableTarget(active))) {
			revealLatest();
			// The controlled value and capped height can finish layout in the next
			// frame when several iframe clicks arrive in one burst. Repeat after
			// that layout so the newest selected block remains visible.
			if (typeof requestAnimationFrame === "function") revealFrame = requestAnimationFrame(revealLatest);
		}
		const timer = setTimeout(() => revealInsertion(undefined), 600);
		return () => { clearTimeout(timer); if (revealFrame !== null) cancelAnimationFrame(revealFrame); };
	}, [insertion, draftKey]);
	const hasChatReplySince = useCallback((_sentAt: number, id: string) => isQueuedMessageSettled(visibleMessages, id), [visibleMessages]);
	const cancelQueuedChatSend = useCallback((key: string, id: string, deferPump?: boolean) => {
		for (const { entry } of sendQueue.cancelOne(key, id, deferPump)) queue.untrackInflight(id, key, entry.ctrl);
		if (awaitMetaByKeyRef.current.get(key)?.cmid === id) clearAwaitingReply(key);
		setSlowSends(list => list.filter(s => s.payload.clientMutationId !== id));
	}, [clearAwaitingReply, queue, sendQueue]);
	type ReplyOptimisticSettlement = { commit: () => void; rollback: () => void };
	const optimisticIssueRepliesRef = useRef(new Map<string, ReplyOptimisticSettlement>());
	const settleOptimisticIssueReply = useCallback((id: string, ok: boolean) => {
		const settlement = optimisticIssueRepliesRef.current.get(id);
		if (!settlement) return;
		optimisticIssueRepliesRef.current.delete(id);
		(ok ? settlement.commit : settlement.rollback)();
	}, []);
	const rollbackSend = useCallback((id: string) => {
		settleOptimisticIssueReply(id, false);
		store.rollbackOptimistic(id);
	}, [settleOptimisticIssueReply, store]);
	const rollbackOptimisticChat = useCallback((id: string) => {
		rollbackSend(id);
		store.confirmCancelledMutations([id]);
		// Issue history can contain the delivered copy before the live feed.
		const echo = visibleMessages.find(m => m.role === "user" && m.clientMutationId === id && !m.id.startsWith("opt:"));
		if (echo && !store.deletedMessages.has(echo.id)) store.removeHistory("message", echo.id);
	}, [rollbackSend, store, visibleMessages]);
	const { pendingQueue: threadPendingChatQueue, enqueuePending, removePending, dismissPending, recallPending: recallPendingChat, jumpPendingWith } = usePendingComposerQueue({
		store, threadId, actorId: effectiveLiveActorId ?? "root", liveLane, fetchImpl, textareaRef,
		hasReplySince: hasChatReplySince, cancelQueuedSend: cancelQueuedChatSend, onRollbackOptimistic: rollbackOptimisticChat,
	});
	const renderedMessages = useMemo(() => {
		if (!threadPendingChatQueue.length) return visibleMessages;
		const queuedIds = new Set(threadPendingChatQueue.map(item => item.id));
		return visibleMessages.filter(message => !(message.role === "user" && !message.receipt?.readAt &&
			(message.clientMutationId ? queuedIds.has(message.clientMutationId) : queuedIds.has(message.id))));
	}, [threadPendingChatQueue, visibleMessages]);
	const effectiveActorLabel = displayActorName(targetActor?.name, effectiveLiveActorId) || (activeIssueId ? "负责人" : ROOT_ACTOR_LABEL);
	const sendPayload = useCallback(async (payload: ChatSendPayload, snapshot: DraftSendSnapshot, signal: AbortSignal): Promise<{
		seq?: number; inboxSeq?: number; targetActorId?: string }> => {
		if (onSendMessage) { await onSendMessage(payload); return {}; }
		const path = payload.issueId ? `/api/issues/${encodeURIComponent(payload.issueId)}/say` : "/api/say";
		const res = await apiFetch<{ seq?: unknown; inboxSeq?: unknown; to?: unknown; input?: unknown } | null | undefined>(path,
			{ method: "POST", signal, dbEpoch: snapshot.dbEpoch ?? store.dbEpoch,
			body: { ...buildSayBody(payload.body, payload.clientMutationId, snapshot.attachments), seenRequestSeqs: payload.seenRequestSeqs, route: payload.route,
				...(payload.noInterrupt ? { noInterrupt: true } : {}) }, fetchImpl });
		return parseSayResponse(res);
	}, [fetchImpl, onSendMessage, store]);
	const reconcileIssueAfterReply = useCallback((reopenedId: string, seenRequestSeqs: readonly number[], routedActorId?: string, pending = false): ReplyOptimisticSettlement => {
		const curIssue = store.issues.get(reopenedId), seedIssue = selectedIssue?.id === reopenedId ? selectedIssue : undefined, base = curIssue ?? seedIssue;
		const nextAssignee = routedActorId && (!base?.assigneeId || isInactiveActor(store.actors.get(base.assigneeId))) ? { assigneeId: routedActorId } : {};
		const issueRollback = base && isClosedIssue(base) ? store.patchIssueOptimistic(reopenedId, { status: "doing", state: "doing",
			deferUntil: null, defer_until: null, ...nextAssignee }, seedIssue ?? undefined) : null;
		if (!issueRollback && curIssue && nextAssignee.assigneeId) store.patchIssueOptimistic(reopenedId, nextAssignee);
		const railReopen = isClosedIssueState(store.getOwnerRailItemById(reopenedId)?.status) ? store.patchOwnerRailOptimistic((rail) => {
			const patch = (list: typeof rail.pending) => list.map((it) => (it.id === reopenedId ? { ...it, status: "doing", deferUntil: null,
				...(nextAssignee.assigneeId ? { assigneeId: nextAssignee.assigneeId } : {}) } : it));
			return { ...rail, pending: patch(rail.pending), recent: patch(rail.recent) };
		}, pending ? reopenedId : undefined) : null;
		const railReply = reconcileOwnerRailAfterReply(store, reopenedId, { fetchImpl, seenRequestSeqs, pending });
		return {
			commit: () => { railReopen?.commit(); railReply.commit(); },
			rollback: () => { railReply.rollback(); railReopen?.rollback(); issueRollback?.(); },
		};
	}, [fetchImpl, selectedIssue, store]);
	const handleLateEcho = useCallback(({ payload }: ChatRetryExtra) => { if (payload.issueId && !onSendMessage) reconcileIssueAfterReply(payload.issueId,
		payload.seenRequestSeqs ?? []); }, [onSendMessage, reconcileIssueAfterReply]);
	const restoreQueuedFollowers = useCallback((followers: readonly QueuedSendEntry<ChatRetryExtra>[], reason: string) => {
		for (const f of followers) {
			removePending(f.entry.cmid);
			queue.untrackInflight(f.entry.cmid, f.entry.draftKey, f.entry.ctrl); rollbackSend(f.entry.cmid);
			const res = restoreDraftSnapshot(f.entry); if (res.textMode === "separate") queue.replace(undefined, { snapshot: f.entry, extra: f.extra, restored: res, message: reason });
		}
	}, [queue, removePending, rollbackSend]);
	const trackPending = useCallback((payload: ChatSendPayload, snapshot: DraftSendSnapshot) => {
		if (payload.noInterrupt) enqueuePending({ id: payload.clientMutationId, body: payload.body, issueId: payload.issueId,
			threadId: payload.threadId, seenRequestSeqs: payload.seenRequestSeqs, snapshot });
	}, [enqueuePending]);
	// The first delivery confirmation wins, even if the POST later times out.
	const executePayload = useCallback(async (entry: InflightSend<ChatRetryExtra>, { payload }: ChatRetryExtra, retry: boolean): Promise<boolean> => {
		const { ctrl, targetActorId: originActorId } = entry, snapshot: DraftSendSnapshot = entry, sentAt = Date.now();
		let curCmid = entry.cmid, curPayload = payload, unsubscribe = () => {};
		const seenTerminalIds = collectSeenTerminalIds(store.getThreadMessages(curPayload.threadId));
		const tabSeen = curPayload.issueId ? unreadArtifactVersions(store.getIssueById(curPayload.issueId)) : undefined;
		if (originActorId && !retry && store.actors.get(originActorId)?.status !== "running") liveLane.settleActor(originActorId, "completed", curPayload.issueId);
		composerCtrlRef.current?.clearLateEcho(curCmid);
		let slow: SlowSend | undefined;
		const showSlow = () => {
			if (slow || !mountedRef.current || ctrl.signal.aborted) return;
			const item = { ...snapshot, payload: curPayload };
			slow = item;
			setSlowSends(list => [...list, item]);
		};
		const slowTimer = setTimeout(showSlow, SLOW_SEND_MS);
		const offReset = onWorkspaceDraftsReset(() => sendQueue.cancelActiveAndQueued(snapshot.draftKey, curCmid));
		const runAttempt = async () => {
			const echo = new Promise<void>(resolve => { unsubscribe = store.subscribeMessageEcho(curCmid, resolve); });
			for (const delay of [1_000, 2_500, 5_000, 0]) {
				try { return await raceWithAbort(Promise.race([echo, sendPayload(curPayload, snapshot, ctrl.signal)]), ctrl.signal); }
				catch (err) {
					const transient = err instanceof ApiError ? [502, 503, 504].includes(err.status) : err instanceof TypeError || isTransientConnectionError(err);
					if (!delay || ctrl.signal.aborted || !transient) throw err;
					showSlow();
					// Keep listening for confirmation while the original POST may still be committing.
					let wake!: () => void;
					const retryDue = new Promise<boolean>(resolve => { wake = () => resolve(true); });
					const timer = setTimeout(wake, delay), off = listenWindow("online", wake);
					try { if (!await raceWithAbort(Promise.race([echo, retryDue]), ctrl.signal)) return; }
					finally { clearTimeout(timer); off(); }
				}
			}
		};
		try {
			let confirmed: { seq?: number; inboxSeq?: number; targetActorId?: string } | void;
			try { confirmed = await runAttempt(); } catch (e) {
				if (!retry || ctrl.signal.aborted || !isCancelledSendError(e)) throw e;
				unsubscribe(); const nextCmid = createMutationId("message"), nextPayload = { ...curPayload, clientMutationId: nextCmid };
				queue.untrackInflight(curCmid, snapshot.draftKey, ctrl); store.rollbackOptimistic(curCmid);
				const pendingIssueReply = optimisticIssueRepliesRef.current.get(curCmid);
				if (pendingIssueReply) { optimisticIssueRepliesRef.current.delete(curCmid); optimisticIssueRepliesRef.current.set(nextCmid, pendingIssueReply); }
				removePending(curCmid); trackPending(nextPayload, snapshot);
				curCmid = nextCmid; curPayload = nextPayload; entry.cmid = nextCmid; entry.extra = { payload: nextPayload, cmid: nextCmid };
				queue.trackInflight(entry); store.addOptimisticMessage(nextCmid, createOptimisticUserMessage(nextPayload));
				confirmed = await runAttempt();
			}
			if (ctrl.signal.aborted) return false;
			settleOptimisticIssueReply(curCmid, true);
			if (confirmed) store.confirmOptimistic(curCmid, confirmed.seq, confirmed.inboxSeq);
			const awaitActorId = resolveAwaitActorId(store.actors, curPayload.issueId, confirmed?.targetActorId, originActorId);
			if (curPayload.issueId && !onSendMessage) {
				reconcileIssueAfterReply(curPayload.issueId, curPayload.seenRequestSeqs ?? [], awaitActorId);
				if (tabSeen) void markIssueRead(curPayload.issueId, { tabSeen }, { store, fetchImpl }).catch(() => undefined);
			}
			if (mountedRef.current) {
				const awaitSnap = awaitActorId ? store.actors.get(awaitActorId) : undefined;
				const skipAwait = Boolean(awaitSnap && (resolveActorPauseState(awaitSnap).paused || (!curPayload.issueId && isInactiveActor(awaitSnap))));
				const inboxSeq = confirmed?.inboxSeq ?? (resolveInboxMessageSeq(store.getThreadMessages(curPayload.threadId).find((m) => m.clientMutationId === curCmid) ?? {
					id: "" }) || undefined);
				if (!skipAwait) {
					const { draftKey, draftText, quote, attachments, choices, sendSeq } = snapshot;
					markAwaitingReply(draftKey, awaitActorId, curPayload.issueId, {
						cmid: curCmid, inboxSeq, sentAt, seenTerminalIds, snapshot: { dbEpoch: snapshot.dbEpoch, draftKey, draftText, quote, attachments, choices, sendSeq },
					});
				}
			}
			return true;
		} catch (err) {
			if (ctrl.signal.aborted) return false;
			settleOptimisticIssueReply(curCmid, false);
			removePending(curCmid);
			const followers = sendQueue.drainQueued(snapshot.draftKey), ctrlSession = composerCtrlRef.current, extra = { payload: curPayload, cmid: curCmid };
			store.rollbackOptimistic(curCmid);
			if (followers.length === 0 && ctrlSession) {
				const failure = ctrlSession.recoverFailedSend(snapshot, extra, err, "发送失败，已恢复草稿");
				ctrlSession.watchLateEcho(extra, snapshot, failure.restored, failure);
			} else {
				const restoredHead = restoreDraftSnapshot(snapshot, curCmid), msg = `${formatChatErrorMessage(err, "发送失败")}（已按顺序恢复草稿，后续 ${followers.length} 条排队消息已暂停发送）`;
				if (restoredHead.textMode === "separate") {
					const failure = { snapshot, extra, restored: restoredHead, message: msg };
					queue.replace(undefined, failure); ctrlSession?.watchLateEcho(extra, snapshot, restoredHead, failure);
				} else {
					const prev = queue.read().find((f) => f.snapshot.draftKey === snapshot.draftKey && f.restored.textMode !== "separate");
					if (prev) queue.replace(prev);
					ctrlSession?.watchLateEcho(extra, snapshot, restoredHead);
					if (mountedRef.current) ctrlSession?.setError(msg, snapshot.draftKey, isTransientConnectionError(err));
				}
				restoreQueuedFollowers(followers, "前一条消息发送失败，此条已暂停发送"); if (!mountedRef.current || draftKeyRef.current !== snapshot.draftKey) showToast({ message: msg, tone: "danger" });
			}
			if (mountedRef.current) clearAwaitingReply(snapshot.draftKey);
			return false;
		} finally {
			unsubscribe(); clearTimeout(slowTimer); offReset();
			queue.untrackInflight(curCmid, snapshot.draftKey, ctrl);
			if (slow && mountedRef.current) setSlowSends(list => list.filter(item => item !== slow));
		}
	}, [clearAwaitingReply, fetchImpl, liveLane, markAwaitingReply, onSendMessage, queue, reconcileIssueAfterReply, removePending,
		restoreQueuedFollowers, sendPayload, sendQueue, settleOptimisticIssueReply, store, trackPending]);
	const commitPayload = useCallback((payload: ChatSendPayload, snapshot: DraftSendSnapshot, retry = false, priority = false) => {
		// Capture the request snapshot once per queued send, after any undo window.
		if (payload.issueId && !onSendMessage) {
			const { issueId, seenRequestSeqs = [] } = payload;
			if (seenRequestSeqs.length || isClosedIssue(store.getIssueById(issueId)) || isClosedIssueState(store.getOwnerRailItemById(issueId)?.status)) {
				optimisticIssueRepliesRef.current.set(payload.clientMutationId, reconcileIssueAfterReply(issueId, seenRequestSeqs, undefined, true));
			}
		}
		trackPending(payload, snapshot);
		const extra: ChatRetryExtra = { payload, cmid: payload.clientMutationId };
		const entry: InflightSend<ChatRetryExtra> = { cmid: payload.clientMutationId, targetActorId: effectiveLiveActorId,
			issueId: payload.issueId, ...snapshot, extra, ctrl: new AbortController(), dispatched: false };
		queue.trackInflight(entry);
		const queued = { entry, extra, run: executePayload };
		if (priority) sendQueue.enqueueFront(queued, retry); else sendQueue.enqueue(queued, retry);
	}, [effectiveLiveActorId, executePayload, onSendMessage, queue, reconcileIssueAfterReply, sendQueue, store, trackPending]);
	const resolveSlowSend = useCallback((target: SlowSend, retry: boolean) => {
		if (target.draftKey !== draftKey || resolvedSlowRef.current.has(target)) return;
		resolvedSlowRef.current.add(target);
		const { payload, draftKey: key } = target, cmid = payload.clientMutationId;
		setSlowSends((list) => list.filter((s) => s !== target));
		if (retry) { sendQueue.retryActive(key, cmid); return; }
		let actorId = effectiveLiveActorId ?? "root";
		void composerCtrlRef.current?.stopTurn({
			slowOnly: true, needsServerInterrupt: false, localSendOnly: Boolean(onSendMessage), issueId: payload.issueId, liveLane, fetchImpl,
			cancelInflight: () => { const list = sendQueue.cancelActiveAndQueued(key, cmid).map((i) => i.entry); actorId = list[0]?.targetActorId ?? actorId; return list; },
			get actorId() { return actorId; },
			onRollbackOptimistic: (id) => { removePending(id); rollbackSend(id); },
		});
	}, [draftKey, effectiveLiveActorId, fetchImpl, liveLane, onSendMessage, removePending, rollbackSend, sendQueue]);
	const enqueueChatPayload = useCallback((message: ChatSendPayload, snapshot: DraftSendSnapshot, draftVersionSnapshot: number, retry = false, forceImmediate = false) => {
		const quiet = !retry && !forceImmediate && scopedActorRunning;
		const sendToRoot = !retry && message.issueId && toRoot;
		if (sendToRoot) setRootTarget(null);
		const payload = {
			...(message.issueId ? { ...message, seenRequestSeqs: snapshotRequestSeqs(activeRailItem, visibleRequestSeqs) } : message),
			...(quiet ? { noInterrupt: true } : {}),
			...(sendToRoot ? { route: "root" as const } : {}),
		};
		jumpToBottomRef.current?.();
		store.addOptimisticMessage(payload.clientMutationId, createOptimisticUserMessage(payload));
		const effectiveWindowMs = undoWindowMs ?? 0;
		if (!(Boolean(payload.issueId) && effectiveWindowMs > 0)) { clearDraftIfUnchanged(snapshot.draftKey,
			draftVersionSnapshot); void commitPayload(payload, snapshot, retry); return; }
		enqueue({
			id: payload.clientMutationId, draftKey: snapshot.draftKey, draftText: snapshot.draftText, choices: snapshot.choices, quote: snapshot.quote,
			label: `即将发送至 ${issueTag ?? payload.issueId}`, payload, windowMs: effectiveWindowMs, showToast: false,
			commit: (item) => commitPayload(item.payload, { ...snapshot, draftKey: item.draftKey, draftText: item.draftText }, retry),
			onCancel: (item) => {
				store.rollbackOptimistic(item.payload.clientMutationId);
				if (snapshot.attachments.length > 0) restoreDraftAttachments(item.draftKey, snapshot.attachments, snapshot.sendSeq);
				if (mountedRef.current) { clearAwaitingReply(item.draftKey); if (item.draftKey === draftKeyRef.current) textareaRef.current?.focus(); }
			},
		});
	}, [toRoot, activeRailItem, clearAwaitingReply, commitPayload, draftKeyRef, enqueue, issueTag, mountedRef, scopedActorRunning, store, undoWindowMs, visibleRequestSeqs]);
	const jumpPendingChat = useCallback((id: string) => jumpPendingWith(id, (item) => {
		const nextId = createMutationId("message");
		const payload: ChatSendPayload = { body: item.body, issueId: item.issueId, threadId: item.threadId,
			seenRequestSeqs: item.seenRequestSeqs, clientMutationId: nextId, kind: "message" };
		store.addOptimisticMessage(nextId, createOptimisticUserMessage(payload));
		void commitPayload(payload, item.snapshot, false, true);
	}), [commitPayload, jumpPendingWith, store]);
	const dispatchMessage = useCallback((prepFn = composerCtrlRef.current?.prepareSend, forceImmediate = false) => {
		if (!mountedRef.current) return;
		const prep = prepFn?.("message"); if (!prep) return;
		if (historyAnchor) { saveView(threadId, { chat: "bottom" }); historyAnchor.close(); }
		setDraftHintKey(undefined);
		enqueueChatPayload({ body: prep.body, issueId: activeIssueId, threadId, clientMutationId: prep.cmid,
			kind: "message" }, prep, prep.draftVersion, Boolean(prep.reused), forceImmediate);
	}, [activeIssueId, enqueueChatPayload, historyAnchor, threadId]);
	const handleRetryFailedSend = useCallback((cmid: string) => {
		const t = composerCtrlRef.current?.takeRetryTarget(cmid, "message"); if (!t) return;
		const nextPayload = t.extra.cmid === cmid ? t.extra.payload : { ...t.extra.payload, clientMutationId: t.extra.cmid };
		jumpToBottomRef.current?.(); store.addOptimisticMessage(nextPayload.clientMutationId, createOptimisticUserMessage(nextPayload));
		void commitPayload(nextPayload, t.snapshot, true);
	}, [commitPayload, store]);
	// Live events can precede the actor snapshot, including past the pickup grace window.
	const liveWhileIdle = useMemo(() => {
		if (targetActorRunning || !liveEvents.length) return false;
		const turn = scanLiveTurn(liveEvents);
		return Boolean(turn && matchesTurnDestination(turn, normalizeTraceIssueId(activeIssueId)) &&
			!isStaleLiveTurn(turn, { actorRunning: false, ...findLatestMessageTimestamps(visibleMessages) }));
	}, [targetActorRunning, liveEvents, activeIssueId, visibleMessages]);
	const needsServerInterrupt = !targetActorPaused && !activeClosed && (scopedActorRunning || liveWhileIdle || awaitingReplySince !== null),
		canStopTurn = currentInflightCount > 0 || needsServerInterrupt;
	const handleStopTurn = useCallback(() => {
		const originDraftKey = draftKey, originThread = threadId, waiting = awaitMetaByKeyRef.current.get(originDraftKey);
		const clearOriginAwait = () => { if (mountedRef.current && awaitMetaByKeyRef.current.get(originDraftKey) === waiting) clearAwaitingReply(originDraftKey); };
		const seqMsgs = messagesProp ? visibleMessages : [...visibleMessages, ...store.getThreadMessages(originThread)];
		void composerCtrlRef.current?.stopTurn({
			cancelInflight: () => sendQueue.cancelActiveAndQueued(originDraftKey).map((i) => i.entry), actorId: effectiveLiveActorId ?? "root",
				issueId: activeIssueId, localSendOnly: Boolean(onSendMessage),
			needsServerInterrupt, liveLane, fetchImpl, throughInboxSeq: confirmedChatSeq(seqMsgs, waiting?.inboxSeq),
			onRollbackOptimistic: (cmid) => { removePending(cmid); rollbackSend(cmid); },
			onLocalCancelled: () => setSlowSends((list) => (list.some((s) => s.draftKey === originDraftKey) ? list.filter((s) => s.draftKey !== originDraftKey) : list)),
			onQueueCancelled: dismissPending, onInterrupted: clearOriginAwait, onNoActiveTurn: clearOriginAwait,
		});
	}, [activeIssueId, clearAwaitingReply, dismissPending, draftKey, effectiveLiveActorId, fetchImpl, liveLane, messagesProp, onSendMessage,
		removePending, needsServerInterrupt, rollbackSend, sendQueue, store, threadId, visibleMessages]);
	const [revision, setRevision] = useState<{ key: string; message: WireMessage }>();
	const edit = useCallback((message: WireMessage, overwrite = false) => {
		setRevision(undefined);
		if (overwrite) composerCtrlRef.current?.clearComposer();
		appendRevision(draftKey, message);
		revealInsertion({ key: draftKey });
	}, [draftKey]);
	const handleEditResend = useCallback((message: WireMessage) => {
		const { text, quote } = readDraftState(draftKey);
		if (text || quote || composerCtrlRef.current?.hasAttachments || readDraftAttachments(draftKey).length) setRevision({ key: draftKey, message });
		else edit(message);
	}, [draftKey, edit]);
	if (revision && revision.key !== draftKey) setRevision(undefined);
	const handleRecall = useCallback(async (message: WireMessage) => {
		const cmid = message.clientMutationId, waiting = awaitMetaByKeyRef.current.get(draftKey);
		// A queued bubble and its composer action must cancel the same single
		// input. Whole-turn recall can drain earlier messages in the queue.
		if (cmid && threadPendingChatQueue.some(item => item.id === cmid)) return recallPendingChat(cmid);
		const sent = waiting && (cmid ? waiting.cmid === cmid : waiting.inboxSeq === resolveInboxMessageSeq(message))
			? waiting : undefined;
		const focus = () => { if (mountedRef.current && draftKeyRef.current === draftKey) textareaRef.current?.focus(); };
		try {
			if (message.pending) {
				if (!cmid) throw new Error();
				let cancelled = false;
				await composerCtrlRef.current?.stopTurn({
					cancelInflight: () => sendQueue.cancelLatest(draftKey, cmid),
					actorId: effectiveLiveActorId ?? "root", issueId: activeIssueId, liveLane, fetchImpl,
					needsServerInterrupt: false, localSendOnly: Boolean(onSendMessage), slowOnly: true,
					onRollbackOptimistic: rollbackSend,
					onCancelledEntry: (entry, restored, failure) => {
						cancelled = entry.dispatched === false || Boolean(onSendMessage);
						if (restored.textMode === "separate" && failure) {
							queue.replace(failure);
							appendRevision(draftKey, message, entry);
						}
						setSlowSends(list => list.filter(item => item.payload.clientMutationId !== cmid));
						focus();
					},
					onConfirmedCancel: () => { cancelled = true; },
				});
				if (!cancelled) throw new Error();
			} else {
				const removed = await recallDeliveredMessage(message, {
					store, liveLane, fetchImpl, local: Boolean(onSendMessage), issueId: activeIssueId,
					actorId: sent?.actorId ?? effectiveLiveActorId ?? "root", inboxSeq: sent?.inboxSeq,
				});
				if (!removed) throw new Error();
				if (mountedRef.current && awaitMetaByKeyRef.current.get(draftKey) === waiting) clearAwaitingReply(draftKey);
				appendRevision(draftKey, message, sent?.snapshot);
				focus();
			}
			if (cmid) removePending(cmid);
			showToast({ message: "已撤回至输入框，修改后可重新发送", tone: "ok" });
		} catch {
			showToast({ message: "撤回失败，请重试", tone: "danger" });
		}
	}, [activeIssueId, clearAwaitingReply, draftKey, draftKeyRef, effectiveLiveActorId, fetchImpl, liveLane,
		onSendMessage, queue, recallPendingChat, removePending, rollbackSend, sendQueue, store, threadPendingChatQueue]);
	const handleStopWorkers = useCallback(() => {
		void composerCtrlRef.current?.stopTurn({
			actorId: effectiveLiveActorId ?? "root", issueId: activeIssueId, needsServerInterrupt: true, workerOnly: true, liveLane, fetchImpl, onRollbackOptimistic: () => {},
			onStoppedActors: (ids) => { for (const id of ids) store.patchActorStatus(id, "killed"); },
			onNoActiveTurn: () => { if (store === defaultSyncStore && store.getAuthState().authenticated) void syncEngine.resync({ silent: true }); },
		});
	}, [activeIssueId, effectiveLiveActorId, fetchImpl, liveLane, store]);
	useEffect(() => {
		if (!canStopTurn || stopping || currentInflightCount || awaitingReplySince !== null || !scopedActorRunning) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.repeat || e.defaultPrevented || isImeComposing(e) || isEditableTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
			const pane = paneRef.current, t = e.target instanceof Node ? e.target : null;
			if (!pane || pane.closest('[inert],[aria-hidden=true],[data-chat-overlay=true],[data-workbench-shell][data-artifacts-open=true]')) return;
			if (document.querySelector("[data-portal-popover]:not([role=tooltip],[role=status]),[data-issue-more-menu]," +
				"[data-ref-autocomplete],[data-inline-ref-menu],[data-footnote-popover],[data-quote-selection]")) return;
			for (const d of document.querySelectorAll('[role="dialog"],dialog[open]')) if (!d.contains(pane)) return;
			if (t && !pane.contains(t) && !(t === document.body && liveLane.getOpenTurnId(effectiveLiveActorId ?? "root"))) return;
			e.preventDefault(); handleStopTurn();
		};
		document.addEventListener("keydown", onKey); return () => document.removeEventListener("keydown", onKey);
	}, [canStopTurn, stopping, currentInflightCount, awaitingReplySince, scopedActorRunning, liveLane, effectiveLiveActorId, handleStopTurn]);
	const returnToLatest = useCallback(() => { if (!historyAnchor) return; saveView(threadId, { chat: "bottom" });
		historyAnchor.close(); jumpToBottomRef.current?.(); }, [historyAnchor, threadId]);
	const hasOlderMainHistory = canPaginateMainHistory && (historyState.hasMore || historyState.loading || Boolean(historyState.error));
	const managedWelcome = managedRuntime && activeRuntime?.configured && !isNonRootActorTarget && !visibleMessages.length && !hasOlderMainHistory && !activeIssueId && !historyAnchor ?
		<Suspense fallback={null}><ManagedRuntimeWelcome /></Suspense> : undefined;
	const emptyState = issueTag ? {
		emptyText: issueHistory.loading ? "正在加载工单回复…" : issueHistory.error ? "加载工单回复失败" : "暂无工单回复",
			emptyHint: issueHistory.error || (issueHistory.loading ? undefined : "在下方输入内容即可直接回复。"),
		emptyAction: issueHistory.error && !issueHistory.loading && <Button data-issue-replies-retry=""
			onClick={issueHistory.retry}><RefreshCw className="size-3.5" aria-hidden="true" />重试</Button>,
	} : searchMessages && historyAnchor ? {
		emptyText: "当前历史窗口暂无消息", emptyHint: "这里的历史消息已删除，可回到最新消息继续对话。", emptyAction: <Button data-history-return-latest="" onClick={returnToLatest}>回到最新消息</Button>,
	} : isDisconnected ? { emptyText: "" } : onOpenSetup && activeRuntime?.configured !== true ? {
		emptyText: "尚未配置模型或本地工具", emptyHint: "选择已登录的本地工具或模型 API 后即可开始。", emptyAction: <Button variant="primary" data-empty-open-setup=""
			onClick={onOpenSetup}><Wrench className="size-3.5" aria-hidden="true" />立即配置</Button>,
	} : activeRuntime?.configured && !isNonRootActorTarget && !visibleMessages.length && !hasOlderMainHistory ? {
		emptyText: managedRuntime ? "有什么活，直接一股脑交代进来" : "开始对话", emptyContent: managedWelcome,
		emptyAction: !managedRuntime && <div className="mt-2 grid w-full max-w-[340px] gap-2">
			{starters.map(([Icon, label, prompt]) => <button type="button" key={label} title={prompt} onClick={() => {
				const draft = readDraftState(draftKey);
				const text = draft.text.trim() ? draft.text + "\n" + prompt : prompt;
				writeDraftState(draftKey, { ...draft, text });
				textareaRef.current?.focus();
			}} className={"group flex items-center gap-3 rounded-xl border border-card-edge bg-sheet px-3.5 py-3 text-left text-[13px] " +
				"font-medium text-ink-2 shadow-xs transition-colors hover:border-accent/50 hover:bg-hover hover:text-ink"}>
				<Icon className="size-4 shrink-0 text-accent" aria-hidden="true" />{label}
				<ArrowUpRight className="ml-auto size-3.5 shrink-0 text-muted group-hover:text-accent" aria-hidden="true" />
			</button>)}
			<FeishuWelcomeEntry visible={feishuWelcomeVisible} onOpenSettings={onOpenSettings} />
		</div>,
	} : hasOlderMainHistory ? {
		emptyText: historyState.loading ? "正在加载更早主对话…" : historyState.error ? "加载更早消息失败" : "近期消息均为工单讨论", emptyHint: "可点击上方「加载更早消息」翻看主对话历史，或在下方直接输入新消息。",
	} : {
	};
	const statusWidth = centered ? "mx-auto w-full max-w-[768px]" : "w-full";
	const offlineText = authRequired ? "访问口令或会话已失效，请重新登录" : connectionStatus === "reconnecting" || connectionStatus === "resetting" ? "正在后台重连…" : "连接已断开，消息暂时无法送达";
	const [exporting, setExporting] = useState(false);
	const { failed, authFailed, modelPermissionFailed, recallableId } = computeLatestMessageState({ visibleMessages, isLocalCli: activeRuntime?.isLocalCli, hasSearchMessages: Boolean(searchMessages),
		canRecallActive: currentInflightCount > 0 || scopedActorRunning || awaitingReplySince !== null });
	const lastMsg = visibleMessages.at(-1);
	const quotaFailure = failed && Boolean(lastMsg && ((lastMsg.receipt?.error && quotaErrorPattern.test(lastMsg.receipt.error)) ||
		(lastMsg.role !== "user" && quotaErrorPattern.test(lastMsg.text))));
	const switchModel = useMemo(() => (onOpenSettings ? () => { if (failed) markHintDone("failure"); onOpenSettings(); } : undefined), [onOpenSettings, failed]);
	const exportLogs = () => {
		setExporting(true);
		void downloadDiagnostics(fetchImpl).catch(() => showToast({ message: "导出诊断日志失败", tone: "danger" })).finally(() => setExporting(false));
	};
	return (
		<aside ref={paneRef} onClickCapture={quoteNav.capture} aria-label="常驻对话" data-chat-pane="" data-always-open="true" data-chat-centered={centered
			? "true" : "false"} data-chat-context={threadId}
			className={cx("[container-type:inline-size]", "relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden", className)}>
			<ChatHeaderBar minimalHeader={minimalHeader} hasContextIssue={Boolean(dockedTabs && contextIssueId)} activeDockTab={effectiveDockTab}
				onDockTabChange={dockedTabs && contextIssueId ? changeDockTab : undefined} mainUnread={mainUnread} issueUnread={issueUnread}
				pendingReplyCount={countIssuePendingReplies(contextStoreIssue ?? selectedIssue, contextRailItem)}
				issueTag={contextIssueTag} issueTitle={contextIssueTitle} onExpand={onExpand} expanded={expanded} onBack={onBack}
					mobileMode={mobileMode} onMobileSegmentChange={onMobileSegmentChange} onMobileBack={onMobileBack}
				title={title} headerLeading={headerLeading}
				sessionBadge={activeIssueId && leadId ? <IssueSessionPill key={sessionKey} issueId={activeIssueId} actorId={leadId} model={leadModel} usedPct={lead?.usedPct}
					toRoot={toRoot} onSwitch={() => setRootTarget(toRoot ? null : sessionKey)} /> : undefined}
				headerTrailing={stageChat && !activeIssueId ? stageChat.mainHeaderTrailing : headerTrailing}
				onCollapseDock={onCollapseDock && (() => { stageChat?.setResumeMain(!activeIssueId); onCollapseDock(); })} activeRuntime={leadId ? undefined : activeRuntime}
					fetchImpl={fetchImpl} onOpenSettings={switchModel} onOpenSetup={onOpenSetup} />
			{headerExtra}
			{!isDisconnected && !activeIssueId && onOpenSetup && visibleMessages.length > 0 &&
				<div role="status" data-chat-setup-banner=""
					className="flex flex-wrap items-center justify-between gap-2 border-b border-warn-edge bg-warn-surface/80 px-4 py-2 text-caption text-warn-ink">
					<span className="inline-flex min-w-0 flex-1 items-center gap-2"><Wrench className="size-3.5 shrink-0" aria-hidden="true" />
						<span className="truncate" title="尚未配置可用模型或本地工具，配置后即可正常对话。">尚未配置可用模型或本地工具，配置后即可正常对话。</span></span>
					<button type="button" data-chat-open-setup="" onClick={onOpenSetup}
						className={"inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-warn-edge bg-sheet px-2.5 py-0.5 " +
						"text-[11.5px] font-medium text-ink transition-colors hover:bg-hover"}><Wrench className="size-3" aria-hidden="true" /><span>立即配置</span></button>
				</div>}
			{activeIssueId && issueHistory.error && visibleMessages.length > 0 &&
				<div role="alert" data-issue-replies-error=""
					className="flex flex-wrap items-center justify-between gap-2 border-b border-danger-edge bg-danger-surface px-4 py-2 text-caption text-danger-ink">
					<span className="min-w-0 flex-1 truncate">加载历史工单回复失败：{issueHistory.error}</span>
					<button type="button" data-issue-replies-retry="" onClick={issueHistory.retry}
						className={"inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-danger-edge bg-sheet px-2 py-0.5 " +
						"text-[11.5px] font-medium text-danger-ink transition-colors hover:opacity-85"}><RefreshCw className="size-3" aria-hidden="true" /><span>重试</span></button>
				</div>}
			{historyAnchor && <div role="status" className="flex items-center justify-center gap-3 bg-well px-4 py-2 text-caption text-muted">{searchMessages ? "正在查看历史消息"
				: "正在定位历史消息…"}<button type="button" className="font-medium text-accent" autoFocus onClick={returnToLatest}
					onKeyDown={e => {
						if (e.key === "Tab" && !e.shiftKey && textareaRef.current) {
							e.preventDefault();
							textareaRef.current.focus({ preventScroll: true });
						}
					}}>回到最新消息</button></div>}
			{!activeIssueId && !historyAnchor && <MainChatDispatchCapsule messages={visibleMessages} actors={actorsMap} store={store} onOpenIssue={onRefClick} />}
			{/* The stage dock follows the latest main messages without replacing the standalone chat's reading position. */}
			<ChatTimeline hasLiveEvents={liveEvents.length > 0} key={stageChat && !activeIssueId ? stageChat.nav : pendingVisit?.seq} jumpToBottomRef={jumpToBottomRef} onScrollElement={setMainScrollEl}
				pendingVisit={activeIssueId ? pendingVisit : undefined} openRequests={activeRailItem?.openRequests}
				foldNotices={activeIssueId ? !pendingVisit && !issueSearch && !highlightedMessageId : !historyAnchor && !highlightedMessageId}
				recallableId={recallableId} onRecall={handleRecall} onEditResend={handleEditResend}
				messages={searchMessages ?? renderedMessages} scrollKey={searchMessages || (stageChat && !activeIssueId) ? undefined : threadId} activeIssueId={activeIssueId}
				store={store} liveActorId={effectiveLiveActorId} liveActorName={effectiveActorLabel} liveActorRunning={targetActorRunning} liveActorPaused={targetActorPaused}
				liveActorIssueId={targetActorIssueId} liveActorUpdatedAt={targetActor?.updatedAt} awaitingReplySince={awaitingReplySince}
				suppressLiveTurn={Boolean(searchMessages || (activeIssueId && latestPending))}
				suppressLiveStatus={threadPendingChatQueue.length > 0}
				liveLane={liveLane} centered={centered} streamingText={streamingText}
				onLoadNewerHistory={searchMessages && searchPage?.newer}
				hasMoreHistory={searchMessages ? !!searchPage?.older : canPaginateIssueHistory ? issueHistory.hasMoreReplies : canPaginateMainHistory ? historyState.hasMore : false}
				loadingOlderHistory={canPaginateIssueHistory ? issueHistory.loadingOlderReplies : canPaginateMainHistory ? historyState.loading : false}
				historyError={canPaginateIssueHistory ? issueHistory.olderRepliesError : canPaginateMainHistory ? historyState.error : null}
				onLoadOlderHistory={searchMessages ? searchPage?.older : canPaginateIssueHistory ? issueHistory.loadOlderReplies : canPaginateMainHistory ? handleLoadOlderHistory : undefined}
				loadingIssueReplies={Boolean(activeIssueId && issueHistory.loading)} {...emptyState}
				onHistoryViewingChange={canPaginateMainHistory ? handleHistoryViewingChange : undefined}
				onRefClick={onRefClick} activeArtifactTarget={activeArtifactTarget} onQuoteMessage={handleQuoteMessage}
					onOpenSettings={switchModel} highlightedMessageId={highlightedMessageId} quoteJump={quoteJump}
				issueLastReadSeq={resolvedIssue?.lastReadSeq ?? activeRailItem?.lastReadSeq ?? 0}
				issueLatestUnreadSeq={!activeTrackUnread ? 0 : activeClosed ? Math.max(resolvedIssue?.latestUnreadSeq ?? 0, railUnreadSeq) : resolvedIssue?.latestUnreadSeq ?? railUnreadSeq}
				issueManualUnread={activeTrackUnread && (activeRailItem ? activeRailItem.manualUnread : resolvedIssue?.manualUnread === true)} unreadCutoverAt={unreadCutoverAt}
				onAdvanceReadSeq={activeTrackUnread && !hasIssueRepliesError ? handleAdvanceReadSeq : undefined}
				onMarkClosedRead={activeTrackUnread && activeClosed && !hasIssueRepliesError && closedRepliesLoadedOk ? handleMarkClosedRead : undefined} />
			{revision && <Suspense fallback={<RevisionDialogFallback onClose={() => setRevision(undefined)} onAppend={() => edit(revision.message)} onOverwrite={() => edit(revision.message, true)} />}><LazyDialog open title="输入框已有未发送草稿" onClose={() => setRevision(undefined)}>
				<p className="text-meta text-muted">直接改写会覆盖当前草稿，也可以追加到现有草稿末尾。</p>
				<div className="mt-4 flex flex-wrap justify-end gap-2">
					<Button data-autofocus="" variant="ghost" onClick={() => setRevision(undefined)}>取消</Button>
					<Button onClick={() => edit(revision.message)}>追加到末尾</Button>
					<Button variant="primary" onClick={() => edit(revision.message, true)}>覆盖当前草稿</Button>
				</div>
			</LazyDialog></Suspense>}
			<ChatPaneComposer draftKey={draftKey} textareaRef={textareaRef} queue={queue} quoteJumpCtrl={quoteJumpCtrl} ctrlRef={composerCtrlRef}
				store={store} visibleMessages={visibleMessages} onLateEcho={handleLateEcho}
				onStoppingChange={setStopping} onJumpToQuote={id => {
					const quote = composerCtrlRef.current?.quote;
					quoteNav.open(quote?.sourceMessageId === id ? quote : { sourceMessageId: id });
				}} draftHintKey={draftHintKey}
				composerRest={{
					fetchImpl,
					showMainChatDockHint: Boolean(contextIssueId && !activeIssueId),
					placeholder: leadId ? toRoot ? "回复主控（跨单协调或切换方案）…" : "直接回复本单持久会话（保留完整上下文）…" : contextIssueId && !activeIssueId ? "交代新任务，或跨工单提问…" : undefined,
					ferryFrom: ferry && ferry.issue === contextIssueId && ferry.to === draftKey ? ferry.from : undefined, onFerry: () => setFerry(undefined),
					runtime: {
						actor: targetActor, allActors, activeIssueId, issueWorkerRunning: issueWorkers.length > 0, messages: visibleMessages, awaitingReplySince,
						centered, runtimeMode: activeRuntime?.runtimeMode, fetchImpl, onOpenSettings: switchModel, onAuthRecovered: () => void syncEngine.resync({ silent: true }),
						disconnected: isDisconnected,
						blockHints: Boolean(onOpenSetup || issueHistory.error || issueHistory.olderRepliesError || (canPaginateMainHistory && historyState.error)),
						offline: inlineOffline && isDisconnected &&
							<div role="status" data-chat-offline-banner="" data-connection-status={connectionStatus}
								className={`${statusWidth} flex h-7 min-w-0 shrink-0 items-center justify-between gap-2 rounded-md border border-warn-edge bg-warn-surface px-3 text-caption text-warn-ink @max-[380px]:gap-1.5 @max-[380px]:px-2.5`}>
								<span className="inline-flex min-w-0 flex-1 items-center gap-2 @max-[380px]:gap-1.5">
									{authRequired ? <KeyRound className="size-3.5 shrink-0" aria-hidden="true" /> : <WifiOff className="size-3.5 shrink-0" aria-hidden="true" />}
									<span className="min-w-0 truncate" title={offlineText}>{offlineText}</span>
								</span>
								<button
									type="button" data-chat-reconnect={authRequired ? undefined : ""} data-chat-reauth={authRequired ? "" : undefined}
									onClick={() => {
										if (!authRequired) { void syncEngine.resync(); return; }
										const reason = "访问口令或会话已失效，请重新输入访问口令";
										if (store !== defaultSyncStore) store.setAuthState({ authenticated: false, checked: true, reason }); syncEngine.onAuthChange(false, reason); }}
									className={"inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-warn-edge bg-sheet px-2 py-0.5 text-[11.5px] " +
										"font-medium text-ink transition-colors hover:bg-hover"}>
									{authRequired ? <KeyRound className="size-3" aria-hidden="true" /> : <RefreshCw className="size-3" aria-hidden="true" />}
									<span>{authRequired ? "重新登录" : "立即重连"}</span>
								</button>
							</div>,
						slow: threadSlowSends.map((item) => {
							const preview = formatSlowSendPreview(item), cmid = item.payload.clientMutationId;
							return <div key={cmid} role="status" data-chat-slow-send={cmid} data-chat-slow-centered={centered ? "true" : "false"}
								className={`${statusWidth} flex h-7 min-w-0 items-center gap-3 rounded-md border border-card-edge bg-well px-3 text-caption text-muted @max-[380px]:gap-2 @max-[380px]:px-2.5`}>
								<span className="min-w-0 flex-1 truncate" title={preview ? `网络较慢，仍在发送…「${preview}」` : "网络较慢，仍在发送…"}>网络较慢，仍在发送…{preview
									&& <span data-chat-slow-preview="" className="ml-1 text-ink-2">「{preview}」</span>}</span>
								<button type="button" data-chat-slow-retry={cmid} aria-label={preview ? `重试发送「${preview}」` : "重试发送"} onClick={() => resolveSlowSend(item,
									true)} className="shrink-0 font-medium text-ink-2 hover:text-ink">重试</button>
								<button type="button" data-chat-slow-cancel={cmid} aria-label={preview ? `取消发送「${preview}」` : "取消发送"} onClick={() => resolveSlowSend(item,
									false)} className="shrink-0 font-medium text-ink-2 hover:text-ink">取消</button>
							</div>;
						}),
						worker: !isDisconnected && issueWorkers.length > 0 &&
							<div role="status" data-issue-worker-status={String(issueWorkers.length)}
								className={`${statusWidth} flex h-7 min-w-0 items-center gap-2 rounded-md border border-card-edge bg-well/80 px-3 text-caption text-muted @max-[380px]:gap-1.5 @max-[380px]:px-2.5`}>
								<span aria-hidden="true" className="size-1.5 shrink-0 rounded-pill bg-live animate-heartbeat" />
								<span className="min-w-0 flex-1 truncate" title="后台推进中 · 可随时补充">后台推进中 · 可随时补充</span>
								<button type="button" data-issue-worker-stop="" disabled={stopping} onClick={handleStopWorkers} aria-label="停止本单任务" title="仅停止本工单的后台协作者任务，不影响全局推进"
									className={"inline-flex h-6 shrink-0 items-center gap-1 rounded-[6px] border border-rule bg-sheet px-2 text-[11.5px] " +
										"font-medium text-ink-2 transition-colors hover:border-danger-edge hover:bg-danger-surface hover:text-danger-ink disabled:opacity-60"}
									><Square className="size-2.5 fill-current" aria-hidden="true" /><span>{stopping ? "停止中…" : "停止本单任务"}</span></button>
							</div>,
					},
					issueTag, onRetrySend: handleRetryFailedSend, canStop: canStopTurn, onStop: handleStopTurn, pendingUndo: latestPending,
					pendingQueue: threadPendingChatQueue, onRecallPending: recallPendingChat, onJumpPending: jumpPendingChat,
					centered, pulse: insertion?.key === draftKey, quickFill: showQuickFill ? "按推荐方案推进" : null, onUndo: cancel,
					sendLabel: startSetup ? "配置并发送" : undefined, onSend: startSetup ? () => { const prep = composerCtrlRef.current?.prepareSend;
						startSetup(() => dispatchMessage(prep)); } : () => dispatchMessage(),
					onSendImmediate: startSetup ? undefined : () => dispatchMessage(undefined, true),
					hint: !historyAnchor && <>
						{failed && switchModel && (!managedRuntime || quotaFailure) &&
							<ContextualHint
								kind="failure" className="mb-1.5"
								actions={!managedRuntime && <>{!quotaFailure && <Button size="sm" onClick={switchModel}>{authFailed && !modelPermissionFailed ? "检查密钥" : "切换模型"}</Button>}<Button size="sm" loading={exporting} onClick={exportLogs}>导出日志</Button></>}>
								{quotaFailure
									? "当前时段共享额度已用满，稍后自动恢复"
									: modelPermissionFailed
										? <><strong className="mr-1.5 font-medium text-ink">当前密钥无权调用所选模型</strong><span>密钥已通过连接校验，但服务商拒绝了该模型的对话请求（403 权限不足或未开通对应额度）。请切换其他可用模型，或检查服务商后台的模型权限。</span></>
										: authFailed
											? "API 密钥无效或已过期，请核对密钥配置。"
											: "当前模型没有正常响应，点此换一个具体模型试试；若仍失败可导出诊断日志排查。"}
							</ContextualHint>}
						{showDiscovery && <ContextualHint kind="discovery" className="mb-1.5" actions={<Button size="sm" variant="primary" data-open-discovery=""
							onClick={onOpenDiscovery}>盘点现有项目</Button>}>先扫描电脑里的现有项目，让我接管近期工作并列出可推进事项。</ContextualHint>}
					</>,
				}} />
		</aside>
	);
}
