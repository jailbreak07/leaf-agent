/** Optimistic message, actor, and issue mutations with rollback safety for SyncStore. */
import type {
	SyncEntityType,
	WireActor,
	WireActorRuntimeState,
	WireIssueSummary,
	WireMessage,
} from "../../core/protocol/types.ts";
import type { BoundedMap } from "../../core/state/bounded-map.ts";
import { resolveInboxMessageSeq } from "../../core/state/issue-classify.ts";
import { positiveInt } from "../../core/state/utils.ts";
import {
	applyIssueOwnerStatePatch,
	normalizeActor,
	normalizeIssue,
	type IssueOwnerStatePatch,
} from "../sync-store-normalizers.ts";
import { rollbackFields, type TransientSettleTracker } from "./cache-projection.ts";
import { threadBucketKey, type MessageTable, type PendingMutation } from "./message-table.ts";

export interface OptimisticWriteContext {
	readonly issues: Map<string, WireIssueSummary>;
	readonly actors: Map<string, WireActor>;
	readonly messages: MessageTable;
	readonly pendingMutations: Map<string, PendingMutation>;
	readonly cancelledMutations: BoundedMap<string, true>;
	readonly issueWriteGen: BoundedMap<string, number>;
	readonly transientSettles: TransientSettleTracker;
	readonly getAppliedSeq: () => number;
	readonly getHydrateGen: () => number;
	readonly findUserEcho: (cmid: string) => WireMessage | undefined;
	readonly commitEntity: (type: SyncEntityType, id?: string | string[], dirty?: Set<SyncEntityType>) => void;
}

export function addOptimisticStoreMessage(
	ctx: OptimisticWriteContext,
	clientMutationId: string,
	msg: WireMessage,
	sourceTab?: string,
): void {
	if (
		sourceTab &&
		(ctx.pendingMutations.has(clientMutationId) ||
			ctx.cancelledMutations.has(clientMutationId) ||
			ctx.findUserEcho(clientMutationId))
	) {
		return;
	}
	const optimistic: WireMessage = { ...msg, clientMutationId, pending: true };
	const excludedFallbackIds = new Set<string>();
	for (const m of ctx.messages.buckets.get(threadBucketKey(optimistic)) ?? []) {
		if (!m.pending && m.role === "user") excludedFallbackIds.add(m.id);
	}
	ctx.pendingMutations.set(clientMutationId, {
		sourceTab,
		tempId: optimistic.id,
		seqAtCreation: ctx.getAppliedSeq(),
		excludedFallbackIds,
	});
	ctx.messages.set(optimistic.id, optimistic);
	ctx.commitEntity("message", optimistic.id);
}

export function confirmOptimisticStoreMessage(
	ctx: OptimisticWriteContext,
	clientMutationId: string,
	confirmedSeq?: number,
	confirmedInboxSeq?: number,
): void {
	const entry = ctx.pendingMutations.get(clientMutationId);
	const tempId = entry?.tempId;
	const msg = tempId ? ctx.messages.get(tempId) : undefined;
	if (!entry || !tempId || !msg) return;
	const validSeq = positiveInt(confirmedSeq);
	const validInboxSeq = positiveInt(confirmedInboxSeq);
	if (validSeq !== undefined) entry.confirmedSeq = validSeq;
	if (!msg.pending && validInboxSeq === undefined) return;
	const nextMeta = validInboxSeq !== undefined ? { ...(msg.meta ?? {}), inboxSeq: validInboxSeq } : msg.meta;
	ctx.messages.set(tempId, { ...msg, pending: false, ...(nextMeta ? { meta: nextMeta } : {}) });
	ctx.commitEntity("message", tempId);
}

export function rollbackOptimisticStoreMessage(ctx: OptimisticWriteContext, clientMutationId: string): boolean {
	const entry = ctx.pendingMutations.get(clientMutationId);
	if (!entry) return false;
	ctx.pendingMutations.delete(clientMutationId);
	ctx.messages.delete(entry.tempId);
	ctx.commitEntity("message", entry.tempId);
	return true;
}

export function patchActorNameOptimisticWrite(
	ctx: OptimisticWriteContext,
	actorId: string,
	name: string,
): (() => void) | null {
	const prev = ctx.actors.get(actorId);
	if (!prev) return null;
	const optimistic = normalizeActor({ ...prev, name });
	ctx.actors.set(actorId, optimistic);
	ctx.commitEntity("actor", actorId);
	return () => {
		const cur = ctx.actors.get(actorId);
		if (cur && cur.name === optimistic.name) {
			ctx.actors.set(actorId, normalizeActor({ ...cur, name: prev.name }));
			ctx.commitEntity("actor", actorId);
		}
	};
}

