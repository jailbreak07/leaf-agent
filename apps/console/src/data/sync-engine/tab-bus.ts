/** Multi-tab BroadcastChannel lifecycle, leader election, heartbeats, and follower watchdog. */
import type { ConnectionStatus, WireMessage } from "../../core/protocol/types.ts";
import {
	DEFAULT_CHANNEL_NAME,
	posMs,
	resolveSyncChannelName,
	type BroadcastChannelLike,
	type SyncBusMsg,
	type TabRole,
} from "./contracts.ts";
import {
	broadcastLocalOptimisticChanges,
	clearPeerOptimisticMessages,
	dispatchTabBusMessage,
	type SyncTabBusHost,
	type TabBusDispatchState,
} from "./tab-bus-dispatch.ts";

export class SyncTabBus {
	readonly #host: SyncTabBusHost;
	#channel: BroadcastChannelLike | null = null;
	#channelListener: ((ev: { data: unknown }) => void) | null = null;
	#activeChannelName = DEFAULT_CHANNEL_NAME;
	#leaderHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
	#leaderWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
	readonly #localOptimistic = new Map<string, WireMessage>();
	#offOptimistic: (() => void) | null = null;

	#role: TabRole = "standalone";
	#leaderId: string | null = null;
	#leaderClaim = "";
	#leaderForced = false;
	#leaderOpen = false;
	#leaderStatus: ConnectionStatus = "connecting";
	#leaderEpoch = "";
	#leaderSeq = 0;

	readonly #dispatchState: TabBusDispatchState;

