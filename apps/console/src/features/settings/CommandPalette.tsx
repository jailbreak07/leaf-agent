import { targetArtifactMatch } from "@/core/state/artifact-search.ts";
import { BoundedMap } from "@/core/state/bounded-map.ts";
import { readingSessions } from "@/core/state/reading-memory.ts";
import { useLatest } from "@/ui/use-latest.ts";
import { stripMarkdown } from "@/core/markdown/ref-core.ts";
import type { SkinId, WireActor } from "@/core/protocol/types.ts";
import { formatAppLocation, HOME_LOCATION } from "@/core/state/app-route.ts";
import { describeActorContext, displayActorName, findActorPrimaryIssue, formatActorContextLabel, isRootActor, isRootActorId } from "@/core/state/actor-label.ts";
import { extractDeliverableIssueId, formatArtifactShortPath, isSameArtifactTarget, normalizeArtifactPath } from "@/core/state/issue-artifacts.ts";
import { errorMessage, isAbortError, isImeComposing } from "@/core/state/utils.ts";
import { resolveInboxMessageSeq, resolveMessageSeq, type ReplyAnchor } from "@/core/state/issue-classify.ts";
import { isOwnerSenderId } from "@/data/sync-store-normalizers.ts";
import { apiFetch } from "@/data/api.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { normalizeWireIssueSummary, useIssueStatus, useRecentDoneIssues } from "@/data/issue-feeds.ts";
import { syncStore, useActors, useClosedIssues, useOpenIssues, useSyncSlice, type SyncStore } from "@/data/sync-store.ts";
import { Button } from "@/ui/primitives/Button.tsx";
import { Dialog } from "@/ui/primitives/Dialog.tsx";
import { NavigationIcon } from "@/ui/primitives/NavigationIcon.tsx";
import { Activity, AlertCircle, Clock, Cpu, FileText, Inbox, MessagesSquare, NotebookPen, Palette, RefreshCw, Settings, SlidersHorizontal } from "lucide-react";
import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { draftKeyForIssue, draftKeyForThread } from "@/core/state/drafts.ts";
import { getActiveComposerDraftKey, injectComposerDraft } from "@/core/state/draft-injection.ts";
import { TERMINAL_WORKER_STATUSES } from "./quick-dispatch-listener.ts";
import { resolveEffectiveTheme } from "@/core/state/platform.ts";
import { detectHostPlatform } from "@/data/desktop/workspace-path.ts";
import { writeUi } from "@/core/state/ui-prefs.ts";
import { applySkin, SKIN_OPTIONS, THEME_OPTIONS } from "./skin-storage.ts";

