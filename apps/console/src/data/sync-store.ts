/** Apply increasing sequences once and reconcile optimistic writes by clientMutationId.
 * Recompute dirty tables only at commit to keep unchanged snapshots reference-stable. */
import { useCallback, useRef, useSyncExternalStore } from "react";
import type { AuthState, BootstrapResponse, ConnectionStatus, OwnerRailProjection, SyncAction, SyncEntityType, WireActor, WireActorRuntimeState, WireFeedItem, WireIssueDep, WireIssueSummary, WireMessage, WireOwnerRailItem } from "../core/protocol/types.ts";
import { BoundedMap } from "../core/state/bounded-map.ts";
import { setHintScopeKey } from "../core/state/hint-scope.ts";
import { buildIssueDeps, classifyIssue, resolveInboxMessageSeq, type IssueClass } from "../core/state/issue-classify.ts";
import { createListeners, pickString, subscribeByKey } from "../core/state/utils.ts";
import { dbEpochQuery, historyInboxSeq } from "./api.ts";
import { ConnectionNotice } from "./connection-notice.ts";
import { classifyMessageSource, filterIssueList, mergeActorUpsert, mergeIssueUpsert, minPositiveSeq, readFlaggedIssueIds, subscribeFlaggedIssues, type IssueFilterOptions, type IssueOwnerStatePatch } from "./sync-store-normalizers.ts";
import { applySyncBatch, type BatchReconcileContext } from "./sync-store/batch-reconciler.ts";
import { ALL_TABLES, MAX_INACTIVE_ISSUE_MESSAGES, recomputeActorProjection, recomputeIssueProjection, shallowEqual, TransientSettleTracker } from "./sync-store/cache-projection.ts";
import { collectPreservedOptimistic, hydrateEntitiesAndMessages, loadOlderStoreMessages, prependStoreFeedMessages, syncWorkspaceDbEpochStorage, trimMainMessages, trimStoreMessages, type HistoryFeedContext } from "./sync-store/hydration-and-history.ts";
import { compareMessages, effectiveMessageAt, EMPTY_MESSAGES, issueInboxSeq, MessageTable, syncEpoch, type AutopilotSnapshot, type MessageHistoryState, type PendingMutation } from "./sync-store/message-table.ts";
import { addOptimisticStoreMessage, confirmOptimisticStoreMessage, patchActorNameOptimisticWrite, patchActorRuntimeStateWrite, patchActorStatusWrite, patchIssueOptimisticWrite, patchIssueOwnerStateOptimisticWrite, rollbackOptimisticStoreMessage, type OptimisticWriteContext } from "./sync-store/optimistic-writes.ts";
import { OwnerRailState, type RailPatch } from "./sync-store/owner-rail-state.ts";

export { classifyMessageSource, compareMessages, effectiveMessageAt, issueInboxSeq, mergeActorUpsert, shallowEqual, syncEpoch };
export type { AutopilotSnapshot };

export class SyncStore {
	readonly issues = new Map<string, WireIssueSummary>();
	readonly issueDeps = new Map<string, WireIssueDep>();
	readonly actors = new Map<string, WireActor>();
	readonly messages = new MessageTable();
	private gatewayEpoch = "";
	initialBuild?: string;
	build?: string;
	dbEpoch?: string;
	get epoch(): string { return syncEpoch({ epoch: this.gatewayEpoch, dbEpoch: this.dbEpoch }); }
	get syncQuery(): string { return `since=${this.appliedSeq}&epoch=${encodeURIComponent(this.gatewayEpoch)}${dbEpochQuery(this.dbEpoch)}`; }
	appliedSeq = 0;
	unreadCutoverAt = 0;
	onboardingDone: boolean | null = null;
	deletedMessages: ReadonlySet<string> = new Set();

	private readonly bus = createListeners();
	readonly #entityListeners = new Map<string, Set<() => void>>();
	readonly #threadListeners = new Map<string, Set<() => void>>();
	private readonly issuesBus = createListeners();
	readonly #messagesBus = createListeners();
	readonly #actorsBus = createListeners();

