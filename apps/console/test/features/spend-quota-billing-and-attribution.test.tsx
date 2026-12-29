// @vitest-environment jsdom
import type { BootstrapResponse, WireIssueSummary } from "@/core/protocol/types.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { SpendQuotaView } from "@/features/settings/SpendQuotaView.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes } from "../helpers/fixtures.ts";
import { flushMicrotasks, setInputValue } from "../helpers/dom.ts";

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);

function makeIssue(id: string, title: string): WireIssueSummary {
	return {
		id, title, status: "doing", state: "open", priority: 1, updatedAt: NOW,
		hasArtifacts: false, artifactCount: 0, sources: [],
	};
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return {
		epoch: "ep-i3778", minSeq: 1, seq: 1, serverTime: NOW, build: "test",
		actors: [{ id: "root", name: "Master", kind: "root", status: "idle", updatedAt: NOW }],
		openIssues: [], issueDeps: [], recentMessages: [], unreadRepliesCount: 0,
		...overrides,
	};
}

describe("SpendQuotaView 3-way billing separation, attribution breakdowns, cache rate & honest budget pools", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
	});

	it("shows the largest sub-cent project first with a visible relative bar", async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const breakdown = [
			{ id: "p10", label: "p10", amountUsd: 0.0049, sharePct: 49 },
			...Array.from({ length: 10 }, (_, i) => ({ id: `p0${i}`, label: `p0${i}`, amountUsd: 0.00051, sharePct: 5.1 })),
		];
		const fetchImpl = async () => jsonRes({ window: "24h", totalUsd: 0.01, billedCostCents: 1, breakdown });
		act(() => root.render(<SpendQuotaView timeWindow="24h" cache={new ColdCache()} store={store}
			fetchImpl={fetchImpl} />));
		await flushMicrotasks();
		const rows = container.querySelectorAll("[data-spend-breakdown-row]");
		expect(rows).toHaveLength(10);
		expect(rows[0]?.getAttribute("data-spend-breakdown-row")).toBe("p10");
		expect(rows[0]?.textContent).toContain("$0.0049 · 49%");
		expect(rows[0]?.querySelector<HTMLElement>("[style]")?.style.width).toBe("100%");
	});

	it.each([0.4, 0.6])("keeps five equal charges of %s cents at 20% each", async (cents) => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const totalUsd = 5 * cents / 100;
		const fetchImpl = async () => jsonRes({
			window: "24h", totalUsd, billedCostCents: 5 * cents,
			breakdown: [{ id: "root", label: "Master", amountUsd: totalUsd, sharePct: 100 }],
			byIssue: Array.from({ length: 5 }, (_, i) => ({ issueId: `I${i + 1}`, billedCostCents: cents })),
		});
		act(() => root.render(<SpendQuotaView timeWindow="24h" cache={new ColdCache()} store={store}
			fetchImpl={fetchImpl} />));
		await flushMicrotasks();
		const rows = [...container.querySelectorAll("[data-spend-breakdown-row]")];
		expect(rows).toHaveLength(5);
		for (const row of rows) expect(row.textContent).toContain("20%");
	});

	it("excludes historical worker charges from a single-row 24h window", async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ actors: [
			{ id: "root", name: "Master", kind: "root", status: "idle", spentCents: 1, updatedAt: NOW },
			{ id: "w1", name: "旧任务", kind: "worker", status: "exited", spentCents: 4, updatedAt: NOW - 48 * 3600000 },
		] }));
		const fetchImpl = async () => jsonRes({
			window: "24h", totalUsd: 0.01,
			byActor: [{ actorId: "root", billedCostCents: 1 }],
			breakdown: [{ id: "root", label: "Master", amountUsd: 0.01, sharePct: 100 }],
		});
		act(() => root.render(<SpendQuotaView timeWindow="24h" cache={new ColdCache()} store={store}
			fetchImpl={fetchImpl} />));
		await flushMicrotasks();
		const rows = container.querySelectorAll("[data-spend-breakdown-row]");
		expect(rows).toHaveLength(1);
		expect(rows[0]?.textContent).toContain("$0.01 · 100%");
	});

	it(
		"separates API billed, subscription estimated, local free models, cache hit rate, byIssue, " +
			"byRole, and byModel without polluting totalUsd",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			openIssues: [
				makeIssue("I3778", "费用账本三轨分离"),
				makeIssue("I3779", "订阅制用量归因"),
				makeIssue("I3780", "本地 Ollama 推理"),
			],
		}));

		const livePayload = {
			window: "24h",
			totalUsd: 1.5,
			billedUsd: 1.5,
			billedCostCents: 150,
			subscriptionEstimatedCents: 42,
			subscriptionEstimatedUsd: 0.42,
			localFreeTurnCount: 2,
			localFreeInputTokens: 80_000,
			localFreeOutputTokens: 5_000,
			billingMode: "mixed",
			billingBreakdown: {
				apiBilled: { costCents: 150, usd: 1.5, turnCount: 2 },
				subscriptionEstimated: { estimatedCents: 42, estimatedUsd: 0.42, turnCount: 1, inputTokens: 200_000,
					outputTokens: 4_000 },
				localFree: { costCents: 0, usd: 0, turnCount: 2, inputTokens: 80_000, outputTokens: 5_000 },
			},
			cacheHitRate: 0.5262,
			cacheHitPct: 52.6,
			promptTokens: 380_100,
			cacheReadTokens: 200_000,
			unlimitedPoolCount: 2,
			dailyAvgUsd: 1.5,
			currency: "USD",
			updatedAt: NOW,
			pools: [
				{ id: "pool-proj-api", name: "API 项目", used: 1.5, limit: 50, unit: "USD", unlimited: false, budgetCents: 5000 },
				{ id: "pool-proj-sub", name: "Sub 项目", used: 0, limit: 10000, unit: "USD", unlimited: true, budgetCents: null },
			],
			breakdown: [{ id: "proj-api", label: "API 项目", amountUsd: 1.5, sharePct: 100 }],
			destinations: [{ id: "anthropic/claude-sonnet-4", name: "anthropic/claude-sonnet-4",
				amountUsd: 1.5, sharePct: 100, runs: 1 }],
			byIssue: [
				{
					issueId: "I3778", billedCostCents: 150, subscriptionEstimatedCents: 0, estimatedEquivalentCents: 150,
					billingMode: "billed", billedTurnCount: 2, subscriptionTurnCount: 0, localFreeTurnCount: 0,
					turnCount: 2, inputTokens: 100_100, cacheReadTokens: 80_000, outputTokens: 5_050, weightedCacheHitRate: 0.7992,
				},
				{
					issueId: "I3779", billedCostCents: 0, subscriptionEstimatedCents: 42, estimatedEquivalentCents: 42,
					billingMode: "subscription_estimated", billedTurnCount: 0, subscriptionTurnCount: 1, localFreeTurnCount: 0,
					turnCount: 1, inputTokens: 200_000, cacheReadTokens: 120_000, outputTokens: 4_000, weightedCacheHitRate: 0.6,
				},
				{
					issueId: "I3780", billedCostCents: 0, subscriptionEstimatedCents: 0, estimatedEquivalentCents: 0,
					billingMode: "local_free", billedTurnCount: 0, subscriptionTurnCount: 0, localFreeTurnCount: 2,
					localFreeInputTokens: 80_000, localFreeOutputTokens: 5_000,
					turnCount: 2, inputTokens: 80_000, cacheReadTokens: 0, outputTokens: 5_000, weightedCacheHitRate: 0,
				},
			],
			byRole: {
				root: { billedCostCents: 0, subscriptionEstimatedCents: 0, turnCount: 0, inputTokens: 0,
					outputTokens: 0, weightedCacheHitRate: 0 },
				project: {
					billedCostCents: 150, subscriptionEstimatedCents: 42, billingMode: "mixed",
					turnCount: 3, inputTokens: 300_100, outputTokens: 9_050, weightedCacheHitRate: 0.6664,
				},
				delegate: {
					billedCostCents: 0, subscriptionEstimatedCents: 0, localFreeTurnCount: 2, billingMode: "local_free",
					turnCount: 2, inputTokens: 80_000, outputTokens: 5_000, weightedCacheHitRate: 0,
				},
				dream: { billedCostCents: 0, subscriptionEstimatedCents: 0, turnCount: 0, inputTokens: 0,
					outputTokens: 0, weightedCacheHitRate: 0 },
			},
			byModel: [
				{
					id: "anthropic/claude-sonnet-4", name: "anthropic/claude-sonnet-4",
					billedCostCents: 150, subscriptionEstimatedCents: 0, billingMode: "billed",
					turnCount: 2, inputTokens: 100_100, outputTokens: 5_050, weightedCacheHitRate: 0.7992,
				},
				{
					id: "agy/gemini-4-neon", name: "agy/gemini-4-neon",
					billedCostCents: 0, subscriptionEstimatedCents: 42, billingMode: "subscription_estimated",
					turnCount: 1, inputTokens: 200_000, outputTokens: 4_000, weightedCacheHitRate: 0.6,
				},
				{
					id: "ollama/qwen3:8b", name: "ollama/qwen3:8b",
					billedCostCents: 0, subscriptionEstimatedCents: 0, localFreeTurnCount: 2, billingMode: "local_free",
					turnCount: 2, inputTokens: 80_000, outputTokens: 5_000, weightedCacheHitRate: 0,
				},
			],
		};

		const fetchImpl = vi.fn(async () => jsonRes(livePayload)) as unknown as typeof fetch;
		act(() => root.render(<SpendQuotaView timeWindow="24h" cache={new ColdCache()} store={store}
			fetchImpl={fetchImpl} />));
		await flushMicrotasks();

		// 3-way billing summary + cache hit rate
		const apiTile = container.querySelector('[data-billing-tile="api"]')?.textContent ?? "";
		const subTile = container.querySelector('[data-billing-tile="subscription"]')?.textContent ?? "";
		const localTile = container.querySelector('[data-billing-tile="local"]')?.textContent ?? "";
		const cacheTile = container.querySelector('[data-billing-tile="cache"]')?.textContent ?? "";

		expect(apiTile).toContain("实付 API 费用");
		expect(apiTile).toContain("$1.50");
		expect(apiTile).toContain("2 轮");
		expect(container.querySelector("[data-spend-total]")?.textContent).toBe("$1.50");

		expect(subTile).toContain("订阅等效估值");
		expect(subTile).toContain("不计入 API 账单");
		expect(subTile).toContain("输入 200k · 输出 4.0k Token");
		expect(subTile).toContain("≈ $0.42");
		expect(subTile).toContain("1 轮");

		expect(localTile).toContain("本地免费模型");
		expect(localTile).toContain("零费用");
		expect(localTile).toContain("$0.00");
		expect(localTile).toContain("2 轮");
		expect(localTile).toContain("85.0k tokens");

		expect(container.querySelector("[data-spend-cache-rate]")?.textContent).toBe("53%");
		expect(cacheTile).toContain("命中 200k / 380k");

		// byIssue card surfaces all 3 billing modes with issue titles, badges, and cache rates
		const issueSection = container.querySelector("[data-spend-by-issue]");
		expect(issueSection).not.toBeNull();
		const i3778Row = container.querySelector('[data-spend-issue-row="I3778"]')?.textContent ?? "";
		const i3779Row = container.querySelector('[data-spend-issue-row="I3779"]')?.textContent ?? "";
		const i3780Row = container.querySelector('[data-spend-issue-row="I3780"]')?.textContent ?? "";
		expect(i3778Row).toContain("I3778 费用账本三轨分离");
		expect(i3778Row).toContain("实付");
		expect(i3778Row).toContain("$1.50");
		expect(i3778Row).toContain("缓存 80%");
		expect(i3779Row).toContain("I3779 订阅制用量归因");
		expect(i3779Row).toContain("订阅估算");
		expect(i3779Row).toContain("≈ $0.42");
		expect(i3779Row).toContain("缓存 60%");
		expect(i3780Row).toContain("I3780 本地 Ollama 推理");
		expect(i3780Row).toContain("本地免费");
		expect(i3780Row).toContain("免费 $0.00");

		// byRole card surfaces active roles only (project & delegate) and omits zero root/dream
		expect(container.querySelector('[data-spend-role-row="project"]')?.textContent).toContain("项目工作线");
		expect(container.querySelector('[data-spend-role-row="project"]')?.textContent).toContain("混合");
		expect(container.querySelector('[data-spend-role-row="project"]')?.textContent).toContain("实付 $1.50 · 订阅 ≈$0.42");
		expect(container.querySelector('[data-spend-role-row="delegate"]')?.textContent).toContain("后台协作者");
		expect(container.querySelector('[data-spend-role-row="delegate"]')?.textContent).toContain("本地免费");
		expect(container.querySelector('[data-spend-role-row="root"]')).toBeNull();
		expect(container.querySelector('[data-spend-role-row="dream"]')).toBeNull();

		// byModel card surfaces all 3 models (including subscription & local free)
		expect(container.querySelector('[data-spend-destination="anthropic/claude-sonnet-4"]')?.textContent)
			.toContain("$1.50");
		expect(container.querySelector('[data-spend-destination="agy/gemini-4-neon"]')?.textContent).toContain("≈ $0.42");
		expect(container.querySelector('[data-spend-destination="ollama/qwen3:8b"]')?.textContent).toContain("免费 $0.00");

		// Quota pools respect `unlimited` flag and remain read-only/honest
		const poolsSection = container.querySelector("[data-spend-pools]")?.textContent ?? "";
		expect(container.querySelector('[data-quota-pool="pool-proj-api"]')?.textContent).toContain("$1.50 / $50.00");
		expect(container.querySelector('[data-quota-pool="pool-proj-sub"]')).toBeNull();
		expect(poolsSection).toContain("另有 2 个工作线未设置有效上限（只读）");
		expect(container.textContent).not.toContain("Master");
	});

	it(
		"renders honest non-billed empty state, token-weighted local-free bars, issue expand toggle, " +
			"and unlimited pool notice",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());

		const tenLocalIssues = Array.from({ length: 10 }, (_, idx) => ({
			issueId: `I410${idx}`,
			billedCostCents: 0,
			subscriptionEstimatedCents: 0,
			billingMode: "local_free" as const,
			localFreeTurnCount: 1,
			turnCount: 1,
			inputTokens: (10 - idx) * 10_000,
			outputTokens: 1_000,
			weightedCacheHitRate: 0,
		}));

		const localOnlyPayload = {
			window: "7d",
			totalUsd: 0,
			dailyAvgUsd: 0,
			billingBreakdown: {
				apiBilled: { costCents: 0, usd: 0, turnCount: 0 },
				subscriptionEstimated: { estimatedCents: 0, estimatedUsd: 0, turnCount: 0 },
				localFree: { costCents: 0, usd: 0, turnCount: 10, inputTokens: 550_000, outputTokens: 10_000 },
			},
			tokens: { inputTokens: 550_000, cacheReadTokens: 110_000, outputTokens: 10_000,
				weightedCacheHitRate: 0.2, turnCount: 10 },
			unlimitedPoolCount: 1,
			pools: [{ id: "pool-root", name: "Master", used: 0, limit: 10000, unit: "USD", unlimited: true, budgetCents: null }],
			breakdown: [],
			destinations: [],
			byIssue: tenLocalIssues,
			byModel: [
				{
					id: "ollama/qwen3:32b", name: "ollama/qwen3:32b",
					billedCostCents: 0, subscriptionEstimatedCents: 0, billingMode: "local_free",
					localFreeTurnCount: 10, turnCount: 10, inputTokens: 550_000, outputTokens: 10_000, weightedCacheHitRate: 0.2,
				},
			],
		};

		const fetchImpl = vi.fn(async () => jsonRes(localOnlyPayload)) as unknown as typeof fetch;
		act(() => root.render(<SpendQuotaView timeWindow="7d" cache={new ColdCache()} store={store}
			fetchImpl={fetchImpl} />));
		await flushMicrotasks();

		// Honest API breakdown empty message when usage came from local-free models
		expect(container.querySelector("[data-spend-breakdown]")?.textContent).toContain("无实付 API 费用（用量来自订阅或本地免费模型）");
		expect(container.querySelector("[data-spend-total]")?.textContent).toBe("$0.00");
		expect(container.querySelector("[data-spend-cache-rate]")?.textContent).toBe("20%");

		// Collapses > 8 issue rows and expands on click
		expect(container.querySelectorAll("[data-spend-issue-row]")).toHaveLength(8);
		const expandBtn = container.querySelector<HTMLButtonElement>("[data-spend-expand-issues]");
		expect(expandBtn?.textContent).toContain("展开其余 2 项");
		act(() => expandBtn?.click());
		expect(container.querySelectorAll("[data-spend-issue-row]")).toHaveLength(10);

		// Pool notice when no finite pool limit is configured
		const budgetNotice = container.querySelector("[data-spend-budget-notice]")?.textContent ?? "";
		expect(budgetNotice).toContain("未设置预算上限");
		expect(budgetNotice).not.toContain("只读展示");
		expect(container.querySelector("[data-spend-pools] input")).toBeNull();
	});

	it.each([[1234, "≈ $12.34"], [0.3, "≈ $0.003"], [0, "暂无估值"]] as const)(
		"separates today's subscription usage from the selected window and API cap (%s cents)", async (
			estimatedCents, expected) => {
		const period = { spentCents: 0, limitCents: 100, percent: 0, exceeded: false, warning: false };
		const fetchImpl: typeof fetch = async () => jsonRes({
			window: "7d", totalUsd: 0, billedCostCents: 0,
			billingBreakdown: { subscriptionEstimated: { estimatedCents, turnCount: 3, inputTokens: 32_000_000,
				outputTokens: 90_000 } },
			budget: { daily: period, monthly: period, subscriptionToday: { estimatedCents, inputTokens: 24_295_463,
				outputTokens: 73_163 } },
		});
		act(() => root.render(<SpendQuotaView timeWindow="7d" cache={new ColdCache()} store={new SyncStore()}
			fetchImpl={fetchImpl} />));
		await flushMicrotasks();
		const tile = container.querySelector('[data-billing-tile="subscription"]')!.textContent;
		expect(tile).toContain("输入 32M · 输出 90.0k Token");
		expect(tile).toContain(expected);
		const card = container.querySelector("[data-spend-pools]")!.textContent;
		expect(card).toContain("今日订阅用量");
		expect(card).toContain("输入 24M · 输出 73.2k Token");
		expect(card).toContain("不计入 API 账单");
		expect(card).toContain("今日 API 已用 $0.00 / $1.00 · 0%");
		expect(card).not.toContain("已达上限");
		if (estimatedCents) expect(card).toContain(`等效估值 ${expected}`);
		else expect(card).not.toContain("≈ $0.00");
	});

	it("keeps the confirmed limit through a 503 and protects edits during the next refresh", async () => {
		const cache = new ColdCache(), store = new SyncStore();
		let reads = 0, fail!: (response: Response) => void;
		const fetchImpl: typeof fetch = async (_, init) => {
			if (init?.method === "PUT") return jsonRes({ ok: true, settings: { dailyBudgetCents: 3000,
				monthlyBudgetCents: null } });
			if (++reads === 2) return new Promise<Response>((resolve) => { fail = resolve; });
			return jsonRes({ budget: {
				daily: { spentCents: 1200, limitCents: reads === 1 ? 1000 : 3000, percent: reads === 1 ? 120
					: 40, exceeded: reads === 1, warning: false },
				monthly: { spentCents: 1200, limitCents: null, percent: null, exceeded: false, warning: false },
			} });
		};
		await act(async () => root.render(<SpendQuotaView timeWindow="24h" cache={cache} store={store}
			fetchImpl={fetchImpl} />));
		const card = container.querySelector("[data-spend-pools]")!, input = card.querySelector("input")!;
		expect(card.textContent).toContain("已暂停");
		act(() => setInputValue(input, "29.99")); // The server-confirmed limit takes precedence over the draft.
		await act(async () => card.querySelector("button")!.click());
		expect(input.value).toBe("30.00");
		expect(card.textContent).not.toContain("已暂停");
		await act(async () => fail(jsonRes({}, 503)));
		expect(input.value).toBe("30.00");
		expect(card.textContent).toContain("预算已保存");
		expect(container.textContent).toContain("用量待刷新");
		expect(card.textContent).not.toMatch(/已暂停|已达上限|120%/);
		act(() => setInputValue(input, "42"));
		await act(async () => container.querySelector<HTMLButtonElement>("[data-monitor-refresh]")!.click());
		expect(input.value).toBe("42");
		expect(container.textContent).not.toContain("用量待刷新");
		expect(card.textContent).toContain("40%");
	});

	it("shows calendar spend, validates USD, retries and clears a budget without touching the other period", async () => {
		const store = new SyncStore();
		const writes: unknown[] = [];
		let limit: number | null = 100;
		const fetchImpl: typeof fetch = async (_, init) => {
			if (init?.method === "PUT") {
				const { settings } = JSON.parse(String(init.body));
				writes.push(settings);
				if (writes.length === 1) return jsonRes({}, 500);
				limit = settings.dailyBudgetCents;
				return jsonRes({ ok: true });
			}
			return jsonRes({ budget: {
				daily: { spentCents: 100, limitCents: limit, percent: limit ? 10000 / limit : null,
					exceeded: limit === 100, warning: false },
				monthly: { spentCents: 900, limitCents: 1000, percent: 90, exceeded: false, warning: true },
			} });
		};
		act(() => root.render(<SpendQuotaView timeWindow="24h" cache={new ColdCache()} store={store}
			fetchImpl={fetchImpl} />));
		await flushMicrotasks();
		const card = container.querySelector("[data-spend-pools]")!;
		const input = card.querySelector("input")!;
		expect(input.value).toBe("1.00");
		expect(card.textContent).toContain("已达上限");
		expect(card.textContent).toContain("接近上限");
		function edit(value: string) {
			act(() => {
				Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});
		}
		const save = async () => {
			act(() => card.querySelector("button")!.click());
			await flushMicrotasks();
		};
		edit("1.234");
		await save();
		expect(writes).toHaveLength(0);
		edit("2.01");
		await save();
		expect(card.textContent).toContain("保存失败");
		await save();
		expect(writes[1]).toEqual({ dailyBudgetCents: 201 });
		expect(card.textContent).toContain("预算已保存");
		expect(card.textContent).not.toContain("已达上限");
		edit("");
		await save();
		expect(writes[2]).toEqual({ dailyBudgetCents: null });
		expect(input.value).toBe("");
	});

	it("surfaces unknown-pricing turns instead of empty '暂无花费' when pricingUnknownTurnCount > 0", async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const fetchImpl = vi.fn(async () => jsonRes({
			window: "24h",
			totalUsd: 0,
			billedUsd: 0,
			billedCostCents: 0,
			pricingUnknownTurnCount: 10,
			billingMode: "billed",
			billingBreakdown: {
				apiBilled: { costCents: 0, usd: 0, turnCount: 10 },
				subscriptionEstimated: { estimatedCents: 0, estimatedUsd: 0, turnCount: 0 },
				localFree: { costCents: 0, usd: 0, turnCount: 0, inputTokens: 0, outputTokens: 0 },
			},
			pools: [],
			breakdown: [],
			destinations: [],
			byModel: [
				{
					id: "custom/my-private-model",
					name: "custom/my-private-model",
					billedCostCents: 0,
					subscriptionEstimatedCents: 0,
					billingMode: "billed",
					pricingUnknownTurnCount: 10,
					turnCount: 10,
					inputTokens: 50_000,
					outputTokens: 2_000,
					weightedCacheHitRate: 0,
				},
			],
		})) as unknown as typeof fetch;

		act(() => root.render(<SpendQuotaView timeWindow="24h" cache={new ColdCache()} store={store}
			fetchImpl={fetchImpl} />));
		await flushMicrotasks();

		const apiTile = container.querySelector('[data-billing-tile="api"]')?.textContent ?? "";
		expect(apiTile).toContain("10 轮");
		expect(apiTile).toContain("含 10 轮未知单价（未计入金额）");

		const breakdownCard = container.querySelector("[data-spend-breakdown]")?.textContent ?? "";
		expect(breakdownCard).toContain("含 10 轮未知单价（未计入金额）");
		expect(breakdownCard).not.toContain("该时间范围内暂无花费");

		const modelRow = container.querySelector('[data-spend-destination="custom/my-private-model"]')?.textContent ?? "";
		expect(modelRow).toContain("未知单价");
		expect(modelRow).toContain("含 10 轮未知单价");
		expect(modelRow).not.toContain("$0.00");
	});

	it("keeps workspaceBudget synced to freshest snapshot across window switches and revalidates stale cache on mount",
		async () => {
		const cache = new ColdCache();
		const store = new SyncStore();
		store.hydrate(makeBootstrap());

		let dailySpentCents = 0;
		const callsByWin: Record<string, number> = { "24h": 0, "7d": 0 };
		let holdSecond24h = false;
		let resolveHeld24h: ((res: Response) => void) | null = null;

		const makeBudget = (spentCents: number) => ({
			daily: {
				spentCents,
				limitCents: 100,
				percent: spentCents,
				exceeded: spentCents >= 100,
				warning: spentCents >= 80 && spentCents < 100,
			},
			monthly: { spentCents, limitCents: 1000, percent: spentCents / 10, exceeded: false, warning: false },
		});

		const fetchImpl = vi.fn((input: RequestInfo | URL) => {
			const win = new URL(String(input), "http://localhost").searchParams.get("window") ?? "24h";
			callsByWin[win] = (callsByWin[win] ?? 0) + 1;
			const payload = {
				window: win,
				totalUsd: dailySpentCents / 100,
				billedUsd: dailySpentCents / 100,
				billedCostCents: dailySpentCents,
				budget: makeBudget(dailySpentCents),
				pools: [],
				breakdown: [],
				destinations: [],
			};
			if (win === "24h" && holdSecond24h) {
				holdSecond24h = false;
				return new Promise<Response>((resolve) => { resolveHeld24h = resolve; });
			}
			return Promise.resolve(jsonRes(payload));
		}) as unknown as typeof fetch;

		// 1. Initial 24h fetch sees 0%
		act(() => root.render(<SpendQuotaView timeWindow="24h" cache={cache} store={store} fetchImpl={fetchImpl} />));
		await flushMicrotasks();
		expect(callsByWin["24h"]).toBe(1);
		expect(container.querySelector("[data-spend-pools]")?.textContent).toContain("0%");

		// 2. Spend occurs; switching to 7d fetches 104% and invalidates stale 24h cache
		dailySpentCents = 104;
		act(() => root.render(<SpendQuotaView timeWindow="7d" cache={cache} store={store} fetchImpl={fetchImpl} />));
		await flushMicrotasks();
		expect(callsByWin["7d"]).toBe(1);
		expect(container.querySelector("[data-spend-pools]")?.textContent).toContain("104%");
		expect(container.querySelector("[data-spend-pools]")?.textContent).toContain("已达上限");

		// 3. Switching back to 24h must NOT regress to stale 0% (even while 24h is re-fetching)
		holdSecond24h = true;
		act(() => root.render(<SpendQuotaView timeWindow="24h" cache={cache} store={store} fetchImpl={fetchImpl} />));
		await flushMicrotasks();
		expect(callsByWin["24h"]).toBe(2);
		expect(container.querySelector("[data-spend-pools]")?.textContent).toContain("104%");
		expect(container.querySelector("[data-spend-pools]")?.textContent).not.toContain("· 0%");

		resolveHeld24h!(jsonRes({
			window: "24h",
			totalUsd: 1.04,
			billedUsd: 1.04,
			billedCostCents: 104,
			budget: makeBudget(104),
			pools: [],
			breakdown: [],
			destinations: [],
		}));
		await flushMicrotasks();
		expect(container.querySelector("[data-spend-total]")?.textContent).toBe("$1.04");
		expect(container.querySelector("[data-spend-pools]")?.textContent).toContain("104%");

		// 4. Remounting SpendQuotaView on a warm cache revalidates stale cached window on mount
		act(() => root.unmount());
		dailySpentCents = 120;
		root = createRoot(container);
		act(() => root.render(<SpendQuotaView timeWindow="24h" cache={cache} store={store} fetchImpl={fetchImpl} />));
		await flushMicrotasks();
		expect(callsByWin["24h"]).toBe(3);
		expect(container.querySelector("[data-spend-pools]")?.textContent).toContain("120%");
		expect(container.querySelector("[data-spend-total]")?.textContent).toBe("$1.20");
	});

	it("surfaces in-flight budget reservations distinctly instead of showing $0.00 / $0.25 · 100% · 已达上限", async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const fetchImpl: typeof fetch = async () => jsonRes({
			window: "24h",
			totalUsd: 0,
			billedUsd: 0,
			billedCostCents: 0,
			billingBreakdown: {
				apiBilled: { costCents: 0, usd: 0, turnCount: 0 },
				subscriptionEstimated: { estimatedCents: 0, estimatedUsd: 0, turnCount: 0 },
				localFree: { costCents: 0, usd: 0, turnCount: 0, inputTokens: 0, outputTokens: 0 },
			},
			budget: {
				daily: { spentCents: 0, inFlightCents: 25, effectiveCents: 25, limitCents: 25, percent: 100,
					exceeded: true, warning: false },
				monthly: { spentCents: 0, inFlightCents: 25, effectiveCents: 25, limitCents: null, percent: null,
					exceeded: false, warning: false },
			},
			pools: [],
			breakdown: [],
			destinations: [],
		});
		act(() => root.render(<SpendQuotaView timeWindow="24h" cache={new ColdCache()} store={store}
			fetchImpl={fetchImpl} />));
		await flushMicrotasks();

		const apiTile = container.querySelector('[data-billing-tile="api"]')?.textContent ?? "";
		expect(apiTile).toContain("$0.00");
		expect(apiTile).toContain("在途预留 $0.25");

		const pools = container.querySelector("[data-spend-pools]")?.textContent ?? "";
		expect(pools).toContain("今日 API 已花 $0.00 + 在途预留 $0.25 / $0.25 · 100% · 在途预留占满");
		expect(pools).toContain("本月 API 已花 $0.00 + 在途预留 $0.25 / 不限额");
		expect(pools).toContain("等待进行中请求结算释放");
		expect(pools).not.toContain("今日 API 已用 $0.00 / $0.25");
		expect(pools).not.toContain("已达上限");

		// When committed spend already reached the cap alongside an in-flight reservation, keep the hard exhaustion alert.
		const fetchCommitted: typeof fetch = async () => jsonRes({
			window: "24h", totalUsd: 1, billedCostCents: 100,
			budget: {
				daily: { spentCents: 100, inFlightCents: 25, effectiveCents: 125, limitCents: 100, percent: 125,
					exceeded: true, warning: false },
				monthly: { spentCents: 100, inFlightCents: 25, effectiveCents: 125, limitCents: 500, percent: 25,
					exceeded: false, warning: false },
			},
			pools: [], breakdown: [], destinations: [],
		});
		act(() => root.render(<SpendQuotaView timeWindow="24h" cache={new ColdCache()} store={store}
			fetchImpl={fetchCommitted} />));
		await flushMicrotasks();
		const committedPools = container.querySelector("[data-spend-pools]")?.textContent ?? "";
		expect(committedPools).toContain("今日 API 已花 $1.00 + 在途预留 $0.25 / $1.00 · 125% · 已达上限");
		expect(committedPools).toContain("本月 API 已花 $1.00 + 在途预留 $0.25 / $5.00 · 25%");
		expect(committedPools).toContain("已暂停新的付费 API 调用");
	});

	it(
		"keeps sub-cent API charges consistent across summary tile, breakdown total, issue/model rows, " +
			"pools, and daily budget",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [makeIssue("I5061", "预算精度")] }));
		// Even when an older gateway rounds usd to 0 while reporting costCents: 0.3, UI derives exact $0.003.
		const fetchImpl: typeof fetch = async () => jsonRes({
			window: "7d",
			totalUsd: 0,
			billedUsd: 0,
			billedCostCents: 0.3,
			dailyAvgUsd: 0.000429,
			billingBreakdown: {
				apiBilled: { costCents: 0.3, usd: 0, turnCount: 1 },
				subscriptionEstimated: { estimatedCents: 0, estimatedUsd: 0, turnCount: 0 },
				localFree: { costCents: 0, usd: 0, turnCount: 0, inputTokens: 0, outputTokens: 0 },
			},
			budget: {
				daily: { spentCents: 0.3, inFlightCents: 0, effectiveCents: 0.3, limitCents: 1, percent: 30,
					exceeded: false, warning: false },
				monthly: { spentCents: 1.3, inFlightCents: 0, effectiveCents: 1.3, limitCents: 2, percent: 65,
					exceeded: false, warning: false },
			},
			pools: [{ id: "pool-proj-sub", name: "小额项目", used: 0.003, limit: 1, unit: "USD", unlimited: false,
				budgetCents: 100 }],
			breakdown: [{ id: "root", label: "Master", amountUsd: 0.003, sharePct: 100 }],
			destinations: [{ id: "gpt-4o-mini", name: "gpt-4o-mini", amountUsd: 0.003, sharePct: 100, runs: 1 }],
			byIssue: [{ issueId: "I5061", billedCostCents: 0.3, billingMode: "billed", turnCount: 1,
				inputTokens: 16_000, outputTokens: 1_000, weightedCacheHitRate: 0 }],
			byModel: [{ id: "gpt-4o-mini", name: "gpt-4o-mini", billedCostCents: 0.3, billingMode: "billed",
				turnCount: 1, inputTokens: 16_000, outputTokens: 1_000, weightedCacheHitRate: 0 }],
		});
		act(() => root.render(<SpendQuotaView timeWindow="7d" cache={new ColdCache()} store={store}
			fetchImpl={fetchImpl} />));
		await flushMicrotasks();

		const apiTile = container.querySelector('[data-billing-tile="api"]')?.textContent ?? "";
		expect(apiTile).toContain("$0.003");
		expect(apiTile).toContain("日均 $0.000429");
		expect(container.querySelector("[data-spend-total]")?.textContent).toBe("$0.003");
		expect(container.querySelector('[data-spend-issue-row="I5061"]')?.textContent).toContain("$0.003");
		expect(container.querySelector('[data-spend-destination="gpt-4o-mini"]')?.textContent).toContain("$0.003");
		expect(container.querySelector('[data-quota-pool="pool-proj-sub"]')?.textContent).toContain("$0.003 / $1.00");

		const pools = container.querySelector("[data-spend-pools]")?.textContent ?? "";
		expect(pools).toContain("今日 API 已用 $0.003 / $0.01 · 30%");
		expect(pools).toContain("本月 API 已用 $0.013 / $0.02 · 65%");
	});
});
