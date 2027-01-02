import { useMemo, useRef, type RefObject, type ReactNode } from "react";
import { NavigationIcon } from "@/ui/primitives/NavigationIcon.tsx";
import { Inbox, KeyRound, RefreshCw, Settings, WifiOff } from "lucide-react";
import { selectStageCollaborators } from "@/core/state/actor-label.ts";
import { captureOpener } from "@/core/state/opener-focus.ts";
import type { AppTab } from "@/core/state/app-route.ts";
import { extractRefs } from "@/core/markdown/ref-core.ts";
import { isMacOsTauriDesktop } from "@/core/state/platform.ts";
import { ContextualHint, markHintDone } from "@/ui/ContextualHint.tsx";
import { CollaborationTrigger, summarizeCollaborationPresence } from "@/ui/primitives/index.ts";
import { useMinuteNow, useViewportBelow } from "@/ui/view-memory.ts";
import { useIssueScopeIds } from "@/data/branch-stream.ts";
import { useOwnerRail } from "@/data/owner-rail.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore, useActors, useSyncSlice, type SyncStore } from "@/data/sync-store.ts";
import { useConnectionNotice } from "@/data/connection-notice.ts";

type MobileNavTab = Exclude<AppTab, "resources" | "conversations">;

const MOBILE_NAV_TABS: readonly { id: MobileNavTab; label: string; icon: ReactNode }[] = [
	{ id: "overview", label: "待处理", icon: <Inbox className="size-[18px]" aria-hidden="true" /> },
	{ id: "chat", label: "主对话", icon: <NavigationIcon name="chat" size={18} /> },
	{ id: "board", label: "看板", icon: <NavigationIcon name="board" size={18} /> },
	{ id: "artifacts", label: "交付物", icon: <NavigationIcon name="book" size={18} /> },
	{ id: "settings", label: "设置", icon: <Settings className="size-[18px]" aria-hidden="true" /> },
];

export function OfflineBanner({ store = syncStore }: { store?: SyncStore }) {
	const status = useConnectionNotice(store), mobile = useViewportBelow(768);
	if (status !== "offline" && status !== "reconnecting" && status !== "resetting" && status !== "auth_required") return null;
	const auth = status === "auth_required", reconnecting = status === "reconnecting" || status === "resetting";
	const onAction = () => { if (!auth) { void syncEngine.resync(); return; } const reason = "访问口令或会话已失效，请重新输入访问口令"; if (store !== syncStore) store.setAuthState({ authenticated: false, checked: true, reason }); syncEngine.onAuthChange(false, reason); };
	const drag = !mobile && isMacOsTauriDesktop() ? "" : undefined;
	return <div role="status" data-offline-banner="" data-connection-status={status} data-touch-compact="" data-tauri-drag-region={drag} className="window-banner flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-warn-edge bg-warn-surface px-4 py-2 text-caption text-warn-ink">
		<ContextualHint kind="blocked" />
		<span data-tauri-drag-region={drag} className="inline-flex min-w-0 flex-1 items-center gap-2">
			{auth ? <KeyRound className="pointer-events-none size-3.5 shrink-0" aria-hidden="true" /> : <WifiOff className="pointer-events-none size-3.5 shrink-0" aria-hidden="true" />}
			<span data-tauri-drag-region={drag} className="truncate">{auth ? "访问口令或会话已失效，请重新登录以继续同步。" : reconnecting ? "连接暂时中断，正在后台重连…" : "服务连接已断开，数据暂时无法同步。"}</span>
		</span>
		<button
			type="button" data-offline-reconnect={auth ? undefined : ""} data-offline-reauth={auth ? "" : undefined} onClick={onAction}
			className="inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-warn-edge bg-sheet px-2 py-0.5 text-[11.5px] font-medium text-ink transition-colors hover:bg-hover max-md:h-8 max-md:px-2.5"
		>{auth ? <KeyRound className="size-3" aria-hidden="true" /> : <RefreshCw className="size-3" aria-hidden="true" />}<span>{auth ? "重新登录" : "立即重连"}</span></button>
	</div>;
}

export function WorkbenchCollaborationTrigger({ selectedIssueId, open, onClick, store }: { selectedIssueId: string | null; open: boolean; onClick: () => void; store: SyncStore }) {
	const actors = useActors(store);
	const scopeIds = useIssueScopeIds(store, selectedIssueId);
	const stageActors = useMemo(() => selectStageCollaborators(actors, selectedIssueId ? scopeIds : null), [actors, selectedIssueId, scopeIds]);
	const now = useMinuteNow();
	const summary = summarizeCollaborationPresence(stageActors, selectedIssueId ? now : undefined);
	const anchor = useRef<HTMLButtonElement>(null), running = !selectedIssueId && summary.presence === "running" && actors.some(a => a.kind === "worker" && a.status === "running");
	const openDrawer = () => {
		if (running) markHintDone("workers");
		// The drawer reads activeElement on mount. Keep a fallback if the opener becomes inert.
		const opener = captureOpener() ?? anchor.current;
		if (opener && opener !== document.activeElement) opener.focus({ preventScroll: true });
		(document as Document & { __leafLastFocused?: HTMLElement }).__leafLastFocused = opener ?? undefined;
		onClick();
	};
	return <>
		<CollaborationTrigger ref={anchor} summary={summary} scopeLabel={selectedIssueId ? "本单" : undefined} open={open} onClick={openDrawer} />
		{running && !open && <ContextualHint kind="workers" anchorRef={anchor} title="后台助手正在并行处理">点击图标可查看各后台助手的任务进展，或随时停止单路任务。</ContextualHint>}
	</>;
}

