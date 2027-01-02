import { turnStepsLoader } from "@/data/turn-steps.ts";
import { createImeGuard } from "@/core/state/ime-composition.ts";
import { ApiError, type WireActor, type WireIssueSummary } from "@/core/protocol/types.ts";
import { ACTOR_STATUS_META, ROOT_ACTOR_LABEL, actorReasonLabel, collaborationStatus, resolveActorPauseState, describeActorContext, displayActorName, extractWorkBasis, formatWorkBasisRef, isRootActor, scrubRootName } from "@/core/state/actor-label.ts";
import { formatAppLocation, HOME_LOCATION } from "@/core/state/app-route.ts";
import { appendDraftAttachments, readDraftAttachments, restoreDraftAttachments, sanitizeAttachments, type DraftAttachment } from "@/core/state/draft-attachments.ts";
import { removeBlock } from "@/core/state/draft-injection.ts";
import { clearDraftIfUnchanged, draftKeyForIssue, draftKeyForThread, readDraftState, shiftChoices, writeDraftQuote, writeDraftState, type DraftChoice } from "@/core/state/drafts.ts";
import { extractCopyText, formatQuoteBlock, hasQuotableText, makeQuoteExcerpt, type DraftQuote } from "@/core/state/draft-quote.ts";
import { resolveRefAction } from "@/core/state/issue-artifacts.ts";
import { matchesMessageId, resolveInboxMessageSeq } from "@/core/state/issue-classify.ts";
import { formatDayLabel, formatLocalTime, formatRelativeTime, formatShortMonthDayTime } from "@/core/state/relative-time.ts";
import { sanitizeLiveTurnStatusLine } from "@/core/state/turn-presentation.ts";
import { findLatestMessageTimestamps, isInactiveTurnStatus, parseLiveTurns, reconcileLiveTurns, resolveTurnRowKey, type TurnTrace } from "@/core/state/turn-trace.ts";
import { actorStatusLine, errorMessage, toggleSetItem } from "@/core/state/utils.ts";
import { apiFetch, resolveApiUrl } from "@/data/api.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { buildBranchToolTrace, subscribeBranchDispatches, useBranchStream, type BranchEntry } from "@/data/branch-stream.ts";
import { liveLane as defaultLiveLane, useActorLiveEvents, type LiveLaneStore } from "@/data/live-lane.ts";
import { syncStore, useActors, useIssueById, type SyncStore } from "@/data/sync-store.ts";
import { buildSayBody } from "@/data/upload-attachment.ts";
import { showToast } from "@/ui/feedback/Toast.tsx";
import { lazyWithReload } from "@/ui/lazy-with-reload.ts";
import { navigateSpaPath, useQuoteNavigation } from "./chat-pane-helpers.ts";
import { appendRevision } from "./message-revision.ts";
import { VirtualList } from "@/ui/markdown/VirtualList.tsx";
import { Badge, useCopyFeedback, useElementSelection, useMinuteNow } from "@/ui/index.ts";
import { Button } from "@/ui/primitives/Button.tsx";
import { useLatest } from "@/ui/use-latest.ts";
import { Activity, ArrowLeft, ArrowUpRight, Check, ChevronDown, Cpu, GitBranch, Loader2, MessagesSquare, Paperclip, Pencil, RefreshCw, X } from "lucide-react";
import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChatRuntimeReauth } from "./ChatRuntimeStatusStrip.tsx";
import { resumeActor } from "./chat-runtime-recovery.ts";
import { ChatComposer, type ComposerAttachment } from "./ChatComposer.tsx";
import { createMutationId, createRetryQueues, createSendQueues, isCancelledSendError, restoreDraftSnapshot, useComposerSession, useLiveTurnKey, useTraceExpansion, withoutKey, type DraftSendSnapshot, type InflightSend, type QueuedSendEntry } from "./chat-helpers.ts";
import { MessageActionButtons, MessageBody, MessageDivider } from "./MessageRow.tsx";
import { usePendingComposerQueue } from "./use-pending-queue.ts";

const TurnTraceBlock = lazyWithReload(() => import("@/ui/feedback/TurnTraceBlock.tsx").then(({ TurnTraceBlock }) => ({ default: TurnTraceBlock })));

function BranchRecovery({ actor, pause }: { actor: WireActor; pause: ReturnType<typeof resolveActorPauseState> }) {
	const [busy, setBusy] = useState(false);
	const request = useRef<AbortController | null>(null);
	useEffect(() => () => request.current?.abort(), []);
	const fail = (message: string) => { setBusy(false); showToast({ message, tone: "danger" }); };
	const recover = async () => {
		setBusy(true);
		if (pause.authRequired) return;
		const controller = new AbortController();
		request.current = controller;
		try { await resumeActor(actor.id, controller.signal); setBusy(false); }
		catch (err) { if (!controller.signal.aborted) fail(errorMessage(err, "请稍后重试")); }
	};
	return <div role="alert" data-branch-recovery="" className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-warn-edge bg-warn-surface px-4 py-2 text-caption text-warn-ink">
		<span>{pause.authRequired ? "当前助手因登录过期已暂停，重新登录后可继续执行" : "当前助手已暂停运行"}</span>
		<Button size="sm" variant="secondary" disabled={busy} onClick={() => void recover()}>
			{pause.authRequired ? "原地重新登录" : "恢复运行"}
		</Button>
		{busy && pause.authRequired && <Suspense fallback={null}>
			<ChatRuntimeReauth actor={actor} reason={pause.reason} onError={fail}
				onRecovered={() => setBusy(false)} onClose={() => setBusy(false)} />
		</Suspense>}
	</div>;
}

type StreamItem = { kind: "message"; key: string; at: number; entry: Extract<BranchEntry, { kind: "message" }>; pending?: boolean } | { kind: "steps"; key: string; at: number; trace: TurnTrace } | { kind: "live"; key: string; at: number; trace: TurnTrace | null };
interface OptimisticBranchMsg { id: string; actorId: string; at: number; text: string; pending: boolean; confirmedAfterFetchSeq: number | null; excludedIds: ReadonlySet<string>; }

function reconcileBranchOptimistic(mine: readonly OptimisticBranchMsg[], stream: { entries: readonly BranchEntry[]; loading: boolean; truncated: boolean; fetchSeq: number }): { remaining: OptimisticBranchMsg[]; prunedIds: Set<string>; claimedIds: string[] } {
	const remaining: OptimisticBranchMsg[] = [], prunedIds = new Set<string>(), claimedIds: string[] = [], used = new Set<string>();
	if (mine.length === 0) return { remaining, prunedIds, claimedIds };
	let earliestAt = Infinity;
	for (const e of stream.entries) if (e.at > 0 && e.at < earliestAt) earliestAt = e.at;
	for (const opt of mine) {
		const optText = opt.text.trim();
		const hit = stream.entries.find((e) => e.kind === "message" && !used.has(e.id) && !opt.excludedIds.has(e.id) && e.from === "user" && (e.id === opt.id || (e.text.trim() === optText && e.at >= opt.at - 15_000)));
		if (hit) { used.add(hit.id); prunedIds.add(opt.id); claimedIds.push(hit.id); continue; }
		if (!opt.pending && !stream.loading && opt.confirmedAfterFetchSeq !== null && stream.fetchSeq > opt.confirmedAfterFetchSeq && stream.truncated && earliestAt < Infinity && earliestAt >= opt.at) { prunedIds.add(opt.id); continue; }
		remaining.push(opt);
	}
	return { remaining, prunedIds, claimedIds };
}

function groupStream(entries: readonly BranchEntry[], completedLiveTurns: readonly TurnTrace[], turnKeyAliases?: ReadonlyMap<string, string>): StreamItem[] {
	const out: StreamItem[] = [], turnIds = new Set<string>(), stepIds = new Set<string>();
	for (let i = 0; i < entries.length;) {
		const entry = entries[i++]!;
		if (entry.kind === "message") { out.push({ kind: "message", key: entry.id, at: entry.at, entry }); continue; }
		const tools = [entry], key = `steps:${entry.id}`;
		while (i < entries.length) { const next = entries[i]!; if (next.kind !== "tool" || next.turnId !== entry.turnId || next.stepsRef !== entry.stepsRef) break; tools.push(next); i++; }
		if (entry.turnId) turnIds.add(entry.turnId);
		for (const tool of tools) stepIds.add(tool.id);
		const live = entry.turnId && completedLiveTurns.find(t => t.turnId === entry.turnId);
		const trace = live && live.steps.filter(s => s.kind === "tool").length === tools.length ? live : { ...buildBranchToolTrace(tools, key, entry.stepsRef), turnId: entry.turnId };
		out.push({ kind: "steps", key, at: entry.at, trace });
	}
	if (!completedLiveTurns.length) return out;
	const usedKeys = new Set(out.map(it => it.key));
	for (const turn of completedLiveTurns) {
		if (!turn.steps.length || (turn.turnId && turnIds.has(turn.turnId)) || turn.steps.some(s => stepIds.has(s.id) || (s.callId && stepIds.has(s.callId)))) continue;
		const fallback = `live-hist:${turn.id}`, trimmed = turn.turnId?.trim(), preferred = (trimmed ? turnKeyAliases?.get(trimmed) : undefined) ?? resolveTurnRowKey(turn.turnId, fallback);
		const key = usedKeys.has(preferred) ? fallback : preferred;
		usedKeys.add(key); if (turn.turnId) turnIds.add(turn.turnId);
		out.push({ kind: "steps", key, at: turn.startedAt || turn.updatedAt, trace: turn });
	}
	return out.sort((a, b) => a.at - b.at);
}

