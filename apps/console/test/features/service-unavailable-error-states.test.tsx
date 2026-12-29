// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/core/protocol/types.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { OWNER_RAIL_PATH, resetOwnerRailRuntime } from "@/data/owner-rail.ts";
import { type EventSourceLike, SyncEngine } from "@/data/sync-engine.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { CommandPalette } from "@/features/settings/CommandPalette.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { viewMemory } from "@/ui/view-memory.ts";
import { makeBootstrap, makeIssue } from "../helpers/fixtures.ts";
import { makeOwnerRail, makeOwnerRailItem } from "../helpers/owner-rail.ts";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const NOW = Date.UTC(2026, 11, 22, 7, 0, 0);
const jsonRes = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const flush = async () => {
	for (let i = 0; i < 6; i++) await Promise.resolve();
};

function makeNoopEventSource(): EventSourceLike {
	return { addEventListener() {}, onopen: null, onerror: null, close() {} };
}

describe("HTTP 503 on owner-rail, done issues, and search surfaces explicit error + retry instead of fake empty state",
	() => {
	let container: HTMLDivElement;
	let root: Root;
	const stores: SyncStore[] = [];

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		localStorage.clear();
		coldCache.clear();
		viewMemory.inboxTab = "pending";
		viewMemory.scroll.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		for (const s of stores.splice(0)) resetOwnerRailRuntime(s);
		act(() => root.unmount());
		container.remove();
		coldCache.clear();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it(
		"InboxRail pending tab shows error + retry (not '0 / 暂无待处理工单') when /api/issues/owner-rail " +
			"returns 503 and recovers on retry",
		async () => {
		const store = new SyncStore();
		stores.push(store);
		store.hydrate(makeBootstrap({ epoch: "ep-i5071-rail", seq: 10, serverTime: NOW, openIssues: [] }));

		let calls = 0;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			expect(String(input)).toBe(OWNER_RAIL_PATH);
			calls += 1;
			if (calls === 1) return jsonRes({ code: "SERVICE_UNAVAILABLE", error: "Service Unavailable" }, 503);
			return jsonRes(makeOwnerRail({
				pending: [makeOwnerRailItem({ id: "I5071", title: "重试恢复的待处理工单", attentionKind: "needs_reply",
					openRequestCount: 1, lastActivityAt: NOW })],
			}));
		}) as unknown as typeof fetch;

		await act(async () => {
			root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} fetchImpl={fetchImpl} />);
			await flush();
		});

		expect(calls).toBe(1);
		expect(container.querySelector("[data-inbox-count]")?.textContent).toBe("—");
		expect(container.textContent).not.toContain("暂无待处理工单");
		const errBox = container.querySelector('[data-inbox-error="pending"]');
		expect(errBox?.getAttribute("role")).toBe("alert");
		expect(errBox?.textContent).toContain("服务暂时不可用");
		const retryBtn = container.querySelector<HTMLButtonElement>("[data-inbox-retry]");
		expect(retryBtn).not.toBeNull();

		await act(async () => {
			retryBtn!.click();
			await flush();
		});

		expect(calls).toBe(2);
		expect(container.querySelector('[data-inbox-error="pending"]')).toBeNull();
		expect(container.querySelector("[data-inbox-count]")?.textContent).toBe("1");
		expect(container.querySelector('[data-inbox-item="I5071"]')).not.toBeNull();
	});

	it(
		"SyncEngine.resync preserves prefetched /api/issues/owner-rail 503 error instead of swallowing " +
			"it into fake empty state",
		async () => {
		const store = new SyncStore();
		stores.push(store);
		let railAttempts = 0;
		const engine = new SyncEngine({
			store,
			createChannel: () => null,
			createEventSource: () => makeNoopEventSource(),
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === OWNER_RAIL_PATH) {
					railAttempts += 1;
					throw new ApiError("Service Unavailable", { status: 503, code: "SERVICE_UNAVAILABLE" });
				}
				if (path === "/api/bootstrap") return makeBootstrap({ epoch: "ep-i5071-sync", seq: 11,
					serverTime: NOW, openIssues: [] }) as unknown as T;
				throw new Error(`unexpected ${path}`);
			},
		});

		const fetchImpl = vi.fn(async () => {
			railAttempts += 1;
			return jsonRes(makeOwnerRail({
				pending: [makeOwnerRailItem({ id: "I5079", title: "预取失败后手动重试恢复", attentionKind: "unread",
					isUnread: true, lastActivityAt: NOW })],
			}));
		}) as unknown as typeof fetch;

		await act(async () => {
			await engine.resync();
			await flush();
		});
		expect(railAttempts).toBe(1);

		await act(async () => {
			root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} fetchImpl={fetchImpl} />);
			await flush();
		});
		// Mounting InboxRail does not trigger a duplicate fetch; it surfaces resync's 503 error immediately
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(container.querySelector('[data-inbox-error="pending"]')?.getAttribute("role")).toBe("alert");
		expect(container.textContent).not.toContain("暂无待处理工单");

		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-inbox-retry]")!.click();
			await flush();
		});
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(container.querySelector('[data-inbox-item="I5079"]')).not.toBeNull();
		act(() => engine.stop());
	});

	it(
		"InboxRail done tab shows error + retry (not '暂无已完成工单') when /api/issues?state=closed returns " +
			"503, and shows true empty state on 200 []",
		async () => {
		const store = new SyncStore();
		stores.push(store);
		store.hydrate(makeBootstrap({ epoch: "ep-i5071-done", seq: 12, serverTime: NOW, openIssues: [] }), makeOwnerRail({}));

		let doneCalls = 0;
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			if (url.includes("/api/issues?state=closed")) {
				doneCalls += 1;
				if (doneCalls === 1) return jsonRes({ error: "Service Unavailable" }, 503);
				return jsonRes({ issues: [makeIssue({ id: "I5072", title: "重试恢复的已完成工单", status: "done",
					state: "done", updatedAt: NOW })] });
			}
			return jsonRes(makeOwnerRail({}));
		});

		viewMemory.inboxTab = "done";
		await act(async () => {
			root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} />);
			await flush();
		});

		expect(doneCalls).toBe(1);
		expect(container.textContent).not.toContain("暂无已完成工单");
		expect(container.querySelector('[data-inbox-error="done"]')?.getAttribute("role")).toBe("alert");
		const retryBtn = container.querySelector<HTMLButtonElement>("[data-inbox-retry]");
		expect(retryBtn).not.toBeNull();

		await act(async () => {
			retryBtn!.click();
			await flush();
		});

		expect(doneCalls).toBe(2);
		expect(container.querySelector('[data-inbox-error="done"]')).toBeNull();
		expect(container.querySelector('[data-inbox-item="I5072"]')).not.toBeNull();

		// True empty 200 [] still renders real empty state with no error alert
		const emptyStore = new SyncStore();
		stores.push(emptyStore);
		emptyStore.hydrate(makeBootstrap({ epoch: "ep-i5071-done-empty", seq: 15, serverTime: NOW,
			openIssues: [] }), makeOwnerRail({}));
		coldCache.clear();
		fetchSpy.mockImplementation(async () => jsonRes({ issues: [] }));
		await act(async () => {
			root.render(<InboxRail key="empty" selectedIssueId={null} onSelectIssue={() => {}} store={emptyStore} />);
			await flush();
		});
		expect(container.querySelector('[data-inbox-error="done"]')).toBeNull();
		expect(container.textContent).toContain("暂无已完成工单");
	});

	it(
		"KanbanBoard closed column surfaces error + retry on /api/issues?state=closed 503 (both " +
			"unfiltered and filtered) and recovers on retry",
		async () => {
		const store = new SyncStore();
		stores.push(store);
		store.hydrate(makeBootstrap({
			epoch: "ep-i5071-board",
			seq: 13,
			serverTime: NOW,
			openIssues: [makeIssue({ id: "I1001", title: "进行中任务", status: "doing", state: "doing", updatedAt: NOW })],
		}));

		let doneCalls = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			if (url.includes("/api/issues?state=closed")) {
				doneCalls += 1;
				if (doneCalls === 1) return new Response("", { status: 503 });
				return jsonRes({ issues: [makeIssue({ id: "I5073", title: "归档目标工单", status: "done", state: "done",
					updatedAt: NOW })] });
			}
			return jsonRes({ issues: [] });
		});

		await act(async () => {
			root.render(<KanbanBoard store={store} />);
			await flush();
		});

		expect(doneCalls).toBe(1);
		const closedCol = container.querySelector('[data-kanban-column="closed"]')!;
		expect(closedCol.textContent).not.toContain("暂无工单");
		expect(closedCol.querySelector("[data-kanban-done-error]")?.getAttribute("role")).toBe("alert");
		expect(closedCol.querySelector('[data-kanban-count="closed"]')?.textContent).toBe("—");

		// Filtering for a done issue must not falsely claim "没有匹配的工单" across all 5 columns
		const searchInput = container.querySelector<HTMLInputElement>("[data-kanban-search]")!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, "归档目标");
			searchInput.dispatchEvent(new Event("input", { bubbles: true }));
			await flush();
		});
		expect(closedCol.textContent).not.toContain("没有匹配的工单");
		expect(container.querySelector('[data-kanban-column="todo"]')?.textContent).not.toContain("没有匹配的工单");

		const retryBtn = closedCol.querySelector<HTMLButtonElement>("[data-kanban-done-retry]")!;
		expect(retryBtn).not.toBeNull();
		await act(async () => {
			retryBtn.click();
			await flush();
		});

		expect(doneCalls).toBe(2);
		expect(closedCol.querySelector("[data-kanban-done-error]")).toBeNull();
		expect(closedCol.querySelector('[data-kanban-card="I5073"]')).not.toBeNull();
		expect(closedCol.querySelector('[data-kanban-count="closed"]')?.textContent).toBe("1");
	});

	it(
		"CommandPalette surfaces error + retry on /api/search 503 instead of '没有匹配的结果', keeps local " +
			"matches usable, and recovers on retry",
		async () => {
		let searchCalls = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = new URL(String(input), location.href);
			if (url.pathname === "/api/search") {
				searchCalls += 1;
				if (searchCalls === 1 || searchCalls === 3) return jsonRes({ code: "SERVICE_UNAVAILABLE",
					error: "Service Unavailable" }, 503);
				return jsonRes({ hits: [{ kind: "issue", id: "I5074", title: "检索恢复工单", snippet: "命中全文索引" }] });
			}
			return jsonRes({ issues: [], items: [] });
		});

		const store = new SyncStore();
		stores.push(store);
		await act(async () => {
			root.render(<CommandPalette open store={store} onClose={() => {}} />);
			await flush();
		});

		const input = container.querySelector<HTMLInputElement>("input[role=combobox]")!;
		const type = (value: string) => act(() => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});

		// 1. Zero local matches + 503 -> must show error + retry, NOT "没有匹配的结果"
		type("全文检索目标");
		await act(async () => { await vi.advanceTimersByTimeAsync(200); await flush(); });
		expect(searchCalls).toBe(1);
		expect(container.textContent).not.toContain("没有匹配的结果");
		expect(container.querySelector("[data-command-search-error]")?.getAttribute("role")).toBe("alert");
		const retryBtn = container.querySelector<HTMLButtonElement>("[data-command-search-retry]")!;
		expect(retryBtn).not.toBeNull();

		// Retry recovers immediately
		await act(async () => {
			retryBtn.click();
			await flush();
		});
		expect(searchCalls).toBe(2);
		expect(container.querySelector("[data-command-search-error]")).toBeNull();
		expect(container.querySelector('[data-command-item="issue:I5074"]')).not.toBeNull();

		// 2. Local match + 503 -> local match remains usable AND non-blocking error + retry banner appears
		type("设置");
		await act(async () => { await vi.advanceTimersByTimeAsync(200); await flush(); });
		expect(searchCalls).toBe(3);
		expect(container.querySelector('[data-command-item="route:settings"]')).not.toBeNull();
		expect(container.querySelector("[data-command-search-error]")?.getAttribute("role")).toBe("alert");
		expect(container.querySelector("[data-command-search-retry]")).not.toBeNull();
	});
});
