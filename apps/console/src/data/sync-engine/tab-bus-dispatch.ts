/** Cross-tab optimistic message relay and BroadcastChannel frame dispatcher for SyncTabBus. */
import type { ConnectionStatus, LiveEvent, SyncAction, WireMessage } from "../../core/protocol/types.ts";
import { hydrateUi } from "../../core/state/ui-prefs.ts";
import type { LiveLaneStore } from "../live-lane.ts";
import type { SyncStore } from "../sync-store.ts";
import { EXPLICIT_SIGN_OUT_REASON, syncProgress, type BroadcastChannelLike, type OptimisticChange, type SyncBusMsg, type TabRole } from "./contracts.ts";

export interface SyncTabBusHost {
	readonly store: SyncStore;
	readonly live: LiveLaneStore;
	readonly tabId: string;
	readonly claim: string;
	readonly explicitChannelName?: string;
	readonly leaderHeartbeatMs: number;
	readonly leaderTimeoutMs: number;
	readonly createChannel: (name: string) => BroadcastChannelLike | null;
	readonly isRunning: () => boolean;
	readonly isAuthed: () => boolean;
	readonly isPendingFullReset: () => boolean;
	readonly isForeignEpoch: (epoch?: string) => boolean;
	readonly hasResyncPromise: () => boolean;
	readonly getLastFrameAt: () => number;
	readonly touchFrameActivity: () => void;
	readonly isFrameStale: () => boolean;
	readonly hasOpenOwnStream: () => boolean;
	readonly hasStream: () => boolean;
	readonly flushLive: (discard?: boolean) => void;
	readonly queueLive: (event: LiveEvent) => void;
	readonly syncLiveStatusToStore: (event: LiveEvent) => void;
	readonly broadcastLiveSnapshot: (to?: string) => void;
	readonly bumpRecoverGen: () => void;
	readonly closeStream: () => void;
	readonly clearReconnectTimer: () => void;
	readonly resetAttempt: () => void;
	readonly resetFollowerGap: () => void;
	readonly recoverNow: () => void;
	readonly resync: () => Promise<void>;
	readonly resetAndResync: () => Promise<unknown>;
	readonly triggerFollowerGapCatchUp: () => Promise<void>;
	readonly handleSyncBatch: (actions: readonly SyncAction[]) => number;
	readonly workspaceChanged: (dbEpoch?: string, broadcast?: boolean) => void;
	readonly onSettingsUpdated: (relay: boolean) => void;
	readonly signInLocal: (broadcast: boolean) => void;
	readonly signOutLocal: (reason: string | undefined, broadcast: boolean, clearUserData: boolean) => void;
}

export interface TabBusDispatchState {
	readonly role: TabRole;
	readonly leaderId: string | null;
	readonly leaderClaim: string;
	readonly leaderForced: boolean;
	readonly leaderOpen: boolean;
	readonly leaderSeq: number;
	readonly localOptimistic: ReadonlyMap<string, WireMessage>;
	readonly emit: (type: SyncBusMsg["type"], extra?: Record<string, unknown>) => void;
	readonly announceLeader: (to?: string, force?: boolean) => void;
	readonly noteLeaderProgress: (epoch: string, seq: number) => void;
	readonly setLeaderStatus: (status: ConnectionStatus) => void;
	readonly clearLeaderForBye: () => void;
	readonly stepDownToFollower: (
		leaderId: string,
		claim: string,
		open: boolean,
		status: ConnectionStatus,
		epoch: string,
		seq: number,
		snapshotImminent?: boolean,
	) => void;
	readonly promoteToLeader: () => void;
	readonly resetLeaderWatchdog: () => void;
}

export function broadcastLocalOptimisticChanges(
	store: SyncStore,
	localOptimistic: Map<string, WireMessage>,
	pendingFullReset: boolean,
	emit: (type: SyncBusMsg["type"], extra?: Record<string, unknown>) => void,
): void {
	const { epoch, optimisticMessages, messages } = store;
	if (!epoch || pendingFullReset) {
		localOptimistic.clear();
		return;
	}
	if (!optimisticMessages.size && !localOptimistic.size) return;
	const send = (change: OptimisticChange) => emit("optimistic", { epoch, change });
	for (const clientMutationId of localOptimistic.keys()) {
		if (optimisticMessages.has(clientMutationId)) continue;
		localOptimistic.delete(clientMutationId);
		send({ kind: "remove", clientMutationId });
	}
	for (const [clientMutationId, pending] of optimisticMessages) {
		if (pending.sourceTab) continue;
		const message = messages.get(pending.tempId);
		if (!message || message === localOptimistic.get(clientMutationId)) continue;
		localOptimistic.set(clientMutationId, message);
		if (message.pending) send({ kind: "add", clientMutationId, message });
		else send({ kind: "confirm", clientMutationId, seq: pending.confirmedSeq, inboxSeq: Number(message.meta?.inboxSeq) || undefined });
	}
}

