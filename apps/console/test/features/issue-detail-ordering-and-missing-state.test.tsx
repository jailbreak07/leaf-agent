// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { WorkbenchShell } from "@/features/workbench/WorkbenchShell.tsx";
import { makeBootstrap } from "../helpers/fixtures.ts";

describe("Closed issue result ordering and folded proposal", () => {
	const flushMicrotasks = async () => {
		for (let i = 0; i < 6; i += 1) {
			await act(async () => {
				await Promise.resolve();
			});
		}
	};

	function makeJsonResponse(data: unknown): Response {
		return new Response(JSON.stringify(data), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	}

	describe("IssueDetailPane closed ordering, folded proposal, duplicate card downgrade & stale attachment hint", () => {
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
			"renders result above body on closed issues, folds the original proposal, and surfaces " +
				"clickable unsynced reply artifacts",
			async () => {
			const store = new SyncStore();
			const cache = new ColdCache();
			const bodyUpdatedAt = 1_700_000_000_000;
			const onOpenArtifacts = vi.fn();

			const fetchImpl = vi.fn(async () =>
				makeJsonResponse({
					id: "I4172",
					title: "已结工单阶段错位验证",
					status: "done",
					body: "旧阶段评审正文。",
					result: "已完成全部改造并合入主干。",
					createdAt: bodyUpdatedAt - 60_000,
					updatedAt: bodyUpdatedAt + 600_000,
					bodyUpdatedAt,
					latestCloseAt: bodyUpdatedAt + 600_000,
					replyMeta: [
						{ id: "inbox:101", createdAt: bodyUpdatedAt + 120_000, role: "agent", kind: "report" },
						{ id: "inbox:102", createdAt: bodyUpdatedAt + 240_000, role: "user", kind: "user" },
					],
					unsyncedReplyArtifacts: [
						{
							id: "path:deliverables/I4172/final-v2.md",
							label: "final-v2.md",
							kind: "md",
							path: "deliverables/I4172/final-v2.md",
							replyId: "101",
							replyAt: bodyUpdatedAt + 120_000,
						},
					],
				}),
			) as unknown as typeof fetch;

			act(() => {
				root.render(
					<IssueDetailPane
						issueId="I4172"
						showReplies={false}
						store={store}
						cache={cache}
						fetchImpl={fetchImpl}
						onOpenArtifacts={onOpenArtifacts}
					/>,
				);
			});
			await flushMicrotasks();

			const resultEl = container.querySelector<HTMLElement>("[data-issue-result]");
			const bodyEl = container.querySelector<HTMLElement>("[data-issue-body]");
			expect(resultEl).not.toBeNull();
			expect(bodyEl).not.toBeNull();
			// Result section MUST precede the body section in DOM order.
			expect(resultEl!.compareDocumentPosition(bodyEl!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

			expect(container.querySelector("[data-issue-spec-drift]")).toBeNull();
			expect(bodyEl!.closest("details")).toBeNull();

			// Unsynced reply artifact chip is rendered and opens the artifact on click.
			const unsyncedBtn = container.querySelector<HTMLButtonElement>(
				'[data-unsynced-artifact="deliverables/I4172/final-v2.md"]');
			expect(unsyncedBtn).not.toBeNull();
			act(() => {
				unsyncedBtn!.click();
			});
			expect(onOpenArtifacts).toHaveBeenCalledTimes(1);
			expect(onOpenArtifacts.mock.calls[0]?.[0]?.[0]?.path).toBe("deliverables/I4172/final-v2.md");
		});

		it(
			"downgrades duplicate deliverable embeds in replies to compact single-line chips while " +
				"keeping reply-only embeds as full cards",
			async () => {
			const store = new SyncStore();
			const cache = new ColdCache();
			const bodyUpdatedAt = 1_700_000_000_000;
			const onOpenArtifacts = vi.fn();

			const fetchImpl = vi.fn(async () =>
				makeJsonResponse({
					id: "I4171",
					title: "正文与回复重复交付物降级",
					status: "doing",
					body: "请查看方案：\n\n![[deliverables/I4171/report.md]]\n",
					createdAt: bodyUpdatedAt - 60_000,
					updatedAt: bodyUpdatedAt + 120_000,
					bodyUpdatedAt,
					artifactTabs: [
						{
							id: "path:deliverables/I4171/report.md",
							label: "report.md",
							kind: "md",
							path: "deliverables/I4171/report.md",
							fileMtime: bodyUpdatedAt - 5 * 60 * 1000,
						},
					],
					replies: [
						{
							id: "inbox:201",
							from: "agent1",
							role: "agent",
							createdAt: bodyUpdatedAt + 60_000,
							text: "补充说明，再贴一次同路径：\n\n![[deliverables/I4171/report.md]]\n\n以及回复独有附件：\n\n![[deliverables/I4171/reply-only.md]]",
						},
					],
				}),
			) as unknown as typeof fetch;

			act(() => {
				root.render(
					<IssueDetailPane
						issueId="I4171"
						showReplies={true}
						store={store}
						cache={cache}
						fetchImpl={fetchImpl}
						onOpenArtifacts={onOpenArtifacts}
					/>,
				);
			});
			await flushMicrotasks();

			const bodySection = container.querySelector<HTMLElement>("[data-issue-body]")!;
			const repliesSection = container.querySelector<HTMLElement>("[data-issue-replies]")!;

			// Body renders the full preview card.
			expect(bodySection.querySelector('[data-ref-embed-card="deliverables/I4171/report.md"]')).not.toBeNull();
			// Reply downgrades the duplicate path to a compact chip (no full card).
			expect(repliesSection.querySelector('[data-ref-embed-card="deliverables/I4171/report.md"]')).toBeNull();
			const compactChip = repliesSection.querySelector<HTMLButtonElement>(
				'[data-ref-embed-compact="deliverables/I4171/report.md"] button');
			expect(compactChip).not.toBeNull();
			// Reply-only deliverable still renders as a full preview card.
			expect(repliesSection.querySelector('[data-ref-embed-card="deliverables/I4171/reply-only.md"]')).not.toBeNull();

			// Clicking the compact chip opens the deliverable.
			act(() => {
				compactChip!.click();
			});
			expect(onOpenArtifacts).toHaveBeenCalledTimes(1);
			expect(onOpenArtifacts.mock.calls[0]?.[0]?.[0]?.path).toBe("deliverables/I4171/report.md");
		});

		it(
			"marks attachments whose fileMtime is more than 30 minutes older than bodyUpdatedAt with a " +
				"lightweight staleness badge",
			async () => {
			const store = new SyncStore();
			const cache = new ColdCache();
			const bodyUpdatedAt = 1_700_005_000_000;

			const fetchImpl = vi.fn(async () =>
				makeJsonResponse({
					id: "I3727",
					title: "附件新鲜度提示",
					status: "doing",
					body: "旧快照：\n\n![[deliverables/I3727/old-snapshot.md]]\n\n近期附件：\n\n![[deliverables/I3727/fresh-snapshot.md]]\n",
					createdAt: bodyUpdatedAt - 3_600_000,
					updatedAt: bodyUpdatedAt,
					bodyUpdatedAt,
					artifactTabs: [
						{
							id: "path:deliverables/I3727/old-snapshot.md",
							label: "old-snapshot.md",
							kind: "md",
							path: "deliverables/I3727/old-snapshot.md",
							fileMtime: bodyUpdatedAt - 31 * 60 * 1000,
						},
						{
							id: "path:deliverables/I3727/fresh-snapshot.md",
							label: "fresh-snapshot.md",
							kind: "md",
							path: "deliverables/I3727/fresh-snapshot.md",
							fileMtime: bodyUpdatedAt - 10 * 60 * 1000,
						},
					],
				}),
			) as unknown as typeof fetch;

			act(() => {
				root.render(
					<IssueDetailPane
						issueId="I3727"
						showReplies={false}
						store={store}
						cache={cache}
						fetchImpl={fetchImpl}
					/>,
				);
			});
			await flushMicrotasks();

			const staleBadge = container.querySelector<HTMLElement>(
				'[data-ref-embed-stale="deliverables/I3727/old-snapshot.md"]');
			expect(staleBadge).not.toBeNull();
			expect(staleBadge?.textContent?.trim()).toBe("早于正文更新");
			expect(container.querySelector('[data-ref-embed-stale="deliverables/I3727/fresh-snapshot.md"]')).toBeNull();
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

describe("Missing issue empty state and Kanban assignee layout", () => {
	const flush = async (ticks = 6) => {
		for (let i = 0; i < ticks; i += 1) {
			await act(async () => {
				await Promise.resolve();
			});
		}
	};

	function makeNotFoundResponse(issueId: string) {
		return new Response(JSON.stringify({ ok: false, code: "NOT_FOUND", error: `Issue not found: ${issueId}` }), {
			status: 404,
			headers: { "content-type": "application/json" },
		});
	}

	describe("missing issue single empty state & kanban card assignee layout", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
			coldCache.clear();
		});

		afterEach(() => {
			act(() => {
				root.unmount();
			});
			container.remove();
			coldCache.clear();
			vi.restoreAllMocks();
			vi.unstubAllGlobals();
		});

		it.each([1024, 1280, 1440])(
			"renders a single error empty state without duplicate chat error or disabled composer at %ipx",
				async (viewportWidth) => {
			const store = new SyncStore();
			const onClose = vi.fn();
			const onOpenKanban = vi.fn();
			const fetchMock = vi.fn(async () => makeNotFoundResponse("I999999"));
			vi.stubGlobal("fetch", fetchMock);

			act(() => {
				root.render(
					<WorkbenchShell
						selectedIssueId="I999999"
						viewportWidth={viewportWidth}
						store={store}
						onOpenKanban={onOpenKanban}
						issueDetailPanel={(ctx) => (
							<IssueDetailPane
								issueId={ctx.selectedIssueId!}
								onClose={onClose}
								onOpenKanban={onOpenKanban}
								store={store}
								cache={coldCache}
								fetchImpl={fetchMock as unknown as typeof fetch}
							/>
						)}
						chatPanel={<div data-mock-chat-panel="">active chat</div>}
					/>,
				);
			});
			await flush();

			// Single empty state in main pane; zero right-hand chat pane, duplicate error, or disabled composer.
			const emptyStates = container.querySelectorAll('[data-issue-not-found="I999999"]');
			expect(emptyStates).toHaveLength(1);
			expect(container.querySelector('[data-pane="chat"]')).toBeNull();
			expect(container.querySelector("[data-issue-chat-unavailable]")).toBeNull();
			expect(container.querySelector("[data-unavailable-issue-composer]")).toBeNull();
			expect(container.querySelector("[data-mock-chat-panel]")).toBeNull();
			expect(container.querySelector("textarea")).toBeNull();
			expect(container.querySelector("[data-chat-overlay-toggle]")).toBeNull();
			expect(container.querySelector("[data-chat-reopen]")).toBeNull();
			expect(container.querySelector("[data-issue-title]")).toBeNull();

			// Grid collapses cleanly to 2 tracks (rail + full main stage).
			const shell = container.querySelector<HTMLElement>("[data-workbench-shell]")!;
			expect(shell.style.gridTemplateColumns.split(" ").filter(Boolean)).toHaveLength(
				3); // "<rail>px" + "minmax(0," + "1fr)"
			expect(shell.style.gridTemplateColumns).toMatch(/^\d+px minmax\(0(?:px)?, 1fr\)$/);

			// Action button semantics match their actual targets (no "返回总览" vs "前往主对话" split).
			const backBtn = container.querySelector<HTMLButtonElement>("[data-issue-not-found-back]");
			expect(backBtn?.textContent?.trim()).toBe("返回主对话");
			expect(container.querySelector('button[aria-label="返回主对话"]')).not.toBeNull();
			expect(container.textContent).not.toContain("返回总览");

			const boardBtn = container.querySelector<HTMLButtonElement>("[data-issue-not-found-board]");
			expect(boardBtn?.textContent?.trim()).toBe("打开看板");

			act(() => {
				backBtn!.click();
			});
			expect(onClose).toHaveBeenCalledTimes(1);

			act(() => {
				boardBtn!.click();
			});
			expect(onOpenKanban).toHaveBeenCalledTimes(1);
		});

		it(
			"avoids duplicate board CTA when opened from board, hides mobile tabs on 404, and suppresses modal footer composer",
			async () => {
			const store = new SyncStore();
			const cache = new ColdCache();
			const onClose = vi.fn();
			const onMobileBack = vi.fn();
			const onOpenKanban = vi.fn();
			const onMobileSegmentChange = vi.fn();
			const fetchImpl = vi.fn(async () => makeNotFoundResponse("I999999")) as unknown as typeof fetch;

			// 1. Opened from board: back CTA says "返回看板", no duplicate "打开看板"
			act(() => {
				root.render(
					<IssueDetailPane
						issueId="I999999"
						backLabel="看板"
						onClose={onClose}
						onOpenKanban={onOpenKanban}
						store={store}
						cache={cache}
						fetchImpl={fetchImpl}
					/>,
				);
			});
			await flush();
			expect(container.querySelector("[data-issue-not-found-back]")?.textContent?.trim()).toBe("返回看板");
			expect(container.querySelector("[data-issue-not-found-board]")).toBeNull();

			// 2. Mobile direct visit: says "返回待处理", hides mobile detail/chat segment tabs
			cache.clear();
			act(() => {
				root.render(
					<IssueDetailPane
						issueId="I999999"
						mobileMode
						mobileSegment="detail"
						onMobileSegmentChange={onMobileSegmentChange}
						onMobileBack={onMobileBack}
						onClose={onClose}
						store={store}
						cache={cache}
						fetchImpl={fetchImpl}
					/>,
				);
			});
			await flush();
			expect(container.querySelector("[data-mobile-issue-tabs]")).toBeNull();
			const mobileBackBtn = container.querySelector<HTMLButtonElement>("[data-issue-not-found-back]");
			expect(mobileBackBtn?.textContent?.trim()).toBe("返回待处理");
			act(() => {
				mobileBackBtn!.click();
			});
			expect(onMobileBack).toHaveBeenCalledTimes(1);

			// 3. Modal mode uses "关闭"
			cache.clear();
			act(() => {
				root.render(
					<IssueDetailPane
						issueId="I999999"
						variant="modal"
						onClose={onClose}
						store={store}
						cache={cache}
						fetchImpl={fetchImpl}
					/>,
				);
			});
			await flush();
			expect(container.querySelector("[data-issue-detail-pane] :is(input, textarea)")).toBeNull();
			expect(container.querySelector("[data-issue-not-found-back]")?.textContent?.trim()).toBe("关闭");
		});

		it("restores the chat pane when retrying a 404 issue succeeds", async () => {
			const store = new SyncStore();
			let fail = true;
			const fetchMock = vi.fn(async () => {
				if (fail) return makeNotFoundResponse("I999999");
				return new Response(
					JSON.stringify({ id: "I999999", title: "恢复后的工单", status: "open", state: "open", priority: 2,
						updatedAt: Date.now(), body: "正文" }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			});
			vi.stubGlobal("fetch", fetchMock);

			act(() => {
				root.render(
					<WorkbenchShell
						selectedIssueId="I999999"
						viewportWidth={1280}
						store={store}
						issueDetailPanel={(ctx) => (
							<IssueDetailPane
								issueId={ctx.selectedIssueId!}
								store={store}
								cache={coldCache}
								fetchImpl={fetchMock as unknown as typeof fetch}
							/>
						)}
						chatPanel={<div data-mock-chat-panel="">active chat</div>}
					/>,
				);
			});
			await flush();
			expect(container.querySelector("[data-mock-chat-panel]")).toBeNull();

			fail = false;
			act(() => {
				container.querySelector<HTMLButtonElement>("[data-issue-load-retry]")!.click();
			});
			await flush();

			expect(container.querySelector('[data-issue-not-found="I999999"]')).toBeNull();
			expect(container.querySelector("[data-issue-title]")?.textContent).toBe("恢复后的工单");
			expect(container.querySelector("[data-mock-chat-panel]")).not.toBeNull();
		});

		it(
			"keeps kanban card assignee tags non-shrinking inside a wrapping footer so 「未指派」 is not " +
				"crushed beside attachments and timestamp",
			() => {
			const store = new SyncStore();
			const now = Date.now();
			store.hydrate(makeBootstrap({
				actors: [
					{ id: "agent1", name: "Leaf", kind: "root", status: "idle", updatedAt: now },
					{ id: "agent2", name: "简报助手", kind: "worker", status: "idle", updatedAt: now },
				],
				openIssues: [
					{
						id: "I4855A",
						title: "未指派且带附件的进行中卡片",
						status: "doing",
						state: "open",
						priority: 2,
						updatedAt: now - 23 * 60_000,
						hasArtifacts: true,
						artifactCount: 2,
						sources: [],
					},
					{
						id: "I4855B",
						title: "已指派协作者且带附件的卡片",
						status: "doing",
						state: "open",
						priority: 1,
						assigneeId: "agent2",
						updatedAt: now - 45 * 60_000,
						hasArtifacts: true,
						artifactCount: 3,
						sources: [],
					},
				],
			}));

			act(() => {
				root.render(<KanbanBoard store={store} />);
			});

			const cardA = container.querySelector<HTMLElement>('[data-kanban-card-shell="I4855A"]');
			expect(cardA).not.toBeNull();
			const footerA = cardA!.querySelector<HTMLElement>("[data-kanban-card-footer]");
			expect(footerA).not.toBeNull();
			expect(footerA!.className).toContain("flex-wrap");

			const assigneeA = cardA!.querySelector<HTMLElement>("[data-kanban-assignee]");
			expect(assigneeA).not.toBeNull();
			expect(assigneeA!.textContent).toBe("未指派");
			expect(assigneeA!.className).toContain("shrink-0");
			expect(assigneeA!.className).toContain("max-w-full");

			const cardB = container.querySelector<HTMLElement>('[data-kanban-card-shell="I4855B"]');
			const assigneeB = cardB!.querySelector<HTMLElement>("[data-kanban-assignee]");
			expect(assigneeB?.textContent).toBe("简报助手");
			expect(assigneeB?.className).toContain("shrink-0");
			expect(cardA!.textContent).toContain("2");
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
