import type { WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import { COLLABORATOR_ACTOR_LABEL, displayActorName, formatActorModelLabel, isRootActor } from "@/core/state/actor-label.ts";
import { ACTIVE_ISSUE_COLUMNS, CLOSE_UNDO_WINDOW_MS, statusActionQueueKey, ISSUE_COLUMN_META, formatBlockerLabel, groupIssuesByColumn, isIssueNeedsDecision, normalizePriority, type IssueColumn } from "@/core/state/issue-classify.ts";
import { formatLocalTime, formatRelativeTime } from "@/core/state/relative-time.ts";
import { cx, errorMessage, hasOpenNativeDialog, rovingTabKey } from "@/core/state/utils.ts";
import { moveIssueColumn, submitIssueAction, updateIssuePriority } from "@/data/issue-approval.ts";
import { HoverPrefetchController, RECENT_DONE_PAGE_LIMIT, useIssueStatus, useRecentDoneIssuesState } from "@/data/issue-feeds.ts";
import { shallowEqual, syncStore, useActorsMap, useOpenIssues, useSyncSlice, type SyncStore } from "@/data/sync-store.ts";
import { ContextualHint, markHintDone } from "@/ui/ContextualHint.tsx";
import { showToast } from "@/ui/feedback/Toast.tsx";
import { useUndoActionQueue } from "@/ui/feedback/draft-undo-hooks.ts";
import { VirtualList } from "@/ui/markdown/VirtualList.tsx";
import { Button } from "@/ui/primitives/Button.tsx";
import { PRIORITY_TITLES, PriorityIcon } from "@/ui/primitives/PriorityIcon.tsx";
import { IssueStatusIcon, StatusRing } from "@/ui/primitives/IssueStatusIcon.tsx";
import { NavigationIcon } from "@/ui/primitives/NavigationIcon.tsx";
import { ProjectTag } from "@/ui/primitives/ProjectTag.tsx";
import { PortalPopover, useMenuFocus } from "@/ui/primitives/Tooltip.tsx";
import { onReadingMemoryReset } from "@/core/state/reading-memory.ts";
import { BoundedMap, useMinuteNow, useViewportBelow } from "@/ui/view-memory.ts";
import {
	AlertCircle, ArrowLeftRight, Check, Paperclip, Plus, RefreshCw, X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { CreateIssueDialog } from "./CreateIssueDialog.tsx";

interface KanbanBoardProps {
	windowControls?: ReactNode;
	onCreateIssue?: () => void;
	onSelectIssue?: (issueId: string, list: readonly string[]) => void;
	onSelectActor?: (actorId: string) => void; store?: SyncStore; fetchImpl?: typeof fetch;
}
type CardMenu = { id: string; kind: "priority" | "move" };
type KanbanQuickFilter = "all" | "p01" | "pending";
type KanbanColumnRow = { kind: "issue"; id: string; issue: WireIssueSummary } | { kind: "load_more"; id: string };
const QUICK_FILTERS: readonly { id: KanbanQuickFilter; label: string }[] = [
	{ id: "all", label: "全部" }, { id: "p01", label: "P0–P1" }, { id: "pending", label: "待拍板" },
];
const priorityBounds = (anchor: HTMLElement) => anchor.closest<HTMLElement>("[data-kanban-card-shell]");
const KANBAN_DRAG_MIME = "application/x-leaf-kanban-issue";
const MOVABLE_COLUMNS: readonly Exclude<IssueColumn, "blocked">[] = ["todo", "doing", "parked", "closed"];
const COLUMN_STATUS: Record<IssueColumn, { glyph: "todo" | "running" | "blocked" | "parked" | "done"; cls: string }> = {
	todo: { glyph: "todo", cls: "text-faint" }, doing: { glyph: "running", cls: "text-live" },
	blocked: { glyph: "blocked", cls: "text-muted" }, parked: { glyph: "parked", cls: "text-faint" }, closed: { glyph: "done", cls: "text-ok" },
};
const BOARD_COLUMNS: readonly IssueColumn[] = [...ACTIVE_ISSUE_COLUMNS, "closed"];
const boardViewMemory = new Map<SyncStore, { query: string; filter: KanbanQuickFilter; col: IssueColumn; heights: Map<string, number> }>();
const getBoardViewMemory = (store: SyncStore) => {
	let memory = boardViewMemory.get(store);
	if (!memory) { memory = { query: "", filter: "all", col: "todo", heights: new BoundedMap(512) }; boardViewMemory.set(store, memory); }
	return memory;
};
onReadingMemoryReset(() => boardViewMemory.clear());
const columnLabel = (col: IssueColumn) => (col === "closed" ? "已完成（近期）" : ISSUE_COLUMN_META[col].label);
const shortColLabel = (col: IssueColumn) => (col === "closed" ? "已完成" : ISSUE_COLUMN_META[col].label);
const escapeAttr = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
const issueOf = (a: WireActor) => a.issueId ?? a.issue_id ?? null;
const formatAssigneeName = (id: string | null | undefined, actors: ReadonlyMap<string, { name: string }>) =>
	!id ? "未指派" : id === "user" || id === "owner" ? "你" : displayActorName(actors.get(id)?.name || id, id);
const sliceName = (a: WireActor) => {
	const explicit = String(a.meta?.slice ?? "").trim() || String(a.meta?.sliceName ?? "").trim();
	if (explicit) return explicit;
	const name = displayActorName(a.name, a.id);
	return (name && name !== COLLABORATOR_ACTOR_LABEL ? name : "") || formatActorModelLabel(a.model, a.id) || name || a.id;
};

export function KanbanBoard({
	onSelectIssue, onSelectActor, onCreateIssue, windowControls, store = syncStore, fetchImpl,
}: KanbanBoardProps) {
	const [createOpen, setCreateOpen] = useState(false);
	const openCreateDialog = onCreateIssue ?? (() => setCreateOpen(true));
	const openIssues = useOpenIssues(store), actorsMap = useActorsMap(store), classify = useIssueStatus(store), now = useMinuteNow();
	const {
		items: doneIssues, total: doneTotal, hasMore: doneHasMore, loading: doneLoading, loadingMore: doneLoadingMore,
		error: doneError, loadMoreError: doneLoadMoreError, settled: doneSettled, retry: retryDone, loadMore: loadMoreDone,
	} = useRecentDoneIssuesState(store, undefined, RECENT_DONE_PAGE_LIMIT, true, true);
	const runningWorkers = useSyncSlice((s) => s.getActors().filter((a) => a.status === "running" && issueOf(a)), shallowEqual, store);
	const boardMemory = getBoardViewMemory(store);
	const [query, setQuery] = useState(() => boardMemory.query), [quickFilter, setQuickFilter] = useState<KanbanQuickFilter>(() => boardMemory.filter), [mobileCol, setMobileCol] = useState<IssueColumn>(() => boardMemory.col);
	useEffect(() => { boardMemory.query = query; boardMemory.filter = quickFilter; boardMemory.col = mobileCol; }, [boardMemory, query, quickFilter, mobileCol]);
	const [menu, setMenu] = useState<CardMenu | null>(null), [restore, setRestore] = useState<CardMenu | null>(null), [pinned, setPinned] = useState<string>();
	const [tightBoard, setTightBoard] = useState(false), [expandedEmptyColumns, setExpandedEmptyColumns] = useState<ReadonlySet<IssueColumn>>(() => new Set());
	const closeMenu = () => { setRestore(menu); setMenu(null); };
	const moveAnchor = useRef<HTMLButtonElement>(null), priorityAnchor = useRef<HTMLButtonElement>(null);
	const menuRef = useMenuFocus(menu?.kind === "move" ? menu : null, moveAnchor, closeMenu, true);
	const [draggingId, setDraggingId] = useState<string | null>(null), [dropTargetCol, setDropTargetCol] = useState<IssueColumn | null>(null);
	const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
	const { enqueue: enqueueUndo, pending } = useUndoActionQueue();
	const pendingStatus = useMemo(() => new Set(pending.map(entry => entry.draftKey)), [pending]);
	const boardRootRef = useRef<HTMLDivElement>(null), boardViewportRef = useRef<HTMLDivElement>(null), draggingIdRef = useRef<string | null>(null);
	const hoverPrefetchRef = useRef<HoverPrefetchController | null>(null);
	hoverPrefetchRef.current ??= new HoverPrefetchController();
	const hoverPrefetch = hoverPrefetchRef.current;
	useEffect(() => () => hoverPrefetch.dispose(), [hoverPrefetch]);
	useLayoutEffect(() => {
		const node = boardViewportRef.current;
		if (!node || typeof ResizeObserver === "undefined") return;
		const sync = () => {
			// JSDOM and hidden panes report zero. Keep the roomy layout until a real
			// viewport measurement is available so an empty column stays discoverable.
			if (node.clientWidth > 0) setTightBoard(node.clientWidth < 1_080);
		};
		sync();
		const observer = new ResizeObserver(sync);
		observer.observe(node);
		return () => observer.disconnect();
	}, []);
	const q = query.trim().toLowerCase(), filtering = Boolean(q) || quickFilter !== "all";
	const grouped = useMemo(() => {
		const raw = { ...groupIssuesByColumn(openIssues, classify), closed: [...doneIssues] };
		if (!filtering) return raw;
		const match = (issue: WireIssueSummary) =>
			(quickFilter !== "p01" || normalizePriority(issue.priority) <= 1) &&
			(quickFilter !== "pending" || isIssueNeedsDecision(issue)) &&
			(!q || `${issue.id} ${issue.title}`.toLowerCase().includes(q));
		return { todo: raw.todo.filter(match), doing: raw.doing.filter(match), blocked: raw.blocked.filter(match), parked: raw.parked.filter(match), closed: raw.closed.filter(match) };
	}, [openIssues, classify, doneIssues, filtering, q, quickFilter]);
	const matches = BOARD_COLUMNS.filter((col) => grouped[col].length);
	const mobile = useViewportBelow(768), firstMatch = filtering ? matches[0] : undefined, multiple = matches.length > 1;
	const emptyLabel = !filtering ? "暂无工单" : matches.length || doneError ? "本列无匹配" : "没有匹配的工单";
	// Follow a new search or a late result, never a manual tab change or a refresh of the same column.
	const manualTab = useRef(false), autoDefaultedCol = useRef(false);
	useLayoutEffect(() => { manualTab.current = false; }, [q, quickFilter]);
	useEffect(() => {
		if (!mobile || !doneSettled || filtering || manualTab.current || autoDefaultedCol.current) return;
		autoDefaultedCol.current = true;
		if (grouped.todo.length > 0) return;
		const firstNonEmpty = BOARD_COLUMNS.find((col) => grouped[col].length > 0);
		if (firstNonEmpty && firstNonEmpty !== mobileCol) setMobileCol(firstNonEmpty);
	}, [mobile, doneSettled, filtering, grouped, mobileCol]);
	useLayoutEffect(() => {
		if (!firstMatch || (mobile && (manualTab.current || multiple))) return;
		if (mobile) setMobileCol(firstMatch);
		// Align the first hit to the leading edge so adjacent hits also fit.
		boardRootRef.current?.querySelector(`[data-kanban-${mobile ? "jump" : "column"}="${firstMatch}"]`)
			?.scrollIntoView?.({ block: "nearest", inline: multiple ? "start" : "nearest" });
	}, [q, quickFilter, firstMatch, multiple, mobile]);
	// A move remounts the card, possibly twice on rollback. Never take focus back from a newer interaction.
	useLayoutEffect(() => {
		const root = boardRootRef.current;
		if (!root || !restore) return;
		const { id, kind } = restore, attr = escapeAttr(id);
		const card = root.querySelector<HTMLElement>(`[data-kanban-card="${attr}"]`);
		if (menu || hasOpenNativeDialog() || (document.activeElement !== document.body && document.activeElement !== card)) return setRestore(null);
		const col = BOARD_COLUMNS.find(c => grouped[c].some(issue => issue.id === id));
		if (col && mobileCol !== col) return setMobileCol(col);
		const trigger = root.querySelector<HTMLElement>(`[data-kanban-${kind}-trigger="${attr}"]:enabled`);
		(trigger ?? card ?? root.querySelector<HTMLElement>("[data-kanban-search]"))?.focus();
		// Focus scrolls a distant row into view before the virtualizer receives its scroll event.
		if (!busyIds.has(id)) { setPinned(id); setRestore(null); }
	}, [restore, menu, grouped, mobileCol, busyIds]);
	const workersByIssue = useMemo(() => {
		const out = new Map<string, WireActor[]>();
		for (const a of runningWorkers) out.set(issueOf(a)!, [...(out.get(issueOf(a)!) ?? []), a]);
		return out;
	}, [runningWorkers]);
	const withBusy = async (issueId: string, fn: () => Promise<void>) => {
		setBusyIds((prev) => new Set([...prev, issueId]));
		try { await fn(); } finally { setBusyIds((prev) => { const next = new Set(prev); next.delete(issueId); return next; }); }
	};
	const handleQuickPriority = async (issue: WireIssueSummary, nextPriority: number) => {
		closeMenu();
		if (busyIds.has(issue.id) || pendingStatus.has(statusActionQueueKey(issue.id)) || normalizePriority(issue.priority) === nextPriority) return;
		await withBusy(issue.id, async () => {
			try {
				await updateIssuePriority(issue, nextPriority, { store, fetchImpl });
				markHintDone("board"); showToast({ message: `已将 ${issue.id} 优先级改为 P${nextPriority}`, tone: "ok" });
			} catch (err) { showToast({ message: `修改优先级失败，已回滚：${errorMessage(err, "请稍后重试")}`, tone: "danger" }); }
		});
	};
	const cancelIssue = (issue: WireIssueSummary) => {
		closeMenu();
		if (busyIds.has(issue.id) || pendingStatus.has(statusActionQueueKey(issue.id))) return;
		const payload = { kind: "cancel" as const, issueId: issue.id, body: "" };
		enqueueUndo({
			id: issue.id + ":cancel:" + Date.now(), draftKey: statusActionQueueKey(issue.id), draftText: "",
			label: "已取消工单", showToast: true, windowMs: CLOSE_UNDO_WINDOW_MS, payload,
			commit: item => withBusy(issue.id, async () => {
				try { await submitIssueAction(item.payload, undefined, { store, fetchImpl }); }
				catch (err) { showToast({ message: errorMessage(err, "操作失败"), tone: "danger" }); }
			}),
		});
	};
	const handleMoveColumn = async (issue: WireIssueSummary, fromCol: IssueColumn, targetCol: IssueColumn) => {
		if (menu) closeMenu();
		else if (document.activeElement?.closest<HTMLElement>("[data-kanban-card-shell]")?.dataset.kanbanCardShell === issue.id) setRestore({ id: issue.id, kind: "move" });
		if (fromCol === targetCol || busyIds.has(issue.id) || pendingStatus.has(statusActionQueueKey(issue.id))) return;
		if (targetCol === "blocked") return showToast({ message: "「等待前置」会根据前置工单自动归类，无需手动拖入", tone: "warn" });
		const cls = classify(issue);
		if (cls.blockers.length > 0 && targetCol !== "closed") return showToast({ message: `存在未完成前置依赖（${formatBlockerLabel(cls.blockers)}），无法移入${shortColLabel(targetCol)}`, tone: "warn" });
		const hasAssignee = Boolean(issue.assigneeId?.trim());
		const fallbackAssigneeId = targetCol === "doing" && !hasAssignee ? store.getActors().find(isRootActor)?.id : undefined;
		if (targetCol === "doing" && !hasAssignee && !fallbackAssigneeId) return showToast({ message: "暂时找不到 Leaf，请稍后再试", tone: "warn" });
		await withBusy(issue.id, async () => {
			try {
				await moveIssueColumn(issue, fromCol, targetCol, { store, fetchImpl, ...(fallbackAssigneeId ? { assigneeId: fallbackAssigneeId } : {}) });
				markHintDone("board");
				showToast({ message: targetCol === "closed" ? `已完成工单 ${issue.id}` : targetCol === "parked" ? `已搁置工单 ${issue.id}` : `已将 ${issue.id} 移至「${shortColLabel(targetCol)}」`, tone: "ok" });
			} catch (err) { showToast({ message: `移动失败，已回滚：${errorMessage(err, "请稍后重试")}`, tone: "danger" }); }
		});
	};
	const clearDrag = () => { draggingIdRef.current = null; setDraggingId(null); setDropTargetCol(null); };
	const hasCardDrag = (dt: DataTransfer | null | undefined) => Boolean(draggingIdRef.current) && (!dt?.types?.length || Array.from(dt.types).includes(KANBAN_DRAG_MIME));
	const handleColumnDrop = (col: IssueColumn, e: DragEvent<HTMLElement>) => {
		const activeId = draggingIdRef.current;
		if (!activeId || e.dataTransfer?.getData(KANBAN_DRAG_MIME) !== activeId) { if (activeId) clearDrag(); return; }
		e.preventDefault(); clearDrag();
		for (const from of BOARD_COLUMNS) {
			const issue = grouped[from].find((item) => item.id === activeId);
			if (issue) return void handleMoveColumn(issue, from, col);
		}
	};
	const colCountDisplay = (col: IssueColumn, len: number): string | number =>
		col === "closed" && doneError && len === 0 ? "—" : col === "closed" && !filtering && doneTotal !== null ? Math.max(doneTotal, len) : len;

	return (
		<div ref={boardRootRef} onBlur={() => setPinned(undefined)} data-kanban-root="" data-kanban-mobile-col={mobileCol} className="relative isolate flex h-full min-h-0 min-w-0 flex-col gap-2.5 [container-type:inline-size]">
			<div data-kanban-toolbar="" data-touch-compact="" className="flex flex-wrap items-center gap-2 shrink-0 min-w-0 before:absolute before:-inset-x-5 before:top-0 before:-z-10 before:hidden before:h-[38px] [&[data-tauri-drag-region]]:before:block">
				<div className="flex h-8 w-64 sm:w-72 max-w-full min-w-0 items-center gap-1.5 rounded-sm border border-card-edge bg-sheet px-2.5 shadow-xs focus-within:border-input-focus focus-within:ring-3 focus-within:ring-accent/15">
					<NavigationIcon name="search" className="size-3.5 shrink-0 text-faint" />
					<input type="text" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="筛选标题或编号…" aria-label="筛选看板工单" data-kanban-search=""
						className="h-full min-w-0 flex-1 bg-transparent text-caption text-ink placeholder:text-placeholder focus:outline-none" />
					{query && (
						<button type="button" aria-label="清空看板筛选" onClick={() => setQuery("")} className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted hover:text-ink">
							<X className="size-3" aria-hidden="true" />
						</button>
					)}
				</div>
				<div role="group" aria-label="看板优先级与状态筛选" className="inline-flex items-center gap-0.5 rounded-sm bg-segment-track p-0.5">
					{QUICK_FILTERS.map((f) => (
						<button key={f.id} type="button" aria-pressed={quickFilter === f.id} data-kanban-filter={f.id} onClick={() => setQuickFilter(f.id)}
							className={`h-7 rounded-[5px] px-2.5 text-caption font-medium whitespace-nowrap transition-colors ${quickFilter === f.id ? "bg-segment-on text-ink" : "text-muted hover:text-ink"}`}>
							{f.label}
						</button>
					))}
				</div>
				<div className="ml-auto flex shrink-0 items-center gap-2">
					<Button size="sm" variant="primary" data-kanban-new-issue="" onClick={openCreateDialog} className="h-8 shrink-0">
						<Plus className="size-3.5" aria-hidden="true" /><span>新建工单</span>
					</Button>
					{windowControls}
				</div>
			</div>
			{matches.length > 0 && <ContextualHint kind="board">这里汇总全部工单进展；卡片可直接拖动换列，点优先级可随时插队。</ContextualHint>}
			<nav aria-label="看板列" role="tablist" data-touch-compact=""
				onKeyDown={(e) => rovingTabKey(e, BOARD_COLUMNS.indexOf(mobileCol), BOARD_COLUMNS.length, (i) => { manualTab.current = true; setMobileCol(BOARD_COLUMNS[i]!); })}
				className="no-scrollbar flex shrink-0 gap-1.5 overflow-x-auto pb-0.5 md:hidden">
				{BOARD_COLUMNS.map((col) => {
					const active = mobileCol === col;
					return (
						<button key={col} type="button" role="tab" aria-selected={active} tabIndex={active ? 0 : -1} data-kanban-jump={col} data-kanban-active={active ? "true" : "false"}
							onClick={() => { manualTab.current = true; setMobileCol(col); }}
							className={cx("inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-pill px-3 text-caption transition-colors",
								active ? "bg-selected font-medium text-ink" : "bg-well text-muted hover:text-ink")}>
							<StatusRing glyph={COLUMN_STATUS[col].glyph} className={`size-3.5 shrink-0 ${COLUMN_STATUS[col].cls}`} />
							{columnLabel(col)}<span className="num-tabular text-muted">{colCountDisplay(col, grouped[col].length)}</span>
						</button>
					);
				})}
			</nav>
			<div
				ref={boardViewportRef}
				data-kanban-board=""
				className="relative flex min-h-0 min-w-0 flex-1 gap-[5px] @[732px]:gap-2 @[940px]:gap-2.5 overflow-x-auto overscroll-contain scroll-smooth pb-1 max-md:overflow-x-hidden"
			>
				{BOARD_COLUMNS.map((col) => {
					const items = grouped[col], ids = items.map((i) => i.id), colStatus = COLUMN_STATUS[col];
					const emptySecondary = (col === "blocked" || col === "parked") && items.length === 0;
					const collapsed = !mobile && tightBoard && emptySecondary && !expandedEmptyColumns.has(col);
					const colRows: KanbanColumnRow[] = items.map((issue) => ({ kind: "issue", id: issue.id, issue }));
					if (col === "closed" && !filtering && items.length > 0 && (doneHasMore || doneLoadingMore || Boolean(doneLoadMoreError))) {
						colRows.push({ kind: "load_more", id: "row:closed-load-more" });
					}
					const isDropOver = dropTargetCol === col && draggingId !== null;
					const dropRing = isDropOver ? (col === "blocked" ? " ring-2 ring-warn/50 bg-warn-surface/30" : " ring-2 ring-accent/50 bg-accent/5") : "";
					const colEmptyNode = col === "closed" && doneError && !isDropOver ? (
						<div role="alert" data-kanban-done-error="" className="flex w-full flex-col items-center gap-2 rounded-lg border border-danger-edge bg-danger-surface px-3 py-8 text-center">
							<AlertCircle className="size-4 text-danger" aria-hidden="true" />
							<p className="text-caption font-medium text-danger-ink">已完成工单加载失败</p><p className="text-[11.5px] text-muted">{doneError}</p>
							<Button size="sm" variant="secondary" data-kanban-done-retry="" disabled={doneLoading} onClick={retryDone}><RefreshCw className="size-3" aria-hidden="true" /><span>重试</span></Button>
						</div>
					) : (
						<div className="flex min-h-full w-full items-start justify-center">
							<div className="flex w-full flex-col items-center gap-1.5 rounded-lg border border-dashed border-card-edge px-3 py-3 text-center">
								<StatusRing glyph={colStatus.glyph} className={`size-4 ${colStatus.cls} opacity-60`} />
								<p className="text-caption text-muted">{isDropOver && col !== "blocked" ? `松开移入${shortColLabel(col)}` : emptyLabel}</p>
							</div>
						</div>
					);
					return (
						<section key={col} data-kanban-column={col} data-kanban-drop-active={isDropOver ? "true" : undefined} aria-label={`${columnLabel(col)}（${items.length}）`}
							onDragOver={(e) => {
								if (!hasCardDrag(e.dataTransfer)) return;
								e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
								if (dropTargetCol !== col) setDropTargetCol(col);
							}}
							onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node) && dropTargetCol === col) setDropTargetCol(null); }} onDrop={(e) => handleColumnDrop(col, e)}
							className={cx(collapsed
								? "flex h-full min-h-0 w-16 min-w-16 max-w-16 flex-none flex-col overflow-hidden rounded-xl bg-column transition-shadow"
								: "flex min-h-0 min-w-[184px] !min-w-[184px] max-w-[360px] [container-type:inline-size] flex-1 basis-0 flex-col overflow-hidden rounded-xl bg-column transition-shadow max-md:w-full max-md:!min-w-0 max-md:max-w-none",
								dropRing, mobileCol !== col && "max-md:hidden")}>
								{collapsed ? <button type="button" data-kanban-column-collapsed="" aria-expanded="false" onClick={() => setExpandedEmptyColumns((current) => new Set([...current, col]))}
									className="m-1 flex min-h-24 flex-1 flex-col items-center justify-center gap-1 rounded-lg bg-sheet/70 px-1 text-[11px] font-medium text-ink hover:bg-hover">
									<span style={{ writingMode: "vertical-rl" }}>{columnLabel(col)}</span><span className="font-mono text-muted num-tabular">0</span>
								</button> : <header className="flex max-md:hidden h-14 min-w-0 shrink-0 items-center gap-2 px-3.5 @max-[180px]:gap-1 @max-[180px]:px-2">
								<StatusRing glyph={colStatus.glyph} className={`size-4 shrink-0 @max-[165px]:hidden ${colStatus.cls}`} />
								<h3 className="min-w-0 truncate text-meta font-semibold text-ink">{columnLabel(col)}</h3>
								<span data-kanban-count={col} className="shrink-0 text-caption text-faint num-tabular">{colCountDisplay(col, items.length)}</span>
							</header>}
							{col === "closed" && doneError && items.length > 0 && (
								<div role="alert" data-kanban-done-error="" className="mx-2 mb-1.5 flex items-center justify-between gap-2 rounded-lg border border-danger-edge bg-danger-surface px-2.5 py-1.5 text-caption text-danger-ink">
									<span className="min-w-0 truncate" title={doneError}>近期归档加载失败：{doneError}</span>
									<Button size="sm" variant="secondary" data-kanban-done-retry="" disabled={doneLoading} onClick={retryDone}>重试</Button>
								</div>
							)}
							{!collapsed && <VirtualList items={colRows} pinnedIndex={ids.indexOf(menu?.id ?? restore?.id ?? pinned ?? "")} getKey={(row) => row.id}
								estimateSize={112} overscan={2} scrollKey={`kanban:${col}`} persistScroll rowHeights={boardMemory.heights}
								scrollClassName="overscroll-contain px-2 pt-1 pb-2 @max-[180px]:px-1" empty={colEmptyNode}
								renderItem={(row: KanbanColumnRow) => {
									if (row.kind === "load_more") {
										const totalCount = doneTotal !== null ? Math.max(doneTotal, items.length) : null;
										const label = doneLoadingMore ? "正在加载…" : doneLoadMoreError ? "重试加载更多" : totalCount !== null && totalCount > items.length ? `加载更多（已显示 ${items.length} / ${totalCount}）` : "加载更多";
										return (
											<div className="flex flex-col items-stretch gap-1 pb-2">
												{doneLoadMoreError && <p role="alert" data-kanban-load-more-error="" className="px-1 text-caption text-danger-ink">{doneLoadMoreError}</p>}
												<Button size="sm" variant="secondary" data-kanban-load-more="" disabled={doneLoadingMore} onClick={loadMoreDone} className="w-full justify-center">
													{doneLoadingMore && <RefreshCw className="size-3 animate-spin" aria-hidden="true" />}<span>{label}</span>
												</Button>
											</div>
										);
									}
									const { issue } = row, cls = classify(issue), workers = workersByIssue.get(issue.id) ?? [], busy = busyIds.has(issue.id) || pendingStatus.has(statusActionQueueKey(issue.id));
									const p = normalizePriority(issue.priority), editingP = menu?.id === issue.id && menu.kind === "priority", moving = menu?.id === issue.id && menu.kind === "move";
									const priority = <PriorityIcon priority={p} />;
									return (
										<div className="pb-2">
											<div data-kanban-card-shell={issue.id} draggable={!busy}
												onDragStart={(e) => {
													if (busy || e.target !== e.currentTarget) return;
													draggingIdRef.current = issue.id; setDraggingId(issue.id);
													e.dataTransfer?.setData(KANBAN_DRAG_MIME, issue.id); if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
												}}
												onDragEnd={clearDrag}
												onPointerEnter={() => hoverPrefetch.schedule(issue.id, { includeReplies: true, fetchImpl })}
												onPointerLeave={() => hoverPrefetch.cancel(issue.id)}
												onPointerDown={() => hoverPrefetch.cancelExcept(issue.id)}
											className={cx("group relative w-full min-w-0 overflow-visible rounded-lg bg-sheet px-3 py-3 text-left @max-[180px]:px-2",
													"transition-[background-color,opacity] hover:bg-hover focus-within:ring-2 focus-within:ring-accent/40",
													(col === "parked" || col === "closed") && "opacity-80", draggingId === issue.id && "opacity-50 ring-2 ring-accent/40", busy && "opacity-60")}>
												<div data-touch-compact="" className="flex min-w-0 items-center justify-between gap-1.5">
													<div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
														{col === "closed" ? priority : (
															<button ref={editingP ? priorityAnchor : null} type="button" disabled={busy} data-kanban-priority-trigger={issue.id}
																aria-label={`修改 ${issue.id} 优先级（当前 P${p}）`} title="点击修改优先级" aria-haspopup="listbox" aria-expanded={editingP}
																onClick={(e) => { e.stopPropagation(); setMenu(editingP ? null : { id: issue.id, kind: "priority" }); }}
																onKeyDown={(e) => {
																	if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
																	e.preventDefault(); setMenu({ id: issue.id, kind: "priority" });
																}}
																className="relative z-10 -ml-1 inline-flex size-6 items-center justify-center rounded-md hover:bg-selected focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-md:h-7">
																{priority}
															</button>
														)}
														{editingP && <PortalPopover open anchorRef={priorityAnchor} positionFrom={priorityBounds} placement="right-start" estWidth={144} estHeight={140} offset={4}
															role="listbox" ariaLabel={`选择 ${issue.id} 优先级`} dataAttrs={{ "data-kanban-priority-menu": issue.id }} onClose={closeMenu}
															className="z-50 w-36 rounded-md border border-rule bg-sheet p-1 text-meta shadow-menu">
															{PRIORITY_TITLES.map((_, opt) => (
																<button key={opt} type="button" role="option" aria-selected={p === opt} data-kanban-priority-option={opt}
																	onClick={(e) => { e.stopPropagation(); void handleQuickPriority(issue, opt); }}
																	className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-ink-2 transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:font-semibold focus-visible:outline-none aria-selected:bg-selected aria-selected:font-medium aria-selected:text-ink">
																	<PriorityIcon priority={opt} showLabel />
																	{p === opt && <Check aria-hidden="true" className="ml-auto size-3.5 shrink-0 self-center text-muted" strokeWidth={1.5} />}
																</button>
															))}
														</PortalPopover>}
														<span data-kanban-issue-id={issue.id} className="shrink-0 font-mono text-[11px] text-faint num-tabular">{issue.id}</span>
														{isIssueNeedsDecision(issue)
															? <span data-kanban-needs-decision={issue.id} className="inline-flex items-center gap-1 text-caption text-warn-ink" title={cls.title}><IssueStatusIcon state={cls} />待拍板</span>
															: col === "doing" && <span className="inline-flex items-center gap-1 text-caption text-muted" title={cls.title}><IssueStatusIcon state={cls} />{cls.label}</span>}
														{cls.label === "已取消" && <span data-kanban-cancelled={issue.id} className="shrink-0 text-caption text-muted">已取消</span>}
													</div>
													<button ref={moving ? moveAnchor : null} type="button" disabled={busy} data-kanban-move-trigger={issue.id} aria-label={`移动 ${issue.id} 到其他列`} aria-expanded={moving} title="移动到其他列"
														onClick={(e) => { e.stopPropagation(); setMenu(moving ? null : { id: issue.id, kind: "move" }); }}
														className="relative z-10 inline-flex size-6 shrink-0 items-center justify-center rounded-[4px] text-faint opacity-0 transition-opacity hover:bg-hover hover:text-ink group-hover:opacity-100 focus-visible:opacity-100 max-md:size-7 max-md:opacity-100">
														<ArrowLeftRight className="size-3" aria-hidden="true" />
													</button>
												</div>
												{moving && (
													<div ref={menuRef} data-kanban-move-menu={issue.id} data-touch-compact="" role="group" aria-label={`移动 ${issue.id} 到列`}
														className="relative z-10 mt-1.5 flex flex-wrap items-center gap-1 rounded-sm border border-rule bg-well/80 p-1">
														{MOVABLE_COLUMNS.filter((c) => c !== col).map((target) => (
															<button key={target} type="button" data-kanban-move-to={target}
																onClick={(e) => {
																	e.stopPropagation();
																	void handleMoveColumn(issue, col, target);
																}}
																className={cx(
																	"rounded-[4px] bg-sheet px-1.5 py-0.5 text-[11px] font-medium text-ink-2",
																	"shadow-xs transition-colors hover:bg-hover hover:text-ink",
																)}>
																{col === "closed" && target === "todo" ? "重新打开" : shortColLabel(target)}
															</button>
														))}
														{col !== "closed" && (
															<button type="button" data-kanban-cancel={issue.id}
																onClick={() => cancelIssue(issue)}
																className="rounded bg-sheet px-1.5 py-0.5 text-[11px] text-danger-ink hover:bg-hover">
																取消工单
															</button>
														)}
													</div>
												)}
												<button type="button" data-kanban-card={issue.id} title={issue.title} onFocus={() => hoverPrefetch.schedule(issue.id, { includeReplies: true, fetchImpl })} onBlur={() => hoverPrefetch.cancel(issue.id)} onClick={() => { hoverPrefetch.yieldToSelection(issue.id); onSelectIssue?.(issue.id, ids); }}
													className="block w-full min-w-0 cursor-pointer text-left focus-visible:outline-none after:absolute after:inset-0 after:rounded-lg after:content-['']">
													<span className="mt-1.5 line-clamp-2 text-meta leading-5 font-medium text-ink [overflow-wrap:anywhere]">
														{issue.title}
													</span>
												</button>
												{workers.length > 0 && (() => {
													const delegatedAt = workers.reduce((max, w) => (typeof w.delegatedAt === "number" && w.delegatedAt > max ? w.delegatedAt : max), 0);
													const delegatedLabel = delegatedAt > 0 ? formatLocalTime(delegatedAt, now) : "";
													return (
														<button type="button" data-touch-compact="" data-kanban-worker={workers[0]!.id} onClick={(e) => { e.stopPropagation(); onSelectActor?.(workers[0]!.id); }}
															title={`正在处理 · ${workers.map(sliceName).join(" / ")}${delegatedLabel ? ` · 委派于 ${delegatedLabel}` : ""} · 查看对话`}
															className={cx("relative z-10 mt-1.5 inline-flex max-w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-sm py-0.5 text-caption text-muted",
																"transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40")}>
															<span className="size-1.5 shrink-0 animate-breathe rounded-pill bg-state-running" aria-hidden="true" />
															<span className="min-w-0 truncate">正在处理 · <span className="text-muted">{workers.map(sliceName).join(" / ")}</span>
																{delegatedLabel ? <span data-kanban-worker-delegated-at={delegatedAt} className="text-faint"> · 委派于 {delegatedLabel}</span> : null}</span>
														</button>
													);
												})()}
												{cls.blockers.length > 0 && (
													<p data-kanban-blocker={issue.id} className="mt-1.5 inline-flex max-w-full min-w-0 items-center gap-1 overflow-hidden py-0.5 text-caption text-muted">
														<span className="truncate">{formatBlockerLabel(cls.blockers)}</span>
													</p>
												)}
												<div data-kanban-card-footer="" className="mt-2 flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 text-caption text-muted num-tabular">
													<span className="inline-flex max-w-full min-w-0 shrink-0" data-kanban-assignee={issue.assigneeId ?? ""}><ProjectTag name={formatAssigneeName(issue.assigneeId, actorsMap)} /></span>
													<span className="flex shrink-0 items-center gap-1 whitespace-nowrap text-faint">
														{issue.hasArtifacts && <><span className="inline-flex items-center gap-0.5"><Paperclip className="size-3" /><span>{issue.artifactCount}</span></span><span aria-hidden="true">·</span></>}
														<span>{formatRelativeTime(issue.updatedAt, now)}</span>
													</span>
												</div>
											</div>
										</div>
									);
								}}
							/>}
						</section>
					);
				})}
				<div
					aria-hidden="true"
					className="pointer-events-none sticky right-0 top-0 z-10 w-8 shrink-0 self-stretch max-md:hidden"
					style={{ marginLeft: -32, background: "linear-gradient(to left, var(--sheet), transparent)" }}
				/>
			</div>

			{!onCreateIssue && (
				<CreateIssueDialog open={createOpen} setOpen={setCreateOpen} store={store} fetchImpl={fetchImpl} />
			)}
		</div>
	);
}