	readonly connectionNotice = new ConnectionNotice(() => this.#notifyAll());
	readonly #ownerRail = new OwnerRailState(() => this.#notifyAll());
	readonly #transientSettles = new TransientSettleTracker((ids) => this.#commitEntity("actor", ids));
	private autopilot: AutopilotSnapshot | null = null;
	private authState: AuthState = { authenticated: false, checked: false };
	private hydrateGen = 0;
	readonly #messageEchoes = new Map<string, () => void>();
	readonly #pendingMutations = new Map<string, PendingMutation>();
	readonly #cancelledMutations = new BoundedMap<string, true>(256);
	private readonly issueWriteGen = new BoundedMap<string, number>(512);
	readonly #historyMessageIds = new Set<string>();
	private readonly arrivals = new BoundedMap<number, WireMessage>(256);
	private arrivalSeq = 0;
	private maxLiveInboxSeq = 0;
	private maxLiveCreatedAt = 0;
	private mainHistoryViewing = false;

	private cachedOpenIssues: readonly WireIssueSummary[] = [];
	private cachedClosedIssues: readonly WireIssueSummary[] = [];
	#execution: { running: boolean; rootId?: string; issues: readonly string[] } = { running: false, issues: [] };
	#cachedActors: readonly WireActor[] = [];
	#cachedActorsMap: ReadonlyMap<string, WireActor> = new Map();
	#cachedMessages: readonly WireMessage[] | null = EMPTY_MESSAGES;
	private cachedIssuesVersion = "0:0";
	#heldActorsSig = "";
	private cachedClassifier: { rev: number; fn: (issue: WireIssueSummary) => IssueClass } | null = null;
	#cachedHistoryState: MessageHistoryState = { hasMore: false, loading: false, oldestSeq: null, error: null };
	private issuesRev = 0;
	private closedIssuesRev = 0;
	private messagesRev = 0;
	private readonly tables: Record<SyncEntityType, Map<string, unknown>> = {
		issue: this.issues,
		issueDep: this.issueDeps,
		actor: this.actors,
		message: this.messages,
	};

	readonly #batchCtx: BatchReconcileContext = {
		issues: this.issues, issueDeps: this.issueDeps, actors: this.actors, messages: this.messages, tables: this.tables,
		pendingMutations: this.#pendingMutations, cancelledMutations: this.#cancelledMutations, messageEchoes: this.#messageEchoes,
		getDeletedMessages: () => this.deletedMessages, getAppliedSeq: () => this.appliedSeq, setAppliedSeq: (seq) => { this.appliedSeq = seq; },
		getUnreadCutoverAt: () => this.unreadCutoverAt, getMaxLiveInboxSeq: () => this.maxLiveInboxSeq,
		recordLiveWatermark: (m) => this.recordLiveWatermark(m), recordArrival: (m) => { this.arrivals.set(++this.arrivalSeq, m); },
		markDeletedId: (id) => this.markDeletedId(id), bumpIssueWriteGen: (id) => this.bumpIssueWriteGen(id),
		hasOwnerRailItem: (id) => this.#ownerRail.hasItem(id),
		cancelTransientSettle: (id) => this.#transientSettles.cancel(id), deferTransientSettle: (p, n, now) => this.#transientSettles.defer(p, n, now),
	};

	readonly #historyCtx: HistoryFeedContext = {
		actors: this.actors, messages: this.messages, pendingMutations: this.#pendingMutations,
		cancelledMutations: this.#cancelledMutations, messageEchoes: this.#messageEchoes,
		historyMessageIds: this.#historyMessageIds, threadListeners: this.#threadListeners,
		getDeletedMessages: () => this.deletedMessages, getHistoryState: () => this.#cachedHistoryState,
		updateHistoryState: (patch) => this.#updateHistoryState(patch), getHydrateGen: () => this.hydrateGen,
		isMainHistoryViewing: () => this.mainHistoryViewing, markDeletedId: (id) => this.markDeletedId(id),
		commitMessages: () => { this.#recomputeCaches(new Set<SyncEntityType>(["message"])); this.#emitDomainBuses(false, true, false); },
		notifyAll: () => this.#notifyAll(),
	};

