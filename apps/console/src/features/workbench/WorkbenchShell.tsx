import { readLocal, readUi, saveLocal, subscribeUi, writeUi } from "@/core/state/ui-prefs.ts";
import { isMacOsTauriDesktop } from "@/core/state/platform.ts";
import { BoundedMap } from "@/core/state/bounded-map.ts";
import { bumpReadingTabs, readingKey, readView, savePane, saveView, type PendingVisit } from "@/core/state/reading-memory.ts";
import { clearLocalBlobCache } from "@/core/state/local-blob-cache.ts";
import { lazyWithReload } from "@/ui/lazy-with-reload.ts";
import { useLatest } from "@/ui/use-latest.ts";
import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { ArrowLeft, MessagesSquare } from "lucide-react";
import type { WireActor, WireArtifactTab, WireIssueSummary, WireOwnerRailItem } from "@/core/protocol/types.ts";
import { subscribeDraftInjection } from "@/core/state/draft-injection.ts";
import { draftKeyForIssue, draftKeyForThread, readDraftState, subscribeDraftState } from "@/core/state/drafts.ts";
import { captureArtifactOpener, collectFileRefTargets, dedupeArtifactTabs, isSameArtifactTarget, mergeSyncedArtifactTab, nextArtifactRefreshNonce, normalizeArtifactPath, resolveRefAction, restoreArtifactOpenerFocus, type ArtifactOpenerSnapshot } from "@/core/state/issue-artifacts.ts";
import { cx, hasOpenNativeDialog, isEditableTarget, isImeComposing, listenWindow, trapTabFocus } from "@/core/state/utils.ts";
import { markRumIssueSwitch } from "@/core/telemetry/rum.ts";
import {
	ARTIFACT_RATIO_MAX, ARTIFACT_RATIO_MIN, breakpointOf, CHAT_DEFAULT_WIDTH, CHAT_MAX_WIDTH, CHAT_MIN_WIDTH, COLLABORATION_DRAWER_WIDTH, DOCK_OVERLAY_MAX_WIDTH, FOLDED_RAIL_WIDTH, maxArtifactSplitRatio, OPEN_RAIL_WIDTH, RAIL_COLLAPSE_THRESHOLD, RAIL_MAX_WIDTH, RAIL_MIN_WIDTH, STAGE_SPLIT_MIN_WIDTH,
	activateArtifact, clampArtifactRatio, clampChatWidth, clampRailWidth, closeArtifact, initialPaneState, openArtifact, pinRail,
	readStoredArtifactRatio, readStoredChatWidth, readStoredRailWidth, toggleDominant, unwindEsc,
	writeStoredArtifactRatio, writeStoredChatWidth, writeStoredRailWidth, type PaneState,
} from "@/core/state/multipane-state.ts";
import { leaves, reconcileWorkspace, removeTab, selectTab, singlePane, type WorkspaceLayout } from "@/core/state/workspace-layout.ts";
import { WorkspaceStage } from "./load-workspace.tsx";
import { countIssuePendingReplies } from "@/core/state/issue-classify.ts";
import { isRootActor } from "@/core/state/actor-label.ts";
import { clearCachedArtifactTitles } from "@/data/artifact-titles.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { useIssueArtifactTabs } from "./use-issue-artifact-tabs.ts";
import { useOwnerRailItem } from "@/data/owner-rail.ts";
import { syncStore, useIssueById, useSyncSlice, type SyncStore } from "@/data/sync-store.ts";
import { showToast, ToastHost } from "@/ui/feedback/Toast.tsx";
import { useVisualViewportHeight } from "@/ui/feedback/use-visual-viewport.ts";
import { Button } from "@/ui/primitives/index.ts";
import { HintScope, ContextualHint } from "@/ui/ContextualHint.tsx";
import { InboxRail } from "./InboxRail.tsx";
import { openRefTarget } from "./open-ref.ts";
import {
	ClosedDetailAutoReadObserver,
	createClosedDetailAutoReadTracker,
	shouldAutoReadClosedDetail,
	type ClosedDetailAutoReadTracker,
} from "./use-closed-detail-auto-read.ts";
import { OfflineBanner, observeWorkbenchTopBand, WorkbenchCollaborationTrigger } from "./WorkbenchChrome.tsx";

const WorkbenchCollaborationDrawer = lazyWithReload(() => import("./WorkbenchCollaborationDrawer.tsx").then((m) => ({ default: m.WorkbenchCollaborationDrawer })));

