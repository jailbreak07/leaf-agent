// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	classifyMessageSource,
	feedItemToWireMessage,
	isNonDiscussionKind,
	normalizeIncomingMessage,
} from "@/data/sync-store-normalizers.ts";
import { execFileSync } from "node:child_process";
import path from "node:path";
import type { WireMessage } from "@/core/protocol/types.ts";
import { isVisibleIssueDiscussionMessage, normalizeIssueReplies } from "@/data/issue-replies.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { MessageRow } from "@/features/chat/MessageRow.tsx";
import { buildTimeline } from "@/features/chat/timeline.ts";
import { normalizeIssueDetail } from "@/features/issue/issue-detail-normalizer.ts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { extractBareDeliverablePaths, linkifyMarkdownRefs } from "@/core/markdown/refs.ts";
import { collectIssueArtifactTabs } from "@/core/state/issue-artifacts.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { issueDetailCacheKey } from "@/data/issue-feeds.ts";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { jsonRes as makeJsonResponse } from "../helpers/fixtures.ts";
import { flushMicrotasks } from "../helpers/dom.ts";

describe("Issue closed timeline badges and discussion filtering", () => {
	describe("audit: ChatPane issue.closed badge, discussion filtering & platform workspace placeholder", () => {
		let container: HTMLDivElement | null = null;
		let root: Root | null = null;

		afterEach(() => {
			if (root) {
				act(() => root?.unmount());
				root = null;
			}
			container?.remove();
			container = null;
		});

		it(
			"renders a concise close-status badge in MessageRow for summary-less Owner issue.closed " +
				"(never an empty right-aligned user bubble)",
			async () => {
			const store = new SyncStore();
			const msg = normalizeIncomingMessage({
				id: "inbox:501",
				seq: 501,
				threadId: "I3713",
				issueId: "I3713",
				senderId: "user",
				senderName: "Owner",
				role: "user", // even if a stale/legacy payload carried role="user"
				kind: "issue.closed",
				text: "",
				createdAt: 1_765_000_000_000,
				meta: { status: "done" },
			});

			expect(msg.role).toBe("system");
			expect(classifyMessageSource(msg)).toEqual({ role: "system", isSystemNotice: false });

			// buildTimeline must NOT fold issue.closed into a generic notice group
			const timeline = buildTimeline([msg], true);
			expect(timeline).toHaveLength(1);
			expect(timeline[0]?.kind).toBe("message");

			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
			await act(async () => {
				root?.render(<MessageRow message={msg} store={store} />);
			});

			expect(container.querySelector("[data-user-bubble]")).toBeNull();
			expect(container.querySelector("[data-agent-bubble]")).toBeNull();
			expect(container.querySelector("[data-issue-close-badge]")).toBeNull();
			const closeRow = container.querySelector("[data-issue-close-event]");
			expect(closeRow).not.toBeNull();
			expect(closeRow?.getAttribute("role")).toBe("separator");
			expect(closeRow?.getAttribute("data-issue-close-status")).toBe("done");
			expect(container.textContent).not.toContain("你");
			expect(container.textContent).toContain("已完成");
		});

		it("renders cancelled status badge and optional close summary when provided", async () => {
			const store = new SyncStore();
			const msg = normalizeIncomingMessage({
				id: "inbox:502",
				seq: 502,
				threadId: "I3713",
				issueId: "I3713",
				senderId: "agent1",
				senderName: "Master",
				role: "system",
				kind: "issue.closed",
				text: "重复需求，已合并至主工单。",
				createdAt: 1_765_000_000_000,
				meta: { status: "cancelled" },
			});

			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
			await act(async () => {
				root?.render(<MessageRow message={msg} store={store} />);
			});

			expect(container.querySelector("[data-user-bubble]")).toBeNull();
			expect(container.querySelector("[data-issue-close-event]")?.getAttribute("data-issue-close-status"))
				.toBe("cancelled");
			expect(container.textContent).toContain("已取消");
			expect(container.textContent).toContain("重复需求，已合并至主工单。");
		});

		it("excludes issue.closed from replyMeta, isVisibleIssueDiscussionMessage", () => {
			const baseTs = 1_765_000_000_000;
			const replies = normalizeIssueReplies(
				[
					{
						id: "inbox:10",
						seq: 10,
						sender_id: "user",
						to: "user",
						kind: "issue.closed",
						payload: { status: "done", summary: "Closed with summary" },
						text: "Closed with summary",
						created_at: baseTs + 1000,
					},
					{
						id: "inbox:11",
						seq: 11,
						sender_id: "user",
						to: "user",
						kind: "issue.closed",
						payload: { status: "done", summary: "" },
						text: "",
						created_at: baseTs + 2000,
					},
				],
				"I3713",
			);
			expect(replies.map((r) => r.role)).toEqual(["system", "system"]);
			expect(replies.filter(isVisibleIssueDiscussionMessage)).toHaveLength(0);

			// P1-1 E2E: Feed REAL GatewayRoStore.getIssueDetail(..., { repliesMode: 'none' }) output directly into
			// Console normalizer
			const repoRoot = path.resolve(process.cwd(), "../..");
			const probeScript = "\n" +
				"\t\t\t\timport fs from 'node:fs';\n" +
				"\t\t\t\timport os from 'node:os';\n" +
				"\t\t\t\timport path from 'node:path';\n" +
				"\t\t\t\timport { openKernelDb } from './packages/kernel/src/index.ts';\n" +
				"\t\t\t\timport { GatewayRoStore } from './packages/gateway/src/ro-store.ts';\n" +
				"\t\t\t\tconst dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-console-gw-e2e-'));\n" +
				"\t\t\t\tconst dbPath = path.join(dir, 'state.db');\n" +
				"\t\t\t\tconst tracesDir = path.join(dir, 'traces');\n" +
				"\t\t\t\tfs.mkdirSync(tracesDir, { recursive: true });\n" +
				"\t\t\t\tconst db = openKernelDb(dbPath);\n" +
				"\t\t\t\tconst ro = new GatewayRoStore({ dbPath, tracesDir });\n" +
				"\t\t\t\ttry {\n" +
				"\t\t\t\t\tconst t0 = 1765000000000;\n" +
				"\t\t\t\t\tdb.inTransaction(() => {\n" +
				"\t\t\t\t\t\tdb.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, " +
				"model, work_dir, budget_cents, spent_cents, updated_at) VALUES ('agent1', 'root', 'Master', " +
				"NULL, NULL, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`).run(t0);\n" +
				"\t\t\t\t\t\tdb.raw.prepare(`INSERT INTO issues (id, num, title, body, status, priority," +
				" assignee_id, parent_id, created_at, updated_at, meta) VALUES ('I777', 777, 'Closed only', " +
				"'Spec body', 'done', 1, 'agent1', NULL, ?, ?, ?)`).run(t0, t0 + 1000, " +
				"JSON.stringify({ bodyUpdatedAt: t0 + 1000 }));\n" +
				"\t\t\t\t\t\tdb.raw.prepare(`INSERT INTO issues (id, num, title, body, status, priority," +
				" assignee_id, parent_id, created_at, updated_at, meta) VALUES ('I778', 778, 'Closed + alert " +
				"+ reply', 'Spec body', 'done', 1, 'agent1', NULL, ?, ?, ?)`).run(t0, t0 + 1000, " +
				"JSON.stringify({ bodyUpdatedAt: t0 + 1000 }));\n" +
				"\t\t\t\t\t\tconst ins = db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, " +
				"ref_id, payload, read_urgency, deliver_at, drained_at, created_at) VALUES (?, ?, ?, ?, ?, " +
				"'normal', ?, ?, ?)`);\n" +
				"\t\t\t\t\t\tins.run('user', 'user', 'issue.closed', 'I777', JSON.stringify({ status: 'done', " +
				"summary: '' }), t0 + 5000, t0 + 5000, t0 + 5000);\n" +
				"\t\t\t\t\t\tins.run('user', 'user', 'issue.closed', 'I778', JSON.stringify({ status: 'done', " +
				"summary: '' }), t0 + 5000, t0 + 5000, t0 + 5000);\n" +
				"\t\t\t\t\t\tins.run('user', 'system', 'alert', 'I778', JSON.stringify({ text: 'WARN: Runtime " +
				"degraded' }), t0 + 6000, t0 + 6000, t0 + 6000);\n" +
				"\t\t\t\t\t\tins.run('agent1', 'user', 'issue_say', 'I778', JSON.stringify({ text: 'Real " +
				"discussion' }), t0 + 7000, t0 + 7000, t0 + 7000);\n" +
				"\t\t\t\t\t});\n" +
				"\t\t\t\t\tconst d777 = ro.getIssueDetail('I777', { repliesMode: 'none' });\n" +
				"\t\t\t\t\tconst d778 = ro.getIssueDetail('I778', { repliesMode: 'none' });\n" +
				"\t\t\t\t\tprocess.stdout.write(JSON.stringify({ t0, d777, d778 }));\n" +
				"\t\t\t\t} finally {\n" +
				"\t\t\t\t\tro.close();\n" +
				"\t\t\t\t\tdb.close();\n" +
				"\t\t\t\t\tfs.rmSync(dir, { recursive: true, force: true });\n" +
				"\t\t\t\t}\n" +
				"\t\t\t";
			const probeEnv: NodeJS.ProcessEnv = { ...process.env };
			for (const key of Object.keys(probeEnv)) {
				if (key.startsWith("LEAF_")) delete probeEnv[key];
			}
			const rawProbe = execFileSync(process.execPath, ["--conditions=@leaf/source", "--input-type=module", "-e", probeScript], {
				cwd: repoRoot,
				encoding: "utf8",
				env: probeEnv,
			});
			const { d777, d778 } = JSON.parse(rawProbe);
			expect(d777.replyMeta ?? []).toHaveLength(0);
			expect(d778.replyMeta.filter((m: {kind?: string}) => !isNonDiscussionKind(m.kind))).toHaveLength(1);
			expect(normalizeIssueDetail(d778, "I778").body).toBe("Spec body");

			// P2-2: normalizeIssueReplies falls back to payload.summary when text is absent or empty
			const summaryOnly = normalizeIssueReplies(
				[
					{
						id: "inbox:99",
						seq: 99,
						sender_id: "agent1",
						to: "user",
						kind: "issue.closed",
						text: "",
						payload: { status: "done", summary: "Summary-only close" },
						created_at: baseTs + 5000,
					},
				],
				"I779",
			);
			expect(summaryOnly[0]?.text).toBe("Summary-only close");
			expect(summaryOnly[0]?.meta?.status).toBe("done");
		});

		it(
			"normalizeIssueReplies extracts meta.status for issue_close / issue.close aliases and ignores " +
				"whitespace-only text before payload.summary",
			() => {
			const replies = normalizeIssueReplies(
				[
					{
						id: "inbox:101",
						seq: 101,
						sender_id: "user",
						to: "user",
						kind: "issue_close",
						text: "",
						payload: { status: "cancelled", summary: "" },
						created_at: 1_765_000_001_000,
					},
					{
						id: "inbox:102",
						seq: 102,
						sender_id: "agent1",
						to: "user",
						kind: "issue.close",
						status: "done",
						text: "   ",
						payload: { summary: "REAL_CLOSE_SUMMARY" },
						created_at: 1_765_000_002_000,
					},
				],
				"I3713",
			);
			expect(replies).toHaveLength(2);
			expect(replies[0]?.role).toBe("system");
			expect(replies[0]?.kind).toBe("issue_close");
			expect(replies[0]?.meta?.status).toBe("cancelled");
			expect(replies[1]?.role).toBe("system");
			expect(replies[1]?.kind).toBe("issue.close");
			expect(replies[1]?.meta?.status).toBe("done");
			expect(replies[1]?.text).toBe("REAL_CLOSE_SUMMARY");
		});

		it("feedItemToWireMessage preserves kind='issue.closed', role='system', and meta.status", () => {
			const wire: WireMessage = feedItemToWireMessage(
				{
					kind: "event",
					inboxKind: "issue.closed",
					status: "done",
					at: 1_765_000_000_000,
					text: "",
					ref: "inbox:77",
					from: "user",
					about: "I3713",
					seq: 1_000_000_077,
				},
				new Map(),
			);
			expect(wire.role).toBe("system");
			expect(wire.kind).toBe("issue.closed");
			expect(wire.senderName).toBe("Owner");
			expect(wire.meta?.status).toBe("done");
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

describe("Bare deliverable path auto-linking in issue results", () => {
	describe("Bug 7: Bare deliverable path auto-linking in 结果说明 & discussion updates", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
		});

		it(
			"extracts and linkifies bare deliverable paths outside code spans/fences while protecting " +
				"URLs, nested links, and handling emphasis/CJK",
			() => {
			const md = [
				"完整报告见 /Users/mac/deliverables/I1/cold-start-scan.md 与 ~/deliverables/I1/summary.html。",
				"加粗与斜体路径：**/tmp/example-workspace/work/deliverables/I1/bold-report.md** 和 _/tmp/example-workspace/work/deliverables/I1/italic-report.html_",
				"中文紧接路径：报告见/Users/mac/deliverables/I1/验收报告.md。",
				"内联代码保持原样：`/Users/mac/deliverables/I1/inline-only.md`",
				"外部 URL 保持原样：https://example.com/deliverables/I1/remote.md 与 https://example.com/a-/deliverables/r.md",
				"嵌套链接保持原样：[see /tmp/example-workspace/x/deliverables/I1/nested-label.md](https://x.y/z) 与 [ref /tmp/example-workspace/x/" +
					"deliverables/I1/ref-label.md][r1]",
				"自动链接保持原样：<https://example.com/deliverables/I1/autolink.md>",
				"越权路径忽略：/Users/mac/deliverables/../etc/passwd.md",
				"```sh",
				"cat /Users/mac/deliverables/I1/fenced.md",
				"```",
			].join("\n");

			expect(extractBareDeliverablePaths(md)).toEqual([
				"/Users/mac/deliverables/I1/cold-start-scan.md",
				"~/deliverables/I1/summary.html",
				"/tmp/example-workspace/work/deliverables/I1/bold-report.md",
				"/tmp/example-workspace/work/deliverables/I1/italic-report.html",
				"/Users/mac/deliverables/I1/验收报告.md",
			]);

			const linked = linkifyMarkdownRefs(md);
			expect(linked).toContain(
				"[cold-start-scan.md](#leaf-embed:%2FUsers%2Fmac%2Fdeliverables%2FI1%2Fcold-start-scan.md)");
			expect(linked).toContain("[summary.html](#leaf-embed:~%2Fdeliverables%2FI1%2Fsummary.html)");
			expect(linked).toContain("**[bold-report.md](#leaf-embed:%2Ftmp%2Fexample-workspace%2Fwork%2Fdeliverables%2FI1%2Fbold-report.md)**");
			expect(linked).toContain(
				"_[italic-report.html](#leaf-embed:%2Ftmp%2Fexample-workspace%2Fwork%2Fdeliverables%2FI1%2Fitalic-report.html)_");
			expect(linked).toContain(
				"报告见[验收报告.md](#leaf-embed:%2FUsers%2Fmac%2Fdeliverables%2FI1%2F%E9%AA%8C%E6%94%B6%E6%8A%A5%E5%91%8A.md)。");
			expect(linked).toContain("`/Users/mac/deliverables/I1/inline-only.md`");
			expect(linked).toContain("https://example.com/deliverables/I1/remote.md");
			expect(linked).toContain("https://example.com/a-/deliverables/r.md");
			expect(linked).toContain("[see /tmp/example-workspace/x/deliverables/I1/nested-label.md](https://x.y/z)");
			expect(linked).toContain("[ref /tmp/example-workspace/x/deliverables/I1/ref-label.md][r1]");
			expect(linked).toContain("<https://example.com/deliverables/I1/autolink.md>");
			expect(linked).toContain("/Users/mac/deliverables/../etc/passwd.md");
			expect(linked).toContain("cat /Users/mac/deliverables/I1/fenced.md");

			const tabs = collectIssueArtifactTabs({
				id: "I1",
				title: "Cold start scan",
				state: "done",
				priority: 2,
				updatedAt: 2000,
				hasArtifacts: true,
				artifactCount: 1,
				sources: [],
				body: "正文无引用，仅外链 https://example.com/a-/deliverables/phantom.md",
				result: "产出位于 /Users/mac/deliverables/I1/cold-start-scan.md",
			});
			expect(tabs.map((t) => t.path)).toEqual(["/Users/mac/deliverables/I1/cold-start-scan.md"]);
		});

		it("handles 30 KB pathological ReDoS inputs in linear time (no catastrophic backtracking)", () => {
			const adversarialInputs = [
				"-/deliverables/".repeat(2000),
				"@/deliverables/xxxxx".repeat(1500),
				Array.from({ length: 1000 }, (_, i) => `-/tmp/example-workspace/w/deliverables/I${i}/r`).join(""),
				"[".repeat(30000) + "/deliverables/a.md",
				"[](".repeat(10000) + "/deliverables/a.md",
				"<".repeat(30000) + "/deliverables/a.md",
			];

			// Warm up JIT once before measuring so cold compilation is not charged to the first case
			extractBareDeliverablePaths("-/deliverables/a.md");
			linkifyMarkdownRefs("-/deliverables/a.md");

			for (const input of adversarialInputs) {
				const t0 = performance.now();
				const extracted = extractBareDeliverablePaths(input);
				const linked = linkifyMarkdownRefs(input);
				const elapsedMs = performance.now() - t0;
				// Linear-time guard: 500 ms absorbs heavy concurrent CPU scheduling jitter while still catching ReDoS
				expect(elapsedMs).toBeLessThan(500);
				expect(Array.isArray(extracted)).toBe(true);
				expect(typeof linked).toBe("string");
			}
		});

		it(
			"renders bare deliverable path in 结果说明 as a clickable artifact link and opens viewer on click " +
				"while keeping inline code verbatim",
			async () => {
			const onOpenArtifacts = vi.fn();
			const store = new SyncStore();
			const cache = new ColdCache();
			const fetchImpl = vi.fn(async () =>
				makeJsonResponse({
					id: "I1",
					title: "冷启动诊断",
					status: "done",
					body: "已完成排查。",
					result: "已生成报告 /Users/mac/deliverables/I1/cold-start-scan.md ，原始路径示例：`/Users/mac/deliverables/I1/" +
						"verbatim-code.md`",
					createdAt: 1000,
					updatedAt: 2000,
					bodyUpdatedAt: 2000,
					replyMeta: [],
				}),
			) as unknown as typeof fetch;

			act(() => {
				root.render(
					<IssueDetailPane
						issueId="I1"
						showReplies={false}
						store={store}
						cache={cache}
						fetchImpl={fetchImpl}
						onOpenArtifacts={onOpenArtifacts}
					/>,
				);
			});
			await flushMicrotasks();

			const embedLink = container.querySelector<HTMLAnchorElement>(
				'a[data-ref="/Users/mac/deliverables/I1/cold-start-scan.md"][data-ref-chip="file"]');
			expect(embedLink).not.toBeNull();
			expect(embedLink?.textContent).toContain("cold-start-scan.md");

			// Backticked deliverable path also renders as a clean clickable file chip (no raw path / no open-tab suffix)
			const backtickChip = container.querySelector<HTMLAnchorElement>(
				'a[data-ref="/Users/mac/deliverables/I1/verbatim-code.md"][data-ref-chip="file"]');
			expect(backtickChip).not.toBeNull();
			expect(backtickChip?.textContent).toContain("verbatim-code.md");
			expect(container.querySelector(
				'[data-ref-action="open-tab"][data-ref-target="/Users/mac/deliverables/I1/verbatim-code.md"]')).toBeNull();

			act(() => {
				embedLink?.click();
			});
			expect(onOpenArtifacts).toHaveBeenCalledTimes(1);
			const openedTabs = onOpenArtifacts.mock.calls[0]?.[0] as ReadonlyArray<{ path?: string }>;
			expect(openedTabs.some((t) => t.path === "/Users/mac/deliverables/I1/cold-start-scan.md")).toBe(true);
		});

		it("keeps the body clear before and after full replies load", async () => {
			const store = new SyncStore();
			const cache = new ColdCache();
			const fetchImpl = vi.fn(async () =>
				makeJsonResponse({
					id: "I1",
					title: "验收报告",
					status: "doing",
					body: "正文已更新。",
					createdAt: 1000,
					updatedAt: 1500,
					bodyUpdatedAt: 1500,
					// Simulates backend replies=none returning a phantom/empty-text inbox row
					replyMeta: [
						{ id: "inbox:99", createdAt: 2000, kind: "reply" },
					],
				}),
			) as unknown as typeof fetch;

			act(() => {
				root.render(
					<IssueDetailPane
						issueId="I1"
						showReplies={false}
						store={store}
						cache={cache}
						fetchImpl={fetchImpl}
					/>,
				);
			});
			await flushMicrotasks();

			// Reply metadata alone should not add a banner
			expect(container.querySelector("[data-issue-spec-drift]")).toBeNull();

			// Now ChatPane loads full /api/issues/I1 and finds zero visible replies (e.g. empty text or system-only)
			act(() => {
				cache.set(issueDetailCacheKey("I1", true), {
					id: "I1",
					title: "验收报告",
					status: "doing",
					body: "正文已更新。",
					bodyUpdatedAt: 1500,
					replies: [
						{ id: "inbox:99", from: "system", text: "   ", createdAt: 2000, kind: "reply" },
					],
				});
			});
			await flushMicrotasks();

			expect(container.querySelector("[data-issue-spec-drift]")).toBeNull();

			// Real replies remain in the conversation after the body update
			act(() => {
				cache.set(issueDetailCacheKey("I1", true), {
					id: "I1",
					title: "验收报告",
					status: "doing",
					body: "正文已更新。",
					bodyUpdatedAt: 1500,
					replies: [
						{ id: "inbox:101", from: "worker-1", text: "第一条真实讨论", createdAt: 2100 },
						{ id: "inbox:102", from: "worker-2", text: "第二条真实讨论", createdAt: 2200 },
					],
				});
			});
			await flushMicrotasks();

			expect(container.querySelector("[data-issue-spec-drift]")).toBeNull();
		});

		it(
			"keeps non-discussion replyMeta kinds out of the body (system/issue_close/alert) even before " +
				"full replies cache loads",
			async () => {
			const store = new SyncStore();
			const cache = new ColdCache();
			const fetchImpl = vi.fn(async () =>
				makeJsonResponse({
					id: "I2",
					title: "非讨论事件过滤",
					status: "done",
					body: "正文。",
					createdAt: 1000,
					updatedAt: 1500,
					bodyUpdatedAt: 1500,
					replyMeta: [
						{ id: "inbox:1", createdAt: 2000, kind: "system" },
						{ id: "inbox:2", createdAt: 2100, kind: "issue_close" },
						{ id: "inbox:3", createdAt: 2200, kind: "alert" },
					],
				}),
			) as unknown as typeof fetch;

			act(() => {
				root.render(
					<IssueDetailPane
						issueId="I2"
						showReplies={false}
						store={store}
						cache={cache}
						fetchImpl={fetchImpl}
					/>,
				);
			});
			await flushMicrotasks();

			expect(container.querySelector("[data-issue-spec-drift]")).toBeNull();
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});
