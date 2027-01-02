/** Normalize legacy states to todo/doing/done/cancelled. Deferral and dependency blocking are independent. */
import type { WireActor, WireIssueDep, WireIssueSummary, WireMessage, WireOwnerRailItem } from "../protocol/types.ts";
import { actorIssueIds, displayActorName } from "./actor-label.ts";

export type IssueColumn = "todo" | "doing" | "blocked" | "parked" | "closed";
type IssueTone = "neutral" | "live" | "warn" | "danger" | "info" | "ok";
export interface IssueClass { title?: string; dotClass?: string; column: IssueColumn; label: string; tone: IssueTone; blockers: readonly string[]; }
export const ISSUE_COLUMN_META: Readonly<Record<IssueColumn, { label: string; tone: IssueTone; dotClass: string }>> = {
	todo: { label: "待办", tone: "neutral", dotClass: "border-[1.5px] border-faint" }, doing: { label: "进行中", tone: "live", dotClass: "bg-state-running" },
	blocked: { label: "等待前置", tone: "neutral", dotClass: "bg-faint" }, parked: { label: "已搁置", tone: "neutral", dotClass: "bg-state-paused" },
	closed: { label: "已完成", tone: "ok", dotClass: "bg-state-done" },
};
export const idleIssue = { label: "待继续", title: "当前无成员在执行", tone: "neutral", dotClass: "bg-muted" } as const;

export function formatBlockerLabel(blockers: readonly string[]): string {
	if (blockers.length === 0) return "等待前置";
	const first = blockers[0]!.startsWith("#") ? blockers[0]! : `#${blockers[0]!}`;
	return blockers.length > 1 ? `等 ${first} +${blockers.length - 1}` : `等 ${first}`;
}
export const ACTIVE_ISSUE_COLUMNS: readonly IssueColumn[] = ["todo", "doing", "blocked", "parked"];
interface IssueClassifyDeps { blockersOf: (issueId: string) => readonly string[]; }
const CLOSED_STATES = new Set("done cancelled closed not_planned".split(" ")), ISSUE_CLOSED_KINDS = new Set("issue.closed issue_close issue.close".split(" ")), NO_BLOCKERS: readonly string[] = [];
export const isIssueClosedKind = (kind?: string | null): boolean => typeof kind === "string" && ISSUE_CLOSED_KINDS.has(kind.trim().toLowerCase());
export const isClosedIssueState = (state: string | null | undefined): boolean => typeof state === "string" && CLOSED_STATES.has(state);
export const isClosedIssue = (issue: Pick<WireIssueSummary, "state" | "status"> | null | undefined): boolean => Boolean(issue && (isClosedIssueState(issue.status) || isClosedIssueState(issue.state)));
export function isIssueDeferred(issue: Pick<WireIssueSummary, "deferUntil" | "defer_until">, now = Date.now()): boolean {
	const raw = issue.deferUntil ?? issue.defer_until;
	return typeof raw === "number" && Number.isFinite(raw) && (raw === -1 || raw > now);
}
const issueStageOf = (issue: WireIssueSummary): string => { const raw = (issue as { stage?: unknown }).stage ?? issue.meta?.stage; return typeof raw === "string" ? raw.trim().toLowerCase() : ""; };
export const hasOpenOwnerRequests = (issue: Pick<WireIssueSummary, "state" | "status" | "openRequestCount"> | null | undefined): boolean => Boolean(issue && !isClosedIssue(issue) && (issue.openRequestCount ?? 0) > 0);
export const isIssueNeedsDecision = (issue: Pick<WireIssueSummary, "state" | "status" | "openRequestCount" | "ownerSignal" | "owner_signal"> | null | undefined): boolean =>
	Boolean(issue && !isClosedIssue(issue) && ((issue.openRequestCount ?? 0) > 0 || (issue.openRequestCount === undefined && (issue.ownerSignal ?? issue.owner_signal) === "needs_decision")));
