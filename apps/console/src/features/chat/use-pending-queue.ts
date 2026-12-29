import { draftResetEpoch, onWorkspaceDraftsReset } from "@/core/state/draft-attachments.ts";
import { createListeners } from "@/core/state/utils.ts";
import type { SyncStore } from "@/data/sync-store.ts";
import { stopOrInterruptActor, type LiveLaneStore } from "@/data/live-lane.ts";
import { showToast } from "@/ui/feedback/Toast.tsx";
import { useLatest } from "@/ui/use-latest.ts";
import { useCallback, useEffect, useMemo, useSyncExternalStore, type RefObject } from "react";
import type { PendingComposerMessage } from "./ChatComposer.tsx";
import { appendRevision } from "./message-revision.ts";
import { restoreDraftSnapshot, type DraftSendSnapshot } from "./chat-helpers.ts";

interface PendingQueueEntry {
	id: string;
	body: string;
	issueId: string | null;
	threadId: string;
	snapshot: DraftSendSnapshot;
	sentAt: number;
	seenRequestSeqs?: readonly number[];
}

// The main pane and the dock mount separately. Keep their actions available
// across navigation, scoped to the same workspace as the send queue.
const changes = createListeners();
let queues = new WeakMap<SyncStore, PendingQueueEntry[]>();
const empty: PendingQueueEntry[] = [];
const withdrawing = new WeakSet<PendingQueueEntry>();
onWorkspaceDraftsReset(() => { queues = new WeakMap(); changes.emit(); });

interface UsePendingComposerQueueOptions {
	store: SyncStore;
	threadId: string;
	actorId: string;
	liveLane: LiveLaneStore;
	fetchImpl?: typeof fetch;
	textareaRef: RefObject<HTMLTextAreaElement | null>;
	hasReplySince: (lastSentAt: number, id: string) => boolean;
	cancelQueuedSend: (draftKey: string, id: string, deferPump?: boolean) => void;
	onRollbackOptimistic: (id: string) => void;
}

export function usePendingComposerQueue({
	store, threadId,
	actorId,
	liveLane,
	fetchImpl,
	textareaRef,
	hasReplySince,
	cancelQueuedSend,
	onRollbackOptimistic,
}: UsePendingComposerQueueOptions): {
	pendingQueue: readonly PendingComposerMessage[];
	enqueuePending: (entry: Omit<PendingQueueEntry, "sentAt">) => void;
	removePending: (id: string) => void;
	dismissPending: () => void;
	recallPending: (id: string) => Promise<void>;
	jumpPendingWith: (id: string, resend: (item: PendingQueueEntry) => void) => Promise<void>;
} {
	const read = useCallback(() => queues.get(store) ?? empty, [store]);
	const entries = useSyncExternalStore(changes.subscribe, read, read);
	const setEntries = useCallback((update: (items: PendingQueueEntry[]) => PendingQueueEntry[]) => {
		const items = read(), next = update(items);
		if (next === items) return;
		queues.set(store, next);
		changes.emit();
	}, [read, store]);
	const threadEntries = useMemo(() => entries.filter((item) => item.threadId === threadId), [entries, threadId]);

	const activeThread = useLatest(threadId);
	useEffect(() => {
		const settled = new Set(threadEntries.filter(item => hasReplySince(item.sentAt, item.id)).map(item => item.id));
		if (settled.size) setEntries(items => items.filter(item => !settled.has(item.id)));
	}, [hasReplySince, setEntries, threadEntries]);

	const enqueuePending = useCallback((entry: Omit<PendingQueueEntry, "sentAt">) => {
		setEntries(items => [...items.filter(item => item.id !== entry.id), { ...entry, sentAt: Date.now() }]);
	}, [setEntries]);

	const removePending = useCallback((id: string) => {
		setEntries((items) => (items.some((item) => item.id === id) ? items.filter((item) => item.id !== id) : items));
	}, [setEntries]);

	// Only the items present when Stop was clicked are covered by its boundary.
	const dismissPending = useCallback(() => {
		const stopped = new Set(threadEntries);
		if (stopped.size) setEntries(items => items.filter(item => !stopped.has(item)));
	}, [setEntries, threadEntries]);

	const withdraw = useCallback(async (id: string, resend?: (item: PendingQueueEntry) => void) => {
		const item = threadEntries.find(entry => entry.id === id);
		if (!item || withdrawing.has(item)) return;
		withdrawing.add(item);
		const epoch = draftResetEpoch, turnId = liveLane.getOpenTurnId(actorId);
		try {
			// Delivery (including an SSE echo) doesn't mean the actor has read it.
			// Fence only this input first. Stopping an unrelated turn is never
			// proof that the queued copy was cancelled and is safe to resend.
			const result = await stopOrInterruptActor(actorId, {
				mode: "interrupt", issueId: item.issueId, clientMutationIds: [id],
				onlyInflight: true, lane: liveLane, fetchImpl,
			});
			if (epoch !== draftResetEpoch) return;
			if (result === "no_active_turn") {
				// A delivered echo is already safe to settle. Without that echo keep
				// the queued item visible because no cancellation was confirmed.
				showToast({ message: "该消息已开始处理", tone: "warn" });
				if (store.findUserEcho(id) || hasReplySince(item.sentAt, id)) removePending(id);
				return;
			}
			removePending(id);
			cancelQueuedSend(item.snapshot.draftKey, id, Boolean(resend));
			onRollbackOptimistic(id);
			if (resend) {
				// The replacement uses immediate-send semantics. Preserve explicit
				// interruption only for the same turn observed at click time.
				if (turnId && liveLane.getOpenTurnId(actorId) === turnId) {
					await stopOrInterruptActor(actorId, { mode: "interrupt", issueId: item.issueId, lane: liveLane, fetchImpl })
						.catch(() => undefined);
				}
				if (epoch === draftResetEpoch) resend(item);
			} else {
				if (restoreDraftSnapshot(item.snapshot).textMode === "separate") {
					appendRevision(item.snapshot.draftKey, { text: item.body }, item.snapshot);
				}
				if (activeThread.current === item.threadId) textareaRef.current?.focus();
			}
		} catch {
			showToast({ message: resend ? "中断请求失败，请稍后重试" : "撤回失败，请检查网络后重试", tone: "danger" });
		} finally {
			withdrawing.delete(item);
		}
	}, [activeThread, actorId, cancelQueuedSend, fetchImpl, hasReplySince, liveLane, onRollbackOptimistic, removePending, store, textareaRef, threadEntries]);
	const recallPending = useCallback((id: string) => withdraw(id), [withdraw]);
	const jumpPendingWith = useCallback((id: string, resend: (item: PendingQueueEntry) => void) => withdraw(id, resend), [withdraw]);

	return { pendingQueue: threadEntries, enqueuePending, removePending, dismissPending, recallPending, jumpPendingWith };
}