	readonly #optimisticCtx: OptimisticWriteContext = {
		issues: this.issues, actors: this.actors, messages: this.messages, pendingMutations: this.#pendingMutations,
		cancelledMutations: this.#cancelledMutations, issueWriteGen: this.issueWriteGen, transientSettles: this.#transientSettles,
		getAppliedSeq: () => this.appliedSeq, getHydrateGen: () => this.hydrateGen,
		findUserEcho: (cmid) => this.findUserEcho(cmid), commitEntity: (type, id, dirty) => this.#commitEntity(type, id, dirty),
	};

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
	readArrivalsSince(cursor: number): WireMessage[] {
		const out: WireMessage[] = [];
		if (cursor < this.arrivalSeq) for (const [seq, msg] of this.arrivals) if (seq > cursor) out.push(msg);
		return out;
	}
	getIssueClassifier(): (issue: WireIssueSummary) => IssueClass {
		if (this.cachedClassifier?.rev === this.issuesRev) return this.cachedClassifier.fn;
		const index = buildIssueDeps(this.issues, this.issueDeps.values());
		const memo = new WeakMap<WireIssueSummary, IssueClass>();
		const fn = (issue: WireIssueSummary) => {
			let hit = memo.get(issue);
			if (!hit) memo.set(issue, (hit = classifyIssue(issue, index)));
			return hit;
		};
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
		return (this.#cachedMessages =
			this.messages.buckets.size === 1
				? this.messages.snap(this.messages.buckets.keys().next().value!).items
				: [...this.messages.values()].sort(compareMessages));
	}
	getUnreadCutoverAt(): number { return this.unreadCutoverAt; }
	getPendingMutationCount(): number { return this.#pendingMutations.size; }
	getMessageHistoryState(): MessageHistoryState { return this.#cachedHistoryState; }
	setMainHistoryViewing(viewing: boolean): void {
		if (this.mainHistoryViewing === viewing) return;
		this.mainHistoryViewing = viewing;
		if (!viewing && trimMainMessages(this.#historyCtx)) this.#commitEntity("message");
	}

	getOwnerRail(): OwnerRailProjection | null { return this.#ownerRail.projection; }
	getOwnerRailItemById(id: string | undefined): WireOwnerRailItem | undefined { return this.#ownerRail.getItemById(id); }
	getOwnerRailDirtySeq(): number { return this.#ownerRail.dirtySeq; }
	getOwnerRailSyncedSeq(): number { return this.#ownerRail.syncedSeq; }
	getOwnerRailMutationGen(): number { return this.#ownerRail.mutationGen; }
	isOwnerRailOptimistic(): boolean { return this.#ownerRail.optimistic; }
	isOwnerRailStale(): boolean { return this.#ownerRail.isStale(); }
	setOwnerRail(projection: OwnerRailProjection | null, syncedDirtySeq?: number): void { this.#ownerRail.set(projection, syncedDirtySeq); }
	markOwnerRailSynced(syncedDirtySeq: number, confirmedByServer = false): void { this.#ownerRail.markSynced(syncedDirtySeq, confirmedByServer); }
	patchOwnerRailOptimistic(apply: RailPatch, pendingIssueId?: string) { return this.#ownerRail.patchOptimistic(apply, pendingIssueId); }
	invalidateOwnerRail(): void { this.#ownerRail.invalidate(); }
	subscribeOwnerRailDirty = this.#ownerRail.subscribeDirty;

	#updateHistoryState(patch: Partial<MessageHistoryState>): void {
		if ((Object.keys(patch) as (keyof MessageHistoryState)[]).some((key) => this.#cachedHistoryState[key] !== patch[key])) {
			this.#cachedHistoryState = { ...this.#cachedHistoryState, ...patch };
		}
	}
	getHydrateGen(): number { return this.hydrateGen; }
	isHistoryMessage(id: string): boolean { return this.#historyMessageIds.has(id); }
	setConnectionStatus(status: ConnectionStatus): void { this.connectionNotice.update(status); }
	setAuthState(next: AuthState): void {
		if (this.authState.authenticated === next.authenticated && this.authState.checked === next.checked && this.authState.reason === next.reason) return;
		this.authState = next;
		this.#notifyAll();
	}
	private recordLiveWatermark(m: WireMessage): void {
		if (m.pending) return;
		this.maxLiveInboxSeq = Math.max(this.maxLiveInboxSeq, resolveInboxMessageSeq(m));
		if (Number.isFinite(m.createdAt) && m.createdAt > this.maxLiveCreatedAt) this.maxLiveCreatedAt = m.createdAt;
	}

	hydrate(bootstrap: BootstrapResponse, ownerRail?: OwnerRailProjection | null): void {
		const wasInit = Boolean(this.epoch);
		const dbSwitched = Boolean(this.dbEpoch && bootstrap.dbEpoch && this.dbEpoch !== bootstrap.dbEpoch);
		const sameEpoch = !wasInit || this.epoch === syncEpoch(bootstrap);
		if (!sameEpoch) { this.deletedMessages = new Set(); this.#cancelledMutations.clear(); this.mainHistoryViewing = false; }
		const prevIds = wasInit && !dbSwitched ? new Set(this.messages.keys()) : null;
		const prevMaxSeq = dbSwitched ? 0 : this.maxLiveInboxSeq;
		const prevMaxAt = dbSwitched ? 0 : this.maxLiveCreatedAt;
		if (dbSwitched) { this.arrivals.clear(); this.maxLiveInboxSeq = 0; this.maxLiveCreatedAt = 0; }
		this.#ownerRail.hydrate(ownerRail, sameEpoch);
		syncWorkspaceDbEpochStorage(this.epoch, this.dbEpoch, bootstrap.dbEpoch);
		if (this.epoch && this.dbEpoch !== bootstrap.dbEpoch) this.#pendingMutations.clear();
		const { preservedOptimistic, peerMutations } = collectPreservedOptimistic(this.#pendingMutations, this.messages);
		this.hydrateGen += 1;
		this.clearMaps();
		this.build = pickString(bootstrap.build);
		this.initialBuild ??= this.build;
		this.gatewayEpoch = bootstrap.epoch;
		this.dbEpoch = bootstrap.dbEpoch;
		setHintScopeKey(bootstrap.dbEpoch);
		this.appliedSeq = bootstrap.seq;
		this.unreadCutoverAt = typeof bootstrap.unreadCutoverAt === "number" && Number.isFinite(bootstrap.unreadCutoverAt) ? Math.trunc(bootstrap.unreadCutoverAt) : 0;
		this.onboardingDone = typeof bootstrap.onboardingDone === "boolean" ? bootstrap.onboardingDone : null;

		hydrateEntitiesAndMessages(this.#batchCtx, bootstrap, { sameEpoch, prevIds, prevMaxSeq, prevMaxAt, preservedOptimistic, peerMutations });
		const oldestSeq = minPositiveSeq(bootstrap.recentMessages);
		this.#updateHistoryState({ oldestSeq, hasMore: oldestSeq !== null && (bootstrap.hasOlderMessages ?? bootstrap.recentMessages.length >= 50), loading: false, error: null });
		this.commitAll();
		if (ownerRail === undefined || ownerRail === null) this.invalidateOwnerRail();
	}

	reset(): void {
		this.deletedMessages = new Set(); this.#cancelledMutations.clear(); this.mainHistoryViewing = false;
		this.hydrateGen += 1; this.arrivals.clear(); this.maxLiveInboxSeq = 0; this.maxLiveCreatedAt = 0;
		this.#ownerRail.reset(); this.clearMaps();
		this.build = undefined; this.gatewayEpoch = ""; this.dbEpoch = undefined; setHintScopeKey();
		this.appliedSeq = 0; this.unreadCutoverAt = 0; this.onboardingDone = null; this.autopilot = null;
		this.#updateHistoryState({ oldestSeq: null, hasMore: false, loading: false, error: null });
		this.commitAll();
	}

	#emitDomainBuses(issuesChanged: boolean, messagesChanged: boolean, actorsChanged: boolean): void {
		if (issuesChanged) this.issuesBus.emit();
		if (actorsChanged) this.#actorsBus.emit();
		if (messagesChanged) {
			const threads = [...this.messages.dirtyThreads];
			this.messages.dirtyThreads.clear();
			this.#messagesBus.emit();
			for (const t of threads) { const set = this.#threadListeners.get(t); if (set) for (const fn of [...set]) fn(); }
		}
	}

	private commitAll(): void {
		trimStoreMessages(this.#historyCtx, false);
		this.#recomputeCaches(new Set(ALL_TABLES));
		this.messages.dirtyThreads.clear();
		this.issuesBus.emit(); this.#actorsBus.emit(); this.#messagesBus.emit();
		for (const set of [...this.#threadListeners.values()]) for (const fn of [...set]) fn();
		this.#notifyAllEntities(); this.#notifyAll();
	}

	prependFeedMessages(items: readonly WireFeedItem[], opts: { more?: boolean } = {}): number {
		return prependStoreFeedMessages(this.#historyCtx, items, opts);
	}
	async loadOlderMessages(opts: { limit?: number; scope?: "main"; fetchImpl?: typeof fetch } = {}): Promise<{ added: number; hasMore: boolean }> {
		return loadOlderStoreMessages(this.#historyCtx, opts);
	}

	#commitEntity(type: SyncEntityType, id: string | string[] = [], dirty = new Set([type])): void {
		const prevRev = this.issuesRev;
		this.#recomputeCaches(dirty);
		this.#emitDomainBuses(this.issuesRev !== prevRev, dirty.has("message"), dirty.has("actor"));
		for (const key of typeof id === "string" ? [id] : id) this.#notifyEntity(`${type}:${key}`);
		this.#notifyAll();
	}

	get optimisticMessages(): ReadonlyMap<string, Readonly<Pick<PendingMutation, "tempId" | "sourceTab" | "confirmedSeq">>> { return this.#pendingMutations; }
	addOptimisticMessage(clientMutationId: string, msg: WireMessage, sourceTab?: string): void { addOptimisticStoreMessage(this.#optimisticCtx, clientMutationId, msg, sourceTab); }
	subscribeMessageEcho(cmid: string, listener: () => void): () => void {
		this.#messageEchoes.set(cmid, listener);
		return () => { if (this.#messageEchoes.get(cmid) === listener) this.#messageEchoes.delete(cmid); };
	}
	confirmOptimistic(clientMutationId: string, confirmedSeq?: number, confirmedInboxSeq?: number): void { confirmOptimisticStoreMessage(this.#optimisticCtx, clientMutationId, confirmedSeq, confirmedInboxSeq); }
	rollbackOptimistic(clientMutationId: string): boolean { return rollbackOptimisticStoreMessage(this.#optimisticCtx, clientMutationId); }
	patchActorNameOptimistic(actorId: string, name: string): (() => void) | null { return patchActorNameOptimisticWrite(this.#optimisticCtx, actorId, name); }
	patchActorRuntimeState(actorId: string, runtimeState: WireActorRuntimeState | null): void { patchActorRuntimeStateWrite(this.#optimisticCtx, actorId, runtimeState); }
	patchActorStatus(actorId: string, status: WireActor["status"]): void { patchActorStatusWrite(this.#optimisticCtx, actorId, status); }
	patchIssueOwnerStateOptimistic(issueId: string, patch: IssueOwnerStatePatch): () => void { return patchIssueOwnerStateOptimisticWrite(this.#optimisticCtx, issueId, patch); }
	private bumpIssueWriteGen(id: string): number { const next = (this.issueWriteGen.get(id) ?? 0) + 1; this.issueWriteGen.set(id, next); return next; }
	patchIssueOptimistic(issueId: string, patch: Partial<WireIssueSummary>, seed?: WireIssueSummary): (() => void) | null { return patchIssueOptimisticWrite(this.#optimisticCtx, issueId, patch, seed); }
	upsertIssue(issue: WireIssueSummary, seq?: number): void {
		if (seq !== undefined && seq > 0 && seq <= this.appliedSeq) return;
		this.bumpIssueWriteGen(issue.id);
		this.issues.set(issue.id, mergeIssueUpsert(this.issues.get(issue.id), issue));
		this.#commitEntity("issue", issue.id);
	}
	applyAction(action: SyncAction): boolean { return this.applyBatch([action]) > 0; }

	private markDeletedId(id: string): void {
		const seq = historyInboxSeq(id), ids = seq ? [seq, `inbox:${seq}`] : [id], nextDel = new Set(this.deletedMessages);
		for (const key of ids) { nextDel.delete(key); nextDel.add(key); this.messages.delete(key); }
		while (nextDel.size > 512) nextDel.delete(nextDel.values().next().value!);
		this.deletedMessages = nextDel;
	}
	removeHistory(type: "issue" | "message", id: string): void {
		if (type === "issue") { this.issues.delete(id); this.bumpIssueWriteGen(id); } else this.markDeletedId(id);
		this.#commitEntity(type, id);
		this.invalidateOwnerRail();
	}
	findUserEcho(cmid: string): WireMessage | undefined {
		for (const m of this.messages.values()) if (m.role === "user" && !m.pending && m.clientMutationId === cmid) return m;
	}
	confirmCancelledMutations(cmids: readonly string[]): void {
		for (const id of cmids) if (id) this.#cancelledMutations.set(id, true);
		for (const m of [...this.messages.values()]) {
			if (m.role === "user" && !m.pending && m.clientMutationId && this.#cancelledMutations.has(m.clientMutationId)) this.removeHistory("message", m.id);
		}
	}

	applyBatch(actions: readonly SyncAction[]): number {
		const { applied, dirty, touched, settledReceipts, ownerRailDirty } = applySyncBatch(this.#batchCtx, actions);
		if (dirty.size > 0) {
			if (dirty.has("message")) trimStoreMessages(this.#historyCtx, true, settledReceipts);
			const prevRev = this.issuesRev;
			this.#recomputeCaches(dirty);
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
		this.#transientSettles.clear();
		for (const table of Object.values(this.tables)) table.clear();
		this.#pendingMutations.clear(); this.issueWriteGen.clear(); this.#historyMessageIds.clear(); this.#heldActorsSig = ""; this.cachedClassifier = null;
	}

	#recomputeCaches(dirty: Set<SyncEntityType>): void {
		if (dirty.has("issue")) {
			const res = recomputeIssueProjection(this.issues, this.issueDeps, this.messages, this.#entityListeners, this.#threadListeners, this.#historyMessageIds, this.cachedOpenIssues, this.cachedClosedIssues);
			if (res.droppedAnyMessages) this.#cachedMessages = null;
			this.cachedIssuesVersion = res.issuesVersion; this.cachedOpenIssues = res.openIssues;
			if (res.closedChanged) { this.cachedClosedIssues = res.closedIssues; this.closedIssuesRev += 1; }
		}
		if (dirty.has("actor")) {
			const res = recomputeActorProjection(this.actors, this.#transientSettles, this.#cachedActorsMap);
			this.#execution = res.execution; this.#cachedActors = res.actors; this.#cachedActorsMap = res.actorsMap;
			if (res.heldSig !== this.#heldActorsSig) { this.#heldActorsSig = res.heldSig; this.issuesRev += 1; }
		}
		if (dirty.has("issue") || dirty.has("issueDep")) this.issuesRev += 1;
		if (dirty.has("message")) { this.messagesRev += 1; this.#cachedMessages = null; }
	}

	#notifyAll = this.bus.emit;
	#notifyAllEntities(): void { for (const set of [...this.#entityListeners.values()]) for (const fn of [...set]) fn(); }
	#notifyEntity(key: string): void { const set = this.#entityListeners.get(key); if (set) for (const fn of set) fn(); }
}

export const syncStore = new SyncStore();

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
};
export const useIssuesVersion = (store: SyncStore = syncStore): string => useStoreSnapshot(store, (s) => s.getIssuesVersion(), store.subscribeIssues);
