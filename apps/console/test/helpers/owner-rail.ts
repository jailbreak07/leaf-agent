import type { OwnerRailProjection, WireIssueSummary, WireOwnerRailItem } from "@/core/protocol/types.ts";
import { hasIssueRedDot, isClosedIssue, normalizeInboxSeq } from "@/core/state/issue-classify.ts";
import type { SyncStore } from "@/data/sync-store.ts";

export function makeOwnerRailItem(overrides: Partial<WireOwnerRailItem> & { id: string }): WireOwnerRailItem {
	const numMatch = /^I(\d+)$/i.exec(overrides.id);
	const num = overrides.num ?? (numMatch ? Number.parseInt(numMatch[1]!, 10) : 0);
	const status = overrides.status ?? "todo";
	const closed = status === "done" || status === "cancelled" || status === "closed";
	const openRequestCount = overrides.openRequestCount ?? (overrides.attentionKind === "needs_reply" ? 1 : 0);
	const isUnread = overrides.isUnread ?? (!closed && (overrides.manualUnread === true || (overrides.latestVisibleSeq ?? 0) > (overrides.lastReadSeq ?? 0)));
	const attentionKind =
		overrides.attentionKind !== undefined
			? overrides.attentionKind
			: !closed && openRequestCount > 0
				? "needs_reply"
				: isUnread
					? "unread"
					: null;
	const section = overrides.section ?? (attentionKind ? "pending" : "recent");
	const updatedAt = overrides.updatedAt ?? Date.now();
	return {
		id: overrides.id,
		num,
		title: overrides.title ?? overrides.id,
		status,
		priority: overrides.priority ?? 2,
		projectId: overrides.projectId ?? null,
		assigneeId: overrides.assigneeId ?? null,
		deferUntil: overrides.deferUntil ?? null,
		createdBy: overrides.createdBy ?? null,
		createdAt: overrides.createdAt ?? updatedAt,
		updatedAt,
		ownerExposedAt: overrides.ownerExposedAt ?? updatedAt,
		section,
		attentionKind,
		openRequestCount,
		openRequests: overrides.openRequests ?? [],
		latestOpenRequestAt: overrides.latestOpenRequestAt ?? (openRequestCount > 0 ? updatedAt : 0),
		latestVisibleSeq: normalizeInboxSeq(overrides.latestVisibleSeq ?? 0),
		lastReadSeq: normalizeInboxSeq(overrides.lastReadSeq ?? 0),
		lastReadAt: overrides.lastReadAt ?? 0,
		manualUnread: overrides.manualUnread ?? false,
		starred: overrides.starred ?? false,
		isUnread,
		hasUnreadDeliverable: overrides.hasUnreadDeliverable,
		lastActivityAt: overrides.lastActivityAt ?? updatedAt,
		latestClose: overrides.latestClose ?? null,
		result: overrides.result ?? null,
	};
}

export function makeOwnerRail(input: { pending?: readonly WireOwnerRailItem[]; recent?: readonly WireOwnerRailItem[] } = {}): OwnerRailProjection {
	const pending = (input.pending ?? []).map((it) => ({ ...it, section: "pending" as const }));
	const recent = (input.recent ?? []).map((it) => ({ ...it, section: "recent" as const }));
	let pendingNeedsReply = 0;
	let pendingUnread = 0;
	let unread = 0;
	for (const it of pending) {
		if (it.attentionKind === "needs_reply") pendingNeedsReply += 1;
		else if (it.attentionKind === "unread") pendingUnread += 1;
		if (it.isUnread) unread += 1;
	}
	for (const it of recent) if (it.isUnread) unread += 1;
	return {
		pending,
		recent,
		counts: {
			pending: pending.length,
			pendingNeedsReply,
			pendingUnread,
			recent: recent.length,
			unread,
			totalExposed: pending.length + recent.length,
		},
	};
}

export function seedOwnerRail(
	store: SyncStore,
	input: { pending?: readonly WireOwnerRailItem[]; recent?: readonly WireOwnerRailItem[] } = {},
): OwnerRailProjection {
	const rail = makeOwnerRail(input);
	store.setOwnerRail(rail);
	return rail;
}

export function railItemFromIssue(issue: WireIssueSummary, overrides: Partial<WireOwnerRailItem> = {}): WireOwnerRailItem {
	const closed = isClosedIssue(issue);
	const openRequestCount = overrides.openRequestCount ?? (!closed ? (issue.openRequestCount ?? 0) : 0);
	const isUnread = overrides.isUnread ?? (!closed && hasIssueRedDot(issue));
	const attentionKind =
		overrides.attentionKind !== undefined
			? overrides.attentionKind
			: !closed && openRequestCount > 0
				? "needs_reply"
				: isUnread
					? "unread"
					: null;
	return makeOwnerRailItem({
		id: issue.id,
		num: issue.num,
		title: issue.title,
		status: issue.status ?? issue.state,
		priority: issue.priority,
		projectId: issue.projectId ?? null,
		assigneeId: issue.assigneeId ?? null,
		deferUntil: issue.deferUntil ?? issue.defer_until ?? null,
		createdBy: issue.createdBy ?? null,
		createdAt: issue.createdAt ?? issue.updatedAt,
		updatedAt: issue.updatedAt,
		ownerExposedAt: issue.ownerExposedAt ?? issue.updatedAt,
		openRequestCount,
		latestVisibleSeq: issue.latestUnreadSeq ?? 0,
		lastReadSeq: issue.lastReadSeq ?? 0,
		lastReadAt: issue.lastReadAt ?? 0,
		manualUnread: issue.manualUnread === true,
		starred: issue.flagged === true || issue.meta?.flagged === true,
		isUnread,
		attentionKind,
		lastActivityAt: issue.notifyAt ?? issue.notify_at ?? issue.updatedAt,
		...overrides,
	});
}
