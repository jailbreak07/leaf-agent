import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { normalizeEscapedNewlines } from "../core/markdown/index.ts";
import { stripMarkdown } from "../core/markdown/ref-core.ts";
import type { WireActor, WireIssueSummary, WireMessage } from "../core/protocol/types.ts";
import { isRootActorId } from "../core/state/actor-label.ts";
import { ISSUE_COLUMN_META, matchesMessageId, normalizeInboxSeq, resolveInboxMessageSeq, resolveMessageSeq, type ReplyAnchor } from "../core/state/issue-classify.ts";
import { asRecord, definedFields, errorMessage, isAbortError, pickNullableString, pickNumber, pickString, readRawUpdatedAt } from "../core/state/utils.ts";
import { apiFetch } from "./api.ts";
import { coldCache as defaultColdCache, type ColdCache } from "./cold-cache.ts";
import { isOwnerSignal, normalizeWireIssueSummary, issueDetailCacheKey, issueDetailPath, useIssueStatus } from "./issue-feeds.ts";
import { isIssueClosedKind, isNonDiscussionKind, isOwnerSenderId, normalizeIncomingMessage } from "./sync-store-normalizers.ts";
import { classifyMessageSource, compareMessages, issueInboxSeq, syncStore as defaultSyncStore, useActorsMap, useIssueById, useSyncSlice, type SyncStore } from "./sync-store.ts";

const EMPTY: readonly WireMessage[] = [];
const TRACE_KEYS = ["turnId", "thinking", "steps", "stepSummary", "durationMs", "toolCalls", "trace"] as const;

export function useIssueCardMeta(issueId: string, alias?: string, store: SyncStore = defaultSyncStore) {
	const issue = useIssueById(issueId, store), classify = useIssueStatus(store), info = issue ? classify(issue) : null;
	return { issueId, title: issue?.title ?? alias ?? `工单 ${issueId}`, preview: issue?.bodyPreview ? stripMarkdown(issue.bodyPreview) : "", statusMeta: info ? { ...ISSUE_COLUMN_META[info.column], ...info } : null };
}

export const matchesReplyAnchor = (msg: Pick<WireMessage, "id" | "seq">, anchor: ReplyAnchor): boolean =>
	matchesMessageId(msg, anchor.id) || (anchor.seq > 0 && resolveInboxMessageSeq(msg) === normalizeInboxSeq(anchor.seq));

export const isMessageInIssueThread = (msg: WireMessage, issueId: string): boolean =>
	msg.issueId === issueId || (!msg.issueId && msg.threadId === `issue:${issueId}`);

export const isVisibleIssueDiscussionMessage = (msg: WireMessage): boolean =>
	!msg.pending && msg.role !== "system" && !isIssueClosedKind(msg.kind) && !classifyMessageSource(msg).isSystemNotice && Boolean(msg.text.trim() || msg.artifacts?.length);

export const isAssistantReply = (message: WireMessage): boolean =>
	(message.role === "assistant" || message.role === "agent") && isVisibleIssueDiscussionMessage(message);

function parsePositiveSeq(raw: unknown): number | undefined {
	if (typeof raw === "number") return normalizeInboxSeq(raw) || undefined;
	const m = typeof raw === "string" ? /^(?:inbox:)?(\d+)$/.exec(raw.trim()) : null;
	return m ? normalizeInboxSeq(Number.parseInt(m[1]!, 10)) || undefined : undefined;
}
const replySeq = (rec: Record<string, unknown> | null, id = rec?.id) =>
	parsePositiveSeq(rec?.seq) ?? parsePositiveSeq(rec?.ref) ?? parsePositiveSeq(id);

function minRawReplySeq(raw: unknown): number | undefined {
	if (!Array.isArray(raw)) return undefined;
	let min: number | undefined;
	for (const item of raw) {
		const seq = replySeq(asRecord(item));
		if (seq !== undefined && (min === undefined || seq < min)) min = seq;
	}
	return min;
}

