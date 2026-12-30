/** Owner rail projection cache, optimistic write replay queue, and dirty-sequence tracking. */
import type { OwnerRailProjection, WireOwnerRailItem } from "../../core/protocol/types.ts";
import { createListeners } from "../../core/state/utils.ts";

export type RailPatch = (current: OwnerRailProjection) => OwnerRailProjection;
type RailWrite = { apply: RailPatch; pending: boolean; issueId?: string };

export class OwnerRailState {
	readonly #onPublish: () => void;
	readonly #dirtyBus = createListeners();
	#cached: OwnerRailProjection | null = null;
	#byId = new Map<string, WireOwnerRailItem>();
	#writes: RailWrite[] = [];
	#base: OwnerRailProjection | null = null;
	#dirtySeq = 0;
	#syncedSeq = 0;
	#mutationGen = 0;
	#optimistic = false;

	constructor(onPublish: () => void) {
		this.#onPublish = onPublish;
	}

	get projection(): OwnerRailProjection | null {
		return this.#cached;
	}
	getItemById(id: string | undefined): WireOwnerRailItem | undefined {
		return id ? this.#byId.get(id) : undefined;
	}
	hasItem(id: string): boolean {
		return this.#byId.has(id);
	}
	get dirtySeq(): number {
		return this.#dirtySeq;
	}
	get syncedSeq(): number {
		return this.#syncedSeq;
	}
	get mutationGen(): number {
		return this.#mutationGen;
	}
	get optimistic(): boolean {
		return this.#optimistic;
	}
	isStale(): boolean {
		return this.#cached === null || this.#optimistic || this.#dirtySeq > this.#syncedSeq;
	}

	subscribeDirty = this.#dirtyBus.subscribe;

	#rebuildIndex(): void {
		this.#byId.clear();
		if (this.#cached) {
			for (const group of [this.#cached.pending, this.#cached.recent]) {
				for (const it of group) this.#byId.set(it.id, it);
			}
		}
	}

	#publish(projection: OwnerRailProjection | null): void {
		if (this.#cached === projection) return;
		this.#cached = projection;
		this.#rebuildIndex();
		this.#onPublish();
	}

	#receive(projection: OwnerRailProjection | null): OwnerRailProjection | null {
		// A slow write must not keep replaying settled edits to unrelated issues.
		if (this.#writes.length) {
			const pending = new Set<string>();
			this.#writes = this.#writes.filter((write) => {
				if (write.issueId === undefined) return false;
				if (write.pending) pending.add(write.issueId);
				return pending.has(write.issueId);
			});
		}
		this.#optimistic = this.#writes.length > 0;
		this.#base = this.#optimistic ? projection : null;
		return this.#optimistic ? this.#replayWrites() : projection;
	}

	#replayWrites(): OwnerRailProjection | null {
		return this.#base && this.#writes.reduce((rail, write) => write.apply(rail), this.#base);
	}

	set(projection: OwnerRailProjection | null, syncedDirtySeq?: number): void {
		this.#mutationGen += 1;
		if (projection !== null) {
			this.#syncedSeq = Math.max(this.#syncedSeq, syncedDirtySeq ?? this.#dirtySeq);
		}
		this.#publish(this.#receive(projection));
	}

	markSynced(syncedDirtySeq: number, confirmedByServer = false): void {
		if (confirmedByServer && !this.#writes.length) this.#optimistic = false;
		if (syncedDirtySeq > this.#syncedSeq) this.#syncedSeq = syncedDirtySeq;
	}

	// A GET can start after the optimistic patch but before the server commits.
	// Replay overlapping edits in input order, dropping only the failed write.
	patchOptimistic(apply: RailPatch, pendingIssueId?: string) {
		const pending = pendingIssueId !== undefined;
		const write: RailWrite = { apply, pending, issueId: pendingIssueId };
		if (pending && !this.#writes.length) this.#base = this.#cached;
		if (pending || this.#writes.length) this.#writes.push(write);
		this.#mutationGen += 1;
		const next = this.#cached && apply(this.#cached);
		if (pending || next !== this.#cached) this.#optimistic = true;
		this.#publish(next);
		const settle = (failed: boolean) => {
			const index = this.#writes.indexOf(write);
			if (!write.pending || index < 0) return;
			write.pending = false;
			// Fence any GET still in flight, including on successful writes.
			this.#mutationGen += 1;
			if (failed) this.#writes.splice(index, 1);
			const reverted = failed ? this.#replayWrites() : this.#cached;
			if (!this.#writes.some((w) => w.pending)) {
				this.#writes = [];
				this.#base = null;
			}
			this.#publish(reverted);
		};
		return { commit: () => settle(false), rollback: () => settle(true) };
	}

	invalidate(): void {
		this.#dirtySeq += 1;
		this.#dirtyBus.emit();
	}

	hydrate(ownerRail: OwnerRailProjection | null | undefined, sameEpoch: boolean): void {
		this.#mutationGen += 1;
		if (!sameEpoch) {
			this.#writes = [];
			this.#base = null;
		}
		if (ownerRail !== undefined) {
			this.#cached = this.#receive(ownerRail);
			this.#rebuildIndex();
			if (ownerRail !== null) this.#syncedSeq = this.#dirtySeq;
		} else if (!sameEpoch) {
			this.#optimistic = false;
			this.#cached = null;
			this.#byId = new Map();
		}
	}

	reset(): void {
		this.#writes = [];
		this.#base = null;
		this.#mutationGen += 1;
		this.#optimistic = false;
		this.#cached = null;
		this.#byId = new Map();
		this.#dirtySeq = 0;
		this.#syncedSeq = 0;
	}
}
