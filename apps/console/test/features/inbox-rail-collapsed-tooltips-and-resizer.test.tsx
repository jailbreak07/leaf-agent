// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WireMessage } from "@/core/protocol/types.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { useAppRouter } from "@/app/use-app-router.ts";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { jsonRes, makeBootstrap, makeIssue, makeStore } from "../helpers/fixtures.ts";
import { makeOwnerRail, makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";
import { readingSessions } from "@/core/state/reading-memory.ts";
import { markIssueRead } from "@/data/issue-approval.ts";
import { OWNER_RAIL_PATH } from "@/data/owner-rail.ts";
import { prefetchIssueDetail, issueDetailCacheKey, issueDetailPath } from "@/data/issue-feeds.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { WorkbenchShell } from "@/features/workbench/WorkbenchShell.tsx";

describe("Collapsed 56px InboxRail icon strip and dividers", () => {
	function RouterProbe() {
		const { location } = useAppRouter();
		return <div data-router-tab={location.tab} data-router-path={location.artifactPath ?? ""}
			data-router-issue={location.artifactIssueId ?? ""} />;
	}

	describe("56px collapsed InboxRail renders clean icon strip & solid divider", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
		});

		it("shows visible priority codes alongside status for active rows and keeps tooltips clear of the rail", () => {
			const store = makeStore();
			seedOwnerRail(store, { pending: [
				makeOwnerRailItem({ id: "I12", attentionKind: "needs_reply", isUnread: true }),
				makeOwnerRailItem({ id: "I13", status: "done", isUnread: true }),
			], recent: [
				makeOwnerRailItem({ id: "I10", title: "Alpha", priority: 0, starred: true }),
				makeOwnerRailItem({ id: "I11", title: "Another", priority: 1 }),
			] });
			const render = (collapsed: boolean) => act(() => root.render(
				<InboxRail selectedIssueId={null} onSelectIssue={vi.fn()} collapsed={collapsed} store={store} />,
			));
			const row = (id: string) => container.querySelector<HTMLButtonElement>(`[data-inbox-item="${id}"]`)!;
			render(true);
			for (const [id, priority] of [["I10", "P0"], ["I11", "P1"], ["I12", "P2"]] as const) {
				expect(row(id).getAttribute("aria-label")).toContain(priority);
				expect(row(id).querySelector("[data-priority]")?.textContent).toBe(priority);
			}
			expect(row("I13").querySelector("[data-priority]")).toBeNull();
			expect(row("I10").querySelector("svg.lucide-bookmark.text-warn-ink")).not.toBeNull();
			expect(row("I11").querySelector('svg[data-issue-glyph="todo"]')).not.toBeNull();
			expect(row("I12").querySelector('svg[data-issue-glyph="decision"].text-warn-ink')).not.toBeNull();
			expect(row("I12").querySelector("[data-inbox-unread-dot]")).not.toBeNull();
			expect(row("I13").querySelector('svg[data-issue-glyph="done"]')).not.toBeNull();
			for (const id of ["I10", "I11"]) expect(row(id).className).not.toMatch(/rounded-full|ring-/);
			row("I10").getBoundingClientRect = () => new DOMRect(7, 12, 34, 34);
			act(() => row("I10").focus());
			const tip = document.querySelector<HTMLElement>("[data-rail-tooltip]")!;
			expect(parseInt(tip.style.left)).toBeGreaterThanOrEqual(62);
			expect(parseInt(tip.style.top)).toBe(8);
			render(false);
			for (const el of [row("I10").querySelector('[aria-label="已标记"]'), row("I10").querySelector("span.ml-auto")]) {
				expect(el?.classList.contains("group-hover:opacity-0")).toBe(true);
				expect(el?.classList.contains("group-focus-within:opacity-0")).toBe(true);
			}
		});

		it("keeps the decision glyph and distinguishes every priority without a tooltip", () => {
			const store = makeStore();
			const pending = [0, 1, 2, 3].map(priority => makeOwnerRailItem({
				id: `decision-${priority}`, priority, attentionKind: "needs_reply", starred: priority === 1,
			}));
			seedOwnerRail(store, { pending });
			act(() => root.render(<InboxRail selectedIssueId={null} onSelectIssue={vi.fn()} collapsed store={store} />));
			for (const { id, priority } of pending) {
				const item = container.querySelector(`[data-inbox-strip-item="${id}"]`)!;
				expect(item.querySelector('[data-issue-glyph="decision"]')).not.toBeNull();
				expect(item.querySelector("[data-priority]:not(.sr-only)")?.textContent).toBe(`P${priority}`);
			}
		});

		it("tracks keyboard focus through rail scrolling and dismisses hover on scroll", () => {
			const store = makeStore();
			seedOwnerRail(store, { recent: [
				makeOwnerRailItem({ id: "I1", title: "Alpha" }),
				makeOwnerRailItem({ id: "I2", title: "Beta", status: "done" }),
			] });
			act(() => root.render(<InboxRail selectedIssueId={null} onSelectIssue={vi.fn()} collapsed store={store} />));
			const rows = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-inbox-item]"));
			const list = rows[0]!.closest('[role="listbox"]')!;
			const tip = () => document.querySelector<HTMLElement>("[data-rail-tooltip]");
			let y = 200;
			for (const row of rows) row.getBoundingClientRect = () => new DOMRect(7, y, 34, 34);
			act(() => rows[0]!.focus());
			for (const [key, index] of [["End", 1], ["Home", 0], ["ArrowDown", 1], ["ArrowUp", 0]] as const) {
				act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
				const row = rows[index]!;
				expect(document.activeElement).toBe(row);
				const panel = tip()!;
				panel.getBoundingClientRect = () => new DOMRect(62, 0, 120, 50);
				y = index ? 360 : 160;
				act(() => {
					rows[1 - index]!.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
					list.dispatchEvent(new Event("scroll"));
				});
				expect(tip()).toBe(panel);
				expect(panel.style.top).toBe(`${y - 8}px`);
				expect(panel.textContent).toContain(index ? "Beta" : "Alpha");
				expect(panel.textContent).toContain(index ? "已完成" : "待办");
				expect(row.getAttribute("aria-describedby")).toBe(panel.id);
			}
			act(() => { rows[1]!.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" })); });
			expect(tip()?.textContent).toContain("Beta");
			act(() => { list.dispatchEvent(new WheelEvent("wheel")); });
			expect(tip()).toBeNull();
			act(() => { rows[1]!.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })); });
			expect(tip()?.textContent).toContain("Beta");
			act(() => { list.dispatchEvent(new Event("scroll")); });
			expect(tip()).toBeNull();
		});

		it("omits any batch-read button even with multiple unread FYI pending items while preserving single-issue read", async () => {
			const store = makeStore();
			const pending = Array.from({ length: 4 }, (_, i) => makeOwnerRailItem({ id: "I" + (i + 1), latestVisibleSeq: 20 + i, isUnread: true }));
			pending.push(makeOwnerRailItem({ id: "review", attentionKind: "needs_reply", isUnread: true }));
			seedOwnerRail(store, { pending });
			const reads: string[] = [], refreshes: number[] = [];
			const fetchImpl: typeof fetch = async (input) => {
				const path = String(input);
				if (path.endsWith(OWNER_RAIL_PATH)) { refreshes.push(reads.length); return jsonRes(makeOwnerRail({ pending })); }
				if (path.endsWith("/read")) reads.push(path);
				return jsonRes({});
			};
			await act(async () => root.render(<InboxRail selectedIssueId={null} onSelectIssue={vi.fn()} store={store} fetchImpl={fetchImpl} />));
			expect([...container.querySelectorAll("button")].some(el => el.textContent?.includes("已阅新进展"))).toBe(false);
			const rowReadBtn = container.querySelector<HTMLButtonElement>('button[aria-label="标为已读 (E)"]')!;
			expect(rowReadBtn).not.toBeNull();
			await act(async () => rowReadBtn.click());
			expect(reads).toEqual(["/api/issues/I1/read"]);
			expect(refreshes).toEqual([1]);
			await act(async () => markIssueRead(pending[1]!.id, { lastReadSeq: 21 }, { store, fetchImpl }));
			expect(reads).toEqual(["/api/issues/I1/read", "/api/issues/I2/read"]);
			expect(refreshes).toEqual([1, 2]);
		});

		it.each([true, false])("keeps top-level unread state while collapsed mode shows unread issues (collapsed=%s)", (collapsed) => {
			const store = new SyncStore();
			const now = Date.now();
			const question: WireMessage = {
				id: "inbox:10", seq: 10, threadId: "main", senderId: "user", role: "user",
				text: "进展如何？", createdAt: now, receipt: { deliveredAt: now },
			};
			store.hydrate(makeBootstrap({
				dbEpoch: `rail-${collapsed}`,
				actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "running", updatedAt: now }],
				recentMessages: [question],
			}));
			seedOwnerRail(store, { pending: [makeOwnerRailItem({ id: "I101", isUnread: true })] });
			const render = (selectedIssueId: string | null) => act(() => root.render(
				<InboxRail selectedIssueId={selectedIssueId} onSelectIssue={vi.fn()} collapsed={collapsed} store={store} />,
			));
			const main = () => container.querySelector<HTMLButtonElement>("[data-inbox-main-chat]")!;
			const dots = () => main().querySelectorAll(".rounded-pill");
			const receive = (payload: WireMessage & { seq: number }) => act(() => {
				store.applyAction({ seq: payload.seq, op: "upsert", entityType: "message", entityId: payload.id, payload });
			});

			render(null);
			if (collapsed) {
				act(() => main().focus());
				expect(document.body.querySelector("[data-rail-tooltip]")?.textContent).toContain("运行中");
			} else expect(main().textContent).toContain("正在处理");
			expect(dots()).toHaveLength(0);
			if (collapsed) expect(container.querySelector('[data-inbox-strip-item]')).not.toBeNull();
			else expect(container.querySelector('[data-inbox-unread-dot="I101"]')).not.toBeNull();

			render("I101");
			expect(dots()).toHaveLength(0);
			if (collapsed) expect(container.querySelector('[data-inbox-strip-item]')).not.toBeNull();
			else expect(container.querySelector('[data-inbox-unread-dot="I101"]')).toBeNull();
			receive({ id: "inbox:11", seq: 11, threadId: "main", senderId: "agent1", role: "assistant",
				text: "已完成", createdAt: now + 1 });
			expect(main().querySelector('[data-inbox-main-unread="1"]')).not.toBeNull();
			receive({ ...question, id: "inbox:12", seq: 12, createdAt: now + 2 });
			expect(dots()).toHaveLength(1);
			expect(main().querySelector('[data-inbox-main-unread="1"]')).not.toBeNull();

			render(null);
			expect(dots()).toHaveLength(0);
			render("I101");
			expect(dots()).toHaveLength(0);
		});

		it("a paused session keeps its explanation without a badge", () => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap({
				actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "held",
					holdReason: "auth_required:codex", updatedAt: Date.now() }],
			}));
			seedOwnerRail(store);
			act(() => root.render(<InboxRail collapsed selectedIssueId={null} onSelectIssue={vi.fn()} store={store} />));
			const main = container.querySelector("[data-inbox-main-chat]")!;
			expect(main.getAttribute("aria-label")).toContain("需要登录，已暂停");
			expect(main.querySelector(".rounded-pill")).toBeNull();
		});

		it(
			"keeps decisions visible without surfacing routine read items",
			() => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap({
				openIssues: [
					makeIssue({ id: "I101", title: "顶栏视觉层级拍板", priority: 1, assigneeId: "user", ownerSignal: "needs_decision" }),
					makeIssue({ id: "I103", title: "移动端排版复检", priority: 2, assigneeId: "user" }),
				],
			}));
			seedOwnerRail(store, {
				pending: [
					makeOwnerRailItem({ id: "I101", title: "顶栏视觉层级拍板", priority: 1, attentionKind: "needs_reply",
						openRequestCount: 1, isUnread: true }),
				],
				recent: [
					makeOwnerRailItem({ id: "I103", title: "移动端排版复检", priority: 2, section: "recent",
						attentionKind: null, isUnread: false }),
				],
			});
			const onSelect = vi.fn();
			const onToggleCollapse = vi.fn();

			act(() => {
				root.render(
					<InboxRail
						selectedIssueId={null}
						onSelectIssue={onSelect}
						onToggleCollapse={onToggleCollapse}
						collapsed
						store={store}
					/>,
				);
			});

			// Clear expand toggle remains visible and clickable
			const expandBtn = container.querySelector<HTMLButtonElement>("[data-inbox-collapse-toggle][data-inbox-expand]");
			expect(expandBtn).not.toBeNull();
			expect(expandBtn?.getAttribute("aria-label")).toBe("展开侧栏");
			act(() => expandBtn?.click());
			expect(onToggleCollapse).toHaveBeenCalledTimes(1);

			// Collapsed mode keeps every pending issue reachable while preserving the unread signal.
			expect(container.querySelectorAll("[data-inbox-strip-item]")).toHaveLength(2);
			expect(container.querySelectorAll("[data-inbox-unread-dot]")).toHaveLength(1);
			expect(document.querySelector("[data-rail-tooltip]")).toBeNull();

			expect(onSelect).not.toHaveBeenCalled();
		});

		it("canonicalizes direct /deliverables and /deliverables/<issue>/<file> visits in useAppRouter", () => {
			window.history.replaceState({}, "", "/deliverables");
			act(() => root.render(<RouterProbe />));
			let probe = container.querySelector<HTMLElement>("[data-router-tab]");
			expect(probe?.dataset.routerTab).toBe("artifacts");
			expect(window.location.pathname).toBe("/artifacts");

			act(() => root.unmount());
			root = createRoot(container);
			window.history.replaceState({}, "", "/deliverables/I101/report.html");
			act(() => root.render(<RouterProbe />));
			probe = container.querySelector<HTMLElement>("[data-router-tab]");
			expect(probe?.dataset.routerTab).toBe("artifacts");
			expect(probe?.dataset.routerPath).toBe("deliverables/I101/report.html");
			expect(probe?.dataset.routerIssue).toBe("I101");
			expect(`${window.location.pathname}${window.location.search}`).toBe(
				"/artifacts?path=deliverables%2FI101%2Freport.html&issue=I101");
			window.history.replaceState({}, "", "/");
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

describe("Collapsed InboxRail keeps issue scrolling compact", () => {
	it("keeps idle read issues reachable in collapsed mode", () => {
		const container = document.body.appendChild(document.createElement("div"));
		const root = createRoot(container);
		try {
			const store = makeStore();
			seedOwnerRail(store, { pending: ["I4", "I2"].map(id => makeOwnerRailItem({ id, title: `工单 ${id}` })) });
			act(() => root.render(<InboxRail selectedIssueId={null} onSelectIssue={vi.fn()} collapsed store={store} />));
			expect(container.querySelectorAll("[data-inbox-strip-item]")).toHaveLength(2);
			expect(container.querySelectorAll("[data-inbox-item]")).toHaveLength(2);
			expect(document.querySelector("[data-rail-tooltip]")).toBeNull();
		} finally {
			act(() => root.unmount());
			container.remove();
		}
	});
});

describe("Narrow viewport resizer preference and pointer tracking", () => {
	let container: HTMLDivElement;

	let root: Root;

	function pointer(type: string, init: PointerEventInit = {}): PointerEvent {
		return new PointerEvent(type, { bubbles: true, cancelable: true, ...init });
	}

	beforeEach(() => {
		localStorage.clear();
		readingSessions.clear();
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		localStorage.clear();
		readingSessions.clear();
	});

	it.each(["cold", "prefetch", "stale"])("shares a single %s detail request across the workbench, detail and chat", async mode => {
		const issue = makeIssue(), store = makeStore({ openIssues: [issue] });
		seedOwnerRail(store);
		coldCache.clear();
		const key = issueDetailCacheKey(issue.id, true), path = issueDetailPath(issue.id, true);
		if (mode === "stale") coldCache.set(key, { ...issue, updatedAt: issue.updatedAt - 100 });
		let resolve!: () => void;
		const wait = new Promise<void>(done => { resolve = done; });
		const detail = vi.fn(async () => { await wait; return jsonRes({ ...issue, body: "shared body", replies: [] }); });
		vi.stubGlobal("fetch", async (input: RequestInfo | URL) => String(input).endsWith(path) ? detail() : jsonRes({}));
		try {
			if (mode === "prefetch") prefetchIssueDetail(issue.id, { includeReplies: true });
			await act(async () => root.render(<WorkbenchShell viewportWidth={1600} selectedIssueId={issue.id} store={store}
				issueDetailPanel={<IssueDetailPane issueId={issue.id} store={store} />}
				chatPanel={<ChatPane issueId={issue.id} selectedIssue={issue} store={store} />} />));
			expect(detail).toHaveBeenCalledTimes(1);
			await act(async () => resolve());
			expect(container.textContent).toContain("shared body");
			expect(detail).toHaveBeenCalledTimes(1);
		} finally { resolve(); vi.unstubAllGlobals(); coldCache.clear(); }
	});

	it("commits a four-pane drag without restoring the old tracks and rolls back on cancellation", () => {
		const issue = makeIssue(), store = makeStore({ openIssues: [issue] });
		let open!: () => void;
		act(() => root.render(<WorkbenchShell viewportWidth={1800} selectedIssueId={issue.id} store={store}
			issueDetailPanel={ctx => {
				open = () => ctx.openArtifactTab({ id: "spec", kind: "md", label: "spec", path: "docs/spec.md" });
				return <div className="issue-header" />;
			}} chatPanel={<input />} artifactsPanel={<div data-artifacts-pane="" />} />));
		act(open);
		const shell = container.querySelector<HTMLElement>("[data-workbench-shell]")!;
		const target = shell.querySelector<HTMLElement>("[data-chat-dock-resizer]")!;
		const chat = shell.querySelector<HTMLElement>('[data-pane="chat"]')!;
		const original = shell.style.gridTemplateColumns;
		target.releasePointerCapture = vi.fn();
		target.setPointerCapture = vi.fn();
		act(() => {
			target.dispatchEvent(pointer("pointerdown", { pointerId: 3, clientX: 1300 }));
			expect(chat.style.pointerEvents).toBe("none");
			window.dispatchEvent(pointer("pointermove", { pointerId: 3, clientX: 1260 }));
			window.dispatchEvent(pointer("pointerup", { pointerId: 3, clientX: 1260 }));
			expect(shell.style.gridTemplateColumns).not.toBe(original);
		});
		expect(target.releasePointerCapture).toHaveBeenCalledWith(3);
		expect(chat.style.pointerEvents).toBe("");
		const saved = shell.style.gridTemplateColumns;
		act(() => {
			target.dispatchEvent(pointer("pointerdown", { pointerId: 4, clientX: 1260 }));
			window.dispatchEvent(pointer("pointermove", { pointerId: 4, clientX: 1230 }));
			window.dispatchEvent(pointer("pointercancel", { pointerId: 4 }));
		});
		expect(shell.style.gridTemplateColumns).toBe(saved);
		expect(target.releasePointerCapture).toHaveBeenCalledWith(4);
		const input = chat.querySelector("input")!;
		const esc = () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		act(() => { input.focus(); esc(); });
		expect(document.activeElement).not.toBe(input);
		expect(shell.dataset.artifactsOpen).toBe("true");
		act(() => { esc(); });
		expect(shell.dataset.artifactsOpen).toBe("false");
	});

	it("keeps the desktop header aligned without scheduling work on streaming mutations outside the Mac overlay", async () => {
		const issue = makeIssue(), store = makeStore({ openIssues: [issue] });
		await act(async () => root.render(<WorkbenchShell viewportWidth={1500} selectedIssueId={issue.id} store={store}
			issueDetailPanel={<IssueDetailPane issueId={issue.id} store={store} />} chatPanel={<div />} />));
		const shell = container.querySelector<HTMLElement>("[data-workbench-shell]")!;
		const header = shell.querySelector<HTMLElement>("[data-workspace-header]")!;
		expect(header.classList.contains("h-14")).toBe(true);
		const changes = new MutationObserver(() => {});
		changes.observe(header, { attributes: true, subtree: true });
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => frames.push(fn));
		try {
			for (let i = 0; i < 4; i++) { shell.append("delta"); await Promise.resolve(); }
			expect(frames).toHaveLength(0);
			expect(changes.takeRecords()).toHaveLength(0);
		} finally { changes.disconnect(); vi.unstubAllGlobals(); }
	});

	describe("narrow resizer preference preservation and multi-touch pointerId isolation", () => {
		it("preserves wide-screen railWidth when dragging or stepping a clamped 220px rail in a 1140px window", () => {
			localStorage.setItem("leaf.pref.chatWidth", "500");
			const store = makeStore({ openIssues: [makeIssue({ id: "I5089" })] });
			const renderAt = (viewportWidth: number) =>
				act(() => {
					root.render(
						<WorkbenchShell
							viewportWidth={viewportWidth}
							selectedIssueId="I5089"
							store={store}
							issueDetailPanel={<div data-detail="" />}
							chatPanel={<div data-chat="" />}
						/>,
					);
				});

			const shell = () => container.querySelector<HTMLElement>("[data-workbench-shell]")!;
			const railResizer = () => container.querySelector<HTMLDivElement>("[data-rail-resizer]")!;

			// 1. Wide window (1440px): drag rail from 272px to 352px.
			renderAt(1440);
			expect(shell().style.gridTemplateColumns).toBe("272px minmax(0px, 1fr) 500px");
			act(() => {
				railResizer().dispatchEvent(pointer("pointerdown", { pointerId: 1, clientX: 272 }));
				window.dispatchEvent(pointer("pointermove", { pointerId: 1, clientX: 352 }));
				window.dispatchEvent(pointer("pointerup", { pointerId: 1, clientX: 352 }));
			});
			expect(shell().style.gridTemplateColumns).toBe("352px minmax(0px, 1fr) 500px");
			expect(localStorage.getItem("leaf.pref.railWidth")).toBe("352");

			// 2. Shrink to 1140px: rail clamps to 220px (1140 - 500 - 420 = 220).
			renderAt(1140);
			expect(shell().style.gridTemplateColumns).toBe("220px minmax(0px, 1fr) 500px");
			expect(localStorage.getItem("leaf.pref.railWidth")).toBe("352");

			// 3. Lightly drag the clamped resizer right and left — effective width never changes.
			act(() => {
				railResizer().dispatchEvent(pointer("pointerdown", { pointerId: 1, clientX: 220 }));
				window.dispatchEvent(pointer("pointermove", { pointerId: 1, clientX: 245 }));
				window.dispatchEvent(pointer("pointermove", { pointerId: 1, clientX: 205 }));
				window.dispatchEvent(pointer("pointerup", { pointerId: 1, clientX: 205 }));
			});
			expect(shell().style.gridTemplateColumns).toBe("220px minmax(0px, 1fr) 500px");
			expect(localStorage.getItem("leaf.pref.railWidth")).toBe("352");

			// Keyboard steps that cannot change the clamped width must not overwrite preference either.
			act(() => {
				railResizer().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
				railResizer().dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
				railResizer().dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
			});
			expect(localStorage.getItem("leaf.pref.railWidth")).toBe("352");

			// 4. Expand back to 1440px: wide-screen 352px preference must still apply.
			renderAt(1440);
			expect(shell().style.gridTemplateColumns).toBe("352px minmax(0px, 1fr) 500px");
			expect(localStorage.getItem("leaf.pref.railWidth")).toBe("352");
		});

		it(
			"preserves wide preferences on no-op constrained drags across rail, chat, and artifact " +
				"resizers, while committing real changes",
			() => {
			localStorage.setItem("leaf.pref.railWidth", "352");
			localStorage.setItem("leaf.pref.chatWidth", "680");
			localStorage.setItem("leaf.pref.artifactRatio", "0.74");
			const store = makeStore({ openIssues: [makeIssue({ id: "I5089" })] });
			let openArtifact: (() => void) | null = null;
			let collapseChat: (() => void) | undefined;
			const renderAt = (viewportWidth: number) =>
				act(() => {
					root.render(
						<WorkbenchShell
							viewportWidth={viewportWidth}
							selectedIssueId="I5089"
							store={store}
							issueDetailPanel={(ctx) => {
								openArtifact = () => ctx.openArtifactTab({ id: "t1", kind: "md", label: "spec.md",
									path: "deliverables/I5089/spec.md" });
								return <div data-detail="" />;
							}}
							artifactsPanel={<div data-art="" />}
							chatPanel={(ctx) => {
								collapseChat = ctx.onCollapseDock;
								return <div data-chat="" />;
							}}
						/>,
					);
				});

			const shell = () => container.querySelector<HTMLElement>("[data-workbench-shell]")!;
			const railResizer = () => container.querySelector<HTMLDivElement>("[data-rail-resizer]")!;
			const chatResizer = () => container.querySelector<HTMLDivElement>("[data-chat-dock-resizer]")!;
			const artResizer = () => container.querySelector<HTMLDivElement>("[data-artifact-split-resizer]")!;

			// At 1140px with rail=352, chat=680: rail clamps to 220px and chat clamps to 500px.
			renderAt(1140);
			expect(shell().style.gridTemplateColumns).toBe("220px minmax(0px, 1fr) 500px");

			// Dragging chat resizer leftward (trying to widen beyond 500px) must not overwrite 680px.
			act(() => {
				chatResizer().dispatchEvent(pointer("pointerdown", { pointerId: 3, clientX: 640 }));
				window.dispatchEvent(pointer("pointermove", { pointerId: 3, clientX: 590 }));
				window.dispatchEvent(pointer("pointerup", { pointerId: 3, clientX: 590 }));
			});
			expect(localStorage.getItem("leaf.pref.chatWidth")).toBe("680");

			// Narrowing chat from 500px to 440px genuinely changes effective width and commits 440px.
			act(() => {
				chatResizer().dispatchEvent(pointer("pointerdown", { pointerId: 4, clientX: 640 }));
				window.dispatchEvent(pointer("pointermove", { pointerId: 4, clientX: 700 }));
				window.dispatchEvent(pointer("pointerup", { pointerId: 4, clientX: 700 }));
			});
			expect(localStorage.getItem("leaf.pref.chatWidth")).toBe("440");

			// Now at 1140px with chat=440, rail max is 280px (1140 - 440 - 420); dragging rail left to 250 then back
			// right to 280 keeps saved 352.
			expect(shell().style.gridTemplateColumns).toBe("280px minmax(0px, 1fr) 440px");
			act(() => {
				railResizer().dispatchEvent(pointer("pointerdown", { pointerId: 5, clientX: 280 }));
				window.dispatchEvent(pointer("pointermove", { pointerId: 5, clientX: 250 }));
				window.dispatchEvent(pointer("pointermove", { pointerId: 5, clientX: 310 }));
				window.dispatchEvent(pointer("pointerup", { pointerId: 5, clientX: 310 }));
			});
			expect(localStorage.getItem("leaf.pref.railWidth")).toBe("352");

			renderAt(820);
			act(() => openArtifact?.());
			act(() => collapseChat?.());
			expect(artResizer()).toBeNull();
			expect(localStorage.getItem("leaf.pref.artifactRatio")).toBe("0.74");

			renderAt(1440);
			expect(shell().style.gridTemplateColumns).toBe("352px minmax(0px, 1fr)");
			expect(shell().querySelectorAll("[data-workspace-pane]")).toHaveLength(1);
		});

		it("ignores secondary pointers during multi-touch drag and only responds to the active pointerId", () => {
			const store = makeStore({ openIssues: [makeIssue({ id: "I5089" })] });
			act(() => {
				root.render(
					<WorkbenchShell
						viewportWidth={1440}
						selectedIssueId="I5089"
						store={store}
						issueDetailPanel={<div data-detail="" />}
						chatPanel={<div data-chat="" />}
					/>,
				);
			});

			const shell = () => container.querySelector<HTMLElement>("[data-workbench-shell]")!;
			const railResizer = () => container.querySelector<HTMLDivElement>("[data-rail-resizer]")!;
			expect(shell().style.gridTemplateColumns).toBe("272px minmax(0px, 1fr) 360px");

			// Secondary mouse button must not start a drag.
			act(() => {
				railResizer().dispatchEvent(pointer("pointerdown", { pointerId: 9, button: 2, clientX: 272 }));
				window.dispatchEvent(pointer("pointermove", { pointerId: 9, clientX: 350 }));
				window.dispatchEvent(pointer("pointerup", { pointerId: 9, clientX: 350 }));
			});
			expect(shell().style.gridTemplateColumns).toBe("272px minmax(0px, 1fr) 360px");

			// Finger 1 starts dragging rail resizer at x=272.
			act(() => {
				railResizer().dispatchEvent(pointer("pointerdown", { pointerId: 1, pointerType: "touch", clientX: 272 }));
			});
			expect(railResizer().getAttribute("data-resizing")).toBe("true");

			// Finger 2 touches/moves elsewhere (x=604), touches resizer, and lifts — must all be ignored.
			act(() => {
				window.dispatchEvent(pointer("pointermove", { pointerId: 2, pointerType: "touch", clientX: 604 }));
				railResizer().dispatchEvent(pointer("pointerdown", { pointerId: 2, pointerType: "touch", clientX: 275 }));
				window.dispatchEvent(pointer("pointerup", { pointerId: 2, pointerType: "touch", clientX: 604 }));
				window.dispatchEvent(pointer("pointercancel", { pointerId: 2, pointerType: "touch", clientX: 604 }));
			});
			expect(shell().style.gridTemplateColumns).toBe("272px minmax(0px, 1fr) 360px");
			expect(localStorage.getItem("leaf.pref.railWidth")).toBeNull();
			expect(railResizer().getAttribute("data-resizing")).toBe("true");

			// Finger 1 moves +30px to 302px and lifts -> commits 302px and ends active drag.
			act(() => {
				window.dispatchEvent(pointer("pointermove", { pointerId: 1, pointerType: "touch", clientX: 302 }));
				window.dispatchEvent(pointer("pointerup", { pointerId: 1, pointerType: "touch", clientX: 302 }));
			});
			expect(shell().style.gridTemplateColumns).toBe("302px minmax(0px, 1fr) 360px");
			expect(localStorage.getItem("leaf.pref.railWidth")).toBe("302");
			expect(railResizer().getAttribute("data-resizing")).toBeNull();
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
