import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ApiError, type IssueState, type OwnerSignal, type WireIssueSummary, type WireMessage } from "../core/protocol/types.ts";
import { normalizeEscapedNewlines } from "../core/markdown/ref-core.ts";
import { collectParentLinkPairs, expandIssuesWithAncestors, idleIssue, isIssueNeedsDecision, isClosedIssue, normalizeInboxSeq, resolveInboxMessageSeq, resolveMessageSeq, type IssueClass } from "../core/state/issue-classify.ts";
import { liveLane, useActorLiveSlice } from "./live-lane.ts";
import { CLOCK_SKEW_MS, scanLiveTurn, type TurnTrace } from "../core/state/live-turn.ts";
import { normalizeReceipt, scrubRootName } from "../core/state/actor-label.ts";
import { extractRawArtifactTabs } from "../core/state/issue-artifacts.ts";
import { asRecord, definedFields, errorMessage, extractStringList, isAbortError, pickNullableString, pickNumber, pickString } from "../core/state/utils.ts";
import { isTurnTerminalAlert } from "./sync-store-normalizers.ts";
import { coldCache, type ColdCache } from "./cold-cache.ts";
import { classifyMessageSource, shallowEqual, syncStore, useSyncSlice, type SyncStore } from "./sync-store.ts";
const EMPTY_ISSUES: readonly WireIssueSummary[] = [], NOOP_SUB = () => () => {};
/** Returns a store-singleton `classify(issue)` bound to the live issue + dependency tables. */
export const useIssueClassifier = (store: SyncStore = syncStore): ((issue: WireIssueSummary) => IssueClass) =>
	useSyncExternalStore(store.subscribeIssues, () => store.getIssueClassifier(), () => store.getIssueClassifier());
// Subscribe to target changes only. Streaming tokens must not invalidate every issue card.
export function useRunningIssues(store: SyncStore, lane = liveLane) {
	const root = useSyncSlice(s => s.getExecution().rootId, Object.is, store, store.subscribeActors);
	const bound = useSyncSlice(s => s.getExecution().issues, shallowEqual, store, store.subscribeActors);
	const parentLinks = useSyncSlice(s => collectParentLinkPairs(s.issues, s.issueDeps.values()), shallowEqual, store, store.subscribeIssues);
	const projected = useActorLiveSlice(root, lane, events => {
		const turn = scanLiveTurn(events);
		return turn?.issueStarts ? [...turn.issueStarts.keys()].join(",") : turn?.issueId ?? "";
	});
	return useMemo(
		() => expandIssuesWithAncestors(projected ? [...bound, ...projected.split(",")] : bound, parentLinks),
		[bound, projected, parentLinks],
	);
}

export function useIssueStatus(store: SyncStore, lane = liveLane) {
	const classify = useIssueClassifier(store), running = useRunningIssues(store, lane);
	return useCallback((issue: WireIssueSummary, needsDecision = isIssueNeedsDecision(issue)): IssueClass => {
		const state = classify(issue);
		if (needsDecision && state.column !== "closed") return { ...state, label: "待拍板", tone: "warn", dotClass: "bg-warn" };
		if (state.column !== "doing") return state;
		return running.has(issue.id) ? { ...state, label: "推进中" } : { ...state, ...idleIssue };
	}, [classify, running]);
}