export const countIssuePendingReplies = (issue: Pick<WireIssueSummary, "state" | "status" | "openRequestCount"> | null | undefined, railItem?: Pick<WireOwnerRailItem, "status" | "attentionKind" | "openRequestCount"> | null): number =>
	isClosedIssue(issue) ? 0 : railItem ? (isClosedIssueState(railItem.status) ? 0 : railItem.openRequestCount || (railItem.attentionKind === "needs_reply" ? 1 : 0)) : hasOpenOwnerRequests(issue) ? issue!.openRequestCount! : 0;

const INBOX_SEQ_BASE = 1_000_000_000, INBOX_ID_RE = /^(?:inbox:)?([1-9]\d*)$/;
export function normalizeInboxSeq(seq: number): number { if (!Number.isFinite(seq) || seq <= 0) return 0; const n = Math.trunc(seq); return n >= INBOX_SEQ_BASE ? n - INBOX_SEQ_BASE : n; }
export const hasIssueRedDot = (issue: WireIssueSummary | null | undefined): boolean =>
	Boolean(issue && (issue.manualUnread === true || issue.hasUnseenDelayed === true || normalizeInboxSeq(issue.latestUnreadSeq ?? 0) > normalizeInboxSeq(issue.lastReadSeq ?? 0)));
export const isIssueFlagged = (issue: (Pick<WireIssueSummary, "flagged" | "meta"> & { starred?: boolean }) | null | undefined): boolean => Boolean(issue && (issue.flagged ?? issue.starred ?? issue.meta?.flagged) === true);

const parseInboxIdSeq = (id: string): number => { const m = INBOX_ID_RE.exec(id.trim()); return m ? normalizeInboxSeq(Number.parseInt(m[1]!, 10)) : 0; };
export function resolveMessageSeq(msg: Pick<WireMessage, "id" | "seq"> | null | undefined): number {
	if (!msg) return 0;
	if (typeof msg.seq === "number" && Number.isFinite(msg.seq) && msg.seq > 0) return Math.trunc(msg.seq);
	const n = parseInboxIdSeq(msg.id);
	return n > 0 ? INBOX_SEQ_BASE + n : 0;
}
/** Raw `inbox.seq` for inbox-backed messages (`inbox:N`, composite `>= 1e9`, or numeric reply id); `0` for `messages_meta` hist rows. */
export function resolveInboxMessageSeq(msg: Pick<WireMessage, "id" | "seq"> | null | undefined): number {
	const idSeq = msg ? parseInboxIdSeq(msg.id) : 0;
	return idSeq > 0 ? idSeq : msg && typeof msg.seq === "number" && Number.isFinite(msg.seq) && msg.seq >= INBOX_SEQ_BASE ? normalizeInboxSeq(msg.seq) : 0;
}
export const matchesMessageId = (msg: Pick<WireMessage, "id" | "seq"> | null | undefined, targetId: string | null | undefined): boolean =>
	Boolean(msg && targetId && (msg.id === targetId || (parseInboxIdSeq(targetId) > 0 && resolveInboxMessageSeq(msg) === parseInboxIdSeq(targetId))));

export interface ReplyAnchor { id: string; seq: number; }
export function isIssueMessageUnread(msg: WireMessage, lastReadSeq: number, unreadCutoverAt = 0): boolean {
	if (msg.role === "user" || msg.pending || msg.signal === "quiet" || isIssueClosedKind(msg.kind)) return false;
	const seq = resolveInboxMessageSeq(msg); // Owner rail counts visible inbox notices even when the sender omitted signal.
	if (seq <= 0 || (unreadCutoverAt > 0 && msg.createdAt > 0 && msg.createdAt < unreadCutoverAt)) return false;
	const normLastRead = normalizeInboxSeq(lastReadSeq);
	return normLastRead > 0 ? seq > normLastRead : !(typeof msg.seenAt === "number" && msg.seenAt > 0);
}
export const issueRecencyAt = (issue: Pick<WireIssueSummary, "notifyAt" | "notify_at" | "updatedAt">): number => (issue.notifyAt ?? issue.notify_at ?? 0) || (issue.updatedAt ?? 0);

