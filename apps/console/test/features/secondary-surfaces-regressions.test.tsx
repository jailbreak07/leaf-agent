// @vitest-environment jsdom
import { ColdCache, coldCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { CreateIssueDialog } from "@/features/monitor/CreateIssueDialog.tsx";
import { ResourcesPane } from "@/features/monitor/ResourcesPane.tsx";
import { CommandPalette } from "@/features/settings/CommandPalette.tsx";
import { NodePairingSection } from "@/features/settings/onboarding/NodePairingSection.tsx";
import { OnboardingModelPicker } from "@/features/settings/onboarding/OnboardingModelPicker.tsx";
import { ProviderKeysSection } from "@/features/settings/ProviderKeysSection.tsx";
import { QuickDispatchModal } from "@/features/settings/QuickDispatchModal.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { SpendQuotaView } from "@/features/settings/SpendQuotaView.tsx";
import { WorkspaceBudget } from "@/features/settings/WorkspaceBudget.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush, flushUntil, setInputValue, setTextareaValue } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue, makeStore } from "../helpers/fixtures.ts";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("Console secondary & right-pane surface regressions", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		sessionStorage.clear();
		coldCache.clear();
		window.history.replaceState({}, "", "/");
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		coldCache.clear();
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("applies dark-safe bg-sheet surfaces on ArtifactsPane and ArtifactViewer states", async () => {
		const fetchPending = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
		act(() => {
			root.render(
				<ArtifactsPane
					tabs={[{ id: "t1", kind: "md", label: "spec.md", path: "deliverables/I901/spec.md" }]}
					activeTabId="t1"
					cache={new ColdCache()}
					fetchImpl={fetchPending}
				/>,
			);
		});
		expect(container.querySelector("[data-artifacts-pane]")?.className).toContain("bg-sheet");
		expect(container.querySelector("[data-artifacts-body]")?.className).toContain("bg-sheet");
		expect(container.querySelector("[data-artifact-loading]")?.className).toContain("bg-sheet");

		const fetchNotFound = vi.fn(async () => new Response("", { status: 404 })) as unknown as typeof fetch;
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "t2", kind: "md", label: "missing.md", path: "deliverables/I901/missing.md" }}
					cache={new ColdCache()}
					fetchImpl={fetchNotFound}
				/>,
			);
		});
		await flushUntil(() => Boolean(container.querySelector("[data-artifact-not-found]")));
		expect(container.querySelector("[data-artifact-not-found]")?.className).toContain("bg-sheet");

		const fetchError = vi.fn(async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "t3", kind: "md", label: "err.md", path: "deliverables/I901/err.md" }}
					cache={new ColdCache()}
					fetchImpl={fetchError}
				/>,
			);
		});
		await flushUntil(() => Boolean(container.querySelector("[data-artifact-error]")));
		expect(container.querySelector("[data-artifact-error]")?.className).toContain("bg-sheet");
	});

	it("aborts in-flight HTML copy when switching away from a cached HTML tab or hiding ArtifactsPane", async () => {
		let resolveRaw!: (res: Response) => void;
		let rawSignal: AbortSignal | undefined;
		const writeText = vi.fn(async () => {});
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/page")) {
				return Promise.resolve(new Response("<html><body><h1>Doc</h1></body></html>", { headers: { "content-type": "text/html" } }));
			}
			rawSignal = init?.signal ?? undefined;
			return new Promise<Response>((resolve) => { resolveRaw = resolve; });
		}) as unknown as typeof fetch;

		const tabs = [
			{ id: "html-1", kind: "html" as const, label: "first.html", path: "deliverables/I901/first.html" },
			{ id: "html-2", kind: "html" as const, label: "second.html", path: "deliverables/I901/second.html" },
		];
		const cache = new ColdCache();
		const renderPane = (activeTabId: string, visible = true) => {
			act(() => {
				root.render(
					<>
						<ArtifactsPane tabs={tabs} activeTabId={activeTabId} visible={visible} cache={cache} fetchImpl={fetchImpl} />
						<ToastHost />
					</>,
				);
			});
		};

		renderPane("html-1", true);
		await flushUntil(() => Boolean(container.querySelector("[data-artifact-copy]")));

		act(() => { container.querySelector<HTMLButtonElement>("[data-artifact-copy]")!.click(); });
		await flushUntil(() => Boolean(rawSignal));
		expect(rawSignal?.aborted).toBe(false);

		// Switching to second tab keeps first HTML tab mounted in hidden container, but must abort its copy request
		renderPane("html-2", true);
		expect(rawSignal?.aborted).toBe(true);

		// Resolving the stale response must never touch the clipboard or emit a toast
		resolveRaw(new Response("<html><body><p>Stale body</p></body></html>", { headers: { "content-type": "text/html" } }));
		await flush(4);
		expect(writeText).not.toHaveBeenCalled();
		expect(document.body.textContent).not.toContain("已复制完整内容");
	});

	it("avoids premature empty-state flash during ArtifactsLibraryPage search debounce and guards IME Enter", async () => {
		vi.useFakeTimers();
		const cache = new ColdCache();
		const store = makeStore({ openIssues: [makeIssue({ id: "I901", title: "Alpha" }), makeIssue({ id: "I902", title: "Beta" })] });
		const page1 = [{ id: "I901:deliverables/I901/a.md", path: "deliverables/I901/a.md", name: "a.md", label: "Alpha Report", kind: "md", issueId: "I901", issueTitle: "Alpha", issueStatus: "doing", updatedAt: 100 }];
		const serverHit = [{ id: "I902:deliverables/I902/b.md", path: "deliverables/I902/b.md", name: "b.md", label: "Zebra Spec", kind: "md", issueId: "I902", issueTitle: "Beta", issueStatus: "doing", updatedAt: 200 }];

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = new URL(String(input), location.href);
			if (url.pathname === "/api/artifacts") {
				if (url.searchParams.get("q") === "Zebra") return jsonRes({ items: serverHit });
				return jsonRes({ items: page1 });
			}
			return new Response("# Content", { headers: { "content-type": "text/markdown" } });
		}) as unknown as typeof fetch;

		const onSelectPath = vi.fn();
		act(() => {
			root.render(
				<ArtifactsLibraryPage cache={cache} store={store} fetchImpl={fetchImpl} onSelectPath={onSelectPath} />,
			);
		});
		await act(async () => { await vi.advanceTimersByTimeAsync(10); });
		expect(container.querySelectorAll("[data-artifact-library-item]")).toHaveLength(1);

		const searchInput = container.querySelector<HTMLInputElement>("[data-artifacts-search]")!;
		// Type a query not on page 1 -> during 150ms debounce window, must NOT flash "当前筛选条件下无交付物"
		act(() => setInputValue(searchInput, "Zebra"));
		expect(container.textContent).not.toContain("当前筛选条件下无交付物");
		expect(container.querySelector("[data-artifacts-library-empty]")).toBeNull();

		// Advance past debounce -> server hit renders cleanly
		await act(async () => { await vi.advanceTimersByTimeAsync(160); });
		expect(container.querySelector('[data-artifact-library-item="deliverables/I902/b.md"]')).not.toBeNull();

		// Post-composition IME Enter must not select immediately
		onSelectPath.mockClear();
		act(() => {
			searchInput.dispatchEvent(new Event("compositionstart", { bubbles: true }));
			searchInput.dispatchEvent(new Event("compositionend", { bubbles: true }));
			searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		});
		expect(onSelectPath).not.toHaveBeenCalled();

		// After macrotask settles, normal Enter selects the single match
		await act(async () => { await vi.advanceTimersByTimeAsync(1); });
		act(() => {
			searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		});
		expect(onSelectPath).toHaveBeenCalledWith("deliverables/I902/b.md", "I902");
	});

	it("clears CommandPalette query on close without stale reopen flash, guards Chromium IME Enter, and preserves deliverable hits with ref_id", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: Date.now() }],
		}));
		store.upsertIssue(makeIssue({ id: "I910", title: "Archived milestone", state: "done" }));

		const searchQueries: string[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = new URL(String(input), location.href);
			if (url.pathname === "/api/search") {
				const q = url.searchParams.get("q") ?? "";
				searchQueries.push(q);
				return jsonRes({
					hits: [
						{
							kind: "deliverable",
							id: "deliv-910",
							ref_id: "I910",
							file_path: "deliverables/I910/release-notes.html",
							title: "Release Notes",
							snippet: "Final release notes",
							issue_title: "Archived milestone",
						},
					],
				});
			}
			return jsonRes({ items: [], issues: [] });
		}) as unknown as typeof fetch;

		const onNavigate = vi.fn();
		const onSelectIssue = vi.fn();
		let isOpen = true;
		const renderPalette = (open: boolean) => {
			isOpen = open;
			act(() => {
				root.render(
					<CommandPalette
						open={open}
						onClose={() => renderPalette(false)}
						onNavigate={onNavigate}
						onSelectIssue={onSelectIssue}
						store={store}
						fetchImpl={fetchImpl}
					/>,
				);
			});
		};

		renderPalette(true);
		const input = () => document.querySelector<HTMLInputElement>('input[role="combobox"]')!;

		// 1. Non-Enter key during composition must NOT clear composingRef, and Chromium post-microtask Enter must be ignored
		act(() => {
			setInputValue(input(), "记忆");
			input().dispatchEvent(new Event("compositionstart", { bubbles: true }));
			input().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
			input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		expect(onNavigate).not.toHaveBeenCalled();

		act(() => {
			input().dispatchEvent(new Event("compositionend", { bubbles: true }));
		});
		// Drain microtasks only (simulating Chromium queuing Enter after microtasks before setTimeout(0))
		await act(async () => { await Promise.resolve(); });
		act(() => {
			input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		expect(onNavigate).not.toHaveBeenCalled();

		// After macrotask clears justComposedRef, Enter executes route:settings and reads query ("记忆") -> #settings-sec-memory
		await act(async () => { await vi.advanceTimersByTimeAsync(1); });
		act(() => {
			input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		expect(onNavigate).toHaveBeenCalledWith("/settings#settings-sec-memory");
		expect(isOpen).toBe(false);

		// 2. Reopening uncontrolled palette starts clean with empty query (no stale search query)
		searchQueries.length = 0;
		renderPalette(true);
		expect(input().value).toBe("");
		await act(async () => { await vi.advanceTimersByTimeAsync(250); });
		expect(searchQueries).toEqual([]);

		// 3. Deliverable hit with ref_id must NOT be swallowed as an issue hit
		act(() => setInputValue(input(), "release-notes"));
		await act(async () => { await vi.advanceTimersByTimeAsync(220); });
		const artifactRow = document.querySelector<HTMLElement>('[data-command-item="artifact:deliverables/I910/release-notes.html"]');
		expect(artifactRow).not.toBeNull();
		expect(document.querySelector('[data-command-item="issue:I910"]')).toBeNull();
		onNavigate.mockClear();
		act(() => { artifactRow!.click(); });
		expect(onNavigate).toHaveBeenCalledWith("/artifacts?path=deliverables%2FI910%2Frelease-notes.html&issue=I910");
		expect(onSelectIssue).not.toHaveBeenCalled();
	});

	it("prevents post-compositionend IME Enter submission in CreateIssueDialog and QuickDispatchModal", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: Date.now() }],
			onboardingDone: true,
		}));
		const posts: string[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === "POST") posts.push(String(input));
			return jsonRes({ ok: true, id: "I920", seq: 1 });
		}) as unknown as typeof fetch;

		// 1. CreateIssueDialog title input IME Enter guard
		act(() => {
			root.render(<CreateIssueDialog open setOpen={() => {}} store={store} fetchImpl={fetchImpl} />);
		});
		const titleInput = document.querySelector<HTMLInputElement>("[data-create-issue-title]")!;
		act(() => {
			setInputValue(titleInput, "排查深色模式对比度");
			titleInput.dispatchEvent(new Event("compositionstart", { bubbles: true }));
			titleInput.dispatchEvent(new Event("compositionend", { bubbles: true }));
			titleInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		});
		await act(async () => { await Promise.resolve(); });
		expect(posts).toHaveLength(0);

		// 2. QuickDispatchModal textarea IME Enter guard
		act(() => {
			root.render(
				<QuickDispatchModal
					store={store}
					fetchImpl={fetchImpl}
					listenHostEvents={false}
					externalRequest={{ seq: 1, prefill: "检查构建日志" }}
				/>,
			);
		});
		const qdInput = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		act(() => {
			setTextareaValue(qdInput, "检查构建日志");
			qdInput.dispatchEvent(new Event("compositionstart", { bubbles: true }));
			qdInput.dispatchEvent(new Event("compositionend", { bubbles: true }));
			qdInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		});
		await act(async () => { await Promise.resolve(); });
		expect(posts).toHaveLength(0);
	});

	it("renders dark-safe option classes across Settings/Onboarding/NodePairing selects and guards SettingsPage IME Enter", async () => {
		const puts: string[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (init?.method === "PUT") puts.push(url);
			if (url.includes("/api/settings/provider-keys")) return jsonRes({ ok: true, providers: [] });
			if (url.includes("/api/settings")) {
				return jsonRes({
					ok: true,
					models: ["gpt-5", "claude-sonnet"],
					settings: { workspaceDir: "/work/demo", rootRuntime: "api", projectRuntime: "api" },
					credentials: [{ provider: "openai", configured: true, source: "provider-keys.json" }],
				});
			}
			return jsonRes({ ok: true, codingClis: [], items: [], pools: [], breakdown: [], destinations: [], window: "24h", totalUsd: 0 });
		}) as unknown as typeof fetch;

		act(() => {
			root.render(
				<div>
					<SettingsPage fetchImpl={fetchImpl} />
					<ProviderKeysSection cardCls="" fetchImpl={fetchImpl} defaultExpanded />
					<OnboardingModelPicker
						mode="cli"
						engineName="Codex"
						value=""
						onChange={() => {}}
						options={[{ id: "gpt-5", label: "GPT-5", source: "live" }]}
					/>
					<NodePairingSection
						bridge={{
							listPairedNodes: async () => ({ nodes: [], network: { bindHost: "0.0.0.0", port: 17820, lanIps: ["192.168.1.10", "10.0.0.2"] } }),
						} as never}
					/>
				</div>,
			);
		});
		await flushUntil(() => container.querySelectorAll("select option").length >= 8);

		const options = Array.from(container.querySelectorAll<HTMLOptionElement>("select option"));
		expect(options.length).toBeGreaterThanOrEqual(8);
		for (const opt of options) {
			expect(opt.className).toContain("bg-sheet");
			expect(opt.className).toContain("text-ink");
		}

		// SettingsPage workspaceDir input must not submit form on IME compositionend + Enter
		const wsInput = container.querySelector<HTMLInputElement>('[data-setting-input="workspaceDir"]')!;
		act(() => {
			setInputValue(wsInput, "/work/updated");
			wsInput.dispatchEvent(new Event("compositionstart", { bubbles: true }));
			wsInput.dispatchEvent(new Event("compositionend", { bubbles: true }));
			wsInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		});
		await flush(2);
		expect(puts).toHaveLength(0);
	});

	it("handles NaN/Infinity/zero metrics cleanly without rendering NaN and keeps narrow-screen overflow-safe classes in ResourcesPane, SpendQuotaView, and WorkspaceBudget", async () => {
		const m = (value: number | null, unit = "") => ({ value, unit, source: "test", window: "1m", limit: null as number | null });
		const fetchResources = vi.fn(async () =>
			jsonRes({
				sampledAt: Date.now(),
				verdict: { level: "ok", label: "正常", culprit: null },
				blocks: {
					host: {
						hostname: "very-long-workstation-hostname-for-narrow-viewport.local",
						cpuCores: Number.NaN,
						cpuLoad1m: m(Number.NaN),
						cpuPct: m(Number.POSITIVE_INFINITY, "%"),
						ramUsedGb: { ...m(Number.NaN, "GB"), limit: Number.NaN },
						ramPct: m(Number.NaN, "%"),
						diskUsedGb: m(0, "GB"),
						diskPct: m(0, "%"),
						diskDailyNetGrowthGb: m(Number.NaN, "GB"),
						diskEstDaysRemaining: m(Number.NaN),
						stateDbMb: m(Number.POSITIVE_INFINITY, "MB"),
					},
					services: { totalRssMb: m(Number.NaN, "MB"), totalCpuPct: m(Number.NaN, "%"), totalPids: m(0), items: [] },
					ci: { mainSha: m(null, "sha"), mainCommitAgeMin: m(Number.NaN, "m"), openWorktrees: m(0), mergesPerHour: m(0), queueDepth: m(Number.NaN) },
					eventLoop: { gatewayP95Ms: m(Number.NaN, "ms"), gatewayMaxMs: m(Number.NaN, "ms"), gatewayStallCount: m(Number.NaN), kernelP95Ms: m(0, "ms"), kernelMaxMs: m(0, "ms"), kernelStallCount: m(0) },
					projects: {
						activeWorkers: m(1),
						runningWorkers: m(1),
						items: [
							{
								id: "w-nan",
								name: "worker-metrics",
								status: "running",
								runningDurationSec: m(Number.NaN, "s"),
								tokensPerMin: m(Number.NaN),
								rssMb: m(Number.POSITIVE_INFINITY, "MB"),
								cpuPct: m(Number.NaN, "%"),
							},
						],
					},
				},
			}),
		) as unknown as typeof fetch;

		const fetchSpend = vi.fn(async () =>
			jsonRes({
				window: "24h",
				totalUsd: Number.NaN,
				cacheHitPct: Number.NaN,
				pools: [{ id: "p1", name: "Pool 1", used: Number.NaN, limit: 100, unit: "USD" }],
				breakdown: [{ id: "b1", label: "Main", amountUsd: Number.NaN, sharePct: Number.NaN, tokens: Number.NaN }],
				destinations: [{ id: "d1", name: "gpt-5", amountUsd: Number.NaN, sharePct: Number.NaN, runs: Number.NaN }],
				byModel: [{ id: "m1", name: "gpt-5", billedCostCents: Number.NaN, turnCount: 2, inputTokens: 100, outputTokens: 50, weightedCacheHitRate: Number.NaN }],
				budget: {
					daily: { spentCents: Number.NaN, inFlightCents: Number.NaN, limitCents: 1000, percent: Number.NaN, exceeded: false, warning: false },
					monthly: { spentCents: 0, inFlightCents: 0, limitCents: null, percent: null, exceeded: false, warning: false },
				},
			}),
		) as unknown as typeof fetch;

		act(() => {
			root.render(
				<div>
					<ResourcesPane fetchImpl={fetchResources} store={makeStore()} />
					<SpendQuotaView timeWindow="24h" cache={new ColdCache()} fetchImpl={fetchSpend} store={makeStore()} />
					<WorkspaceBudget
						budget={{
							daily: { spentCents: Number.NaN, inFlightCents: -50, limitCents: 500, percent: Number.NaN, exceeded: false, warning: false },
							monthly: { spentCents: 0, inFlightCents: 0, limitCents: null, percent: null, exceeded: false, warning: false },
						}}
						onSaved={() => {}}
					/>
				</div>,
			);
		});
		await flushUntil(() => Boolean(container.querySelector('[data-resources-block="host"]')) && Boolean(container.querySelector("[data-spend-quota-view]")));

		expect(container.textContent).not.toContain("NaN");
		expect(container.textContent).not.toContain("Infinity");

		// Narrow-screen overflow-safe classes
		expect(container.querySelector("[data-resource-worker-actions]")?.className).toContain("min-w-0");
		expect(container.querySelector('[role="group"][aria-label="时间范围"]')?.className).toContain("flex-wrap");
		expect(container.querySelector("[data-budget-periods] label")?.className).toContain("flex-wrap");
	});
});
