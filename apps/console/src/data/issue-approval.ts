import type { WireIssueSummary } from "@/core/protocol/types.ts";
import { isDeliverableTabNew, normalizeArtifactPath } from "@/core/state/issue-artifacts.ts";
import { BoundedMap } from "@/core/state/bounded-map.ts";
import { normalizeInboxSeq, type IssueColumn } from "@/core/state/issue-classify.ts";
import { positiveInt } from "@/core/state/utils.ts";
import { apiFetch } from "./api.ts";
import { coldCache } from "./cold-cache.ts";
import { isOwnerSignal, issueDetailCacheKey, normalizeWireIssueSummary } from "./issue-feeds.ts";
import { applyOwnerRailFields, applyOwnerRailFlagOptimistic, applyOwnerRailReadOptimistic, applyOwnerRailUnreadOptimistic, reconcileOwnerRailAfterReply, refreshOwnerRailIfActive, snapshotRequestSeqs } from "./owner-rail.ts";
import { syncStore, type SyncStore } from "./sync-store.ts";
import { writeIssueFlagged, type IssueOwnerStatePatch } from "./sync-store-normalizers.ts";

type IssueActionKind = "reply" | "close" | "cancel" | "return";
type IssueMutationKey = { idempotencyKey?: string; clientMutationId?: string };
function issueMutationKeys(input: IssueMutationKey): IssueMutationKey {
	const key = input.idempotencyKey?.trim() || input.clientMutationId?.trim();
	return key ? { clientMutationId: key, idempotencyKey: key } : {};
}
export interface IssueActionPayload extends IssueMutationKey { kind: IssueActionKind; issueId: string; body: string; }
export type IssueActionSubmitter = (payload: IssueActionPayload) => Promise<void>;
type IssueOptions = { store?: SyncStore; fetchImpl?: typeof fetch; keepalive?: boolean };
interface IssueMutationRes { ok?: boolean; seq?: number; issue?: unknown; }

function statusFields(status: "todo" | "doing" | "done" | "cancelled"): Partial<WireIssueSummary> {
	if (status === "todo" || status === "doing") return { status, state: status, column: status === "todo" ? "queued" : "doing" };
	return { status, state: status, column: "done", deferUntil: null, defer_until: null, ownerSignal: "quiet", owner_signal: "quiet", openRequestCount: 0, manualUnread: false };
}

async function mutateIssue(
	store: SyncStore, issueId: string, fields: Partial<WireIssueSummary>, fetchImpl: typeof fetch | undefined,
	request: () => Promise<IssueMutationRes | null | undefined>, seed?: WireIssueSummary,
): Promise<void> {
	const at = Date.now();
	// Archived issues can be present only in the rail until their detail loads.
	const base = seed ?? store.getIssueById(issueId) ?? normalizeWireIssueSummary(store.getOwnerRailItemById(issueId));
	const rollback = store.patchIssueOptimistic(issueId, fields, base ?? undefined);
	const rail = store.patchOwnerRailOptimistic(current => applyOwnerRailFields(current, issueId, fields, at), issueId);
	try {
		const res = await request();
		const next = normalizeWireIssueSummary(res?.issue, { fallback: store.getIssueById(issueId) });
		if (next) store.upsertIssue(next, positiveInt(res?.seq));
		rail.commit();
	} catch (err) {
		rail.rollback(); rollback?.(); throw err;
	} finally { refreshOwnerRailIfActive(store, { bypassEtag: true, fetchImpl }); }
}

/** Acknowledge only the artifact revisions that were visible when the owner acted. */
export function unreadArtifactVersions(issue?: WireIssueSummary) {
	const entries = (issue?.artifactTabs ?? []).filter(tab => isDeliverableTabNew(tab, issue?.tabSeenAt))
		.map(tab => [normalizeArtifactPath(tab.path!), tab.updatedAt!] as const);
	return entries.length ? Object.fromEntries(entries) : undefined;
}

