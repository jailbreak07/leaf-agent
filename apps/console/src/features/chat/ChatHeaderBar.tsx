import { isMacOsTauriDesktop } from "@/core/state/platform.ts";
import { rovingTabKey } from "@/core/state/utils.ts";
import { lazyWithReload } from "@/ui/lazy-with-reload.ts";
import { apiFetch } from "@/data/api.ts";
import { RUNTIME_TO_CLI_ID, type ActiveRuntimeDisplay } from "@/data/active-runtime.ts";
import { Button, MobileIssueTabs, PortalPopover } from "@/ui/primitives/index.ts";
import { ArrowLeft, ChevronDown, ChevronLeft, Cpu, Maximize2, Minimize2, PanelRightClose, Settings, Terminal, Wrench } from "lucide-react";
import { ContextualHint, markHintDone } from "@/ui/ContextualHint.tsx";
import { Suspense, useId, useRef, useState, type ReactNode } from "react";

export type DockChatTab = "main" | "issue";

interface ChatHeaderBarProps {
	minimalHeader: boolean; hasContextIssue?: boolean; activeDockTab?: DockChatTab; onDockTabChange?: (tab: DockChatTab) => void;
	mainUnread?: boolean; issueUnread?: boolean; pendingReplyCount?: number; issueTag: string | null; issueTitle: string;
	onBack?: () => void; onExpand?: () => void; expanded?: boolean; mobileMode?: boolean; onMobileSegmentChange?: (segment: "detail" | "chat") => void;
	onMobileBack?: () => void; title: string; headerLeading?: ReactNode; sessionBadge?: ReactNode; headerTrailing?: ReactNode; onCollapseDock?: () => void;
	fetchImpl?: typeof fetch; activeRuntime?: ActiveRuntimeDisplay | null; onOpenSettings?: () => void; onOpenSetup?: () => void;
}

