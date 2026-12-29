// @vitest-environment jsdom
import type { BootstrapResponse, WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import type { IssueDiffFileEntry, IssueDiffReviewSummary } from "@/data/issue-diff.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { IssueCodeDiffPanel } from "@/features/issue/IssueCodeDiffPanel.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { QuickDispatchModal } from "@/features/settings/QuickDispatchModal.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes } from "../helpers/fixtures.ts";
import { setFieldValue } from "../helpers/dom.ts";

const NOW = Date.UTC(2026, 11, 19, 9, 0, 0);

async function flush(times = 6): Promise<void> {
	for (let i = 0; i < times; i++) {
		await act(async () => { await new Promise((r) => setTimeout(r, 15)); });
	}
}

function makeIssue(id: string, title: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return {
		id, title, state: "todo", status: "todo", priority: 2, updatedAt: NOW - 1_000,
		hasArtifacts: false, artifactCount: 0, sources: [], ...overrides,
	};
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return {
		epoch: "ep-i4004", minSeq: 1, seq: 10, serverTime: NOW, build: "test",
		actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
		openIssues: [], issueDeps: [], recentMessages: [], unreadRepliesCount: 0,
		...overrides,
	};
}

function makeReview(overrides: Partial<IssueDiffReviewSummary> = {}): IssueDiffReviewSummary {
	return {
		id: "rev-1", actorId: "worker-1", branch: "leaf/w1", base: "1111111", head: "aaaaaaa", target: "main",
		commits: 1, dirty: false,
		conflict: { state: "unknown", target: "main", targetHead: "0000000", head: "aaaaaaa" },
		tests: { state: "unconfigured", head: "aaaaaaa", checks: [] },
		totals: { files: 4, added: 20, deleted: 5 }, partial: false, ...overrides,
	};
}

const ACTORS: ReadonlyMap<string, WireActor> = new Map([
	["worker-1", { id: "worker-1", name: "前端工程师", kind: "worker", status: "idle", updatedAt: 1 }],
	["worker-2", { id: "worker-2", name: "后端工程师", kind: "worker", status: "idle", updatedAt: 1 }],
]);

describe("Console UX regressions", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		window.localStorage.clear();
		coldCache.clear();
		if (typeof HTMLDialogElement !== "undefined") {
			HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute("open", ""); });
			HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute("open"); });
		}
		delete (globalThis as Record<string, unknown>).__TAURI__;
		delete (globalThis as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		delete (globalThis as Record<string, unknown>).__TAURI__;
		delete (globalThis as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it(
		"maps backend full-word & git single-letter file statuses to semantic tones/labels and " +
			"suppresses noisy unknown/unconfigured header badges",
		async () => {
		const revUnknown = makeReview({
			id: "rev-1",
			conflict: { state: "unknown", target: "main", targetHead: "000", head: "aaa" },
			tests: { state: "unconfigured", head: "aaa", checks: [] },
		});
		const revReal = makeReview({
			id: "rev-2", actorId: "worker-2", branch: "leaf/w2",
			conflict: { state: "conflicted", target: "main", targetHead: "000", head: "bbb" },
			tests: { state: "passed", head: "bbb", checks: [{ label: "vitest", exitCode: 0, finishedAt: NOW }] },
		});
		const fullWordFiles: IssueDiffFileEntry[] = [
			{ id: "f1", path: "src/add.ts", oldPath: null, status: "added", added: 10, deleted: 0, binary: false },
			{ id: "f2", path: "src/del.ts", oldPath: null, status: "deleted", added: 0, deleted: 8, binary: false },
			{ id: "f3", path: "src/ren.ts", oldPath: "src/old.ts", status: "renamed", added: 2, deleted: 2, binary: false },
			{ id: "f4", path: "src/cp.ts", oldPath: "src/src.ts", status: "copied", added: 5, deleted: 0, binary: false },
			{ id: "f5", path: "src/mod.ts", oldPath: null, status: "modified", added: 3, deleted: 1, binary: false },
			{ id: "f6", path: "src/type.ts", oldPath: null, status: "typechange", added: 1, deleted: 1, binary: false },
		];
		const letterFiles: IssueDiffFileEntry[] = [
			{ id: "g1", path: "src/a.ts", oldPath: null, status: "A", added: 1, deleted: 0, binary: false },
			{ id: "g2", path: "src/d.ts", oldPath: null, status: "D", added: 0, deleted: 1, binary: false },
			{ id: "g3", path: "src/r.ts", oldPath: "src/o.ts", status: "R", added: 1, deleted: 1, binary: false },
			{ id: "g4", path: "src/m.ts", oldPath: null, status: "M", added: 1, deleted: 1, binary: false },
		];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "/api/issues/I4004/diff") return jsonRes({ reviews: [revUnknown, revReal] });
			if (url === "/api/issues/I4004/diff?review=rev-1") return jsonRes({ ...revUnknown, files: fullWordFiles });
			if (url === "/api/issues/I4004/diff?review=rev-2") return jsonRes({ ...revReal, files: letterFiles });
			return jsonRes({}, 404);
		}) as unknown as typeof fetch;

		act(() => root.render(<IssueCodeDiffPanel issueId="I4004" actorsMap={ACTORS} fetchImpl={fetchImpl} />));
		await flush();

		// Collapsed header suppresses hardcoded unconfigured/unknown placeholder badges
		const toggle = container.querySelector<HTMLButtonElement>("[data-code-diff-toggle]")!;
		expect(toggle.querySelector("[data-diff-tests-state]")).toBeNull();
		expect(toggle.querySelector("[data-diff-conflict-state]")).toBeNull();

		// Expand rev-1 -> full-word backend statuses render semantic Chinese badges with green/red/blue/amber tones
		act(() => toggle.click());
		await flush();
		const statusBadge = (id: string) => container.querySelector<HTMLElement>(
			`[data-diff-file="${id}"] [data-diff-file-status]`)!;
		expect(statusBadge("f1").textContent).toBe("新增");
		expect(statusBadge("f1").className).toContain("bg-ok-surface");
		expect(statusBadge("f2").textContent).toBe("删除");
		expect(statusBadge("f2").className).toContain("bg-danger-surface");
		expect(statusBadge("f3").textContent).toBe("重命名");
		expect(statusBadge("f3").className).toContain("bg-info-surface");
		expect(statusBadge("f4").textContent).toBe("复制");
		expect(statusBadge("f4").className).toContain("bg-info-surface");
		expect(statusBadge("f5").textContent).toBe("修改");
		expect(statusBadge("f5").className).toContain("bg-well");
		expect(statusBadge("f6").textContent).toBe("类型变更");
		expect(statusBadge("f6").className).toContain("bg-warn-surface");

		// Switch to rev-2 with real test/conflict signals -> header shows real semantic badges & single-letter codes
		// still work
		act(() => container.querySelector<HTMLButtonElement>('[data-code-diff-review="rev-2"]')!.click());
		await flush();
		expect(toggle.querySelector('[data-diff-tests-state="passed"]')?.textContent).toBe("测试通过");
		expect(toggle.querySelector('[data-diff-conflict-state="conflicted"]')?.textContent).toBe("存在冲突");
		expect(statusBadge("g1").textContent).toBe("新增");
		expect(statusBadge("g1").className).toContain("bg-ok-surface");
		expect(statusBadge("g2").textContent).toBe("删除");
		expect(statusBadge("g2").className).toContain("bg-danger-surface");
		expect(statusBadge("g3").textContent).toBe("重命名");
		expect(statusBadge("g4").textContent).toBe("修改");
	});

	it(
		"keeps diff panel mounted with refreshing state during refresh & 409 recovery, and scopes " +
			"branch retry without clearing other branches",
		async () => {
		const rev1 = makeReview({ id: "rev-1", actorId: "worker-1", branch: "leaf/w1" });
		const rev2 = makeReview({ id: "rev-2", actorId: "worker-2", branch: "leaf/w2", head: "bbbbbbb" });
		let summaryCalls = 0;
		let rev1FilesCalls = 0;
		let rev1PatchCalls = 0;
		let rev2FilesCalls = 0;
		let resolveRefresh!: (r: Response) => void;
		let resolveStaleRefresh!: (r: Response) => void;
		let rev1ReturnStale = false;

		const fetchImpl = vi.fn((input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "/api/issues/I4005/diff") {
				summaryCalls += 1;
				if (summaryCalls === 1) return Promise.resolve(jsonRes({ reviews: [rev1, rev2] }));
				if (summaryCalls === 2) return new Promise<Response>((resolve) => { resolveRefresh = resolve; });
				return new Promise<Response>((resolve) => { resolveStaleRefresh = resolve; });
			}
			if (url === "/api/issues/I4005/diff?review=rev-1") {
				rev1FilesCalls += 1;
				if (rev1ReturnStale) {
					rev1ReturnStale = false;
					return Promise.resolve(jsonRes({ error: "STALE_SNAPSHOT", message: "stale" }, 409));
				}
				return Promise.resolve(jsonRes({ ...rev1, files: [{ id: "f1", path: "src/a.ts", oldPath: null,
					status: "modified", added: 3, deleted: 1, binary: false }] }));
			}
			if (url === "/api/issues/I4005/diff?review=rev-1&file=f1") {
				rev1PatchCalls += 1;
				return Promise.resolve(jsonRes({ head: rev1.head, patch: "+healthy rev1 patch", truncated: false, reason: null }));
			}
			if (url === "/api/issues/I4005/diff?review=rev-2") {
				rev2FilesCalls += 1;
				if (rev2FilesCalls === 1) return Promise.resolve(jsonRes({ error: "临时磁盘繁忙" }, 500));
				return Promise.resolve(jsonRes({ ...rev2, files: [{ id: "f2", path: "src/b.ts", oldPath: null,
					status: "added", added: 8, deleted: 0, binary: false }] }));
			}
			return Promise.resolve(jsonRes({}, 404));
		}) as unknown as typeof fetch;

		act(() => root.render(<IssueCodeDiffPanel issueId="I4005" actorsMap={ACTORS} fetchImpl={fetchImpl} />));
		await flush();

		// Expand and warm rev-1 files & patch cache
		act(() => container.querySelector<HTMLButtonElement>("[data-code-diff-toggle]")!.click());
		await flush();
		act(() => container.querySelector<HTMLButtonElement>('[data-diff-file="f1"]')!.click());
		await flush();
		expect(container.querySelector('[data-code-diff-patch="f1"]')?.textContent).toContain("+healthy rev1 patch");
		expect(rev1FilesCalls).toBe(1);
		expect(rev1PatchCalls).toBe(1);

		// Switch to rev-2 -> 500 error; clicking branch retry ONLY retries rev-2, never unmounts panel or clears rev-1 cache!
		act(() => container.querySelector<HTMLButtonElement>('[data-code-diff-review="rev-2"]')!.click());
		await flush();
		expect(container.querySelector("[data-code-diff-files-error]")?.textContent).toContain("临时磁盘繁忙");
		act(() => container.querySelector<HTMLButtonElement>("[data-code-diff-files-retry]")!.click());
		await flush();
		expect(summaryCalls).toBe(1); // Did NOT trigger full refresh!
		expect(rev2FilesCalls).toBe(2);
		expect(container.querySelector('[data-diff-file="f2"]')).not.toBeNull();

		// Switching back to rev-1 uses cached files & patch without re-fetching!
		act(() => container.querySelector<HTMLButtonElement>('[data-code-diff-review="rev-1"]')!.click());
		await flush();
		expect(rev1FilesCalls).toBe(1);
		act(() => container.querySelector<HTMLButtonElement>('[data-diff-file="f1"]')!.click());
		await flush();
		expect(rev1PatchCalls).toBe(1);
		expect(container.querySelector('[data-code-diff-patch="f1"]')?.textContent).toContain("+healthy rev1 patch");

		// Clicking header refresh keeps panel mounted with explicit refreshing status while in flight!
		act(() => container.querySelector<HTMLButtonElement>("[data-code-diff-refresh]")!.click());
		await flush(2);
		const panelDuringRefresh = container.querySelector<HTMLElement>("[data-issue-code-diff]");
		expect(panelDuringRefresh).not.toBeNull();
		expect(panelDuringRefresh?.getAttribute("data-code-diff-refreshing")).toBe("true");
		expect(container.querySelector("[data-code-diff-refresh-status]")?.textContent).toContain("刷新中");

		// Resolve refresh with 409 stale on next rev-1 files fetch, then verify 409 "刷新快照" ALSO stays mounted!
		rev1ReturnStale = true;
		resolveRefresh(jsonRes({ reviews: [rev1, rev2] }));
		await flush();
		expect(container.querySelector("[data-code-diff-stale]")).not.toBeNull();

		act(() => container.querySelector<HTMLButtonElement>("[data-code-diff-stale] button")!.click());
		await flush(2);
		expect(container.querySelector("[data-issue-code-diff]")).not.toBeNull();
		expect(container.querySelector("[data-issue-code-diff]")?.getAttribute("data-code-diff-refreshing")).toBe("true");

		resolveStaleRefresh(jsonRes({ reviews: [rev1, rev2] }));
		await flush();
		expect(container.querySelector("[data-code-diff-stale]")).toBeNull();
		expect(container.querySelector('[data-diff-file="f1"]')).not.toBeNull();
	});

	it(
		"forwards updatedAt from ArtifactsLibraryPage so in-place markdown, HTML, and image updates " +
			"invalidate cache and refresh preview",
		async () => {
		const store = new SyncStore();
		const cache = new ColdCache();
		store.hydrate(makeBootstrap({ openIssues: [makeIssue("I50", "原地更新交付物", { state: "doing",
			status: "doing", updatedAt: 1700000000000 })] }));

		let version = 1;
		let artifactsCalls = 0;
		let workFileCalls = 0;
		let htmlCalls = 0;
		let imgProbeCalls = 0;

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const ts = version === 1 ? 1700000000000 : 1700000600000;
			if (url.startsWith("/api/artifacts")) {
				artifactsCalls += 1;
				return jsonRes({
					items: [
						{ id: "a-md", path: "deliverables/I50/report.md", name: "report.md", label: "report.md",
							kind: "md", issueId: "I50", issueTitle: "原地更新交付物", issueStatus: "doing", projectId: null, updatedAt: ts },
						{ id: "a-html", path: "deliverables/I50/plan.html", name: "plan.html", label: "plan.html",
							kind: "html", issueId: "I50", issueTitle: "原地更新交付物", issueStatus: "doing", projectId: null, updatedAt: ts },
						{ id: "a-img", path: "deliverables/I50/chart.png", name: "chart.png", label: "chart.png",
							kind: "image", issueId: "I50", issueTitle: "原地更新交付物", issueStatus: "doing", projectId: null, updatedAt: ts },
					],
				});
			}
			if (url.startsWith("/api/work-file")) {
				workFileCalls += 1;
				return new Response(version === 1 ? "# 旧版报告 V1" : "# 新版报告 V2（已更新）", { status: 200, headers: {
					"content-type": "text/markdown", etag: `"v${version}"` } });
			}
			if (url.includes("plan.html") && url.includes("/page")) {
				htmlCalls += 1;
				return new Response(version === 1 ? "<!doctype html><html><body><h1>方案 V1</h1></body></html>"
					: "<!doctype html><html><body><h1>方案 V2</h1></body></html>", { status: 200, headers: {
						"content-type": "text/html" } });
			}
			if (url.includes("chart.png") && init?.method === "HEAD") {
				imgProbeCalls += 1;
				return new Response("", { status: 200 });
			}
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;

		act(() => root.render(<ArtifactsLibraryPage cache={cache} store={store} fetchImpl={fetchImpl} />));
		await flush();
		expect(artifactsCalls).toBe(1);
		expect(workFileCalls).toBe(1);
		expect(container.querySelector("[data-artifact-markdown]")?.textContent).toContain("旧版报告 V1");

		// Push in-place update -> updatedAt advances -> Markdown preview auto-invalidates cache & refreshes!
		version = 2;
		act(() => {
			store.applyAction({
				seq: 11, ts: 1700000600000, entityType: "issue", entityId: "I50", op: "upsert",
				payload: makeIssue("I50", "原地更新交付物", { state: "doing", status: "doing", updatedAt: 1700000600000 }),
			});
		});
		await flush();
		expect(artifactsCalls).toBe(2);
		expect(workFileCalls).toBe(2);
		expect(container.querySelector("[data-artifact-markdown]")?.textContent).toContain("新版报告 V2（已更新）");
		expect(container.querySelector("[data-artifact-markdown]")?.textContent).not.toContain("旧版报告 V1");

		// Switch to HTML artifact, load V2, then bump again to V1->check HTML cache invalidation across versions
		version = 1;
		act(() => {
			store.applyAction({
				seq: 12, ts: 1700000000000, entityType: "issue", entityId: "I50", op: "upsert",
				payload: makeIssue("I50", "原地更新交付物", { state: "doing", status: "doing", updatedAt: 1700000000000 }),
			});
		});
		await flush();
		act(() => container.querySelector<HTMLButtonElement>('[data-artifact-library-item="deliverables/I50/plan.html"]')!
			.click());
		await flush();
		expect(htmlCalls).toBe(1);
		expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toContain("方案 V1");

		version = 2;
		act(() => {
			store.applyAction({
				seq: 13, ts: 1700000600000, entityType: "issue", entityId: "I50", op: "upsert",
				payload: makeIssue("I50", "原地更新交付物", { state: "doing", status: "doing", updatedAt: 1700000600000 }),
			});
		});
		await flush();
		expect(htmlCalls).toBe(2);
		expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toContain("方案 V2");

		// Image artifact also refreshes probe and busts <img src> with updatedAt version param
		version = 1;
		act(() => {
			store.applyAction({
				seq: 14, ts: 1700000000000, entityType: "issue", entityId: "I50", op: "upsert",
				payload: makeIssue("I50", "原地更新交付物", { state: "doing", status: "doing", updatedAt: 1700000000000 }),
			});
		});
		await flush();
		act(() => container.querySelector<HTMLButtonElement>('[data-artifact-library-item="deliverables/I50/chart.png"]')!
			.click());
		await flush();
		expect(imgProbeCalls).toBe(1);
		expect(container.querySelector<HTMLImageElement>("[data-artifact-image] img")?.getAttribute(
			"src")).toContain("_v=1700000000000");

		version = 2;
		act(() => {
			store.applyAction({
				seq: 15, ts: 1700000600000, entityType: "issue", entityId: "I50", op: "upsert",
				payload: makeIssue("I50", "原地更新交付物", { state: "doing", status: "doing", updatedAt: 1700000600000 }),
			});
		});
		await flush();
		expect(imgProbeCalls).toBe(2);
		expect(container.querySelector<HTMLImageElement>("[data-artifact-image] img")?.getAttribute(
			"src")).toContain("_v=1700000600000");
	});

	it(
		"QuickDispatch resolves bound issue title for active branch target and refreshes/renders " +
			"dispatched messages immediately in BranchConversation",
		async () => {
		let emitBridge: ((ev: unknown) => void) | null = null;
		(globalThis as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__ = {
			subscribe: (cb: (ev: unknown) => void) => {
				emitBridge = cb;
				return () => { emitBridge = null; };
			},
		};
		const worker: WireActor = {
			id: "del-model-12345678", name: "del-model-12345678", kind: "worker", status: "idle",
			model: "delegate:codex", issueId: "I77", updatedAt: NOW,
		};
		const issue77 = makeIssue("I77", "修复登录鉴权竞态", { state: "doing", status: "doing" });
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW }, worker],
			openIssues: [issue77],
		}));

		let roundsCalls = 0;
		let includeFirstInRounds = false;
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/api/agents/del-model-12345678/rounds")) {
				roundsCalls += 1;
				return jsonRes({
					rounds: includeFirstInRounds
						? [{ id: 1, at: Date.now(), trigger: { messages: [{ ref: "m-srv-1", from: "user",
							at: Date.now(), text: "请补充单测" }] }, actions: [] }]
						: [],
				});
			}
			if (url.includes("/api/say") && init?.method === "POST") {
				const body = JSON.parse(String(init.body ?? "{}")) as { text?: string };
				if (body.text === "请补充单测") includeFirstInRounds = true;
				return jsonRes({ ok: true, seq: 99 });
			}
			return jsonRes({ ok: true });
		});

		act(() => {
			root.render(
				<>
					<BranchConversation actor={worker} issues={[issue77]} store={store} liveLane={new LiveLaneStore()} />
					<QuickDispatchModal activeIssueId={null} activeActorId={worker.id} store={store}
						fetchImpl={fetchSpy as unknown as typeof fetch} />
					<ToastHost />
				</>,
			);
		});
		await flush();
		expect(roundsCalls).toBe(1);
		expect(container.querySelector(`[data-branch-title="${worker.id}"]`)?.textContent).toBe("修复登录鉴权竞态");

		// Open QuickDispatch on /chat/:actorId (activeIssueId is null) -> chip MUST show bound issue title!
		act(() => emitBridge?.({ type: "quick_dispatch_requested", request: { origin: "menubar" } }));
		const targetChip = document.body.querySelector<HTMLButtonElement>(
			`[data-quick-dispatch-target="actor:${worker.id}"]`)!;
		expect(targetChip).not.toBeNull();
		expect(targetChip.textContent).toBe("当前会话 · 修复登录鉴权竞态");
		expect(targetChip.textContent).not.toContain("处理 I77");

		// Send message that server immediately returns in rounds -> BranchConversation refetches rounds & renders once
		// without duplicates
		act(() => targetChip.click());
		const input = document.body.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		act(() => setFieldValue(input, "请补充单测"));
		act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true,
			bubbles: true, cancelable: true })); });
		await flush();

		expect(roundsCalls).toBe(2);
		const branchMsgs = Array.from(container.querySelectorAll("[data-branch-message]")).map((el) => el.textContent ?? "");
		expect(branchMsgs.filter((t) => t.includes("请补充单测"))).toHaveLength(1);
		expect(container.textContent).not.toContain("暂无对话记录");
		expect(container.querySelector("[data-toast-host]")?.textContent ?? "").not.toContain("已发送给");

		// Send a second message while worker is still idle and server rounds has NOT recorded it yet -> optimistic
		// message stays visible!
		act(() => emitBridge?.({ type: "quick_dispatch_requested", request: { origin: "menubar" } }));
		act(() => document.body.querySelector<HTMLButtonElement>(`[data-quick-dispatch-target="actor:${worker.id}"]`)!
			.click());
		const input2 = document.body.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		act(() => setFieldValue(input2, "排队指令也必须立即看见"));
		act(() => { input2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true,
			bubbles: true, cancelable: true })); });
		await flush();

		expect(roundsCalls).toBe(3);
		expect(container.textContent).toContain("排队指令也必须立即看见");
		expect(container.querySelector("[data-toast-host]")?.textContent ?? "").not.toContain("已发送给");
	});

	it("clears legacy stage='blocked' on move/reopen to doing, and rolls back only when the single reopen request fails",
		async () => {
		const store = new SyncStore();
		const blockedLegacy = makeIssue("I88", "遗留 blocked stage 单", { state: "todo", status: "todo",
			meta: { stage: "blocked" } });
		const closedBlocked = makeIssue("I88B", "已完成带 blocked stage 单", { state: "done", status: "done",
			meta: { stage: "blocked" } });
		const closedReview = makeIssue("I89", "已完成带 review stage 单", { state: "done", status: "done",
			meta: { stage: "doing" } });
		const closedFailStep1 = makeIssue("I90", "重开第一步失败单", { state: "done", status: "done", meta: { stage: "doing" } });
		store.hydrate(makeBootstrap({ openIssues: [blockedLegacy] }));

		// Serve remote recent done archive (I88B, I89, I90 are NOT initially in store.issues)
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.startsWith("/api/issues?state=closed")) return jsonRes({ issues: [closedBlocked,
				closedReview, closedFailStep1] });
			return jsonRes({ issues: [] });
		});

		const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
		let serverI89Status = "done";
		let seq = 20;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
			calls.push({ url, method, body });

			if (url === "/api/issues/I88" && method === "PATCH") {
				seq += 1;
				const nextMeta = { ...(blockedLegacy.meta ?? {}) };
				if (body.stage === null) delete nextMeta.stage;
				return jsonRes({ ok: true, seq, issue: { ...blockedLegacy, status: body.status, state: body.status,
					defer_until: null, meta: nextMeta } });
			}
			if (url === "/api/issues/I88B/reopen" && method === "POST") {
				seq += 1;
				return jsonRes({ ok: true, seq, issue: { ...closedBlocked, status: "doing", state: "doing", meta: {} } });
			}
			if (url === "/api/issues/I89/reopen" && method === "POST") {
				seq += 1;
				serverI89Status = "todo";
				return jsonRes({ ok: true, seq, issue: { ...closedReview, status: "todo", state: "todo", meta: {} } });
			}
			if (url === "/api/issues/I90/reopen" && method === "POST") {
				return jsonRes({ error: "reopen step1 500" }, 500);
			}
			return jsonRes({ issues: [] });
		}) as unknown as typeof fetch;

		act(() => root.render(<><KanbanBoard store={store} fetchImpl={fetchImpl} /><ToastHost /></>));
		await flush();

		// 1a) Move I88 (blocked -> doing) sends stage: null and lands in doing
		expect(container.querySelector('[data-kanban-column="blocked"] [data-kanban-card="I88"]')).not.toBeNull();
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-trigger="I88"]')!.click());
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-menu="I88"] [data-kanban-move-to="doing"]')!
			.click());
		await flush();
		const i88Patch = calls.find((c) => c.url === "/api/issues/I88" && c.method === "PATCH");
		expect(i88Patch?.body).toMatchObject({ status: "doing", defer_until: null, stage: null });
		expect(container.querySelector('[data-kanban-column="blocked"] [data-kanban-card="I88"]')).toBeNull();
		expect(container.querySelector('[data-kanban-column="doing"] [data-kanban-card="I88"]')).not.toBeNull();

		// 1b) Reopen I88B (closed with meta.stage="blocked" -> doing) clears stage in one request and lands in doing
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-trigger="I88B"]')!.click());
		act(() => container.querySelector<HTMLButtonElement>(
			'[data-kanban-move-menu="I88B"] [data-kanban-move-to="doing"]')!.click());
		await flush();
		expect(calls.some((c) => c.url === "/api/issues/I88B/reopen" && c.body.status === "doing")).toBe(true);
		expect(calls.some((c) => c.url === "/api/issues/I88B" && c.method === "PATCH")).toBe(false);
		expect(container.querySelector('[data-kanban-column="doing"] [data-kanban-card="I88B"]')).not.toBeNull();
		expect(container.querySelector('[data-kanban-column="blocked"] [data-kanban-card="I88B"]')).toBeNull();

		// 2) Reopen I89 directly to todo, with no cleanup request.
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-trigger="I89"]')!.click());
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-menu="I89"] [data-kanban-move-to="todo"]')!
			.click());
		await flush();
		expect(serverI89Status).toBe("todo");
		expect(store.getIssueById("I89")?.status).toBe("todo");
		expect(container.querySelector('[data-kanban-column="closed"] [data-kanban-card="I89"]')).toBeNull();
		expect(calls.some((c) => c.url === "/api/issues/I89" && c.method === "PATCH")).toBe(false);
		expect(container.textContent).not.toContain("移动失败，已回滚");

		// 2b) Step 1 reopen itself fails on I90 -> still rolls back cleanly to closed with rollback toast
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-trigger="I90"]')!.click());
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-menu="I90"] [data-kanban-move-to="todo"]')!
			.click());
		await flush();
		expect(store.getIssueById("I90")).toBeUndefined();
		expect(container.querySelector('[data-kanban-column="closed"] [data-kanban-card="I90"]')).not.toBeNull();
		expect(container.textContent).toContain("移动失败，已回滚");
	});
});