export function buildIssueDeps(issues: ReadonlyMap<string, WireIssueSummary>, deps: Iterable<WireIssueDep>): IssueClassifyDeps {
	const byBlocked = new Map<string, string[]>();
	const add = (blockedId: string, blockerId: string) => {
		const id = blockerId.trim(), found = id ? issues.get(id) : undefined;
		if (!id || id === blockedId || !found || isClosedIssue(found)) return;
		const list = byBlocked.get(blockedId) ?? [];
		if (!list.includes(id)) list.push(id);
		byBlocked.set(blockedId, list);
	};
	for (const dep of deps) if (dep.kind !== "parent") add(dep.blockedId, dep.blockerId);
	for (const issue of issues.values()) for (const raw of [(issue as { blockedBy?: unknown }).blockedBy, issue.meta?.blockedBy]) if (Array.isArray(raw)) for (const id of raw) if (typeof id === "string") add(issue.id, id);
	return { blockersOf: (id) => byBlocked.get(id) ?? NO_BLOCKERS };
}
function make(column: IssueColumn, blockers: readonly string[], labelOverride?: string, toneOverride?: IssueTone): IssueClass {
	const meta = ISSUE_COLUMN_META[column];
	return { column, label: labelOverride ?? (column === "blocked" && blockers.length > 0 ? formatBlockerLabel(blockers) : meta.label), tone: toneOverride ?? meta.tone, blockers };
}

export function classifyIssue(issue: WireIssueSummary, deps?: IssueClassifyDeps): IssueClass {
	const rawStatus = (issue.status ?? issue.state ?? "").trim().toLowerCase();
	if (isClosedIssue(issue)) return rawStatus === "cancelled" || rawStatus === "not_planned" ? make("closed", NO_BLOCKERS, "已取消", "neutral") : make("closed", NO_BLOCKERS);
	const stage = issueStageOf(issue), blockers = deps ? deps.blockersOf(issue.id) : NO_BLOCKERS;
	if (blockers.length > 0) return make("blocked", blockers);
	if (isIssueDeferred(issue)) return make("parked", blockers);
	if (rawStatus === "blocked" || stage === "blocked") return make("blocked", blockers);
	return rawStatus === "doing" || rawStatus === "in_progress" || stage === "doing" || issue.column === "doing" ? make("doing", blockers) : make("todo", blockers);
}

export function groupIssuesByColumn(issues: readonly WireIssueSummary[], classify: (issue: WireIssueSummary) => IssueClass): Record<IssueColumn, WireIssueSummary[]> {
	const out: Record<IssueColumn, WireIssueSummary[]> = { todo: [], doing: [], blocked: [], parked: [], closed: [] };
	for (const issue of issues) out[classify(issue).column].push(issue);
	return out;
}
const TERMINAL_ACTOR_STATUSES = new Set("exited killed closed".split(" "));
const isNonUserActorId = (val: unknown): val is string => { const t = typeof val === "string" ? val.trim() : ""; return Boolean(t && t !== "user" && t !== "owner"); };
export function resolveResponsibleActorId(issue: WireIssueSummary | null | undefined, actors: ReadonlyMap<string, WireActor>, rootActorId?: string | null): string | undefined {
	if (!issue) return isNonUserActorId(rootActorId) ? rootActorId.trim() : undefined;
	const metaFiler = [issue.meta?.created_by, issue.meta?.createdBy, issue.meta?.filer].find(isNonUserActorId);
	const ordered: unknown[] = [issue.assigneeId, issue.createdBy, metaFiler, ...(issue.participants ?? []), rootActorId];
	const seen = new Set<string>(), nonUserCandidates: string[] = [];
	for (const raw of ordered) {
		if (!isNonUserActorId(raw)) continue;
		const id = raw.trim();
		if (seen.has(id)) continue;
		seen.add(id); nonUserCandidates.push(id);
		const actor = actors.get(id);
		if (actor && !TERMINAL_ACTOR_STATUSES.has(actor.status)) return id;
	}
	return isNonUserActorId(rootActorId) ? rootActorId.trim() : nonUserCandidates[0];
}

