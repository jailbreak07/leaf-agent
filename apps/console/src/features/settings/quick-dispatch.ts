import { detectAccidentalSecret } from "@/core/security/secret-detect.ts";
import { positiveInt, raceWithAbort } from "@/core/state/utils.ts";
import { isClosedIssue } from "@/core/state/issue-classify.ts";
import { apiFetch, composerRequestError } from "@/data/api.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { applyOwnerRailFields, reconcileOwnerRailAfterReply, snapshotRequestSeqs } from "@/data/owner-rail.ts";
import type { SyncStore } from "@/data/sync-store.ts";
import { showToast } from "@/ui/feedback/Toast.tsx";
import { isTerminalWorkerActor } from "./quick-dispatch-listener.ts";
import { buildSayBody } from "@/data/upload-attachment.ts";

export interface QuickDispatchTarget { id: string; kind: "main" | "actor" | "issue"; label: string; actorId?: string; issueId?: string; }
export interface QuickDispatchRetry { cmid: string; targetId: string; text: string; seenRequestSeqs?: number[]; dbEpoch?: string; }
const pendingRetries = new WeakMap<SyncStore, QuickDispatchRetry>();
export function clearQuickDispatchRetry(store: SyncStore) { pendingRetries.delete(store); }
let quickMutationSeq = 0;
export async function dispatchQuickMessage(opts: {
	target: QuickDispatchTarget; text: string; rawSecretText?: string; attachments?: readonly { kind: "image" | "file"; url: string }[];
	reused?: QuickDispatchRetry | null; store: SyncStore; fetchImpl?: typeof fetch; onController?: (ctrl: AbortController | null) => void;
}): Promise<{ ok: true } | { ok: false; message: string; retry?: QuickDispatchRetry }> {
	const check = opts.rawSecretText ?? opts.text, secretHit = check.length >= 12 ? detectAccidentalSecret(check) : null;
	if (secretHit) return { ok: false, message: `检测到疑似明文密钥（${secretHit}）：已拦截明文派发，API 密钥与渠道凭证请前往「设置」安全配置。` };
	const { target, text, store, fetchImpl, attachments = [] } = opts;
	if (target.kind === "actor" && target.actorId && isTerminalWorkerActor(store.actors.get(target.actorId))) return { ok: false, message: "该后台任务已结束，请改投关联工单或主对话。" };
	const dbEpoch = store.dbEpoch, cand = opts.reused ?? pendingRetries.get(store) ?? null;
	const reused = cand && cand.targetId === target.id && cand.text === text && (cand.dbEpoch ?? store.dbEpoch) === store.dbEpoch ? cand : null;
	if (cand && !reused) clearQuickDispatchRetry(store);
	const cmid = reused?.cmid ?? `quick-${Date.now()}-${++quickMutationSeq}`, issueId = target.kind === "issue" ? (target.issueId ?? null) : null, optimistic = target.kind !== "actor";
	const seenRequestSeqs = issueId ? reused?.seenRequestSeqs ?? snapshotRequestSeqs(store.getOwnerRailItemById(issueId)) : undefined;
	let reopenRollback: (() => void) | null | undefined, reopenRail: ReturnType<SyncStore["patchOwnerRailOptimistic"]> | undefined;
	const finishOk = (): { ok: true } => {
		reopenRail?.commit();
		clearQuickDispatchRetry(store);
		if (issueId && seenRequestSeqs) reconcileOwnerRailAfterReply(store, issueId, { fetchImpl, seenRequestSeqs });
		showToast({ message: `已派发给 ${target.label}`, tone: "ok" }); return { ok: true };
	};
	if (reused && optimistic && store.getThreadMessages(issueId ? `issue:${issueId}` : "main").some((m) => m.role === "user" && !m.pending && m.clientMutationId === cmid)) return finishOk();
	if (issueId) {
		const issue = store.getIssueById(issueId);
		if (issue && isClosedIssue(issue)) {
			const reopenFields = { status: "doing" as const, state: "doing" as const, column: "doing" as const, deferUntil: null, defer_until: null };
			reopenRollback = store.patchIssueOptimistic(issueId, reopenFields, issue);
			reopenRail = store.patchOwnerRailOptimistic((rail) => applyOwnerRailFields(rail, issueId, reopenFields, Date.now()), issueId);
		}
	}
	if (optimistic) store.addOptimisticMessage(cmid, { id: `opt:${cmid}`, threadId: issueId ? `issue:${issueId}` : "main", issueId, role: "user", senderName: "你", text, createdAt: Date.now(), clientMutationId: cmid, pending: true });
	type DispatchRes = { seq?: unknown; inboxSeq?: unknown; input?: unknown } | null | undefined;
	type DispatchOutcome = { via: "echo" } | { via: "post"; res: DispatchRes };
	const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 30_000);
	opts.onController?.(controller);
	let unsubscribe = () => {};
	const echo = optimistic ? new Promise<DispatchOutcome>((resolve) => { unsubscribe = store.subscribeMessageEcho(cmid, () => resolve({ via: "echo" })); }) : null;
	try {
		const path = target.kind === "issue" && target.issueId ? `/api/issues/${encodeURIComponent(target.issueId)}/say` : "/api/say";
		const base = buildSayBody(text, cmid, attachments), body = target.kind === "actor" && target.actorId ? { ...base, to: target.actorId } : { ...base, seenRequestSeqs };
		const post: Promise<DispatchOutcome> = apiFetch<DispatchRes>(path, { method: "POST", dbEpoch, body, fetchImpl, signal: controller.signal }).then((res) => ({ via: "post", res }));
		const outcome = await raceWithAbort(echo ? Promise.race([echo, post]) : post, controller.signal);
		if (outcome.via === "post" && optimistic) {
			const res = outcome.res, rawInbox = positiveInt(res?.inboxSeq) ?? (typeof res?.input === "string" && res.input.startsWith("inbox:") ? positiveInt(Number.parseInt(res.input.slice(6), 10)) : undefined);
			store.confirmOptimistic(cmid, positiveInt(res?.seq), rawInbox);
		} else if (outcome.via === "post" && target.actorId) {
			const { emitBranchDispatch } = await import("@/data/branch-stream.ts"); emitBranchDispatch({ id: cmid, actorId: target.actorId, at: Date.now(), text }); coldCache.invalidate(`rounds:${target.actorId}`);
		}
		return finishOk();
	} catch (err) {
		reopenRail?.rollback(); reopenRollback?.();
		if (optimistic) store.rollbackOptimistic(cmid);
		const retry: QuickDispatchRetry = { cmid, targetId: target.id, text, seenRequestSeqs, dbEpoch };
		pendingRetries.set(store, retry);
		return { ok: false, message: controller.signal.aborted ? "派发超时，未确认送达。可直接重试，原文和目标已保留。" : composerRequestError(err, "派发失败，请稍后重试"), retry };
	} finally { clearTimeout(timer); controller.abort(); opts.onController?.(null); unsubscribe(); }
}