export async function submitIssueAction(payload: IssueActionPayload, signal?: AbortSignal, { store = syncStore, fetchImpl, keepalive }: IssueOptions = {}): Promise<void> {
	const id = encodeURIComponent(payload.issueId), trimmed = payload.body.trim();
	const mutation = issueMutationKeys(payload);
	const cmid = mutation.clientMutationId ? { clientMutationId: mutation.clientMutationId } : {};
	const post = (ep: string, body: Record<string, unknown>, keep = keepalive) =>
		apiFetch<IssueMutationRes | null | undefined>(`/api/issues/${id}/${ep}`, { method: "POST", fetchImpl, ...(signal ? { signal } : {}), ...(keep ? { keepalive: true } : {}), body });
	const seenRequestSeqs = snapshotRequestSeqs(store.getOwnerRailItemById(payload.issueId));
	const tabSeen = unreadArtifactVersions(store.getIssueById(payload.issueId));
	const reconcileReply = () => {
		reconcileOwnerRailAfterReply(store, payload.issueId, { fetchImpl, seenRequestSeqs });
		if (tabSeen) void markIssueRead(payload.issueId, { tabSeen }, { store, fetchImpl }).catch(() => undefined);
	};
	if (payload.kind === "reply") {
		await post("say", { text: trimmed, ...cmid, seenRequestSeqs });
		reconcileReply();
		return;
	}
	if (payload.kind === "close" || payload.kind === "cancel") {
		const status = payload.kind === "cancel" ? "cancelled" : "done";
		return mutateIssue(store, payload.issueId, statusFields(status), fetchImpl, () => post("close", {
			...(status === "cancelled" ? { status } : {}), ...(trimmed ? { reason: trimmed } : {}), ...mutation,
		}, keepalive ?? true));
	}
	if (payload.kind === "return") {
		await mutateIssue(store, payload.issueId, { ...statusFields("todo"), deferUntil: null, defer_until: null }, fetchImpl, () => post("reopen", mutation));
		if (trimmed) {
			await post("say", { text: trimmed, ...cmid, seenRequestSeqs });
			reconcileReply();
		}
	}
}

interface IssueReadRequestBody { lastReadSeq?: number; lastReadAt?: number; tabSeen?: Record<string, number>; clearManualUnread?: boolean; }
interface IssueOwnerStateResponse extends IssueOwnerStatePatch { tabSeenAt?: Record<string, number>; }
type OwnerStateOptions = IssueOptions & { signal?: AbortSignal };
const ownerStateMutationEpoch = new BoundedMap<string, number>(512);

export const markIssueRead = (id: string, body: IssueReadRequestBody, opts?: OwnerStateOptions) =>
	mutateOwnerState(id, body.lastReadSeq === undefined ? body : { ...body, lastReadSeq: normalizeInboxSeq(body.lastReadSeq) }, opts);
export const markIssueUnread = (id: string, opts?: OwnerStateOptions) => mutateOwnerState(id, null, opts);

async function mutateOwnerState(issueId: string, body: IssueReadRequestBody | null, { store = syncStore, fetchImpl, signal }: OwnerStateOptions = {}): Promise<void> {
	const { lastReadSeq, lastReadAt, clearManualUnread } = body ?? {};
	const hasCursor = lastReadSeq !== undefined || lastReadAt !== undefined;
	const isTabSeenOnly = body?.tabSeen !== undefined && !hasCursor && !clearManualUnread;
	const clearManual = clearManualUnread ?? hasCursor, changesManual = !body || clearManual;
	const epoch = (ownerStateMutationEpoch.get(issueId) ?? 0) + (changesManual ? 1 : 0);
	if (changesManual) ownerStateMutationEpoch.set(issueId, epoch);
	const isCurrent = () => (ownerStateMutationEpoch.get(issueId) ?? 0) === epoch;
	const rollback = store.patchIssueOwnerStateOptimistic(issueId, body ? { ...body, ...(clearManual && { manualUnread: false }), ...(clearManualUnread && { hasUnseenDelayed: false }) } : { manualUnread: true });
	const readAt = lastReadAt ?? Date.now();
	const railWrite = isTabSeenOnly ? undefined : store.patchOwnerRailOptimistic(rail => body
		? applyOwnerRailReadOptimistic(rail, issueId, { lastReadSeq, lastReadAt: readAt, clearManualUnread: clearManual })
		: applyOwnerRailUnreadOptimistic(rail, issueId), issueId);
	try {
		if (!fetchImpl && typeof fetch !== "function") return;
		const res = await apiFetch<IssueOwnerStateResponse | null | undefined>(`/api/issues/${encodeURIComponent(issueId)}/${body ? "read" : "unread"}`, { method: "POST", body: body ?? {}, fetchImpl, signal, keepalive: true });
		if (!res || typeof res !== "object") return;
		const manual = changesManual && isCurrent() && typeof res.manualUnread === "boolean" ? { manualUnread: res.manualUnread } : {};
		const tabSeen = res.tabSeenAt ?? res.tabSeen;
		if (!body) { if (manual.manualUnread !== undefined) store.patchIssueOwnerStateOptimistic(issueId, manual); return; }
		store.patchIssueOwnerStateOptimistic(issueId, isTabSeenOnly ? { tabSeen } : {
			...manual, tabSeen, lastReadSeq: typeof res.lastReadSeq === "number" ? normalizeInboxSeq(res.lastReadSeq) : undefined,
			lastReadAt: typeof res.lastReadAt === "number" ? res.lastReadAt : undefined,
			...(isOwnerSignal(res.ownerSignal) ? { ownerSignal: res.ownerSignal } : {}),
			...(typeof res.latestUnreadSeq === "number" ? { latestUnreadSeq: normalizeInboxSeq(res.latestUnreadSeq) } : {}),
			...(typeof res.hasUnseenDelayed === "boolean" ? { hasUnseenDelayed: res.hasUnseenDelayed } : {}),
		});
	} catch (err) {
		railWrite?.rollback();
		if (isCurrent()) rollback();
		throw err;
	} finally { railWrite?.commit(); if (!isTabSeenOnly) refreshOwnerRailIfActive(store, { bypassEtag: true, fetchImpl }); }
}