interface CommandPaletteProps {
	open: boolean; onClose: () => void; onNavigate?: (path: string) => void; onSelectIssue?: (issueId: string, anchor?: ReplyAnchor) => void;
	onSelectActor?: (actorId: string, anchor?: { id: string; seq: number }) => void; onOpenSetup?: () => void; onSkinChange?: (skin: SkinId) => void;
	query?: string; onQueryChange?: (next: string) => void;
	currentIssueId?: string | null;
	onOpenArtifactInWorkbench?: (issueId: string, path: string) => void;
	onReady?: () => void;
	store?: SyncStore; fetchImpl?: typeof fetch;
}
type CommandKind = "action" | "route" | "issue" | "artifact" | "file" | "actor" | "note" | "skin";
interface PaletteArtifactRow { id: string; path: string; rawPath?: string; label: string; name: string; issueId: string; issueTitle: string; }
const artifactUrl = (path: string, row?: PaletteArtifactRow) => formatAppLocation({ ...HOME_LOCATION, tab: "artifacts", artifactPath: path, artifactIssueId: row?.issueId ?? null, artifactRef: row ? null : path });
interface CliHistoryMeta { id: string; source: string; projectPath: string; title: string; snippet: string; }
interface CliHistoryDetail { text: string; source?: string; projectPath?: string; }
function formatCliHistorySource(raw?: string): string {
	const norm = raw?.trim().toLowerCase();
	if (norm === "claude") return "Claude Code";
	if (norm === "codex") return "Codex";
	return raw?.trim() || "";
}
interface CommandItem { id: string; kind: CommandKind; label: string; subtitle: string; searchText: string; hideEmpty?: boolean; artifactPath?: string; match?: string; issueId?: string; previewMeta?: string; cliHistory?: CliHistoryMeta; execute: () => void; }
const ACTOR_KIND_LABEL: Partial<Record<WireActor["kind"], string>> = { root: "主对话", project: "项目", worker: "任务" };
const FUZZY = 1, EXACT_ISSUE_SCORE = 1000;
function issueIdForQuery(query: string): string | null {
	const normalized = query.trim().replace(/^\[\[\s*/, "").replace(/\s*\|[^\]]*\]\]$/, "").replace(/\]\]$/, "");
	const digits = /^(?:[#＃])?[iIＩ]?(\d+)$/.exec(normalized)?.[1];
	return digits && Number.isSafeInteger(Number(digits)) && Number(digits) > 0 ? `I${digits}` : null;
}

function cleanSearchText(text: string): string {
	// Repair clipped card delimiters so the standard Markdown preview can
	// recover the alias or filename even when both edges were cut.
	const repaired = text
		.replace(/^(…?)\[(?=deliverables\/)/i, "$1[[")
		.replace(/(\[\[deliverables\/[^\[\]\n]*|^…[^\[\]\n|]*\.(?:html?|md|markdown|txt)\|[^\[\]\n]*)\](?=…?$)/i, "$1]]");
	return stripMarkdown(repaired);
}

function matchScore({ id, searchText, label, kind }: CommandItem, query: string, terms: string[], exactIssueId: string | null): number {
	if (exactIssueId && id === `issue:${exactIssueId}`) return EXACT_ISSUE_SCORE;
	const operation = kind === "action" || kind === "route" || kind === "skin";
	if (operation && label.toLowerCase().includes(query)) return 400 - label.length;
	const index = searchText.indexOf(query);
	if (index >= 0) return (operation ? 300 : kind === "artifact" && /[-.]/.test(query) ? 200 : 100) - Math.min(index, 50);
	if (kind === "artifact" && query.includes("-") && searchText.replace(/[_‐‑–—]/g, "-").includes(query)) return 150;
	if (terms.length > 1) return terms.every((term) => searchText.includes(term)) ? 2 : 0;
	const text = kind === "issue" || kind === "artifact" ? label.toLowerCase() : searchText;
	// A single unspaced CJK query must be an exact substring. Character
	// subsequences are too permissive for Chinese and turn unrelated local rows
	// into false positives. ASCII acronym matching retains the existing behavior.
	if ([...query].some((char) => /[\u3400-\u9fff\uf900-\ufaff]/u.test(char))) return 0;
	let offset = 0;
	for (const char of query) { offset = text.indexOf(char, offset) + 1; if (!offset) return 0; }
	return FUZZY;
}
function searchGroup(kind: CommandKind) {
	if (kind === "issue") return "工单";
	if (kind === "artifact" || kind === "file") return "交付物";
	if (kind === "actor" || kind === "note") return "对话记录";
	return "操作";
}
const isCommandKind = (kind: CommandKind) => kind === "route" || kind === "action" || kind === "skin";
const KIND_ICON = { action: Palette, issue: FileText, artifact: FileText, file: FileText, actor: Activity, note: NotebookPen, skin: Palette, route: Settings };
const ROUTE_ICON = {
	"route:workbench": { key: "workbench", icon: Inbox },
	"route:conversations": { key: "conversations", icon: MessagesSquare },
	"route:resources": { key: "resources", icon: Cpu },
	"route:settings": { key: "settings", icon: Settings },
	"route:settings-memory": { key: "memory", icon: NotebookPen },
	"route:settings-timers": { key: "timers", icon: Clock },
	"route:setup": { key: "setup", icon: SlidersHorizontal },
} as const;
function CommandItemIcon({ item }: { item: CommandItem }) {
	const cls = "h-3.5 w-3.5 shrink-0";
	if (item.kind === "artifact" || item.id === "route:artifacts") {
		return <span data-command-icon={item.id === "route:artifacts" ? "artifacts" : "artifact"} className="inline-flex shrink-0 text-muted"><NavigationIcon name="book" className={cls} /></span>;
	}
	if (item.id === "route:chat") return <span data-command-icon="chat" className="inline-flex shrink-0 text-muted"><NavigationIcon name="chat" className={cls} /></span>;
	if (item.id === "route:board") return <span data-command-icon="board" className="inline-flex shrink-0 text-muted"><NavigationIcon name="board" className={cls} /></span>;
	const route = ROUTE_ICON[item.id as keyof typeof ROUTE_ICON];
	const Icon = route?.icon ?? KIND_ICON[item.kind];
	return <span data-command-icon={route?.key ?? item.kind} className="inline-flex shrink-0 text-muted"><Icon className={cls} aria-hidden="true" /></span>;
}
interface SearchHit {
	kind: "issue" | "message" | "inbox" | "deliverable" | "docs" | "code_file";
	id: string; title: string; snippet: string; feed_seq?: number;
	actor_id?: string; target_actor_id?: string; sender_id?: string;
	source_kind?: string; source_id?: string; status?: string;
	ref_id?: string; issue_title?: string; message_kind?: string; file_path?: string;
}
function useSearch(query: string, fetchImpl?: typeof fetch) {
	const cache = useMemo(() => new BoundedMap<string, SearchHit[]>(8), [fetchImpl]);
	const [result, setResult] = useState<{ query: string; nonce: number; hits?: SearchHit[]; error?: string }>();
	const [nonce, setNonce] = useState(0), immediateRef = useRef(false), flushRef = useRef<(() => void) | null>(null), canFetch = typeof (fetchImpl ?? globalThis.fetch) === "function";
	useEffect(() => {
		flushRef.current = null;
		if (!query || !canFetch) { setResult(undefined); return; }
		const cached = cache.get(query);
		if (cached) { cache.set(query, cached); setResult({ query, nonce, hits: cached }); return; }
		const controller = new AbortController(), { signal } = controller;
		let started = false;
		const run = () => {
			if (started) return;
			started = true; flushRef.current = null;
			void apiFetch<{ hits: SearchHit[] }>(`/api/search?q=${encodeURIComponent(query)}&scope=issues,messages,inbox,deliverables,files&view=console&limit=60`, { signal, fetchImpl })
				.then(({ hits }) => { if (!signal.aborted) { const next = Array.isArray(hits) ? hits : []; cache.set(query, next); setResult({ query, nonce, hits: next }); } })
				.catch((err: unknown) => { if (!signal.aborted && !isAbortError(err)) setResult({ query, nonce, error: errorMessage(err, "全文搜索失败，请稍后重试") }); });
		};
		if (immediateRef.current) { immediateRef.current = false; run(); return () => controller.abort(); }
		const timer = setTimeout(run, 120);
		flushRef.current = () => { clearTimeout(timer); run(); };
		return () => { flushRef.current = null; clearTimeout(timer); controller.abort(); };
	}, [query, nonce, canFetch, fetchImpl, cache]);
	const matched = result?.query === query && result.nonce === nonce ? result : undefined;
	return { hits: matched?.hits, error: matched?.error, loading: Boolean(query) && canFetch && !matched, flush: () => flushRef.current?.(), retry: () => { immediateRef.current = true; setNonce((n) => n + 1); } };
}
export function CommandPalette({ open, onClose, onNavigate, onSelectIssue, onSelectActor, onOpenSetup, onSkinChange, onOpenArtifactInWorkbench, currentIssueId, query: controlledQuery, onQueryChange, onReady, store = syncStore, fetchImpl }: CommandPaletteProps) {
	const openIssues = useOpenIssues(store), closedIssues = useClosedIssues(store), remoteDoneIssues = useRecentDoneIssues(store, coldCache, 200, open, true), actors = useActors(store), classify = useIssueStatus(store);
	const [innerQuery, setInnerQuery] = useState(""), query = controlledQuery ?? innerQuery, queryRef = useRef(query), pendingEnterRef = useRef<{ query: string; standalone: boolean } | null>(null);
	const setQuery = (next: string) => { queryRef.current = next; setInnerQuery(next); onQueryChange?.(next); };
	const [activeId, setActiveId] = useState<string | null>(null), [appearanceExpanded, setAppearanceExpanded] = useState(false);
	const [expandedHistoryId, setExpandedHistoryId] = useState<string | null>(null);
	const [historyDetails, setHistoryDetails] = useState<Readonly<Record<string, CliHistoryDetail>>>({});
	const [composing, setComposing] = useState(false);
	const { hits, error: searchError, loading: searchLoading, flush: flushSearch, retry: retrySearch } = useSearch(open && !composing ? query.trim() : "", fetchImpl);
	const [catalog, setCatalog] = useState<readonly PaletteArtifactRow[]>(() => coldCache.peek<{ items: PaletteArtifactRow[] }>("artifacts:human-embedded")?.items ?? []);
	const inputRef = useRef<HTMLInputElement>(null), composingRef = useRef(false), executedRef = useRef(false), pointerLockRef = useRef(false), pointerRef = useRef<{ x: number; y: number } | null>(null), listId = useId();
	const clearComposeState = () => {
		setComposing(false); composingRef.current = false;
	};
	useEffect(() => {
		if (!open || typeof (fetchImpl ?? globalThis.fetch) !== "function") return;
		const controller = new AbortController();
		coldCache.fetchJson<{ items?: PaletteArtifactRow[] }>("artifacts:human-embedded", "/api/artifacts?limit=200", { signal: controller.signal, fetchImpl }).then((data) => { if (!controller.signal.aborted && Array.isArray(data?.items)) setCatalog(data.items); }).catch(() => {});
		return () => controller.abort();
	}, [open, fetchImpl]);
	useLayoutEffect(() => {
		if (!open) {
			pendingEnterRef.current = null;
			clearComposeState();
			setExpandedHistoryId(null);
			if (executedRef.current) { executedRef.current = false; setInnerQuery(""); }
			return;
		}
		if (executedRef.current) { executedRef.current = false; setInnerQuery(""); }
		clearComposeState(); setActiveId(null); inputRef.current?.focus(); onReady?.();
	}, [open, onReady]);
	useEffect(() => {
		if (!open || !expandedHistoryId || historyDetails[expandedHistoryId] || typeof (fetchImpl ?? globalThis.fetch) !== "function") return;
		const controller = new AbortController();
		void apiFetch<{ text?: string; refs?: { source?: string; projectPath?: string } }>(`/api/record/${encodeURIComponent(expandedHistoryId)}`, { signal: controller.signal, fetchImpl })
			.then((record) => {
				if (controller.signal.aborted || typeof record?.text !== "string") return;
				const source = formatCliHistorySource(typeof record.refs?.source === "string" ? record.refs.source : undefined);
				const projectPath = typeof record.refs?.projectPath === "string" ? record.refs.projectPath.trim() : "";
				setHistoryDetails((prev) => ({
					...prev,
					[expandedHistoryId]: { text: record.text!, ...(source ? { source } : {}), ...(projectPath ? { projectPath } : {}) },
				}));
			})
			.catch(() => {});
		return () => controller.abort();
	}, [open, expandedHistoryId, historyDetails, fetchImpl]);
	const ownerRail = useSyncSlice((s) => s.getOwnerRail(), Object.is, store);
	const issueMap = useMemo(() => {
		const issues = new Map([...remoteDoneIssues, ...closedIssues, ...openIssues].map((i) => [i.id, i] as const));
		if (ownerRail) {
			for (const row of [...ownerRail.pending, ...ownerRail.recent]) {
				const known = issues.get(row.id);
				if (known && known.updatedAt >= row.updatedAt) continue;
				const issue = normalizeWireIssueSummary(row, { fallback: known });
				if (issue) issues.set(issue.id, issue);
			}
		}
		return issues;
	}, [openIssues, closedIssues, remoteDoneIssues, ownerRail]);
	// A recent issue can already have tabs before its files reach the catalog.
	const artifacts = useMemo(() => {
		const rows = [...catalog], paths = new Set<string>();
		for (const row of rows) {
			paths.add(normalizeArtifactPath(row.path));
			if (row.rawPath) paths.add(normalizeArtifactPath(row.rawPath));
		}
		for (const issue of issueMap.values()) for (const tab of issue.artifactTabs ?? []) {
			if (!tab.path) continue;
			const path = tab.path, key = normalizeArtifactPath(path);
			if (paths.has(key)) continue;
			paths.add(key);
			rows.push({ id: key, path, label: tab.label, name: formatArtifactShortPath(path).split("/").pop()!, issueId: issue.id, issueTitle: issue.title });
		}
		return rows;
	}, [catalog, issueMap]);
	const handlers = useLatest({ onNavigate, onSelectIssue, onSelectActor, onOpenSetup, onSkinChange });
	const canSetup = Boolean(onOpenSetup);
	const allItems = useMemo<CommandItem[]>(() => {
		const routes: CommandItem[] = [
			{ id: "route:workbench", kind: "route", label: "工作台", subtitle: "待处理与工单列表", searchText: "总览 工作台 overview home", execute: () => handlers.current.onNavigate?.("/") },
			{ id: "route:chat", kind: "route", label: "主对话", subtitle: "回到工作区主对话", searchText: "主对话 对话 聊天 chat worklines", execute: () => handlers.current.onNavigate?.("/chat") },
			{ id: "route:conversations", kind: "route", label: "后台助手对话", subtitle: "查看后台对话与执行记录", searchText: "后台助手 协作对话 历史轨迹 子助手 conversations worklines", execute: () => handlers.current.onNavigate?.("/conversations") },
			{ id: "route:board", kind: "route", label: "看板", subtitle: "按状态查看全部活跃工单", searchText: "看板 board kanban monitor", execute: () => handlers.current.onNavigate?.("/board") },
			{ id: "route:resources", kind: "route", label: "资源监控", subtitle: "资源使用", searchText: "资源 监控 cpu 内存 磁盘 resources monitor", execute: () => handlers.current.onNavigate?.("/resources") },
			{ id: "route:artifacts", kind: "route", label: "交付物", subtitle: "工单中的报告和图表", searchText: "交付物 报告 文档 artifacts deliverables", execute: () => handlers.current.onNavigate?.("/artifacts") },
			{ id: "route:settings", kind: "route", label: "设置", subtitle: "模型、API、并发、定时、记忆、通知与外观", searchText: "设置 模型 api 凭据 密钥 服务商 并发 运行池 定时 提醒 记忆 通知 快捷键 额度 花费 外观 配色 主题 字号 节点 备份 诊断 思考深度 工作目录 浅色 深色 暗色 settings spend quota model cli", execute: () => {
				const q = queryRef.current.trim().toLowerCase();
				const sec = /(?:记忆|笔记|置顶|memory|notes?\b)/.test(q) ? "#settings-sec-memory" : /(?:定时|提醒|闹钟|timers?\b|alarm)/.test(q) ? "#settings-sec-timers" : "";
				handlers.current.onNavigate?.(`/settings${sec}`);
			} },
			{ id: "route:settings-memory", kind: "route", label: "记忆（置顶笔记）", subtitle: "设置 · 管理长期记忆、可见范围与已移出历史笔记", searchText: "记忆 置顶 笔记 历史笔记 已移出 memory notes pin", hideEmpty: true, execute: () => handlers.current.onNavigate?.("/settings#settings-sec-memory") },
			{ id: "route:settings-timers", kind: "route", label: "定时任务", subtitle: "设置 · 查看关联工单、触发条件与取消提醒", searchText: "定时 定时任务 提醒 闹钟 周期 timer timers alarm cron", hideEmpty: true, execute: () => handlers.current.onNavigate?.("/settings#settings-sec-timers") },
			...(canSetup ? [{ id: "route:setup", kind: "route" as const, label: "快速配置", subtitle: "重新打开本地工具与模型配置向导", searchText: "快速配置 重新配置 引导 向导 onboarding setup", execute: () => handlers.current.onOpenSetup?.() }] : []),
		];
		const issueItems: CommandItem[] = [...issueMap.values()].map((issue) => {
			const cls = classify(issue);
			return { id: `issue:${issue.id}`, kind: "issue", issueId: issue.id, label: issue.title || issue.id, subtitle: cls.blockers.length > 0 ? `${cls.label} · 等 ${cls.blockers[0]}` : cls.label, searchText: `${issue.id} ${issue.title} ${issue.bodyPreview ?? ""} ${cls.label}`.toLowerCase(), execute: () => handlers.current.onSelectIssue?.(issue.id) };
		});
		const actorItems: CommandItem[] = [], endedWorkers: CommandItem[] = [];
		for (const actor of actors) {
			if (actor.kind === "user" || actor.kind === "system") continue;
			const primary = isRootActor(actor) ? null : findActorPrimaryIssue(actor, issueMap), ctx = describeActorContext(actor, primary);
			const ended = actor.kind === "worker" && TERMINAL_WORKER_STATUSES.has(actor.status);
			if (ended && !ctx.isCustomName && !ctx.issueId && !ctx.summary) continue;
			const kindLabel = ACTOR_KIND_LABEL[actor.kind] ?? "对话", label = formatActorContextLabel(actor, primary);
			const subtitle = [kindLabel, ctx.statusLabel, [ctx.issueId, ctx.issueTitle, ctx.summary].find((s) => s && !label.includes(s))].filter(Boolean).join(" · ");
			const searchText = [label, ctx.title, ctx.issueId, ctx.issueTitle, ctx.summary, ctx.modelLabel, actor.id, kindLabel, ctx.statusLabel].filter(Boolean).join(" ").toLowerCase();
			(ended ? endedWorkers : actorItems).push({ id: `actor:${actor.id}`, kind: "actor", label, subtitle, searchText, hideEmpty: ended, execute: () => handlers.current.onSelectActor?.(actor.id) });
		}
		const skinItems: CommandItem[] = [
			...THEME_OPTIONS.map((t) => ({
				id: `theme:${t.id}`, kind: "skin" as const, label: `切换外观：${t.label}`,
				subtitle: "明暗模式（浅色 / 深色 / 跟随系统）",
				searchText: `外观 主题 深浅色 明暗 theme ${t.id} ${t.label} ${t.id === "dark" ? "暗色 夜间" : t.id === "light" ? "亮色 日间" : "自动"}`.toLowerCase(),
				hideEmpty: true,
				execute: () => { document.documentElement.dataset.theme = resolveEffectiveTheme(t.id); writeUi("theme", t.id); },
			})),
			...SKIN_OPTIONS.map((skin) => ({
				id: `skin:${skin.id}`, kind: "skin" as const, label: `切换配色：${skin.label}`,
				subtitle: "",
				searchText: `配色 skin ${skin.id} ${skin.label}`.toLowerCase(),
				hideEmpty: true,
				execute: () => { applySkin(skin.id); handlers.current.onSkinChange?.(skin.id); },
			})),
		];
		const appearanceItem: CommandItem = {
			id: "action:appearance", kind: "action", label: "切换外观与配色…", subtitle: "",
			searchText: "外观 配色 主题 skin theme appearance", execute: () => setAppearanceExpanded((expanded) => !expanded),
		};
		const artifactItems: CommandItem[] = artifacts.map((art) => ({
			id: `artifact:${art.id}`, kind: "artifact", label: art.label || art.name,
			subtitle: art.issueTitle,
			searchText: `交付物 ${art.label} ${art.name} ${art.path} ${art.rawPath ?? ""} ${art.issueId} ${art.issueTitle}`.toLowerCase(),
			artifactPath: art.path, issueId: art.issueId,
			execute: () => handlers.current.onNavigate?.(artifactUrl(art.path, art)),
		}));
		return [...routes, ...issueItems, ...artifactItems, ...actorItems, ...endedWorkers, appearanceItem, ...skinItems];
	}, [actors, artifacts, canSetup, classify, issueMap, handlers]);
	const { filtered: results, weakOnly } = useMemo(() => {
		const q = query.trim().toLowerCase(), exactIssueId = issueIdForQuery(q);
		if (!q) {
			const recent: CommandItem[] = [];
			for (const [key, { pane }] of [...readingSessions].reverse()) {
				const path = pane?.tabs.find((tab) => tab.id === pane.active)?.path;
				const artifact = path && allItems.find((item) => item.artifactPath && isSameArtifactTarget(item.artifactPath, path));
				const item = artifact || allItems.find((item) => item.id === key);
				if (item && !recent.includes(item)) recent.push(item);
				if (recent.length === 4) break;
			}
			const navigation = allItems.filter((item) => (item.kind === "route" && !item.hideEmpty) || item.kind === "action" || (appearanceExpanded && item.kind === "skin"));
			return { filtered: [...recent, ...navigation], weakOnly: false };
		}
		const terms = q.split(/\s+/).map((t) => t.replace(/^#(?=i\d+$)/, ""));
		const local = allItems.filter((item) => item.id !== "action:appearance").map((item) => ({ item, score: matchScore(item, q, terms, exactIssueId) })).filter((e) => e.score > 0).sort((a, b) => b.score - a.score).slice(0, 30);
		const merged = new Map<string, CommandItem>(), matchedIssues = new Set<string>(), matchedArtifactPaths: string[] = [];
		for (const { item, score } of local) if (score > FUZZY) merged.set(item.id, item);
		const remoteIssues = new Map<string, SearchHit>();
		for (const hit of hits ?? []) if (hit.kind === "issue") remoteIssues.set(hit.id, hit);
		for (const hit of hits ?? []) {
			if (hit.kind === "inbox" && !isOwnerSenderId(hit.sender_id) && hit.target_actor_id !== "user") continue;
			const isFileHit = hit.kind === "deliverable" || hit.kind === "docs" || hit.kind === "code_file";
			const issue = hit.kind === "issue" ? hit.id : (!isFileHit ? hit.ref_id?.match(/^I\d+$/)?.[0] : undefined);
			const path = hit.file_path, actor = hit.actor_id || (hit.target_actor_id === "user" ? hit.sender_id : hit.target_actor_id);
			const cleanSnippet = cleanSearchText(hit.snippet ?? ""), cleanTitle = cleanSearchText(hit.title ?? "");
			const subtitle = cleanSnippet || cleanTitle, searchText = "";
			if (issue) {
				const id = `issue:${issue}`;
				const remote = remoteIssues.get(issue);
				const title = remote?.title || hit.issue_title || issueMap.get(issue)?.title;
				const summary = issueMap.get(issue) ?? (remote?.status ? normalizeWireIssueSummary(remote) : null);
				const replyAnchor = hit.kind !== "issue" && exactIssueId !== issue
					? { id: hit.id, seq: resolveInboxMessageSeq({ id: hit.id, seq: hit.feed_seq }) }
					: undefined;
				const existing = merged.get(id);
				if (matchedIssues.has(id)) {
					// FTS can return the issue row before its matching inbox reply. Keep
					// the cleaner reply anchor when that later hit arrives.
					if (replyAnchor && existing?.kind === "issue") merged.set(id, {
						...existing,
						subtitle: existing.subtitle && existing.subtitle.toLowerCase().includes(q) ? existing.subtitle : cleanSnippet || existing.subtitle,
						execute: () => onSelectIssue?.(issue, replyAnchor),
					});
					continue;
				}
				matchedIssues.add(id);
				merged.set(id, {
					id, kind: "issue", issueId: issue, previewMeta: summary ? classify(summary).label : undefined, label: title || issue,
					subtitle: cleanSnippet || merged.get(id)?.subtitle || cleanTitle, searchText,
					execute: () => (replyAnchor ? onSelectIssue?.(issue, replyAnchor) : onSelectIssue?.(issue)),
				});
			} else if (path) {
				const known = artifacts.find((a) => isSameArtifactTarget(a.path, path) || isSameArtifactTarget(a.rawPath, path));
				const cleanPath = formatArtifactShortPath(path), fileHit = hit.kind === "docs" || hit.kind === "code_file";
				if (fileHit && !known && !/^(?:deliverables|deliver)\//i.test(cleanPath)) {
					const id = `file:${normalizeArtifactPath(path)}`;
					if (!merged.has(id)) merged.set(id, {
						id, kind: "file", label: cleanTitle || cleanPath.split("/").pop() || cleanPath,
						subtitle: "代码仓文件 · " + cleanPath, searchText, execute: () => onNavigate?.(artifactUrl(path)),
					});
					continue;
				}
				const targetPath = known?.path ?? path;
				// Only relay text already present in this file's result, never the raw global query.
				const term = [q, ...terms].find(t => cleanSnippet.toLowerCase().includes(t));
				const match = term && cleanSnippet.slice(cleanSnippet.toLowerCase().indexOf(term), cleanSnippet.toLowerCase().indexOf(term) + term.length);
				if (matchedArtifactPaths.some((p) => isSameArtifactTarget(p, targetPath))) continue;
				matchedArtifactPaths.push(targetPath);
				const refIssueId = (hit.source_kind === "issue" ? hit.source_id : hit.ref_id)?.match(/^I\d+$/)?.[0] ?? null;
				const issueId = known?.issueId ?? refIssueId ?? extractDeliverableIssueId(targetPath);
				const parentTitle = known?.issueTitle || hit.issue_title || (issueId && (issueMap.get(issueId)?.title || remoteIssues.get(issueId)?.title));
				const id = `artifact:${known?.id ?? normalizeArtifactPath(path)}`;
				const label = (known?.label && known.label !== known.name ? known.label : cleanTitle) || known?.label || known?.name || path;
				const artSub = fileHit
					? issueId ? `工单交付物 · ${issueId}` : `交付物 · ${cleanPath}`
					: (cleanSnippet && cleanSnippet !== label && !isSameArtifactTarget(cleanSnippet, path) ? cleanSnippet : "") || parentTitle || "";
				const navUrl = known ? artifactUrl(targetPath, known) : formatAppLocation({ ...HOME_LOCATION, tab: "artifacts", artifactPath: targetPath, artifactIssueId: refIssueId, artifactRef: refIssueId ? null : targetPath });
				merged.set(id, { id, kind: "artifact", label, subtitle: artSub, searchText, artifactPath: targetPath, match, issueId, previewMeta: parentTitle, execute: () => onNavigate?.(navUrl) });
			} else if (hit.message_kind === "note" || (hit.kind as string) === "memory") {
				const id = `${hit.kind}:${hit.id}`, noteTitle = cleanTitle || cleanSnippet || hit.id;
				const matched = actor ? actors.find((a) => a.id === actor) : undefined;
				const author = actor ? (matched ? formatActorContextLabel(matched, isRootActor(matched) ? null : findActorPrimaryIssue(matched, issueMap)) : (displayActorName(actor, actor) || actor)) : "";
				const noteSub = (cleanSnippet && cleanSnippet !== noteTitle ? cleanSnippet : "") || (author ? `${author} · 笔记` : "笔记");
				merged.set(id, { id, kind: "note", label: noteTitle === hit.id ? hit.id : `${hit.id} · ${noteTitle}`, subtitle: noteSub, searchText, execute: () => onNavigate?.(`/settings#settings-sec-memory:${encodeURIComponent(hit.id)}`) });
			} else if (hit.message_kind === "cli_history") {
				const id = `${hit.kind}:${hit.id}`;
				const source = formatCliHistorySource(hit.source_kind);
				const projectPath = hit.source_id?.trim() || "";
				const previewMeta = [source, projectPath].filter(Boolean).join(" · ") || "导入历史";
				const historyMeta: CliHistoryMeta = { id: hit.id, source, projectPath, title: cleanTitle, snippet: subtitle };
				merged.set(id, {
					id, kind: "actor", label: cleanTitle ? `导入历史 · ${cleanTitle}` : "导入历史", subtitle, searchText, previewMeta,
					cliHistory: historyMeta,
					execute: () => setExpandedHistoryId((prev) => (prev === hit.id ? null : hit.id)),
				});
			} else if (actor) {
				const id = `${hit.kind}:${hit.id}`, matched = actors.find((a) => a.id === actor);
				const isRoot = matched ? isRootActor(matched) : isRootActorId(actor);
				const owner = hit.kind === "inbox" ? isOwnerSenderId(hit.sender_id) : ["input", "say", "user"].includes(hit.message_kind ?? "");
				const name = owner ? "你" : isRoot ? "Leaf" : matched ? formatActorContextLabel(matched, findActorPrimaryIssue(matched, issueMap)) : (displayActorName(actor, actor) || actor);
				const seq = isRoot ? (hit.feed_seq ?? (hit.kind === "inbox" ? resolveMessageSeq(hit) : 0)) : 0;
				merged.set(id, { id, kind: "actor", label: `${name} · ${cleanTitle}`, subtitle, searchText, execute: () => seq ? onSelectActor?.(actor, { id: hit.id, seq }) : onSelectActor?.(actor) });
			}
		}
		const hasStrong = merged.size > 0;
		for (const { item } of local) if (!merged.has(item.id)) merged.set(item.id, item);
		const out = [...merged.values()];
		if (exactIssueId) {
			const i = out.findIndex((item) => item.id === `issue:${exactIssueId}`);
			// Don't default Enter to a local mention during a pending or failed lookup.
			if (i < 0 && (searchLoading || searchError)) return { filtered: out, weakOnly: true };
			if (i > 0) out.unshift(...out.splice(i, 1));
		}
		return { filtered: out, weakOnly: !hasStrong && q.length >= 6 };
	}, [allItems, appearanceExpanded, query, hits, searchLoading, searchError, actors, artifacts, issueMap, classify, onSelectIssue, onSelectActor, onNavigate]);
	const queryHasText = Boolean(query.trim());
	const groupedItems = useMemo(() => {
		const groups = new Map<string, CommandItem[]>();
		if (!queryHasText) for (const label of ["最近看过", "全局导航"]) groups.set(label, []);
		for (const item of results) {
			const group = queryHasText ? searchGroup(item.kind)
				: item.kind === "issue" || item.kind === "artifact" ? "最近看过"
				: "全局导航";
			if (!groups.has(group)) groups.set(group, []);
			groups.get(group)!.push(item);
		}
		return [...groups].filter(([, items]) => items.length);
	}, [results, queryHasText]);
	const filtered = useMemo(() => groupedItems.flatMap(([, items]) => items), [groupedItems]);
	const filteredIndexById = useMemo(() => new Map(filtered.map((item, index) => [item.id, index] as const)), [filtered]);
	const activeIndex = activeId ? filtered.findIndex((item) => item.id === activeId) : -1;
	const safeActiveIndex = filtered.length > 0 ? (activeIndex >= 0 ? activeIndex : weakOnly ? -1 : 0) : -1;
	const quoteHistoryItem = (item: CliHistoryMeta, detailText: string, projectPath: string, source: string) => {
		const text = (detailText || item.snippet || item.title).trim();
		if (!text) return;
		const header = ["导入历史", source, projectPath].filter(Boolean).join(" · ");
		const quoted = [`> ${header}`, ...text.replace(/\r\n?/g, "\n").split("\n").map((line) => (line ? `> ${line}` : ">"))].join("\n");
		const mountedKey = getActiveComposerDraftKey();
		const targetKey = currentIssueId ? draftKeyForIssue(currentIssueId) : mountedKey ?? draftKeyForThread();
		injectComposerDraft(targetKey, quoted, "quote", `cli-history:${item.id}`);
		pendingEnterRef.current = null; executedRef.current = true;
		setExpandedHistoryId(null);
		if (!currentIssueId && !mountedKey) handlers.current.onSelectActor?.("root");
		onQueryChange?.(""); onClose();
		queueMicrotask(() => {
			const composers = Array.from(document.querySelectorAll<HTMLTextAreaElement>('[data-chat-composer-bar] textarea:not([disabled])'));
			composers.filter((el) => !el.closest('[inert], [aria-hidden="true"], [hidden]')).at(-1)?.focus({ preventScroll: true });
		});
	};
	const runItem = (item: CommandItem, standalone = false) => {
		if (item.id === "action:appearance" || item.cliHistory) {
			item.execute(); setActiveId(item.id); inputRef.current?.focus(); return;
		}
		pendingEnterRef.current = null; executedRef.current = true;
		if (item.artifactPath) targetArtifactMatch(item.artifactPath, item.match ?? "");
		if (item.kind === "artifact" && item.issueId && item.artifactPath && !standalone && onOpenArtifactInWorkbench) onOpenArtifactInWorkbench(item.issueId, item.artifactPath);
		else item.execute();
		onQueryChange?.(""); onClose();
	};
	const closeIfIdle = () => { pendingEnterRef.current = null; onClose(); };
	const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (composingRef.current || isImeComposing(event)) return;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault(); pointerLockRef.current = true; pendingEnterRef.current = null;
			if (filtered.length > 0) setActiveId((prev) => {
				const idx = prev ? filtered.findIndex((item) => item.id === prev) : (safeActiveIndex >= 0 ? safeActiveIndex : event.key === "ArrowDown" ? -1 : 0);
				return filtered[((idx >= 0 ? idx : event.key === "ArrowDown" ? -1 : 0) + (event.key === "ArrowDown" ? 1 : -1) + filtered.length) % filtered.length]!.id;
			});
		} else if (event.key === "Enter") {
			event.preventDefault();
			if (safeActiveIndex >= 0 && filtered[safeActiveIndex]) runItem(filtered[safeActiveIndex]!, event.altKey);
			else if (searchLoading) { pendingEnterRef.current = { query: query.trim(), standalone: event.altKey }; flushSearch(); }
		} else if (event.key === "Escape") { event.preventDefault(); closeIfIdle(); }
	};
	const activeOptionId = safeActiveIndex >= 0 && filtered[safeActiveIndex] ? `${listId}-opt-${safeActiveIndex}` : undefined, listRef = useRef<HTMLUListElement>(null);
	useLayoutEffect(() => {
		queryRef.current = query;
		pointerLockRef.current = false; if (!open) pointerRef.current = null; if (listRef.current) listRef.current.scrollTop = 0;
	}, [query, open]);
	useEffect(() => {
		const pending = pendingEnterRef.current;
		if (!pending) return;
		if (!open || query.trim() !== pending.query || activeId !== null) { pendingEnterRef.current = null; return; }
		if (searchLoading) return;
		pendingEnterRef.current = null;
		if (safeActiveIndex >= 0 && filtered[safeActiveIndex]) runItem(filtered[safeActiveIndex]!, pending.standalone);
	}, [open, query, activeId, searchLoading, safeActiveIndex, filtered, runItem]);
	useEffect(() => { if (open && pointerLockRef.current && activeOptionId) document.getElementById(activeOptionId)?.scrollIntoView?.({ block: "nearest" }); }, [open, activeOptionId]);
	const hoverItem = (id: string, x: number, y: number) => {
		const prev = pointerRef.current, same = prev !== null && prev.x === x && prev.y === y;
		pointerRef.current = { x, y };
		if (same || (pointerLockRef.current && prev === null)) return;
		pointerLockRef.current = false; pendingEnterRef.current = null; setActiveId(id);
	};
	const previewItem = safeActiveIndex >= 0 ? filtered[safeActiveIndex] : undefined;
	const showPreviewPane = filtered.some((item) => !isCommandKind(item.kind));
	const standaloneHint = previewItem?.kind === "artifact" && onNavigate
		? (detectHostPlatform() === "macos" ? "Option+Enter 独立库页" : "Alt+Enter 独立库页")
		: "";
	const previewIssue = previewItem?.issueId ? issueMap.get(previewItem.issueId) : undefined;
	const previewHistoryDetail = previewItem?.cliHistory ? historyDetails[previewItem.cliHistory.id] : undefined;
	const previewMeta = previewItem?.cliHistory
		? ([previewHistoryDetail?.source ?? previewItem.cliHistory.source, previewHistoryDetail?.projectPath ?? previewItem.cliHistory.projectPath].filter(Boolean).join(" · ") || previewItem.previewMeta)
		: previewItem?.previewMeta || (previewIssue && (previewItem?.kind === "issue" ? classify(previewIssue).label : previewIssue.title));
	const previewId = previewItem?.issueId !== previewItem?.label && previewItem?.issueId;
	const previewText = previewItem?.cliHistory
		? previewHistoryDetail?.text || previewItem.subtitle
		: previewItem?.kind === "issue" ? cleanSearchText(previewIssue?.bodyPreview ?? "") || previewItem.subtitle : previewItem?.subtitle;
	if (!open) return null;
	return <Dialog open={open} skipRestoreFocusRef={executedRef} onClose={closeIfIdle} align="top" dialogRoleAttr="command-palette" title="快速命令面板" className={showPreviewPane ? "[--container-dialog:52rem]" : "[--container-dialog:38rem]"} bodyClassName="p-0">
		<div data-command-palette className="min-w-0">
			<div data-command-input-wrapper="" data-touch-compact="" className="flex h-10 w-full items-center gap-2.5 rounded-sm border border-input-edge bg-input-surface px-3 transition-colors focus-within:border-input-focus max-md:h-11">
				<span data-command-search-icon="" className="inline-flex shrink-0 text-muted"><NavigationIcon name="search" className="h-4 w-4" /></span>
				<input ref={inputRef} type="text" role="combobox" aria-expanded={open} aria-controls={listId} aria-activedescendant={activeOptionId} aria-label="搜索工单、对话、页面或配色" value={query}
					onChange={(e) => { pendingEnterRef.current = null; setQuery(e.target.value); setActiveId(null); }}
					onCompositionStart={() => { pendingEnterRef.current = null; setComposing(true); composingRef.current = true; }}
					onCompositionEnd={() => { setComposing(false); composingRef.current = false; }}
					onBlur={clearComposeState}
					onKeyDown={handleInputKeyDown}
					placeholder="搜索工单、交付物、对话记录…"
					className="h-full min-w-0 flex-1 bg-transparent text-meta text-ink placeholder:text-placeholder focus:outline-none" />
			</div>
			{searchError && filtered.length > 0 && (
				<div role="alert" data-command-search-error="" className="flex items-center justify-between gap-2 rounded-sm border border-danger-edge bg-danger-surface px-3 py-1.5 text-caption text-danger-ink">
					<span className="min-w-0 truncate">全文搜索暂不可用（仅显示本地结果）：{searchError}</span>
					<Button type="button" size="sm" variant="secondary" data-command-search-retry="" onClick={retrySearch}>重试</Button>
				</div>
			)}
			<div className={["grid min-w-0 grid-cols-1", showPreviewPane ? "md:grid-cols-[minmax(0,1fr)_280px]" : ""].join(" ")}>
			<ul ref={listRef} id={listId} role="listbox" aria-label="命令检索结果" className="max-h-[min(32rem,68dvh)] min-w-0 space-y-2.5 overflow-y-auto overscroll-contain px-1 py-2.5 scroll-stable">
				{filtered.length === 0 ? (searchError ? (
					<li role="alert" data-command-search-error="" className="flex flex-col items-center gap-2 py-8 text-center">
						<AlertCircle className="size-4 text-danger" aria-hidden="true" />
						<p className="text-caption font-medium text-danger-ink">全文搜索失败</p>
						<p className="text-caption text-muted">{searchError}</p>
						<Button type="button" size="sm" variant="secondary" data-command-search-retry="" onClick={retrySearch}>
							<RefreshCw className="size-3" aria-hidden="true" />
							<span>重试</span>
						</Button>
					</li>
				) : (
					<li className="py-8 text-center text-caption text-faint">{query.trim() && searchLoading ? "正在搜索…" : "没有匹配的结果"}</li>
				)) : groupedItems.map(([label, items]) => <li key={label} role="group" aria-label={label} className="space-y-1">
					<h3 className="px-3 pt-1 text-[11px] font-semibold uppercase tracking-wide text-faint">{label}</h3>
					<ul role="presentation" className="space-y-0.5">{items.map((item) => {
						const idx = filteredIndexById.get(item.id) ?? -1, issueMeta = item.issueId !== item.label && item.issueId;
						const history = item.cliHistory, expanded = Boolean(history && expandedHistoryId === history.id);
						const detail = history ? historyDetails[history.id] : undefined;
						const detailSource = detail?.source || history?.source || "";
						const detailProjectPath = detail?.projectPath || history?.projectPath || "";
						const detailText = detail?.text || history?.snippet || history?.title || "";
						const detailOrigin = [detailSource, detailProjectPath].filter(Boolean).join(" · ");
						return <Fragment key={item.id}>
							<li id={`${listId}-opt-${idx}`} role="option" aria-selected={idx === safeActiveIndex}
								data-command-item={item.id} onMouseEnter={(e) => hoverItem(item.id, e.clientX, e.clientY)} onMouseMove={(e) => hoverItem(item.id, e.clientX, e.clientY)} onClick={() => runItem(item)}
								className={["flex cursor-pointer items-center gap-2.5 rounded-md px-3 py-1.5 text-left transition-colors", idx === safeActiveIndex ? "bg-selected text-ink" : "hover:bg-hover text-ink-2"].join(" ")}>
								<CommandItemIcon item={item} />
								<div className="min-w-0"><p className={["truncate text-meta text-ink", idx === safeActiveIndex ? "font-semibold" : "font-medium"].join(" ")}>{item.label}</p>{item.subtitle && <p className="truncate text-caption text-muted">{item.subtitle}</p>}</div>
								{issueMeta && <span className="ml-auto shrink-0 rounded-sm border border-rule bg-sheet px-1.5 text-caption font-medium text-ink-2 num-tabular">{issueMeta}</span>}
								{item.kind === "note" && <span className="ml-auto text-caption text-faint">笔记</span>}
								{history && <span className="ml-auto shrink-0 text-caption text-faint">导入历史</span>}
								{item.id === "action:appearance" && <span className="ml-auto" aria-hidden="true">{appearanceExpanded ? "−" : "+"}</span>}
							</li>
							{expanded && history && (
								<li role="presentation" data-cli-history-detail={history.id} className="mx-3 space-y-2 rounded-md border border-rule bg-well/60 p-3 text-caption">
									{detailOrigin && <p className="truncate text-faint" title={detailProjectPath || detailOrigin}>{detailOrigin}</p>}
									<p className="max-h-48 overflow-y-auto whitespace-pre-wrap leading-relaxed text-ink [overflow-wrap:anywhere]">{detailText}</p>
									<div className="flex items-center justify-end gap-2">
										<Button type="button" size="sm" variant="ghost" data-cli-history-collapse="" onClick={() => { setExpandedHistoryId(null); inputRef.current?.focus(); }}>收起全文</Button>
										<Button type="button" size="sm" variant="secondary" data-cli-history-quote="" onClick={() => quoteHistoryItem(history, detailText, detailProjectPath, detailSource)}>引用到对话</Button>
									</div>
								</li>
							)}
						</Fragment>;
					})}</ul>
				</li>)}
			</ul>
			{showPreviewPane && <aside data-command-preview="" className="hidden min-h-[14rem] min-w-0 border-l border-rule bg-well/40 p-4 md:block" style={{ width: 280 }}>
				{previewItem && <div className="max-h-[min(30rem,64dvh)] space-y-2 overflow-y-auto overscroll-contain [overflow-wrap:anywhere]">
					<p className="text-caption font-semibold text-faint">{searchGroup(previewItem.kind)}</p>
					<h3 className="text-meta font-semibold text-ink">{previewItem.label}</h3>
					{isCommandKind(previewItem.kind) ? (
						<p className="text-caption text-muted">{previewItem.id === "action:appearance" ? "按 Enter 展开或收起明暗与配色选项。" : "按 Enter 立即切换。"}</p>
					) : <>
						{(previewMeta || previewId) && <p className="text-caption text-ink-2">{[previewMeta, previewId].filter(Boolean).join(" · ")}</p>}
						{previewText && previewText !== previewMeta && previewText !== previewItem.label && <p className="whitespace-pre-wrap text-caption leading-relaxed text-muted">{previewText}</p>}
					</>}
				</div>}
			</aside>}
			</div>
			<div className="border-t border-rule px-3 py-2 text-caption text-faint">↑↓ 选择 · Enter 工作台打开{standaloneHint && ` · ${standaloneHint}`} · Esc 关闭</div>
		</div>
	</Dialog>;
}
