// @vitest-environment jsdom
import type { BootstrapResponse, WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { ResourcesPane } from "@/features/monitor/ResourcesPane.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { TopBar, WorkbenchShell } from "@/features/workbench/index.ts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes, makeBootstrap as makeBootstrapBase, makeIssue as makeIssueBase } from "../helpers/fixtures.ts";
import { flush, setInputValue } from "../helpers/dom.ts";

const NOW = 1_765_000_000_000;

function makeIssue(id: string, title: string): WireIssueSummary {
	return makeIssueBase({
		id,
		title,
		state: "doing",
		priority: 1,
		updatedAt: NOW,
	});
}

function makeBootstrap(actors: WireActor[], openIssues: WireIssueSummary[]): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "e1",
		serverTime: NOW,
		actors,
		openIssues,
	});
}

describe("parallel work visibility/stop & jargon-free resources/settings", () => {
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
		vi.restoreAllMocks();
	});

	it(
		"shows live 'N 路并行中' status, distinguishes workers by issue/model in CollaborationDrawer, and " +
			"supports one-click stop",
		async () => {
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap(
				[
					{ id: "agy:del-sim-aaaa1111", name: "agy:del-sim-aaaa1111", kind: "worker", status: "running",
						issueId: "I3826", model: "delegate:agy", statusLine: "正在修改后台助手抽屉", updatedAt: NOW - 30_000 },
					{ id: "codex:del-model-bbbb2222", name: "codex:del-model-bbbb2222", kind: "worker",
						status: "running", issueId: "I3830", model: "codex-cli/gpt-5", statusLine: "清理资源监控文案", updatedAt: NOW - 15_000 },
					{ id: "claude:del-claude-cccc3333", name: "claude:del-claude-cccc3333", kind: "worker",
						status: "waiting", issueId: "I3831", model: "claude-cli/claude-sonnet-4", updatedAt: NOW - 10_000 },
				],
				[
					makeIssue("I3826", "多路并行态势可视化与一键喊停"),
					makeIssue("I3830", "清除资源监控与设置页工程黑话"),
					makeIssue("I3831", "等待审批的发布工单"),
				],
			),
		);

		const onSelectIssue = vi.fn();
		const onStopActor = vi.fn(async (_actor: WireActor) => {});

		act(() => {
			root.render(
				<WorkbenchShell
					store={store}
					viewportWidth={1440}
					onSelectIssue={onSelectIssue}
					onStopActor={onStopActor}
					standaloneMainChatPanel={(ctx) => <div>{ctx.collaborationTrigger}</div>}
				/>,
			);
		});

		// Header trigger shows live concurrency ("2 路并行中 · 1 待确认")
		const trigger = container.querySelector<HTMLButtonElement>("[data-collaboration-trigger]")!;
		expect(trigger.getAttribute("data-presence")).toBe("waiting");
		expect(trigger.querySelector("[data-collaboration-count]")?.textContent).toBe("2 路并行中 · 1 待确认");

		// Open drawer -> workers show issue titles, issue IDs, model/engine short names, status, and stop buttons (NOT
		// identical 「后台助手」)
		await act(async () => {
			trigger.click();
			await import("@/features/workbench/WorkbenchCollaborationDrawer.tsx");
		});
		const drawer = container.querySelector("[data-collaboration-drawer]")!;
		expect(drawer).not.toBeNull();

		const row1 = drawer.querySelector('[data-collaborator-row="agy:del-sim-aaaa1111"]')!;
		expect(row1.textContent).toContain("多路并行态势可视化与一键喊停");
		expect(row1.textContent).toContain("I3826");
		expect(row1.textContent).toContain("Antigravity");
		expect(row1.textContent).toContain("运行中");
		expect(row1.textContent).toContain("正在修改后台助手抽屉");

		const row2 = drawer.querySelector('[data-collaborator-row="codex:del-model-bbbb2222"]')!;
		expect(row2.textContent).toContain("清除资源监控与设置页工程黑话");
		expect(row2.textContent).toContain("I3830");
		expect(row2.textContent).toContain("Codex · gpt-5");

		// Clicking one-click stop calls onStopActor and transitions row to 已停止
		await act(async () => {
			row1.querySelector<HTMLButtonElement>('[data-stop-actor="agy:del-sim-aaaa1111"]')!.click();
		});
		expect(onStopActor).toHaveBeenCalledTimes(1);
		expect(onStopActor.mock.calls[0]?.[0]?.id).toBe("agy:del-sim-aaaa1111");
		expect(row1.textContent).toContain("已停止");
		expect(row1.querySelector('[data-stop-actor="agy:del-sim-aaaa1111"]')).toBeNull();

		// Clicking issue badge jumps directly to that issue
		act(() => {
			row2.querySelector<HTMLButtonElement>('[data-collaborator-issue="I3830"]')!.click();
		});
		expect(onSelectIssue).toHaveBeenCalledWith("I3830", undefined);
	});

	it("TopBar omits global concurrency on board and KanbanBoard displays engine short name instead of generic 后台助手",
		() => {
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap(
				[
					{ id: "agy:del-sim-12345678", name: "agy:del-sim-12345678", kind: "worker", status: "running",
						issueId: "I3826", model: "delegate:agy", updatedAt: NOW },
					{ id: "codex:del-model-87654321", name: "codex:del-model-87654321", kind: "worker",
						status: "running", issueId: "I3826", model: "codex-cli/gpt-5", updatedAt: NOW },
				],
				[makeIssue("I3826", "多路并行可视化")],
			),
		);
		act(() => {
			root.render(
				<div>
					<TopBar theme="light" store={store} />
					<KanbanBoard store={store} />
				</div>,
			);
		});

		expect(container.querySelector("[data-topbar] [data-collaboration-trigger]")).toBeNull();

		const kanbanWorker = container.querySelector('[data-kanban-worker="agy:del-sim-12345678"]')!;
		expect(kanbanWorker.textContent).toContain("Antigravity");
		expect(kanbanWorker.textContent).toContain("Codex · gpt-5");
		expect(kanbanWorker.textContent).not.toContain("后台助手");
	});

	it("ResourcesPane hides raw actor IDs/jargon and lets users stop a running background worker", async () => {
		const stopCalls: Array<{ url: string; body: unknown }> = [];
		const m = <T extends number | string>(value: T | null, unit: string) => ({ value, unit,
			source: "probe", window: "instant", limit: null });
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/resources")) {
				return jsonRes({
					sampledAt: NOW,
					verdict: { level: "ok", label: "正常", culprit: null },
					blocks: {
						host: { hostname: "macbook", cpuCores: 8, cpuLoad1m: m(1.2, "load"), cpuPct: m(22, "%"),
							ramUsedGb: { ...m(8, "GB"), limit: 16 }, ramPct: m(50, "%"), diskUsedGb: m(100, "GB"),
								diskPct: m(40, "%"), diskDailyNetGrowthGb: m(0.5, "GB/day"), diskEstDaysRemaining: m(90,
									"days"), stateDbMb: m(12, "MB") },
						services: { totalRssMb: m(200, "MB"), totalCpuPct: m(5, "%"), totalPids: m(3, "pids"), items: [] },
						ci: { mainSha: m("abc1234", "sha"), mainCommitAgeMin: m(5, "min"), openWorktrees: m(2,
							"worktrees"), mergesPerHour: m(1, "merges/hr"), queueDepth: m(0, "items") },
						eventLoop: { gatewayP95Ms: m(4, "ms"), gatewayMaxMs: m(10, "ms"), gatewayStallCount: m(0,
							"stalls"), kernelP95Ms: m(3, "ms"), kernelMaxMs: m(8, "ms"), kernelStallCount: m(0, "stalls") },
						projects: {
							activeWorkers: m(1, "workers"),
							runningWorkers: m(1, "workers"),
							items: [{ id: "agy:del-sim-99887766", name: "agy:del-sim-99887766", kind: "worker",
								status: "running", runningDurationSec: m(95, "s"), tokensPerMin: m(300, "tok/min"),
									rssMb: m(180, "MB"), cpuPct: m(14, "%") }],
						},
					},
				});
			}
			if (url.includes("/stop") && init?.method === "POST") {
				stopCalls.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
				return jsonRes({ ok: true });
			}
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		act(() => root.render(<ResourcesPane fetchImpl={fetchImpl} />));
		await flush();

		const workerRow = container.querySelector('[data-resource-worker="agy:del-sim-99887766"]')!;
		expect(workerRow.textContent).toContain("Antigravity");
		expect(workerRow.textContent).toContain("运行中");
		expect(workerRow.textContent).not.toContain("agy:del-sim-99887766");
		expect(workerRow.textContent).not.toContain("running");

		await act(async () => {
			workerRow.querySelector<HTMLButtonElement>('[data-stop-worker="agy:del-sim-99887766"]')!.click();
		});
		await flush();
		expect(stopCalls).toHaveLength(1);
		expect(stopCalls[0]?.url).toContain("/api/agents/agy%3Adel-sim-99887766/stop");
		expect(workerRow.textContent).toContain("已停止");
	});

	it("SettingsPage explains '跟随默认' target, removes confusing jargon, and provides intuitive compression presets",
		async () => {
		const putPayloads: Record<string, unknown>[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/settings") && (!init?.method || init.method === "GET")) {
				return jsonRes({
					ok: true,
					models: ["gemini-4-neon", "claude-sonnet-4-5"],
					file: { rootModel: "gemini-4-neon" },
					settings: {
						"model.root": "",
						"model.project": "",
						worker: "",
						rootRuntime: "api",
						projectRuntime: "api",
						reasoningEffort: "medium",
						compactAtTokens: 300000,
					},
				});
			}
			if (url.endsWith("/api/settings") && init?.method === "PUT") {
				const parsed = JSON.parse(String(init.body)) as { settings: Record<string, unknown> };
				putPayloads.push(parsed.settings);
				return jsonRes({ ok: true, models: ["gemini-4-neon", "claude-sonnet-4-5"], file: {
					rootModel: "gemini-4-neon" }, settings: parsed.settings });
			}
			return jsonRes({ window: "24h", totalUsd: 0, updatedAt: NOW, pools: [], breakdown: [], destinations: [] });
		}) as unknown as typeof fetch;

		act(() => root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />));
		await flush();

		// Clear explanation of what 跟随默认 resolves to
		expect(container.querySelector('[data-default-model-hint="root"]')?.textContent).toContain("gemini-4-neon");
		expect(container.querySelector('[data-default-model-hint="project"]')).toBeNull();
		expect(container.querySelector('[data-default-model-hint="worker"]')?.textContent).toContain("gemini-4-neon");

		// Confusing terminology & retired model.project selector removed
		expect(container.querySelector('[data-setting-select="model.project"]')).toBeNull();
		expect(container.textContent).not.toContain("本机工具与节点能力");
		expect(container.textContent).toContain("本机编码 CLI");
		expect(container.textContent).toContain("后台任务工具");
		expect(container.textContent).toContain("后台与子任务模型");
		expect(container.textContent).not.toContain("单次子任务模型");

		const presets = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="上下文窗口上限"] [data-compact-preset]')];
		expect(presets.map(p => p.textContent)).toEqual(["100K", "200K", "300K · 推荐", "500K"]);
		expect(presets[2]?.getAttribute("aria-pressed")).toBe("true");
		const input = container.querySelector<HTMLInputElement>('[data-setting-input="compactAtTokens"]')!;
		for (const [index, tokens] of [100000, 200000, 300000, 500000].entries()) {
			act(() => presets[index]!.click());
			expect(input.value).toBe(String(tokens));
			expect(presets[index]!.getAttribute("aria-pressed")).toBe("true");
		}
		act(() => setInputValue(input, "234567"));
		expect(presets.every(p => p.getAttribute("aria-pressed") === "false")).toBe(true);
		expect(container.querySelector("[data-compact-hint]")?.textContent).toBe("达到上限前系统会自动压缩整理上下文。");

		act(() => container.querySelector<HTMLButtonElement>("[data-settings-save]")!.click());
		await flush();
		expect(putPayloads).toHaveLength(1);
		expect(putPayloads[0]).toEqual({ compactAtTokens: 234567 });
	});
});
