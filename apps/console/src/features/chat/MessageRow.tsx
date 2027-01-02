import { turnStepsLoader } from "@/data/turn-steps.ts";
import { ConfirmPopover } from "@/ui/primitives/Tooltip.tsx";
import { ROOT_ACTOR_LABEL, displayActorName, runtimeReasonCopy } from "@/core/state/actor-label.ts";
import type { WireMessage } from "@/core/protocol/types.ts";
import { extractCopyText, hasQuotableText, makeQuoteExcerpt, type DraftQuote } from "@/core/state/draft-quote.ts";
import { resolveMessageSeq } from "@/core/state/issue-classify.ts";
import { formatLocalTime } from "@/core/state/relative-time.ts";
import { cx, errorMessage, pickString, resolveApiUrl } from "@/core/state/utils.ts";
import type { TurnTrace } from "@/core/state/turn-trace.ts";
import { deleteHistory } from "@/data/api.ts";
import { showToast } from "@/ui/feedback/Toast.tsx";
import { isIssueClosedKind } from "@/data/sync-store-normalizers.ts";
import { classifyMessageSource, type SyncStore } from "@/data/sync-store.ts";
import { useCopyFeedback, useElementSelection, useSelectionQuotePosition } from "@/ui/feedback/draft-undo-hooks.ts";
import { ReceiptBadge } from "@/ui/feedback/ReceiptBadge.tsx";
import { MessageBody } from "./MessageBody.tsx";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { lazyWithReload } from "@/ui/lazy-with-reload.ts";
import { Badge } from "@/ui/primitives/Badge.tsx";
import {
	Activity, AlertTriangle, Bell, Check, ChevronDown, Copy, CornerUpLeft, Loader2, Pencil, Settings, Trash2, Undo2, Webhook,
} from "lucide-react";
import { memo, Suspense, useCallback, useRef, useState } from "react";
import { createPortal } from "react-dom";

export { MessageBody };

const TurnTraceBlock = lazyWithReload(() => import("@/ui/feedback/TurnTraceBlock.tsx").then(({ TurnTraceBlock }) => ({ default: TurnTraceBlock })));

export const MessageDivider = memo(function MessageDivider({ label, unread = false }: { label: string; unread?: boolean }) {
	const line = <span className="h-px flex-1 bg-rule" />;
	return (
		<div data-unread-divider={unread ? "" : undefined} role="separator" aria-label={label} className={`flex items-center gap-3 px-5 ${unread ? "pt-3" : "pt-4"} pb-1`}>
			{line}<span className={unread ? "text-[11px] font-medium text-muted" : "text-[11px] font-medium text-faint"}>{label}</span>{line}
		</div>
	);
});

const RUNTIME_FAILURE_NOTICE_RE = /(?:(?:claude|agy|codex|opencode|devin|kimi|pi|delegate)[_-]cli[_-]?exit[_-]?code|(?:claude|agy|codex|delegate)_exit_code:|turn retry exhausted|runtime\b[^\n]*\b(?:halted|failed|auth)|auth_required|pinned_node_offline|remote_cas_workdir_error|codex_cli_rate_limited_429|exit_code:\s*[1-9])/i;

const humanizeRuntimeText = (text: string) => text
	.replace(/\b[\w-]*(?:workdir_error|node_offline|rate_limited(?:_429)?|auth_required|auth_expired|login_required|invalid_grant|token_expired)\b/gi, code => runtimeReasonCopy(code)?.reason ?? code)
	.replace(/([a-z0-9_-]+):default\b/gi, "$1");
const noticeReason = (message: WireMessage) => runtimeReasonCopy(pickString(message.meta?.reason, message.meta?.detail))
	?? runtimeReasonCopy(message.text) ?? runtimeReasonCopy(pickString(message.meta?.event));

function isRuntimeFailureNotice(message: WireMessage, noticeTone: "neutral" | "warn" | "danger"): boolean {
	const ev = typeof message.meta?.event === "string" ? message.meta.event.trim().toLowerCase() : "";
	const kind = typeof message.kind === "string" ? message.kind.trim().toLowerCase() : "";
	if (kind === "alert" && noticeReason(message)) return true;
	if (noticeTone !== "danger" && noticeTone !== "warn") return false;
	return ev === "turn.retry_exhausted" || ev.startsWith("runner.runtime.") || ev.startsWith("runner.engine.") || kind === "engine_halt_alert" || RUNTIME_FAILURE_NOTICE_RE.test(message.text ?? "");
}

