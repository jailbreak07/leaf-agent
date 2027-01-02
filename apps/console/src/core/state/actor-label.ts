/** Map internal Master (agent1/root) to Leaf Agent at the data boundary, before labels reach the UI. */

import { stripMarkdown } from "../markdown/ref-core.ts";
import type { WireActor, WireIssueSummary, WireReceipt } from "../protocol/types.ts";

export const ROOT_ACTOR_LABEL = "Leaf Agent", COLLABORATOR_ACTOR_LABEL = "后台助手";
const ROOT_ACTOR_IDS: ReadonlySet<string> = new Set(["agent1", "root", "master"]);
const ROOT_NAME_RE = /^(?:master|agent[\s_-]?1|root)$/i;
const MASTER_WORD_RE = /\bmaster\b/i, MASTER_WORD_GLOBAL_RE = /\bmaster\b/gi;
const INTERNAL_ACTOR_ID_RE = /^(?:[a-z][a-z0-9._-]*:)?(?:(?:w-)?del-[a-z0-9._-]+|dream-[a-z0-9._-]+-c\d+|(?:fork|agent|worker|proj|cmd|bg)-[0-9a-f]{6,})$/i;
export const isRootActorId = (id: string | null | undefined): boolean => Boolean(id) && ROOT_ACTOR_IDS.has(String(id).trim().toLowerCase());
export const isInternalActorId = (value: string | null | undefined): boolean => { const t = (value ?? "").trim(); return Boolean(t) && INTERNAL_ACTOR_ID_RE.test(t); };
const AUTH_REQUIRED_HOLD_RE = /\b(?:(?:[a-z0-9_-]+_)?auth_required|auth_expired|invalid_grant|login_required|reauth_required|token_expired|refresh_token_reused)\b/i;
export const isAuthRequiredHoldReason = (reason: string | null | undefined): boolean => typeof reason === "string" && AUTH_REQUIRED_HOLD_RE.test(reason);

type RuntimeReasonKind = "workdir" | "node" | "auth" | "rate";
export const runtimeReasonCopy = (raw: string | null | undefined): { kind: RuntimeReasonKind; reason: string; action: string } | null => {
	if (!raw) return null;
	const text = raw.trim().replace(/^\[[^\]]+\]\s*/, "").trim();
	if (!text) return null;
	if (/(?:work.?dir|workspace).*(?:missing|invalid|inaccessible|error|not.?found)|(?:missing|invalid|inaccessible|not.?found).*(?:work.?dir|workspace)/i.test(text)) {
		return { kind: "workdir", reason: "工作目录不存在或无法访问", action: "检查工作目录" };
	}
	if (/(?:pinned[_ -]?node|remote[_ -]?node|node).*(?:offline|disconnected)|(?:offline|disconnected).*(?:pinned|remote|node)/i.test(text)) {
		return { kind: "node", reason: "指定协作设备当前离线", action: "查看协作设备" };
	}
	if (isAuthRequiredHoldReason(text) || /(?:auth[_ -]?(?:required|expired)|login[_ -]?required|token[_ -]?expired|invalid[_ -]?grant|unauthori[sz]ed|needs?[_ -]?login|halted_fatal)/i.test(text)) {
		return { kind: "auth", reason: "登录状态已过期，需重新登录", action: "重新登录" };
	}
	if (/^all_cooldown:/i.test(text)) return { kind: "rate", reason: "账号池限流", action: "更换工具" };
	if (/(?:rate[_ -]?limit|quota|cooldown|429)/i.test(text)) {
		return { kind: "rate", reason: "当前工具触发限流冷却", action: "更换工具" };
	}
	return null;
};