const skipMainMsg = (msg: WireMessage, threadId: string) => Boolean(msg.issueId || (msg.threadId && msg.threadId !== threadId) || msg.role === "system" || msg.pending || classifyMessageSource(msg).isSystemNotice);
/** True when a main-chat reply should count as unread against `seen` & `unreadCutoverAt`. */
export function isMainChatMessageUnread(msg: WireMessage, unreadCutoverAt: number, seen: { at: number; seq: number }, threadId = "main"): boolean {
	if (skipMainMsg(msg, threadId)) return false;
	if (msg.role === "user" || msg.signal === "quiet" || msg.seenAt || (unreadCutoverAt > 0 && msg.createdAt > 0 && msg.createdAt < unreadCutoverAt)) return false;
	const seq = resolveMessageSeq(msg);
	return !(seq > 0 && seen.seq > 0 ? seq <= seen.seq : msg.createdAt > 0 && msg.createdAt <= seen.at);
}
/** Shared unread summary for the main chat thread (used by InboxRail and ChatPane dock tabs). */
export function summarizeMainChatUnread(messages: readonly WireMessage[], unreadCutoverAt: number, seen: { at: number; seq: number }, threadId = "main"): { unreadCount: number; latestAt: number; latestSeq: number } {
	let unreadCount = 0, latestAt = 0, latestSeq = 0;
	for (const msg of messages) {
		if (skipMainMsg(msg, threadId)) continue;
		const seq = resolveMessageSeq(msg);
		if (msg.createdAt >= latestAt) latestAt = msg.createdAt;
		if (seq > latestSeq) latestSeq = seq;
		if (isMainChatMessageUnread(msg, unreadCutoverAt, seen, threadId)) unreadCount += 1;
	}
	return { unreadCount, latestAt, latestSeq };
}
function resolveOwnerMainInputSeq(msg: WireMessage): number {
	return resolveInboxMessageSeq(msg) || normalizeInboxSeq(pickNumber(msg.meta?.inboxSeq) ?? 0) || normalizeInboxSeq(resolveMessageSeq(msg));
}
function isLaterMessage(cand: WireMessage, best: WireMessage): boolean {
	const candSeq = resolveOwnerMainInputSeq(cand), bestSeq = resolveOwnerMainInputSeq(best);
	if (candSeq > 0 && bestSeq > 0 && candSeq !== bestSeq) return candSeq > bestSeq;
	return cand.createdAt >= best.createdAt;
}
/** Messages and turn are scoped to one conversation. Only main chat continues showing work after a report. */
export function selectChatLiveState({ messages, liveTurn, actorRunning, actorPaused, awaitingReplySince, workerRunning, backgroundRunning = false }: {
	messages: readonly WireMessage[]; liveTurn: TurnTrace | null; actorRunning: boolean; actorPaused?: boolean;
	awaitingReplySince?: number | null; workerRunning?: boolean; backgroundRunning?: boolean;
}) {
	let report: WireMessage | null = null, latest: WireMessage | null = null, reply: WireMessage | null = null, input: WireMessage | null = null;
	for (const msg of messages) {
		if (!isTurnTerminalAlert(msg) && (msg.role === "system" || classifyMessageSource(msg).isSystemNotice)) continue;
		if (!latest || isLaterMessage(msg, latest)) latest = msg;
		if (liveTurn?.turnId && !liveTurn.issueId && !msg.pending && (msg.role === "assistant" || msg.role === "agent") &&
			pickString(msg.meta?.turnId, msg.meta?.turn_id) === liveTurn.turnId && (!report || isLaterMessage(msg, report))) report = msg;
		if (msg.role !== "user" || msg.receipt?.repliedAt) {
			if (!reply || isLaterMessage(msg, reply)) reply = msg;
		} else if (liveTurn && !msg.pending && !msg.receipt?.failed) {
			// Some runners omit mainInputSeq. A read receipt is not a reply, but
			// a main input sent during an older background turn cannot own it.
			const matches = liveTurn.issueId ? msg.createdAt <= liveTurn.startedAt + CLOCK_SKEW_MS
				: liveTurn.mainInputSeq == null ? msg.createdAt <= liveTurn.startedAt
				: resolveOwnerMainInputSeq(msg) === normalizeInboxSeq(liveTurn.mainInputSeq);
			if (matches && (!input || isLaterMessage(msg, input))) input = msg;
		}
	}
	const owner = !actorPaused && latest?.role === "user" && !latest.receipt?.failed && !latest.receipt?.repliedAt ? latest : null;
	const unanswered = input && (!reply || isLaterMessage(input, reply));
	// Only a matching report proves a shared actor is still working in this conversation.
	const continuation = !actorPaused && report && liveTurn && latest && !isTurnTerminalAlert(latest) ? report : null;
	const turn = !actorRunning && !workerRunning && !awaitingReplySince && owner?.receipt?.readAt ? null : continuation && liveTurn ? {
		...liveTurn, startedAt: continuation.createdAt, latestSummary: null,
		steps: liveTurn.steps.filter(step => step.ts > continuation.createdAt),
	} : owner && unanswered && (!reply || !liveTurn?.issueId || liveTurn.startedAt > reply.createdAt) ? liveTurn : null;
	const receipt = owner?.receipt;
	const queued = actorRunning && (owner?.id.startsWith("opt:") || ((receipt?.deliveredAt || receipt?.wokenAt) && !receipt.readAt));
	const waiting = !actorPaused && (!latest || (owner && !owner.pending)) && awaitingReplySince;
	const active = Boolean(turn || waiting || backgroundRunning || (owner && !owner.pending && (queued || workerRunning)));
	const showTail = active && (!continuation || Boolean(turn?.steps.length) || backgroundRunning);
	return { active, showTail, sidebarActive: active || Boolean(owner?.pending), liveTurn: turn, afterReport: continuation?.id, since: continuation?.createdAt || awaitingReplySince || owner?.createdAt || 0 };
}
const VALID_ISSUE_STATES: ReadonlySet<IssueState> = new Set("todo doing done cancelled open in_progress blocked closed not_planned".split(" ") as IssueState[]);
const VALID_COLUMNS = new Set(["doing", "queued", "done"] as const);
export const isOwnerSignal = (v: unknown): v is OwnerSignal => v === "quiet" || v === "notify" || v === "needs_decision";
const toIssueState = (v: unknown): IssueState | undefined => (typeof v === "string" && VALID_ISSUE_STATES.has(v.trim() as IssueState) ? (v.trim() as IssueState) : undefined);
/** Shared WireIssueSummary reader for `GET /api/issues`, `GET /api/issues/:id`, and partial updates. */
export function normalizeWireIssueSummary(raw: unknown, opts: { fallbackId?: string; fallback?: WireIssueSummary; defaultState?: IssueState; defaultUpdatedAt?: number } = {}): WireIssueSummary | null {
	const base = asRecord(raw), nested = asRecord(base?.issue), fb = opts.fallback;
	const get = (k: string): unknown => (base?.[k] !== undefined ? base[k] : nested?.[k]);
	const id = pickString(get("id"), base?.handle, fb?.id) ?? opts.fallbackId;
	if (!id || (!base && !opts.fallbackId)) return null;
	const meta = asRecord(get("meta")) ?? fb?.meta;
	const stStatus = toIssueState(get("status")), stState = toIssueState(get("state"));
	const state: IssueState =
		(stStatus && stStatus !== "open" ? stStatus : undefined) ?? stState ?? stStatus ??
		(fb?.state && VALID_ISSUE_STATES.has(fb.state) ? fb.state : (opts.defaultState ?? "todo"));
	const rawCol = get("column");
	const column = typeof rawCol === "string" && VALID_COLUMNS.has(rawCol as "doing" | "queued" | "done") ? (rawCol as "doing" | "queued" | "done") : fb?.column;
	const num = pickNumber(get("num"), base?.no, fb?.num);
	const projectId = pickNullableString(get("projectId"), get("project_id"), get("project"), fb?.projectId);
	const assigneeId = pickNullableString(get("assigneeId"), get("assignee_id"), get("assignee"), fb?.assigneeId);
	const parentId = pickNullableString(get("parentId"), get("parent_id"), get("parent"), fb?.parentId);
	const createdBy = pickNullableString(get("createdBy"), get("created_by"), fb?.createdBy);
	const participants = extractStringList(get("participants"), fb?.participants);
	const deferUntil = pickNumber(get("deferUntil"), get("defer_until"), fb?.deferUntil, fb?.defer_until);
	const rawSig = pickString(get("ownerSignal"), get("owner_signal"), fb?.ownerSignal, fb?.owner_signal);
	const notifyAt = pickNumber(get("notifyAt"), get("notify_at"), fb?.notifyAt, fb?.notify_at);
	const tabSeenAt = (asRecord(get("tabSeenAt")) ?? fb?.tabSeenAt) as Record<string, number> | undefined;
	const createdAt = pickNumber(get("createdAt"), get("created_at"), fb?.createdAt);
	const updatedAt = pickNumber(get("updatedAt"), get("updated_at"), fb?.updatedAt) ?? opts.defaultUpdatedAt ?? 0;
	const rawPreview = pickString(get("bodyPreview"), fb?.bodyPreview);
	const artifactTabs = extractRawArtifactTabs(base, fb);
	const hasArtifacts = Boolean(get("hasArtifacts") || fb?.hasArtifacts || artifactTabs.length > 0);
	const artifactCount = artifactTabs.length > 0 ? artifactTabs.length : (pickNumber(get("artifactCount"), fb?.artifactCount) ?? 0);
	const sources = Array.isArray(base?.sources) ? base.sources.filter((s): s is string => typeof s === "string") : (fb?.sources ?? []);
	const summary: WireIssueSummary = {
		id, title: scrubRootName(pickString(get("title"), fb?.title) ?? id),
		status: pickString(get("status"), fb?.status) ?? state, state, priority: pickNumber(get("priority"), fb?.priority) ?? 2,
		...definedFields({ num, column, projectId, assigneeId, parentId, createdBy, createdAt,
			leadActorId: pickNullableString(get("leadActorId"), get("lead_actor_id"), fb?.leadActorId),
			leadEpoch: pickNumber(get("leadEpoch"), get("lead_epoch"), fb?.leadEpoch),
			issueSessions: Array.isArray(get("issueSessions")) ? get("issueSessions") as WireIssueSummary["issueSessions"] : undefined,
			sessionEvents: Array.isArray(get("sessionEvents")) ? get("sessionEvents") as WireIssueSummary["sessionEvents"] : undefined,
			deferUntil, defer_until: deferUntil, ownerSignal: isOwnerSignal(rawSig) ? rawSig : undefined, notifyAt, tabSeenAt, meta,
			openRequestCount: pickNumber(get("openRequestCount")),
			participants: participants.length ? participants : undefined, artifactTabs: artifactTabs.length ? artifactTabs : undefined,
			bodyPreview: rawPreview ? normalizeEscapedNewlines(rawPreview) : undefined }),
		updatedAt, hasArtifacts, artifactCount, sources,
		latestReceipt: normalizeReceipt((get("latestReceipt") as WireIssueSummary["latestReceipt"]) ?? fb?.latestReceipt) ?? null,
	};
	for (const k of "latestUnreadSeq lastReadSeq lastReadAt bodyUpdatedAt approvalVersion spendAmount".split(" ") as ("latestUnreadSeq" | "lastReadSeq" | "lastReadAt" | "bodyUpdatedAt" | "approvalVersion" | "spendAmount")[]) {
		const v = pickNumber(get(k), fb?.[k]);
		if (v !== undefined) summary[k] = v;
	}
	for (const k of ["manualUnread", "flagged"] as const) {
		const rawVal = k === "flagged" ? (get(k) ?? get("starred")) : get(k), v = typeof rawVal === "boolean" ? rawVal : fb?.[k];
		if (v !== undefined) summary[k] = v;
	}
	if ((typeof get("hasUnseenDelayed") === "boolean" ? get("hasUnseenDelayed") : fb?.hasUnseenDelayed) === true) summary.hasUnseenDelayed = true;
	return summary;
}
export const isIssueStillListed = (issueId: string | null | undefined, store: SyncStore = syncStore): boolean => Boolean(issueId && store.issues.has(issueId));
export const RECENT_DONE_PAGE_LIMIT = 300;
const doneCacheKey = (limit: number, includeClosed = false) => (includeClosed ? `palette:closed:${limit}` : `board:done:${limit}`);
interface RemoteIssueListPayload { issues?: unknown[]; total?: unknown; more?: unknown; next?: unknown; cursor?: unknown; }
interface ParsedRemoteIssuePage { rows: WireIssueSummary[]; total: number | null; hasMore: boolean; nextCursor: string | null; }
const parseRemoteIssueRows = (data: { issues?: unknown[] } | undefined, includeClosed = false): WireIssueSummary[] =>
	(data?.issues ?? [])
		.map((row) => normalizeWireIssueSummary(row, { defaultState: includeClosed ? "closed" : "done" }))
		.filter((x): x is WireIssueSummary => x !== null && (includeClosed ? isClosedIssue(x) : isDoneIssue(x)));
