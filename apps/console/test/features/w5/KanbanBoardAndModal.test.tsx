// @vitest-environment jsdom
import type { BootstrapResponse, WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import { focusableItems, trapTabFocus } from "@/core/state/utils.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeBootstrap } from "../../helpers/fixtures.ts";

it("includes embedded previews and disclosure controls in both directions of the focus trap", () => {
	const dialog = document.body.appendChild(document.createElement("div"));
	try {
		dialog.innerHTML = '<button>Close</button><details><summary>More</summary></details><object data="about:blank"></object><iframe></iframe>';
		const controls = focusableItems(dialog);
		expect(controls.map(el => el.localName)).toEqual(["button", "summary", "object", "iframe"]);
		controls[0]!.focus();
		trapTabFocus(dialog, new KeyboardEvent("keydown", { key: "Tab", shiftKey: true }));
		expect(document.activeElement).toBe(controls[3]);
		trapTabFocus(dialog, new KeyboardEvent("keydown", { key: "Tab" }));
		expect(document.activeElement).toBe(controls[0]);
	} finally { dialog.remove(); }
});

const NOW = 1_765_000_000_000;

function makeStore(): SyncStore {
	const store = new SyncStore();
	const actors: WireActor[] = [
		{ id: "agent1", name: "Leaf Agent", kind: "root", status: "running", updatedAt: NOW - 10_000 },
		{ id: "agent2", name: "研发线 A", kind: "project", status: "idle", updatedAt: NOW - 20_000 },
	];
	const openIssues: WireIssueSummary[] = [
		{
			id: "I101",
			title: "修复队列渲染",
			state: "open",
			priority: 1,
			assigneeId: "agent2",
			updatedAt: NOW - 1000,
			hasArtifacts: false,
			artifactCount: 0,
			sources: [],
		},
		{
			id: "I102",
			title: "完善看板列拖拽",
			state: "in_progress",
			priority: 1,
			assigneeId: "agent1",
			updatedAt: NOW - 2000,
			hasArtifacts: true,
			artifactCount: 1,
			sources: [],
		},
		{
			id: "I103",
			title: "等进行中发布",
			state: "doing",
			status: "doing",
			priority: 0,
			assigneeId: "user",
			updatedAt: NOW - 3000,
			hasArtifacts: false,
			artifactCount: 0,
			sources: [],
		},
		{
			id: "I104",
			title: "等待远端网关升级",
			state: "blocked",
			priority: 2,
			updatedAt: NOW - 4000,
			hasArtifacts: false,
			artifactCount: 0,
			sources: [],
		},
		{
			id: "I105",
			title: "长期观察项",
			state: "open",
			priority: 3,
			deferUntil: -1,
			updatedAt: NOW - 5000,
			hasArtifacts: false,
			artifactCount: 0,
			sources: [],
		},
	];
	const boot: BootstrapResponse = makeBootstrap({
		epoch: "ep-kanban",
		serverTime: NOW,
		actors,
		openIssues,
	});
	store.hydrate(boot);
	return store;
}

async function flushLazy(check: () => boolean, maxTicks = 100): Promise<void> {
	for (let i = 0; i < maxTicks; i++) {
		if (check()) return;
		await act(async () => {
			await new Promise((r) => setTimeout(r, 10));
		});
	}
}

describe("KanbanBoard", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		coldCache.clear();
		vi.restoreAllMocks();
	});

	it("renders KanbanBoard columns with calm 「等待前置」 label (no 「受阻」) and fires onSelectIssue with column list", () => {
		const store = makeStore();
		const onSelectIssue = vi.fn();

		act(() => {
			root.render(<KanbanBoard store={store} onSelectIssue={onSelectIssue} />);
		});

		const todoCol = container.querySelector('[data-kanban-column="todo"]');
		const doingCol = container.querySelector('[data-kanban-column="doing"]');
		const reviewCol = container.querySelector('[data-kanban-column="review"]');
		const blockedCol = container.querySelector('[data-kanban-column="blocked"]');
		const parkedCol = container.querySelector('[data-kanban-column="parked"]');

		expect(todoCol?.textContent).toContain("待办");
		expect(todoCol?.querySelector('[data-kanban-card="I101"]')?.getAttribute("title")).toBe("修复队列渲染");
		expect(doingCol?.textContent).toContain("进行中");
		expect(doingCol?.querySelector('[data-kanban-card="I102"]')?.getAttribute("title")).toBe("完善看板列拖拽");
		expect(reviewCol).toBeNull();
		expect(doingCol?.querySelector('[data-kanban-card="I103"]')?.getAttribute("title")).toBe("等进行中发布");
		expect(blockedCol?.textContent).toContain("等待前置");
		expect(blockedCol?.querySelector('[data-kanban-card="I104"]')?.getAttribute("title")).toBe("等待远端网关升级");
		expect(container.textContent).not.toContain("受阻");
		expect(parkedCol?.textContent).toContain("已搁置");
		expect(parkedCol?.querySelector('[data-kanban-card="I105"]')?.getAttribute("title")).toBe("长期观察项");

		const card = container.querySelector<HTMLButtonElement>('[data-kanban-card="I102"]');
		expect(card).not.toBeNull();
		expect(container.querySelector('[data-kanban-issue-id="I102"]')?.textContent).toBe("I102");
		expect(todoCol?.querySelector("header [data-issue-glyph]")?.getAttribute("data-issue-glyph")).toBe("todo");
		expect(doingCol?.querySelector("header [data-issue-glyph]")?.getAttribute("data-issue-glyph")).toBe("running");
		expect(blockedCol?.querySelector("header [data-issue-glyph]")?.getAttribute("data-issue-glyph")).toBe("blocked");
		expect(parkedCol?.querySelector("header [data-issue-glyph]")?.getAttribute("data-issue-glyph")).toBe("parked");
		expect(container.querySelector('[data-kanban-column="closed"] header [data-issue-glyph]')?.getAttribute("data-issue-glyph")).toBe("done");
		expect(container.querySelector('[data-kanban-jump="doing"] [data-issue-glyph]')?.getAttribute("data-issue-glyph")).toBe("running");

		act(() => {
			container.querySelector<HTMLButtonElement>('[data-kanban-priority-trigger="I102"]')?.click();
		});
		const prioOption = document.querySelector<HTMLButtonElement>('[data-kanban-priority-menu="I102"] [data-kanban-priority-option="1"]');
		expect(prioOption?.getAttribute("aria-selected")).toBe("true");
		expect(prioOption?.className).toContain("aria-selected:bg-selected");
		expect(prioOption?.className).not.toContain("aria-selected:bg-well");

		act(() => {
			card?.click();
		});
		expect(onSelectIssue).toHaveBeenCalledWith("I102", ["I103", "I102"]);
	});

	it("classifies open issues by meta.stage, issueDeps neutral 「等 #Ixxx」 blockers, and deferUntil parked state", () => {
		const store = new SyncStore();
		store.hydrate({
			epoch: "ep2",
			minSeq: 1,
			seq: 20,
			serverTime: NOW,
			build: "test",
			actors: [],
			openIssues: [
				{
					id: "I201",
					title: "明确 todo 的工单",
					state: "open",
					priority: 1,
					updatedAt: NOW - 1000,
					hasArtifacts: false,
					artifactCount: 0,
					meta: { stage: "todo" },
					sources: [],
				},
				{
					id: "I202",
					title: "stage 为 null 的工单",
					state: "open",
					priority: 1,
					updatedAt: NOW - 2000,
					hasArtifacts: false,
					artifactCount: 0,
					meta: { stage: null },
					sources: [],
				},
				{
					id: "I203",
					title: "正在进行中的工单",
					state: "open",
					priority: 2,
					updatedAt: NOW - 3000,
					hasArtifacts: false,
					artifactCount: 0,
					meta: { stage: "doing" },
					sources: [],
				},
				{
					id: "I204",
					title: "等进行中的工单",
					state: "open",
					priority: 2,
					updatedAt: NOW - 4000,
					hasArtifacts: false,
					artifactCount: 0,
					meta: { stage: "doing" },
					sources: [],
				},
				{
					id: "I205",
					title: "被依赖阻塞的工单",
					state: "open",
					priority: 2,
					updatedAt: NOW - 5000,
					hasArtifacts: false,
					artifactCount: 0,
					meta: { stage: "doing" },
					sources: [],
				},
				{
					id: "I206",
					title: "已搁置的工单",
					state: "open",
					priority: 3,
					deferUntil: -1,
					updatedAt: NOW - 6000,
					hasArtifacts: false,
					artifactCount: 0,
					sources: [],
				},
			],
			issueDeps: [
				{ id: "I201->I205", blockerId: "I201", blockedId: "I205", kind: "blocks", createdAt: NOW },
				{ id: "I999->I203", blockerId: "I999", blockedId: "I203", kind: "blocks", createdAt: NOW },
			],
			recentMessages: [],
			unreadRepliesCount: 0,
		});

		act(() => {
			root.render(<KanbanBoard store={store} />);
		});

		expect(container.querySelector('[data-kanban-card="I201"]')?.getAttribute("title")).toBe("明确 todo 的工单");
		expect(container.querySelector('[data-kanban-card="I202"]')?.getAttribute("title")).toBe("stage 为 null 的工单");
		expect(container.querySelector('[data-kanban-card="I206"]')?.getAttribute("title")).toBe("已搁置的工单");
		expect(container.querySelector('[data-kanban-card="I203"]')?.getAttribute("title")).toBe("正在进行中的工单");
		expect(container.querySelector('[data-kanban-column="review"]')).toBeNull();
		expect(container.querySelector('[data-kanban-card="I204"]')?.getAttribute("title")).toBe("等进行中的工单");
		const blockerBadge = container.querySelector('[data-kanban-blocker="I205"]');
		expect(blockerBadge?.textContent).toBe("等 #I201");
		expect(blockerBadge?.className).toContain("text-muted");
		expect(blockerBadge?.className).not.toContain("danger");
	});

	it("auto-assigns workspace root actor when moving or reopening unassigned issues to doing, while preserving existing assignees", async () => {
		const store = new SyncStore();
		const actors: WireActor[] = [
			{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW - 10_000 },
			{ id: "agent2", name: "研发线 A", kind: "project", status: "idle", updatedAt: NOW - 20_000 },
		];
		const unassignedDrag: WireIssueSummary = {
			id: "I4625A", title: "先记下来待拖拽", state: "todo", status: "todo", priority: 2, assigneeId: null,
			updatedAt: NOW - 1000, hasArtifacts: false, artifactCount: 0, sources: [],
		};
		const unassignedMenu: WireIssueSummary = {
			id: "I4625B", title: "先记下来待菜单移动", state: "todo", status: "todo", priority: 2, assigneeId: null,
			updatedAt: NOW - 2000, hasArtifacts: false, artifactCount: 0, sources: [],
		};
		const assignedIssue: WireIssueSummary = {
			id: "I4625C", title: "已有负责人的待办", state: "todo", status: "todo", priority: 1, assigneeId: "agent2",
			updatedAt: NOW - 3000, hasArtifacts: false, artifactCount: 0, sources: [],
		};
		const closedUnassigned: WireIssueSummary = {
			id: "I4625D", title: "已关闭的无负责人待办", state: "done", status: "done", priority: 2, assigneeId: null,
			updatedAt: NOW - 4000, hasArtifacts: false, artifactCount: 0, sources: [],
		};
		store.hydrate(makeBootstrap({
			epoch: "ep-i4625", serverTime: NOW, actors, openIssues: [unassignedDrag, unassignedMenu, assignedIssue],
		}));

		const jsonRes = (data: unknown, status = 200) =>
			new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

		// Serve recent done archive for closedUnassigned
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.startsWith("/api/issues?state=closed")) return jsonRes({ issues: [closedUnassigned] });
			return jsonRes({ issues: [] });
		});

		const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
		let seq = 50;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
			calls.push({ url, method, body });
			const id = decodeURIComponent(url.split("/")[3] ?? "");
			const existing = [unassignedDrag, unassignedMenu, assignedIssue, closedUnassigned].find((i) => i.id === id);
			const nextAssignee = body.assignee_id !== undefined ? (body.assignee_id as string | null) : (existing?.assigneeId ?? null);
			if ((method === "PATCH" || url.endsWith("/reopen")) && body.status === "doing" && !nextAssignee) {
				return jsonRes({ error: 'assignee_id is required when transitioning to "doing"' }, 400);
			}
			seq += 1;
			return jsonRes({
				ok: true, seq,
				issue: { ...existing, status: body.status, state: body.status, assigneeId: nextAssignee, deferUntil: null, updatedAt: NOW + seq },
			});
		}) as unknown as typeof fetch;

		const createDragTransfer = () => {
			const bag = new Map<string, string>();
			const dt = { get types() { return [...bag.keys()]; }, getData: (k: string) => bag.get(k) ?? "", setData: (k: string, v: string) => { bag.set(k, v); }, dropEffect: "move", effectAllowed: "move" };
			return (type: string) => {
				const ev = new Event(type, { bubbles: true, cancelable: true }) as unknown as DragEvent;
				Object.defineProperty(ev, "dataTransfer", { value: dt });
				return ev;
			};
		};

		act(() => root.render(<KanbanBoard store={store} fetchImpl={fetchImpl} />));
		await flushLazy(() => container.querySelector('[data-kanban-column="closed"] [data-kanban-card="I4625D"]') !== null);

		const doingCol = container.querySelector<HTMLElement>('[data-kanban-column="doing"]')!;

		const flushAsync = async () => {
			for (let i = 0; i < 4; i++) {
				await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
			}
		};

		// 1) Drag unassigned todo -> doing
		act(() => {
			const dragEv = createDragTransfer();
			container.querySelector<HTMLElement>('[data-kanban-card-shell="I4625A"]')!.dispatchEvent(dragEv("dragstart"));
			doingCol.dispatchEvent(dragEv("drop"));
		});
		await flushAsync();
		expect(doingCol.querySelector('[data-kanban-card="I4625A"]')).not.toBeNull();
		const dragCall = calls.find((c) => c.url === "/api/issues/I4625A" && c.method === "PATCH");
		expect(dragCall?.body).toMatchObject({ status: "doing", defer_until: null, stage: null, assignee_id: "agent1" });
		expect(store.getIssueById("I4625A")?.assigneeId).toBe("agent1");

		// 2) Move menu unassigned todo -> doing
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-trigger="I4625B"]')!.click());
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-menu="I4625B"] [data-kanban-move-to="doing"]')!.click());
		await flushAsync();
		expect(doingCol.querySelector('[data-kanban-card="I4625B"]')).not.toBeNull();
		const menuCall = calls.find((c) => c.url === "/api/issues/I4625B" && c.method === "PATCH");
		expect(menuCall?.body).toMatchObject({ status: "doing", defer_until: null, stage: null, assignee_id: "agent1" });
		expect(store.getIssueById("I4625B")?.assigneeId).toBe("agent1");

		// 3) Already-assigned todo -> doing keeps existing assignee untouched (no assignee_id override)
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-trigger="I4625C"]')!.click());
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-menu="I4625C"] [data-kanban-move-to="doing"]')!.click());
		await flushAsync();
		expect(doingCol.querySelector('[data-kanban-card="I4625C"]')).not.toBeNull();
		const assignedCall = calls.find((c) => c.url === "/api/issues/I4625C" && c.method === "PATCH");
		expect(assignedCall?.body).toMatchObject({ status: "doing", defer_until: null, stage: null });
		expect(assignedCall?.body.assignee_id).toBeUndefined();
		expect(store.getIssueById("I4625C")?.assigneeId).toBe("agent2");

		// 4) Reopen unassigned closed -> doing via menu supplies assignee_id
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-trigger="I4625D"]')!.click());
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-menu="I4625D"] [data-kanban-move-to="doing"]')!.click());
		await flushAsync();
		expect(doingCol.querySelector('[data-kanban-card="I4625D"]')).not.toBeNull();
		const reopenCall = calls.find((c) => c.url === "/api/issues/I4625D/reopen" && c.method === "POST");
		expect(reopenCall?.body).toEqual({ status: "doing", assignee_id: "agent1" });
		expect(store.getIssueById("I4625D")?.assigneeId).toBe("agent1");
	});
});
