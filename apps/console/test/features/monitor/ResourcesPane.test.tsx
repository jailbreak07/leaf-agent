// @vitest-environment jsdom
import { formatAppLocation, HOME_LOCATION, originLabelFor, parseAppLocation } from "@/core/state/app-route.ts";
import { ResourcesPane } from "@/features/monitor/ResourcesPane.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes as makeJsonResponse } from "../../helpers/fixtures.ts";
import { flushMicrotasks } from "../../helpers/dom.ts";

const m = <T extends number | string>(
	value: T | null,
	unit: string,
	source = "probe",
	window = "instant",
	limit: number | null = null,
) => ({ value, unit, source, window, limit, status: value === null ? "unavailable" : "ok" });

function makeResourcesFixture(overrides?: {
	verdict?: { level: "ok" | "busy" | "lagging"; label: "正常" | "偏忙" | "卡顿"; culprit: string | null };
	nullUnknowns?: boolean;
}) {
	const nul = overrides?.nullUnknowns ?? false;
	return {
		sampledAt: 1_765_000_000_000,
		ttlMs: 4000,
		cached: false,
		verdict: overrides?.verdict ?? {
			level: "lagging" as const,
			label: "卡顿" as const,
			culprit: "内存紧张 (93.8%) · 主因 leaf-runner (120.5% CPU, 512 MB)",
		},
		blocks: {
			host: {
				hostname: "leaf-prod-01",
				platform: "linux",
				arch: "x64",
				cpuCores: 8,
				cpuLoad1m: m(nul ? null : 3.2, "load", "os.loadavg", "1m", 8),
				cpuPct: m(nul ? null : 64.5, "%", "/proc/stat", "delta", 100),
				ramUsedGb: m(nul ? null : 15, "GB", "/proc/meminfo", "instant", 16),
				ramPct: m(nul ? null : 93.8, "%", "/proc/meminfo", "instant", 100),
				diskUsedGb: m(nul ? null : 120, "GB", "fs.statfs", "instant", 200),
				diskPct: m(nul ? null : 60, "%", "fs.statfs", "instant", 100),
				diskDailyNetGrowthGb: m(nul ? null : 2.5, "GB/day", "statfs+ring", "30m"),
				diskEstDaysRemaining: m(nul ? null : 32, "days", "statfs+ring", "30m"),
				stateDbMb: m(nul ? null : 42.3, "MB", "fs.stat(state.db)", "instant"),
			},
			services: {
				available: !nul,
				totalRssMb: m(nul ? null : 640, "MB", "ps", "instant", 16384),
				totalCpuPct: m(nul ? null : 125.5, "%", "ps", "instant", 800),
				totalPids: m(nul ? null : 5, "pids", "ps", "instant"),
				items: [
					{ name: "leaf-kernel", rssMb: m(nul ? null : 64, "MB", "ps"), cpuPct: m(nul ? null : 2.1, "%", "ps"), pidCount: m(nul ? null : 1, "pids", "ps") },
					{ name: "leaf-gateway", rssMb: m(nul ? null : 64, "MB", "ps"), cpuPct: m(nul ? null : 2.9, "%", "ps"), pidCount: m(nul ? null : 1, "pids", "ps") },
					{ name: "leaf-runner", rssMb: m(nul ? null : 512, "MB", "ps"), cpuPct: m(nul ? null : 120.5, "%", "ps"), pidCount: m(nul ? null : 2, "pids", "ps") },
					{ name: "leaf-execd", rssMb: m(nul ? null : 0, "MB", "ps"), cpuPct: m(nul ? null : 0, "%", "ps"), pidCount: m(nul ? null : 0, "pids", "ps") },
					{ name: "agy", rssMb: m(nul ? null : 0, "MB", "ps"), cpuPct: m(nul ? null : 0, "%", "ps"), pidCount: m(nul ? null : 1, "pids", "ps") },
				],
			},
			ci: {
				mainSha: m(nul ? null : "48f037c", "sha", "git log main", "head"),
				mainCommitAgeMin: m(nul ? null : 14.5, "min", "git log main", "latest"),
				openWorktrees: m(nul ? null : 4, "worktrees", "git worktree list", "instant"),
				mergesPerHour: m(nul ? null : 3, "merges/hr", "git log --merges", "1h"),
				queueDepth: m(nul ? null : 7, "items", "sqlite:inbox", "instant"),
			},
			eventLoop: {
				gatewayP95Ms: m(nul ? null : 18.4, "ms", "gateway:monitorEventLoopDelay", "since-start", 100),
				gatewayMaxMs: m(nul ? null : 45.2, "ms", "gateway:monitorEventLoopDelay", "since-start", 500),
				gatewayStallCount: m(nul ? null : 0, "stalls", "gateway:monitorEventLoopDelay", "since-start"),
				kernelP95Ms: m(nul ? null : 9.1, "ms", "kernel:metrics.eventLoopDelay", "since-start", 100),
				kernelMaxMs: m(nul ? null : 22.0, "ms", "kernel:metrics.eventLoopDelay", "since-start", 500),
				kernelStallCount: m(nul ? null : 0, "stalls", "kernel:metrics.eventLoopDelay", "since-start"),
			},
			projects: {
				activeWorkers: m(2, "workers", "sqlite:actors", "instant"),
				runningWorkers: m(1, "workers", "sqlite:actors", "instant"),
				items: [
					{
						id: "w-alpha",
						name: "AlphaWorker",
						kind: "worker",
						projectId: "proj-1",
						status: "running",
						runningDurationSec: m(nul ? null : 120, "s", "sqlite:actors.updated_at", "current-state"),
						tokensPerMin: m(nul ? null : 420, "tok/min", "sqlite:messages_meta", "15m"),
						rssMb: m(nul ? null : 512, "MB", "ps:actor-match", "instant"),
						cpuPct: m(nul ? null : 120.5, "%", "ps:actor-match", "instant"),
					},
				],
			},
		},
	};
}