const SwitchRuntimeBtn = ({ onClick, compact = false, label = "更换工具" }: { onClick: () => void; compact?: boolean; label?: string }) => (
	<button type="button" data-alert-open-settings="" onClick={onClick}
		className={cx("inline-flex items-center rounded-sm border border-card-edge bg-sheet font-medium shadow-xs transition-colors hover:border-edge hover:bg-hover", compact ? "h-6 gap-1 px-2 text-[11.5px] text-ink-2 hover:text-ink" : "h-7 gap-1.5 px-2.5 text-[12px] text-ink")}>
		<Settings className={cx("shrink-0 text-muted", compact ? "size-3" : "size-3.5")} aria-hidden="true" /><span>{label}</span>
	</button>
);

export const NoticeGroup = memo(function NoticeGroup({ groupKey, messages, today, open, onToggle, store, onRefClick, activeArtifactTarget = null, onOpenSettings, unreadSeq }: {
	groupKey: string; messages: readonly WireMessage[]; today: number; open: boolean; onToggle: (key: string) => void; store: SyncStore;
	onRefClick?: (refTarget: string) => void; activeArtifactTarget?: string | null; onOpenSettings?: () => void; unreadSeq?: number;
}) {
	const labels = [...new Set(messages.map((m) => classifyMessageSource(m).label ?? "系统通知"))];
	const hasAlert = messages.some((m) => { const t = classifyMessageSource(m).tone; return t === "danger" || t === "warn"; });
	const failure = messages.findLast((m) => isRuntimeFailureNotice(m, classifyMessageSource(m).tone ?? "neutral"));
	return (
		<div data-notice-group={messages.length} data-notice-group-open={open ? "true" : "false"} data-unread-seq={unreadSeq && unreadSeq > 0 ? String(unreadSeq) : undefined} className="px-5 py-0.5">
			<button type="button" onClick={() => onToggle(groupKey)} aria-expanded={open}
				className="flex w-full items-center gap-2 rounded-sm px-1.5 py-1 text-left text-[11px] text-faint transition-colors hover:bg-hover hover:text-muted">
				{hasAlert ? <AlertTriangle className="size-3 shrink-0 text-warn" aria-hidden="true" /> : <Bell className="size-3 shrink-0" aria-hidden="true" />}
				<span className="shrink-0 font-medium">{messages.length} 条系统通知</span>
				<span className="min-w-0 flex-1 truncate">{labels.slice(0, 3).join(" · ")}</span>
				<span className="shrink-0">{open ? "收起" : "展开"}</span>
				<ChevronDown className={cx("size-3 shrink-0 transition-transform", open && "rotate-180")} aria-hidden="true" />
			</button>
			{!open && failure && onOpenSettings && <div className="mt-1 flex items-center pl-5"><SwitchRuntimeBtn onClick={onOpenSettings} label={noticeReason(failure)?.action} compact /></div>}
			{open && <div className="-mx-5 pb-1">
				{messages.map((m) => <SystemNotice key={m.id} message={m} timeLabel={formatLocalTime(m.createdAt, today) || "--:--"} store={store} onRefClick={onRefClick} activeArtifactTarget={activeArtifactTarget} onOpenSettings={onOpenSettings} />)}
			</div>}
		</div>
	);
});

