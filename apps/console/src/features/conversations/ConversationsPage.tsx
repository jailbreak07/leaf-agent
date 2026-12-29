import { createImeGuard } from "@/core/state/ime-composition.ts";
import type { WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import { ACTOR_STATUS_META, collaborationStatus, describeActorContext, isActiveActor, isRootActor, needsActorAttention, type ActorDisplayContext } from "@/core/state/actor-label.ts";
import { readStorage, writeStorage } from "@/core/state/drafts.ts";
import { ISSUE_COLUMN_META, formatBlockerLabel, type IssueClass } from "@/core/state/issue-classify.ts";
import { formatLocalTime, formatRelativeTime, formatShortMonthDayTime } from "@/core/state/relative-time.ts";
import { errorMessage } from "@/core/state/utils.ts";
import { apiFetch } from "@/data/api.ts";
import { mergeActorsWithHistory, useRemoteActors } from "@/data/branch-stream.ts";
import { useIssueStatus, useMissingIssueSummaries } from "@/data/issue-feeds.ts";
import { syncStore, useActors, useClosedIssues, useOpenIssues, type SyncStore } from "@/data/sync-store.ts";
import { normalizeActor } from "@/data/sync-store-normalizers.ts";
import { showToast } from "@/ui/feedback/Toast.tsx";
import { Button, PriorityIcon } from "@/ui/primitives/index.ts";
import { NavigationIcon } from "@/ui/primitives/NavigationIcon.tsx";
import { useMinuteNow } from "@/ui/view-memory.ts";
import { AlertCircle, ArrowLeft, ArrowUpRight, Check, Link2, PanelLeftClose, PanelLeftOpen, Pencil, RefreshCw, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { buildActorIssueIndex, flattenActorTree, issuesForActor, statusFacets, type ActorStatus } from "./worklines-model.ts";

const TREE_OPEN_KEY = "leaf.chat.treeOpen", ISSUES_OPEN_KEY = "leaf.chat.issuesOpen", TREE_SPLIT_MIN_WIDTH = 604;
const isNarrowViewport = () => typeof window !== "undefined" && window.innerWidth < 768;
const readBoolPref = (key: string, fallback: boolean) => { const raw = readStorage(key); return raw === "true" ? true : raw === "false" ? false : fallback; };
const pageFitsTreeSplit = (el: HTMLElement | null, splitArtifacts: boolean) => {
	if (el && el.clientWidth > 0) {
		const s = getComputedStyle(el);
		return el.clientWidth - (parseFloat(s.paddingLeft) || 0) - (parseFloat(s.paddingRight) || 0) >= TREE_SPLIT_MIN_WIDTH;
	}
	return typeof window === "undefined" || window.innerWidth >= (splitArtifacts ? 1620 : 892);
};

export interface ConversationContext {
	actor: WireActor; issues: readonly WireIssueSummary[]; headerLeading: ReactNode; headerTrailing: ReactNode; issueStrip: ReactNode; issueCardHiddenClass?: string;
	onRenameActor: (actorId: string, nextName: string) => Promise<void>; onOpenIssue: (issueId: string, list?: readonly string[]) => void; onBack?: () => void;
}
interface ConversationsPageProps {
	actorId: string | null; artifactsOpen?: boolean; onSelectActor: (actorId: string | null) => void; onOpenIssue: (issueId: string, list: readonly string[]) => void; onBack?: () => void;
	onSelectedActorChange?: (actor: WireActor | null, primaryIssueId: string | null) => void;
	renderConversation: (ctx: ConversationContext) => ReactNode; store?: SyncStore;
}

const isCoordinatorRoot = (actor: WireActor) => isRootActor(actor) || (actor as WireActor & { role?: string }).role === "root";

function BranchSummary({ actor, issues, classify, onOpenIssue, onClose }: {
	actor: WireActor; issues: readonly WireIssueSummary[];
	classify: (i: WireIssueSummary) => IssueClass; onOpenIssue: (issueId: string, list: readonly string[]) => void; onClose: () => void;
}) {
	const ordered = useMemo(() => {
		const rank: Record<string, number> = { doing: 1, todo: 2, blocked: 3, parked: 4, closed: 5 };
		return [...issues]
			.sort((a, b) => rank[classify(a).column]! - rank[classify(b).column]! || b.updatedAt - a.updatedAt);
	}, [issues, classify]);
	const ids = ordered.map((i) => i.id);

	return (
		<aside aria-label="关联工单" data-branch-summary={actor.id} className="flex min-h-0 flex-1 flex-col overflow-hidden">
			<header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-rule px-3.5">
				<div className="flex min-w-0 items-center gap-1.5">
					<h2 className="truncate text-meta font-semibold text-ink">关联工单</h2>
					<span className="text-caption text-muted num-tabular">{ordered.length}</span>
				</div>
				<Button variant="ghost" size="icon" data-branch-summary-close="" aria-label="收起关联工单" title="收起关联工单" onClick={onClose} className="h-7 w-7 text-muted">
					<X className="size-3.5" aria-hidden="true" />
				</Button>
			</header>
			<div className="scroll-stable min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-2.5">
				{ordered.length === 0 ? <p className="px-3 py-8 text-center text-caption text-muted">暂无关联工单</p> :
					<ul className="space-y-0.5">
						{ordered.map((issue) => {
							const cls = classify(issue), meta = ISSUE_COLUMN_META[cls.column];
							const isWaitingBlocked = cls.column === "blocked" && cls.blockers.length > 0;
							return <li key={issue.id}>
								<button type="button" data-linked-issue={issue.id} onClick={() => onOpenIssue(issue.id, ids)} className="group flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-hover">
									<span className={`mt-1.5 size-1.5 shrink-0 rounded-pill ${cls.dotClass ?? meta.dotClass}`} aria-hidden="true" />
									<span className="min-w-0 flex-1">
										<span className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
											<PriorityIcon priority={issue.priority} />
											{!isWaitingBlocked && <span title={cls.title}>{cls.label}</span>}
											{cls.blockers.length > 0 && <span className="truncate rounded-[4px] bg-well px-1 font-mono text-[10.5px] text-muted">{formatBlockerLabel(cls.blockers)}</span>}
										</span>
										<span className="mt-0.5 line-clamp-2 text-meta leading-snug text-ink">{issue.title || issue.id}</span>
									</span>
									<ArrowUpRight className="mt-1 size-3.5 shrink-0 text-faint group-hover:text-ink" aria-hidden="true" />
								</button>
							</li>;
						})}
					</ul>}
			</div>
		</aside>
	);
}

const inActiveView = (actor: WireActor) => isActiveActor(actor) || needsActorAttention(collaborationStatus(actor));

function ActorStatusDot({ status }: { status: ActorStatus }) {
	if (status === "running") return <span className="animate-heartbeat size-1.5 shrink-0 rounded-pill bg-state-running" aria-label="运行中" />;
	if (ACTOR_STATUS_META[status].tone === "warn") return <span className="size-1.5 shrink-0 rounded-pill bg-warn" aria-label={ACTOR_STATUS_META[status].label} />;
	if (status === "error" || status === "failed") return <span className="size-1.5 shrink-0 rounded-pill bg-danger" aria-label={ACTOR_STATUS_META[status].label} />;
	return <span className="size-1.5 shrink-0 rounded-pill bg-faint/35" aria-hidden="true" />;
}

export function ConversationsPage({ actorId, artifactsOpen = false, onSelectActor, onOpenIssue, onBack, onSelectedActorChange, renderConversation, store = syncStore }: ConversationsPageProps) {
	const storeActors = useActors(store);
	const openIssues = useOpenIssues(store);
	const closedIssues = useClosedIssues(store);
	const knownIssues = useMemo(() => (closedIssues.length === 0 ? openIssues : [...openIssues, ...closedIssues]), [openIssues, closedIssues]);
	const classify = useIssueStatus(store);

	const [treeOpen, setTreeOpen] = useState(() => (isNarrowViewport() ? false : readBoolPref(TREE_OPEN_KEY, typeof window !== "undefined" && window.innerWidth >= 1024)));
	const [issuesOpen, setIssuesOpen] = useState(() => readBoolPref(ISSUES_OPEN_KEY, false));
	const [query, setQuery] = useState(""), [filter, setStatusFilter] = useState<"active" | "all" | ActorStatus>();
	const [renamingId, setRenamingId] = useState<string | null>(null), [renameDraft, setRenameDraft] = useState("");
	const [retainedActor, setRetainedActor] = useState<WireActor | null>(null);
	const pageRef = useRef<HTMLElement>(null), conversationRef = useRef<HTMLDivElement>(null), renameInputRef = useRef<HTMLInputElement>(null);
	const renameGenRef = useRef(new Map<string, number>()), fitsSplitRef = useRef(true), renameBaselineRef = useRef<{ id: string; initial: string } | null>(null), restoreTreeRenameRef = useRef<string | null>(null);
	const [renameIme] = useState(createImeGuard);

	const effectiveTreeOpen = treeOpen || !actorId;
	const { actors: remoteHistory, error: historyError, retry: retryHistory, loadMore, patchActorName: patchRemoteHistoryName } = useRemoteActors(effectiveTreeOpen ? "/api/agents?limit=100" : null, storeActors.length, store);
	const listActors = useMemo(() => mergeActorsWithHistory(storeActors, remoteHistory), [storeActors, remoteHistory]);
	// History may still have a pre-reconnect entry. Refresh the selected actor when it drops out of sync.
	const missingActorUrl = actorId && !storeActors.some((a) => a.id === actorId)
		? `/api/agents/${encodeURIComponent(actorId)}` : null;
	const { actors: remoteSingle, settledUrl: singleSettledUrl, error: singleError, retry: retrySingle, patchActorName: patchRemoteSingleName } = useRemoteActors(missingActorUrl, actorId ?? "", store);
	const actors = useMemo(() => mergeActorsWithHistory(listActors, remoteSingle), [listActors, remoteSingle]);

	useEffect(() => { if (renamingId) { renameInputRef.current?.focus(); renameInputRef.current?.select(); } }, [renamingId]);
	useLayoutEffect(() => {
		if (renamingId || !restoreTreeRenameRef.current) return;
		const targetId = restoreTreeRenameRef.current;
		restoreTreeRenameRef.current = null;
		const active = document.activeElement;
		if (active && active !== document.body && active !== document.documentElement) return;
		const root = pageRef.current;
		const esc = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(targetId) : targetId.replace(/["\\]/g, "\\$&");
		(root?.querySelector<HTMLElement>(`[data-rename-actor="${esc}"]`) ?? root?.querySelector<HTMLElement>(`[data-actor-row="${esc}"]`) ?? root?.querySelector<HTMLElement>("[data-branch-search]"))?.focus({ preventScroll: true });
	}, [renamingId]);
	useEffect(() => { if (isNarrowViewport() && actorId) setTreeOpen(false); }, [actorId]);
	useLayoutEffect(() => {
		const el = pageRef.current;
		const fits = pageFitsTreeSplit(el, artifactsOpen);
		fitsSplitRef.current = fits;
		if (artifactsOpen && actorId && !fits) setTreeOpen(false);
		if (!artifactsOpen || !actorId || !el || typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(() => {
			const nextFits = pageFitsTreeSplit(el, true);
			if (fitsSplitRef.current && !nextFits) setTreeOpen(false);
			fitsSplitRef.current = nextFits;
		});
		ro.observe(el);
		return () => ro.disconnect();
	}, [artifactsOpen, actorId]);

	const toggleTree = useCallback(() => setTreeOpen((prev) => { const next = !prev; if (!isNarrowViewport()) writeStorage(TREE_OPEN_KEY, String(next)); return next; }), []);
	const setIssuesPanelOpen = useCallback((next: boolean) => { setIssuesOpen(next); writeStorage(ISSUES_OPEN_KEY, String(next)); }, []);
	const now = useMinuteNow();
	const retained = retainedActor?.id === actorId ? retainedActor : undefined;
	const foundSelected = actorId ? actors.find(a => a.id === actorId) : undefined;
	const detail = missingActorUrl ? remoteSingle.find(a => a.id === actorId) : undefined;
	const latest = detail && detail.updatedAt >= (foundSelected?.updatedAt ?? 0) ? detail : foundSelected;
	const selected = missingActorUrl && retained && (!latest || retained.updatedAt > latest.updatedAt)
		? retained : latest;
	useEffect(() => { if (selected) setRetainedActor(selected); }, [selected]);
	const nodes = useMemo(() => (effectiveTreeOpen ? flattenActorTree(actors) : []), [effectiveTreeOpen, actors]);
	const facets = useMemo(() => (effectiveTreeOpen ? statusFacets(actors) : []), [effectiveTreeOpen, actors]);
	// Heartbeats change status and timestamps without changing issue membership.
	const membership = effectiveTreeOpen ? JSON.stringify(actors.map(a => [a.id, a.kind, a.parentId, a.projectId, a.issueId ?? a.issue_id])) : "";
	const linkedIds = useMemo(() => {
		const ids = new Set<string>();
		for (const actor of effectiveTreeOpen ? actors : selected ? [selected] : []) {
			const id = (actor.issueId ?? actor.issue_id)?.trim().toUpperCase();
			if (id && !isCoordinatorRoot(actor)) ids.add(id);
		}
		return ids;
	}, [effectiveTreeOpen, membership, selected?.issueId, selected?.issue_id, selected?.kind]);
	const knownIds = useMemo(() => new Set(knownIssues.map(i => i.id)), [knownIssues]);
	const { items: linkedIssues } = useMissingIssueSummaries(linkedIds, knownIds, store, { includeRailItems: true });
	const allKnownIssues = useMemo(() => linkedIssues.length ? [...knownIssues, ...linkedIssues.filter(i => !knownIds.has(i.id))] : knownIssues, [knownIssues, knownIds, linkedIssues]);
	const actorIssueIndex = useMemo(() => (effectiveTreeOpen ? buildActorIssueIndex(actors, allKnownIssues) : null), [effectiveTreeOpen, membership, allKnownIssues]);
	const activeCount = useMemo(() => (effectiveTreeOpen ? actors.filter(inActiveView).length : 0), [effectiveTreeOpen, actors]);
	const q = query.trim().toLowerCase(), statusFilter = filter ?? (q || (!actorId && activeCount === 0) ? "all" : "active");
	const { visible, visibleContextMap } = useMemo(() => {
		const contextMap = new Map<string, ActorDisplayContext>();
		if (!effectiveTreeOpen) return { visible: [] as typeof nodes, visibleContextMap: contextMap };
		const getContext = (actor: WireActor) => {
			let ctx = contextMap.get(actor.id);
			if (!ctx) {
				const root = isCoordinatorRoot(actor);
				const base = describeActorContext(root ? { ...actor, issueId: undefined, issue_id: undefined } : actor, root ? null : (actorIssueIndex?.getPrimaryIssue(actor) ?? null));
				ctx = root ? { ...base, issueId: null, issueTitle: "" } : base;
				contextMap.set(actor.id, ctx);
			}
			return ctx;
		};
		const filtered = nodes.filter(({ actor }) => {
			if (statusFilter === "active" && !inActiveView(actor)) return false;
			if (statusFilter !== "active" && statusFilter !== "all" && collaborationStatus(actor) !== statusFilter) return false;
			if (!q) return true;
			const ctx = getContext(actor);
			return `${actor.name} ${actor.id} ${ctx.title} ${ctx.issueId ?? ""} ${ctx.issueTitle ?? ""} ${ctx.modelLabel ?? ""} ${ctx.summary ?? ""}`.toLowerCase().includes(q);
		});
		for (const { actor } of filtered) getContext(actor);
		return { visible: filtered, visibleContextMap: contextMap };
	}, [effectiveTreeOpen, nodes, q, actorIssueIndex, statusFilter]);
	const hiddenHistoryCount = effectiveTreeOpen && !q && statusFilter === "active" ? Math.max(0, actors.length - visible.length) : 0;
	const filtering = statusFilter !== "active" && statusFilter !== "all" || Boolean(q);
	const selectedIssues = useMemo(() => (!selected ? [] : actorIssueIndex ? actorIssueIndex.getIssuesForActor(selected) : issuesForActor(selected, actors, allKnownIssues)), [selected, actorIssueIndex, actors, allKnownIssues]);
	const primaryIssueId = selected && !isCoordinatorRoot(selected) ? ((selected.issueId ?? selected.issue_id ?? "").trim().toUpperCase() || selectedIssues[0]?.id.toUpperCase() || "") : "";
	useEffect(() => { onSelectedActorChange?.(selected ?? null, primaryIssueId || null); }, [onSelectedActorChange, selected, primaryIssueId]);

	const handleRenameActor = useCallback(async (targetId: string, rawName: string) => {
		const trimmed = rawName.trim();
		if (!trimmed || trimmed.length > 120) return;
		const current = store.actors.get(targetId) ?? actors.find((a) => a.id === targetId) ?? (retainedActor?.id === targetId ? retainedActor : undefined);
		if (!current) return;
		const directId = (current.issueId ?? current.issue_id ?? "").trim();
		const primaryIssue = (directId ? store.getIssueById(directId) : undefined) ?? actorIssueIndex?.getPrimaryIssue(current) ?? (selected?.id === targetId ? selectedIssues[0] : undefined) ?? null;
		const currentCtx = describeActorContext(current, primaryIssue);
		const initialName = (currentCtx.isCustomName ? current.name : currentCtx.title).trim();
		if (current.name === trimmed || initialName === trimmed) return;
		const prevName = current.name, optimisticName = normalizeActor({ ...current, name: trimmed }).name;
		const gen = (renameGenRef.current.get(targetId) ?? 0) + 1;
		renameGenRef.current.set(targetId, gen);
		const applyLocalName = (name: string, ifCurrentName?: string) => {
			patchRemoteHistoryName(targetId, name, ifCurrentName);
			patchRemoteSingleName(targetId, name, ifCurrentName);
			setRetainedActor((prev) => (prev && prev.id === targetId && (ifCurrentName === undefined || prev.name === ifCurrentName) ? normalizeActor({ ...prev, name }) : prev));
		};
		const rollbackStore = store.patchActorNameOptimistic(targetId, trimmed);
		applyLocalName(trimmed);
		try {
			await apiFetch(`/api/agents/${encodeURIComponent(targetId)}`, { method: "PATCH", body: { name: trimmed } });
			if (renameGenRef.current.get(targetId) === gen) applyLocalName(trimmed);
			showToast({ message: `已重命名为「${trimmed}」`, tone: "ok" });
		} catch (err) {
			rollbackStore?.();
			applyLocalName(prevName, optimisticName);
			showToast({ message: errorMessage(err, "重命名失败，已恢复原名称"), tone: "danger" });
		}
	}, [store, actors, retainedActor, actorIssueIndex, selected, selectedIssues, patchRemoteHistoryName, patchRemoteSingleName]);

	const commitTreeRename = useCallback((targetId: string, restoreFocus = true) => {
		const baseline = renameBaselineRef.current;
		if (!baseline || baseline.id !== targetId) return;
		renameBaselineRef.current = null;
		if (restoreFocus) restoreTreeRenameRef.current = targetId;
		const next = renameDraft.trim();
		setRenamingId(null);
		if (!next || next === baseline.initial) { setRenameDraft(baseline.initial); return; }
		void handleRenameActor(targetId, next);
	}, [handleRenameActor, renameDraft]);

	const handleTreeRenameKeyDown = (event: KeyboardEvent<HTMLInputElement>, targetId: string) => {
		if (renameIme.guard(event)) return;
		if (event.key === "Enter") { event.preventDefault(); commitTreeRename(targetId, true); }
		else if (event.key === "Escape") {
			event.preventDefault();
			const baseline = renameBaselineRef.current;
			renameBaselineRef.current = null;
			restoreTreeRenameRef.current = targetId;
			setRenameDraft(baseline?.id === targetId ? baseline.initial : "");
			setRenamingId(null);
		}
	};
	const extraSelectedIssues = useMemo(() => (primaryIssueId ? selectedIssues.filter((i) => i.id.toUpperCase() !== primaryIssueId) : selectedIssues), [selectedIssues, primaryIssueId]);
	const hasExtraIssues = extraSelectedIssues.length > 0, showIssuesPanel = issuesOpen && hasExtraIssues;

	// Leave at least 504px for chat beside the 304px summary and optional 276px tree.
	const hideInline = effectiveTreeOpen ? "@[1100px]:hidden" : "@[816px]:hidden";
	const showSummary = effectiveTreeOpen ? "@[1100px]:flex" : "@[816px]:flex";

	const headerLeading =
		<Button
			variant="ghost" size="icon" data-chat-toggle-tree="" aria-expanded={effectiveTreeOpen} aria-label={effectiveTreeOpen ? "收起对话列表" : "展开对话列表"} title={effectiveTreeOpen ? "收起对话列表" : "展开对话列表"}
			onClick={toggleTree} className="h-7 w-7 shrink-0 text-muted">
			{effectiveTreeOpen ? <PanelLeftClose className="size-4" aria-hidden="true" /> : <PanelLeftOpen className="size-4" aria-hidden="true" />}
		</Button>;
	const headerTrailing = hasExtraIssues ?
		<Button
			variant={issuesOpen ? "secondary" : "ghost"} size="sm" data-chat-toggle-issues="" aria-expanded={issuesOpen} aria-label={issuesOpen ? "收起关联工单" : `查看关联工单（${selectedIssues.length}）`}
			title={issuesOpen ? "收起关联工单" : "查看关联工单"} onClick={() => setIssuesPanelOpen(!issuesOpen)} className="h-7 shrink-0 whitespace-nowrap px-2 text-muted">
			<Link2 className="size-3.5 shrink-0" aria-hidden="true" /><span className="max-sm:hidden">关联工单</span><span className="font-mono text-[11px] num-tabular">{selectedIssues.length}</span>
		</Button>
	: null;

	return (
		<section ref={pageRef} data-conversations-page="" data-chat-tree-open={effectiveTreeOpen ? "true" : "false"} data-chat-issues-open={showIssuesPanel ? "true" : "false"}
			className="relative isolate [container-type:inline-size] flex h-full min-h-0 w-full min-w-0 gap-2 overflow-hidden px-2 pb-2 max-md:px-0 max-md:pb-0">
			{effectiveTreeOpen && (
				<nav aria-label="对话" data-branch-tree="" className="flex min-h-0 w-full min-w-0 shrink-0 flex-col overflow-hidden @[604px]:md:w-[276px]">
					<div data-touch-compact="" className="shrink-0 space-y-2 px-2 pb-2 max-md:px-3">
						<div className="flex h-14 items-center justify-between border-b border-rule px-1 before:absolute before:inset-x-0 before:top-0 before:-z-10 before:hidden before:h-[38px] [&[data-tauri-drag-region]]:before:block">
							<div className="flex items-center gap-2">
								{onBack && <Button variant="ghost" size="icon" aria-label="返回" data-chat-back="" onClick={onBack} className={`size-9 text-muted ${actorId ? "md:hidden" : ""}`}><ArrowLeft className="size-4" aria-hidden="true" /></Button>}
								<h1 className="[[data-tauri-drag-region]_&]:pointer-events-none text-meta font-semibold text-ink">对话</h1>
								<span className="[[data-tauri-drag-region]_&]:pointer-events-none text-caption text-muted num-tabular">{actors.length}</span>
							</div>
							{actorId && <Button variant="ghost" size="icon" aria-label="收起对话列表" title="收起对话列表" onClick={toggleTree} className="h-7 w-7 text-muted"><PanelLeftClose className="size-3.5" aria-hidden="true" /></Button>}
						</div>
						<label className="flex h-8 items-center gap-2 rounded-sm border border-card-edge bg-sheet px-2.5 shadow-xs focus-within:border-input-focus max-md:h-10">
							<NavigationIcon name="search" className="size-3.5 shrink-0 text-faint" />
							<input type="text" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索工单、任务或引擎" aria-label="搜索对话" data-branch-search="" className="h-full min-w-0 flex-1 bg-transparent text-meta text-ink placeholder:text-placeholder focus:outline-none" />
							{query && <button type="button" aria-label="清空搜索" onClick={() => setQuery("")} className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted hover:text-ink max-md:size-7">
								<X className="size-3" aria-hidden="true" />
							</button>}
						</label>
						{(facets.length > 1 || activeCount < actors.length || filter !== undefined) &&
							<div role="group" aria-label="按状态筛选" className="flex flex-wrap gap-1">
								{([{ status: "active" as const, label: "活跃", count: activeCount }, { status: "all" as const, label: "全部", count: actors.length }, ...facets.map((f) => ({ status: f.status, label: ACTOR_STATUS_META[f.status].label, count: f.count }))]).map(({ status, label, count }) => {
									const on = statusFilter === status;
									return (
										<button
											key={status} type="button" aria-pressed={on} data-branch-filter={status} onClick={() => setStatusFilter(on && status !== "active" ? "active" : status)}
											className={`inline-flex h-6 shrink-0 items-center gap-1 rounded-pill px-2 text-caption transition-colors max-md:h-8 ${on ? "bg-selected font-medium text-ink" : "bg-well text-muted hover:bg-hover hover:text-ink"}`}
										>
											<span>{label}</span>
											<span className="num-tabular opacity-70">{count}</span>
										</button>
									);
								})}
							</div>}
					</div>
					<ul className="scroll-stable min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain px-1 pb-2 max-md:px-2">
						{historyError &&
							<li
								role="alert" data-conversations-history-error=""
								className="mx-1.5 my-1 flex items-center justify-between gap-2 rounded-sm border border-danger-edge bg-danger-surface px-2.5 py-1.5 text-caption text-danger-ink">
								<span className="min-w-0 truncate">{historyError}</span>
								<Button size="sm" variant="secondary" data-conversations-history-retry="" onClick={retryHistory}><RefreshCw className="size-3" aria-hidden="true" /><span>重试</span></Button>
							</li>}
						{visible.length === 0 && !historyError && <li className="px-3 py-8 text-center text-caption text-muted">没有匹配的对话</li>}
						{visible.map(({ actor, depth }) => {
							const on = selected?.id === actor.id, status = collaborationStatus(actor);
							const isRoot = isCoordinatorRoot(actor);
							const ctx = visibleContextMap.get(actor.id) ?? describeActorContext(isRoot ? { ...actor, issueId: undefined, issue_id: undefined } : actor, null);
							const padLeft = `${10 + (filtering ? 0 : Math.min(depth, 2)) * 12}px`;
							return (
								<li key={actor.id} className="group/row relative">
									{renamingId === actor.id ?
										<div data-touch-compact="" style={{ paddingLeft: padLeft }} className="flex items-center gap-1 rounded-sm bg-sheet py-1.5 pr-1.5 shadow-soft">
											<input
												ref={renameInputRef} type="text" maxLength={120} value={renameDraft} onChange={(e) => setRenameDraft(e.target.value)} onKeyDown={(e) => handleTreeRenameKeyDown(e, actor.id)}
												{...renameIme.props} onBlur={(e) => { renameIme.props.onBlur(); commitTreeRename(actor.id, !e.relatedTarget); }} aria-label="重命名对话" data-actor-rename-input={actor.id}
												className="h-6 min-w-0 flex-1 rounded-[4px] border border-input-focus bg-input-surface px-1.5 text-meta font-medium text-ink focus:outline-none max-md:h-9" />
											<button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => commitTreeRename(actor.id, true)} aria-label="保存" className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-ok hover:bg-hover max-md:size-9">
												<Check className="size-3.5" aria-hidden="true" />
											</button>
										</div> :
										<div className={["flex w-full items-center gap-1 rounded-sm pr-1 transition-colors", on ? "bg-selected text-ink" : "hover:bg-hover"].join(" ")}>
											<button
												type="button" data-actor-row={actor.id} aria-current={on ? "true" : undefined}
												onClick={(e) => {
													if (e.detail > 0) e.currentTarget.blur();
													if (isNarrowViewport() || (artifactsOpen && !pageFitsTreeSplit(pageRef.current, true)) || (conversationRef.current && getComputedStyle(conversationRef.current).display === "none")) setTreeOpen(false);
													onSelectActor(actor.id); }}
												style={{ paddingLeft: padLeft }}
												className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-sm py-2 pr-1 text-left outline-none focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus max-md:py-2.5"
											>
												<span className="flex w-full min-w-0 items-center gap-1.5">
													<ActorStatusDot status={status} />
													<span data-actor-row-issue={!isRoot && ctx.issueTitle === ctx.title ? ctx.issueId : undefined} data-actor-row-title={actor.id} title={ctx.title} className="min-w-0 flex-1 truncate text-meta font-medium text-ink">{ctx.title}</span>
													{!isRoot && actor.updatedAt > 0 && <span data-actor-row-time="" className="shrink-0 whitespace-nowrap text-[11px] text-muted num-tabular"
														title={actor.delegatedAt ? `当前工单委派时间：${formatShortMonthDayTime(actor.delegatedAt, now)}` : undefined}>
														{formatRelativeTime(actor.updatedAt, now)}
														{actor.delegatedAt ? <span data-actor-row-delegated-at={actor.delegatedAt} className="sr-only">· 委派于 {formatLocalTime(actor.delegatedAt, now)}</span> : null}
													</span>}
												</span>
												{!isRoot && <span className="flex w-full min-w-0 items-center gap-1.5 pl-3 text-[11px] leading-4 text-faint num-tabular">
													{ctx.issueId && ctx.issueTitle !== ctx.title && <span data-actor-row-issue={ctx.issueId} title={ctx.issueTitle || ctx.issueId} className="min-w-0 flex-1 truncate text-accent">{ctx.issueTitle || ctx.issueId}</span>}
													{ctx.modelLabel && <span data-actor-row-model={ctx.modelLabel} title={ctx.modelLabel} className="min-w-0 max-w-[42%] truncate rounded-[4px] bg-well px-1 text-[10.5px] text-muted">{ctx.modelLabel}</span>}
													<span data-actor-row-status="" className={`shrink-0 whitespace-nowrap ${status === "running" ? "text-live" : status === "error" || status === "failed" ? "text-danger-ink" : needsActorAttention(status) ? "text-warn-ink" : "text-muted"}`}>{ctx.statusLabel}</span>
												</span>}
											</button>
											{!isRoot &&
												<button
													type="button" data-rename-actor={actor.id} aria-label={`重命名 ${ctx.title}`} title="重命名"
													onClick={(e) => {
														e.stopPropagation();
														const initialDraft = ctx.isCustomName ? actor.name : ctx.title;
														renameBaselineRef.current = { id: actor.id, initial: initialDraft.trim() };
														setRenamingId(actor.id);
														setRenameDraft(initialDraft);
														}}
													className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-faint opacity-0 transition-opacity hover:bg-hover hover:text-ink group-hover/row:opacity-100 focus-visible:opacity-100 max-md:size-11 max-md:opacity-100 pointer-coarse:opacity-100"
												>
													<Pencil className="size-3 max-md:size-3.5" aria-hidden="true" />
												</button>}
										</div>}
								</li>
							);
						})}
						{hiddenHistoryCount > 0 && <li className="px-2 pt-2">
							<button type="button" data-branch-show-all="" onClick={() => setStatusFilter("all")} className="flex h-8 w-full items-center justify-center rounded-sm border border-rule bg-well/60 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-ink">
								查看全部 {actors.length} 个对话（已折叠 {hiddenHistoryCount} 条历史）
							</button>
						</li>}
						{loadMore && <li className="flex justify-center pt-2"><Button size="sm" variant="ghost" data-branch-load-more="" onClick={loadMore}>加载更多</Button></li>}
					</ul>
				</nav>
			)}

			<div ref={conversationRef} data-conversation-column="" className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${selected ? "rounded-md border border-card-edge bg-sheet max-md:rounded-none max-md:border-0" : ""} ${effectiveTreeOpen ? "max-md:hidden @max-[604px]:hidden" : ""}`}>
				{selected ? renderConversation({
					actor: selected, issues: selectedIssues, headerLeading, headerTrailing,
					issueStrip: showIssuesPanel ? <div data-linked-issue-strip="" data-touch-compact="" className={["flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-rule px-3 py-2 [scrollbar-width:none]", hideInline].join(" ")}>
						<span className="shrink-0 text-caption text-muted">{primaryIssueId ? "其他关联工单" : "关联工单"}</span>
						{extraSelectedIssues.slice(0, 12).map((issue) => {
							const cls = classify(issue), ids = selectedIssues.map((i) => i.id);
							return <button
									key={issue.id} type="button" title={`${issue.id} · ${cls.label} · ${issue.title}`} onClick={() => onOpenIssue(issue.id, ids)}
									className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-pill border border-card-edge bg-sheet px-2 text-[11px] text-ink-2 hover:border-edge hover:text-ink max-md:h-8"
								><span className={`size-1.5 rounded-pill ${cls.dotClass ?? ISSUE_COLUMN_META[cls.column].dotClass}`} aria-hidden="true" /><span className="max-w-52 truncate">{issue.title || issue.id}</span></button>;
						})}
					</div> : null,
					issueCardHiddenClass: showIssuesPanel ? hideInline : undefined, onRenameActor: handleRenameActor,
					onOpenIssue: (issueId, list) => onOpenIssue(issueId, list ?? selectedIssues.map((i) => i.id)), onBack,
				}) : !actorId ? <div data-conversations-empty="" className="m-auto max-w-sm space-y-1.5 px-6 text-center"><p className="text-meta font-medium text-ink">后台助手对话记录</p><p className="text-caption text-muted">{actors.some((a) => !isRootActor(a)) ? "选择左侧的后台助手，即可回看完整指令、工具调用与回复轨迹。" : "暂无后台助手记录，主对话派发后台任务后可在此回看。"}</p></div>
				: missingActorUrl && singleError ?
					<div role="alert" data-conversations-error="" className="m-auto flex max-w-sm flex-col items-center gap-2.5 px-6 text-center">
						<AlertCircle className="size-5 text-danger" aria-hidden="true" /><p className="text-meta font-medium text-ink">加载对话记录失败</p><p className="text-caption text-muted">{singleError}</p>
						<div className="flex items-center gap-2">
							<Button size="sm" variant="primary" data-conversations-retry="" onClick={retrySingle}><RefreshCw className="size-3.5" aria-hidden="true" /><span>重试</span></Button>
							<Button size="sm" variant="secondary" onClick={() => setTreeOpen(true)}>查看对话列表</Button>
						</div>
					</div>
				: missingActorUrl && singleSettledUrl === missingActorUrl ? <div data-conversations-not-found="" className="m-auto max-w-sm space-y-2 px-6 text-center"><p className="text-meta font-medium text-ink">未找到该对话记录</p><Button size="sm" variant="secondary" onClick={() => setTreeOpen(true)}>查看对话列表</Button></div>
				: <p className="m-auto text-meta text-muted">正在加载对话…</p>}
			</div>

			{selected && showIssuesPanel &&
				<div data-branch-summary-pane="" className={["hidden min-h-0 w-[304px] shrink-0 flex-col overflow-hidden rounded-md border border-card-edge bg-sheet shadow-soft", showSummary].join(" ")}>
					<BranchSummary actor={selected} issues={selectedIssues} classify={classify} onOpenIssue={onOpenIssue} onClose={() => setIssuesPanelOpen(false)} />
				</div>}
		</section>
	);
}