interface IssueSessionActor { id: string; name: string; kind: WireActor["kind"]; status: WireActor["status"]; running: boolean; updatedAt: number; }
const normalizeIssueRef = (v: unknown): string | null => typeof v === "string" && v.trim() ? (/^i\d+$/i.test(v.trim()) ? v.trim().toUpperCase() : v.trim()) : null;
const toSessionActor = (a: WireActor): IssueSessionActor => ({ id: a.id, name: displayActorName(a.name, a.id) || a.id, kind: a.kind, status: a.status, running: a.status === "running", updatedAt: a.updatedAt ?? 0 });
export function resolveIssueSessionActors(issue: Pick<WireIssueSummary, "id" | "assigneeId"> | null | undefined, actors: ReadonlyMap<string, WireActor>, opts: { explicitActorId?: string | null; activeLiveActorIds?: ReadonlySet<string> } = {}): IssueSessionActor[] {
	const target = normalizeIssueRef(issue?.id), out: IssueSessionActor[] = [];
	if (target) {
		for (const actor of actors.values()) if (actor.kind !== "user" && actor.kind !== "system" && normalizeIssueRef(actor.issueId ?? actor.issue_id) === target) out.push(toSessionActor(actor));
		out.sort(
			(a, b) =>
				(a.running !== b.running ? (a.running ? -1 : 1) : 0) || ((a.kind === "root" ? 1 : 0) - (b.kind === "root" ? 1 : 0)) ||
				((TERMINAL_ACTOR_STATUSES.has(a.status) ? 1 : 0) - (TERMINAL_ACTOR_STATUSES.has(b.status) ? 1 : 0)) ||
				((opts.activeLiveActorIds?.has(a.id) ? 0 : 1) - (opts.activeLiveActorIds?.has(b.id) ? 0 : 1)) || (b.updatedAt - a.updatedAt) || a.id.localeCompare(b.id));
	}
	const add = (rawId: string | null | undefined, prepend = false) => {
		if (!isNonUserActorId(rawId)) return;
		const id = rawId.trim();
		if (out.some((a) => a.id === id)) return;
		const a = actors.get(id), entry = a ? toSessionActor(a) : { id, name: displayActorName(id, id) || id, kind: "worker" as const, status: "idle" as const, running: false, updatedAt: 0 };
		if (prepend) out.unshift(entry); else out.push(entry);
	};
	if (out.length === 0) add(issue?.assigneeId);
	if (opts.explicitActorId) add(opts.explicitActorId, out.length === 0);
	return out;
}

/** Pass only the ID so an unbound assignee working on another thread cannot count as a delegate. */
export const resolveRunningIssueWorkers = (issueId: string | null, actors: ReadonlyMap<string, WireActor>, excludeId?: string): WireActor[] =>
	!issueId ? [] : resolveIssueSessionActors({ id: issueId }, actors).flatMap((a) => (a.running && a.kind === "worker" && a.id !== excludeId ? [actors.get(a.id)!].filter(Boolean) : []));

/** Collects `rootIssueId` and all descendant child issue IDs via `issue.parentId`, `dep.kind === "parent"`, and optional extra child IDs. */
export function collectIssueScopeIds(
	rootIssueId: string,
	issues: ReadonlyMap<string, Pick<WireIssueSummary, "id" | "parentId">>,
	deps: Iterable<Pick<WireIssueDep, "blockedId" | "blockerId" | "kind">>,
	extraChildIds?: readonly string[],
): string[] {
	const root = rootIssueId.trim();
	if (!root) return [];
	const childrenByParent = new Map<string, string[]>();
	const addEdge = (parentId: string | null | undefined, childId: string | null | undefined) => {
		const p = parentId?.trim(), c = childId?.trim();
		if (!p || !c || p === c) return;
		const list = childrenByParent.get(p);
		if (list) { if (!list.includes(c)) list.push(c); }
		else childrenByParent.set(p, [c]);
	};
	for (const dep of deps) if (dep.kind === "parent") addEdge(dep.blockedId, dep.blockerId);
	for (const item of issues.values()) if (item.parentId) addEdge(item.parentId, item.id);
	if (extraChildIds) for (const childId of extraChildIds) addEdge(root, childId);
	const out: string[] = [root], seen = new Set<string>([root]);
	for (let i = 0; i < out.length; i += 1) {
		const kids = childrenByParent.get(out[i]!);
		if (!kids) continue;
		for (const kid of kids) {
			if (seen.has(kid)) continue;
			seen.add(kid);
			out.push(kid);
		}
	}
	return out;
}

