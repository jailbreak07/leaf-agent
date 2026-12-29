import { useEffect, useMemo } from "react";
import type { WireIssueSummary, WireOwnerRailItem } from "@/core/protocol/types.ts";
import { hasIssueRedDot, isClosedIssue, isClosedIssueState, resolveInboxMessageSeq } from "@/core/state/issue-classify.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { markIssueRead } from "@/data/issue-approval.ts";
import { mergeIssueMessages, useIssueReplies } from "@/data/issue-replies.ts";
import { useThreadMessages, type SyncStore } from "@/data/sync-store.ts";
import { useLatest } from "@/ui/use-latest.ts";
import { isDocumentVisible, subscribeVisibility } from "@/ui/view-memory.ts";

const CLOSED_DETAIL_READ_SETTLE_MS = 250;

export interface ClosedDetailAutoReadTracker {
	epoch: number;
	inFlightKey: string | null;
	attemptedKeys: Set<string>;
}

export function createClosedDetailAutoReadTracker(): ClosedDetailAutoReadTracker {
	return { epoch: 0, inFlightKey: null, attemptedKeys: new Set() };
}

export function shouldAutoReadClosedDetail(
	enabled: boolean,
	issueId: string | null,
	issue: WireIssueSummary | undefined,
	railItem: WireOwnerRailItem | null | undefined,
): boolean {
	if (!enabled || !issueId || railItem?.attentionKind === "needs_reply") return false;
	const isClosed = isClosedIssue(issue) || Boolean(railItem && isClosedIssueState(railItem.status));
	const isUnread = Boolean(railItem ? railItem.isUnread : hasIssueRedDot(issue));
	const isManualUnread = Boolean(railItem ? railItem.manualUnread : issue?.manualUnread === true);
	return isClosed && isUnread && !isManualUnread;
}

/**
 * Isolated leaf observer (zero DOM, zero WorkbenchShell store subscriptions) that performs
 * bounded auto-read while a closed issue detail remains visible.
 *
 * Dedupe state (`tracker`) is hoisted into WorkbenchShell above conditional unmount so
 * optimistic unread->read unmount followed by a POST /read 500 rollback or identical SSE rail
 * replay NEVER re-fires `/read` in a loop.
 */
export function ClosedDetailAutoReadObserver({
	issueId,
	issue,
	railItem,
	store,
	selectionEpoch,
	tracker,
}: {
	issueId: string;
	issue: WireIssueSummary | undefined;
	railItem: WireOwnerRailItem | null | undefined;
	store: SyncStore;
	selectionEpoch: number;
	tracker: ClosedDetailAutoReadTracker;
}): null {
	const issueHistory = useIssueReplies(issueId, {
		enabled: true,
		store,
		cache: coldCache,
	});
	const storeMessages = useThreadMessages(`issue:${issueId}`, store);

	const bounds = useMemo(() => {
		const merged = mergeIssueMessages(issueHistory.replies, storeMessages);
		let maxSeq = Math.max(railItem?.lastReadSeq ?? 0, issue?.lastReadSeq ?? 0);
		let maxAt = Math.max(
			issueHistory.issueUpdatedAt,
			issueHistory.maxArtifactUpdatedAt,
			issue?.updatedAt ?? 0,
		);
		for (const tab of issue?.artifactTabs ?? []) {
			if (typeof tab.updatedAt === "number" && Number.isFinite(tab.updatedAt) && tab.updatedAt > maxAt) {
				maxAt = tab.updatedAt;
			}
		}
		for (const m of merged) {
			if (m.pending || String(m.id ?? "").startsWith("opt:")) continue;
			const seq = resolveInboxMessageSeq(m);
			if (seq > maxSeq) maxSeq = seq;
			const hasServerSeq = seq > 0 || (typeof m.seq === "number" && Number.isFinite(m.seq) && m.seq > 0);
			if (hasServerSeq && typeof m.createdAt === "number" && Number.isFinite(m.createdAt) && m.createdAt > maxAt) {
				maxAt = m.createdAt;
			}
		}
		if (maxAt === 0 && issueHistory.loadedOk && railItem?.lastActivityAt) {
			maxAt = railItem.lastActivityAt;
		}
		return { maxSeq, maxAt };
	}, [
		issueHistory.replies,
		issueHistory.loadedOk,
		issueHistory.issueUpdatedAt,
		issueHistory.maxArtifactUpdatedAt,
		storeMessages,
		railItem?.lastReadSeq,
		railItem?.lastActivityAt,
		issue?.lastReadSeq,
		issue?.updatedAt,
		issue?.artifactTabs,
	]);

	const latestRef = useLatest({ issueId, bounds, store, selectionEpoch, tracker });
	const attemptKey =
		issueHistory.loadedOk && !issueHistory.loading && !issueHistory.error
			? `${selectionEpoch}:${issueId}:${bounds.maxSeq}:${bounds.maxAt}`
			: null;

	useEffect(() => {
		if (!attemptKey) return;
		if (tracker.epoch !== selectionEpoch) {
			tracker.epoch = selectionEpoch;
			tracker.attemptedKeys.clear();
		}
		if (tracker.inFlightKey === attemptKey || tracker.attemptedKeys.has(attemptKey)) return;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const arm = () => {
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			const curTracker = latestRef.current.tracker;
			if (
				!isDocumentVisible() ||
				curTracker.inFlightKey === attemptKey ||
				curTracker.attemptedKeys.has(attemptKey)
			) {
				return;
			}
			timer = setTimeout(() => {
				timer = null;
				const { issueId: id, bounds: b, store: s, selectionEpoch: ep, tracker: tr } = latestRef.current;
				if (tr.epoch !== ep) {
					tr.epoch = ep;
					tr.attemptedKeys.clear();
				}
				if (
					!isDocumentVisible() ||
					tr.inFlightKey === attemptKey ||
					tr.attemptedKeys.has(attemptKey)
				) {
					return;
				}
				// ChatPane can acknowledge the same closed issue during this dwell. Read
				// the live rail state before posting so the detail observer does not issue
				// a second request after that optimistic acknowledgement.
				const liveRail = s.getOwnerRailItemById(id);
				const liveIssue = s.getIssueById(id);
				if (liveRail || liveIssue) {
					const liveClosed = isClosedIssue(liveIssue) || Boolean(liveRail && isClosedIssueState(liveRail.status));
					const liveManualUnread = Boolean(liveRail ? liveRail.manualUnread : liveIssue?.manualUnread === true);
					const liveUnread = Boolean(liveRail ? liveRail.isUnread : liveIssue && hasIssueRedDot(liveIssue));
					if (!liveClosed || liveManualUnread || !liveUnread) return;
				}
				tr.inFlightKey = attemptKey;
				tr.attemptedKeys.add(attemptKey);
				void markIssueRead(
					id,
					{
						lastReadSeq: b.maxSeq,
						...(b.maxAt > 0 ? { lastReadAt: b.maxAt } : {}),
						clearManualUnread: false,
					},
					{ store: s },
				)
					.catch(() => undefined)
					.finally(() => {
						if (tr.inFlightKey === attemptKey) tr.inFlightKey = null;
					});
			}, CLOSED_DETAIL_READ_SETTLE_MS);
		};
		arm();
		const unbind = subscribeVisibility(() => {
			if (!isDocumentVisible()) {
				if (timer) {
					clearTimeout(timer);
					timer = null;
				}
			} else {
				arm();
			}
		});
		return () => {
			unbind();
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
		};
	}, [attemptKey, selectionEpoch, tracker]);

	return null;
}
