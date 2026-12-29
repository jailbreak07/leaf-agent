// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import type { BootstrapResponse, SyncAction, WireActor, WireArtifactTab, WireIssueSummary } from "@/core/protocol/types.ts";
import { classifyIssue } from "@/core/state/issue-classify.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { IssueHeaderBar } from "@/features/issue/IssueHeaderBar.tsx";
import { ConversationsPage } from "@/features/conversations/ConversationsPage.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { CommandPalette } from "@/features/settings/CommandPalette.tsx";
import { DesktopOnboardingModal } from "@/features/settings/DesktopOnboardingModal.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { WorkbenchShell } from "@/features/workbench/index.ts";
import { CollaborationDrawer } from "@/ui/feedback/CollaborationDrawer.tsx";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes, makeBootstrap as makeBootstrapBase, makeIssue as makeIssueBase } from "../helpers/fixtures.ts";
import { makeOwnerRail } from "../helpers/owner-rail.ts";
import { flush } from "../helpers/dom.ts";

function setViewportWidth(w: number): void {
	Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: w });
	Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, writable: true, value: w });
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-mobile-a11y",
		serverTime: Date.now(),
		actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: Date.now() }],
		...overrides,
	});
}

function makeIssue(id: string, title: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return makeIssueBase({
		id,
		title,
		state: "open",
		status: "doing",
		priority: 1,
		updatedAt: Date.now(),
		...overrides,
	});
}

function makeActor(id: string, name: string, overrides: Partial<WireActor> = {}): WireActor {
	return {
		id,
		name,
		kind: "worker",
		status: "running",
		parentId: "root",
		updatedAt: Date.now(),
		...overrides,
	};
}

