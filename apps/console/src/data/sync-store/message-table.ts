/** Ordered thread-bucketed message table and main-thread claim projection. */
import type { BootstrapResponse, WireMessage, WireReceipt } from "../../core/protocol/types.ts";
import { normalizeInboxSeq, resolveInboxMessageSeq } from "../../core/state/issue-classify.ts";
import { pickString } from "../../core/state/utils.ts";

const OPTIMISTIC_MATCH_WINDOW_MS = 120_000;
export const EMPTY_MESSAGES: readonly WireMessage[] = [];
const EMPTY_SNAP = { items: EMPTY_MESSAGES, maxSeq: 0, sig: "0:0:" };

export interface PendingMutation {
	sourceTab?: string;
	tempId: string;
	confirmedSeq?: number;
	seqAtCreation: number;
	excludedFallbackIds: Set<string>;
}

export interface MessageHistoryState {
	hasMore: boolean;
	loading: boolean;
	oldestSeq: number | null;
	error: string | null;
}

export interface AutopilotSnapshot {
	ok: true;
	allowDiscovery?: boolean;
	hasReadyTodo?: boolean;
	mode: "daily" | "once" | "timed" | "continuous";
	remainingMs: number | null;
	autopilotUntil: number | null;
	inboxSeq?: number;
}

export const syncEpoch = ({ epoch, dbEpoch }: Pick<BootstrapResponse, "epoch" | "dbEpoch">): string =>
	dbEpoch ? `${epoch}:${dbEpoch}` : epoch;

export const threadBucketKey = (m: Pick<WireMessage, "issueId" | "threadId">): string =>
	m.issueId ? `issue:${m.issueId}` : (m.threadId || "main");

const msgSeqKey = (m: WireMessage): number => normalizeInboxSeq(m.seq ?? 0) || Number.MAX_SAFE_INTEGER;
const inIssue = (m: WireMessage) => m.issueId || m.threadId?.startsWith("issue:");

// The storage order must stay independent of transient claims. Bootstrap,
// paged history and sync all project the same ordered bucket for display.
export const effectiveMessageAt = (msg: WireMessage): number => msg.createdAt;

// An issue can receive an answer before the next turn claims the question.
// Keep legacy history before inbox rows and unacknowledged sends at the tail.
export const issueInboxSeq = (m: WireMessage): number =>
	resolveInboxMessageSeq(m) || (m.meta?.inboxSeq as number) || 0;

const issueOrder = (m: WireMessage) => issueInboxSeq(m) || (m.pending ? Infinity : 0);

export const compareMessages = (a: WireMessage, b: WireMessage): number =>
	(inIssue(a) && inIssue(b) ? issueOrder(a) - issueOrder(b) : 0) ||
	a.createdAt - b.createdAt ||
	msgSeqKey(a) - msgSeqKey(b) ||
	a.id.localeCompare(b.id);

const lowerBoundMsg = (b: readonly WireMessage[], t: WireMessage): number => {
	let lo = 0;
	let hi = b.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (compareMessages(b[mid]!, t) < 0) lo = mid + 1;
		else hi = mid;
	}
	return lo;
};

// Merge backwards so a claim can move an input past earlier reports, but
// never past a later input (even if that input is still unclaimed). Comparing
// user pairs by send time and user/report pairs by claim time would be cyclic.
function projectMainMessages(messages: readonly WireMessage[]): WireMessage[] {
	const reports: WireMessage[] = [];
	const reversed: WireMessage[] = [];
	const answeredAt = new Map<string, number>();
	let next = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i]!;
		if (msg.role !== "user") {
			reports.push(msg);
			// An explicit reply proves the input was seen before a later claim.
			if (typeof msg.meta?.replyTo === "string") answeredAt.set(msg.meta.replyTo, msg.createdAt);
			continue;
		}
		const readAt = msg.receipt?.failed ? null : msg.receipt?.readAt;
		const at = Math.min(readAt ?? msg.createdAt, answeredAt.get(msg.id) ?? Infinity);
		while (next < reports.length && reports[next]!.createdAt >= at) reversed.push(reports[next++]!);
		reversed.push(msg);
	}
	while (next < reports.length) reversed.push(reports[next++]!);
	return reversed.reverse();
}

export function matchesHydratedOwnerMessage(opt: WireMessage, candidate: WireMessage): boolean {
	if (opt.role !== "user" || candidate.role !== "user") return false;
	const optIssue = pickString(opt.issueId);
	if (
		optIssue !== pickString(candidate.issueId) ||
		(!optIssue && (pickString(opt.threadId) ?? "main") !== (pickString(candidate.threadId) ?? "main")) ||
		opt.text.trim() !== candidate.text.trim()
	) {
		return false;
	}
	return (
		!Number.isFinite(opt.createdAt) ||
		!Number.isFinite(candidate.createdAt) ||
		Math.abs(candidate.createdAt - opt.createdAt) <= OPTIMISTIC_MATCH_WINDOW_MS
	);
}

