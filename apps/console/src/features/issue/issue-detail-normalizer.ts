import type { WireIssueDetail, WireIssueHistoryItem, WireIssueSummary, WireUnsyncedReplyArtifact } from "@/core/protocol/types.ts";
import { normalizeEscapedNewlines } from "@/core/markdown/index.ts";
import { scrubRootName } from "@/core/state/actor-label.ts";
import { resolveFileArtifactKind } from "@/core/state/issue-artifacts.ts";
import { asRecord, definedFields, extractStringList, pickNullableString, pickNumber, pickString, positiveInt } from "@/core/state/utils.ts";
import { normalizeWireIssueSummary } from "@/data/issue-feeds.ts";
import { normalizeIssueReplies } from "@/data/issue-replies.ts";

interface NormalizedIssueProgress { summary: string; by?: string; at?: number; percent?: number; }

interface NormalizedIssueDetail extends WireIssueDetail {
	blockedBy: readonly string[]; blocks: readonly string[]; children: readonly string[];
	progress?: NormalizedIssueProgress | null;
	stage?: string; due?: string | number; reason?: string;
}

const EVENT_LABEL: Readonly<Record<string, string>> = { created: "创建", updated: "更新内容", closed: "已完成", reopened: "重新打开", approved: "已拍板确认", rejected: "退回修改" };
const STAGE_LABEL: Readonly<Record<string, string>> = {
	todo: "待办", open: "待办", doing: "进行中", in_progress: "进行中", implement: "进行中",
	blocked: "等待前置", parked: "已搁置", done: "已完成", completed: "已完成", closed: "已完成", cancelled: "已取消", canceled: "已取消", not_planned: "已取消",
};

function normalizeProgress(raw: unknown): NormalizedIssueProgress | null {
	if (typeof raw === "string") return raw.trim() ? { summary: scrubRootName(raw.trim()) } : null;
	const rec = asRecord(raw);
	if (!rec) return null;
	const rawPct = pickNumber(rec.percent, rec.pct);
	const percent = rawPct !== undefined ? Math.max(0, Math.min(100, Math.round(rawPct))) : undefined;
	const summary = pickString(rec.text, rec.summary, rec.note, rec.message);
	if (!summary && percent === undefined) return null;
	const by = pickString(rec.by, rec.actorId, rec.actor_id), at = pickNumber(rec.at, rec.updatedAt, rec.updated_at);
	return { summary: scrubRootName(summary ?? `${percent}%`), ...definedFields({ by, at, percent }) };
}

function normalizeHistory(raw: unknown): WireIssueHistoryItem[] {
	if (!Array.isArray(raw)) return [];
	const out: WireIssueHistoryItem[] = [];
	for (let i = 0; i < raw.length; i += 1) {
		const rec = asRecord(raw[i]);
		if (!rec) continue;
		const kind = pickString(rec.kind, rec.type) ?? "updated", ts = pickNumber(rec.ts, rec.at) ?? 0;
		const actorId = pickNullableString(rec.actorId, rec.by, rec.actor_id) ?? null;
		let summary = pickString(rec.summary);
		if (!summary) {
			const rawWhy = pickString(rec.why, rec.reason), rawStage = pickString(rec.stage), rawDetail = rawWhy ?? rawStage;
			const detailKey = rawDetail?.trim().toLowerCase() ?? "", mappedDetail = detailKey ? STAGE_LABEL[detailKey] : undefined;
			const stageKey = rawStage?.trim().toLowerCase() ?? "", isCancelledClose = kind === "closed" && (stageKey === "cancelled" || stageKey === "canceled" || detailKey === "not_planned" || detailKey === "cancelled" || detailKey === "canceled");
			if (kind === "created") summary = mappedDetail === "进行中" ? "创建并开始处理" : "创建";
			else if (kind === "closed") { const baseClose = isCancelledClose ? "已取消" : "已完成"; const extraReason = rawWhy && mappedDetail !== "已完成" && mappedDetail !== "已取消" ? (mappedDetail ?? rawWhy) : undefined; summary = extraReason ? `${baseClose} · ${extraReason}` : baseClose; }
			else if (kind === "updated") summary = !rawWhy && mappedDetail ? `转为${mappedDetail}` : rawDetail ? `更新 · ${mappedDetail ?? rawDetail}` : EVENT_LABEL.updated;
			else { const baseLabel = EVENT_LABEL[kind] ?? kind, extra = rawDetail && mappedDetail !== baseLabel ? (mappedDetail ?? rawDetail) : undefined; summary = extra ? `${baseLabel} · ${extra}` : baseLabel; }
		}
		const meta = asRecord(rec.meta);
		out.push({ id: String(rec.id ?? `${kind}:${ts}:${i}`), kind, actorId, summary: scrubRootName(summary ?? ""), ts, ...(meta ? { meta } : {}) });
	}
	return out;
}

