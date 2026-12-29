// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { OWNER_RAIL_PATH, refreshOwnerRail, resetOwnerRailRuntime } from "@/data/owner-rail.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { ResourcesPane } from "@/features/monitor/ResourcesPane.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { viewMemory } from "@/ui/view-memory.ts";
import { flushMicrotasks } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue } from "../helpers/fixtures.ts";
import { makeOwnerRail, makeOwnerRailItem } from "../helpers/owner-rail.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const NOW = Date.UTC(2026, 11, 25, 6, 0, 0);
const flush = async (n = 6) => {
	for (let i = 0; i < n; i++) await flushMicrotasks();
};

const metric = <T extends number | string>(value: T | null, unit = "") => ({
	value, unit, source: "probe", window: "instant", limit: null,
});

function makeResourcesOk() {
	return {
		sampledAt: NOW,
		verdict: { level: "ok" as const, label: "正常" as const, culprit: null },
		blocks: {
			host: {
				hostname: "leaf-local", cpuCores: 8,
				cpuLoad1m: metric(0.4, "load"), cpuPct: metric(18.5, "%"),
				ramUsedGb: { ...metric(6.2, "GB"), limit: 32 }, ramPct: metric(19.4, "%"),
				diskUsedGb: metric(110, "GB"), diskPct: metric(44, "%"),
				diskDailyNetGrowthGb: metric(0.2, "GB/day"), diskEstDaysRemaining: metric(200, "days"),
				stateDbMb: metric(14, "MB"),
			},
			services: { totalRssMb: metric(240, "MB"), totalCpuPct: metric(12, "%"), totalPids: metric(4, "pids"), items: [] },
			ci: { mainSha: metric("abc1234", "sha"), mainCommitAgeMin: metric(3, "min"), openWorktrees: metric(
				1, "worktrees"), mergesPerHour: metric(1, "merges/hr"), queueDepth: metric(0, "items") },
			eventLoop: { gatewayP95Ms: metric(3, "ms"), gatewayMaxMs: metric(9, "ms"), gatewayStallCount: metric(
				0, "stalls"), kernelP95Ms: metric(2, "ms"), kernelMaxMs: metric(6, "ms"), kernelStallCount: metric(0, "stalls") },
			projects: { activeWorkers: metric(0, "workers"), runningWorkers: metric(0, "workers"), items: [] },
		},
	};
}