const loadRuntimeOptions = () => import("./RuntimeOptions.tsx");
const RuntimeOptions = lazyWithReload(loadRuntimeOptions);
const compactRuntimeModel = (label: string) => label.trim().replace(/^(?:agy-cli|gemini|claude|codex|api)\//i, "") || label;

function ActiveRuntimeBadge({ runtime, fetchImpl, onOpenSettings, main, compact = false }: { fetchImpl?: typeof fetch; runtime: ActiveRuntimeDisplay; main?: boolean; onOpenSettings?: () => void; compact?: boolean }) {
	const [usage, setUsage] = useState(""), cliId = RUNTIME_TO_CLI_ID[runtime.runtimeMode];
	const usageAtRef = useRef(0), usageFlightRef = useRef<Promise<void> | null>(null);
	const readUsage = () => {
		if (main && runtime.configured && onOpenSettings) void loadRuntimeOptions().catch(() => undefined);
		if (!cliId || Date.now() - usageAtRef.current < 30_000 || usageFlightRef.current) return;
		const flight = import("@leaf/platform/onboarding-concurrency").then(async ({ formatCliUsage, isSubscriptionCli, projectCliAccountUsage }) => {
			if (!isSubscriptionCli(cliId)) return;
			usageAtRef.current = Date.now();
			const res = await apiFetch<{ cliId: string; authState: string; accountUsage?: unknown; subscriptionExpiresAt?: string }>("/api/onboarding/cli-models", { method: "POST", body: { cliId }, fetchImpl });
			setUsage(res?.cliId === cliId && res.authState === "authenticated" ? formatCliUsage({ ...res, accountUsage: projectCliAccountUsage(res.accountUsage) }) : "");
		}).catch(() => undefined).finally(() => { usageFlightRef.current = null; });
		usageFlightRef.current = flight;
	};
	const anchor = useRef<HTMLButtonElement>(null), dir = main && !runtime.managedRuntime && runtime.workspaceDir;
	const [open, setOpen] = useState(false), panelId = useId();
	const hint = ["正在使用 " + runtime.displayLabel, dir, usage, onOpenSettings && "查看模型详情"].filter(Boolean).join("，");
	const Icon = runtime.isLocalCli ? Terminal : Cpu;
	const label = compact ? compactRuntimeModel(runtime.modelLabel !== "默认模型" ? runtime.modelLabel : runtime.displayLabel) : runtime.displayLabel;
	const interactive = Boolean(onOpenSettings && !runtime.managedRuntime);
	const cls = `inline-flex h-7 min-w-0 shrink items-center overflow-hidden rounded-md font-medium text-ink-2 transition-colors ${
		compact
			? "max-w-[min(168px,100%)] gap-0.5 px-1.5 text-[11.5px]"
			: "max-w-[min(380px,100%)] gap-1 px-2.5 text-[12px] @max-[420px]:max-w-[min(168px,100%)] @max-[420px]:gap-0.5 @max-[420px]:px-1.5 @max-[420px]:text-[11.5px]"
	} ${
		interactive ? "cursor-pointer hover:bg-hover hover:text-ink" : "cursor-default"
	}`;
	const path = dir && <span className="max-w-[40%] truncate @max-[380px]:hidden">{dir.split(/[\\/]/).filter(Boolean).pop()} ·</span>;
	const inner = (<><Icon className="size-3.5 shrink-0 text-muted @max-[380px]:hidden" aria-hidden="true" />{path}<span className="min-w-0 truncate">{label}</span></>);
	const guide = main && runtime.configured && !runtime.managedRuntime && <ContextualHint kind="workspace" anchorRef={anchor} title="当前模型与工作区">点击可原地切换模型与思考档位；本地任务默认沿用本机命令行权限运行，并行改代码时可按需开启隔离分支。</ContextualHint>;
	if (runtime.managedRuntime) return null;
	return onOpenSettings ?
		<><button ref={anchor} type="button" data-active-runtime-badge="" data-runtime-mode={runtime.runtimeMode} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? panelId : undefined}
			onClick={() => { if (main) markHintDone("workspace"); setOpen(!open); }} onPointerEnter={readUsage} onFocus={readUsage} title={hint} aria-label={hint} className={cls}>
			{inner}<ChevronDown className={`size-3.5 shrink-0 text-muted ${open ? "rotate-180" : ""}`} aria-hidden="true" />
		</button>
		{guide}
		<PortalPopover open={open} anchorRef={anchor} placement="bottom-end" estWidth={288} onClose={() => setOpen(false)} ariaLabel="当前模型"
			dataAttrs={{ id: panelId, "data-runtime-popover": "" }} className="z-50 max-h-[calc(100dvh-80px)] overflow-auto w-72 max-w-[calc(100vw-16px)] rounded-lg border border-rule bg-sheet p-1 text-caption text-ink-2 shadow-menu">
			<div className="max-h-[50dvh] space-y-1 overflow-y-auto border-b border-rule px-2.5 py-2 [overflow-wrap:anywhere]">
				<div className="text-[13px] font-medium text-ink">{runtime.displayLabel}</div>
				{dir && <div>工作区 · {dir}</div>}
				{usage && <div>{usage}</div>}
			</div>
			{open && main && runtime.configured && <Suspense fallback={<p className="p-2.5 text-muted">正在读取配置…</p>}>
				<RuntimeOptions runtime={runtime} fetchImpl={fetchImpl} />
			</Suspense>}
			<Button data-more-settings="" variant="ghost" className="mt-1 w-full justify-start" onClick={() => { setOpen(false); onOpenSettings(); }}><Settings className="size-3.5" aria-hidden="true" />更多设置…</Button>
		</PortalPopover></> :
		<span data-active-runtime-badge="" data-runtime-mode={runtime.runtimeMode} onPointerEnter={readUsage} title={hint} className={cls}>{inner}</span>;
}

