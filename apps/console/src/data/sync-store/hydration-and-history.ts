/** Bootstrap hydration, history feed prepending/loading, and message bucket trimming for SyncStore. */
import type {
	BootstrapResponse,
	WireActor,
	WireFeedItem,
	WireIssueDep,
	WireIssueSummary,
	WireMessage,
} from "../../core/protocol/types.ts";
import type { BoundedMap } from "../../core/state/bounded-map.ts";
import { reconcileMessageDraftEcho, resetWorkspaceDrafts } from "../../core/state/draft-attachments.ts";
import { readStorage, writeStorage } from "../../core/state/drafts.ts";
import { resolveInboxMessageSeq } from "../../core/state/issue-classify.ts";
import { resetReadingMemory } from "../../core/state/reading-memory.ts";
import { errorMessage } from "../../core/state/utils.ts";
import { apiFetch } from "../api.ts";
import {
	feedItemToWireMessage,
	minPositiveSeq,
	normalizeActor,
	normalizeIncomingMessage,
	normalizeIssue,
} from "../sync-store-normalizers.ts";
import {
	MAX_INACTIVE_ISSUE_BUCKETS,
	MAX_INACTIVE_ISSUE_MESSAGES,
	MAX_MAIN_MESSAGES,
	MAX_MAIN_MESSAGES_WITH_HISTORY,
} from "./cache-projection.ts";
import {
	matchesHydratedOwnerMessage,
	type MessageHistoryState,
	type MessageTable,
	type PendingMutation,
} from "./message-table.ts";

export interface PreservedOptimisticEntry {
	clientMutationId: string;
	pending: PendingMutation;
	message: WireMessage;
}

export interface HydrationContext {
	readonly issues: Map<string, WireIssueSummary>;
	readonly issueDeps: Map<string, WireIssueDep>;
	readonly actors: Map<string, WireActor>;
	readonly messages: MessageTable;
	readonly pendingMutations: Map<string, PendingMutation>;
	readonly cancelledMutations: BoundedMap<string, true>;
	readonly messageEchoes: Map<string, () => void>;
	readonly getDeletedMessages: () => ReadonlySet<string>;
	readonly recordLiveWatermark: (m: WireMessage) => void;
	readonly recordArrival: (m: WireMessage) => void;
	readonly markDeletedId: (id: string) => void;
}

export function syncWorkspaceDbEpochStorage(currentEpoch: string, currentDbEpoch: string | undefined, nextDbEpoch: string | undefined): void {
	const epochKey = "leaf.workspace.dbEpoch";
	const persisted = readStorage(epochKey);
	if (nextDbEpoch && (currentEpoch ? currentDbEpoch !== nextDbEpoch : persisted && persisted !== nextDbEpoch)) {
		resetReadingMemory(persisted !== nextDbEpoch);
		resetWorkspaceDrafts(persisted !== nextDbEpoch);
	}
	if (nextDbEpoch && persisted !== nextDbEpoch && (!persisted || currentDbEpoch !== nextDbEpoch)) {
		writeStorage(epochKey, nextDbEpoch);
	}
}

export function collectPreservedOptimistic(
	pendingMutations: Map<string, PendingMutation>,
	messages: MessageTable,
): { preservedOptimistic: PreservedOptimisticEntry[]; peerMutations: Set<string> } {
	const preservedOptimistic: PreservedOptimisticEntry[] = [];
	const peerMutations = new Set<string>();
	for (const [cmid, pending] of pendingMutations) {
		const msg = messages.get(pending.tempId);
		if (!msg) continue;
		preservedOptimistic.push({ clientMutationId: cmid, pending, message: msg });
		if (pending.sourceTab) peerMutations.add(cmid);
	}
	return { preservedOptimistic, peerMutations };
}

