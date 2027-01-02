/** Apply increasing sequences once and reconcile optimistic writes by clientMutationId.
 * Recompute dirty tables only at commit to keep unchanged snapshots reference-stable. */
import { useCallback, useRef, useSyncExternalStore } from "react";
import type { AuthState, BootstrapResponse, ConnectionStatus, OwnerRailProjection, SyncAction, SyncEntityType, WireActor, WireActorRuntimeState, WireFeedItem, WireIssueDep, WireIssueSummary, WireMessage, WireOwnerRailItem, WireReceipt } from "../core/protocol/types.ts";
import { ConnectionNotice } from "./connection-notice.ts";
import { BoundedMap } from "../core/state/bounded-map.ts";
import { reconcileMessageDraftEcho, resetWorkspaceDrafts } from "../core/state/draft-attachments.ts";
import { readStorage, writeStorage } from "../core/state/drafts.ts";
import { resetReadingMemory } from "../core/state/reading-memory.ts";
import { isRootActor, isRootActorId } from "../core/state/actor-label.ts";
import { setHintScopeKey } from "../core/state/hint-scope.ts";
import { buildIssueDeps, classifyIssue, deriveIssueExecution, isClosedIssue, normalizeInboxSeq, resolveInboxMessageSeq, type IssueClass } from "../core/state/issue-classify.ts";
import { createListeners, subscribeByKey, pickString, errorMessage, positiveInt } from "../core/state/utils.ts";
import { apiFetch, dbEpochQuery, historyInboxSeq } from "./api.ts";
import {
	applyIssueOwnerStatePatch, classifyMessageSource, feedItemToWireMessage, filterIssueList, isTurnSettlementAlert, mergeActorUpsert, mergeIssueUpsert, minPositiveSeq, normalizeActor,
	normalizeIncomingMessage, normalizeIssue, readFlaggedIssueIds, sortIssues, subscribeFlaggedIssues, type IssueFilterOptions, type IssueOwnerStatePatch } from "./sync-store-normalizers.ts";
export { classifyMessageSource, mergeActorUpsert };
const ALL_TABLES: readonly SyncEntityType[] = ["issue", "issueDep", "actor", "message"], OPTIMISTIC_MATCH_WINDOW_MS = 120_000;
const MAX_CLOSED_ISSUES = 300, MAX_INACTIVE_ISSUE_MESSAGES = 30, MAX_INACTIVE_ISSUE_BUCKETS = 200, MAX_MAIN_MESSAGES = 400, MAX_MAIN_MESSAGES_WITH_HISTORY = 800, MAX_TERMINAL_WORKERS = 64;
const TRANSIENT_RUNNING_SETTLE_MS = 250;
const isTerminalWorker = (a: WireActor): boolean => a.kind === "worker" && (a.status === "exited" || a.status === "killed" || a.status === "closed" || a.status === "stopped");
function sameRuntimeState(a: WireActorRuntimeState | null | undefined, b: WireActorRuntimeState | null | undefined): boolean {
	if (!a && !b) return true;
	if (!a || !b || a.kind !== b.kind || (a.reason ?? null) !== (b.reason ?? null) || (a.retryAt ?? null) !== (b.retryAt ?? null) || (a.attempt ?? null) !== (b.attempt ?? null) || (a.maxAttempts ?? null) !== (b.maxAttempts ?? null) || a.waitingCount !== b.waitingCount || a.pendingInboxCount !== b.pendingInboxCount) return false;
	const aw = a.waitingActors, bw = b.waitingActors;
	if (aw === bw) return true;
	return Boolean(aw && bw && aw.length === bw.length && aw.every((x, i) => x.id === bw[i]!.id && x.name === bw[i]!.name && x.status === bw[i]!.status));
}
function sameActorRenderFields(a: WireActor, b: WireActor): boolean {
	if (a === b) return true;
	return a.id === b.id && a.name === b.name && a.kind === b.kind && a.status === b.status && (a.parentId ?? null) === (b.parentId ?? null) && (a.projectId ?? null) === (b.projectId ?? null) && (a.model ?? null) === (b.model ?? null)
		&& (a.workDir ?? null) === (b.workDir ?? null) && (a.issueId ?? a.issue_id ?? null) === (b.issueId ?? b.issue_id ?? null) && shallowEqual(a.issueIds, b.issueIds) && (a.delegatedAt ?? null) === (b.delegatedAt ?? null) && (a.statusLine ?? null) === (b.statusLine ?? null)
		&& (a.holdReason ?? null) === (b.holdReason ?? null) && (a.activeTurnStartedAt ?? null) === (b.activeTurnStartedAt ?? null) && sameRuntimeState(a.runtimeState, b.runtimeState) && shallowEqual(a.meta, b.meta);
}
const EMPTY_MESSAGES: readonly WireMessage[] = [], EMPTY_SNAP = { items: EMPTY_MESSAGES, maxSeq: 0, sig: "0:0:" };
const threadBucketKey = (m: Pick<WireMessage, "issueId" | "threadId">): string => m.issueId ? `issue:${m.issueId}` : (m.threadId || "main");
const msgSeqKey = (m: WireMessage): number => normalizeInboxSeq(m.seq ?? 0) || Number.MAX_SAFE_INTEGER;
const inIssue = (m: WireMessage) => m.issueId || m.threadId?.startsWith("issue:");
// The storage order must stay independent of transient claims. Bootstrap,
// paged history and sync all project the same ordered bucket for display.
export const effectiveMessageAt = (msg: WireMessage): number => msg.createdAt;
// An issue can receive an answer before the next turn claims the question.
// Keep legacy history before inbox rows and unacknowledged sends at the tail.
export const issueInboxSeq = (m: WireMessage): number => resolveInboxMessageSeq(m) || (m.meta?.inboxSeq as number) || 0;
const issueOrder = (m: WireMessage) => issueInboxSeq(m) || (m.pending ? Infinity : 0);
export const compareMessages = (a: WireMessage, b: WireMessage): number =>
	(inIssue(a) && inIssue(b) ? issueOrder(a) - issueOrder(b) : 0) || a.createdAt - b.createdAt || msgSeqKey(a) - msgSeqKey(b) || a.id.localeCompare(b.id);
const lowerBoundMsg = (b: readonly WireMessage[], t: WireMessage): number => { let lo = 0, hi = b.length; while (lo < hi) { const mid = (lo + hi) >>> 1; if (compareMessages(b[mid]!, t) < 0) lo = mid + 1; else hi = mid; } return lo; };