const ACTIONABLE_RATE_OR_AUTH_RE = /\b(?:429|rate[_ -]?limit(?:ed)?|quota|too[_ -]?many[_ -]?requests|all_cooldown|resource[_ -]?exhausted|permission[_ -]?denied|forbidden)\b/i;
const TRANSIENT_HTTP_5XX_RE = /(?:upstream_http_|HTTP\s+|\bstatus[=:\s]+)5\d\d\b|\b50[0234]\b.*\b(?:bad\s+gateway|service\s+unavailable|gateway\s+timeout|internal\s+server\s+error)\b/i;
const TRANSIENT_NET_RE = /upstream_network_error|stream\s+truncated|socket\s+hang\s+up|econn(?:reset|refused|aborted)|etimedout|epipe|enotfound|eai_again|fetch\s+failed|network\s+error|premature\s+close|broken\s+pipe|connection\s+(?:reset|closed|refused|timed?\s*out)|request\s+timed?\s*out/i;
const TRANSIENT_INTERNAL_RE = /provider_error:|all\s+api\s+key\s+slots\s+exhausted|provider_circuit_open|circuit_open|\b(?:[a-z0-9_]+_)?exit_code:-?\d+\b|\b(?:ttft|turn|idle)_timeout\b|^(?:retrying|cooldown|at_capacity|all_at_capacity|runtime_at_capacity)$/i;

/** True when a runtime error reason is an internal/transient retry condition that should stay quiet in user-facing UI. */
export function isTransientRuntimeReason(raw: string | null | undefined): boolean {
	if (!raw) return false;
	const text = raw.trim().replace(/^\[[^\]]+\]\s*/, "").trim();
	if (!text) return false;
	if (ACTIONABLE_RATE_OR_AUTH_RE.test(text) || isAuthRequiredHoldReason(text)) return false;
	return TRANSIENT_HTTP_5XX_RE.test(text) || TRANSIENT_NET_RE.test(text) || TRANSIENT_INTERNAL_RE.test(text);
}