export function hydrateEntitiesAndMessages(
	ctx: HydrationContext,
	bootstrap: BootstrapResponse,
	opts: {
		sameEpoch: boolean;
		prevIds: Set<string> | null;
		prevMaxSeq: number;
		prevMaxAt: number;
		preservedOptimistic: PreservedOptimisticEntry[];
		peerMutations: Set<string>;
	},
): void {
	for (const actor of bootstrap.actors) ctx.actors.set(actor.id, normalizeActor(actor));
	for (const issue of bootstrap.openIssues) ctx.issues.set(issue.id, normalizeIssue(issue));
	for (const dep of bootstrap.issueDeps) ctx.issueDeps.set(dep.id, dep);

	const hydratedMutationIds = new Set<string>();
	const hydratedMessages: WireMessage[] = [];
	for (const msg of bootstrap.recentMessages) {
		if (ctx.getDeletedMessages().has(msg.id)) continue;
		const normalized = normalizeIncomingMessage(msg);
		if (
			!normalized.pending &&
			normalized.role === "user" &&
			normalized.clientMutationId &&
			ctx.cancelledMutations.has(normalized.clientMutationId)
		) {
			ctx.markDeletedId(normalized.id);
			continue;
		}
		ctx.messages.set(normalized.id, normalized);
		hydratedMessages.push(normalized);
		ctx.recordLiveWatermark(normalized);
		if (opts.prevIds && !opts.prevIds.has(normalized.id) && !normalized.pending) {
			const seq = resolveInboxMessageSeq(normalized);
			const at = Number.isFinite(normalized.createdAt) ? normalized.createdAt : 0;
			if (
				(opts.prevMaxSeq === 0 && opts.prevMaxAt === 0) ||
				seq > opts.prevMaxSeq ||
				(seq === 0 && at >= opts.prevMaxAt) ||
				(opts.prevMaxAt > 0 && at > opts.prevMaxAt)
			) {
				ctx.recordArrival(normalized);
			}
		}
		if (normalized.clientMutationId) {
			hydratedMutationIds.add(normalized.clientMutationId);
			if (!normalized.pending && normalized.role === "user") {
				ctx.messageEchoes.get(normalized.clientMutationId)?.();
				if (!opts.peerMutations.has(normalized.clientMutationId)) reconcileMessageDraftEcho(normalized);
			}
		}
	}

	const claimedFallbackIndices = new Set<number>();
	const claimedFallbackIds = new Set<string>();
	const claimFallbackCandidate = (opt: WireMessage, pending: PendingMutation): boolean => {
		const idx = hydratedMessages.findIndex(
			(cand, i) =>
				!claimedFallbackIndices.has(i) &&
				!cand.clientMutationId &&
				!pending.excludedFallbackIds.has(cand.id) &&
				matchesHydratedOwnerMessage(opt, cand),
		);
		if (idx < 0) return false;
		claimedFallbackIndices.add(idx);
		claimedFallbackIds.add(hydratedMessages[idx]!.id);
		return true;
	};

	const toPreserve = opts.preservedOptimistic.filter(({ clientMutationId, pending, message }) => {
		if (hydratedMutationIds.has(clientMutationId) || ctx.messages.has(pending.tempId)) return false;
		if (message.pending === false && pending.confirmedSeq !== undefined) {
			if (opts.sameEpoch && pending.confirmedSeq > bootstrap.seq) return true;
			claimFallbackCandidate(message, pending);
			return false;
		}
		return (
			!claimFallbackCandidate(message, pending) &&
			(message.pending !== false || (opts.sameEpoch && bootstrap.seq <= pending.seqAtCreation))
		);
	});
	for (const { clientMutationId, pending, message } of toPreserve) {
		for (const id of claimedFallbackIds) pending.excludedFallbackIds.add(id);
		ctx.pendingMutations.set(clientMutationId, pending);
		ctx.messages.set(pending.tempId, message);
	}
}

export interface HistoryFeedContext {
	readonly actors: Map<string, WireActor>;
	readonly messages: MessageTable;
	readonly pendingMutations: Map<string, PendingMutation>;
	readonly cancelledMutations: BoundedMap<string, true>;
	readonly messageEchoes: Map<string, () => void>;
	readonly historyMessageIds: Set<string>;
	readonly threadListeners: ReadonlyMap<string, Set<() => void>>;
	readonly getDeletedMessages: () => ReadonlySet<string>;
	readonly getHistoryState: () => MessageHistoryState;
	readonly updateHistoryState: (patch: Partial<MessageHistoryState>) => void;
	readonly getHydrateGen: () => number;
	readonly isMainHistoryViewing: () => boolean;
	readonly markDeletedId: (id: string) => void;
	readonly commitMessages: () => void;
	readonly notifyAll: () => void;
}

export function trimMainMessages(ctx: Pick<HistoryFeedContext, "messages" | "historyMessageIds" | "getHistoryState" | "updateHistoryState">, settled?: ReadonlySet<string>): boolean {
	const limit = ctx.historyMessageIds.size ? MAX_MAIN_MESSAGES_WITH_HISTORY : MAX_MAIN_MESSAGES;
	if (!ctx.messages.trimBucket("main", limit, (id) => ctx.historyMessageIds.delete(id), settled)) return false;
	ctx.updateHistoryState({
		oldestSeq: minPositiveSeq(ctx.messages.buckets.get("main") ?? []) ?? ctx.getHistoryState().oldestSeq,
		hasMore: true,
	});
	return true;
}