describe("auto-recovery on SSE reconnect across InboxRail, IssueDetailPane, ArtifactsLibraryPage, and ResourcesPane",
	() => {
	let dom: DomHarness;
	const stores: SyncStore[] = [];

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		localStorage.clear();
		coldCache.clear();
		viewMemory.inboxTab = "pending";
		viewMemory.scroll.clear();
		dom = createDomHarness();
	});

	afterEach(() => {
		for (const s of stores.splice(0)) resetOwnerRailRuntime(s);
		dom.unmount();
		coldCache.clear();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("InboxRail auto-refetches and clears error on incremental reconnect to open (without hydrateGen bump)",
		async () => {
		const store = new SyncStore();
		stores.push(store);
		store.hydrate(makeBootstrap({ epoch: "ep-i5369-rail", seq: 20, serverTime: NOW, openIssues: [] }));
		store.setConnectionStatus("reconnecting");
		const hydrateGenBefore = store.getHydrateGen();

		let mode: "fail" | "ok" = "fail";
		let calls = 0;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			expect(String(input)).toBe(OWNER_RAIL_PATH);
			calls += 1;
			if (mode === "fail") throw new TypeError("Failed to fetch");
			return jsonRes(makeOwnerRail({
				pending: [makeOwnerRailItem({ id: "I5369", title: "断线重连自愈工单", attentionKind: "needs_reply",
					openRequestCount: 1, lastActivityAt: NOW })],
			}));
		}) as unknown as typeof fetch;

		await act(async () => {
			dom.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} fetchImpl={fetchImpl} />);
			await flush();
		});

		expect(calls).toBe(1);
		expect(dom.container.querySelector('[data-inbox-error="pending"]')?.getAttribute("role")).toBe("alert");
		expect(dom.container.querySelector("[data-inbox-count]")?.textContent).toBe("—");

		// Incremental reconnect -> connection transitions to open without hydrateGen increment
		mode = "ok";
		await act(async () => {
			store.setConnectionStatus("open");
			await flush();
		});

		expect(store.getHydrateGen()).toBe(hydrateGenBefore);
		expect(calls).toBe(2);
		expect(dom.container.querySelector('[data-inbox-error="pending"]')).toBeNull();
		expect(dom.container.querySelector("[data-inbox-count]")?.textContent).toBe("1");
		expect(dom.container.querySelector('[data-inbox-item="I5369"]')).not.toBeNull();

		// Even when rail already has cached data (not stale), a failed refresh during a later disconnect still heals
		// on reconnect
		store.setConnectionStatus("reconnecting");
		mode = "fail";
		await act(async () => {
			await refreshOwnerRail(store, { fetchImpl, bypassEtag: true });
			await flush();
		});
		expect(calls).toBe(3);
		expect(store.isOwnerRailStale()).toBe(false);
		expect(dom.container.querySelector('[data-inbox-error="pending"]')).not.toBeNull();

		mode = "ok";
		await act(async () => {
			store.setConnectionStatus("open");
			await flush();
		});
		expect(calls).toBe(4);
		expect(dom.container.querySelector('[data-inbox-error="pending"]')).toBeNull();
	});

	it(
		"IssueDetailPane hides raw half-sliced bodyPreview on load failure/loading and auto-reloads " +
			"full body & comments on reconnect",
		async () => {
		const store = new SyncStore();
		stores.push(store);
		const issue = makeIssue({
			id: "I5369",
			title: "重连详情自愈",
			bodyPreview: "已完成根因分析。\n\n![[deliverable",
			updatedAt: NOW,
		});
		store.hydrate(makeBootstrap({ epoch: "ep-i5369-detail", seq: 30, serverTime: NOW, openIssues: [issue] }));
		store.setConnectionStatus("reconnecting");
		const hydrateGenBefore = store.getHydrateGen();

		let rejectFirst!: (err: unknown) => void;
		let detailCalls = 0;
		const fetchImpl = vi.fn((input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/diff")) return Promise.resolve(jsonRes({ ok: true, reviews: [] }));
			if (url.includes("/api/issues/I5369")) {
				detailCalls += 1;
				if (detailCalls === 1) {
					return new Promise<Response>((_, reject) => { rejectFirst = reject; });
				}
				return Promise.resolve(jsonRes({
					id: "I5369",
					title: "重连详情自愈",
					status: "doing",
					body: "已完成根因分析。\n\n完整正文内容已恢复。",
					updatedAt: NOW,
					replies: [{ id: "r-5369", seq: 12, senderId: "agent1", role: "agent", text: "重连后自动恢复的评论", createdAt: NOW + 1000 }],
				}));
			}
			return Promise.resolve(jsonRes({ ok: true }));
		}) as unknown as typeof fetch;

		act(() => {
			dom.render(<IssueDetailPane issueId="I5369" showReplies store={store} cache={new ColdCache()}
				fetchImpl={fetchImpl} />);
		});

		// While loading, clean prefix is shown without raw half-sliced ![[deliverable syntax
		expect(dom.container.querySelector("[data-issue-body]")?.textContent).toContain("已完成根因分析。");
		expect(dom.container.textContent).not.toContain("![[deliverable");

		// Simulate transient network failure
		await act(async () => {
			rejectFirst(new TypeError("Failed to fetch"));
			await flush();
		});

		expect(detailCalls).toBe(1);
		expect(dom.container.querySelector('[data-issue-detail-pane="I5369"]')?.getAttribute(
			"data-detail-loaded")).toBe("false");
		expect(dom.container.querySelector("[data-issue-load-error]")).not.toBeNull();
		expect(dom.container.textContent).not.toContain("![[deliverable");

		// Connection transitions back to open without hydrateGen bump -> auto-reloads full body & comments
		await act(async () => {
			store.setConnectionStatus("open");
			await flush();
		});

		expect(store.getHydrateGen()).toBe(hydrateGenBefore);
		expect(detailCalls).toBe(2);
		expect(dom.container.querySelector("[data-issue-load-error]")).toBeNull();
		expect(dom.container.querySelector('[data-issue-detail-pane="I5369"]')?.getAttribute(
			"data-detail-loaded")).toBe("true");
		expect(dom.container.querySelector("[data-issue-body]")?.textContent).toContain("完整正文内容已恢复。");
		expect(dom.container.textContent).toContain("重连后自动恢复的评论");

		// Genuine 404 does NOT auto-retry on subsequent reconnects
		let missingCalls = 0;
		const fetch404 = vi.fn(async () => { missingCalls += 1; return jsonRes({ error: "not_found" },
			404); }) as unknown as typeof fetch;
		store.setConnectionStatus("reconnecting");
		await act(async () => {
			dom.render(<IssueDetailPane issueId="I999999" store={store} cache={new ColdCache()} fetchImpl={fetch404} />);
			await flush();
		});
		expect(missingCalls).toBe(1);
		expect(dom.container.querySelector('[data-issue-not-found="I999999"]')).not.toBeNull();
		await act(async () => {
			store.setConnectionStatus("open");
			await flush();
		});
		expect(missingCalls).toBe(1);
	});

	it("ArtifactsLibraryPage deduplicates error alerts across columns and auto-recovers on reconnect to open",
		async () => {
		const store = new SyncStore();
		stores.push(store);
		store.hydrate(makeBootstrap({ epoch: "ep-i5369-artifacts", seq: 40, serverTime: NOW, openIssues: [] }));
		store.setConnectionStatus("reconnecting");

		let calls = 0;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = new URL(String(input), location.href);
			if (url.pathname === "/api/artifacts") {
				calls += 1;
				if (calls === 1) throw new TypeError("Failed to fetch");
				return jsonRes({
					items: [{
						id: "I5369:deliverables/I5369/report.md",
						path: "deliverables/I5369/report.md",
						name: "report.md",
						label: "重连恢复交付物",
						kind: "md",
						issueId: "I5369",
						issueTitle: "重连自愈",
						issueStatus: "doing",
						projectId: null,
						updatedAt: NOW,
					}],
				});
			}
			return new Response("# 交付物正文");
		}) as unknown as typeof fetch;

		await act(async () => {
			dom.render(<ArtifactsLibraryPage store={store} cache={new ColdCache()} fetchImpl={fetchImpl} />);
			await flush();
		});

		expect(calls).toBe(1);
		expect(dom.container.querySelector("[data-artifacts-count]")?.textContent).toBe("—");
		// Exactly ONE error alert across both columns (no duplicate identical error banners)
		const alerts = dom.container.querySelectorAll('[role="alert"]');
		expect(alerts).toHaveLength(1);
		expect(dom.container.querySelector('[data-artifacts-library-list] [role="alert"]')).toBeNull();
		expect(dom.container.querySelector('[data-artifacts-library-preview] [role="alert"]')).not.toBeNull();

		// Reconnect -> automatically retries and populates list + preview
		await act(async () => {
			store.setConnectionStatus("open");
			await flush();
		});

		expect(calls).toBe(2);
		expect(dom.container.querySelectorAll('[role="alert"]')).toHaveLength(0);
		expect(dom.container.querySelector("[data-artifacts-count]")?.textContent).toBe("1");
		expect(dom.container.querySelector('[data-artifact-library-item="deliverables/I5369/report.md"]')).not.toBeNull();
	});

	it("ResourcesPane auto-retries failed load on reconnect and backs off cleanly when connection flaps", async () => {
		const store = new SyncStore();
		stores.push(store);
		store.hydrate(makeBootstrap({ epoch: "ep-i5369-resources", seq: 50, serverTime: NOW, openIssues: [] }));
		store.setConnectionStatus("reconnecting");

		let mode: "fail" | "ok" = "fail";
		let calls = 0;
		const fetchImpl = vi.fn(async () => {
			calls += 1;
			if (mode === "fail") throw new TypeError("Failed to fetch");
			return jsonRes(makeResourcesOk());
		}) as unknown as typeof fetch;

		await act(async () => {
			dom.render(<ResourcesPane store={store} fetchImpl={fetchImpl} />);
			await flush();
		});

		expect(calls).toBe(1);
		expect(dom.container.querySelector("[data-resources-verdict]")?.getAttribute("data-resources-verdict")).toBe("error");

		// 1st reconnect while service is still failing -> immediate 1st recovery retry (call #2)
		await act(async () => {
			store.setConnectionStatus("open");
			await flush();
		});
		expect(calls).toBe(2);
		expect(dom.container.querySelector("[data-resources-verdict]")?.getAttribute("data-resources-verdict")).toBe("error");

		// Rapid flapping within 300ms must NOT spin tight loops (dedup + exponential backoff)
		await act(async () => {
			vi.advanceTimersByTime(100);
			store.setConnectionStatus("reconnecting");
			store.setConnectionStatus("open");
			vi.advanceTimersByTime(100);
			store.setConnectionStatus("reconnecting");
			store.setConnectionStatus("open");
			vi.advanceTimersByTime(100);
			store.setConnectionStatus("reconnecting");
			store.setConnectionStatus("open");
			await flush();
		});
		expect(calls).toBe(2);

		// Service recovers before backoff timer fires -> backoff timer fires (2000ms after call #2) and heals cleanly
		mode = "ok";
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1_800);
			await flush();
		});
		expect(calls).toBe(3);
		expect(dom.container.querySelector("[data-resources-verdict]")?.getAttribute("data-resources-verdict")).toBe("idle");
		expect(dom.container.querySelector('[data-resources-block="host"]')?.textContent).toContain("leaf-local");
	});
});