describe("Console mobile/a11y/interaction regressions", () => {
	let container: HTMLDivElement;
	let root: Root;
	const origInnerWidth = window.innerWidth;
	const origFetch = globalThis.fetch;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		localStorage.clear();
		window.history.replaceState({}, "", "/");
		setViewportWidth(1440);
	});

	afterEach(() => {
		act(() => { root.unmount(); });
		container.remove();
		setViewportWidth(origInnerWidth);
		globalThis.fetch = origFetch;
		localStorage.clear();
		window.history.replaceState({}, "", "/");
		vi.restoreAllMocks();
	});

	it("mobile settings uses unified TopBar with desktop actions hidden, omits primary-tab back button, keeps 资源监控, and highlights Settings in MobileNavBar", async () => {
		setViewportWidth(375);
		window.history.replaceState({}, "", "/settings");
		syncStore.setAuthState({ authenticated: true, checked: true });
		syncStore.hydrate(makeBootstrap({ onboardingDone: true }));
		globalThis.fetch = vi.fn(async () => jsonRes({ settings: {}, fields: [], providers: [] }));
		act(() => root.render(<App />));
		await flush();
		expect(container.querySelector("[data-settings-back]")).toBeNull();
		const topbar = container.querySelector("[data-topbar]");
		expect(topbar).not.toBeNull();
		expect(topbar?.querySelector("[data-open-resources]")).toBeNull();
		expect(topbar?.querySelector("[data-open-setup]")).toBeNull();
		expect(container.querySelector("[data-settings-page] [data-open-resources]")?.textContent).toContain("资源监控");
		expect(container.querySelector('[data-mobile-nav-tab="settings"]')?.getAttribute("aria-current")).toBe("page");
		expect(container.querySelector('[data-mobile-nav-tab="resources"]')).toBeNull();
	});

	it("mobile / -> /chat -> popstate back to / restores inbox and MobileNavBar, and closing artifact on /chat returns to chat", async () => {
		setViewportWidth(375);
		syncStore.setAuthState({ authenticated: true, checked: true });
		syncStore.hydrate(makeBootstrap({ onboardingDone: true }));
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/session")) return jsonRes({ authRequired: false, authenticated: true });
			if (url.includes("/api/settings")) return jsonRes({ settings: {}, fields: [], models: [] });
			if (url.includes("/api/bootstrap")) return jsonRes(makeBootstrap({ onboardingDone: true }));
			if (url.includes("/api/issues/owner-rail")) return jsonRes({ items: [] });
			if (url.includes("/api/onboarding/status")) return jsonRes({ configured: true, onboardingCompleted: true });
			return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
		}) as unknown as typeof fetch;

		act(() => { root.render(<App />); });
		await flush();

		expect(window.location.pathname).toBe("/");
		expect(container.querySelector("[data-mobile-nav]")).not.toBeNull();
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("inbox");

		// Navigate to /chat via bottom nav (primary tab keeps MobileNavBar visible)
		act(() => { container.querySelector<HTMLButtonElement>('[data-mobile-nav-tab="chat"]')?.click(); });
		await flush();
		expect(window.location.pathname).toBe("/chat");
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("chat");
		expect(container.querySelector("[data-mobile-nav]")).not.toBeNull();
		expect(container.querySelector('[data-mobile-nav-tab="chat"]')?.getAttribute("aria-current")).toBe("page");

		// Simulate browser Back / swipe back returning URL to /
		window.history.replaceState({}, "", "/");
		act(() => { window.dispatchEvent(new PopStateEvent("popstate", { state: {} })); });
		await flush();
		expect(window.location.pathname).toBe("/");
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("inbox");
		expect(container.querySelector("[data-mobile-nav]")).not.toBeNull();

		// Direct mobile /chat -> open artifact -> close artifact returns to chat (not zombie inbox)
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		let openRefFn: ((ref: string) => void) | null = null;
		let returnFn: (() => void) | null = null;
		function DirectMobileChatHarness() {
			const [pane, setPane] = useState<"main" | "inbox" | "chat" | "artifacts">("chat");
			return (
				<WorkbenchShell
					store={store}
					viewportWidth={375}
					selectedIssueId={null}
					compactPane={pane}
					onCompactPaneChange={setPane}
					chatPanel={(ctx) => { openRefFn = ctx.openRef; return <div data-test-chat="">Chat</div>; }}
					artifactsPanel={(ctx) => { returnFn = ctx.returnToIssue; return <div data-test-art="">{ctx.activeArtifactTab?.label}</div>; }}
				/>
			);
		}
		act(() => { root.render(<DirectMobileChatHarness />); });
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("chat");
		act(() => { openRefFn?.("deliver/console-vnext-blueprint.md"); });
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("artifacts");
		act(() => { returnFn?.(); });
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("chat");
	});

	it("mobile branch conversation tree ignores persisted open lock, collapses on selection, and exposes touch rename button", () => {
		setViewportWidth(375);
		localStorage.setItem("leaf.chat.treeOpen", "true");
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			actors: [
				{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: Date.now() },
				makeActor("worker-1", "Worker Alpha", { status: "running" }),
			],
		}));
		const onSelectActor = vi.fn(), onBack = vi.fn();

		act(() => {
			root.render(
				<ConversationsPage
					actorId="worker-1"
					onSelectActor={onSelectActor}
					onBack={onBack}
					onOpenIssue={() => {}}
					store={store}
					renderConversation={(ctx) => <div data-test-conv={ctx.actor.id}>{ctx.headerLeading}</div>}
				/>,
			);
		});

		const page = container.querySelector<HTMLElement>("[data-conversations-page]")!;
		expect(page.getAttribute("data-chat-tree-open")).toBe("false");
		expect(container.querySelector("[data-conversation-column]")?.className).not.toContain("max-md:hidden");

		// Open tree on mobile: should not persist to localStorage
		localStorage.removeItem("leaf.chat.treeOpen");
		act(() => { container.querySelector<HTMLButtonElement>("[data-chat-toggle-tree]")?.click(); });
		expect(page.getAttribute("data-chat-tree-open")).toBe("true");
		expect(localStorage.getItem("leaf.chat.treeOpen")).toBeNull();

		act(() => container.querySelector<HTMLButtonElement>("[data-branch-tree] [data-chat-back]")!.click());
		expect(onBack).toHaveBeenCalledOnce();

		// Rename button has mobile visible utility class
		const renameBtn = container.querySelector<HTMLButtonElement>('[data-rename-actor="worker-1"]');
		expect(renameBtn?.className).toContain("max-md:opacity-100");

		act(() => container.querySelector<HTMLButtonElement>('[data-branch-filter="all"]')!.click());
		// Selecting an actor collapses tree back to conversation column
		act(() => { container.querySelector<HTMLButtonElement>('[data-actor-row="root"]')?.click(); });
		expect(onSelectActor).toHaveBeenCalledWith("root");
		expect(page.getAttribute("data-chat-tree-open")).toBe("false");
		expect(container.querySelector("[data-conversation-column]")?.className).not.toContain("max-md:hidden");
	});

	it("mobile InboxRail renders single OfflineBanner and shows empty states on all tabs", async () => {
		globalThis.fetch = vi.fn(async (input) =>
			jsonRes(String(input).includes("/owner-rail") ? makeOwnerRail() : { issues: [], total: 0 }));
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [] }));
		store.setConnectionStatus("offline");

		act(() => {
			root.render(<WorkbenchShell viewportWidth={390} compactPane="inbox" store={store} />);
		});

		expect(container.querySelectorAll("[data-offline-banner]").length).toBe(1);
		await flush();
		expect(container.textContent).toContain("暂无待处理工单");

		act(() => { container.querySelector<HTMLButtonElement>('[data-inbox-tab="flag"]')?.click(); });
		await flush();
		expect(container.textContent).toContain("暂无标记工单");

		act(() => { container.querySelector<HTMLButtonElement>('[data-inbox-tab="done"]')?.click(); });
		await flush();
		expect(container.textContent).toContain("暂无已完成工单");
	});

	it("isolates fixed-height mobile controls with data-touch-compact and keeps dialog width within viewport margins", async () => {
		const store = new SyncStore();
		const issue = makeIssue("I4130", "Mobile compact controls");
		store.hydrate(makeBootstrap({ openIssues: [issue] }));

		// 1. ArtifactsLibraryPage search & group button under data-touch-compact
		globalThis.fetch = vi.fn(async () => jsonRes({ items: [] })) as unknown as typeof fetch;
		act(() => { root.render(<ArtifactsLibraryPage store={store} />); });
		await flush();
		expect(container.querySelector("[data-artifacts-search]")?.closest("[data-touch-compact]")).not.toBeNull();
		expect(container.querySelector("[data-artifacts-group]")?.closest("[data-touch-compact]")).not.toBeNull();

		// 2. CommandPalette search input wrapper has data-touch-compact
		act(() => { root.render(<CommandPalette open onClose={() => {}} store={store} />); });
		expect(container.querySelector("[data-command-input-wrapper]")?.hasAttribute("data-touch-compact")).toBe(true);

		// 3. KanbanBoard card priority/move controls under data-touch-compact with aligned mobile heights
		act(() => { root.render(<KanbanBoard store={store} />); });
		const prioBtn = container.querySelector<HTMLButtonElement>('[data-kanban-priority-trigger="I4130"]');
		const moveBtn = container.querySelector<HTMLButtonElement>('[data-kanban-move-trigger="I4130"]');
		expect(prioBtn?.closest("[data-touch-compact]")).not.toBeNull();
		expect(moveBtn?.closest("[data-touch-compact]")).not.toBeNull();
		expect(prioBtn?.className).toContain("max-md:h-7");
		expect(moveBtn?.className).toContain("max-md:size-7");

		// 4. ArtifactsPane header has data-touch-compact and uniform h-8 w-8 action controls
		const tab: WireArtifactTab = { id: "t1", kind: "md", label: "spec.md", path: "deliver/spec.md", url: "/api/artifacts/raw?path=deliver/spec.md" };
		act(() => {
			root.render(
				<ArtifactsPane
					issue={issue}
					issueId={issue.id}
					tabs={[tab]}
					activeTabId="t1"
					onToggleDominant={() => {}}
					onReturnToIssue={() => {}}
					onClose={() => {}}
					store={store}
				/>,
			);
		});
		const artHeader = container.querySelector<HTMLElement>("[data-artifacts-pane] header")!;
		expect(artHeader.hasAttribute("data-touch-compact")).toBe(true);
		expect(container.querySelector("[data-artifacts-open-tab]")?.className).toContain("h-8 w-8");
		expect(container.querySelector("[data-dominant-toggle]")?.className).toContain("h-8 w-8");
		expect(container.querySelector("[data-artifacts-close]")?.className).toContain("h-8 w-8");

		// 5. DesktopOnboardingModal uses --container-dialog token rather than max-w-3xl override, and Dialog omits w-full
		act(() => {
			root.render(
				<DesktopOnboardingModal
					open
					onClose={() => {}}
					bridge={{
						kind: "gateway",
						getOnboardingStatus: async () => ({ configured: false, onboardingCompleted: false, configuredRuntimeCount: 0 }),
					} as unknown as Parameters<typeof DesktopOnboardingModal>[0]["bridge"]}
				/>,
			);
		});
		const dlg = container.querySelector("dialog.leaf-dialog")!;
		expect(dlg.className).toContain("[--container-dialog:40rem]");
		expect(dlg.className).not.toContain("max-w-3xl");
		expect(dlg.className.split(/\s+/)).not.toContain("w-full");
	});

	it("keeps popover Escape local and verifies drawer focus, independent stops and accessible settings", async () => {
		const store = new SyncStore();
		const issue = makeIssue("I4131", "A11y and Esc layering", { hasArtifacts: true, artifactCount: 1 });
		store.hydrate(makeBootstrap({ openIssues: [issue] }));

		// Dismissing a menu takes precedence over leaving fullscreen.
		let openArtifactFn: ((tab: WireArtifactTab) => void) | null = null;
		act(() => {
			root.render(
				<WorkbenchShell
					store={store}
					viewportWidth={1440}
					selectedIssueId="I4131"
					issueDetailPanel={(ctx) => {
						openArtifactFn = ctx.openArtifactTab;
						return <IssueHeaderBar isModal={false} issueId={issue.id} backLabel="" effectiveIssue={issue}
							stateMeta={classifyIssue(issue)} store={store} />;
					}}
					artifactsPanel={<div>Artifacts</div>}
					chatPanel={<div>Chat</div>}
				/>,
			);
		});
		act(() => { openArtifactFn?.({ id: "art-1", kind: "md", label: "doc.md", path: "deliver/doc.md" }); });
		const shell = container.querySelector<HTMLElement>("[data-workbench-shell]")!;
		act(() => { shell.querySelector<HTMLButtonElement>('[data-tab-id="issue"]')!.click(); });
		act(() => { shell.querySelector<HTMLButtonElement>("[data-stage-fullscreen-toggle]")!.click(); });
		expect(shell.dataset.chatMode).toBe("collapsed");
		act(() => { container.querySelector<HTMLButtonElement>("[data-issue-more-trigger]")!.click(); });
		expect(document.body.querySelector("[data-issue-more-menu]")).not.toBeNull();
		act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
		expect(document.body.querySelector("[data-issue-more-menu]")).toBeNull();
		expect(shell.dataset.chatMode).toBe("collapsed");
		expect(shell.querySelector('[data-tab-id="art-1"]')).not.toBeNull();

		// 3. CollaborationDrawer traps Tab, restores focus when conditionally unmounted, and tracks concurrent stops independently
		const resolvers = new Map<string, () => void>();
		const onStopActor = vi.fn((actor: WireActor) => new Promise<void>((resolve) => { resolvers.set(actor.id, resolve); }));
		const actors = [makeActor("w1", "Worker 1"), makeActor("w2", "Worker 2")];
		function DrawerHarness() {
			const [open, setOpen] = useState(false);
			return (
				<div>
					<button type="button" data-drawer-trigger="" onClick={() => setOpen(true)}>Open Drawer</button>
					{open && <CollaborationDrawer open actors={actors} onClose={() => setOpen(false)} onStopActor={onStopActor} />}
				</div>
			);
		}
		act(() => { root.render(<DrawerHarness />); });
		const drawerTrigger = container.querySelector<HTMLButtonElement>("[data-drawer-trigger]")!;
		drawerTrigger.focus();
		act(() => { drawerTrigger.click(); });
		const drawerEl = container.querySelector<HTMLElement>("[data-collaboration-drawer]")!;
		const stop1 = container.querySelector<HTMLButtonElement>('[data-stop-actor="w1"]')!;
		const stop2 = container.querySelector<HTMLButtonElement>('[data-stop-actor="w2"]')!;
		act(() => { stop1.click(); });
		act(() => { stop2.click(); });
		expect(stop1.disabled).toBe(true);
		expect(stop2.disabled).toBe(true);
		expect(stop1.textContent).toContain("停止中…");
		expect(stop2.textContent).toContain("停止中…");

		// Finish w1 first: w2 must remain busy/disabled
		await act(async () => { resolvers.get("w1")?.(); await Promise.resolve(); });
		expect(container.querySelector('[data-stop-actor="w1"]')).toBeNull();
		const stop2After = container.querySelector<HTMLButtonElement>('[data-stop-actor="w2"]')!;
		expect(stop2After.disabled).toBe(true);
		expect(stop2After.textContent).toContain("停止中…");

		// Tab from last focusable element wraps inside drawer
		stop2After.focus();
		act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })); });
		expect(drawerEl.contains(document.activeElement)).toBe(true);

		// Escape closes and restores focus to trigger
		act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
		expect(document.activeElement).toBe(drawerTrigger);

		// 4. Conditionally-unmounted native dialogs restore focus on Escape
		const fakeBridge = {
			kind: "gateway",
			getOnboardingStatus: async () => ({ configured: false, onboardingCompleted: false, configuredRuntimeCount: 0 }),
		} as unknown as Parameters<typeof DesktopOnboardingModal>[0]["bridge"];
		function ConditionalDialogsHarness() {
			const [pal, setPal] = useState(false);
			const [onb, setOnb] = useState(false);
			return (
				<div>
					<button type="button" data-pal-trigger="" onClick={() => setPal(true)}>Palette</button>
					<button type="button" data-onb-trigger="" onClick={() => setOnb(true)}>Onboarding</button>
					{pal && <CommandPalette open onClose={() => setPal(false)} store={store} />}
					{onb && <DesktopOnboardingModal open onClose={() => setOnb(false)} bridge={fakeBridge} />}
				</div>
			);
		}
		act(() => { root.render(<ConditionalDialogsHarness />); });
		const palTrigger = container.querySelector<HTMLButtonElement>("[data-pal-trigger]")!;
		palTrigger.focus();
		act(() => { palTrigger.click(); });
		const palInput = container.querySelector<HTMLInputElement>("[data-command-palette] input")!;
		act(() => { palInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
		expect(document.activeElement).toBe(palTrigger);

		const onbTrigger = container.querySelector<HTMLButtonElement>("[data-onb-trigger]")!;
		onbTrigger.focus();
		act(() => { onbTrigger.click(); });
		const onbDialog = container.querySelector<HTMLDialogElement>("dialog.leaf-dialog")!;
		act(() => { onbDialog.dispatchEvent(new Event("cancel", { cancelable: true })); });
		expect(document.activeElement).toBe(onbTrigger);

		// 5. SettingsPage switches have accessible names
		const mockFetch = vi.fn(async () => jsonRes({ settings: {}, providers: [] })) as unknown as typeof fetch;
		act(() => { root.render(<SettingsPage skin="estuary" theme="light" fontSize="md" spendWindow="24h" fetchImpl={mockFetch} />); });
		await flush();
		const toastSwitch = container.querySelector<HTMLButtonElement>('[data-pref-switch="toastNotify"]')!;
		const cmdKSwitch = container.querySelector<HTMLButtonElement>('[data-pref-switch="cmdKShortcut"]')!;
		expect(toastSwitch.getAttribute("aria-label")?.trim().length).toBeGreaterThan(0);
		expect(cmdKSwitch.getAttribute("aria-label")?.trim().length).toBeGreaterThan(0);
	});

	it("SyncStore removes retired overview_blocks sync layer and safely ignores legacy overviewBlock actions", () => {
		const store = new SyncStore();
		expect("overviewBlocks" in store).toBe(false);
		expect("getOverviewBlocks" in store).toBe(false);
		store.hydrate(makeBootstrap({ seq: 5 }));
		const legacyAction = { seq: 6, op: "upsert", entityType: "overviewBlock", entityId: "blk-1", payload: { id: "blk-1" } } as unknown as SyncAction;
		expect(store.applyBatch([legacyAction])).toBe(1);
		expect(store.appliedSeq).toBe(6);
	});
});