export function BoardHint({ store, anchorRef }: { store: SyncStore; anchorRef: RefObject<HTMLButtonElement | null> }) {
	const message = useSyncSlice(s => s.getThreadMessages("main").findLast(m => m.role !== "system"), Object.is, store, store.subscribeMessages);
	const refs = message?.role === "assistant" ? extractRefs(message.text) : [];
	const linked = useSyncSlice(s => s.getOwnerRail()?.counts.pending === 0 && refs.some(r => {
		const issue = r.kind === "issue" && !r.embed && s.getIssueById(r.target);
		return issue && (issue.status ?? issue.state) === "todo";
	}), Object.is, store);
	return linked ? <ContextualHint kind="kanban" anchorRef={anchorRef} title="新待办已收入「看板」">未确认事项默认留在「待办」，打开「看板」即可查看或调整优先级。</ContextualHint> : null;
}

export function MobileNavBar({ activeTab, onSelectTab, store = syncStore }: { activeTab: MobileNavTab | null; onSelectTab: (tab: MobileNavTab) => void; store?: SyncStore }) {
	const count = useOwnerRail(store)?.counts.pending ?? 0, board = useRef<HTMLButtonElement>(null);
	return <nav aria-label="移动导航" data-mobile-nav="" data-touch-compact="" className="grid shrink-0 grid-cols-5 border-t border-rule bg-sheet px-1 pt-1 pb-[max(4px,env(safe-area-inset-bottom))] md:hidden">
		{MOBILE_NAV_TABS.map((tab) => {
			const active = activeTab === tab.id;
			return <button ref={tab.id === "board" ? board : undefined} key={tab.id} type="button" data-mobile-nav-tab={tab.id} aria-current={active ? "page" : undefined} onClick={() => { if (tab.id === "board") markHintDone("kanban"); onSelectTab(tab.id); }}
				className={`relative flex h-12 min-w-0 flex-col items-center justify-center gap-0.5 rounded-[8px] text-[11px] leading-none transition-colors ${active ? "bg-selected font-medium text-ink" : "text-muted hover:text-ink"}`}>
				<span className="relative inline-flex items-center justify-center">
					{tab.icon}
					{tab.id === "overview" && count > 0 && <span data-mobile-todo-count="" className="absolute -top-1 -right-2.5 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-pill bg-accent px-1 text-[9.5px] font-semibold leading-none text-accent-ink num-tabular">{count > 99 ? "99+" : count}</span>}
				</span>
				<span className="truncate">{tab.label}</span>
			</button>;
		})}
		{activeTab === "chat" && <BoardHint store={store} anchorRef={board} />}
	</nav>;
}

const SHELL_DRAG_MARK = "data-shell-drag";
const listTop = (s: string) => `${s}>[data-touch-compact],${s}>[data-touch-compact]>div:first-child,${s}>[data-touch-compact]>div:first-child>div:first-child`;
const hdrBox = (s: string) => `${s}>header,${s}>header>div`;
const TOP_DRAG_SELECTOR = [
	"[data-workspace-header],[data-workspace-header]>div",
	"[data-issue-sticky-header],[data-issue-header-meta],[data-issue-header-actions]",
	"[data-artifacts-pane]>header,[data-artifacts-pane]>header>div",
	listTop("[data-artifacts-library-list]"),
	hdrBox("[data-artifacts-library-preview]"),
	"[data-artifacts-library-preview]>header h2,[data-artifacts-preview-empty]",
	hdrBox("[data-settings-page]>div"),
	"[data-settings-toc],[data-resources-pane]>div>header",
	":is([data-settings-page],[data-resources-pane])>div>header h1",
	listTop("[data-branch-tree]"),
	"[data-kanban-toolbar],[data-conversation-column],[data-branch-view]",
	hdrBox("[data-branch-conversation]"),
	"[data-branch-conversation]>header>div:first-child div",
	hdrBox("[data-branch-summary]"),
].join(",");
const NON_DRAG_GUARD = 'button,a,input,select,textarea,label,summary,[contenteditable="true"],[role="button"],[role="link"],[role="tab"],[role="separator"]';

export function observeWorkbenchTopBand(shell: HTMLElement, macOverlay: boolean, desktop: boolean) {
	if (!macOverlay || !desktop) return;
	let frame: number | null = null;
	const sync = () => { frame = null; syncWorkbenchTopBand(shell, true); };
	sync();
	const clear = () => syncWorkbenchTopBand(shell, false);
	if (typeof MutationObserver !== "function") return clear;
	const mo = new MutationObserver(() => {
		if (frame !== null) return;
		if (typeof requestAnimationFrame === "function") frame = requestAnimationFrame(sync);
		else sync();
	});
	mo.observe(shell, { childList: true, subtree: true });
	return () => { mo.disconnect(); if (frame !== null) cancelAnimationFrame(frame); clear(); };
}

function syncWorkbenchTopBand(shell: HTMLElement, macOverlay: boolean) {
	const nextDrag = new Set<HTMLElement>();
	if (macOverlay) {
		for (const el of shell.querySelectorAll<HTMLElement>(TOP_DRAG_SELECTOR)) {
			if (el.matches(NON_DRAG_GUARD) || el.closest(`${NON_DRAG_GUARD},dialog,[data-pane="inbox"]`)) continue;
			if (el.hasAttribute("data-conversation-column") && el.querySelector("[data-branch-conversation]")) continue;
			nextDrag.add(el);
			if (!el.hasAttribute("data-tauri-drag-region")) { el.setAttribute("data-tauri-drag-region", ""); el.setAttribute(SHELL_DRAG_MARK, ""); }
		}
	}
	for (const el of shell.querySelectorAll<HTMLElement>(`[${SHELL_DRAG_MARK}]`)) {
		if (!nextDrag.has(el)) { el.removeAttribute("data-tauri-drag-region"); el.removeAttribute(SHELL_DRAG_MARK); }
	}
}
