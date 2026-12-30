/** Durable sync action batch reconciliation for SyncStore. */
import type {
	SyncAction,
	SyncEntityType,
	WireActor,
	WireIssueDep,
	WireIssueSummary,
	WireMessage,
	WireReceipt,
} from "../../core/protocol/types.ts";
import { isRootActor, isRootActorId } from "../../core/state/actor-label.ts";
import type { BoundedMap } from "../../core/state/bounded-map.ts";
import { reconcileMessageDraftEcho } from "../../core/state/draft-attachments.ts";
import { isClosedIssue, normalizeInboxSeq, resolveInboxMessageSeq } from "../../core/state/issue-classify.ts";
import { pickString } from "../../core/state/utils.ts";
import {
	isTurnSettlementAlert,
	mergeActorUpsert,
	mergeIssueUpsert,
	normalizeIncomingMessage,
} from "../sync-store-normalizers.ts";
import type { MessageTable, PendingMutation } from "./message-table.ts";

export interface BatchReconcileContext {
	readonly issues: Map<string, WireIssueSummary>;
	readonly issueDeps: Map<string, WireIssueDep>;
	readonly actors: Map<string, WireActor>;
	readonly messages: MessageTable;
	readonly tables: Record<SyncEntityType, Map<string, unknown>>;
	readonly pendingMutations: Map<string, PendingMutation>;
	readonly cancelledMutations: BoundedMap<string, true>;
	readonly messageEchoes: Map<string, () => void>;
	readonly getDeletedMessages: () => ReadonlySet<string>;
	readonly getAppliedSeq: () => number;
	readonly setAppliedSeq: (seq: number) => void;
	readonly getUnreadCutoverAt: () => number;
	readonly getMaxLiveInboxSeq: () => number;
	readonly recordLiveWatermark: (m: WireMessage) => void;
	readonly recordArrival: (m: WireMessage) => void;
	readonly markDeletedId: (id: string) => void;
	readonly bumpIssueWriteGen: (id: string) => number;
	readonly hasOwnerRailItem: (id: string) => boolean;
	readonly cancelTransientSettle: (actorId: string) => void;
	readonly deferTransientSettle: (prev: WireActor | undefined, next: WireActor, now?: number) => void;
}

