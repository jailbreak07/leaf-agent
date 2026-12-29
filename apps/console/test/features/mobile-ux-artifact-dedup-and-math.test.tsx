// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatRefLabel, parseLatexMath } from "@/core/markdown/index.ts";
import type { BootstrapResponse, WireIssueSummary } from "@/core/protocol/types.ts";
import { canonicalizeArtifactPath, inferFileArtifactKind } from "@/core/state/issue-artifacts.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { toggleIssueFlag } from "@/data/issue-approval.ts";
import { useRecentDoneIssues } from "@/data/issue-feeds.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { InboxRail, MobileNavBar, WorkbenchShell } from "@/features/workbench/index.ts";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { viewMemory } from "@/ui/view-memory.ts";
import { makeBootstrap as makeBootstrapBase, makeIssue } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 17, 6, 30, 0);

function makeBootstrap(openIssues: WireIssueSummary[], seq = 100): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-ux",
		seq,
		serverTime: NOW,
		actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
		openIssues,
		unreadCutoverAt: NOW - 3_600_000,
	});
}

describe("Console v4 Mobile UX, Deduplication, Feed Edge Cases, and Safe Math", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		viewMemory.inboxTab = "pending";
		viewMemory.scroll.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		act(() => root.unmount());
		container.remove();
	});

	it("deduplicates embedded file artifact from IssueDetail summary, hides raw server path, and uses mobile-aware CTA",
		async () => {
		const rawPath = "/workspace/LeafAgent/projects/Master/deliverables/signoff.html";
		const canonPath = "local:~/LeafAgent/projects/Master/deliverables/signoff.html";
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap([
				{
					id: "I7",
					title: "推荐式上下文目录拍板",
					status: "doing",
					state: "open",
					priority: 1,
					assigneeId: "user",
					updatedAt: NOW - 60_000,
					hasArtifacts: true,
					artifactCount: 1,
					artifactTabs: [{ id: "t-signoff", kind: "html", label: "signoff.html", path: canonPath,
						updatedAt: NOW - 120_000 }],
					sources: [],
				},
			]),
		);

		const cache = new ColdCache();
		const fetchImpl = vi.fn(async () =>
			new Response(
				JSON.stringify({
					id: "I7",
					title: "推荐式上下文目录拍板",
					status: "doing",
					priority: 1,
					body: `建库约 $0.15，默认先放新分身。\n\n![[${rawPath}]]`,
					artifactTabs: [{ id: "t-signoff", kind: "html", label: "signoff.html", path: canonPath,
						updatedAt: NOW - 120_000 }],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		) as unknown as typeof fetch;

		const onOpenArtifacts = vi.fn();
		await act(async () => {
			root.render(
				<IssueDetailPane
					issueId="I7"
					mobileMode
					store={store}
					cache={cache}
					fetchImpl={fetchImpl}
					onOpenArtifacts={onOpenArtifacts}
				/>,
			);
			await Promise.resolve();
			await Promise.resolve();
		});

		// Exactly 1 embedded card and NO duplicate summary section
		expect(container.querySelectorAll("[data-ref-embed-card]")).toHaveLength(1);
		expect(container.querySelector("[data-issue-artifacts-summary]")).toBeNull();
		// Never leaks raw server path or desktop "在中栏打开" on mobile
		expect(container.textContent).not.toContain("/workspace/");
		expect(container.textContent).not.toContain("在中栏打开");
		expect(container.textContent).toContain("signoff.html");
		expect(container.textContent).toContain("HTML");
		expect(container.querySelector('[data-ref-action="open-pane"]')?.textContent).toContain("打开预览");
		// Currency $0.15 preserved untouched
		expect(container.textContent).toContain("$0.15");
		expect(container.querySelector("math")).toBeNull();

		// Clicking embedded card opens the canonical artifact tab
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-ref-action="open-pane"]')?.click();
		});
		expect(onOpenArtifacts).toHaveBeenCalledWith([expect.objectContaining({ id: "t-signoff", path: canonPath })]);
	});

	it("renders ArtifactsLibraryPage as mobile master-detail flow with back button and zero raw path leak", async () => {
		const cache = new ColdCache();
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.startsWith("/api/artifacts")) {
				return new Response(
					JSON.stringify({
						items: [
							{
								id: "a1",
								path: "/workspace/LeafAgent/projects/Master/deliverables/report.md",
								name: "report.md",
								label: "report.md",
								kind: "md",
								issueId: "I3703",
								issueTitle: "Console v4 架构方案",
								issueStatus: "done",
								projectId: null,
								updatedAt: NOW - 300_000,
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response("# Report Body", { status: 200, headers: { "content-type": "text/markdown" } });
		}) as unknown as typeof fetch;

		const onMobilePreviewChange = vi.fn();
		await act(async () => {
			root.render(<ArtifactsLibraryPage cache={cache} fetchImpl={fetchImpl}
				onMobilePreviewChange={onMobilePreviewChange} onOpenIssue={() => {}} />);
			await Promise.resolve();
			await Promise.resolve();
		});

		const page = container.querySelector<HTMLElement>("[data-artifacts-library-page]")!;
		expect(page.getAttribute("data-mobile-preview")).toBe("list");
		expect(container.querySelector("[data-artifacts-library-preview]")?.className).toContain("max-md:hidden");
		expect(container.textContent).not.toContain("/workspace/");

		// Tap item -> switches to mobile fullscreen preview
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-artifact-library-item]")?.click();
			await Promise.resolve();
		});
		expect(page.getAttribute("data-mobile-preview")).toBe("open");
		expect(container.querySelector("[data-artifacts-library-list]")?.className).toContain("max-md:hidden");
		expect(onMobilePreviewChange).toHaveBeenLastCalledWith(true);

		// Tap Back -> returns to list
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-artifacts-mobile-back]")?.click();
		});
		expect(page.getAttribute("data-mobile-preview")).toBe("list");
		expect(onMobilePreviewChange).toHaveBeenLastCalledWith(false);
	});

	it("switches active single column on KanbanBoard mobile status pill tap and renders MobileNavBar tabs", () => {
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap([
				{ id: "I1", title: "待办单", status: "todo", state: "open", priority: 1, assigneeId: "user",
					ownerSignal: "needs_decision", openRequestCount: 1, updatedAt: NOW, hasArtifacts: false,
						artifactCount: 0, sources: [] },
				{ id: "I2", title: "进行中单", status: "doing", state: "in_progress", priority: 1, assigneeId: "agent1",
					updatedAt: NOW, hasArtifacts: false, artifactCount: 0, sources: [] },
			]),
		);
		seedOwnerRail(store, { pending: [makeOwnerRailItem({ id: "I1", title: "待办单", attentionKind: "needs_reply",
			openRequestCount: 1 })] });

		act(() => {
			root.render(<KanbanBoard store={store} />);
		});
		expect(container.querySelector("[data-kanban-root]")?.getAttribute("data-kanban-mobile-col")).toBe("todo");
		expect(container.querySelector('[data-kanban-column="doing"]')?.className).toContain("max-md:hidden");

		act(() => {
			container.querySelector<HTMLButtonElement>('[data-kanban-jump="doing"]')?.click();
		});
		expect(container.querySelector("[data-kanban-root]")?.getAttribute("data-kanban-mobile-col")).toBe("doing");
		expect(container.querySelector('[data-kanban-jump="doing"]')?.getAttribute("aria-selected")).toBe("true");
		expect(container.querySelector('[data-kanban-column="todo"]')?.className).toContain("max-md:hidden");
		expect(container.querySelector('[data-kanban-column="doing"]')?.className).not.toContain("max-md:hidden");

		const onSelectTab = vi.fn();
		act(() => {
			root.render(<MobileNavBar activeTab="board" onSelectTab={onSelectTab} store={store} />);
		});
		expect(container.querySelector('[data-mobile-nav-tab="board"]')?.getAttribute("aria-current")).toBe("page");
		expect(container.querySelector("[data-mobile-todo-count]")?.textContent).toBe("1");
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-mobile-nav-tab="chat"]')?.click();
		});
		expect(onSelectTab).toHaveBeenCalledWith("chat");
	});

	it(
		"checks reactive unflag on archived done issues & useRecentDoneIssues version/revalidate",
		async () => {
		localStorage.setItem("leaf.pref.flaggedIssues", JSON.stringify(["I901"]));
		const store = new SyncStore();
		store.hydrate(makeBootstrap([], 100));
		const cache = new ColdCache();
		let fetchCount = 0;
		const fetchMock = vi.fn(async () => {
			fetchCount += 1;
			return new Response(
				JSON.stringify({
					issues:
						fetchCount === 1
							? [{ id: "I901", title: "历史已完单", status: "done", state: "done", priority: 1, updatedAt: NOW - 5_000 }]
							: [
									{ id: "I902", title: "刚刚关闭单", status: "done", state: "done", priority: 1, updatedAt: NOW },
									{ id: "I901", title: "历史已完单", status: "done", state: "done", priority: 1, updatedAt: NOW - 5_000 },
								],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});
		vi.stubGlobal("fetch", fetchMock);

		// 1. Verify useRecentDoneIssues revalidates on hydrateGen bump WITHOUT clearing ColdCache
		let seen: readonly WireIssueSummary[] = [];
		function Probe() {
			seen = useRecentDoneIssues(store, cache, 30, true);
			return null;
		}
		await act(async () => {
			root.render(<Probe />);
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(seen.map((i) => i.id)).toEqual(["I901"]);
		// Remote row must NOT have a static baked `flagged: true` when server omitted `flagged`
		expect(seen[0]?.flagged).toBeUndefined();

		const open = makeIssue({ id: "I903", title: "未结单", state: "doing", status: "doing", updatedAt: NOW });
		let seq = 100;
		for (const priority of [1, 2, 0]) {
			await act(async () => { store.applyBatch([{ seq: ++seq, entityType: "issue", entityId: open.id,
				op: "upsert", payload: { ...open, priority } }]); });
		}
		expect(store.getIssueById(open.id)?.priority).toBe(0);
		expect(fetchCount).toBe(1);

		// Re-hydrate (reconnect) without coldCache.clear() -> version changes -> fetches fresh I902
		await act(async () => {
			store.hydrate(makeBootstrap([], 110));
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(fetchCount).toBeGreaterThanOrEqual(2);
		expect(seen.map((i) => i.id)).toEqual(["I902", "I901"]);

		// 2. Unflagging archived I901 immediately removes it from InboxRail 「标记」 tab
		await act(async () => {
			root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} />);
			await Promise.resolve();
		});
		await act(async () => {
			container.querySelector<HTMLButtonElement>('[data-inbox-tab="flag"]')?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(container.querySelector('[data-inbox-item="I901"]')).not.toBeNull();

		await act(async () => {
			await toggleIssueFlag("I901", false, { store });
			await Promise.resolve();
		});
		expect(container.querySelector('[data-inbox-item="I901"]')).toBeNull();
	});

	it(
		"renders safe Math/LaTeX ($$...$$, \\[...\\], \\(...\\)) while preserving currency ($0.15, $200, " +
			"$0) and code verbatim",
		() => {
		const md = [
			"费用对比：建库约 $0.15，月预算 $200，增量成本 $0（区间 $10 - $20 不应被解析）。",
			"行内公式：\\(\\alpha + \\beta \\neq \\gamma\\) 与 \\(x_i^2\\)。",
			"$$\n\\sum_{i=1}^{n} \\frac{1}{i^2} = \\frac{\\pi^2}{6}\n$$",
			"\\[\\sqrt{a^2 + b^2}\\]",
			"行内代码 `\\(a+b\\)` 与 `$$x^2$$` 保持原样。",
			"$$\\text{<script>alert(1)</script>}$$",
		].join("\n\n");

		act(() => {
			root.render(<MarkdownView source={md} />);
		});

		// Currency preserved verbatim
		expect(container.textContent).toContain("$0.15");
		expect(container.textContent).toContain("$200");
		expect(container.textContent).toContain("$0");
		expect(container.textContent).toContain("$10 - $20");

		// Inline & display math rendered via native MathML
		const inlineMath = container.querySelectorAll('[data-math="inline"] math');
		const displayMath = container.querySelectorAll('[data-math="display"] math');
		expect(inlineMath.length).toBe(2);
		expect(displayMath.length).toBe(3);
		expect(inlineMath[0]?.textContent).toContain("α");
		expect(inlineMath[0]?.textContent).toContain("≠");
		expect(container.querySelector("mfrac")).not.toBeNull();
		expect(container.querySelector("msqrt")).not.toBeNull();
		expect(container.querySelector("munderover")).not.toBeNull();

		// Code spans untouched
		const codes = [...container.querySelectorAll("code")].map((el) => el.textContent);
		expect(codes).toContain("\\(a+b\\)");
		expect(codes).toContain("$$x^2$$");

		// XSS payload inside LaTeX stays inert text
		expect(container.querySelector("script")).toBeNull();
	});

	it("[P0] bounds LaTeX parser recursion, depth, and AST node budget against adversarial DoS payloads", () => {
		const payloads = [
			`${"\\frac{1}{".repeat(3000)}${"}".repeat(3000)}`,
			"\\left".repeat(5000),
			`${"{".repeat(5000)}${"}".repeat(5000)}`,
			"\\begin{matrix}".repeat(2000),
			`\\frac{${"a+".repeat(1000)}1}{2}`,
		];
		for (const expr of payloads) {
			expect(() => parseLatexMath(expr)).not.toThrow();
			const ast = parseLatexMath(expr);
			expect(ast).toHaveLength(1);
			expect(ast[0]?.t).toBe("text");
		}
		expect(() => {
			act(() => {
				root.render(<MarkdownView source={`$$${"\\frac{1}{".repeat(3000)}${"}".repeat(3000)}$$\n\nStill alive.`} />);
			});
		}).not.toThrow();
		expect(container.textContent).toContain("Still alive.");
		expect(container.querySelector("math mtext")).not.toBeNull();
	});

	it(
		"[P1] preserves ], encodes ( ) in inline math links, protects \\ne/\\ni/\\nmid/\\nleq/\\ngeq/" +
			"\\nparallel/\\ncong/\\nsim, and handles nested \\begin{...}",
		() => {
		// Single-line string exercises normalizeEscapedNewlines convertSingle path!
		const singleLine =
			"区间 \\( x \\in [0, 1] \\)、\\( x \\in [0, 1) \\)、\\( x \\in (0, 1] \\) 与 \\(\\alpha \\ne \\beta \\nleq " +
				"\\gamma \\ngeq \\delta \\nmid n \\nparallel m \\ncong k \\nsim j \\ni z\\)。";
		act(() => {
			root.render(<MarkdownView source={singleLine} />);
		});
		const maths = [...container.querySelectorAll('[data-math="inline"] math')];
		expect(maths).toHaveLength(4);
		expect(maths[0]?.textContent).toContain("[0,1]");
		expect(maths[1]?.textContent).toContain("[0,1)");
		expect(maths[2]?.textContent).toContain("(0,1]");
		const symText = maths[3]?.textContent ?? "";
		for (const sym of ["≠", "≰", "≱", "∤", "∦", "≇", "≁", "∋"]) expect(symText).toContain(sym);
		expect(container.querySelector("a")).toBeNull();

		// Nested matrix environments match outer \end{pmatrix}
		act(() => {
			root.render(<MarkdownView
				source={"$$\\begin{pmatrix} a & \\begin{bmatrix} 1 \\\\ 2 \\end{bmatrix} \\\\ 3 & 4 \\end{pmatrix}$$"} />);
		});
		expect(container.querySelectorAll("mtable")).toHaveLength(2);
		expect(container.textContent).toContain("4");
	});

	it(
		"[P1] resets mobile Artifacts preview on external selectedPath -> null back navigation and " +
			"shows Back header when deep-link item is missing",
		async () => {
		const cache = new ColdCache();
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ items: [{ id: "other",
			label: "Other", name: "other.html", path: "other.html", issueId: "I1", kind: "html" }] }), {
				status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

		const onSelectPath = vi.fn();
		await act(async () => {
			root.render(<ArtifactsLibraryPage selectedPath="/missing/report.html" onSelectPath={onSelectPath}
				cache={cache} fetchImpl={fetchImpl} />);
			await Promise.resolve();
			await Promise.resolve();
		});
		const page = container.querySelector<HTMLElement>("[data-artifacts-library-page]")!;
		expect(page.getAttribute("data-mobile-preview")).toBe("open");
		// Missing item still renders mobile Back button so user is never trapped
		const backBtn = container.querySelector<HTMLButtonElement>("[data-artifacts-mobile-back]");
		expect(backBtn).not.toBeNull();
		expect(container.textContent).toContain("当前列表找不到这份交付物");

		// External popstate / browser back transitions selectedPath truthy -> null
		await act(async () => {
			root.render(<ArtifactsLibraryPage selectedPath={null} onSelectPath={onSelectPath} cache={cache}
				fetchImpl={fetchImpl} />);
			await Promise.resolve();
		});
		expect(page.getAttribute("data-mobile-preview")).toBe("list");
	});

	it(
		"[P1+P2] shares artifact canonicalization (./, ?query, #hash, decodeURIComponent), guards " +
			"trailing /, and passes mobileMode/meta to result & replies",
		async () => {
		expect(canonicalizeArtifactPath("./docs/spec.md?v=2#intro")).toBe("docs/spec.md");
		expect(canonicalizeArtifactPath("/workspace/LeafAgent/projects/a/sign%20off.html?v=1#top"))
			.toBe("local:~/LeafAgent/projects/a/sign off.html");
		expect(inferFileArtifactKind("deliver/report.html?v=2#sec")).toBe("html");
		expect(formatRefLabel("/workspace/docs/")).toBe("docs");

		const canonPath = "local:~/LeafAgent/projects/a/sign off.html";
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap([
				{
					id: "I8",
					title: "规范化路径与回复预览",
					status: "done",
					state: "done",
					priority: 1,
					assigneeId: "user",
					updatedAt: NOW - 10_000,
					hasArtifacts: true,
					artifactCount: 1,
					artifactTabs: [{ id: "t-so", kind: "html", label: "sign off.html", path: canonPath, updatedAt: NOW - 30_000 }],
					sources: [],
				},
			]),
		);

		const fetchImpl = vi.fn(async () =>
			new Response(
				JSON.stringify({
					id: "I8",
					title: "规范化路径与回复预览",
					status: "done",
					state: "done",
					priority: 1,
					body: "![[/workspace/LeafAgent/projects/a/sign%20off.html?v=2#sec]]",
					result: "![[/workspace/LeafAgent/projects/a/sign%20off.html]]",
					replies: [{ id: "r1", senderId: "agent1", role: "assistant",
						text: "![[/workspace/LeafAgent/projects/a/sign%20off.html]]", createdAt: NOW - 5_000 }],
					artifactTabs: [{ id: "t-so", kind: "html", label: "sign off.html", path: canonPath, updatedAt: NOW - 30_000 }],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		) as unknown as typeof fetch;

		await act(async () => {
			root.render(<IssueDetailPane issueId="I8" mobileMode showReplies store={store} cache={new ColdCache()}
				fetchImpl={fetchImpl} onOpenArtifacts={() => {}} />);
			await Promise.resolve();
			await Promise.resolve();
		});
		// Deduplicated from summary despite URL-encoding + ?query + #fragment
		expect(container.querySelector("[data-issue-artifacts-summary]")).toBeNull();
		// The result repeats the last reply. Only the body gets a full preview card.
		expect(container.querySelector("[data-issue-result]")).toBeNull();
		const openBtns = [...container.querySelectorAll('[data-ref-action="open-pane"]')];
		expect(openBtns).toHaveLength(1);
		for (const btn of openBtns) expect(btn.textContent).toContain("打开预览");
		expect(container.querySelectorAll('[data-issue-replies] [data-ref-embed-compact]')).toHaveLength(1);
		expect(container.textContent).not.toContain("在中栏打开");
		expect(container.textContent).not.toContain("/workspace/");
		const tabLink = container.querySelector<HTMLAnchorElement>('[data-ref-action="open-tab"]');
		expect(tabLink?.getAttribute("href")).toBe(
			"/api/deliverables/%2Fworkspace%2FLeafAgent%2Fprojects%2Fa%2Fsign%2520off.html/1/page?standalone=1&issueId=I8");
	});

	it(
		"[P2] keys useRecentDoneIssues by limit without unconditional revalidate and prevents mobile " +
			"Main Chat artifact blank screen",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap([], 200));
		const cache = new ColdCache();
		const urls: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				urls.push(String(input));
				return new Response(JSON.stringify({ issues: [{ id: "I910", title: "已完", status: "done",
					state: "done", priority: 1, updatedAt: NOW }] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}),
		);

		function DualProbe() {
			useRecentDoneIssues(store, cache, 30, true);
			useRecentDoneIssues(store, cache, 30, true);
			useRecentDoneIssues(store, cache, 10, true);
			return null;
		}
		await act(async () => {
			root.render(<DualProbe />);
			await Promise.resolve();
			await Promise.resolve();
		});
		// limit=30 deduplicates to 1 fetch; limit=10 gets its own cache key (total 2 fetches)
		expect(urls.filter((u) => u.includes("limit=30"))).toHaveLength(1);
		expect(urls.filter((u) => u.includes("limit=10"))).toHaveLength(1);

		// Mobile Main Chat (selectedIssueId=null) tapping a file ref opens artifacts pane cleanly (never blank main)
		let capturedOpenRef: ((ref: string) => void) | null = null;
		let capturedClose: (() => void) | null = null;
		act(() => {
			root.render(
				<WorkbenchShell
					store={store}
					viewportWidth={390}
					selectedIssueId={null}
					chatPanel={(ctx) => {
						capturedOpenRef = ctx.openRef;
						return <div data-test-mobile-chat="">Main Chat</div>;
					}}
					artifactsPanel={(ctx) => {
						capturedClose = ctx.closeAllArtifacts;
						return <div data-test-mobile-art="">{ctx.activeArtifactTab?.label}</div>;
					}}
				/>,
			);
		});
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-inbox-main-chat]")?.click();
		});
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("chat");
		act(() => {
			capturedOpenRef?.("/workspace/LeafAgent/deliver/demo.html");
		});
		const shell = container.querySelector<HTMLElement>("[data-workbench-shell]")!;
		expect(shell.getAttribute("data-compact-pane")).toBe("artifacts");
		expect(container.querySelector('[data-pane="artifacts"]')?.getAttribute("aria-hidden")).toBe("false");
		expect(container.querySelector('[data-pane="artifacts"]')?.className).not.toMatch(/(?:^|\s)hidden(?:\s|$)/);
		expect(container.querySelector("[data-test-mobile-art]")?.textContent).toContain("demo.html");

		act(() => {
			capturedClose?.();
		});
		expect(shell.getAttribute("data-compact-pane")).toBe("chat");
	});
});
