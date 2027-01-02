/** Single-source Owner Left-Rail client & optimistic reconciler. */
import { useEffect, useSyncExternalStore } from "react";
import type { ConnectionStatus, OwnerRailProjection, WireIssueSummary, WireOwnerRailCounts, WireOwnerRailItem } from "../core/protocol/types.ts";
import { scrubRootName } from "../core/state/actor-label.ts";
import { isClosedIssueState, normalizeInboxSeq } from "../core/state/issue-classify.ts";
import { asRecord, createListeners, errorMessage, isAbortError, pickNullableString, pickNumber, pickString, raceWithAbort } from "../core/state/utils.ts";
import { apiFetch, readResponseBody, resolveApiUrl, throwHttpError } from "./api.ts";
import { syncStore, type SyncStore } from "./sync-store.ts";
export const OWNER_RAIL_PATH = "/api/issues/owner-rail";
export const OWNER_RAIL_TIMEOUT_MS = 15_000;
const SSE_DEBOUNCE_MS = 50, SSE_MAX_WAIT_MS = 250;
const n0 = (...v: unknown[]) => pickNumber(...v) ?? 0;
const s0 = (...v: unknown[]) => pickNullableString(...v) ?? null;
function normalizeItem(raw: unknown, fallbackSection: "pending" | "recent"): WireOwnerRailItem | null {
	const r = asRecord(raw), id = r ? pickString(r.id) : undefined;
	if (!r || !id) return null;
	const openRequests = Array.isArray(r.openRequests) ? r.openRequests : [], openRequestCount = Math.max(0, Math.trunc(pickNumber(r.openRequestCount) ?? openRequests.length));
	const rawAtt = pickString(r.attentionKind), attentionKind: "needs_reply" | "unread" | null = rawAtt === "needs_reply" || rawAtt === "unread" ? rawAtt : null;
	const numMatch = /^I(\d+)$/i.exec(id);
	return {
		id, num: Math.trunc(pickNumber(r.num) ?? (numMatch ? Number.parseInt(numMatch[1]!, 10) : 0)),
		title: scrubRootName(pickString(r.title) ?? id), status: pickString(r.status) ?? "todo", priority: pickNumber(r.priority) ?? 2,
		projectId: s0(r.projectId, r.project_id), assigneeId: s0(r.assigneeId, r.assignee_id),
		deferUntil: pickNumber(r.deferUntil, r.defer_until) ?? null, createdBy: s0(r.createdBy, r.created_by),
		createdAt: n0(r.createdAt, r.created_at), updatedAt: n0(r.updatedAt, r.updated_at), ownerExposedAt: n0(r.ownerExposedAt, r.owner_exposed_at),
		section: r.section === "pending" || r.section === "recent" ? r.section : fallbackSection,
		attentionKind, openRequestCount, openRequests: openRequests as WireOwnerRailItem["openRequests"], latestOpenRequestAt: n0(r.latestOpenRequestAt),
		latestVisibleSeq: normalizeInboxSeq(n0(r.latestVisibleSeq)), lastReadSeq: normalizeInboxSeq(n0(r.lastReadSeq)),
		lastReadAt: n0(r.lastReadAt), manualUnread: r.manualUnread === true, starred: r.starred === true,
		isUnread: r.isUnread === true, hasUnreadDeliverable: r.hasUnreadDeliverable === true, lastActivityAt: n0(r.lastActivityAt),
		latestClose: (asRecord(r.latestClose) as WireOwnerRailItem["latestClose"]) ?? null,
		result: typeof r.result === "string" ? scrubRootName(r.result) : null,
	};
}
function computeCounts(pending: readonly WireOwnerRailItem[], recent: readonly WireOwnerRailItem[]): WireOwnerRailCounts {
	let pendingNeedsReply = 0, pendingUnread = 0, unread = 0;
	for (const it of pending) { if (it.attentionKind === "needs_reply") pendingNeedsReply += 1; else if (it.attentionKind === "unread") pendingUnread += 1; if (it.isUnread) unread += 1; }
	for (const it of recent) if (it.isUnread) unread += 1;
	return { pending: pending.length, pendingNeedsReply, pendingUnread, recent: recent.length, unread, totalExposed: pending.length + recent.length };
}
const ITEM_KEYS = "id num title status priority projectId assigneeId deferUntil ownerExposedAt section attentionKind openRequestCount latestOpenRequestAt latestVisibleSeq lastReadSeq lastReadAt manualUnread starred isUnread hasUnreadDeliverable lastActivityAt result".split(" ") as (keyof WireOwnerRailItem)[];
const COUNT_KEYS = "pending pendingNeedsReply pendingUnread recent unread totalExposed".split(" ") as (keyof WireOwnerRailCounts)[];
function normalizeOwnerRailProjection(raw: unknown): OwnerRailProjection | null {
	const rec = asRecord(raw);
	if (!rec || !Array.isArray(rec.pending) || !Array.isArray(rec.recent)) return null;
	const norm = (arr: unknown[], s: "pending" | "recent") => arr.map((it) => normalizeItem(it, s)).filter((x): x is WireOwnerRailItem => x !== null);
	const pending = norm(rec.pending, "pending"), recent = norm(rec.recent, "recent"), computed = computeCounts(pending, recent), rc = asRecord(rec.counts);
	const counts = rc ? (Object.fromEntries(COUNT_KEYS.map((k) => [k, Math.trunc(pickNumber(rc[k]) ?? computed[k])])) as unknown as WireOwnerRailCounts) : computed;
	return { pending, recent, counts, ...(rec.hasMoreRecent === true ? { hasMoreRecent: true } : {}) };
}
const sameItem = (a: WireOwnerRailItem, b: WireOwnerRailItem): boolean => ITEM_KEYS.every((k) => a[k] === b[k]) && a.openRequests.length === b.openRequests.length && a.openRequests.every((r, i) => r.inboxSeq === b.openRequests[i]?.inboxSeq && r.summary === b.openRequests[i]?.summary);
const sameProjection = (a: OwnerRailProjection | null, b: OwnerRailProjection | null): boolean =>
	a === b || Boolean(a && b && a.hasMoreRecent === b.hasMoreRecent && a.pending.length === b.pending.length && a.recent.length === b.recent.length && COUNT_KEYS.every((k) => a.counts[k] === b.counts[k]) && a.pending.every((it, i) => sameItem(it, b.pending[i]!)) && a.recent.every((it, i) => sameItem(it, b.recent[i]!)));
