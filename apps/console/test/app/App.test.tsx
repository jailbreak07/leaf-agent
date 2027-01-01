// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, primeInitialAuthState } from "@/app/App.tsx";
import type { BootstrapResponse, WireActor, WireIssueDetail } from "@/core/protocol/types.ts";
import { publishActiveRuntimeConfig, resetActiveRuntimeCacheForTest } from "@/data/runtime-config.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";
import { makeOwnerRail, railItemFromIssue, seedOwnerRail } from "../helpers/owner-rail.ts";
import { flushLazy, setInputValue, setTextareaValue } from "../helpers/dom.ts";
import { makeBootstrap as makeBootstrapBase } from "../helpers/fixtures.ts";

function makeBootstrap(): BootstrapResponse {
	const now = Date.UTC(2026, 11, 6, 4, 0, 0);
	return makeBootstrapBase({
		epoch: "e-app",
		seq: 12,
		serverTime: now,
		actors: [
			{ id: "agent1", name: "调度主线", kind: "project", status: "running", updatedAt: now },
		],
		openIssues: [
			{
				id: "I101",
				title: "带交付物的控制台改版方案",
				state: "in_progress",
				priority: 1,
				assigneeId: "agent1",
				ownerSignal: "notify",
				updatedAt: now - 5_000,
				bodyPreview: "包含架构报告",
				hasArtifacts: true,
				artifactCount: 1,
				artifactTabs: [
					{ id: "tab-md", kind: "md", label: "report.md", path: "deliverables/I101/report.md" },
				],
				sources: [],
			},
			{
				id: "I102",
				title: "纯文本确认工单",
				state: "open",
				priority: 2,
				assigneeId: "user",
				updatedAt: now - 10_000,
				bodyPreview: "无附件",
				hasArtifacts: false,
				artifactCount: 0,
				sources: [],
			},
		],
	});
}

function makeIssueDetail(): WireIssueDetail {
	const base = makeBootstrap().openIssues[0]!;
	return {
		...base,
		body: "# 改版方案\n\n详情正文已就绪。\n\n![[deliverables/I101/report.md]]",
	};
}