export function applyPeerOptimisticChange(store: SyncStore, change: OptimisticChange, sourceTab: string): void {
	const id = change.clientMutationId;
	if (!id || !sourceTab) return;
	if (change.kind === "add") {
		if (change.message?.role !== "user" || change.message.id !== `opt:${id}` || typeof change.message.text !== "string") return;
		store.addOptimisticMessage(id, change.message, sourceTab);
		return;
	}
	if (store.optimisticMessages.get(id)?.sourceTab !== sourceTab) return;
	if (change.kind === "confirm") store.confirmOptimistic(id, change.seq, change.inboxSeq);
	else if (change.kind === "remove") store.rollbackOptimistic(id);
}

export function clearPeerOptimisticMessages(store: SyncStore, sourceTab?: string): void {
	for (const [id, pending] of store.optimisticMessages) {
		if (pending.sourceTab && (!sourceTab || sourceTab === pending.sourceTab)) {
			store.rollbackOptimistic(id);
		}
	}
}

export function dispatchTabBusMessage(host: SyncTabBusHost, state: TabBusDispatchState, raw: unknown): void {
	if (!host.isRunning() || !raw || typeof raw !== "object") return;
	const msg = raw as SyncBusMsg;
	if (msg.from === host.tabId) return;
	if (!host.isAuthed()) {
		if (msg.type === "auth_restored") host.signInLocal(false);
		return;
	}
	if (msg.type === "auth_restored") return;
	if (msg.type === "optimistic") {
		if ((!msg.to || msg.to === host.tabId) && host.store.epoch && msg.epoch === host.store.epoch && msg.change) {
			applyPeerOptimisticChange(host.store, msg.change, msg.from);
		}
		return;
	}
	if (msg.type === "ui_prefs") {
		if (!host.isForeignEpoch(msg.epoch) && msg.snapshot?.uiPrefsUpdatedAt) hydrateUi(msg.snapshot);
		return;
	}
	if (msg.type === "settings_updated") {
		if (!host.isForeignEpoch(msg.epoch)) host.onSettingsUpdated(false);
		return;
	}
	if (msg.type === "autopilot_updated") {
		if (!host.isForeignEpoch(msg.epoch) && msg.status) host.store.setAutopilot(msg.status);
		return;
	}
	if (msg.type === "db_epoch") {
		if (!host.isForeignEpoch(msg.epoch)) host.workspaceChanged(msg.dbEpoch, false);
		return;
	}
	if (msg.type === "logout") {
		if (!host.isForeignEpoch(msg.epoch)) {
			host.signOutLocal(msg.reason, false, msg.clearUserData ?? msg.reason?.trim() === EXPLICIT_SIGN_OUT_REASON);
		}
		return;
	}
	if (msg.type === "hello") {
		if (state.role === "leader" && !host.isForeignEpoch(msg.epoch)) state.announceLeader(msg.from);
		return;
	}
	if (msg.type === "live_sync") {
		if (state.role === "leader" && !host.isForeignEpoch(msg.epoch)) host.broadcastLiveSnapshot(msg.from);
		// A new tab asks for a snapshot once it knows the workspace epoch.
		if (msg.epoch && msg.epoch === host.store.epoch) {
			for (const [clientMutationId, message] of state.localOptimistic) {
				if (message.pending) state.emit("optimistic", { to: msg.from, epoch: msg.epoch, change: { kind: "add", clientMutationId, message } });
			}
		}
		return;
	}
	if (msg.type === "leader") {
		if (host.isForeignEpoch(msg.epoch) && (state.role !== "follower" || msg.from !== state.leaderId)) return;
		const snapImminent = msg.to === host.tabId;
		const beats = (curOpen: boolean, curClaim: string) => {
			if (msg.open && !curOpen) return true;
			// A forced wake claim must displace a stale ordinary incumbent. If
			// two stale followers promote at the same time, compare their forced
			// claims so exactly one remains leader instead of both stepping down.
			if (!curOpen && msg.force) return !state.leaderForced || msg.claim > curClaim;
			return msg.open === curOpen && msg.claim < curClaim;
		};
		if (state.role === "leader") {
			if (beats(host.hasOpenOwnStream(), host.claim)) {
				state.stepDownToFollower(msg.from, msg.claim, msg.open, msg.status, msg.epoch, msg.seq, snapImminent);
			} else {
				state.announceLeader(msg.from);
			}
		} else {
			const lastFrameAt = host.getLastFrameAt();
			const leaderSilent =
				host.leaderHeartbeatMs > 0 && lastFrameAt > 0 && Date.now() - lastFrameAt >= host.leaderHeartbeatMs * 2;
			if (!state.leaderId || msg.from === state.leaderId || beats(state.leaderOpen && !leaderSilent, state.leaderClaim)) {
				state.stepDownToFollower(msg.from, msg.claim, msg.open, msg.status, msg.epoch, msg.seq, snapImminent);
			}
		}
		return;
	}
	if (msg.type === "bye") {
		clearPeerOptimisticMessages(host.store, msg.from);
		if (state.role === "follower" && msg.from === state.leaderId) {
			state.clearLeaderForBye();
			state.promoteToLeader();
		}
		return;
	}
	if (state.role !== "follower" || (state.leaderId && msg.from !== state.leaderId)) return;
	if (msg.type === "ping") {
		if (!host.isForeignEpoch(msg.epoch)) {
			host.touchFrameActivity();
			state.resetLeaderWatchdog();
		}
		return;
	}

	host.touchFrameActivity();
	state.resetLeaderWatchdog();
	if (host.isPendingFullReset() && (msg.type === "live" || msg.type === "live_batch" || msg.type === "live_snapshot")) return;
	if (msg.type === "leader_hb" || msg.type === "status") {
		if (msg.type === "status" && host.isForeignEpoch(msg.epoch)) return;
		state.setLeaderStatus(msg.status);
		if (msg.type === "leader_hb") state.noteLeaderProgress(msg.epoch, msg.seq);
		if (host.store.epoch) {
			if (msg.type === "leader_hb" && (host.isPendingFullReset() || host.isForeignEpoch(msg.epoch))) {
				void host.resetAndResync();
			} else {
				host.store.setConnectionStatus(msg.status);
				if (msg.type === "leader_hb" && state.leaderSeq > host.store.appliedSeq) {
					void host.triggerFollowerGapCatchUp();
				}
			}
		}
	} else if (msg.type === "reset") {
		if (!host.isForeignEpoch(msg.epoch)) host.workspaceChanged(undefined, false);
	} else if (msg.type === "live" || msg.type === "live_batch") {
		if (!host.store.epoch || host.isForeignEpoch(msg.epoch)) return;
		if (msg.type === "live") host.queueLive(msg.event);
		else if (Array.isArray(msg.events)) for (const event of msg.events) host.queueLive(event);
	} else if (msg.type === "live_snapshot" && (!msg.to || msg.to === host.tabId) && Array.isArray(msg.events)) {
		if (!host.store.epoch || host.isForeignEpoch(msg.epoch)) return;
		host.flushLive();
		host.live.mergeTurnSnapshot(msg.events);
		for (const ev of msg.events) host.syncLiveStatusToStore(ev);
	} else if (msg.type === "sync" || (msg.type === "sync_batch" && Array.isArray(msg.actions) && msg.actions.length > 0)) {
		const actions = msg.type === "sync" ? [msg.action] : msg.actions;
		host.flushLive(); // Keep durable updates behind earlier live frames.
		const [gap, maxSeq] = syncProgress(actions, host.store.appliedSeq);
		state.noteLeaderProgress(msg.epoch, maxSeq);
		if (!host.store.epoch || host.isPendingFullReset()) return;
		if (host.isForeignEpoch(msg.epoch)) void host.resetAndResync();
		else if (gap) void host.triggerFollowerGapCatchUp();
		else host.handleSyncBatch(actions);
	}
}