export function trimStoreMessages(
	ctx: Pick<HistoryFeedContext, "messages" | "historyMessageIds" | "threadListeners" | "getHistoryState" | "updateHistoryState" | "isMainHistoryViewing">,
	trimMain: boolean,
	settled?: ReadonlySet<string>,
): void {
	const drop = (id: string) => ctx.historyMessageIds.delete(id);
	for (const key of [...ctx.messages.dirtyThreads]) {
		if (key !== "main" && !ctx.threadListeners.has(key)) {
			ctx.messages.trimBucket(key, MAX_INACTIVE_ISSUE_MESSAGES, drop);
		}
	}
	if (ctx.messages.inactiveKeys.size > MAX_INACTIVE_ISSUE_BUCKETS) {
		for (const k of [...ctx.messages.inactiveKeys]) {
			if (ctx.messages.inactiveKeys.size <= MAX_INACTIVE_ISSUE_BUCKETS) break;
			if (!ctx.threadListeners.has(k)) ctx.messages.trimBucket(k, 0, drop);
			if (ctx.threadListeners.has(k) || ctx.messages.buckets.has(k)) ctx.messages.inactiveKeys.delete(k);
		}
	}
	if (trimMain && !ctx.isMainHistoryViewing()) trimMainMessages(ctx, settled);
}

export function prependStoreFeedMessages(ctx: HistoryFeedContext, items: readonly WireFeedItem[], opts: { more?: boolean } = {}): number {
	let added = 0;
	let deleted = false;
	const oldestSeq = minPositiveSeq(items, ctx.getHistoryState().oldestSeq);
	for (const item of items) {
		const wire = normalizeIncomingMessage(feedItemToWireMessage(item, ctx.actors));
		if (!wire.pending && wire.role === "user" && wire.clientMutationId) {
			if (ctx.cancelledMutations.has(wire.clientMutationId)) {
				ctx.markDeletedId(wire.id);
				deleted = true;
				continue;
			}
			ctx.messageEchoes.get(wire.clientMutationId)?.();
			if (!ctx.pendingMutations.get(wire.clientMutationId)?.sourceTab) reconcileMessageDraftEcho(wire);
		}
		if (!ctx.messages.has(wire.id) && !ctx.getDeletedMessages().has(wire.id)) {
			ctx.messages.set(wire.id, wire);
			ctx.historyMessageIds.add(wire.id);
			added += 1;
		}
	}
	ctx.updateHistoryState({
		oldestSeq,
		hasMore: Boolean(opts.more) && items.length > 0 && (oldestSeq ?? 0) > 1,
		loading: false,
		error: null,
	});
	if (added > 0 || deleted) {
		trimStoreMessages(ctx, false);
		ctx.commitMessages();
	}
	ctx.notifyAll();
	return added;
}

export async function loadOlderStoreMessages(
	ctx: HistoryFeedContext,
	opts: { limit?: number; scope?: "main"; fetchImpl?: typeof fetch } = {},
): Promise<{ added: number; hasMore: boolean }> {
	const result = (added = 0) => ({ added, hasMore: ctx.getHistoryState().hasMore });
	const { loading, hasMore, oldestSeq } = ctx.getHistoryState();
	if (loading || !hasMore || oldestSeq === null || oldestSeq <= 1) return result();
	const limit = Math.max(1, Math.min(opts.limit ?? 40, 200));
	const scopeQuery = opts.scope === "main" ? "&scope=main&includeSteps=0" : "";
	const genAtStart = ctx.getHydrateGen();
	ctx.updateHistoryState({ loading: true, error: null });
	ctx.notifyAll();
	try {
		const res = await apiFetch<{ feed?: WireFeedItem[]; more?: boolean }>(
			`/api/feed?before=${encodeURIComponent(String(oldestSeq))}&limit=${limit}${scopeQuery}`,
			{ fetchImpl: opts.fetchImpl },
		);
		return ctx.getHydrateGen() !== genAtStart
			? result()
			: result(prependStoreFeedMessages(ctx, Array.isArray(res?.feed) ? res.feed : [], { more: res?.more }));
	} catch (err) {
		if (ctx.getHydrateGen() !== genAtStart) return result();
		ctx.updateHistoryState({ loading: false, error: errorMessage(err, "加载更早消息失败") });
		ctx.notifyAll();
		return result();
	}
}