/** Normalizes `GET /api/issues/:id` `replies` entries into WireMessages shared by IssueDetailPane and ChatPane. */
export function normalizeIssueReplies(raw: unknown, issueId: string, actors?: ReadonlyMap<string, WireActor>): WireMessage[] {
	if (!Array.isArray(raw)) return [];
	const out: WireMessage[] = [];
	for (let i = 0; i < raw.length; i += 1) {
		const rec = asRecord(raw[i]);
		if (!rec) continue;
		const payloadRec = asRecord(rec.payload);
		const rawText =
			(typeof rec.text === "string" && rec.text.trim() ? rec.text : "") ||
			(typeof rec.payload === "string" && rec.payload.trim() ? rec.payload : "") ||
			(pickString(payloadRec?.text, payloadRec?.summary, payloadRec?.body, payloadRec?.message) ?? "");
		const artifacts = Array.isArray(rec.artifacts) && rec.artifacts.length > 0 ? (rec.artifacts as WireMessage["artifacts"]) : undefined;
		const senderId = pickNullableString(rec.senderId, rec.sender_id, rec.from) ?? null;
		const kind = pickString(rec.kind), rawRole = pickString(rec.role);
		const targetId = pickString(rec.to, rec.target_actor_id, rec.targetActorId);
		const isIssueClosed = isIssueClosedKind(kind), isOwnerSender = !isIssueClosed && isOwnerSenderId(senderId, kind);
		const isSystemEvent = rawRole === "system" || isNonDiscussionKind(kind);
		// F18: Keep system status events (including summary-less `issue.closed`) even when `text` is empty.
		if (!rawText.trim() && !artifacts && !isSystemEvent) continue;
		if (targetId && targetId.toLowerCase() !== "user" && !isOwnerSender && !isSystemEvent) continue;
		const senderName = pickString(rec.senderName) ?? (senderId && senderId !== "user" ? actors?.get(senderId)?.name : undefined) ?? pickString(rec.from, rec.sender_id);
		const role: WireMessage["role"] =
			isIssueClosed ? "system"
				: rawRole === "user" || rawRole === "assistant" || rawRole === "system" || rawRole === "agent" ? rawRole
					: isOwnerSender ? "user"
						: isSystemEvent ? "system"
							: isRootActorId(senderId) ? "assistant" : "agent";
		const rawId = pickString(rec.id) ?? (typeof rec.id === "number" ? String(rec.id) : undefined) ?? pickString(rec.ref) ?? "";
		const seq = replySeq(rec, rawId);
		const id = seq !== undefined && (!rawId || /^(?:inbox:)?\d+$/.test(rawId)) ? `inbox:${seq}` : (rawId || `reply-${i}`);
		const seenAt = rec.seenAt === null ? null : pickNumber(rec.seenAt, rec.console_seen_at);
		const signal = pickString(rec.signal);
		const updatedAt = pickNumber(rec.updatedAt, rec.updated_at), clientMutationId = pickString(rec.clientMutationId, payloadRec?.clientMutationId);
		const rawMeta = asRecord(rec.meta), extras: Record<string, unknown> = {};
		for (const k of TRACE_KEYS) { const v = rec[k] ?? (k === "turnId" ? pickString(payloadRec?.turnId, payloadRec?.turn_id) : undefined); if (v !== undefined) extras[k] = v; }
		const closeStatus = isIssueClosed ? pickString(rec.status, payloadRec?.status) : undefined;
		if (closeStatus && rawMeta?.status === undefined) extras.status = closeStatus;
		const meta = rawMeta || Object.keys(extras).length > 0 ? { ...extras, ...(rawMeta ?? {}) } : undefined;
		const receipt = asRecord(rec.receipt) as WireMessage["receipt"] | null;
		out.push(normalizeIncomingMessage({
			id, ...(seq !== undefined ? { seq } : {}), threadId: pickString(rec.threadId) ?? `issue:${issueId}`,
			issueId: pickString(rec.issueId, rec.about, rec.ref_id) ?? issueId, senderId, ...(senderName ? { senderName } : {}),
			role, ...(kind ? { kind } : {}), text: normalizeEscapedNewlines(rawText),
			createdAt: pickNumber(rec.createdAt, rec.at, rec.created_at) ?? 0,
			...definedFields({ updatedAt, clientMutationId, seenAt, signal: isOwnerSignal(signal) ? signal : undefined, receipt: receipt ?? undefined, artifacts, meta }),
		}));
	}
	return out;
}

const msgKey = (m: WireMessage): string => { const s = issueInboxSeq(m); return s > 0 ? `seq:${s}` : `id:${m.id.replace(/^inbox:/, "")}`; };