function parseRemoteIssuePage(data: RemoteIssueListPayload | undefined, includeClosed = false): ParsedRemoteIssuePage {
	const rows = parseRemoteIssueRows(data, includeClosed);
	const rawNext = pickString(data?.next, data?.cursor) ?? (typeof data?.next === "number" && Number.isFinite(data.next) ? String(data.next) : undefined);
	const hasMore = data?.more === true && Boolean(rawNext);
	const rawTotal = pickNumber(data?.total);
	return { rows, total: rawTotal !== undefined && rawTotal >= 0 ? Math.trunc(rawTotal) : null, hasMore, nextCursor: hasMore && rawNext ? rawNext : null };
}
export const issueDetailCacheKey = (issueId: string, includeReplies = false): string => (includeReplies ? `issue:${issueId}` : `issue:${issueId}:noreplies`);
export const issueDetailPath = (issueId: string, includeReplies = false): string => `/api/issues/${encodeURIComponent(issueId)}${includeReplies ? "" : "?replies=none"}`;
/** Best-effort cold prefetch for an issue detail payload (shared by Inbox, Overview, Kanban, and Neighbor stepper). */
export function prefetchIssueDetail(
	issueId: string,
	opts: { cache?: ColdCache; fetchImpl?: typeof fetch; includeReplies?: boolean; version?: string | number; signal?: AbortSignal } = {},
): Promise<void> {
	const inc = opts.includeReplies === true;
	return (opts.cache ?? coldCache).prefetchJson(issueDetailCacheKey(issueId, inc), issueDetailPath(issueId, inc), {
		fetchImpl: opts.fetchImpl,
		version: opts.version,
		signal: opts.signal,
	});
}