/** Single source of truth for whether an actor is paused/held (including `auth_required` holds). */
export function resolveActorPauseState(actor: Pick<WireActor, "status" | "holdReason" | "statusLine" | "runtimeState"> | null | undefined): { paused: boolean; authRequired: boolean; reason: string | null } {
  if (!actor || actor.status === "running") return { paused: false, authRequired: false, reason: null };
  const vals = [actor.runtimeState?.kind === "held" ? actor.runtimeState.reason : null, actor.holdReason, actor.statusLine];
  const authRequired = vals.some(isAuthRequiredHoldReason);
  const held = actor.status === "held" || actor.status === "paused" || actor.runtimeState?.kind === "held";
  if (!held && !((actor.status === "error" || actor.status === "failed") && authRequired)) return { paused: false, authRequired: false, reason: null };
  const reason = vals.find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim() ?? null;
  return { paused: true, authRequired, reason };
}
const WORKER_TURN_FAILED_RE = /^\s*\[turn_failed(?:_exhausted)?\b/i;
type IssueMatchTarget = string | readonly string[] | ReadonlySet<string>;
const hasIssueMatchTarget = (target: IssueMatchTarget | null | undefined): target is IssueMatchTarget =>
	typeof target === "string" ? target.trim().length > 0 : target instanceof Set ? target.size > 0 : Array.isArray(target) && target.length > 0;

/** Extracts deduplicated trimmed issue IDs bound to an actor, primary `issueId`/`issue_id` first. */
export function actorIssueIds(actor: Pick<WireActor, "issueId" | "issue_id" | "issueIds">): string[] {
	const out: string[] = [], seen = new Set<string>();
	const add = (raw: string | null | undefined) => {
		if (!raw) return;
		for (const part of raw.split(",")) {
			const id = part.trim();
			if (id && !seen.has(id)) { seen.add(id); out.push(id); }
		}
	};
	add(actor.issueId ?? actor.issue_id);
	if (actor.issueIds) for (const id of actor.issueIds) add(id);
	return out;
}

export const actorMatchesIssue = (actor: Pick<WireActor, "issueId" | "issue_id" | "issueIds">, target: IssueMatchTarget): boolean => {
	if (typeof target === "string") {
		return actor.issueIds?.includes(target) || (actor.issueId ?? actor.issue_id ?? "").split(",").some(id => id.trim() === target);
	}
	const set = target instanceof Set ? target : new Set(target);
	if (set.size === 0) return false;
	return actorIssueIds(actor).some(id => set.has(id));
};

/** Returns an actor's bound issue IDs that fall inside `scope`, preserving primary-first order. */
export function resolveActorScopedIssueIds(
	actor: Pick<WireActor, "issueId" | "issue_id" | "issueIds">,
	scope: ReadonlySet<string> | readonly string[],
): string[] {
	const set = scope instanceof Set ? scope : new Set(scope);
	if (set.size === 0) return [];
	return actorIssueIds(actor).filter(id => set.has(id));
}

export const isActiveActor = (a: WireActor): boolean =>
	a.kind !== "user" && a.kind !== "system" && (a.status === "running" || a.status === "waiting");

// Some worker failures and holds arrive with an idle wire status.
export function collaborationStatus(a: WireActor): WireActor["status"] {
	if (a.kind !== "worker" || a.status !== "idle") return a.status;
	if (a.runtimeState?.kind === "held") return "held";
	return WORKER_TURN_FAILED_RE.test(a.statusLine ?? "") ? "failed" : "idle";
}

export const needsActorAttention = (status: string): boolean =>
	status === "held" || status === "paused" || status === "error" || status === "failed";

export function selectStageCollaborators(actors: readonly WireActor[], selectedIssue: IssueMatchTarget | null): WireActor[] {
	const hasScope = hasIssueMatchTarget(selectedIssue);
	return actors.filter((a) => {
		if (hasScope && (a.kind !== "worker" || !actorMatchesIssue(a, selectedIssue))) return false;
		if (isActiveActor(a)) return true;
		if (a.kind !== "worker") return false;
		return needsActorAttention(collaborationStatus(a));
	});
}
const RECENT_COMPLETED_WINDOW_MS = 6 * 60 * 60 * 1000, RECENT_COMPLETED_LIMIT = 6;
export function selectRecentCompletedCollaborators(actors: readonly WireActor[], selectedIssue: IssueMatchTarget | null, now = Date.now(), limit = RECENT_COMPLETED_LIMIT): WireActor[] {
	const cutoff = now - RECENT_COMPLETED_WINDOW_MS, hasScope = hasIssueMatchTarget(selectedIssue);
	return actors.filter((a) => {
		if (a.kind !== "worker" || isActiveActor(a)) return false;
		if (hasScope && !actorMatchesIssue(a, selectedIssue)) return false;
		const status = collaborationStatus(a);
		return !needsActorAttention(status) && a.updatedAt > 0 && a.updatedAt >= cutoff;
	}).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
}
export const isRootActor = (actor: Pick<WireActor, "id" | "kind"> | null | undefined): boolean => Boolean(actor && (actor.kind === "root" || actor.id === "root" || actor.id === "agent1"));
export function normalizeReceipt(receipt: WireReceipt | null | undefined): WireReceipt | null | undefined {
  if (!receipt) return receipt;
  const clean = receipt.readerName ? displayActorName(receipt.readerName, receipt.readerId) : receipt.readerName;
  return clean === receipt.readerName ? receipt : { ...receipt, readerName: clean };
}
const MASTER_PROSE_RE = /(?<![\w/.\\-])Master(?![\w.\\-]|\/[A-Za-z0-9._-])/g;
/** Scrubs the internal root name from free text shown to the Owner; filesystem paths stay intact. */
export const scrubRootName = (text: string): string => (text.includes("Master") ? text.replace(MASTER_PROSE_RE, ROOT_ACTOR_LABEL) : text);

/** Maps internal root-actor names (`Master`, `agent1`, `root`) and raw delegate/worker IDs (`agy:del-sim-...`, `del-sim-...`) to public labels. */
export function displayActorName(name: string | null | undefined, id?: string | null): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed) {
    if (isRootActorId(id)) return ROOT_ACTOR_LABEL;
    if (isInternalActorId(id)) return COLLABORATOR_ACTOR_LABEL;
    return "";
  }
  if (ROOT_NAME_RE.test(trimmed)) return ROOT_ACTOR_LABEL;
  if (isRootActorId(id) && (trimmed === id || /^agent\d+$/i.test(trimmed))) return ROOT_ACTOR_LABEL;
  if (isInternalActorId(trimmed)) return COLLABORATOR_ACTOR_LABEL;
  if (!MASTER_WORD_RE.test(trimmed)) return trimmed;
  return trimmed.replace(MASTER_WORD_GLOBAL_RE, ROOT_ACTOR_LABEL).replace(/\s{2,}/g, " ").trim();
}

