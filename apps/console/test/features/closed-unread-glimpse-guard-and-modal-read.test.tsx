// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, OwnerRailProjection, WireArtifactTab, WireOwnerRailItem } from "@/core/protocol/types.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { resetOwnerRailRuntime } from "@/data/owner-rail.ts";
import { syncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { WorkbenchShell } from "@/features/workbench/WorkbenchShell.tsx";
import { makeBootstrap as makeBootstrapBase } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 25, 10, 0, 0);

function setPageHidden(hidden: boolean): void {
	Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
	Object.defineProperty(document, "visibilityState", { value: hidden ? "hidden" : "visible", configurable: true });
	document.dispatchEvent(new Event("visibilitychange"));
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-closed-unread",
		seq: 50,
		serverTime: NOW,
		unreadCutoverAt: NOW - 3_600_000,
		actors: [{ id: "agent1", name: "Leaf", kind: "root", status: "idle", updatedAt: NOW }],
		...overrides,
	});
}

function makeClosedPendingRailItem(id: string, num: number, latestVisibleSeq: number): WireOwnerRailItem {
	return {
		id,
		num,
		title: `已结待看工单 ${id}`,
		status: "done",
		priority: 1,
		projectId: null,
		assigneeId: "agent1",
		deferUntil: null,
		createdBy: "agent1",
		createdAt: NOW - 10_000,
		updatedAt: NOW - 1_000,
		ownerExposedAt: NOW - 10_000,
		section: "pending",
		attentionKind: "unread",
		openRequestCount: 0,
		openRequests: [],
		latestOpenRequestAt: 0,
		latestVisibleSeq,
		lastReadSeq: 0,
		lastReadAt: 0,
		manualUnread: false,
		starred: false,
		isUnread: true,
		lastActivityAt: NOW - 1_000,
		latestClose: { id: num, issueId: id, status: "done", summary: "已完成交付", closedBy: "agent1", inboxSeq: null, createdAt: NOW - 500 },
		result: "已完成交付",
	};
}

function makeRailProjection(pending: WireOwnerRailItem[]): OwnerRailProjection {
	return {
		pending,
		recent: [],
		counts: {
			pending: pending.length,
			pendingNeedsReply: 0,
			pendingUnread: pending.length,
			recent: 0,
			unread: pending.length,
			totalExposed: pending.length,
		},
	};
}

function installImmediateIntersectionObserver() {
	class MockIntersectionObserver {
		private readonly cb: IntersectionObserverCallback;
		constructor(cb: IntersectionObserverCallback) {
			this.cb = cb;
		}
		observe(target: Element): void {
			this.cb(
				[
					{
						target,
						isIntersecting: true,
						intersectionRatio: 1,
						boundingClientRect: target.getBoundingClientRect(),
						intersectionRect: target.getBoundingClientRect(),
						rootBounds: null,
						time: 0,
					} as IntersectionObserverEntry,
				],
				this as unknown as IntersectionObserver,
			);
		}
		unobserve(): void {}
		disconnect(): void {}
		takeRecords(): IntersectionObserverEntry[] {
			return [];
		}
	}
	vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
}

async function waitForSelector(container: HTMLElement, selector: string, maxTries = 50): Promise<HTMLElement> {
	for (let i = 0; i < maxTries; i += 1) {
		const el = container.querySelector<HTMLElement>(selector);
		if (el) return el;
		await act(async () => {
			await new Promise((r) => setTimeout(r, 10));
		});
	}
	throw new Error(`Timed out waiting for ${selector}`);
}

async function waitForCondition(check: () => boolean, maxTries = 80): Promise<void> {
	for (let i = 0; i < maxTries; i += 1) {
		if (check()) return;
		await act(async () => {
			await new Promise((r) => setTimeout(r, 15));
		});
	}
	throw new Error("Timed out waiting for condition");
}

