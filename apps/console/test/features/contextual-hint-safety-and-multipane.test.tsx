// @vitest-environment jsdom
import { act, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getHintScopeKey, setHintScopeKey } from "@/core/state/hint-scope.ts";
import { readingSessions } from "@/core/state/reading-memory.ts";
import { publishActiveRuntimeConfig, resetActiveRuntimeCacheForTest } from "@/data/runtime-config.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { AutopilotControl, AutopilotProvider } from "@/features/workbench/AutopilotControl.tsx";
import { InboxRail, WorkbenchShell } from "@/features/workbench/index.ts";
import { ContextualHint, discoveryDone, markHintDone, setHintsEnabled } from "@/ui/ContextualHint.tsx";
import { CollaborationDrawer } from "@/ui/feedback/CollaborationDrawer.tsx";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { findStyleRule, loadConsoleCss, mediaStyleRules, mountStylesheet } from "../helpers/cssom.ts";
import { flushLazy, flushMicrotasks } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue } from "../helpers/fixtures.ts";
import { makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

const NOW = Date.UTC(2026, 11, 22, 15, 0, 0);

function makeRect(x: number, y: number, width: number, height: number): DOMRect {
	return { x, y, left: x, top: y, right: x + width, bottom: y + height, width, height, toJSON: () => ({}) } as DOMRect;
}

describe("Console ContextualHint safety, zero-rect bailout, copy truthfulness & narrow/landscape layout", () => {
	let dom: DomHarness;
	let styleEl: HTMLStyleElement | null = null;

	beforeEach(() => {
		localStorage.clear();
		setHintScopeKey();
		resetActiveRuntimeCacheForTest();
		readingSessions.clear();
		dom = createDomHarness();
	});

	afterEach(() => {
		dom.unmount();
		styleEl?.remove();
		styleEl = null;
		localStorage.clear();
		setHintScopeKey();
		resetActiveRuntimeCacheForTest();
		readingSessions.clear();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it(
		"removes pointer-events-none click-through on ContextualHint popovers and suppresses hints " +
			"when CollaborationDrawer opens",
		async () => {
		const store = new SyncStore();
		const worker = { id: "del-worker-1", name: "Worker 1", kind: "worker" as const,
			status: "running" as const, updatedAt: NOW };
		store.hydrate(makeBootstrap({
			actors: [{ id: "agent1", name: "Leaf", kind: "root", status: "idle", updatedAt: NOW,
				workDir: "/work/repo" }, worker],
		}));
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) =>
			String(input).includes("/api/settings")
				? jsonRes({ ok: true, settings: { rootRuntime: "codex-cli", "model.root": "codex-cli/gpt-5" } })
				: jsonRes({ ok: true, agents: [worker] }),
		) as unknown as typeof fetch;
		const onStopActor = vi.fn(async () => {});

		dom.render(
			<WorkbenchShell
				viewportWidth={360}
				compactPane="chat"
				store={store}
				onStopActor={onStopActor}
				chatPanel={(ctx) => (
					<ChatPane
						store={store}
						messages={[]}
						mobileMode
						title="主对话"
						headerTrailing={ctx.collaborationTrigger}
						onOpenSettings={() => {}}
						fetchImpl={fetchImpl}
					/>
				)}
			/>,
		);
		await flushMicrotasks();

		// "workers" has higher priority than "workspace"; verify neither uses pointer-events-none and both use z-30
		const workersHint = document.body.querySelector<HTMLElement>('[data-contextual-hint="workers"]');
		expect(workersHint).not.toBeNull();
		expect(workersHint!.className).not.toContain("pointer-events-none");
		expect(workersHint!.className).toContain("z-30");
		expect(workersHint!.textContent).not.toContain("只读并行深挖");

		act(() => { markHintDone("workers"); });
		const wsHint = document.body.querySelector<HTMLElement>('[data-contextual-hint="workspace"]');
		expect(wsHint).not.toBeNull();
		expect(wsHint!.className).not.toContain("pointer-events-none");
		expect(wsHint!.className).toContain("z-30");
		expect(wsHint!.textContent).not.toContain("~/LeafAgent");
		expect(wsHint!.textContent).not.toContain("只读扫描");

		// Tapping collaboration trigger opens CollaborationDrawer and suppresses floating hints so stop cannot be
		// clicked through
		await import("@/features/workbench/WorkbenchCollaborationDrawer.tsx");
		const trigger = dom.container.querySelector<HTMLButtonElement>("[data-collaboration-trigger]")!;
		await act(async () => {
			trigger.click();
			await flushMicrotasks();
		});
		expect(dom.container.querySelector('[data-stop-actor="del-worker-1"]')).not.toBeNull();
		expect(document.body.querySelector("[data-contextual-hint]")).toBeNull();
		expect(onStopActor).not.toHaveBeenCalled();

		// Standalone CollaborationDrawer also suppresses role="status" PortalPopover
		act(() => setHintsEnabled("reset"));
		function StandaloneHarness() {
			const ref = useRef<HTMLButtonElement>(null);
			return (
				<div>
					<button ref={ref} type="button">Anchor</button>
					<ContextualHint kind="workspace" anchorRef={ref} title="当前模型与工作区">提示正文</ContextualHint>
					<CollaborationDrawer open actors={[worker]} onClose={() => {}} onStopActor={onStopActor} />
				</div>
			);
		}
		dom.render(<StandaloneHarness />);
		expect(document.body.querySelector('[data-contextual-hint="workspace"]')).toBeNull();
	});

	it("keeps the workspace hint clear of the folded rail without shifting it vertically", () => {
		function Workspace() {
			const ref = useRef<HTMLButtonElement>(null);
			return <>
				<button ref={el => {
					ref.current = el;
					if (el) el.getBoundingClientRect = () => makeRect(100, 10, 128, 28);
				}}>Model</button>
				<ContextualHint kind="workspace" anchorRef={ref} title="当前模型与工作区" />
			</>;
		}
		dom.render(<Workspace />);
		const hint = document.querySelector<HTMLElement>('[data-contextual-hint="workspace"]')!;
		expect(hint.style.left).toBe("64px");
		expect(hint.style.top).toBe("48px");
	});

	it(
		"bails out cleanly when anchor has zero bounding rect and hides InboxRail pending hint on mobile /issue/I... detail",
		() => {
		let zero = true;
		function ZeroRectHarness() {
			const ref = useRef<HTMLButtonElement>(null);
			return (
				<div>
					<button
						ref={(el) => {
							ref.current = el;
							if (el) el.getBoundingClientRect = () => (zero ? makeRect(0, 0, 0, 0) : makeRect(24, 48, 120, 32));
						}}
						type="button"
						data-zero-anchor=""
					>
						Target
					</button>
					<ContextualHint kind="pending" anchorRef={ref} title="有工单等你拍板">点开标记「待拍板」的工单查看进展，回复决定后助手会继续推进。</ContextualHint>
				</div>
			);
		}

		dom.render(<ZeroRectHarness />);
		expect(document.body.querySelector('[data-contextual-hint="pending"]')).toBeNull();
		expect(dom.container.querySelector("[data-zero-anchor]")?.hasAttribute("data-spotlight")).toBe(false);

		// Once layout gives the anchor real geometry, resize reveals and positions the popover cleanly
		zero = false;
		act(() => { window.dispatchEvent(new Event("resize")); });
		const pop = document.body.querySelector<HTMLElement>('[data-contextual-hint="pending"]');
		expect(pop).not.toBeNull();
		expect(pop!.style.top).not.toBe("10px");

		// Mobile direct /issue/ view keeps hidden InboxRail out of HintScope so pending hint never covers mobile issue header
		act(() => setHintsEnabled("reset"));
		const store = new SyncStore();
		const issue = makeIssue({ id: "I3504", title: "移动端直开详情", status: "doing" });
		store.hydrate(makeBootstrap({ openIssues: [issue] }));
		seedOwnerRail(store, {
			pending: [makeOwnerRailItem({ id: "I3501", title: "另一张待拍板单", attentionKind: "needs_reply", openRequestCount: 1 })],
		});
		dom.render(
			<WorkbenchShell
				viewportWidth={390}
				selectedIssueId="I3504"
				compactPane="main"
				store={store}
				issueDetailPanel={<div data-mobile-issue-detail="">详情</div>}
				chatPanel={<div data-mobile-issue-chat="">对话</div>}
			/>,
		);
		expect(dom.container.querySelector("[data-mobile-issue-detail]")).not.toBeNull();
		expect(document.body.querySelector('[data-contextual-hint="pending"]')).toBeNull();
	});

	it(
		"dismisses floating ContextualHint via Escape (without unwinding split preview or stealing " +
			"textarea focus), outside click (without double-dismissing next hint), and resets scanned on " +
			"setHintsEnabled('reset')",
		() => {
		const store = new SyncStore();
		const issue = makeIssue({ id: "I5178", title: "分栏与提示", status: "todo", hasArtifacts: true, artifactCount: 1 });
		store.hydrate(makeBootstrap({
			openIssues: [issue],
			actors: [
				{ id: "agent1", name: "Leaf", kind: "root", status: "idle", updatedAt: NOW },
				{ id: "w1", name: "Worker", kind: "worker", status: "running", updatedAt: NOW },
			],
			recentMessages: [{ id: "m1", seq: 1, threadId: "main", senderId: "agent1", role: "assistant",
				text: "请确认 [[I5178]]", createdAt: NOW }],
		}));
		seedOwnerRail(store, { pending: [] });

		dom.render(
			<WorkbenchShell
				viewportWidth={1440}
				store={store}
				onOpenKanban={() => {}}
				standaloneMainChatPanel={(ctx) => (
					<div>
						{ctx.collaborationTrigger}
						<textarea data-test-composer="" />
						<button type="button" data-outside-btn="">空白区动作</button>
					</div>
				)}
			/>,
		);

		// Highest eligible hint is "workers", followed by "kanban"
		expect(document.body.querySelector('[data-contextual-hint="workers"]')).not.toBeNull();
		const composer = dom.container.querySelector<HTMLTextAreaElement>("[data-test-composer]")!;
		composer.focus();
		expect(document.activeElement).toBe(composer);

		// Escape dismisses "workers" first, keeps focus in textarea, and reveals "kanban"
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		expect(document.activeElement).toBe(composer);
		expect(document.body.querySelector('[data-contextual-hint="workers"]')).toBeNull();
		expect(document.body.querySelector('[data-contextual-hint="kanban"]')).not.toBeNull();

		// A real mouse click (mousedown -> click) outside dismisses "kanban" once without wiping out a subsequent hint
		act(() => setHintsEnabled("reset"));
		expect(document.body.querySelector('[data-contextual-hint="workers"]')).not.toBeNull();
		const outsideBtn = dom.container.querySelector<HTMLButtonElement>("[data-outside-btn]")!;
		act(() => {
			outsideBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
			outsideBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
		});
		expect(document.body.querySelector('[data-contextual-hint="workers"]')).toBeNull();
		expect(document.body.querySelector('[data-contextual-hint="kanban"]')).not.toBeNull();

		// Clicking inside an open native <dialog open> does not dismiss background hints
		const dlg = document.body.appendChild(document.createElement("dialog"));
		dlg.setAttribute("open", "");
		const dlgBtn = dlg.appendChild(document.createElement("button"));
		act(() => dlgBtn.click());
		expect(document.body.querySelector('[data-contextual-hint="kanban"]')).not.toBeNull();
		dlg.remove();

		// Outside click dismisses "kanban"
		act(() => outsideBtn.click());
		expect(document.body.querySelector('[data-contextual-hint="kanban"]')).toBeNull();

		// Reset clears "scanned" too
		act(() => { markHintDone("scanned"); });
		expect(discoveryDone()).toBe(true);
		act(() => { setHintsEnabled("reset"); });
		expect(discoveryDone()).toBe(false);
	});

	it("keeps all trimmed ContextualHint & InboxRail empty-state copy concise and free of contradictory claims", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [makeIssue({ id: "I1", title: "任务", status: "todo" })] }));
		seedOwnerRail(store, { pending: [] });

		dom.render(<KanbanBoard store={store} />);
		const boardHint = dom.container.querySelector<HTMLElement>('[data-contextual-hint="board"]');
		expect(boardHint?.textContent).toContain("这里汇总全部工单进展；卡片可直接拖动换列，点优先级可随时插队。");
		expect(boardHint?.textContent).not.toContain("左侧");

		dom.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} />);
		expect(dom.container.textContent).toContain("暂无待处理工单");
		expect(dom.container.textContent).toContain("需你拍板或查阅进展的工单会汇总于此。");
		expect(dom.container.textContent).not.toContain("刷屏打扰");

		act(() => {
			seedOwnerRail(store, { pending: [makeOwnerRailItem({ id: "I1", attentionKind: "needs_reply",
				openRequestCount: 1 })] });
		});
		const pendingHint = document.body.querySelector<HTMLElement>('[data-contextual-hint="pending"]');
		expect(pendingHint?.textContent).toContain("有工单等你拍板");
		expect(pendingHint?.textContent).not.toContain("按推荐办");
	});

	it("compacts collapsed InboxRail rhythm and enforces >=112px list track on short landscape viewports (<=480px height)",
		() => {
		styleEl = mountStylesheet(loadConsoleCss("base.css"));
		const shortRules = mediaStyleRules(styleEl, "max-height:480px");
		const railRule = findStyleRule(shortRules, ".inbox-rail");
		const collapsedRule = findStyleRule(shortRules, '.inbox-rail[data-inbox-collapsed="true"]');
		const footRule = findStyleRule(shortRules, '.inbox-rail[data-inbox-collapsed="true"] .sb-foot');

		expect(railRule?.style.getPropertyValue("--rail-list").trim()).toBe("minmax(112px, 1fr)");
		expect(railRule?.style.overflowY).toBe("auto");
		expect(collapsedRule?.style.getPropertyValue("--rail-head")).toBe("");
		expect(collapsedRule?.style.getPropertyValue("--rail-list")).toContain("112px + 2 * var(--rail-divider)");
		expect(collapsedRule?.style.getPropertyValue("--rail-hit").trim()).toBe("32px");
		expect(footRule?.style.gridAutoRows).toBe("40px");
		const tiny = mediaStyleRules(styleEl, "max-height:361px");
		expect(findStyleRule(tiny, '.inbox-rail[data-inbox-collapsed="true"]')?.style.getPropertyValue("--rail-list").trim())
			.toBe("minmax(112px, 1fr)");

		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		seedOwnerRail(store, {
			pending: ["I1", "I2", "I3"].map((id) => makeOwnerRailItem({ id, title: `工单 ${id}`, attentionKind: "needs_reply" })),
		});
		dom.render(<InboxRail collapsed selectedIssueId={null} onSelectIssue={() => {}} store={store} />);
		expect(dom.container.querySelectorAll('[data-inbox-strip-item]')).toHaveLength(3);
	});

	it("keeps preview tabs within the center column and wraps deliverable card actions", () => {
		localStorage.setItem("leaf.pref.artifactRatio", "0.75");
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [makeIssue({ id: "I3501", title: "三栏裁切回归" })] }));
		seedOwnerRail(store);
		let openTab: (() => void) | null = null;
		const renderShell = (vw: number) =>
			dom.render(
				<WorkbenchShell
					viewportWidth={vw}
					selectedIssueId="I3501"
					store={store}
					issueDetailPanel={(ctx) => {
						openTab = () => ctx.openArtifactTab({ id: "t-html", kind: "html", label: "report.html",
							path: "deliverables/I3501/report.html" });
						return <MarkdownView issueId="I3501" activeArtifactTarget="deliverables/I3501/report.html"
							source="![[deliverables/I3501/report.html|可视化报告]]" />;
					}}
					artifactsPanel={<div data-art="" />}
					chatPanel={<div data-chat="" />}
				/>,
			);

		renderShell(1200);
		act(() => openTab?.());
		const shell = () => dom.container.querySelector<HTMLElement>("[data-workbench-shell]")!;
		expect(shell().style.gridTemplateColumns).toBe("272px minmax(0px, 1fr) 360px");
		expect(shell().querySelectorAll("[data-workspace-pane]")).toHaveLength(1);
		// Embedded deliverable card actions allow flex-wrap so '新标签页打开' never clips in narrow issue columns
		const card = dom.container.querySelector<HTMLElement>('[data-ref-embed-card="deliverables/I3501/report.html"]')!;
		const actions = card.querySelector<HTMLElement>("[data-ref-embed-actions]")!;
		expect(actions.className.split(/\s+/)).toEqual(expect.arrayContaining(["flex", "flex-wrap",
			"max-w-full", "min-w-0"]));
		expect(actions.querySelector('[data-ref-action="open-pane"]')?.textContent).toContain("预览中");
		expect(actions.querySelector('[data-ref-action="open-tab"]')?.textContent).toContain("新标签页打开");

		renderShell(1440);
		expect(shell().style.gridTemplateColumns).toBe("272px minmax(0px, 1fr) 360px");
		expect(localStorage.getItem("leaf.pref.artifactRatio")).toBe("0.75");
	});

	it("isolates ContextualHint dismissal per dbEpoch scope key and syncs scope on SyncStore hydrate/reset", () => {
		function ScopedHint() {
			const ref = useRef<HTMLButtonElement>(null);
			return (
				<>
					<button
						ref={(el) => {
							ref.current = el;
							if (el) el.getBoundingClientRect = () => makeRect(24, 48, 100, 28);
						}}
						type="button"
					>
						Target
					</button>
					<ContextualHint kind="workspace" anchorRef={ref} title="范围隔离提示">内容</ContextualHint>
				</>
			);
		}

		const store = new SyncStore();
		store.hydrate(makeBootstrap({ dbEpoch: "epoch-p01" }));
		expect(getHintScopeKey()).toBe("epoch-p01");

		dom.render(<ScopedHint />);
		expect(document.body.querySelector('[data-contextual-hint="workspace"]')).not.toBeNull();

		act(() => { markHintDone("workspace"); });
		expect(localStorage.getItem("leaf.hint.epoch-p01.workspace.v1")).toBe("1");
		expect(document.body.querySelector('[data-contextual-hint="workspace"]')).toBeNull();

		// Switching to another instance dbEpoch on the same browser localStorage restores the hint independently
		act(() => { setHintScopeKey("epoch-p02"); });
		expect(getHintScopeKey()).toBe("epoch-p02");
		expect(document.body.querySelector('[data-contextual-hint="workspace"]')).not.toBeNull();

		act(() => { markHintDone("workspace"); });
		expect(localStorage.getItem("leaf.hint.epoch-p02.workspace.v1")).toBe("1");
		expect(document.body.querySelector('[data-contextual-hint="workspace"]')).toBeNull();

		// Hydrating a fresh dbEpoch via SyncStore updates the scope key and reveals hints again
		act(() => { store.hydrate(makeBootstrap({ dbEpoch: "epoch-p03" })); });
		expect(getHintScopeKey()).toBe("epoch-p03");
		expect(document.body.querySelector('[data-contextual-hint="workspace"]')).not.toBeNull();

		// Resetting SyncStore clears the scope key back to unscoped
		act(() => { store.reset(); });
		expect(getHintScopeKey()).toBe("");
	});

	it("waits for a scoped empty hosted chat, then tours real controls independently of disabled hints", async () => {
		localStorage.setItem("leaf.hint.disabled.v1", "1");
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ onboardingDone: true }));
		seedOwnerRail(store, { pending: [] });
		act(() => publishActiveRuntimeConfig({ managedRuntime: true, configured: true, rootRuntime: "api", projectRuntime: "api" }));
		const fetchImpl = vi.fn(async () => jsonRes({ ok: true, mode: "daily", allowDiscovery: false })) as unknown as typeof fetch;
		vi.stubGlobal("fetch", fetchImpl);
		dom.render(
			<AutopilotProvider store={store}>
				<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} fetchImpl={fetchImpl} />
				<AutopilotControl />
				<ChatPane store={store} messages={[]} />
			</AutopilotProvider>,
		);
		await flushLazy(() => Boolean(dom.container.querySelector("[data-managed-runtime-welcome]")));
		const tour = () => document.querySelector<HTMLDialogElement>("[data-managed-onboarding-tour]");
		const ring = () => tour()!.querySelector<HTMLElement>("[data-managed-tour-cutout]")!;
		const click = (label: string) => act(() => [...tour()!.querySelectorAll("button")].find(b => b.textContent === label)!.click());
		const check = (progress: string, title: string) => {
			expect(tour()?.textContent).toContain(progress);
			expect(tour()?.querySelector("h3")?.textContent).toBe(title);
			expect(ring().hidden).toBe(false);
		};
		expect(tour()).toBeNull();
		const anchor = (selector: string) => dom.container.querySelector<HTMLElement>(selector)!;
		anchor('[data-unified-composer="main"]').getBoundingClientRect = () => makeRect(200, 620, 600, 100);
		anchor('[data-inbox-tab="pending"]').getBoundingClientRect = () => makeRect(24, 100, 68, 32);
		anchor("[data-autopilot-trigger]").getBoundingClientRect = () => makeRect(800, 16, 120, 32);
		act(() => { setHintScopeKey("epoch-p01"); });
		expect(tour()?.getAttribute("aria-modal")).toBe("true");
		expect(tour()?.parentElement).toBe(document.body);
		act(() => tour()!.click());
		check("1 / 3", "多件事直接连着交代");
		expect(ring().style.top).toBe("613px");
		click("下一步");
		check("2 / 3", "出结果或要拍板，都会收进「待处理」");
		expect(ring().style.left).toBe("17px");
		click("下一步");
		check("3 / 3", "积攒了多条待办，点「主动推进」自动清完");
		expect(ring().style.left).toBe("793px");
		click("上一步");
		check("2 / 3", "出结果或要拍板，都会收进「待处理」");
		click("下一步");
		click("开始使用");
		expect(tour()).toBeNull();
		expect(localStorage.getItem("leaf.managed_tour.epoch-p01.v1")).toBe("1");
		expect(localStorage.getItem("leaf.managed_tour.epoch-p02.v1")).toBeNull();
		act(() => { setHintScopeKey("epoch-p02"); });
		check("1 / 3", "多件事直接连着交代");
		click("跳过引导");
		expect(localStorage.getItem("leaf.managed_tour.epoch-p02.v1")).toBe("1");
		act(() => { setHintScopeKey("epoch-p01"); });
		expect(tour()).toBeNull();
		const replay = anchor("[data-managed-tour-replay]");
		expect(replay.textContent).toBe("查看功能引导");
		act(() => replay.click());
		check("1 / 3", "多件事直接连着交代");
		act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
		expect(tour()).toBeNull();
		expect(localStorage.getItem("leaf.hint.disabled.v1")).toBe("1");
	});
});
