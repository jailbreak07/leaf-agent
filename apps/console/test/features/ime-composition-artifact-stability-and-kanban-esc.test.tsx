// @vitest-environment jsdom
import { useArtifactTabList } from "@/app/artifact-draft.ts";
import type { BootstrapResponse, WireActor, WireArtifactTab, WireIssueSummary } from "@/core/protocol/types.ts";
import { ColdCache, coldCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { ConversationsPage } from "@/features/conversations/ConversationsPage.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { CommandPalette } from "@/features/settings/CommandPalette.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes } from "../helpers/fixtures.ts";
import { flushUntil } from "../helpers/dom.ts";

const NOW = Date.UTC(2026, 11, 19, 10, 0, 0);

async function flush(times = 5): Promise<void> {
	for (let i = 0; i < times; i++) {
		await act(async () => { await new Promise((r) => setTimeout(r, 15)); });
	}
}

function setInputValue(el: HTMLInputElement, value: string): void {
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
}

function makeIssue(id: string, title: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return { id, title, state: "open", status: "doing", priority: 1, updatedAt: NOW - 1000, hasArtifacts: false, artifactCount: 0, sources: [], ...overrides };
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return {
		epoch: "ep-i4053", minSeq: 1, seq: 10, serverTime: NOW, build: "test",
		actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
		openIssues: [], issueDeps: [], recentMessages: [], unreadRepliesCount: 0,
		...overrides,
	};
}

