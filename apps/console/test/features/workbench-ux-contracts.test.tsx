// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/app/App.tsx";
import type { BootstrapResponse, IssueState, WireIssueSummary } from "@/core/protocol/types.ts";
import { buildIssueDeps, classifyIssue, hasOpenOwnerRequests } from "@/core/state/issue-classify.ts";
import { ColdCache, coldCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { IssueHeaderBar } from "@/features/issue/IssueHeaderBar.tsx";
import { useIssueStepShortcuts } from "@/features/issue/IssueNavigator.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { ResourcesPane } from "@/features/monitor/ResourcesPane.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { SpendQuotaView } from "@/features/settings/SpendQuotaView.tsx";
import { InboxRail, TopBar, WorkbenchShell } from "@/features/workbench/index.ts";
import { setHintsEnabled } from "@/ui/ContextualHint.tsx";
import { dismissToast, showToast, ToastHost } from "@/ui/feedback/Toast.tsx";
import { viewMemory } from "@/ui/view-memory.ts";
import { findStyleRule, loadConsoleCss, mediaStyleRules, mountStylesheet } from "../helpers/cssom.ts";
import { flushLazy, flushMicrotasks, flushUntil, setInputValue as setInput } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap as makeBootstrapBase, makeIssue as makeIssueBase, makeStore as makeStoreBase } from "../helpers/fixtures.ts";
import { makeOwnerRail, makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

const NOW = Date.UTC(2026, 11, 19, 4, 0, 0);

const makeIssue = (id: string, title: string, extra: Partial<WireIssueSummary> = {}): WireIssueSummary =>
	makeIssueBase({
		id,
		title,
		state: (extra.state ?? extra.status ?? "todo") as IssueState,
		status: extra.status ?? "todo",
		priority: extra.priority ?? 2,
		assigneeId: extra.assigneeId ?? "user",
		updatedAt: extra.updatedAt ?? NOW,
		...extra,
	});

const makeBootstrap = (overrides: Partial<BootstrapResponse> = {}): BootstrapResponse =>
	makeBootstrapBase({
		epoch: "ep-workbench",
		seq: 20,
		serverTime: NOW,
		actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
		...overrides,
	});

const metric = (value: number | string, unit: string) => ({ value, unit, source: "", window: "", limit: null });

describe("Workbench Shell, Navigation, Owner Action Counts & Cross-View UX Contracts", () => {
	let dom: DomHarness;
	let styleEl: HTMLStyleElement | null = null;

	beforeEach(() => {
		window.history.replaceState(null, "", "/");
		Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
		Object.defineProperty(document.documentElement, "clientWidth", { value: 1440, configurable: true, writable: true });
		viewMemory.inboxTab = "pending";
		viewMemory.inboxQuery = "";
		viewMemory.scroll.clear();
		localStorage.clear();
		localStorage.setItem("leaf.onboarding.dismissed", "1");
		delete document.documentElement.dataset.fontSize;
		if (typeof HTMLDialogElement !== "undefined") {
			HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
				this.setAttribute("open", "");
			});
			HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
				this.removeAttribute("open");
			});
		}
		dom = createDomHarness();
	});

	afterEach(() => {
		dom.unmount();
		styleEl?.remove();
		styleEl = null;
		coldCache.clear();
		vi.restoreAllMocks();
	});

	describe("Console shell, settings, artifacts & kanban flows", () => {
		it("keeps desktop left rail fixed across views, exposes Cmd+K search, gives docked chat --well boundary, and supports collapse/reopen & fullscreen+Esc", async () => {
			vi.spyOn(syncEngine, "start").mockImplementation(() => {});
			vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
			vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
			const i3769 = makeIssue("I3769", "多 Agent 高频并发治理", { state: "open", status: "doing", priority: 1, ownerSignal: "needs_decision", openRequestCount: 1 });
			const railItem = makeOwnerRailItem({ id: "I3769", title: i3769.title, status: "doing", priority: 1, attentionKind: "needs_reply", openRequestCount: 1, lastActivityAt: NOW });

			vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				const url = String(input);
				if (url.includes("/api/issues/owner-rail")) return jsonRes(makeOwnerRail({ pending: [railItem] }));
				if (url.includes("/api/issues/I3769")) return jsonRes({ issue: { ...i3769, body: "正文" }, comments: [], history: [] });
				if (url.includes("/api/artifacts")) return jsonRes({ ok: true, items: [] });
				if (url.includes("/api/settings")) return jsonRes({ ok: true, models: [], settings: {} });
				if (url.includes("/api/monitor/spend")) return jsonRes({ totalUsd: 0, pools: [], destinations: [], breakdown: [] });
				return jsonRes({ ok: true, issues: [], more: false });
			});

			syncStore.reset();
			syncStore.hydrate(makeBootstrap({ onboardingDone: true, openIssues: [i3769] }));
			seedOwnerRail(syncStore, { pending: [railItem] });
			syncStore.setAuthState({ checked: true, authenticated: true });

			dom.render(<App />);
			await flushUntil(() => dom.container.querySelector("[data-workbench-shell]") !== null);

			// CSSOM boundary: docked chat pane uses --well surface
			styleEl = mountStylesheet(loadConsoleCss("base.css"));
			const chatPaneRule = findStyleRule(mediaStyleRules(styleEl, "min-width:768px"), '.workbench-grid > [data-pane="chat"]');
			expect(chatPaneRule?.style.background || chatPaneRule?.style.backgroundColor).toContain("var(--well)");
			expect(dom.container.querySelector("[data-topbar]")).toBeNull();

			// Left rail search button opens CommandPalette
			const railSearchBtn = dom.container.querySelector<HTMLButtonElement>("[data-rail-search]")!;
			expect(railSearchBtn).not.toBeNull();
			act(() => railSearchBtn.click());
			const paletteInput = () => document.querySelector<HTMLInputElement>('[data-command-palette] input[role="combobox"]');
			await flushLazy(() => !!paletteInput());
			expect(paletteInput()).not.toBeNull();
			act(() => paletteInput()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
			await flushUntil(() => !paletteInput());
			expect(paletteInput()).toBeNull();

			// Switch to Kanban: TopBar stays absent AND left rail stays open
			act(() => dom.container.querySelector<HTMLButtonElement>("[data-rail-kanban]")!.click());
			await flushUntil(() => dom.container.querySelector("[data-kanban-board]") !== null);
			expect(dom.container.querySelector("[data-topbar]")).toBeNull();
			expect(dom.container.querySelector<HTMLElement>("[data-workbench-shell]")?.dataset.railFolded).toBe("false");
			expect(dom.container.querySelector<HTMLElement>("[data-inbox-rail]")?.dataset.inboxCollapsed).toBe("false");

			// Open issue from persistent left rail -> docked chat appears -> collapse/reopen and fullscreen+Esc
			act(() => dom.container.querySelector<HTMLButtonElement>('[data-inbox-item="I3769"]')!.click());
			await flushUntil(() => dom.container.querySelector("[data-chat-dock-tabs]") !== null);
			const shell = dom.container.querySelector<HTMLElement>("[data-workbench-shell]")!;
			expect(shell.dataset.chatMode).toBe("dock");

			act(() => dom.container.querySelector<HTMLButtonElement>("[data-chat-collapse]")!.click());
			expect(shell.dataset.chatMode).toBe("collapsed");
			await flushUntil(() => dom.container.querySelector<HTMLButtonElement>("[data-chat-reopen]") !== null);
			const reopenBtn = dom.container.querySelector<HTMLButtonElement>("[data-chat-reopen]")!;
			expect(reopenBtn.textContent).toBe("对话");
			act(() => reopenBtn.click());
			expect(shell.dataset.chatMode).toBe("dock");

			const expandBtn = () => dom.container.querySelector<HTMLButtonElement>("[data-chat-expand]")!;
			expect(expandBtn()).not.toBeNull();
			expect(expandBtn().getAttribute("aria-label")).toBe("全屏展开对话");
			expect(expandBtn().getAttribute("aria-pressed")).toBe("false");

			act(() => expandBtn().click());
			expect(shell.dataset.chatMode).toBe("full");
			expect(shell.querySelector<HTMLElement>('[data-pane="main"]')?.classList.contains("hidden")).toBe(true);
			expect(shell.querySelector<HTMLElement>('[data-chat-pane]')?.dataset.chatCentered).toBe("true");
			expect(shell.querySelector("[data-chat-expanded-header]")).not.toBeNull();
			expect(shell.querySelector("[data-chat-full-issue-id]")?.textContent).toBe(i3769.id);
			expect(shell.querySelector("[data-chat-full-title]")?.textContent).toBe(i3769.title);
			expect(expandBtn().getAttribute("aria-label")).toBe("还原分栏");
			expect(expandBtn().getAttribute("aria-pressed")).toBe("true");

			// Esc exits fullscreen chat back to docked split view
			act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
			expect(shell.dataset.chatMode).toBe("dock");
			expect(shell.querySelector<HTMLElement>('[data-pane="main"]')?.classList.contains("hidden")).toBe(false);
			expect(expandBtn().getAttribute("aria-label")).toBe("全屏展开对话");

			// Expand again then collapse directly -> transitions cleanly to collapsed stage fullscreen
			act(() => expandBtn().click());
			expect(shell.dataset.chatMode).toBe("full");
			act(() => dom.container.querySelector<HTMLButtonElement>("[data-chat-collapse]")!.click());
			expect(shell.dataset.chatMode).toBe("collapsed");
			act(() => dom.container.querySelector<HTMLButtonElement>("[data-chat-reopen]")!.click());
			expect(shell.dataset.chatMode).toBe("dock");

			act(() => dom.container.querySelector<HTMLButtonElement>("[data-stage-fullscreen-toggle]")!.click());
			expect(shell.dataset.chatMode).toBe("collapsed");
			expect(shell.querySelector("[data-issue-header-id]")?.textContent).toBe(i3769.id);
			expect(shell.querySelector("[data-stage-fullscreen-toggle]")?.getAttribute("aria-label")).toBe("退出全屏");

			act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
			expect(shell.dataset.chatMode).toBe("dock");
			expect(dom.container.querySelector("[data-chat-dock-tabs]")).not.toBeNull();
		});

		it("consolidates local capabilities into SettingsPage, adds font-size selector, and enforces form dirty-state gating", async () => {
			const onFontSizeChange = vi.fn();
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url.endsWith("/api/settings") && (init?.method ?? "GET") === "GET") {
					return jsonRes({ ok: true, models: ["gpt-5.4", "m2"], settings: { "model.root": "gpt-5.4", rootRuntime: "api", projectRuntime: "api", reasoningEffort: "medium", compactAtTokens: 300000 } });
				}
				if (url.endsWith("/api/settings") && init?.method === "PUT") {
					return jsonRes({ ok: true, models: ["gpt-5.4", "m2"], settings: JSON.parse(String(init.body)).settings });
				}
				if (url.includes("/api/resources")) {
					return jsonRes({
						sampledAt: NOW,
						verdict: { level: "ok", label: "正常", culprit: null },
						blocks: {
							host: { hostname: "h", cpuCores: 4, cpuLoad1m: metric(1, "load"), cpuPct: metric(10, "%"), ramUsedGb: metric(4, "GB"), ramPct: metric(25, "%"), diskUsedGb: metric(10, "GB"), diskPct: metric(10, "%"), diskDailyNetGrowthGb: metric(0.1, "GB"), diskEstDaysRemaining: metric(99, "days"), stateDbMb: metric(5, "MB") },
							services: { totalRssMb: metric(100, "MB"), totalCpuPct: metric(1, "%"), totalPids: metric(1, "pids"), items: [] },
							ci: { mainSha: metric("abc", "sha"), mainCommitAgeMin: metric(1, "min"), openWorktrees: metric(1, "w"), mergesPerHour: metric(1, "m"), queueDepth: metric(0, "i") },
							eventLoop: { gatewayP95Ms: metric(1, "ms"), gatewayMaxMs: metric(2, "ms"), gatewayStallCount: metric(0, ""), kernelP95Ms: metric(1, "ms"), kernelMaxMs: metric(2, "ms"), kernelStallCount: metric(0, "") },
							projects: { activeWorkers: metric(0, ""), runningWorkers: metric(0, ""), items: [] },
						},
					});
				}
				return jsonRes({ totalUsd: 0, pools: [], destinations: [], breakdown: [] });
			}) as unknown as typeof fetch;

			dom.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} onFontSizeChange={onFontSizeChange} />);
			await flushUntil(() => dom.container.querySelector('[data-settings-dirty="false"]') !== null);

			const saveBtn = dom.container.querySelector<HTMLButtonElement>("[data-settings-save]")!;
			expect(saveBtn.disabled).toBe(true);
			expect(dom.container.querySelector('[data-settings-dirty="false"]')?.textContent).toContain("当前无未保存改动");

			act(() => dom.container.querySelector<HTMLButtonElement>('[data-thinking-option="high"]')!.click());
			expect(saveBtn.disabled).toBe(false);
			expect(dom.container.querySelector('[data-settings-dirty="true"]')?.textContent).toContain("有未保存的更改");

			act(() => dom.container.querySelector<HTMLButtonElement>('[data-thinking-option="medium"]')!.click());
			expect(saveBtn.disabled).toBe(true);

			act(() => dom.container.querySelector<HTMLButtonElement>('[data-font-size-option="lg"]')!.click());
			expect(document.documentElement.dataset.fontSize).toBe("lg");
			expect(localStorage.getItem("leaf.pref.fontSize")).toBe("lg");
			expect(onFontSizeChange).toHaveBeenCalledWith("lg");

			dom.render(<ResourcesPane fetchImpl={fetchImpl} />);
			await flushUntil(() => dom.container.querySelector("[data-resources-verdict]") !== null);
			expect(dom.container.querySelector("[data-toggle-desktop-host]")).toBeNull();
		});

		it("connects ArtifactsLibraryPage to /api/artifacts?q=, groups by issue, filters by kind, and avoids stale preview / blank right pane", async () => {
			const requestedUrls: string[] = [];
			const allItems = [
				{ id: "a1", path: "/tmp/example-workspace/deliver/proto.html", name: "proto.html", label: "proto.html", kind: "html", issueId: "I3766", issueTitle: "Console 改版", issueStatus: "open", projectId: null, updatedAt: NOW - 1_000 },
				{ id: "a2", path: "/tmp/example-workspace/deliver/report.md", name: "report.md", label: "report.md", kind: "md", issueId: "I3769", issueTitle: "并发治理", issueStatus: "open", projectId: null, updatedAt: NOW - 2_000 },
			];
			const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				requestedUrls.push(url);
				if (url.startsWith("/api/artifacts")) {
					const q = new URL(url, "http://localhost").searchParams.get("q")?.toLowerCase() ?? "";
					return jsonRes({ ok: true, items: q ? allItems.filter((i) => `${i.name} ${i.issueId} ${i.issueTitle}`.toLowerCase().includes(q)) : allItems });
				}
				return new Response("# Content", { status: 200, headers: { "content-type": "text/plain" } });
			}) as unknown as typeof fetch;

			dom.render(<ArtifactsLibraryPage cache={new ColdCache()} fetchImpl={fetchImpl} />);
			await flushUntil(() => dom.container.querySelectorAll("[data-artifacts-issue-group]").length === 2);

			expect(dom.container.querySelector('[data-artifacts-issue-group="I3766"]')).not.toBeNull();
			expect(dom.container.querySelector('[data-artifacts-issue-group="I3769"]')).not.toBeNull();

			act(() => dom.container.querySelector<HTMLButtonElement>('[data-artifacts-kind="md"]')!.click());
			expect(dom.container.querySelectorAll("[data-artifact-library-item]").length).toBe(1);
			expect(dom.container.querySelector("[data-artifacts-library-preview]")?.textContent).toContain("report.md");

			act(() => setInput(dom.container.querySelector<HTMLInputElement>("[data-artifacts-search]")!, "no-such-file-xyz"));
			await flushUntil(() => requestedUrls.some((u) => u.includes("/api/artifacts?q=no-such-file-xyz")));
			expect(dom.container.querySelector("[data-artifacts-preview-empty]")?.textContent).toContain("当前筛选条件下无交付物");
			expect(dom.container.querySelector("[data-artifacts-library-preview]")?.textContent).not.toContain("report.md");
			expect(dom.container.querySelector("[data-artifacts-library-list]")?.textContent).not.toContain("清空筛选");
			expect(dom.container.querySelector("[data-artifacts-library-preview]")?.classList.contains("max-md:hidden")).toBe(false);

			act(() => dom.container.querySelector<HTMLButtonElement>("[data-artifacts-reset-filters]")!.click());
			await flushUntil(() => dom.container.querySelectorAll("[data-artifact-library-item]").length === 2);
			expect(dom.container.querySelector("[data-artifacts-library-preview]")?.textContent).toContain("proto.html");
		});

		it("supports KanbanBoard search and P0-P1/pending filters while keeping all columns consistently expanded", () => {
			const store = new SyncStore();
			store.hydrate(
				makeBootstrap({
					openIssues: [
						makeIssue("I10", "紧急并发修复", { state: "in_progress", status: "doing", priority: 1, assigneeId: "agent1" }),
						makeIssue("I20", "待拍板方案", { state: "doing", status: "doing", priority: 2, ownerSignal: "needs_decision" }),
					],
				}),
			);

			dom.render(<KanbanBoard store={store} />);
			expect(dom.container.querySelector("[data-kanban-fold-empty]")).toBeNull();
			expect(dom.container.querySelector("[data-kanban-expand-col]")).toBeNull();
			expect(dom.container.querySelector("[data-kanban-collapse-col]")).toBeNull();
			expect(dom.container.querySelector('[data-kanban-column="review"]')).toBeNull();
			for (const col of ["todo", "doing", "blocked", "parked", "closed"]) {
				const section = dom.container.querySelector(`[data-kanban-column="${col}"]`);
				expect(section).not.toBeNull();
				expect(section?.getAttribute("data-kanban-collapsed")).toBeNull();
			}
			expect(dom.container.querySelector('[data-kanban-card="I20"]')?.getAttribute("title")).toBe("待拍板方案");
			expect(dom.container.querySelector('[data-kanban-column="blocked"]')?.textContent).toContain("暂无工单");

			act(() => dom.container.querySelector<HTMLButtonElement>('[data-kanban-filter="p01"]')!.click());
			expect(dom.container.querySelector('[data-kanban-card="I10"]')).not.toBeNull();
			expect(dom.container.querySelector('[data-kanban-card="I20"]')).toBeNull();
			expect(dom.container.querySelector('[data-kanban-column="blocked"]')?.textContent).toContain("本列无匹配");

			act(() => dom.container.querySelector<HTMLButtonElement>('[data-kanban-filter="all"]')!.click());
			act(() => setInput(dom.container.querySelector<HTMLInputElement>("[data-kanban-search]")!, "I999"));
			expect(dom.container.querySelector('[data-kanban-column="doing"]')?.textContent).toContain("没有匹配的工单");
			act(() => setInput(dom.container.querySelector<HTMLInputElement>("[data-kanban-search]")!, "I20"));
			expect(dom.container.querySelector('[data-kanban-card="I20"]')).not.toBeNull();
			expect(dom.container.querySelector('[data-kanban-card="I10"]')).toBeNull();
		});

		it("reveals a sole matching tab but respects a manual choice until the search changes", () => {
			window.innerWidth = 390;
			const store = new SyncStore();
			const doing = makeIssue("I10", "待核对", { status: "doing" });
			const blocked = makeIssue("I20", "待核对", { status: "blocked" });
			store.hydrate(makeBootstrap({ openIssues: [doing, blocked] }));
			dom.render(<KanbanBoard store={store} />);
			const input = dom.container.querySelector<HTMLInputElement>("[data-kanban-search]")!;
			const tab = (name: string) => dom.container.querySelector<HTMLButtonElement>(`[data-kanban-jump="${name}"]`)!;
			const reveal = vi.fn();
			tab("doing").scrollIntoView = reveal;
			input.focus();
			act(() => setInput(input, "核对"));
			expect(tab("todo").getAttribute("aria-selected")).toBe("true");
			expect(dom.container.querySelector('[data-kanban-column="todo"]')?.textContent).toContain("本列无匹配");
			act(() => store.hydrate(makeBootstrap({ openIssues: [doing] })));
			expect(tab("doing").getAttribute("aria-selected")).toBe("true");
			expect(reveal).toHaveBeenCalledOnce();
			expect(document.activeElement).toBe(input);
			act(() => tab("todo").click());
			act(() => store.hydrate(makeBootstrap({ openIssues: [doing, blocked] })));
			act(() => store.hydrate(makeBootstrap({ openIssues: [doing] })));
			expect(tab("todo").getAttribute("aria-selected")).toBe("true");
			act(() => setInput(input, "I10"));
			expect(tab("doing").getAttribute("aria-selected")).toBe("true");
			expect(reveal).toHaveBeenCalledTimes(2);
		});
	});

	describe("Status vocabulary, artifacts titles & spend wording polish", () => {
		it("only highlights running bindings and the live root turn targets, preserving owner requests", () => {
			const store = new SyncStore(), lane = new LiveLaneStore();
			const openIssues = ["I1", "I2", "I3"].map(id => makeIssue(id, id, { status: "doing", assigneeId: "agent1" }));
			store.hydrate(makeBootstrap({ openIssues }));
			seedOwnerRail(store, { recent: openIssues.slice(0, 2).map(({ id }) => makeOwnerRailItem({ id, status: "doing" })),
				pending: [makeOwnerRailItem({ id: "I3", status: "doing", openRequestCount: 1 })] });
			dom.render(<InboxRail store={store} liveLane={lane} selectedIssueId={null} onSelectIssue={vi.fn()} />);
			const badge = (id: string) => dom.container.querySelector<HTMLElement>(`[data-inbox-status="${id}"]`)!;
			expect(badge("I1").title).toBe("当前无成员在执行");
			expect(badge("I1").className).toContain("text-muted");
			const actor = (id: string, status: "running" | "exited") => act(() => {
				store.applyAction({ seq: store.appliedSeq + 1, entityType: "actor", entityId: id, op: "upsert",
					payload: { id, status, name: id, updatedAt: NOW, ...id === "agent1" ? { kind: "root" as const } :
						{ kind: "worker" as const, issueId: "I1", issueIds: ["I2", "I3"] } } });
			});
			actor("worker", "running");
			expect(badge("I1").textContent).toBe("推进中");
			expect(badge("I1").className).toContain("text-live-ink");
			expect(badge("I2").textContent).toBe("推进中");
			expect(badge("I3").textContent).toBe("等你拍板");
			actor("worker", "exited");
			actor("agent1", "running");
			expect(badge("I1").textContent).toBe("待继续");
			const project = (turnId: string, issueIds: string[], text = "running") => act(() => {
				lane.push({ actorId: "agent1", kind: "status", turnId, text, ts: NOW, meta: { issueIds } });
				lane.flushNow();
			});
			project("one", ["I1", "I2"]);
			expect(badge("I1").textContent).toBe("推进中");
			expect(badge("I2").textContent).toBe("推进中");
			project("two", ["I2"]);
			expect(badge("I1").textContent).toBe("待继续");
			project("two", ["I2"], "completed");
			expect(badge("I2").textContent).toBe("待继续");
		});

		it("unifies 待继续 vs 待拍板 across IssueDetailPane, IssueRelationsPanel, and KanbanBoard filter", async () => {
			const store = new SyncStore();
			const reviewIssue = makeIssue("I1", "两店促销周报", { status: "doing", openRequestCount: 0 });
			const decisionIssue = makeIssue("I2", "促销预算方案二选一", { status: "doing", openRequestCount: 1, ownerSignal: "needs_decision" });
			const doingIssue = makeIssue("I3", "常规执行任务", { status: "doing" });
			store.hydrate(
				makeBootstrap({
					openIssues: [reviewIssue, decisionIssue, doingIssue],
					issueDeps: [{ id: "dep-1", blockerId: "I1", blockedId: "I2", kind: "blocks" }],
				}),
			);

			const fetchImpl = vi.fn(async (input: RequestInfo | URL) =>
				String(input).includes("/api/issues/I1")
					? jsonRes({ ...reviewIssue, body: "周报正文", history: [{ id: "h1", kind: "updated", actorId: "agent1", stage: "doing", ts: NOW }] })
					: jsonRes({ ...decisionIssue, body: "方案对比" }),
			) as unknown as typeof fetch;

			dom.render(<IssueDetailPane issueId="I1" store={store} cache={new ColdCache()} fetchImpl={fetchImpl} />);
			await flushMicrotasks();
			expect(dom.container.querySelector("[data-issue-status-badge]")?.textContent).toBe("待继续");
			expect(dom.container.querySelector('[data-relation-id="I2"]')?.textContent).toContain("待拍板");

			dom.render(<IssueDetailPane issueId="I2" store={store} cache={new ColdCache()} fetchImpl={fetchImpl} />);
			await flushMicrotasks();
			expect(dom.container.querySelector("[data-issue-status-badge]")?.textContent).toBe("待拍板");
			expect(dom.container.querySelector('[data-relation-id="I1"]')?.textContent).toContain("待继续");

			dom.render(<KanbanBoard store={store} />);
			const shell = () => dom.container.querySelector('[data-kanban-card-shell="I1"]')!;
			expect(shell().querySelector('[title="当前无成员在执行"]')?.textContent).toBe("待继续");
			act(() => { store.applyAction({ seq: store.appliedSeq + 1, entityType: "actor", op: "upsert", entityId: "w",
				payload: { id: "w", kind: "worker", name: "W", status: "running", issueId: "I1", updatedAt: NOW } }); });
			expect(shell().textContent).toContain("推进中");
			const pendingBtn = dom.container.querySelector<HTMLButtonElement>('[data-kanban-filter="pending"]')!;
			expect(pendingBtn.textContent).toBe("待拍板");
			expect(dom.container.querySelector('[data-kanban-card-shell="I2"] [data-kanban-needs-decision="I2"]')?.textContent).toBe("待拍板");
			expect(dom.container.querySelector('[data-kanban-card="I2"]')?.textContent).toBe("促销预算方案二选一");
			expect(dom.container.querySelector('[data-kanban-card-shell="I1"] [data-kanban-needs-decision]')).toBeNull();
			expect(dom.container.querySelector('[data-kanban-card="I1"]')?.textContent).not.toContain("待拍板");
			act(() => pendingBtn.click());
			expect(dom.container.querySelector('[data-kanban-card="I1"]')).toBeNull();
			expect(dom.container.querySelector('[data-kanban-card="I2"]')).not.toBeNull();
			expect(dom.container.querySelector('[data-kanban-card="I3"]')).toBeNull();
		});

		it("deduplicates empty-state 「暂无交付物」 and prefers extracted document title over raw file path in ArtifactsLibraryPage", async () => {
			dom.render(<ArtifactsLibraryPage cache={new ColdCache()} store={new SyncStore()} fetchImpl={vi.fn(async () => jsonRes({ ok: true, items: [] })) as unknown as typeof fetch} />);
			await flushMicrotasks();
			expect(dom.container.textContent?.match(/暂无交付物/g) ?? []).toHaveLength(1);
			expect(dom.container.querySelector("[data-artifacts-library-empty]")).not.toBeNull();
			expect(dom.container.querySelectorAll("[data-artifacts-kind]")).toHaveLength(0);

			const items = [
				{ id: "a1", path: "/tmp/example-workspace/work/deliverables/I1/week.md", name: "week.md", label: "deliverables/I1/week.md", kind: "md", issueId: "I1", issueTitle: "两店促销周报", issueStatus: "doing", projectId: null, updatedAt: NOW - 1_000 },
			];
			const docFetch = vi.fn(async (input: RequestInfo | URL) =>
				String(input).startsWith("/api/artifacts")
					? jsonRes({ ok: true, items })
					: new Response("# 两店促销周报\n\n甲店实付 90 元。", { status: 200, headers: { "content-type": "text/markdown" } }),
			) as unknown as typeof fetch;

			dom.render(<ArtifactsLibraryPage cache={new ColdCache()} store={new SyncStore()} fetchImpl={docFetch} />);
			await flushMicrotasks();

			expect(dom.container.querySelector("[data-artifact-card-title]")?.textContent).toBe("两店促销周报");
			expect(dom.container.querySelector("[data-artifacts-library-list]")?.textContent).not.toContain("deliverables/I1/week.md");
			const heading = dom.container.querySelector<HTMLElement>("[data-artifacts-library-preview] h2");
		expect(heading?.textContent).toBe("两店促销周报");
			expect(heading?.title).toBe("两店促销周报");
		});

		it("clarifies zero billed conversations wording in SpendQuotaView when local-free turns exist", async () => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap());
			const fetchImpl = vi.fn(async () =>
				jsonRes({
					window: "24h",
					totalUsd: 0,
					billingBreakdown: {
						apiBilled: { costCents: 0, usd: 0, turnCount: 0 },
						subscriptionEstimated: { estimatedCents: 0, estimatedUsd: 0, turnCount: 0 },
						localFree: { costCents: 0, usd: 0, turnCount: 1, inputTokens: 100, outputTokens: 60 },
					},
					pools: [],
					breakdown: [],
					destinations: [],
				}),
			) as unknown as typeof fetch;

			dom.render(<SpendQuotaView timeWindow="24h" cache={new ColdCache()} store={store} fetchImpl={fetchImpl} />);
			await flushMicrotasks();

			const breakdownText = dom.container.querySelector("[data-spend-breakdown]")?.textContent ?? "";
			expect(breakdownText).toContain("产生实付费用的对话 0 条");
			expect(breakdownText).not.toContain("按对话汇总");
			expect(breakdownText).not.toContain("0 条对话");
		});
	});

	describe("Toast positioning, pane resizer clipping & keyboard/Escape unwinding", () => {
		const makeUxBootstrap = () =>
			makeBootstrap({
				openIssues: [
					makeIssue("I3766", "Console UX 修复回归", {
						state: "in_progress",
						priority: 0,
						updatedAt: NOW - 1000,
						hasArtifacts: true,
						artifactCount: 1,
						artifactTabs: [{ id: "tab-md", kind: "md", label: "spec.md", path: "/tmp/example-workspace/deliver/spec.md" }],
					}),
				],
			});

		it("anchors ToastHost above bottom controls and clears board headers", () => {
			dom.render(<ToastHost />);
			let toastId = "";
			act(() => {
				toastId = showToast({ message: "已复制编号 I3766", tone: "ok", durationMs: 0 });
			});

			const host = dom.container.querySelector<HTMLElement>("[data-toast-host]")!;
			const tokens = host.className.split(/\s+/);
			expect(tokens).toContain("fixed");
			expect(tokens).toContain("pointer-events-none");
			expect(tokens).toContain("inset-x-4");
			expect(tokens).toContain("items-center");
			expect(tokens).toContain("bottom-[calc(5rem+env(safe-area-inset-bottom))]");
			expect(tokens).toContain("max-md:bottom-[calc(11rem+env(safe-area-inset-bottom))]");
			expect(tokens).not.toContain("bottom-4");
			expect(tokens).not.toContain("right-4");
			const status = host.querySelector<HTMLElement>('[role="status"]')!;
			expect(status.className).not.toContain("pointer-events-auto");
			expect(status.querySelector("button")?.className).toContain("pointer-events-auto");

			act(() => dismissToast(toastId));
		});

		it("keeps WorkbenchShell rail/artifact/chat resizer panes free of overflow-hidden while clipping inner content", () => {
			const store = new SyncStore();
			store.hydrate(makeUxBootstrap());
			let openTab: (() => void) | null = null;

			dom.render(
				<WorkbenchShell
					store={store}
					viewportWidth={1440}
					selectedIssueId="I3766"
					issueDetailPanel={(ctx) => {
						openTab = () => ctx.openArtifactTab({ id: "tab-md", kind: "md", label: "spec.md", path: "/tmp/example-workspace/deliver/spec.md" });
						return <div data-detail="" />;
					}}
					artifactsPanel={<div data-art="" />}
					chatPanel={<div data-chat="" />}
				/>,
			);

			expect(dom.container.querySelector<HTMLElement>("[data-workbench-shell]")!.className.split(/\s+/)).toContain("overflow-hidden");

			const inboxPane = dom.container.querySelector<HTMLElement>('[data-pane="inbox"]')!;
			expect(inboxPane.querySelector("[data-rail-resizer]")).not.toBeNull();
			expect(inboxPane.className.split(/\s+/)).not.toContain("overflow-hidden");
			expect(inboxPane.firstElementChild?.className.split(/\s+/)).toContain("overflow-hidden");

			const chatPane = dom.container.querySelector<HTMLElement>('[data-pane="chat"]')!;
			expect(chatPane.querySelector("[data-chat-dock-resizer]")).not.toBeNull();
			expect(chatPane.className.split(/\s+/)).not.toContain("overflow-hidden");
			expect(chatPane.querySelector(".overflow-hidden [data-chat]")).not.toBeNull();

			act(() => openTab?.());
			const body = dom.container.querySelector<HTMLElement>('[data-workspace-body]:not([hidden])')!;
			expect(body.querySelector("[data-art]")).not.toBeNull();
			expect(body.className.split(/\s+/)).toContain("overflow-hidden");
			expect(dom.container.querySelectorAll("[data-workspace-pane]")).toHaveLength(1);
		});

		it("does not hijack Alt+ArrowUp/ArrowDown issue switching inside editable fields", () => {
			const onSelect = vi.fn();
			function Harness() {
				useIssueStepShortcuts({ prevId: "I1", nextId: "I3", position: 2, total: 3 }, onSelect);
				return (
					<div>
						<textarea data-test-textarea="" />
						<input data-test-input="" />
						<select data-test-select=""><option value="a">A</option></select>
						<div contentEditable suppressContentEditableWarning data-test-editable=""><span data-test-editable-child="">段落</span></div>
					</div>
				);
			}

			dom.render(<Harness />);
			for (const sel of ["[data-test-textarea]", "[data-test-input]", "[data-test-select]", "[data-test-editable-child]"]) {
				const el = dom.container.querySelector<HTMLElement>(sel)!;
				const upEv = new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true, cancelable: true });
				const downEv = new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true });
				act(() => {
					el.dispatchEvent(upEv);
					el.dispatchEvent(downEv);
				});
				expect(upEv.defaultPrevented).toBe(false);
				expect(downEv.defaultPrevented).toBe(false);
			}
			expect(onSelect).not.toHaveBeenCalled();

			const outsideUp = new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true, cancelable: true });
			const outsideDown = new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true });
			act(() => {
				document.body.dispatchEvent(outsideUp);
				document.body.dispatchEvent(outsideDown);
			});
			expect(outsideUp.defaultPrevented).toBe(true);
			expect(outsideDown.defaultPrevented).toBe(true);
			expect(onSelect).toHaveBeenNthCalledWith(1, "I1");
			expect(onSelect).toHaveBeenNthCalledWith(2, "I3");
		});

		it("stops Escape propagation and calls preventDefault when IssueHeaderBar closes its overflow menu", () => {
			const store = new SyncStore();
			store.hydrate(makeUxBootstrap());
			const issue = store.getIssueById("I3766")!;
			const bubbleSpy = vi.fn();
			window.addEventListener("keydown", bubbleSpy);
			try {
				dom.render(
					<IssueHeaderBar issueId="I3766" isModal backLabel="看板" stateMeta={{ column: "doing", label: "进行中", tone: "live", blockers: [] }} effectiveIssue={issue} store={store} />,
				);
				const trigger = dom.container.querySelector<HTMLButtonElement>("[data-issue-more-trigger]")!;
				act(() => trigger.click());
				expect(dom.container.querySelector("[data-issue-more-menu]")).not.toBeNull();

				const escEv = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
				act(() => trigger.dispatchEvent(escEv));
				expect(dom.container.querySelector("[data-issue-more-menu]")).toBeNull();
				expect(escEv.defaultPrevented).toBe(true);
				expect(bubbleSpy).not.toHaveBeenCalled();
			} finally {
				window.removeEventListener("keydown", bubbleSpy);
			}
		});
	});

	describe("Owner action counts", () => {
		it("ignores stale meta.stage='parked' when deferUntil is null so review issues classify as doing and enter Owner todo", () => {
			const stuckReview = makeIssue("I3539", "被旧 stage=parked 卡住的进行中工单", { status: "doing", state: "doing", openRequestCount: 1, deferUntil: null, meta: { stage: "parked" } });
			const deferredOwner = makeIssue("I3540", "真正延期的 Owner 工单", { status: "doing", state: "doing", openRequestCount: 0, deferUntil: Date.now() + 3_600_000 });
			const deps = buildIssueDeps(new Map([[stuckReview.id, stuckReview], [deferredOwner.id, deferredOwner]]), []);

			expect(classifyIssue(stuckReview, deps).column).toBe("doing");
			expect(classifyIssue(deferredOwner, deps).column).toBe("parked");
			expect(hasOpenOwnerRequests(stuckReview)).toBe(true);
			expect(hasOpenOwnerRequests(deferredOwner)).toBe(false);
		});

		it("anchors the pending hint outside the virtual list across filters, folding and dismissal", () => {
			const store = makeStoreBase(makeBootstrap());
			seedOwnerRail(store, { pending: [makeOwnerRailItem({ id: "I4970", attentionKind: "needs_reply" })] });
			const render = (collapsed = false) => dom.render(<InboxRail selectedIssueId={null} onSelectIssue={vi.fn()} store={store} collapsed={collapsed} />);
			render();
			const rail = dom.container.querySelector("[data-inbox-rail]")!;
			const list = rail.querySelector('[role="listbox"]')!;
			const hint = () => document.querySelector('[data-contextual-hint="pending"]');
			const click = (selector: string) => act(() => rail.querySelector<HTMLButtonElement>(selector)!.click());
			const target = () => list.querySelector('[data-inbox-item="I4970"][data-spotlight]');
			expect(target()).not.toBeNull();
			expect(hint()).not.toBeNull();
			expect(list.contains(hint())).toBe(false);
			for (const tab of ["flag", "done"]) {
				click(`[data-inbox-tab="${tab}"]`);
				expect(hint()).toBeNull();
				act(() => setHintsEnabled("reset"));
				expect(hint()).toBeNull();
				click("[data-inbox-tab=pending]");
				expect(target()).not.toBeNull();
				expect(hint()).not.toBeNull();
			}
			render(true);
			expect(hint()).toBeNull();
			render();
			act(() => hint()!.querySelector<HTMLButtonElement>('[aria-label="关闭提示"]')!.click());
			expect(target()).toBeNull();
			expect(hint()).toBeNull();
			expect(rail.querySelector('[role="listbox"]')).toBe(list);
			expect(list.querySelector('[data-inbox-item="I4970"]')).not.toBeNull();
			render(true);
			render();
			expect(hint()).toBeNull();
		});

		it("keeps TopBar badge, WorkbenchShell, and InboxRail counts identical", () => {
			const reviewIssue = makeIssue("I3539", "需要验收的工单", { status: "doing", state: "doing", deferUntil: null, meta: { stage: "parked" } });
			const deferredOwnerIssue = makeIssue("I3541", "延期中的 Owner 工单（不应计入）", { status: "todo", state: "todo", deferUntil: -1 });
			const store = makeStoreBase({
				epoch: "ep-i3539",
				serverTime: NOW,
				actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
				openIssues: [reviewIssue, deferredOwnerIssue],
			});
			seedOwnerRail(store, {
				pending: [makeOwnerRailItem({ id: "I3539", title: reviewIssue.title, status: "doing", attentionKind: "needs_reply", openRequestCount: 1 })],
			});

			const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonRes({ ok: true }));
			dom.render(
				<div>
					<TopBar theme="light" store={store} />
					<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} />
					<WorkbenchShell store={store} viewportWidth={390} />
				</div>,
			);

			expect(dom.container.querySelector("[data-todo-count]")?.textContent).toBe("1");
			expect(dom.container.querySelector("[data-inbox-count]")?.textContent).toBe("1");
			expect(dom.container.querySelector("[data-approval-approve]")).toBeNull();
			expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/api/approvals/"))).toBe(false);
		});

		it("renders empty-state when there are 0 actionable issues", () => {
			const store = makeStoreBase({
				epoch: "ep-i3539",
				serverTime: NOW,
				actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
				openIssues: [],
			});
			seedOwnerRail(store, {});
			dom.render(
				<div>
					<TopBar theme="light" store={store} />
					<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} />
				</div>,
			);

			expect(dom.container.querySelector("[data-todo-count]")).toBeNull();
			expect(dom.container.querySelector("[data-inbox-count]")?.textContent).toBe("0");
			expect(dom.container.textContent).toContain("暂无待处理工单");
		});
	});
});
