// @vitest-environment jsdom
import type { WireActor, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { WorkbenchShell } from "@/features/workbench/WorkbenchShell.tsx";
import { railItemFromIssue, seedOwnerRail } from "../helpers/owner-rail.ts";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NOW = 1_760_000_000_000;

function makeActor(id: string, overrides: Partial<WireActor> = {}): WireActor {
	return { id, name: id, kind: "root", status: "idle", updatedAt: NOW, ...overrides };
}

function makeIssue(id: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return {
		id, title: `Issue ${id}`, status: "doing", state: "doing", priority: 2,
		updatedAt: NOW, hasArtifacts: false, artifactCount: 0, sources: [], ...overrides,
	};
}

function hydrateStore(opts: { actors?: WireActor[]; issues?: WireIssueSummary[];
	messages?: WireMessage[] } = {}): SyncStore {
	const store = new SyncStore();
	store.hydrate({
		epoch: "ep-1b", minSeq: 1, seq: 10, serverTime: NOW, build: "test",
		actors: opts.actors ?? [makeActor("root", { name: "Leaf Agent" })],
		openIssues: opts.issues ?? [], issueDeps: [],
		recentMessages: opts.messages ?? [], unreadRepliesCount: 0,
	});
	return store;
}

describe("Slice 1B: live runtime strip, 2-zone rail, draggable split panes, and bare deliverable auto-linking", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		vi.useRealTimers();
		act(() => root.unmount());
		container.remove();
	});

	it("shows live cooldown countdown, at_capacity, held and hides routine waiting, background retrying, and delivery states", () => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		const onOpenSettings = vi.fn();
		const store = hydrateStore({
			actors: [
				makeActor("root", {
					name: "Leaf Agent",
					status: "idle",
					runtimeState: { kind: "cooldown", reason: "429 quota", retryAt: NOW + 15_000, attempt: 2,
						maxAttempts: 3, updatedAt: NOW },
				}),
			],
		});

		act(() => {
			root.render(<ChatPane store={store} liveLane={new LiveLaneStore()} issueId={null}
				onOpenSettings={onOpenSettings} />);
		});

		const strip = () => container.querySelector<HTMLElement>("[data-chat-runtime-status]");
		expect(strip()?.getAttribute("data-chat-runtime-status")).toBe("cooldown");
		expect(strip()?.textContent).toContain("限流冷却中(2/3)");
		expect(strip()?.textContent).toContain("15s 后自动重试");
		act(() => { vi.advanceTimersByTime(3_000); });
		expect(strip()?.textContent).toContain("12s 后自动重试");
		act(() => { container.querySelector<HTMLButtonElement>("[data-runtime-open-settings]")?.click(); });
		expect(onOpenSettings).toHaveBeenCalledTimes(1);

		// Transition to running clears runtime strip
		act(() => {
			store.applyAction({ seq: 11, op: "upsert", entityType: "actor", entityId: "root", payload: makeActor(
				"root", { name: "Leaf Agent", status: "running", updatedAt: NOW + 4_000 }) });
		});
		expect(strip()).toBeNull();

		// Delivery is already visible on the message.
		const queuedStore = hydrateStore({
			actors: [makeActor("root", { name: "Leaf Agent", status: "idle" })],
			messages: [{
				id: "inbox:99", seq: 99, threadId: "main", issueId: null, role: "user", senderId: "user", senderName: "Owner",
				text: "请帮我检查", createdAt: NOW, receipt: { deliveredAt: NOW, wokenAt: null, readAt: null, repliedAt: null },
			}],
		});
		act(() => {
			root.render(<ChatPane store={queuedStore} liveLane={new LiveLaneStore()} issueId={null} />);
		});
		expect(strip()).toBeNull();

		// Background workers do not add a second status next to the composer.
		const issueStore = hydrateStore({
			actors: [
				makeActor("root", { name: "Leaf Agent", status: "idle" }),
				makeActor("worker-1", { name: "BuildWorker", kind: "worker", parentId: "root", status: "running",
					issueId: "I3713" }),
			],
			issues: [makeIssue("I3713")],
		});
		act(() => {
			root.render(<ChatPane store={issueStore} liveLane={new LiveLaneStore()} issueId="I3713" messages={[]} />);
		});
		expect(strip()).toBeNull();
		act(() => {
			issueStore.applyAction({ seq: 12, op: "upsert", entityType: "actor", entityId: "worker-1",
				payload: makeActor("worker-1", { name: "BuildWorker", kind: "worker", parentId: "root",
					status: "exited", issueId: "I3713" }) });
		});
		expect(strip()).toBeNull();
	});

	it(
		"suppresses waiting strip in main chat while keeping blocking states, aligns centered runtime/" +
			"slow-send strips, and never leaks internal actor IDs",
		async () => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		const strip = () => container.querySelector<HTMLElement>("[data-chat-runtime-status]");

		// 1. Main chat (issueId=null): background async `waiting` MUST NOT render above composer
		const mainWaitingStore = hydrateStore({
			actors: [
				makeActor("root", {
					name: "Leaf Agent",
					status: "waiting",
					runtimeState: {
						kind: "waiting",
						waitingCount: 1,
						waitingActors: [{ id: "del-sim-f705fc36", name: "agy:del-sim-f705fc36", status: "running" }],
						updatedAt: NOW,
					},
				}),
				makeActor("del-sim-f705fc36", {
					name: "agy:del-sim-f705fc36",
					kind: "worker",
					parentId: "root",
					status: "running",
					issueId: "I3713",
				}),
			],
			issues: [makeIssue("I3713")],
		});
		act(() => {
			root.render(<ChatPane store={mainWaitingStore} liveLane={new LiveLaneStore()} issueId={null} centered />);
		});
		expect(strip()).toBeNull();
		expect(container.textContent).not.toContain("del-sim-f705fc36");

		// Pending messages while waiting do not need an extra banner.
		const mainWaitingQueuedStore = hydrateStore({
			actors: [
				makeActor("root", {
					name: "Leaf Agent",
					status: "waiting",
					runtimeState: {
						kind: "waiting",
						waitingCount: 1,
						waitingActors: [{ id: "del-sim-f705fc36", name: "agy:del-sim-f705fc36", status: "running" }],
						pendingInboxCount: 3,
						updatedAt: NOW,
					},
				}),
				makeActor("del-sim-f705fc36", {
					name: "agy:del-sim-f705fc36",
					kind: "worker",
					parentId: "root",
					status: "running",
					issueId: "I3713",
				}),
			],
			issues: [makeIssue("I3713")],
		});
		act(() => {
			root.render(<ChatPane store={mainWaitingQueuedStore} liveLane={new LiveLaneStore()} issueId={null} centered />);
		});
		expect(strip()).toBeNull();

		// 2. Main chat STILL renders blocking states: cooldown, at_capacity, held — all aligned with
		// centered composer, while suppressing automatic background retrying
		const retryingStore = hydrateStore({
			actors: [makeActor("root", { name: "Leaf Agent", status: "idle", runtimeState: {
				kind: "retrying", reason: "agy_cli_exit_code:1", attempt: 1, maxAttempts: 3, retryAt: NOW + 5_000, updatedAt: NOW } })],
		});
		act(() => {
			root.render(<ChatPane store={retryingStore} liveLane={new LiveLaneStore()} issueId={null} centered />);
		});
		expect(strip()).toBeNull();

		const mainBlockingCases: Array<{ kind: string; actor: WireActor }> = [
			{ kind: "cooldown", actor: makeActor("root", { name: "Leaf Agent", status: "idle", runtimeState: {
				kind: "cooldown", retryAt: NOW + 10_000, updatedAt: NOW } }) },
			{ kind: "at_capacity", actor: makeActor("root", { name: "Leaf Agent", status: "idle",
				runtimeState: { kind: "at_capacity", retryAt: NOW + 10_000, updatedAt: NOW } }) },
			{ kind: "held", actor: makeActor("root", { name: "Leaf Agent", status: "held", holdReason: "手动暂停",
				updatedAt: NOW }) },
		];
		for (const c of mainBlockingCases) {
			const s = hydrateStore({ actors: [c.actor] });
			act(() => {
				root.render(<ChatPane store={s} liveLane={new LiveLaneStore()} issueId={null} centered />);
			});
			const el = strip();
			expect(el?.getAttribute("data-chat-runtime-status")).toBe(c.kind);
			expect(el?.getAttribute("data-chat-runtime-centered")).toBe("true");
			expect(el?.className).toContain("mx-auto");
			expect(el?.className).toContain("max-w-[768px]");
			const composerShell = container.querySelector<HTMLElement>("[data-composer-shell]");
			expect(composerShell?.className).toContain("mx-auto");
			expect(composerShell?.className).toContain("max-w-[768px]");
		}

		// 3. centered=false keeps full-width status strip without max-w-[768px]
		const uncenteredStore = hydrateStore({
			actors: [makeActor("root", { name: "Leaf Agent", status: "held", updatedAt: NOW })],
		});
		act(() => {
			root.render(<ChatPane store={uncenteredStore} liveLane={new LiveLaneStore()} issueId={null} centered={false} />);
		});
		expect(strip()?.getAttribute("data-chat-runtime-centered")).toBe("false");
		expect(strip()?.className).not.toContain("max-w-[768px]");

		// 4. centered=true also aligns slowSend banner with the centered composer container
		const slowStore = hydrateStore({ actors: [makeActor("root", { name: "Leaf Agent", status: "idle" })] });
		act(() => {
			root.render(<ChatPane store={slowStore} liveLane={new LiveLaneStore()} issueId={null} centered
				onSendMessage={() => new Promise<void>(() => {})} />);
		});
		const ta = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => {
			const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
			setter.call(ta, "测试慢速发送对齐");
			ta.dispatchEvent(new Event("input", { bubbles: true }));
		});
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click();
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10_500);
			for (let i = 0; i < 10; i += 1) await Promise.resolve();
		});
		const slowBanner = container.querySelector<HTMLElement>("[data-chat-slow-send]");
		expect(slowBanner).not.toBeNull();
		expect(slowBanner?.getAttribute("data-chat-slow-centered")).toBe("true");
		expect(slowBanner?.className).toContain("mx-auto");
		expect(slowBanner?.className).toContain("max-w-[768px]");

		// Worker names stay out of the issue composer.
		const issueInternalIdStore = hydrateStore({
			actors: [
				makeActor("root", {
					name: "Leaf Agent",
					status: "idle",
					runtimeState: {
						kind: "waiting",
						waitingCount: 3,
						waitingActors: [
							{ id: "del-sim-f705fc36", name: "agy:del-sim-f705fc36", status: "running" },
							{ id: "del-model-1234abcd", name: "codex:del-model-1234abcd", status: "running" },
							{ id: "del-sim-other999", name: "agy:del-sim-other999", status: "running" },
						],
						updatedAt: NOW,
					},
				}),
				makeActor("del-sim-f705fc36", { name: "agy:del-sim-f705fc36", kind: "worker", parentId: "root",
					status: "running", issueId: "I3713" }),
				makeActor("del-model-1234abcd", { name: "codex:del-model-1234abcd", kind: "worker",
					parentId: "root", status: "running", issueId: "I3713" }),
				makeActor("del-sim-other999", { name: "agy:del-sim-other999", kind: "worker", parentId: "root",
					status: "running", issueId: "I9999" }),
			],
			issues: [makeIssue("I3713"), makeIssue("I9999")],
		});
		act(() => {
			root.render(<ChatPane store={issueInternalIdStore} liveLane={new LiveLaneStore()} issueId="I3713"
				messages={[]} centered />);
		});
		expect(strip()).toBeNull();

		// Unrelated issue with 0 workers must NOT inherit root's global waiting state
		const quietIssueStore = hydrateStore({
			actors: [
				makeActor("root", {
					name: "Leaf Agent",
					status: "waiting",
					runtimeState: {
						kind: "waiting",
						waitingCount: 1,
						waitingActors: [{ id: "del-sim-other999", name: "agy:del-sim-other999", status: "running" }],
						updatedAt: NOW,
					},
				}),
				makeActor("del-sim-other999", { name: "agy:del-sim-other999", kind: "worker", parentId: "root",
					status: "running", issueId: "I9999" }),
			],
			issues: [makeIssue("I3713"), makeIssue("I9999")],
		});
		act(() => {
			root.render(<ChatPane store={quietIssueStore} liveLane={new LiveLaneStore()} issueId="I3713"
				messages={[]} centered />);
		});
		expect(strip()).toBeNull();

		// Non-root multi-issue coordinator (project actor) must NOT leak unsynced or unlinked waiting workers into
		// unrelated issues
		const projectCoordStore = hydrateStore({
			actors: [
				makeActor("root", { name: "Leaf Agent", status: "idle" }),
				makeActor("proj-coord", {
					name: "leaf-vnext",
					kind: "project",
					status: "waiting",
					runtimeState: {
						kind: "waiting",
						waitingCount: 2,
						waitingActors: [
							{ id: "del-sim-unsynced", name: "agy:del-sim-unsynced", status: "running" },
							{ id: "del-sim-noissue", name: "NoIssueWorker", status: "running" },
						],
						updatedAt: NOW,
					},
				}),
				makeActor("del-sim-noissue", { name: "NoIssueWorker", kind: "worker", parentId: "proj-coord", status: "running" }),
			],
			issues: [makeIssue("I3713", { assigneeId: "proj-coord", projectId: "proj-coord" })],
		});
		act(() => {
			root.render(<ChatPane store={projectCoordStore} liveLane={new LiveLaneStore()} issueId="I3713"
				messages={[]} centered />);
		});
		expect(strip()).toBeNull();
	});

	it(
		"enforces 2-zone InboxRail: defer_until never hides explicit needs_decision/openRequestCount " +
			"and surfaces Owner-exposed closed deliveries",
		() => {
		const futureDefer = Date.now() + 86_400_000;
		const deferredExplicit = makeIssue("I401", {
			title: "延期但明确需拍板", priority: 1, ownerSignal: "needs_decision", openRequestCount: 2,
				deferUntil: futureDefer, updatedAt: NOW - 1_000,
		});
		const deferredLegacy = makeIssue("I402", {
			title: "旧延期工单应静默", priority: 1, assigneeId: "user", deferUntil: futureDefer, updatedAt: NOW - 2_000,
		});
		const closedUnread = makeIssue("I403", {
			title: "已关闭但未读交付", status: "done", state: "done", priority: 2, notifyAt: NOW - 500,
				latestUnreadSeq: 50, lastReadSeq: 40, updatedAt: NOW - 500,
		});
		const closedRead = makeIssue("I404", {
			title: "已关闭已读交付", status: "done", state: "done", priority: 2, notifyAt: NOW - 3_000,
				latestUnreadSeq: 30, lastReadSeq: 30, lastReadAt: NOW - 2_000, updatedAt: NOW - 3_000,
		});
		const closedUnexposed = makeIssue("I405", {
			title: "未触达关闭工单", status: "done", state: "done", priority: 2, updatedAt: NOW - 4_000,
		});

		const store = hydrateStore({ issues: [deferredExplicit, deferredLegacy, closedUnread, closedRead, closedUnexposed] });
		seedOwnerRail(store, {
			pending: [railItemFromIssue(deferredExplicit, { attentionKind: "needs_reply", openRequestCount: 2,
				isUnread: false })],
			recent: [
				railItemFromIssue(closedUnread, { section: "recent", attentionKind: null, isUnread: false,
					lastActivityAt: NOW - 500 }),
				railItemFromIssue(deferredLegacy, { section: "recent", attentionKind: null, isUnread: false,
					lastActivityAt: NOW - 2_000 }),
				railItemFromIssue(closedRead, { section: "recent", attentionKind: null, isUnread: false,
					lastActivityAt: NOW - 3_000 }),
			],
		});
		act(() => {
			root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} />);
		});

		const item401 = container.querySelector('[data-inbox-item="I401"]');
		expect(item401?.getAttribute("data-inbox-zone")).toBe("pending");
		expect(item401?.textContent).toContain("等你拍板 · 2");

		// Legacy deferred without explicit ownerSignal stays out of Pending
		expect(container.querySelector('[data-inbox-item="I402"]')?.getAttribute("data-inbox-zone")).toBe("recent");

		// Closed issues (even with legacy unread seq) never enter Pending or show an unread dot; Owner-exposed ones go
		// to Recent, unexposed excluded
		const item403 = container.querySelector('[data-inbox-item="I403"]');
		expect(item403?.getAttribute("data-inbox-zone")).toBe("recent");
		expect(item403?.textContent).toContain("已完成");
		expect(container.querySelector('[data-inbox-unread-dot="I403"]')).toBeNull();

		const item404 = container.querySelector('[data-inbox-item="I404"]');
		expect(item404?.getAttribute("data-inbox-zone")).toBe("recent");
		expect(item404?.textContent).toContain("已完成");
		expect(container.querySelector('[data-inbox-item="I405"]')).toBeNull();
	});

	it("paints a drag once per frame, snaps and commits only on release, and rolls back cancellation", () => {
		const stage = vi.fn(() => <div />), store = hydrateStore({ issues: [makeIssue("I5")] });
		act(() => root.render(<WorkbenchShell viewportWidth={1440} selectedIssueId="I5" store={store} issueDetailPanel={stage} />));
		const shell = container.querySelector<HTMLElement>("[data-workbench-shell]")!;
		const rail = container.querySelector<HTMLElement>("[data-rail-resizer]")!;
		const main = shell.querySelector("main")!;
		const frames: FrameRequestCallback[] = [];
		const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation(fn => frames.push(fn));
		const send = (type: string, clientX: number) => act(() => {
			const event = new MouseEvent(type, { bubbles: true, clientX, cancelable: true });
			Object.defineProperty(event, "pointerId", { value: 1 });
			(type === "pointerdown" ? rail : window).dispatchEvent(event);
		});
		const paint = () => act(() => { for (const frame of frames.splice(0)) frame(8); });
		try {
			send("pointerdown", 272);
			expect(shell.dataset.resizing).toBe("true");
			expect(main.style.pointerEvents).toBe("none");
			stage.mockClear();
			for (let i = 0; i < 40; i++) send("pointermove", 300 + i);
			expect(frames).toHaveLength(1);
			expect(shell.style.gridTemplateColumns).toMatch(/^272px /);
			paint();
			expect(shell.style.gridTemplateColumns).toMatch(/^339px /);
			expect(localStorage.getItem("leaf.pref.railWidth")).toBeNull();
			expect(stage).not.toHaveBeenCalled();
			send("pointerup", 339);
			expect(localStorage.getItem("leaf.pref.railWidth")).toBe("339");
			expect(shell.dataset.resizing).toBeUndefined();
			expect(main.style.pointerEvents).toBe("");
			send("pointerdown", 339);
			send("pointermove", 280);
			paint();
			expect(shell.style.gridTemplateColumns).toMatch(/^272px /);
			send("pointercancel", 280);
			expect(shell.style.gridTemplateColumns).toMatch(/^339px /);
			expect(localStorage.getItem("leaf.pref.railWidth")).toBe("339");
		} finally { raf.mockRestore(); }
	});

	it(
		"resizes left rail, artifact split, and right chat dock (up to 680px) with localStorage " +
			"persistence and double-click reset",
		() => {
		const store = hydrateStore({ issues: [makeIssue("I501")] });
		let openTab: (() => void) | null = null;
		act(() => {
			root.render(
				<WorkbenchShell
					viewportWidth={1440}
					selectedIssueId="I501"
					store={store}
					issueDetailPanel={(ctx) => {
						openTab = () => ctx.openArtifactTab({ id: "t1", kind: "md", label: "spec.md",
							path: "deliverables/I501/spec.md" });
						return <div data-detail="" />;
					}}
					artifactsPanel={<div data-art="" />}
					chatPanel={<div data-chat="" />}
				/>,
			);
		});

		const shell = () => container.querySelector<HTMLElement>("[data-workbench-shell]")!;

		// 1. Rail resizer: keyboard ArrowRight + double-click reset
		const railResizer = container.querySelector<HTMLDivElement>("[data-rail-resizer]")!;
		expect(railResizer).not.toBeNull();
		act(() => { railResizer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight",
			bubbles: true, cancelable: true })); });
		expect(localStorage.getItem("leaf.pref.railWidth")).toBe("288");
		expect(shell().style.gridTemplateColumns).toBe("288px minmax(0px, 1fr) 360px");
		act(() => { railResizer.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
		expect(localStorage.getItem("leaf.pref.railWidth")).toBe("272");

		// 2. Chat resizer: widens up to 680px on End key
		const chatResizer = container.querySelector<HTMLDivElement>("[data-chat-dock-resizer]")!;
		act(() => { chatResizer.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true,
			cancelable: true })); });
		expect(localStorage.getItem("leaf.pref.chatWidth")).toBe("680");
		expect(shell().style.gridTemplateColumns).toBe("272px minmax(0px, 1fr) 680px");
		act(() => { chatResizer.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
		expect(localStorage.getItem("leaf.pref.chatWidth")).toBe("360");

		// A tab change never adds another outer grid track.
		act(() => openTab?.());
		expect(shell().querySelectorAll("[data-workspace-pane]")).toHaveLength(1);
		expect(shell().querySelector("[data-split-resizer]")).toBeNull();
		expect(shell().style.gridTemplateColumns).toBe("272px minmax(0px, 1fr) 360px");
	});

	it(
		"auto-links bare deliverable paths in inline code, relative prose, and standalone lines while " +
			"keeping fenced code/traversal safe and opening artifacts from Desktop Main Chat",
		() => {
		const onRefClick = vi.fn();
		const absPath = "/workspace/LeafAgent/projects/Master/deliverables/I13/report.md";
		const relHtml = "deliverables/I13/summary.html";
		const relMd = "deliverables/I13/notes.md";
		const standaloneHtml = "/workspace/LeafAgent/projects/Master/deliverables/I13/signoff.html";
		const md = [
			`完整报告见 \`${absPath}\` 与 \`${relHtml}\`，以及相对路径 ${relMd}。`,
			"",
			standaloneHtml,
			"",
			"安全边界：`/tmp/example-workspace/work/deliverables/../etc/passwd.md` 与 `https://example.com/deliverables/I1/remote.md`",
			"```sh",
			"cat /workspace/LeafAgent/projects/Master/deliverables/I13/fenced.md",
			"```",
		].join("\n");

		act(() => {
			root.render(<MarkdownView source={md} onRefClick={onRefClick} />);
		});

		// Inline code deliverable paths render clean clickable chips (friendly filename, NO open-tab suffix)
		const absLink = container.querySelector<HTMLAnchorElement>(`a[data-ref="${absPath}"][data-ref-chip="file"]`);
		expect(absLink).not.toBeNull();
		expect(absLink?.textContent).toContain("report.md");
		expect(container.querySelector(`a[data-ref-action="open-tab"][data-ref-target="${absPath}"]`)).toBeNull();
		act(() => { absLink?.click(); });
		expect(onRefClick).toHaveBeenCalledWith(absPath);

		const relHtmlLink = container.querySelector<HTMLAnchorElement>(`a[data-ref="${relHtml}"][data-ref-chip="file"]`);
		expect(relHtmlLink).not.toBeNull();
		expect(relHtmlLink?.textContent).toContain("summary.html");
		expect(container.querySelector(`a[data-ref-action="open-tab"][data-ref-target="${relHtml}"]`)).toBeNull();
		act(() => { relHtmlLink?.click(); });
		expect(onRefClick).toHaveBeenCalledWith(relHtml);

		// Relative bare prose path is clickable chip without open-tab suffix
		const relMdLink = container.querySelector<HTMLAnchorElement>(`a[data-ref="${relMd}"][data-ref-chip="file"]`);
		expect(relMdLink).not.toBeNull();
		expect(container.querySelector(`a[data-ref-action="open-tab"][data-ref-target="${relMd}"]`)).toBeNull();
		act(() => { relMdLink?.click(); });
		expect(onRefClick).toHaveBeenCalledWith(relMd);

		// Standalone bare deliverable line renders an embed card with dual open-pane + open-tab actions
		const cardBtn = container.querySelector<HTMLButtonElement>(
			`[data-ref-embed-card="${standaloneHtml}"] button[data-ref="${standaloneHtml}"]`);
		expect(cardBtn).not.toBeNull();
		expect(container.querySelector<HTMLAnchorElement>(
			`[data-ref-embed-card="${standaloneHtml}"] a[data-ref-action="open-tab"]`)?.getAttribute("href")).toBe(
			`/api/deliverables/${encodeURIComponent(standaloneHtml)}/1/page?standalone=1`,
		);
		act(() => { cardBtn?.click(); });
		expect(onRefClick).toHaveBeenCalledWith(standaloneHtml);

		// Traversal, external URL, and fenced code block stay unlinked
		expect(container.querySelector('[data-ref*="passwd.md"]')).toBeNull();
		expect(container.querySelector('[data-ref*="remote.md"]')).toBeNull();
		expect(container.querySelector('[data-ref*="fenced.md"]')).toBeNull();

		// Clicking a bare deliverable link inside Desktop Main Chat (selectedIssueId=null) opens the artifacts pane
		const store = hydrateStore({
			messages: [{
				id: "m1", seq: 1, threadId: "main", issueId: null, role: "assistant", senderId: "root", senderName: "Leaf Agent",
				text: `已产出报告 \`${absPath}\``, createdAt: NOW,
			}],
		});
		act(() => {
			root.render(
				<WorkbenchShell
					viewportWidth={1440}
					selectedIssueId={null}
					store={store}
					standaloneMainChatPanel={(ctx) => <ChatPane store={store} liveLane={new LiveLaneStore()}
						issueId={null} onRefClick={ctx.openRef} />}
					artifactsPanel={(ctx) => <div data-opened-artifact={ctx.activeArtifactTab?.path ?? ""} />}
				/>,
			);
		});
		const mainChatLink = container.querySelector<HTMLAnchorElement>(`a[data-ref="${absPath}"][data-ref-chip="file"]`);
		expect(mainChatLink).not.toBeNull();
		act(() => { mainChatLink?.click(); });
		const artPane = container.querySelector<HTMLElement>('[data-pane="artifacts"]');
		expect(artPane?.getAttribute("aria-hidden")).toBe("false");
		expect(container.querySelector<HTMLElement>("[data-opened-artifact]")?.getAttribute(
			"data-opened-artifact")).toContain("deliverables/I13/report.md");
	});

	it(
		"renders standalone and bullet-prefixed ![[...]] embeds as cards (Vault-relative & legacy " +
			"absolute), mid-sentence embeds as clean chips, and never duplicates bottom attachment boxes",
		async () => {
		const onRefClick = vi.fn();
		const relCard = "deliverables/I13/design.html";
		const bulletA = "deliverables/I13/bullet-a.md";
		const bulletB = "deliverables/I13/bullet-b.html";
		const legacyAbs = "/workspace/LeafAgent/projects/Master/deliverables/I13/legacy.html";
		const inlineMid = "deliverables/I13/inline-note.md";
		const backtickRel = "deliverables/I13/backtick-spec.md";

		const md = [
			"正文中的交付物列表：",
			`- ![[${bulletA}]]`,
			`* ![[${bulletB}|交互原型]]`,
			"",
			`![[${relCard}]]`,
			`![[${legacyAbs}]]`,
			"",
			`句中引用 ![[${inlineMid}]] 和反引号 \`${backtickRel}\` 都应呈现紧凑芯片。`,
			"",
			"Owner 原话：",
			"![[input956210]]",
			"![[input956457]]",
		].join("\n");

		act(() => {
			root.render(<MarkdownView source={md} onRefClick={onRefClick} />);
		});

		// Bullet-prefixed and standalone file embeds all promote to full embed cards (never degraded <li> links)
		for (const target of [bulletA, bulletB, relCard, legacyAbs]) {
			const card = container.querySelector(`[data-ref-embed-card="${target}"]`);
			expect(card, `expected embed card for ${target}`).not.toBeNull();
			expect(card?.closest("li")).toBeNull();
			expect(card?.querySelector('[data-ref-action="open-pane"]')).not.toBeNull();
			expect(card?.querySelector('[data-ref-action="open-tab"]')).not.toBeNull();
		}
		expect(container.querySelector(`[data-ref-embed-card="${bulletB}"]`)?.textContent).toContain("交互原型");
		expect(
			container.querySelector<HTMLAnchorElement>(`[data-ref-embed-card="${relCard}"] a[data-ref-action="open-tab"]`)
				?.getAttribute("href"),
		).toBe("/api/deliverables/deliverables%2FI13%2Fdesign.html/1/page?standalone=1");

		// Mid-sentence ![[...]] and backticked deliverable path render clean chips WITHOUT open-tab ↗ suffix
		const midChip = container.querySelector<HTMLAnchorElement>(`a[data-ref="${inlineMid}"][data-ref-chip="file"]`);
		expect(midChip).not.toBeNull();
		expect(midChip?.textContent).toContain("inline-note.md");
		expect(container.querySelector(`[data-ref-action="open-tab"][data-ref-target="${inlineMid}"]`)).toBeNull();

		const btChip = container.querySelector<HTMLAnchorElement>(`a[data-ref="${backtickRel}"][data-ref-chip="file"]`);
		expect(btChip).not.toBeNull();
		expect(btChip?.textContent).toContain("backtick-spec.md");
		expect(container.querySelector(`[data-ref-action="open-tab"][data-ref-target="${backtickRel}"]`)).toBeNull();

		// Non-file input embeds stay inline footnotes inside one paragraph (never split into cards)
		expect(container.querySelector('[data-ref-embed-card="input956210"]')).toBeNull();
		expect(container.querySelectorAll("a[data-ref-footnote]").length).toBe(2);

		// IssueDetailPane (pane & modal variants) renders ONLY inline model-positioned cards — zero duplicate bottom/
		// modal sections
		const store = hydrateStore({
			issues: [
				makeIssue("I3713", {
					hasArtifacts: true,
					artifactCount: 2,
					artifactTabs: [
						{ id: "t1", kind: "html", label: "design.html", path: relCard },
						{ id: "t2", kind: "md", label: "bullet-a.md", path: bulletA },
					],
				}),
			],
		});
		const detailPayload = {
			id: "I3713",
			title: "交付物定位验收",
			status: "doing",
			body: `概览：\n- ![[${bulletA}]]\n\n![[${relCard}]]`,
			artifactTabs: [
				{ id: "t1", kind: "html", label: "design.html", path: relCard },
				{ id: "t2", kind: "md", label: "bullet-a.md", path: bulletA },
			],
		};
		const fetchImpl: typeof fetch = vi.fn(async () => new Response(JSON.stringify(detailPayload),
			{ status: 200, headers: { "content-type": "application/json" } }));
		const onOpenArtifacts = vi.fn();
		const onSelectArtifactTab = vi.fn();

		for (const variant of ["pane", "modal"] as const) {
			const cache = new ColdCache();
			await act(async () => {
				root.render(
					<IssueDetailPane
						issueId="I3713"
						variant={variant}
						store={store}
						cache={cache}
						fetchImpl={fetchImpl}
						onOpenArtifacts={onOpenArtifacts}
						onSelectArtifactTab={variant === "modal" ? onSelectArtifactTab : undefined}
					/>,
				);
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(container.querySelector("[data-issue-artifacts-summary]")).toBeNull();
			expect(container.querySelector("[data-modal-deliverables]")).toBeNull();
			expect(container.querySelector(`[data-ref-embed-card="${bulletA}"]`)).not.toBeNull();
			expect(container.querySelector(`[data-ref-embed-card="${relCard}"]`)).not.toBeNull();
		}
	});
});