export async function toggleIssueFlag(issueId: string, flagged: boolean, { store = syncStore, fetchImpl, signal, issue }: OwnerStateOptions & { issue?: WireIssueSummary } = {}): Promise<void> {
	const key = `star:${issueId}`, epoch = (ownerStateMutationEpoch.get(key) ?? 0) + 1;
	ownerStateMutationEpoch.set(key, epoch);
	const isCurrent = () => (ownerStateMutationEpoch.get(key) ?? 0) === epoch, prevLocal = writeIssueFlagged(issueId, flagged);
	const rollback = store.patchIssueOwnerStateOptimistic(issueId, { flagged });
	const railWrite = store.patchOwnerRailOptimistic((rail) => applyOwnerRailFlagOptimistic(rail, issueId, flagged), issueId);
	try {
		if (!fetchImpl && typeof fetch !== "function") return;
		const res = await apiFetch<(IssueOwnerStateResponse & { seq?: number; starred?: boolean }) | null | undefined>(`/api/issues/${encodeURIComponent(issueId)}/read`, { method: "POST", body: { starred: flagged }, fetchImpl, signal, keepalive: true });
		if (!isCurrent()) return;
		const next = typeof res?.starred === "boolean" ? res.starred : flagged;
		if (next !== flagged) {
			writeIssueFlagged(issueId, next);
			store.patchIssueOwnerStateOptimistic(issueId, { flagged: next });
			store.patchOwnerRailOptimistic((rail) => applyOwnerRailFlagOptimistic(rail, issueId, next));
		}
		if (issue && !store.getIssueById(issueId)) store.upsertIssue({ ...issue, flagged: next }, positiveInt(res?.seq));
		for (const k of [issueDetailCacheKey(issueId, false), issueDetailCacheKey(issueId, true), "palette:closed:30"]) coldCache.invalidate(k);
	} catch (err) {
		railWrite.rollback();
		if (isCurrent()) { rollback(); writeIssueFlagged(issueId, prevLocal); }
		throw err;
	} finally { railWrite.commit(); refreshOwnerRailIfActive(store, { bypassEtag: true, fetchImpl }); }
}

/** Creates a new issue via `POST /api/issues` and reconciles it into SyncStore immediately. */
export async function createIssue(input: IssueMutationKey & { title: string; priority: number; body?: string; assignee?: string | null }, opts: IssueOptions = {}): Promise<WireIssueSummary> {
	const store = opts.store ?? syncStore, title = input.title.trim(), body = input.body?.trim();
	const res = await apiFetch<IssueMutationRes>("/api/issues", {
		method: "POST", dbEpoch: store.dbEpoch, fetchImpl: opts.fetchImpl, body: {
			title, priority: input.priority, assignee: input.assignee, ...(body ? { body } : {}),
			...issueMutationKeys(input),
		},
	});
	const created = normalizeWireIssueSummary(res?.issue, { defaultState: "todo", defaultUpdatedAt: Date.now() });
	if (!created) throw new Error("创建工单响应缺少工单数据");
	store.upsertIssue(created, positiveInt(res?.seq));
	refreshOwnerRailIfActive(store, { bypassEtag: true, fetchImpl: opts.fetchImpl });
	return created;
}

