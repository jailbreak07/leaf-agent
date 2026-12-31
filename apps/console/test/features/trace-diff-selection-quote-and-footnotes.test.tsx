// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { WireActor, WireArtifactTab, WireMessage } from "@/core/protocol/types.ts";
import { clearDraft, draftKeyForIssue, readDraft, writeDraft } from "@/core/state/drafts.ts";
import type { TurnTrace } from "@/core/state/turn-trace.ts";
import type { IssueDiffFileEntry, IssueDiffPatchResult, IssueDiffReviewSummary } from "@/data/issue-diff.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { MessageRow } from "@/features/chat/MessageRow.tsx";
import { IssueCodeDiffPanel } from "@/features/issue/IssueCodeDiffPanel.tsx";
import { TurnTraceBlock } from "@/ui/feedback/TurnTraceBlock.tsx";
import { flush, flushMicrotasks, flushUntil } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue, makeStore } from "../helpers/fixtures.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ConversationsPage } from "@/features/conversations/ConversationsPage.tsx";
import { MemoryAndTimers } from "@/features/settings/MemoryAndTimers.tsx";
import { SpendQuotaView } from "@/features/settings/SpendQuotaView.tsx";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { createRoot, type Root } from "react-dom/client";

describe("Error step auto-expand and trace/diff selection quoting", () => {
	const T0 = 1_760_000_000_000;

	function selectNodeText(node: Node, startOffset = 0, endOffset?: number): void {
		const sel = window.getSelection()!;
		const textLen = node.textContent?.length ?? 0;
		sel.setBaseAndExtent(node, startOffset, node, endOffset ?? textLen);
		document.dispatchEvent(new Event("selectionchange"));
	}

	describe("Super Input P0-2 (error auto-expand + trace/diff selection quote)", () => {
		let dom: DomHarness;

		beforeEach(() => {
			localStorage.clear();
			window.getSelection()?.removeAllRanges();
			dom = createDomHarness();
		});

		afterEach(() => {
			window.getSelection()?.removeAllRanges();
			dom.unmount();
			vi.restoreAllMocks();
		});

		describe("P0-2: Error step auto-expansion & trace/diff selection direct quote", () => {
			it(
				"keeps running/settled turns calmly folded on intermediate errors, auto-expands only the last error step on failed turns, " +
					"and respects manual user collapse across updates",
				() => {
				const runningWithErr: TurnTrace = {
					id: "t-err", turnId: "t-err", issueId: null, live: true, status: "running",
					startedAt: T0, updatedAt: T0 + 3_000, latestSummary: null, streamedTokens: "",
					steps: [
						{ id: "s1", kind: "tool", toolName: "run_command", detail: "npm run lint",
							output: "WARN: minor lint\nERR 1", text: "npm run lint", status: "error", ts: T0, endTs: T0 + 1_000 },
						{ id: "s2", kind: "tool", toolName: "read_file", detail: "src/a.ts", output: "const a = 1;",
							text: "src/a.ts", status: "done", ts: T0 + 1_100, endTs: T0 + 1_400 },
						{ id: "s3", kind: "tool", toolName: "run_command", detail: "npm run test",
							output: "FAIL src/app.test.ts\nAssertionError: expected 200 to be 404", text: "npm run test",
								status: "error", ts: T0 + 1_500, endTs: T0 + 3_000 },
					],
				};

				// Running turn with intermediate tool error stays calmly folded to a single line
				dom.render(<TurnTraceBlock live trace={runningWithErr} rowKey="turn:t-err-live" actorId="root" />);
				expect(dom.container.querySelector("[data-turn-trace]")?.getAttribute("data-turn-trace-expanded")).toBe("false");

				// Settled turn with intermediate errors also stays calmly folded to a single line
				dom.render(<TurnTraceBlock live={false} hasAnswer trace={{ ...runningWithErr, live: false, status: "completed" }} rowKey="turn:t-err-settled" actorId="root" />);
				expect(dom.container.querySelector("[data-turn-trace]")?.getAttribute("data-turn-trace-expanded")).toBe("false");

				// Truly failed turn (phase === "failed") auto-expands ONLY the last error step (s3), never earlier error step (s1)
				const failedTrace: TurnTrace = { ...runningWithErr, live: false, status: "failed" };
				dom.render(<TurnTraceBlock live={false} trace={failedTrace} rowKey="turn:t-err" actorId="root" />);
				expect(dom.container.querySelector("[data-turn-trace]")?.getAttribute("data-turn-trace-expanded")).toBe("true");
				const cards = dom.container.querySelectorAll("[data-turn-trace-step-card]");
				expect(cards).toHaveLength(1);
				expect(cards[0]?.textContent).toContain("AssertionError: expected 200 to be 404");
				expect(cards[0]?.textContent).not.toContain("WARN: minor lint");

				// User manually collapses step s3 -> subsequent update on same turn must NOT force it back open
				const stepToggles = dom.container.querySelectorAll<HTMLButtonElement>("[data-turn-trace-step-toggle]");
				act(() => stepToggles[2]!.click());
				expect(dom.container.querySelectorAll("[data-turn-trace-step-card]")).toHaveLength(0);

				dom.render(<TurnTraceBlock live={false} trace={{ ...failedTrace, updatedAt: T0 + 4_000 }}
					rowKey="turn:t-err" actorId="root" />);
				expect(dom.container.querySelectorAll("[data-turn-trace-step-card]")).toHaveLength(0);

				// User manually collapses outer trace -> subsequent update must NOT force outer trace back open
				act(() => dom.container.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")!.click());
				expect(dom.container.querySelector("[data-turn-trace]")?.getAttribute("data-turn-trace-expanded")).toBe("false");
				dom.render(<TurnTraceBlock live={false} trace={{ ...failedTrace, updatedAt: T0 + 5_000 }}
					rowKey="turn:t-err" actorId="root" />);
				expect(dom.container.querySelector("[data-turn-trace]")?.getAttribute("data-turn-trace-expanded")).toBe("false");
			});

			it("quotes selected stderr lines from inside TurnTraceBlock via MessageRow / ChatPane selection闭环", () => {
				const trace: TurnTrace = {
					id: "t-q", turnId: "t-q", issueId: "I5198", live: false, status: "completed",
					startedAt: T0, updatedAt: T0 + 2_000, latestSummary: null, streamedTokens: "",
					steps: [{
						id: "step-err", kind: "tool", toolName: "run_command", detail: "cargo test",
						output: "panicked at src/lib.rs:42:5:\nindex out of bounds: the len is 3 but the index is 5",
						text: "cargo test", status: "error", ts: T0, endTs: T0 + 2_000,
					}],
				};
				const message: WireMessage = {
					id: "inbox:88", seq: 88, threadId: "issue:I5198", issueId: "I5198",
					role: "assistant", senderId: "agent1", senderName: "Leaf Agent",
					text: "单测运行遇到了越界错误，请确认边界处理策略。", createdAt: T0 + 2_500,
					meta: { turnId: "t-q" },
				};
				const store = makeStore({
					actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: T0 }],
					openIssues: [makeIssue({ id: "I5198", updatedAt: T0 })],
				});
				const onQuote = vi.fn();

				dom.render(<MessageRow store={store} message={message} turnTrace={trace} onQuoteMessage={onQuote} />);
				const link = dom.container.querySelector<HTMLAnchorElement>("[data-message-trace]")!;
				expect(Object.fromEntries(new URL(link.href).searchParams)).toMatchObject({
					messageId: message.id, turn: trace.turnId, actor: message.senderId, issue: message.issueId,
				});
				// Settled turn starts calmly folded; user expands trace + step to debug and quote stderr lines
				expect(dom.container.querySelector("[data-turn-trace]")?.getAttribute("data-turn-trace-expanded")).toBe("false");
				act(() => dom.container.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")!.click());
				act(() => dom.container.querySelector<HTMLButtonElement>("[data-turn-trace-step-toggle]")!.click());
				const outPre = dom.container.querySelector<HTMLElement>("[data-turn-trace-output]")!;
				expect(outPre).not.toBeNull();
				const textNode = outPre.firstChild!;
				act(() => selectNodeText(textNode, 0, 28));

				const quoteSelBtn = dom.container.querySelector<HTMLButtonElement>("[data-quote-selection]")!;
				expect(quoteSelBtn).not.toBeNull();
				act(() => quoteSelBtn.click());

				expect(onQuote).toHaveBeenCalledTimes(1);
				expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({
					scopeKey: "issue:I5198",
					sourceMessageId: "inbox:88",
					excerpt: "panicked at src/lib.rs:42:5:",
				}));

				// Verify inside real ChatPane controlled MessageList: starts folded, expands to quote, collapses in 1 click
				const lane = new LiveLaneStore();
				act(() => {
					lane.push({ actorId: "agent1", turnId: "t-q", kind: "tool_start", toolName: "run_command",
						text: "cargo test", meta: { issueId: "I5198", callId: "c1" }, ts: T0 });
					lane.push({ actorId: "agent1", turnId: "t-q", kind: "tool_end", toolName: "run_command",
						text: "ECONNREFUSED 127.0.0.1:5432", exitCode: 1, meta: { issueId: "I5198", callId: "c1" }, ts: T0 + 500 });
					lane.push({ actorId: "agent1", turnId: "t-q", kind: "status", text: "completed", meta: {
						issueId: "I5198" }, ts: T0 + 600 });
					lane.flushNow();
				});
				dom.render(<ChatPane store={store} liveLane={lane} issueId="I5198" selectedIssue={makeIssue(
					{ id: "I5198" })} messages={[message]} />);
				expect(dom.container.querySelector("[data-turn-trace]")?.getAttribute("data-turn-trace-expanded")).toBe("false");
				act(() => dom.container.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")!.click());
				act(() => dom.container.querySelector<HTMLButtonElement>("[data-turn-trace-step-toggle]")!.click());
				const chatOut = dom.container.querySelector<HTMLElement>("[data-turn-trace-output]")!;
				expect(chatOut.textContent).toContain("ECONNREFUSED 127.0.0.1:5432");
				act(() => selectNodeText(chatOut.firstChild!, 0, 12));
				act(() => dom.container.querySelector<HTMLButtonElement>("[data-quote-selection]")!.click());
				expect(dom.container.querySelector("[data-quote-strip]")?.textContent).toContain("ECONNREFUSED");

				// Single click on controlled ChatPane trace header collapses it immediately
				act(() => dom.container.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")!.click());
				expect(dom.container.querySelector("[data-turn-trace]")?.getAttribute("data-turn-trace-expanded")).toBe("false");
			});

			it("quotes selected diff lines with file path from inline CodeDiffView inside IssueCodeDiffPanel into issue draft",
				async () => {
				const review: IssueDiffReviewSummary = {
					id: "rev-1", actorId: "w1", branch: "leaf/w1", base: "1111111aaaa", head: "2222222bbbb", target: "main",
					commits: 1, dirty: false,
					conflict: { state: "clean", target: "main", targetHead: "1111111", head: "2222222" },
					tests: { state: "passed", head: "2222222", checks: [] },
					totals: { files: 1, added: 2, deleted: 1 }, partial: false,
				};
				const files: IssueDiffFileEntry[] = [
					{ id: "f1", path: "apps/console/src/auth.ts", oldPath: null, status: "M", added: 2, deleted: 1, binary: false },
				];
				const patch: IssueDiffPatchResult = {
					head: "2222222bbbb",
					patch: "@@ -10,2 +10,3 @@\n-const timeout = 1000;\n+const timeout = 5000;\n+const retry = true;",
					truncated: false, reason: null,
				};
				const actors = new Map<string, WireActor>([["w1", { id: "w1", name: "Worker 1", kind: "worker",
					status: "idle", updatedAt: T0 }]]);
				const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
					const url = String(input);
					if (url === "/api/issues/I5198/diff") return jsonRes({ reviews: [review] });
					if (url === "/api/issues/I5198/diff?review=rev-1") return jsonRes({ ...review, files });
					if (url === "/api/issues/I5198/diff?review=rev-1&file=f1") return jsonRes(patch);
					return jsonRes({}, 404);
				}) as unknown as typeof fetch;

				const draftKey = draftKeyForIssue("I5198");
				clearDraft(draftKey);
				writeDraft(draftKey, "先记一句总体结论。");

				dom.render(<IssueCodeDiffPanel issueId="I5198" actorsMap={actors} fetchImpl={fetchImpl} />);
				await flushMicrotasks();

				act(() => dom.container.querySelector<HTMLButtonElement>("[data-code-diff-toggle]")!.click());
				await flushMicrotasks();

				act(() => dom.container.querySelector<HTMLButtonElement>('[data-diff-file="f1"]')!.click());
				await flushMicrotasks();

				expect(dom.container.querySelector("[data-code-diff-quote]")?.textContent).toContain("引用验收");
				expect(dom.container.querySelector("[data-code-diff-quote-selection]")).toBeNull();

				const addLine = dom.container.querySelector('[data-diff-line="add"] span:last-child')!;
				act(() => selectNodeText(addLine.firstChild!));

				expect(dom.container.querySelector("[data-code-diff-quote]")?.textContent).toContain("引用验收");
				expect(dom.container.querySelector("[data-code-diff-quote]")?.getAttribute("title")).toBe("将提交验收上下文加入工单草稿（不自动发送）");
				const inlineQuoteBtn = dom.container.querySelector<HTMLButtonElement>("[data-code-diff-quote-selection]")!;
				expect(inlineQuoteBtn).not.toBeNull();
				expect(inlineQuoteBtn.textContent).toContain("引用选中代码");

				act(() => inlineQuoteBtn.click());
				const updatedDraft = readDraft(draftKey);
				expect(updatedDraft).toContain("先记一句总体结论。");
				expect(updatedDraft).toContain("`apps/console/src/auth.ts`");
				expect(updatedDraft).toContain("```diff\n+const timeout = 5000;\n```");
				expect(dom.container.querySelector("[data-code-diff-quote]")?.textContent).toContain("引用验收");
				expect(dom.container.querySelector("[data-code-diff-quote-selection]")).toBeNull();
			});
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

describe("GFM footnote backrefs and standalone /artifacts guidance", () => {
	describe(
		"GFM footnote backref glyph, standalone /artifacts guidance, spend attribution layout, mobile " +
			"branch toggle, and MemoryAndTimers summary marker",
		() => {
		let container: HTMLDivElement;
		let root: Root;
		const origInnerWidth = window.innerWidth;

		beforeEach(() => {
			localStorage.clear();
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: origInnerWidth });
			localStorage.clear();
			vi.restoreAllMocks();
			vi.unstubAllGlobals();
		});

		it.each([false, true])(
			"replaces Unicode ↩ / FE0E footnote backref with an inline SVG icon while preserving repeated " +
				"<sup> indices (streaming=%s)",
				(streaming) => {
			const source = "首处引用[^1]与再次引用[^1]。\n\n[^1]: 这是脚注说明。";
			act(() => root.render(<MarkdownView source={source} streaming={streaming} />));

			const backs = [...container.querySelectorAll<HTMLAnchorElement>("a[data-footnote-backref]")];
			expect(backs).toHaveLength(2);
			for (const a of backs) {
				expect(a.textContent).not.toMatch(/[\u21a9\ufe0e]/);
				expect(a.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
				expect(a.getAttribute("href")).toMatch(/^#.*fnref-/);
				expect(a.getAttribute("aria-label")?.trim().length).toBeGreaterThan(0);
			}
			expect(backs[0]!.querySelector("sup")).toBeNull();
			expect(backs[1]!.querySelector("sup")?.textContent).toBe("2");
		});

		it(
			"uses the same quote guidance in the library and the side preview",
			async () => {
			const store = new SyncStore();
			const issue = makeIssue({ id: "I5099", title: "交互报告验证", status: "doing" });
			store.hydrate(makeBootstrap({ openIssues: [issue] }));

			const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url.includes("/api/artifacts")) {
					return jsonRes({
						items: [{
							id: "art-1", path: "deliverables/I5099/report.html", name: "report.html", label: "交付方案报告",
							kind: "html", issueId: "I5099", issueTitle: issue.title, issueStatus: "doing", projectId: null,
								updatedAt: Date.now(),
						}],
					});
				}
				if (url.includes("/api/deliverables/")) {
					return new Response("<!doctype html><html><body><h1>报告</h1></body></html>", { status: 200,
						headers: { "content-type": "text/html; charset=utf-8" } });
				}
				return jsonRes({ ok: true });
			}) as unknown as typeof fetch;

			act(() => {
				root.render(
					<ArtifactsLibraryPage
						selectedPath="deliverables/I5099/report.html"
						selectedIssueId="I5099"
						store={store}
						cache={new ColdCache()}
						fetchImpl={fetchImpl}
						onHtmlDraft={vi.fn(() => ({ ok: true as const }))}
					/>,
				);
			});
			const hint = () => container.querySelector("[data-artifact-actions] [data-artifact-quote-hint]")?.textContent;
			await flushUntil(() => !!hint());
			expect(hint()).toBe("点卡片或划选正文可引用批注");

			// The side chat dock has no composer below the preview.
			const tab: WireArtifactTab = { id: "t-side", kind: "html", label: "report.html",
				path: "deliverables/I5099/report.html" };
			act(() => {
				root.render(
					<ArtifactViewer
						tab={tab}
						issueId="I5099"
						cache={new ColdCache()}
						fetchImpl={fetchImpl}
						onHtmlDraft={vi.fn(() => ({ ok: true as const }))}
					/>,
				);
			});
			await flush();
			expect(hint()).toBe("点卡片或划选正文可引用批注");
		});

		it("keeps SpendQuotaView attribution badge and amount pinned in a right-aligned column when long issue titles wrap",
			async () => {
			const store = new SyncStore();
			const longTitle = "Markdown 脚注回跳显示缺字豆腐块、交付物库顶栏写死提示、花费归因换行碎裂与手机端分支冗余折叠钮四项综合修复";
			store.hydrate(makeBootstrap({ openIssues: [makeIssue({ id: "I5099", title: longTitle, status: "doing" })] }));

			const fetchImpl = vi.fn(async () => jsonRes({
				window: "24h",
				totalUsd: 11.05,
				billedUsd: 11.05,
				billedCostCents: 1105,
				pools: [],
				breakdown: [],
				destinations: [],
				byIssue: [{ issueId: "I5099", billedCostCents: 1105, turnCount: 12, inputTokens: 80_000,
					outputTokens: 12_000, billingMode: "billed" }],
			})) as unknown as typeof fetch;

			act(() => root.render(<SpendQuotaView timeWindow="24h" cache={new ColdCache()} store={store}
				fetchImpl={fetchImpl} />));
			await flushUntil(() => !!container.querySelector('[data-spend-issue-row="I5099"]'));

			const issueRow = container.querySelector<HTMLElement>('[data-spend-issue-row="I5099"]')!;
			const headerRow = issueRow.firstElementChild as HTMLElement;
			const headerTokens = headerRow.className.split(/\s+/);
			expect(headerTokens).not.toContain("flex-wrap");
			expect(headerTokens).toContain("items-start");
			expect(headerTokens).toContain("justify-between");

			const titleEl = headerRow.children[0] as HTMLElement;
			const trailingEl = headerRow.children[1] as HTMLElement;
			expect(titleEl.textContent).toContain("I5099");
			expect(titleEl.className.split(/\s+/)).toContain("flex-1");
			expect(titleEl.className.split(/\s+/)).not.toContain("flex-auto");

			expect(trailingEl.className.split(/\s+/)).toContain("shrink-0");
			expect(trailingEl.textContent).toContain("实付");
			expect(trailingEl.textContent).toContain("$11.05");
		});

		it(
			"keeps mobile back button md:hidden while preserving the conversation list toggle on mobile " +
				"branch conversations (updated by )",
			() => {
			Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
			const store = new SyncStore();
			const worker: WireActor = { id: "worker-1", name: "布局修复助手", kind: "worker", status: "running",
				parentId: "root", issueId: "I5099", updatedAt: Date.now() };
			store.hydrate(makeBootstrap({
				actors: [
					{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: Date.now() },
					worker,
				],
				openIssues: [makeIssue({ id: "I5099", title: "移动端顶栏清理" })],
			}));
			vi.stubGlobal("fetch", vi.fn(async () => jsonRes({ entries: [], truncated: false })));

			act(() => {
				root.render(
					<ConversationsPage
						actorId="worker-1"
						onSelectActor={() => {}}
						onOpenIssue={() => {}}
						onBack={() => {}}
						store={store}
						renderConversation={(ctx) => (
							<BranchConversation
								actor={ctx.actor}
								issues={ctx.issues}
								headerLeading={ctx.headerLeading}
								headerTrailing={ctx.headerTrailing}
								onBack={ctx.onBack}
								store={store}
							/>
						)}
					/>,
				);
			});

			const backBtn = container.querySelector<HTMLButtonElement>('[data-branch-conversation="worker-1"] [data-chat-back]');
			const toggleBtn = container.querySelector<HTMLButtonElement>(
				'[data-branch-conversation="worker-1"] [data-chat-toggle-tree]');
			expect(backBtn?.className.split(/\s+/)).toContain("md:hidden");
			expect(toggleBtn?.className.split(/\s+/)).not.toContain("max-md:hidden");
		});

		it("hides native browser disclosure markers on MemoryAndTimers summaries and renders unified right-aligned chevrons",
			() => {
			act(() => root.render(<MemoryAndTimers cardCls="rounded-xl border" fetchImpl={vi.fn()} />));

			const details = [...container.querySelectorAll("details")];
			expect(details).toHaveLength(2);
			for (const el of details) {
				expect(el.className.split(/\s+/)).toContain("group");
				const summary = el.querySelector("summary")!;
				const tokens = summary.className.split(/\s+/);
				expect(tokens).toContain("list-none");
				expect(tokens).toContain("[&::-webkit-details-marker]:hidden");
				expect(tokens).toContain("flex");
				expect(tokens).toContain("justify-between");
				const svgs = [...summary.querySelectorAll("svg")];
				expect(svgs).toHaveLength(2);
				expect(svgs[0]!.getAttribute("class") ?? "").not.toContain("mx-2");
				expect(svgs[1]!.getAttribute("class") ?? "").toContain("group-open:rotate-90");
			}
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
