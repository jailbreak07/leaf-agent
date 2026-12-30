/** Live-frame animation-frame batching, status syncing, snapshot emission, and actor reconciliation. */
import type { LiveEvent } from "../../core/protocol/types.ts";
import type { LiveLaneStore } from "../live-lane.ts";
import type { SyncStore } from "../sync-store.ts";
import { parseActorRuntimeState } from "../sync-store-normalizers.ts";
import type { TabRole } from "./contracts.ts";

export interface LiveLaneBridgeHost {
	readonly store: SyncStore;
	readonly live: LiveLaneStore;
	readonly getRole: () => TabRole;
	readonly emitLiveBatch: (events: LiveEvent[]) => void;
	readonly emitLiveSnapshot: (events: LiveEvent[], to?: string) => void;
	readonly catchUpDelta: () => Promise<unknown>;
}

export class LiveLaneBridge {
	readonly #host: LiveLaneBridgeHost;
	#queuedLive: LiveEvent[] = [];
	#liveFrame: number | null = null;
	#liveTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(host: LiveLaneBridgeHost) {
		this.#host = host;
	}

	// The leader batches sends. Followers batch delivery using their own frame clock.
	queue(event: LiveEvent): void {
		this.#queuedLive.push(event);
		if (this.#liveTimer !== null) return;
		if (typeof requestAnimationFrame !== "function") {
			this.flush();
			return;
		}
		// A background leader may not get another animation frame.
		this.#liveTimer = setTimeout(() => this.flush(), 100);
		this.#liveFrame = requestAnimationFrame(() => this.flush());
	}

	flush(discard = false): void {
		if (!this.#queuedLive.length) return;
		if (this.#liveFrame !== null) cancelAnimationFrame(this.#liveFrame);
		if (this.#liveTimer !== null) clearTimeout(this.#liveTimer);
		this.#liveFrame = this.#liveTimer = null;
		const events = this.#queuedLive;
		this.#queuedLive = [];
		if (discard) return;
		const role = this.#host.getRole();
		if (role === "leader") this.#host.emitLiveBatch(events);
		else if (role === "follower") for (const event of events) this.applyLiveEvent(event);
	}

	applyLiveEvent(liveEvent: LiveEvent): void {
		this.#host.live.push(liveEvent);
		this.syncLiveStatusToStore(liveEvent);
		// A live start can arrive before (or without) its durable actor upsert. Recover from cursor without advancing seq.
		if (
			liveEvent.kind === "status" &&
			liveEvent.text === "running" &&
			this.#host.store.epoch &&
			this.#host.store.appliedSeq > 0 &&
			this.#host.store.actors.get(liveEvent.actorId)?.status !== "running"
		) {
			void this.#host.catchUpDelta();
		}
	}

	syncLiveStatusToStore(liveEvent: LiveEvent): void {
		if (liveEvent.kind !== "status" || !liveEvent.actorId) return;
		const rt = parseActorRuntimeState(liveEvent.meta?.runtimeState, liveEvent.ts);
		if (rt) this.#host.store.patchActorRuntimeState(liveEvent.actorId, rt);
		else if (/^(?:running|idle|completed|done|exited|killed)$/i.test((liveEvent.text ?? "").trim())) {
			this.#host.store.patchActorRuntimeState(liveEvent.actorId, null);
		}
	}

	broadcastLiveSnapshot(to?: string): void {
		this.flush();
		const events = this.#host.live.getActiveTurnEvents((id) => {
			const actor = this.#host.store.actors.get(id);
			return !actor || actor.status === "running";
		});
		if (events.length > 0) this.#host.emitLiveSnapshot(events, to);
	}

	reconcileActorFromStore(actorId: string): void {
		const actor = this.#host.store.actors.get(actorId);
		if (!actor) this.#host.live.clearActor(actorId);
		else if (actor.status !== "running") this.#host.live.settleActor(actorId, actor.status || "idle");
	}

	reconcileLiveLaneWithStore(): void {
		for (const actorId of this.#host.live.getTrackedActors()) this.reconcileActorFromStore(actorId);
	}
}