export class MessageTable extends Map<string, WireMessage> {
	readonly unresolved = new Map<string, WireMessage>();
	readonly buckets = new Map<string, WireMessage[]>();
	readonly snaps = new Map<string, { items: readonly WireMessage[]; maxSeq: number; sig: string }>();
	readonly dirtyThreads = new Set<string>();
	readonly inactiveKeys = new Set<string>();

	#markDirty(key: string): void {
		this.snaps.delete(key);
		this.dirtyThreads.add(key);
	}

	#removeBucketItem(key: string, prev: WireMessage): void {
		const b = this.buckets.get(key);
		if (!b) return;
		const lo = lowerBoundMsg(b, prev);
		const idx = b[lo]?.id === prev.id ? lo : b.findIndex((x) => x.id === prev.id);
		if (idx >= 0) b.splice(idx, 1);
		if (!b.length) {
			this.buckets.delete(key);
			this.inactiveKeys.delete(key);
		}
		this.#markDirty(key);
	}

	override set(id: string, m: WireMessage): this {
		const prev = this.get(id);
		if (prev === m) return this;
		if (m.role === "user" && m.receipt && !m.receipt.failed && !m.receipt.readAt) {
			this.unresolved.set(id, m);
		} else {
			this.unresolved.delete(id);
		}
		const nextKey = threadBucketKey(m);
		if (prev) {
			const prevKey = threadBucketKey(prev);
			const b = prevKey === nextKey && compareMessages(prev, m) === 0 ? this.buckets.get(prevKey) : undefined;
			if (b) {
				const lo = lowerBoundMsg(b, prev);
				const idx = b[lo]?.id === id ? lo : b.findIndex((x) => x.id === id);
				if (idx >= 0) {
					b[idx] = m;
					this.#markDirty(prevKey);
					return super.set(id, m);
				}
			}
			this.#removeBucketItem(prevKey, prev);
		}
		let b = this.buckets.get(nextKey);
		if (!b) this.buckets.set(nextKey, (b = []));
		if (!b.length || compareMessages(b[b.length - 1]!, m) <= 0) b.push(m);
		else b.splice(lowerBoundMsg(b, m), 0, m);
		if (nextKey !== "main") {
			this.inactiveKeys.delete(nextKey);
			this.inactiveKeys.add(nextKey);
		}
		this.#markDirty(nextKey);
		return super.set(id, m);
	}

	override delete(id: string): boolean {
		const prev = this.get(id);
		if (!prev) return false;
		this.#removeBucketItem(threadBucketKey(prev), prev);
		this.unresolved.delete(id);
		return super.delete(id);
	}

	override clear(): void {
		this.unresolved.clear();
		this.buckets.clear();
		this.snaps.clear();
		this.dirtyThreads.clear();
		this.inactiveKeys.clear();
		super.clear();
	}

	snap(key: string) {
		const hit = this.snaps.get(key);
		if (hit) return hit;
		const b = this.buckets.get(key);
		if (!b?.length) return EMPTY_SNAP;
		let count = 0;
		let maxSeq = 0;
		let maxTs = 0;
		let lastId = "";
		for (const msg of b) {
			if (msg.pending) continue;
			count += 1;
			const seq = resolveInboxMessageSeq(msg);
			const ts = msg.updatedAt ?? msg.createdAt ?? 0;
			if (seq > maxSeq) maxSeq = seq;
			if (ts > maxTs || (ts === maxTs && msg.id > lastId)) {
				maxTs = ts;
				lastId = msg.id;
			}
		}
		const items = key === "main" ? projectMainMessages(b) : [...b];
		const next = { items, maxSeq, sig: `${count}:${maxTs}:${lastId}` };
		this.snaps.set(key, next);
		return next;
	}

	trimBucket(key: string, limit: number, onDrop: (id: string) => void, settled?: ReadonlySet<string>): number {
		const b = this.buckets.get(key);
		if (!b || b.length <= limit) return 0;
		let dropped = 0;
		for (let i = 0; i < b.length && b.length > limit; ) {
			const m = b[i]!;
			const receiptDescriptor = Object.getOwnPropertyDescriptor(m, "receipt");
			const failed = !receiptDescriptor?.get && Boolean((receiptDescriptor?.value as WireReceipt | null | undefined)?.failed);
			if (m.pending || failed || this.unresolved.has(m.id) || settled?.has(m.id)) {
				i += 1;
				continue;
			}
			b.splice(i, 1);
			super.delete(m.id);
			onDrop(m.id);
			dropped += 1;
		}
		if (!b.length) {
			this.buckets.delete(key);
			this.inactiveKeys.delete(key);
		}
		if (dropped) this.#markDirty(key);
		return dropped;
	}
}