/** Caps hover prefetches to <= 1 in-flight request, aborting on pointer leave, hover switch, or click selection. */
export class HoverPrefetchController {
	private timer: ReturnType<typeof setTimeout> | null = null;
	private pendingId: string | null = null;
	private inFlight: { issueId: string; controller: AbortController } | null = null;
	private handedOff: { issueId: string; controller: AbortController; releaseTimer: ReturnType<typeof setTimeout> } | null = null;

	schedule(
		issueId: string,
		opts: { cache?: ColdCache; fetchImpl?: typeof fetch; includeReplies?: boolean; version?: string | number; delayMs?: number } = {},
	): void {
		this.clearTimer();
		if (this.inFlight && this.inFlight.issueId !== issueId) {
			this.inFlight.controller.abort();
			this.inFlight = null;
		}
		if (this.inFlight?.issueId === issueId) return;
		this.pendingId = issueId;
		const delay = opts.delayMs ?? 65;
		const start = () => {
			this.timer = null;
			this.pendingId = null;
			if (this.inFlight && this.inFlight.issueId !== issueId) {
				this.inFlight.controller.abort();
				this.inFlight = null;
			}
			if (this.inFlight?.issueId === issueId) return;
			const controller = new AbortController();
			this.inFlight = { issueId, controller };
			void prefetchIssueDetail(issueId, {
				cache: opts.cache,
				fetchImpl: opts.fetchImpl,
				includeReplies: opts.includeReplies,
				version: opts.version,
				signal: controller.signal,
			}).finally(() => {
				if (this.inFlight?.controller === controller) this.inFlight = null;
			});
		};
		if (delay <= 0) start();
		else this.timer = setTimeout(start, delay);
	}

