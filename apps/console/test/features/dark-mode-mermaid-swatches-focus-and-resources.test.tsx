// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import type { BootstrapResponse, WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import { writeUi } from "@/core/state/ui-prefs.ts";
import { hasModalBlockingCmdK, hasOpenNativeDialog } from "@/core/state/utils.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { SyncStore, syncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ConversationsPage } from "@/features/conversations/ConversationsPage.tsx";
import { ResourcesPane } from "@/features/monitor/ResourcesPane.tsx";
import { CollaborationDrawer } from "@/ui/feedback/CollaborationDrawer.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConsoleCss, mediaStyleRules, mountStylesheet } from "../helpers/cssom.ts";
import { flushLazy, flushMicrotasks } from "../helpers/dom.ts";
import { jsonRes } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 22, 16, 0, 0);
const SKIN_THEME_CSS = loadConsoleCss("skin-theme.css");

function decodeSvgDataUrl(url: string): string {
	const prefix = "data:image/svg+xml;charset=utf-8,";
	expect(url.startsWith(prefix)).toBe(true);
	return decodeURIComponent(url.slice(prefix.length));
}

function setInputValue(input: HTMLInputElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
	setter?.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

function makeIssue(id: string, title: string, extra: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return {
		id,
		title,
		state: "in_progress",
		priority: 1,
		assigneeId: "agent1",
		updatedAt: NOW - 1_000,
		hasArtifacts: true,
		artifactCount: 1,
		sources: [],
		...extra,
	};
}

function makeBootstrap(actors: WireActor[], openIssues: WireIssueSummary[]): BootstrapResponse {
	return {
		epoch: "ep-i5186",
		minSeq: 1,
		seq: 60,
		serverTime: NOW,
		build: "test",
		onboardingDone: true,
		actors,
		openIssues,
		issueDeps: [],
		recentMessages: [],
		unreadRepliesCount: 0,
	};
}

const m = <T extends number | string>(value: T | null, unit: string, limit: number | null = null) => ({
	value,
	unit,
	source: "probe",
	window: "instant",
	limit,
	status: value === null ? "unavailable" : "ok",
});

function makeHealthyResourcesPayload() {
	return {
		sampledAt: NOW,
		ttlMs: 4000,
		cached: false,
		verdict: { level: "ok" as const, label: "正常" as const, culprit: null },
		blocks: {
			host: {
				hostname: "test-host-01",
				platform: "linux",
				arch: "x64",
				cpuCores: 8,
				cpuLoad1m: m(1.1, "load", 8),
				cpuPct: m(18.5, "%", 100),
				ramUsedGb: m(6, "GB", 16),
				ramPct: m(37.5, "%", 100),
				diskUsedGb: m(80, "GB", 200),
				diskPct: m(40, "%", 100),
				diskDailyNetGrowthGb: m(1.2, "GB/day"),
				diskEstDaysRemaining: m(90, "days"),
				stateDbMb: m(24, "MB"),
			},
			services: { available: true, totalRssMb: m(256, "MB", 16384), totalCpuPct: m(4.2, "%", 800), totalPids: m(3, "pids"), items: [] },
			ci: { mainSha: m("0eafd42", "sha"), mainCommitAgeMin: m(5, "min"), openWorktrees: m(1, "worktrees"), mergesPerHour: m(1, "merges/hr"), queueDepth: m(0, "items") },
			eventLoop: { gatewayP95Ms: m(4, "ms", 100), gatewayMaxMs: m(12, "ms", 500), gatewayStallCount: m(0, "stalls"), kernelP95Ms: m(2, "ms", 100), kernelMaxMs: m(8, "ms", 500), kernelStallCount: m(0, "stalls") },
			projects: { activeWorkers: m(0, "workers"), runningWorkers: m(0, "workers"), items: [] },
		},
	};
}

describe("Console dark-mode Mermaid/swatches, drawer focus & IME Esc & Cmd+K, focus restore, and /resources cold error", () => {
	let container: HTMLDivElement;
	let styleEl: HTMLStyleElement;
	let root: Root;

	beforeEach(() => {
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		delete document.documentElement.dataset.theme;
		delete document.documentElement.dataset.skin;
		Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
		Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
		styleEl = mountStylesheet(SKIN_THEME_CSS);
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		coldCache.clear();
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		styleEl.remove();
		delete document.documentElement.dataset.theme;
		delete document.documentElement.dataset.skin;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("1. MermaidDiagram uses dark skin tokens (never #FFFFFF) and redraws live when theme or skin changes", async () => {
		const md = "```mermaid\ngraph TD\n  A[深色节点] --> B[实时重绘]\n```";

		writeUi("theme", "dark");
		writeUi("skin", "estuary");
		document.documentElement.dataset.theme = "dark";
		document.documentElement.dataset.skin = "estuary";

		act(() => {
			root.render(<MarkdownView source={md} />);
		});
		await flushLazy(() => container.querySelector('img[alt="Mermaid 图表"]') !== null, 60);

		const getSvg = () => decodeSvgDataUrl(container.querySelector<HTMLImageElement>('img[alt="Mermaid 图表"]')!.src);
		const darkEstuarySvg = getSvg();
		expect(darkEstuarySvg).not.toMatch(/--bg:\s*#fff(?:fff)?\b/i);
		expect(darkEstuarySvg).toContain("--bg:#181A1A");
		expect(darkEstuarySvg).toContain("--surface:#1D1F1F");
		expect(darkEstuarySvg).toContain("--fg:#DBE1DF");
		expect(darkEstuarySvg).toContain("--accent:#80C6AF");

		// Live skin switch in dark mode -> Estuary -> Iris
		act(() => {
			document.documentElement.dataset.skin = "iris";
			writeUi("skin", "iris");
		});
		await flushLazy(() => getSvg().includes("--bg:#1B202A"), 60);
		const darkIrisSvg = getSvg();
		expect(darkIrisSvg).toContain("--bg:#1B202A");
		expect(darkIrisSvg).toContain("--surface:#202530");
		expect(darkIrisSvg).toContain("--fg:#DDE3F0");
		expect(darkIrisSvg).toContain("--accent:#9EB1EC");

		// Live theme switch -> dark -> light
		act(() => {
			document.documentElement.dataset.theme = "light";
			writeUi("theme", "light");
		});
		await flushLazy(() => getSvg().includes("--bg:#F5F6F9"), 60);
		const lightIrisSvg = getSvg();
		expect(lightIrisSvg).toContain("--bg:#F5F6F9");
		expect(lightIrisSvg).toContain("--fg:#30394C");

		// Standalone dark fallback when <html> lacks data-theme attribute (e.g. isolated MarkdownView mount)
		act(() => {
			delete document.documentElement.dataset.theme;
			writeUi("theme", "dark");
		});
		await flushLazy(() => getSvg().toLowerCase().includes("--bg:#18181b"), 60);
		expect(getSvg()).not.toMatch(/--bg:\s*#fff(?:fff)?\b/i);
	});

	it("2. skin-theme.css defines dark-mode preview tokens for all supported [data-skin-swatch] capsules (both explicit dark and prefers-color-scheme)", () => {
		const skins = ["estuary", "linen", "slate", "iris"] as const;
		const lightBgs = new Set(["#F2F5F3", "#F2EFE9", "#F3F4F6", "#EFF1F6"]);

		act(() => {
			root.render(
				<div>
					{skins.map((id) => (
						<span key={id} data-skin-swatch={id} />
					))}
				</div>,
			);
		});

		// Light mode baseline
		document.documentElement.dataset.theme = "light";
		for (const id of skins) {
			const swatch = container.querySelector<HTMLElement>(`[data-skin-swatch="${id}"]`)!;
			expect(lightBgs.has(getComputedStyle(swatch).getPropertyValue("--bg").trim()), `light ${id}`).toBe(true);
		}

		// Explicit dark mode (:root[data-theme="dark"] [data-skin-swatch="..."])
		document.documentElement.dataset.theme = "dark";
		const expectedDark: Record<(typeof skins)[number], { bg: string; sheet: string; accent: string; ink: string }> = {
			estuary: { bg: "#141717", sheet: "#1D1F1F", accent: "#80C6AF", ink: "#DBE1DF" },
			linen: { bg: "#151413", sheet: "#1C1B19", accent: "#85C8B1", ink: "#E6E2DA" },
			slate: { bg: "#131416", sheet: "#1A1B1E", accent: "#82C7B0", ink: "#E5E7EB" },
			iris: { bg: "#171A21", sheet: "#202530", accent: "#9EB1EC", ink: "#DDE3F0" },
		};
		for (const id of skins) {
			const swatch = container.querySelector<HTMLElement>(`[data-skin-swatch="${id}"]`)!;
			const cs = getComputedStyle(swatch);
			expect(cs.getPropertyValue("--bg").trim(), `dark ${id} --bg`).toBe(expectedDark[id].bg);
			expect(cs.getPropertyValue("--sheet").trim(), `dark ${id} --sheet`).toBe(expectedDark[id].sheet);
			expect(cs.getPropertyValue("--accent").trim(), `dark ${id} --accent`).toBe(expectedDark[id].accent);
			expect(cs.getPropertyValue("--ink").trim(), `dark ${id} --ink`).toBe(expectedDark[id].ink);
			expect(lightBgs.has(cs.getPropertyValue("--bg").trim())).toBe(false);
		}

		// System dark media query (:root:not([data-theme]) [data-skin-swatch="..."])
		const darkMediaRules = mediaStyleRules(styleEl, "prefers-color-scheme:dark");
		for (const id of skins) {
			const rule = darkMediaRules.find((candidate) => candidate.selectorText.includes(`:root:not([data-theme]) [data-skin-swatch="${id}"]`));
			expect(rule, `system-dark swatch rule for ${id}`).toBeDefined();
			expect(rule?.style.getPropertyValue("--bg").trim()).toBe(expectedDark[id].bg);
		}
	});

	it("3a & 3b. Side-by-side non-modal CollaborationDrawer preserves composer focus, and Esc ignores IME composition (isComposing, 229, Process)", () => {
		const onClose = vi.fn();
		const actors: WireActor[] = [{ id: "w-bg-1", name: "后台巡检助手", kind: "worker", status: "running", updatedAt: NOW }];

		const composer = document.createElement("textarea");
		container.appendChild(composer);
		composer.focus();
		expect(document.activeElement).toBe(composer);

		const drawerHost = document.createElement("div");
		container.appendChild(drawerHost);
		const drawerRoot = createRoot(drawerHost);
		try {
			// Desktop side-by-side drawer (modal={false}) must NOT steal focus from main composer
			act(() => {
				drawerRoot.render(<CollaborationDrawer open modal={false} actors={actors} onClose={onClose} />);
			});
			expect(document.activeElement).toBe(composer);

			// IME Esc variants must NOT close CollaborationDrawer
			act(() => {
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true }));
				const ime229 = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
				Object.defineProperty(ime229, "keyCode", { value: 229 });
				window.dispatchEvent(ime229);
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "Process", bubbles: true, cancelable: true }));
			});
			expect(onClose).not.toHaveBeenCalled();

			// Genuine non-IME Esc closes CollaborationDrawer
			act(() => {
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			});
			expect(onClose).toHaveBeenCalledTimes(1);

			// Modal CollaborationDrawer focuses close button on open, still ignores IME Esc, and restores focus on close
			onClose.mockClear();
			composer.focus();
			act(() => {
				drawerRoot.render(<CollaborationDrawer open modal actors={actors} onClose={onClose} />);
			});
			expect(drawerHost.querySelector("[data-collaboration-drawer]")?.contains(document.activeElement)).toBe(true);
			expect(hasOpenNativeDialog()).toBe(true);
			expect(hasModalBlockingCmdK(false)).toBe(false);

			act(() => {
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true }));
			});
			expect(onClose).not.toHaveBeenCalled();

			act(() => {
				drawerRoot.render(<CollaborationDrawer open={false} modal actors={actors} onClose={onClose} />);
			});
			expect(document.activeElement).toBe(composer);
		} finally {
			act(() => drawerRoot.unmount());
		}
	});

	it("Cmd/Ctrl+K toggles the palette over the collaboration drawer or narrow chat overlay", async () => {
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			if (url.includes("/api/issues/I5186")) {
				return jsonRes({
					...makeIssue("I5186", "抽屉与快捷键测试", { hasArtifacts: false, artifactCount: 0 }),
					body: "工单详情",
					comments: [],
				});
			}
			return jsonRes({ ok: true, agents: [], messages: [], issues: [], items: [], hasMore: false });
		});

		window.history.replaceState(null, "", "/issues/I5186");
		syncStore.reset();
		syncStore.hydrate(
			makeBootstrap(
				[
					{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW },
					{ id: "w-active-1", name: "后台修复助手", kind: "worker", status: "running", issueId: "I5186", updatedAt: NOW },
				],
				[makeIssue("I5186", "抽屉与快捷键测试", { hasArtifacts: false, artifactCount: 0 })],
			),
		);
		syncStore.setAuthState({ checked: true, authenticated: true });

		act(() => {
			root.render(<App />);
		});
		await flushLazy(() => container.querySelector("[data-collaboration-trigger]") !== null);

		// Open modal CollaborationDrawer on /issues/I5186 (selectedIssueId != null -> modal=true, aria-modal="true")
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-collaboration-trigger]")!.click();
		});
		await flushLazy(() => document.querySelector('[data-collaboration-drawer][aria-modal="true"]') !== null);

		// Press Cmd+K -> CommandPalette opens on top of modal CollaborationDrawer!
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }));
		});
		await flushLazy(() => document.querySelector("[data-command-palette]") !== null);
		expect(document.querySelector("[data-command-palette]")).not.toBeNull();

		// Press Esc on focused palette input -> closes CommandPalette first while keeping CollaborationDrawer open
		act(() => {
			(document.activeElement ?? window).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		await flushLazy(() => document.querySelector("[data-command-palette]") === null);
		expect(document.querySelector("[data-command-palette]")).toBeNull();
		expect(document.querySelector("[data-collaboration-drawer]")).not.toBeNull();

		// Press Esc again -> closes CollaborationDrawer
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		await flushLazy(() => document.querySelector("[data-collaboration-drawer]") === null);

		// Narrow viewport (768 <= 780 < DOCK_OVERLAY_MAX_WIDTH=796) with chat overlay open ([data-chat-overlay="true"][aria-modal="true"]) -> Ctrl+K still opens CommandPalette
		act(() => {
			Object.defineProperty(window, "innerWidth", { value: 780, configurable: true, writable: true });
			window.dispatchEvent(new Event("resize"));
		});
		await flushLazy(() => container.querySelector("[data-chat-overlay-toggle]") !== null);
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-chat-overlay-toggle]")!.click();
		});
		await flushLazy(() => container.querySelector('aside[data-pane="chat"][data-chat-overlay="true"][data-chat-overlay-open="true"]') !== null);
		expect(container.querySelector('aside[data-pane="chat"][data-chat-overlay="true"]')?.getAttribute("aria-modal")).toBe("true");

		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
		});
		await flushLazy(() => document.querySelector("[data-command-palette]") !== null);
		expect(document.querySelector("[data-command-palette]")).not.toBeNull();
	});

	it("restores preview focus from the workbench, conversations and board issue links", async () => {
		const mdPath = "deliverables/I5186/report.md";
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/api/issues/I5186") && !url.includes("/read")) {
				return jsonRes({
					...makeIssue("I5186", "焦点归还测试"),
					body: `请查阅交付物\n\n![[${mdPath}]]`,
					artifactTabs: [{ id: `deliverable:${mdPath}`, kind: "md", label: "report.md", path: mdPath, updatedAt: NOW - 2_000 }],
					comments: [],
				});
			}
			if (url.includes("/rounds")) {
				return jsonRes({
					agent: "del-sim-focus1",
					rounds: [
						{
							id: 1,
							at: NOW - 2_000,
							reply: {
								ref: "bm-focus-1",
								at: NOW - 1_000,
								from: "del-sim-focus1",
								text: `报告已生成\n\n![[${mdPath}]]`,
							},
						},
					],
				});
			}
			if (url.includes("/api/deliverables/") && url.endsWith("/meta")) {
				return jsonRes({ path: mdPath, currentVersion: 1, versions: [{ version: 1, mime: "text/markdown", byteSize: 32, createdAt: NOW - 2_000 }] });
			}
			if (url.includes("/api/deliverables/") && url.includes("/raw")) {
				return new Response("# 验收报告\n内容正常", { status: 200, headers: { "content-type": "text/markdown" } });
			}
			return jsonRes({ ok: true, agents: [], messages: [], issues: [], items: [], hasMore: false });
		});

		const hydrate = () => {
			syncStore.reset();
			syncStore.hydrate(
				makeBootstrap(
					[
						{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW },
						{ id: "del-sim-focus1", name: "焦点测试助手", kind: "worker", status: "exited", issueId: "I5186", updatedAt: NOW - 1_000 },
					],
					[
						makeIssue("I5186", "焦点归还测试", {
							artifactTabs: [{ id: `deliverable:${mdPath}`, kind: "md", label: "report.md", path: mdPath, updatedAt: NOW - 2_000 }],
						}),
					],
				),
			);
			syncStore.setAuthState({ checked: true, authenticated: true });
		};

		// 4a: WorkbenchShell (/issues/I5186) -> close deliverable pane via close button & Escape restores focus to trigger button
		window.history.replaceState(null, "", "/issues/I5186");
		hydrate();
		act(() => {
			root.render(<App />);
		});
		await flushLazy(() => container.querySelector(`[data-ref-embed-card="${mdPath}"] [data-ref-action="open-pane"]`) !== null);
		const issueOpenBtn = container.querySelector<HTMLButtonElement>(`[data-ref-embed-card="${mdPath}"] [data-ref-action="open-pane"]`)!;

		expect(container.querySelector('[data-workbench-shell][data-artifacts-open="false"]')).not.toBeNull();

		act(() => {
			issueOpenBtn.focus();
			issueOpenBtn.click();
		});
		await flushLazy(() => !!container.querySelector('[data-workspace-body]:not([hidden]) [data-artifacts-pane]'));
		act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
		await flushLazy(() => container.querySelector('[data-workbench-shell][data-artifacts-open="false"]') !== null);
		expect(document.activeElement).toBe(issueOpenBtn);
		expect(document.activeElement).not.toBe(document.body);

		// 4b: /conversations/del-sim-focus1 -> close [data-chat-artifacts-pane] via close button & Escape restores focus to trigger button
		act(() => root.unmount());
		root = createRoot(container);
		coldCache.clear();
		window.history.replaceState(null, "", "/conversations/del-sim-focus1");
		hydrate();
		act(() => {
			root.render(<App />);
		});
		await flushLazy(() => container.querySelector(`[data-ref-embed-card="${mdPath}"] [data-ref-action="open-pane"]`) !== null);
		const chatOpenBtn = container.querySelector<HTMLButtonElement>(`[data-ref-embed-card="${mdPath}"] [data-ref-action="open-pane"]`)!;
		act(() => {
			chatOpenBtn.focus();
			chatOpenBtn.click();
		});
		await flushLazy(() => container.querySelector("[data-chat-artifacts-pane] [data-artifacts-close]") !== null);
		const chatCloseBtn = container.querySelector<HTMLButtonElement>("[data-chat-artifacts-pane] [data-artifacts-close]")!;
		act(() => {
			chatCloseBtn.focus();
			chatCloseBtn.click();
		});
		await flushLazy(() => container.querySelector("[data-chat-artifacts-pane]") === null);
		expect(document.activeElement).toBe(chatOpenBtn);
		expect(document.activeElement).not.toBe(document.body);

		// Re-open in /conversations and close with Escape while focus is inside preview pane
		act(() => {
			chatOpenBtn.focus();
			chatOpenBtn.click();
		});
		await flushLazy(() => container.querySelector("[data-chat-artifacts-pane] [data-artifacts-close]") !== null);
		container.querySelector<HTMLButtonElement>("[data-chat-artifacts-pane] [data-artifacts-close]")!.focus();
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		await flushLazy(() => container.querySelector("[data-chat-artifacts-pane]") === null);
		expect(document.activeElement).toBe(chatOpenBtn);

		// 4c: /board issue link -> close deliverable preview restores focus to trigger in issue
		act(() => root.unmount());
		root = createRoot(container);
		coldCache.clear();
		window.history.replaceState(null, "", "/board");
		hydrate();
		act(() => {
			root.render(<App />);
		});
		await flushLazy(() => container.querySelector('[data-kanban-card="I5186"]') !== null);
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-kanban-card="I5186"]')!.click();
		});
		const boardLink = '[data-issue-detail-pane="I5186"] [data-ref-action="open-pane"]';
		await flushLazy(() => container.querySelector(boardLink) !== null);
		const boardOpenBtn = container.querySelector<HTMLButtonElement>(boardLink)!;
		act(() => {
			boardOpenBtn.focus();
			boardOpenBtn.click();
		});
		await flushLazy(() => !!container.querySelector("[data-workspace-body]:not([hidden]) [data-artifacts-pane]"));
		act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
		await flushLazy(() => container.querySelector("[data-artifacts-pane]") === null);
		expect(container.querySelector('[data-issue-detail-pane="I5186"]')).not.toBeNull();
		expect(document.activeElement).toBe(boardOpenBtn);
		expect(document.activeElement).not.toBe(document.body);
	});

	it("4d. /conversations inline rename confirm (Enter, including in-flight PATCH) and cancel (Escape) restore focus to rename trigger instead of document.body", async () => {
		let resolvePatch: (() => void) | null = null;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (init?.method === "PATCH") {
					await new Promise<void>((r) => {
						resolvePatch = r;
					});
					return jsonRes({ ok: true });
				}
				if (url.includes("/rounds")) return jsonRes({ rounds: [] });
				return jsonRes({ ok: true, agents: [] });
			}),
		);

		const actor: WireActor = {
			id: "del-sim-rename1",
			name: "del-sim-rename1",
			kind: "worker",
			status: "running",
			issueId: "I5186",
			updatedAt: NOW - 500,
			meta: { role: "初始会话名" },
		};
		const issue = makeIssue("I5186", "重命名焦点测试");
		const store = new SyncStore();
		store.hydrate(makeBootstrap([{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW }, actor], [issue]));
		window.localStorage.setItem("leaf.chat.treeOpen", "true");

		act(() => {
			root.render(
				<>
					<ConversationsPage
						actorId={actor.id}
						store={store}
						onSelectActor={() => {}}
						onOpenIssue={() => {}}
						renderConversation={(ctx) => (
							<BranchConversation actor={ctx.actor} issues={ctx.issues} onRenameActor={ctx.onRenameActor} store={store} liveLane={new LiveLaneStore()} />
						)}
					/>
					<ToastHost />
				</>,
			);
		});
		await flushLazy(() => container.querySelector(`[data-rename-actor="${actor.id}"]`) !== null && container.querySelector(`[data-branch-rename-trigger="${actor.id}"]`) !== null);

		// 1. BranchConversation header rename: Escape restores focus to [data-branch-rename-trigger]
		act(() => container.querySelector<HTMLButtonElement>(`[data-branch-rename-trigger="${actor.id}"]`)!.click());
		let headerInput = container.querySelector<HTMLInputElement>("[data-branch-rename-input]")!;
		expect(document.activeElement).toBe(headerInput);
		act(() => {
			headerInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		expect(document.activeElement).toBe(container.querySelector(`[data-branch-rename-trigger="${actor.id}"]`));
		expect(document.activeElement).not.toBe(document.body);

		// 2. BranchConversation header rename: Enter immediately restores focus to trigger even while PATCH is in flight (no disabled focus drop!)
		act(() => container.querySelector<HTMLButtonElement>(`[data-branch-rename-trigger="${actor.id}"]`)!.click());
		headerInput = container.querySelector<HTMLInputElement>("[data-branch-rename-input]")!;
		act(() => setInputValue(headerInput, "顶部重命名后"));
		act(() => {
			headerInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		});
		const headerTriggerWhileSaving = container.querySelector<HTMLButtonElement>(`[data-branch-rename-trigger="${actor.id}"]`)!;
		expect(headerTriggerWhileSaving.getAttribute("aria-disabled")).toBe("true");
		expect(headerTriggerWhileSaving.disabled).toBe(false);
		expect(document.activeElement).toBe(headerTriggerWhileSaving);
		await act(async () => {
			resolvePatch?.();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(document.activeElement).toBe(container.querySelector(`[data-branch-rename-trigger="${actor.id}"]`));

		// 3. ConversationsPage sidebar tree rename: Escape & Enter restore focus to [data-rename-actor]
		act(() => container.querySelector<HTMLButtonElement>(`[data-rename-actor="${actor.id}"]`)!.click());
		let treeInput = container.querySelector<HTMLInputElement>(`[data-actor-rename-input="${actor.id}"]`)!;
		expect(document.activeElement).toBe(treeInput);
		act(() => {
			treeInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		expect(document.activeElement).toBe(container.querySelector(`[data-rename-actor="${actor.id}"]`));
		expect(document.activeElement).not.toBe(document.body);

		act(() => container.querySelector<HTMLButtonElement>(`[data-rename-actor="${actor.id}"]`)!.click());
		treeInput = container.querySelector<HTMLInputElement>(`[data-actor-rename-input="${actor.id}"]`)!;
		act(() => setInputValue(treeInput, "侧栏重命名后"));
		act(() => {
			treeInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		});
		expect(document.activeElement).toBe(container.querySelector(`[data-rename-actor="${actor.id}"]`));
		expect(document.activeElement).not.toBe(document.body);
		await act(async () => {
			resolvePatch?.();
			await Promise.resolve();
			await Promise.resolve();
		});
	});

	it("5. ResourcesPane transitions out of 检测中 into data-resources-verdict='error' with 重试 CTA on cold-load failure, and recovers on retry", async () => {
		let attempt = 0;
		const fetchImpl = vi.fn(async () => {
			attempt += 1;
			if (attempt === 1) {
				return new Response(JSON.stringify({ error: "监控探针暂不可用 (503)" }), {
					status: 503,
					headers: { "content-type": "application/json" },
				});
			}
			return jsonRes(makeHealthyResourcesPayload());
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<ResourcesPane fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();

		const banner = container.querySelector<HTMLElement>("[data-resources-verdict]")!;
		expect(banner.dataset.resourcesVerdict).toBe("error");
		expect(banner.getAttribute("role")).toBe("alert");
		expect(banner.textContent).toContain("获取失败");
		expect(banner.textContent).toContain("监控探针暂不可用 (503)");
		expect(banner.textContent).not.toContain("检测中");
		expect(banner.textContent).not.toContain("正在读取本机与任务状态");
		expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);

		const retryBtn = banner.querySelector<HTMLButtonElement>("[data-resources-refresh]")!;
		expect(retryBtn.textContent).toContain("重试");

		// Click 重试 -> transitions cleanly to idle verdict when no background workers are active
		act(() => {
			retryBtn.click();
		});
		await flushMicrotasks();

		expect(banner.dataset.resourcesVerdict).toBe("idle");
		expect(banner.getAttribute("role")).toBeNull();
		expect(banner.textContent).toContain("空闲");
		expect(banner.querySelector("[data-resources-refresh]")?.textContent).toContain("刷新");
	});
});
