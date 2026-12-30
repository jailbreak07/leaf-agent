import { isRootActorId } from "./actor-label.ts";

/** The URL owns tab, issue and branch state across reloads and history navigation. */
export type AppTab = "overview" | "chat" | "conversations" | "board" | "artifacts" | "resources" | "settings";
export type SpendWindow = "24h" | "7d" | "30d" | "all";
export interface AppLocation {
	tab: AppTab; issueId: string | null; actorId: string | null; chatIssueId: string | null;
	artifactPath: string | null; artifactIssueId?: string | null; artifactRef?: string | null;
	spendWindow: SpendWindow;
}

/** Per-entry history payload: where an issue was opened from and the list its stepper walks. */
export interface NavOrigin { origin?: string; originLabel?: string; list?: readonly string[]; }

export const HOME_LOCATION: AppLocation = {
	tab: "overview", issueId: null, actorId: null, chatIssueId: null, artifactPath: null, artifactIssueId: null, artifactRef: null, spendWindow: "24h",
};

const ISSUE_ID_RE = /^I\d+$/, ACTOR_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const WINDOWS = new Set<SpendWindow>(["24h", "7d", "30d", "all"]);

function decodeSegment(seg: string | undefined): string | null {
	if (!seg) return null;
	try { return decodeURIComponent(seg); } catch { return null; }
}