	cancel(issueId?: string): void {
		if (!issueId || this.pendingId === issueId) this.clearTimer();
		if (this.inFlight && (!issueId || this.inFlight.issueId === issueId)) {
			this.inFlight.controller.abort();
			this.inFlight = null;
		}
	}

	cancelExcept(issueId?: string | null): void {
		if (this.pendingId && this.pendingId !== issueId) this.clearTimer();
		if (this.inFlight && this.inFlight.issueId !== issueId) {
			this.inFlight.controller.abort();
			this.inFlight = null;
		}
		if (this.handedOff && this.handedOff.issueId !== issueId) this.abortHandedOff();
	}

	yieldToSelection(selectedIssueId?: string | null): void {
		this.clearTimer();
		if (this.handedOff && this.handedOff.issueId !== selectedIssueId) this.abortHandedOff();
		if (!this.inFlight) return;
		if (selectedIssueId && this.inFlight.issueId === selectedIssueId) {
			const promoted = this.inFlight;
			this.inFlight = null;
			this.abortHandedOff();
			// Let the newly selected detail view join the shared flight before releasing our hover waiter.
			const releaseTimer = setTimeout(() => {
				if (this.handedOff?.controller === promoted.controller) {
					this.handedOff = null;
					promoted.controller.abort();
				}
			}, 0);
			this.handedOff = { issueId: promoted.issueId, controller: promoted.controller, releaseTimer };
			return;
		}
		this.inFlight.controller.abort();
		this.inFlight = null;
	}

	dispose(): void {
		this.clearTimer();
		if (this.inFlight) {
			this.inFlight.controller.abort();
			this.inFlight = null;
		}
		this.abortHandedOff();
	}

	private clearTimer(): void {
		if (this.timer !== null) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		this.pendingId = null;
	}