describe("ResourcesPane & /resources route", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		vi.restoreAllMocks();
	});

	it("renders user-friendly health overview and folds developer diagnostics behind 高级诊断, plus manual refresh", async () => {
		const back = vi.fn();
		let calls = 0;
		const fetchImpl = vi.fn(async () => {
			calls += 1;
			return makeJsonResponse(makeResourcesFixture());
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<ResourcesPane fetchImpl={fetchImpl} onBack={back} />);
		});
		await flushMicrotasks();

		expect(container.querySelector("h1")?.textContent).toBe("资源监控");
		container.querySelector<HTMLButtonElement>("header button")!.click();
		expect(back).toHaveBeenCalledOnce();
		const banner = container.querySelector<HTMLElement>("[data-resources-verdict]");
		expect(banner?.dataset.resourcesVerdict).toBe("lagging");
		expect(banner?.textContent).toContain("卡顿");
		expect(banner?.textContent).toContain("leaf-runner");

		// Default view shows clean host + running tasks overview without engineering jargon
		expect(container.querySelector('[data-resources-block="host"]')).not.toBeNull();
		expect(container.querySelector('[data-resources-block="projects"]')).not.toBeNull();
		expect(container.querySelector('[data-resources-block="services"]')).toBeNull();
		expect(container.querySelector('[data-resources-block="eventLoop"]')).toBeNull();
		expect(container.querySelector('[data-resources-block="ci"]')).toBeNull();
		expect(container.textContent).not.toContain("事件循环");
		expect(container.textContent).not.toContain("PIDs");
		expect(container.textContent).not.toContain("state.db");
		expect(container.textContent).not.toContain("Token/m");

		const hostText = container.querySelector('[data-resources-block="host"]')?.textContent ?? "";
		expect(hostText).toContain("leaf-prod-01");
		expect(hostText).toContain("15 GB");
		expect(hostText).toContain("16 GB");
		expect(hostText).toContain("32 天");

		const projText = container.querySelector('[data-resources-block="projects"]')?.textContent ?? "";
		expect(projText).toContain("AlphaWorker");
		expect(projText).toContain("运行中");
		expect(projText).not.toContain("running");
		expect(projText).toContain("2 分钟");
		expect(container.querySelector('[data-stop-worker="w-alpha"]')).not.toBeNull();

		// Expanding 高级诊断 reveals services, eventLoop, and ci diagnostic blocks
		const diagDetails = container.querySelector<HTMLDetailsElement>("[data-resources-diagnostics]")!;
		act(() => {
			diagDetails.open = true;
			diagDetails.dispatchEvent(new Event("toggle"));
		});
		for (const block of ["services", "ci", "eventLoop"]) {
			expect(container.querySelector(`[data-resources-block="${block}"]`)).not.toBeNull();
		}
		expect(container.querySelector('[data-resources-block="services"]')?.textContent).toContain("leaf-runner");
		expect(container.querySelector('[data-resources-block="services"]')?.textContent).toContain("512 MB");
		expect(container.querySelector('[data-resources-block="ci"]')?.textContent).toContain("48f037c");
		expect(container.querySelector('[data-resources-block="ci"]')?.textContent).toContain("42.3 MB");
		expect(container.querySelector('[data-resources-block="eventLoop"]')?.textContent).toContain("18.4 ms");
		expect(container.querySelector('[data-resources-block="eventLoop"]')?.textContent).toContain("9.1 ms");

		expect(calls).toBe(1);
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-resources-refresh]")?.click();
		});
		await flushMicrotasks();
		expect(calls).toBe(2);
	});

	it("renders explicit — (never fake 0) for every null metric and healthy verdict when ok", async () => {
		const fetchImpl = vi.fn(async () =>
			makeJsonResponse(
				makeResourcesFixture({
					verdict: { level: "ok", label: "正常", culprit: null },
					nullUnknowns: true,
				}),
			),
		) as unknown as typeof fetch;

		act(() => {
			root.render(<ResourcesPane fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();

		const banner = container.querySelector<HTMLElement>("[data-resources-verdict]");
		expect(banner?.dataset.resourcesVerdict).toBe("ok");
		expect(banner?.textContent).toContain("正常");
		expect(banner?.textContent).toContain("运行平稳");

		const hostText = container.querySelector('[data-resources-block="host"]')?.textContent ?? "";
		expect(hostText).toContain("—");
		expect(hostText).not.toContain("0 GB");
		expect(hostText).not.toContain("0 天");

		const workerRow = container.querySelector('[data-resource-worker="w-alpha"]')?.textContent ?? "";
		expect(workerRow).toContain("—");
		expect(workerRow).not.toContain("0 秒");

		// Expand diagnostics and verify null metrics stay — (never fake 0)
		const diagDetails = container.querySelector<HTMLDetailsElement>("[data-resources-diagnostics]")!;
		act(() => {
			diagDetails.open = true;
			diagDetails.dispatchEvent(new Event("toggle"));
		});
		const kernelRow = container.querySelector('[data-service-slice="leaf-kernel"]')?.textContent ?? "";
		expect(kernelRow).toContain("—");
		expect(kernelRow).not.toContain("0 MB");
		expect(kernelRow).not.toContain("0%");

		const elText = container.querySelector('[data-resources-block="eventLoop"]')?.textContent ?? "";
		expect(elText).toContain("—");
		expect(elText).toContain("max — · 卡顿 —");
		expect(elText).not.toMatch(/(?<!\d)0 ms/);
	});

	it("parses and formats the canonical /resources route cleanly", () => {
		expect(parseAppLocation("/resources")).toEqual({
			location: { ...HOME_LOCATION, tab: "resources" },
			canonical: null,
		});
		expect(formatAppLocation({ ...HOME_LOCATION, tab: "resources" })).toBe("/resources");
		expect(originLabelFor("/resources")).toBe("资源");
	});

	it("keeps vite/preview/storybook AI workers in 后台任务, hides stop on idle services, and blocks stale cached snapshot resurrection", async () => {
		const baseSampledAt = 1_765_000_000_000;
		const makeItem = (id: string, name: string, status: string, extra?: { kind?: string; port?: number; previewUrl?: string }) => ({
			id,
			name,
			kind: extra?.kind ?? "worker",
			projectId: "proj-1",
			status,
			...(extra?.port !== undefined ? { port: extra.port } : {}),
			...(extra?.previewUrl !== undefined ? { previewUrl: extra.previewUrl } : {}),
			runningDurationSec: m(45, "s"),
			tokensPerMin: m(120, "tok/min"),
			rssMb: m(96, "MB"),
			cpuPct: m(12, "%"),
		});
		const makeSnap = (opts: { sampledAt: number; cached: boolean; items: ReturnType<typeof makeItem>[] }) => {
			const base = makeResourcesFixture({ verdict: { level: "ok", label: "正常", culprit: null } });
			return {
				...base,
				sampledAt: opts.sampledAt,
				cached: opts.cached,
				blocks: {
					...base.blocks,
					projects: {
						activeWorkers: m(opts.items.length, "workers"),
						runningWorkers: m(opts.items.filter((i) => i.status === "running").length, "workers"),
						items: opts.items,
					},
				},
			};
		};

		let resourcesCall = 0;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/agents/w-vite-1/stop") && init?.method === "POST") {
				return makeJsonResponse({ ok: true, agent: "w-vite-1" });
			}
			resourcesCall += 1;
			if (resourcesCall === 1) {
				return makeJsonResponse(makeSnap({
					sampledAt: baseSampledAt,
					cached: false,
					items: [
						makeItem("w-vite-1", "修复 Vite 与 preview 构建", "running"),
						makeItem("w-storybook-idle", "storybook dev-server 历史巡检", "idle"),
					],
				}));
			}
			if (resourcesCall === 2) {
				// Simulate an unexpired cached snapshot returning pre-stop running status
				return makeJsonResponse(makeSnap({
					sampledAt: baseSampledAt,
					cached: true,
					items: [
						makeItem("w-vite-1", "修复 Vite 与 preview 构建", "running"),
						makeItem("w-storybook-idle", "storybook dev-server 历史巡检", "idle"),
					],
				}));
			}
			// Fresh post-stop snapshot with killed worker removed
			return makeJsonResponse(makeSnap({
				sampledAt: baseSampledAt + 500,
				cached: false,
				items: [
					makeItem("w-storybook-idle", "storybook dev-server 历史巡检", "idle"),
				],
			}));
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<ResourcesPane fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();

		// 1. Plain AI workers with vite/preview/storybook/dev-server names stay in 后台任务 and no ghost managedServices card renders
		const projectsCard = container.querySelector('[data-resources-block="projects"]')!;
		expect(container.querySelector('[data-resources-block="managedServices"]')).toBeNull();
		expect(projectsCard.querySelector("[data-resources-active-badge]")?.textContent).toBe("1 路运行中");
		expect(projectsCard.querySelector('[data-resource-worker="w-vite-1"]')).not.toBeNull();
		expect(projectsCard.querySelector('[data-stop-worker="w-vite-1"]')).not.toBeNull();
		expect(projectsCard.querySelector('[data-resource-worker="w-storybook-idle"]')).not.toBeNull();
		expect(projectsCard.querySelector('[data-stop-worker="w-storybook-idle"]')).toBeNull();

		// 2. Click Stop -> optimistic stopped state hides Stop button and drops active badge to 0
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-stop-worker="w-vite-1"]')?.click();
		});
		await flushMicrotasks();
		expect(projectsCard.querySelector("[data-resources-active-badge]")?.textContent).toBe("0 路运行中");
		expect(projectsCard.querySelector('[data-stop-worker="w-vite-1"]')).toBeNull();

		// 3. Immediate Refresh returning a cached pre-stop snapshot must NOT resurrect w-vite-1
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-resources-refresh]")?.click();
		});
		await flushMicrotasks();
		expect(projectsCard.querySelector("[data-resources-active-badge]")?.textContent).toBe("0 路运行中");
		expect(projectsCard.querySelector('[data-stop-worker="w-vite-1"]')).toBeNull();

		// 4. Subsequent fresh snapshot removes w-vite-1 cleanly
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-resources-refresh]")?.click();
		});
		await flushMicrotasks();
		expect(projectsCard.querySelector('[data-resource-worker="w-vite-1"]')).toBeNull();
		expect(projectsCard.querySelector("[data-resources-active-badge]")?.textContent).toBe("0 路运行中");
	});
});
