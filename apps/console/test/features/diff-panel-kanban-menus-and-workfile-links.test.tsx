// @vitest-environment jsdom
import type { BootstrapResponse, WireActor, WireArtifactTab, WireIssueSummary } from "@/core/protocol/types.ts";
import { injectArtifactHostRuntime } from "@/core/security/artifact-host-inject.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { resetWorkspaceDrafts } from "@/core/state/draft-attachments.ts";
import type { IssueDiffFileEntry, IssueDiffReviewSummary } from "@/data/issue-diff.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { resolveArtifactDownloadUrl, resolveArtifactRawUrl } from "@/features/artifacts/artifact-loader.ts";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { IssueCodeDiffPanel } from "@/features/issue/IssueCodeDiffPanel.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { CodeDiffView } from "@/ui/markdown/CodeDiffView.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes } from "../helpers/fixtures.ts";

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
		epoch: "ep-i3977", minSeq: 1, seq: 10, serverTime: NOW, build: "test",
		actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
		openIssues: [], issueDeps: [], recentMessages: [], unreadRepliesCount: 0,
		...overrides,
	};
}

function makeReview(overrides: Partial<IssueDiffReviewSummary> = {}): IssueDiffReviewSummary {
	return {
		id: "rev-1", actorId: "worker-1", branch: "leaf/w1", base: "1111111", head: "aaaaaaa", target: "main",
		commits: 1, dirty: false,
		conflict: { state: "clean", target: "main", targetHead: "0000000", head: "aaaaaaa" },
		tests: { state: "passed", head: "aaaaaaa", checks: [] },
		totals: { files: 2, added: 10, deleted: 2 }, partial: false, ...overrides,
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
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		window.getSelection()?.removeAllRanges();
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("preserves expanded diff panel on live issue updates, isolates 409 stale state per branch, guards concurrent file clicks, and retries single-file errors", async () => {
		const store = new SyncStore();
		const cache = new ColdCache();
		const lane = new LiveLaneStore();
		const issue = makeIssue("I3977", "Diff 面板稳定性", { state: "doing", status: "doing", updatedAt: NOW });
		store.hydrate(makeBootstrap({ openIssues: [issue] }));

		const rev1 = makeReview({ id: "rev-1", actorId: "worker-1", branch: "leaf/w1" });
		const rev2 = makeReview({ id: "rev-2", actorId: "worker-2", branch: "leaf/w2", head: "bbbbbbb" });
		let diffListCalls = 0;
		let detailResolve: ((r: Response) => void) | undefined;
		let detailCalls = 0;

		const detailFetch = vi.fn((input: RequestInfo | URL) => {
			const url = String(input);
			if (url.startsWith("/api/issues/I3977/diff")) {
				if (url === "/api/issues/I3977/diff") { diffListCalls += 1; return Promise.resolve(jsonRes({ reviews: [rev1, rev2] })); }
				if (url.includes("review=rev-2&file=f2")) return Promise.resolve(jsonRes({ head: "bbbbbbb", patch: "+rev2 patch", truncated: false, reason: null }));
				if (url.includes("review=rev-2")) return Promise.resolve(jsonRes({ ...rev2, files: [{ id: "f2", path: "src/b.ts", oldPath: null, status: "M", added: 3, deleted: 1, binary: false }] }));
				return Promise.resolve(jsonRes({ ...rev1, files: [{ id: "f1", path: "src/a.ts", oldPath: null, status: "M", added: 1, deleted: 0, binary: false }] }));
			}
			detailCalls += 1;
			if (detailCalls === 1) return Promise.resolve(jsonRes({ issue: { ...issue, body: "初始正文" } }));
			return new Promise<Response>((resolve) => { detailResolve = resolve; });
		}) as unknown as typeof fetch;

		act(() => root.render(<IssueDetailPane issueId="I3977" store={store} cache={cache} liveLane={lane} fetchImpl={detailFetch} />));
		await flush(12);

		// Expand diff panel, switch to rev-2, open f2
		act(() => (container.querySelector("[data-code-diff-toggle]") as HTMLButtonElement).click());
		await flush();
		act(() => (container.querySelector('[data-code-diff-review="rev-2"]') as HTMLButtonElement).click());
		await flush();
		act(() => (container.querySelector('[data-diff-file="f2"]') as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector('[data-code-diff-patch="f2"]')?.textContent).toContain("+rev2 patch");
		expect(diffListCalls).toBe(1);

		// Trigger live SSE issue update (detail enters loading state) -> diff panel stays mounted & expanded on rev-2!
		act(() => {
			store.applyAction({
				seq: 11, ts: NOW + 5000, entityType: "issue", entityId: "I3977", op: "upsert",
				payload: { ...issue, updatedAt: NOW + 5000 },
			});
		});
		await flush(4);
		expect(container.querySelector("[data-code-diff-body]")).not.toBeNull();
		expect(container.querySelector('[data-issue-code-diff="rev-2"]')).not.toBeNull();
		expect(container.querySelector('[data-code-diff-patch="f2"]')?.textContent).toContain("+rev2 patch");

		(detailResolve as ((r: Response) => void) | undefined)?.(jsonRes({ issue: { ...issue, body: "更新后正文", updatedAt: NOW + 5000 } }));
		await act(async () => { await new Promise(resolve => setTimeout(resolve, 330)); });
		expect(diffListCalls).toBe(2);
		expect(container.querySelector('[data-issue-code-diff="rev-2"]')).not.toBeNull();

		// Part B: 409 stale isolation + concurrent file click + single-file retry
		act(() => root.unmount());
		resetWorkspaceDrafts(false);
		root = createRoot(container);
		let rejectF2!: (err: Error) => void;
		let f2Attempts = 0;
		let rev1Stale = false;
		const panelFetch = vi.fn((input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "/api/issues/I3977/diff") return Promise.resolve(jsonRes({ reviews: [rev1, rev2] }));
			if (url === "/api/issues/I3977/diff?review=rev-1") {
				return Promise.resolve(jsonRes({
					...rev1,
					files: [
						{ id: "f1", path: "src/a.ts", oldPath: null, status: "M", added: 2, deleted: 0, binary: false },
						{ id: "f2", path: "src/b.ts", oldPath: null, status: "M", added: 4, deleted: 1, binary: false },
					],
				}));
			}
			if (url === "/api/issues/I3977/diff?review=rev-2") {
				return Promise.resolve(jsonRes({ ...rev2, files: [{ id: "f3", path: "src/c.ts", oldPath: null, status: "A", added: 5, deleted: 0, binary: false }] }));
			}
			if (url === "/api/issues/I3977/diff?review=rev-1&file=f1") {
				if (rev1Stale) return Promise.resolve(jsonRes({ error: "STALE_SNAPSHOT", message: "stale" }, 409));
				return Promise.resolve(jsonRes({ head: "aaaaaaa", patch: "+cached f1 diff", truncated: false, reason: null }));
			}
			if (url === "/api/issues/I3977/diff?review=rev-1&file=f2") {
				f2Attempts += 1;
				if (f2Attempts === 1) return new Promise<Response>((_, reject) => { rejectF2 = reject; });
				if (f2Attempts === 2) return Promise.resolve(jsonRes({ error: "补丁服务暂时不可用" }, 500));
				return Promise.resolve(jsonRes({ head: "aaaaaaa", patch: "+recovered f2 diff", truncated: false, reason: null }));
			}
			return Promise.resolve(jsonRes({}, 404));
		}) as unknown as typeof fetch;

		act(() => root.render(<IssueCodeDiffPanel issueId="I3977" actorsMap={ACTORS} fetchImpl={panelFetch} />));
		await flush();
		act(() => (container.querySelector("[data-code-diff-toggle]") as HTMLButtonElement).click());
		await flush();

		// Load f1 (now cached), click slow f2, immediately switch back to cached f1 before f2 fails
		act(() => (container.querySelector('[data-diff-file="f1"]') as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector('[data-code-diff-patch="f1"]')?.textContent).toContain("+cached f1 diff");

		act(() => (container.querySelector('[data-diff-file="f2"]') as HTMLButtonElement).click());
		act(() => (container.querySelector('[data-diff-file="f1"]') as HTMLButtonElement).click());
		rejectF2(new Error("f2 network boom"));
		await flush();
		// f1 cached diff stays intact and f2 error does not leak onto f1
		expect(container.querySelector('[data-code-diff-patch="f1"]')?.textContent).toContain("+cached f1 diff");
		expect(container.querySelector("[data-code-diff-patch-error]")).toBeNull();

		// Click f2 (2nd attempt fails 500) -> shows in-place retry button; clicking retry recovers!
		act(() => (container.querySelector('[data-diff-file="f2"]') as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector("[data-code-diff-patch-error]")?.textContent).toContain("补丁服务暂时不可用");
		act(() => (container.querySelector("[data-code-diff-patch-retry]") as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector('[data-code-diff-patch="f2"]')?.textContent).toContain("+recovered f2 diff");

		// Preload rev-2 so it is cached, then trigger 409 stale on rev-1 -> switching to rev-2 must NOT show stale banner
		act(() => (container.querySelector('[data-code-diff-review="rev-2"]') as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector('[data-diff-file="f3"]')).not.toBeNull();
		act(() => (container.querySelector('[data-code-diff-review="rev-1"]') as HTMLButtonElement).click());
		await flush();
		// Trigger 409 via a non-cached file on rev-1 (f1 was cached, so reset via f1 stale on uncached key)
		rev1Stale = true;
		act(() => root.render(<IssueCodeDiffPanel issueId="I3977" actorsMap={ACTORS} fetchImpl={panelFetch} />));
		// Use a fresh panel to trigger 409 on rev-1 files after rev-2 files are cached
		act(() => root.unmount());
		resetWorkspaceDrafts(false);
		root = createRoot(container);
		const staleFetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "/api/issues/I3977/diff") return jsonRes({ reviews: [rev1, rev2] });
			if (url === "/api/issues/I3977/diff?review=rev-2") return jsonRes({ ...rev2, files: [{ id: "f3", path: "src/c.ts", oldPath: null, status: "A", added: 5, deleted: 0, binary: false }] });
			if (url === "/api/issues/I3977/diff?review=rev-1") return jsonRes({ error: "STALE_SNAPSHOT", message: "stale" }, 409);
			return jsonRes({}, 404);
		}) as unknown as typeof fetch;
		act(() => root.render(<IssueCodeDiffPanel issueId="I3977" actorsMap={ACTORS} fetchImpl={staleFetch} />));
		await flush();
		act(() => (container.querySelector('[data-code-diff-review="rev-2"]') as HTMLButtonElement).click());
		act(() => (container.querySelector("[data-code-diff-toggle]") as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector('[data-diff-file="f3"]')).not.toBeNull();
		// Switch to rev-1 -> 409 stale banner shown
		act(() => (container.querySelector('[data-code-diff-review="rev-1"]') as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector("[data-code-diff-stale]")).not.toBeNull();
		// Switch back to cached healthy rev-2 -> stale banner GONE and rev-2 files remain browsable!
		act(() => (container.querySelector('[data-code-diff-review="rev-2"]') as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector("[data-code-diff-stale]")).toBeNull();
		expect(container.querySelector('[data-diff-file="f3"]')).not.toBeNull();
	});

	it("classifies ++/-- lines inside hunks as add/del, spans wide backgrounds, avoids 2000-line trailing-newline false truncation, and bounds long file lists", async () => {
		const diffText = [
			"diff --git a/styles.css b/styles.css",
			"index 111..222 100644",
			"--- a/styles.css",
			"+++ b/styles.css",
			"@@ -1,4 +1,4 @@",
			"---bg: #fff;",
			"+++count;",
			"----",
			"--- comment",
			"---flag",
		].join("\n");
		act(() => root.render(<CodeDiffView text={diffText} isDiff />));
		const rows = Array.from(container.querySelectorAll<HTMLElement>("[data-diff-line]"));
		expect(rows.map((r) => r.getAttribute("data-diff-line"))).toEqual([
			"meta", "meta", "meta", "meta", "hunk", "del", "add", "del", "del", "del",
		]);
		// Wide inner wrapper expands to content width for continuous horizontal scroll highlight
		const inner = container.querySelector<HTMLElement>("[data-artifact-code] > div");
		expect(inner?.className).toContain("w-max");
		expect(inner?.className).toContain("min-w-full");

		// A trailing newline does not add an empty row.
		const exact2000 = `${Array.from({ length: 2000 }, (_, i) => `+line ${i + 1}`).join("\n")}\n`;
		act(() => root.render(<CodeDiffView text={exact2000} isDiff />));
		expect(container.querySelector("[data-code-lines]")?.getAttribute("data-code-lines")).toBe("2000");

		const long = "@@ -5,1 +12,5199 @@\r\n" + Array.from({ length: 5199 }, (_, i) => `+row ${i}`).join("\r\n");
		act(() => root.render(<CodeDiffView text={long} isDiff />));
		const viewport = container.querySelector<HTMLElement>("[data-artifact-code]")!;
		expect(viewport.dataset.codeLines).toBe("5200");
		expect(viewport.querySelectorAll("[data-diff-line]").length).toBeLessThan(100);
		for (const first of [5168, 256, 0]) {
			act(() => { viewport.scrollTop = first * 20; viewport.dispatchEvent(new Event("scroll")); });
			const last = first + 31;
			expect(viewport.querySelector(`[data-new-line="${last + 11}"]`)?.textContent).toContain(`+row ${last - 1}`);
			expect(viewport.querySelectorAll("[data-diff-line]").length).toBeLessThan(100);
		}

		// Many files list is bounded & scrollable and scrolls selected patch into view
		const manyFiles: IssueDiffFileEntry[] = Array.from({ length: 60 }, (_, i) => ({
			id: `f-${i}`, path: `src/file-${i}.ts`, oldPath: null, status: "M", added: 1, deleted: 1, binary: false,
		}));
		const rev = makeReview({ totals: { files: 60, added: 60, deleted: 60 } });
		const scrollIntoView = vi.fn();
		Element.prototype.scrollIntoView = scrollIntoView;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "/api/issues/I3978/diff") return jsonRes({ reviews: [rev] });
			if (url === "/api/issues/I3978/diff?review=rev-1") return jsonRes({ ...rev, files: manyFiles });
			return jsonRes({ head: rev.head, patch: "@@ -1 +1 @@\n-old\n+new\n", truncated: false, reason: null });
		}) as unknown as typeof fetch;

		act(() => root.render(<IssueCodeDiffPanel issueId="I3978" actorsMap={ACTORS} fetchImpl={fetchImpl} />));
		await flush();
		act(() => (container.querySelector("[data-code-diff-toggle]") as HTMLButtonElement).click());
		await flush();
		const listEl = container.querySelector<HTMLElement>("[data-code-diff-files]");
		expect(listEl?.className).toContain("overflow-y-auto");
		expect(listEl?.className).toMatch(/max-h-/);
		act(() => (container.querySelector('[data-diff-file="f-0"]') as HTMLButtonElement).click());
		await flush();
		expect(scrollIntoView).toHaveBeenCalled();
	});

	it("clears column/stage/legacy approval when moving to todo, blocks live-held project moves, and rolls back cleanly despite concurrent SSE/owner writes", async () => {
		const store = new SyncStore();
		const projActor: WireActor = { id: "proj-held", name: "暂停项目", kind: "project", status: "held", updatedAt: NOW };
		const doingSticky = makeIssue("I11", "带 stage 与 column 的进行中单", {
			state: "doing", status: "doing", column: "doing",
			meta: { stage: "doing", approval: "pending" },
		});
		const liveHeldIssue = makeIssue("I12", "实时搁置项目单", { state: "todo", status: "todo", projectId: "proj-held" });
		const rollbackIssue = makeIssue("I13", "并发回滚单", { state: "todo", status: "todo", priority: 2 });
		const closedSticky = makeIssue("I14", "已关闭带 stage 单", { state: "done", status: "done", meta: { stage: "doing" } });

		store.hydrate(makeBootstrap({
			actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }, projActor],
			openIssues: [doingSticky, liveHeldIssue, rollbackIssue, closedSticky],
		}));

		const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
		let resolveI11!: (res: Response) => void;
		let rejectI13!: (res: Response) => void;
		let seq = 20;

		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
			calls.push({ url, method, body });
			if (url === "/api/issues/I11" && method === "PATCH") {
				return new Promise<Response>((resolve) => { resolveI11 = resolve; });
			}
			if (url === "/api/issues/I13" && method === "PATCH") {
				return new Promise<Response>((resolve) => { rejectI13 = resolve; });
			}
			if (url === "/api/issues/I14/reopen" && method === "POST") {
				seq += 1;
				return Promise.resolve(jsonRes({ ok: true, seq, issue: { ...closedSticky, status: "todo", state: "todo", column: "queued", meta: {} } }));
			}
			return Promise.resolve(jsonRes({ issues: [] }));
		}) as unknown as typeof fetch;

		act(() => root.render(<><KanbanBoard store={store} fetchImpl={fetchImpl} /><ToastHost /></>));
		await flush();

		// 1) Move I11 (doing -> todo): moves optimistically BEFORE PATCH resolves, clears stage
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-trigger="I11"]')!.click());
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-menu="I11"] [data-kanban-move-to="todo"]')!.click());
		expect(container.querySelector('[data-kanban-column="todo"] [data-kanban-card="I11"]')).not.toBeNull();
		const i11Patch = calls.find((c) => c.url === "/api/issues/I11" && c.method === "PATCH");
		expect(i11Patch?.body).toMatchObject({ status: "todo", defer_until: null, stage: null });
		seq += 1;
		resolveI11(jsonRes({ ok: true, seq, issue: { ...doingSticky, status: "todo", state: "todo", column: "queued", meta: {} } }));
		await flush();
		expect(container.querySelector('[data-kanban-column="todo"] [data-kanban-card="I11"]')).not.toBeNull();

		// 2) Reopen I14 (closed with meta.stage="doing" -> todo): reopen clears stage so it lands in todo
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-trigger="I14"]')!.click());
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-menu="I14"] [data-kanban-move-to="todo"]')!.click());
		await flush();
		expect(calls.some((c) => c.url === "/api/issues/I14/reopen" && c.method === "POST")).toBe(true);
		expect(calls.some((c) => c.url === "/api/issues/I14" && c.method === "PATCH")).toBe(false);
		expect(container.querySelector('[data-kanban-column="todo"] [data-kanban-card="I14"]')).not.toBeNull();

		// 3) Live-held project issue I12 (no static projectHeld flag) -> blocked before any API call!
		const callsBeforeHeld = calls.length;
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-trigger="I12"]')!.click());
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-menu="I12"] [data-kanban-move-to="todo"]')!.click());
		await flush();
		expect(calls.length).toBe(callsBeforeHeld);
		expect(container.querySelector('[data-kanban-column="parked"] [data-kanban-card="I12"]')).not.toBeNull();
		expect(container.textContent).toContain("所属项目当前已搁置");

		// 4) Concurrent SSE message + local owner state write during in-flight move failure -> rollback still restores status & keeps concurrent state!
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-trigger="I13"]')!.click());
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-menu="I13"] [data-kanban-move-to="doing"]')!.click());
		expect(store.getIssueById("I13")?.status).toBe("doing");

		// Interleave SSE message + owner flag while PATCH is still pending
		act(() => {
			store.applyAction({
				seq: 50, ts: NOW + 10_000, entityType: "message", entityId: "inbox:50", op: "upsert",
				payload: { id: "inbox:50", seq: 50, threadId: "issue:I13", issueId: "I13", senderId: "agent1", role: "assistant", text: "并发消息", createdAt: NOW + 10_000 },
			});
			store.patchIssueOwnerStateOptimistic("I13", { flagged: true });
		});

		// Now PATCH fails with 500 -> must roll back status to "todo" while preserving flagged & latestUnreadSeq!
		rejectI13(jsonRes({ error: "server error" }, 500));
		await flush();
		const afterRollback = store.getIssueById("I13")!;
		expect(afterRollback.status).toBe("todo");
		expect(afterRollback.flagged).toBe(true);
		expect(afterRollback.latestUnreadSeq).toBe(50);
		expect(container.querySelector('[data-kanban-column="todo"] [data-kanban-card="I13"]')).not.toBeNull();
	});

	it("manages keyboard focus, Esc, and outside-click close for priority/move menus and focuses New Issue title input on every open", async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [makeIssue("I30", "焦点与键盘回归单", { priority: 2 })] }));

		act(() => root.render(<KanbanBoard store={store} />));
		await flush();

		// 1) Open priority menu -> focus moves into the portalled listbox, Esc closes & restores focus to trigger
		const pTrigger = container.querySelector<HTMLButtonElement>('[data-kanban-priority-trigger="I30"]')!;
		act(() => { pTrigger.focus(); pTrigger.click(); });
		const pMenu = document.querySelector<HTMLElement>('[data-kanban-priority-menu="I30"]')!;
		expect(pMenu.parentElement).toBe(document.body);
		expect(pMenu.getAttribute("role")).toBe("listbox");
		expect(container.querySelector('[data-kanban-priority-trigger="I30"]')).toBe(pTrigger);
		expect(pTrigger.getAttribute("aria-expanded")).toBe("true");
		expect(pMenu.contains(document.activeElement)).toBe(true);
		expect(document.activeElement).not.toBe(document.body);

		act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
		expect(document.querySelector('[data-kanban-priority-menu="I30"]')).toBeNull();
		expect(document.activeElement).toBe(container.querySelector('[data-kanban-priority-trigger="I30"]'));

		// Re-open priority menu & click outside -> closes
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-priority-trigger="I30"]')!.click());
		expect(document.querySelector('[data-kanban-priority-menu="I30"]')).not.toBeNull();
		act(() => container.querySelector<HTMLElement>("[data-kanban-toolbar]")!.click());
		expect(document.querySelector('[data-kanban-priority-menu="I30"]')).toBeNull();

		// 2) Open move menu -> focus moves into move menu, Esc closes & restores focus to trigger, outside click closes
		const mTrigger = container.querySelector<HTMLButtonElement>('[data-kanban-move-trigger="I30"]')!;
		act(() => { mTrigger.focus(); mTrigger.click(); });
		const mMenu = container.querySelector<HTMLElement>('[data-kanban-move-menu="I30"]')!;
		expect(mMenu).not.toBeNull();
		expect(mMenu.contains(document.activeElement)).toBe(true);

		act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
		expect(container.querySelector('[data-kanban-move-menu="I30"]')).toBeNull();
		expect(document.activeElement).toBe(mTrigger);

		act(() => mTrigger.click());
		expect(container.querySelector('[data-kanban-move-menu="I30"]')).not.toBeNull();
		act(() => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
		expect(container.querySelector('[data-kanban-move-menu="I30"]')).toBeNull();

		// 3) New Issue dialog focuses title input on every open
		const newBtn = container.querySelector<HTMLButtonElement>("[data-kanban-new-issue]")!;
		const titleInput = container.querySelector<HTMLInputElement>("[data-create-issue-title]")!;
		act(() => newBtn.click());
		expect(document.activeElement).toBe(titleInput);
		// Close and open again -> focuses again
		act(() => container.querySelector<HTMLButtonElement>('dialog button[aria-label="关闭"]')!.click());
		act(() => newBtn.click());
		expect(document.activeElement).toBe(titleInput);
	});

	it("supports touch selection, scroll repositioning, focus and quotes without an issue", async () => {
		const injected = injectArtifactHostRuntime("<!doctype html><html><body><p id='p1'>触控划词测试内容</p></body></html>", {
			baseHref: "http://localhost:3000/api/deliverables/report.html/1/page",
		})!;
		// Verify runtime fixes: direct selectionchange, scroll listeners, no mousedown preventDefault, quote gate
		expect(injected).toContain('document.addEventListener("selectionchange",syncQ)');
		expect(injected).toContain('document.addEventListener("touchend",syncQ)');
		expect(injected).toContain('document.addEventListener("scroll"');
		expect(injected).not.toContain('addEventListener("selectionchange",function(){if(qText)syncQ();})');
		expect(injected).not.toContain('addEventListener("mousedown",function(e){e.preventDefault();})');

		// Execute the injected bridge script inside a controlled script run to verify live DOM behavior!
		const doc = new DOMParser().parseFromString(injected, "text/html");
		const scriptSrc = doc.querySelector("script[data-leaf-artifact-bridge]")!.textContent!;
		const sandbox = document.createElement("iframe");
		document.body.appendChild(sandbox);
		try {
			const iwin = sandbox.contentWindow as Window & typeof globalThis & { __leafArtifactBridge?: boolean };
			const idoc = sandbox.contentDocument!;
			idoc.open();
			idoc.write("<!doctype html><html><body><p id='p1'>触控划词测试内容</p></body></html>");
			idoc.close();
			const posted: Array<Record<string, unknown>> = [];
			vi.spyOn(iwin.parent, "postMessage").mockImplementation((msg: unknown) => {
				if (msg && typeof msg === "object") posted.push(msg as Record<string, unknown>);
			});
			(iwin as unknown as { eval: (s: string) => void }).eval(scriptSrc);
			// Handshake with quote: true
			iwin.dispatchEvent(new iwin.MessageEvent("message", { source: iwin.parent, data: { leaf: "challenge", key: "k1", cap: "c1", quote: true } }));
			expect(idoc.documentElement.getAttribute("data-leaf-embedded")).toBe("1");

			const p1 = idoc.getElementById("p1")!;
			let mockRect = { top: 120, bottom: 140, left: 20, right: 180, width: 160, height: 20 };
			const range = idoc.createRange();
			range.selectNodeContents(p1.firstChild!);
			range.getBoundingClientRect = () => mockRect as DOMRect;
			const sel = iwin.getSelection()!;
			sel.removeAllRanges();
			sel.addRange(range);

			// 1) Touch device fires ONLY selectionchange (no mouseup/keyup) -> button MUST appear!
			idoc.dispatchEvent(new iwin.Event("selectionchange"));
			const qBtn = idoc.querySelector<HTMLButtonElement>('[data-leaf-sel-quote="1"]')!;
			expect(qBtn).not.toBeNull();
			expect(qBtn.style.display).toBe("inline-flex");
			expect(qBtn.style.top).toBe("86px");

			// 2) Scroll updates position, and scrolling selection out of viewport hides button!
			mockRect = { top: 200, bottom: 220, left: 30, right: 190, width: 160, height: 20 };
			iwin.dispatchEvent(new iwin.Event("scroll"));
			expect(qBtn.style.top).toBe("166px");

			mockRect = { top: -50, bottom: -30, left: 30, right: 190, width: 160, height: 20 };
			iwin.dispatchEvent(new iwin.Event("scroll"));
			expect(qBtn.style.display).toBe("none");

			// Scroll back into view
			mockRect = { top: 120, bottom: 140, left: 20, right: 180, width: 160, height: 20 };
			iwin.dispatchEvent(new iwin.Event("scroll"));
			expect(qBtn.style.display).toBe("inline-flex");

			// 3) mousedown must NOT preventDefault (so iframe can regain focus) and click still sends quote draft
			const md = new iwin.MouseEvent("mousedown", { bubbles: true, cancelable: true });
			qBtn.dispatchEvent(md);
			expect(md.defaultPrevented).toBe(false);
			// Even if selection collapses between mousedown and click, click still submits the cached quote
			sel.removeAllRanges();
			idoc.dispatchEvent(new iwin.Event("selectionchange"));
			qBtn.click();
			const draftMsg = posted.find((m) => m.leaf === "draft");
			expect(draftMsg).toMatchObject({ leaf: "draft", mode: "append", quote: true, text: "触控划词测试内容" });

			// When draft fails, button shows explicit feedback instead of silently hiding immediately
			iwin.dispatchEvent(new iwin.MessageEvent("message", { source: iwin.parent, data: { leaf: "draftResult", key: "k1", id: draftMsg!.id, ok: false, error: "no_user_gesture" } }));
			await flush(2);
			expect(qBtn.textContent).toContain("重试");
			// Feedback owns the quote button until it expires. Wait for the bridge to
			// restore the button before starting a new selection.
			await flush(110);

			// The bridge must preserve long selections so the viewer can flag truncation.
			for (const length of [16_000, 20_001]) {
				p1.textContent = "甲".repeat(length);
				range.selectNodeContents(p1.firstChild!);
				sel.addRange(range);
				idoc.dispatchEvent(new iwin.Event("selectionchange"));
				qBtn.click();
				const sent = posted.filter((m) => m.leaf === "draft").at(-1)!;
				expect(sent.text).toBe(length === 16_000 ? p1.textContent : "甲".repeat(19_999) + "…");
				const status = length === 16_000 ? "removed" : "kept_user_edit";
				iwin.dispatchEvent(new iwin.MessageEvent("message", { source: iwin.parent, data: { leaf: "draftResult", key: "k1", id: sent.id, ok: true, status } }));
				await flush(2);
				expect(qBtn.textContent).toBe(status === "removed" ? "已取消引用" : "已保留修改");
				await flush(65);
				sel.removeAllRanges();
			}

			// 4) When host disables quote, button stays hidden
			iwin.dispatchEvent(new iwin.MessageEvent("message", { source: iwin.parent, data: { leaf: "theme", key: "k1", cap: "c1", quote: false } }));
			sel.addRange(range);
			idoc.dispatchEvent(new iwin.Event("selectionchange"));
			expect(qBtn.style.display).toBe("none");
		} finally {
			sandbox.remove();
		}

		// An active composer enables selection even for an unlinked preview.
		const cache = new ColdCache();
		const htmlFetch = vi.fn(async () => new Response("<!doctype html><html><body><p>无工单报告</p></body></html>", { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
		const htmlTab: WireArtifactTab = { id: "t-no-issue", kind: "html", label: "standalone.html", path: "deliverables/standalone.html", url: "/api/deliverables/standalone.html/1/page" };
		const onDraft = vi.fn(() => ({ ok: true as const, status: "appended" as const }));
		act(() => root.render(<><ArtifactViewer tab={htmlTab} cache={cache} fetchImpl={htmlFetch} onHtmlDraft={onDraft} /><ToastHost /></>));
		await flush();

		const iframe = container.querySelector("iframe") as HTMLIFrameElement;
		const sentToFrame: Array<Record<string, unknown>> = [];
		const fakeWin = { postMessage: vi.fn((m: Record<string, unknown>) => { sentToFrame.push(m); }) };
		Object.defineProperty(iframe, "contentWindow", { value: fakeWin, configurable: true });
		act(() => { iframe.dispatchEvent(new Event("load")); });
		const challenge = sentToFrame.find((m) => m.leaf === "challenge")!;
		expect(challenge.quote).toBe(true);

		Object.defineProperty(document, "activeElement", { value: iframe, configurable: true });
		Object.defineProperty(navigator, "userActivation", { value: { isActive: true }, configurable: true });
		act(() => {
			window.dispatchEvent(new MessageEvent("message", {
				source: fakeWin as unknown as Window,
				origin: "null",
				data: { leaf: "draft", id: "q-no-issue", key: challenge.key, cap: challenge.cap, text: "选区", mode: "append", quote: true },
			}));
		});
		await flush();
		expect(onDraft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
			quote: true, mode: "append", text: expect.stringContaining("> 选区"),
		}));
		expect(container.textContent).toContain("已加入当前对话草稿");
	});

	it("fixes work-file download & #fragment URLs and cancels stale HTML copy on tab switch", async () => {
		// 1) Fragment URL normalization
		expect(resolveArtifactRawUrl({ id: "u1", kind: "html", label: "deck.html", url: "/api/deliverables/deck.html/2/page#slide-3" })).toBe("/api/deliverables/deck.html/2/raw");
		expect(resolveArtifactDownloadUrl({ id: "u1", kind: "html", label: "deck.html", url: "/api/deliverables/deck.html/2/page#slide-3" })).toBe("/api/deliverables/deck.html/2/raw?download=1");
		expect(resolveArtifactDownloadUrl({ id: "u2", kind: "md", label: "note.md" })).toBeNull();

		// 2) Work-file markdown download uses real raw URL from /api/work-file (or Blob button for inline/no-raw files)
		const cache = new ColdCache();
		const workFileFetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "/api/work-file?path=deliverables%2FI1%2Fnotes.md") {
				return jsonRes({ name: "notes.md", path: "deliverables/I1/notes.md", text: "# 真实正文", raw: "/api/deliverables/deliverables%2FI1%2Fnotes.md/1/raw" });
			}
			if (url === "/api/files/f-inline") {
				return new Response("# 无 raw 地址的正文", { status: 200, headers: { "content-type": "text/markdown" } });
			}
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;

		const tabWithRaw: WireArtifactTab = { id: "att-1", kind: "md", label: "notes.md", path: "deliverables/I1/notes.md" };
		act(() => root.render(<ArtifactViewer tab={tabWithRaw} cache={cache} fetchImpl={workFileFetch} />));
		await flush();
		const dlAnchor = container.querySelector<HTMLAnchorElement>("[data-artifact-download]")!;
		expect(dlAnchor.tagName).toBe("A");
		expect(dlAnchor.getAttribute("href")).toBe("/api/deliverables/deliverables%2FI1%2Fnotes.md/1/raw?download=1");

		const uploadedTab: WireArtifactTab = { id: "att-2", kind: "md", label: "inline.md", url: "/api/files/f-inline" };
		act(() => root.render(<ArtifactViewer tab={uploadedTab} cache={cache} fetchImpl={workFileFetch} />));
		await flush();
		const dlLink = container.querySelector<HTMLAnchorElement>("[data-artifact-download]")!;
		expect(dlLink.tagName).toBe("A");
		expect(dlLink.getAttribute("href")).toBe("/api/files/f-inline");

		// 3) HTML copy race on tab switch: slow raw fetch for A must NOT write clipboard or light up "已复制" on B
		const writeText = vi.fn(async () => undefined);
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
		let resolveRawA!: (res: Response) => void;
		const raceFetch = vi.fn((input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("a.html") && url.includes("/raw")) {
				return new Promise<Response>((resolve) => { resolveRawA = resolve; });
			}
			if (url.includes("a.html")) return Promise.resolve(new Response("<html><body>A</body></html>", { status: 200, headers: { "content-type": "text/html" } }));
			return Promise.resolve(new Response("# Markdown B", { status: 200, headers: { "content-type": "text/markdown" } }));
		}) as unknown as typeof fetch;

		const tabA: WireArtifactTab = { id: "race-a", kind: "html", label: "a.html", path: "deliverables/a.html", url: "/api/deliverables/a.html/1/page" };
		const tabB: WireArtifactTab = { id: "race-b", kind: "md", label: "b.md", path: "deliverables/b.md" };
		act(() => root.render(<><ArtifactViewer tab={tabA} cache={cache} fetchImpl={raceFetch} /><ToastHost /></>));
		await flush();
		act(() => container.querySelector<HTMLButtonElement>("[data-artifact-copy]")!.click());
		// Switch to B while A's raw fetch is still in flight
		act(() => root.render(<><ArtifactViewer tab={tabB} cache={cache} fetchImpl={raceFetch} /><ToastHost /></>));
		await flush();
		// Resolve A's stale raw fetch
		resolveRawA(new Response("<html>RAW-A</html>", { status: 200, headers: { "content-type": "text/html" } }));
		await flush();
		expect(writeText).not.toHaveBeenCalled();
		expect(container.querySelector("[data-artifact-copy]")?.textContent).toBe("复制内容");
	});
});
