// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { injectArtifactHostRuntime } from "@/core/security/artifact-host-inject.ts";
import { createFrameEntry, verifyFrameMessage } from "@/core/security/frame-bridge.ts";
import { handleCmdKKeyDown, listenWindow } from "@/core/state/utils.ts";
import { CommandPalette } from "@/features/settings/CommandPalette.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { FrameHost } from "@/ui/frame/FrameHost.tsx";
import { viewMemory } from "@/ui/view-memory.ts";
import { makeIssue, makeStore } from "../helpers/fixtures.ts";
import { makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";
import type { WireActor } from "@/core/protocol/types.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";

describe("Rail shortcuts and CommandPalette pointer handling", () => {
	let host: HTMLDivElement, root: Root;

	function setInputValue(input: HTMLInputElement, value: string): void {
		const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
		setter?.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	}

	function fireKey(target: EventTarget, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
		const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
		act(() => { target.dispatchEvent(ev); });
		return ev;
	}

	describe("Collapsed rail, CommandPalette stationary mouse, and HTML iframe Cmd+K", () => {
		beforeEach(() => {
			vi.stubGlobal("fetch", undefined);
			localStorage.clear();
			viewMemory.inboxTab = "pending";
			host = document.body.appendChild(document.createElement("div"));
			root = createRoot(host);
		});

		afterEach(() => {
			const w = window as unknown as Record<string, unknown>;
			delete w.__leafArtifactBridge;
			delete w.leafBridge;
			for (const attr of ["data-leaf-embedded", "data-theme", "data-skin", "style"]) {
				document.documentElement.removeAttribute(attr);
			}
			act(() => root.unmount());
			host.remove();
			vi.unstubAllGlobals();
			vi.restoreAllMocks();
		});

		it("opens CommandPalette with Ctrl+K from the collapsed rail and navigates to settings", () => {
			const store = makeStore({ openIssues: [makeIssue({ id: "I3501", title: "测试工单" })] });
			seedOwnerRail(store, { pending: [makeOwnerRailItem({ id: "I3501", title: "测试工单" })], recent: [] });

			function Harness() {
				const [activeNav, setActiveNav] = useState<"overview" | "settings">("overview");
				const [selectedIssueId, setSelectedIssueId] = useState<string | null>("I3501");
				const [paletteOpen, setPaletteOpen] = useState(false);
				useEffect(() => listenWindow("keydown", (e) => { handleCmdKKeyDown(e, paletteOpen,
					() => setPaletteOpen((v) => !v)); }), [paletteOpen]);
				return (
					<div>
						<InboxRail
							collapsed
							activeNav={activeNav}
							selectedIssueId={selectedIssueId}
							onSelectIssue={(id) => { setActiveNav("overview"); setSelectedIssueId(id); }}
							onOpenSettings={() => { setActiveNav("settings"); setSelectedIssueId(null); }}
							onOpenSearch={() => setPaletteOpen(true)}
							store={store}
						/>
						<CommandPalette
							open={paletteOpen}
							onClose={() => setPaletteOpen(false)}
							onNavigate={(path) => {
								if (path === "/settings") { setActiveNav("settings"); setSelectedIssueId(null); }
							}}
							store={store}
						/>
					</div>
				);
			}

			act(() => root.render(<Harness />));

			const main = host.querySelector<HTMLButtonElement>("[data-inbox-main-chat]")!;
			act(() => main.focus());
			expect(host.querySelector("[data-rail-search]")).toBeNull();
			expect(document.body.querySelector('dialog[data-dialog-kind="command-palette"][open]')).toBeNull();
			fireKey(main, "k", { ctrlKey: true });
			expect(document.body.querySelector('dialog[data-dialog-kind="command-palette"][open]')).not.toBeNull();

			// Type "设置" and press Enter to navigate to /settings
			const input = document.body.querySelector<HTMLInputElement>(
				'dialog[data-dialog-kind="command-palette"][open] input[role="combobox"]')!;
			act(() => setInputValue(input, "设置"));
			fireKey(input, "Enter");

			expect(document.body.querySelector('dialog[data-dialog-kind="command-palette"][open]')).toBeNull();
			expect(host.querySelector('[data-rail-settings][aria-current="page"]')).not.toBeNull();
		});

		it(
			"2) prevents stationary mouse hover from hijacking keyboard ArrowDown selection in " +
				"CommandPalette and allows real mouse movement",
			() => {
			const store = makeStore();
			const onNavigate = vi.fn();
			const onClose = vi.fn();

			act(() => root.render(<CommandPalette open onClose={onClose} onNavigate={onNavigate} store={store} />));

			const input = document.body.querySelector<HTMLInputElement>('[data-command-palette] input[role="combobox"]')!;
			const chatRow = () => document.body.querySelector<HTMLElement>('[data-command-item="route:chat"]')!;
			const boardRow = () => document.body.querySelector<HTMLElement>('[data-command-item="route:board"]')!;
			const settingsRow = () => document.body.querySelector<HTMLElement>('[data-command-item="route:settings"]')!;

			// Hover mouse onto 2nd row ("主对话") at (541, 361) and leave it stationary
			act(() => {
				chatRow().dispatchEvent(new MouseEvent("mouseover", { bubbles: true, clientX: 541, clientY: 361 }));
				chatRow().dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, clientX: 541, clientY: 361 }));
				chatRow().dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 541, clientY: 361 }));
			});
			expect(chatRow().getAttribute("aria-selected")).toBe("true");

			// added the conversations route between chat and board.
			fireKey(input, "ArrowDown");
			expect(document.body.querySelector('[data-command-item="route:conversations"]')?.getAttribute(
				"aria-selected")).toBe("true");
			for (let i = 0; i < 4; i++) fireKey(input, "ArrowDown");
			expect(settingsRow().getAttribute("aria-selected")).toBe("true");

			// Simulate list scroll bringing "看板" under the stationary mouse at (541, 361)
			act(() => {
				boardRow().dispatchEvent(new MouseEvent("mouseover", { bubbles: true, clientX: 541, clientY: 361 }));
				boardRow().dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, clientX: 541, clientY: 361 }));
				boardRow().dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 541, clientY: 361 }));
			});

			// Stationary mouse must NOT hijack selection from "设置" to "看板"
			expect(settingsRow().getAttribute("aria-selected")).toBe("true");
			expect(boardRow().getAttribute("aria-selected")).toBe("false");

			// Pressing Enter must open /settings, not /board
			fireKey(input, "Enter");
			expect(onNavigate).toHaveBeenCalledExactlyOnceWith("/settings");

			// Re-test: real pointer movement after keyboard navigation DOES highlight hovered row
			onNavigate.mockClear();
			act(() => root.render(<CommandPalette open={false} onClose={onClose} onNavigate={onNavigate} store={store} />));
			act(() => root.render(<CommandPalette open onClose={onClose} onNavigate={onNavigate} store={store} />));
			const input2 = document.body.querySelector<HTMLInputElement>('[data-command-palette] input[role="combobox"]')!;
			fireKey(input2, "ArrowDown");
			expect(chatRow().getAttribute("aria-selected")).toBe("true");
			for (let i = 0; i < 4; i++) fireKey(input2, "ArrowDown");
			const artifactsRow = () => document.body.querySelector<HTMLElement>('[data-command-item="route:artifacts"]')!;
			expect(artifactsRow().getAttribute("aria-selected")).toBe("true");
			// First synthetic mousemove with no prior pointer pos must not hijack
			act(() => {
				boardRow().dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 541, clientY: 361 }));
			});
			expect(artifactsRow().getAttribute("aria-selected")).toBe("true");
			// Genuine mouse move (changed coordinates) takes over selection
			act(() => {
				boardRow().dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 548, clientY: 365 }));
			});
			expect(boardRow().getAttribute("aria-selected")).toBe("true");
		});

		it(
			"3) forwards Cmd/Ctrl+K from focused sandboxed HTML iframe through BRIDGE_RUNTIME, " +
				"frame-bridge, and FrameHost to open CommandPalette",
			() => {
			// 3a. Execute real injected BRIDGE_RUNTIME
			const injected = injectArtifactHostRuntime(
				"<!doctype html><html><body><p>HTML 交付物正文</p><input id=\"inner-inp\" /></body></html>", {
				baseHref: "http://localhost/api/deliverables/demo.html/1/page",
			})!;
			const bridgeCode = new DOMParser().parseFromString(injected, "text/html").querySelector(
				"script[data-leaf-artifact-bridge]")?.textContent ?? "";
			const posted: Array<Record<string, unknown>> = [];
			vi.spyOn(window.parent, "postMessage").mockImplementation((msg: unknown) => { posted.push(
				msg as Record<string, unknown>); });

			new Function(bridgeCode)();

			// Before challenge handshake (standalone tab), Ctrl+K must not be intercepted
			const preEv = fireKey(document, "k", { ctrlKey: true });
			expect(preEv.defaultPrevented).toBe(false);
			expect(posted.some((m) => m.leaf === "commandPalette")).toBe(false);

			// After challenge handshake, Ctrl+K and Cmd+K call preventDefault and post commandPalette
			window.dispatchEvent(new MessageEvent("message", {
				source: window.parent,
				data: { leaf: "challenge", key: "k-cmdk", cap: "c-cmdk" },
			}));
			posted.length = 0;

			const ctrlEv = fireKey(document.body, "k", { ctrlKey: true });
			expect(ctrlEv.defaultPrevented).toBe(true);
			expect(posted).toContainEqual(expect.objectContaining({ leaf: "commandPalette", key: "k-cmdk", cap: "c-cmdk" }));
			expect(posted[0]).not.toHaveProperty("piplus");

			posted.length = 0;
			const metaEv = fireKey(document.body, "K", { metaKey: true });
			expect(metaEv.defaultPrevented).toBe(true);
			expect(posted).toContainEqual(expect.objectContaining({ leaf: "commandPalette", key: "k-cmdk", cap: "c-cmdk" }));

			// Repeat keydown prevents browser omnibox hijack without posting duplicate messages
			posted.length = 0;
			const repEv = fireKey(document.body, "k", { ctrlKey: true, repeat: true });
			expect(repEv.defaultPrevented).toBe(true);
			expect(posted).toHaveLength(0);

			// Shift/Alt variants or composing are ignored
			posted.length = 0;
			expect(fireKey(document.body, "k", { ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);
			expect(fireKey(document.body, "k", { ctrlKey: true, altKey: true }).defaultPrevented).toBe(false);
			expect(fireKey(document.body, "k", { ctrlKey: true, isComposing: true }).defaultPrevented).toBe(false);
			expect(posted).toHaveLength(0);

			// 3b. frame-bridge verifies commandPalette with strict key/cap validation
			const fakeWin = { postMessage: vi.fn() };
			const entry = createFrameEntry({ id: "f-cmdk", contentWindow: fakeWin, cap: "c-cmdk" });
			expect(verifyFrameMessage(entry, fakeWin, { leaf: "commandPalette", key: entry.expectedKey,
				cap: "c-cmdk" }, "null")).toEqual({ ok: true, action: { kind: "commandPalette" } });
			expect(verifyFrameMessage(entry, fakeWin, { leaf: "commandPalette", key: "bad-key", cap: "c-cmdk" },
				"null")).toEqual({ ok: false, reason: "key_mismatch" });

			// 3c. Integration: FrameHost + CommandPalette (fail-closed when unfocused, opens when focused)
			const store = makeStore();
			function FrameHarness() {
				const [paletteOpen, setPaletteOpen] = useState(false);
				useEffect(() => listenWindow("keydown", (e) => { handleCmdKKeyDown(e, paletteOpen,
					() => setPaletteOpen((v) => !v)); }), [paletteOpen]);
				return (
					<div>
						<FrameHost title="Demo HTML" srcDoc={injected} capability="c-cmdk" fillHeight />
						<CommandPalette
							open={paletteOpen}
							onClose={() => setPaletteOpen(false)}
							store={store}
						/>
					</div>
				);
			}
			act(() => root.render(<FrameHarness />));
			const iframe = host.querySelector<HTMLIFrameElement>("iframe")!;
			const challenges: Array<{ key?: string; cap?: string }> = [];
			const mockContentWin = {
				postMessage: vi.fn((msg: unknown) => {
					if ((msg as { leaf?: string })?.leaf === "challenge") challenges.push(msg as { key?: string; cap?: string });
				}),
			};
			Object.defineProperty(iframe, "contentWindow", { value: mockContentWin, configurable: true });
			act(() => { iframe.dispatchEvent(new Event("load")); });
			const challenge = challenges[0]!;
			expect(challenge.key).toBeTruthy();

			// Unfocused iframe posting commandPalette MUST be ignored (fail-closed)
			expect(document.body.querySelector('dialog[data-dialog-kind="command-palette"][open]')).toBeNull();
			act(() => {
				window.dispatchEvent(new MessageEvent("message", {
					source: mockContentWin as unknown as MessageEventSource,
					origin: "null",
					data: { leaf: "commandPalette", key: challenge.key, cap: challenge.cap ?? "" },
				}));
			});
			expect(document.body.querySelector('dialog[data-dialog-kind="command-palette"][open]')).toBeNull();

			// Focused iframe posting commandPalette opens CommandPalette
			Object.defineProperty(document, "activeElement", { value: iframe, configurable: true });
			act(() => {
				window.dispatchEvent(new MessageEvent("message", {
					source: mockContentWin as unknown as MessageEventSource,
					origin: "null",
					data: { leaf: "commandPalette", key: challenge.key, cap: challenge.cap ?? "" },
				}));
			});
			expect(document.body.querySelector('dialog[data-dialog-kind="command-palette"][open]')).not.toBeNull();
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

describe("Global search worker enrichment and keyboard navigation", () => {
	const NOW = 1_770_000_000_000;

	function setInputValue(input: HTMLInputElement, value: string) {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	}

	async function flushUntil(pred: () => boolean, timeoutMs = 2000) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (pred()) return;
			await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
		}
	}

	describe("Cmd+K global search 4 UX regressions", () => {
		let container: HTMLDivElement;
		let root: ReturnType<typeof createRoot>;

		beforeEach(() => {
			coldCache.clear();
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			vi.restoreAllMocks();
			vi.useRealTimers();
		});

		it("1) filters anonymous ended workers and enriches contextual workers instead of duplicate 协作成员 rows", async () => {
			vi.useFakeTimers();
			vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ hits: [], items: [], issues: [] }));
			const actors: WireActor[] = [
				{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW },
				{ id: "del-sim-11111111", name: "del-sim-11111111", kind: "worker", status: "exited", updatedAt: NOW - 5000 },
				{ id: "del-sim-22222222", name: "del-sim-22222222", kind: "worker", status: "closed",
					model: "delegate:agy", updatedAt: NOW - 4000 },
				{ id: "del-sim-33333333", name: "del-sim-33333333", kind: "worker", status: "exited",
					issueId: "I5101", model: "delegate:agy", updatedAt: NOW - 3000 },
				{ id: "del-model-44444444", name: "del-model-44444444", kind: "worker", status: "running",
					issueId: "I5074", model: "delegate:codex", updatedAt: NOW - 1000 },
			];
			const store = makeStore({
				actors,
				openIssues: [
					makeIssue({ id: "I5074", title: "全局搜索体验优化", state: "doing" }),
					makeIssue({ id: "I5101", title: "主聊历史消息修复", state: "doing" }),
				],
			});

			await act(async () => root.render(<CommandPalette open store={store} onClose={() => {}} />));
			const input = container.querySelector<HTMLInputElement>("input[role=combobox]")!;

			// Empty query: no anonymous ended workers and no raw duplicate "协作成员" spam
			expect(container.querySelector('[data-command-item="actor:del-sim-11111111"]')).toBeNull();
			expect(container.querySelector('[data-command-item="actor:del-sim-22222222"]')).toBeNull();
			expect(container.querySelector('[data-command-item="actor:del-sim-33333333"]')).toBeNull();
			act(() => setInputValue(input, "全局搜索体验优化"));
			const runningWorkerRow = container.querySelector<HTMLElement>('[data-command-item="actor:del-model-44444444"]');
			expect(runningWorkerRow).not.toBeNull();
			expect(runningWorkerRow!.textContent).toContain("I5074");
			expect(runningWorkerRow!.textContent).toContain("全局搜索体验优化");
			expect(runningWorkerRow!.textContent).not.toContain("协作成员");

			// Searching "任务" must not resurface contextless ended workers
			act(() => setInputValue(input, "任务"));
			expect(container.querySelector('[data-command-item="actor:del-sim-11111111"]')).toBeNull();
			expect(container.querySelector('[data-command-item="actor:del-sim-22222222"]')).toBeNull();

			// Searching "" finds contextual ended worker with real issue context, never bare "协作成员"
			act(() => setInputValue(input, "I5101"));
			const contextualEndedRow = container.querySelector<HTMLElement>('[data-command-item="actor:del-sim-33333333"]');
			expect(contextualEndedRow).not.toBeNull();
			expect(contextualEndedRow!.textContent).toContain("I5101");
			expect(contextualEndedRow!.textContent).toContain("主聊历史消息修复");
			expect(contextualEndedRow!.textContent).not.toContain("协作成员");
		});

		it("2) matches settings route for all core settings keywords (模型 / API / 并发 / 定时 / 记忆 / 通知 / 快捷键)", async () => {
			vi.useFakeTimers();
			vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ hits: [], items: [], issues: [] }));
			const navigate = vi.fn();
			const store = makeStore();

			await act(async () => root.render(<CommandPalette open store={store} onClose={() => {}} onNavigate={navigate} />));
			const input = container.querySelector<HTMLInputElement>("input[role=combobox]")!;

			for (const keyword of ["模型", "API", "api", "并发", "定时", "记忆", "通知", "快捷键"]) {
				act(() => setInputValue(input, keyword));
				const settingsRow = container.querySelector<HTMLElement>('[data-command-item="route:settings"]');
				expect(settingsRow, `keyword "${keyword}" should match route:settings`).not.toBeNull();
			}
			act(() => container.querySelector<HTMLElement>('[data-command-item="route:settings"]')!.click());
			expect(navigate).toHaveBeenCalledWith("/settings");
		});

		it("3) ranks exact # issue above dependent '等 #' issues and longer prefixes, even when archived remotely",
			async () => {
			vi.useFakeTimers();
			const search = vi.fn().mockImplementation(async () => Response.json({
				hits: [
					{ kind: "issue", id: "I5101", title: "主聊历史消息修复", snippet: "主聊历史消息修复" },
					{ kind: "issue", id: "I5130", title: "上海分仓发货", snippet: "等 #I5101" },
				],
			}));
			vi.spyOn(globalThis, "fetch").mockImplementation(async (path) => {
				const url = new URL(String(path), location.href);
				if (url.pathname === "/api/search") return search();
				return Response.json({ items: [], issues: [] });
			});

			const selectIssue = vi.fn();
			const store = makeStore({
				openIssues: [
					makeIssue({ id: "I5130", title: "上海分仓发货", bodyPreview: "等 #I5101 完成后推进", priority: 1 }),
					makeIssue({ id: "I5131", title: "等 #I5101 回归验证", bodyPreview: "阻塞于 #I5101", priority: 1 }),
					makeIssue({ id: "I51010", title: "无关的高编号工单", priority: 1 }),
					makeIssue({ id: "I5101", title: "主聊历史消息修复", priority: 2 }),
				],
				issueDeps: [{ id: "d1", blockedId: "I5130", blockerId: "I5101", kind: "blocks" }],
			});

			await act(async () => root.render(<CommandPalette open store={store} onClose={() => {}}
				onSelectIssue={selectIssue} />));
			const input = container.querySelector<HTMLInputElement>("input[role=combobox]")!;
			const commandIds = () => Array.from(container.querySelectorAll<HTMLElement>("[data-command-item]"),
				(el) => el.dataset.commandItem);

			// Local immediate ranking for # before /api/search responds
			act(() => setInputValue(input, "#I5101"));
			expect(commandIds()[0]).toBe("issue:I5101");

			// After /api/search responds, # stays #1 and Enter opens (never )
			await act(async () => { await vi.advanceTimersByTimeAsync(200); });
			expect(commandIds()[0]).toBe("issue:I5101");
			act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
			expect(selectIssue).toHaveBeenCalledWith("I5101");

			// Without #: also beats prefix match I51010
			act(() => setInputValue(input, "I5101"));
			expect(commandIds()[0]).toBe("issue:I5101");

			// Remote-only archived beats local dependent "等 #" after /api/search returns
			selectIssue.mockClear();
			const archiveStore = makeStore({
				openIssues: [makeIssue({ id: "I5130", title: "上海分仓发货", bodyPreview: "等 #I5101 完成后推进", priority: 1 })],
			});
			await act(async () => root.render(<CommandPalette open store={archiveStore} onClose={() => {}}
				onSelectIssue={selectIssue} />));
			const input2 = container.querySelector<HTMLInputElement>("input[role=combobox]")!;
			act(() => setInputValue(input2, "#I5101"));
			await act(async () => { await vi.advanceTimersByTimeAsync(200); });
			expect(commandIds()[0]).toBe("issue:I5101");
			act(() => { input2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
			expect(selectIssue).toHaveBeenCalledWith("I5101");
		});

		it("4a) passes reply anchor and shows real issue title when selecting a matched issue comment in CommandPalette",
			async () => {
			vi.useFakeTimers();
			vi.spyOn(globalThis, "fetch").mockImplementation(async (path) => {
				const url = new URL(String(path), location.href);
				if (url.pathname === "/api/search") {
					return Response.json({
						hits: [{
							kind: "inbox",
							id: "inbox:9",
							ref_id: "I5101",
							sender_id: "user",
							target_actor_id: "agent1",
							title: "第9条长回复首行：今天同步了盘点进度",
							snippet: "…核对了青枫入库清单并完成复核…",
						}],
					});
				}
				return Response.json({ items: [], issues: [] });
			});

			const selectIssue = vi.fn();
			const store = makeStore({
				openIssues: [makeIssue({ id: "I5101", title: "主聊历史消息修复" })],
			});

			await act(async () => root.render(<CommandPalette open store={store} onClose={() => {}}
				onSelectIssue={selectIssue} />));
			const input = container.querySelector<HTMLInputElement>("input[role=combobox]")!;
			act(() => setInputValue(input, "青枫入库"));
			await act(async () => { await vi.advanceTimersByTimeAsync(200); });

			const row = container.querySelector<HTMLElement>('[data-command-item="issue:I5101"]');
			expect(row).not.toBeNull();
			expect(row!.querySelector("p")?.textContent).toBe("主聊历史消息修复");
			expect(row!.lastElementChild?.textContent).toBe("I5101");
			expect(row!.textContent).toContain("青枫入库");

			act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
			expect(selectIssue).toHaveBeenCalledWith("I5101", { id: "inbox:9", seq: 9 });
		});

		it("4b) IssueDetailPane (modal/board path) scrolls to and highlights the matched reply floor", async () => {
			const replies = Array.from({ length: 22 }, (_, i) => ({
				id: `inbox:${i + 1}`,
				seq: i + 1,
				senderId: i % 2 === 0 ? "user" : "agent1",
				text: i === 8 ? "第 9 条回复：青枫入库已完成" : `常规回复楼层 #${i + 1}`,
				createdAt: NOW + i * 1000,
			}));
			const fetchImpl: typeof fetch = vi.fn(async () => Response.json({
				id: "I5101",
				title: "主聊历史消息修复",
				status: "doing",
				state: "open",
				priority: 2,
				body: "工单正文说明",
				updatedAt: NOW,
				replies,
			}));
			const scrollSpy = vi.fn();
			HTMLElement.prototype.scrollIntoView = scrollSpy;

			const store = makeStore({ openIssues: [makeIssue({ id: "I5101", title: "主聊历史消息修复" })] });

			await act(async () => root.render(
				<IssueDetailPane
					issueId="I5101"
					variant="modal"
					store={store}
					fetchImpl={fetchImpl}
					replyAnchor={{ id: "inbox:9", seq: 9, nonce: 1 }}
				/>,
			));

			await flushUntil(() => container.querySelector('[data-issue-reply="inbox:9"][data-quote-highlighted="true"]') !==
				null);
			const targetRow = container.querySelector<HTMLElement>('[data-issue-reply="inbox:9"]');
			expect(targetRow).not.toBeNull();
			expect(targetRow!.dataset.quoteHighlighted).toBe("true");
			expect(scrollSpy).toHaveBeenCalledWith({ block: "center", behavior: "smooth" });
		});

		it(
			"4c) ChatPane (workbench issue path) auto-loads older pages if needed, scrolls to and highlights the matched reply",
			async () => {
			const page1Replies = Array.from({ length: 10 }, (_, i) => ({
				id: `inbox:${13 + i}`,
				seq: 13 + i,
				senderId: "agent1",
				text: `近期回复 #${13 + i}`,
				createdAt: NOW + (13 + i) * 1000,
			}));
			const page2Replies = Array.from({ length: 12 }, (_, i) => ({
				id: `inbox:${1 + i}`,
				seq: 1 + i,
				senderId: "user",
				text: i === 8 ? "第 9 条回复：青枫入库已完成" : `早期回复 #${1 + i}`,
				createdAt: NOW + (1 + i) * 1000,
			}));
			const fetchImpl: typeof fetch = vi.fn(async (input) => {
				const url = new URL(String(input), location.href);
				if (url.searchParams.get("beforeSeq")) {
					return Response.json({ id: "I5101", title: "主聊历史消息修复", status: "doing", replies: page2Replies,
						hasMoreReplies: false });
				}
				return Response.json({ id: "I5101", title: "主聊历史消息修复", status: "doing", replies: page1Replies,
					hasMoreReplies: true });
			});

			const store = makeStore({ openIssues: [makeIssue({ id: "I5101", title: "主聊历史消息修复" })] });
			const close = vi.fn();

			await act(async () => root.render(
				<ChatPane
					issueId="I5101"
					store={store}
					fetchImpl={fetchImpl}
					issueSearch={{ id: "inbox:9", seq: 9, nonce: 1, close }}
				/>,
			));

			await flushUntil(() => close.mock.calls.length > 0 && container.querySelector(
				'[data-message-id="inbox:9"][data-quote-highlighted="true"]') !== null);
			expect(close).toHaveBeenCalledTimes(1);
			const targetMsg = container.querySelector<HTMLElement>('[data-message-id="inbox:9"]');
			expect(targetMsg).not.toBeNull();
			expect(targetMsg!.dataset.quoteHighlighted).toBe("true");
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});