/** Encodes unique `childId->parentId` pairs from `issue.parentId` and `dep.kind === "parent"` for lightweight change detection. */
export function collectParentLinkPairs(
	issues: ReadonlyMap<string, Pick<WireIssueSummary, "id" | "parentId">>,
	deps: Iterable<Pick<WireIssueDep, "blockedId" | "blockerId" | "kind">>,
): string[] {
	const seen = new Set<string>(), out: string[] = [];
	const add = (childId: string | null | undefined, parentId: string | null | undefined) => {
		const c = childId?.trim(), p = parentId?.trim();
		if (!c || !p || c === p) return;
		const pair = `${c}->${p}`;
		if (seen.has(pair)) return;
		seen.add(pair);
		out.push(pair);
	};
	for (const dep of deps) if (dep.kind === "parent") add(dep.blockerId, dep.blockedId);
	for (const item of issues.values()) if (item.parentId) add(item.id, item.parentId);
	return out;
}

/** Propagates active/running issue IDs upward through parent-child links (cycle-safe). */
export function expandIssuesWithAncestors(issueIds: Iterable<string>, parentLinkPairs: readonly string[]): Set<string> {
	const out = new Set<string>(), queue: string[] = [];
	for (const raw of issueIds) {
		const id = raw.trim();
		if (id && !out.has(id)) { out.add(id); queue.push(id); }
	}
	if (queue.length === 0 || parentLinkPairs.length === 0) return out;
	const parentsByChild = new Map<string, string[]>();
	for (const pair of parentLinkPairs) {
		const sep = pair.indexOf("->");
		if (sep <= 0) continue;
		const child = pair.slice(0, sep), parent = pair.slice(sep + 2);
		if (!parent || child === parent) continue;
		const list = parentsByChild.get(child);
		if (list) list.push(parent);
		else parentsByChild.set(child, [parent]);
	}
	for (let i = 0; i < queue.length; i += 1) {
		const parents = parentsByChild.get(queue[i]!);
		if (!parents) continue;
		for (const p of parents) {
			if (out.has(p)) continue;
			out.add(p);
			queue.push(p);
		}
	}
	return out;
}

export function deriveIssueExecution(actors: Iterable<WireActor>): { running: boolean; rootId?: string; issues: readonly string[] } {
	const issues = new Set<string>(); let running = false, rootId: string | undefined;
	for (const a of actors) {
		if (a.kind !== "root" && a.kind !== "worker") continue;
		if (a.status !== "running" && !(a.status === "idle" && a.activeTurnStartedAt)) continue;
		running = true;
		if (a.kind === "root") {
			rootId = a.id;
			if (a.issueId) issues.add(a.issueId);
		} else {
			for (const id of actorIssueIds(a)) issues.add(id);
		}
	}
	return { running, rootId, issues: [...issues] };
}

export const CLOSE_UNDO_WINDOW_MS = 5_000;
export const statusActionQueueKey = (issueId: string) => `status:${issueId}`;
export function normalizePriority(priority: number | null | undefined): 0 | 1 | 2 | 3 {
	if (typeof priority !== "number" || !Number.isFinite(priority) || priority < 0) return 2;
	return Math.max(0, Math.min(3, priority >= 10 ? Math.round(priority / 10) : Math.trunc(priority))) as 0 | 1 | 2 | 3;
}
