import type { WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import { collaborationStatus, isRootActor } from "@/core/state/actor-label.ts";

export type ActorStatus = WireActor["status"];

const STATUS_ORDER: readonly ActorStatus[] = ["running", "waiting", "error", "failed", "idle", "paused", "held", "stopped", "exited", "killed", "closed"];
interface ActorNode { actor: WireActor; depth: number; }
const kindRank = (kind: WireActor["kind"]) => (kind === "root" ? 0 : kind === "project" ? 1 : kind === "worker" ? 2 : 3);
const statusRank = (status: ActorStatus) =>
	status === "running" ? 0 : status === "waiting" ? 1 : status === "error" || status === "failed" ? 2 : status === "paused" || status === "held" ? 3 : status === "idle" ? 4 : 5;
const pushToMap = <T,>(map: Map<string, T[]>, key: string, item: T) => { const list = map.get(key); if (list) list.push(item); else map.set(key, [item]); };

/** Depth-first tree (root → projects → workers); orphans whose parent is not live become top-level. */
export function flattenActorTree(actors: readonly WireActor[]): ActorNode[] {
	const byId = new Map(actors.map((a) => [a.id, a])), children = new Map<string, WireActor[]>(), tops: WireActor[] = [];
	for (const actor of actors) {
		const parent = actor.parentId ?? (actor.projectId !== actor.id ? actor.projectId : null) ?? null;
		if (parent && parent !== actor.id && byId.has(parent)) pushToMap(children, parent, actor);
		else tops.push(actor);
	}
	const sort = (list: WireActor[]) => list.sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || statusRank(collaborationStatus(a)) - statusRank(collaborationStatus(b)) || (b.updatedAt || 0) - (a.updatedAt || 0) || a.name.localeCompare(b.name, "zh-Hans-CN"));
	const out: ActorNode[] = [], seen = new Set<string>();
	const visit = (actor: WireActor, depth: number) => {
		if (seen.has(actor.id)) return;
		seen.add(actor.id);
		out.push({ actor, depth });
		for (const child of sort(children.get(actor.id) ?? [])) visit(child, Math.min(depth + 1, 3));
	};
	for (const top of sort(tops)) visit(top, 0);
	return out;
}

/** Status chips built only from statuses that actually occur (no hollow zero chips). */
export function statusFacets(actors: readonly WireActor[]): { status: ActorStatus; count: number }[] {
	const counts = new Map<ActorStatus, number>();
	for (const a of actors) {
		const status = collaborationStatus(a);
		counts.set(status, (counts.get(status) ?? 0) + 1);
	}
	return STATUS_ORDER.filter((s) => (counts.get(s) ?? 0) > 0).map((status) => ({ status, count: counts.get(status)! }));
}

interface ActorIssueIndex { getIssuesForActor(actor: WireActor): WireIssueSummary[]; getPrimaryIssue(actor: WireActor): WireIssueSummary | null; }

/** O(A + I) pre-indexed lookup for actor-owned issues and primary issue resolution. */
export function buildActorIssueIndex(actors: readonly WireActor[], issues: readonly WireIssueSummary[]): ActorIssueIndex {
	const issueOrder = new Map<string, number>(), issueByUpperId = new Map<string, WireIssueSummary>();
	const issuesByAssignee = new Map<string, WireIssueSummary[]>(), issuesByProject = new Map<string, WireIssueSummary[]>(), childIdsByActor = new Map<string, string[]>();
	for (let idx = 0; idx < issues.length; idx++) {
		const issue = issues[idx]!, upper = issue.id.toUpperCase();
		issueOrder.set(issue.id, idx);
		if (!issueByUpperId.has(upper)) issueByUpperId.set(upper, issue);
		if (issue.assigneeId) pushToMap(issuesByAssignee, issue.assigneeId, issue);
		if (issue.projectId) pushToMap(issuesByProject, issue.projectId, issue);
	}
	for (const a of actors) {
		if (a.parentId) pushToMap(childIdsByActor, a.parentId, a.id);
		if (a.projectId && a.projectId !== a.id && a.projectId !== a.parentId) pushToMap(childIdsByActor, a.projectId, a.id);
	}
	const collectBuckets = (buckets: Array<readonly WireIssueSummary[] | undefined>, directIssue?: WireIssueSummary): WireIssueSummary[] => {
		const active = buckets.filter((b): b is readonly WireIssueSummary[] => Boolean(b?.length));
		if (!directIssue && active.length === 0) return [];
		if (!directIssue && active.length === 1) return [...active[0]!];
		if (directIssue && active.length === 0) return [directIssue];
		const seen = new Set<string>(), out: WireIssueSummary[] = [];
		const push = (issue: WireIssueSummary) => { if (!seen.has(issue.id)) { seen.add(issue.id); out.push(issue); } };
		if (directIssue) push(directIssue);
		for (const b of active) for (const issue of b) push(issue);
		return out.sort((a, b) => (issueOrder.get(a.id) ?? 0) - (issueOrder.get(b.id) ?? 0));
	};
	const cache = new Map<string, WireIssueSummary[]>();
	const directIssueOf = (actor: WireActor) => { const k = (actor.issueId ?? actor.issue_id ?? "").trim().toUpperCase(); return k ? issueByUpperId.get(k) : undefined; };
	const getIssuesForActor = (actor: WireActor): WireIssueSummary[] => {
		const cached = cache.get(actor.id);
		if (cached) return cached;
		const result = isRootActor(actor)
			? collectBuckets(actor.id !== "root" ? [issuesByAssignee.get(actor.id), issuesByAssignee.get("root")] : [issuesByAssignee.get(actor.id)])
			: collectBuckets([issuesByAssignee.get(actor.id), issuesByProject.get(actor.id), ...(childIdsByActor.get(actor.id) ?? []).map((cid) => issuesByAssignee.get(cid))], directIssueOf(actor));
		cache.set(actor.id, result);
		return result;
	};
	return { getIssuesForActor, getPrimaryIssue: (actor) => directIssueOf(actor) ?? getIssuesForActor(actor)[0] ?? null };
}

/** Open/known issues owned by an actor (direct issueId, assignee, or project), plus its workers' issues for project lines. */
export function issuesForActor(actor: WireActor, actors: readonly WireActor[], issues: readonly WireIssueSummary[]): WireIssueSummary[] {
	if (isRootActor(actor)) return issues.filter((i) => i.assigneeId === actor.id || i.assigneeId === "root");
	const directIssueId = (actor.issueId ?? actor.issue_id ?? "").trim().toUpperCase();
	const childIds = new Set(actors.filter((a) => a.parentId === actor.id || (a.projectId === actor.id && a.id !== actor.id)).map((a) => a.id));
	return issues.filter((i) => (directIssueId && i.id.toUpperCase() === directIssueId) || i.assigneeId === actor.id || i.projectId === actor.id || Boolean(i.assigneeId && childIds.has(i.assigneeId)));
}