export type CompactPane = "main" | "inbox" | "chat" | "artifacts";
export interface WorkbenchArtifactRequest { issueId: string; path: string; }
const PHONE_MAX_WIDTH = 768;
export interface WorkbenchPaneContext {
	selectedIssueId: string | null; selectedIssue: WireIssueSummary | undefined; paneState: PaneState;
	artifactTabs: readonly WireArtifactTab[]; artifactOverviewTabs: readonly WireArtifactTab[]; artifactHistoryTabs: readonly WireArtifactTab[]; activeArtifactTab: WireArtifactTab | null; artifactsOpen: boolean; railFolded: boolean; canToggleDominant: boolean;
	pendingVisit?: PendingVisit; isMobile: boolean; mobileSegment: "detail" | "chat"; setMobileSegment: (segment: "detail" | "chat") => void; mobileBackToInbox: () => void;
	onCollapseDock?: () => void; chatExpanded: boolean; onToggleChatExpand?: () => void;
	stageChat?: { nav: "board" | "artifacts"; resumeMain: boolean; setResumeMain: (main: boolean) => void };
	collaborationTrigger: ReactNode; openCollaboration: () => void; chatReopenTrigger: ReactNode;
	inboxOrder: readonly string[]; selectIssue: (issueId: string | null, list?: readonly string[]) => void;
	openArtifactTab: (tab: WireArtifactTab) => void; openArtifacts: (tabs: readonly WireArtifactTab[]) => void; openRef: (refTarget: string) => void;
	activateArtifactTab: (tabId: string) => void; closeArtifactTab: (tabId: string) => void;
	closeAllArtifacts: () => void; toggleDominantMode: () => void; returnToIssue: () => void; toggleRailPin: () => void;
	mainHistoryResetSeq: number; onMainHistoryChange: (open: boolean) => void;
}
type WorkbenchPanelSlot = ReactNode | ((ctx: WorkbenchPaneContext) => ReactNode);
interface WorkbenchShellProps {
	onIssueIntent?: () => void;
	selectedIssueId?: string | null; defaultSelectedIssueId?: string | null; onSelectIssue?: (issueId: string | null, list?: readonly string[], pending?: boolean) => void; onSelectMainChat?: () => void;
	onCreateIssue?: () => void;
	onOpenKanban?: () => void; onOpenArtifacts?: () => void; onOpenSettings?: () => void; onOpenSearch?: () => void; onOpenConversations?: () => void; onSelectActor?: (actorId: string) => void; onStopActor?: (actor: WireActor) => Promise<void>;
	activeNav?: "overview" | "board" | "artifacts" | "settings" | "resources" | "chat" | null; stageContent?: WorkbenchPanelSlot;
	viewportWidth?: number;
	issueDetailPanel?: WorkbenchPanelSlot; artifactsPanel?: WorkbenchPanelSlot; artifactsHasChrome?: boolean;
	chatPanel?: WorkbenchPanelSlot; standaloneMainChatPanel?: WorkbenchPanelSlot; overviewPanel?: WorkbenchPanelSlot;
	store?: SyncStore; compactPane?: CompactPane; onCompactPaneChange?: (pane: CompactPane) => void;
	artifactOpenRequest?: WorkbenchArtifactRequest | null; onArtifactOpenRequestHandled?: () => void;
	hideMobileHeader?: boolean; chatRevealSeq?: number; mainChatHistoryOpen?: boolean;
	mainChatReadManaged?: boolean; closeOverlaysSeq?: number;
}
const resolveSlot = (slot: WorkbenchPanelSlot | undefined, ctx: WorkbenchPaneContext): ReactNode => (typeof slot === "function" ? slot(ctx) : (slot ?? null));
function getViewportWidth(override?: number): number {
	if (override !== undefined && Number.isFinite(override)) return override;
	if (typeof window === "undefined") return 1440;
	const docW = document.documentElement?.clientWidth || 0;
	return docW > 0 ? docW : Number.isFinite(window.innerWidth) ? window.innerWidth : 1440;
}
function withWorkspace(state: PaneState, workspace: WorkspaceLayout, tabs = state.tabs): PaneState {
	const panes = leaves(workspace.root);
	const active = panes.find(p => p.id === workspace.focused && p.activeTab !== "issue") ?? panes.find(p => p.activeTab !== "issue");
	return { ...state, mode: "workspace", active: active?.activeTab ?? null, tabs, workspace };
}
function PaneResizer({ label, min, max, now, active, edge, extraClass = "", dataAttr, onPointerDown, onStep, onReset }: {
	label: string; min: number; max: number; now: number; active: boolean; edge: "start" | "end";
	extraClass?: string; dataAttr: Record<string, string>;
	onPointerDown: (ev: ReactPointerEvent<HTMLDivElement>) => void; onStep: (dir: -1 | 1 | "min" | "max") => void; onReset: () => void;
}) {
	const onKeyDown = (ev: ReactKeyboardEvent<HTMLDivElement>) => {
		const dir = ev.key === "ArrowLeft" ? (edge === "end" ? -1 : 1) : ev.key === "ArrowRight" ? (edge === "end" ? 1 : -1) : ev.key === "Home" ? "min" : ev.key === "End" ? "max" : null;
		if (dir !== null) { ev.preventDefault(); onStep(dir); }
	};
	return <div role="separator" aria-orientation="vertical" aria-label={label} aria-valuemin={min} aria-valuemax={max} aria-valuenow={now} tabIndex={0} data-resizing={active ? "true" : undefined} {...dataAttr} onPointerDown={onPointerDown} onKeyDown={onKeyDown} onDoubleClick={onReset} className={cx(extraClass, "pane-resizer", `pane-resizer-${edge}`)} />;
}
export function WorkbenchShell({
	onCreateIssue,
	onIssueIntent, selectedIssueId: controlledIssueId, defaultSelectedIssueId = null, onSelectIssue, onSelectMainChat, onOpenKanban, onOpenArtifacts, onOpenSettings, onOpenSearch, onOpenConversations, onSelectActor, onStopActor,
	activeNav, stageContent, viewportWidth: viewportOverride,
	issueDetailPanel, artifactsPanel, artifactsHasChrome = false, chatPanel, standaloneMainChatPanel, overviewPanel,
	store = syncStore, compactPane: controlledPane, onCompactPaneChange, hideMobileHeader = false,
	chatRevealSeq, mainChatHistoryOpen = false, mainChatReadManaged = false, closeOverlaysSeq = 0,
	artifactOpenRequest = null, onArtifactOpenRequestHandled,
}: WorkbenchShellProps) {
	const [uncontrolledIssueId, setUncontrolledIssueId] = useState<string | null>(defaultSelectedIssueId);
	const contextIssueId = controlledIssueId !== undefined ? controlledIssueId : uncontrolledIssueId;
	// A library selection binds chat without opening or marking the issue detail as read.
	const selectedIssueId = stageContent === undefined ? contextIssueId : null;
	const closedDetailAutoReadTrackerRef = useRef<ClosedDetailAutoReadTracker | null>(null);
	closedDetailAutoReadTrackerRef.current ??= createClosedDetailAutoReadTracker();
	const [closedDetailEpochState, setClosedDetailEpochState] = useState<{ issueId: string | null; epoch: number }>(() => ({
		issueId: selectedIssueId,
		epoch: 0,
	}));
	if (closedDetailEpochState.issueId !== selectedIssueId) {
		setClosedDetailEpochState({ issueId: selectedIssueId, epoch: closedDetailEpochState.epoch + 1 });
	}
	const [measuredWidth, setMeasuredWidth] = useState<number>(() => getViewportWidth(viewportOverride));
	const width = viewportOverride ?? measuredWidth, phone = width < PHONE_MAX_WIDTH;
	useVisualViewportHeight(phone);
	const hasCustomStage = stageContent !== undefined, session = hasCustomStage ? null : readingKey(selectedIssueId);
	const desktopIssue = !phone && !hasCustomStage && Boolean(selectedIssueId);
	const [paneSession, setPaneSession] = useState<string | null | undefined>();
	const [paneState, setPaneState] = useState<PaneState>(() => initialPaneState(width));
	const manualRailCollapsed = useSyncExternalStore(subscribeUi, () => readUi("railCollapsed"), () => false), [railWidth, setRailWidth] = useState<number>(() => readStoredRailWidth());
	const [artifactRatio, setArtifactRatio] = useState<number | null>(() => readStoredArtifactRatio()), [chatWidth, setChatWidth] = useState<number>(() => readStoredChatWidth());
	const [railDragFolded, setRailDragFolded] = useState(false);
	const [activeResizer, setActiveResizer] = useState<"rail" | "artifact" | "chat" | null>(null), [pendingVisit, setPendingVisit] = useState<WorkbenchPaneContext["pendingVisit"]>();
	const visitSeq = useRef(0), openedVisit = useRef(0), openedReveal = useRef(0), openedArtifactPathsRef = useRef(new BoundedMap<string, number>(512));
	const [chatOverlayOpen, setChatOverlayOpen] = useState(false), [unseenDraftInjected, setUnseenDraftInjected] = useState(false);
	const [collaborationOpen, setCollaborationOpen] = useState(false), [chatExpanded, setChatExpanded] = useState(false);
	const [chatHistoryOpen, setChatHistoryOpen] = useState(false), [mainHistoryResetSeq, setMainHistoryResetSeq] = useState(0);
	const [tabRegistry, setTabRegistry] = useState<Record<string, WireArtifactTab>>({}), paneStateRef = useLatest(paneState), tabRegistryRef = useLatest(tabRegistry);
	// Switch both states before committing children so old tabs never mount under the new issue.
	if (paneSession !== session) {
		const pane = !phone && session ? readView(session)?.pane : undefined;
		const tabs = pane?.tabs ?? [], ids = tabs.map(t => t.id);
		setPaneSession(session); setTabRegistry(Object.fromEntries(tabs.map(t => [t.id, t])));
		const initial = initialPaneState(width);
		setPaneState(desktopIssue
			? withWorkspace(initial, pane?.workspace ?? singlePane(ids, pane?.active, pane?.mode === "dominant"), ids)
			: { ...initial, mode: pane?.mode ?? "three_pane", active: pane?.active ?? null, tabs: ids });
	} else if (desktopIssue && !paneState.workspace) {
		const saved = session && readView(session)?.pane;
		const current = paneState.active;
		const tabs = saved ? saved.tabs : [];
		const ids = [...new Set([...tabs.map(t => t.id), ...paneState.tabs])];
		const restored = reconcileWorkspace(saved && saved.workspace || singlePane(), ids);
		setTabRegistry(prev => ({ ...Object.fromEntries(tabs.map(t => [t.id, t])), ...prev }));
		setPaneState(withWorkspace(paneState, current ? selectTab(restored, current) : restored, ids));
	} else if (phone && paneState.workspace) {
		setPaneState({ ...paneState, workspace: undefined, mode: paneState.active ? "four_pane" : "three_pane" });
	}
	const workspace = desktopIssue ? paneState.workspace : undefined;
	const shellRef = useRef<HTMLDivElement | null>(null), mainPaneRef = useRef<HTMLElement | null>(null), artifactsPaneRef = useRef<HTMLElement | null>(null);
	const artifactOpenerRef = useRef<ArtifactOpenerSnapshot>({ el: null, target: null });
	const activeDragRef = useRef<{ pointerId: number | undefined; cleanup: () => void } | null>(null), mobilePreview = useRef<PaneState | null>(null);
	const selectedIssue = useIssueById(selectedIssueId ?? undefined, store), selectedRailItem = useOwnerRailItem(selectedIssueId, store);
	const ownerRailLoaded = useSyncSlice((s) => s.getOwnerRail() !== null, Object.is, store);
	const selectedHasPendingReply = countIssuePendingReplies(selectedIssue, selectedRailItem) > 0;
	const [innerPane, setInnerPane] = useState<CompactPane>(() => (!phone ? "main" : !selectedIssueId ? "inbox" : countIssuePendingReplies(store.getIssueById(selectedIssueId), store.getOwnerRailItemById(selectedIssueId)) > 0 ? "chat" : "main"));
	const compactPane = controlledPane ?? innerPane, compactPaneRef = useRef(compactPane), paneListenerRef = useRef(onCompactPaneChange);
	paneListenerRef.current = onCompactPaneChange;
	const setCompactPane = useCallback((pane: CompactPane) => { setInnerPane(pane); paneListenerRef.current?.(pane); }, []);
	const resolveNonArtifactPane = (pane: CompactPane, issueId: string | null): Exclude<CompactPane, "artifacts"> => (pane === "chat" ? "chat" : issueId ? "main" : "inbox");
	const prevMobilePaneRef = useRef<Exclude<CompactPane, "artifacts">>(resolveNonArtifactPane(compactPane, selectedIssueId));
	const mobileManualSegRef = useRef<string | null>(null), mobileAutoChatRef = useRef<string | null>(null);
	useLayoutEffect(() => { compactPaneRef.current = compactPane; if (compactPane !== "artifacts") prevMobilePaneRef.current = resolveNonArtifactPane(compactPane, selectedIssueId); }, [compactPane, selectedIssueId]);
	useLayoutEffect(() => {
		if (hasCustomStage || !selectedIssueId) { mobileManualSegRef.current = null; mobileAutoChatRef.current = null; return; }
		if (mobileManualSegRef.current && mobileManualSegRef.current !== selectedIssueId) mobileManualSegRef.current = null;
		if (mobileAutoChatRef.current && mobileAutoChatRef.current !== selectedIssueId) mobileAutoChatRef.current = null;
		if (!phone || mobileManualSegRef.current === selectedIssueId || mobileAutoChatRef.current === selectedIssueId) return;
		if (selectedHasPendingReply) { mobileAutoChatRef.current = selectedIssueId; if (compactPaneRef.current === "main") { prevMobilePaneRef.current = "chat"; setCompactPane("chat"); } }
		else if (selectedIssue !== undefined && (ownerRailLoaded || selectedIssue.openRequestCount !== undefined)) mobileAutoChatRef.current = selectedIssueId;
	}, [phone, hasCustomStage, selectedIssueId, selectedHasPendingReply, selectedIssue, ownerRailLoaded, setCompactPane]);
	const [inboxOrder, setInboxOrder] = useState<readonly string[]>([]);
	const handleInboxOrderChange = useCallback((ids: readonly string[]) => setInboxOrder((prev) => (prev.length === ids.length && prev.every((id, i) => id === ids[i]) ? prev : ids)), []);
	const dbEpoch = useSyncSlice(s => s.dbEpoch, Object.is, store);
	// Drop local history pages and their delete buttons when sequences can be reused.
	const historyKey = !hasCustomStage || activeNav === "board" || activeNav === null ? dbEpoch : undefined;
	const { derivedIssueTabs, historicalIssueTabs, isSelectedIssueNotFound, resetIssueDetails } = useIssueArtifactTabs(selectedIssueId, selectedIssue, store, dbEpoch);
	const derivedIssueTabsRef = useLatest(derivedIssueTabs);
	const artifactTabs = useMemo(() => {
		const opened = paneState.tabs.map(id => tabRegistry[id] ?? derivedIssueTabs.find(t => t.id === id)).filter((t): t is WireArtifactTab => Boolean(t));
		return workspace ? dedupeArtifactTabs([opened, derivedIssueTabs]) : opened;
	}, [paneState.tabs, tabRegistry, derivedIssueTabs, !!workspace]);
	const nativeIds = useMemo(() => new Set(artifactTabs.filter(tab => derivedIssueTabs.some(t => t.id === tab.id || isSameArtifactTarget(t.path, tab.path))).map(t => t.id)), [derivedIssueTabs, artifactTabs]);
	if (workspace && paneSession === session && (artifactTabs.length !== paneState.tabs.length || artifactTabs.some((t, i) => t.id !== paneState.tabs[i]))) {
		const ids = artifactTabs.map(t => t.id);
		setPaneState(withWorkspace(paneState, reconcileWorkspace(workspace, ids), ids));
	}
	const updateWorkspace = useCallback((next: WorkspaceLayout) => setPaneState(prev => withWorkspace(prev, next)), []);
	useEffect(() => {
		if (derivedIssueTabs.length === 0) return;
		setTabRegistry((prev) => {
			let changed = false; const merged = { ...prev };
			const apply = (id: string, cur: WireArtifactTab | undefined, src: WireArtifactTab) => { const n = mergeSyncedArtifactTab(cur, src, id); if (n) { merged[id] = n; changed = true; } };
			for (const t of derivedIssueTabs) {
				apply(t.id, prev[t.id], t);
				if (t.path) for (const [regId, cur] of Object.entries(prev)) if (regId !== t.id && cur.path && isSameArtifactTarget(cur.path, t.path)) apply(regId, cur, t);
			}
			return changed ? (tabRegistryRef.current = merged) : prev;
		});
	}, [derivedIssueTabs]);
	const sessionRef = useLatest(session);
	useLayoutEffect(() => {
		const workDir = () => store.getActors().find(isRootActor)?.workDir;
		let dir = workDir(), epoch = store.dbEpoch, msgCursor = store.getArrivalSeq();
		return store.subscribe(() => {
			const next = workDir() || dir;
			if (epoch !== store.dbEpoch || (dir && dir !== next)) {
				if (epoch !== store.dbEpoch) { setPaneSession(undefined); resetIssueDetails(); }
				epoch = store.dbEpoch; msgCursor = store.getArrivalSeq();
				openedArtifactPathsRef.current.clear(); clearLocalBlobCache();
				coldCache.clear(); clearCachedArtifactTitles(); bumpReadingTabs(null);
				setTabRegistry((cur) => Object.keys(cur).length ? (tabRegistryRef.current = Object.fromEntries(Object.entries(cur).map(([k, v]) => [k, { ...v, refreshNonce: (v.refreshNonce ?? 0) + 1 }]))) : cur);
			}
			dir = next;
			const nextCursor = store.getArrivalSeq();
			if (nextCursor === msgCursor) return;
			const arrived = store.readArrivalsSince(msgCursor); msgCursor = nextCursor;
			const bySession = new Map<string, string[]>();
			for (const msg of arrived) {
				if (msg.pending || msg.role === "user") continue;
				const targets = [...collectFileRefTargets([msg.text]), ...(msg.artifacts ?? []).flatMap((a) => (a.path ? [a.path] : []))];
				if (targets.length) { const k = readingKey(msg.issueId ?? null); bySession.set(k, [...(bySession.get(k) ?? []), ...targets]); }
			}
			for (const [key, bumped] of bySession) {
				if (key !== sessionRef.current) { bumpReadingTabs(key, bumped, isSameArtifactTarget); continue; }
				const openIds = paneStateRef.current.tabs;
				if (openIds.length) setTabRegistry((prev) => {
					let changed = false; const next = { ...prev };
					for (const oid of openIds) { const cur = prev[oid]; if (cur?.path && bumped.some((p) => isSameArtifactTarget(cur.path, p))) { next[oid] = { ...cur, refreshNonce: (cur.refreshNonce ?? 0) + 1 }; changed = true; } }
					return changed ? (tabRegistryRef.current = next) : prev;
				});
			}
		});
	}, [store]);
	useEffect(() => {
		if (viewportOverride !== undefined || typeof window === "undefined") return;
		let frame: number | null = null;
		const onResize = () => {
			if (frame !== null) return;
			frame = requestAnimationFrame(() => { frame = null; setMeasuredWidth(getViewportWidth()); });
		};
		const off = listenWindow("resize", onResize);
		return () => { off(); if (frame !== null) cancelAnimationFrame(frame); };
	}, [viewportOverride]);
	useEffect(() => () => { activeDragRef.current?.cleanup(); }, []);
	useLayoutEffect(() => {
		mobilePreview.current = null;
		setCollaborationOpen(false); setChatOverlayOpen(false); setChatExpanded(false);
	}, [session, activeNav, closeOverlaysSeq]);
	const narrow = breakpointOf(width) === "narrow";
	const isStandaloneMainDesktop = !phone && !hasCustomStage && !selectedIssueId && Boolean(standaloneMainChatPanel);
	const stageChatNav = !phone && hasCustomStage && chatPanel && (activeNav === "board" || activeNav === "artifacts") ? activeNav : null;
	const hasStageChat = stageChatNav !== null;
	const [resumeStageMain, setResumeStageMain] = useState(false);
	useLayoutEffect(() => setResumeStageMain(false), [stageChatNav, contextIssueId]);
	const [collapsedStages, setCollapsedStages] = useState(() => ({
		board: readLocal("leaf.stage-chat-collapsed.board") === "1",
		artifacts: readLocal("leaf.stage-chat-collapsed.artifacts") === "1",
	}));
	// Leave about 680px for the board beside the folded rail and default dock.
	const boardChatOverlay = hasStageChat && activeNav === "board" && width < 1100;
	const keepStageChatDocked = hasStageChat && !boardChatOverlay;
	// The fixed drawer sits outside grid flow. Keep the main conversation beside it, even with a pinned rail.
	const drawerWidth = isStandaloneMainDesktop && collaborationOpen ? COLLABORATION_DRAWER_WIDTH : 0;
	const noIssueChat = (!hasStageChat && hasCustomStage) || isStandaloneMainDesktop || isSelectedIssueNotFound;
	const foldForDrawer = drawerWidth > 0 && width - railWidth - drawerWidth < CHAT_MIN_WIDTH;
	const effectiveRailFolded = !phone && (foldForDrawer || (narrow ? !paneState.railPinned : manualRailCollapsed));
	const dockRailWidth = effectiveRailFolded ? FOLDED_RAIL_WIDTH : clampRailWidth(railWidth, width, chatWidth);
	const isChatOverlay = boardChatOverlay || (!phone && !hasCustomStage && !noIssueChat && width - dockRailWidth < DOCK_OVERLAY_MAX_WIDTH - FOLDED_RAIL_WIDTH);
	const canExpandChat = desktopIssue && !noIssueChat && !isChatOverlay;
	const isChatCollapsed = stageChatNav ? !isChatOverlay && collapsedStages[stageChatNav] : Boolean(workspace?.fullscreen);
	const isChatFull = canExpandChat && chatExpanded && !isChatCollapsed;
	const overlay = isChatOverlay && chatOverlayOpen && !isChatCollapsed;
	useEffect(() => { if (!isChatOverlay) setChatOverlayOpen(false); }, [isChatOverlay]);
	useEffect(() => { if (!canExpandChat) setChatExpanded(false); }, [canExpandChat]);
	// Compute the rail constraint against the dock even when fullscreen masks it.
	const railWidthPx = !effectiveRailFolded && (noIssueChat || isChatOverlay || isChatFull) ? clampRailWidth(railWidth, width, 0) : dockRailWidth;
	const effectiveChatWidth = phone || noIssueChat || isChatOverlay || isChatCollapsed || isChatFull ? 0 : clampChatWidth(chatWidth, width, railWidthPx);
	const stageW = width - railWidthPx - effectiveChatWidth - drawerWidth;
	const canSplitArtifact = !desktopIssue && !phone && !hasCustomStage && !isChatOverlay && stageW >= STAGE_SPLIT_MIN_WIDTH;
	const canToggleDominant = Boolean(workspace) || canSplitArtifact;
	const setFullscreen = useCallback((fullscreen: boolean) => {
		setChatOverlayOpen(!fullscreen && isChatOverlay);
		if (fullscreen) setChatExpanded(false);
		if (stageChatNav) {
			if (isChatOverlay) return;
			setCollapsedStages(prev => ({ ...prev, [stageChatNav]: fullscreen }));
			saveLocal(`leaf.stage-chat-collapsed.${stageChatNav}`, fullscreen ? "1" : "");
			return;
		}
		setPaneState(prev => prev.workspace && prev.workspace.fullscreen !== fullscreen ?
			{ ...prev, workspace: { ...prev.workspace, fullscreen } } : prev);
	}, [isChatOverlay, stageChatNav]);
	const toggleChatExpand = useCallback(() => {
		if (!canExpandChat) return;
		setChatExpanded((prev) => {
			const next = !prev;
			if (next) setFullscreen(false);
			return next;
		});
	}, [canExpandChat, setFullscreen]);
	const resetToThreePane = useCallback(() => setPaneState(prev => prev.workspace
		? withWorkspace(prev, selectTab(prev.workspace, "issue"))
		: { ...prev, mode: "three_pane", tabs: [], active: null }), []);
	// A preview opened on the phone owns one history entry, even across a landscape resize.
	useLayoutEffect(() => {
		if (compactPane !== "artifacts" || !session) return;
		if (paneState.workspace ? paneState.active : paneState.mode !== "three_pane") { mobilePreview.current = paneState; return; }
		if (!mobilePreview.current) return;
		setCompactPane(prevMobilePaneRef.current);
		if (window.history.state?.leafMobileArtifact) window.history.back();
	}, [compactPane, paneState, session, setCompactPane]);
	useEffect(() => listenWindow("popstate", event => {
		if (event.state?.leafMobileArtifact && mobilePreview.current) {
			const preview = mobilePreview.current;
			setPaneState(prev => prev.workspace && preview.active ? withWorkspace(prev, selectTab(prev.workspace, preview.active)) : preview);
			setCompactPane("artifacts");
		} else if (compactPaneRef.current === "artifacts") {
			setCompactPane(prevMobilePaneRef.current); resetToThreePane();
		}
	}), [resetToThreePane, setCompactPane]);
	const chatRef = useRef<HTMLElement>(null), chatToggle = useRef<HTMLButtonElement>(null);
	const previousChat = useRef({ overlay, isChatCollapsed });
	useLayoutEffect(() => {
		const prev = previousChat.current, chat = chatRef.current;
		previousChat.current = { overlay, isChatCollapsed };
		if (hasOpenNativeDialog(chat)) return;
		if (overlay || (prev.isChatCollapsed && !isChatOverlay)) {
			chat?.querySelector<HTMLElement>("textarea:enabled, input:enabled:not([type=hidden])")?.focus();
			if (!chat?.contains(document.activeElement)) chat?.focus();
		} else if (isChatCollapsed || prev.overlay) chatToggle.current?.focus();
	}, [overlay, isChatCollapsed]);
	useEffect(() => listenWindow("keydown", event => {
		if (event.key !== "Escape" && !(overlay && event.key === "Tab")) return;
		if (event.defaultPrevented || isImeComposing(event) || collaborationOpen || hasOpenNativeDialog(chatRef.current)) return;
		if (event.key === "Tab") return trapTabFocus(chatRef.current, event);
		if (document.querySelector("[data-portal-popover],[data-issue-more-menu],[data-ref-autocomplete],[data-inline-ref-menu]")) return;
		if (overlay) { event.preventDefault(); setChatOverlayOpen(false); return; }
		if (document.querySelector("[data-dragging-tab]")) return;
		if (isChatCollapsed) { event.preventDefault(); setFullscreen(false); return; }
		if (isEditableTarget(event.target)) {
			event.preventDefault();
			if (event.target instanceof HTMLElement) event.target.blur();
			return;
		}
		if (isChatFull) { event.preventDefault(); setChatExpanded(false); return; }
		if (phone && paneState.mode !== "three_pane") { resetToThreePane(); return; }
		if (workspace) {
			if (!leaves(workspace.root).some(p => p.activeTab === "issue")) { event.preventDefault(); resetToThreePane(); }
			return;
		}
		const next = unwindEsc(paneState, "overview", { canSplitArtifact })?.state;
		if (next) { event.preventDefault(); setPaneState(next); }
	}), [phone, paneState, collaborationOpen, overlay, isChatCollapsed, isChatFull, workspace, canSplitArtifact, setFullscreen, resetToThreePane]);
	useLayoutEffect(() => {
		let reveal = false;
		if (pendingVisit) {
			if (pendingVisit.item.id !== selectedIssueId || hasCustomStage) setPendingVisit(undefined);
			else if (openedVisit.current !== pendingVisit.seq) { openedVisit.current = pendingVisit.seq; reveal = true; }
		}
		if (chatRevealSeq && selectedIssueId && !hasCustomStage && openedReveal.current !== chatRevealSeq) { openedReveal.current = chatRevealSeq; reveal = true; }
		if (reveal) { setCollaborationOpen(false); setFullscreen(false); if (phone) resetToThreePane(); }
	}, [phone, pendingVisit, chatRevealSeq, selectedIssueId, hasCustomStage, setFullscreen, resetToThreePane]);
	const selectIssue = useCallback((issueId: string | null, list?: readonly string[], pending?: WireOwnerRailItem) => {
		if (issueId && issueId !== selectedIssueId) markRumIssueSwitch(issueId);
		setClosedDetailEpochState((prev) => ({ issueId, epoch: prev.epoch + 1 }));
		if (!pending) { setChatOverlayOpen(false); setChatExpanded(false); }
		// Returning to an issue resumes reading. Clicking the current reminder again explicitly refocuses it.
		const resume = !phone && issueId !== selectedIssueId;
		setPendingVisit(pending ? { item: pending, seq: ++visitSeq.current, resume } : undefined);
		if (controlledIssueId === undefined) setUncontrolledIssueId(issueId);
		mobileManualSegRef.current = null; mobileAutoChatRef.current = null;
		if (issueId || phone) {
			const openChat = Boolean(phone && issueId && (pending || countIssuePendingReplies(store.getIssueById(issueId), store.getOwnerRailItemById(issueId)) > 0));
			const next = issueId ? (openChat ? "chat" : "main") : "inbox"; prevMobilePaneRef.current = next; setCompactPane(next);
		}
		if (pending) onSelectIssue?.(issueId, list, true); else onSelectIssue?.(issueId, list);
	}, [controlledIssueId, onSelectIssue, phone, selectedIssueId, setCompactPane, store]);
	const navigateWithoutIssue = useCallback((mobilePane: "chat" | "inbox", desktopPane: CompactPane, notify?: () => void) => {
		if (controlledIssueId === undefined) setUncontrolledIssueId(null);
		prevMobilePaneRef.current = mobilePane; setCompactPane(phone ? mobilePane : desktopPane);
		if (phone) resetToThreePane();
		if (notify) notify(); else onSelectIssue?.(null);
	}, [controlledIssueId, onSelectIssue, phone, resetToThreePane, setCompactPane]);
	const mainHistoryOpen = Boolean(mainChatHistoryOpen || chatHistoryOpen);
	const selectMainChat = useCallback(() => {
		if (mainHistoryOpen) saveView("main", { chat: "bottom" });
		setChatHistoryOpen(false); setMainHistoryResetSeq((n) => n + 1);
		navigateWithoutIssue("chat", "main", onSelectMainChat);
	}, [mainHistoryOpen, navigateWithoutIssue, onSelectMainChat]);
	const mobileBackToInbox = useCallback(() => navigateWithoutIssue("inbox", "inbox"), [navigateWithoutIssue]);
	const setMobileSegment = useCallback((seg: "detail" | "chat") => {
		if (selectedIssueId) mobileManualSegRef.current = selectedIssueId;
		if (seg === "detail") setClosedDetailEpochState((prev) => ({ issueId: selectedIssueId, epoch: prev.epoch + 1 }));
		const next = seg === "chat" ? "chat" : "main";
		prevMobilePaneRef.current = next; setCompactPane(next);
		if (phone && compactPaneRef.current === "artifacts") { resetToThreePane(); }
	}, [phone, resetToThreePane, selectedIssueId, setCompactPane]);
	const prepareArtifactPane = useCallback(() => {
		if (phone) {
			if (compactPaneRef.current !== "artifacts") {
				try { window.history.pushState({ ...window.history.state, leafMobileArtifact: true }, ""); } catch { /* unavailable */ }
				setCompactPane("artifacts");
			}
			return;
		}
		setChatOverlayOpen(false);
		setChatExpanded(false);
	}, [phone, setCompactPane]);
	const openArtifacts = useCallback((rawTabs: readonly WireArtifactTab[], target?: string) => {
		const deduped = dedupeArtifactTabs([rawTabs]).filter(t => t.id !== "issue");
		if (deduped.length === 0) return;
		artifactOpenerRef.current = captureArtifactOpener(artifactOpenerRef.current, deduped[0], artifactsPaneRef.current);
		prepareArtifactPane();
		const currentOpenIds = paneStateRef.current.tabs, nextRegistry: Record<string, WireArtifactTab> = { ...tabRegistryRef.current };
		const lookupTab = (id: string) => nextRegistry[id] ?? derivedIssueTabsRef.current.find((t) => t.id === id);
		const resolvedTabs: WireArtifactTab[] = [], seenResolvedIds = new Set<string>();
		deduped.forEach((tab, idx) => {
			const normPath = tab.path ? normalizeArtifactPath(tab.path) : undefined;
			const knownDerived = normPath ? derivedIssueTabsRef.current.find((t) => isSameArtifactTarget(t.path, normPath)) : undefined;
			const matchedId = normPath ? currentOpenIds.find((oid) => isSameArtifactTarget(lookupTab(oid)?.path, normPath)) : undefined;
			const resolvedId = matchedId ?? knownDerived?.id ?? tab.id, prevTab = nextRegistry[resolvedId], resolvedPath = knownDerived?.path ?? normPath;
			const updatedAt = Math.max(tab.updatedAt ?? 0, knownDerived?.updatedAt ?? 0, prevTab?.updatedAt ?? 0) || undefined;
			// A repeat card click explicitly refreshes the focused preview. Following a link
			// into another split or switching tabs keeps that document's live state.
			const layout = paneStateRef.current.workspace;
			const repeat = !layout || leaves(layout.root).some(p => p.id === layout.focused && p.activeTab === resolvedId);
			const refreshNonce = idx === 0 && repeat ? nextArtifactRefreshNonce(openedArtifactPathsRef.current, resolvedPath ?? resolvedId, resolvedPath, Boolean(matchedId), prevTab?.refreshNonce) : prevTab?.refreshNonce;
			const finalTab: WireArtifactTab = { ...tab, ...knownDerived, id: resolvedId, ...(resolvedPath ? { path: resolvedPath } : {}), ...(updatedAt ? { updatedAt } : {}), ...(refreshNonce ? { refreshNonce } : {}) };
			nextRegistry[finalTab.id] = finalTab;
			if (!seenResolvedIds.has(finalTab.id)) { seenResolvedIds.add(finalTab.id); resolvedTabs.push(finalTab); }
		});
		tabRegistryRef.current = nextRegistry; setTabRegistry(nextRegistry);
		setPaneState((prev) => {
			if (prev.workspace) {
				const ids = [...new Set([...prev.tabs, ...resolvedTabs.map(t => t.id)])];
				const layout = reconcileWorkspace(prev.workspace, ids);
				return withWorkspace(prev, selectTab(layout, resolvedTabs[0]!.id, target ?? layout.focused), ids);
			}
			let next = prev;
			for (const t of resolvedTabs) next = openArtifact(next, t.id);
			const nextMode = prev.mode === "dominant" ? "dominant" : next.mode;
			return { ...next, mode: nextMode, active: resolvedTabs[0]!.id };
		});
	}, [prepareArtifactPane]);
	useLayoutEffect(() => {
		if (!artifactOpenRequest || artifactOpenRequest.issueId !== selectedIssueId) return;
		const { path } = artifactOpenRequest;
		const target = resolveRefAction(path, "route");
		const tab = derivedIssueTabs.find(candidate => isSameArtifactTarget(candidate.path, path))
			?? (target?.kind === "artifact" ? target.tab : null);
		// A route transition can render one pass before the selected issue's
		// artifact projection arrives. Keep the request until it can be opened.
		if (!tab) return;
		openArtifacts([tab]);
		onArtifactOpenRequestHandled?.();
	}, [artifactOpenRequest, selectedIssueId, derivedIssueTabs, openArtifacts, onArtifactOpenRequestHandled]);
	const openArtifactTab = useCallback((tab: WireArtifactTab) => { openArtifacts([tab]); }, [openArtifacts]);
	const openRef = useCallback((refTarget: string) => { openRefTarget(refTarget, { selectIssue, openArtifacts }); }, [selectIssue, openArtifacts]);
	const activateArtifactTab = useCallback((id: string) => {
		setChatExpanded(false);
		setPaneState(prev => prev.workspace
			? withWorkspace(prev, selectTab(prev.workspace, id)) : activateArtifact(prev, id));
	}, []);
	const closeArtifactTab = useCallback((id: string) => setPaneState(prev => !prev.workspace ? closeArtifact(prev, id)
		: nativeIds.has(id) ? prev : withWorkspace(prev, removeTab(prev.workspace, id), prev.tabs.filter(t => t !== id))), [nativeIds]);
	const closeAllArtifacts = resetToThreePane;
	const toggleDominantMode = useCallback(() => {
		if (paneStateRef.current.workspace) setFullscreen(!paneStateRef.current.workspace.fullscreen);
		else setPaneState(toggleDominant);
	}, [setFullscreen]);
	const returnToIssue = useCallback(() => {
		if (canSplitArtifact) setPaneState(prev => ({ ...prev, mode: "four_pane" }));
		else resetToThreePane();
	}, [canSplitArtifact, resetToThreePane]);
	const toggleRailPin = useCallback(() => {
		if (breakpointOf(width) !== "narrow") writeUi("railCollapsed", !readUi("railCollapsed"));
		else setPaneState(prev => pinRail(prev, width, !prev.railPinned));
	}, [width]);
	const maxArtifactRatio = canSplitArtifact ? maxArtifactSplitRatio(stageW) : ARTIFACT_RATIO_MAX;
	const currentArtifactRatio = Math.min(artifactRatio ?? 0.5, maxArtifactRatio);
	const openCollaboration = useCallback(() => setCollaborationOpen(true), []), closeCollaboration = useCallback(() => setCollaborationOpen(false), []);
	const collaborationTrigger = useMemo(() => <WorkbenchCollaborationTrigger selectedIssueId={selectedIssueId} open={collaborationOpen} onClick={openCollaboration} store={store} />, [selectedIssueId, collaborationOpen, openCollaboration, store]);
	useLayoutEffect(() => { if (session && !phone) savePane(session, paneState, artifactTabs); }, [session, phone, paneState, artifactTabs]);
	const activeArtifactTab = useMemo<WireArtifactTab | null>(() => {
		return artifactTabs.find((t) => t.id === paneState.active) ?? null;
	}, [artifactTabs, paneState.active]);
	const artifactsVisible = !isSelectedIssueNotFound && Boolean(activeArtifactTab);
	const isIssueVisibleInStage = !hasCustomStage && !overlay && !isChatFull && (!workspace || leaves(workspace.root).some(p => p.activeTab === "issue"));
	const visiblePane: CompactPane = hasCustomStage ? "main" : !phone ? compactPane
		: isSelectedIssueNotFound && compactPane === "chat" ? "main"
		: compactPane === "artifacts" ? (artifactsVisible ? "artifacts" : (selectedIssueId ? "main" : prevMobilePaneRef.current))
		: !selectedIssueId && compactPane === "main" ? "inbox" : compactPane;
	const artifactsOpen = !hasCustomStage && !overlay && !isChatFull && artifactsVisible && (!phone || visiblePane === "artifacts");
	const isDominant = !desktopIssue && artifactsVisible && (paneState.mode === "dominant" || !canSplitArtifact) && !phone;
	const prevArtifactsFocusRef = useRef({ open: artifactsOpen, dominant: isDominant, session });
	useLayoutEffect(() => {
		const prev = prevArtifactsFocusRef.current;
		prevArtifactsFocusRef.current = { open: artifactsOpen, dominant: isDominant, session };
		if (prev.session !== session || hasCustomStage) { artifactOpenerRef.current = { el: null, target: null }; return; }
		if (prev.open && !artifactsOpen) {
			const snap = artifactOpenerRef.current;
			artifactOpenerRef.current = { el: null, target: null };
			restoreArtifactOpenerFocus(snap, [mainPaneRef.current, chatRef.current], artifactsPaneRef.current);
		} else if (prev.open && artifactsOpen && prev.dominant && !isDominant && (!document.activeElement || document.activeElement === document.body)) {
			artifactsPaneRef.current?.querySelector<HTMLElement>('[data-dominant-toggle], [role="tab"][aria-selected="true"], [data-artifacts-close], [data-artifact-close-all]')?.focus({ preventScroll: true });
		}
	}, [artifactsOpen, hasCustomStage, isDominant, session]);
	const collapseChatOverlay = useCallback(() => setChatOverlayOpen(false), []);
	const collapseDesktopChat = useCallback(() => setFullscreen(true), [setFullscreen]);
	const mobileArtifact = phone && artifactsOpen && !!selectedIssueId;
	const revealChat = useCallback(() => {
		if (isStandaloneMainDesktop && isDominant) returnToIssue();
		else if (phone) setMobileSegment("chat");
		else setFullscreen(false);
	}, [isStandaloneMainDesktop, isDominant, returnToIssue, phone, setFullscreen, setMobileSegment]);
	const expectedDraftKey = contextIssueId ? draftKeyForIssue(contextIssueId) : draftKeyForThread();
	const stageDraftKey = hasStageChat && (isChatCollapsed || (isChatOverlay && !overlay))
		? resumeStageMain ? draftKeyForThread() : expectedDraftKey : null;
	const stageDraft = useSyncExternalStore(
		useCallback(notify => stageDraftKey ? subscribeDraftState(stageDraftKey, notify) : () => {}, [stageDraftKey]),
		() => {
			if (!stageDraftKey) return false;
			const draft = readDraftState(stageDraftKey);
			return Boolean(draft.text.trim() || draft.quote);
		}, () => false);
	const draftPending = hasStageChat ? stageDraft : unseenDraftInjected;
	const chatReopenTrigger = isChatCollapsed || (isChatOverlay && !overlay) || mobileArtifact ?
		<button ref={chatToggle} type="button" data-chat-reopen={hasStageChat || isChatCollapsed || mobileArtifact ? "" : undefined} data-chat-overlay-toggle={isChatOverlay ? "" : undefined}
			aria-haspopup={isChatOverlay ? "dialog" : undefined} data-chat-draft-pending={draftPending ? "true" : undefined}
			aria-label={draftPending ? "展开对话栏（草稿已更新）" : "展开对话栏"} title="展开对话栏" onClick={revealChat}
			className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-pill border border-edge bg-sheet px-2.5 text-[12px] font-medium whitespace-nowrap text-ink shadow-xs transition-colors hover:bg-well">
			<MessagesSquare className="size-3.5 text-accent" aria-hidden="true" /><span>{isChatOverlay || desktopIssue ? "对话" : "展开对话"}</span>
			{draftPending && <span data-chat-draft-dot="" className="size-1.5 rounded-pill bg-accent" aria-hidden="true" />}
		</button> : null;
	const mobileSegment: "detail" | "chat" = compactPane === "chat" ? "chat" : "detail";
	const visibleMode = isDominant ? "dominant" : paneState.mode;
	const ctx: WorkbenchPaneContext = {
		selectedIssueId: contextIssueId, selectedIssue, paneState: visibleMode === paneState.mode ? paneState : { ...paneState, mode: visibleMode }, artifactTabs, artifactOverviewTabs: derivedIssueTabs, artifactHistoryTabs: historicalIssueTabs, activeArtifactTab, artifactsOpen, railFolded: effectiveRailFolded, canToggleDominant,
		pendingVisit: pendingVisit?.item.id === selectedIssueId ? pendingVisit : undefined, isMobile: phone, mobileSegment, setMobileSegment, mobileBackToInbox,
		onCollapseDock: isChatOverlay ? collapseChatOverlay : (!phone && !isStandaloneMainDesktop ? collapseDesktopChat : undefined),
		chatExpanded: isChatFull, onToggleChatExpand: canExpandChat ? toggleChatExpand : undefined,
		stageChat: stageChatNav ? { nav: stageChatNav, resumeMain: resumeStageMain, setResumeMain: setResumeStageMain } : undefined,
		collaborationTrigger, openCollaboration, chatReopenTrigger,
		inboxOrder, selectIssue, openArtifactTab, openArtifacts, openRef, activateArtifactTab, closeArtifactTab, closeAllArtifacts, toggleDominantMode, returnToIssue, toggleRailPin,
		mainHistoryResetSeq, onMainHistoryChange: setChatHistoryOpen,
	};
	const previewBeforeChat = isStandaloneMainDesktop && artifactsVisible && !isDominant;
	const columns = (rail: number, chat: number, ratio: number) => {
		if (phone) return undefined;
		if (isChatFull) return `${rail}px minmax(0, 1fr)`;
		if (hasCustomStage || isSelectedIssueNotFound) {
			return keepStageChatDocked && !isChatCollapsed ? `${rail}px minmax(0, 1fr) ${chat}px` : `${rail}px minmax(0, 1fr)`;
		}
		if (isStandaloneMainDesktop) {
			if (!artifactsVisible) {
				const drawerColumn = drawerWidth ? ` ${drawerWidth}px` : "";
				return `${rail}px minmax(0, 1fr)${drawerColumn}`;
			}
			if (isDominant) return `${rail}px 0px minmax(0, 1fr)${drawerWidth ? ` ${drawerWidth}px` : ""}`;
			const primary = `minmax(0px, ${Math.round((1 - ratio) * 1000)}fr)`;
			const preview = `minmax(0px, ${Math.round(ratio * 1000)}fr)`;
			const tracks = `${preview} ${primary}`;
			return `${rail}px ${tracks}${drawerWidth ? ` ${drawerWidth}px` : ""}`;
		}
		return `${rail}px minmax(0, 1fr)${chat ? ` ${chat}px` : ""}`;
	};
	const gridStyle: CSSProperties | undefined = phone ? undefined : { gridTemplateColumns: columns(railWidthPx, effectiveChatWidth, currentArtifactRatio) };
	const startHorizontalDrag = (
		kind: "rail" | "artifact" | "chat", ev: ReactPointerEvent<HTMLDivElement>, start: number,
		resolve: (dx: number) => number, commit: (value: number) => void,
	) => {
		const shell = shellRef.current;
		if (!shell || ev.button > 0 || activeDragRef.current) return;
		ev.preventDefault();
		const { currentTarget: target, pointerId, clientX: startX } = ev;
		const stages = [mainPaneRef.current, artifactsPaneRef.current, chatRef.current].filter((node): node is HTMLElement => node !== null);
		const pointerEvents = stages.map(node => node.style.pointerEvents);
		const original = shell.style.gridTemplateColumns;
		let latest = start, frame: number | null = null;
		const preview = () => {
			frame = null;
			if (kind === "rail") setRailDragFolded(latest === FOLDED_RAIL_WIDTH);
			shell.style.gridTemplateColumns = columns(kind === "rail" ? latest : railWidthPx,
				kind === "chat" ? latest : effectiveChatWidth, kind === "artifact" ? latest : currentArtifactRatio) ?? original;
		};
		const onMove = (event: PointerEvent) => {
			if (event.pointerId !== pointerId || !Number.isFinite(event.clientX)) return;
			const next = event.clientX === startX ? start : resolve(event.clientX - startX);
			if (latest === next) return;
			latest = next;
			if (frame !== null) return;
			if (typeof requestAnimationFrame === "function") frame = requestAnimationFrame(preview);
			else preview();
		};
		const finish = (save: boolean) => {
			if (frame !== null) cancelAnimationFrame(frame);
			if (save) preview();
			else shell.style.gridTemplateColumns = original;
			for (const off of offs) off();
			try { target.releasePointerCapture?.(pointerId); } catch { /* Capture was lost. */ }
			delete shell.dataset.resizing;
			stages.forEach((node, index) => { node.style.pointerEvents = pointerEvents[index]!; });
			activeDragRef.current = null;
			setActiveResizer(null); setRailDragFolded(false);
		};
		const cleanup = () => finish(false);
		const onEnd = (event: PointerEvent) => {
			if (event.pointerId !== pointerId) return;
			const save = event.type === "pointerup" && latest !== start;
			finish(save);
			if (save) commit(latest);
		};
		const offs = [listenWindow("pointermove", onMove), listenWindow("pointerup", onEnd), listenWindow("pointercancel", onEnd), listenWindow("blur", cleanup)];
		try { target.setPointerCapture?.(pointerId); } catch { /* Window listeners still handle the drag. */ }
		shell.dataset.resizing = "true";
		for (const node of stages) node.style.pointerEvents = "none";
		setActiveResizer(kind);
		activeDragRef.current = { pointerId, cleanup };
	};
	// Snap the pointer position before applying viewport limits. A clamped edge
	// near the default must not overwrite a wider saved preference.
	const snap = (value: number, target: number, scale = 1) => Math.abs(value - target) * scale <= 8 ? target : value;
	const handleChatResizerDown = (ev: ReactPointerEvent<HTMLDivElement>) => startHorizontalDrag("chat", ev, effectiveChatWidth,
		dx => clampChatWidth(snap(effectiveChatWidth - dx, CHAT_DEFAULT_WIDTH), width, railWidthPx), value => { setChatWidth(value); writeStoredChatWidth(value); });
	const handleRailResizerDown = (ev: ReactPointerEvent<HTMLDivElement>) => startHorizontalDrag("rail", ev, railWidthPx,
		dx => railWidthPx + dx < RAIL_COLLAPSE_THRESHOLD ? FOLDED_RAIL_WIDTH : clampRailWidth(snap(railWidthPx + dx, OPEN_RAIL_WIDTH), width, effectiveChatWidth),
		value => { if (value === FOLDED_RAIL_WIDTH) return toggleRailPin(); setRailWidth(value); writeStoredRailWidth(value); });
	const handleArtifactResizerDown = (ev: ReactPointerEvent<HTMLDivElement>) => startHorizontalDrag("artifact", ev, currentArtifactRatio,
		dx => clampArtifactRatio(snap(currentArtifactRatio + (previewBeforeChat ? dx : -dx) / stageW, 0.5, stageW), maxArtifactRatio),
		value => { setArtifactRatio(value); writeStoredArtifactRatio(value); });
	const artifactsPaneHidden = hasCustomStage || !artifactsVisible || (phone && visiblePane !== "artifacts");
	const modalCollab = collaborationOpen && (phone || narrow || Boolean(selectedIssueId));
	const railActiveNav = hasCustomStage && (!activeNav || activeNav === "overview" || activeNav === "chat") ? null : activeNav;
	const chatPaneVisible = !noIssueChat && !isChatCollapsed && (phone ? visiblePane === "chat" : !isChatOverlay || chatOverlayOpen);
	const closedDetailAutoReadActive = shouldAutoReadClosedDetail(
		!noIssueChat && isIssueVisibleInStage && !modalCollab && (!phone || visiblePane === "main"),
		selectedIssueId,
		selectedIssue,
		selectedRailItem,
	);
	useLayoutEffect(() => setUnseenDraftInjected(false), [session]);
	const chatActuallyVisible = isStandaloneMainDesktop ? !isDominant : chatPaneVisible;
	useEffect(() => { if (chatActuallyVisible) setUnseenDraftInjected(false); }, [chatActuallyVisible, artifactsOpen, artifactsVisible, selectedIssueId]);
	useEffect(() => subscribeDraftInjection((injectedKey, result) => {
		if (chatActuallyVisible || injectedKey !== expectedDraftKey) return;
		if (hasCustomStage) {
			if (hasStageChat) {
				setResumeStageMain(false);
				if (result.quote) revealChat();
			}
			return;
		}
		// Explicit quotes start a reply. Keep the report in place for consecutive option picks.
		if ((result.quote && (selectedIssueId || isDominant)) || (isChatCollapsed && !artifactsOpen)) { revealChat(); return; }
		if (artifactsOpen || isChatOverlay) setUnseenDraftInjected(true);
		if (!result.quote && result.status !== "appended_after_user_edit") showToast({ message: result.status === "removed" ? "已从对话草稿移除" : isChatOverlay ? "已加入对话草稿，点击「对话」查看" : "已加入对话草稿，返回对话可发送", tone: result.status === "removed" ? "neutral" : "ok" });
	}), [hasCustomStage, hasStageChat, chatActuallyVisible, artifactsOpen, artifactsVisible, expectedDraftKey, isChatCollapsed, isChatOverlay, chatOverlayOpen, phone, selectedIssueId, isDominant, revealChat]);
	const macOverlay = !phone && isMacOsTauriDesktop(), macDrag = macOverlay ? "" : undefined;
	useLayoutEffect(() => {
		const shell = shellRef.current;
		if (!shell) return;
		return observeWorkbenchTopBand(shell, macOverlay, !phone);
	}, [macOverlay, phone]);
	return (<>
		<OfflineBanner store={store} />
		{closedDetailAutoReadActive && selectedIssueId && (
			<ClosedDetailAutoReadObserver
				issueId={selectedIssueId}
				issue={selectedIssue}
				railItem={selectedRailItem}
				store={store}
				selectionEpoch={closedDetailEpochState.epoch}
				tracker={closedDetailAutoReadTrackerRef.current}
			/>
		)}
		<div
			ref={shellRef}
			tabIndex={-1}
			data-workbench-shell=""
			data-layout={visibleMode}
			data-artifacts-open={artifactsOpen ? "true" : "false"}
			data-chat-mode={isChatFull ? "full" : isChatCollapsed ? "collapsed" : "dock"}
			data-mobile-stack={phone ? "true" : "false"}
			data-rail-folded={effectiveRailFolded || railDragFolded ? "true" : "false"}
			data-chat-overlay={isChatOverlay ? "true" : "false"}
			data-compact-pane={visiblePane}
			style={gridStyle}
			className="workbench-grid relative w-full max-w-full min-h-0 min-w-0 flex-1 overflow-hidden
				md:[&_[data-board-page]]:pt-0 md:[&_[data-kanban-toolbar]]:pt-3 sm:md:[&_[data-kanban-toolbar]]:pt-4
				md:[&_[data-settings-page]>div]:pt-0 md:[&_[data-settings-page]>div>header]:pt-6 sm:md:[&_[data-settings-page]>div>header]:pt-8
				md:[&_[data-resources-pane]]:pt-0 md:[&_[data-resources-pane]>div>header]:pt-4
				max-lg:[&_[data-chat-page-shell]]:flex-col max-lg:[&_[data-chat-page-shell]:has(>[data-branch-view=chat])>div]:flex
				max-lg:[&_[data-chat-page-shell]:has(>[data-branch-view=chat])>div]:flex-1 max-lg:[&_[data-chat-page-shell]:has(>[data-branch-view=chat])>[data-chat-artifacts-pane]]:hidden">
			<ToastHost dockWidth={effectiveChatWidth} />
			{!(phone && hasCustomStage) && <aside data-pane="inbox"
				inert={overlay || modalCollab || (phone && visiblePane !== "inbox") || undefined}
				className="relative flex min-h-0 min-w-0 flex-col">
				<div className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden">
					<HintScope value={!phone || visiblePane === "inbox"}>
						<InboxRail onIssueIntent={onIssueIntent} selectedIssueId={selectedIssueId} onSelectIssue={selectIssue}
							onSelectPending={(item, list) => selectIssue(item.id, list, item)} onSelectMainChat={selectMainChat}
							mainChatVisible={!hasCustomStage && (!phone || visiblePane === "chat")} mainChatHistoryOpen={mainHistoryOpen} mainChatReadManaged={mainChatReadManaged}
							onCreateIssue={onCreateIssue} onOrderChange={handleInboxOrderChange}
							onOpenKanban={onOpenKanban} onOpenArtifacts={onOpenArtifacts}
							onOpenSettings={onOpenSettings} onOpenSearch={onOpenSearch} activeNav={railActiveNav}
							collapsed={effectiveRailFolded || railDragFolded} onToggleCollapse={!phone ? toggleRailPin : undefined} mobileRoot={phone} hideMobileHeader={hideMobileHeader} store={store} />
					</HintScope>
				</div>
				{!phone && !effectiveRailFolded && <PaneResizer
					label="调整侧栏宽度" min={RAIL_MIN_WIDTH} max={RAIL_MAX_WIDTH} now={railWidthPx} active={activeResizer === "rail"} edge="end"
					dataAttr={{ "data-rail-resizer": "" }} onPointerDown={handleRailResizerDown}
					onStep={(d) => { const n = d === "min" ? RAIL_MIN_WIDTH : clampRailWidth(d === "max" ? RAIL_MAX_WIDTH : railWidthPx + d * 16, width, effectiveChatWidth); if (n !== railWidthPx) { setRailWidth(n); writeStoredRailWidth(n); } }}
					onReset={() => { setRailWidth(OPEN_RAIL_WIDTH); writeStoredRailWidth(OPEN_RAIL_WIDTH); }}
				/>}
			</aside>}
			<main
				ref={mainPaneRef}
				tabIndex={-1}
				data-pane="main" data-visible-issue-id={isIssueVisibleInStage && !phone && issueDetailPanel ? selectedIssueId : undefined}
				style={previewBeforeChat ? { gridColumn: 3 } : undefined}
				data-collaboration-open={drawerWidth ? "true" : undefined}
				inert={overlay || modalCollab || isDominant || isChatFull || (phone && visiblePane !== "main") || undefined}
				aria-hidden={isDominant || isChatFull || (phone && visiblePane !== "main") || undefined}
				className={isChatFull ? "hidden" : "relative flex min-h-0 min-w-0 flex-col overflow-hidden outline-none"}>
				{hasCustomStage ? typeof stageContent !== "function" && chatReopenTrigger &&
					<div data-tauri-drag-region={macDrag} className="flex shrink-0 items-center gap-1 self-end p-2">{collaborationTrigger}{chatReopenTrigger}</div>
					: !desktopIssue && chatReopenTrigger && !artifactsHasChrome && !artifactsVisible && <div data-tauri-drag-region={macDrag} className="shrink-0 self-end p-2">{chatReopenTrigger}</div>}
				<div
					key={historyKey}
					className={cx(isDominant && "invisible pointer-events-none", "flex h-full min-h-0 min-w-0 flex-1 flex-col")}>
					{hasCustomStage ? resolveSlot(stageContent, ctx) : workspace && selectedIssueId ?
						<WorkspaceStage key={selectedIssueId} layout={workspace} onChange={updateWorkspace} store={store}
							issueId={selectedIssueId} issue={selectedIssue} tabs={artifactTabs} nativeIds={nativeIds}
							onCloseTab={closeArtifactTab} toggleFullscreen={toggleDominantMode}
							windowControls={chatReopenTrigger && <>{collaborationTrigger}{chatReopenTrigger}</>}
							issuePanel={resolveSlot(issueDetailPanel, ctx)}
							renderArtifact={(tab, visible, target) => resolveSlot(artifactsPanel, {
								...ctx, artifactTabs: [tab], activeArtifactTab: tab, artifactsOpen: visible && artifactsOpen && !modalCollab,
								openArtifactTab: tab => openArtifacts([tab], target),
								openRef: ref => openRefTarget(ref, { selectIssue, openArtifacts: tabs => openArtifacts(tabs, target) }),
							})} /> : selectedIssueId ? resolveSlot(issueDetailPanel, ctx) : isStandaloneMainDesktop ? <HintScope value={!isDominant}>{resolveSlot(standaloneMainChatPanel, ctx)}</HintScope> : overviewPanel !== undefined ? resolveSlot(overviewPanel, ctx) : null}
				</div>
			</main>
			{!desktopIssue && <section ref={artifactsPaneRef} data-pane="artifacts"
				style={previewBeforeChat ? { gridColumn: 2, borderLeft: 0, borderRight: "1px solid var(--rule)" } : undefined}
				aria-label="交付物工作区" inert={overlay || modalCollab || artifactsPaneHidden || undefined} aria-hidden={artifactsPaneHidden} className={artifactsPaneHidden ? "hidden" : "relative flex min-h-0 min-w-0 flex-col"}>
				{!phone && artifactsVisible && !isDominant && <PaneResizer
					label="调整交付物分栏比例" min={Math.round(ARTIFACT_RATIO_MIN * 100)} max={Math.round(maxArtifactRatio * 100)} now={Math.round(currentArtifactRatio * 100)}
					active={activeResizer === "artifact"} edge={previewBeforeChat ? "end" : "start"} dataAttr={{ "data-artifact-split-resizer": "" }} onPointerDown={handleArtifactResizerDown}
					onStep={(d) => { const n = d === "min" ? ARTIFACT_RATIO_MIN : d === "max" ? maxArtifactRatio : clampArtifactRatio(currentArtifactRatio + d * 0.04, maxArtifactRatio); if (n !== currentArtifactRatio) { setArtifactRatio(n); writeStoredArtifactRatio(n); } }}
					onReset={() => { setArtifactRatio(null); writeStoredArtifactRatio(null); }}
				/>}
				<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
					{!artifactsHasChrome && (isDominant || phone) &&
						<Button variant="ghost" size="sm" data-artifacts-return-issue="" aria-label="返回工单" title="返回工单 (Esc)" onClick={returnToIssue} className="h-9 shrink-0 gap-1 whitespace-nowrap px-2 text-ink"><ArrowLeft className="size-4" aria-hidden="true" />返回工单</Button>}
					<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"><HintScope value={artifactsOpen}>{resolveSlot(artifactsPanel, ctx)}</HintScope></div>
				</div>
			</section>}
			{overlay && <div data-chat-overlay-backdrop="" role="presentation" onClick={collapseChatOverlay} className="absolute inset-0 z-20 bg-scrim" />}
			{!noIssueChat && !isChatCollapsed &&
				<aside ref={chatRef} tabIndex={-1} role={overlay ? "dialog" : undefined} aria-modal={overlay && !collaborationOpen || undefined} aria-label="对话栏" inert={modalCollab || (isChatOverlay && !chatOverlayOpen) || (phone && visiblePane !== "chat") || undefined}
					data-pane="chat" data-chat-overlay={isChatOverlay ? "true" : undefined} data-chat-overlay-open={isChatOverlay ? (chatOverlayOpen ? "true" : "false") : undefined} className={isChatOverlay && !chatOverlayOpen ? "hidden" : "relative flex min-h-0 min-w-0 flex-col"}>
					{!phone && !isChatOverlay && !isChatFull &&
						<PaneResizer label="调整对话栏宽度" min={CHAT_MIN_WIDTH} max={CHAT_MAX_WIDTH} now={effectiveChatWidth} active={activeResizer === "chat"} edge="start" extraClass="chat-dock-resizer" dataAttr={{ "data-chat-dock-resizer": "" }} onPointerDown={handleChatResizerDown}
							onStep={(d) => { const n = d === "min" ? CHAT_MIN_WIDTH : clampChatWidth(d === "max" ? CHAT_MAX_WIDTH : effectiveChatWidth + d * 16, width, railWidthPx); if (n !== effectiveChatWidth) { setChatWidth(n); writeStoredChatWidth(n); } }}
							onReset={() => { setChatWidth(CHAT_DEFAULT_WIDTH); writeStoredChatWidth(CHAT_DEFAULT_WIDTH); }} />}
					<div key={dbEpoch} className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden">
						<HintScope value={chatPaneVisible && !collaborationOpen}>{chatPaneVisible ? resolveSlot(chatPanel, ctx) : null}</HintScope>
					</div>
				</aside>}
			{collaborationOpen && <><ContextualHint kind="blocked" /><Suspense fallback={null}>
				<WorkbenchCollaborationDrawer modal={modalCollab} selectedIssueId={selectedIssueId} onClose={closeCollaboration} onSelectActor={onSelectActor} onSelectIssue={(id) => selectIssue(id)} onOpenConversations={onOpenConversations} onStopActor={onStopActor} store={store} />
			</Suspense></>}
		</div>
	</>);
}
