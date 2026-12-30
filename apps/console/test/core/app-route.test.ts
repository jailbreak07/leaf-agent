import { describe, expect, it } from "vitest";
import {
	formatAppLocation,
	HOME_LOCATION,
	originLabelFor,
	parseAppLocation,
} from "@/core/state/app-route.ts";

describe("app-route", () => {
	it.each(["/chat/root", "/chat/agent1", "/chat/master"])("keeps %s in main chat", (path) => {
		expect(parseAppLocation(path)).toEqual({ location: { ...HOME_LOCATION, tab: "chat" }, canonical: "/chat" });
	});

	it("opens issue links in the workbench while preserving explicit worker conversations", () => {
		for (const path of ["/chat?issue=I4597", "/chat/root?issue=I4597"]) {
			expect(parseAppLocation(path)).toEqual({ location: { ...HOME_LOCATION, issueId: "I4597" }, canonical: "/issue/I4597" });
		}
		expect(parseAppLocation("/chat/worker-1").location.actorId).toBe("worker-1");
	});

	it("parses canonical /issue/:id without redirect", () => {
		const res = parseAppLocation("/issue/I3510");
		expect(res.location).toEqual({ ...HOME_LOCATION, issueId: "I3510" });
		expect(res.canonical).toBeNull();
		expect(formatAppLocation(res.location)).toBe("/issue/I3510");
	});

	it("resolves the legacy hash issue deep link and redirects it to the canonical path", () => {
		expect(parseAppLocation("/#issue=I3510")).toEqual({
			location: { ...HOME_LOCATION, issueId: "I3510" },
			canonical: "/issue/I3510",
		});
		expect(parseAppLocation("/", "", "#issue=I3511").location).toEqual({ ...HOME_LOCATION, issueId: "I3511" });
	});

	it("consumes the one-shot workspace hand-off and removes it from the canonical browser URL", () => {
		const res = parseAppLocation("/?workspace=%2Ftmp%2Fproject");
		expect(res.workspaceDir).toBe("/tmp/project");
		expect(res.location).toEqual(HOME_LOCATION);
		expect(res.canonical).toBe("/");
	});

	it("resolves legacy plural /issues/:id and redirects canonically to /issue/:id", () => {
		const res = parseAppLocation("/issues/I3510");
		expect(res.location).toEqual({ ...HOME_LOCATION, issueId: "I3510" });
		expect(res.canonical).toBe("/issue/I3510");

		const trailingSlash = parseAppLocation("/issues/I3510/");
		expect(trailingSlash.location).toEqual({ ...HOME_LOCATION, issueId: "I3510" });
		expect(trailingSlash.canonical).toBe("/issue/I3510");
	});

	it("falls back to home for invalid /issues/:id segments", () => {
		expect(parseAppLocation("/issues")).toEqual({
			location: HOME_LOCATION,
			canonical: "/",
		});
		expect(parseAppLocation("/issues/not-an-issue")).toEqual({
			location: HOME_LOCATION,
			canonical: "/",
		});
	});

	it("treats /issues/:id as an issue origin and /chat as 主对话 in originLabelFor", () => {
		expect(originLabelFor("/issue/I3510")).toBe("上一张工单");
		expect(originLabelFor("/issues/I3510")).toBe("上一张工单");
		expect(originLabelFor("/chat")).toBe("主对话");
	});

	it("maps /deliverables and its subpaths to /artifacts instead of resetting to home", () => {
		expect(parseAppLocation("/deliverables")).toEqual({
			location: { ...HOME_LOCATION, tab: "artifacts" },
			canonical: "/artifacts",
		});
		expect(parseAppLocation("/deliverables/")).toEqual({
			location: { ...HOME_LOCATION, tab: "artifacts" },
			canonical: "/artifacts",
		});
		expect(parseAppLocation("/deliverables?path=deliverables/I101/report.html&issue=I101&ref=deliverables/I102/b.html")).toEqual({
			location: {
				...HOME_LOCATION,
				tab: "artifacts",
				artifactPath: "deliverables/I101/report.html",
				artifactIssueId: "I101",
				artifactRef: "deliverables/I102/b.html",
			},
			canonical: "/artifacts?path=deliverables%2FI101%2Freport.html&issue=I101&ref=deliverables%2FI102%2Fb.html",
		});
		expect(parseAppLocation("/deliverables/I101/report.html")).toEqual({
			location: {
				...HOME_LOCATION,
				tab: "artifacts",
				artifactPath: "deliverables/I101/report.html",
				artifactIssueId: "I101",
			},
			canonical: "/artifacts?path=deliverables%2FI101%2Freport.html&issue=I101",
		});
		expect(parseAppLocation("/deliverables/I101")).toEqual({
			location: { ...HOME_LOCATION, tab: "artifacts" },
			canonical: "/artifacts",
		});
		expect(parseAppLocation("/deliverables/I101/../secret.txt")).toEqual({
			location: { ...HOME_LOCATION, tab: "artifacts" },
			canonical: "/artifacts",
		});
		expect(originLabelFor("/deliverables")).toBe("交付物");
		expect(originLabelFor("/deliverables/I101/report.html")).toBe("交付物");
	});
});
