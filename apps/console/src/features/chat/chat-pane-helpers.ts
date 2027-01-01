import type { LiveEvent, WireActor, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { useEffect, useEffectEvent, useRef, type MouseEvent } from "react";
import { formatAppLocation, HOME_LOCATION } from "@/core/state/app-route.ts";
import { parseQuoteAnchor, quoteAnchor, type QuoteTarget } from "@/core/state/draft-quote.ts";
import { draftKeyForThread, draftKeyForIssue } from "@/core/state/drafts.ts";
import { isAuthRequiredHoldReason, isRootActor, isRootActorId } from "@/core/state/actor-label.ts";
import { isClosedIssue, resolveInboxMessageSeq, resolveResponsibleActorId } from "@/core/state/issue-classify.ts";
import { isInactiveTurnStatus, normalizeTraceIssueId, scanLiveTurn, scopeLiveTurn } from "@/core/state/turn-trace.ts";
import { positiveInt } from "@/core/state/utils.ts";
import { selectChatLiveState } from "@/data/issue-feeds.ts";
import { issueInboxSeq } from "@/data/sync-store.ts";
import { isAssistantReply, isMessageInIssueThread } from "@/data/issue-replies.ts";
import { isTurnTerminalAlert } from "@/data/sync-store-normalizers.ts";
import type { ChatSendPayload, DraftSendSnapshot, SlowSend } from "./chat-helpers.ts";

export type ChatRetryExtra = { payload: ChatSendPayload; cmid: string };
export type SentMessage = {
	cmid: string;
	inboxSeq?: number;
	sentAt: number;
	seenTerminalIds: ReadonlySet<string>;
	snapshot: DraftSendSnapshot;
};
export type AwaitingReplyMeta = SentMessage & {
	actorId?: string;
	issueId: string | null;
	wasRunningAtSend: boolean;
	sawRunningAfterIdle: boolean;
};

export const SLOW_SEND_MS = 10_000;
export const INTERRUPT_RESTART_WINDOW_MS = 10_000;
export const AWAITING_NO_TURN_TIMEOUT_MS = 2_500;

export function navigateSpaPath(targetPath: string) {
	if (typeof window === "undefined" || window.location.pathname + window.location.search === targetPath) return;
	window.history.pushState(null, "", targetPath);
	window.dispatchEvent(new PopStateEvent("popstate"));
}

/** Switch the dock locally when possible. A route change carries the target until the source pane mounts. */
export function useQuoteNavigation(key: string, jump: (id: string, seq?: number) => void, dockIssue?: string | null, selectTab?: (tab: "issue" | "main") => void) {
	const pending = useRef<QuoteTarget | null>(null);
	const reveal = useEffectEvent(jump);
	useEffect(() => {
		const target = pending.current ?? parseQuoteAnchor(window.location.hash);
		if (target?.sourceScopeKey !== key) return;
		if (!pending.current) window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
		pending.current = null;
		reveal(target.sourceMessageId, target.sourceSeq);
	}, [key]);
	const open = (target: QuoteTarget) => {
		const source = target.sourceScopeKey;
		if (!source || source === key) return jump(target.sourceMessageId, target.sourceSeq);
		const main = source === draftKeyForThread();
		if (dockIssue && selectTab && (main || source === draftKeyForIssue(dockIssue))) {
			pending.current = target;
			selectTab(main ? "main" : "issue");
			return;
		}
		const hash = quoteAnchor(target, key);
		if (!hash) return;
		const path = main ? formatAppLocation({ ...HOME_LOCATION, tab: "chat" })
			: source.startsWith(draftKeyForIssue("")) ? formatAppLocation({ ...HOME_LOCATION, issueId: source.slice(draftKeyForIssue("").length) })
			: formatAppLocation({ ...HOME_LOCATION, tab: "conversations", actorId: source.slice(draftKeyForThread("actor:").length) });
		navigateSpaPath(path + hash);
	};
	const capture = (event: MouseEvent) => {
		const link = event.target instanceof Element && event.target.closest("blockquote a[href^='#message-']");
		const target = link && parseQuoteAnchor(link.getAttribute("href")!);
		if (target) { event.preventDefault(); open(target); }
	};
	return { open, capture };
}

const INACTIVE_ACTOR_STATUSES = new Set(["stopped", "exited", "killed", "closed", "terminated", "dead"]);
const AUTH_ERROR_RE = /认证失败|未登录|登录已失效|鉴权|invalid[_\s-]?api[_\s-]?key|\b401\b/i;
const MODEL_PERMISSION_ERROR_RE = /model_access_denied|permission_(?:error|denied)|当前密钥无权调用所选模型|无权(?:访问|调用).*模型|\b403\b/i;

export const isInactiveActor = (actor: { status?: string | null } | null | undefined): boolean =>
	Boolean(actor && INACTIVE_ACTOR_STATUSES.has((actor.status ?? "").trim().toLowerCase()));

export const sanitizeChatExtra = (raw: unknown): ChatRetryExtra | null => {
	const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
	const p = r?.payload as Record<string, unknown> | undefined;
	if (!r || typeof r.cmid !== "string" || !r.cmid || !p || typeof p.body !== "string" || p.clientMutationId !== r.cmid || typeof p.threadId !== "string" || p.kind !== "message" || (p.issueId !== null && typeof p.issueId !== "string")) return null;
	const seqs = Array.isArray(p.seenRequestSeqs) ? p.seenRequestSeqs.filter((n): n is number => typeof n === "number" && Number.isFinite(n)) : undefined;
	return {
		cmid: r.cmid,
		payload: {
			body: p.body,
			issueId: p.issueId,
			threadId: p.threadId,
			clientMutationId: r.cmid,
			kind: "message",
			...(seqs ? { seenRequestSeqs: seqs } : {}),
			...(p.route === "root" ? { route: "root" } : {}),
			...(p.noInterrupt === true ? { noInterrupt: true } : {}),
		},
	};
};

export const threadMessages = (messages: readonly WireMessage[], issueId: string | null): WireMessage[] =>
	issueId ? messages.filter((m) => isMessageInIssueThread(m, issueId)) : messages.filter((m) => !m.issueId && (!m.threadId || m.threadId === "main"));

export const formatSlowSendPreview = (item: SlowSend): string =>
	([item.draftText.trim(), ...item.attachments.map((a) => a.name.trim())].filter(Boolean).join(" · ") || item.payload.body.trim() || (item.quote?.excerpt ? `回复「${item.quote.excerpt.trim()}」` : "")).replace(/\s+/g, " ").trim();

export function resolveChatTargetActor(params: {
	activeIssueId: string | null;
	liveActorId: string | undefined;
	resolvedIssue: WireIssueSummary | null;
	rootActor: WireActor | null;
	actorsMap: ReadonlyMap<string, WireActor>;
}): { effectiveLiveActorId: string | undefined; targetActor: WireActor | null; isNonRootActorTarget: boolean } {
	const { activeIssueId, liveActorId, resolvedIssue, rootActor, actorsMap } = params;
	const activeRootId = rootActor && !isInactiveActor(rootActor) ? rootActor.id : undefined;
	const rawResponsibleId = resolveResponsibleActorId(resolvedIssue, actorsMap, rootActor?.id);
	const resolvedResponsibleActorId = rawResponsibleId && isInactiveActor(actorsMap.get(rawResponsibleId)) ? activeRootId : rawResponsibleId;
	const candidateLiveId = liveActorId ?? (activeIssueId ? resolvedResponsibleActorId : rootActor?.id) ?? undefined;
	const effectiveLiveActorId = activeIssueId && candidateLiveId && isInactiveActor(actorsMap.get(candidateLiveId)) ? activeRootId : candidateLiveId;
	const targetActor = effectiveLiveActorId ? (actorsMap.get(effectiveLiveActorId) ?? null) : null;
	const isNonRootActorTarget = Boolean(
		activeIssueId &&
			(targetActor
				? !isRootActor(targetActor) && targetActor.kind !== "user" && targetActor.kind !== "system"
				: effectiveLiveActorId && !isRootActorId(effectiveLiveActorId) && effectiveLiveActorId !== rootActor?.id),
	);
	return { effectiveLiveActorId, targetActor, isNonRootActorTarget };
}

export function computeClosedReadBounds(params: {
	issueUpdatedAt: number | undefined;
	artifactTabs: readonly { updatedAt?: number | null }[] | undefined;
	historyIssueUpdatedAt: number;
	historyMaxArtifactUpdatedAt: number;
	visibleMessages: readonly WireMessage[];
	closedRepliesLoadedOk: boolean;
	railLastActivityAt: number | undefined;
}): { maxSeq: number; maxAt: number } {
	let maxSeq = 0;
	let maxAt = Math.max(params.issueUpdatedAt ?? 0, params.historyIssueUpdatedAt, params.historyMaxArtifactUpdatedAt);
	for (const tab of params.artifactTabs ?? []) {
		if (typeof tab.updatedAt === "number" && Number.isFinite(tab.updatedAt) && tab.updatedAt > maxAt) {
			maxAt = tab.updatedAt;
		}
	}
	for (const m of params.visibleMessages) {
		if (m.pending || String(m.id ?? "").startsWith("opt:")) continue;
		const seq = resolveInboxMessageSeq(m);
		if (seq > maxSeq) maxSeq = seq;
		const hasServerSeq = seq > 0 || (typeof m.seq === "number" && Number.isFinite(m.seq) && m.seq > 0);
		if (hasServerSeq && typeof m.createdAt === "number" && Number.isFinite(m.createdAt) && m.createdAt > maxAt) {
			maxAt = m.createdAt;
		}
	}
	if (maxAt === 0 && params.closedRepliesLoadedOk && params.railLastActivityAt) {
		maxAt = params.railLastActivityAt;
	}
	return { maxSeq, maxAt };
}

export function buildClosedReadPayload(lastReadSeq: number, maxAt: number): { lastReadSeq: number; lastReadAt?: number; clearManualUnread: false } {
	return {
		lastReadSeq,
		...(maxAt > 0 ? { lastReadAt: maxAt } : {}),
		clearManualUnread: false,
	};
}

export function computeStreamingReplyText(params: {
	liveEvents: readonly LiveEvent[];
	activeIssueId: string | null;
	targetActorPaused: boolean;
	resolvedIssue: WireIssueSummary | null;
	visibleMessages: readonly WireMessage[];
	targetActorRunning: boolean;
	awaitingReplySince: number | null;
	scopedActorRunning: boolean;
	targetActorKind: string | undefined;
}): string {
	const { liveEvents, activeIssueId, targetActorPaused, resolvedIssue, visibleMessages, targetActorRunning, awaitingReplySince, scopedActorRunning, targetActorKind } = params;
	if (!liveEvents.length || targetActorPaused || isClosedIssue(resolvedIssue)) return "";
	const scope = normalizeTraceIssueId(activeIssueId);
	const turn = scanLiveTurn(liveEvents), lt = scopeLiveTurn(turn, scope);
	if (!lt) return "";
	if (visibleMessages.some((m) => !m.pending && m.role !== "user" && m.role !== "system" && ((lt.turnId && m.meta?.turnId === lt.turnId) || m.createdAt >= lt.startedAt))) return "";
	if (!selectChatLiveState({ messages: visibleMessages, liveTurn: lt, actorRunning: targetActorRunning, actorPaused: false, awaitingReplySince, workerRunning: Boolean(scope && scopedActorRunning && targetActorKind === "worker") }).active) return "";
	const chunks: string[] = [];
	for (let i = liveEvents.length - 1; i >= 0; i--) {
		const e = liveEvents[i]!;
		if ((e.kind === "status" && isInactiveTurnStatus(e.text)) || (lt.turnId && e.turnId && e.turnId !== lt.turnId)) break;
		if (e.kind !== "token" || e.meta?.channel !== "reply" || !e.text) continue;
		const destination = e.meta.issueId === undefined ? turn?.issueId : normalizeTraceIssueId(e.meta.issueId);
		if (destination === scope) chunks.push(e.text);
	}
	return chunks.reverse().join("");
}

// In main chat, an unrelated turn can still post before the first inbox echo.
// An acknowledged issue comment belongs in the thread once a later reply arrives.
export function isQueuedMessageSettled(visibleMessages: readonly WireMessage[], id: string): boolean {
	const sent = visibleMessages.find(m => m.role === "user" && m.clientMutationId === id);
	if (!sent || sent.pending) return false;
	const receipt = sent.receipt;
	// Once the coordinator has woken the message it is no longer waiting in the
	// send tray, even while the turn is still producing its reply.
	if (receipt?.failed || receipt?.wokenAt || receipt?.readAt || receipt?.repliedAt) return true;
	const issueId = sent.issueId, seq = issueInboxSeq(sent);
	return !!issueId && seq > 0 && visibleMessages.some(m => isMessageInIssueThread(m, issueId) && isAssistantReply(m) && resolveInboxMessageSeq(m) > seq);
}

export function findSettledAwaitingKeys(params: {
	awaitingReplyByKey: Record<string, number>;
	awaitMetaByKey: ReadonlyMap<string, AwaitingReplyMeta>;
	draftKey: string;
	visibleMessages: readonly WireMessage[];
	messagesProp: readonly WireMessage[] | undefined;
	getStoreThreadMessages: (threadId: string) => readonly WireMessage[];
	runningActorIds: ReadonlySet<string>;
}): string[] {
	const { awaitingReplyByKey, awaitMetaByKey, draftKey, visibleMessages, messagesProp, getStoreThreadMessages, runningActorIds } = params;
	const toClear: string[] = [];
	for (const key of Object.keys(awaitingReplyByKey)) {
		const since = awaitingReplyByKey[key];
		if (!since) continue;
		const meta = awaitMetaByKey.get(key);
		const candidates = key === draftKey ? visibleMessages : meta ? (messagesProp ? threadMessages(messagesProp, meta.issueId) : getStoreThreadMessages(meta.issueId ? `issue:${meta.issueId}` : "main")) : [];
		const sentAt = meta?.sentAt ?? since;
		const sentUser =
			candidates.find((m) => m.role === "user" && !m.pending && !m.id.startsWith("opt:") && ((meta?.cmid && m.clientMutationId === meta.cmid) || (meta?.inboxSeq !== undefined && resolveInboxMessageSeq(m) === meta.inboxSeq))) ??
			candidates.find((m) => m.role === "user" && !m.pending && !m.id.startsWith("opt:") && !meta?.seenTerminalIds.has(m.id) && m.createdAt >= sentAt && (!meta?.cmid || !m.clientMutationId || m.clientMutationId === meta.cmid));
		const sentInboxSeq = meta?.inboxSeq ?? (sentUser ? resolveInboxMessageSeq(sentUser) || undefined : undefined);
		const floorTs = sentUser ? Math.min(sentAt, sentUser.createdAt) : sentAt;
		const isAfterSend = (m: WireMessage): boolean => {
			if (meta?.seenTerminalIds.has(m.id)) return false;
			const mInboxSeq = resolveInboxMessageSeq(m);
			return sentInboxSeq !== undefined && mInboxSeq > 0 ? mInboxSeq > sentInboxSeq : m.createdAt >= floorTs;
		};
		const actorRunning = Boolean(meta?.actorId && runningActorIds.has(meta.actorId));
		const inHandoff = Boolean(meta?.wasRunningAtSend && !meta.sawRunningAfterIdle && Date.now() - since < INTERRUPT_RESTART_WINDOW_MS);
		const userSettled = Boolean(sentUser?.receipt && (sentUser.receipt.failed || sentUser.receipt.repliedAt || (sentUser.receipt.readAt && !actorRunning && !inHandoff)));
		if (userSettled || candidates.some((m) => !m.pending && ((m.role !== "user" && m.role !== "system") || isTurnTerminalAlert(m)) && isAfterSend(m))) toClear.push(key);
	}
	return toClear;
}

export function collectSeenTerminalIds(messages: readonly WireMessage[]): Set<string> {
	return new Set(messages.filter((m) => isTurnTerminalAlert(m) || (m.role === "user" && Boolean(m.receipt?.failed || m.receipt?.readAt || m.receipt?.repliedAt))).map((m) => m.id));
}

export function parseSayResponse(res: { seq?: unknown; inboxSeq?: unknown; to?: unknown; input?: unknown } | null | undefined): { seq?: number; inboxSeq?: number; targetActorId?: string } {
	const seq = typeof res?.seq === "number" && Number.isFinite(res.seq) && res.seq > 0 ? res.seq : undefined;
	const inputObj = res?.input && typeof res.input === "object" ? (res.input as { seq?: unknown; targetActorId?: unknown }) : undefined;
	const inboxSeq = positiveInt(res?.inboxSeq) ?? (typeof res?.input === "string" && res.input.startsWith("inbox:") ? positiveInt(Number.parseInt(res.input.slice(6), 10)) : positiveInt(inputObj?.seq));
	const rawTarget = typeof res?.to === "string" ? res.to.trim() : typeof inputObj?.targetActorId === "string" ? inputObj.targetActorId.trim() : "";
	return { seq, inboxSeq, ...(rawTarget ? { targetActorId: rawTarget } : {}) };
}

export function resolveAwaitActorId(
	actors: ReadonlyMap<string, WireActor>,
	issueId: string | null,
	confirmedTargetActorId: string | undefined,
	originActorId: string | undefined,
): string | undefined {
	const fallbackRootId = [...actors.values()].find((a) => isRootActor(a) && !isInactiveActor(a))?.id;
	const rawAwaitActorId = confirmedTargetActorId ?? originActorId;
	const rawAwaitSnap = rawAwaitActorId ? actors.get(rawAwaitActorId) : undefined;
	return rawAwaitSnap && isInactiveActor(rawAwaitSnap) ? (issueId ? fallbackRootId : rawAwaitActorId) : (rawAwaitActorId ?? (issueId ? fallbackRootId : undefined));
}

export function computeLatestMessageState(params: {
	visibleMessages: readonly WireMessage[];
	hasSearchMessages: boolean;
	isLocalCli?: boolean;
	canRecallActive: boolean;
}): { failed: boolean; authFailed: boolean; modelPermissionFailed: boolean; recallableId: string | undefined } {
	const { visibleMessages, hasSearchMessages, canRecallActive } = params;
	const lastNonSysIdx = visibleMessages.findLastIndex((m) => m.role !== "system");
	const latest = visibleMessages[lastNonSysIdx];
	const failed = lastNonSysIdx >= 0 && Boolean(latest?.receipt?.failed);
	const recallableId = !hasSearchMessages && latest?.role === "user" && !latest.receipt?.repliedAt && !failed && canRecallActive ? latest.id : undefined;
	// CLI login is actionable only while held. An old failed receipt can outlive
	// that hold and must not turn into an API key prompt after resume.
	let authFailed = false;
	let modelPermissionFailed = false;
	if (failed) for (const m of visibleMessages.slice(lastNonSysIdx + 1)) {
		const reason = typeof m.meta?.reason === "string" ? m.meta.reason : "";
		const combined = `${m.text} ${reason}`;
		const modelPermission = m.meta?.tag === "model_access_denied" || (m.meta?.tag !== "auth_error" && MODEL_PERMISSION_ERROR_RE.test(combined));
		const auth = !modelPermission && (m.meta?.tag === "auth_error" || AUTH_ERROR_RE.test(combined));
		if (m.meta?.tag === "auth_required" || isAuthRequiredHoldReason(reason) || (params.isLocalCli && auth))
			return { failed: false, authFailed: false, modelPermissionFailed: false, recallableId };
		if (modelPermission) modelPermissionFailed = true;
		else if (auth) authFailed = true;
	}
	return { failed, authFailed, modelPermissionFailed, recallableId };
}