function SystemNotice({ message, timeLabel, store, onRefClick, activeArtifactTarget = null, onOpenSettings, unreadSeq }: { message: WireMessage; timeLabel: string; store: SyncStore; onRefClick?: (refTarget: string) => void; activeArtifactTarget?: string | null; onOpenSettings?: () => void; unreadSeq?: number }) {
	const info = classifyMessageSource(message), noticeTone = info.tone ?? "neutral", noticeLabel = info.label ?? "系统通知";
	const rawCause = message.kind === "alert" || isRuntimeFailureNotice(message, noticeTone) ? pickString(message.meta?.detail, message.meta?.reason)?.replace(/\s+/g, " ").slice(0, 400) : undefined;
	const mappedCause = isRuntimeFailureNotice(message, noticeTone) ? noticeReason(message) : null;
	const cause = mappedCause?.reason ?? (rawCause ? humanizeRuntimeText(rawCause) : undefined);
	const displayText = humanizeRuntimeText(message.text);
	const accent = noticeTone === "danger" ? "border-danger-edge bg-danger-surface/50" : noticeTone === "warn" ? "border-warn-edge bg-warn-surface/50" : "border-edge/50 bg-well/70";
	const labelColor = noticeTone === "danger" ? "text-danger-ink" : noticeTone === "warn" ? "text-warn-ink" : "text-muted";
	const Icon = noticeTone === "warn" || noticeTone === "danger" ? AlertTriangle : /hook/i.test(noticeLabel) ? Webhook : Bell;
	return <article data-message-id={message.id} data-message-role="system" data-message-align="notice" data-system-notice="" data-notice-tone={noticeTone}
		data-unread-seq={unreadSeq && unreadSeq > 0 ? String(unreadSeq) : undefined} data-message-pending={message.pending ? "true" : undefined} className="px-5 py-1">
		<div className={cx("rounded-md border py-1.5 px-3", accent)}>
			<header className="flex items-center justify-between gap-2 text-[11px] leading-4">
				<div className={cx("flex min-w-0 items-center gap-1.5 font-semibold tracking-wide", labelColor)}>
					<Icon className="size-3 shrink-0" aria-hidden="true" /><span data-notice-label="" className="truncate">{noticeLabel}</span>
				</div>
				<time className="shrink-0 text-faint num-tabular">{timeLabel}</time>
			</header>
			<div className="mt-0.5 text-caption text-ink-2 [&_.prose]:text-caption [&_.prose]:leading-relaxed"><MessageBody source={displayText} issueId={message.issueId} store={store} onRefClick={onRefClick} activeArtifactTarget={activeArtifactTarget} /></div>
			{cause && !displayText.includes(cause) && <p className="mt-1 break-words text-caption text-ink">原因：{cause}</p>}
			{onOpenSettings && isRuntimeFailureNotice(message, noticeTone) &&
				<div className="mt-2 flex flex-wrap items-center gap-2"><SwitchRuntimeBtn onClick={onOpenSettings} label={mappedCause?.action} /></div>}
		</div>
	</article>;
}

const ACTION_ICON_BTN = "inline-flex size-7 items-center justify-center rounded-sm text-muted transition-colors hover:bg-hover hover:text-ink max-md:size-11";

function traceHref(message: Pick<WireMessage, "id" | "issueId">, trace: TurnTrace | null | undefined, actorId?: string): string {
	const params = new URLSearchParams();
	const rawTurnId = trace?.turnId?.trim(), rawId = trace?.id?.trim();
	if (rawTurnId) {
		const turnId = rawTurnId.replace(/^(?:turn:){2,}/, "turn:");
		if (!turnId.startsWith("live:")) params.set("turn", turnId);
	} else if (rawId && !rawId.startsWith("live:")) {
		const messageId = rawId.startsWith("msg-trace:") ? rawId.slice("msg-trace:".length).trim() : "";
		if (messageId) params.set("messageId", messageId);
		else params.set("turn", rawId.replace(/^(?:turn:){2,}/, "turn:"));
	}
	// A single turn may have several assistant rows. Prefer the clicked row
	// (including an inbox-backed delivery) and retain the turn as a fallback.
	if (!params.has("messageId")) params.set("messageId", message.id);
	if (actorId) params.set("actor", actorId);
	if (message.issueId) params.set("issue", message.issueId);
	return resolveApiUrl(`/traces?${params.toString()}`);
}

