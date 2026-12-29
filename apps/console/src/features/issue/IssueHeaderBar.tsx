import { ParkIssueButton } from "./IssueFields.tsx";
import { createPortal } from "react-dom";
import { WorkspaceHeader } from "@/ui/WorkspaceHeader.ts";
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import {
	ArrowLeft, Ban, Bookmark, Check, ChevronLeft, Copy, CornerUpLeft, Mail, MailOpen, MoreHorizontal, Trash2, X,
} from "lucide-react";
import { StatusRing } from "@/ui/primitives/IssueStatusIcon.tsx";
import type { WireIssueSummary } from "@/core/protocol/types.ts";
import { CLOSE_UNDO_WINDOW_MS, countIssuePendingReplies, formatBlockerLabel, hasIssueRedDot, isClosedIssue, isClosedIssueState, isIssueFlagged, normalizeInboxSeq, statusActionQueueKey, type IssueClass } from "@/core/state/issue-classify.ts";
import { undoScheduler } from "@/core/state/receipt-undo.ts";
import { ConfirmPopover, useMenuFocus } from "@/ui/primitives/Tooltip.tsx";
import { errorMessage } from "@/core/state/utils.ts";
import { unreadArtifactVersions, markIssueRead, markIssueUnread, submitIssueAction, toggleIssueFlag, type IssueActionPayload, type IssueActionSubmitter } from "@/data/issue-approval.ts";
import { deleteHistory } from "@/data/api.ts";
import { removeRailIssue, useOwnerRailItem } from "@/data/owner-rail.ts";
import { syncStore, useSyncSlice, type SyncStore } from "@/data/sync-store.ts";
import { Button, MobileIssueTabs, showToast, useCopyFeedback, useUndoActionQueue } from "@/ui/index.ts";

export interface IssueHeaderBarProps {
	onDeleted?: () => void; issueId: string; isModal: boolean; backLabel: string;
	onClose?: () => void; onBack?: () => void; stateMeta: IssueClass;
	effectiveIssue?: WireIssueSummary; onSelectIssue?: (issueId: string) => void;
	collaborationSlot?: ReactNode; headerTrailing?: ReactNode;
	mobileMode?: boolean; mobileSegment?: "detail" | "chat"; onMobileSegmentChange?: (segment: "detail" | "chat") => void; onMobileBack?: () => void;
	onSubmitAction?: IssueActionSubmitter; onActionCommitted?: (payload: IssueActionPayload) => void;
	undoWindowMs?: number; store?: SyncStore; fetchImpl?: typeof fetch;
}

let closeSeq = 0;
const MENU_ITEM_CLS = "flex h-8 w-full items-center gap-2 rounded-sm px-2.5 text-left hover:bg-hover";