function normalizeResult(raw: unknown): string | undefined {
	if (typeof raw === "string") return raw.trim() ? raw : undefined;
	if (raw == null) return undefined;
	try { return JSON.stringify(raw, null, 2); } catch { return String(raw); }
}

/** Normalizes a Gateway `GET /api/issues/:id` payload into a consistently-typed NormalizedIssueDetail. */
export function normalizeIssueDetail(raw: unknown, fallbackId: string, fallbackSummary?: WireIssueSummary): NormalizedIssueDetail {
	const baseObj = asRecord(raw), nestedIssue = asRecord(baseObj?.issue);
	const summary = normalizeWireIssueSummary(raw, { fallbackId, fallback: fallbackSummary, defaultUpdatedAt: Date.now() })!;
	const meta = summary.meta;
	const firstBodyText = Array.isArray(baseObj?.bodies) ? asRecord(baseObj.bodies[0])?.text : undefined;
	const body = typeof baseObj?.body === "string" ? baseObj.body : typeof nestedIssue?.body === "string" ? nestedIssue.body : typeof firstBodyText === "string" ? firstBodyText : (fallbackSummary?.bodyPreview ?? "");
	const blockedBy = extractStringList(baseObj?.blockedBy, nestedIssue?.blockedBy);
	const blocks = extractStringList(baseObj?.blocks, nestedIssue?.blocks), children = extractStringList(baseObj?.children);
	const progress = normalizeProgress(baseObj?.progress ?? meta?.progress);
	const replies = normalizeIssueReplies(baseObj?.replies, summary.id), history = normalizeHistory(baseObj?.history);
	const closeEvent = asRecord(baseObj?.latestCloseEvent);
	const hasCanonicalResult = closeEvent || (baseObj && Object.hasOwn(baseObj, "result"));
	const rawResult = normalizeResult(hasCanonicalResult ? baseObj?.result : meta?.result);
	const result = rawResult === undefined ? undefined : normalizeEscapedNewlines(scrubRootName(rawResult));
	const latestCloseAt = pickNumber(baseObj?.latestCloseAt, closeEvent?.createdAt) ?? null;
	const artifacts = Array.isArray(baseObj?.unsyncedReplyArtifacts) ? baseObj.unsyncedReplyArtifacts : [];
	const unsyncedReplyArtifacts: WireUnsyncedReplyArtifact[] = artifacts.flatMap((entry) => {
		const r = asRecord(entry), path = pickString(r?.path), replyId = pickString(r?.replyId);
		if (!r || !path || !replyId) return [];
		const id = pickString(r.id) ?? `path:${path}`, label = pickString(r.label, r.title) ?? path.split("/").pop() ?? path;
		const kind = resolveFileArtifactKind(path, pickString(r.kind));
		return [{ id, label, kind, path, replyId, replyAt: pickNumber(r.replyAt) ?? 0,
			...definedFields({ updatedAt: positiveInt(r.updatedAt), fileMtime: positiveInt(r.fileMtime) }) }];
	});
	const stage = pickString(baseObj?.stage, meta?.stage), reason = pickString(baseObj?.reason, meta?.reason, meta?.closeReason);
	const rawDue = baseObj?.due ?? meta?.due;
	const due = typeof rawDue === "string" ? rawDue : pickNumber(rawDue);

	return {
		...summary, body: normalizeEscapedNewlines(scrubRootName(body)), ...definedFields({ result }), latestCloseAt,
		...(unsyncedReplyArtifacts.length > 0 ? { unsyncedReplyArtifacts } : {}),
		replies, history, blockedBy, blocks, children, progress, ...definedFields({ stage, due, reason }),
	};
}