function mergePair(detail: WireMessage, live: WireMessage): WireMessage {
	const seq = resolveInboxMessageSeq(live) || resolveInboxMessageSeq(detail) || resolveMessageSeq(live) || resolveMessageSeq(detail) || undefined;
	const seenAt = typeof live.seenAt === "number" && live.seenAt > 0 ? live.seenAt : typeof detail.seenAt === "number" && detail.seenAt > 0 ? detail.seenAt : (live.seenAt ?? detail.seenAt);
	const meta = detail.meta && live.meta ? { ...detail.meta, ...live.meta } : (live.meta ?? detail.meta);
	const merged: WireMessage = { ...detail, ...live, ...(seq !== undefined ? { seq } : {}), ...(seenAt !== undefined ? { seenAt } : {}), receipt: live.receipt ?? detail.receipt, signal: live.signal ?? detail.signal, artifacts: live.artifacts ?? detail.artifacts, ...(meta ? { meta } : {}) };
	delete merged.pending;
	return merged;
}

/** Merges historical `/api/issues/:id` replies with live SyncStore messages, deduplicated by seq/id/mutation and stably sorted. */
export function mergeIssueMessages(detailReplies: readonly WireMessage[], storeMessages: readonly WireMessage[]): readonly WireMessage[] {
	if (detailReplies.length === 0) return storeMessages;
	const byKey = new Map<string, WireMessage>(), byMut = new Map<string, string>(), opts: Array<{ key: string; msg: WireMessage }> = [];
	for (const m of storeMessages) {
		const k = msgKey(m);
		byKey.set(k, m);
		if (m.clientMutationId) byMut.set(m.clientMutationId, k);
		if (m.role === "user" && m.id[0] === "o" && !issueInboxSeq(m)) opts.push({ key: k, msg: m });
	}
	const claimed = new Set<string>();
	for (const r of detailReplies) {
		const k = msgKey(r), existing = byKey.get(k);
		if (existing) { byKey.set(k, existing.id.startsWith("opt:") ? mergePair(existing, r) : mergePair(r, existing)); continue; }
		if (r.clientMutationId && byMut.has(r.clientMutationId)) {
			const mk = byMut.get(r.clientMutationId)!, opt = byKey.get(mk);
			if (opt?.id.startsWith("opt:")) { byKey.delete(mk); byKey.set(k, mergePair(opt, r)); }
			continue;
		}
		const hit = r.role === "user" ? opts.find(({ key: ok, msg: o }) => !claimed.has(ok) && o.pending === false && o.text.trim() === r.text.trim() && r.createdAt >= o.createdAt - 5_000 && r.createdAt <= o.createdAt + 120_000) : undefined;
		if (hit) { claimed.add(hit.key); byKey.delete(hit.key); }
		byKey.set(k, r);
	}
	return [...byKey.values()].sort(compareMessages);
}

function isRawRepliesStale(raw: unknown, summary: WireIssueSummary | undefined, maxStoreSeq: number): boolean {
	if (!summary) return false;
	if (summary.updatedAt && readRawUpdatedAt(raw) > 0 && readRawUpdatedAt(raw) < summary.updatedAt) return true;
	const expected = summary.latestUnreadSeq ?? 0;
	if (expected <= 0 || maxStoreSeq >= expected) return false;
	const rec = asRecord(raw), rawReplies = Array.isArray(rec?.replies) ? rec.replies : [];
	let maxRaw = normalizeInboxSeq(pickNumber(rec?.latestUnreadSeq) ?? 0);
	for (const item of rawReplies) maxRaw = Math.max(maxRaw, replySeq(asRecord(item)) ?? 0);
	return maxRaw < expected;
}

interface OlderRepliesState { issueId: string; replies: readonly WireMessage[]; oldestSeq: number | null; hasMore: boolean | null; loading: boolean; error: string | null; }