const ENGINE_ALIASES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:delegate:)?(?:agy|antigravity)(?:[-_/](?:cli|acp|stream-json))?(?:\/(.*))?$/i, "Antigravity"],
  [/^(?:delegate:)?codex(?:[-_/](?:cli|exec))?(?:\/(.*))?$/i, "Codex"],
  [/^(?:delegate:)?claude(?:[-_/](?:cli|code|oneshot|stream-json))?(?:\/(.*))?$/i, "Claude"],
  [/^(?:delegate:)?opencode(?:[-_/](?:cli|acp))?(?:\/(.*))?$/i, "OpenCode"],
  [/^(?:delegate:)?devin(?:[-_/](?:cli|acp))?(?:\/(.*))?$/i, "Devin"],
  [/^(?:delegate:)?(?:oar-)?kimi(?:[-_/](?:cli|acp|code))?(?:\/(.*))?$/i, "Kimi Code"],
  [/^(?:delegate:)?(?:oar-)?pi(?:[-_/](?:cli|rpc))?(?:\/(.*))?$/i, "Pi CLI"],
];
export const ACTOR_STATUS_META: Readonly<Record<WireActor["status"], { label: string; tone: "live" | "warn" | "neutral" | "info" | "danger" }>> = {
  running: { label: "运行中", tone: "live" }, waiting: { label: "待审", tone: "warn" }, idle: { label: "空闲", tone: "neutral" },
  paused: { label: "暂停", tone: "warn" }, held: { label: "已搁置", tone: "warn" }, failed: { label: "失败", tone: "danger" },
  error: { label: "异常", tone: "danger" }, stopped: { label: "已停止", tone: "neutral" }, exited: { label: "已退出", tone: "neutral" },
  killed: { label: "已终止", tone: "danger" }, closed: { label: "已关闭", tone: "neutral" },
};
const ACTOR_STATUS_ZH: Record<string, string> = {
  running: "运行中", waiting: "等待确认", idle: "空闲", paused: "已暂停",
  held: "已搁置", error: "异常", failed: "失败", stopped: "已停止", exited: "已结束", killed: ACTOR_STATUS_META.killed.label, closed: "已结束",
};
export function formatActorStatus(status: string | null | undefined): string {
  return (status && ACTOR_STATUS_ZH[status.toLowerCase()]) || "已结束";
}

export function formatActorModelLabel(model?: string | null, actorId?: string | null): string {
  const raw = (model ?? "").trim();
  if (raw && !/^mock(?:\/|$)/i.test(raw)) {
    const clean = raw.replace(/^api:/i, "").trim();
    for (const [re, engine] of ENGINE_ALIASES) {
      const m = re.exec(clean);
      if (m) { const sub = (m[1] ?? "").trim(); return sub && !/^(?:default|auto|none)$/i.test(sub) ? `${engine} · ${sub}` : engine; }
    }
    if (!/^(?:default|auto|none)$/i.test(clean)) return clean.includes("/") ? clean.slice(clean.indexOf("/") + 1) : clean;
  }
  const rawId = (actorId ?? "").trim(), prefix = rawId.split(":")[0] ?? "";
  const afterColon = rawId.includes(":") ? rawId.slice(rawId.indexOf(":") + 1) : rawId;
  const delEngine = /^(?:w-)?del-([a-z0-9]+)-/i.exec(afterColon)?.[1] ?? "";
  for (const cand of [prefix, delEngine]) {
    if (!cand) continue;
    for (const [re, engine] of ENGINE_ALIASES) if (re.test(cand)) return engine;
  }
  return "";
}

