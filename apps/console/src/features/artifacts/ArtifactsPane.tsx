import { CandidatePromotion } from "./CandidatePromotion.tsx";
import { movePreviewDraftToIssue } from "./preview-draft.ts";
import type { ArtifactTabKind, WireArtifactTab, WireIssueDetail, WireIssueSummary } from "@/core/protocol/types.ts";
import { draftKeyForThread, readDraft, subscribeDraftState } from "@/core/state/drafts.ts";
import { normalizeArtifactPath, collectIssueArtifactTabs, dedupeArtifactTabs, extractDeliverableIssueId, htmlRequestVersion, isDeliverableTabNew } from "@/core/state/issue-artifacts.ts";
import { nextFocusIndex } from "@/core/state/utils.ts";
import { prefetchArtifactHtmlDoc, resolveHtmlArtifactUrl } from "@/data/artifact-html-fetch.ts";
import { markIssueRead } from "@/data/issue-approval.ts";
import type { LiveLaneStore } from "@/data/live-lane.ts";
import { syncStore as defaultSyncStore, useIssueById, useUnreadCutoverAt, type SyncStore } from "@/data/sync-store.ts";
import { Button } from "@/ui/primitives/Button.tsx";
import { useFrameSwapTimeout } from "@/ui/frame/FrameHost.tsx";
import { PortalPopover } from "@/ui/primitives/Tooltip.tsx";
import { usePageVisible } from "@/ui/view-memory.ts";
import { ArrowLeft, ArrowUpRight, Code2, Copy, Database, Download, Ellipsis, ExternalLink, File, FileSpreadsheet, FileText, Film, Globe, History, Image as ImageIcon, Maximize2, Minimize2, RefreshCw, Ticket, X, type LucideIcon } from "lucide-react";
import { createPortal } from "react-dom";
import { WorkspaceHeader } from "@/ui/WorkspaceHeader.ts";
import { useContext, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { artifactPreviewKeys, prefetchArtifactTab, resolveOpenInNewTabUrl } from "./artifact-loader.ts";
import { ArtifactViewer, type ArtifactViewerProps } from "./ArtifactViewer.tsx";

interface ArtifactsPaneProps extends Omit<ArtifactViewerProps, "tab" | "toolbarHost"> {
	issue?: WireIssueSummary | WireIssueDetail; tabs?: readonly WireArtifactTab[]; overviewTabs?: readonly WireArtifactTab[]; historyTabs?: readonly WireArtifactTab[]; activeTabId?: string | null;
	isDominant?: boolean; visible?: boolean; liveLane?: LiveLaneStore;
	isNarrowMobile?: boolean; onOpenTab?: (tab: WireArtifactTab) => void;
	onSelectTab?: (tabId: string) => void; onCloseTab?: (tabId: string) => void; onToggleDominant?: () => void;
	onReturnToIssue?: () => void; onClose?: () => void; onDismissIssue?: (issueId: string) => void;
	onOpenIssue?: (issueId: string) => void;
	collaborationSlot?: ReactNode; headerTrailing?: ReactNode;
}

const ARTIFACT_KIND_ICON: Partial<Record<ArtifactTabKind, LucideIcon>> = {
	html: Globe, image: ImageIcon, img: ImageIcon, video: Film, csv: FileSpreadsheet, binary: File, code: Code2, diff: Code2, record: Database,
};
export function artifactKindIcon(kind: ArtifactTabKind, className = "h-3.5 w-3.5 shrink-0"): ReactNode {
	const Icon = ARTIFACT_KIND_ICON[kind] ?? FileText;
	return <Icon className={className} aria-hidden="true" />;
}

export function ArtifactIssueId({ issueId }: { issueId: string }) {
	return <span data-artifacts-issue-id={issueId} className="shrink-0 font-mono text-caption text-muted num-tabular">{issueId}</span>;
}

const compactActions = [
	["refresh", "刷新预览", RefreshCw], ["copy", "复制内容", Copy], ["download", "下载文件", Download],
] as const;

// Keep enough recent HTML documents for the common six-panel/report workflow.
// The stage still evicts the oldest entry when a seventh document is opened.
export const ARTIFACT_HTML_KEEPALIVE_LIMIT = 6;

// The active viewer owns retries, clipboard feedback and downloads (including generated files).
export function ArtifactOverflow({ host }: { host: HTMLElement }) {
	const anchor = useRef<HTMLButtonElement>(null);
	const [items, setItems] = useState<ReactNode[]>([]);
	const open = items.length > 0;
	const close = () => setItems([]);
	const sync = useCallback(() => {
		setItems(compactActions.flatMap(([action, label, Icon]) => {
			const control = host.querySelector<HTMLElement>(`[data-artifact-${action}]`);
			if (!control) return [];
			// Keep the menu focusable while the viewer reads HTML for the clipboard.
			const disabled = control.matches(":disabled");
			return <button key={action} type="button" role="menuitem" aria-disabled={disabled}
				className="flex h-9 w-full items-center gap-2 rounded-sm px-3 text-meta text-ink hover:bg-hover focus-visible:bg-hover aria-disabled:opacity-60"
				onClick={() => { if (disabled) return; control.click(); if (action !== "copy") close(); }}>
				<Icon className="size-3.5 text-muted" aria-hidden="true" />
				{action === "copy" && control.textContent === "已复制" ? "已复制" : label}
			</button>;
		}));
	}, [host]);
	useLayoutEffect(() => {
		if (!open) return;
		const observer = new MutationObserver(sync);
		observer.observe(host, { subtree: true, childList: true, characterData: true, attributeFilter: ["disabled"] });
		return () => observer.disconnect();
	}, [host, open, sync]);
	return <>
		<Button ref={anchor} size="icon" variant="ghost" data-artifact-more="" aria-label="更多操作" title="更多操作"
			aria-haspopup="menu" aria-expanded={open} className="h-8 w-8" onClick={open ? close : sync}>
			<Ellipsis className="size-4" aria-hidden="true" />
		</Button>
		<PortalPopover open={open} anchorRef={anchor} role="menu" ariaLabel="更多操作" placement="bottom-end"
			estWidth={144} estHeight={118} onClose={close} className="z-50 w-36 rounded-lg border border-rule bg-sheet p-1 shadow-menu">
			{items}
		</PortalPopover>
	</>;
}

/** A tab counts as read only after this version has rendered in a visible preview. */
export function useMarkArtifactRead(tab: WireArtifactTab | null, { issueId, seen, cutover, store, fetchImpl, visible = true }: {
	issueId?: string; seen?: WireIssueSummary["tabSeenAt"]; cutover: number;
	store: SyncStore; fetchImpl?: typeof fetch; visible?: boolean;
}) {
	const pageVisible = usePageVisible(), lastMarked = useRef("");
	const [ready, setReady] = useState("");
	useEffect(() => {
		if (!pageVisible || !visible || !issueId || !tab?.path || !tab.updatedAt) return;
		if (ready !== artifactPreviewKeys(tab).tabKey || !isDeliverableTabNew(tab, seen, cutover)) return;
		const path = normalizeArtifactPath(tab.path), sig = `${issueId}:${path}:${tab.updatedAt}`;
		if (lastMarked.current === sig) return;
		lastMarked.current = sig;
		void markIssueRead(issueId, { tabSeen: { [path]: tab.updatedAt } }, { store, fetchImpl }).catch(() => undefined);
	}, [pageVisible, visible, issueId, tab, ready, seen, cutover, store, fetchImpl]);
	return (loaded: WireArtifactTab) => setReady(artifactPreviewKeys(loaded).tabKey);
}

// Keep mounted HTML tabs in document order. Moving an existing iframe reloads it.
export function ArtifactStage({ tab, tabs, active = true, onContentReady, onRefClick, onHtmlDraft, ...viewer }:
	Omit<ArtifactViewerProps, "issueId"> & { tabs: readonly (WireArtifactTab & { issueId?: string })[] }) {
	const [recent, setRecent] = useState<string[]>([]);
	const [shown, setShown] = useState<string>();
	const previous = tab.kind === "html" && shown !== tab.id && tabs.some(t => t.id === shown && t.kind === "html") ? shown : undefined;
	useFrameSwapTimeout(previous ? tab.id : undefined, () => setShown(undefined));
	const keep = [tab.id, ...(previous ? [previous] : []), ...recent];
	const retained = new Set([...new Set(keep)].slice(0, ARTIFACT_HTML_KEEPALIVE_LIMIT));
	useLayoutEffect(() => {
		if (tab.kind !== "html") setShown(undefined);
		setRecent(prev => {
			const next = prev.filter(id => id !== tab.id && tabs.some(t => t.id === id && t.kind === "html"));
			if (tab.kind === "html") next.unshift(tab.id);
			next.length = Math.min(next.length, ARTIFACT_HTML_KEEPALIVE_LIMIT);
			return prev.length === next.length && prev.every((id, i) => id === next[i]) ? prev : next;
		});
	}, [tabs, tab.id, tab.kind]);
	const previews = tabs.filter(t => t.id === tab.id || (t.kind === "html" && retained.has(t.id)));
	return <div className="relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden">
		{previews.map(item => {
			const selected = item.id === tab.id, outgoing = item.id === previous;
			const owner = item.issueId;
			const interactive = active && selected;
			return <div key={`${owner ?? ""}:${item.id}`} hidden={!selected && !outgoing} inert={!selected || !!previous} aria-hidden={!selected || undefined}
				className={outgoing ? "pointer-events-none absolute inset-0 z-10 flex w-full flex-col bg-sheet" : selected ? "flex h-full min-h-0 w-full min-w-0 flex-1 flex-col bg-sheet" : "hidden"}>
				<ArtifactViewer {...viewer} tab={selected ? tab : item} issueId={owner} active={interactive}
					onFrameShown={selected && item.kind === "html" ? loaded => setShown(loaded ? item.id : undefined) : undefined}
					onRefClick={interactive ? onRefClick : undefined} onHtmlDraft={interactive ? onHtmlDraft : undefined} onContentReady={interactive ? onContentReady : undefined} />
			</div>;
		})}
	</div>;
}

export function ArtifactsPane({
	issue, issueId: issueIdProp, draftKey, tabs: tabsProp, overviewTabs: overviewTabsProp, historyTabs: historyTabsProp, onOpenTab, activeTabId: controlledActiveId, isDominant = false, visible: paneVisible = true, capability,
	cache, fetchImpl, store = defaultSyncStore,
	onSelectTab, onCloseTab, onToggleDominant, onReturnToIssue, onClose, onDismissIssue, onOpenIssue, onRefClick, onHtmlDraft, collaborationSlot, headerTrailing, isNarrowMobile = false,
}: ArtifactsPaneProps) {
	const paneRef = useRef<HTMLElement>(null);
	const workspace = useContext(WorkspaceHeader);
	const visible = paneVisible && workspace !== null;
	const [adjacentIssueId, setAdjacentIssueId] = useState<string>();
	const rawTabs = useMemo(() => tabsProp ?? collectIssueArtifactTabs(issue), [tabsProp, issue]);
	const boundIssueId = issueIdProp ?? issue?.id;
	const historyTabs = useMemo(() => historyTabsProp ?? [], [historyTabsProp]);
	const artifactIdentity = useCallback((tab: WireArtifactTab) => tab.path ? normalizeArtifactPath(tab.path) : tab.id, []);
	const historyKeys = useMemo(() => new Set(historyTabs.map(artifactIdentity)), [historyTabs, artifactIdentity]);
	const overviewTabs = useMemo(() => {
		// Standalone previews receive the already-open tabs through `tabs`. The
		// workbench also passes an empty overview projection there, which must not
		// hide the selected standalone artifact.
		if (workspace === undefined) return rawTabs;
		if (overviewTabsProp) return overviewTabsProp;
		if (historyTabsProp) return rawTabs.filter((tab) => !historyKeys.has(artifactIdentity(tab)));
		return rawTabs;
	}, [workspace, overviewTabsProp, historyTabsProp, rawTabs, historyKeys, artifactIdentity]);
	const [activatedHistoryIds, setActivatedHistoryIds] = useState<string[]>([]);
	const visibleHistoryTabs = useMemo(() => historyTabs.filter((tab) => activatedHistoryIds.includes(artifactIdentity(tab))), [historyTabs, activatedHistoryIds, artifactIdentity]);
	const allTabs = useMemo(() => {
		// The desktop stage owns the tab list and gives each viewer just its own tab.
		const sources = workspace !== undefined ? [rawTabs] : [
			overviewTabs,
			rawTabs.filter((tab) => historyKeys.has(artifactIdentity(tab))),
			visibleHistoryTabs,
		];
		const tabs = dedupeArtifactTabs(sources.map(list => list.filter((t) => t.kind !== "live_lens" && t.kind !== "worker")));
		return tabs.map(t => ({ ...t, issueId: boundIssueId ?? extractDeliverableIssueId(t.path) }));
	}, [workspace, overviewTabs, rawTabs, historyKeys, visibleHistoryTabs, artifactIdentity, boundIssueId]);
	const [internalActiveId, setInternalActiveId] = useState<string | null>(() => allTabs[0]?.id ?? null);
	const activeId = controlledActiveId !== undefined ? controlledActiveId : internalActiveId;
	const activeBaseTab = allTabs.find((t) => t.id === activeId) ?? allTabs[0] ?? null;
	const effectiveIssueId = boundIssueId ?? activeBaseTab?.issueId;
	const storeIssue = useIssueById(effectiveIssueId, store);
	const prefetchScopeRef = useRef<AbortController | null>(null);
	useEffect(() => {
		const controller = new AbortController();
		prefetchScopeRef.current?.abort();
		prefetchScopeRef.current = controller;
		return () => {
			controller.abort();
			if (prefetchScopeRef.current === controller) prefetchScopeRef.current = null;
		};
	}, [effectiveIssueId]);
	const prefetch = useCallback((tab: WireArtifactTab, signal = prefetchScopeRef.current?.signal) => {
		// Reply links lack file timestamps. Match the viewer's issue revision so a click reuses the hover fetch.
		if (tab.kind === "html" && !tab.updatedAt && storeIssue?.updatedAt) {
			void prefetchArtifactHtmlDoc(resolveHtmlArtifactUrl(tab), { cache, fetchImpl, version: htmlRequestVersion(tab, storeIssue.updatedAt), signal });
		} else prefetchArtifactTab(tab, { cache, fetchImpl, signal });
	}, [cache, fetchImpl, storeIssue?.updatedAt]);
	const currentOverviewTabs = useMemo(() => overviewTabs.filter((tab) => tab.kind !== "live_lens" && tab.kind !== "worker"), [overviewTabs]);
	useEffect(() => {
		if (!visible || currentOverviewTabs.length < 2 || (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData === true) return;
		const pending = currentOverviewTabs.filter((tab) => tab.id !== activeBaseTab?.id), idleApi = globalThis as typeof globalThis & {
			requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
			cancelIdleCallback?: (id: number) => void;
		};
		let index = 0, timeout: ReturnType<typeof setTimeout> | undefined, idleId: number | undefined, stopped = false;
		const run = () => {
			if (stopped || index >= pending.length) return;
			prefetch(pending[index++]!, prefetchScopeRef.current?.signal);
			if (index < pending.length) schedule();
		};
		const schedule = () => {
			if (idleApi.requestIdleCallback) idleId = idleApi.requestIdleCallback(run, { timeout: 800 });
			else timeout = setTimeout(run, 0);
		};
		schedule();
		return () => { stopped = true; if (timeout !== undefined) clearTimeout(timeout); if (idleId !== undefined) idleApi.cancelIdleCallback?.(idleId); };
	}, [visible, currentOverviewTabs, activeBaseTab?.id, prefetch]);
	const resolvedIssue = storeIssue ?? issue, unreadCutoverAt = useUnreadCutoverAt(store);
	const subscribeDraft = useCallback((onChange: () => void) => draftKey ? subscribeDraftState(draftKey, onChange) : () => undefined, [draftKey]);
	const getDraftContent = useCallback(() => Boolean(draftKey && readDraft(draftKey).trim()), [draftKey]);
	const hasDraftContent = useSyncExternalStore(subscribeDraft, getDraftContent, () => false);
	const isConversationHost = boundIssueId ? draftKey?.startsWith("leaf:draft:thread:") : Boolean(draftKey || effectiveIssueId);
	const mobileIssue = isNarrowMobile && boundIssueId && !isConversationHost;
	const openPreviewIssue = () => {
		if (!onOpenIssue || !effectiveIssueId) return;
		if (!boundIssueId && draftKey === draftKeyForThread()) movePreviewDraftToIssue(effectiveIssueId);
		onOpenIssue(effectiveIssueId);
	};
	const returnLabel = isConversationHost ? "返回对话" : boundIssueId ? "返回工单" : "收起预览";

	useEffect(() => {
		if (controlledActiveId !== undefined) return;
		setInternalActiveId((prev) => (prev && allTabs.some((t) => t.id === prev) ? prev : (allTabs[0]?.id ?? null)));
	}, [controlledActiveId, allTabs]);

	const activeIndex = Math.max(0, allTabs.findIndex(t => t.id === activeId)), activeTab = allTabs[activeIndex] ?? null;
	const listRef = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const list = listRef.current;
		if (!list) return;
		const shell = list.closest("[data-workbench-shell]");
		const updateEdges = () => {
			const overflow = list.scrollWidth - list.clientWidth;
			const left = list.scrollLeft > 0.5, right = overflow - list.scrollLeft > 0.5;
			for (const [edge, fade] of [["left", left], ["right", right]] as const) {
				const visible = overflow > 0 && fade;
				list.toggleAttribute("data-fade-" + edge, visible);
				list.style.setProperty("--fade-" + edge, visible ? "22px" : "");
			}
		};
		const reveal = () => {
			updateEdges();
			if (document.documentElement.matches('[data-resizing="true"]') || shell?.matches('[data-resizing="true"]')) return;
			list.querySelector('[aria-selected="true"]')?.parentElement?.scrollIntoView?.({ behavior: "auto", block: "nearest", inline: "nearest" });
		};
		reveal();
		list.addEventListener("scroll", updateEdges);
		const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(reveal) : null;
		observer?.observe(list);
		for (const tab of list.children) observer?.observe(tab);
		const drag = shell && new MutationObserver(reveal);
		if (shell) drag?.observe(shell, { attributeFilter: ["data-resizing"] });
		return () => { list.removeEventListener("scroll", updateEdges); observer?.disconnect(); drag?.disconnect(); };
	}, [activeTab?.id, allTabs.length]);
	const openInNewTabUrl = useMemo(() => resolveOpenInNewTabUrl(activeTab, effectiveIssueId), [activeTab, effectiveIssueId]);
	const onContentReady = useMarkArtifactRead(activeTab, { issueId: effectiveIssueId, seen: resolvedIssue?.tabSeenAt, cutover: unreadCutoverAt, store, fetchImpl, visible });
	const handleSelectTab = (tabId: string) => {
		if (controlledActiveId === undefined) setInternalActiveId(tabId);
		onSelectTab?.(tabId);
	};
	const focusTab = (index: number) => {
		const list = listRef.current, tab = allTabs[index];
		if (tab && index !== activeIndex) handleSelectTab(tab.id);
		(list?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index] ?? list?.closest<HTMLElement>('[role="dialog"], [data-workbench-shell]') ?? list)?.focus({ preventScroll: true });
	};
	const handleTabListKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
		const index = nextFocusIndex(e.nativeEvent, activeIndex, allTabs.length, "horizontal");
		if (index >= 0) focusTab(index);
	};
	const handleClosePane = () => { if (effectiveIssueId) onDismissIssue?.(effectiveIssueId); onClose?.(); };
	const handleReturnToIssue = onReturnToIssue ?? (isDominant ? onToggleDominant : undefined);
	const showIssueReturn = returnLabel === "返回工单" && Boolean(handleReturnToIssue);
	useLayoutEffect(() => {
		const pane = paneRef.current;
		const shell = pane?.closest<HTMLElement>("[data-workbench-shell]");
		if (!shell) return;
		setAdjacentIssueId(shell.querySelector<HTMLElement>('[data-pane="main"]')?.dataset.visibleIssueId);
	}, [headerTrailing, isDominant, effectiveIssueId, visible]);
	const artifactExpanded = isDominant;
	// A preview opened from issue details must reveal the chat, not restore the previous tab.
	const followup = mobileIssue && onOpenIssue ? openPreviewIssue : handleReturnToIssue;
	const showMobileDraftRelay = Boolean(isNarrowMobile && boundIssueId && hasDraftContent && followup);
	const showFollowupBar = visible && (mobileIssue || (isDominant || isNarrowMobile) && isConversationHost) && (followup || (onOpenIssue && effectiveIssueId));
	const handleFollowupInChat = () => {
		followup?.();
		if (typeof requestAnimationFrame === "function" && typeof document !== "undefined") requestAnimationFrame(() => {
			const input = document.querySelector<HTMLTextAreaElement>('[data-pane="main"] textarea, [data-chat-page-shell] textarea, [data-chat-pane] textarea');
			if (input && !input.disabled) { input.focus({ preventScroll: true }); input.setSelectionRange(input.value.length, input.value.length); }
		});
	};
	const baseId = useId(), panelId = `${baseId}-panel`;
	const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null);
	const closeTabAt = (tabId: string, index: number, selected: boolean) => { focusTab(selected ? (allTabs[index + 1] ? index + 1 : index - 1) : activeIndex); onCloseTab?.(tabId); };
	const historyAnchor = useRef<HTMLButtonElement>(null), [historyOpen, setHistoryOpen] = useState(false);
	const openHistoryTab = (tab: WireArtifactTab) => {
		if (workspace === undefined) setActivatedHistoryIds((prev) => prev.includes(artifactIdentity(tab)) ? prev : [...prev, artifactIdentity(tab)]);
		setHistoryOpen(false);
		if (onOpenTab) onOpenTab(tab);
		else handleSelectTab(tab.id);
	};
	const historyMenu = historyTabs.length > 0 ? <>
		<button ref={historyAnchor} type="button" data-artifact-history-menu="" aria-haspopup="menu" aria-expanded={historyOpen}
			className="inline-flex h-7 shrink-0 items-center justify-center rounded-sm px-2 text-caption whitespace-nowrap text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
			onClick={() => setHistoryOpen((open) => !open)} onMouseEnter={() => historyTabs[0] && prefetch(historyTabs[0])} onFocus={() => historyTabs[0] && prefetch(historyTabs[0])}>
			{workspace && <History aria-hidden="true" className="hidden size-3.5 @max-[341px]:block" />}
			<span className={workspace ? "@max-[341px]:sr-only" : undefined}>历史 ({historyTabs.length})</span>
		</button>
		<PortalPopover open={historyOpen} anchorRef={historyAnchor} role="menu" ariaLabel="历史版本" placement="bottom-end" estWidth={260} estHeight={Math.min(320, 48 + historyTabs.length * 36)} onClose={() => setHistoryOpen(false)} className="z-50 max-h-80 w-64 overflow-y-auto rounded-lg border border-rule bg-sheet p-1 shadow-menu">
			{historyOpen && historyTabs.map((tab) => <button key={artifactIdentity(tab)} type="button" role="menuitem" data-artifact-history-item={tab.id}
				className="flex h-9 w-full items-center gap-2 rounded-sm px-3 text-left text-meta text-ink hover:bg-hover focus-visible:bg-hover"
				onClick={() => openHistoryTab(tab)} onMouseEnter={() => prefetch(tab)} onFocus={() => prefetch(tab)}>
				{artifactKindIcon(tab.kind, "size-3.5 text-muted")}<span className="min-w-0 truncate">{tab.label}</span>
			</button>)}
		</PortalPopover>
	</> : null;

	const externalLink = openInNewTabUrl && <a href={openInNewTabUrl} target="_blank" rel="noopener noreferrer" aria-label="在新标签页打开" title="在新标签页打开" data-artifacts-open-tab=""
		className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-sm bg-transparent text-ink-2 transition-colors hover:bg-hover hover:text-ink active:bg-active focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
		<ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
	</a>;
	const toolbar = <>
		<div ref={setToolbarHost} data-artifact-actions-host="" className={workspace === undefined ? "flex min-w-0 items-center gap-1" : "hidden"} />
		{toolbarHost && <ArtifactOverflow key={activeTab?.id} host={toolbarHost} />}
	</>;
	return (
		<section ref={paneRef} aria-label="交付物阅览窗" data-pane={workspace === undefined ? undefined : "artifacts"} data-artifacts-pane="" data-dominant={isDominant ? "true" : "false"} className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-sheet [container-type:inline-size]">
			{workspace !== undefined ? workspace && createPortal(<div data-artifact-tools="" className="flex items-center">{historyMenu}{externalLink}{toolbar}</div>, workspace) :
			<header data-touch-compact="" className="flex h-14 w-full min-w-0 shrink-0 items-center justify-between gap-2 bg-sheet px-3">
				{handleReturnToIssue &&
					<Button size="sm" variant="ghost" onClick={handleReturnToIssue} data-artifacts-return-issue="" aria-label={returnLabel} title={`${returnLabel} (Esc)`} className="h-8 shrink-0 gap-1 whitespace-nowrap px-2 text-ink">
						<ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" /><span>{returnLabel}</span>
					</Button>}
				{effectiveIssueId && <ArtifactIssueId issueId={effectiveIssueId} />}
				<div ref={listRef} tabIndex={-1} role="tablist" aria-label="交付物标签页" onKeyDown={handleTabListKeyDown} style={{ scrollPaddingInline: 22 }} className="mr-2 ml-1.5 flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
					{allTabs.map((tab, index) => {
						const selected = activeTab?.id === tab.id, canClose = Boolean(onCloseTab);
						const isNewTab = isDeliverableTabNew(tab, resolvedIssue?.tabSeenAt, unreadCutoverAt);
						return <div key={tab.id} role="presentation" className={`group inline-flex h-7 max-w-[min(13rem,calc(100%_-_44px))] shrink-0 items-center gap-1 rounded-sm px-2 text-caption transition-colors ${selected ? "bg-selected font-medium text-ink" : "text-muted hover:bg-hover hover:text-ink"}`}>
							<button id={`${baseId}-tab-${index}`} type="button" role="tab" tabIndex={selected ? 0 : -1} aria-selected={selected} aria-controls={panelId} aria-keyshortcuts={canClose ? "Delete" : undefined} data-tab-id={tab.id} onClick={() => handleSelectTab(tab.id)}
								onKeyDown={canClose ? (e) => { if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); e.stopPropagation(); closeTabAt(tab.id, index, selected); } } : undefined}
								onMouseEnter={() => prefetch(tab)} onFocus={() => prefetch(tab)}
								className="inline-flex min-w-0 items-center gap-1.5 bg-transparent text-left">
								{artifactKindIcon(tab.kind)}
								<span className="truncate">{tab.label}</span>
								{isNewTab && <span data-artifact-tab-new={tab.id} className="size-1.5 shrink-0 rounded-pill bg-accent"><span className="sr-only">新</span></span>}
							</button>
							{canClose && <button type="button" tabIndex={-1} aria-hidden="true" aria-label={`关闭标签 ${tab.label}`}
								onClick={() => closeTabAt(tab.id, index, selected)} className="-mr-1 ml-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-faint hover:bg-hover hover:text-ink"><X className="h-3 w-3" /></button>}
						</div>;
					})}
					{historyMenu}
				</div>

				<div data-artifact-tools="" className="flex shrink-0 items-center gap-1">
					{toolbar}
					{collaborationSlot}
					{onOpenIssue && effectiveIssueId && !showIssueReturn && effectiveIssueId !== adjacentIssueId &&
						<Button
							size="sm" variant="ghost" data-artifact-open-issue={effectiveIssueId}
							onClick={openPreviewIssue} title="查看工单"
							className="h-7 gap-1 whitespace-nowrap px-2"><span>查看工单</span>
							<Ticket className="size-3.5 shrink-0" aria-hidden="true" />
						</Button>}
					{externalLink}
					{onToggleDominant && <Button size="icon" variant="ghost" onClick={onToggleDominant} aria-label={artifactExpanded ? "退出全屏，恢复分栏预览" : "全屏预览交付物"} title={artifactExpanded ? "分栏预览 (Esc)" : "全屏预览交付物"} data-dominant-toggle="" className="h-8 w-8">
						{artifactExpanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
					</Button>}
					{(onClose || onDismissIssue) && <Button size="icon" variant="ghost" onClick={handleClosePane} aria-label="关闭交付物阅览窗" title="关闭交付物阅览窗" data-artifacts-close="" className="h-8 w-8"><X className="h-4 w-4" /></Button>}
				</div>
				{headerTrailing && <div data-artifact-trailing="" className="flex shrink-0 items-center gap-1">{headerTrailing}</div>}
			</header>}
			{visible && effectiveIssueId && activeTab?.path && <CandidatePromotion key={effectiveIssueId}
				issueId={effectiveIssueId} issue={resolvedIssue} tab={activeTab} cache={cache} fetchImpl={fetchImpl} store={store} />}
			<div id={panelId} role={workspace === undefined ? "tabpanel" : undefined} aria-labelledby={workspace === undefined && activeTab ? `${baseId}-tab-${activeIndex}` : undefined} data-artifacts-body="" className="flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-sheet">
				{activeTab ?
					<ArtifactStage key={boundIssueId} tab={activeTab} tabs={allTabs} draftKey={draftKey}
						capability={capability} toolbarHost={toolbarHost} active={visible} cache={cache} fetchImpl={fetchImpl} store={store}
						onRefClick={onRefClick} onHtmlDraft={onHtmlDraft} onContentReady={onContentReady} /> :
					<div data-artifacts-empty="" className="flex h-full items-center justify-center bg-sheet p-6 text-meta text-muted">这张工单还没有生成报告或附件</div>}
			</div>
			{showFollowupBar && <div data-artifacts-followup-bar="" data-artifacts-draft-relay={showMobileDraftRelay ? "" : undefined} className="flex shrink-0 items-center justify-between gap-2 bg-sheet px-3 py-2">
				{followup ?
					<button
						type="button" data-artifacts-followup-chat="" onClick={handleFollowupInChat}
						className="flex h-8 min-w-0 flex-1 items-center rounded-md bg-well px-3 text-left text-meta text-muted transition-colors hover:text-ink">
						<span className="truncate">{showMobileDraftRelay ? "草稿已更新 · 去对话确认发送 →" : "去对话补充追问…"}</span>
					</button>
				: <span className="min-w-0 flex-1 truncate text-meta text-muted">需要补充追问？</span>}
				{!mobileIssue && !showMobileDraftRelay && onOpenIssue && effectiveIssueId && <Button size="sm" variant="secondary"
					data-artifacts-followup-issue={effectiveIssueId} onClick={openPreviewIssue}
					className="h-8 shrink-0 gap-1 whitespace-nowrap px-2.5">
					<span>去对话</span><ArrowUpRight className="size-3.5 shrink-0" aria-hidden="true" />
				</Button>}
			</div>}
		</section>
	);
}