	private abortHandedOff(): void {
		if (!this.handedOff) return;
		clearTimeout(this.handedOff.releaseTimer);
		const prev = this.handedOff;
		this.handedOff = null;
		prev.controller.abort();
	}
}
const isDoneIssue = (i: WireIssueSummary) => isClosedIssue(i) && !/^(cancelled|not_planned)$/.test(i.status ?? i.state ?? "");
const EMPTY_EXTRA_PAGES = { rows: EMPTY_ISSUES, total: null as number | null, hasMore: false, nextCursor: null as string | null, pages: 0 };
/** 看板「已完成（近期）」与收件箱「已完成」: cursor-paginated closed/done issues by `updatedAt` DESC (remote archive ∪ live store). */
export function useRecentDoneIssuesState(
	store: SyncStore = syncStore,
	cache: ColdCache = coldCache,
	limit = 30,
	enabled = true,
	includeClosed = false,
	fetchImpl?: typeof fetch,
): {
	items: readonly WireIssueSummary[];
	total: number | null;
	hasMore: boolean;
	loading: boolean;
	loadingMore: boolean;
	error: string | null;
	loadMoreError: string | null;
	settled: boolean;
	retry: () => void;
	loadMore: () => void;
} {
	const cacheKey = doneCacheKey(limit, includeClosed), subIssues = enabled ? store.subscribeIssues : NOOP_SUB, subStore = enabled ? store.subscribe : NOOP_SUB;
	const peekRemote = () => cache.peek<RemoteIssueListPayload>(cacheKey) ?? (includeClosed ? undefined : cache.peek<RemoteIssueListPayload>("board:done"));
	const [page1, setPage1] = useState(() => parseRemoteIssuePage(enabled ? peekRemote() : undefined, includeClosed));
	const [extra, setExtra] = useState(EMPTY_EXTRA_PAGES);
	const [status, setStatus] = useState<{ loading: boolean; error: string | null; settled: boolean }>(() => ({ loading: false, error: null, settled: Boolean(enabled && peekRemote()) }));
	const [moreStatus, setMoreStatus] = useState<{ loading: boolean; error: string | null }>({ loading: false, error: null });
	const [retryNonce, setRetryNonce] = useState(0), lastRetryRef = useRef(0), loadMoreCtrlRef = useRef<AbortController | null>(null);
	const hydrateGen = useSyncSlice((s) => (enabled ? s.getHydrateGen() : 0), Object.is, store, subStore);
	const closedIssues = useSyncSlice((s) => (enabled ? s.getClosedIssues() : EMPTY_ISSUES), Object.is, store, subIssues);
	const issuesRev = useSyncSlice((s) => (enabled ? s.getIssuesRev() : 0), Object.is, store, subIssues);
	const closedRev = useSyncSlice((s) => (enabled ? s.getClosedIssuesRev() : 0), Object.is, store, subIssues);
	const cacheVersion = enabled && hydrateGen > 0 ? `${hydrateGen}:${closedRev}:${limit}` : undefined;
	useEffect(() => () => loadMoreCtrlRef.current?.abort(), []);
	useEffect(() => {
		loadMoreCtrlRef.current?.abort();
		loadMoreCtrlRef.current = null;
		setExtra(EMPTY_EXTRA_PAGES);
		setMoreStatus({ loading: false, error: null });
	}, [enabled, hydrateGen, limit, includeClosed, retryNonce]);
	useEffect(() => {
		const effectiveFetch = fetchImpl ?? globalThis.fetch;
		if (!enabled || typeof effectiveFetch !== "function") return;
		const cached = peekRemote();
		if (cached) setPage1(parseRemoteIssuePage(cached, includeClosed));
		const controller = new AbortController(), bypassCache = retryNonce !== lastRetryRef.current;
		lastRetryRef.current = retryNonce;
		setStatus((prev) => (prev.loading && prev.error === null ? prev : { loading: true, error: null, settled: prev.settled }));
		cache.fetchJson<RemoteIssueListPayload>(cacheKey, `/api/issues?state=${includeClosed ? "closed" : "done"}&sort=updated&limit=${limit}`, {
			signal: controller.signal,
			bypassCache,
			version: cacheVersion,
			fetchImpl: effectiveFetch,
		})
			.then((data) => {
				if (!controller.signal.aborted) {
					setPage1(parseRemoteIssuePage(data, includeClosed));
					setStatus({ loading: false, error: null, settled: true });
				}
			})
			.catch((err: unknown) => {
				if (!controller.signal.aborted && !isAbortError(err)) {
					setStatus({ loading: false, error: errorMessage(err, "加载已完成工单失败，请稍后重试"), settled: true });
				}
			});
		return () => controller.abort();
	}, [cache, cacheKey, limit, enabled, cacheVersion, retryNonce, includeClosed, fetchImpl]);
	const { hasMore, nextCursor } = extra.pages ? extra : page1;
	const loadMore = useCallback(() => {
		const effectiveFetch = fetchImpl ?? globalThis.fetch;
		if (!enabled || typeof effectiveFetch !== "function" || status.loading || moreStatus.loading || !nextCursor) return;
		loadMoreCtrlRef.current?.abort();
		const controller = new AbortController();
		loadMoreCtrlRef.current = controller;
		const bypassCache = Boolean(moreStatus.error);
		setMoreStatus({ loading: true, error: null });
		const cursorKey = `${cacheKey}:cursor:${nextCursor}`;
		const path = `/api/issues?state=${includeClosed ? "closed" : "done"}&sort=updated&limit=${limit}&cursor=${encodeURIComponent(nextCursor)}`;
		cache.fetchJson<RemoteIssueListPayload>(cursorKey, path, { signal: controller.signal, bypassCache, version: cacheVersion, fetchImpl: effectiveFetch })
			.then((data) => {
				if (controller.signal.aborted) return;
				const parsed = parseRemoteIssuePage(data, includeClosed);
				setExtra((prev) => {
					const merged = new Map<string, WireIssueSummary>();
					for (const r of [...prev.rows, ...parsed.rows]) merged.set(r.id, r);
					return { ...parsed, rows: [...merged.values()], total: parsed.total ?? prev.total, pages: prev.pages + 1 };
				});
				setMoreStatus({ loading: false, error: null });
			})
			.catch((err: unknown) => {
				if (!controller.signal.aborted && !isAbortError(err)) {
					setMoreStatus({ loading: false, error: errorMessage(err, "加载更多工单失败，请稍后重试") });
				}
			})
			.finally(() => { if (loadMoreCtrlRef.current === controller) loadMoreCtrlRef.current = null; });
	}, [cache, cacheKey, cacheVersion, enabled, fetchImpl, includeClosed, limit, moreStatus.error, moreStatus.loading, nextCursor, status.loading]);
	const items = useMemo(() => {
		void issuesRev;
		if (!enabled) return EMPTY_ISSUES;
		const eligible = includeClosed ? isClosedIssue : isDoneIssue;
		const cap = Math.max(limit * (1 + extra.pages), page1.rows.length + extra.rows.length);
		if (page1.rows.length === 0 && extra.rows.length === 0) return closedIssues.filter(eligible).slice(0, cap);
		const byId = new Map<string, WireIssueSummary>();
		for (const it of [...page1.rows, ...extra.rows]) {
			const live = store.issues.get(it.id);
			if (!live || eligible(live)) byId.set(it.id, it);
		}
		for (const it of closedIssues) {
			if (!eligible(it)) continue;
			const prev = byId.get(it.id);
			if (!prev || (it.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) byId.set(it.id, it);
		}
		return [...byId.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, cap);
	}, [page1.rows, extra.rows, extra.pages, closedIssues, issuesRev, store, limit, enabled, includeClosed]);
	const rawTotal = page1.total ?? extra.total;
	const reopenedRemoteCount = rawTotal === null ? 0 : [...page1.rows, ...extra.rows].filter((row) => {
		const live = store.issues.get(row.id);
		return Boolean(live && !isDoneIssue(live));
	}).length;
	const total = rawTotal !== null ? Math.max(rawTotal - reopenedRemoteCount, items.length) : null;
	const retry = useCallback(() => setRetryNonce((n) => n + 1), []);
	return { items, total, hasMore, loading: status.loading, loadingMore: moreStatus.loading, error: status.error, loadMoreError: moreStatus.error, settled: status.settled, retry, loadMore };
}
export const useRecentDoneIssues = (store: SyncStore = syncStore, cache: ColdCache = coldCache, limit = 30, enabled = true, includeClosed = false): readonly WireIssueSummary[] =>
	useRecentDoneIssuesState(store, cache, limit, enabled, includeClosed).items;
// Match the gateway's ids filter. A malformed saved ID would reject its entire batch.
const SUMMARY_BATCH_SIZE = 100;
const SUMMARY_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** Backfill issue titles outside local memory without caching summaries as details. */
export function useMissingIssueSummaries(
	requestedIds: ReadonlySet<string>,
	knownIds: ReadonlySet<string>,
	store: SyncStore = syncStore,
	{ cache = coldCache, enabled = true, fetchImpl, includeRailItems = false }: {
		cache?: ColdCache; enabled?: boolean; fetchImpl?: typeof fetch; includeRailItems?: boolean;
	} = {},
): { items: readonly WireIssueSummary[]; loading: boolean; retry: () => void } {
	const subIssues = enabled ? store.subscribeIssues : NOOP_SUB, subStore = enabled ? store.subscribe : NOOP_SUB;
	const issuesRev = useSyncSlice((s) => (enabled ? s.getIssuesRev() : 0), Object.is, store, subIssues);
	const ownerRail = useSyncSlice((s) => (enabled ? s.getOwnerRail() : null), Object.is, store, subStore);
	const hydrateGen = useSyncSlice((s) => (enabled ? s.getHydrateGen() : 0), Object.is, store, subStore);
	const [resolvedById, setResolvedById] = useState<ReadonlyMap<string, WireIssueSummary>>(() => new Map());
	const [loading, setLoading] = useState(false);
	const [retryNonce, setRetryNonce] = useState(0), lastRetryRef = useRef(0), attemptedRef = useRef(new Set<string>());
	useEffect(() => {
		attemptedRef.current.clear();
		setResolvedById((prev) => (prev.size === 0 ? prev : new Map()));
	}, [hydrateGen]);
	useEffect(() => {
		for (const id of attemptedRef.current) if (!requestedIds.has(id)) attemptedRef.current.delete(id);
	}, [requestedIds]);
	const missingIds = useMemo(() => {
		void issuesRev;
		void ownerRail;
		if (!enabled || requestedIds.size === 0) return [] as string[];
		const out: string[] = [];
		for (const id of requestedIds) {
			if (!SUMMARY_ID.test(id) || knownIds.has(id) || store.getIssueById(id) || (!includeRailItems && store.getOwnerRailItemById(id))) continue;
			out.push(id);
		}
		return out;
	}, [enabled, requestedIds, knownIds, store, issuesRev, ownerRail, includeRailItems]);
	useEffect(() => {
		const effectiveFetch = fetchImpl ?? globalThis.fetch;
		if (!enabled || missingIds.length === 0 || typeof effectiveFetch !== "function") {
			setLoading(false);
			return;
		}
		const bypassCache = retryNonce !== lastRetryRef.current;
		lastRetryRef.current = retryNonce;
		if (bypassCache) attemptedRef.current.clear();
		const pending = missingIds.filter((id) => !attemptedRef.current.has(id));
		if (pending.length === 0) { setLoading(false); return; }
		const merge = (rows: Array<[string, WireIssueSummary]>) => {
			if (rows.length) setResolvedById(prev => {
				const next = new Map(prev);
				for (const [id, summary] of rows) next.set(id, summary);
				return next;
			});
		};
		const cachedHits: Array<[string, WireIssueSummary]> = [];
		const toFetch: string[] = [];
		for (const id of pending) {
			if (!bypassCache) {
				const hit = normalizeWireIssueSummary(cache.peek<unknown>(issueDetailCacheKey(id, false)) ?? cache.peek<unknown>(issueDetailCacheKey(id, true)));
				if (hit) {
					attemptedRef.current.add(id);
					cachedHits.push([id, hit]);
					continue;
				}
			}
			toFetch.push(id);
		}
		merge(cachedHits);
		if (toFetch.length === 0) { setLoading(false); return; }
		const controller = new AbortController();
		for (const id of toFetch) attemptedRef.current.add(id);
		setLoading(true);
		const batches = [];
		for (let offset = 0; offset < toFetch.length; offset += SUMMARY_BATCH_SIZE) {
			const ids = toFetch.slice(offset, offset + SUMMARY_BATCH_SIZE).join(",");
			batches.push(cache.fetchJson<RemoteIssueListPayload>(`flagged:${ids}`, `/api/issues?ids=${ids}`, {
				signal: controller.signal, bypassCache, version: hydrateGen, fetchImpl: effectiveFetch,
			}));
		}
		let settled = false;
		void Promise.allSettled(batches).then((results) => {
			if (controller.signal.aborted) return;
			settled = true;
			const resolved: Array<[string, WireIssueSummary]> = [];
			for (const res of results) {
				if (res.status !== "fulfilled" || !Array.isArray(res.value?.issues)) continue;
				for (const row of res.value.issues) {
					const summary = normalizeWireIssueSummary(row);
					if (summary && requestedIds.has(summary.id)) resolved.push([summary.id, summary]);
				}
			}
			merge(resolved);
			setLoading(false);
		});
		return () => {
			if (settled) return;
			controller.abort();
			for (const id of toFetch) attemptedRef.current.delete(id);
		};
	}, [cache, enabled, fetchImpl, requestedIds, hydrateGen, missingIds, retryNonce]);
	const items = useMemo(() => {
		if (!enabled || requestedIds.size === 0 || resolvedById.size === 0) return EMPTY_ISSUES;
		const out: WireIssueSummary[] = [];
		for (const id of requestedIds) {
			const hit = resolvedById.get(id);
			if (hit) out.push(hit);
		}
		return out.length > 0 ? out : EMPTY_ISSUES;
	}, [enabled, requestedIds, resolvedById]);
	const retry = useCallback(() => setRetryNonce((n) => n + 1), []);
	return { items, loading, retry };
}
export function useMissingFlaggedIssues(
	flaggedIds: ReadonlySet<string>, knownIds: ReadonlySet<string>, store?: SyncStore,
	cache?: ColdCache, enabled?: boolean, fetchImpl?: typeof fetch,
) {
	return useMissingIssueSummaries(flaggedIds, knownIds, store, { cache, enabled, fetchImpl });
}
export const isIssueNotFoundError = (err: unknown): boolean => err instanceof ApiError ? (err.status === 404 || err.code === "NOT_FOUND" || err.code === "http_404") : err instanceof Error && /issue not found/i.test(err.message);