// Merge backwards so a claim can move an input past earlier reports, but
// never past a later input (even if that input is still unclaimed). Comparing
// user pairs by send time and user/report pairs by claim time would be cyclic.
function projectMainMessages(messages: readonly WireMessage[]): WireMessage[] {
	const reports: WireMessage[] = [], reversed: WireMessage[] = [];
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
function matchesHydratedOwnerMessage(opt: WireMessage, candidate: WireMessage): boolean {
	if (opt.role !== "user" || candidate.role !== "user") return false;
	const optIssue = pickString(opt.issueId);
	if (optIssue !== pickString(candidate.issueId) || (!optIssue && (pickString(opt.threadId) ?? "main") !== (pickString(candidate.threadId) ?? "main")) || opt.text.trim() !== candidate.text.trim()) return false;
	return !Number.isFinite(opt.createdAt) || !Number.isFinite(candidate.createdAt) || Math.abs(candidate.createdAt - opt.createdAt) <= OPTIMISTIC_MATCH_WINDOW_MS;
}
interface PendingMutation { sourceTab?: string; tempId: string; confirmedSeq?: number; seqAtCreation: number; excludedFallbackIds: Set<string>; }
interface MessageHistoryState { hasMore: boolean; loading: boolean; oldestSeq: number | null; error: string | null; }
export interface AutopilotSnapshot { ok: true; allowDiscovery?: boolean; hasReadyTodo?: boolean; mode: "daily" | "once" | "timed" | "continuous"; remainingMs: number | null; autopilotUntil: number | null; inboxSeq?: number; }
export const syncEpoch = ({ epoch, dbEpoch }: Pick<BootstrapResponse, "epoch" | "dbEpoch">): string => dbEpoch ? `${epoch}:${dbEpoch}` : epoch;
class MessageTable extends Map<string, WireMessage> {
	readonly unresolved = new Map<string, WireMessage>();
	readonly buckets = new Map<string, WireMessage[]>();
	readonly snaps = new Map<string, { items: readonly WireMessage[]; maxSeq: number; sig: string }>();
	readonly dirtyThreads = new Set<string>(); readonly inactiveKeys = new Set<string>();
	#markDirty(key: string): void { this.snaps.delete(key); this.dirtyThreads.add(key); }
	#removeBucketItem(key: string, prev: WireMessage): void {
		const b = this.buckets.get(key); if (!b) return;
		const lo = lowerBoundMsg(b, prev), idx = b[lo]?.id === prev.id ? lo : b.findIndex((x) => x.id === prev.id);
		if (idx >= 0) b.splice(idx, 1);
		if (!b.length) { this.buckets.delete(key); this.inactiveKeys.delete(key); }
		this.#markDirty(key);
	}
	override set(id: string, m: WireMessage): this {
		const prev = this.get(id);
		if (prev === m) return this;
		if (m.role === "user" && m.receipt && !m.receipt.failed && !m.receipt.readAt) this.unresolved.set(id, m); else this.unresolved.delete(id);
		const nextKey = threadBucketKey(m);
		if (prev) {
			const prevKey = threadBucketKey(prev), b = prevKey === nextKey && compareMessages(prev, m) === 0 ? this.buckets.get(prevKey) : undefined;
			if (b) { const lo = lowerBoundMsg(b, prev), idx = b[lo]?.id === id ? lo : b.findIndex((x) => x.id === id); if (idx >= 0) { b[idx] = m; this.#markDirty(prevKey); return super.set(id, m); } }
			this.#removeBucketItem(prevKey, prev);
		}
		let b = this.buckets.get(nextKey);
		if (!b) this.buckets.set(nextKey, (b = []));
		if (!b.length || compareMessages(b[b.length - 1]!, m) <= 0) b.push(m);
		else b.splice(lowerBoundMsg(b, m), 0, m);
		if (nextKey !== "main") { this.inactiveKeys.delete(nextKey); this.inactiveKeys.add(nextKey); }
		this.#markDirty(nextKey); return super.set(id, m);
	}
	override delete(id: string): boolean { const prev = this.get(id); if (!prev) return false; this.#removeBucketItem(threadBucketKey(prev), prev); this.unresolved.delete(id); return super.delete(id); }
	override clear(): void { this.unresolved.clear(); this.buckets.clear(); this.snaps.clear(); this.dirtyThreads.clear(); this.inactiveKeys.clear(); super.clear(); }
	snap(key: string) {
		const hit = this.snaps.get(key); if (hit) return hit;
		const b = this.buckets.get(key); if (!b?.length) return EMPTY_SNAP;
		let count = 0, maxSeq = 0, maxTs = 0, lastId = "";
		for (const msg of b) {
			if (msg.pending) continue;
			count += 1; const seq = resolveInboxMessageSeq(msg), ts = msg.updatedAt ?? msg.createdAt ?? 0;
			if (seq > maxSeq) maxSeq = seq;
			if (ts > maxTs || (ts === maxTs && msg.id > lastId)) { maxTs = ts; lastId = msg.id; }
		}
		const items = key === "main" ? projectMainMessages(b) : [...b];
		const next = { items, maxSeq, sig: `${count}:${maxTs}:${lastId}` }; this.snaps.set(key, next); return next;
	}
	trimBucket(key: string, limit: number, onDrop: (id: string) => void, settled?: ReadonlySet<string>): number {
		const b = this.buckets.get(key); if (!b || b.length <= limit) return 0;
		let dropped = 0;
		for (let i = 0; i < b.length && b.length > limit; ) {
			const m = b[i]!, receiptDescriptor = Object.getOwnPropertyDescriptor(m, "receipt"), failed = !receiptDescriptor?.get && Boolean((receiptDescriptor?.value as WireReceipt | null | undefined)?.failed);
			if (m.pending || failed || this.unresolved.has(m.id) || settled?.has(m.id)) { i += 1; continue; }
			b.splice(i, 1); super.delete(m.id); onDrop(m.id); dropped += 1;
		}
		if (!b.length) { this.buckets.delete(key); this.inactiveKeys.delete(key); }
		if (dropped) this.#markDirty(key);
		return dropped;
	}
}
function rollbackFields<T extends object>(prev: T, next: T, keys: readonly (keyof T)[]) {
	const changes = keys.filter(k => prev[k] !== next[k]).map(k => [k, prev[k], next[k]] as const);
	return (current: T) => {
		const copy = { ...current };
		for (const [key, old, value] of changes) if (copy[key] === value) { if (old === undefined) delete copy[key]; else copy[key] = old; }
		return copy;
	};
}

type RailPatch = (current: OwnerRailProjection) => OwnerRailProjection;
type RailWrite = { apply: RailPatch; pending: boolean; issueId?: string };

export class SyncStore {
	readonly issues = new Map<string, WireIssueSummary>(); readonly issueDeps = new Map<string, WireIssueDep>();
	readonly actors = new Map<string, WireActor>(); readonly messages = new MessageTable();
	private gatewayEpoch = "";
	initialBuild?: string; build?: string; dbEpoch?: string;
	get epoch(): string { return syncEpoch({ epoch: this.gatewayEpoch, dbEpoch: this.dbEpoch }); }
	get syncQuery(): string { return `since=${this.appliedSeq}&epoch=${encodeURIComponent(this.gatewayEpoch)}${dbEpochQuery(this.dbEpoch)}`; }
	appliedSeq = 0; unreadCutoverAt = 0; onboardingDone: boolean | null = null;

	readonly connectionNotice = new ConnectionNotice(() => this.#notifyAll());
	private autopilot: AutopilotSnapshot | null = null;
	private authState: AuthState = { authenticated: false, checked: false }; private hydrateGen = 0;
	readonly #messageEchoes = new Map<string, () => void>(); readonly #pendingMutations = new Map<string, PendingMutation>(); readonly #cancelledMutations = new BoundedMap<string, true>(256);
	#backfillDeletes?: Set<string>;
	private readonly issueWriteGen = new BoundedMap<string, number>(512); readonly #historyMessageIds = new Set<string>();
	private readonly arrivals = new BoundedMap<number, WireMessage>(256);
	private arrivalSeq = 0; private maxLiveInboxSeq = 0; private maxLiveCreatedAt = 0;
	private mainHistoryViewing = false;

	private cachedOpenIssues: readonly WireIssueSummary[] = []; private cachedClosedIssues: readonly WireIssueSummary[] = [];
	#execution: { running: boolean; rootId?: string; issues: readonly string[] } = { running: false, issues: [] };
	#cachedActors: readonly WireActor[] = []; #cachedActorsMap: ReadonlyMap<string, WireActor> = new Map();
	/** Keep a just-settled actor visually running while a sub-second release/reacquire
	 * race resolves. The raw actor table remains authoritative for persistence and
	 * message routing. */
	readonly #transientSettles = new Map<string, number>();
	#transientSettleTimer: ReturnType<typeof setTimeout> | undefined;
	#cachedMessages: readonly WireMessage[] | null = EMPTY_MESSAGES; private cachedIssuesVersion = "0:0"; #heldActorsSig = "";
	private cachedClassifier: { rev: number; fn: (issue: WireIssueSummary) => IssueClass } | null = null;
	#cachedHistoryState: MessageHistoryState = { hasMore: false, loading: false, oldestSeq: null, error: null };
	#cachedOwnerRail: OwnerRailProjection | null = null; #cachedOwnerRailById = new Map<string, WireOwnerRailItem>();
	#railWrites: RailWrite[] = [];
	#railBase: OwnerRailProjection | null = null;
	#ownerRailDirtySeq = 0; #ownerRailSyncedSeq = 0; #ownerRailMutationGen = 0; #ownerRailOptimistic = false;
	private readonly bus = createListeners(); readonly #entityListeners = new Map<string, Set<() => void>>();
	readonly #threadListeners = new Map<string, Set<() => void>>();
	readonly #ownerRailDirtyBus = createListeners(); private issuesRev = 0; private closedIssuesRev = 0; private readonly issuesBus = createListeners();
	private messagesRev = 0; readonly #messagesBus = createListeners(); readonly #actorsBus = createListeners();
	private readonly tables: Record<SyncEntityType, Map<string, unknown>> = { issue: this.issues, issueDep: this.issueDeps, actor: this.actors, message: this.messages };

	getConnectionStatus(): ConnectionStatus { return this.connectionNotice.status; }
	getAutopilot(): AutopilotSnapshot | null { return this.autopilot; }
	setAutopilot(next: AutopilotSnapshot | null): void { this.autopilot = next ? { ...next } : null; this.#notifyAll(); }
	getAuthState(): AuthState { return this.authState; }
	getOpenIssues(): readonly WireIssueSummary[] { return this.cachedOpenIssues; }
	getClosedIssues(): readonly WireIssueSummary[] { return this.cachedClosedIssues; }
	getIssueById(id: string | undefined): WireIssueSummary | undefined { return id ? this.issues.get(id) : undefined; }
	getIssuesRev(): number { return this.issuesRev; }
	getClosedIssuesRev(): number { return this.closedIssuesRev; }
	getIssuesVersion(): string { return this.cachedIssuesVersion; }
	getMessagesRev(): number { return this.messagesRev; }
	getArrivalSeq(): number { return this.arrivalSeq; }
	readArrivalsSince(cursor: number): WireMessage[] { const out: WireMessage[] = []; if (cursor < this.arrivalSeq) for (const [seq, msg] of this.arrivals) if (seq > cursor) out.push(msg); return out; }
	getIssueClassifier(): (issue: WireIssueSummary) => IssueClass {
		if (this.cachedClassifier?.rev === this.issuesRev) return this.cachedClassifier.fn;
		const index = buildIssueDeps(this.issues, this.issueDeps.values()), memo = new WeakMap<WireIssueSummary, IssueClass>();
		const fn = (issue: WireIssueSummary) => { let hit = memo.get(issue); if (!hit) memo.set(issue, (hit = classifyIssue(issue, index))); return hit; };
		return (this.cachedClassifier = { rev: this.issuesRev, fn }).fn;
	}
	getExecution() { return this.#execution; }
	getActors(): readonly WireActor[] { return this.#cachedActors; }
	getActorsMap(): ReadonlyMap<string, WireActor> { return this.#cachedActorsMap; }
	getThreadMessages(threadKey = "main"): readonly WireMessage[] { return this.messages.snap(threadKey).items; }
	getIssueMaxSeq(issueId: string): number { return this.messages.snap(`issue:${issueId}`).maxSeq; }
	getIssueMessageSig(issueId: string): string { return this.messages.snap(`issue:${issueId}`).sig; }
	getRecentMessages(): readonly WireMessage[] {
		if (this.#cachedMessages !== null) return this.#cachedMessages;
		if (!this.messages.buckets.size) return (this.#cachedMessages = EMPTY_MESSAGES);
		return (this.#cachedMessages = this.messages.buckets.size === 1 ? this.messages.snap(this.messages.buckets.keys().next().value!).items : [...this.messages.values()].sort(compareMessages));
	}
	getUnreadCutoverAt(): number { return this.unreadCutoverAt; }
	getPendingMutationCount(): number { return this.#pendingMutations.size; }
	getMessageHistoryState(): MessageHistoryState { return this.#cachedHistoryState; }
	setMainHistoryViewing(viewing: boolean): void {
		if (this.mainHistoryViewing === viewing) return;
		this.mainHistoryViewing = viewing;
		if (!viewing && this.trimMain()) this.#commitEntity("message");
	}
	getOwnerRail(): OwnerRailProjection | null { return this.#cachedOwnerRail; }
	getOwnerRailItemById(id: string | undefined): WireOwnerRailItem | undefined { return id ? this.#cachedOwnerRailById.get(id) : undefined; }
	getOwnerRailDirtySeq(): number { return this.#ownerRailDirtySeq; }
	getOwnerRailSyncedSeq(): number { return this.#ownerRailSyncedSeq; }
	getOwnerRailMutationGen(): number { return this.#ownerRailMutationGen; }
	isOwnerRailOptimistic(): boolean { return this.#ownerRailOptimistic; }
	isOwnerRailStale(): boolean { return this.#cachedOwnerRail === null || this.#ownerRailOptimistic || this.#ownerRailDirtySeq > this.#ownerRailSyncedSeq; }

	#rebuildOwnerRailIndex(): void {
		this.#cachedOwnerRailById.clear();
		if (this.#cachedOwnerRail) for (const group of [this.#cachedOwnerRail.pending, this.#cachedOwnerRail.recent]) for (const it of group) this.#cachedOwnerRailById.set(it.id, it);
	}
	#publishRail(projection: OwnerRailProjection | null): void {
		if (this.#cachedOwnerRail === projection) return;
		this.#cachedOwnerRail = projection; this.#rebuildOwnerRailIndex(); this.#notifyAll();
	}
	#receiveRail(projection: OwnerRailProjection | null) {
		// A slow write must not keep replaying settled edits to unrelated issues.
		if (this.#railWrites.length) {
			const pending = new Set<string>();
			this.#railWrites = this.#railWrites.filter(write => {
				if (write.issueId === undefined) return false;
				if (write.pending) pending.add(write.issueId);
				return pending.has(write.issueId);
			});
		}
		this.#ownerRailOptimistic = this.#railWrites.length > 0;
		this.#railBase = this.#ownerRailOptimistic ? projection : null;
		return this.#ownerRailOptimistic ? this.#replayRailWrites() : projection;
	}
	#replayRailWrites(): OwnerRailProjection | null {
		return this.#railBase && this.#railWrites.reduce((rail, write) => write.apply(rail), this.#railBase);
	}
	setOwnerRail(projection: OwnerRailProjection | null, syncedDirtySeq?: number): void {
		this.#ownerRailMutationGen += 1;
		if (projection !== null) this.#ownerRailSyncedSeq = Math.max(this.#ownerRailSyncedSeq, syncedDirtySeq ?? this.#ownerRailDirtySeq);
		this.#publishRail(this.#receiveRail(projection));
	}
	markOwnerRailSynced(syncedDirtySeq: number, confirmedByServer = false): void {
		if (confirmedByServer && !this.#railWrites.length) this.#ownerRailOptimistic = false;
		if (syncedDirtySeq > this.#ownerRailSyncedSeq) this.#ownerRailSyncedSeq = syncedDirtySeq;
	}
	// A GET can start after the optimistic patch but before the server commits.
	// Replay overlapping edits in input order, dropping only the failed write.
	patchOwnerRailOptimistic(apply: RailPatch, pendingIssueId?: string) {
		const pending = pendingIssueId !== undefined, write = { apply, pending, issueId: pendingIssueId };
		if (pending && !this.#railWrites.length) this.#railBase = this.#cachedOwnerRail;
		if (pending || this.#railWrites.length) this.#railWrites.push(write);
		this.#ownerRailMutationGen += 1;
		const next = this.#cachedOwnerRail && apply(this.#cachedOwnerRail);
		if (pending || next !== this.#cachedOwnerRail) this.#ownerRailOptimistic = true;
		this.#publishRail(next);
		const settle = (failed: boolean) => {
			const index = this.#railWrites.indexOf(write);
			if (!write.pending || index < 0) return;
			write.pending = false;
			// Fence any GET still in flight, including on successful writes.
			this.#ownerRailMutationGen += 1;
			if (failed) this.#railWrites.splice(index, 1);
			const reverted = failed ? this.#replayRailWrites() : this.#cachedOwnerRail;
			if (!this.#railWrites.some(w => w.pending)) { this.#railWrites = []; this.#railBase = null; }
			this.#publishRail(reverted);
		};
		return { commit: () => settle(false), rollback: () => settle(true) };
	}
	invalidateOwnerRail(): void { this.#ownerRailDirtySeq += 1; this.#ownerRailDirtyBus.emit(); }
	subscribeOwnerRailDirty = this.#ownerRailDirtyBus.subscribe;

	#updateHistoryState(patch: Partial<MessageHistoryState>): void {
		if ((Object.keys(patch) as (keyof MessageHistoryState)[]).some(key => this.#cachedHistoryState[key] !== patch[key])) this.#cachedHistoryState = { ...this.#cachedHistoryState, ...patch };
	}
	getHydrateGen(): number { return this.hydrateGen; }
	isHistoryMessage(id: string): boolean { return this.#historyMessageIds.has(id); }
	setConnectionStatus(status: ConnectionStatus): void { this.connectionNotice.update(status); }
	setAuthState(next: AuthState): void {
		if (this.authState.authenticated === next.authenticated && this.authState.checked === next.checked && this.authState.reason === next.reason) return;
		this.authState = next; this.#notifyAll();
	}
	private recordLiveWatermark(m: WireMessage): void {
		if (m.pending) return;
		this.maxLiveInboxSeq = Math.max(this.maxLiveInboxSeq, resolveInboxMessageSeq(m));
		if (Number.isFinite(m.createdAt) && m.createdAt > this.maxLiveCreatedAt) this.maxLiveCreatedAt = m.createdAt;
	}

	hydrate(bootstrap: BootstrapResponse, ownerRail?: OwnerRailProjection | null): void {
		const wasInit = Boolean(this.epoch), dbSwitched = Boolean(this.dbEpoch && bootstrap.dbEpoch && this.dbEpoch !== bootstrap.dbEpoch), sameEpoch = !wasInit || this.epoch === syncEpoch(bootstrap);
		if (!sameEpoch) { this.deletedMessages = new Set(); this.#cancelledMutations.clear(); this.mainHistoryViewing = false; }
		const prevIds = wasInit && !dbSwitched ? new Set(this.messages.keys()) : null, prevMaxSeq = dbSwitched ? 0 : this.maxLiveInboxSeq, prevMaxAt = dbSwitched ? 0 : this.maxLiveCreatedAt;
		if (dbSwitched) { this.arrivals.clear(); this.maxLiveInboxSeq = 0; this.maxLiveCreatedAt = 0; }
		this.#ownerRailMutationGen += 1;
		if (!sameEpoch) { this.#railWrites = []; this.#railBase = null; }
		if (ownerRail !== undefined) {
			this.#cachedOwnerRail = this.#receiveRail(ownerRail); this.#rebuildOwnerRailIndex();
			if (ownerRail !== null) this.#ownerRailSyncedSeq = this.#ownerRailDirtySeq;
		} else if (!sameEpoch) { this.#ownerRailOptimistic = false; this.#cachedOwnerRail = null; this.#cachedOwnerRailById = new Map(); }
		const epochKey = "leaf.workspace.dbEpoch", persisted = readStorage(epochKey), next = bootstrap.dbEpoch;
		if (next && (this.epoch ? this.dbEpoch !== next : persisted && persisted !== next)) { resetReadingMemory(persisted !== next); resetWorkspaceDrafts(persisted !== next); }
		if (next && persisted !== next && (!persisted || this.dbEpoch !== next)) writeStorage(epochKey, next);
		if (this.epoch && this.dbEpoch !== next) this.#pendingMutations.clear();
		const preservedOptimistic: Array<{ clientMutationId: string; pending: PendingMutation; message: WireMessage }> = [];
		for (const [cmid, pending] of this.#pendingMutations) { const msg = this.messages.get(pending.tempId); if (msg) preservedOptimistic.push({ clientMutationId: cmid, pending, message: msg }); }
		const peerMutations = new Set(preservedOptimistic.filter(item => item.pending.sourceTab).map(item => item.clientMutationId));
		this.hydrateGen += 1; this.clearMaps();
		this.#backfillDeletes = bootstrap.hasOlderIssues && bootstrap.openIssues.length < 5000 ? new Set() : undefined;
		this.build = pickString(bootstrap.build); this.initialBuild ??= this.build;
		this.gatewayEpoch = bootstrap.epoch; this.dbEpoch = bootstrap.dbEpoch; setHintScopeKey(bootstrap.dbEpoch); this.appliedSeq = bootstrap.seq;
		this.unreadCutoverAt = typeof bootstrap.unreadCutoverAt === "number" && Number.isFinite(bootstrap.unreadCutoverAt) ? Math.trunc(bootstrap.unreadCutoverAt) : 0;
		this.onboardingDone = typeof bootstrap.onboardingDone === "boolean" ? bootstrap.onboardingDone : null;

		for (const actor of bootstrap.actors) this.actors.set(actor.id, normalizeActor(actor));
		for (const issue of bootstrap.openIssues) this.issues.set(issue.id, normalizeIssue(issue));
		for (const dep of bootstrap.issueDeps) this.issueDeps.set(dep.id, dep);
		const hydratedMutationIds = new Set<string>(), hydratedMessages: WireMessage[] = [];
		for (const msg of bootstrap.recentMessages) {
			if (this.deletedMessages.has(msg.id)) continue;
			const normalized = normalizeIncomingMessage(msg);
			if (!normalized.pending && normalized.role === "user" && normalized.clientMutationId && this.#cancelledMutations.has(normalized.clientMutationId)) { this.markDeletedId(normalized.id); continue; }
			this.messages.set(normalized.id, normalized); hydratedMessages.push(normalized); this.recordLiveWatermark(normalized);
			if (prevIds && !prevIds.has(normalized.id) && !normalized.pending) {
				const seq = resolveInboxMessageSeq(normalized), at = Number.isFinite(normalized.createdAt) ? normalized.createdAt : 0;
				if ((prevMaxSeq === 0 && prevMaxAt === 0) || seq > prevMaxSeq || (seq === 0 && at >= prevMaxAt) || (prevMaxAt > 0 && at > prevMaxAt)) this.arrivals.set(++this.arrivalSeq, normalized);
			}
			if (normalized.clientMutationId) {
				hydratedMutationIds.add(normalized.clientMutationId);
				if (!normalized.pending && normalized.role === "user") { this.#messageEchoes.get(normalized.clientMutationId)?.(); if (!peerMutations.has(normalized.clientMutationId)) reconcileMessageDraftEcho(normalized); }
			}
		}
		const claimedFallbackIndices = new Set<number>(), claimedFallbackIds = new Set<string>();
		const claimFallbackCandidate = (opt: WireMessage, pending: PendingMutation): boolean => {
			const idx = hydratedMessages.findIndex((cand, i) => !claimedFallbackIndices.has(i) && !cand.clientMutationId && !pending.excludedFallbackIds.has(cand.id) && matchesHydratedOwnerMessage(opt, cand));
			if (idx < 0) return false;
			claimedFallbackIndices.add(idx); claimedFallbackIds.add(hydratedMessages[idx]!.id); return true;
		};
		const toPreserve = preservedOptimistic.filter(({ clientMutationId, pending, message }) => {
			if (hydratedMutationIds.has(clientMutationId) || this.messages.has(pending.tempId)) return false;
			if (message.pending === false && pending.confirmedSeq !== undefined) { if (sameEpoch && pending.confirmedSeq > bootstrap.seq) return true; claimFallbackCandidate(message, pending); return false; }
			return !claimFallbackCandidate(message, pending) && (message.pending !== false || (sameEpoch && bootstrap.seq <= pending.seqAtCreation));
		});
		for (const { clientMutationId, pending, message } of toPreserve) {
			for (const id of claimedFallbackIds) pending.excludedFallbackIds.add(id);
			this.#pendingMutations.set(clientMutationId, pending); this.messages.set(pending.tempId, message);
		}
		const oldestSeq = minPositiveSeq(bootstrap.recentMessages);
		this.#updateHistoryState({ oldestSeq, hasMore: oldestSeq !== null && (bootstrap.hasOlderMessages ?? bootstrap.recentMessages.length >= 50), loading: false, error: null });
		this.commitAll();
		if (ownerRail === undefined || ownerRail === null) this.invalidateOwnerRail();
	}

	reset(): void {
		this.deletedMessages = new Set(); this.#cancelledMutations.clear(); this.mainHistoryViewing = false; this.hydrateGen += 1; this.arrivals.clear(); this.maxLiveInboxSeq = 0; this.maxLiveCreatedAt = 0;
		this.#railWrites = []; this.#railBase = null;
		this.#ownerRailMutationGen += 1; this.#ownerRailOptimistic = false; this.#cachedOwnerRail = null; this.#cachedOwnerRailById = new Map(); this.#ownerRailDirtySeq = 0; this.#ownerRailSyncedSeq = 0;
		this.clearMaps();
		this.build = undefined; this.gatewayEpoch = ""; this.dbEpoch = undefined; setHintScopeKey(); this.appliedSeq = 0; this.unreadCutoverAt = 0; this.onboardingDone = null; this.autopilot = null;
		this.#updateHistoryState({ oldestSeq: null, hasMore: false, loading: false, error: null });
		this.commitAll();
	}

	#emitDomainBuses(issuesChanged: boolean, messagesChanged: boolean, actorsChanged: boolean): void {
		if (issuesChanged) this.issuesBus.emit();
		if (actorsChanged) this.#actorsBus.emit();
		if (messagesChanged) {
			const threads = [...this.messages.dirtyThreads]; this.messages.dirtyThreads.clear();
			this.#messagesBus.emit();
			for (const t of threads) { const set = this.#threadListeners.get(t); if (set) for (const fn of [...set]) fn(); }
		}
	}
	private commitAll(): void {
		this.#trimMessages(false); this.#recomputeCaches(new Set(ALL_TABLES)); this.messages.dirtyThreads.clear();
		this.issuesBus.emit(); this.#actorsBus.emit(); this.#messagesBus.emit();
		for (const set of [...this.#threadListeners.values()]) for (const fn of [...set]) fn();
		this.#notifyAllEntities(); this.#notifyAll();
	}

	prependFeedMessages(items: readonly WireFeedItem[], opts: { more?: boolean } = {}): number {
		let added = 0, deleted = false;
		const oldestSeq = minPositiveSeq(items, this.#cachedHistoryState.oldestSeq);
		for (const item of items) {
			const wire = normalizeIncomingMessage(feedItemToWireMessage(item, this.actors));
			if (!wire.pending && wire.role === "user" && wire.clientMutationId) {
				if (this.#cancelledMutations.has(wire.clientMutationId)) { this.markDeletedId(wire.id); deleted = true; continue; }
				this.#messageEchoes.get(wire.clientMutationId)?.(); if (!this.#pendingMutations.get(wire.clientMutationId)?.sourceTab) reconcileMessageDraftEcho(wire);
			}
			if (!this.messages.has(wire.id) && !this.deletedMessages.has(wire.id)) { this.messages.set(wire.id, wire); this.#historyMessageIds.add(wire.id); added += 1; }
		}
		this.#updateHistoryState({ oldestSeq, hasMore: Boolean(opts.more) && items.length > 0 && (oldestSeq ?? 0) > 1, loading: false, error: null });
		if (added > 0 || deleted) { this.#trimMessages(false); this.#recomputeCaches(new Set<SyncEntityType>(["message"])); this.#emitDomainBuses(false, true, false); }
		this.#notifyAll();
		return added;
	}

	async loadOlderMessages(opts: { limit?: number; scope?: "main"; fetchImpl?: typeof fetch } = {}): Promise<{ added: number; hasMore: boolean }> {
		const result = (added = 0) => ({ added, hasMore: this.#cachedHistoryState.hasMore });
		const { loading, hasMore, oldestSeq } = this.#cachedHistoryState;
		if (loading || !hasMore || oldestSeq === null || oldestSeq <= 1) return result();
		const limit = Math.max(1, Math.min(opts.limit ?? 40, 200)), scopeQuery = opts.scope === "main" ? "&scope=main&includeSteps=0" : "", genAtStart = this.hydrateGen;
		this.#updateHistoryState({ loading: true, error: null }); this.#notifyAll();
		try {
			const res = await apiFetch<{ feed?: WireFeedItem[]; more?: boolean }>(`/api/feed?before=${encodeURIComponent(String(oldestSeq))}&limit=${limit}${scopeQuery}`, { fetchImpl: opts.fetchImpl });
			return this.hydrateGen !== genAtStart ? result() : result(this.prependFeedMessages(Array.isArray(res?.feed) ? res.feed : [], { more: res?.more }));
		} catch (err) {
			if (this.hydrateGen !== genAtStart) return result();
			this.#updateHistoryState({ loading: false, error: errorMessage(err, "加载更早消息失败") }); this.#notifyAll(); return result();
		}
	}
	#commitEntity(type: SyncEntityType, id: string | string[] = [], dirty = new Set([type])): void {
		const prevRev = this.issuesRev; this.#recomputeCaches(dirty);
		this.#emitDomainBuses(this.issuesRev !== prevRev, dirty.has("message"), dirty.has("actor"));
		for (const key of typeof id === "string" ? [id] : id) this.#notifyEntity(`${type}:${key}`);
		this.#notifyAll();
	}
	get optimisticMessages(): ReadonlyMap<string, Readonly<Pick<PendingMutation, "tempId" | "sourceTab" | "confirmedSeq">>> { return this.#pendingMutations; }
	addOptimisticMessage(clientMutationId: string, msg: WireMessage, sourceTab?: string): void {
		if (sourceTab && (this.#pendingMutations.has(clientMutationId) || this.#cancelledMutations.has(clientMutationId) || this.findUserEcho(clientMutationId))) return;
		const optimistic: WireMessage = { ...msg, clientMutationId, pending: true }, excludedFallbackIds = new Set<string>();
		for (const m of this.messages.buckets.get(threadBucketKey(optimistic)) ?? []) if (!m.pending && m.role === "user") excludedFallbackIds.add(m.id);
		this.#pendingMutations.set(clientMutationId, { sourceTab, tempId: optimistic.id, seqAtCreation: this.appliedSeq, excludedFallbackIds });
		this.messages.set(optimistic.id, optimistic); this.#commitEntity("message", optimistic.id);
	}
	subscribeMessageEcho(cmid: string, listener: () => void): () => void {
		this.#messageEchoes.set(cmid, listener);
		return () => { if (this.#messageEchoes.get(cmid) === listener) this.#messageEchoes.delete(cmid); };
	}
	confirmOptimistic(clientMutationId: string, confirmedSeq?: number, confirmedInboxSeq?: number): void {
		const entry = this.#pendingMutations.get(clientMutationId), tempId = entry?.tempId, msg = tempId ? this.messages.get(tempId) : undefined;
		if (!entry || !tempId || !msg) return;
		const validSeq = positiveInt(confirmedSeq), validInboxSeq = positiveInt(confirmedInboxSeq);
		if (validSeq !== undefined) entry.confirmedSeq = validSeq;
		if (!msg.pending && validInboxSeq === undefined) return;
		const nextMeta = validInboxSeq !== undefined ? { ...(msg.meta ?? {}), inboxSeq: validInboxSeq } : msg.meta;
		this.messages.set(tempId, { ...msg, pending: false, ...(nextMeta ? { meta: nextMeta } : {}) }); this.#commitEntity("message", tempId);
	}
	rollbackOptimistic(clientMutationId: string): boolean {
		const entry = this.#pendingMutations.get(clientMutationId);
		if (!entry) return false;
		this.#pendingMutations.delete(clientMutationId); this.messages.delete(entry.tempId); this.#commitEntity("message", entry.tempId); return true;
	}
	patchActorNameOptimistic(actorId: string, name: string): (() => void) | null {
		const prev = this.actors.get(actorId);
		if (!prev) return null;
		const optimistic = normalizeActor({ ...prev, name });
		this.actors.set(actorId, optimistic); this.#commitEntity("actor", actorId);
		return () => { const cur = this.actors.get(actorId); if (cur && cur.name === optimistic.name) { this.actors.set(actorId, normalizeActor({ ...cur, name: prev.name })); this.#commitEntity("actor", actorId); } };
	}
	#cancelTransientSettle(actorId: string): void {
		if (!this.#transientSettles.delete(actorId) || this.#transientSettles.size) return;
		clearTimeout(this.#transientSettleTimer); this.#transientSettleTimer = undefined;
	}
	#scheduleTransientSettle(): void {
		if (this.#transientSettleTimer !== undefined || !this.#transientSettles.size) return;
		const nextAt = Math.min(...this.#transientSettles.values());
		this.#transientSettleTimer = setTimeout(() => {
			this.#transientSettleTimer = undefined;
			const now = Date.now(), settled: string[] = [];
			for (const [actorId, dueAt] of this.#transientSettles) if (dueAt <= now) { this.#transientSettles.delete(actorId); settled.push(actorId); }
			if (settled.length) this.#commitEntity("actor", settled);
			this.#scheduleTransientSettle();
		}, Math.max(0, nextAt - Date.now()));
	}
	#deferTransientSettle(prev: WireActor | undefined, next: WireActor, now = Date.now()): void {
		if (next.status !== "idle" && next.status !== "waiting") return this.#cancelTransientSettle(next.id);
		if (prev?.status !== "running" && !this.#transientSettles.has(next.id)) return;
		this.#transientSettles.set(next.id, now + TRANSIENT_RUNNING_SETTLE_MS);
		this.#scheduleTransientSettle();
	}
	patchActorRuntimeState(actorId: string, runtimeState: WireActorRuntimeState | null): void {
		const prev = this.actors.get(actorId);
		if (!prev || prev.runtimeState === runtimeState || (prev.runtimeState && runtimeState && prev.runtimeState.kind === runtimeState.kind && prev.runtimeState.retryAt === runtimeState.retryAt && prev.runtimeState.reason === runtimeState.reason && prev.runtimeState.attempt === runtimeState.attempt)) return;
		this.actors.set(actorId, { ...prev, runtimeState }); this.#commitEntity("actor", actorId);
	}
	patchActorStatus(actorId: string, status: WireActor["status"]): void {
		const prev = this.actors.get(actorId);
		if (!prev || prev.status === status) return;
		const next = normalizeActor({ ...prev, status, holdReason: null, runtimeState: null });
		this.#deferTransientSettle(prev, next);
		this.actors.set(actorId, next); this.#commitEntity("actor", actorId);
	}
	patchIssueOwnerStateOptimistic(issueId: string, patch: IssueOwnerStatePatch): () => void {
		const cur = this.issues.get(issueId), gen = this.hydrateGen;
		if (!cur) return () => {};
		const next = applyIssueOwnerStatePatch(cur, patch);
		const restore = rollbackFields(cur, next, ["lastReadSeq", "lastReadAt", "manualUnread", "hasUnseenDelayed", "latestUnreadSeq", "ownerSignal", "owner_signal", "flagged"]);
		const restoreTabs = patch.tabSeen && rollbackFields(cur.tabSeenAt ?? {}, next.tabSeenAt ?? {}, Object.keys(patch.tabSeen));
		this.issues.set(issueId, next);
		const seen = new Map<string, WireMessage["seenAt"]>(), now = next.lastReadAt || Date.now();
		if (patch.lastReadSeq !== undefined && next.lastReadSeq) for (const m of [...(this.messages.buckets.get(`issue:${issueId}`) ?? [])]) {
			if (m.issueId !== issueId || m.role === "user" || m.role === "system" || m.seenAt) continue;
			const seq = resolveInboxMessageSeq(m);
			if (seq > 0 && seq <= next.lastReadSeq) { seen.set(m.id, m.seenAt); this.messages.set(m.id, { ...m, seenAt: now }); }
		}
		const commit = () => this.#commitEntity("issue", issueId, new Set(seen.size ? ["issue", "message"] : ["issue"]));
		commit();
		return () => {
			const current = this.issues.get(issueId);
			if (!current || this.hydrateGen !== gen) return;
			const reverted = restore(current);
			if (restoreTabs) { const tabs = restoreTabs(current.tabSeenAt ?? {}); if (Object.keys(tabs).length) reverted.tabSeenAt = tabs; else delete reverted.tabSeenAt; }
			this.issues.set(issueId, reverted);
			for (const [mid, seenAt] of seen) { const msg = this.messages.get(mid); if (msg?.seenAt === now && msg.issueId === issueId) this.messages.set(mid, { ...msg, seenAt }); }
			commit();
		};
	}
	private bumpIssueWriteGen(id: string): number { const next = (this.issueWriteGen.get(id) ?? 0) + 1; this.issueWriteGen.set(id, next); return next; }
	patchIssueOptimistic(issueId: string, patch: Partial<WireIssueSummary>, seed?: WireIssueSummary): (() => void) | null {
		const prev = this.issues.get(issueId), base = prev ?? seed;
		if (!base) return null;
		const gen = this.issueWriteGen.get(issueId), hydration = this.hydrateGen;
		const optimistic = normalizeIssue({ ...base, ...patch, updatedAt: Date.now() });
		const restore = rollbackFields(base, optimistic, [...Object.keys(patch), "updatedAt"] as (keyof WireIssueSummary)[]);
		this.issues.set(issueId, optimistic); this.#commitEntity("issue", issueId);
		return () => {
			if (this.hydrateGen !== hydration || this.issueWriteGen.get(issueId) !== gen) return;
			const cur = this.issues.get(issueId);
			if (!cur) return;
			if (!prev && cur === optimistic) this.issues.delete(issueId);
			else this.issues.set(issueId, normalizeIssue(restore(cur)));
			this.#commitEntity("issue", issueId);
		};
	}
	// Only fill gaps from the same bootstrap. The live cursor, owner read
	// state, optimistic writes and already-delivered sync actions win.
	backfillIssues(snapshot: Pick<BootstrapResponse, "openIssues" | "issueDeps">): void {
		const deleted = this.#backfillDeletes;
		if (!deleted) return;
		this.#backfillDeletes = undefined;
		const added: string[] = [], deps: string[] = [];
		for (const issue of snapshot.openIssues) {
			if (this.issues.has(issue.id) || deleted.has(issue.id)) continue;
			this.issues.set(issue.id, normalizeIssue(issue));
			added.push(issue.id);
		}
		for (const dep of snapshot.issueDeps) {
			if (this.issueDeps.has(dep.id) || deleted.has(dep.id) || deleted.has(dep.blockedId) || deleted.has(dep.blockerId)) continue;
			this.issueDeps.set(dep.id, dep);
			deps.push(dep.id);
		}
		if (added.length || deps.length) {
			this.#commitEntity("issue", added, new Set(["issue", "issueDep"]));
			for (const id of deps) this.#notifyEntity(`issueDep:${id}`);
		}
	}
	upsertIssue(issue: WireIssueSummary, seq?: number): void {
		if (seq !== undefined && seq > 0 && seq <= this.appliedSeq) return;
		this.bumpIssueWriteGen(issue.id); this.issues.set(issue.id, mergeIssueUpsert(this.issues.get(issue.id), issue)); this.#commitEntity("issue", issue.id);
	}
	applyAction(action: SyncAction): boolean { return this.applyBatch([action]) > 0; }

	deletedMessages: ReadonlySet<string> = new Set();
	private markDeletedId(id: string): void {
		const seq = historyInboxSeq(id), ids = seq ? [seq, `inbox:${seq}`] : [id], nextDel = new Set(this.deletedMessages);
		for (const key of ids) {
			nextDel.delete(key); nextDel.add(key);
			this.messages.delete(key);
		}
		while (nextDel.size > 512) nextDel.delete(nextDel.values().next().value!);
		this.deletedMessages = nextDel;
	}
	removeHistory(type: "issue" | "message", id: string): void {
		if (type === "issue") { this.#backfillDeletes?.add(id); this.issues.delete(id); this.bumpIssueWriteGen(id); } else this.markDeletedId(id);
		this.#commitEntity(type, id); this.invalidateOwnerRail();
	}
	findUserEcho(cmid: string): WireMessage | undefined {
		for (const m of this.messages.values()) if (m.role === "user" && !m.pending && m.clientMutationId === cmid) return m;
	}
	confirmCancelledMutations(cmids: readonly string[]): void {
		for (const id of cmids) if (id) this.#cancelledMutations.set(id, true);
		for (const m of [...this.messages.values()]) if (m.role === "user" && !m.pending && m.clientMutationId && this.#cancelledMutations.has(m.clientMutationId)) this.removeHistory("message", m.id);
	}

	applyBatch(actions: readonly SyncAction[]): number {
		if (actions.length === 0) return 0;
		const ordered = actions.length > 1 && actions.some((a, i) => i > 0 && a.seq < actions[i - 1]!.seq) ? [...actions].sort((a, b) => a.seq - b.seq) : actions;
		// Publish the final receipt once before it becomes eligible for history eviction.
		const settledReceipts = new Set<string>();
		const dirty = new Set<SyncEntityType>(), touched = new Set<string>();
		const touch = (type: SyncEntityType, id: string) => { dirty.add(type); touched.add(`${type}:${id}`); };
		const updateLatestReceipt = (issueId: WireMessage["issueId"], receipt: WireReceipt) => {
			const issue = issueId ? this.issues.get(issueId) : undefined;
			if (issueId && issue?.latestReceipt && issue.latestReceipt.replyId === receipt.replyId) { this.issues.set(issueId, { ...issue, latestReceipt: receipt }); touch("issue", issueId); }
		};
		const syncDep = (blockedId: string, blockerId: string, add: boolean): boolean => {
			const cur = blockedId && blockerId ? (this.issues.get(blockedId) as (WireIssueSummary & { blockedBy?: unknown }) | undefined) : undefined, list = cur?.blockedBy;
			if (!cur || !Array.isArray(list)) return false;
			const has = (arr: unknown) => Array.isArray(arr) && arr.some((v) => typeof v === "string" && v.trim() === blockerId);
			if (add ? has(list) : has(cur.meta?.blockedBy)) return false;
			if (!add) for (const d of this.issueDeps.values()) if (d.kind !== "parent" && d.blockedId === blockedId && d.blockerId.trim() === blockerId) return false;
			const blockedBy = add ? [...list, blockerId] : list.filter((v) => typeof v !== "string" || v.trim() !== blockerId);
			if (blockedBy.length === list.length) return false;
			this.issues.set(blockedId, { ...cur, blockedBy } as WireIssueSummary); touch("issue", blockedId);
			return true;
		};
		const isRootId = (id: string | null | undefined) => Boolean(id && (isRootActorId(id) || isRootActor(this.actors.get(id)))), batchFloorSeq = this.maxLiveInboxSeq;
		let applied = 0, ownerRailDirty = false, actorBatchTime: number | undefined;

		for (const action of ordered) {
			if (action.seq <= this.appliedSeq) continue;
			this.appliedSeq = action.seq; applied++;
			const message = action.entityType === "message" && action.op === "upsert" ? action.payload : undefined, cmid = action.clientMutationId ?? message?.clientMutationId;
			if (cmid) {
				const pending = this.#pendingMutations.get(cmid);
				if (pending) {
					this.#pendingMutations.delete(cmid);
					for (const other of this.#pendingMutations.values()) other.excludedFallbackIds.add(action.entityId);
					if (pending.tempId !== action.entityId && this.messages.delete(pending.tempId)) touch("message", pending.tempId);
				}
				if (message?.role === "user" && !message.pending) {
					if (this.#cancelledMutations.has(cmid)) { this.markDeletedId(action.entityId); dirty.add("message"); continue; }
					this.#messageEchoes.get(cmid)?.(); if (!pending?.sourceTab) reconcileMessageDraftEcho(message.clientMutationId ? message : { ...message, clientMutationId: cmid });
				}
			}
			const table = this.tables[action.entityType];
			if (!table || (action.entityType === "message" && action.op === "upsert" && this.deletedMessages.has(action.entityId))) continue;
			if (!action.entityId.startsWith("internal:")) {
				const railIssue = action.entityType === "issue" && (action.op === "delete" ? (this.issues.get(action.entityId)?.ownerExposedAt !== null || this.#cachedOwnerRailById.has(action.entityId)) : (action.payload.ownerExposedAt !== null || this.#cachedOwnerRailById.has(action.entityId)));
				const railMessage = action.entityType === "message" && (action.op === "delete" ? (!this.messages.has(action.entityId) || Boolean(this.messages.get(action.entityId)?.issueId)) : Boolean(message?.issueId && (message.signal !== "quiet" || message.role === "user" || message.kind === "issue.closed")));
				if (railIssue || railMessage) ownerRailDirty = true;
			}
			if (action.op === "delete") {
				if (action.entityType === "issue" || action.entityType === "issueDep") this.#backfillDeletes?.add(action.entityId);
				const prevDep = action.entityType === "issueDep" ? this.issueDeps.get(action.entityId) : undefined;
				if (action.entityType === "actor") this.#cancelTransientSettle(action.entityId);
				let deleted = table.delete(action.entityId);
				if (action.entityType === "issueDep") {
					const [rawBlocker = "", rawBlocked = ""] = prevDep ? (prevDep.kind === "parent" ? [] : [prevDep.blockerId, prevDep.blockedId]) : action.entityId.split("->");
					const blockerId = rawBlocker.trim(), blockedId = rawBlocked.trim();
					if (!deleted && blockerId && blockedId) for (const [k, d] of this.issueDeps) if (d.kind !== "parent" && d.blockedId === blockedId && d.blockerId.trim() === blockerId) { this.issueDeps.delete(k); deleted = true; }
					if (syncDep(blockedId, blockerId, false)) deleted = true;
				}
				if (!deleted) continue;
				if (action.entityType === "issue") this.bumpIssueWriteGen(action.entityId);
			} else if (action.entityType === "message") {
				const prev = this.messages.get(action.entityId);
				let nextMsg = normalizeIncomingMessage(action.payload);
				// A late, slim upsert may omit the turn key or send an empty
				// trace. Never let it erase a hydrated report from the same turn.
				if (prev?.meta && (prev.meta.stepSummary || (Array.isArray(prev.meta.steps) && prev.meta.steps.length)) && prev.senderId === nextMsg.senderId &&
					prev.threadId === nextMsg.threadId && (prev.issueId ?? null) === (nextMsg.issueId ?? null)) {
					const meta = nextMsg.meta, turnId = pickString(meta?.turnId, meta?.turn_id);
					const oldId = pickString(prev.meta.turnId, prev.meta.turn_id);
					if (!turnId || turnId === oldId) {
						nextMsg = { ...nextMsg, meta: { ...meta, turnId: turnId ?? oldId, durationMs: meta?.durationMs ?? prev.meta.durationMs,
							...(!meta?.stepSummary && !(Array.isArray(meta?.steps) && meta.steps.length)
								? prev.meta.stepSummary ? { stepSummary: prev.meta.stepSummary } : { steps: prev.meta.steps } : {}) } };
					}
				}
				if (this.messages.unresolved.has(action.entityId)) settledReceipts.add(action.entityId);
				table.set(action.entityId, nextMsg); this.recordLiveWatermark(nextMsg);
				if (!prev && !nextMsg.pending) {
					const mSeq = resolveInboxMessageSeq(nextMsg);
					if (!(nextMsg.seenAt && mSeq > 0 && mSeq < batchFloorSeq)) this.arrivals.set(++this.arrivalSeq, nextMsg);
				}
				if (nextMsg.role === "user" && nextMsg.issueId && nextMsg.receipt) {
					const curIssue = this.issues.get(nextMsg.issueId);
					if (curIssue && !isClosedIssue(curIssue)) { this.issues.set(nextMsg.issueId, { ...curIssue, latestReceipt: nextMsg.receipt }); touch("issue", nextMsg.issueId); }
				} else {
					const reply = nextMsg.role !== "user" && nextMsg.role !== "system";
					if (reply || isTurnSettlementAlert(nextMsg)) {
						const senderIsRoot = reply && isRootId(nextMsg.senderId);
						for (const [mid, m] of this.messages.unresolved) {
							// Inbox receipts advance only on a matching claim or drain.
							if (!m.receipt || m.receipt.replyId?.startsWith("inbox:") || m.threadId !== nextMsg.threadId || m.createdAt > nextMsg.createdAt) continue;
							const rid = m.receipt.readerId;
							if (reply && rid && rid !== nextMsg.senderId && !(senderIsRoot && isRootId(rid))) continue;
							const receipt = { ...m.receipt, wokenAt: m.receipt.wokenAt ?? Math.min(m.receipt.deliveredAt ?? m.createdAt, nextMsg.createdAt), readAt: nextMsg.createdAt };
							settledReceipts.add(mid); this.messages.set(mid, { ...m, receipt }); touch("message", mid);
							if (!reply) updateLatestReceipt(m.issueId, receipt);
						}
					}
					const curIssue = reply && nextMsg.issueId ? this.issues.get(nextMsg.issueId) : undefined;
					if (curIssue && nextMsg.issueId) {
						const msgSeq = resolveInboxMessageSeq(nextMsg);
						const isPostCutoverUnread = !isClosedIssue(curIssue) && msgSeq > 0 && !nextMsg.seenAt && nextMsg.signal !== "quiet" && (this.unreadCutoverAt === 0 || nextMsg.createdAt >= this.unreadCutoverAt);
						const nextUnreadSeq = isPostCutoverUnread ? Math.max(curIssue.latestUnreadSeq ?? 0, msgSeq) : curIssue.latestUnreadSeq;
						const nextHasUnseenDelayed = isPostCutoverUnread && msgSeq <= normalizeInboxSeq(curIssue.lastReadSeq ?? 0) ? true : curIssue.hasUnseenDelayed;
						if (curIssue.latestReceipt || nextUnreadSeq !== curIssue.latestUnreadSeq || nextHasUnseenDelayed !== curIssue.hasUnseenDelayed) {
							this.issues.set(nextMsg.issueId, { ...curIssue, latestReceipt: null, ...(nextUnreadSeq !== undefined ? { latestUnreadSeq: nextUnreadSeq } : {}), ...(nextHasUnseenDelayed === true ? { hasUnseenDelayed: true } : {}) });
							touch("issue", nextMsg.issueId);
						}
					}
				}
			} else if (action.entityType === "issue") {
				this.bumpIssueWriteGen(action.entityId); this.issues.set(action.entityId, mergeIssueUpsert(this.issues.get(action.entityId), action.payload));
			} else if (action.entityType === "actor") {
				const prev = this.actors.get(action.entityId), actor = mergeActorUpsert(prev, action.payload);
				this.#deferTransientSettle(prev, actor, actorBatchTime ??= Date.now());
				this.actors.set(action.entityId, actor);
				const running = actor.status === "running", settled = prev?.status === "running" && (actor.status === "idle" || actor.status === "waiting") && (!actor.runtimeState || (actor.runtimeState.kind === "waiting" && (actor.runtimeState.pendingInboxCount ?? 0) === 0));
				if (running || settled) {
					const root = isRootActor(actor), at = actor.updatedAt || action.ts || Date.now();
					for (const [mid, m] of this.messages.unresolved) {
						if (!m.receipt || m.receipt.replyId?.startsWith("inbox:") || at < (m.receipt.deliveredAt ?? m.createdAt) || (running ? m.receipt.wokenAt : !m.receipt.wokenAt)) continue;
						const rid = m.receipt.readerId;
						if (!(rid ? rid === actor.id || (root && isRootActorId(rid)) : root && (!m.issueId || m.threadId === "main"))) continue;
						const receipt = running ? { ...m.receipt, wokenAt: at } : { ...m.receipt, readAt: Math.max(m.receipt.wokenAt!, at) };
						settledReceipts.add(mid); this.messages.set(mid, { ...m, receipt }); touch("message", mid); updateLatestReceipt(m.issueId, receipt);
					}
				}
			} else {
				const dep = action.payload;
				this.issueDeps.set(action.entityId, dep);
				if (dep.kind !== "parent") syncDep(dep.blockedId.trim(), dep.blockerId.trim(), true);
			}
			touch(action.entityType, action.entityId);
		}
		if (dirty.size > 0) {
			if (dirty.has("message")) this.#trimMessages(true, settledReceipts);
			const prevRev = this.issuesRev; this.#recomputeCaches(dirty);
			this.#emitDomainBuses(this.issuesRev !== prevRev, dirty.has("message"), dirty.has("actor"));
			for (const key of touched) this.#notifyEntity(key);
			this.#notifyAll();
		}
		if (ownerRailDirty) this.invalidateOwnerRail();
		return applied;
	}

	filterIssues(opts: IssueFilterOptions = {}): WireIssueSummary[] { return filterIssueList(opts.state === "all" ? this.issues.values() : this.cachedOpenIssues, opts); }
	subscribe = this.bus.subscribe; subscribeIssues = this.issuesBus.subscribe; subscribeMessages = this.#messagesBus.subscribe; subscribeActors = this.#actorsBus.subscribe;
	subscribeThread(threadKey: string, listener: () => void): () => void {
		const unsub = subscribeByKey(this.#threadListeners, threadKey, listener);
		return () => {
			unsub();
			if (threadKey !== "main" && !this.#threadListeners.has(threadKey) && this.messages.buckets.has(threadKey)) {
				this.messages.inactiveKeys.delete(threadKey); this.messages.inactiveKeys.add(threadKey);
				if (this.messages.trimBucket(threadKey, MAX_INACTIVE_ISSUE_MESSAGES, (id) => this.#historyMessageIds.delete(id))) this.#cachedMessages = null;
			}
		};
	}
	subscribeEntity(type: SyncEntityType, id: string, listener: () => void): () => void { return subscribeByKey(this.#entityListeners, `${type}:${id}`, listener); }
	private clearMaps(): void {
		clearTimeout(this.#transientSettleTimer);
		this.#transientSettleTimer = undefined;
		this.#transientSettles.clear();
		for (const table of Object.values(this.tables)) table.clear(); this.#pendingMutations.clear(); this.issueWriteGen.clear(); this.#backfillDeletes = undefined; this.#historyMessageIds.clear(); this.#heldActorsSig = ""; this.cachedClassifier = null;
	}
	#trimMessages(trimMain: boolean, settled?: ReadonlySet<string>): void {
		const drop = (id: string) => this.#historyMessageIds.delete(id);
		for (const key of [...this.messages.dirtyThreads]) if (key !== "main" && !this.#threadListeners.has(key)) this.messages.trimBucket(key, MAX_INACTIVE_ISSUE_MESSAGES, drop);
		if (this.messages.inactiveKeys.size > MAX_INACTIVE_ISSUE_BUCKETS) for (const k of [...this.messages.inactiveKeys]) {
			if (this.messages.inactiveKeys.size <= MAX_INACTIVE_ISSUE_BUCKETS) break;
			if (!this.#threadListeners.has(k)) this.messages.trimBucket(k, 0, drop);
			if (this.#threadListeners.has(k) || this.messages.buckets.has(k)) this.messages.inactiveKeys.delete(k);
		}
		if (trimMain && !this.mainHistoryViewing) this.trimMain(settled);
	}
	private trimMain(settled?: ReadonlySet<string>): boolean {
		const limit = this.#historyMessageIds.size ? MAX_MAIN_MESSAGES_WITH_HISTORY : MAX_MAIN_MESSAGES;
		if (!this.messages.trimBucket("main", limit, id => this.#historyMessageIds.delete(id), settled)) return false;
		this.#updateHistoryState({ oldestSeq: minPositiveSeq(this.messages.buckets.get("main") ?? []) ?? this.#cachedHistoryState.oldestSeq, hasMore: true });
		return true;
	}
	#pruneTerminalWorkers(): void {
		if (this.actors.size <= MAX_TERMINAL_WORKERS) return;
		const terminal: WireActor[] = [];
		for (const actor of this.actors.values()) if (isTerminalWorker(actor) && !isRootActor(actor)) terminal.push(actor);
		if (terminal.length <= MAX_TERMINAL_WORKERS) return;
		terminal.sort((a, b) => (b.updatedAt - a.updatedAt) || a.id.localeCompare(b.id));
		for (const actor of terminal.slice(MAX_TERMINAL_WORKERS)) this.actors.delete(actor.id);
	}
	#recomputeCaches(dirty: Set<SyncEntityType>): void {
		if (dirty.has("issue")) {
			const { nextOpen, nextClosed } = sortIssues(this.issues.values());
			if (nextClosed.length > MAX_CLOSED_ISSUES) {
				const kept: WireIssueSummary[] = [], dropped = new Set<string>();
				for (const it of nextClosed) if (kept.length < MAX_CLOSED_ISSUES || this.#entityListeners.has(`issue:${it.id}`) || this.#threadListeners.has(`issue:${it.id}`)) kept.push(it);
				else { this.issues.delete(it.id); dropped.add(it.id); this.messages.trimBucket(`issue:${it.id}`, 0, (id) => this.#historyMessageIds.delete(id)); }
				if (dropped.size) { for (const [did, dep] of this.issueDeps) if (dropped.has(dep.blockedId) || dropped.has(dep.blockerId)) this.issueDeps.delete(did); this.#cachedMessages = null; }
				nextClosed.length = 0; nextClosed.push(...kept);
			}
			let maxTs = 0;
			for (const i of this.issues.values()) if (i.updatedAt > maxTs) maxTs = i.updatedAt;
			this.cachedIssuesVersion = `${this.issues.size}:${maxTs}`;
			if (!shallowEqual(this.cachedOpenIssues, nextOpen)) this.cachedOpenIssues = nextOpen;
			if (!shallowEqual(this.cachedClosedIssues, nextClosed)) { this.cachedClosedIssues = nextClosed; this.closedIssuesRev += 1; }
		}
		if (dirty.has("actor")) {
			this.#pruneTerminalWorkers();
			this.#execution = deriveIssueExecution(this.actors.values());
			const visibleActors: WireActor[] = [...this.actors.values()].map((actor): WireActor => {
				const pending = this.#transientSettles.has(actor.id);
				return pending && actor.status !== "running" ? { ...actor, status: "running", runtimeState: null } : actor;
			});
			this.#cachedActors = visibleActors.sort((a, b) => a.name.localeCompare(b.name));
			const mapStable = visibleActors.length === this.#cachedActorsMap.size && visibleActors.every((a) => { const p = this.#cachedActorsMap.get(a.id); return p !== undefined && sameActorRenderFields(p, a); });
			if (!mapStable) this.#cachedActorsMap = new Map(visibleActors.map((actor) => [actor.id, actor]));
			const heldSig = this.#cachedActors.filter((a) => a.status === "held").map((a) => a.id).join(",");
			if (heldSig !== this.#heldActorsSig) { this.#heldActorsSig = heldSig; this.issuesRev += 1; }
		}
		if (dirty.has("issue") || dirty.has("issueDep")) this.issuesRev += 1;
		if (dirty.has("message")) { this.messagesRev += 1; this.#cachedMessages = null; }
	}

	#notifyAll = this.bus.emit;
	#notifyAllEntities(): void { for (const set of [...this.#entityListeners.values()]) for (const fn of [...set]) fn(); }
	#notifyEntity(key: string): void { const set = this.#entityListeners.get(key); if (set) for (const fn of set) fn(); }
}

export const syncStore = new SyncStore();

export function shallowEqual<T>(a: T, b: T): boolean {
	if (Object.is(a, b)) return true;
	if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
	if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
	const left = a as Record<string, unknown>, right = b as Record<string, unknown>, keys = Object.keys(left);
	return keys.length === Object.keys(right).length && keys.every(key => Object.is(left[key], right[key]));
}

export function useSyncSlice<T>(selector: (store: SyncStore) => T, isEqual: (a: T, b: T) => boolean = Object.is, store: SyncStore = syncStore, subscribe: (cb: () => void) => () => void = store.subscribe): T {
	const cacheRef = useRef<{ value: T } | null>(null);
	const getSnapshot = (): T => {
		const next = selector(store);
		if (cacheRef.current && isEqual(cacheRef.current.value, next)) return cacheRef.current.value;
		return (cacheRef.current = { value: next }).value;
	};
	return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

const useStoreSnapshot = <T,>(store: SyncStore, get: (s: SyncStore) => T, sub = store.subscribe): T => { const snap = () => get(store); return useSyncExternalStore(sub, snap, snap); };
export const useAuthState = (store: SyncStore = syncStore): AuthState => useStoreSnapshot(store, (s) => s.getAuthState());
export const useOpenIssues = (store: SyncStore = syncStore): readonly WireIssueSummary[] => useStoreSnapshot(store, (s) => s.getOpenIssues(), store.subscribeIssues);
export const useClosedIssues = (store: SyncStore = syncStore): readonly WireIssueSummary[] => useStoreSnapshot(store, (s) => s.getClosedIssues(), store.subscribeIssues);
export const useActors = (store: SyncStore = syncStore): readonly WireActor[] => useStoreSnapshot(store, (s) => s.getActors(), store.subscribeActors);
export const useActorsMap = (store: SyncStore = syncStore): ReadonlyMap<string, WireActor> => useStoreSnapshot(store, (s) => s.getActorsMap(), store.subscribeActors);
export function useThreadMessages(threadKey = "main", store: SyncStore = syncStore): readonly WireMessage[] {
	const sub = useCallback((cb: () => void) => store.subscribeThread(threadKey, cb), [store, threadKey]), get = () => store.getThreadMessages(threadKey);
	return useSyncExternalStore(sub, get, get);
}
export const useUnreadCutoverAt = (store: SyncStore = syncStore): number => useStoreSnapshot(store, (s) => s.getUnreadCutoverAt());
export const useMessageHistoryState = (store: SyncStore = syncStore): MessageHistoryState => useStoreSnapshot(store, (s) => s.getMessageHistoryState());
export const useFlaggedIssueIds = (): ReadonlySet<string> => useSyncExternalStore(subscribeFlaggedIssues, readFlaggedIssueIds, readFlaggedIssueIds);
export const useIssueById = (id: string | undefined, store: SyncStore = syncStore): WireIssueSummary | undefined => {
	const get = () => store.getIssueById(id);
	return useSyncExternalStore((cb) => (id ? store.subscribeEntity("issue", id, cb) : () => {}), get, get);
}; export const useIssuesVersion = (store: SyncStore = syncStore): string => useStoreSnapshot(store, (s) => s.getIssuesVersion(), store.subscribeIssues);