export interface ActorDisplayContext { title: string; issueId: string | null; issueTitle: string; modelLabel: string; statusLabel: string; summary: string; branchLabel: string; isCustomName: boolean; }
function pickCleanActorText(...candidates: unknown[]): string {
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const cleaned = stripMarkdown(scrubRootName(raw));
    if (cleaned && !isInternalActorId(cleaned)) return cleaned;
  }
  return "";
}
function extractBranchLabel(actor: Pick<WireActor, "workDir" | "meta">): string {
  const explicit = pickCleanActorText(actor.meta?.branch, actor.meta?.worktreeBranch, actor.meta?.gitBranch);
  if (explicit) return explicit;
  const dir = typeof actor.workDir === "string" ? actor.workDir.trim().replace(/[\\/]+$/, "") : "";
  return dir ? (dir.split(/[\\/]/).filter(Boolean).pop() ?? "") : "";
}
export function actorReasonLabel(raw: string | null | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || /^\s*\[(?:retrying|at_capacity)\b/i.test(trimmed)) return "";
  const text = trimmed.replace(/^\[[^\]]+\]\s*/, "").trim();
  if (!text) return "";
  if (/^(user|manual)$/i.test(text)) return "已手动暂停";
  const copy = runtimeReasonCopy(text);
  if (copy) return copy.reason;
  const detail = text.replace(/^[a-z0-9]+(?:_[a-z0-9]+)+(?::\S+)?\s+[—–-]\s+/i, "");
  if (isTransientRuntimeReason(detail)) return "";
  return /\b[a-z0-9]+(?:_[a-z0-9]+)+\b/i.test(detail) ? "" : pickCleanActorText(detail);
}
/** Resolves human-readable title, linked issue, engine/model, task summary, and branch info for an actor. */
export function describeActorContext(actor: WireActor, issue?: Pick<WireIssueSummary, "id" | "title" | "bodyPreview"> | null): ActorDisplayContext {
  const rawName = displayActorName(actor.name, actor.id);
  const isCustomName = Boolean(rawName && rawName !== COLLABORATOR_ACTOR_LABEL && !isInternalActorId(rawName));
  const rawIssueId = (actor.issueId ?? actor.issue_id ?? issue?.id ?? "").trim();
  const issueId = rawIssueId ? (/^i\d+$/i.test(rawIssueId) ? rawIssueId.toUpperCase() : rawIssueId) : null;
  const issueTitle = (issue?.title ?? "").trim(), modelLabel = formatActorModelLabel(actor.model, actor.id), statusLabel = formatActorStatus(collaborationStatus(actor));
  const meta = actor.meta, explicitRole = pickCleanActorText(meta?.slice, meta?.sliceName, meta?.role);
  const metaGoal = pickCleanActorText(meta?.goal, meta?.task, meta?.summary, meta?.objective, meta?.prompt);
  const pause = resolveActorPauseState(actor);
  const runtimeReason = actor.runtimeState?.kind === "retrying" || actor.runtimeState?.kind === "at_capacity" ? "" : actorReasonLabel(actor.runtimeState?.reason);
  const statusLine = (pause.authRequired ? runtimeReasonCopy("auth_required")!.reason : actorReasonLabel(pause.reason))
    || actorReasonLabel(actor.statusLine) || actorReasonLabel(actor.holdReason) || runtimeReason;
  const summary = statusLine || metaGoal || pickCleanActorText(issue?.bodyPreview), branchLabel = extractBranchLabel(actor);
  const title = isRootActor(actor) ? (rawName || ROOT_ACTOR_LABEL) : isCustomName ? rawName : explicitRole || issueTitle || (issueId ? `处理 ${issueId}` : "") || metaGoal.slice(0, 60) || statusLine.slice(0, 60) || (modelLabel ? `${modelLabel} 任务` : COLLABORATOR_ACTOR_LABEL);
  return { title, issueId, issueTitle, modelLabel, statusLabel, summary, branchLabel, isCustomName };
}
/** Finds the primary issue associated with an actor via `actor.issueId` or open/any `issue.assigneeId`. */
export function findActorPrimaryIssue(actor: Pick<WireActor, "id" | "issueId" | "issue_id">, issues: ReadonlyMap<string, WireIssueSummary>): WireIssueSummary | null {
  const direct = (actor.issueId ?? actor.issue_id ?? "").trim();
  if (direct) { const exact = issues.get(direct) ?? issues.get(direct.toUpperCase()); if (exact) return exact; }
  let closedFallback: WireIssueSummary | null = null;
  for (const it of issues.values()) {
    if (it.assigneeId !== actor.id) continue;
    if (it.state !== "done" && it.state !== "cancelled" && it.state !== "closed") return it;
    closedFallback ??= it;
  }
  return closedFallback;
}
interface ActorWorkBasis { branch: string; commit: string; }
export const BG_LIFECYCLE_ITEMS: readonly { label: string; text: string }[] = [
  { label: "关窗口 / 关网页", text: "任务继续在本机后台跑（桌面版默认收进托盘，网页关标签不影响本地服务）。" },
  { label: "退出应用", text: "会中止正在跑的本机命令；任务记录会保留，重新打开后可按最后进展继续。" },
  { label: "合盖 / 电脑休眠", text: "休眠期间本机命令暂停；唤醒后自动重连，未跑完的命令可能需重试，打开工单即可看停在哪一步或是否在等你。" },
];
export function extractWorkBasis(actor: Pick<WireActor, "workDir" | "meta"> | null | undefined): ActorWorkBasis {
  const m = actor?.meta, branch = pickCleanActorText(m?.baseBranch, m?.branch, m?.worktreeBranch, m?.gitBranch);
  const rawCommit = [m?.baseCommit, m?.baseSha, m?.headSha, m?.commit, m?.commitSha].find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim() ?? "";
  const commit = rawCommit ? (/^[0-9a-f]{8,40}$/i.test(rawCommit) ? rawCommit.slice(0, 7) : rawCommit.slice(0, 16)) : "";
  return { branch, commit };
}
export const formatWorkBasisRef = (b: Pick<ActorWorkBasis, "branch" | "commit">): string =>
  b.branch && b.commit ? `${b.branch} @ ${b.commit}` : b.branch || (b.commit ? `@ ${b.commit}` : "");

/** Single-line human label built from `describeActorContext` (issue ID + title/summary + engine) without anonymous fallback spam. */
export function formatActorContextLabel(actor: WireActor, issue?: Pick<WireIssueSummary, "id" | "title" | "bodyPreview"> | null): string {
  const ctx = describeActorContext(actor, issue);
  if (isRootActor(actor)) return ctx.title;
  const head = ctx.issueId && !ctx.title.includes(ctx.issueId) ? `${ctx.issueId} ${ctx.title}` : ctx.title;
  if (ctx.modelLabel && !head.includes(ctx.modelLabel)) return `${head} · ${ctx.modelLabel}`;
  return head === COLLABORATOR_ACTOR_LABEL && ctx.branchLabel && !isInternalActorId(ctx.branchLabel) ? `${head} · ${ctx.branchLabel}` : head;
}