function collapseInstruction(text: string): string | null {
	const trimmed = text.trimEnd(), lines = trimmed.split(/\r?\n/);
	let cut = lines.length > 4 ? lines.slice(0, 4).join("\n") : trimmed.length > 320 ? trimmed.slice(0, 200) : null;
	if (!cut) return null;
	if (cut.length > 240) cut = cut.slice(0, 200);
	const unclosedRef = cut.lastIndexOf("[[");
	if (unclosedRef >= 0 && cut.indexOf("]]", unclosedRef) === -1) cut = cut.slice(0, cut[unclosedRef - 1] === "!" ? unclosedRef - 1 : unclosedRef);
	cut = cut.trimEnd();
	if (!cut || cut.length >= trimmed.length) return null;
	return (cut.match(/^```/gm)?.length ?? 0) % 2 === 1 ? `${cut}\n\`\`\`\n…` : `${cut}…`;
}

function WorkerInstruction({ text, issueId, store, onRefClick, activeArtifactTarget }: { text: string; issueId?: string | null; store: SyncStore; onRefClick?: (refTarget: string) => void; activeArtifactTarget?: string | null }) {
	const [expanded, setExpanded] = useState(false);
	const preview = useMemo(() => collapseInstruction(text), [text]);
	return <div className="rounded-lg border border-rule bg-well/35 px-3 py-2">
		<div className={expanded && preview ? "max-h-[45vh] overflow-y-auto" : undefined}><MessageBody source={expanded || !preview ? text : preview} issueId={issueId} store={store} onRefClick={onRefClick} activeArtifactTarget={activeArtifactTarget} /></div>
		{preview && <button type="button" aria-expanded={expanded} className="mt-1 text-caption font-medium text-accent hover:underline" onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : "展开全文"}</button>}
	</div>;
}

function BranchMessageRow({ entry, now, pending, author, highlighted, draftKey, issueId, actorId, store, onQuote, onEditResend, onRefClick, activeArtifactTarget }: {
	entry: Extract<BranchEntry, { kind: "message" }>; now: number; pending?: boolean; author: string; highlighted: boolean; draftKey: string; issueId?: string | null; actorId: string; store: SyncStore;
	onQuote?: (quote: DraftQuote) => void; onEditResend?: () => void; onRefClick?: (refTarget: string) => void; activeArtifactTarget?: string | null;
}) {
	const role = entry.from === "user" ? "user" : entry.from === "system" || entry.from === "hook" ? "system" : "agent";
	const { mail } = entry, instruction = mail !== "report" && mail, bodyRef = useRef<HTMLDivElement>(null);
	const { selectedText, syncSelection, clearSelection } = useElementSelection(bodyRef, Boolean(onQuote && !pending), entry.id);
	const onQuoteSnippet = selectedText && onQuote ? () => { onQuote({ scopeKey: draftKey, sourceMessageId: entry.id, authorLabel: author, excerpt: makeQuoteExcerpt(selectedText) }); clearSelection(); } : undefined;
	return (
		<article data-branch-message={entry.id} data-message-id={entry.id} data-message-role={role} data-message-pending={pending ? "true" : undefined} data-quote-highlighted={highlighted ? "true" : undefined} className={`group flex flex-col gap-1 px-4 py-2.5 ${highlighted ? "quote-target-flash" : ""}`}>
			<header className="flex min-h-7 flex-wrap items-center gap-x-2 text-caption">
				<span className="truncate font-semibold text-ink">{author}</span>
				{instruction && <span data-branch-instruction={instruction} className="shrink-0 text-accent">{instruction === "delegate" ? "任务指令" : "追加指令"}</span>}
				{mail === "report" && <span className="shrink-0 text-muted">向上级汇报</span>}
				<time className="shrink-0 text-[11px] text-faint num-tabular">{formatLocalTime(entry.at, now) || "--:--"}</time>
				{pending && <span className="inline-flex items-center gap-1 text-[11px] text-muted"><Loader2 className="size-3 animate-spin" aria-hidden="true" />发送中…</span>}
				<MessageActionButtons store={store} readOnly={Boolean(mail)} message={{ role, id: entry.id, text: entry.text, pending }} actorId={actorId} authorLabel={author} scopeKey={draftKey} onQuote={onQuote} onEditResend={pending ? undefined : onEditResend} selectedSnippet={selectedText} onQuoteSnippet={onQuoteSnippet} />
			</header>
			<div ref={bodyRef} onMouseUp={syncSelection} onKeyUp={syncSelection} className={`w-full min-w-0 text-ink ${pending ? "opacity-75" : ""}`}>
				{instruction ? <WorkerInstruction text={entry.text} issueId={issueId} store={store} onRefClick={onRefClick} activeArtifactTarget={activeArtifactTarget} /> : <MessageBody source={entry.text} issueId={issueId} store={store} onRefClick={onRefClick} activeArtifactTarget={activeArtifactTarget} />}
			</div>
		</article>
	);
}

type BranchRetryExtra = { cmid: string; body: string };
const retriesFor = createRetryQueues<BranchRetryExtra>("branch", (raw) => { const r = raw && typeof raw === "object" ? raw as Record<string, unknown> : null; return r && typeof r.cmid === "string" && r.cmid && typeof r.body === "string" ? { cmid: r.cmid, body: r.body } : null; });
const branchSendQueuesFor = createSendQueues<BranchRetryExtra>();
const isTerminalActorStatus = (s: WireActor["status"]) => s === "exited" || s === "killed" || s === "closed";
const isTerminalActorSayError = (err: unknown): boolean =>
	err instanceof ApiError && err.status === 409 && (err.code === "ACTOR_TERMINATED" || /terminal actor/i.test(err.message));

interface DraftSegment { text: string; choices?: readonly DraftChoice[]; quote: DraftQuote | null; }
interface TerminatedNoticeState {
	actorId: string; sawTerminal: boolean; sawNonRunning: boolean;
	delegatedAt: number | null; updatedAt: number; message: string;
}

const isMatchingQuote = (a: DraftQuote | null | undefined, b: DraftQuote | null | undefined): boolean =>
	!a && !b ? true : Boolean(a && b && a.sourceMessageId.trim() === b.sourceMessageId.trim() && a.excerpt.trim() === b.excerpt.trim());

function mergeDraftSegments(segments: readonly DraftSegment[], scopeKey: string, textSep = "\n", formatInlineQuote?: (q: DraftQuote) => DraftQuote): { text: string; choices: DraftChoice[]; quote: DraftQuote | null } {
	const parts = segments.map((s) => ({ text: s.text, choices: [...(s.choices ?? [])], quote: s.quote ? { ...s.quote, scopeKey } : null }));
	const seenGroups = new Set<string>();
	for (let i = parts.length - 1; i >= 0; i--) {
		const part = parts[i]!;
		if (!part.choices.length) continue;
		const kept: DraftChoice[] = [], dropped: DraftChoice[] = [];
		for (const c of part.choices) {
			const gk = `${c.sourceId}\0${c.group || "\0" + c.itemId}`;
			if (seenGroups.has(gk)) dropped.push(c); else { seenGroups.add(gk); kept.push(c); }
		}
		if (dropped.length) {
			let partText = part.text, nextKept = kept;
			for (const old of dropped.sort((a, b) => b.start - a.start)) {
				if (old.start >= 0 && partText.startsWith(old.text, old.start)) {
					const cut = removeBlock(partText, old.start, old.text.length);
					partText = cut.draft; nextKept = shiftChoices(nextKept, cut.to, cut.from - cut.to);
				}
			}
			part.text = partText; part.choices = nextKept;
		}
	}
	const surviving = parts.filter((p) => p.text.trim().length > 0 || p.quote !== null);
	if (!surviving.length) return { text: "", choices: [], quote: null };
	let headQuote: DraftQuote | null = null, lastQuote: DraftQuote | null = null, mergedText = "";
	const mergedChoices: DraftChoice[] = [];
	for (let i = 0; i < surviving.length; i++) {
		const part = surviving[i]!;
		let inlineQuote = "";
		if (part.quote) {
			if (i === 0) { headQuote = part.quote; lastQuote = part.quote; }
			else if (!isMatchingQuote(lastQuote, part.quote)) {
				inlineQuote = formatQuoteBlock(formatInlineQuote ? formatInlineQuote(part.quote) : part.quote);
				lastQuote = part.quote;
			}
		} else if (part.text.trim().length > 0) lastQuote = null;
		if (inlineQuote) {
			const quoteOnly = !part.text.trim();
			const previous = mergedText.trimEnd();
			if (quoteOnly && (previous === inlineQuote || previous.endsWith(`\n\n${inlineQuote}`))) {
				mergedText = previous + "\n\n";
				continue;
			}
			if (mergedText.length > 0 && !mergedText.endsWith("\n\n")) {
				mergedText += mergedText.endsWith("\n") ? "\n" : "\n\n";
			}
			mergedText += inlineQuote + (quoteOnly ? "\n\n" : "");
		}
		if (part.text.trim().length > 0) {
			if (inlineQuote) mergedText += "\n\n";
			else if (mergedText.length > 0) mergedText += mergedText.endsWith("\n") ? (textSep === "\n\n" && !mergedText.endsWith("\n\n") ? "\n" : "") : textSep;
			const offset = mergedText.length;
			mergedText += part.text;
			for (const c of part.choices) mergedChoices.push({ ...c, start: c.start + offset });
		}
	}
	return { text: mergedText, choices: mergedChoices, quote: headQuote };
}

function restoreTerminatedSnapshots(snapshots: readonly DraftSendSnapshot[], formatInlineQuote?: (q: DraftQuote) => DraftQuote): void {
	if (snapshots.length === 0) return;
	const key = snapshots[0]!.draftKey;
	if (snapshots.length === 1 && restoreDraftSnapshot(snapshots[0]!).textMode !== "separate") return;
	const cur = readDraftState(key);
	const merged = mergeDraftSegments([
		...snapshots.map((s) => ({ text: s.draftText, choices: s.choices, quote: s.quote })),
		{ text: cur.text, choices: cur.choices, quote: cur.quote },
	], key, "\n", formatInlineQuote);
	writeDraftState(key, { text: merged.text, choices: merged.choices, quote: merged.quote });
	snapshots.forEach((s, idx) => {
		if (s.attachments.length > 0) restoreDraftAttachments(key, s.attachments, s.sendSeq ?? (idx - snapshots.length));
	});
}

interface BranchConversationProps {
	actor: WireActor; issues?: readonly WireIssueSummary[]; issueId?: string | null; centered?: boolean; headerLeading?: ReactNode; headerTrailing?: ReactNode; headerExtra?: ReactNode; issueCardHiddenClass?: string;
	onBack?: () => void; onRenameActor?: (actorId: string, nextName: string) => Promise<void>;
	onOpenIssue?: (issueId: string, list?: readonly string[]) => void; onOpenMainChat?: () => void;
	onRefClick?: (refTarget: string) => void; activeArtifactTarget?: string | null; store?: SyncStore; liveLane?: LiveLaneStore;
}

/**
 * A project / worker branch as a first-class conversation: real message stream with optimistic user
 * delivery, attachments/quote/copy/stop parity with main chat, folded per-turn tool traces, and inline rename.
 */
export function BranchConversation({
	actor, issues, issueId: issueIdProp, centered = false, headerLeading, headerTrailing, headerExtra, issueCardHiddenClass, onBack, onRenameActor, onOpenIssue, onOpenMainChat, onRefClick, activeArtifactTarget = null,
	store = syncStore, liveLane = defaultLiveLane,
}: BranchConversationProps) {
	const actors = useActors(store), directIssueId = (actor.issueId ?? actor.issue_id ?? "").trim() || undefined;
	const primaryIssue = useIssueById(directIssueId, store) ??
		(directIssueId ? issues?.find(i => i.id.toUpperCase() === directIssueId.toUpperCase()) : issues?.[0]) ?? null;
	const actorCtx = useMemo(() => describeActorContext(actor, primaryIssue), [actor, primaryIssue]);
	const rawLinkedIssueId = (issueIdProp ?? actorCtx.issueId ?? "").trim();
	const linkedIssueId = rawLinkedIssueId ? (/^i\d+$/i.test(rawLinkedIssueId) ? rawLinkedIssueId.toUpperCase() : rawLinkedIssueId) : undefined;
	const initialNameDraft = actorCtx.isCustomName ? actor.name : actorCtx.title;
	const liveEvents = useActorLiveEvents(actor.id, liveLane), rawParsedTurns = useMemo(() => parseLiveTurns(liveEvents, { includeWorklogNarrations: actor.kind === "worker" }), [liveEvents, actor.kind]);
	const names = useMemo(() => new Map(actors.map((a) => [a.id, a.name])), [actors]), [refreshSeq, setRefreshSeq] = useState(0);
	// A terminal event can precede the actor update. Replace live narration with the committed reply.
	const settledAt = liveEvents.findLast(e => e.kind === "status" && isInactiveTurnStatus(e.text))?.ts;
	const workerTurn = actor.kind === "worker" ? rawParsedTurns.liveTurn?.turnId : undefined;
	const stream = useBranchStream(actor.id, `${actor.status}:${actor.delegatedAt ?? ""}:${refreshSeq}:${settledAt ?? ""}:${workerTurn ?? ""}`);
	const draftKey = draftKeyForThread(`actor:${actor.id}`);
	const textareaRef = useRef<HTMLTextAreaElement>(null), jumpToBottomRef = useRef<() => void>(null), renameInputRef = useRef<HTMLInputElement>(null), renameTriggerRef = useRef<HTMLButtonElement>(null), sectionRef = useRef<HTMLElement | null>(null);
	const onLateEcho = useCallback(() => { coldCache.invalidate(`rounds:${actor.id}`); setRefreshSeq((n) => n + 1); }, [actor.id]);
	const queue = retriesFor(store),
		{
			composerProps, failures, setError, deletedMessages: deleted, clearComposer, clearLateEcho, watchLateEcho, highlightedMessageId: highlightedMsgId, quoteJump, handleQuoteMessage, mountedRef,
			draftKeyRef, prepareSend, recoverFailedSend, takeRetryTarget, stopTurn } = useComposerSession(draftKey, textareaRef, queue, undefined, { store, onLateEcho });
	const separateFailures = useMemo(() => failures.filter((f) => f.restored.textMode === "separate"), [failures]);
	const clearAllUnsent = useCallback(() => {
		for (const f of queue.read()) {
			if (f.snapshot.draftKey !== draftKey) continue;
			clearLateEcho(f.extra.cmid);
			queue.replace(f);
		}
		clearComposer();
	}, [clearComposer, clearLateEcho, draftKey, queue]);
	const { copyState: endedCopyState, copy: copyEndedDraft } = useCopyFeedback(), sendQueue = branchSendQueuesFor(store);
	const sendCounts = useSyncExternalStore(sendQueue.subscribe, sendQueue.readCounts, sendQueue.readCounts), sending = (sendCounts[draftKey] ?? 0) > 0;
	const [awaitingReplyByKey, setAwaitingReplyByKey] = useState<Record<string, { cmid: string; since: number; inboxSeq?: number }>>({});
	const waiting = awaitingReplyByKey[draftKey], awaitingReplySince = waiting?.since ?? null;
	const clearAwaitingKey = useCallback((key: string) => setAwaitingReplyByKey(prev => key in prev ? withoutKey(prev, key) : prev), []);
	const [optimisticMsgs, setOptimisticMsgs] = useState<OptimisticBranchMsg[]>([]);
	const [editingName, setEditingName] = useState(false), [nameDraft, setNameDraft] = useState(initialNameDraft), [savingName, setSavingName] = useState(false);
	const editingNameRef = useRef(false), renameBaselineRef = useRef(initialNameDraft.trim()), restoreRenameFocusRef = useRef(false);
	const { openTraces, openTraceGroups, openTraceSteps, toggleTrace, toggleTraceGroup, toggleTraceStep, resetTraces } = useTraceExpansion();
	const [collapsedLiveTraces, setCollapsedLiveTraces] = useState<ReadonlySet<string>>(() => new Set());
	const liveFirstSeenRef = useRef<{ key: string; ts: number } | null>(null);
	const streamFetchSeqRef = useRef(stream.fetchSeq), seenUserIdsRef = useRef(new Map<string, Set<string>>());
	const actorRef = useLatest(actor);
	const [terminatedNotice, setTerminatedNotice] = useState<TerminatedNoticeState | null>(null);
	const actorDelegatedAt = typeof actor.delegatedAt === "number" && actor.delegatedAt > 0 ? actor.delegatedAt : null;
	const actorIsTerminal = isTerminalActorStatus(actor.status);
	// A reconnect may replay the pre-409 actor while its final status is still loading.
	const terminatedRevived = terminatedNotice && !actorIsTerminal && (
		(actorDelegatedAt !== null && actorDelegatedAt > (terminatedNotice.delegatedAt ?? terminatedNotice.updatedAt))
		|| (actor.updatedAt > terminatedNotice.updatedAt && (
			terminatedNotice.sawTerminal || (terminatedNotice.sawNonRunning && actor.status === "running")
		))
	);
	if (terminatedNotice) {
		if (terminatedNotice.actorId !== actor.id || terminatedRevived) setTerminatedNotice(null);
		else if (actor.updatedAt > terminatedNotice.updatedAt || (actorIsTerminal && !terminatedNotice.sawTerminal)
			|| (actor.status !== "running" && !terminatedNotice.sawNonRunning)) {
			setTerminatedNotice({
				...terminatedNotice,
				updatedAt: Math.max(terminatedNotice.updatedAt, actor.updatedAt),
				sawTerminal: terminatedNotice.sawTerminal || actorIsTerminal,
				sawNonRunning: terminatedNotice.sawNonRunning || actor.status !== "running",
			});
		}
	}
	const activeTerminatedNotice = terminatedNotice && terminatedNotice.actorId === actor.id && !terminatedRevived ? terminatedNotice : null;
	const actorTerminatedLocally = Boolean(activeTerminatedNotice);
	const actorRunning = actor.status === "running" && !actorTerminatedLocally, status = ACTOR_STATUS_META[actorTerminatedLocally && !actorIsTerminal ? "exited" : collaborationStatus(actor)];
	const pause = resolveActorPauseState(actor);
	const ended = actorIsTerminal || actorTerminatedLocally;
	const prevRunningRef = useRef<{ id: string; running: boolean }>({ id: actor.id, running: actorRunning });
	const visibleEntries = useMemo(() => {
		const prefix = `inbox:${actor.id}:`;
		return deleted.size ? stream.entries.filter((e) => !deleted.has(e.id) && !(e.id.startsWith(prefix) && deleted.has(e.id.slice(prefix.length)))) : stream.entries;
	}, [actor.id, deleted, stream.entries]);
	const latestMessages = useMemo(() => findLatestMessageTimestamps(visibleEntries.filter((e): e is Extract<BranchEntry, { kind: "message" }> => e.kind === "message" && !e.mail).map((e) => ({ role: e.from === "user" ? "user" : e.from === "system" || e.from === "hook" ? "system" : "agent", createdAt: e.at }))), [visibleEntries]);
	const parsedTurns = useMemo(() => reconcileLiveTurns(rawParsedTurns, { actorRunning, awaitingReplySince, ...latestMessages }), [rawParsedTurns, actorRunning, awaitingReplySince, latestMessages]);
	const showLiveTurn = !ended && !pause.paused && Boolean(actorRunning || parsedTurns.liveTurn || awaitingReplySince);
	const liveTurnId = parsedTurns.liveTurn?.turnId?.trim() || null;
	const { liveTurnKey, turnKeyAliases } = useLiveTurnKey(actor.id, showLiveTurn, liveTurnId, parsedTurns.liveTurn?.id);
	const reconciledOptimistic = useMemo(() => reconcileBranchOptimistic(optimisticMsgs.filter((m) => m.actorId === actor.id), { ...stream, entries: visibleEntries }), [actor.id, optimisticMsgs, stream, visibleEntries]);
	const items = useMemo(() => {
		const base = groupStream(visibleEntries, parsedTurns.completedTurns, turnKeyAliases);
		if (reconciledOptimistic.remaining.length === 0) return base;
		const optItems: StreamItem[] = reconciledOptimistic.remaining.map((m) => ({ kind: "message", key: m.id, at: m.at, pending: m.pending, entry: { kind: "message", id: m.id, at: m.at, from: "user", text: m.text } }));
		return [...base, ...optItems].sort((a, b) => a.at - b.at);
	}, [visibleEntries, parsedTurns.completedTurns, turnKeyAliases, reconciledOptimistic.remaining]);

	useEffect(() => {
		streamFetchSeqRef.current = stream.fetchSeq;
		const seen = seenUserIdsRef.current.get(actor.id) ?? new Set<string>();
		for (const e of visibleEntries) if (e.kind === "message" && e.from === "user") seen.add(e.id);
		seenUserIdsRef.current.set(actor.id, seen);
	}, [actor.id, visibleEntries, stream.fetchSeq]);
	useEffect(() => {
		const { prunedIds, claimedIds } = reconciledOptimistic;
		if (!prunedIds.size) return;
		setOptimisticMsgs(prev => prev.filter(m => !prunedIds.has(m.id)).map(m =>
			m.actorId === actor.id && claimedIds.some(id => !m.excludedIds.has(id))
				? { ...m, excludedIds: new Set([...m.excludedIds, ...claimedIds]) } : m));
	}, [actor.id, reconciledOptimistic]);

	useEffect(() => subscribeBranchDispatches(actor.id, (msg) => {
		const excludedIds = new Set(seenUserIdsRef.current.get(actor.id));
		setOptimisticMsgs((prev) => [...prev.filter((m) => m.id !== msg.id), { id: msg.id, actorId: actor.id, at: msg.at, text: scrubRootName(msg.text), pending: false, confirmedAfterFetchSeq: streamFetchSeqRef.current, excludedIds }]);
	}), [actor.id]);
	useEffect(() => { editingNameRef.current = false; restoreRenameFocusRef.current = false; setEditingName(false); setNameDraft(initialNameDraft); renameBaselineRef.current = initialNameDraft.trim(); }, [actor.id, actor.name, initialNameDraft]);
	useEffect(() => { resetTraces(); setCollapsedLiveTraces(new Set()); setSavingName(false); }, [actor.id, resetTraces]);
	useEffect(() => {
		if (!awaitingReplySince) return;
		if (visibleEntries.some((e) => e.kind === "message" && !e.mail && e.from !== "user" && e.from !== "system" && e.at >= awaitingReplySince)) { clearAwaitingKey(draftKey); return; }
		const remaining = Math.max(0, 45_000 - (Date.now() - awaitingReplySince));
		const timer = setTimeout(() => clearAwaitingKey(draftKey), remaining);
		return () => clearTimeout(timer);
	}, [awaitingReplySince, clearAwaitingKey, draftKey, visibleEntries]);
	const hasBranchReplySince = useCallback((lastSentAt: number) => visibleEntries.some((entry) => entry.kind === "message" && entry.from !== "user" && entry.from !== "system" && entry.at >= lastSentAt), [visibleEntries]);
	const cancelQueuedBranchSend = useCallback((key: string, id: string, deferPump?: boolean) => {
		for (const { entry } of sendQueue.cancelOne(key, id, deferPump)) queue.untrackInflight(id, key, entry.ctrl);
		setAwaitingReplyByKey(prev => prev[key]?.cmid === id ? withoutKey(prev, key) : prev);
		coldCache.invalidate(`rounds:${actor.id}`);
	}, [actor.id, queue, sendQueue]);
	const rollbackOptimisticBranch = useCallback((id: string) => { store.rollbackOptimistic(id); setOptimisticMsgs((items) => items.filter((entry) => entry.id !== id)); }, [store]);
	const { pendingQueue: pendingBranchQueue, enqueuePending: enqueueBranchPending, removePending: removeBranchPending, dismissPending, recallPending, jumpPendingWith: jumpBranchPendingWith } = usePendingComposerQueue({
		store, threadId: draftKey, actorId: actor.id, liveLane, textareaRef,
		hasReplySince: hasBranchReplySince, cancelQueuedSend: cancelQueuedBranchSend, onRollbackOptimistic: rollbackOptimisticBranch,
	});
	useEffect(() => {
		const prev = prevRunningRef.current;
		if (prev.id === actor.id && prev.running && !actorRunning) { liveLane.settleActor(actor.id, "completed"); if (awaitingReplySince) clearAwaitingKey(draftKey); }
		prevRunningRef.current = { id: actor.id, running: actorRunning };
	}, [actor.id, actorRunning, awaitingReplySince, clearAwaitingKey, draftKey, liveLane]);
	useEffect(() => { if (editingName) { renameInputRef.current?.focus(); renameInputRef.current?.select(); } }, [editingName]);
	useLayoutEffect(() => {
		if (editingName || !restoreRenameFocusRef.current) return;
		restoreRenameFocusRef.current = false;
		const active = document.activeElement;
		if (active && active !== document.body && active !== document.documentElement) return;
		(renameTriggerRef.current ?? textareaRef.current ?? sectionRef.current)?.focus({ preventScroll: true });
	}, [editingName]);

	const startRename = () => { if (savingName) return; setNameDraft(initialNameDraft); renameBaselineRef.current = initialNameDraft.trim(); editingNameRef.current = true; setEditingName(true); };
	const cancelRename = () => { editingNameRef.current = false; restoreRenameFocusRef.current = true; setNameDraft(initialNameDraft); setEditingName(false); };
	const commitRename = async (restoreFocus = true) => {
		if (!editingNameRef.current) return;
		editingNameRef.current = false;
		if (restoreFocus) restoreRenameFocusRef.current = true;
		const trimmed = nameDraft.trim(), baseline = renameBaselineRef.current;
		setEditingName(false);
		if (!trimmed || trimmed === baseline || trimmed === actor.name || !onRenameActor) { setNameDraft(initialNameDraft); return; }
		const originActorId = actor.id, originInitialDraft = initialNameDraft, originDraftKey = draftKey;
		setSavingName(true);
		try { await onRenameActor(originActorId, trimmed); }
		catch (err) {
			if (mountedRef.current && draftKeyRef.current === originDraftKey) { setNameDraft(originInitialDraft); setError(errorMessage(err, "重命名失败，请稍后重试")); }
		} finally { if (mountedRef.current && draftKeyRef.current === originDraftKey) setSavingName(false); }
	};
	const [renameIme] = useState(createImeGuard);
	const handleRenameKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (renameIme.guard(event)) return;
		if (event.key === "Enter") { event.preventDefault(); void commitRename(); }
		else if (event.key === "Escape") { event.preventDefault(); cancelRename(); }
	};
	const authorOf = (from: string) => from === "user" ? "你" : (from === "system" || from === "hook") ? "系统" : (displayActorName(names.get(from) ?? from, from) || ROOT_ACTOR_LABEL);

	const buildForwardedQuote = useCallback((quote: DraftQuote, nextScopeKey: string): DraftQuote => {
		const base = quote.authorLabel.trim() || actorCtx.title, branchTitle = actorCtx.title.trim();
		const withTitle = branchTitle && base !== branchTitle && !base.includes(branchTitle) ? `${base} · ${branchTitle}` : base;
		const ctxParts = [actor.id !== withTitle && !withTitle.includes(actor.id) ? actor.id : "", linkedIssueId && !withTitle.includes(linkedIssueId) ? linkedIssueId : ""].filter(Boolean);
		return { ...quote, sourceScopeKey: quote.sourceScopeKey ?? draftKey, scopeKey: nextScopeKey, authorLabel: ctxParts.length > 0 ? `${withTitle}（${ctxParts.join(" · ")}）` : withTitle };
	}, [actor.id, actorCtx.title, draftKey, linkedIssueId]);

	const commitSend = useCallback((body: string, snapshot: DraftSendSnapshot, originDraftVersion: number | null, cmid: string, retry = false, forceImmediate = false, priority = false) => {
		const quiet = actorRunning && !retry && !forceImmediate;
		jumpToBottomRef.current?.();
		const originActorId = actor.id, originActorName = actorCtx.title, excludedIds = new Set(seenUserIdsRef.current.get(originActorId));
		setOptimisticMsgs((prev) => [...prev.filter((m) => m.id !== cmid), { id: cmid, actorId: originActorId, at: Date.now(), text: scrubRootName(body), pending: true, confirmedAfterFetchSeq: null, excludedIds }]);
		if (quiet) enqueueBranchPending({ id: cmid, body, issueId: null, threadId: snapshot.draftKey, snapshot });
		if (originDraftVersion !== null) clearDraftIfUnchanged(snapshot.draftKey, originDraftVersion);
		if (!quiet) liveLane.settleActor(originActorId, "completed");
		const extra: BranchRetryExtra = { cmid, body };
		const entry: InflightSend<BranchRetryExtra> = { cmid, targetActorId: originActorId, ...snapshot, extra, ctrl: new AbortController(), dispatched: false };
		queue.trackInflight(entry);
		const queued: QueuedSendEntry<BranchRetryExtra> = {
			entry, extra,
			run: async (active) => {
				const ctrl = active.ctrl; let curId = cmid; clearLateEcho(curId);
				try {
					const post = (id: string) => apiFetch<{ inboxSeq?: number }>("/api/say", { method: "POST", signal: ctrl.signal, dbEpoch: snapshot.dbEpoch ?? store.dbEpoch,
						body: { ...buildSayBody(body, id, snapshot.attachments), to: originActorId, ...(quiet ? { noInterrupt: true } : {}) } });
					let posted: { inboxSeq?: number } | undefined;
					try { posted = await post(curId); } catch (e) {
						if (!retry || ctrl.signal.aborted || !isCancelledSendError(e)) throw e;
						const nextId = createMutationId(`branch-${originActorId}`); clearLateEcho(curId);
						queue.untrackInflight(curId, snapshot.draftKey, ctrl); active.cmid = nextId; active.extra = { cmid: nextId, body }; queue.trackInflight(active);
						if (mountedRef.current) setOptimisticMsgs((p) => p.map((m) => (m.id === curId ? { ...m, id: nextId } : m)));
						curId = nextId; posted = await post(curId);
					}
					const confirmedAfterFetchSeq = streamFetchSeqRef.current;
					coldCache.invalidate(`rounds:${originActorId}`);
					if (mountedRef.current) {
						setOptimisticMsgs((prev) => prev.map((m) => (m.id === curId ? { ...m, pending: false, confirmedAfterFetchSeq } : m)));
						setAwaitingReplyByKey((prev) => ({ ...prev, [snapshot.draftKey]: { cmid: curId, since: Date.now(), inboxSeq: posted?.inboxSeq } }));
						if (draftKeyRef.current === snapshot.draftKey) setRefreshSeq((n) => n + 1);
					}
					return true;
				} catch (err) {
					if (ctrl.signal.aborted) return false;
					removeBranchPending(curId);
					if (isTerminalActorSayError(err)) {
						const followers = sendQueue.drainQueued(snapshot.draftKey);
						for (const f of followers) {
							removeBranchPending(f.entry.cmid);
							queue.untrackInflight(f.entry.cmid, f.entry.draftKey, f.entry.ctrl);
						}
						const rollbacks = new Set([curId, ...followers.map((f) => f.entry.cmid)]);
						if (mountedRef.current) setOptimisticMsgs((prev) => prev.filter((m) => !rollbacks.has(m.id)));
						restoreTerminatedSnapshots([snapshot, ...followers.map((f) => f.entry)], (q) => buildForwardedQuote(q, snapshot.draftKey));
						liveLane.settleActor(originActorId, "completed"); clearAwaitingKey(snapshot.draftKey); coldCache.invalidate(`rounds:${originActorId}`);
						const msg = `${originActorName} 已结束运行，未发送草稿与附件已保留，可一键转到${linkedIssueId ? `关联工单 ${linkedIssueId}` : "主对话"}继续追问。`;
						if (mountedRef.current && draftKeyRef.current === snapshot.draftKey) {
							const liveActor = actorRef.current.id === originActorId ? actorRef.current : null;
							const liveStatus = liveActor?.status ?? "exited";
							const liveDelegatedAt = liveActor && typeof liveActor.delegatedAt === "number" && liveActor.delegatedAt > 0 ? liveActor.delegatedAt : null;
							setTerminatedNotice({
								actorId: originActorId,
								sawTerminal: isTerminalActorStatus(liveStatus),
								sawNonRunning: liveStatus !== "running",
								delegatedAt: liveDelegatedAt,
								updatedAt: liveActor?.updatedAt ?? 0,
								message: msg,
							});
							setRefreshSeq((n) => n + 1);
						}
						showToast({ message: msg, tone: "warn" });
						return false;
					}
					if (mountedRef.current) setOptimisticMsgs((prev) => prev.filter((m) => m.id !== curId));
					const f = recoverFailedSend(snapshot, { cmid: curId, body }, err, "发送失败，草稿已保留"); watchLateEcho(f.extra, snapshot, f.restored, f); return false;
				} finally { queue.untrackInflight(curId, snapshot.draftKey, ctrl); }
			},
		};
		if (priority) sendQueue.enqueueFront(queued, retry); else sendQueue.enqueue(queued, retry);
	}, [actor.id, actorCtx.title, actorRef, actorRunning, buildForwardedQuote, clearAwaitingKey, clearLateEcho, draftKeyRef, enqueueBranchPending,
		linkedIssueId, liveLane, mountedRef, queue, recoverFailedSend, removeBranchPending, sendQueue, store, watchLateEcho]);

	const sendBlocked = pause.paused || (Boolean(stream.error) && stream.entries.length === 0);
	const retryStream = () => { coldCache.invalidate(`rounds:${actor.id}`); setRefreshSeq((n) => n + 1); };
	const send = (forceImmediate = false) => { const prep = sendBlocked ? null : prepareSend(`branch-${actor.id}`); if (prep) commitSend(prep.body, prep, prep.draftVersion, prep.cmid, Boolean(prep.reused), forceImmediate); };
	const jumpPending = useCallback((id: string) => jumpBranchPendingWith(id, (item) => {
		commitSend(item.body, item.snapshot, null, createMutationId(`branch-${actor.id}`), false, true, true);
	}), [actor.id, commitSend, jumpBranchPendingWith]);
	const handleRetryFailedSend = (cmid: string) => { const t = sendQueue.hasPending(draftKey) || sendBlocked ? null : takeRetryTarget(cmid, `branch-${actor.id}`); if (t) commitSend(t.extra.body, t.snapshot, null, t.extra.cmid, true); };
	const canStop = !pause.paused && (actorRunning || awaitingReplySince !== null || sending);
	const handleStop = () => {
		const originDraftKey = draftKey, clearOrigin = () => { if (mountedRef.current && waiting) setAwaitingReplyByKey(prev => prev[originDraftKey] === waiting ? withoutKey(prev, originDraftKey) : prev); };
		const throughInboxSeq = visibleEntries.reduce((max, e) => e.kind === "message" && e.from === "user" ? Math.max(max, resolveInboxMessageSeq(e)) : max, waiting?.inboxSeq ?? 0);
		void stopTurn({
			throughInboxSeq, cancelInflight: () => sendQueue.cancelActiveAndQueued(originDraftKey).map((i) => i.entry), actorId: actor.id, needsServerInterrupt: actorRunning || awaitingReplySince !== null, liveLane,
			onRollbackOptimistic: (cmid) => { removeBranchPending(cmid); rollbackOptimisticBranch(cmid); },
			onQueueCancelled: dismissPending, onInterrupted: clearOrigin, onNoActiveTurn: clearOrigin,
		});
	};

	const itemsHasLiveTurn = useMemo(() => showLiveTurn && items.some((it) => it.key === liveTurnKey || (liveTurnId !== null && it.kind === "steps" && it.trace.turnId === liveTurnId)), [showLiveTurn, items, liveTurnKey, liveTurnId]);
	const appendLiveTail = showLiveTurn && !itemsHasLiveTurn;
	if (appendLiveTail) {
		if (liveFirstSeenRef.current?.key !== liveTurnKey) liveFirstSeenRef.current = { key: liveTurnKey, ts: actor.activeTurnStartedAt || awaitingReplySince || (actorRunning && actor.updatedAt ? actor.updatedAt : Date.now()) };
	} else liveFirstSeenRef.current = null;
	const liveFallbackTs = actor.activeTurnStartedAt || liveFirstSeenRef.current?.ts || 0;
	const virtualItems = useMemo<StreamItem[]>(() => (appendLiveTail ? [...items, { kind: "live", key: liveTurnKey, at: liveFallbackTs || Date.now(), trace: parsedTurns.liveTurn }] : items), [items, appendLiveTail, liveTurnKey, liveFallbackTs, parsedTurns.liveTurn]);
	const renderedVirtualItems = useMemo(() => {
		if (!pendingBranchQueue.length) return virtualItems;
		const queuedIds = new Set(pendingBranchQueue.map(item => item.id));
		return virtualItems.filter(item => item.kind !== "message" || item.entry.from !== "user" ||
			item.entry.mail !== undefined || !queuedIds.has(item.entry.id));
	}, [pendingBranchQueue, virtualItems]);
	const [pendingQuote, setPendingQuote] = useState<string>();
	const quoteNav = useQuoteNavigation(draftKey, setPendingQuote);
	useEffect(() => {
		if (!pendingQuote) return;
		if (virtualItems.some(item => item.kind === "message" && matchesMessageId(item.entry, pendingQuote))) {
			composerProps.onJumpToQuote(pendingQuote);
			setPendingQuote(undefined);
		} else if (stream.loadOlder) stream.loadOlder();
		else if (!stream.loading) setPendingQuote(undefined);
	}, [pendingQuote, virtualItems, stream.loading, stream.loadOlder, composerProps.onJumpToQuote]);
	const quoteJumpTarget = useMemo(() => {
		if (!quoteJump) return null;
		const index = virtualItems.findIndex((it) => it.kind === "message" && matchesMessageId({ id: it.entry.id }, quoteJump.messageId));
		return index >= 0 ? { index, seq: quoteJump.seq } : null;
	}, [virtualItems, quoteJump]);

	const brief = items.find(it => it.kind === "message" && it.entry.mail === "delegate");
	const now = useMinuteNow(), delegatedLabel = formatLocalTime(actor.delegatedAt, now);
	const basisRef = formatWorkBasisRef(extractWorkBasis(actor));
	const failureLine = !pause.paused && !actorRunning && !isRootActor(actor) ? actorStatusLine(actor) : "";
	const failureDetail = actorReasonLabel(failureLine);
	const showContextCard = !isRootActor(actor) && Boolean(actorCtx.issueId || actorCtx.summary || actorCtx.modelLabel || actorCtx.branchLabel || basisRef || delegatedLabel);
	const [contextOpen, setContextOpen] = useState(() => typeof window === "undefined" || window.innerWidth >= 768);
	const [pageShell, setPageShell] = useState<HTMLElement | null>(null);
	const bindPage = useCallback((node: HTMLElement | null) => { sectionRef.current = node; setPageShell(node?.closest<HTMLElement>("[data-chat-page-shell]") ?? null); }, []);
	const [showChat, setShowChat] = useState(false);
	useEffect(() => { setShowChat(false); }, [activeArtifactTarget]);
	const targetDraftKey = linkedIssueId ? draftKeyForIssue(linkedIssueId) : draftKeyForThread();
	const openIssueTarget = useCallback((id: string) => {
		if (onOpenIssue) { onOpenIssue(id, issues?.map((i) => i.id)); return; }
		if (onRefClick) { onRefClick(id); return; }
		navigateSpaPath(formatAppLocation({ ...HOME_LOCATION, issueId: id }));
	}, [issues, onOpenIssue, onRefClick]);
	const openPrimaryIssue = () => { if (actorCtx.issueId) openIssueTarget(actorCtx.issueId); };
	const openContinuationTarget = useCallback(() => {
		if (linkedIssueId) { openIssueTarget(linkedIssueId); return; }
		if (onOpenMainChat) { onOpenMainChat(); return; }
		const mobile = typeof window !== "undefined" && window.innerWidth > 0 && window.innerWidth < 768;
		navigateSpaPath(formatAppLocation(mobile ? { ...HOME_LOCATION, tab: "chat" } : HOME_LOCATION));
	}, [linkedIssueId, onOpenMainChat, openIssueTarget]);
	const transferToContinuationTarget = useCallback((quoteOverride?: DraftQuote | null) => {
		const { text: sourceText, choices: sourceChoices, quote: sourceQuote } = readDraftState(draftKey);
		const currentFailures = queue.read().filter(f => f.snapshot.draftKey === draftKey);
		const separate = currentFailures.filter(f => f.restored.textMode === "separate");
		const uploadedAttachments = sanitizeAttachments([
			...separate.flatMap((f) => f.snapshot.attachments),
			...readDraftAttachments(draftKey),
		]);
		const hasSource = Boolean(currentFailures.length || sourceText || sourceQuote || uploadedAttachments.length);
		if (!hasSource && !quoteOverride) return;
		const targetState = readDraftState(targetDraftKey);
		const keepTargetQuote = quoteOverride === undefined || Boolean(targetState.text.trim());
		const segments: DraftSegment[] = [
			{ text: targetState.text, choices: targetState.choices, quote: keepTargetQuote ? targetState.quote : null },
			...separate.map((f) => ({
				text: f.snapshot.draftText,
				choices: f.snapshot.choices,
				quote: f.snapshot.quote ? buildForwardedQuote(f.snapshot.quote, targetDraftKey) : null,
			})),
		];
		if (quoteOverride !== undefined) {
			if (sourceText.trim() || sourceQuote) {
				segments.push({ text: sourceText, choices: sourceChoices, quote: sourceQuote ? buildForwardedQuote(sourceQuote, targetDraftKey) : null });
			}
			segments.push({ text: "", choices: [], quote: quoteOverride ? buildForwardedQuote(quoteOverride, targetDraftKey) : null });
		} else {
			segments.push({ text: sourceText, choices: sourceChoices, quote: sourceQuote ? buildForwardedQuote(sourceQuote, targetDraftKey) : null });
		}
		const merged = mergeDraftSegments(segments, targetDraftKey, "\n\n");
		if (merged.text || merged.quote || merged.choices.length > 0) {
			writeDraftState(targetDraftKey, { text: merged.text, choices: merged.choices, quote: merged.quote, ...(targetState.pending?.length ? { pending: targetState.pending } : {}) });
		}
		if (uploadedAttachments.length > 0) appendDraftAttachments(targetDraftKey, uploadedAttachments);
		if (hasSource) clearAllUnsent();
		showToast({ message: linkedIssueId ? `已转入关联工单 ${linkedIssueId} 草稿` : "已转入主对话草稿", tone: "ok" });
		openContinuationTarget();
	}, [buildForwardedQuote, clearAllUnsent, draftKey, linkedIssueId, openContinuationTarget, queue, targetDraftKey]);
	const handleQuoteEndedMessage = useCallback((next: DraftQuote) => { transferToContinuationTarget(next); }, [transferToContinuationTarget]);
	const handleContinueFromEnded = () => {
		if (!linkedIssueId && !readDraftState(targetDraftKey).quote) {
			let pick: Extract<BranchEntry, { kind: "message" }> | null = null;
			for (let i = visibleEntries.length - 1; i >= 0 && !pick; i--) {
				const e = visibleEntries[i]!;
				if (e.kind === "message" && e.from !== "user" && e.from !== "system" && e.from !== "hook" && hasQuotableText(e.text)) pick = e;
			}
			for (let i = visibleEntries.length - 1; i >= 0 && !pick; i--) {
				const e = visibleEntries[i]!;
				if (e.kind === "message" && hasQuotableText(e.text)) pick = e;
			}
			if (pick) writeDraftQuote(targetDraftKey, buildForwardedQuote({ scopeKey: targetDraftKey, sourceMessageId: pick.id, authorLabel: authorOf(pick.from), excerpt: makeQuoteExcerpt(extractCopyText({ text: pick.text })) }, targetDraftKey));
		}
		openContinuationTarget();
	};
	const handleRefClick = onRefClick ? (ref: string) => { if (resolveRefAction(ref)?.kind === "artifact") setShowChat(false); onRefClick(ref); } : undefined;
	const stillUploading = composerProps.attachments.some((a) => a.uploading);
	const hasEndedUnsent = Boolean(composerProps.draft || composerProps.quote || composerProps.attachments.length > 0 || separateFailures.length > 0);
	const endedCopyText = separateFailures.length === 0
		? (composerProps.draft || composerProps.quote?.excerpt || "")
		: [...separateFailures.map((f) => f.snapshot.draftText || f.snapshot.quote?.excerpt || ""), composerProps.draft || composerProps.quote?.excerpt || ""].filter(Boolean).join("\n\n");
	const renderEndedAttachments = (list: readonly (DraftAttachment | ComposerAttachment)[]) => (
		<div data-ended-attachments="" className="flex flex-wrap gap-1.5">
			{list.map((att) =>
				att.url && !("uploading" in att && att.uploading) ?
					<a
						key={att.id} href={resolveApiUrl(att.url)} target="_blank" rel="noopener noreferrer" download={att.name} data-ended-attachment={att.id}
						className="inline-flex max-w-[220px] items-center gap-1 rounded-[6px] border border-rule bg-sheet px-2 py-0.5 text-[11.5px] text-ink-2 transition-colors hover:border-edge hover:text-ink">
						<Paperclip className="size-3 shrink-0 text-muted" aria-hidden="true" /><span title={att.name} className="truncate">{att.name}</span>
					</a>
				: <span key={att.id} data-ended-attachment={att.id} className="inline-flex max-w-[220px] items-center gap-1 rounded-[6px] border border-rule bg-sheet px-2 py-0.5 text-[11.5px] text-ink-2"
					><Paperclip className="size-3 shrink-0 text-muted" aria-hidden="true" /><span title={att.name} className="truncate">{att.name}</span></span>)}
		</div>
	);

	return (
		<section ref={bindPage} onClickCapture={quoteNav.capture} tabIndex={-1} aria-label={`${actorCtx.title} 对话`} data-branch-conversation={actor.id} data-chat-centered={centered ? "true" : "false"} className="flex h-full min-h-0 flex-col overflow-hidden outline-none">
			{/* Keep the switch outside the chat column, which is hidden during narrow previews. */}
			{pageShell && activeArtifactTarget && createPortal(
				<nav aria-label="分支视图" data-branch-view={showChat ? "chat" : "artifact"} data-touch-compact="" className="order-first flex shrink-0 justify-center gap-1 border-b border-rule bg-well py-1 lg:hidden">
					<Button size="sm" variant={showChat ? "secondary" : "ghost"} aria-pressed={showChat} onClick={() => setShowChat(true)}>对话</Button>
					<Button size="sm" variant={showChat ? "ghost" : "secondary"} aria-pressed={!showChat} onClick={() => setShowChat(false)}>交付物</Button>
				</nav>, pageShell,
			)}
			<header data-touch-compact="" className="flex min-h-14 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-rule px-3.5 py-2 max-md:h-12 max-md:min-h-12 max-md:flex-nowrap max-md:px-2.5 max-md:py-0">
				<div className="flex min-w-0 flex-[1_1_248px] items-center gap-2 max-md:basis-0 max-md:gap-1">
					{onBack && <Button size="icon" variant="ghost" onClick={onBack} aria-label="返回" title="返回" data-chat-back="" className="-ml-1 size-8 shrink-0 text-muted md:hidden"><ArrowLeft className="size-4" aria-hidden="true" /></Button>}
					{headerLeading}
					<div className="flex min-w-0 flex-1 items-center gap-1.5">
						{editingName ? <div className="flex min-w-0 flex-1 items-center gap-1">
							<input
								ref={renameInputRef} type="text" maxLength={120} value={nameDraft} onChange={(e) => setNameDraft(e.target.value)} onKeyDown={handleRenameKeyDown}
								{...renameIme.props} onBlur={(e) => { renameIme.props.onBlur(); void commitRename(!e.relatedTarget); }} aria-label="重命名对话" data-branch-rename-input=""
								className="h-7 min-w-0 flex-1 max-w-[260px] rounded-sm border border-input-focus bg-input-surface px-2 text-meta font-semibold text-ink focus:outline-none" />
							<button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => void commitRename(true)} aria-label="保存名称" className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-ok hover:bg-hover max-md:size-7"><Check className="size-3.5" aria-hidden="true" /></button>
							<button type="button" onMouseDown={(e) => e.preventDefault()} onClick={cancelRename} aria-label="取消重命名" className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted hover:bg-hover hover:text-ink max-md:size-7"><X className="size-3.5" aria-hidden="true" /></button>
						</div> : <>
							<span data-branch-title={actor.id} onDoubleClick={() => { if (onRenameActor) startRename(); }} title={onRenameActor ? `${actorCtx.title}（双击可重命名）` : actorCtx.title} className="truncate text-meta font-semibold text-ink">{actorCtx.title}</span>
							{onRenameActor &&
								<button
									ref={renameTriggerRef} type="button" aria-disabled={savingName || undefined} data-branch-rename-trigger={actor.id} aria-label="重命名对话" title="重命名显示名称" onClick={startRename}
									className={`inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-faint transition-colors hover:bg-hover hover:text-ink max-md:size-7 max-md:text-muted ${savingName ? "pointer-events-none opacity-50" : ""}`}
								><Pencil className="size-3" aria-hidden="true" /></button>}
							{status && <Badge tone={status.tone} pulse={actorRunning}>{status.label}</Badge>}
							{!showContextCard && actorCtx.modelLabel && <span data-branch-model={actorCtx.modelLabel} title={actorCtx.modelLabel} className="hidden max-w-[40%] truncate rounded-[5px] bg-well px-1.5 py-0.5 text-[11px] font-medium text-muted sm:inline-block">{actorCtx.modelLabel}</span>}
						</>}
					</div>
				</div>
				<div className={`flex shrink-0 items-center gap-1.5 ${editingName ? "max-sm:hidden" : ""}`}>
					{brief && <button type="button" aria-label="查看任务指令" className="shrink-0 whitespace-nowrap text-caption font-medium text-accent hover:underline" onClick={() => composerProps.onJumpToQuote(brief.key)}><span className="max-sm:hidden">查看任务</span>指令</button>}
					<a
						href={resolveApiUrl(`/traces?actor=${encodeURIComponent(actor.id)}`)} target="_blank" rel="noreferrer"
						data-branch-traces="" aria-label="查看完整轨迹" title="查看完整轨迹"
						className="inline-flex h-7 shrink-0 items-center gap-1 rounded-sm px-1.5 text-caption text-muted transition-colors hover:bg-hover hover:text-ink"
					><Activity className="size-3.5" aria-hidden="true" /><span className="max-sm:hidden">查看完整轨迹</span></a>
					{showContextCard &&
						<button
							type="button" data-branch-context-toggle="" aria-expanded={contextOpen} aria-label={contextOpen ? "收起分支信息" : "展开分支信息"} title={contextOpen ? "收起分支信息" : "展开分支信息"}
							onClick={() => setContextOpen((v) => !v)}
							className="inline-flex h-7 shrink-0 items-center gap-1 rounded-sm px-1.5 text-caption text-muted transition-colors hover:bg-hover hover:text-ink">
							<span className={actorCtx.issueId ? "font-mono text-[11px] num-tabular" : ""}>{actorCtx.issueId ?? "信息"}</span>
							<ChevronDown className={`size-3.5 shrink-0 transition-transform ${contextOpen ? "rotate-180" : ""}`} aria-hidden="true" />
						</button>}
					{headerTrailing}
				</div>
			</header>
			{headerExtra}
			{!ended && pause.paused && <BranchRecovery key={`${actor.id}:${pause.reason}`} actor={actor} pause={pause} />}
			{/^\[(?:turn_failed(?:_exhausted)?|circuit_open|fatal_4xx|model_404)\b/.test(failureLine) && <div role="alert" className="shrink-0 break-words border-b border-rule px-4 py-2 text-caption text-danger">派活失败{failureDetail && ` · ${failureDetail}`}</div>}
			{showContextCard && contextOpen &&
				<div data-branch-context-card={actor.id} className="shrink-0 border-b border-rule bg-well/35 px-4 py-2.5 max-md:max-h-[38vh] max-md:overflow-y-auto max-md:px-3 max-md:py-2">
					<div className={`${centered ? "mx-auto w-full max-w-[768px]" : "w-full"} space-y-1.5`}>
						{actorCtx.issueId &&
							<button type="button" data-branch-issue-card={actorCtx.issueId} onClick={openPrimaryIssue} className={`group flex w-full min-w-0 items-center justify-between gap-2 rounded-[8px] border border-rule bg-sheet px-3 py-2 text-left transition-colors hover:border-edge hover:bg-hover ${issueCardHiddenClass ?? ""}`}>
								<span className="flex min-w-0 flex-1 items-center gap-2">
									<span className="shrink-0 rounded-[5px] border border-rule bg-well px-1.5 py-0.5 font-mono text-[11px] font-medium text-accent num-tabular">{actorCtx.issueId}</span>
									<span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{actorCtx.issueTitle || `关联工单 ${actorCtx.issueId}`}</span>
								</span>
								<ArrowUpRight className="size-3.5 shrink-0 text-faint transition-colors group-hover:text-ink" aria-hidden="true" />
							</button>}
						{actorCtx.summary && actorCtx.summary !== actorCtx.issueTitle && <p data-branch-task-summary="" className="line-clamp-2 text-caption leading-snug text-ink-2">{actorCtx.summary}</p>}
						<div className="flex flex-wrap items-center gap-2 text-[11.5px] text-muted num-tabular">
							{actorCtx.modelLabel && <span data-branch-context-model="" className="inline-flex items-center gap-1 rounded-[5px] bg-well px-1.5 py-0.5"><Cpu className="size-3 text-faint" aria-hidden="true" /><span>{actorCtx.modelLabel}</span></span>}
							{actorCtx.branchLabel && <span data-branch-worktree="" className="inline-flex max-w-[260px] items-center gap-1 rounded-[5px] bg-well px-1.5 py-0.5 font-mono text-[11px]"><GitBranch className="size-3 shrink-0 text-faint" aria-hidden="true" /><span className="truncate">{actorCtx.branchLabel}</span></span>}
							{basisRef && basisRef !== actorCtx.branchLabel && <span data-branch-basis-ref="" className="rounded-[5px] bg-well px-1.5 py-0.5 font-mono text-[11px]">基于 {basisRef}</span>}
							{delegatedLabel && <span data-branch-delegated-at={actor.delegatedAt!} title={`当前工单委派时间：${formatShortMonthDayTime(actor.delegatedAt!, now)}`} className="text-faint">委派于 {delegatedLabel}</span>}
							{actor.updatedAt > 0 && <span className="text-faint">更新于 {formatRelativeTime(actor.updatedAt, now)}</span>}
						</div>
						{(actorCtx.branchLabel || basisRef) && <p data-branch-basis-hint="" className="text-[11px] leading-snug text-faint">独立分支基于派发时已提交版本启动，不含编辑器未提交改动，也不会随你后续本地保存变化。</p>}
					</div>
				</div>}
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
				{stream.error && virtualItems.length > 0 &&
					<div role="alert" data-branch-stream-error="" className="flex shrink-0 items-center justify-between gap-2 border-b border-danger-edge bg-danger-surface px-4 py-1.5 text-caption text-danger-ink">
						<span className="min-w-0 flex-1 truncate">对话记录暂时无法加载</span>
						<button type="button" data-branch-retry="" onClick={retryStream} className="inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-danger-edge bg-sheet px-2 py-0.5 text-[11.5px] font-medium text-danger-ink transition-colors hover:opacity-85"><RefreshCw className="size-3" aria-hidden="true" />重试</button>
					</div>}
				<VirtualList items={renderedVirtualItems} getKey={(item) => item.key} estimateSize={88} stickToBottom jumpTarget={quoteJumpTarget}
					scrollKey={`branch:${actor.id}`} persistScroll="anchor" loadingHistory={stream.loading} jumpToBottomRef={jumpToBottomRef} preservePrependAnchor
					onReachTop={stream.loadOlder}
					topSlot={stream.loadOlder && <div className="flex justify-center"><Button size="sm" variant="ghost" data-branch-load-older="" onClick={stream.loadOlder}>加载更早消息</Button></div>}
					getReplyId={item => item.kind === "message" && !item.entry.mail && item.entry.from === actor.id ? item.entry.id : undefined}
					scrollClassName="pt-1 pb-4" contentClassName={centered ? "mx-auto w-full max-w-[768px]" : undefined}
					empty={
						<div className="flex max-w-[300px] flex-col items-center gap-2 px-6 text-center">
							<span className="inline-flex size-10 items-center justify-center rounded-pill bg-well text-faint"><MessagesSquare className="size-5" aria-hidden="true" /></span>
							<p className="text-meta font-medium text-ink-2">{stream.loading ? "正在载入对话记录…" : stream.error ? "对话记录暂时无法加载" : "暂无对话记录"}</p>
							{stream.error && !stream.loading && <Button size="sm" variant="secondary" data-branch-retry="" onClick={retryStream}><RefreshCw className="size-3.5" aria-hidden="true" />重试</Button>}
						</div>}
					renderItem={(item, index) => {
						const dayLabel = item.kind === "live" ? "" : formatDayLabel(item.at, now, virtualItems[index - 1]?.at);
						return <>
							{dayLabel && <MessageDivider label={dayLabel} />}
							{item.kind === "live" || item.kind === "steps" ? (
								<article data-live-stream-tail={item.kind === "live" ? "" : undefined} data-row-key={item.kind === "live" ? item.key : undefined} data-branch-steps={item.kind === "steps" ? item.trace.steps.length : undefined} className={`${item.kind === "live" ? "space-y-1.5 px-4 pt-1 pb-2" : "px-4 py-1"} group`}>
									<div className="flex items-start gap-1">
									<Suspense fallback={null}><TurnTraceBlock className="min-w-0 flex-1" live={item.kind === "live"} trace={item.trace} actorId={actor.id} actorName={actorCtx.title}
										loadSteps={turnStepsLoader(item.trace, store.dbEpoch, actor.id)}
										statusLine={item.kind === "live" ? sanitizeLiveTurnStatusLine(actorStatusLine(actor as { statusLine?: unknown })) : undefined} fallbackTs={item.kind === "live" ? liveFallbackTs : 0} rowKey={item.key}
										open={item.kind === "live" && items.length === 0 ? !collapsedLiveTraces.has(item.key) : openTraces.has(item.key)}
										onToggle={() => { if (item.kind === "live" && items.length === 0) setCollapsedLiveTraces((prev) => toggleSetItem(prev, item.key)); else toggleTrace(item.key); }}
										openGroups={openTraceGroups.get(item.key)} onToggleGroup={(gid) => toggleTraceGroup(item.key, gid)}
										openSteps={openTraceSteps.get(item.key)} onToggleStep={(sid) => toggleTraceStep(item.key, sid)} /></Suspense>
									{item.kind === "steps" && (() => {
										const ref = item.trace.stepSummary?.ref;
										const params = new URLSearchParams({ actor: actor.id });
										if (ref) params.set("messageId", ref);
										else if (item.trace.turnId) params.set("turn", item.trace.turnId);
										return <a
											href={resolveApiUrl(`/traces?${params.toString()}`)} target="_blank" rel="noreferrer"
											data-step-turn-trace="" aria-label="看轨迹" title="看轨迹"
											className="inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-muted opacity-0 transition-opacity hover:bg-hover hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 max-md:opacity-100"
										><Activity className="size-[15px]" aria-hidden="true" /></a>;
									})()}
									</div>
								</article>
							) :
								<BranchMessageRow
									entry={item.entry} now={now} pending={item.pending} author={authorOf(item.entry.from)} highlighted={matchesMessageId({ id: item.entry.id }, highlightedMsgId)} draftKey={draftKey}
									onEditResend={ended ? undefined : () => { appendRevision(draftKey, item.entry); textareaRef.current?.focus(); }}
									issueId={linkedIssueId} actorId={actor.id} store={store} onQuote={ended ? handleQuoteEndedMessage : handleQuoteMessage} onRefClick={handleRefClick} activeArtifactTarget={activeArtifactTarget} />}
						</>;
					}} />
			</div>
			{ended ? <footer className="shrink-0 border-t border-rule px-4 py-3 text-caption text-muted">
				<div className={centered ? "mx-auto w-full max-w-[768px]" : "w-full"}>
					<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
						<span>此对话已结束，当前为只读模式。</span>
						<button type="button" data-ended-continue="" className="font-medium text-accent hover:underline" onClick={handleContinueFromEnded}>{linkedIssueId ? `前往关联工单继续追问 · ${linkedIssueId}` : "转到主对话继续追问"}</button>
					</div>
					{activeTerminatedNotice && <p role="status" data-ended-race-notice="" className="mt-1.5 text-warn-ink">{activeTerminatedNotice.message}</p>}
					{hasEndedUnsent &&
						<div data-ended-unsent="" className="mt-2 space-y-1.5 rounded-lg border border-rule bg-well/40 px-3 py-2">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<span className="font-medium text-ink-2">未发送草稿</span>
								<div className="flex flex-wrap items-center gap-2">
									<Button size="sm" variant="primary" data-ended-draft-transfer="" disabled={stillUploading} title={stillUploading ? "附件正在上传，请稍候" : undefined} onClick={() => transferToContinuationTarget()}>{linkedIssueId ? "带草稿转到关联工单" : "带草稿转到主对话"}</Button>
									{Boolean(endedCopyText) && <button type="button" data-ended-draft-copy="" onClick={() => void copyEndedDraft(endedCopyText)} className="text-accent hover:underline">{endedCopyState === "copied" ? "已复制" : "复制"}</button>}
									<button type="button" data-ended-draft-clear="" onClick={clearAllUnsent} className="text-muted hover:text-ink hover:underline">清空</button>
								</div>
							</div>
							{separateFailures.map((f) => (
								<div key={f.extra.cmid} data-ended-failed-send={f.extra.cmid} className="space-y-1.5 rounded-[8px] border border-danger-edge bg-danger-surface px-2.5 py-2">
									<div className="flex items-center justify-between gap-2 text-[11.5px] text-danger-ink">
										<span className="min-w-0 flex-1 truncate font-medium">{f.message}</span>
										<button type="button" data-ended-failed-dismiss={f.extra.cmid} onClick={() => { clearLateEcho(f.extra.cmid); queue.replace(f); }} className="shrink-0 text-muted hover:text-ink hover:underline">移除</button>
									</div>
									{f.snapshot.quote &&
										<button
											type="button" data-quote-strip="" data-quote-jump={f.snapshot.quote.sourceMessageId} onClick={() => quoteNav.open(f.snapshot.quote!)}
											className="block w-full rounded-md bg-accent-surface px-2 py-1 text-left transition-opacity hover:opacity-80">
											<span className="block text-[11.5px] font-medium text-ink-2">{f.snapshot.quote.authorLabel}</span>
											<span className="line-clamp-2 text-[12px] text-muted">{f.snapshot.quote.excerpt}</span>
										</button>}
									{f.snapshot.attachments.length > 0 && renderEndedAttachments(f.snapshot.attachments)}
									{f.snapshot.draftText && <p data-ended-failed-draft="" className="max-h-32 overflow-auto whitespace-pre-wrap text-meta text-ink [overflow-wrap:anywhere]">{f.snapshot.draftText}</p>}
								</div>
							))}
							{composerProps.quote &&
								<button
									type="button" data-quote-strip="" data-quote-jump={composerProps.quote.sourceMessageId} onClick={() => quoteNav.open(composerProps.quote!)}
									className="block w-full rounded-md bg-accent-surface px-2 py-1 text-left transition-opacity hover:opacity-80">
									<span className="block text-[11.5px] font-medium text-ink-2">{composerProps.quote.authorLabel}</span>
									<span className="line-clamp-2 text-[12px] text-muted">{composerProps.quote.excerpt}</span>
								</button>}
							{composerProps.attachments.length > 0 && renderEndedAttachments(composerProps.attachments)}
							{composerProps.draft && <p data-ended-draft="" className="max-h-32 overflow-auto whitespace-pre-wrap text-meta text-ink [overflow-wrap:anywhere]">{composerProps.draft}</p>}
						</div>}
				</div>
			</footer> :
				<ChatComposer {...composerProps} issueTag={null} onRetrySend={handleRetryFailedSend} sending={sending} sendDisabled={sendBlocked} canStop={canStop} onStop={handleStop}
					onJumpToQuote={setPendingQuote} pendingUndo={null} pendingQueue={pendingBranchQueue} onRecallPending={recallPending} onJumpPending={jumpPending} onSendImmediate={() => send(true)} centered={centered} placeholder={`给 ${actorCtx.title} 发消息…`} onSend={send} onUndo={() => {}} />}
		</section>
	);
}
