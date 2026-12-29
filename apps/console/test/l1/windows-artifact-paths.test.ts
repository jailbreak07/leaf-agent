import { describe, expect, it } from "vitest";
import { classifyRefKind, formatRefLabel } from "@/core/markdown/refs.ts";
import { canonicalizeArtifactPath, collectIssueArtifactTabs } from "@/core/state/issue-artifacts.ts";

describe("Windows drive-letter artifact paths and non-mac local canonical host", () => {
	it(
		"preserves single-letter Windows drive prefixes (C:\\, C:/, D:\\, c:\\) without treating them as " +
			"remote host prefixes",
		() => {
		expect(canonicalizeArtifactPath("C:\\Users\\Alice\\work\\report.html")).toBe("C:/Users/Alice/work/report.html");
		expect(canonicalizeArtifactPath("c:/Users/Alice/work/report.html")).toBe("C:/Users/Alice/work/report.html");
		expect(canonicalizeArtifactPath("D:\\Projects\\demo\\summary.md?v=1#top")).toBe("D:/Projects/demo/summary.md");
		expect(canonicalizeArtifactPath("d:\\Projects\\demo\\summary.md")).toBe("D:/Projects/demo/summary.md");
	});

	it("canonicalizes Windows & POSIX LeafAgent paths and legacy mac:~/ paths to local:~/ while keeping remote hosts",
		() => {
		expect(canonicalizeArtifactPath("C:\\Users\\张三\\LeafAgent\\deliver\\report.html")).toBe(
			"local:~/LeafAgent/deliver/report.html",
		);
		expect(canonicalizeArtifactPath("~\\LeafAgent\\deliver\\report.html")).toBe(
			"local:~/LeafAgent/deliver/report.html",
		);
		expect(canonicalizeArtifactPath("mac:~/LeafAgent/deliver/report.html")).toBe(
			"local:~/LeafAgent/deliver/report.html",
		);
		expect(canonicalizeArtifactPath("remote-box:~/LeafAgent/deliver/report.html")).toBe(
			"remote-box:~/LeafAgent/deliver/report.html",
		);
	});

	it("splits Windows backslash paths cleanly in formatRefLabel and classifies drive/tilde paths as files", () => {
		expect(classifyRefKind("C:\\Users\\Alice\\Makefile")).toBe("file");
		expect(classifyRefKind("D:\\Projects\\demo\\report.html")).toBe("file");
		expect(classifyRefKind("~\\LeafAgent\\deliver\\brief.md")).toBe("file");
		expect(formatRefLabel("C:\\Users\\Alice\\deliverables\\report.html")).toBe("report.html");
		expect(formatRefLabel("D:\\Projects\\docs\\")).toBe("docs");
		expect(formatRefLabel("~\\LeafAgent\\deliver\\summary.md")).toBe("summary.md");
	});

	it("deduplicates mixed-case / mixed-slash Windows drive paths and legacy mac:~/ embeds in collectIssueArtifactTabs",
		() => {
		const tabs = collectIssueArtifactTabs({
			id: "I3727",
			title: "Windows artifact tabs",
			status: "doing",
			state: "in_progress",
			priority: 1,
			assigneeId: "user",
			updatedAt: 1_770_000_000_000,
			hasArtifacts: true,
			artifactCount: 0,
			artifactTabs: [],
			sources: [],
			body: [
				"![[D:\\Projects\\demo\\report.html]]",
				"![[d:/Projects/demo/report.html]]",
				"![[C:\\Users\\张三\\LeafAgent\\deliver\\brief.md]]",
				"![[mac:~/LeafAgent/deliver/brief.md]]",
			].join("\n"),
		});
		expect(tabs).toEqual([
			{
				id: "path:D:/Projects/demo/report.html",
				kind: "html",
				label: "report.html",
				path: "D:/Projects/demo/report.html",
			},
			{
				id: "path:local:~/LeafAgent/deliver/brief.md",
				kind: "md",
				label: "brief.md",
				path: "local:~/LeafAgent/deliver/brief.md",
			},
		]);
	});
});