export function updateIssuePriority(issue: WireIssueSummary, priority: number, opts: IssueOptions = {}) {
	return updateIssueFields(issue, { priority }, opts);
}

export async function updateIssueFields(
	issue: WireIssueSummary, patch: { priority: number } | { title: string } | { defer_until: number | null } | { status: "todo" | "doing" | "done" | "cancelled" },
	{ store = syncStore, fetchImpl }: IssueOptions = {},
): Promise<void> {
	const fields = "defer_until" in patch ? { ...patch, deferUntil: patch.defer_until } : "status" in patch ? statusFields(patch.status) : patch;
	return mutateIssue(store, issue.id, fields, fetchImpl, () => apiFetch<IssueMutationRes>(`/api/issues/${encodeURIComponent(issue.id)}`, {
		method: "PATCH", fetchImpl, body: patch,
	}), issue);
}

function stripMetaKeys(meta: Record<string, unknown> | undefined, keys: readonly string[]): Record<string, unknown> | undefined {
	if (!meta || !keys.some((k) => k in meta)) return meta;
	const next = { ...meta };
	for (const k of keys) delete next[k];
	return next;
}

/** Moves an issue across board columns (`todo` / `doing` / `parked` / `closed`) with optimistic update and rollback on failure. */
export async function moveIssueColumn(
	issue: WireIssueSummary, fromCol: IssueColumn, targetCol: Exclude<IssueColumn, "blocked">, opts: IssueOptions & IssueMutationKey & { assigneeId?: string } = {},
): Promise<void> {
	const store = opts.store ?? syncStore, id = encodeURIComponent(issue.id);
	const optClear = targetCol === "todo" ? { meta: stripMetaKeys(issue.meta, ["stage", "approval", "requiresApproval"]), stage: undefined } : targetCol === "doing" ? { meta: stripMetaKeys(issue.meta, ["stage"]), stage: undefined } : {};
	const assigneeOpt = targetCol === "doing" && opts.assigneeId ? { assigneeId: opts.assigneeId } : {};
	const assigneeBody = targetCol === "doing" && opts.assigneeId ? { assignee_id: opts.assigneeId } : {};
	let optimistic: Partial<WireIssueSummary>, path = `/api/issues/${id}`, method: "POST" | "PATCH" = "PATCH", body: Record<string, unknown>;
	if (targetCol === "closed") { optimistic = statusFields("done"); path = `/api/issues/${id}/close`; method = "POST"; body = issueMutationKeys(opts); }
	else if (fromCol === "closed" && (targetCol === "todo" || targetCol === "doing")) { optimistic = { ...statusFields(targetCol), deferUntil: null, defer_until: null, ...optClear, ...assigneeOpt }; path = `/api/issues/${id}/reopen`; method = "POST"; body = { status: targetCol, ...assigneeBody, ...issueMutationKeys(opts) }; }
	else if (targetCol === "parked") { optimistic = { ...(fromCol === "closed" ? statusFields("todo") : {}), deferUntil: -1, defer_until: -1 }; body = { ...(fromCol === "closed" ? { status: "todo" } : {}), defer_until: -1 }; if (fromCol === "closed") { path = `/api/issues/${id}/reopen`; method = "POST"; } }
	else { optimistic = { ...statusFields(targetCol), deferUntil: null, defer_until: null, ...optClear, ...assigneeOpt }; body = { status: targetCol, defer_until: null, stage: null, ...assigneeBody }; }
	return mutateIssue(store, issue.id, optimistic, opts.fetchImpl, async () => {
		const res = await apiFetch<IssueMutationRes>(path, { method, fetchImpl: opts.fetchImpl, body });
		// Reopening clears close metadata. Apply the parked defer marker in a
		// follow-up patch so a closed issue cannot retain stale completion fields.
		if (fromCol === "closed" && targetCol === "parked") {
			await apiFetch<IssueMutationRes>(`/api/issues/${id}`, { method: "PATCH", fetchImpl: opts.fetchImpl, body: { defer_until: -1 } });
		}
		return res;
	}, issue);
}