	constructor(host: SyncTabBusHost) {
		this.#host = host;
		const self = this;
		this.#dispatchState = {
			get role() { return self.#role; },
			get leaderId() { return self.#leaderId; },
			get leaderClaim() { return self.#leaderClaim; },
			get leaderForced() { return self.#leaderForced; },
			get leaderOpen() { return self.#leaderOpen; },
			get leaderSeq() { return self.#leaderSeq; },
			localOptimistic: this.#localOptimistic,
			emit: (type, extra) => this.emit(type, extra),
			announceLeader: (to, force) => this.announceLeader(to, force),
			noteLeaderProgress: (epoch, seq) => this.#noteLeaderProgress(epoch, seq),
			setLeaderStatus: (status) => { this.#leaderStatus = status; this.#leaderOpen = status === "open"; },
			clearLeaderForBye: () => { this.#leaderId = null; this.#leaderClaim = ""; this.#leaderOpen = false; },
			stepDownToFollower: (leaderId, claim, open, status, epoch, seq, snap) =>
				this.#stepDownToFollower(leaderId, claim, open, status, epoch, seq, snap),
			promoteToLeader: () => this.promoteToLeader(),
			resetLeaderWatchdog: () => this.resetLeaderWatchdog(),
		};
	}

	get role(): TabRole { return this.#role; }
	get hasChannel(): boolean { return this.#channel !== null; }
	get leaderId(): string | null { return this.#leaderId; }
	get leaderOpen(): boolean { return this.#leaderOpen; }
	get leaderStatus(): ConnectionStatus { return this.#leaderStatus; }
	get leaderEpoch(): string { return this.#leaderEpoch; }
	get leaderSeq(): number { return this.#leaderSeq; }
	setStandaloneRole(): void { this.#role = "standalone"; }
	markLeaderClosed(clearIdentity: boolean): void {
		this.#leaderOpen = false;
		if (clearIdentity) {
			this.#leaderId = null;
			this.#leaderClaim = "";
		}
	}
	clearLeaderEpochProgress(): void {
		this.#leaderEpoch = "";
		this.#leaderSeq = 0;
	}

	getChannelName(): string {
		return this.#channel ? this.#activeChannelName : resolveSyncChannelName(this.#host.explicitChannelName);
	}

	ensureChannel(): void {
		const targetName = resolveSyncChannelName(this.#host.explicitChannelName);
		if (this.#channel && this.#activeChannelName === targetName) return;
		if (this.#channel) {
			if (this.#channelListener) this.#channel.removeEventListener?.("message", this.#channelListener);
			try { this.#channel.close(); } catch { /* ignore */ }
			this.#channel = null;
			this.#channelListener = null;
		}
		this.#activeChannelName = targetName;
		let ch: BroadcastChannelLike | null = null;
		try { ch = this.#host.createChannel(this.#activeChannelName); } catch { ch = null; }
		if (!ch) return;
		this.#channel = ch;
		this.#channelListener = (ev) => dispatchTabBusMessage(this.#host, this.#dispatchState, ev.data);
		ch.addEventListener("message", this.#channelListener);
	}

	openChannel(): void {
		this.ensureChannel();
		if (!this.#channel) {
			this.#role = "standalone";
			return;
		}
		if (!this.#offOptimistic) {
			this.#offOptimistic = this.#host.store.subscribeMessages(() => this.#broadcastOptimistic());
		}
		this.#broadcastOptimistic();
		this.emit("hello");
	}

	clearLeaderState(): void {
		this.#role = "standalone";
		this.#leaderId = null;
		this.#leaderClaim = "";
		this.#leaderForced = false;
		this.#leaderOpen = false;
		this.#leaderEpoch = "";
		this.#leaderSeq = 0;
	}

	suspendChannel(): void {
		this.#host.flushLive(true);
		this.#offOptimistic?.();
		this.#offOptimistic = null;
		this.#localOptimistic.clear();
		clearPeerOptimisticMessages(this.#host.store);
		this.clearLeaderHeartbeat();
		this.clearLeaderWatchdog();
		this.clearLeaderState();
		this.#host.resetFollowerGap();
	}

	closeChannel(sendBye: boolean): void {
		this.suspendChannel();
		if (sendBye) this.emit("bye");
		if (this.#channel) {
			if (this.#channelListener) this.#channel.removeEventListener?.("message", this.#channelListener);
			try { this.#channel.close(); } catch { /* ignore */ }
			this.#channel = null;
			this.#channelListener = null;
		}
	}

	postBus(msg: SyncBusMsg): void {
		if (this.#channel) {
			try { this.#channel.postMessage(msg); } catch { /* ignore */ }
		}
	}

	emit(type: SyncBusMsg["type"], extra?: Record<string, unknown>): void {
		this.postBus({
			type,
			from: this.#host.tabId,
			...(this.#host.store.epoch ? { epoch: this.#host.store.epoch } : {}),
			...extra,
		} as SyncBusMsg);
	}

	becomeLeader(force = false): void {
		this.#host.flushLive();
		this.#role = "leader";
		this.#leaderId = this.#host.tabId;
		this.#leaderClaim = this.#host.claim;
		this.#leaderForced = force;
		this.#leaderOpen = false;
		this.clearLeaderWatchdog();
		this.#startLeaderHeartbeat();
		this.announceLeader(undefined, force);
	}

	announceLeader(to?: string, force = false): void {
		const open = this.#host.hasOpenOwnStream();
		// A half-open EventSource can leave the store green until the watchdog or
		// the next wake runs. Never tell another tab that this leader is open while
		// the transport is already stale. Keep the claim visible as reconnecting so
		// followers do not adopt a false green light.
		const curStatus = this.#host.store.getConnectionStatus();
		const status = !open && curStatus === "open" ? "reconnecting" : curStatus;
		if (status !== curStatus) this.#host.store.setConnectionStatus(status);
		this.emit("leader", {
			claim: this.#host.claim,
			...(to ? { to } : {}),
			...(force ? { force: true } : {}),
			status,
			epoch: this.#host.store.epoch,
			seq: this.#host.store.appliedSeq,
			open,
		});
		if (to) this.#host.broadcastLiveSnapshot(to);
		if (!open && this.#host.hasStream() && this.#host.isFrameStale() && this.#role === "leader") {
			this.#host.recoverNow();
		}
	}

	#startLeaderHeartbeat(): void {
		this.clearLeaderHeartbeat();
		if (!posMs(this.#host.leaderHeartbeatMs)) return;
		this.#leaderHeartbeatTimer = setInterval(() => {
			if (this.#role !== "leader" || !this.#host.isRunning() || !this.#host.isAuthed()) return;
			const open = this.#host.hasOpenOwnStream();
			const curStatus = this.#host.store.getConnectionStatus();
			const status = !open && curStatus === "open" ? "reconnecting" : curStatus;
			if (status !== curStatus) this.#host.store.setConnectionStatus(status);
			this.emit("leader_hb", { status, epoch: this.#host.store.epoch, seq: this.#host.store.appliedSeq });
		}, this.#host.leaderHeartbeatMs);
	}

	#noteLeaderProgress(epoch: string, seq: number): void {
		if (epoch && this.#leaderEpoch && epoch !== this.#leaderEpoch) {
			this.#leaderEpoch = epoch;
			this.#leaderSeq = seq;
		} else {
			if (epoch) this.#leaderEpoch = epoch;
			if (seq > this.#leaderSeq) this.#leaderSeq = seq;
		}
	}

	#stepDownToFollower(
		leaderId: string,
		claim: string,
		open: boolean,
		status: ConnectionStatus,
		epoch: string,
		seq: number,
		snapshotImminent = false,
	): void {
		const switchedLeader = this.#role !== "follower" || this.#leaderId !== leaderId;
		if (switchedLeader) this.#host.flushLive();
		this.#host.bumpRecoverGen();
		this.clearLeaderHeartbeat();
		this.#host.closeStream();
		this.#role = "follower";
		this.#leaderId = leaderId;
		this.#leaderClaim = claim;
		this.#leaderForced = false;
		this.#leaderOpen = open;
		this.#leaderStatus = status;
		this.#noteLeaderProgress(epoch, seq);
		this.#host.touchFrameActivity();
		this.resetLeaderWatchdog();
		if (switchedLeader && open && !snapshotImminent && this.#host.store.epoch && (!epoch || epoch === this.#host.store.epoch)) {
			this.emit("live_sync");
		}
		if (this.#host.store.epoch) {
			this.#host.clearReconnectTimer();
			if (epoch && epoch !== this.#host.store.epoch) void this.#host.resetAndResync();
			else {
				this.#host.store.setConnectionStatus(status);
				if (this.#leaderSeq > this.#host.store.appliedSeq) void this.#host.triggerFollowerGapCatchUp();
			}
		} else if (status === "open" && !this.#host.hasResyncPromise()) {
			this.#host.clearReconnectTimer();
			void this.#host.resync();
		}
	}

	promoteToLeader(): void {
		if (!this.#host.isRunning() || !this.#host.isAuthed() || this.#role === "leader") return;
		this.#host.resetFollowerGap();
		this.#host.store.setConnectionStatus("reconnecting");
		// Wake-driven promotion must outrank an incumbent whose stream is no
		// longer healthy. A healthy incumbent still wins because its open stream
		// takes precedence in the claim arbitration below.
		this.becomeLeader(true);
		this.#host.resetAttempt();
		this.#host.recoverNow();
	}

	resetLeaderWatchdog(): void {
		this.clearLeaderWatchdog();
		if (this.#role !== "follower" || !posMs(this.#host.leaderTimeoutMs)) return;
		this.#leaderWatchdogTimer = setTimeout(() => {
			this.#leaderWatchdogTimer = null;
			if (this.#role === "follower" && this.#host.isRunning() && this.#host.isAuthed()) this.promoteToLeader();
		}, this.#host.leaderTimeoutMs);
	}

	clearLeaderHeartbeat(): void {
		if (this.#leaderHeartbeatTimer !== null) {
			clearInterval(this.#leaderHeartbeatTimer);
			this.#leaderHeartbeatTimer = null;
		}
	}

	clearLeaderWatchdog(): void {
		if (this.#leaderWatchdogTimer !== null) {
			clearTimeout(this.#leaderWatchdogTimer);
			this.#leaderWatchdogTimer = null;
		}
	}

	#broadcastOptimistic(): void {
		broadcastLocalOptimisticChanges(
			this.#host.store,
			this.#localOptimistic,
			this.#host.isPendingFullReset(),
			(type, extra) => this.emit(type, extra),
		);
	}
}