export function ChatHeaderBar({
	minimalHeader, hasContextIssue = false, activeDockTab = "issue", onDockTabChange, mainUnread = false, issueUnread = false, pendingReplyCount = 0,
	issueTag, issueTitle, onBack, onExpand, expanded = false, mobileMode = false, onMobileSegmentChange, onMobileBack, title, headerLeading, sessionBadge, headerTrailing, onCollapseDock,
	activeRuntime = null, fetchImpl, onOpenSettings, onOpenSetup,
}: ChatHeaderBarProps) {
	const macOverlay = isMacOsTauriDesktop(), drag = macOverlay ? "" : undefined;
	const badge = onOpenSetup ? (
		<button type="button" data-active-runtime-badge="" onClick={onOpenSetup} aria-haspopup="dialog" title="立即配置模型或本地工具" aria-label="未配置，立即配置模型或本地工具"
			className="inline-flex h-7 min-w-0 shrink items-center gap-1 overflow-hidden rounded-md px-2 text-caption text-warn-ink hover:bg-hover @max-[420px]:px-1.5">
			<Wrench className="size-3.5 shrink-0" aria-hidden="true" /><span className="min-w-0 truncate">未配置</span>
		</button>
	) : activeRuntime && <ActiveRuntimeBadge key={activeRuntime.runtimeMode} fetchImpl={fetchImpl} runtime={activeRuntime} main={activeDockTab === "main" || (!hasContextIssue && !issueTag)} onOpenSettings={onOpenSettings} compact={mobileMode || minimalHeader || !!(hasContextIssue && onDockTabChange)} />;
	const mobileBackBtn = <button type="button" data-mobile-back="" aria-label="返回待处理" onClick={onMobileBack ?? onBack} className="inline-flex size-11 shrink-0 items-center justify-center rounded-[9px] text-ink-2 hover:bg-hover hover:text-ink"><ChevronLeft className="size-5" aria-hidden="true" /></button>;
	const expandBtn = onExpand && (
		<Button size="icon" variant="ghost" data-chat-expand="" aria-pressed={expanded} onClick={onExpand}
			title={expanded ? "还原分栏 (Esc)" : "全屏展开对话"} aria-label={expanded ? "还原分栏" : "全屏展开对话"}
			className="size-8 shrink-0 text-muted">
			{expanded ? <Minimize2 className="size-3.5" aria-hidden="true" /> : <Maximize2 className="size-3.5" aria-hidden="true" />}
		</Button>
	);
	const collapseBtn = onCollapseDock && <Button size="icon" variant="ghost" data-chat-collapse="" onClick={onCollapseDock} title="收起对话栏" aria-label="收起对话栏" className="size-8 shrink-0 text-muted"><PanelRightClose className="size-4" aria-hidden="true" /></Button>;
	if (mobileMode && hasContextIssue && onMobileSegmentChange) {
		const shortId = issueTag?.replace(/^#/, "");
		return (
			<header data-chat-context-bar="" data-touch-compact="" className="mobile-header grid w-full min-w-0 shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] grid-rows-[3.5rem_auto] items-center gap-x-1 border-b border-rule bg-sheet px-2">
				{mobileBackBtn}
				<MobileIssueTabs active="chat" pendingReplyCount={pendingReplyCount} onChange={onMobileSegmentChange} />
				<div className="flex shrink-0 items-center gap-1 justify-self-end">{sessionBadge}{headerTrailing}</div>
				<div className="col-span-full flex min-w-0 items-center gap-2 px-2 pb-2.5">
					{shortId && <span data-chat-issue-id={shortId} className="shrink-0 font-mono text-[11.5px] text-muted num-tabular">{shortId}</span>}
					{issueTitle && <span data-chat-issue-title="" className="min-w-0 truncate text-[14px] font-medium text-ink">{issueTitle}</span>}
				</div>
			</header>
		);
	}
	if (mobileMode && !hasContextIssue) {
		return (
			<header data-chat-context-bar="" data-touch-compact="" className="flex h-11 w-full min-w-0 shrink-0 items-center justify-between gap-2 border-b border-rule bg-sheet px-3">
				<div className="flex min-w-0 items-center gap-1.5">{onMobileBack && mobileBackBtn}<span data-chat-binding-label="" className="truncate text-[14px] font-semibold text-ink">{title}</span>{sessionBadge ?? badge}</div>
				{headerTrailing && <div className="flex shrink-0 items-center justify-end gap-1">{headerTrailing}</div>}
			</header>
		);
	}
	if (hasContextIssue && onDockTabChange) {
		const issueId = issueTag?.replace(/^#/, "");
		const issueTooltip = [issueId, issueTitle].filter(Boolean).join(" · ") || "当前工单";
		return (
			<header data-chat-context-bar="" data-chat-dock-tabs="" data-chat-expanded-header={expanded ? "" : undefined} data-touch-compact="" data-tauri-drag-region={drag} className={`flex h-14 w-full min-w-0 shrink-0 flex-nowrap items-center justify-between gap-1 overflow-hidden border-b border-rule bg-sheet py-1.5 ${expanded ? "px-4" : "px-2.5"}`}>
				<div data-tauri-drag-region={drag} className="flex min-w-0 flex-1 items-center gap-2">
					<div role="tablist" aria-label="对话范围"
						onKeyDown={(e) => rovingTabKey(e, activeDockTab === "main" ? 0 : 1, 2, (i) => onDockTabChange(i === 0 ? "main" : "issue"))}
						className="chat-tabs shrink-0" style={{ gridTemplateColumns: "auto minmax(0, 1fr)" }}>
						<button type="button" role="tab" tabIndex={activeDockTab === "main" ? 0 : -1} aria-selected={activeDockTab === "main"}
							data-chat-tab="main" data-chat-scope-tab="main"
							onClick={() => onDockTabChange("main")} className="chat-tab inline-flex items-center justify-center transition-colors">
							<span className="truncate">主对话</span>
							{mainUnread && activeDockTab !== "main" && <span
								className="pointer-events-none absolute top-1.5 right-1.5 size-1.5 rounded-pill bg-accent" aria-label="主对话未读" />}
						</button>
						<button type="button" role="tab" tabIndex={activeDockTab === "issue" ? 0 : -1} aria-selected={activeDockTab === "issue"}
							data-chat-tab="issue" data-chat-scope-tab="issue" title={issueTooltip}
							onClick={() => onDockTabChange("issue")} className="chat-tab inline-flex items-center justify-center transition-colors">
							<span className="truncate">本单对话</span>
							{issueUnread && activeDockTab !== "issue" && <span
								className="pointer-events-none absolute top-1.5 right-1.5 size-1.5 rounded-pill bg-accent" aria-label="当前工单未读" />}
						</button>
					</div>
					{expanded && activeDockTab === "issue" && issueId && (
						<div data-tauri-drag-region={drag} className="flex min-w-0 items-center gap-1.5 overflow-hidden">
							<span data-tauri-drag-region={drag} data-chat-full-issue-id="" className="inline-flex h-6 shrink-0 items-center rounded-[5px] border border-rule bg-well px-1.5 font-mono text-[11.5px] font-medium text-muted num-tabular">{issueId}</span>
							{issueTitle && <span data-tauri-drag-region={drag} data-chat-full-title="" title={issueTitle} className="min-w-0 truncate text-[13.5px] font-medium text-ink">{issueTitle}</span>}
						</div>
					)}
					{sessionBadge ?? badge}
				</div>
				<div data-tauri-drag-region={drag} className="ml-auto flex shrink-0 items-center gap-1">{headerTrailing}{expandBtn}{collapseBtn}</div>
			</header>
		);
	}
	return (
		<header data-chat-context-bar="" data-chat-minimal-header={minimalHeader ? "" : undefined} data-chat-expanded-header={expanded ? "" : undefined} data-tauri-drag-region={drag}
			className="flex h-14 w-full min-w-0 shrink-0 flex-nowrap items-center justify-between gap-2 overflow-hidden border-b border-rule bg-sheet px-4 py-1.5 @max-[420px]:gap-1 @max-[420px]:px-2.5">
			<div data-tauri-drag-region={drag} className="flex min-w-0 flex-1 items-center gap-2 @max-[420px]:gap-1">
				{headerLeading}
				{onBack && !headerLeading && <Button size="icon" variant="ghost" onClick={onBack} aria-label="返回" data-chat-back="" className="-ml-1 shrink-0 text-muted md:hidden"><ArrowLeft className="size-4" aria-hidden="true" /></Button>}
				<span data-chat-binding-label="" className="shrink-0 truncate text-[14px] font-semibold text-ink">{issueTag ? "当前工单" : title}</span>
				{sessionBadge ?? badge}
			</div>
			{(headerTrailing || expandBtn || collapseBtn) && <div data-tauri-drag-region={drag} className="ml-auto flex shrink-0 flex-nowrap items-center justify-end gap-1">{headerTrailing}{expandBtn}{collapseBtn}</div>}
		</header>
	);
}