/** Loads & caches full historical replies from `GET /api/issues/:id` for ChatPane with race protection, ColdCache dedupe, and cursor pagination. */
export function useIssueReplies(
	issueId: string | null,
	{ enabled, store = defaultSyncStore, cache = defaultColdCache, fetchImpl }: { enabled: boolean; store?: SyncStore; cache?: ColdCache; fetchImpl?: typeof fetch },
) {
	const summary = useIssueById(enabled && issueId ? issueId : undefined, store);
	const actorsMap = useActorsMap(store);
	const hydrateGen = useSyncSlice((s) => s.getHydrateGen(), Object.is, store);
	const connectionStatus = useSyncSlice((s) => s.getConnectionStatus(), Object.is, store);
	const reconnectGen = hydrateGen > 1 ? hydrateGen : 0;
	const maxStoreSeq = useSyncSlice((s) => (enabled && issueId ? s.getIssueMaxSeq(issueId) : 0), Object.is, store, enabled && issueId ? store.subscribeMessages : () => () => {});
	const cacheKey = enabled && issueId ? issueDetailCacheKey(issueId, true) : "";
	const detailPath = enabled && issueId ? issueDetailPath(issueId, true) : "";
	const [loaded, setLoaded] = useState<{ issueId: string; raw: unknown } | null>(() => {
		const hit = cacheKey && issueId ? cache.peek<unknown>(cacheKey) : undefined;
		return hit !== undefined && issueId ? { issueId, raw: hit } : null;
	});
	const [olderState, setOlderState] = useState<OlderRepliesState | null>(null);
	const [settledSig, setSettledSig] = useState(""), [failed, setFailed] = useState<{ sig: string; message: string } | null>(null), [retryNonce, setRetryNonce] = useState(0), [hydrating, setHydrating] = useState(false);
	const inflightRef = useRef<{ key: string; sig: string; updatedAt: number; ctrl: AbortController } | null>(null), selfInvalidatingRef = useRef(false), failedRef = useRef(failed);
	const olderInflightRef = useRef<{ issueId: string; ctrl: AbortController } | null>(null);
	failedRef.current = failed;
	const invalidateSelf = useCallback((k: string) => { selfInvalidatingRef.current = true; try { cache.invalidate(k); } finally { selfInvalidatingRef.current = false; } }, [cache]);
	const cachedNow = enabled && issueId && cacheKey ? cache.peek<unknown>(cacheKey) : undefined;
	const staleSig = enabled && issueId && cacheKey ? `${cacheKey}|${reconnectGen}|${summary?.updatedAt ?? 0}|${summary?.latestUnreadSeq ?? 0}|${retryNonce}` : "";
	const cacheStale = cachedNow !== undefined && settledSig !== staleSig && (isRawRepliesStale(cachedNow, summary, maxStoreSeq) || (reconnectGen > 0 && !String(cache.getVersion(cacheKey)).startsWith(`gen:${reconnectGen}|`)));
	const hasFreshCache = cachedNow !== undefined && !cacheStale;
	const canFetch = typeof (fetchImpl ?? globalThis.fetch) === "function";
	const needsFetch = Boolean(enabled && issueId && cacheKey && canFetch && !hasFreshCache && settledSig !== staleSig);
	useEffect(() => { if (hydrating) setHydrating(false); }, [hydrating]);

	const abortInflight = useCallback(() => { inflightRef.current?.ctrl.abort(); inflightRef.current = null; olderInflightRef.current?.ctrl.abort(); olderInflightRef.current = null; }, []);
	const retry = useCallback(() => {
		if (!cacheKey) return;
		abortInflight(); setOlderState(null); invalidateSelf(cacheKey); setFailed(null); setRetryNonce((n) => n + 1);
	}, [abortInflight, invalidateSelf, cacheKey]);

	const prevConnStatusRef = useRef(connectionStatus);
	useEffect(() => {
		const prev = prevConnStatusRef.current; prevConnStatusRef.current = connectionStatus;
		if (connectionStatus === "open" && prev !== "open" && failed !== null && enabled && issueId && cacheKey) { setFailed(null); setRetryNonce((n) => n + 1); }
	}, [connectionStatus, failed, enabled, issueId, cacheKey]);

	useEffect(() => {
		if (!enabled || !issueId || !cacheKey) return;
		return cache.subscribe(cacheKey, () => {
			if (selfInvalidatingRef.current) return;
			const hit = cache.peek<unknown>(cacheKey);
			if (hit !== undefined) { setHydrating(true); setLoaded((p) => (p?.issueId === issueId && Object.is(p.raw, hit) ? p : { issueId, raw: hit })); setFailed(null); }
			else if (failedRef.current !== null) { setFailed(null); setRetryNonce((n) => n + 1); }
		});
	}, [enabled, issueId, cacheKey, cache]);

	useEffect(() => abortInflight, [abortInflight, cacheKey, cache, fetchImpl]);

	useEffect(() => {
		if (!enabled || !issueId || !cacheKey) return;
		if (hasFreshCache) { setLoaded((p) => (p?.issueId === issueId && Object.is(p.raw, cachedNow) ? p : { issueId, raw: cachedNow })); setFailed(null); return; }
		if (!needsFetch) return;
		// A sibling effect may already have evicted this value and started a shared request.
		if (cacheStale && cache.peek(cacheKey) === cachedNow && !cache.invalidateIfStale(cacheKey, `gen:${reconnectGen}:${summary?.updatedAt ?? 0}:${summary?.latestUnreadSeq ?? 0}`)) invalidateSelf(cacheKey);
		const active = inflightRef.current;
		if (active && active.key === cacheKey && active.sig === staleSig && !active.ctrl.signal.aborted) return;
		const nextUpdatedAt = summary?.updatedAt ?? 0;
		const supersedingSameUpdatedAt = Boolean(active && active.key === cacheKey && active.sig !== staleSig && active.updatedAt === nextUpdatedAt);
		active?.ctrl.abort();
		if (supersedingSameUpdatedAt) invalidateSelf(cacheKey);
		const ctrl = new AbortController(), fetchSig = staleSig, clearGenAtStart = cache.getClearGen();
		inflightRef.current = { key: cacheKey, sig: fetchSig, updatedAt: nextUpdatedAt, ctrl };
		cache.fetchJson<unknown>(cacheKey, detailPath, { signal: ctrl.signal, fetchImpl, ...(reconnectGen > 0 ? { version: `gen:${reconnectGen}|` } : {}) })
			.then((data) => { if (inflightRef.current?.ctrl === ctrl) inflightRef.current = null; if (!ctrl.signal.aborted) { setHydrating(true); setLoaded({ issueId, raw: data }); setFailed(null); setSettledSig(fetchSig); } })
			.catch((err: unknown) => {
				if (inflightRef.current?.ctrl === ctrl) inflightRef.current = null;
				if (ctrl.signal.aborted) return;
				if (isAbortError(err)) {
					if (cache.getClearGen() !== clearGenAtStart) setRetryNonce((n) => n + 1);
					return;
				}
				setFailed({ sig: fetchSig, message: errorMessage(err, "加载工单回复失败") }); setSettledSig(fetchSig);
			});
	}, [enabled, issueId, cacheKey, detailPath, cache, fetchImpl, reconnectGen, hasFreshCache, cachedNow, needsFetch, cacheStale, staleSig, summary?.updatedAt, summary?.latestUnreadSeq, invalidateSelf]);

	const deleted = useSyncSlice(s => s.deletedMessages, Object.is, store, store.subscribeMessages);
	const activeRaw = !enabled || !issueId ? null : loaded?.issueId === issueId ? loaded.raw : (cachedNow ?? null);
	const rawRec = asRecord(activeRaw);
	const initialReplies = useMemo(() => {
		if (!enabled || !issueId || !rawRec) return EMPTY;
		const normalized = normalizeIssueReplies(rawRec.replies, issueId, actorsMap);
		return normalized.length > 0 ? normalized : EMPTY;
	}, [enabled, issueId, rawRec, actorsMap]);
	const initialOldestSeq = useMemo(() => minRawReplySeq(rawRec?.replies) ?? null, [rawRec]);
	const repliesTotal = pickNumber(rawRec?.repliesTotal) ?? null;
	const activeOlder = enabled && issueId && olderState?.issueId === issueId ? olderState : null;
	const oldestSeq = activeOlder?.oldestSeq ?? initialOldestSeq;
	const initialHasMore = Boolean(enabled && issueId && rawRec && (typeof rawRec.hasMoreReplies === "boolean" ? rawRec.hasMoreReplies : Boolean(rawRec.repliesTruncated) || (repliesTotal !== null && initialReplies.length < repliesTotal)));
	const hasMoreReplies = activeOlder?.hasMore ?? Boolean(initialHasMore && (oldestSeq ?? 0) > 1);
	const loadingOlderReplies = Boolean(activeOlder?.loading), olderRepliesError = activeOlder?.error ?? null;

	const loadOlderReplies = useCallback(() => {
		if (!enabled || !issueId || !canFetch || loadingOlderReplies || !hasMoreReplies || oldestSeq === null || oldestSeq <= 1) return;
		const active = olderInflightRef.current;
		if (active && active.issueId === issueId && !active.ctrl.signal.aborted) return;
		active?.ctrl.abort();
		const ctrl = new AbortController(), targetIssueId = issueId, cursor = oldestSeq;
		const baseOf = (prev: OlderRepliesState | null): OlderRepliesState => prev?.issueId === targetIssueId ? prev : { issueId: targetIssueId, replies: EMPTY, oldestSeq: cursor, hasMore: hasMoreReplies, loading: false, error: null };
		olderInflightRef.current = { issueId: targetIssueId, ctrl };
		setOlderState((prev) => ({ ...baseOf(prev), loading: true, error: null }));
		void apiFetch<Record<string, unknown>>(`/api/issues/${encodeURIComponent(targetIssueId)}?beforeSeq=${encodeURIComponent(String(cursor))}&limit=100`, { signal: ctrl.signal, fetchImpl })
			.then((data) => {
				if (olderInflightRef.current?.ctrl === ctrl) olderInflightRef.current = null;
				if (ctrl.signal.aborted) return;
				const rec = asRecord(data), pageReplies = normalizeIssueReplies(rec?.replies, targetIssueId, actorsMap), pageMinSeq = minRawReplySeq(rec?.replies);
				const pageHasMore = typeof rec?.hasMoreReplies === "boolean" ? rec.hasMoreReplies : Boolean(rec?.repliesTruncated);
				setOlderState((prev) => {
					const prevReplies = prev?.issueId === targetIssueId ? prev.replies : EMPTY;
					const nextOldest = pageMinSeq !== undefined ? Math.min(cursor, pageMinSeq) : cursor;
					const madeProgress = pageReplies.length > 0 && (pageMinSeq === undefined || pageMinSeq < cursor);
					return { issueId: targetIssueId, replies: pageReplies.length > 0 ? mergeIssueMessages(pageReplies, prevReplies) : prevReplies, oldestSeq: nextOldest, hasMore: madeProgress && pageHasMore && nextOldest > 1, loading: false, error: null };
				});
			})
			.catch((err: unknown) => {
				if (olderInflightRef.current?.ctrl === ctrl) olderInflightRef.current = null;
				if (!ctrl.signal.aborted && !isAbortError(err)) setOlderState((prev) => ({ ...baseOf(prev), loading: false, error: errorMessage(err, "加载更早工单回复失败") }));
			});
	}, [enabled, issueId, canFetch, loadingOlderReplies, hasMoreReplies, oldestSeq, fetchImpl, actorsMap]);

	const replies = useMemo(() => {
		const merged = activeOlder?.replies.length ? mergeIssueMessages(activeOlder.replies, initialReplies) : initialReplies;
		if (merged.length === 0) return EMPTY;
		if (deleted.size === 0) return merged;
		const filtered = merged.filter((m) => !deleted.has(m.id));
		return filtered.length > 0 ? filtered : EMPTY;
	}, [activeOlder, initialReplies, deleted]);
	const error = enabled && issueId && !hasFreshCache && failed?.sig === staleSig ? failed.message : null;
	const loadedOk = Boolean(enabled && issueId && !needsFetch && !error && (rawRec !== null || !canFetch));
	const { issueUpdatedAt, maxArtifactUpdatedAt } = useMemo(() => {
		if (!rawRec) return { issueUpdatedAt: 0, maxArtifactUpdatedAt: 0 };
		const nested = asRecord(rawRec.issue);
		const updatedAt = Math.max(
			pickNumber(rawRec.updatedAt) ?? 0,
			pickNumber(nested?.updatedAt) ?? 0,
			pickNumber(asRecord(rawRec.latestClose)?.createdAt) ?? 0,
			pickNumber(asRecord(nested?.latestClose)?.createdAt) ?? 0,
		);
		let maxArt = 0;
		for (const list of [
			rawRec.artifactTabs,
			nested?.artifactTabs,
			rawRec.unsyncedReplyArtifacts,
			nested?.unsyncedReplyArtifacts,
		]) {
			if (!Array.isArray(list)) continue;
			for (const entry of list) {
				const ts = pickNumber(asRecord(entry)?.updatedAt) ?? 0;
				if (ts > maxArt) maxArt = ts;
			}
		}
		return { issueUpdatedAt: updatedAt, maxArtifactUpdatedAt: maxArt };
	}, [rawRec]);
	const issue = useMemo(() => rawRec ? normalizeWireIssueSummary(rawRec) : null, [rawRec]);
	return { issue, replies, loading: needsFetch || hydrating, loadedOk, issueUpdatedAt, maxArtifactUpdatedAt, error, retry, hasMoreReplies, repliesTotal, loadingOlderReplies, olderRepliesError, loadOlderReplies };
}
