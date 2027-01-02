import type { WireActor } from "@/core/protocol/types.ts";
import { actorMatchesIssue, collaborationStatus, describeActorContext, extractWorkBasis, formatWorkBasisRef, isActiveActor, isRootActor, resolveActorScopedIssueIds, selectRecentCompletedCollaborators, selectStageCollaborators } from "@/core/state/actor-label.ts";
import { COLLABORATION_DRAWER_WIDTH } from "@/core/state/multipane-state.ts";
import { formatLocalTime, formatRelativeTime, formatShortMonthDayTime } from "@/core/state/relative-time.ts";
import { hasOpenNativeDialog, isImeComposing, listenWindow, pickString, resolveApiUrl, toggleSetItem, trapTabFocus } from "@/core/state/utils.ts";
import { Activity, Square, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatWorkerElapsed, summarizeCollaborationPresence } from "../primitives/CollaborationIcon.tsx";
import { useBackdropDismiss, useRestoreFocus } from "../primitives/Dialog.tsx";
import { useMinuteNow } from "../view-memory.ts";

const STATUS_DOT: Record<string, string> = {
	waiting: "bg-warn", running: "bg-live", idle: "bg-faint/60", paused: "bg-faint/60", held: "bg-faint/60", error: "bg-danger", failed: "bg-danger",
};