describe("Console P1 UX regressions", () => {
	let container: HTMLDivElement;
	let root: Root;
	let originalEventSource: typeof EventSource | undefined;
	let originalInnerWidth: number;

	beforeEach(() => {
		localStorage.clear();
		originalEventSource = globalThis.EventSource;
		originalInnerWidth = window.innerWidth;
		delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
		delete (window as unknown as { __LEAF_DESKTOP_HOST__?: unknown }).__LEAF_DESKTOP_HOST__;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => { root.unmount(); });
		container.remove();
		coldCache.clear();
		Object.defineProperty(window, "innerWidth", { configurable: true, value: originalInnerWidth });
		if (originalEventSource === undefined) delete (globalThis as { EventSource?: typeof EventSource }).EventSource;
		else globalThis.EventSource = originalEventSource;
		vi.restoreAllMocks();
	});

	it.each(["api", "claude-cli"])("manages CLIs from %s and synchronizes the settings form without losing pending edits", async (runtime) => {
		class MockEventSource {
			addEventListener() {}
			close() {}
		}
		globalThis.EventSource = MockEventSource as unknown as typeof EventSource;

		let serverSettings: Record<string, unknown> = {
			rootRuntime: runtime,
			projectRuntime: runtime,
			providerKind: runtime === "api" ? "openai" : "local_cli",
			"model.root": "gpt-5.4",
			"model.project": "",
			worker: "",
			reasoningEffort: "medium",
			compactAtTokens: 300000,
		};
		const putPayloads: Array<Record<string, unknown>> = [];
		const settingsEvents = vi.fn();
		window.addEventListener("leaf:settings-updated", settingsEvents);

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.endsWith("/api/bootstrap")) return jsonRes({ seq: 10, epoch: "ep-i4053" });
			if (url.endsWith("/api/settings") && method === "GET") {
				return jsonRes({ ok: true, settings: { ...serverSettings }, models: ["gpt-5.4"] });
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> };
				const patch = parsed.settings ?? {};
				putPayloads.push(patch);
				serverSettings = { ...serverSettings, ...patch };
				return jsonRes({ ok: true, settings: { ...serverSettings }, models: ["gpt-5.4"] });
			}
			if (url.endsWith("/api/onboarding/status")) return jsonRes({ workspaceDir: "/Users/example-user/LeafAgent" });
			if (url.endsWith("/api/nodes")) {
				return jsonRes({
					ok: true,
					nodes: [{ nodeId: "node-1", deviceLabel: "Local Mac", connected: true, runtimes: ["codex"], capabilities: ["cli:codex", "cli-auth:codex"] }],
				});
			}
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [], breakdown: [], destinations: [] });
			if (url.includes("/api/onboarding/status")) return jsonRes({ workspaceDir: "/tmp/ws" });
			if (url.includes("/api/settings/provider-keys")) return jsonRes({ ok: true, providers: [] });
			if (url.includes("/api/onboarding/local-tools")) return jsonRes({ ok: true, codingClis: [], mcpServers: [], modelRuntimes: [], gitRepos: [], browserProfiles: [] });
			return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
		}) as unknown as typeof fetch;

		try {
			act(() => { root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />); });
			await flushUntil(() => container.querySelector('[data-settings-dirty="false"]') !== null);

			// Make an unrelated unsaved edit (thinking level -> high) before importing a CLI
			act(() => { container.querySelector<HTMLButtonElement>('[data-thinking-option="high"]')!.click(); });
			expect(container.querySelector('[data-settings-dirty="true"]')).not.toBeNull();

			// Only an existing CLI engine follows the imported primary.
			const api = runtime === "api";
			const expectedRuntime = api ? "api" : "codex-cli";
			const expectedModel = api ? "gpt-5.4" : "";
			const findImport = () => Array.from(container.querySelectorAll<HTMLButtonElement>("[data-settings-capabilities-drawer] button"))
				.find(b => b.textContent?.includes(api ? "保存配置" : "保存并切换到"));
			act(() => { container.querySelector<HTMLButtonElement>("[data-settings-toggle-capabilities]")!.click(); });
			await flushUntil(() => !!findImport());
			act(() => { findImport()!.click(); });
			await flushUntil(() => putPayloads.length > 0 && settingsEvents.mock.calls.length > 0);
			if (api) expect(Object.keys(putPayloads[0]!)).toEqual(["desktop.imports"]);
			for (const target of ["rootRuntime", "projectRuntime"]) {
				expect(container.querySelector(`[data-runtime-option="${target}:${expectedRuntime}"]`)?.getAttribute("aria-pressed")).toBe("true");
			}
			expect(container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')?.value).toBe(expectedModel);
			expect(container.querySelector('[data-thinking-option="high"]')?.getAttribute("aria-pressed")).toBe("true");
			expect(settingsEvents).toHaveBeenCalled();
			expect(putPayloads[0]?.["desktop.imports"]).toEqual({
				codingCliIds: ["cli-codex"], primaryCodingCliId: "cli-codex", modelRuntimeIds: [],
			});

			// Saving the unrelated thinking level edit must preserve the current runtime.
			const saveBtn = container.querySelector<HTMLButtonElement>("[data-settings-save]")!;
			expect(saveBtn.disabled).toBe(false);
			act(() => { saveBtn.click(); });
			await flushUntil(() => container.querySelector("[data-settings-saved]") !== null);

			const lastPut = putPayloads[putPayloads.length - 1]!;
			expect(lastPut).toEqual({ reasoningEffort: "high" });
			expect(serverSettings.rootRuntime).toBe(expectedRuntime);
			expect(serverSettings.projectRuntime).toBe(expectedRuntime);
			expect(serverSettings["model.root"]).toBe(expectedModel);
			expect(serverSettings.reasoningEffort).toBe("high");
		} finally {
			window.removeEventListener("leaf:settings-updated", settingsEvents);
		}
	});

	it("guards IME composition Enter across CommandPalette, BranchConversation, and ConversationsPage + scrolls active palette item into view", async () => {
		const store = new SyncStore();
		const issues = Array.from({ length: 18 }, (_, i) => makeIssue(`I${200 + i}`, `工单条目 ${i}`));
		const actors: WireActor[] = [
			{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW },
			{ id: "agent2", name: "研发分支", kind: "project", status: "idle", updatedAt: NOW - 500 },
		];
		store.hydrate(makeBootstrap({ actors, openIssues: issues }));

		// 1) CommandPalette: IME composition Enter/keyCode=229 ignored; ArrowDown calls scrollIntoView({ block: 'nearest' })
		const onClose = vi.fn();
		const onNavigate = vi.fn();
		const scrollSpy = vi.fn();
		const origScroll = HTMLElement.prototype.scrollIntoView;
		HTMLElement.prototype.scrollIntoView = scrollSpy;
		try {
			act(() => { root.render(<CommandPalette open onClose={onClose} onNavigate={onNavigate} store={store} />); });
			const paletteInput = container.querySelector<HTMLInputElement>('[role="combobox"]')!;
			const imeEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true });
			act(() => { paletteInput.dispatchEvent(imeEnter); });
			expect(onNavigate).not.toHaveBeenCalled();
			expect(onClose).not.toHaveBeenCalled();

			const kc229Enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
			Object.defineProperty(kc229Enter, "keyCode", { value: 229 });
			act(() => { paletteInput.dispatchEvent(kc229Enter); });
			expect(onNavigate).not.toHaveBeenCalled();
			expect(onClose).not.toHaveBeenCalled();

			act(() => { paletteInput.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
			expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" });
			const list = container.querySelector<HTMLUListElement>("[data-command-palette] ul")!;
			list.scrollTop = 600;
			scrollSpy.mockClear();
			act(() => setInputValue(paletteInput, "工单条目"));
			expect(list.scrollTop).toBe(0);
			const options = list.querySelectorAll('[role="option"]');
			expect(options[0]?.getAttribute("aria-selected")).toBe("true");
			act(() => { options[2]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
			expect(options[2]!.getAttribute("aria-selected")).toBe("true");
			expect(scrollSpy).not.toHaveBeenCalled();
		} finally {
			HTMLElement.prototype.scrollIntoView = origScroll;
		}

		// 2) BranchConversation inline rename ignores IME Enter
		const onRenameActor = vi.fn(async () => undefined);
		const fetchStub = vi.fn(async () => jsonRes({ rounds: [] })) as unknown as typeof fetch;
		vi.stubGlobal("fetch", fetchStub);
		act(() => {
			root.render(<BranchConversation actor={actors[1]!} onRenameActor={onRenameActor} store={store} liveLane={new LiveLaneStore()} />);
		});
		act(() => { container.querySelector<HTMLButtonElement>('[data-branch-rename-trigger="agent2"]')!.click(); });
		const branchInput = container.querySelector<HTMLInputElement>("[data-branch-rename-input]")!;
		act(() => { setInputValue(branchInput, "新分支名"); });
		const branchIme = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true });
		act(() => { branchInput.dispatchEvent(branchIme); });
		expect(onRenameActor).not.toHaveBeenCalled();
		expect(container.querySelector("[data-branch-rename-input]")).not.toBeNull();

		// 3) ConversationsPage tree inline rename ignores IME keyCode=229 Enter
		localStorage.setItem("leaf.chat.treeOpen", "true");
		const patchCalls: string[] = [];
		vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			if ((init?.method ?? "GET") === "PATCH") patchCalls.push(String(input));
			return jsonRes({ ok: true });
		}));
		act(() => {
			root.render(
				<ConversationsPage
					actorId="agent2"
					onSelectActor={() => {}}
					onOpenIssue={() => {}}
					renderConversation={() => <div />}
					store={store}
				/>,
			);
		});
		act(() => container.querySelector<HTMLButtonElement>('[data-branch-filter="all"]')!.click());
		act(() => { container.querySelector<HTMLButtonElement>('[data-rename-actor="agent2"]')!.click(); });
		const treeInput = container.querySelector<HTMLInputElement>('[data-actor-rename-input="agent2"]')!;
		act(() => { setInputValue(treeInput, "树节点新名称"); });
		const treeIme = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
		Object.defineProperty(treeIme, "keyCode", { value: 229 });
		act(() => { treeInput.dispatchEvent(treeIme); });
		expect(patchCalls).toHaveLength(0);
		expect(container.querySelector('[data-actor-rename-input="agent2"]')).not.toBeNull();
	});

	it("switching across issues with different spend amounts never opens SpendConfirm or dead approval controls", async () => {
		const store = new SyncStore();
		const issueA = makeIssue("I301", "采购算力 A", { state: "doing", status: "doing", spendAmount: 50 });
		const issueB = makeIssue("I302", "普通工单 B", { state: "doing", status: "doing" });
		const issueC = makeIssue("I303", "采购算力 C", { state: "doing", status: "doing", spendAmount: 500 });
		store.hydrate(makeBootstrap({ openIssues: [issueA, issueB, issueC] }));

		const fetchImpl = vi.fn(async () => jsonRes({ replies: [], messages: [] })) as unknown as typeof fetch;
		const renderIssue = (issueId: string) => {
			act(() => { root.render(<ChatPane issueId={issueId} store={store} liveLane={new LiveLaneStore()} cache={new ColdCache()} fetchImpl={fetchImpl} />); });
		};

		for (const id of ["I301", "I302", "I303", "I301"]) {
			renderIssue(id);
			await flush();
			expect(container.querySelector("[data-approval-bar]")).toBeNull();
			expect(container.querySelector("[data-action-approve]")).toBeNull();
			expect(container.querySelector('dialog[data-dialog-kind="spend-confirm"]')).toBeNull();
		}
	});

	it("prevents ArtifactViewer/Library flicker on unrelated SSE updates and enables inline ref + directory navigation", async () => {
		// Part A: ArtifactViewer does not flash loading or refetch when re-rendered with a new tab object of identical tabKey
		const viewerCache = new ColdCache();
		let probeCalls = 0;
		const viewerFetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/deliverables/chart.png/1/raw")) {
				probeCalls += 1;
				return new Response(null, { status: 200, headers: { "content-type": "image/png", "content-length": "1024" } });
			}
			return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
		}) as unknown as typeof fetch;

		const imgTab = (): WireArtifactTab => ({ id: "att-1", kind: "image", label: "chart.png", path: "chart.png", url: "/api/deliverables/chart.png/1/raw", updatedAt: 1000 });
		act(() => { root.render(<ArtifactViewer tab={imgTab()} cache={viewerCache} fetchImpl={viewerFetch} />); });
		await flushUntil(() => container.querySelector("[data-artifact-image]") !== null);
		expect(probeCalls).toBe(1);

		// Re-render with fresh object identity (same tabKey) -> 0 loading flash, 0 extra fetch
		act(() => { root.render(<ArtifactViewer tab={imgTab()} cache={viewerCache} fetchImpl={viewerFetch} />); });
		expect(container.querySelector("[data-artifact-loading]")).toBeNull();
		expect(container.querySelector("[data-artifact-image]")).not.toBeNull();
		expect(probeCalls).toBe(1);

		// Part B: ArtifactsLibraryPage no-flicker on unrelated SSE + inline ref (file + record) & directory navigation
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [makeIssue("I401", "交付物测试"), makeIssue("I402", "无关工单")] }));
		const libCache = new ColdCache();
		let workFileCalls = 0;
		const libFetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.startsWith("/api/artifacts")) {
				return jsonRes({
					items: [
						{ id: "a-md", path: "deliverables/I401/report.md", name: "report.md", label: "report.md", kind: "md", issueId: "I401", issueTitle: "交付物测试", issueStatus: "doing", projectId: null, updatedAt: NOW - 1000 },
						{ id: "a-dir", path: "deliverables/I401/bundle", name: "bundle", label: "bundle", kind: "txt", issueId: "I401", issueTitle: "交付物测试", issueStatus: "doing", projectId: null, updatedAt: NOW - 2000 },
					],
				});
			}
			if (url.includes("report.md")) {
				workFileCalls += 1;
				return new Response("# 主报告\n\n查看 [[docs/appendix.md]] 与 [[note42]]", { status: 200, headers: { "content-type": "text/markdown" } });
			}
			if (url.includes("appendix.md")) {
				return new Response("# 附录内容\n\n内联引用成功打开", { status: 200, headers: { "content-type": "text/markdown" } });
			}
			if (url.includes("child.md")) {
				return new Response("# 目录子文件\n\n目录跳转成功", { status: 200, headers: { "content-type": "text/markdown" } });
			}
			if (url.includes("bundle")) {
				return jsonRes({ kind: "directory", entries: [{ name: "child.md", path: "deliverables/I401/bundle/child.md", kind: "file", size: 128 }] });
			}
			if (url.includes("/api/record/note42")) {
				return jsonRes({ name: "note42", kind: "note", text: "记录正文 42" });
			}
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;

		act(() => { root.render(<ArtifactsLibraryPage cache={libCache} store={store} fetchImpl={libFetch} />); });
		await flushUntil(() => (container.querySelector("[data-artifact-markdown]")?.textContent ?? "").includes("主报告"));
		expect(workFileCalls).toBe(1);

		// Unrelated SSE update on I402 must NOT trigger loading flash or refetch of report.md
		act(() => {
			store.applyAction({ seq: 11, ts: NOW, entityType: "issue", entityId: "I402", op: "upsert", payload: makeIssue("I402", "无关工单已更新", { updatedAt: NOW }) });
		});
		expect(container.querySelector("[data-artifact-loading]")).toBeNull();
		await flush();
		expect(workFileCalls).toBe(1);
		expect(container.querySelector("[data-artifact-markdown]")?.textContent).toContain("主报告");

		// Clicking inline file ref [[docs/appendix.md]] opens it instead of showing "找不到这份交付物"
		const appendixRef = container.querySelector<HTMLButtonElement>('[data-ref="docs/appendix.md"]')!;
		expect(appendixRef).not.toBeNull();
		act(() => { appendixRef.click(); });
		await flushUntil(() => (container.querySelector("[data-artifact-markdown]")?.textContent ?? "").includes("内联引用成功打开"));
		expect(container.textContent).not.toContain("当前列表找不到这份交付物");

		// Return back to report.md and click inline record ref [[note42]]
		act(() => { container.querySelector<HTMLButtonElement>("[data-artifacts-mobile-back]")!.click(); });
		await flushUntil(() => (container.querySelector("[data-artifact-markdown]")?.textContent ?? "").includes("主报告"));
		const noteRef = container.querySelector<HTMLButtonElement>('[data-ref="note42"]')!;
		expect(noteRef).not.toBeNull();
		act(() => { noteRef.click(); });
		await flushUntil(() => (container.textContent ?? "").includes("记录正文 42"));

		// Select directory deliverable and click child entry -> opens child.md
		act(() => { container.querySelector<HTMLButtonElement>('[data-artifact-library-item="deliverables/I401/bundle"]')!.click(); });
		await flushUntil(() => container.querySelector("[data-artifact-directory]") !== null);
		const childBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-artifact-directory] button")).find((b) => (b.textContent ?? "").includes("child.md"))!;
		act(() => { childBtn.click(); });
		await flushUntil(() => (container.querySelector("[data-artifact-markdown]")?.textContent ?? "").includes("目录跳转成功"));
	});

	it("Kanban yields Escape to dialogs and preserves open artifact tabs", async () => {
		// Part A: KanbanBoard capture-phase Esc yields to open top-level <dialog open> and never steals focus
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [makeIssue("I501", "看板卡片", { state: "todo", status: "todo" })] }));
		act(() => { root.render(<KanbanBoard store={store} />); });
		act(() => { container.querySelector<HTMLButtonElement>('[data-kanban-priority-trigger="I501"]')!.click(); });
		expect(document.querySelector('[data-kanban-priority-menu="I501"]')).not.toBeNull();

		const topDialog = document.createElement("dialog");
		topDialog.setAttribute("open", "");
		const dialogBtn = document.createElement("button");
		topDialog.appendChild(dialogBtn);
		document.body.appendChild(topDialog);
		dialogBtn.focus();
		const dialogEsc = vi.fn();
		topDialog.addEventListener("keydown", (e) => { if (e.key === "Escape") dialogEsc(e.defaultPrevented); });
		try {
			act(() => { dialogBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
			expect(dialogEsc).toHaveBeenCalledWith(false);
			expect(document.activeElement).toBe(dialogBtn);
			expect(document.querySelector('[data-kanban-priority-menu="I501"]')).not.toBeNull();
		} finally {
			topDialog.remove();
		}

		// With no modal open, Esc closes the priority popover and restores focus to trigger
		act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
		expect(document.querySelector('[data-kanban-priority-menu="I501"]')).toBeNull();
		expect(document.activeElement).toBe(container.querySelector('[data-kanban-priority-trigger="I501"]'));

		// Part B: useArtifactTabList.toggleTab preserves existing ref tabs and closeTab + openTabs in same tick never resurrects closed tab
		let api!: ReturnType<typeof useArtifactTabList>;
		function Harness() { api = useArtifactTabList(); return null; }
		act(() => { root.render(<Harness />); });
		const tabA: WireArtifactTab = { id: "t-a", kind: "md", label: "a.md", path: "deliverables/I501/a.md" };
		const tabB: WireArtifactTab = { id: "t-b", kind: "md", label: "b.md", path: "deliverables/I501/b.md" };
		const tabC: WireArtifactTab = { id: "t-c", kind: "md", label: "c.md", path: "deliverables/I501/c.md" };
		const tabD: WireArtifactTab = { id: "t-d", kind: "md", label: "d.md", path: "deliverables/I501/d.md" };
		act(() => { api.toggleTab(tabA, [tabA, tabB]); });
		act(() => { api.openTabs([tabC]); });
		expect(api.tabs.map((t) => t.id)).toEqual(["t-a", "t-b", "t-c"]);
		act(() => { api.toggleTab(tabB, [tabA, tabB]); });
		expect(api.tabs.map((t) => t.id)).toEqual(["t-a", "t-b", "t-c"]);
		expect(api.activeId).toBe("t-b");
		act(() => { api.closeTab("t-a"); api.openTabs([tabD]); });
		expect(api.tabs.map((t) => t.id)).toEqual(["t-b", "t-c", "t-d"]);
	});
});