describe("App full wiring smoke tests", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		window.history.replaceState(null, "", "/");
		Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
		if (typeof HTMLDialogElement !== "undefined") {
			HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
				this.setAttribute("open", "");
			});
			HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
				this.removeAttribute("open");
			});
		}

		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/api/issues/owner-rail")) {
				const boot = makeBootstrap();
				return new Response(
					JSON.stringify(makeOwnerRail({
						pending: boot.openIssues.map((i) => railItemFromIssue(i, { attentionKind: "needs_reply", openRequestCount: 1 })),
					})),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.includes("/api/issues/I101")) {
				return new Response(JSON.stringify(makeIssueDetail()), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (url.includes("/api/issues?state=handled")) {
				return new Response(JSON.stringify({ issues: [makeBootstrap().openIssues[0]], more: false }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (url.includes("/api/artifacts")) {
				return new Response(
					JSON.stringify({
						ok: true,
						items: [
							{
								id: "I101:/tmp/example-workspace/deliver/console-redesign.md",
								path: "/tmp/example-workspace/deliver/console-redesign.md",
								name: "console-redesign.md",
								label: "控制台改版方案",
								kind: "md",
								format: "md",
								issueId: "I101",
								issueTitle: "带交付物的控制台改版方案",
								issueStatus: "doing",
								projectId: null,
								updatedAt: Date.now() - 1000,
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.includes("/api/monitor/spend")) {
				return new Response(JSON.stringify({ window: "24h", totalUsd: 0, pools: [], destinations: [], breakdown: [] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response("# Report\n\nRendered artifact content.", {
				status: 200,
				headers: { "content-type": "text/plain" },
			});
		});

		coldCache.clear();
		syncStore.reset();
		const boot = makeBootstrap();
		syncStore.hydrate(boot);
		seedOwnerRail(syncStore, {
			pending: boot.openIssues.map((i) => railItemFromIssue(i, { attentionKind: "needs_reply", openRequestCount: 1 })),
		});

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

	it("primes local no-auth boot before React paints while protected boot stays fail-closed", () => {
		syncStore.reset();
		window.__LEAF_BOOT_AUTH__ = { mode: "local" };
		primeInitialAuthState();
		expect(syncStore.getAuthState()).toMatchObject({ authenticated: true, checked: true });

		syncStore.reset();
		syncStore.setAuthState({ authenticated: false, checked: false });
		window.__LEAF_BOOT_AUTH__ = { mode: "protected" };
		primeInitialAuthState();
		expect(syncStore.getAuthState()).toMatchObject({ authenticated: false, checked: false });
		delete window.__LEAF_BOOT_AUTH__;
	});

	it("renders LoginGate with real Leaf SVG logo, primary submit button, and error alert when checked and unauthenticated", async () => {
		syncStore.setAuthState({ checked: true, authenticated: false });

		act(() => {
			root.render(<App />);
		});

		const logo = container.querySelector<SVGSVGElement>('svg[data-leaf-mark="true"]');
		expect(logo).not.toBeNull();
		expect(logo?.querySelectorAll("path").length).toBeGreaterThanOrEqual(2);
		const input = container.querySelector<HTMLInputElement>('input[type="password"]');
		expect(input).not.toBeNull();
		const submitBtn = container.querySelector<HTMLButtonElement>('button[type="submit"]');
		expect(submitBtn).not.toBeNull();
		expect(submitBtn?.className).toContain("bg-sig");
		expect(container.textContent).toContain("输入访问口令以连接工作区");
		expect(container.querySelector("[data-topbar]")).toBeNull();
		expect(container.querySelector("[data-workbench-shell]")).toBeNull();
	});

	it("prompts once per changed build without disturbing an unsent draft", async () => {
		syncStore.setAuthState({ checked: true, authenticated: true });
		syncStore.setConnectionStatus("open");
		act(() => root.render(<App />));
		const composer = () => container.querySelector<HTMLTextAreaElement>("[data-chat-pane] textarea");
		await flushLazy(() => !!composer());
		const original = composer()!;
		act(() => setTextareaValue(original, "还没发出去的草稿"));
		const notice = () => container.querySelector("[data-build-update]");
		const reconnect = (build: string) => act(() => syncStore.hydrate({ ...makeBootstrap(), epoch: "e-next", build }));
		expect(notice()).toBeNull();
		reconnect("test");
		expect(notice()).toBeNull();
		reconnect("next");
		expect(notice()?.classList.contains("bg-well")).toBe(true);
		expect(notice()?.textContent).toContain("工作台已更新（未发草稿会自动保留）");
		const buttons = notice()!.querySelectorAll("button");
		expect(Array.from(buttons, button => button.textContent)).toEqual(["立即刷新", "稍后"]);
		act(() => buttons[1]!.click());
		reconnect("next");
		expect(notice()).toBeNull();
		reconnect("newer");
		expect(container.querySelectorAll("[data-build-update]")).toHaveLength(1);
		reconnect("test");
		expect(notice()).toBeNull();
		expect(composer()).toBe(original);
		expect(original.value).toBe("还没发出去的草稿");
		act(() => setTextareaValue(original, ""));
	});

	it("opens issue worker history before any reply and freezes completed durations across ticks", async () => {
		const now = Date.now(), minute = 60_000, issueId = makeIssueDetail().id;
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		const fallback = vi.mocked(fetch).getMockImplementation()!;
		vi.mocked(fetch).mockImplementation(async (input, init) => {
			const url = new URL(String(input), location.href);
			if (url.pathname !== "/api/agents") return fallback(input, init);
			if (url.searchParams.get("issueId") !== issueId || url.searchParams.get("kind") !== "worker") return Response.json({});
			const common = { kind: "worker", issueId: `I2,${issueId}`, status: "exited", updated_at: now - 2880 * minute };
			return Response.json(url.searchParams.has("cursor")
				? { agents: [{ ...common, id: "review", startedAt: now - 2883 * minute }] }
				: { agents: [{ ...common, id: "lead", started: now - 2884 * minute }], more: true, nextCursor: "2" });
		});
		const update = (id: string, status: WireActor["status"], extra: Partial<WireActor>) => {
			const seq = syncStore.appliedSeq + 1;
			const payload: WireActor = { id, name: id, kind: "worker", issueId, status, updatedAt: now, ...extra };
			act(() => syncStore.applyAction({ seq, op: "upsert", entityType: "actor", entityId: id, payload }));
		};
		update("lead", "idle", { issueId: "I2", updatedAt: now - 2880 * minute });
		update("other", "running", { issueId: issueId + "0" });
		syncStore.setAuthState({ checked: true, authenticated: true });
		act(() => root.render(<App />));
		await flushLazy(() => !!container.querySelector("[data-chat-pane]"));
		act(() => container.querySelector<HTMLButtonElement>(`[data-inbox-item="${issueId}"]`)!.click());
		const summary = () => container.querySelector<HTMLButtonElement>("[data-issue-workers-summary]");
		await flushLazy(() => summary()?.textContent === "已派过 2 个后台任务");
		expect(summary()?.textContent).toBe("已派过 2 个后台任务");
		expect(container.querySelector("[data-issue-detail-pane]")?.textContent).not.toContain("查 Context");
		update("writer", "running", { issueId: `I2, ${issueId}`, delegatedAt: now - 90 * minute, activeTurnStartedAt: now - 14 * minute });
		update("check", "waiting", { issueId: "I2", issueIds: ["I2", issueId], delegatedAt: now - minute });
		expect(summary()?.textContent).toBe("2 个后台任务运行中 · 已耗时 14 分钟（共派 4 个）");
		expect(container.querySelector("[data-collaboration-count]")?.textContent).toContain("14 分钟");
		act(() => summary()!.click());
		const runtime = (id: string) => container.querySelector(`[data-collaborator-row="${id}"] [data-collaborator-runtime]`)?.textContent;
		await flushLazy(() => !!runtime("review"));
		expect(container.querySelector("[data-collaboration-total]")?.textContent).toBe("本单共派发 4 个任务");
		expect(runtime("writer")).toBe("运行中 · 已耗时 14 分钟");
		expect(runtime("check")).toBe("待确认 · 已耗时 1 分钟");
		expect(runtime("review")).toBe("耗时 3 分钟");
		expect(runtime("lead")).toBe("耗时 4 分钟");
		expect(container.querySelector('[data-collaborator-row="review"] [data-collaborator-issue]')?.textContent).toBe(issueId);
		clock.mockReturnValue(now + 50 * minute);
		act(() => { document.dispatchEvent(new Event("visibilitychange")); });
		expect(runtime("writer")).toBe("运行中 · 已耗时 1 小时 4 分钟");
		expect(runtime("review")).toBe("耗时 3 分钟");
	});

	it("scopes issue counts and drawer to this issue, retaining live directory warnings", async () => {
		syncStore.setAuthState({ checked: true, authenticated: true });
		act(() => root.render(<App />));
		await flushLazy(() => !!container.querySelector("[data-chat-pane]"));
		expect(container.querySelector("[data-collaboration-count]")?.textContent).toContain("1 路并行中");
		act(() => container.querySelector<HTMLButtonElement>('[data-inbox-item="I101"]')!.click());
		await flushLazy(() => !!container.querySelector("[data-chat-dock-tabs]"));
		const trigger = container.querySelector<HTMLButtonElement>("[data-chat-dock-tabs] [data-collaboration-trigger]")!;
		expect(container.querySelector("[data-autopilot]")).toBeNull();
		expect(trigger.getAttribute("aria-label")).toBe("本单后台助手");
		expect(trigger.querySelector("[data-collaboration-count]")).toBeNull();
		act(() => trigger.click());
		await flushLazy(() => !!container.querySelector("[data-collaboration-drawer]"));
		const drawer = container.querySelector<HTMLElement>("[data-collaboration-drawer]")!;
		const rows = () => [...drawer.querySelectorAll<HTMLElement>("[data-collaborator-row]")].map(row => row.dataset.collaboratorRow);
		expect(drawer.querySelector('input[type="checkbox"]')).toBeNull();
		expect(drawer.getAttribute("aria-label")).toBe("本单后台进展");
		expect(rows()).toEqual([]);
		expect(container.querySelector("[data-issue-workers-summary]")).toBeNull();
		const update = (id: string, status: WireActor["status"]) => {
			const seq = syncStore.appliedSeq + 1;
			const payload: WireActor = { id, name: id, kind: "worker", issueId: "I101", workDir: "/demo", status, updatedAt: seq };
			act(() => syncStore.applyAction({ seq, op: "upsert", entityType: "actor", entityId: id, payload }));
		};
		for (const status of ["idle", "closed", "killed", "exited", "stopped"] as const) update(status, status);
		update("current", "running");
		expect(rows()).toEqual(["current", "stopped", "exited", "killed", "closed", "idle"]);
		expect(drawer.textContent).not.toContain("共享目录");
		expect(trigger.getAttribute("aria-label")).toContain("本单后台助手 · 1 路并行中");
		update("second", "running");
		expect(drawer.querySelector('[data-collaboration-basis-kind="shared-dir"]')).not.toBeNull();
		update("second", "closed");
		expect(drawer.querySelector('[data-collaboration-basis-kind="shared-dir"]')).toBeNull();
		expect(rows()).toEqual(["current", "second", "stopped", "exited", "killed", "closed", "idle"]);
		act(() => drawer.querySelector<HTMLButtonElement>('[aria-label="关闭后台助手"]')!.click());
		act(() => container.querySelector<HTMLButtonElement>("[data-stage-fullscreen-toggle]")!.click());
		expect(container.querySelector("[data-stage-controls] [data-collaboration-count]")?.textContent).toContain("1 路并行中");
		expect(container.querySelector("[data-autopilot]")).toBeNull();
		act(() => container.querySelector<HTMLButtonElement>("[data-inbox-main-chat]")!.click());
		await flushLazy(() => !!container.querySelector("[data-autopilot]"));
		expect(container.querySelector("[data-autopilot] [data-collaboration-count]")?.textContent).toContain("2 路并行中");
	});

	it("renders Option B WorkbenchShell + standalone Main Chat, activates an artifact tab & keeps wide rail on artifact issue click, and switches back to main chat", async () => {
		syncStore.setAuthState({ checked: true, authenticated: true });

		act(() => {
			root.render(<App />);
		});

		// v4 Option B: primary workbench owns brand & footer in InboxRail (no redundant TopBar)
		expect(container.querySelector("[data-topbar]")).toBeNull();
		const shell = container.querySelector<HTMLElement>("[data-workbench-shell]");
		expect(shell).not.toBeNull();
		expect(shell?.dataset.layout).toBe("three_pane");
		expect(shell?.dataset.railFolded).toBe("false");

		await flushLazy(() => container.querySelector("[data-chat-pane]") !== null);
		const chatPane = container.querySelector<HTMLElement>("[data-chat-pane]");
		expect(chatPane).not.toBeNull();
		expect(chatPane?.dataset.chatContext).toBe("main");

		expect(container.querySelector<HTMLButtonElement>('[data-inbox-item="I102"]')).not.toBeNull();
		expect(container.querySelector('[data-inbox-tab="pending"]')).not.toBeNull();

		const artifactIssueBtn = container.querySelector<HTMLButtonElement>('[data-inbox-item="I101"]');
		expect(artifactIssueBtn).not.toBeNull();

		act(() => {
			artifactIssueBtn!.click();
		});
		await flushLazy(() => container.querySelector("[data-issue-title]") !== null);

		// Peer tabs start on the issue until an explicit selection.
		expect(shell?.dataset.layout).toBe("workspace");
		expect(shell?.dataset.artifactsOpen).toBe("false");
		expect(container.querySelector("[data-issue-artifacts-summary]")).toBeNull();
		const openArtifactsBtn = container.querySelector<HTMLButtonElement>('[data-ref-embed-card="deliverables/I101/report.md"] [data-ref-action="open-pane"]');
		expect(openArtifactsBtn).not.toBeNull();
		act(() => container.querySelector<HTMLButtonElement>('[data-chat-tab="main"]')!.click());
		expect(container.querySelector('[data-chat-tab="main"]')?.getAttribute("aria-selected")).toBe("true");
		act(() => {
			openArtifactsBtn!.click();
		});
		await flushLazy(() => container.querySelector("[data-artifacts-pane]") !== null);

		expect(shell?.dataset.artifactsOpen).toBe("true");
		expect(shell?.dataset.railFolded).toBe("false");
		const inboxRail = container.querySelector<HTMLElement>("[data-inbox-rail]");
		expect(inboxRail?.dataset.inboxCollapsed).toBe("false");
		expect(container.querySelector("[data-artifacts-pane]")).not.toBeNull();
		expect(container.querySelectorAll('[data-workspace-header] [role="tablist"]')).toHaveLength(1);
		expect(container.querySelectorAll('[data-workspace-header] [role="tab"]')).toHaveLength(2);
		expect(container.querySelector("[data-artifacts-pane] > header")).toBeNull();
		expect(container.querySelector("[data-issue-title]")?.textContent).toContain("带交付物的控制台改版方案");
		const issueTab = container.querySelector('[data-chat-tab="issue"]');
		expect(issueTab?.textContent).toBe("本单对话");
		expect(issueTab?.getAttribute("aria-selected")).toBe("true");

		// Pinned 主对话 at top of InboxRail switches cleanly back to standalone Main Chat.
		const pinnedMainBtn = container.querySelector<HTMLButtonElement>("[data-inbox-main-chat]");
		expect(pinnedMainBtn).not.toBeNull();
		act(() => {
			pinnedMainBtn!.click();
		});
		expect(container.querySelector<HTMLElement>("[data-chat-pane]")?.dataset.chatContext).toBe("main");
		expect(shell?.dataset.layout).toBe("three_pane");
		expect(container.querySelector<HTMLElement>("[data-inbox-main-chat]")?.dataset.active).toBe("true");
	});

	it("removes quick setup from an open Ctrl+K palette when the runtime is managed", async () => {
		syncStore.setAuthState({ checked: true, authenticated: true });
		publishActiveRuntimeConfig({ managedRuntime: false, configured: true });
		try {
			act(() => root.render(<App />));
			act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true })); });
			await flushLazy(() => !!container.querySelector("[data-command-palette] input"));
			const input = container.querySelector<HTMLInputElement>("[data-command-palette] input")!;
			act(() => setInputValue(input, "快速配置"));
			const setup = () => container.querySelector('[data-command-item="route:setup"]');
			await flushLazy(() => !!setup());
			expect(setup()).not.toBeNull();
			act(() => publishActiveRuntimeConfig({ managedRuntime: true }));
			expect(setup()).toBeNull();
			expect(input.isConnected).toBe(true);
		} finally { resetActiveRuntimeCacheForTest(); }
	});

	it.each([1440, 390])("opens a palette deliverable in the issue at %ipx, with Alt+Enter reserved for the library", async width => {
		window.innerWidth = width;
		syncStore.setAuthState({ checked: true, authenticated: true });
		act(() => root.render(<App />));
		const open = async (altKey: boolean) => {
			act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true })); });
			await flushLazy(() => !!container.querySelector("[data-command-palette] input"));
			const input = container.querySelector<HTMLInputElement>("[data-command-palette] input")!;
			act(() => setInputValue(input, "console-redesign.md"));
			await flushLazy(() => !!container.querySelector('[data-command-item^="artifact:"]'));
			expect(container.querySelector("[data-command-preview]")?.textContent).toContain("I101");
			act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey, bubbles: true })); });
		};
		await open(false);
		await flushLazy(() => !!container.querySelector("[data-artifacts-pane]"));
		expect(window.location.pathname).toBe("/issue/I101");
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-artifacts-open")).toBe("true");
		expect(container.querySelector('[data-tab-id*="console-redesign.md"]')).not.toBeNull();
		expect(container.querySelector("[data-artifacts-library-page]")).toBeNull();
		await open(true);
		await flushLazy(() => !!container.querySelector("[data-artifacts-library-page]"));
		expect(window.location.pathname).toBe("/artifacts");
		expect(new URLSearchParams(window.location.search).get("path")).toMatch(/console-redesign\.md$/);
	});

	it.each([1440, 390])("jumps from palette to the chosen old reply at %ipx and preserves live history", async (width) => {
		window.innerWidth = width;
		syncStore.hydrate({ ...makeBootstrap(), recentMessages: [
			{ id: "inbox:4005", seq: 1000004005, threadId: "main", role: "assistant", text: "最新消息原文", createdAt: Date.now() },
		] });
		syncStore.setAuthState({ checked: true, authenticated: true });
		const fallback = vi.mocked(fetch).getMockImplementation()!, pages: string[] = [];
		const items = [4, 5].map(n => ({
			ref: `inbox:${n}`, seq: 1000000000 + n, kind: "report", from: "agent1", to: "user", at: n,
			text: "旧版交接纪要 " + "附件说明 ".repeat(70) + (n === 4 ? "以蓝本为准" : "以黄本为准"),
		}));
		vi.mocked(fetch).mockImplementation(async (input, init) => {
			const url = new URL(String(input), location.href), params = url.searchParams;
			if (url.pathname === "/api/search" && params.get("view") === "console") return Response.json({ hits: items.map(item => ({
				id: item.ref, feed_seq: item.seq, kind: "inbox", sender_id: item === items[0] ? "user" : "agent1", target_actor_id: item === items[0] ? "agent1" : "user", title: "旧版交接纪要", snippet: "附件说明",
			})) });
			if (url.pathname === "/api/feed" && params.get("scope") === "main") {
				pages.push(url.search);
				return Response.json({ feed: items.filter(m => params.has("before") ? m.seq < Number(params.get("before")) : m.seq > Number(params.get("after"))) });
			}
			return fallback(input, init);
		});
		act(() => root.render(<App />));
		for (const n of [5, 4]) {
			act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })); });
			await flushLazy(() => !!document.querySelector("[data-command-palette]"));
			act(() => setInputValue(document.querySelector<HTMLInputElement>("[data-command-palette] input")!, "旧版交接纪要"));
			const option = () => document.querySelector<HTMLElement>(`[data-command-item="inbox:inbox:${n}"]`);
			await flushLazy(() => !!option());
			expect(option()!.textContent).toContain(n === 4 ? "你 · " : "Leaf · ");
			act(() => option()!.click());
			const selected = () => container.querySelector('[data-quote-highlighted="true"]');
			await flushLazy(() => selected()?.getAttribute("data-message-id") === `inbox:${n}`);
			expect(selected()?.textContent).toContain(n === 4 ? "以蓝本为准" : "以黄本为准");
			expect(pages.at(-2)).toContain(`before=${1000000001 + n}`);
			expect(pages.at(-1)).toContain(`after=${1000000000 + n}`);
		}
		expect(pages).toHaveLength(4);
		expect(syncStore.getRecentMessages().map(m => m.id)).toEqual(["inbox:4005"]);
		act(() => Array.from(container.querySelectorAll("button")).find(el => el.textContent === "回到最新消息")!.click());
		expect(container.textContent).toContain("最新消息原文");
		expect(container.textContent).not.toContain("以蓝本为准");
	}, 20000);

	it("navigates to an issue from a board card and Ctrl+K, and loads artifacts and settings", async () => {
		syncStore.setAuthState({ checked: true, authenticated: true });

		act(() => {
			root.render(<App />);
		});

		const artifactsFooterBtn = container.querySelector<HTMLButtonElement>("[data-rail-artifacts]");
		expect(artifactsFooterBtn?.textContent?.trim()).toBe("交付物");

		act(() => {
			artifactsFooterBtn!.click();
		});
		await flushLazy(() => container.querySelector("[data-artifacts-library-page]") !== null);
		expect(window.location.pathname).toBe("/artifacts");
		expect(container.querySelector("[data-topbar]")).toBeNull();
		expect(container.querySelector("[data-inbox-rail]")).not.toBeNull();
		expect(container.querySelector("[data-artifacts-library-page]")).not.toBeNull();
		await flushLazy(() => container.querySelector('[data-artifact-library-item="/tmp/example-workspace/deliver/console-redesign.md"]') !== null);
		expect(container.querySelector('[data-artifact-library-item="/tmp/example-workspace/deliver/console-redesign.md"]')).not.toBeNull();

		await flushLazy(() => !!container.querySelector('[data-pane="chat"] textarea'));
		const dock = container.querySelector('[data-pane="chat"] textarea');
		expect(container.querySelectorAll("textarea")).toHaveLength(1);
		const boardBtn = container.querySelector<HTMLButtonElement>("[data-rail-kanban]");
		expect(boardBtn).not.toBeNull();
		act(() => {
			boardBtn!.click();
		});
		await flushLazy(() => container.querySelector("[data-kanban-board]") !== null);
		expect(window.location.pathname).toBe("/board");
		expect(container.querySelector('[data-pane="chat"] textarea')).toBe(dock);
		expect(container.querySelectorAll("textarea")).toHaveLength(1);
		expect(container.querySelector("[data-topbar]")).toBeNull();
		expect(container.querySelector<HTMLElement>("[data-workbench-shell]")?.dataset.railFolded).toBe("false");
		expect(container.querySelector("[data-board-page]")).not.toBeNull();

		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-card="I101"]')!.click());
		await flushLazy(() => !!container.querySelector('[data-issue-detail-pane="I101"]'));
		expect(window.location.pathname).toBe("/issue/I101");
		expect(container.querySelector("[data-board-page]")).toBeNull();

		act(() => container.querySelector<HTMLButtonElement>("[data-rail-kanban]")!.click());
		await flushLazy(() => !!container.querySelector("[data-kanban-board]"));
		act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true })));
		await flushLazy(() => !!document.querySelector("[data-command-palette] input"));
		act(() => setInputValue(document.querySelector<HTMLInputElement>("[data-command-palette] input")!, "I101"));
		const hit = () => document.querySelector<HTMLElement>('[data-command-item="issue:I101"]');
		await flushLazy(() => !!hit());
		act(() => hit()!.click());
		await flushLazy(() => !!container.querySelector('[data-issue-detail-pane="I101"]'));
		expect(window.location.pathname).toBe("/issue/I101");

		const railSettingsBtn = container.querySelector<HTMLButtonElement>("[data-rail-settings]");
		expect(railSettingsBtn).not.toBeNull();
		act(() => {
			railSettingsBtn!.click();
		});
		expect(document.body.querySelector("[data-settings-popover]")).toBeNull();
		await flushLazy(() => container.querySelector("[data-settings-page]") !== null);
		expect(window.location.pathname).toBe("/settings");
		expect(container.querySelector("[data-topbar]")).toBeNull();
		expect(container.querySelector("[data-settings-page]")).not.toBeNull();
		expect(container.querySelector("[data-open-resources]")).not.toBeNull();
		expect(container.querySelector("[data-settings-spend-section]")).not.toBeNull();

		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
		});
		await flushLazy(() => document.body.querySelector("[data-command-palette]") !== null);
		expect(document.body.querySelector("[data-command-palette]")).not.toBeNull();
	});
});
