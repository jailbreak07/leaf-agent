// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, OwnerRailProjection, WireActor, WireOwnerRailItem } from "@/core/protocol/types.ts";
import { clearDraftAttachments, readDraftAttachments } from "@/core/state/draft-attachments.ts";
import { DRAFT_PREFIX, readDraft, resetDraftMemory } from "@/core/state/drafts.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { RECENT_DONE_PAGE_LIMIT } from "@/data/issue-feeds.ts";
import { resetOwnerRailRuntime } from "@/data/owner-rail.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { viewMemory } from "@/ui/view-memory.ts";
import { makeBootstrap, makeIssue } from "../helpers/fixtures.ts";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const NOW = Date.UTC(2026, 11, 25, 11, 0, 0);

function jsonRes(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

async function flush(ticks = 5): Promise<void> {
	for (let i = 0; i < ticks; i += 1) {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
	}
}

function setFieldValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
	const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
	Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
}

function pickInputFiles(input: HTMLInputElement, files: File[]): void {
	Object.defineProperty(input, "files", { value: files, configurable: true });
	input.dispatchEvent(new Event("change", { bubbles: true }));
}

function dispatchDropFiles(el: HTMLElement, files: File[]): void {
	const dt = {
		files,
		items: files.map((f) => ({ kind: "file", type: f.type, getAsFile: () => f })),
		types: ["Files"],
		dropEffect: "none",
	};
	for (const type of ["dragenter", "dragover", "drop"] as const) {
		const ev = new Event(type, { bubbles: true, cancelable: true });
		Object.defineProperty(ev, "dataTransfer", { value: dt });
		el.dispatchEvent(ev);
	}
}

function dispatchPasteFiles(el: HTMLElement, files: File[]): void {
	const ev = new Event("paste", { bubbles: true, cancelable: true });
	Object.defineProperty(ev, "clipboardData", {
		value: {
			files,
			items: files.map((f) => ({ kind: "file", type: f.type, getAsFile: () => f })),
			types: ["Files"],
		},
	});
	el.dispatchEvent(ev);
}

function makeRailItem(overrides: Partial<WireOwnerRailItem> & { id: string; num: number; title: string }): WireOwnerRailItem {
	const { id, num, title, ...rest } = overrides;
	return {
		id,
		num,
		title,
		status: "done",
		priority: 2,
		projectId: null,
		assigneeId: "agent1",
		deferUntil: null,
		createdBy: "user",
		createdAt: NOW - 100_000,
		updatedAt: NOW - 1_000,
		ownerExposedAt: NOW - 100_000,
		section: "recent",
		attentionKind: null,
		openRequestCount: 0,
		openRequests: [],
		latestOpenRequestAt: 0,
		latestVisibleSeq: 0,
		lastReadSeq: 0,
		lastReadAt: 0,
		manualUnread: false,
		starred: false,
		isUnread: false,
		lastActivityAt: NOW - 1_000,
		latestClose: null,
		result: null,
		...rest,
	};
}

function makeRail(items: { pending?: WireOwnerRailItem[]; recent?: WireOwnerRailItem[] }): OwnerRailProjection {
	const pending = items.pending ?? [];
	const recent = items.recent ?? [];
	const exposedRecent = recent.filter((i) => i.ownerExposedAt > 0);
	return {
		pending,
		recent,
		counts: {
			pending: pending.length,
			pendingNeedsReply: pending.filter((i) => i.attentionKind === "needs_reply").length,
			pendingUnread: pending.filter((i) => i.attentionKind === "unread").length,
			recent: exposedRecent.length,
			unread: [...pending, ...exposedRecent].filter((i) => i.isUnread).length,
			totalExposed: pending.length + exposedRecent.length,
		},
	};
}

function scrollVirtualListToBottom(scrollEl: HTMLElement | null): void {
	if (!scrollEl) return;
	Object.defineProperty(scrollEl, "scrollTop", { value: 200_000, configurable: true, writable: true });
	scrollEl.dispatchEvent(new Event("scroll", { bubbles: true }));
}