function summarizeCollaborationBasis(actors: readonly WireActor[]) {
	const labels = new Map<string, string>(), dirCounts = new Map<string, number>();
	const directory = (actor: WireActor) => pickString(actor.workDir)?.replace(/[\\/]+$/, "");
	for (const actor of actors) {
		const dir = directory(actor);
		if (dir) dirCounts.set(dir, (dirCounts.get(dir) ?? 0) + 1);
	}

	let isolated = 0, hasShared = false, hasBranch = false, hasInfo = false;
	for (const actor of actors) {
		const dir = directory(actor), m = actor.meta;
		const shared = dir && (dirCounts.get(dir) ?? 0) > 1;
		const state = pickString((actor as { workspaceState?: unknown }).workspaceState ?? m?.workspaceState ?? m?.workspaceKind)?.toLowerCase();
		const worktree = pickString(m?.worktreeBranch), branch = worktree ?? pickString(m?.branch, m?.gitBranch);
		const base = pickString(m?.baseBranch, m?.baseCommit, m?.baseSha);
		const evidence = worktree || (state === "worktree" && (branch || base)) || (branch && (base || /^leaf\//i.test(branch)));
		if (shared) { labels.set(actor.id, "共享目录"); hasShared = true; }
		else if (evidence && !isRootActor(actor) && state !== "dir" && state !== "shared" && state !== "none") isolated++;
		else if (state === "dir" || (dir && !branch)) labels.set(actor.id, "普通目录");
		if (branch) hasBranch = true;
		if (state || dir || branch) hasInfo = true;
	}

	const kind = !hasInfo ? null : isolated === actors.length ? "isolated" : isolated ? "mixed" : hasShared ? "shared-dir" : "plain-dir";
	const notes = {
		isolated: "并行协作者均基于派发时已提交版本拉出独立分支，看不到编辑器未提交改动，也不受你后续本地保存影响。",
		mixed: hasShared ? "仅处于独立分支的协作者基于派发时已提交版本隔离运行；其余成员共用同一目录，本地保存会互相可见，请避免同时修改同一文件。"
			: "仅处于独立分支的协作者基于派发时已提交版本隔离运行；其余成员直接工作在当前目录，本地保存会互相可见。",
		"shared-dir": "当前协作者共用同一工作目录，未拉出独立 Git 分支；你或协作者的本地保存会直接作用在同一目录，请避免同时修改同一文件。",
		"plain-dir": hasBranch ? "当前协作者直接在当前目录执行（未单独隔离分支）；本地保存与目录内改动会互相可见。"
			: "当前协作者工作在普通目录（非独立 Git 分支）；本地保存与目录内改动会互相可见。",
	};
	return { labels, note: kind && { kind, text: notes[kind] } };
}

/** Parallel-work drawer showing each collaborator's task/issue, model, live status, and one-click stop. */
export function CollaborationDrawer({ open, modal = true, title = "后台进展", selectedIssueId, scopeIssueIds, actors, issueTitles, onClose, onSelectActor, onSelectIssue, onOpenConversations, onStopActor }: {
	open: boolean; modal?: boolean; title?: string; selectedIssueId?: string | null; scopeIssueIds?: readonly string[]; actors: readonly WireActor[]; issueTitles?: ReadonlyMap<string, string>;
	onClose: () => void; onSelectActor?: (actorId: string) => void; onSelectIssue?: (issueId: string) => void; onOpenConversations?: () => void;
	onStopActor?: (actor: WireActor) => Promise<void> | void;
}) {
	const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set());
	const [stoppedIds, setStoppedIds] = useState<ReadonlySet<string>>(() => new Set());
	const now = useMinuteNow();
	const closeBtnRef = useRef<HTMLButtonElement>(null), drawerRef = useRef<HTMLElement>(null), stoppingRef = useRef<Set<string>>(new Set());
	useRestoreFocus(open, drawerRef);
	const backdropProps = useBackdropDismiss<HTMLDivElement>(onClose, open && modal);

	useEffect(() => {
		if (!open) { stoppingRef.current.clear(); setStoppingIds(new Set()); setStoppedIds(new Set()); }
	}, [open]);
	useEffect(() => {
		const active = document.activeElement;
		if (open && (modal || active instanceof HTMLElement && active.matches("[data-collaboration-trigger]"))) closeBtnRef.current?.focus();
	}, [open, modal]);

	useEffect(() => {
		if (!open) return;
		return listenWindow("keydown", (ev: KeyboardEvent) => {
			if (isImeComposing(ev) || hasOpenNativeDialog("[data-collaboration-drawer]")) return;
			if (modal && ev.key === "Tab") { trapTabFocus(drawerRef.current, ev); return; }
			if (ev.key === "Escape" && !ev.defaultPrevented) { ev.preventDefault(); onClose(); }
		});
	}, [open, modal, onClose]);

	if (!open) return null;
	const rank = (s: string) => (s === "waiting" ? 0 : s === "running" ? 1 : 2);
	const heading = selectedIssueId ? "本单后台进展" : title;
	const scopeSet = selectedIssueId ? new Set(scopeIssueIds?.length ? [selectedIssueId, ...scopeIssueIds] : [selectedIssueId]) : null;
	const rawScoped = scopeSet
		? actors.filter((a) => a.kind === "worker" && actorMatchesIssue(a, scopeSet))
		: selectStageCollaborators(actors, null);
	const seenIds = new Set<string>();
	const scopedActors = rawScoped.filter((a) => { if (seenIds.has(a.id)) return false; seenIds.add(a.id); return true; });
	const childOnlyCount = selectedIssueId ? scopedActors.filter((a) => !actorMatchesIssue(a, selectedIssueId)).length : 0;
	const sorted = scopedActors.sort((a, b) => rank(a.status) - rank(b.status) || b.updatedAt - a.updatedAt);
	const recentCompleted = selectedIssueId ? [] : selectRecentCompletedCollaborators(actors, null, now);
	const active = sorted.filter((a) => isActiveActor(a) && !stoppedIds.has(a.id));
	const badge = summarizeCollaborationPresence(active).badge, basis = summarizeCollaborationBasis(active);
	const openActor = (id: string) => { if (onSelectActor) { onSelectActor(id); onClose(); } };
	const issuePill = (id: string, small = false) => {
		const child = Boolean(selectedIssueId && id !== selectedIssueId);
		const childTitle = child ? issueTitles?.get(id) : undefined;
		const pillTitle = child ? (childTitle ? `子工单 ${id} · ${childTitle}` : `子工单 ${id}`) : undefined;
		const pillClass = `rounded-[5px] border border-rule bg-well px-1.5 py-0.5 font-mono ${small ? "text-[10.5px]" : "text-[11px]"}`;
		const pill = onSelectIssue
			? (
				<button
					type="button"
					data-collaborator-issue={id}
					data-collaborator-child-issue={child ? "true" : undefined}
					title={pillTitle}
					onClick={() => { onSelectIssue(id); onClose(); }}
					className={`${pillClass} text-ink-2 transition-colors hover:border-edge hover:text-ink`}
				>{id}</button>
			)
			: (
				<span
					data-collaborator-issue={id}
					data-collaborator-child-issue={child ? "true" : undefined}
					title={pillTitle}
					className={`${pillClass} text-muted`}
				>{id}</span>
			);
		return child
			? (
				<span key={id} className="inline-flex items-center gap-1">
					<span data-collaborator-child-badge="" className="rounded-[5px] bg-well px-1 py-0.5 text-[10px] text-muted">子单</span>
					{pill}
				</span>
			)
			: <span key={id}>{pill}</span>;
	};
	const handleStop = async (actor: WireActor) => {
		if (!onStopActor || stoppingRef.current.has(actor.id)) return;
		stoppingRef.current.add(actor.id);
		setStoppingIds((prev) => toggleSetItem(prev, actor.id));
		try { await onStopActor(actor); setStoppedIds((prev) => (prev.has(actor.id) ? prev : toggleSetItem(prev, actor.id))); }
		catch { /* surfaced by caller */ }
		finally { stoppingRef.current.delete(actor.id); setStoppingIds((prev) => (prev.has(actor.id) ? toggleSetItem(prev, actor.id) : prev)); }
	};

	return (
		<div data-collaboration-drawer-backdrop={modal ? "" : undefined} className={modal ? "fixed inset-0 z-40 flex justify-end bg-scrim" : "fixed inset-y-0 right-0 z-40"} {...backdropProps}>
			<aside ref={drawerRef} tabIndex={-1} role="dialog" aria-modal={modal} aria-label={heading} data-collaboration-drawer="" style={{ width: COLLABORATION_DRAWER_WIDTH }} className="flex h-full max-w-full flex-col border-l border-rule bg-sheet text-ink shadow-float outline-none">
				<header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-rule px-5">
					<div className="flex min-w-0 items-center gap-2">
						<div className="min-w-0"><h2 className="truncate text-[14px] font-semibold text-ink">{heading}</h2>{selectedIssueId && <p data-collaboration-total="" className="text-[11px] text-muted">本单共派发 {scopedActors.length} 个任务{childOnlyCount > 0 ? `（含子单 ${childOnlyCount} 个）` : ""}</p>}</div>
						{badge && <span className="shrink-0 rounded-pill border border-card-edge bg-well px-2 py-0.5 text-[11.5px] font-medium text-ink-2 num-tabular">{badge}</span>}
					</div>
					<button ref={closeBtnRef} type="button" aria-label="关闭后台助手" onClick={onClose} className="inline-flex size-9 items-center justify-center rounded-[9px] text-muted transition-colors hover:bg-hover hover:text-ink max-md:size-11"><X className="size-4" aria-hidden="true" /></button>
				</header>
				<div className="scroll-stable min-h-0 flex-1 overflow-y-auto px-5">
					{basis.note && <p data-collaboration-basis-note="" data-collaboration-basis-kind={basis.note.kind} className="mt-3 rounded-[8px] border border-rule bg-well/60 px-3 py-2 text-[11.5px] leading-relaxed text-muted">
						{basis.note.text}
					</p>}
					{sorted.length === 0 ? <p className={recentCompleted.length > 0 ? "pt-4 pb-2 text-caption text-muted" : "py-10 text-center text-meta text-muted"}>{recentCompleted.length > 0 ? "当前没有运行中的后台助手" : "当前没有活跃的后台助手。"}</p> :
						<ul className="divide-y divide-rule">
							{sorted.map((actor) => {
								const matchedScopeIds = scopeSet ? resolveActorScopedIssueIds(actor, scopeSet) : [];
								const rawIssueId = matchedScopeIds[0] ?? (selectedIssueId ?? actor.issueId ?? actor.issue_id ?? null);
								const extraScopeIssueIds = matchedScopeIds.slice(1);
								const rawIssueTitle = rawIssueId ? (issueTitles?.get(rawIssueId) ?? "") : "";
								const effStatus = stoppedIds.has(actor.id) ? "stopped" : collaborationStatus(actor);
								const ctx = describeActorContext({ ...actor, status: effStatus, issueId: rawIssueId }, rawIssueId && rawIssueTitle ? { id: rawIssueId, title: rawIssueTitle } : null);
								const { issueId, issueTitle, modelLabel, title: primary, statusLabel, summary, branchLabel } = ctx;
								const basisRef = formatWorkBasisRef(extractWorkBasis(actor));
								const branchText = basisRef && branchLabel && !basisRef.includes(branchLabel) ? `${branchLabel} · 基于 ${basisRef}` : basisRef || branchLabel;
								const workspacePill = [basis.labels.get(actor.id), branchText].filter(Boolean).join(" · ");
								const dot = STATUS_DOT[effStatus] ?? "bg-faint/50";
								const canStop = Boolean(onStopActor) && (effStatus === "running" || effStatus === "waiting"), hasBgShell = Boolean(actor.meta?.backgroundTaskCount || actor.meta?.bgRunning);
								const delegatedLabel = formatLocalTime(actor.delegatedAt, now);
								const activeRuntime = effStatus === "running" || effStatus === "waiting";
								const start = activeRuntime ? actor.activeTurnStartedAt ?? actor.delegatedAt : actor.delegatedAt;
								const end = activeRuntime ? now : actor.updatedAt;
								const elapsed = start && start > 0 && (activeRuntime || end >= start) ? formatWorkerElapsed(end - start) : null;
								return (
									<li key={actor.id} data-collaborator-row={actor.id} className="py-3.5">
										<div className="flex items-start justify-between gap-2">
											<button type="button" onClick={() => openActor(actor.id)} className="flex min-w-0 flex-1 flex-col gap-1 text-left">
												<div className="flex min-w-0 items-center gap-1.5"><span className={`size-1.5 shrink-0 rounded-pill ${dot}`} aria-hidden="true" /><span className="min-w-0 truncate text-[13.5px] font-medium text-ink">{primary}</span></div>
												{issueTitle && issueTitle !== primary && <p className="line-clamp-1 text-[12.5px] text-ink-2">{issueTitle}</p>}
												{summary && summary !== primary && <p className="line-clamp-2 text-[12px] leading-[18px] text-muted">{summary}</p>}
											</button>
											<div className="flex shrink-0 items-center gap-1.5">
												<span className="text-[11.5px] text-muted">{statusLabel}</span>
												{canStop && <button type="button" data-stop-actor={actor.id} disabled={stoppingIds.has(actor.id)} aria-label={`停止 ${primary}`} onClick={() => void handleStop(actor)}
													className="inline-flex h-6 items-center gap-1 rounded-[6px] border border-danger-edge/70 bg-danger-surface/60 px-2 text-[11.5px] font-medium text-danger-ink transition-colors hover:bg-danger-surface disabled:opacity-50">
													<Square className="size-2.5 fill-current" aria-hidden="true" /><span>{stoppingIds.has(actor.id) ? "停止中…" : "停止"}</span>
												</button>}
														<a
															href={resolveApiUrl(`/traces?actor=${encodeURIComponent(actor.id)}`)} target="_blank" rel="noreferrer"
															data-collaborator-trace={actor.id} aria-label="查看完整轨迹" title="查看完整轨迹"
															className="inline-flex size-7 items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-hover hover:text-ink"
														><Activity className="size-3.5" aria-hidden="true" /></a>
											</div>
										</div>
										<div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11.5px] leading-4 text-faint num-tabular">
											{issueId && issuePill(issueId)}
											{extraScopeIssueIds.map((extraId) => issuePill(extraId))}
											{modelLabel && <span data-collaborator-model={modelLabel} className="rounded-[5px] bg-well px-1.5 py-0.5 text-[11px] text-muted">{modelLabel}</span>}
											{workspacePill && <span data-collaborator-branch={workspacePill} className="max-w-[220px] truncate rounded-[5px] bg-well px-1.5 py-0.5 font-mono text-[11px] text-muted" title={workspacePill}>{workspacePill}</span>}
											{delegatedLabel && <span data-collaborator-delegated-at={actor.delegatedAt!} title={`当前工单委派时间：${formatShortMonthDayTime(actor.delegatedAt!, now)}`}>委派于 {delegatedLabel}</span>}
											{actor.updatedAt > 0 && <span>更新于 {formatRelativeTime(actor.updatedAt, now)}</span>}
											{elapsed && <span data-collaborator-runtime="">{activeRuntime ? `${effStatus === "waiting" ? "待确认" : "运行中"} · 已耗时 ${elapsed}` : `耗时 ${elapsed}`}</span>}
											{hasBgShell && <span className="text-muted">· 后台仍在运行</span>}
										</div>
									</li>
								);
							})}
						</ul>}
					{recentCompleted.length > 0 &&
						<section data-recent-collaborators="" aria-label="近期已完结后台助手" className={sorted.length > 0 ? "border-t border-rule pt-3 pb-2" : "pb-2"}>
							<div className="mb-1.5 flex items-center justify-between text-[11.5px] font-medium text-muted"><span>近期已完结</span><span className="num-tabular text-faint">{recentCompleted.length}</span></div>
							<ul className="divide-y divide-rule">
								{recentCompleted.map((actor) => {
									const rawId = actor.issueId ?? actor.issue_id ?? null, rawTitle = rawId ? (issueTitles?.get(rawId) ?? "") : "";
									const ctx = describeActorContext(actor, rawId && rawTitle ? { id: rawId, title: rawTitle } : null);
									return <li key={actor.id} data-recent-collaborator-row={actor.id} className="py-2.5">
										<div className="flex items-start justify-between gap-2">
											<button type="button" onClick={() => openActor(actor.id)} className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
												<div className="flex min-w-0 items-center gap-1.5"><span className="size-1.5 shrink-0 rounded-pill bg-faint/50" aria-hidden="true" /><span className="min-w-0 truncate text-[13px] font-medium text-ink-2">{ctx.title}</span></div>
												{ctx.issueTitle && ctx.issueTitle !== ctx.title && <p className="line-clamp-1 text-[12px] text-muted">{ctx.issueTitle}</p>}
											</button>
																	<div className="flex shrink-0 items-center gap-1.5">
																		<span className="text-[11.5px] text-faint">{ctx.statusLabel}</span>
																		<a
																			href={resolveApiUrl(`/traces?actor=${encodeURIComponent(actor.id)}`)} target="_blank" rel="noreferrer"
																			data-collaborator-trace={actor.id} aria-label="查看完整轨迹" title="查看完整轨迹"
																			className="inline-flex size-7 items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-hover hover:text-ink"
																		><Activity className="size-3.5" aria-hidden="true" /></a>
																	</div>
										</div>
										<div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] leading-4 text-faint num-tabular">
											{ctx.issueId && issuePill(ctx.issueId, true)}
											{ctx.modelLabel && <span className="rounded-[5px] bg-well px-1.5 py-0.5 text-[10.5px] text-muted">{ctx.modelLabel}</span>}
											{actor.updatedAt > 0 && <span>{formatRelativeTime(actor.updatedAt, now)}</span>}
										</div>
									</li>;
								})}
							</ul>
						</section>}
				</div>
				{onOpenConversations &&
					<footer className="shrink-0 border-t border-rule px-5 py-2.5">
						<button
							type="button" data-open-conversations="" onClick={() => { onOpenConversations(); onClose(); }}
							className="inline-flex h-8 w-full items-center justify-center rounded-[8px] border border-rule bg-well/60 text-[12.5px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink"
						>查看后台执行记录</button>
					</footer>}
			</aside>
		</div>
	);
}
