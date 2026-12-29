import type { DraftChoice } from "./drafts.ts";
import { createListeners } from "./utils.ts";

/** 3-second undo pure state machine (UX-07): cancel before `commitAt` restores draft with 0 writes. */
export const UNDO_WINDOW_MS = 3_000;
export interface PendingUndoEntry<TPayload = unknown> {
	id: string; draftKey: string; draftText: string; choices?: DraftChoice[]; label: string; payload: TPayload; createdAt: number; commitAt: number;
}
export const remainingUndoMs = <TPayload,>(entry: PendingUndoEntry<TPayload>, now: number): number => Math.max(0, entry.commitAt - now);

interface UndoCallbacks<T> {
	commit: (entry: PendingUndoEntry<T>, ctx?: { unload?: boolean }) => Promise<void> | void;
	onCancel?: (entry: PendingUndoEntry<T>) => void;
}
interface ScheduledUndoRecord<T = unknown> extends UndoCallbacks<T> { entry: PendingUndoEntry<T>; timer: ReturnType<typeof setTimeout>; }

const UNLOAD_EVENTS = ["beforeunload", "pagehide"] as const;
const canKeepaliveFetch = (): boolean => typeof fetch === "function" && typeof Request === "function" && "keepalive" in Request.prototype;

class UndoScheduler {
	private readonly records = new Map<string, ScheduledUndoRecord>();
	private readonly bus = createListeners();
	private snapshot: readonly PendingUndoEntry[] = [];
	private unloadTarget: Window | null = null;
	private unloading = false;
	get isUnloading(): boolean { return this.unloading; }
	getPending(): readonly PendingUndoEntry[] { return this.snapshot; }
	subscribe = this.bus.subscribe;

	private readonly onUnload = (event: Event): void => {
		if (this.records.size === 0) return;
		// A later beforeunload listener can still cancel navigation.
		if (event.type === "pagehide") void this.flushAll({ unload: true });
		else if (!canKeepaliveFetch()) { event.preventDefault(); try { (event as BeforeUnloadEvent).returnValue = ""; } catch {} }
	};

	private bindUnload(on: boolean): void {
		if (!on) { if (!this.unloadTarget) return; for (const ev of UNLOAD_EVENTS) this.unloadTarget.removeEventListener(ev, this.onUnload); this.unloadTarget = null; return; }
		if (typeof window === "undefined" || this.unloadTarget === window) return;
		if (this.unloadTarget) this.bindUnload(false);
		this.unloadTarget = window;
		for (const ev of UNLOAD_EVENTS) window.addEventListener(ev, this.onUnload);
	}

	enqueue<T>(entry: Omit<PendingUndoEntry<T>, "createdAt" | "commitAt">, opts: UndoCallbacks<T> & { windowMs?: number }): PendingUndoEntry<T> {
		const existing = this.records.get(entry.id);
		if (existing) { clearTimeout(existing.timer); this.records.delete(entry.id); }
		const now = Date.now(), delayMs = Math.max(0, opts.windowMs ?? UNDO_WINDOW_MS);
		const pendingEntry: PendingUndoEntry<T> = { ...entry, createdAt: now, commitAt: now + delayMs };
		const timer = setTimeout(() => { void this.commitById(pendingEntry.id); }, delayMs);
		this.records.set(pendingEntry.id, { entry: pendingEntry, commit: opts.commit, onCancel: opts.onCancel, timer } satisfies ScheduledUndoRecord<T> as ScheduledUndoRecord);
		this.bindUnload(true);
		this.refreshAndNotify();
		return pendingEntry;
	}

	cancel(id: string): PendingUndoEntry | null {
		const rec = this.take(id);
		if (!rec) return null;
		rec.onCancel?.(rec.entry);
		return rec.entry;
	}

	async flushAll(opts?: { unload?: boolean }): Promise<void> {
		const unload = opts?.unload === true, prev = this.unloading;
		if (unload) this.unloading = true;
		let jobs: Promise<void>[];
		try { jobs = [...this.records.keys()].map((id) => this.commitById(id, unload)); } finally { this.unloading = prev; }
		await Promise.all(jobs);
	}

	discardAll(): void {
		if (this.records.size === 0) return;
		for (const rec of this.records.values()) clearTimeout(rec.timer);
		this.records.clear(); this.bindUnload(false); this.refreshAndNotify();
	}

	private take(id: string): ScheduledUndoRecord | null {
		const rec = this.records.get(id);
		if (!rec) return null;
		clearTimeout(rec.timer); this.records.delete(id);
		if (this.records.size === 0) this.bindUnload(false);
		this.refreshAndNotify();
		return rec;
	}

	private async commitById(id: string, unload = false): Promise<void> {
		const rec = this.take(id);
		if (!rec) return;
		try { await (unload ? rec.commit(rec.entry, { unload: true }) : rec.commit(rec.entry)); } catch (err) { if (!unload) throw err; }
	}
	private refreshAndNotify(): void { this.snapshot = [...this.records.values()].map((r) => r.entry); this.bus.emit(); }
}

export const undoScheduler = new UndoScheduler();