describe("closed unread auto-read without requiring Artifacts click", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		coldCache.clear();
		syncStore.reset();
		resetOwnerRailRuntime(syncStore);
		setPageHidden(false);
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		coldCache.clear();
		syncStore.reset();
		resetOwnerRailRuntime(syncStore);
		setPageHidden(false);
	});

	it("auto-reads and collapses a closed unread issue with unread deliverables after viewing the issue conclusion (without opening Artifacts)", async () => {
		installImmediateIntersectionObserver();
		syncStore.hydrate(makeBootstrap({ openIssues: [] }));
		syncStore.setOwnerRail(makeRailProjection([makeClosedPendingRailItem("I201", 201, 21)]));

		const reportPath = "deliverables/I201/audit-report.html";
		const reportTab: WireArtifactTab = {
			id: `path:${reportPath}`,
			kind: "html",
			label: "审计报告",
			path: reportPath,
			updatedAt: NOW,
		};
		const readCalls: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/issues/I201/read")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				readCalls.push(body);
				return Response.json({
					ok: true,
					issueId: "I201",
					lastReadSeq: body.lastReadSeq ?? 21,
					lastReadAt: NOW + 100,
					manualUnread: false,
					tabSeenAt: {},
				});
			}
			if (url.includes("/api/issues/I201")) {
				return Response.json({
					issue: {
						id: "I201",
						title: "已结待看工单 I201",
						state: "done",
						status: "done",
						priority: 1,
						body: `审计已完成：![[${reportPath}]]`,
						updatedAt: NOW,
						latestUnreadSeq: 21,
						lastReadSeq: 0,
						manualUnread: false,
						tabSeenAt: {},
						artifactTabs: [reportTab],
					},
					artifactTabs: [reportTab],
					replies: [
						{ id: "inbox:21", seq: 21, role: "assistant", senderId: "agent1", text: "报告已出，请查阅。", createdAt: NOW - 500 },
					],
					history: [],
				});
			}
			if (url.includes("/api/issues/owner-rail")) {
				return Response.json(makeRailProjection([]));
			}
			return Response.json({ ok: true });
		});
		vi.stubGlobal("fetch", fetchMock);

		act(() => {
			root.render(<ChatPane issueId="I201" fetchImpl={fetchMock} />);
		});
		const unreadRow = await waitForSelector(container, '[data-unread-seq="21"]');
		expect(unreadRow).not.toBeNull();

		await waitForCondition(() => readCalls.length > 0);

		// Viewing the closed issue conclusion for >=250ms auto-reads with bounded cursor + clearManualUnread: false WITHOUT opening Artifacts
		expect(readCalls).toHaveLength(1);
		expect(readCalls[0]).toMatchObject({ lastReadSeq: 21, clearManualUnread: false });
		expect(typeof readCalls[0]?.lastReadAt).toBe("number");
		expect(Number(readCalls[0]?.lastReadAt)).toBeGreaterThanOrEqual(NOW);
		expect(syncStore.getOwnerRail()?.pending).toEqual([]);
	});

	it("auto-reads a deliverable-only closed unread re-entry (no new inbox message) once detail settles, without clicking Artifacts", async () => {
		installImmediateIntersectionObserver();
		syncStore.hydrate(makeBootstrap({ openIssues: [] }));
		syncStore.setOwnerRail(
			makeRailProjection([
				{
					...makeClosedPendingRailItem("I203", 203, 21),
					lastReadSeq: 21,
					lastReadAt: NOW - 2_000,
					lastActivityAt: NOW,
				},
			]),
		);

		const reportV2Path = "deliverables/I203/report-v2.html";
		const reportV2Tab: WireArtifactTab = {
			id: `path:${reportV2Path}`,
			kind: "html",
			label: "更新后报告",
			path: reportV2Path,
			updatedAt: NOW,
		};
		const readCalls: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/issues/I203/read")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				readCalls.push(body);
				return Response.json({
					ok: true,
					issueId: "I203",
					lastReadSeq: 21,
					lastReadAt: NOW + 50,
					manualUnread: false,
					tabSeenAt: {},
				});
			}
			if (url.includes("/api/issues/I203")) {
				return Response.json({
					issue: {
						id: "I203",
						title: "交付物更新重入待看 I203",
						state: "done",
						status: "done",
						priority: 1,
						body: `已补充新版交付物：![[${reportV2Path}]]`,
						updatedAt: NOW,
						latestUnreadSeq: 0,
						lastReadSeq: 21,
						lastReadAt: NOW - 2_000,
						manualUnread: false,
						tabSeenAt: {},
						artifactTabs: [reportV2Tab],
					},
					artifactTabs: [reportV2Tab],
					replies: [
						{ id: "inbox:21", seq: 21, role: "assistant", senderId: "agent1", text: "初版已交付。", createdAt: NOW - 3_000 },
					],
					history: [],
				});
			}
			if (url.includes("/api/issues/owner-rail")) {
				return Response.json(makeRailProjection([]));
			}
			return Response.json({ ok: true });
		});
		vi.stubGlobal("fetch", fetchMock);

		act(() => {
			root.render(<ChatPane issueId="I203" fetchImpl={fetchMock} />);
		});
		await waitForSelector(container, '[data-message-id="inbox:21"]');

		await waitForCondition(() => readCalls.length > 0);

		expect(readCalls).toHaveLength(1);
		expect(readCalls[0]).toMatchObject({ lastReadSeq: 21, clearManualUnread: false });
		expect(typeof readCalls[0]?.lastReadAt).toBe("number");
		expect(Number(readCalls[0]?.lastReadAt)).toBeGreaterThanOrEqual(NOW);
		expect(syncStore.getOwnerRail()?.pending).toEqual([]);
	});

	it("auto-reads a pure-text closed unread issue immediately once visible without waiting on detail fetch", async () => {
		installImmediateIntersectionObserver();
		syncStore.hydrate(makeBootstrap({ openIssues: [] }));
		syncStore.setOwnerRail(makeRailProjection([makeClosedPendingRailItem("I202", 202, 22)]));

		const readCalls: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/issues/I202/read")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				readCalls.push(body);
				return Promise.resolve(Response.json({ ok: true, lastReadSeq: body.lastReadSeq ?? 22 }));
			}
			if (url.includes("/api/issues/I202")) {
				return new Promise<Response>(() => {});
			}
			return Promise.resolve(Response.json(makeRailProjection([])));
		});
		vi.stubGlobal("fetch", fetchMock);

		syncStore.applyBatch([
			{
				seq: 51,
				op: "upsert",
				entityType: "message",
				entityId: "inbox:22",
				payload: {
					id: "inbox:22",
					seq: 22,
					issueId: "I202",
					threadId: "issue:I202",
					role: "assistant",
					senderId: "agent1",
					text: "纯文字结单结论",
					createdAt: NOW - 200,
				},
			},
		]);

		act(() => {
			root.render(<ChatPane issueId="I202" fetchImpl={fetchMock} />);
		});
		await waitForSelector(container, '[data-unread-seq="22"]');

		await waitForCondition(() => readCalls.length > 0);
		expect(readCalls).toHaveLength(1);
		expect(readCalls[0]).toMatchObject({ lastReadSeq: 22, clearManualUnread: false });
		expect(typeof readCalls[0]?.lastReadAt).toBe("number");
	});

	it("preserves manual unread on a closed issue even while the issue is open in view", async () => {
		installImmediateIntersectionObserver();
		syncStore.hydrate(makeBootstrap({ openIssues: [] }));
		syncStore.setOwnerRail(
			makeRailProjection([
				{
					...makeClosedPendingRailItem("I204", 204, 24),
					lastReadSeq: 24,
					manualUnread: true,
				},
			]),
		);

		const readCalls: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/issues/I204/read")) {
				readCalls.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return Response.json({ ok: true });
			}
			if (url.includes("/api/issues/I204")) {
				return Response.json({
					issue: {
						id: "I204",
						title: "手动标未读的已结工单",
						state: "done",
						status: "done",
						priority: 1,
						body: "手动标记未读",
						updatedAt: NOW,
						latestUnreadSeq: 0,
						lastReadSeq: 24,
						manualUnread: true,
						artifactTabs: [],
					},
					artifactTabs: [],
					replies: [
						{ id: "inbox:24", seq: 24, role: "assistant", senderId: "agent1", text: "已结单。", createdAt: NOW - 500 },
					],
					history: [],
				});
			}
			return Response.json(makeRailProjection([]));
		});
		vi.stubGlobal("fetch", fetchMock);

		act(() => {
			root.render(<ChatPane issueId="I204" fetchImpl={fetchMock} />);
		});
		await waitForSelector(container, '[data-message-id="inbox:24"]');

		await act(async () => {
			await new Promise((r) => setTimeout(r, 400));
		});
		expect(readCalls).toEqual([]);
	});

	it("blocks auto-read when GET /api/issues/:id returns 500 and fires bounded auto-read only after Retry succeeds", async () => {
		installImmediateIntersectionObserver();
		syncStore.hydrate(makeBootstrap({ openIssues: [] }));
		syncStore.setOwnerRail(
			makeRailProjection([
				{
					...makeClosedPendingRailItem("I205", 205, 0),
					lastReadSeq: 0,
					lastReadAt: NOW - 2_000,
					lastActivityAt: NOW,
				},
			]),
		);

		let failDetail = true;
		const readCalls: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/issues/I205/read")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				readCalls.push(body);
				return Response.json({
					ok: true,
					issueId: "I205",
					lastReadSeq: body.lastReadSeq ?? 0,
					lastReadAt: body.lastReadAt ?? NOW,
					manualUnread: false,
					tabSeenAt: {},
				});
			}
			if (url.includes("/api/issues/I205")) {
				if (failDetail) {
					return new Response(JSON.stringify({ error: "Internal Server Error" }), {
						status: 500,
						headers: { "content-type": "application/json" },
					});
				}
				return Response.json({
					issue: {
						id: "I205",
						title: "服务端 500 恢复工单",
						state: "done",
						status: "done",
						priority: 1,
						body: "已结单内容",
						updatedAt: NOW,
						latestUnreadSeq: 0,
						lastReadSeq: 0,
						manualUnread: false,
						artifactTabs: [],
					},
					artifactTabs: [],
					replies: [],
					history: [],
				});
			}
			return Response.json(makeRailProjection([]));
		});
		vi.stubGlobal("fetch", fetchMock);

		act(() => {
			root.render(<ChatPane issueId="I205" fetchImpl={fetchMock} />);
		});

		// Wait longer than readSettleMs (650ms) while GET 500 error is active -> MUST fire 0 /read calls
		await act(async () => {
			await new Promise((r) => setTimeout(r, 650));
		});
		expect(readCalls).toEqual([]);

		// Recover server and click Retry -> bounded auto-read fires with lastReadSeq: 0, clearManualUnread: false
		failDetail = false;
		const retryBtn =
			container.querySelector<HTMLButtonElement>("[data-issue-replies-retry]") ??
			Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("重试"));
		expect(retryBtn).toBeTruthy();
		act(() => {
			retryBtn!.click();
		});

		await waitForCondition(() => readCalls.length > 0);
		expect(readCalls).toHaveLength(1);
		expect(readCalls[0]).toMatchObject({ lastReadSeq: 0, clearManualUnread: false });
		expect(Number(readCalls[0]?.lastReadAt)).toBeGreaterThanOrEqual(NOW);
	});

	it.each([390, 960])("auto-reads a closed FYI only after a successful detail load and visible dwell at %ipx", async (width) => {
		installImmediateIntersectionObserver();
		syncStore.hydrate(makeBootstrap({ openIssues: [] }));
		syncStore.setOwnerRail(
			makeRailProjection([
				{
					...makeClosedPendingRailItem("I206", 206, 31),
					lastReadSeq: 0,
					lastReadAt: NOW - 2_000,
					lastActivityAt: NOW,
				},
			]),
		);

		const readCalls: Array<Record<string, unknown>> = [];
		let failDetail = false;
		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/issues/I206/read")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				readCalls.push(body);
				return Response.json({
					ok: true,
					issueId: "I206",
					lastReadSeq: body.lastReadSeq ?? 31,
					lastReadAt: body.lastReadAt ?? NOW,
					manualUnread: false,
					tabSeenAt: {},
				});
			}
			if (url.includes("/api/issues/I206")) {
				if (failDetail) {
					return new Response(JSON.stringify({ error: "boom" }), {
						status: 500,
						headers: { "content-type": "application/json" },
					});
				}
				return Response.json({
					issue: {
						id: "I206",
						title: "移动端已结待看工单",
						state: "done",
						status: "done",
						priority: 1,
						body: "移动端概览已完整展示结论",
						updatedAt: NOW,
						latestUnreadSeq: 31,
						lastReadSeq: 0,
						manualUnread: false,
						artifactTabs: [],
					},
					artifactTabs: [],
					replies: [
						{ id: "inbox:31", seq: 31, role: "assistant", senderId: "agent1", text: "结单回复。", createdAt: NOW - 300 },
					],
					history: [],
				});
			}
			return Response.json(makeRailProjection([]));
		});
		vi.stubGlobal("fetch", fetchMock);

		// First verify GET 500 blocks detail-only auto-read
		failDetail = true;
		act(() => {
			root.render(
				<WorkbenchShell
					store={syncStore}
					viewportWidth={width}
					selectedIssueId="I206"
					issueDetailPanel={() => <div data-mobile-detail="true">Detail Overview</div>}
					chatPanel={() => <div data-mobile-chat="true">Chat</div>}
				/>,
			);
		});
		if (width < 768) expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("main");
		if (width < 768) expect(container.querySelector("[data-mobile-chat]")).toBeNull();
		await act(async () => {
			await new Promise((r) => setTimeout(r, 450));
		});
		expect(readCalls).toEqual([]);

		// Now remount with healthy 200 detail -> fires bounded auto-read after >=250ms visible dwell
		failDetail = false;
		coldCache.clear();
		act(() => {
			root.unmount();
			root = createRoot(container);
			root.render(
				<WorkbenchShell
					store={syncStore}
					viewportWidth={width}
					selectedIssueId="I206"
					issueDetailPanel={() => <div data-mobile-detail="true">Detail Overview</div>}
					chatPanel={() => <div data-mobile-chat="true">Chat</div>}
				/>,
			);
		});
		if (width < 768) expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("main");
		if (width < 768) expect(container.querySelector("[data-mobile-chat]")).toBeNull();

		await waitForCondition(() => readCalls.length > 0);
		expect(readCalls).toHaveLength(1);
		expect(readCalls[0]).toMatchObject({ lastReadSeq: 31, clearManualUnread: false });
		expect(Number(readCalls[0]?.lastReadAt)).toBe(NOW);
		expect(syncStore.getOwnerRail()?.pending).toEqual([]);
	});

	it("bounds ChatPane auto-read strictly to rendered seq and server timestamps (never rail.latestVisibleSeq or Date.now())", async () => {
		installImmediateIntersectionObserver();
		const realDateNow = Date.now;
		vi.spyOn(Date, "now").mockImplementation(() => NOW + 30_000);
		try {
			syncStore.hydrate(makeBootstrap({ openIssues: [] }));
			syncStore.setOwnerRail(
				makeRailProjection([
					{
						...makeClosedPendingRailItem("I207", 207, 23),
						lastReadSeq: 0,
						lastReadAt: NOW - 5_000,
						lastActivityAt: NOW + 5_000,
					},
				]),
			);

			const readCalls: Array<Record<string, unknown>> = [];
			const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url.endsWith("/api/issues/I207/read")) {
					const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
					readCalls.push(body);
					return Response.json({ ok: true, issueId: "I207", ...body });
				}
				if (url.includes("/api/issues/I207")) {
					return Response.json({
						issue: {
							id: "I207",
							title: "边界约束工单",
							state: "done",
							status: "done",
							priority: 1,
							body: "已结单内容",
							updatedAt: NOW,
							latestUnreadSeq: 21,
							lastReadSeq: 0,
							manualUnread: false,
							artifactTabs: [{ id: "path:deliverables/I207/report.html", kind: "html", label: "报告", path: "deliverables/I207/report.html", updatedAt: NOW }],
						},
						artifactTabs: [{ id: "path:deliverables/I207/report.html", kind: "html", label: "报告", path: "deliverables/I207/report.html", updatedAt: NOW }],
						replies: [
							{ id: "inbox:21", seq: 21, role: "assistant", senderId: "agent1", text: "旧已渲染回复 21", createdAt: NOW - 500 },
						],
						history: [],
					});
				}
				return Response.json(makeRailProjection([]));
			});
			vi.stubGlobal("fetch", fetchMock);

			act(() => {
				root.render(<ChatPane issueId="I207" fetchImpl={fetchMock} />);
			});
			await waitForSelector(container, '[data-unread-seq="21"]');
			await waitForCondition(() => readCalls.length > 0);

			expect(readCalls).toHaveLength(1);
			// Must stay bounded to rendered seq 21 (NOT rail.latestVisibleSeq 23) and server NOW (NOT Date.now() NOW+30_000 or rail NOW+5_000)
			expect(readCalls[0]).toEqual({ lastReadSeq: 21, lastReadAt: NOW, clearManualUnread: false });
		} finally {
			vi.restoreAllMocks();
			Date.now = realDateNow;
		}
	});

	it("never elevates cached store seq 22 to rail.latestVisibleSeq 23 while GET detail is still pending", async () => {
		installImmediateIntersectionObserver();
		vi.spyOn(Date, "now").mockImplementation(() => NOW + 30_000);
		syncStore.hydrate(makeBootstrap({ openIssues: [] }));
		syncStore.setOwnerRail(
			makeRailProjection([
				{
					...makeClosedPendingRailItem("I208", 208, 23),
					lastReadSeq: 0,
					lastActivityAt: NOW + 5_000,
				},
			]),
		);
		syncStore.applyBatch([
			{
				seq: 61,
				op: "upsert",
				entityType: "message",
				entityId: "inbox:22",
				payload: {
					id: "inbox:22",
					seq: 22,
					issueId: "I208",
					threadId: "issue:I208",
					role: "assistant",
					senderId: "agent1",
					text: "缓存中的旧回复 22",
					createdAt: NOW - 200,
				},
			},
		]);

		const readCalls: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/issues/I208/read")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				readCalls.push(body);
				return Promise.resolve(Response.json({ ok: true, ...body }));
			}
			if (url.includes("/api/issues/I208")) {
				return new Promise<Response>(() => {});
			}
			return Promise.resolve(Response.json(makeRailProjection([])));
		});
		vi.stubGlobal("fetch", fetchMock);

		act(() => {
			root.render(<ChatPane issueId="I208" fetchImpl={fetchMock} />);
		});
		await waitForSelector(container, '[data-unread-seq="22"]');
		await waitForCondition(() => readCalls.length > 0);

		expect(readCalls).toHaveLength(1);
		expect(readCalls[0]).toEqual({ lastReadSeq: 22, lastReadAt: NOW - 200, clearManualUnread: false });
	});

	it("does NOT loop POST /read in 390px mobile detail-only mode on POST /read 500 or identical SSE rail replay, and retries only on explicit re-selection", async () => {
		installImmediateIntersectionObserver();
		vi.spyOn(Date, "now").mockImplementation(() => NOW + 30_000);
		const unreadRailItem = {
			...makeClosedPendingRailItem("I209", 209, 35),
			lastReadSeq: 0,
			lastReadAt: NOW - 2_000,
			lastActivityAt: NOW + 5_000,
		};
		syncStore.hydrate(makeBootstrap({ openIssues: [] }));
		syncStore.setOwnerRail(makeRailProjection([unreadRailItem]));

		const readCalls: Array<Record<string, unknown>> = [];
		let failPostRead = true;
		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/issues/I209/read")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				readCalls.push(body);
				if (failPostRead) {
					return new Response(JSON.stringify({ error: "db busy" }), {
						status: 500,
						headers: { "content-type": "application/json" },
					});
				}
				return Response.json({ ok: true, issueId: "I209", ...body, manualUnread: false, tabSeenAt: {} });
			}
			if (url.includes("/api/issues/I209")) {
				return Response.json({
					issue: {
						id: "I209",
						title: "移动端 POST 500 防循环工单",
						state: "done",
						status: "done",
						priority: 1,
						body: "移动端概览正文",
						updatedAt: NOW,
						latestUnreadSeq: 31,
						lastReadSeq: 0,
						manualUnread: false,
						artifactTabs: [],
					},
					artifactTabs: [],
					replies: [
						{ id: "inbox:31", seq: 31, role: "assistant", senderId: "agent1", text: "已加载回复 31", createdAt: NOW - 300 },
					],
					history: [],
				});
			}
			if (url.includes("/api/issues/owner-rail")) {
				return Response.json(makeRailProjection(failPostRead ? [unreadRailItem] : []));
			}
			return Response.json({ ok: true });
		});
		vi.stubGlobal("fetch", fetchMock);

		const renderShell = (issueId: string | null) => {
			act(() => {
				root.render(
					<WorkbenchShell
						store={syncStore}
						viewportWidth={390}
						selectedIssueId={issueId}
						issueDetailPanel={() => <div data-mobile-detail="true">Detail Overview</div>}
						chatPanel={() => <div data-mobile-chat="true">Chat</div>}
					/>,
				);
			});
		};

		renderShell("I209");
		await waitForCondition(() => readCalls.length === 1);
		// Bounded strictly to loaded detail seq 31 (NOT rail 35) and server NOW (NOT Date.now() NOW+30_000)
		expect(readCalls[0]).toEqual({ lastReadSeq: 31, lastReadAt: NOW, clearManualUnread: false });

		// Simulate multiple identical unread rail SSE replays + >=1s wait after 500 rollback -> MUST NOT re-fire /read
		for (let i = 0; i < 3; i += 1) {
			act(() => {
				syncStore.setOwnerRail(makeRailProjection([{ ...unreadRailItem }]));
			});
			await act(async () => {
				await new Promise((r) => setTimeout(r, 350));
			});
		}
		expect(readCalls).toHaveLength(1);

		// Explicit user navigation away & re-selection retries cleanly once server recovers
		failPostRead = false;
		renderShell(null);
		renderShell("I209");
		await waitForCondition(() => readCalls.length === 2);
		expect(readCalls).toHaveLength(2);
		expect(readCalls[1]).toEqual({ lastReadSeq: 31, lastReadAt: NOW, clearManualUnread: false });
	});

	it("excludes local optimistic (opt: / unsequenced) messages from rendered lastReadAt bounds in both desktop ChatPane and mobile detail-only mode", async () => {
		installImmediateIntersectionObserver();
		const FUTURE_CLIENT_NOW = NOW + 30_000;
		vi.spyOn(Date, "now").mockImplementation(() => FUTURE_CLIENT_NOW);

		// 1. Desktop ChatPane with an optimistic message timestamped +30s ahead of server
		const closedItemA = {
			...makeClosedPendingRailItem("I210", 210, 40),
			updatedAt: NOW - 1_000,
			lastActivityAt: NOW - 1_000,
		};
		syncStore.hydrate(makeBootstrap({ openIssues: [] }));
		syncStore.setOwnerRail(makeRailProjection([closedItemA]));
		syncStore.applyBatch([
			{
				seq: 51,
				op: "upsert",
				entityType: "message",
				entityId: "inbox:40",
				payload: {
					id: "inbox:40",
					seq: 40,
					issueId: "I210",
					threadId: "issue:I210",
					role: "assistant",
					senderId: "agent1",
					text: "服务端结论 40",
					createdAt: NOW - 500,
				},
			},
		]);
		syncStore.addOptimisticMessage("cmid-future-1", {
			id: "opt:cmid-future-1",
			threadId: "issue:I210",
			issueId: "I210",
			role: "user",
			senderName: "你",
			text: "本地时钟偏快 30 秒的草稿发送中",
			createdAt: FUTURE_CLIENT_NOW,
			clientMutationId: "cmid-future-1",
			pending: true,
		});

		const readCallsDesktop: Array<Record<string, unknown>> = [];
		const fetchDesktop = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/issues/I210/read")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				readCallsDesktop.push(body);
				return Promise.resolve(Response.json({ ok: true, ...body }));
			}
			if (url.includes("/api/issues/I210")) {
				return new Promise<Response>(() => {});
			}
			return Promise.resolve(Response.json(makeRailProjection([])));
		});
		vi.stubGlobal("fetch", fetchDesktop);

		act(() => {
			root.render(<ChatPane issueId="I210" fetchImpl={fetchDesktop} />);
		});
		await waitForSelector(container, '[data-unread-seq="40"]');
		await waitForCondition(() => readCallsDesktop.length > 0);
		expect(readCallsDesktop[0]).toEqual({ lastReadSeq: 40, lastReadAt: NOW - 500, clearManualUnread: false });

		// 2. Mobile 390px detail-only auto-read with an optimistic message timestamped +30s ahead
		const closedItemB = {
			...makeClosedPendingRailItem("I211", 211, 41),
			updatedAt: NOW - 1_000,
			lastActivityAt: NOW - 1_000,
		};
		syncStore.setOwnerRail(makeRailProjection([closedItemB]));
		syncStore.addOptimisticMessage("cmid-future-2", {
			id: "opt:cmid-future-2",
			threadId: "issue:I211",
			issueId: "I211",
			role: "user",
			senderName: "你",
			text: "移动端乐观消息",
			createdAt: FUTURE_CLIENT_NOW,
			clientMutationId: "cmid-future-2",
			pending: true,
		});

		const readCallsMobile: Array<Record<string, unknown>> = [];
		const fetchMobile = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/issues/I211/read")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				readCallsMobile.push(body);
				return Response.json({ ok: true, issueId: "I211", ...body, manualUnread: false, tabSeenAt: {} });
			}
			if (url.includes("/api/issues/I211")) {
				return Response.json({
					issue: {
						id: "I211",
						title: "移动端排除乐观时间戳",
						state: "done",
						status: "done",
						priority: 1,
						body: "概览正文",
						updatedAt: NOW - 400,
						latestUnreadSeq: 41,
						lastReadSeq: 0,
						manualUnread: false,
						artifactTabs: [],
					},
					artifactTabs: [],
					replies: [
						{ id: "inbox:41", seq: 41, role: "assistant", senderId: "agent1", text: "服务端回复 41", createdAt: NOW - 300 },
					],
					history: [],
				});
			}
			return Response.json(makeRailProjection([]));
		});
		vi.stubGlobal("fetch", fetchMobile);

		act(() => {
			root.render(
				<WorkbenchShell
					store={syncStore}
					viewportWidth={390}
					selectedIssueId="I211"
					issueDetailPanel={() => <div data-mobile-detail="true">Detail Overview</div>}
					chatPanel={() => <div data-mobile-chat="true">Chat</div>}
				/>,
			);
		});
		await waitForCondition(() => readCallsMobile.length > 0);
		expect(readCallsMobile[0]).toEqual({ lastReadSeq: 41, lastReadAt: NOW - 300, clearManualUnread: false });
	});
});
