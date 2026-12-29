import { createImeGuard } from "@/core/state/ime-composition.ts";
import type { WireArtifactTab } from "@/core/protocol/types.ts";
import type { DraftRequest, DraftResult } from "@/core/security/frame-bridge.ts";
import { extractDeliverableIssueId, isDeliverableTabNew, isSameArtifactTarget, normalizeArtifactPath, resolveArtifactTabTitle, resolveRefAction } from "@/core/state/issue-artifacts.ts";
import { hasOpenOwnerRequests, isClosedIssueState } from "@/core/state/issue-classify.ts";
import { formatRelativeTime } from "@/core/state/relative-time.ts";
import { errorMessage, isAbortError, rovingTabKey } from "@/core/state/utils.ts";
import { useArtifactMetaByTarget } from "@/data/artifact-html-cache.ts";
import { coldCache, type ColdCache } from "@/data/cold-cache.ts";
import { syncStore as defaultSyncStore, useIssueById, useSyncSlice, useUnreadCutoverAt, type SyncStore } from "@/data/sync-store.ts";
import { getTitleStore } from "@/data/artifact-titles.ts";
import { useLatest } from "@/ui/use-latest.ts";
import { Button } from "@/ui/primitives/Button.tsx";
import { NavigationIcon } from "@/ui/primitives/NavigationIcon.tsx";
import { useMinuteNow, useViewportBelow } from "@/ui/view-memory.ts";
import { AlertCircle, ArrowLeft, ExternalLink, RefreshCw, Ticket, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { resolveOpenInNewTabUrl } from "./artifact-loader.ts";
import { ArtifactIssueId, ArtifactOverflow, ArtifactStage, artifactKindIcon, useMarkArtifactRead } from "./ArtifactsPane.tsx";

interface HumanArtifactListItem {
	id: string; path: string; rawPath?: string; name: string; label: string; title?: string;
	kind: "html" | "md" | "txt" | "image" | "video" | "csv" | "pdf" | "binary" | "code" | "diff";
	format?: string; issueId: string; issueTitle: string; issueStatus: string; projectId: string | null; updatedAt: number; openRequestCount?: number;
}
interface ArtifactsLibraryPageProps {
	windowControls?: ReactNode;
	selectedPath?: string | null; selectedIssueId?: string | null; selectedRef?: string | null; resetFiltersSeq?: number;
	onSelectPath?: (path: string | null, issueId?: string, replace?: boolean) => void;
	onSelectRef?: (ref: string | null, returnPath?: string | null) => void; onMobilePreviewChange?: (open: boolean) => void;
	onOpenIssue?: (issueId: string) => void; onRefClick?: (refTarget: string) => void;
	onHtmlDraft?: (request: DraftRequest, issueId: string) => DraftResult | Promise<DraftResult>;
	cache?: ColdCache; fetchImpl?: typeof fetch; store?: SyncStore;
}
type StatusScope = "all" | "pending" | "open" | "closed";
type KindFilter = "all" | HumanArtifactListItem["kind"];
const SCOPES = [{ id: "all", label: "全部" }, { id: "pending", label: "待拍板" }, { id: "open", label: "进行中" }, { id: "closed", label: "已完成" }] as const;
const KIND_BADGE: Record<HumanArtifactListItem["kind"], string> = { html: "HTML", md: "Markdown", image: "图片", video: "视频", csv: "CSV", pdf: "PDF", code: "代码", diff: "Diff", txt: "文本", binary: "文件" };
const KIND_LABELS = { all: "全部", ...KIND_BADGE, binary: "其他" };
const KINDS = (Object.keys(KIND_LABELS) as KindFilter[]).map(id => ({ id, label: KIND_LABELS[id] }));
const fileBasename = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

// Let the prefix yield first, keeping platform names and extensions readable.
function fileLabel(name: string) {
	const chars = Array.from(name), long = chars.length > 20;
	const suffix = long
		? name.match(/^.{4,}([-_ ].{9,20})$/u)?.[1] ?? chars.slice(-12).join("")
		: name.match(/\.[^.]+$/u)?.[0];
	if (!suffix || suffix === name) return name;
	return <span className="flex min-w-0">
		<span className="min-w-0 truncate">{name.slice(0, -suffix.length)}</span>
		<span dir="rtl" className={`shrink-0 truncate ${long ? "max-w-[calc(100%_-_4ch)]" : "max-w-full"}`}><bdi dir="ltr">{suffix}</bdi></span>
	</span>;
}

function resolveArtifactStatus(item: HumanArtifactListItem, store: SyncStore) {
	const live = store.getIssueById(item.issueId), raw = (live?.status ?? live?.state ?? item.issueStatus ?? "").trim().toLowerCase();
	if (isClosedIssueState(raw)) return { scope: "closed" as const, label: raw === "cancelled" || raw === "not_planned" ? "已取消" : "已完成", tone: "neutral" as const };
	if (live ? hasOpenOwnerRequests(live) : (item.openRequestCount ?? 0) > 0) return { scope: "pending" as const, label: "待拍板", tone: "warn" as const };
	if (raw === "todo") return { scope: "open" as const, label: "待办", tone: "neutral" as const };
	return { scope: "open" as const, label: "进行中", tone: "info" as const };
}

const CATALOG = "artifacts:human-embedded", PAGE_SIZE = 200;
function matchesPath(item: HumanArtifactListItem, path: string) { return isSameArtifactTarget(item.path, path) || isSameArtifactTarget(item.rawPath, path); }
const NO_TARGETS: string[] = [];
interface ArtifactPage { items: HumanArtifactListItem[]; hasMore?: boolean; total?: number }
// Keep a visible row mounted when the next list no longer contains it.
function useArtifactQuery(params: string, cache: ColdCache, fetchImpl: typeof fetch | undefined, version: string, detail?: { listed?: HumanArtifactListItem; checkingFilter: boolean }) {
	const key = params === `limit=${PAGE_SIZE}` ? CATALOG : `${CATALOG}:${params}`, [result, setResult] = useState<{ key: string; page?: ArtifactPage; error?: string }>({ key: "" });
	const listed = detail?.listed, holdDetail = detail?.checkingFilter && !listed && result.key === key && !!result.page;
	useEffect(() => {
		if (!params || holdDetail) return;
		if (listed) { setResult({ key, page: { items: [listed] } }); return; }
		const controller = new AbortController(), { signal } = controller;
		cache.fetchJson<ArtifactPage>(key, `/api/artifacts?${params}`, { signal, fetchImpl, version })
			.then(page => { if (!signal.aborted) setResult({ key, page }); })
			.catch(err => { if (!signal.aborted && !isAbortError(err)) setResult(prev => ({ key, page: prev.key === key ? prev.page : undefined, error: errorMessage(err, "加载交付物失败") })); });
		return () => controller.abort();
	}, [params, key, cache, fetchImpl, version, listed, holdDetail]);
	const page = result.key === key ? result.page : cache.peek<ArtifactPage>(key), loading = !!params && !page && result.key !== key;
	return { page, loading, previous: loading ? result.page : undefined, error: result.key === key ? result.error : undefined };
}

export function ArtifactsLibraryPage({
	selectedPath = null, selectedIssueId, selectedRef, resetFiltersSeq, windowControls, onSelectPath, onSelectRef, onMobilePreviewChange, onOpenIssue, onRefClick, onHtmlDraft, cache = coldCache, fetchImpl, store = defaultSyncStore,
}: ArtifactsLibraryPageProps) {
	// A desktop stage can be narrower than the list and preview combined.
	const section = useRef<HTMLElement>(null), [compact, setCompact] = useState(false);
	useLayoutEffect(() => {
		const el = section.current;
		if (!el) return;
		const measure = () => { const w = el.clientWidth; setCompact(w > 0 && w < 544); };
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, []);
	const issuesRev = useSyncSlice(s => s.getIssuesRev(), Object.is, store, store.subscribeIssues);
	const issuesVersion = store.getIssuesVersion(), mobileMode = useViewportBelow(768) || compact;
	const [query, setQuery] = useState(""), [debouncedQuery, setDebouncedQuery] = useState(""), [offset, setOffset] = useState(0);
	const [scope, setScope] = useState<StatusScope>("all"), [kind, setKind] = useState<KindFilter>("all");
	const [groupByIssue, setGroupByIssue] = useState(true), [reloadAttempt, setReloadAttempt] = useState(0);
	const [local, setLocal] = useState<HumanArtifactListItem>(), [localRef, setLocalRef] = useState<string | null>(null);
	const passiveFilterSelectionRef = useRef(false);
	const [keyboardId, setKeyboardId] = useState<string | null>(null);
	const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null);
	const [anchoredClosed, setAnchoredClosed] = useState<{ filterKey: string; item: HumanArtifactListItem } | null>(null);
	const [prevSel, setPrevSel] = useState({ path: selectedPath, issueId: selectedIssueId });
	const [searchIme] = useState(createImeGuard);
	const resetFilters = () => { setQuery(""); setDebouncedQuery(""); setOffset(0); setScope("all"); setKind("all"); setAnchoredClosed(null); };
	const [lastReset, setLastReset] = useState(resetFiltersSeq);
	if (lastReset !== resetFiltersSeq) { setLastReset(resetFiltersSeq); resetFilters(); }
	if (prevSel.path !== selectedPath || prevSel.issueId !== selectedIssueId) {
		setPrevSel({ path: selectedPath, issueId: selectedIssueId });
		if (!selectedPath || (anchoredClosed && (!matchesPath(anchoredClosed.item, selectedPath) || Boolean(selectedIssueId && anchoredClosed.item.issueId !== selectedIssueId)))) setAnchoredClosed(null);
	}
	const q = query.trim().toLowerCase(), filterKey = `${scope}:${kind}:${q}`;
	const reopenedAnchor = scope === "closed" && ! (selectedRef === undefined ? localRef : selectedRef) && anchoredClosed?.filterKey === filterKey && resolveArtifactStatus(anchoredClosed.item, store).scope !== "closed" ? anchoredClosed.item : undefined;
	const activePath = selectedPath ?? local?.path, activeIssueId = selectedPath ? selectedIssueId : local?.issueId, ref = selectedRef === undefined ? localRef : selectedRef;
	useEffect(() => {
		const trimmed = query.trim();
		if (!trimmed) { setDebouncedQuery(""); setOffset(0); return; }
		const timer = setTimeout(() => { setDebouncedQuery(trimmed); setOffset(0); }, 150);
		return () => clearTimeout(timer);
	}, [query]);
	const params = new URLSearchParams(), version = `${issuesVersion}:${reloadAttempt}`;
	if (debouncedQuery) params.set("q", debouncedQuery);
	if (scope !== "all") params.set("status", scope === "pending" ? "pending_reply" : scope);
	if (kind !== "all") params.set("kind", kind);
	params.set("limit", String(PAGE_SIZE)); if (offset) params.set("offset", String(offset));
	const { page, previous, loading, error } = useArtifactQuery(params.toString(), cache, fetchImpl, version);
	const items = page?.items ?? (!offset ? previous?.items : undefined) ?? [], hasMore = page?.hasMore, hasActiveFilter = !!q || scope !== "all" || kind !== "all";
	const isReopenedAnchor = useCallback((item: HumanArtifactListItem) => Boolean(reopenedAnchor && item.issueId === reopenedAnchor.issueId && matchesPath(item, reopenedAnchor.path)), [reopenedAnchor]);
	// Only the response for this query can confirm a full-text match. While it
	// loads, filter the previous page locally and keep excluded targets hidden.
	const searchPending = query.trim() !== debouncedQuery;
	const serverQueryReady = !!q && !searchPending && !!page;
	const matchesFilter = useCallback((item: HumanArtifactListItem, listed: boolean) => {
		if ((scope !== "all" && resolveArtifactStatus(item, store).scope !== scope) || (kind !== "all" && item.kind !== kind)) return false;
		if (!q || (listed && serverQueryReady)) return true;
		return `${item.label} ${item.name} ${item.path} ${item.issueId} ${item.issueTitle}`.toLowerCase().includes(q);
	}, [q, serverQueryReady, scope, kind, store, issuesRev]);
	const filtered = useMemo(() => {
		const base = items.filter((it) => matchesFilter(it, true) || isReopenedAnchor(it));
		return reopenedAnchor && !base.some(isReopenedAnchor) ? [reopenedAnchor, ...base] : base;
	}, [items, matchesFilter, isReopenedAnchor, reopenedAnchor]);
	const countLabel = !searchPending && page?.total !== undefined && Number.isFinite(page.total)
		? page.total
		: hasMore ? `${offset + filtered.length}+` : offset + filtered.length;
	const grouped = useMemo(() => {
		if (!groupByIssue) return null;
		const map = new Map<string, { issueId: string; issueTitle: string; status: ReturnType<typeof resolveArtifactStatus>; items: HumanArtifactListItem[] }>();
		for (const item of filtered) {
			const cur = map.get(item.issueId);
			if (cur) cur.items.push(item); else map.set(item.issueId, { issueId: item.issueId, issueTitle: item.issueTitle, status: resolveArtifactStatus(item, store), items: [item] });
		}
		return [...map.values()];
	}, [filtered, groupByIssue, store, issuesRev]);

	const filterReady = !loading && !error && !offset && !searchPending;
	const filterEmpty = filterReady && !hasMore && hasActiveFilter && filtered.length === 0 && !ref, mobilePreviewOpen = !filterEmpty && !!(activePath || ref);
	useEffect(() => { onMobilePreviewChange?.(mobilePreviewOpen); return () => onMobilePreviewChange?.(false); }, [mobilePreviewOpen, onMobilePreviewChange]);
	const target = ref || activePath, owner = ref && ref !== activePath ? null : activeIssueId;
	const match = (it: HumanArtifactListItem) => !!target && (!owner || owner === it.issueId) && (matchesPath(it, target) || (!owner && it.id === target));
	const [appliedFilter, setAppliedFilter] = useState(filterKey), checkingFilter = filterKey !== appliedFilter && hasActiveFilter && !ref && !!target;
	const listed = items.find(match), anchoredFallback = reopenedAnchor && match(reopenedAnchor) ? reopenedAnchor : undefined;
	const lookup = target && !filterEmpty ? new URLSearchParams({ path: target, ...(owner ? { issueId: owner } : {}) }).toString() : "";
	const detail = useArtifactQuery(lookup, cache, fetchImpl, version, { listed: listed ?? (!checkingFilter ? anchoredFallback : undefined), checkingFilter });
	const conn = useSyncSlice((s) => s.getConnectionStatus(), Object.is, store), prevConnRef = useRef(conn);
	useEffect(() => {
		const wasDown = prevConnRef.current !== "open"; prevConnRef.current = conn;
		if (wasDown && conn === "open" && (error || detail.error)) setReloadAttempt((n) => n + 1);
	}, [conn, error, detail.error]);
	const cached = owner && detail.loading ? detail.previous?.items.find(match) ?? cache.peek<ArtifactPage>(CATALOG)?.items.find(match) : undefined;
	const selected = listed ?? detail.page?.items.find(match) ?? cached ?? anchoredFallback;
	const reselect = checkingFilter && (!selected || !matchesFilter(selected, !!listed)), waiting = reselect && !filterEmpty && (!filterReady || (!selected && detail.loading));
	const showFirst = reselect || (!target && !mobileMode), activeItem = filterEmpty || waiting ? undefined : showFirst ? filtered[0] : selected;
	useEffect(() => {
		if (waiting) return;
		if (filterEmpty) {
			// An empty status tab hides the preview but must keep the issue ID
			// when multiple issues share a path and the user switches back.
			if (!q && kind === "all") return;
			if (onSelectPath && (selectedPath || activePath)) onSelectPath(null, undefined, true);
			else if (local) setLocal(undefined);
			return;
		}
		if (filterReady) {
			setAppliedFilter(filterKey);
			if (scope !== "closed") setAnchoredClosed((prev) => (prev ? null : prev));
			else if (activeItem && !ref && resolveArtifactStatus(activeItem, store).scope === "closed") {
				setAnchoredClosed((prev) => (prev && prev.filterKey === filterKey && prev.item === activeItem ? prev : { filterKey, item: activeItem }));
			}
		}
		if (!activeItem?.issueId || (owner && !reselect)) return;
		if (onSelectPath) onSelectPath(activeItem.path, activeItem.issueId, true); else if (reselect) setLocal(activeItem);
	}, [owner, activeItem, onSelectPath, waiting, reselect, filterReady, filterEmpty, filterKey, ref, scope, store, issuesRev]);
	// Only the mounted preview can load a new document title. Other rows
	// can reuse titles already learned by the shared cache.
	const metaTabs = useMemo<WireArtifactTab[]>(() => activeItem ? [activeItem] : [], [activeItem]);
	const artifactMetaByTarget = useArtifactMetaByTarget(metaTabs, NO_TARGETS, cache);
	const titles = getTitleStore(cache).titles;
	const titleOf = (it: HumanArtifactListItem) => resolveArtifactTabTitle(it) || artifactMetaByTarget.get(normalizeArtifactPath(it.path))?.title || titles.get(normalizeArtifactPath(it.path)) || fileBasename(it.name || it.path);
	const pathOwner = extractDeliverableIssueId(activePath);
	const fallback = ref || (pathOwner && (!owner || owner === pathOwner) && !detail.loading && !detail.error ? activePath : null);
	const action = fallback && !activeItem && !filterEmpty && !waiting ? resolveRefAction(fallback, "route") : null;
	const activeRefPreview = action?.kind === "artifact" ? action.tab : null;
	const previewTab = activeItem ? { ...activeItem, label: titleOf(activeItem) } : activeRefPreview;
	const keyboardItem = keyboardId ? filtered.find(item => item.id === keyboardId) : undefined;
	const highlighted = keyboardItem ?? activeItem;
	const previewIssueId = activeItem?.issueId, previewError = target && !filterEmpty && !waiting ? detail.error : error;
	const previewLoading = waiting ? !error : target && !filterEmpty ? detail.loading : loading || searchPending;
	const previewIssue = useIssueById(previewIssueId, store), cutover = useUnreadCutoverAt(store), now = useMinuteNow();
	// Remember kinds encountered across pages while a narrower server filter is active.
	const [catalog, setCatalog] = useState<{ scope: StatusScope; query: string; kinds: Set<KindFilter> }>();
	useEffect(() => {
		if (!page || kind !== "all") return;
		setCatalog(prev => {
			const known = (offset || page.hasMore) && prev?.scope === scope && prev.query === debouncedQuery ? prev.kinds : [];
			return { scope, query: debouncedQuery, kinds: new Set([...known, ...page.items.map(item => item.kind)]) };
		});
	}, [page, kind, offset, scope, debouncedQuery]);
	const available = new Set<KindFilter>(items.map(item => item.kind));
	if (catalog?.scope === scope && catalog.query === debouncedQuery && (kind !== "all" || offset || page?.hasMore)) {
		for (const id of catalog.kinds) available.add(id);
	}
	const visibleKinds = KINDS.filter(opt => opt.id === "all" || available.has(opt.id));
	const showKindFilters = visibleKinds.length > 1 || kind !== "all";
	const onContentReady = useMarkArtifactRead(previewTab, {
		issueId: previewIssue && previewIssueId, seen: previewIssue?.tabSeenAt, cutover, store, fetchImpl,
		visible: (mobilePreviewOpen || !mobileMode) && !passiveFilterSelectionRef.current && !searchPending && !checkingFilter && !filterEmpty,
	});
	const openInNewTabUrl = useMemo(() => resolveOpenInNewTabUrl(previewTab, previewIssueId), [previewTab, previewIssueId]);
	const retry = () => setReloadAttempt((n) => n + 1);
	const handleSelect = (item: HumanArtifactListItem) => { passiveFilterSelectionRef.current = false; setKeyboardId(null); setLocalRef(null); setAnchoredClosed(scope === "closed" && resolveArtifactStatus(item, store).scope === "closed" ? { filterKey, item } : null); if (onSelectPath) onSelectPath(item.path, item.issueId); else setLocal(item); };
	const select = useLatest(handleSelect);
	useEffect(() => { setKeyboardId(null); }, [filterKey, offset, target, owner, resetFiltersSeq]);
	useEffect(() => {
		if (!keyboardItem) return;
		const timer = setTimeout(() => select.current(keyboardItem), 120);
		return () => clearTimeout(timer);
	}, [keyboardItem]);
	const handleMobileBack = () => { setLocalRef(null); setLocal(undefined); setAnchoredClosed(null); onSelectPath?.(null); };
	const handlePreviewBack = () => { if (!ref) return handleMobileBack(); if (onSelectRef) onSelectRef(null, activePath); else setLocalRef(null); };
	const handleViewerRefClick = (refTarget: string) => {
		const action = resolveRefAction(refTarget);
		if (!action) { onRefClick?.(refTarget); return; }
		if (action.kind === "issue") { if (onRefClick) onRefClick(refTarget); else onOpenIssue?.(action.issueId); return; }
		const target = action.tab.path ?? action.tab.recordId ?? action.tab.id;
		const listed = items.find(it => matchesPath(it, target));
		if (listed) { if (hasActiveFilter && !filtered.some((f) => f.id === listed.id)) resetFilters(); handleSelect(listed); return; }
		if (onSelectRef) onSelectRef(target, activePath ?? activeItem?.path); else setLocalRef(target);
	};

	const tabStop = highlighted && filtered.includes(highlighted) ? highlighted : filtered[0];
	// Center external selections, including palette reopens. A fetched title may add a filename line.
	const revealSelection = useCallback((row: HTMLButtonElement | null) => {
		if (row && !mobileMode) row.scrollIntoView?.({ block: row === document.activeElement ? "nearest" : "center", inline: "nearest" });
	}, [mobileMode, resetFiltersSeq]);
	const renderRow = (item: HumanArtifactListItem, inGroup = false) => {
		const selected = highlighted?.issueId === item.issueId && highlighted.path === item.path, st = resolveArtifactStatus(item, store), title = titleOf(item), fileName = fileBasename(item.name || item.path);
		return <li key={item.id} className="min-w-0">
			<button ref={selected ? revealSelection : undefined} type="button" role="option" tabIndex={item === tabStop ? 0 : -1} aria-selected={selected} data-artifact-library-item={item.path} data-artifact-id={item.id} title={title === fileName ? fileName : `${title}\n${fileName}`} onClick={() => handleSelect(item)}
				className={["flex w-full min-w-0 flex-col gap-1.5 overflow-hidden rounded-md px-2.5 py-2.5 text-left transition-colors", selected ? "bg-selected" : "hover:bg-hover"].join(" ")}>
				<div className="flex w-full min-w-0 items-center justify-between gap-2">
					<span className="flex min-w-0 flex-1 items-center gap-1.5">
						{artifactKindIcon(item.kind, "size-3.5 shrink-0 text-muted")}
						<span data-artifact-card-title="" className="min-w-0 truncate text-meta font-medium text-ink">
							{title === fileName ? fileLabel(fileName) : title}
						</span>
						{isDeliverableTabNew(item, store.getIssueById(item.issueId)?.tabSeenAt, cutover) && <span data-artifact-unread="" aria-label="未读" className="size-1.5 shrink-0 rounded-pill bg-accent" />}
					</span>
					<span className="shrink-0 whitespace-nowrap text-caption text-faint num-tabular">
						{inGroup && <span className="hidden @[280px]:inline">{KIND_BADGE[item.kind] ?? item.kind.toUpperCase()} · </span>}
						{formatRelativeTime(item.updatedAt, now)}
					</span>
				</div>
				{title !== fileName && <span className="w-full min-w-0 pl-5 text-[11px] text-faint">{fileLabel(fileName)}</span>}
				{!inGroup && <div className="flex w-full min-w-0 items-center gap-1.5 text-[11px] text-muted"><span className="shrink-0 text-faint">{st.label}</span><span className="min-w-0 flex-1 truncate">{item.issueTitle}</span></div>}
			</button>
		</li>;
	};

	const showSharedEmpty = !loading && !searchPending && !error && !offset && !hasMore && filtered.length === 0 && !previewTab && !mobilePreviewOpen && (hasActiveFilter || !activePath);
	const showMainError = !previewTab && !previewLoading && Boolean(previewError);
	const controlsInList = mobileMode && !mobilePreviewOpen;
	const previewControls = !controlsInList && windowControls;
	const showSharedPane = showSharedEmpty || (showMainError && filtered.length === 0 && !mobilePreviewOpen);
	return (
		<section ref={section} aria-label="交付物库" data-artifacts-library-page="" data-mobile-preview={mobilePreviewOpen ? "open" : "list"} className={`flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-bg [container-type:inline-size] ${compact ? "" : "md:flex-row"}`}>
			<aside
				aria-label="交付物列表"
				data-artifacts-library-list=""
				className={[
					"@container flex w-full min-w-0 flex-col bg-bg",
					compact ? (showSharedPane ? "shrink-0" : "min-h-0 flex-1") : "md:h-full md:w-[clamp(224px,40%_-_64px,356px)] md:shrink-0 md:border-r md:border-rule",
					mobilePreviewOpen ? "max-md:hidden @max-[544px]:hidden" : showSharedPane ? "max-md:shrink-0" : "max-md:min-h-0 max-md:flex-1",
				].join(" ")}
			>
				<div data-touch-compact="" className="shrink-0 space-y-2 border-b border-rule px-3 py-3">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex items-center gap-2"><NavigationIcon name="book" className="size-4 shrink-0 text-muted" /><h1 className="text-meta font-semibold text-ink">交付物</h1><span data-artifacts-count="" className="text-caption font-medium text-muted num-tabular">{error && !page ? "—" : countLabel}</span></div>
						<button type="button" data-artifacts-group="" aria-pressed={groupByIssue} onClick={() => setGroupByIssue((v) => !v)}
							className={`h-6 rounded-[6px] px-2 text-[11.5px] font-medium transition-colors max-md:h-8 ${groupByIssue ? "bg-selected text-ink" : "text-muted hover:bg-hover hover:text-ink"}`}>按工单归类</button>
						{controlsInList && windowControls}
					</div>
					<div className="flex h-8 w-full min-w-0 items-center gap-2 rounded-sm border border-card-edge bg-sheet px-2.5 shadow-xs focus-within:border-input-focus focus-within:ring-3 focus-within:ring-accent/15 max-md:h-10">
						<NavigationIcon name="search" className="size-3.5 shrink-0 text-faint" />
						<input type="text" value={query} onChange={(e) => (passiveFilterSelectionRef.current = true, setQuery(e.target.value))}
							{...searchIme.props}
							onKeyDown={(e) => {
								if (searchIme.guard(e)) return;
								if (e.key === "Enter" && filtered.length === 1) { e.preventDefault(); handleSelect(filtered[0]!); }
							}} placeholder="搜索交付物文件名或工单…" aria-label="搜索交付物" data-artifacts-search="" className="h-full min-w-0 flex-1 bg-transparent text-meta text-ink placeholder:text-placeholder focus:outline-none" />
						{query && <button type="button" aria-label="清空搜索" onClick={() => { setQuery(""); setDebouncedQuery(""); setOffset(0); }} className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted hover:bg-hover hover:text-ink max-md:size-7"><X className="size-3" aria-hidden="true" /></button>}
					</div>
					<div className="flex items-center gap-0.5 rounded-sm bg-segment-track p-0.5" role="tablist" aria-label="工单状态筛选" onKeyDown={(e) => rovingTabKey(e, SCOPES.findIndex((t) => t.id === scope), SCOPES.length, (i) => { setScope(SCOPES[i]!.id); setOffset(0); })}>
						{SCOPES.map((tab) =>
							<button
								key={tab.id} type="button" role="tab" tabIndex={scope === tab.id ? 0 : -1} aria-selected={scope === tab.id} data-artifacts-scope={tab.id}
								onClick={() => { setScope(tab.id); setOffset(0); }}
								className={[
									"flex h-7 flex-1 items-center justify-center whitespace-nowrap rounded-[5px] px-1 text-caption font-medium transition-colors md:h-6",
									scope === tab.id ? "bg-segment-on text-ink" : "text-muted hover:text-ink"
								].join(" ")}>{tab.label}
							</button>)}
					</div>
					{showKindFilters && <div role="group" aria-label="交付物类型筛选" className="flex flex-wrap items-center gap-1">
						{visibleKinds.map((opt) => <button key={opt.id} type="button" aria-pressed={kind === opt.id} data-artifacts-kind={opt.id} onClick={() => { setKind(opt.id); setOffset(0); }}
							className={`h-6 rounded-[5px] px-2 text-[11.5px] font-medium transition-colors max-md:h-7 ${kind === opt.id ? "bg-selected text-ink" : "text-muted hover:bg-hover hover:text-ink"}`}>{opt.label}</button>)}
					</div>}
				</div>
				<div key={offset} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-1.5" onKeyDown={event => {
					if (event.altKey || event.ctrlKey || event.metaKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
					// Follow rendered order, including the boundary between issue groups.
					const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]'));
					const fromList = event.target instanceof HTMLElement && event.target.matches('[role="listbox"]');
					const index = rows.findIndex(row => fromList ? row.tabIndex === 0 : row === event.target);
					if (index < 0) return;
					event.preventDefault();
					const next = rows[index + (event.key === "ArrowDown" ? 1 : -1)];
					if (!next) return;
					next.focus();
					setKeyboardId(next.dataset.artifactId ?? null);
				}}>
					{error && (!showMainError || (filtered.length > 0 && previewError !== error)) &&
						<div role="alert" className="m-2 flex items-center justify-between gap-2 rounded-lg border border-danger-edge bg-danger-surface px-3 py-2 text-caption text-danger-ink">
							<span className="min-w-0 truncate">{error}</span><Button type="button" size="sm" variant="secondary" onClick={retry}>重试</Button>
						</div>}
					{(loading || searchPending) && filtered.length === 0 ? (
						<div className="space-y-2 p-2"><div className="h-14 animate-pulse rounded-sm bg-skeleton" /><div className="h-14 animate-pulse rounded-sm bg-skeleton" /><div className="h-14 animate-pulse rounded-sm bg-skeleton" /></div>
					) : filtered.length === 0 ? !error && hasActiveFilter && previewTab && <div data-artifacts-library-empty="" className="flex flex-col items-center gap-2 px-4 py-12 text-center">
						<span className="inline-flex size-9 items-center justify-center rounded-pill bg-sheet text-faint shadow-soft"><NavigationIcon name="book" className="size-4" /></span>
						<p className="text-meta font-medium text-ink-2">没有匹配的交付物</p>
						<Button type="button" size="sm" variant="secondary" onClick={resetFilters}>清空筛选</Button>
					</div>: grouped ?
						<div className="w-full min-w-0 space-y-2">
							{grouped.map((g) => <div key={g.issueId} data-artifacts-issue-group={g.issueId} className="min-w-0">
				<div className="flex items-center gap-1.5 px-2 py-1 text-[11.5px] font-medium text-muted"><span className="shrink-0 text-faint">{g.status.label}</span><span className="min-w-0 flex-1 truncate">{g.issueTitle}</span></div>
								<ul role="listbox" aria-label={`${g.issueId} 交付物`} className="w-full min-w-0 space-y-1">{g.items.map((item) => renderRow(item, true))}</ul>
							</div>)}
						</div> : <ul role="listbox" aria-label="交付物条目" className="w-full min-w-0 space-y-1">{filtered.map((item) => renderRow(item, false))}</ul>}
				</div>
				{(offset > 0 || hasMore) && <nav aria-label="交付物分页" className="flex items-center justify-between border-t border-rule p-2 text-caption text-muted">
					<Button size="sm" variant="ghost" disabled={!offset} onClick={() => setOffset(offset - PAGE_SIZE)}>上一页</Button>
					第 {offset / PAGE_SIZE + 1} 页
					<Button size="sm" variant="ghost" disabled={!hasMore} onClick={() => setOffset(offset + PAGE_SIZE)}>下一页</Button>
				</nav>}
			</aside>

			<main data-artifacts-library-preview="" className={["flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-sheet [container-type:inline-size] [container-name:artifacts-pane]", mobilePreviewOpen || showSharedPane ? "" : "max-md:hidden @max-[544px]:hidden"].join(" ")}>
				{previewTab ? <>
						<header data-touch-compact="" className="flex h-14 shrink-0 items-center justify-between gap-2 px-3 py-2 md:px-4">
						<div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden md:gap-2">
							<Button size="sm" variant="ghost" data-artifacts-mobile-back="" aria-label={activeRefPreview ? "返回交付物" : "返回交付物列表"} onClick={handlePreviewBack}
								className={`h-8 shrink-0 gap-1 whitespace-nowrap px-1.5 text-ink ${activeRefPreview || compact ? "" : "md:hidden"}`}><ArrowLeft className="size-4 shrink-0" aria-hidden="true" /><span className="hidden @[400px]:inline">返回</span></Button>
							{previewIssueId && <ArtifactIssueId issueId={previewIssueId} />}
							{artifactKindIcon(keyboardItem?.kind ?? previewTab.kind, "size-3.5 shrink-0 text-muted max-md:hidden")}
							<h2 title={keyboardItem ? titleOf(keyboardItem) : previewTab.label} className="min-w-0 flex-1 truncate text-meta font-semibold text-ink">{keyboardItem ? titleOf(keyboardItem) : previewTab.label || (activeItem ? fileBasename(activeItem.name || activeItem.path) : "交付物预览")}</h2>
							{!activeRefPreview && activeItem && activeItem.updatedAt > 0 && <span className="hidden shrink-0 whitespace-nowrap text-caption text-faint num-tabular @[520px]:inline">更新于 {formatRelativeTime(activeItem.updatedAt, now)}</span>}
						</div>
						<div className="flex shrink-0 items-center justify-end gap-1">
							<div ref={setToolbarHost} data-artifact-actions-host="" className="flex min-w-0 items-center gap-1" />
							{toolbarHost && <ArtifactOverflow key={previewTab.id} host={toolbarHost} />}
							{onOpenIssue && previewIssueId &&
								<Button
									size="sm" variant="ghost" data-artifact-open-issue={previewIssueId} onClick={() => onOpenIssue(previewIssueId)} title={`查看工单 #${previewIssueId}`}
									className="h-7 gap-1 whitespace-nowrap px-2"><span className="hidden @[400px]:inline">查看工单</span>
									<Ticket className="size-3.5 shrink-0" aria-hidden="true" />
								</Button>}
							{openInNewTabUrl && <a href={openInNewTabUrl} target="_blank" rel="noopener noreferrer" aria-label="在新标签页打开" title="在新标签页打开" className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-sm text-ink-2 transition-colors hover:bg-hover hover:text-ink"><ExternalLink className="size-3.5" aria-hidden="true" /></a>}
							{previewControls}
						</div>
					</header>
					<div className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden">
						<ArtifactStage tab={previewTab} tabs={activeItem && filtered.includes(activeItem) ? filtered : [activeItem ?? previewTab]}
							toolbarHost={toolbarHost} cache={cache} fetchImpl={fetchImpl} store={store} onRefClick={handleViewerRefClick}
							onHtmlDraft={previewIssueId && onHtmlDraft ? (req) => onHtmlDraft(req, previewIssueId) : undefined} onContentReady={onContentReady} />
					</div>
				</> : <>
					{(previewControls || !showSharedPane) &&
						<header data-touch-compact="" className={`flex h-14 shrink-0 items-center justify-end gap-2 px-3 md:px-4 ${compact || previewControls ? "" : "md:hidden"}`}>
							{(!previewControls || mobileMode) && <><Button size="sm" variant="ghost" data-artifacts-mobile-back="" aria-label="返回交付物列表" onClick={handleMobileBack} className="h-8 shrink-0 gap-1 whitespace-nowrap px-1.5 text-ink"
							><ArrowLeft className="size-4 shrink-0" aria-hidden="true" /><span>返回</span></Button><span className="mr-auto truncate text-meta font-semibold text-ink">交付物预览</span></>}
							{previewControls}
						</header>}
					<div role={showMainError ? "alert" : undefined} data-artifacts-preview-empty="" data-artifacts-library-empty={showSharedEmpty ? "" : undefined} className="flex h-full flex-1 flex-col items-center justify-center gap-2.5 p-6 text-center text-meta text-muted">
						{previewLoading ? <span>正在加载交付物…</span> : previewError ?
							<><AlertCircle className="size-5 text-danger" aria-hidden="true" /><p className="font-medium text-danger-ink">{previewError}</p><Button type="button" size="sm" variant="secondary" onClick={retry}><RefreshCw className="size-3.5" aria-hidden="true" /><span>重试</span></Button></> :
						filterEmpty || (!activePath && !searchPending && hasActiveFilter && filtered.length === 0) ?
							<><NavigationIcon name="book" size={18} className="size-5 text-faint" /><p className="font-medium text-ink">当前筛选条件下无交付物</p><Button type="button" size="sm" variant="secondary" data-artifacts-reset-filters="" onClick={resetFilters}>清空筛选条件</Button></> :
						activePath ?
							<><NavigationIcon name="book" size={18} className="size-5 text-faint" /><p className="font-medium text-ink">当前列表找不到这份交付物</p>{filtered[0] && <Button type="button" size="sm" variant="secondary" onClick={() => handleSelect(filtered[0]!)}>查看最新交付物</Button>}</> :
							<><NavigationIcon name="book" size={18} className="size-5 text-faint" /><p className="font-medium text-ink">暂无交付物</p><p className="max-w-xs text-caption text-muted">工单中生成的报告、图表或 HTML 页面会自动归集到这里。</p></>}
					</div>
				</>}
			</main>
		</section>
	);
}
