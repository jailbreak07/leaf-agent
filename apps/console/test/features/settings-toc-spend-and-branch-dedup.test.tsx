// @vitest-environment jsdom
import type { WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ConversationsPage } from "@/features/conversations/ConversationsPage.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { SpendQuotaView } from "@/features/settings/SpendQuotaView.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushMicrotasks, flushUntil } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 21, 16, 0, 0);

describe("Settings TOC + balanced SpendQuotaView + deduplicated BranchConversation & ConversationsPage", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		localStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it(
		"renders a lightweight sticky grouped TOC in SettingsPage that jumps to real section anchors " +
			"and embeds drawers cleanly",
		async () => {
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/settings")) return jsonRes({ ok: true, settings: { rootRuntime: "api",
				projectRuntime: "api" }, models: ["gemini-2.5-pro"] });
			if (url.endsWith("/api/onboarding/status")) return jsonRes({ ok: true, workspaceDir: "/tmp/ws" });
			if (url.endsWith("/api/settings/provider-keys")) return jsonRes({ ok: true, providers: [] });
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
				breakdown: [], destinations: [] });
			if (url.endsWith("/api/nodes")) {
				return jsonRes({ ok: true, nodes: [], network: { bindHost: "127.0.0.1", port: 17820,
					isLoopback: true, requireAuth: false, lanAddresses: [] } });
			}
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<SettingsPage showDesktopCapabilities fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		await flushUntil(() => container.querySelector("[data-settings-model-section]") !== null);

		const toc = container.querySelector<HTMLElement>("[data-settings-toc]");
		expect(toc).not.toBeNull();
		expect(toc?.className).toContain("sticky");
		const links = [...toc!.querySelectorAll<HTMLAnchorElement>("[data-settings-toc-item]")];
		expect(links.length).toBeGreaterThanOrEqual(5);
		expect(links.map((a) => a.textContent?.trim())).toEqual([
			"模型与凭据", "消息通道", "记忆与并发", "额度与花费", "外观", "节点与工具", "通知与数据",
		]);

		for (const link of links) {
			const targetId = link.getAttribute("href")?.replace(/^#/, "") ?? "";
			expect(targetId).toBeTruthy();
			expect(document.getElementById(targetId)).not.toBeNull();
		}

		const spendLink = links.find((a) => a.textContent?.trim() === "额度与花费")!;
		const spendTarget = document.getElementById(spendLink.getAttribute("href")!.slice(1))!;
		const scrollSpy = vi.fn();
		spendTarget.scrollIntoView = scrollSpy;
		act(() => {
			spendLink.click();
		});
		expect(scrollSpy).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
		expect(spendLink.getAttribute("aria-current")).toBe("location");

		// Expanding node pairing drawer embeds cleanly without repeating "多机节点配对" heading
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-settings-toggle-node-pairing]")!.click();
		});
		await flushUntil(() => container.querySelector(
			"[data-settings-node-pairing-drawer] [data-node-pairing-section]") !== null);
		const pairingSection = container.querySelector<HTMLElement>(
			"[data-settings-node-pairing-drawer] [data-node-pairing-section]")!;
		expect(pairingSection.getAttribute("data-embedded")).toBe("true");
		expect(pairingSection.querySelector("h3")).toBeNull();

		// Expanding local CLI drawer embeds LocalToolsImportWizard cleanly (no 760px nested box)
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-settings-toggle-capabilities]")!.click();
		});
		await flushUntil(() => container.querySelector("[data-settings-capabilities-drawer] .ldk-wizard") !== null);
		const wizard = container.querySelector<HTMLElement>("[data-settings-capabilities-drawer] .ldk-wizard")!;
		expect(wizard.classList.contains("ldk-wizard-embedded")).toBe(true);
	});

	it("realigns appearance after late quota growth and yields to manual scrolling", async () => {
		let resize!: () => void;
		vi.stubGlobal("ResizeObserver", class {
			constructor(private callback: () => void) {}
			observe(el: HTMLElement) {
				if (el.querySelector("[data-settings-spend-section]")) resize = this.callback;
			}
			disconnect() {}
		});
		let resolveSpend!: (response: Response) => void;
		const spend = new Promise<Response>(resolve => { resolveSpend = resolve; });
		const fetchImpl = async (input: RequestInfo | URL) => String(input).includes("/api/monitor/spend")
			? spend : jsonRes({ ok: true, settings: {}, models: [] });
		act(() => root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />));
		await flushUntil(() => !!container.querySelector("[data-spend-quota-view]"));
		const page = container.querySelector<HTMLElement>("[data-settings-page]")!;
		const link = page.querySelector<HTMLAnchorElement>('[data-settings-toc-item="settings-sec-appearance"]')!;
		const target = page.querySelector<HTMLElement>("#settings-sec-appearance")!;
		const scroll = vi.fn();
		target.scrollIntoView = scroll;
		let extraHeight = 0;
		Object.defineProperty(target, "offsetTop", { get: () => 1000 + extraHeight + (page.querySelector("[data-spend-by-issue]") ? 800 : 0) });
		act(() => { link.click(); resize(); });
		expect(scroll).toHaveBeenCalledTimes(1);
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2_000);
		resolveSpend(jsonRes({ window: "24h", totalUsd: 1, byIssue: [{ issueId: "example", billedCostCents: 100 }] }));
		await flushUntil(() => !!page.querySelector("[data-spend-by-issue]"));
		act(() => { resize(); page.dispatchEvent(new Event("scroll")); });
		expect(scroll).toHaveBeenLastCalledWith({ behavior: "instant", block: "start" });
		expect(link.getAttribute("aria-current")).toBe("location");
		act(() => {
			page.dispatchEvent(new Event("wheel"));
			extraHeight = 200;
			resize();
			page.dispatchEvent(new Event("scroll"));
		});
		expect(scroll).toHaveBeenCalledTimes(2);
		expect(link.hasAttribute("aria-current")).toBe(false);
	});

	it("opens the same issue from attribution and actual spend while leaving other charges static", async () => {
		const onOpenIssue = vi.fn();
		const fetchImpl = async (input: RequestInfo | URL) => jsonRes(String(input).includes("/api/monitor/spend")
			? { window: "24h", totalUsd: 2, byIssue: [{ issueId: "I4904", billedCostCents: 120 }] }
			: { ok: true, settings: {}, models: [] });
		act(() => root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} onOpenIssue={onOpenIssue} />));
		await flushUntil(() => !!container.querySelector("[data-spend-issue-row]"));
		for (const selector of ['[data-spend-issue-row="I4904"]', '[data-spend-breakdown-row="issue:I4904"]']) {
			act(() => container.querySelector<HTMLButtonElement>(selector + " button")!.click());
		}
		expect(onOpenIssue.mock.calls).toEqual([["I4904"], ["I4904"]]);
		const other = container.querySelector('[data-spend-breakdown-row="root:other"]');
		expect(other?.textContent).toContain("主对话 / 其他");
		expect(other!.querySelector("button")).toBeNull();
	});

	it("balances SpendQuotaView into direct paired cards + full-width budget section to eliminate the left-bottom void",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			openIssues: [makeIssue({ id: "I101", title: "测试工单" })],
		}));
		const budget = {
			timezone: "Asia/Shanghai",
			daily: { spentCents: 0, limitCents: null, percent: null, exceeded: false, warning: false },
			monthly: { spentCents: 0, limitCents: null, percent: null, exceeded: false, warning: false },
		};
		const fetchImpl = vi.fn(async () => jsonRes({
			window: "24h",
			totalUsd: 0,
			budget,
			pools: [{ id: "pool-1", name: "Console 控制台", used: 14.95, limit: 50, unit: "USD" }],
			breakdown: [],
			destinations: [],
		})) as unknown as typeof fetch;

		act(() => {
			root.render(<SpendQuotaView timeWindow="24h" cache={new ColdCache()} store={store} fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();

		const grid = container.querySelector<HTMLElement>("[data-spend-grid]")!;
		expect(grid.className).toContain("items-start");
		expect(grid.className).toContain("auto-fit");

		// Breakdown and models sit directly as balanced Row-1 siblings in the grid (no asymmetric wrapper columns)
		const directChildren = [...grid.children] as HTMLElement[];
		expect(directChildren[0]?.hasAttribute("data-spend-breakdown")).toBe(true);
		expect(directChildren[1]?.hasAttribute("data-spend-models")).toBe(true);
		const poolsCard = grid.querySelector<HTMLElement>("[data-spend-pools]")!;
		expect(poolsCard.parentElement).toBe(grid);
		expect(poolsCard.className).toContain("col-span-full");
		// Daily & monthly budget inputs lay out side-by-side inside the full-width budget card
		const budgetGrid = poolsCard.querySelector<HTMLElement>("[data-budget-periods]");
		expect(budgetGrid?.className).toContain("sm:grid-cols-2");

		// Single unpaired attribution card (only byIssue, no byRole) also spans full width to avoid an orphan void
		const fetchWithIssueOnly = vi.fn(async () => jsonRes({
			window: "7d",
			totalUsd: 1.2,
			billedCostCents: 120,
			budget,
			pools: [],
			breakdown: [{ id: "root", label: "Leaf", amountUsd: 1.2, sharePct: 100 }],
			byIssue: [{ issueId: "I101", billedCostCents: 120, turnCount: 2 }],
			destinations: [{ id: "m1", name: "gemini-2.5-pro", amountUsd: 1.2, sharePct: 100, runs: 2 }],
		})) as unknown as typeof fetch;
		act(() => {
			root.render(<SpendQuotaView timeWindow="7d" cache={new ColdCache()} store={store} fetchImpl={fetchWithIssueOnly} />);
		});
		await flushMicrotasks();
		expect(container.querySelector<HTMLElement>("[data-spend-by-issue]")?.className).toContain("col-span-full");
	});

	it(
		"deduplicates model metadata and suppresses redundant linked-issue strip/pane for single-issue " +
			"workers while keeping multi-issue navigation clean",
		async () => {
		const rootActor: WireActor = { id: "agent1", name: "Leaf Agent", kind: "root", status: "idle",
			updatedAt: NOW - 10_000 };
		const singleWorker: WireActor = {
			id: "w-single",
			name: "Console 布局巡检员",
			kind: "worker",
			status: "running",
			parentId: "agent1",
			issueId: "I101",
			model: "delegate:agy/gemini-4-neon",
			meta: { branch: "w-layout" },
			statusLine: "正在核验 /board 与 /settings 视口层级",
			updatedAt: NOW - 1_000,
		};
		const multiProject: WireActor = {
			id: "proj-multi",
			name: "Console 多工单项目",
			kind: "project",
			status: "running",
			parentId: "agent1",
			issueId: "I101",
			model: "delegate:agy/gemini-4-neon",
			meta: { branch: "p-multi" },
			updatedAt: NOW - 2_000,
		};
		const issues: WireIssueSummary[] = [
			makeIssue({ id: "I101", title: "拍板：顶栏视觉层级对齐方案", assigneeId: "w-single", projectId: "proj-multi",
				state: "in_progress", updatedAt: NOW - 1_000 }),
			makeIssue({ id: "I102", title: "设置页目录与花费布局优化", projectId: "proj-multi", state: "todo", updatedAt: NOW - 2_000 }),
			makeIssue({ id: "I103", title: "移动端排版复检", projectId: "proj-multi", state: "todo", updatedAt: NOW - 3_000 }),
		];
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ actors: [rootActor, singleWorker, multiProject], openIssues: issues }));
		const lane = new LiveLaneStore();

		vi.stubGlobal("fetch", vi.fn(async () => jsonRes({ entries: [], truncated: false })));
		// Simulate persisted open states (both tree and issues panel open)
		localStorage.setItem("leaf.chat.treeOpen", "true");
		localStorage.setItem("leaf.chat.issuesOpen", "true");

		const renderPage = (actorId: string) => {
			act(() => {
				root.render(
					<ConversationsPage
						actorId={actorId}
						store={store}
						onSelectActor={() => {}}
						onOpenIssue={() => {}}
						renderConversation={(ctx) => (
							<BranchConversation
								actor={ctx.actor}
								issues={ctx.issues}
								headerLeading={ctx.headerLeading}
								headerTrailing={ctx.headerTrailing}
								headerExtra={ctx.issueStrip}
								issueCardHiddenClass={ctx.issueCardHiddenClass}
								onOpenIssue={ctx.onOpenIssue}
								store={store}
								liveLane={lane}
							/>
						)}
					/>,
				);
			});
		};

		// 1) Single-issue worker: NO duplicate model badge in header, NO redundant 关联工单 toggle/strip/pane
		renderPage("w-single");
		await flushMicrotasks();

		const convCol = container.querySelector<HTMLElement>("[data-conversation-column]")!;
		expect(convCol.querySelector("[data-branch-model]")).toBeNull();
		expect(convCol.querySelector("[data-branch-context-model]")?.textContent).toContain("Antigravity");
		expect(convCol.querySelectorAll('[data-branch-issue-card="I101"]')).toHaveLength(1);
		expect(container.querySelector("[data-chat-toggle-issues]")).toBeNull();
		expect(container.querySelector("[data-linked-issue-strip]")).toBeNull();
		expect(container.querySelector("[data-branch-summary-pane]")).toBeNull();

		// 2) Multi-issue project with issuesOpen=true: strip excludes primary I101, right pane omits duplicate actor/
		// model header,
		//    and the primary card and strip yield together to the summary only when the page has room.
		renderPage("proj-multi");
		await flushMicrotasks();

		expect(container.querySelector("[data-chat-toggle-issues]")).not.toBeNull();
		const strip = container.querySelector<HTMLElement>("[data-linked-issue-strip]")!;
		expect(strip).not.toBeNull();
		expect(strip.textContent).not.toContain("I101");
		expect(strip.textContent).toContain("设置页目录与花费布局优化");
		expect(strip.textContent).toContain("移动端排版复检");

		const summaryPane = container.querySelector<HTMLElement>("[data-branch-summary-pane]")!;
		expect(summaryPane).not.toBeNull();
		expect(summaryPane.textContent).not.toContain("Antigravity");
		expect(summaryPane.textContent).not.toContain("Console 多工单项目");
		expect(summaryPane.querySelectorAll("[data-linked-issue]")).toHaveLength(3);

		const primaryCard = container.querySelector<HTMLElement>('[data-branch-issue-card="I101"]')!;
		const checkSummaryBreakpoint = (px: number) => {
			const query = `@[${px}px]:`;
			expect(container.querySelector("[data-conversations-page]")?.classList.contains(
				"[container-type:inline-size]")).toBe(true);
			expect(primaryCard.classList.contains(query + "hidden")).toBe(true);
			expect(strip.classList.contains(query + "hidden")).toBe(true);
			expect(summaryPane.classList.contains(query + "flex")).toBe(true);
		};
		checkSummaryBreakpoint(1100);

		// Collapsing left tree frees up its width plus the gap; closing issues restores full visibility
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-chat-toggle-tree]")!.click();
		});
		checkSummaryBreakpoint(816);
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-chat-toggle-issues]")!.click();
		});
		expect(container.querySelector("[data-branch-summary-pane]")).toBeNull();
		expect(container.querySelector("[data-linked-issue-strip]")).toBeNull();
		expect(container.querySelector<HTMLElement>('[data-branch-issue-card="I101"]')?.className).not.toContain("hidden");
	});
});