const cmpPending = (a: WireOwnerRailItem, b: WireOwnerRailItem) => a.priority - b.priority || (a.attentionKind === "needs_reply" ? 0 : 1) - (b.attentionKind === "needs_reply" ? 0 : 1) || b.lastActivityAt - a.lastActivityAt || b.num - a.num;
const cmpRecent = (a: WireOwnerRailItem, b: WireOwnerRailItem) => b.lastActivityAt - a.lastActivityAt || b.num - a.num;
function replaceRailItem(rail: OwnerRailProjection, issueId: string, fn: (item: WireOwnerRailItem) => WireOwnerRailItem | null): OwnerRailProjection {
	const pIdx = rail.pending.findIndex((it) => it.id === issueId);
	const rIdx = pIdx === -1 ? rail.recent.findIndex((it) => it.id === issueId) : -1;
	if (pIdx === -1 && rIdx === -1) return rail;
	const cur = pIdx !== -1 ? rail.pending[pIdx]! : rail.recent[rIdx]!, next = fn(cur);
	if (next === cur) return rail;
	const pending = [...rail.pending], recent = [...rail.recent];
	if (pIdx !== -1) pending.splice(pIdx, 1); else recent.splice(rIdx, 1);
	if (next?.section === "pending") { pending.push(next); pending.sort(cmpPending); }
	else if (next) { recent.push(next); recent.sort(cmpRecent); }
	// Server totals also include unloaded rows. Apply just the visible delta.
	const before = computeCounts(rail.pending, rail.recent), after = computeCounts(pending, recent);
	const counts = { ...rail.counts };
	for (const key of COUNT_KEYS) counts[key] = Math.max(0, counts[key] + after[key] - before[key]);
	return { ...rail, pending, recent, counts };
}
export const removeRailIssue = (rail: OwnerRailProjection, id: string) => replaceRailItem(rail, id, () => null);
export function applyOwnerRailReadOptimistic(rail: OwnerRailProjection, issueId: string, opts: { lastReadSeq?: number; lastReadAt?: number; clearManualUnread?: boolean }): OwnerRailProjection {
	return replaceRailItem(rail, issueId, (it) => {
		const closed = isClosedIssueState(it.status), lastReadSeq = Math.max(it.lastReadSeq, opts.lastReadSeq !== undefined ? normalizeInboxSeq(opts.lastReadSeq) : it.lastReadSeq);
		const lastReadAt = Math.max(it.lastReadAt, opts.lastReadAt ?? Date.now()), manualUnread = opts.clearManualUnread ? false : it.manualUnread;
		const closedDeliverableRemaining = closed && opts.clearManualUnread === false && opts.lastReadAt !== undefined && it.lastActivityAt > lastReadAt;
		const isUnread = manualUnread || (closed ? it.isUnread && ((opts.lastReadSeq !== undefined && it.latestVisibleSeq > lastReadSeq) || closedDeliverableRemaining) : it.latestVisibleSeq > lastReadSeq);
		const attentionKind: "needs_reply" | "unread" | null = !closed && it.openRequestCount > 0 ? "needs_reply" : isUnread ? "unread" : null;
		return { ...it, lastReadSeq, lastReadAt, manualUnread, isUnread, attentionKind, section: attentionKind ? "pending" : "recent" };
	});
}
export const applyOwnerRailUnreadOptimistic = (rail: OwnerRailProjection, issueId: string): OwnerRailProjection => replaceRailItem(rail, issueId, (it) => ({
	...it, manualUnread: true, isUnread: true, attentionKind: !isClosedIssueState(it.status) && it.openRequestCount > 0 ? "needs_reply" : "unread", section: "pending",
}));
export const applyOwnerRailFlagOptimistic = (rail: OwnerRailProjection, issueId: string, starred: boolean): OwnerRailProjection => replaceRailItem(rail, issueId, (it) => (it.starred === starred ? it : { ...it, starred }));
interface OwnerRailRuntime {
	etag?: string; gen: number; conn: ConnectionStatus; at: number; fly: Promise<OwnerRailProjection | null> | null; ctrl: AbortController | null;
	fSeq: number; fGen: number; fBypass: boolean; fFetch?: typeof fetch;
	pRef: boolean; pBypass: boolean; pFetch?: typeof fetch; pJson?: (path: string, signal: AbortSignal) => Promise<unknown>;
	timer: ReturnType<typeof setTimeout> | null; t0: number; mounts: number; detach: (() => void) | null; pref?: typeof fetch;
	status: { loading: boolean; error: string | null }; listeners: ReturnType<typeof createListeners>;
}
const runtimeByStore = new WeakMap<SyncStore, OwnerRailRuntime>();
function getRuntime(store: SyncStore): OwnerRailRuntime {
	let rt = runtimeByStore.get(store);
	if (!rt) { rt = { gen: store.getHydrateGen(), conn: store.getConnectionStatus(), at: 0, fly: null, ctrl: null, fSeq: -1, fGen: -1, fBypass: false, pRef: false, pBypass: false, timer: null, t0: 0, mounts: 0, detach: null, status: { loading: false, error: null }, listeners: createListeners() }; runtimeByStore.set(store, rt); }
	return rt;
}
function setRailStatus(rt: OwnerRailRuntime, loading: boolean, error: string | null): void {
	if (rt.status.loading === loading && rt.status.error === error) return;
	rt.status = { loading, error }; rt.listeners.emit();
}
function clearInFlight(rt: OwnerRailRuntime): void { rt.ctrl = rt.fly = null; rt.fSeq = rt.fGen = -1; rt.fBypass = false; rt.fFetch = undefined; }
function clearPending(rt: OwnerRailRuntime): void { rt.pRef = rt.pBypass = false; rt.pFetch = rt.pJson = undefined; }
function clearTimer(rt: OwnerRailRuntime): void { if (rt.timer !== null) { clearTimeout(rt.timer); rt.timer = null; } rt.t0 = 0; }
function queueStaleRefetch(rt: OwnerRailRuntime): void { rt.etag = undefined; rt.pRef = rt.pBypass = true; }
export function resetOwnerRailRuntime(store: SyncStore = syncStore): void {
	const rt = runtimeByStore.get(store);
	if (!rt) return;
	clearTimer(rt); rt.ctrl?.abort(); clearInFlight(rt); clearPending(rt);
	rt.etag = undefined; rt.at = 0; rt.gen = store.getHydrateGen(); rt.conn = store.getConnectionStatus();
	setRailStatus(rt, false, null);
}
export async function refreshOwnerRail(
	store: SyncStore = syncStore,
	opts: { fetchImpl?: typeof fetch; loadJson?: (path: string, signal: AbortSignal) => Promise<unknown>; bypassEtag?: boolean; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<OwnerRailProjection | null> {
	const rt = getRuntime(store), cur = () => store.getOwnerRail(), fetchImpl = opts.fetchImpl ?? rt.pref ?? (typeof globalThis.fetch === "function" ? globalThis.fetch : undefined);
	if (!opts.loadJson && !fetchImpl) return cur();
	clearTimer(rt);
	if (rt.gen !== store.getHydrateGen()) { rt.gen = store.getHydrateGen(); rt.etag = undefined; }
	const wantBypass = Boolean(opts.bypassEtag || store.isOwnerRailOptimistic());
	if (rt.fly) {
		const covered = rt.fSeq >= store.getOwnerRailDirtySeq() && rt.fGen === store.getOwnerRailMutationGen() && (!wantBypass || rt.fBypass) && (!opts.fetchImpl || rt.fFetch === opts.fetchImpl);
		if (!covered) { rt.pRef = true; rt.pBypass ||= wantBypass; if (opts.fetchImpl) rt.pFetch = opts.fetchImpl; if (opts.loadJson) rt.pJson = opts.loadJson; }
		return rt.fly;
	}
	const startGen = store.getOwnerRailMutationGen(), capturedDirtySeq = store.getOwnerRailDirtySeq(), controller = new AbortController();
	const onAbort = () => controller.abort(opts.signal?.reason);
	if (opts.signal) { if (opts.signal.aborted) return cur(); opts.signal.addEventListener("abort", onAbort, { once: true }); }
	const timeoutMs = opts.timeoutMs ?? OWNER_RAIL_TIMEOUT_MS;
	let timedOut = false, timeoutTimer: ReturnType<typeof setTimeout> | null = timeoutMs > 0 && Number.isFinite(timeoutMs) ? setTimeout(() => { timeoutTimer = null; timedOut = true; controller.abort(new Error("timeout")); }, timeoutMs) : null;
	const useEtag = Boolean(!opts.loadJson && rt.etag && !wantBypass), headers: Record<string, string> = { accept: "application/json", ...(useEtag && rt.etag ? { "if-none-match": rt.etag } : {}) };
	rt.fSeq = capturedDirtySeq; rt.fGen = startGen; rt.fBypass = !useEtag; rt.fFetch = opts.loadJson ? undefined : fetchImpl;
	setRailStatus(rt, true, null);
	const done = () => { setRailStatus(rt, false, null); return cur(); };
	const run = (async (): Promise<OwnerRailProjection | null> => {
		try {
			let parsed: unknown, nextEtag: string | undefined;
			if (opts.loadJson) parsed = await raceWithAbort(opts.loadJson(OWNER_RAIL_PATH, controller.signal), controller.signal);
			else {
				const res = await raceWithAbort(fetchImpl!(resolveApiUrl(OWNER_RAIL_PATH), { method: "GET", credentials: "include", headers, signal: controller.signal }), controller.signal);
				if (res.status === 304) {
					rt.at = Date.now();
					if (store.getOwnerRailMutationGen() === startGen && store.getOwnerRailDirtySeq() === capturedDirtySeq && !store.isOwnerRailOptimistic()) store.markOwnerRailSynced(capturedDirtySeq);
					else if (!store.isOwnerRailOptimistic() || store.getOwnerRailMutationGen() !== startGen) queueStaleRefetch(rt);
					return done();
				}
				parsed = await readResponseBody(res, true, controller.signal);
				if (!res.ok) throwHttpError(res, parsed, `Owner rail fetch failed (${res.status})`, true);
				nextEtag = res.headers.get("etag") ?? undefined;
			}
			rt.at = Date.now();
			const normalized = normalizeOwnerRailProjection(parsed);
			if (!normalized) return done();
			const genChanged = store.getOwnerRailMutationGen() !== startGen, dirtyGrew = store.getOwnerRailDirtySeq() > capturedDirtySeq;
			if (genChanged) { queueStaleRefetch(rt); return done(); }
			const canApply = cur() === null || capturedDirtySeq >= store.getOwnerRailSyncedSeq();
			if (canApply) {
				if (!sameProjection(cur(), normalized)) store.setOwnerRail(normalized, capturedDirtySeq);
				else store.markOwnerRailSynced(capturedDirtySeq, true);
			}
			if (dirtyGrew) {
				if (store.getConnectionStatus() === "open" && cur() !== null) { rt.etag = undefined; store.invalidateOwnerRail(); }
				else queueStaleRefetch(rt);
			} else if (canApply) rt.etag = nextEtag;
			return done();
		} catch (err) {
			if (rt.ctrl === controller) {
				const aborted = Boolean(opts.signal?.aborted) || (isAbortError(err) && !timedOut);
				setRailStatus(rt, false, aborted ? rt.status.error : timedOut ? "加载工单列表超时，请稍后重试" : errorMessage(err, "加载工单列表失败，请稍后重试"));
			}
			return cur();
		} finally {
			if (timeoutTimer !== null) { clearTimeout(timeoutTimer); timeoutTimer = null; }
			opts.signal?.removeEventListener("abort", onAbort);
			if (rt.ctrl === controller) clearInFlight(rt);
			if (rt.pRef && !opts.signal?.aborted) {
				const nextFetch = rt.pFetch ?? opts.fetchImpl ?? rt.pref, nextLoadJson = nextFetch ? undefined : (rt.pJson ?? opts.loadJson), nextBypass = rt.pBypass;
				clearPending(rt);
				void refreshOwnerRail(store, { fetchImpl: nextFetch, loadJson: nextLoadJson, bypassEtag: nextBypass, timeoutMs: opts.timeoutMs });
			}
		}
	})();
	rt.ctrl = controller; rt.fly = run;
	return run;
}
export function refreshOwnerRailIfActive(store: SyncStore = syncStore, opts: { fetchImpl?: typeof fetch; bypassEtag?: boolean } = {}): void {
	const rt = runtimeByStore.get(store);
	if ((rt && rt.mounts > 0) || store.getOwnerRail() !== null) void refreshOwnerRail(store, opts);
	else store.invalidateOwnerRail();
}

/** Pending is a growing prefix. Recent supports offset paging. Never apply
 * an old page after a sync invalidation, optimistic write or workspace switch. */
export async function loadMoreOwnerRail(store: SyncStore = syncStore, opts: { fetchImpl?: typeof fetch; section?: "pending" | "recent" } = {}): Promise<OwnerRailProjection | null> {
	const current = store.getOwnerRail(), pending = opts.section === "pending";
	if (!current || (pending ? current.pending.length >= current.counts.pending : !current.hasMoreRecent)) return current;
	const generation = store.getOwnerRailMutationGen(), dirty = store.getOwnerRailDirtySeq();
	const query = pending ? `limitPending=${current.pending.length + 40}&limitRecent=0`
		: `limitPending=0&limitRecent=40&offsetRecent=${current.recent.length}`;
	const page = normalizeOwnerRailProjection(await apiFetch(`${OWNER_RAIL_PATH}?${query}`, {
		fetchImpl: opts.fetchImpl ?? getRuntime(store).pref, timeoutMs: OWNER_RAIL_TIMEOUT_MS,
	}));
	if (generation !== store.getOwnerRailMutationGen() || dirty !== store.getOwnerRailDirtySeq()) return store.getOwnerRail();
	if (!page) throw new Error("工单列表数据不完整，请重试");
	const seen = new Set(current.recent.map(item => item.id));
	const merged = pending
		? { ...current, pending: page.pending, counts: page.counts }
		: { ...current, recent: [...current.recent, ...page.recent.filter(item => !seen.has(item.id))], counts: page.counts, hasMoreRecent: page.hasMoreRecent };
	if (!sameProjection(current, merged)) store.setOwnerRail(merged, store.getOwnerRailSyncedSeq());
	return merged;
}
/** Always send an explicit snapshot, even when the rail hasn't loaded yet. */
export const snapshotRequestSeqs = (item: WireOwnerRailItem | undefined, visible?: ReadonlySet<number>): number[] =>
	item?.openRequests.filter(r => !visible || visible.has(r.inboxSeq)).map(r => r.inboxSeq) ?? [];
export function reconcileOwnerRailAfterReply(store: SyncStore, issueId: string, opts: { seenRequestSeqs: readonly number[]; fetchImpl?: typeof fetch; replyAt?: number; pending?: boolean }) {
	const answered = new Set(opts.seenRequestSeqs), replyAt = opts.replyAt ?? Date.now();
	const railWrite = store.patchOwnerRailOptimistic((rail) => replaceRailItem(rail, issueId, (it) => {
		const openRequests = it.openRequests.filter(r => !answered.has(r.inboxSeq));
		const latestOpenRequestAt = openRequests.reduce((at, r) => Math.max(at, r.createdAt), 0);
		const attentionKind = !isClosedIssueState(it.status) && openRequests.length ? "needs_reply" : it.isUnread ? "unread" : null;
		return { ...it, openRequestCount: openRequests.length, openRequests, latestOpenRequestAt, lastActivityAt: Math.max(it.lastActivityAt, replyAt), attentionKind, section: attentionKind ? "pending" : "recent" };
	}), opts.pending ? issueId : undefined);
	if (!opts.pending) refreshOwnerRailIfActive(store, { bypassEtag: true, fetchImpl: opts.fetchImpl });
	return railWrite;
}
export function applyOwnerRailFields(rail: OwnerRailProjection, issueId: string, fields: Partial<WireIssueSummary>, at: number): OwnerRailProjection {
	return replaceRailItem(rail, issueId, it => {
		const { title, priority, status, assigneeId, deferUntil } = fields;
		const next = { ...it, title: title ?? it.title, priority: priority ?? it.priority, status: status ?? it.status,
			assigneeId: assigneeId === undefined ? it.assigneeId : assigneeId,
			deferUntil: deferUntil === undefined ? it.deferUntil : deferUntil };
		if (!status || !isClosedIssueState(status)) return next;
		return { ...next, section: "recent", attentionKind: null, openRequestCount: 0, openRequests: [], latestOpenRequestAt: 0,
			manualUnread: false, isUnread: false, lastActivityAt: Math.max(it.lastActivityAt, at) };
	});
}
export function useOwnerRail(store: SyncStore = syncStore, opts: { fetchImpl?: typeof fetch; enabled?: boolean } = {}): OwnerRailProjection | null {
	const enabled = opts.enabled !== false, fetchImpl = opts.fetchImpl, getRail = () => store.getOwnerRail(), getGen = () => store.getHydrateGen();
	const rail = useSyncExternalStore(store.subscribe, getRail, getRail), hydrateGen = useSyncExternalStore(store.subscribe, getGen, getGen);
	useEffect(() => {
		if (!enabled) return;
		const rt = getRuntime(store);
		rt.mounts += 1;
		if (fetchImpl) rt.pref = fetchImpl;
		// SyncEngine starts one owner-rail request alongside the cold bootstrap and
		// hands its result to this runtime after hydration. Do not start a second
		// request while that cold transport is still connecting.
		// App's default SyncEngine effect starts in the same React commit. Yield
		// only that default cold fetch until the effect has marked the store
		// connecting. Embedded and test stores retain immediate behavior.
		const startInitial = () => {
			if (store.isOwnerRailStale() && store.getConnectionStatus() !== "connecting" && store.getConnectionStatus() !== "resetting" && (!rt.status.error || rt.gen !== store.getHydrateGen())) void refreshOwnerRail(store, { fetchImpl });
		};
		let initialTimer: ReturnType<typeof setTimeout> | null = store === syncStore && !fetchImpl ? setTimeout(() => { initialTimer = null; startInitial(); }, 0) : null;
		if (initialTimer === null) startInitial();
		const unsubDirty = store.subscribeOwnerRailDirty(() => {
			const now = Date.now(), open = store.getConnectionStatus() === "open" && store.getOwnerRail() !== null;
			if (rt.timer === null) rt.t0 = now;
			const wait = Math.max(open ? rt.at + 4_000 - now : 0, Math.min(open ? 1_000 : SSE_DEBOUNCE_MS, (open ? 3_000 : SSE_MAX_WAIT_MS) - Math.max(0, now - rt.t0)));
			if (rt.timer !== null) clearTimeout(rt.timer);
			rt.timer = setTimeout(() => {
				clearTimer(rt);
				if (store.isOwnerRailStale()) void refreshOwnerRail(store, { fetchImpl });
			}, wait);
		});
		if (!rt.detach) {
			rt.conn = store.getConnectionStatus();
			const onVis = () => { if (document.visibilityState === "visible") void refreshOwnerRail(store, { fetchImpl: rt.pref }); };
			const unsubConn = store.subscribe(() => {
				const conn = store.getConnectionStatus(), wasDown = rt.conn !== "open";
				rt.conn = conn;
				if (wasDown && conn === "open" && (rt.status.error || store.isOwnerRailStale())) void refreshOwnerRail(store, { fetchImpl: rt.pref, bypassEtag: Boolean(rt.status.error) });
			});
			const doc = typeof document !== "undefined" ? document : null;
			doc?.addEventListener("visibilitychange", onVis);
			rt.detach = () => { unsubConn(); doc?.removeEventListener("visibilitychange", onVis); rt.detach = null; };
		}
		return () => {
			if (initialTimer !== null) { clearTimeout(initialTimer); initialTimer = null; }
			unsubDirty();
			rt.mounts = Math.max(0, rt.mounts - 1);
			if (rt.mounts === 0) { clearTimer(rt); rt.detach?.(); if (rt.pref === fetchImpl) rt.pref = undefined; }
		};
	}, [store, enabled, fetchImpl, hydrateGen]);
	return rail;
}
export function useOwnerRailStatus(store: SyncStore = syncStore): { loading: boolean; error: string | null } { const rt = getRuntime(store), get = () => rt.status; return useSyncExternalStore(rt.listeners.subscribe, get, get); }
export const useOwnerRailItem = (issueId: string | null | undefined, store: SyncStore = syncStore): WireOwnerRailItem | undefined => { const get = () => (issueId ? store.getOwnerRailItemById(issueId) : undefined); return useSyncExternalStore(store.subscribe, get, get); };