export function IssueHeaderBar({
	onDeleted, issueId, isModal, backLabel, onClose, onBack, stateMeta, effectiveIssue, onSelectIssue,
	collaborationSlot, headerTrailing,
	mobileMode = false, mobileSegment = "detail", onMobileSegmentChange, onMobileBack,
	onSubmitAction, onActionCommitted, undoWindowMs = CLOSE_UNDO_WINDOW_MS, store = syncStore, fetchImpl,
}: IssueHeaderBarProps) {
	const workspace = useContext(WorkspaceHeader);
	const [confirmId, setConfirmId] = useState<string>();
	const [menuOpen, setMenuOpen] = useState(false), [busy, setBusy] = useState(false);
	const { copyState, copy, reset: resetCopy } = useCopyFeedback(), copiedId = copyState === "copied";
	const deleteTarget = useRef<{ id: string; dbEpoch?: string } | null>(null);
	const trigger = useRef<HTMLButtonElement>(null), menuRef = useMenuFocus(menuOpen, trigger, () => setMenuOpen(false)), queueKey = statusActionQueueKey(issueId);
	const { pending, enqueue } = useUndoActionQueue(queueKey);

	useEffect(() => { setMenuOpen(false); setConfirmId(undefined); resetCopy(); }, [issueId, workspace, resetCopy]);
	const railItem = useOwnerRailItem(issueId, store), pendingReplyCount = countIssuePendingReplies(effectiveIssue, railItem);
	const isClosed = isClosedIssue(effectiveIssue) || Boolean(railItem && isClosedIssueState(railItem.status));
	const storeFlagged = useSyncSlice((s) => s.getIssueById(issueId)?.flagged, Object.is, store, store.subscribeIssues);
	const flagged = storeFlagged ?? railItem?.starred ?? isIssueFlagged(effectiveIssue);
	const hasUnread = railItem ? railItem.isUnread : hasIssueRedDot(effectiveIssue);
	const blockerPillLabel = stateMeta.blockers.length > 0 ? formatBlockerLabel(stateMeta.blockers) : "";

	const handleToggleFlag = async () => {
		setMenuOpen(false);
		try {
			await toggleIssueFlag(issueId, !flagged, { store, fetchImpl, issue: effectiveIssue });
			showToast({ message: flagged ? "已取消标记" : "已标记工单", tone: "ok" });
		} catch (err) { showToast({ message: errorMessage(err, "更新标记状态失败"), tone: "danger" }); }
	};
	const handleToggleUnread = async () => {
		setMenuOpen(false);
		try {
			if (hasUnread) {
				const targetSeq = normalizeInboxSeq(Math.max(railItem?.latestVisibleSeq ?? 0, effectiveIssue?.latestUnreadSeq ?? 0));
				await markIssueRead(issueId, { clearManualUnread: true, tabSeen: unreadArtifactVersions(effectiveIssue), ...(targetSeq > 0 ? { lastReadSeq: targetSeq } : {}) }, { store, fetchImpl });
				showToast({ message: "已标为已读", tone: "ok" });
			} else {
				await markIssueUnread(issueId, { store, fetchImpl });
				showToast({ message: "已标为未读", tone: "ok" });
			}
		} catch (err) { showToast({ message: errorMessage(err, "更新未读状态失败"), tone: "danger" }); }
	};
	const handleCopyId = async () => {
		const ok = await copy(issueId);
		showToast({ message: ok ? `已复制编号 ${issueId}` : "复制失败", tone: ok ? "ok" : "danger" });
		setMenuOpen(false);
	};
	const runAction = async (payload: IssueActionPayload, okMessage: string, unload = false) => {
		if (!unload) setBusy(true);
		try {
			if (onSubmitAction) await onSubmitAction(payload);
			else await submitIssueAction(payload, undefined, {
				store, fetchImpl, keepalive: unload || payload.kind !== "return",
			});
			if (!unload) {
				onActionCommitted?.(payload);
				if (payload.kind !== "cancel" || undoWindowMs <= 0) showToast({ message: okMessage, tone: "ok" });
			}
		}
		catch (err) { if (!unload) showToast({ message: `提交失败：${errorMessage(err, "操作失败")}`, tone: "danger" }); }
		finally { if (!unload) setBusy(false); }
	};
	const { dbEpoch } = store;
	const handleDelete = async () => {
		const target = deleteTarget.current ?? { id: issueId, dbEpoch };
		setMenuOpen(false);
		setBusy(true);
		try {
			await deleteHistory("issue", target.id, target.dbEpoch, fetchImpl);
			if (store.dbEpoch !== target.dbEpoch) return;
			store.patchOwnerRailOptimistic(rail => removeRailIssue(rail, target.id));
			store.removeHistory("issue", target.id);
			onDeleted?.();
			if (trigger.current?.dataset.menuIssue === target.id) ((mobileMode && onMobileBack) || onClose || onBack)?.();
		} catch (err) { showToast({ message: errorMessage(err, "删除失败"), tone: "danger" }); }
		finally { deleteTarget.current = null; setBusy(false); }
	};
	const handleCloseOrReopen = () => {
		setMenuOpen(false);
		if (busy || pending.length > 0) return;
		if (isClosed) return void runAction({ kind: "return", issueId, body: "" }, "已重新打开");
		const payload: IssueActionPayload = { kind: "close", issueId, body: "" };
		enqueue({ id: `${issueId}:close:${++closeSeq}`, draftKey: queueKey, draftText: "", label: "即将标记完成", toastMessage: "即将标记完成", showToast: true, payload, windowMs: undoWindowMs, commit: (item) => runAction(item.payload, "已标记完成", undoScheduler.isUnloading) });
	};

	const desktopBack = isModal ? onBack : onClose, singleRow = !mobileMode && !isModal;
	const mobileBackAriaLabel = backLabel && backLabel !== "总览" && backLabel !== "收件箱" ? `返回${backLabel}` : "返回待处理";
	const back = desktopBack ? <Button variant="ghost" size="icon" data-modal-back={isModal ? "" : undefined} aria-label={`返回${backLabel}`} title={`返回${backLabel}`} onClick={desktopBack} className="size-9 text-muted"><ArrowLeft className="size-4" aria-hidden="true" /></Button> : null;
	const blocker = !mobileMode && stateMeta.blockers.length > 0 &&
		<button type="button" data-issue-blocker-pill="" style={singleRow ? { display: "block", minWidth: 0, flexShrink: 1, lineHeight: "22px" } : undefined}
			onClick={() => onSelectIssue?.(stateMeta.blockers[0]!)} title={`等待前置工单 ${stateMeta.blockers.join("、")}`}
			className="inline-flex h-6 max-w-[120px] shrink-0 items-center truncate rounded-sm hover:bg-hover px-2 text-[11.5px] text-muted transition-colors hover:text-ink">{blockerPillLabel}</button>;
	const menu = (
		<div className="issue-menu-anchor relative">
			<button ref={trigger} data-menu-issue={issueId} type="button" data-issue-more-trigger="" aria-label="更多操作" aria-expanded={menuOpen} aria-haspopup="menu" onClick={() => setMenuOpen((v) => !v)}
				className="inline-flex size-9 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink max-md:size-11">
				<MoreHorizontal className="size-[18px]" aria-hidden="true" />
			</button>
			{confirmId === issueId && !busy && !pending.length && <ConfirmPopover anchorRef={trigger}
				message={`彻底删除工单 ${issueId} 及其关联对话记录？删除后不可恢复。`} onClose={() => setConfirmId(undefined)} onConfirm={handleDelete} />}
			{menuOpen &&
				<div ref={menuRef} role="menu" aria-label="工单操作" data-issue-more-menu="" className="absolute top-full right-0 z-40 mt-1.5 w-44 rounded-md border border-rule bg-sheet p-1 text-[13px] text-ink shadow-menu">
					<button type="button" role="menuitem" data-menu-flag="" onClick={() => void handleToggleFlag()} className={MENU_ITEM_CLS}><Bookmark className={`size-3.5 ${flagged ? "fill-current text-warn-ink" : "text-muted"}`} aria-hidden="true" /><span>{flagged ? "取消标记" : "标记"}</span></button>
					<button
						type="button" role="menuitem" data-action-mark-unread={hasUnread ? undefined : ""} data-action-clear-unread={hasUnread ? "" : undefined} onClick={() => void handleToggleUnread()}
						className={MENU_ITEM_CLS}>{hasUnread ? <MailOpen className="size-3.5 text-muted" aria-hidden="true" /> : <Mail className="size-3.5 text-muted" aria-hidden="true" />}
						<span>{hasUnread ? "标为已读" : "标为未读"}</span>
					</button>
					<button type="button" role="menuitem" data-menu-copy-id="" onClick={() => void handleCopyId()} className={MENU_ITEM_CLS}>{copiedId ? <Check className="size-3.5 text-ok" aria-hidden="true" /> : <Copy className="size-3.5 text-muted" aria-hidden="true" />}<span>复制工单编号</span></button>
					<div className="my-1 border-t border-rule" role="separator" />
					{!isClosed && effectiveIssue && (
						<ParkIssueButton issue={effectiveIssue} store={store} fetchImpl={fetchImpl}
							className={MENU_ITEM_CLS} onDismiss={() => setMenuOpen(false)}
							disabled={busy || pending.length > 0} />
					)}
					<button
						type="button" role="menuitem" disabled={busy || pending.length > 0} data-action-close={isClosed ? undefined : ""} data-action-reopen={isClosed ? "" : undefined}
						onClick={handleCloseOrReopen} className={`${MENU_ITEM_CLS} text-ink-2 disabled:opacity-50`}>
						{isClosed ? <CornerUpLeft className="size-3.5 text-muted" aria-hidden="true" /> : <StatusRing glyph="done" className="size-3.5 shrink-0 text-ok" />}
						<span>{isClosed ? "重新打开" : "标记完成"}</span>
					</button>
					{!isClosed && (
						<button type="button" role="menuitem" data-action-cancel=""
							disabled={busy || pending.length > 0} className={MENU_ITEM_CLS}
							onClick={() => {
								setMenuOpen(false);
								const payload: IssueActionPayload = { kind: "cancel", issueId, body: "" };
								enqueue({
									id: issueId + ":cancel:" + ++closeSeq, draftKey: queueKey, draftText: "",
									label: "已取消工单", showToast: true, payload, windowMs: undoWindowMs,
									commit: item => runAction(item.payload, "已取消工单", undoScheduler.isUnloading),
								});
							}}>
							<Ban className="size-3.5 text-muted" aria-hidden="true" />取消工单
						</button>
					)}
					<button type="button" role="menuitem" disabled={busy || pending.length > 0} onClick={() => { deleteTarget.current = { id: issueId, dbEpoch }; setMenuOpen(false); setConfirmId(issueId); }} className={`${MENU_ITEM_CLS} text-danger-ink disabled:opacity-50`}><Trash2 className="size-3.5" aria-hidden="true" />删除工单</button>
				</div>}
		</div>
	);
	if (!isModal && workspace !== undefined) return workspace && createPortal(<>{back}{blocker}{menu}</>, workspace);
	return (
		<div className="issue-header-container w-full min-w-0 shrink-0 bg-sheet">
			<div
				data-touch-compact="" data-issue-sticky-header=""
				style={singleRow ? { height: 56, minHeight: 56, flexWrap: "nowrap", paddingBlock: 0 } : undefined}
				className={`issue-header w-full min-w-0 items-center border-b border-rule ${mobileMode && onMobileSegmentChange ? "mobile-header h-14 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] gap-1 px-2" : mobileMode ? "mobile-header h-14 flex justify-between gap-2 px-2" : "flex min-h-14 flex-wrap justify-between gap-x-2 gap-y-1 px-4 py-2"}`}
			>
				<div data-issue-header-meta="" style={singleRow ? { minWidth: 0, flex: "0 1 auto", flexWrap: "nowrap", overflow: "hidden" } : undefined}
					className={`flex min-w-0 items-center ${mobileMode ? "gap-1 justify-self-start" : "gap-2"}`}>
					{mobileMode ?
							<button
								type="button"
								data-mobile-back=""
								aria-label={mobileBackAriaLabel}
								onClick={onMobileBack ?? onClose}
								className="inline-flex size-11 shrink-0 items-center justify-center rounded-md text-ink-2 hover:bg-hover hover:text-ink"
							>
								<ChevronLeft className="size-5" aria-hidden="true" />
							</button> :
						back}
					{!mobileMode && <span data-issue-breadcrumb="" className="truncate text-[13px] font-medium text-muted">工单</span>}
					<button type="button" data-issue-header-id={issueId} aria-label={`复制工单编号 ${issueId}`} title="复制工单编号" onClick={() => void handleCopyId()}
						className="inline-flex h-6 shrink-0 items-center gap-1 rounded-sm px-1.5 font-mono text-[11.5px] text-muted num-tabular transition-colors hover:bg-hover hover:text-ink">
						<span>{issueId}</span>{copiedId && <Check className="size-3 text-ok" aria-hidden="true" />}
					</button>
					{blocker}
				</div>
				{mobileMode && onMobileSegmentChange && <MobileIssueTabs active={mobileSegment} pendingReplyCount={pendingReplyCount} hasUnread={hasUnread} onChange={onMobileSegmentChange} />}
				<div data-issue-header-actions="" style={singleRow ? { flexShrink: 0, flexWrap: "nowrap" } : undefined}
					className={`flex items-center gap-1 ${mobileMode ? "shrink-0 justify-self-end" : "ml-auto max-w-full flex-wrap justify-end"}`}>
					{collaborationSlot}
					{menu}
					{onClose && isModal && <Button variant="ghost" size="icon" data-modal-close="" aria-label="关闭弹窗" title="关闭 (Esc)" onClick={onClose} className="size-9 text-muted max-md:size-11"><X className="size-4" aria-hidden="true" /></Button>}
					{headerTrailing}
				</div>
			</div>
		</div>
	);
}