export function patchActorRuntimeStateWrite(
	ctx: OptimisticWriteContext,
	actorId: string,
	runtimeState: WireActorRuntimeState | null,
): void {
	const prev = ctx.actors.get(actorId);
	if (
		!prev ||
		prev.runtimeState === runtimeState ||
		(prev.runtimeState &&
			runtimeState &&
			prev.runtimeState.kind === runtimeState.kind &&
			prev.runtimeState.retryAt === runtimeState.retryAt &&
			prev.runtimeState.reason === runtimeState.reason &&
			prev.runtimeState.attempt === runtimeState.attempt)
	) {
		return;
	}
	ctx.actors.set(actorId, { ...prev, runtimeState });
	ctx.commitEntity("actor", actorId);
}

export function patchActorStatusWrite(ctx: OptimisticWriteContext, actorId: string, status: WireActor["status"]): void {
	const prev = ctx.actors.get(actorId);
	if (!prev || prev.status === status) return;
	const next = normalizeActor({ ...prev, status, holdReason: null, runtimeState: null });
	ctx.transientSettles.defer(prev, next);
	ctx.actors.set(actorId, next);
	ctx.commitEntity("actor", actorId);
}

export function patchIssueOwnerStateOptimisticWrite(
	ctx: OptimisticWriteContext,
	issueId: string,
	patch: IssueOwnerStatePatch,
): () => void {
	const cur = ctx.issues.get(issueId);
	const gen = ctx.getHydrateGen();
	if (!cur) return () => {};
	const next = applyIssueOwnerStatePatch(cur, patch);
	const restore = rollbackFields(cur, next, [
		"lastReadSeq",
		"lastReadAt",
		"manualUnread",
		"hasUnseenDelayed",
		"latestUnreadSeq",
		"ownerSignal",
		"owner_signal",
		"flagged",
	]);
	const restoreTabs = patch.tabSeen && rollbackFields(cur.tabSeenAt ?? {}, next.tabSeenAt ?? {}, Object.keys(patch.tabSeen));
	ctx.issues.set(issueId, next);
	const seen = new Map<string, WireMessage["seenAt"]>();
	const now = next.lastReadAt || Date.now();
	if (patch.lastReadSeq !== undefined && next.lastReadSeq) {
		for (const m of [...(ctx.messages.buckets.get(`issue:${issueId}`) ?? [])]) {
			if (m.issueId !== issueId || m.role === "user" || m.role === "system" || m.seenAt) continue;
			const seq = resolveInboxMessageSeq(m);
			if (seq > 0 && seq <= next.lastReadSeq) {
				seen.set(m.id, m.seenAt);
				ctx.messages.set(m.id, { ...m, seenAt: now });
			}
		}
	}
	const commit = () => ctx.commitEntity("issue", issueId, new Set(seen.size ? ["issue", "message"] : ["issue"]));
	commit();
	return () => {
		const current = ctx.issues.get(issueId);
		if (!current || ctx.getHydrateGen() !== gen) return;
		const reverted = restore(current);
		if (restoreTabs) {
			const tabs = restoreTabs(current.tabSeenAt ?? {});
			if (Object.keys(tabs).length) reverted.tabSeenAt = tabs;
			else delete reverted.tabSeenAt;
		}
		ctx.issues.set(issueId, reverted);
		for (const [mid, seenAt] of seen) {
			const msg = ctx.messages.get(mid);
			if (msg?.seenAt === now && msg.issueId === issueId) ctx.messages.set(mid, { ...msg, seenAt });
		}
		commit();
	};
}

export function patchIssueOptimisticWrite(
	ctx: OptimisticWriteContext,
	issueId: string,
	patch: Partial<WireIssueSummary>,
	seed?: WireIssueSummary,
): (() => void) | null {
	const prev = ctx.issues.get(issueId);
	const base = prev ?? seed;
	if (!base) return null;
	const gen = ctx.issueWriteGen.get(issueId);
	const hydration = ctx.getHydrateGen();
	const optimistic = normalizeIssue({ ...base, ...patch, updatedAt: Date.now() });
	const restore = rollbackFields(base, optimistic, [...Object.keys(patch), "updatedAt"] as (keyof WireIssueSummary)[]);
	ctx.issues.set(issueId, optimistic);
	ctx.commitEntity("issue", issueId);
	return () => {
		if (ctx.getHydrateGen() !== hydration || ctx.issueWriteGen.get(issueId) !== gen) return;
		const cur = ctx.issues.get(issueId);
		if (!cur) return;
		if (!prev && cur === optimistic) ctx.issues.delete(issueId);
		else ctx.issues.set(issueId, normalizeIssue(restore(cur)));
		ctx.commitEntity("issue", issueId);
	};
}