function SelectionQuoteButton({ onClick }: { onClick: () => void }) {
	const position = useSelectionQuotePosition(true);
	const button = <button type="button" data-quote-selection="" title="引用所选内容" aria-label="引用所选内容"
		onMouseDown={e => e.preventDefault()} onClick={onClick} style={position ?? undefined}
		className={position
			? "fixed z-50 flex h-8 items-center gap-1 rounded-md border border-rule bg-sheet px-2 text-ink shadow-soft"
			: cx(ACTION_ICON_BTN, "bg-accent/10")}>
		<CornerUpLeft className="size-3.5" aria-hidden="true" />
		<span className={cx("text-[12px]", !position && "hidden")}>引用所选内容</span>
	</button>;
	return position ? createPortal(button, document.body) : button;
}

export function MessageActionButtons({
	store, message, authorLabel, onQuote, selectedSnippet, onQuoteSnippet, scopeKey, readOnly, onRecall, onEditResend, trace, actorId,
}: {
	onRecall?: () => Promise<void>;
	onEditResend?: () => void;
	store: SyncStore; message: Pick<WireMessage, "id" | "seq" | "text" | "role" | "issueId" | "kind" | "meta" | "pending">; authorLabel: string; onQuote?: (quote: DraftQuote) => void;
	selectedSnippet?: string | null; onQuoteSnippet?: () => void; scopeKey?: string; readOnly?: boolean; trace?: TurnTrace | null; actorId?: string;
}) {
	const { copyState, copy } = useCopyFeedback();
	const deleteButton = useRef<HTMLButtonElement>(null), [confirmId, setConfirmId] = useState<string>();
	const deleteTarget = useRef<{ id: string; dbEpoch?: string } | null>(null);
	const [deleting, setDeleting] = useState(false);
	const [recalling, setRecalling] = useState(false);
	const canRevise = !readOnly && message.role === "user";
	if (message.pending && !(canRevise && onRecall)) return null;
	const { dbEpoch } = store;
	const canDelete = !readOnly && message.role !== "system" && message.kind !== "compact" && !message.meta?.systemPin && !/^(opt:|feed-\d+$|reply-\d+$|m-\d+-\d+$)/.test(message.id);
	const handleDelete = async () => {
		const target = deleteTarget.current ?? { id: message.id, dbEpoch };
		setDeleting(true);
		try {
			await deleteHistory("message", target.id, target.dbEpoch);
			if (store.dbEpoch === target.dbEpoch) store.removeHistory("message", target.id);
		} catch (err) { showToast({ message: errorMessage(err, "消息操作未完成，请稍后重试"), tone: "danger" }); }
		finally { deleteTarget.current = null; setDeleting(false); }
	};
	const canQuote = Boolean(onQuote && hasQuotableText(message.text));
	const copyLabel = copyState === "copied" ? "已复制" : copyState === "error" ? "复制失败" : "复制";
	return <div data-message-actions="" data-touch-compact=""
		className={cx("ml-auto flex shrink-0 items-center gap-0.5 transition-opacity duration-100", selectedSnippet && onQuoteSnippet ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 max-md:opacity-100")}>
		{canRevise && (onRecall ?
			<button type="button" data-message-recall="" aria-label="撤回重改" title="撤回重改" className={ACTION_ICON_BTN}
				disabled={recalling || deleting} onClick={() => {
					setRecalling(true);
					void onRecall().finally(() => setRecalling(false));
				}}>
				<Undo2 className="size-[15px]" aria-hidden="true" />
			</button> : onEditResend &&
			<button type="button" data-message-edit-resend="" aria-label="改写重发" title="改写重发" className={ACTION_ICON_BTN}
				onClick={onEditResend}>
				<Pencil className="size-[15px]" aria-hidden="true" />
			</button>)}
		{!message.pending && <>
			{selectedSnippet && onQuoteSnippet ?
				<SelectionQuoteButton onClick={onQuoteSnippet} /> : canQuote && onQuote &&
				<button type="button" data-message-quote="" aria-label="引用回复" title="引用回复" className={ACTION_ICON_BTN}
					onClick={() => {
						const sourceSeq = resolveMessageSeq(message) || undefined;
						onQuote({
							scopeKey: scopeKey ?? (message.issueId ? `issue:${message.issueId}` : "main"),
							sourceMessageId: message.id, ...(sourceSeq ? { sourceSeq } : {}), authorLabel,
							excerpt: makeQuoteExcerpt(extractCopyText({ text: message.text })),
						});
					}}>
					<CornerUpLeft className="size-[15px]" aria-hidden="true" />
				</button>}
			<button type="button" data-message-copy="" aria-label={copyState === "idle" ? "复制消息" : copyLabel} title={copyLabel}
				onClick={() => void copy(extractCopyText({ text: message.text }))} className={ACTION_ICON_BTN}>
				{copyState === "copied" ? <Check className="size-[15px] text-ok" aria-hidden="true" /> :
					<Copy className="size-[15px]" aria-hidden="true" />}
			</button>
			{message.role !== "user" && <a href={traceHref(message, trace, actorId)} target="_blank" rel="noreferrer" aria-label="看轨迹" title="看轨迹" data-message-trace="" className={ACTION_ICON_BTN}>
				<Activity className="size-[15px]" aria-hidden="true" />
			</a>}
			{canDelete && <button type="button" ref={deleteButton} aria-label="删除消息" title="删除消息" disabled={deleting || recalling} onClick={() => { deleteTarget.current = { id: message.id, dbEpoch }; setConfirmId(message.id); }} aria-haspopup="dialog"
				className="inline-flex size-7 items-center justify-center rounded-sm text-muted hover:bg-hover hover:text-danger-ink max-md:size-11">
				<Trash2 className="size-[15px]" aria-hidden="true" />
			</button>}
			{canDelete && confirmId === message.id && <ConfirmPopover anchorRef={deleteButton} message="彻底删除这条消息？删除后不可恢复。"
				onClose={() => setConfirmId(undefined)} onConfirm={handleDelete} />}
		</>}
	</div>;
}

interface LiveRowState {
	showLiveTurn: boolean; streamedTokens: string; trace: TurnTrace | null; actorId?: string;
	actorName: string; statusLine?: string; fallbackTs: number;
}

export const MessageRow = memo(function MessageRow({
	message, today, hasAssistantReply, issueId = message?.issueId, store, turnTrace, rowKey, traceOpen, onToggleTrace, traceOpenGroups, onToggleTraceGroup,
	traceOpenSteps, onToggleTraceStep, liveState, traceOnly, traceActorId, onRefClick, activeArtifactTarget = null,
	onQuoteMessage, onOpenSettings, highlighted = false, unreadSeq, onRecall, onEditResend,
}: {
	onRecall?: (message: WireMessage) => Promise<void>;
	onEditResend?: (message: WireMessage) => void;
	message?: WireMessage; today?: number; hasAssistantReply?: boolean; issueId?: string | null; store: SyncStore; turnTrace?: TurnTrace | null; rowKey?: string;
	traceOpen?: boolean; onToggleTrace?: (rowKey: string) => void; traceOpenGroups?: ReadonlySet<string>; onToggleTraceGroup?: (rowKey: string, id: string) => void;
	traceOpenSteps?: ReadonlySet<string>; onToggleTraceStep?: (rowKey: string, id: string) => void; liveState?: LiveRowState;
	traceOnly?: TurnTrace; traceActorId?: string; onRefClick?: (refTarget: string) => void; activeArtifactTarget?: string | null;
	onQuoteMessage?: (quote: DraftQuote) => void; onOpenSettings?: () => void; highlighted?: boolean; unreadSeq?: number;
}) {
	const info = message ? classifyMessageSource(message) : null, timeLabel = message ? formatLocalTime(message.createdAt, today) || "--:--" : "";
	const bodyRef = useRef<HTMLDivElement>(null);
	const { selectedText: selectedSnippet, syncSelection, clearSelection } = useElementSelection(bodyRef, Boolean(onQuoteMessage && message), message?.id);
	const handleToggleTrace = useCallback(() => { if (onToggleTrace && rowKey !== undefined) onToggleTrace(rowKey); }, [onToggleTrace, rowKey]);
	const handleToggleTraceGroup = useCallback((id: string) => { if (onToggleTraceGroup && rowKey !== undefined) onToggleTraceGroup(rowKey, id); }, [onToggleTraceGroup, rowKey]);
	const handleToggleTraceStep = useCallback((id: string) => { if (onToggleTraceStep && rowKey !== undefined) onToggleTraceStep(rowKey, id); }, [onToggleTraceStep, rowKey]);

	const makeSnippetQuoter = (authorLabel: string) =>
		message && selectedSnippet && onQuoteMessage
			? () => {
				const sourceSeq = resolveMessageSeq(message) || undefined;
				onQuoteMessage({ scopeKey: message.issueId ? `issue:${message.issueId}` : "main", sourceMessageId: message.id, ...(sourceSeq ? { sourceSeq } : {}), authorLabel, excerpt: makeQuoteExcerpt(selectedSnippet) });
				clearSelection();
			}
			: undefined;

	if (message && isIssueClosedKind(message.kind)) {
		const closeStatusRaw = typeof message.meta?.status === "string" ? message.meta.status.trim().toLowerCase() : "";
		const closeStatusLabel = closeStatusRaw === "cancelled" || closeStatusRaw === "not_planned" ? "已取消" : "已完成";
		const summaryText = !hasAssistantReply && message.text.trim();
		return <div role="separator" aria-label={closeStatusLabel} data-message-id={message.id} data-message-role="system" data-message-align="center"
			data-issue-close-event="" data-issue-close-status={closeStatusRaw || "closed"} className="flex flex-col items-center gap-1 px-5 py-3 text-center">
			<div className="flex w-full items-center gap-3">
				<span className="h-px flex-1 bg-rule" aria-hidden="true" />
				<span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] font-medium text-faint">
					<span>{closeStatusLabel}</span>
					{timeLabel ? <><span aria-hidden="true">·</span><time className="num-tabular">{timeLabel}</time></> : null}
				</span>
				<span className="h-px flex-1 bg-rule" aria-hidden="true" />
			</div>
			{summaryText &&
				<div data-issue-close-summary="" className="max-w-[85%] text-[11.5px] leading-relaxed text-muted [&_.prose]:text-[11.5px] [&_.prose]:text-muted [&_.prose]:leading-relaxed">
					<MessageBody issueId={issueId} source={summaryText} store={store} onRefClick={onRefClick} activeArtifactTarget={activeArtifactTarget} />
				</div>}
		</div>;
	}

	if (message && info?.isSystemNotice) {
		return <SystemNotice message={message} timeLabel={timeLabel} store={store} onRefClick={onRefClick} activeArtifactTarget={activeArtifactTarget} onOpenSettings={onOpenSettings} unreadSeq={unreadSeq} />;
	}

	if (message && info?.role === "user") {
		return <article data-message-id={message.id} data-message-role="user" data-message-align="end" data-user-bubble=""
			data-message-pending={message.pending ? "true" : undefined} data-quote-highlighted={highlighted ? "true" : undefined}
			className={`group flex flex-col items-end gap-1 px-5 py-2 ${highlighted ? "quote-target-flash" : ""}`}>
			<div ref={bodyRef} onMouseUp={syncSelection} onKeyUp={syncSelection}
				className={cx("max-w-[85%] min-w-0 rounded-lg border border-rule bg-bubble px-3.5 py-2 text-ink [overflow-wrap:anywhere] [&_.prose]:leading-relaxed", message.pending && "opacity-70")}>
				<MessageBody issueId={issueId} source={message.text} store={store} onRefClick={onRefClick} activeArtifactTarget={activeArtifactTarget} />
			</div>
			<footer className="flex max-w-full flex-wrap items-center justify-end gap-1.5 pr-1 text-[11.5px] text-faint">
				<span className="sr-only">你</span>
				<MessageActionButtons store={store} message={message} authorLabel="你" onQuote={onQuoteMessage}
					onRecall={onRecall && (() => onRecall(message))} onEditResend={onEditResend && (() => onEditResend(message))}
					selectedSnippet={selectedSnippet} onQuoteSnippet={makeSnippetQuoter("你")} />
				{message.pending && <span className="inline-flex items-center gap-1 text-muted"><Loader2 className="size-3 animate-spin" aria-hidden="true" />发送中…</span>}
				{!message.pending && message.receipt && <ReceiptBadge receipt={message.receipt} today={today} variant="inline" />}
				<time className="shrink-0 num-tabular">{timeLabel}</time>
			</footer>
		</article>;
	}

	const isLiveMode = Boolean(liveState && !message), isTraceOnlyMode = Boolean(traceOnly && !message && !liveState);
	const effectiveTrace = liveState ? liveState.trace : traceOnly ?? turnTrace;
	const showTrace = isLiveMode ? Boolean(liveState?.showLiveTurn) : isTraceOnlyMode ? true : Boolean(effectiveTrace && (effectiveTrace.stepSummary || effectiveTrace.steps.length > 0 || /^(?:error|failed)$/i.test(effectiveTrace.status ?? "")));
	const author = message ? (displayActorName(message.senderName, message.senderId) || ROOT_ACTOR_LABEL) : "";

	return <article data-live-stream-tail={isLiveMode ? "" : undefined} data-row-key={isLiveMode ? rowKey : undefined} data-message-id={message?.id}
		data-message-role={message && info ? info.role : undefined} data-message-align={message ? "start" : undefined} data-agent-bubble={message ? "" : undefined}
		data-unread-seq={unreadSeq && unreadSeq > 0 ? String(unreadSeq) : undefined} data-message-pending={message?.pending ? "true" : undefined}
		data-quote-highlighted={highlighted ? "true" : undefined}
		className={isLiveMode ? "space-y-1.5 px-5 pt-1 pb-2" : isTraceOnlyMode ? "px-5 py-1" : `group flex flex-col items-start gap-1 px-5 py-2.5 ${highlighted ? "quote-target-flash" : ""}`}>
		{message && <header className="flex min-h-7 w-full flex-wrap items-center gap-x-2 text-caption">
			<span className="truncate font-semibold text-ink">{author}</span>
			<time className="shrink-0 text-[11.5px] text-faint num-tabular">{timeLabel}</time>
			{message.pending && <Badge tone="warn">发送中…</Badge>}
			{message.receipt && <ReceiptBadge receipt={message.receipt} variant="pill" />}
			<MessageActionButtons store={store} message={message} authorLabel={author} onQuote={onQuoteMessage} selectedSnippet={selectedSnippet} onQuoteSnippet={makeSnippetQuoter(author)} trace={effectiveTrace} actorId={liveState?.actorId ?? traceActorId ?? message.senderId ?? undefined} />
		</header>}
		{(showTrace || !isTraceOnlyMode) && <div ref={bodyRef} onMouseUp={syncSelection} onKeyUp={syncSelection} className={cx("w-full min-w-0", isLiveMode ? "space-y-1.5" : "flex flex-col items-start gap-1")}>
			{showTrace && <Suspense fallback={null}><TurnTraceBlock live={isLiveMode} trace={effectiveTrace} actorId={liveState?.actorId ?? traceActorId} actorName={liveState?.actorName}
				loadSteps={turnStepsLoader(effectiveTrace, store.dbEpoch)}
				statusLine={liveState?.statusLine} fallbackTs={liveState?.fallbackTs} hasAnswer={message ? Boolean(message.text.trim()) : Boolean(liveState?.streamedTokens.trim())}
				rowKey={rowKey ?? effectiveTrace?.turnId ?? effectiveTrace?.id} open={traceOpen} onToggle={onToggleTrace ? handleToggleTrace : undefined}
				openGroups={traceOpenGroups} onToggleGroup={onToggleTraceGroup ? handleToggleTraceGroup : undefined} openSteps={traceOpenSteps} onToggleStep={onToggleTraceStep ? handleToggleTraceStep : undefined} className={message ? "w-full" : undefined} /></Suspense>}
			{!isTraceOnlyMode && <div data-turn-answer="" className="w-full min-w-0 text-ink">
				{message ? <MessageBody issueId={issueId} source={message.text} store={store} onRefClick={onRefClick} activeArtifactTarget={activeArtifactTarget} />
					: liveState?.streamedTokens ? <div data-streaming-preview="" className="w-full min-w-0 text-ink"><MarkdownView issueId={issueId} source={liveState.streamedTokens} streaming onRefClick={onRefClick} activeArtifactTarget={activeArtifactTarget} /></div> : null}
			</div>}
		</div>}
	</article>;
});