describe("InboxRail done cursor pagination, full starred recall, and KanbanBoard draft/mobile UX", () => {
	let container: HTMLDivElement;
	let root: Root;
	let origCreateObjectURL: typeof URL.createObjectURL;
	let origRevokeObjectURL: typeof URL.revokeObjectURL;

	beforeEach(() => {
		localStorage.clear();
		resetDraftMemory();
		clearDraftAttachments("kanban-create");
		coldCache.clear();
		viewMemory.inboxTab = "pending";
		viewMemory.overviewIssueId = null;
		viewMemory.scroll.clear();
		Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
		origCreateObjectURL = URL.createObjectURL;
		origRevokeObjectURL = URL.revokeObjectURL;
		let seq = 0;
		URL.createObjectURL = vi.fn(() => `blob:http://localhost/kanban-preview-${++seq}`);
		URL.revokeObjectURL = vi.fn();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		URL.createObjectURL = origCreateObjectURL;
		URL.revokeObjectURL = origRevokeObjectURL;
		vi.restoreAllMocks();
		act(() => root.unmount());
		container.remove();
	});

	it("eliminates the 30-vs-200 capacity inversion and pages through all historical closed issues via cursor loadMore in InboxRail and KanbanBoard", async () => {
		expect(RECENT_DONE_PAGE_LIMIT).toBeGreaterThanOrEqual(200);
		const totalClosed = RECENT_DONE_PAGE_LIMIT + 25;
		const allClosedRows = Array.from({ length: totalClosed }, (_, idx) => {
			const num = totalClosed - idx;
			return {
				id: `I${num}`,
				num,
				title: `归档已完成工单 ${num}`,
				status: num === 3 ? "cancelled" : "done",
				state: num === 3 ? "cancelled" : "done",
				priority: 2,
				updatedAt: NOW - idx * 1_000,
				starred: false,
			};
		});
		const recent200 = allClosedRows.slice(0, 200).map((row) =>
			makeRailItem({
				id: row.id,
				num: row.num,
				title: row.title,
				status: row.status,
				updatedAt: row.updatedAt,
				lastActivityAt: row.updatedAt,
			}),
		);

		const store = new SyncStore();
		store.hydrate(makeBootstrap({ epoch: "ep-done-paging", seq: 12, serverTime: NOW, openIssues: [] } as Partial<BootstrapResponse>));
		const railPayload = makeRail({ recent: recent200 });
		store.setOwnerRail(railPayload);

		let failNextCursor = true;
		const requestedUrls: string[] = [];
		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			requestedUrls.push(url);
			if (url.includes("/api/issues/owner-rail")) return jsonRes(railPayload);
			if (url.includes("/api/issues?state=closed")) {
				const parsed = new URL(url, "http://localhost");
				const limit = Number(parsed.searchParams.get("limit") ?? "30");
				const cursor = Number(parsed.searchParams.get("cursor") ?? "0");
				if (cursor > 0 && failNextCursor) {
					failNextCursor = false;
					return jsonRes({ error: "网关游标读取超时" }, 502);
				}
				const slice = allClosedRows.slice(cursor, cursor + limit);
				const nextOffset = cursor + slice.length;
				const more = nextOffset < allClosedRows.length;
				return jsonRes({
					issues: slice,
					total: allClosedRows.length,
					more,
					next: more ? String(nextOffset) : null,
				});
			}
			return jsonRes({});
		});
		vi.stubGlobal("fetch", fetchMock);

		let latestOrder: readonly string[] = [];
		await act(async () => {
			root.render(
				<InboxRail
					selectedIssueId={null}
					onSelectIssue={() => {}}
					onOrderChange={(ids) => {
						latestOrder = ids;
					}}
					store={store}
					fetchImpl={fetchMock as unknown as typeof fetch}
				/>,
			);
		});
		await flush();

		// Default "pending" tab shows 200 recent items.
		expect(latestOrder).toHaveLength(200);

		// Switching to "done" immediately loads RECENT_DONE_PAGE_LIMIT (300 > 200) and displays full total (325).
		await act(async () => {
			container.querySelector<HTMLButtonElement>('[data-inbox-tab="done"]')?.click();
		});
		await flush();

		expect(latestOrder).toHaveLength(RECENT_DONE_PAGE_LIMIT);
		expect(container.querySelector("[data-inbox-count]")?.textContent).toBe(String(totalClosed));
		expect(container.querySelector('[data-inbox-item]')?.getAttribute("aria-setsize")).toBe(String(RECENT_DONE_PAGE_LIMIT));

		// Scroll virtual list to bottom to bring the load-more footer row into view.
		await act(async () => {
			scrollVirtualListToBottom(container.querySelector<HTMLElement>('[role="listbox"]'));
		});
		await flush(2);

		const loadMoreBtn = container.querySelector<HTMLButtonElement>("[data-inbox-load-more]");
		expect(loadMoreBtn).not.toBeNull();
		expect(loadMoreBtn?.textContent).toContain(`加载更多（已显示 ${RECENT_DONE_PAGE_LIMIT} / ${totalClosed}）`);

		// First loadMore attempt hits transient 502 and renders inline retry prompt.
		await act(async () => {
			loadMoreBtn?.click();
		});
		await flush();
		expect(container.querySelector("[data-inbox-load-more-error]")?.textContent).toContain("网关游标读取超时");
		expect(container.querySelector("[data-inbox-load-more]")?.textContent).toContain("重试加载更多");

		// Second click retries cursor=300, loads the remaining 25 oldest issues (including I1), and hides load-more.
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-inbox-load-more]")?.click();
		});
		await flush();

		expect(requestedUrls.filter((u) => u.includes(`cursor=${RECENT_DONE_PAGE_LIMIT}`))).toHaveLength(2);
		expect(latestOrder).toHaveLength(totalClosed);
		expect(latestOrder[0]).toBe(`I${totalClosed}`);
		expect(latestOrder[latestOrder.length - 1]).toBe("I1");
		expect(container.querySelector("[data-inbox-load-more]")).toBeNull();

		// KanbanBoard closed column shares the same total count and cursor loadMore pagination.
		coldCache.clear();
		failNextCursor = false;
		await act(async () => {
			root.render(<KanbanBoard store={store} fetchImpl={fetchMock as unknown as typeof fetch} />);
		});
		await flush();

		expect(container.querySelector('[data-kanban-count="closed"]')?.textContent).toBe(String(totalClosed));
		const closedCol = container.querySelector<HTMLElement>('[data-kanban-column="closed"]');
		expect(closedCol).not.toBeNull();
		await act(async () => {
			scrollVirtualListToBottom(closedCol!.querySelector<HTMLElement>(".overflow-y-auto"));
		});
		await flush(2);

		const kanbanLoadMore = closedCol!.querySelector<HTMLButtonElement>("[data-kanban-load-more]");
		expect(kanbanLoadMore).not.toBeNull();
		expect(kanbanLoadMore?.textContent).toContain(`加载更多（已显示 ${RECENT_DONE_PAGE_LIMIT} / ${totalClosed}）`);

		await act(async () => {
			kanbanLoadMore?.click();
		});
		await flush();
		expect(closedCol!.querySelector("[data-kanban-load-more]")).toBeNull();

		resetOwnerRailRuntime(store);
	});

	it("recalls 100% of starred issues in the 标记 tab — including >300 historical closed, unexposed internal closed, and cancelled issues — without leaking unexposed internal issues into 近期处理", async () => {
		// Seed localStorage with historical closed I1 (outside 300-item window), unexposed internal I900,
		// historical cancelled I901, newest closed I350, plus stale local I902 (explicitly unstarred on server).
		localStorage.setItem("leaf.pref.flaggedIssues", JSON.stringify(["I1", "I900", "I901", "I350", "I902"]));

		const store = new SyncStore();
		store.hydrate(makeBootstrap({ epoch: "ep-flag-recall", seq: 20, serverTime: NOW, openIssues: [] } as Partial<BootstrapResponse>));
		// owner-rail projects newest exposed I350 + unexposed internal starred I900 (ownerExposedAt: 0).
		const railPayload = makeRail({
			recent: [
				makeRailItem({ id: "I350", num: 350, title: "最新已完成星标单", status: "done", starred: true, ownerExposedAt: NOW - 500, lastActivityAt: NOW - 500 }),
				makeRailItem({ id: "I900", num: 900, title: "内部未暴露已结星标单", status: "done", starred: true, ownerExposedAt: 0, lastActivityAt: NOW - 50_000 }),
			],
		});
		store.setOwnerRail(railPayload);

		const summaryCalls: string[][] = [];
		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/issues/owner-rail")) return jsonRes(railPayload);
			if (url.includes("/api/issues?state=closed")) {
				// First page of 300 closed issues (I51..I350) — I1, I900, I901 are all outside this window!
				const rows = Array.from({ length: 300 }, (_, idx) => {
					const num = 350 - idx;
					return {
						id: `I${num}`,
						num,
						title: num === 350 ? "最新已完成星标单" : `归档单 ${num}`,
						status: "done",
						state: "done",
						priority: 2,
						updatedAt: NOW - idx * 100,
						starred: num === 350,
					};
				});
				return jsonRes({ issues: rows, total: 350, more: true, next: "300" });
			}
			if (url.startsWith("/api/issues?ids=")) {
				const ids = url.split("=")[1]!.split(",");
				summaryCalls.push(ids);
				const issues = [
					{ id: "I1", num: 1, title: "最早第 1 号历史已结星标单", status: "done", state: "done", priority: 1, updatedAt: NOW - 900_000, starred: true },
					{ id: "I901", num: 901, title: "历史已取消星标单", status: "cancelled", state: "cancelled", priority: 2, updatedAt: NOW - 800_000, starred: true },
					{ id: "I902", num: 902, title: "已在其他设备取消星标的旧单", status: "done", state: "done", priority: 2, updatedAt: NOW - 700_000, starred: false },
				];
				return jsonRes({ issues: issues.filter(row => ids.includes(row.id)) });
			}
			return jsonRes({});
		});
		vi.stubGlobal("fetch", fetchMock);

		let latestOrder: readonly string[] = [];
		await act(async () => {
			root.render(
				<InboxRail
					selectedIssueId={null}
					onSelectIssue={() => {}}
					onOrderChange={(ids) => {
						latestOrder = ids;
					}}
					store={store}
					fetchImpl={fetchMock as unknown as typeof fetch}
				/>,
			);
		});
		await flush();

		// In "待处理" tab, unexposed internal starred I900 (ownerExposedAt: 0) MUST NOT leak into "近期处理".
		expect(container.querySelector('[data-inbox-item="I350"]')).not.toBeNull();
		expect(container.querySelector('[data-inbox-item="I900"]')).toBeNull();

		// Switch to "标记" tab: I350 (recent), I900 (internal starred), I901 (backfilled cancelled), and I1 (backfilled >300 historical done) all appear!
		await act(async () => {
			container.querySelector<HTMLButtonElement>('[data-inbox-tab="flag"]')?.click();
		});
		await flush();

		expect(summaryCalls).toEqual([["I1", "I901", "I902"]]);
		expect(latestOrder).toEqual(["I350", "I900", "I901", "I1"]);
		expect(container.querySelector("[data-inbox-count]")?.textContent).toBe("4");
		expect(container.querySelector('[data-inbox-item="I350"]')).not.toBeNull();
		expect(container.querySelector('[data-inbox-item="I900"]')).not.toBeNull();
		expect(container.querySelector('[data-inbox-item="I901"]')).not.toBeNull();
		expect(container.querySelector('[data-inbox-status="I901"]')?.textContent).toBe("已取消");
		expect(container.querySelector('[data-inbox-item="I1"]')).not.toBeNull();
		expect(container.querySelector('[data-inbox-status="I1"]')?.textContent).toBe("已完成");
		expect(container.querySelector('[data-inbox-item="I902"]')).toBeNull();

		resetOwnerRailRuntime(store);
	});

	it("persists KanbanBoard create-issue drafts & attachments across Esc/route unmount, supports file picker + drag-drop + paste + failed upload retry + explicit clear, and cleans up on submit", async () => {
		const store = new SyncStore();
		const actors: WireActor[] = [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW }];
		store.hydrate(makeBootstrap({ epoch: "ep-kanban-draft", seq: 5, serverTime: NOW, actors, openIssues: [] } as Partial<BootstrapResponse>));

		let failNextImageUpload = false;
		let uploadCount = 0;
		const createdBodies: Array<{ title: string; priority: number; body: string; assignee: string | null }> = [];

		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/api/issues?state=closed")) return jsonRes({ issues: [], total: 0, more: false });
			if (init?.method === "POST" && (url.endsWith("/api/images") || url.endsWith("/api/files"))) {
				uploadCount += 1;
				if (failNextImageUpload) {
					failNextImageUpload = false;
					return jsonRes({ error: "网关临时抖动 500" }, 500);
				}
				const isImg = url.endsWith("/api/images");
				return jsonRes(
					isImg
						? { id: `img-${uploadCount}`, url: `/api/images/img-${uploadCount}` }
						: { id: `att-${uploadCount}`, url: `/api/files/att-${uploadCount}` },
				);
			}
			if (init?.method === "POST" && url.endsWith("/api/issues")) {
				const payload = JSON.parse(String(init.body ?? "{}")) as { title: string; priority: number; body: string; assignee: string | null };
				createdBodies.push(payload);
				return jsonRes({ issue: { id: "I888", num: 888, title: payload.title, status: "todo", state: "todo", priority: payload.priority, updatedAt: NOW } });
			}
			return jsonRes({ ok: true });
		});
		vi.stubGlobal("fetch", fetchMock);

		await act(async () => {
			root.render(<KanbanBoard store={store} fetchImpl={fetchMock as unknown as typeof fetch} />);
		});
		await flush();

		// Open "新建工单" modal.
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-kanban-new-issue]")?.click();
		});
		await flush(2);

		const titleInput = document.querySelector<HTMLInputElement>("[data-create-issue-title]")!;
		const bodyInput = document.querySelector<HTMLTextAreaElement>("[data-create-issue-body]")!;
		const fileInput = document.querySelector<HTMLInputElement>("[data-create-issue-file-input]")!;
		const dropzone = document.querySelector<HTMLElement>("[data-create-issue-dropzone]")!;
		expect(titleInput).not.toBeNull();
		expect(fileInput).not.toBeNull();
		expect(document.querySelector("[data-create-issue-attach]")).not.toBeNull();

		// Fill title, priority P1, body, upload 1 image via file picker, drop 1 file, and paste 1 inline screenshot.
		await act(async () => {
			setFieldValue(titleInput, "线上支付网关偶发 502 排查");
			document.querySelector<HTMLButtonElement>('[data-create-issue-priority="1"]')?.click();
			setFieldValue(bodyInput, "错误日志上下文：");
		});
		await act(async () => {
			pickInputFiles(fileInput, [new File([new Uint8Array([1, 2, 3])], "arch-topology.png", { type: "image/png" })]);
		});
		await flush();
		await act(async () => {
			dispatchDropFiles(dropzone, [new File(["trace log"], "gateway-trace.pdf", { type: "application/pdf" })]);
		});
		await flush();
		await act(async () => {
			bodyInput.setSelectionRange(bodyInput.value.length, bodyInput.value.length);
			dispatchPasteFiles(bodyInput, [new File([new Uint8Array([4, 5, 6])], "paste-shot.png", { type: "image/png" })]);
		});
		await flush();

		expect(document.querySelectorAll("[data-create-issue-attachment]")).toHaveLength(3);
		expect(document.querySelectorAll("[data-create-issue-attachment-preview]").length).toBeGreaterThanOrEqual(2);
		expect(document.querySelectorAll("[data-create-issue-crop]")).toHaveLength(2);
		expect(bodyInput.value).toContain("![paste-shot.png](/api/images/img-3)");

		// Press Cancel / Esc and unmount KanbanBoard completely (simulating switching route to Main Chat and returning).
		await act(async () => {
			document.querySelector<HTMLButtonElement>('dialog[data-dialog-role="kanban-create-issue"] footer button')?.click();
		});
		await flush(2);
		expect(document.querySelector('dialog[data-dialog-role="kanban-create-issue"]')).toBeNull();

		act(() => root.unmount());
		root = createRoot(container);

		await act(async () => {
			root.render(<KanbanBoard store={store} fetchImpl={fetchMock as unknown as typeof fetch} />);
		});
		await flush();

		// Reopen "新建工单" after route remount: title, P1, body, and all 3 attachments are intact!
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-kanban-new-issue]")?.click();
		});
		await flush(2);

		expect(document.querySelector<HTMLInputElement>("[data-create-issue-title]")?.value).toBe("线上支付网关偶发 502 排查");
		expect(document.querySelector('[data-create-issue-priority="1"]')?.getAttribute("aria-checked")).toBe("true");
		expect(document.querySelector<HTMLTextAreaElement>("[data-create-issue-body]")?.value).toContain("![paste-shot.png](/api/images/img-3)");
		expect(document.querySelectorAll("[data-create-issue-attachment]")).toHaveLength(3);

		// Simulate transient 500 failure on a newly selected screenshot: failed chip is retained with retry button, blocking submit until retried.
		failNextImageUpload = true;
		await act(async () => {
			pickInputFiles(document.querySelector<HTMLInputElement>("[data-create-issue-file-input]")!, [
				new File([new Uint8Array([7, 8, 9])], "flaky-shot.png", { type: "image/png" }),
			]);
		});
		await flush();

		const failedChip = document.querySelector('[data-create-issue-attachment-status="failed"]');
		expect(failedChip).not.toBeNull();
		expect(document.querySelector<HTMLButtonElement>("[data-create-issue-save]")?.disabled).toBe(true);
		const retryBtn = document.querySelector<HTMLButtonElement>("[data-create-issue-retry-attachment]")!;
		expect(retryBtn).not.toBeNull();

		// Retry succeeds in-place and re-enables submission.
		await act(async () => {
			retryBtn.click();
		});
		await flush();

		expect(document.querySelector('[data-create-issue-attachment-status="failed"]')).toBeNull();
		expect(document.querySelectorAll('[data-create-issue-attachment-status="ready"]')).toHaveLength(4);
		expect(document.querySelector<HTMLButtonElement>("[data-create-issue-save]")?.disabled).toBe(false);

		// Submit via "先记下来": inline pasted URL is NOT duplicated, while file-input & dropped attachments are appended; draft storage is cleared.
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-create-issue-save]")?.click();
		});
		await flush();

		expect(createdBodies).toHaveLength(1);
		expect(createdBodies[0]!.title).toBe("线上支付网关偶发 502 排查");
		expect(createdBodies[0]!.priority).toBe(1);
		expect(createdBodies[0]!.body).toContain("![arch-topology.png](/api/images/img-1)");
		expect(createdBodies[0]!.body).toContain("[gateway-trace.pdf](/api/files/att-2)");
		expect(createdBodies[0]!.body).toContain("![flaky-shot.png](/api/images/img-5)");
		expect(createdBodies[0]!.body.match(/\/api\/images\/img-3/g)).toHaveLength(1);
		expect(readDraft(`${DRAFT_PREFIX}kanban-create-title`)).toBe("");
		expect(readDraft(`${DRAFT_PREFIX}kanban-create-body`)).toBe("");
		expect(readDraftAttachments("kanban-create")).toEqual([]);

		// Reopen, write a scratch draft, and verify explicit "清空草稿" resets everything cleanly.
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-kanban-new-issue]")?.click();
		});
		await flush(2);
		await act(async () => {
			setFieldValue(document.querySelector<HTMLInputElement>("[data-create-issue-title]")!, "临时草稿");
			document.querySelector<HTMLButtonElement>('[data-create-issue-priority="0"]')?.click();
		});
		expect(readDraft(`${DRAFT_PREFIX}kanban-create-title`)).toBe("临时草稿");

		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-create-issue-clear]")?.click();
		});
		await flush(2);
		expect(document.querySelector<HTMLInputElement>("[data-create-issue-title]")?.value).toBe("");
		expect(document.querySelector('[data-create-issue-priority="2"]')?.getAttribute("aria-checked")).toBe("true");
		expect(readDraft(`${DRAFT_PREFIX}kanban-create-title`)).toBe("");
	});

	it("auto-selects the first non-empty column on 390px mobile /board when 待办 is empty", async () => {
		Object.defineProperty(window, "innerWidth", { value: 390, configurable: true, writable: true });
		act(() => {
			window.dispatchEvent(new Event("resize"));
		});

		const store = new SyncStore();
		const doingIssue = makeIssue({ id: "I501", title: "进行中活跃任务", status: "doing", state: "doing", assigneeId: "agent1", updatedAt: NOW });
		store.hydrate(makeBootstrap({ epoch: "ep-mobile-board", seq: 3, serverTime: NOW, openIssues: [doingIssue] } as Partial<BootstrapResponse>));

		const fetchMock = vi.fn(async () => jsonRes({ issues: [], total: 0, more: false }));
		vi.stubGlobal("fetch", fetchMock);

		await act(async () => {
			root.render(<KanbanBoard store={store} fetchImpl={fetchMock as unknown as typeof fetch} />);
		});
		await flush();

		expect(container.querySelector("[data-kanban-root]")?.getAttribute("data-kanban-mobile-col")).toBe("doing");
		expect(container.querySelector('[data-kanban-jump="doing"]')?.getAttribute("aria-selected")).toBe("true");
		expect(container.querySelector('[data-kanban-jump="todo"]')?.getAttribute("aria-selected")).toBe("false");
	});
});
