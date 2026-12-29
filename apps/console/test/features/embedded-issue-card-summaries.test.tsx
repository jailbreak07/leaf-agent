// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatRefLabel, stripMarkdown } from "@/core/markdown/refs.ts";
import type { BootstrapResponse, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { extractArtifactDocTitle, formatArtifactShortPath } from "@/core/state/issue-artifacts.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { loadTextArtifact } from "@/features/artifacts/artifact-loader.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { makeBootstrap } from "../helpers/fixtures.ts";

const NOW = 1_760_000_000_000;

function makeStore(openIssues: WireIssueSummary[] = [], recentMessages: WireMessage[] = []): SyncStore {
	const store = new SyncStore();
	const payload: BootstrapResponse = makeBootstrap({
		epoch: "ep-i4174",
		serverTime: NOW,
		build: "test-i4174",
		actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW }],
		openIssues,
		recentMessages,
		onboardingDone: true,
	});
	store.hydrate(payload);
	return store;
}

describe("Embedded issue card summaries and deliverable attachment card titles", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		localStorage.clear();
		coldCache.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		coldCache.clear();
	});

	describe("Main-chat embedded issue cards strip Markdown syntax and internal references", () => {
		it(
			"sanitizes headings, bold/italic, backticks, links, wiki embeds, truncated syntax, and " +
				"inbox:agent1:* refs in stripMarkdown",
			() => {
			expect(
				stripMarkdown("## 目标与完成态（根据 I0101 方案 `A + B` 完成调整，`inbox:agent1:12`）\n\n### 1. 受控 Namespace 10 天免费试用期"),
			).toBe("目标与完成态（根据 I0101 方案 A + B 完成调整） 受控 Namespace 10 天免费试用期");

			expect(
				stripMarkdown(
					"已按源码级深度重写 Codex 持续模式：\n" +
						"\n" +
						"1. **还原 Codex 5 大机制**：*斜体*与 [报告](https://example.com/r) 及 ![[deliverables/I3635/" +
						"report.html]]"),
			).toBe("已按源码级深度重写 Codex 持续模式： 还原 Codex 5 大机制：斜体与 报告 及 report.html");

			// 80-char truncated markdown & internal refs never leak raw syntax
			expect(stripMarkdown("## **核心结论**：查看 [设计稿](https://example.com/long-url")).toBe("核心结论：查看 设计稿");
			expect(stripMarkdown("最新材料见 ![[deliverables/I4067/conflict-and-compact")).toBe("最新材料见");
			expect(stripMarkdown("最新材料见 ![[deliverables/I4067/conflict.md|合并分析")).toBe("最新材料见 合并分析");
			expect(stripMarkdown("附注（`inbox:agent1:12`）与 [[inbox:agent1:13]] 和 *未闭合斜体")).toBe("附注与 和 未闭合斜体");
			expect(stripMarkdown("## 标题\\n\\n**重点**（inbox:12）")).toBe("标题 重点");
			expect(stripMarkdown("`inbox:agent1:12`")).toBe("");
			// left/both-ends truncated wiki-embeds and GFM footnote markers/definitions
			expect(stripMarkdown("…deliver/cutover-decision.html|多机切流方案对比确认]]，详见附录[^1]")).toBe("…多机切流方案对比确认，详见附录");
			expect(stripMarkdown("…deliver/cutover-decision.html|多机切流方…")).toBe("…多机切流方…");
			expect(stripMarkdown("最新材料见 ![[deliverables/I4067/conflict.md|合并分析]…")).toBe("最新材料见 合并分析…");
			expect(stripMarkdown("[^1]: 脚注说明\n正文参考[^1]与[^note-2]")).toBe("脚注说明 正文参考与");
		});

		it("renders clean plain-text single-line summaries on EmbeddedIssueCard in main chat (real cases)", () => {
			const issues: WireIssueSummary[] = [
				{
					id: "I3629",
					title: "桌面端 A+B 端到端实跑",
					state: "done",
					status: "done",
					priority: 1,
					updatedAt: NOW - 2_000,
					bodyPreview: "## 目标与完成态（根据 I0101 方案 `A + B` 完成调整，`inbox:agent1:12`）\n\n### 1. 受控 Namespace",
					hasArtifacts: false,
					artifactCount: 0,
					sources: [],
				},
				{
					id: "I3635",
					title: "Codex 持续模式源码级深拆",
					state: "doing",
					status: "doing",
					priority: 1,
					updatedAt: NOW - 1_000,
					bodyPreview: "1. **还原 Codex 5 大机制**：查看 [方案](https://example.com) 与 ![[deliverables/I3635/audit.md|深度审计]]",
					hasArtifacts: false,
					artifactCount: 0,
					sources: [],
				},
				{
					id: "I3636",
					title: "纯内部引用摘要工单",
					state: "todo",
					status: "todo",
					priority: 2,
					updatedAt: NOW - 500,
					bodyPreview: "`inbox:agent1:12`",
					hasArtifacts: false,
					artifactCount: 0,
					sources: [],
				},
			];
			const messages: WireMessage[] = [
				{
					id: "m-1",
					threadId: "main",
					role: "assistant",
					senderId: "agent1",
					senderName: "Master",
					text: "同步两张进展卡：\n\n![[I3629]]\n\n![[I3635]]\n\n![[I3636]]",
					createdAt: NOW,
				},
			];
			const store = makeStore(issues, messages);

			act(() => {
				root.render(<ChatPane store={store} issueId={null} messages={messages} />);
			});

			const card3629 = container.querySelector<HTMLButtonElement>('[data-issue-card="I3629"]');
			expect(card3629).not.toBeNull();
			expect(card3629?.textContent).toContain("目标与完成态（根据 I0101 方案 A + B 完成调整） 受控 Namespace");
			expect(card3629?.textContent).not.toContain("##");
			expect(card3629?.textContent).not.toContain("`");
			expect(card3629?.textContent).not.toContain("inbox:agent1:");

			const card3635 = container.querySelector<HTMLButtonElement>('[data-issue-card="I3635"]');
			expect(card3635).not.toBeNull();
			expect(card3635?.textContent).toContain("还原 Codex 5 大机制：查看 方案 与 深度审计");
			expect(card3635?.textContent).not.toContain("**");
			expect(card3635?.textContent).not.toContain("![[");
			expect(card3635?.textContent).not.toContain("https://example.com");

			const card3636 = container.querySelector<HTMLButtonElement>('[data-issue-card="I3636"]');
			expect(card3636).not.toBeNull();
			expect(card3636?.textContent).not.toContain("inbox:agent1:");
		});
	});

	describe(
		"Deliverable attachment cards support custom pipe titles, version disambiguation, and cached/store doc titles",
		() => {
		it("supports ![[path|显示标题]] pipe syntax in formatRefLabel and MarkdownView cards while keeping href/target intact",
			() => {
			expect(formatRefLabel("deliverables/I4067/conflict-and-compact-analysis-zh.md|合并要不要拉群，压缩后怎样接得上")).toBe(
				"合并要不要拉群，压缩后怎样接得上",
			);
			expect(formatArtifactShortPath("/workspace/LeafAgent/projects/Master/deliverables/I67/v2/report.md")).toBe(
				"deliverables/I67/v2/report.md",
			);

			const onRefClick = vi.fn();
			const source = [
				"![[deliverables/I4067/conflict-and-compact-analysis-zh.md|合并要不要拉群，压缩后怎样接得上]]",
				"![[deliverables/I4067/v1/report.md]]",
				"![[deliverables/I67/v2/report.md]]",
				"句中也可带自定义名 ![[deliverables/I4067/final-decision-report-zh.md|最终决策报告]]。",
			].join("\n\n");

			act(() => {
				root.render(<MarkdownView source={source} onRefClick={onRefClick} />);
			});

			const customCard = container.querySelector<HTMLElement>(
				'[data-ref-embed-card="deliverables/I4067/conflict-and-compact-analysis-zh.md"]')!;
			expect(customCard).not.toBeNull();
			const customBtn = customCard.querySelector<HTMLButtonElement>(
				'button[data-ref="deliverables/I4067/conflict-and-compact-analysis-zh.md"]')!;
			expect(customBtn.textContent).toContain("合并要不要拉群，压缩后怎样接得上");
			expect(customBtn.textContent).toContain("conflict-and-compact-analysis-zh.md");
			expect(customBtn.textContent).toContain("Markdown");
			expect(customBtn.getAttribute("title")).toContain("deliverables/I4067/conflict-and-compact-analysis-zh.md");
			expect(customCard.querySelector<HTMLAnchorElement>('[data-ref-action="open-tab"]')?.getAttribute("href")).toBe(
				`/api/deliverables/${encodeURIComponent(customBtn.dataset.ref!)}/1/page?standalone=1`,
			);

			// Unaliased multi-version files fall back to filename and show relative path in secondary metadata & tooltip
			const v1Btn = container.querySelector<HTMLButtonElement>('button[data-ref="deliverables/I4067/v1/report.md"]')!;
			const v2Btn = container.querySelector<HTMLButtonElement>('button[data-ref="deliverables/I67/v2/report.md"]')!;
			expect(v1Btn.textContent).toContain("report.md");
			expect(v1Btn.textContent).toContain("deliverables/I4067/v1/report.md");
			expect(v2Btn.textContent).toContain("deliverables/I67/v2/report.md");
			expect(v1Btn.getAttribute("title")).toContain("deliverables/I4067/v1/report.md");
			expect(v2Btn.getAttribute("title")).toContain("deliverables/I67/v2/report.md");

			// Inline chip with custom alias keeps target path & clickable ref intact
			const inlineChip = container.querySelector<HTMLAnchorElement>(
				'a[data-ref="deliverables/I4067/final-decision-report-zh.md"][data-ref-chip="file"]')!;
			expect(inlineChip.textContent).toBe("最终决策报告");
			expect(inlineChip.getAttribute("title")).toContain("deliverables/I4067/final-decision-report-zh.md");

			act(() => {
				customBtn.click();
				inlineChip.click();
			});
			expect(onRefClick).toHaveBeenNthCalledWith(1, "deliverables/I4067/conflict-and-compact-analysis-zh.md");
			expect(onRefClick).toHaveBeenNthCalledWith(2, "deliverables/I4067/final-decision-report-zh.md");
		});

		it("extracts Markdown H1, frontmatter title, and HTML title/h1 cleanly while skipping fenced code comments", () => {
			expect(extractArtifactDocTitle("```bash\n# not a heading\n```\n\n# 合并要不要拉群，Master 压缩后怎样接得上\n正文")).toBe(
				"合并要不要拉群，Master 压缩后怎样接得上",
			);
			expect(extractArtifactDocTitle("---\ntitle: \"多代理协作调研（中文）\"\n---\n无一级标题正文")).toBe("多代理协作调研（中文）");
			expect(extractArtifactDocTitle(
				"<!doctype html><html><head><title>可视化对比报告</title></head><body><h1>忽略</h1></body></html>", "html")).toBe(
				"可视化对比报告",
			);
		});

		it(
			"promotes store artifact metadata titles and cached Markdown H1 titles in IssueDetailPane " +
				"replies (real scenario) without changing href/target",
			async () => {
			const cache = new ColdCache();
			const path1 = "deliverables/I4067/multi-agent-squad-research-zh.md";
			const path2 = "deliverables/I4067/final-decision-report-zh.md";
			const path3 = "deliverables/I4067/conflict-and-compact-analysis-zh.md";

			const issue4067: WireIssueSummary = {
				id: "I4067",
				title: "多代理协作与压缩交接调研",
				state: "doing",
				status: "doing",
				priority: 2,
				updatedAt: NOW,
				hasArtifacts: true,
				artifactCount: 3,
				artifactTabs: [
					{
						id: "tab-1",
						kind: "md",
						label: "多代理协作编队调研（中文）",
						path: `/workspace/LeafAgent/projects/Master/${path1}`,
					},
					{
						id: "tab-2",
						kind: "md",
						label: "final-decision-report-zh.md",
						title: "最终方向拍板报告",
						path: `/workspace/LeafAgent/projects/Master/${path2}`,
					},
				],
				sources: [],
			};
			const store = makeStore([issue4067]);

			const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/api/issues/I4067")) {
					return new Response(
						JSON.stringify({
							...issue4067,
							body: "请依次审阅三份材料。",
							replies: [
								{ id: "87608", threadId: "I4067", role: "assistant", senderId: "agent1", text: `![[${path1}]]`,
									createdAt: NOW - 3_000 },
								{ id: "87699", threadId: "I4067", role: "assistant", senderId: "agent1", text: `![[${path2}]]`,
									createdAt: NOW - 2_000 },
								{ id: "87741", threadId: "I4067", role: "assistant", senderId: "agent1", text: `![[${path3}]]`,
									createdAt: NOW - 1_000 },
							],
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				if (url.includes(encodeURIComponent(path3))) {
					return new Response("# 合并要不要拉群，Master 压缩后怎样接得上\n\n详细对比正文。", {
						status: 200,
						headers: { "content-type": "text/markdown; charset=utf-8" },
					});
				}
				return new Response("not found", { status: 404 });
			}) as unknown as typeof fetch;

			const onOpenArtifacts = vi.fn();
			await act(async () => {
				root.render(
					<IssueDetailPane
						issueId="I4067"
						store={store}
						cache={cache}
						fetchImpl={fetchImpl}
						showReplies
						onOpenArtifacts={onOpenArtifacts}
					/>,
				);
				await Promise.resolve();
				await Promise.resolve();
			});

			// Card 1 (store label) & Card 2 (store title) immediately promote readable Chinese titles & demote English filenames
			const card1 = container.querySelector<HTMLElement>(`[data-ref-embed-card="${path1}"]`)!;
			const card2 = container.querySelector<HTMLElement>(`[data-ref-embed-card="${path2}"]`)!;
			const card3 = container.querySelector<HTMLElement>(`[data-ref-embed-card="${path3}"]`)!;
			expect(card1.textContent).toContain("多代理协作编队调研（中文）");
			expect(card1.textContent).toContain("multi-agent-squad-research-zh.md");
			expect(card2.textContent).toContain("最终方向拍板报告");
			expect(card2.textContent).toContain("final-decision-report-zh.md");
			// Card 3 starts with English filename fallback before cache load
			expect(card3.textContent).toContain("conflict-and-compact-analysis-zh.md");
			expect(card3.querySelector<HTMLAnchorElement>('[data-ref-action="open-tab"]')?.getAttribute("href")).toBe(
				`/api/deliverables/${encodeURIComponent(path3)}/1/page?standalone=1&issueId=${issue4067.id}`,
			);

			// Once file 3 is loaded into ColdCache (e.g. opened/prefetched), card 3 reactively promotes its Markdown H1 title
			await act(async () => {
				await loadTextArtifact({ id: `path:${path3}`, kind: "md", label: "conflict-and-compact-analysis-zh.md",
					path: path3 }, { cache, fetchImpl });
			});
			expect(card3.textContent).toContain("合并要不要拉群，Master 压缩后怎样接得上");
			expect(card3.textContent).toContain("conflict-and-compact-analysis-zh.md");
			expect(card3.querySelector<HTMLAnchorElement>('[data-ref-action="open-tab"]')?.getAttribute("href")).toBe(
				`/api/deliverables/${encodeURIComponent(path3)}/1/page?standalone=1&issueId=${issue4067.id}`,
			);

			// Clicking card 3 opens the exact target path with the resolved readable title
			act(() => {
				card3.querySelector<HTMLButtonElement>('[data-ref-action="open-pane"]')?.click();
			});
			expect(onOpenArtifacts).toHaveBeenCalledWith([
				expect.objectContaining({
					path: path3,
					label: "合并要不要拉群，Master 压缩后怎样接得上",
				}),
			]);
		});

		it(
			"resolves store artifact titles in main-chat MessageRow attachment cards and lets explicit ![[path|alias]] override",
			() => {
			const relPath = "deliverables/I4067/final-decision-report-zh.md";
			const store = makeStore(
				[
					{
						id: "I4067",
						title: "多代理协作调研",
						state: "doing",
						status: "doing",
						priority: 2,
						updatedAt: NOW,
						hasArtifacts: true,
						artifactCount: 1,
						artifactTabs: [
							{
								id: "tab-final",
								kind: "md",
								label: "最终决策报告",
								path: `/workspace/LeafAgent/projects/Master/${relPath}`,
							},
						],
						sources: [],
					},
				],
			);
			const messages: WireMessage[] = [
				{
					id: "m-art-1",
					threadId: "main",
					role: "assistant",
					senderId: "agent1",
					text: `![[${relPath}]]\n\n![[${relPath}|手动指定优先标题]]`,
					createdAt: NOW,
				},
			];

			act(() => {
				root.render(<ChatPane store={store} issueId={null} messages={messages} />);
			});

			const cards = [...container.querySelectorAll<HTMLElement>(`[data-ref-embed-card="${relPath}"]`)];
			expect(cards).toHaveLength(2);
			expect(cards[0]?.textContent).toContain("最终决策报告");
			expect(cards[0]?.textContent).toContain("final-decision-report-zh.md");
			expect(cards[1]?.textContent).toContain("手动指定优先标题");
			expect(cards[1]?.textContent).toContain("final-decision-report-zh.md");
			expect(cards[1]?.textContent).not.toContain("最终决策报告");
		});
	});
});