/** Parses a URL. `canonical` is set when the address should be rewritten (legacy or unknown paths). */
export function parseAppLocation(pathname: string, search = "", hash = ""): { location: AppLocation; canonical: string | null; workspaceDir?: string } {
	const hashIdx = pathname.indexOf("#");
	if (hashIdx >= 0) { hash = pathname.slice(hashIdx + 1); pathname = pathname.slice(0, hashIdx); }
	const qIdx = !search ? pathname.indexOf("?") : -1;
	if (qIdx >= 0) { search = pathname.slice(qIdx); pathname = pathname.slice(0, qIdx); }
	const params = new URLSearchParams(search), segs = pathname.split("/").filter(Boolean), [head, second] = segs;
	const tab = head, legacyIssue = new URLSearchParams(hash.replace(/^#/, "")).get("issue");
	const loc = legacyIssue && ISSUE_ID_RE.test(legacyIssue) ? { ...HOME_LOCATION, issueId: legacyIssue } : resolveLocation(tab, second, segs, params), formatted = formatAppLocation(loc);
	const current = `${pathname.replace(/\/+$/, "") || "/"}${search && search !== "?" ? search : ""}`;
	// `workspace` is a one-shot launch hand-off. Keep the value available to the caller while
	// canonicalizing it out of browser history so an untrusted copied URL cannot remain a durable
	// workspace-binding command. The trusted `leaf open` CLI binds before launching the URL.
	const workspaceDir = params.get("workspace")?.trim() || "";
	return { location: loc, canonical: formatted === current ? null : formatted, ...(workspaceDir ? { workspaceDir } : {}) };
}

function resolveLocation(tab: string | undefined, second: string | undefined, segs: string[], params: URLSearchParams): AppLocation {
	if (tab === "conversations") {
		const actor = decodeSegment(second) ?? params.get("actor"), issue = params.get("issue");
		const chatIssueId = issue && ISSUE_ID_RE.test(issue) ? issue : null;
		if (!actor || !ACTOR_ID_RE.test(actor)) return { ...HOME_LOCATION, tab: "conversations", chatIssueId };
		if (isRootActorId(actor)) return chatIssueId ? { ...HOME_LOCATION, issueId: chatIssueId } : { ...HOME_LOCATION, tab: "chat" };
		return { ...HOME_LOCATION, tab: "conversations", actorId: actor, chatIssueId };
	}
	if (tab === "chat") {
		const actor = decodeSegment(second), issue = params.get("issue");
		const chatIssueId = issue && ISSUE_ID_RE.test(issue) ? issue : null;
		if (!actor || !ACTOR_ID_RE.test(actor) || isRootActorId(actor)) {
			return chatIssueId ? { ...HOME_LOCATION, issueId: chatIssueId } : { ...HOME_LOCATION, tab: "chat" };
		}
		return { ...HOME_LOCATION, tab: "chat", actorId: actor, chatIssueId };
	}
	if (tab === "settings") {
		const win = params.get("window") as SpendWindow | null;
		return { ...HOME_LOCATION, tab: "settings", spendWindow: win && WINDOWS.has(win) ? win : "24h" };
	}
	if (tab === "resources") return { ...HOME_LOCATION, tab };
	if (tab === "board") return { ...HOME_LOCATION, tab: "board" };
	if (tab === "artifacts" || tab === "deliverables") {
		const tail = tab === "deliverables" && segs.length > 1 ? segs.slice(1).map(decodeSegment) : [];
		const subPath = !params.get("path")?.trim() && tail.length > 0 && tail.every((s): s is string => Boolean(s) && s !== "." && s !== "..") && (tail.length > 1 || tail[0]!.includes("."))
			? `deliverables/${tail.join("/")}` : null;
		const artifactPath = params.get("path")?.trim() || subPath;
		const issueParam = params.get("issue") || (subPath && ISSUE_ID_RE.test(tail[0]!) ? tail[0]! : null);
		return { ...HOME_LOCATION, tab: "artifacts", artifactPath, artifactIssueId: artifactPath && issueParam || null, artifactRef: params.get("ref")?.trim() || null };
	}
	if (tab === "issue" || tab === "issues") {
		const issueId = decodeSegment(second);
		if (issueId && ISSUE_ID_RE.test(issueId)) return { ...HOME_LOCATION, issueId };
	}
	return HOME_LOCATION;
}

export function formatAppLocation(loc: AppLocation): string {
	switch (loc.tab) {
		case "chat":
		case "conversations": {
			const base = loc.actorId ? `/${loc.tab}/${encodeURIComponent(loc.actorId)}` : `/${loc.tab}`;
			return loc.chatIssueId ? `${base}?issue=${encodeURIComponent(loc.chatIssueId)}` : base;
		}
		case "board": return "/board";
		case "resources": return "/resources";
		case "artifacts": {
			const qs = [
				loc.artifactPath && `path=${encodeURIComponent(loc.artifactPath)}`,
				loc.artifactPath && loc.artifactIssueId && `issue=${encodeURIComponent(loc.artifactIssueId)}`,
				loc.artifactRef && `ref=${encodeURIComponent(loc.artifactRef)}`,
			].filter(Boolean).join("&");
			return qs ? `/artifacts?${qs}` : "/artifacts";
		}
		case "settings":
			return loc.spendWindow && loc.spendWindow !== "24h"
				? `/settings?window=${encodeURIComponent(loc.spendWindow)}`
				: "/settings";
		default:
			return loc.issueId ? `/issue/${encodeURIComponent(loc.issueId)}` : "/";
	}
}

export function readNavOrigin(state: unknown): NavOrigin {
	if (!state || typeof state !== "object") return {};
	const rec = state as Record<string, unknown>, out: NavOrigin = {};
	if (typeof rec.origin === "string" && rec.origin.startsWith("/")) out.origin = rec.origin;
	if (typeof rec.originLabel === "string") out.originLabel = rec.originLabel;
	if (Array.isArray(rec.list)) out.list = rec.list.filter((v): v is string => typeof v === "string");
	return out;
}

/** Human label for an origin path, used by the issue header back button. */
export function originLabelFor(path: string): string {
	if (path.startsWith("/board")) return "看板";
	if (path.startsWith("/resources")) return "资源";
	if (path.startsWith("/artifacts") || path.startsWith("/deliverables")) return "交付物";
	if (path.startsWith("/settings")) return "设置";
	if (path.startsWith("/conversations")) return "后台助手";
	if (path.startsWith("/chat")) return "主对话";
	if (path.startsWith("/issue/") || path.startsWith("/issues/")) return "上一张工单";
	return "总览";
}

type RouteLeaveGuard = (next: AppLocation | null, current: AppLocation, proceed?: () => void) => string | boolean | null;
const routeLeaveGuards = new Set<RouteLeaveGuard>();
export const registerRouteLeaveGuard = (guard: RouteLeaveGuard) => { routeLeaveGuards.add(guard); return () => { routeLeaveGuards.delete(guard); }; };
export function confirmRouteLeave(next: AppLocation | null, current: AppLocation, proceed?: () => void): boolean {
	for (const g of routeLeaveGuards) { const r = g(next, current, proceed); if (r === false || (typeof r === "string" && typeof window !== "undefined" && typeof window.confirm === "function" && !window.confirm(r))) return false; }
	return true;
}