export function applySyncBatch(ctx: BatchReconcileContext, actions: readonly SyncAction[]) {
	const settledReceipts = new Set<string>();
	const dirty = new Set<SyncEntityType>();
	const touched = new Set<string>();
	if (actions.length === 0) {
		return { applied: 0, dirty, touched, settledReceipts, ownerRailDirty: false };
	}

	const ordered =
		actions.length > 1 && actions.some((a, i) => i > 0 && a.seq < actions[i - 1]!.seq)
			? [...actions].sort((a, b) => a.seq - b.seq)
			: actions;
	const touch = (type: SyncEntityType, id: string) => {
		dirty.add(type);
		touched.add(`${type}:${id}`);
	};
	const updateLatestReceipt = (issueId: WireMessage["issueId"], receipt: WireReceipt) => {
		const issue = issueId ? ctx.issues.get(issueId) : undefined;
		if (issueId && issue?.latestReceipt && issue.latestReceipt.replyId === receipt.replyId) {
			ctx.issues.set(issueId, { ...issue, latestReceipt: receipt });
			touch("issue", issueId);
		}
	};
	const syncDep = (blockedId: string, blockerId: string, add: boolean): boolean => {
		const cur =
			blockedId && blockerId
				? (ctx.issues.get(blockedId) as (WireIssueSummary & { blockedBy?: unknown }) | undefined)
				: undefined;
		const list = cur?.blockedBy;
		if (!cur || !Array.isArray(list)) return false;
		const has = (arr: unknown) => Array.isArray(arr) && arr.some((v) => typeof v === "string" && v.trim() === blockerId);
		if (add ? has(list) : has(cur.meta?.blockedBy)) return false;
		if (!add) {
			for (const d of ctx.issueDeps.values()) {
				if (d.kind !== "parent" && d.blockedId === blockedId && d.blockerId.trim() === blockerId) return false;
			}
		}
		const blockedBy = add ? [...list, blockerId] : list.filter((v) => typeof v !== "string" || v.trim() !== blockerId);
		if (blockedBy.length === list.length) return false;
		ctx.issues.set(blockedId, { ...cur, blockedBy } as WireIssueSummary);
		touch("issue", blockedId);
		return true;
	};
	const isRootId = (id: string | null | undefined) =>
		Boolean(id && (isRootActorId(id) || isRootActor(ctx.actors.get(id))));

	const batchFloorSeq = ctx.getMaxLiveInboxSeq();
	let applied = 0;
	let ownerRailDirty = false;
	let actorBatchTime: number | undefined;

	for (const action of ordered) {
		if (action.seq <= ctx.getAppliedSeq()) continue;
		ctx.setAppliedSeq(action.seq);
		applied++;
		const message = action.entityType === "message" && action.op === "upsert" ? action.payload : undefined;
		const cmid = action.clientMutationId ?? message?.clientMutationId;
		if (cmid) {
			const pending = ctx.pendingMutations.get(cmid);
			if (pending) {
				ctx.pendingMutations.delete(cmid);
				for (const other of ctx.pendingMutations.values()) other.excludedFallbackIds.add(action.entityId);
				if (pending.tempId !== action.entityId && ctx.messages.delete(pending.tempId)) {
					touch("message", pending.tempId);
				}
			}
			if (message?.role === "user" && !message.pending) {
				if (ctx.cancelledMutations.has(cmid)) {
					ctx.markDeletedId(action.entityId);
					dirty.add("message");
					continue;
				}
				ctx.messageEchoes.get(cmid)?.();
				if (!pending?.sourceTab) {
					reconcileMessageDraftEcho(message.clientMutationId ? message : { ...message, clientMutationId: cmid });
				}
			}
		}

		const table = ctx.tables[action.entityType];
		if (!table || (action.entityType === "message" && action.op === "upsert" && ctx.getDeletedMessages().has(action.entityId))) {
			continue;
		}
		if (!action.entityId.startsWith("internal:")) {
			const railIssue =
				action.entityType === "issue" &&
				(action.op === "delete"
					? ctx.issues.get(action.entityId)?.ownerExposedAt !== null || ctx.hasOwnerRailItem(action.entityId)
					: action.payload.ownerExposedAt !== null || ctx.hasOwnerRailItem(action.entityId));
			const railMessage =
				action.entityType === "message" &&
				(action.op === "delete"
					? !ctx.messages.has(action.entityId) || Boolean(ctx.messages.get(action.entityId)?.issueId)
					: Boolean(message?.issueId && (message.signal !== "quiet" || message.role === "user" || message.kind === "issue.closed")));
			if (railIssue || railMessage) ownerRailDirty = true;
		}

		if (action.op === "delete") {
			const prevDep = action.entityType === "issueDep" ? ctx.issueDeps.get(action.entityId) : undefined;
			if (action.entityType === "actor") ctx.cancelTransientSettle(action.entityId);
			let deleted = table.delete(action.entityId);
			if (action.entityType === "issueDep") {
				const [rawBlocker = "", rawBlocked = ""] = prevDep
					? prevDep.kind === "parent"
						? []
						: [prevDep.blockerId, prevDep.blockedId]
					: action.entityId.split("->");
				const blockerId = rawBlocker.trim();
				const blockedId = rawBlocked.trim();
				if (!deleted && blockerId && blockedId) {
					for (const [k, d] of ctx.issueDeps) {
						if (d.kind !== "parent" && d.blockedId === blockedId && d.blockerId.trim() === blockerId) {
							ctx.issueDeps.delete(k);
							deleted = true;
						}
					}
				}
				if (syncDep(blockedId, blockerId, false)) deleted = true;
			}
			if (!deleted) continue;
			if (action.entityType === "issue") ctx.bumpIssueWriteGen(action.entityId);
		} else if (action.entityType === "message") {
			const prev = ctx.messages.get(action.entityId);
			let nextMsg = normalizeIncomingMessage(action.payload);
			// A late, slim upsert may omit the turn key or send an empty
			// trace. Never let it erase a hydrated report from the same turn.
			if (
				Array.isArray(prev?.meta?.steps) &&
				prev.meta.steps.length &&
				prev.senderId === nextMsg.senderId &&
				prev.threadId === nextMsg.threadId &&
				(prev.issueId ?? null) === (nextMsg.issueId ?? null)
			) {
				const meta = nextMsg.meta;
				const turnId = pickString(meta?.turnId, meta?.turn_id);
				const oldId = pickString(prev.meta.turnId, prev.meta.turn_id);
				if (!turnId || turnId === oldId) {
					nextMsg = {
						...nextMsg,
						meta: {
							...meta,
							turnId: turnId ?? oldId,
							durationMs: meta?.durationMs ?? prev.meta.durationMs,
							steps: Array.isArray(meta?.steps) && meta.steps.length ? meta.steps : prev.meta.steps,
						},
					};
				}
			}
			if (ctx.messages.unresolved.has(action.entityId)) settledReceipts.add(action.entityId);
			table.set(action.entityId, nextMsg);
			ctx.recordLiveWatermark(nextMsg);
			if (!prev && !nextMsg.pending) {
				const mSeq = resolveInboxMessageSeq(nextMsg);
				if (!(nextMsg.seenAt && mSeq > 0 && mSeq < batchFloorSeq)) ctx.recordArrival(nextMsg);
			}
			if (nextMsg.role === "user" && nextMsg.issueId && nextMsg.receipt) {
				const curIssue = ctx.issues.get(nextMsg.issueId);
				if (curIssue && !isClosedIssue(curIssue)) {
					ctx.issues.set(nextMsg.issueId, { ...curIssue, latestReceipt: nextMsg.receipt });
					touch("issue", nextMsg.issueId);
				}
			} else {
				const reply = nextMsg.role !== "user" && nextMsg.role !== "system";
				if (reply || isTurnSettlementAlert(nextMsg)) {
					const senderIsRoot = reply && isRootId(nextMsg.senderId);
					for (const [mid, m] of ctx.messages.unresolved) {
						// Inbox receipts advance only on a matching claim or drain.
						if (!m.receipt || m.receipt.replyId?.startsWith("inbox:") || m.threadId !== nextMsg.threadId || m.createdAt > nextMsg.createdAt) {
							continue;
						}
						const rid = m.receipt.readerId;
						if (reply && rid && rid !== nextMsg.senderId && !(senderIsRoot && isRootId(rid))) continue;
						const receipt = {
							...m.receipt,
							wokenAt: m.receipt.wokenAt ?? Math.min(m.receipt.deliveredAt ?? m.createdAt, nextMsg.createdAt),
							readAt: nextMsg.createdAt,
						};
						settledReceipts.add(mid);
						ctx.messages.set(mid, { ...m, receipt });
						touch("message", mid);
						if (!reply) updateLatestReceipt(m.issueId, receipt);
					}
				}
				const curIssue = reply && nextMsg.issueId ? ctx.issues.get(nextMsg.issueId) : undefined;
				if (curIssue && nextMsg.issueId) {
					const msgSeq = resolveInboxMessageSeq(nextMsg);
					const isPostCutoverUnread =
						!isClosedIssue(curIssue) &&
						msgSeq > 0 &&
						!nextMsg.seenAt &&
						nextMsg.signal !== "quiet" &&
						(ctx.getUnreadCutoverAt() === 0 || nextMsg.createdAt >= ctx.getUnreadCutoverAt());
					const nextUnreadSeq = isPostCutoverUnread ? Math.max(curIssue.latestUnreadSeq ?? 0, msgSeq) : curIssue.latestUnreadSeq;
					const nextHasUnseenDelayed =
						isPostCutoverUnread && msgSeq <= normalizeInboxSeq(curIssue.lastReadSeq ?? 0) ? true : curIssue.hasUnseenDelayed;
					if (
						curIssue.latestReceipt ||
						nextUnreadSeq !== curIssue.latestUnreadSeq ||
						nextHasUnseenDelayed !== curIssue.hasUnseenDelayed
					) {
						ctx.issues.set(nextMsg.issueId, {
							...curIssue,
							latestReceipt: null,
							...(nextUnreadSeq !== undefined ? { latestUnreadSeq: nextUnreadSeq } : {}),
							...(nextHasUnseenDelayed === true ? { hasUnseenDelayed: true } : {}),
						});
						touch("issue", nextMsg.issueId);
					}
				}
			}
		} else if (action.entityType === "issue") {
			ctx.bumpIssueWriteGen(action.entityId);
			ctx.issues.set(action.entityId, mergeIssueUpsert(ctx.issues.get(action.entityId), action.payload));
		} else if (action.entityType === "actor") {
			const prev = ctx.actors.get(action.entityId);
			const actor = mergeActorUpsert(prev, action.payload);
			ctx.deferTransientSettle(prev, actor, (actorBatchTime ??= Date.now()));
			ctx.actors.set(action.entityId, actor);
			const running = actor.status === "running";
			const settled =
				prev?.status === "running" &&
				(actor.status === "idle" || actor.status === "waiting") &&
				(!actor.runtimeState || (actor.runtimeState.kind === "waiting" && (actor.runtimeState.pendingInboxCount ?? 0) === 0));
			if (running || settled) {
				const root = isRootActor(actor);
				const at = actor.updatedAt || action.ts || Date.now();
				for (const [mid, m] of ctx.messages.unresolved) {
					if (
						!m.receipt ||
						m.receipt.replyId?.startsWith("inbox:") ||
						at < (m.receipt.deliveredAt ?? m.createdAt) ||
						(running ? m.receipt.wokenAt : !m.receipt.wokenAt)
					) {
						continue;
					}
					const rid = m.receipt.readerId;
					if (!(rid ? rid === actor.id || (root && isRootActorId(rid)) : root && (!m.issueId || m.threadId === "main"))) {
						continue;
					}
					const receipt = running ? { ...m.receipt, wokenAt: at } : { ...m.receipt, readAt: Math.max(m.receipt.wokenAt!, at) };
					settledReceipts.add(mid);
					ctx.messages.set(mid, { ...m, receipt });
					touch("message", mid);
					updateLatestReceipt(m.issueId, receipt);
				}
			}
		} else {
			const dep = action.payload;
			ctx.issueDeps.set(action.entityId, dep);
			if (dep.kind !== "parent") syncDep(dep.blockedId.trim(), dep.blockerId.trim(), true);
		}
		touch(action.entityType, action.entityId);
	}

	return { applied, dirty, touched, settledReceipts, ownerRailDirty };
}
