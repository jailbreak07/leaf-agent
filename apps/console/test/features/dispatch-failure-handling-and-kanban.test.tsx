// @vitest-environment jsdom
import type { BootstrapResponse, WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ConversationsPage } from "@/features/conversations/ConversationsPage.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { ResourcesPane } from "@/features/monitor/ResourcesPane.tsx";
import { SpendQuotaView } from "@/features/settings/SpendQuotaView.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes } from "../helpers/fixtures.ts";
import { flushMicrotasks, setFieldValue } from "../helpers/dom.ts";

const NOW = Date.UTC(2026, 11, 19, 8, 0, 0);

function makeIssue(id: string, title: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return {
		id, title, state: "todo", status: "todo", priority: 2, updatedAt: NOW - 1_000,
		hasArtifacts: false, artifactCount: 0, sources: [], ...overrides,
	};
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return {
		onboardingDone: true, epoch: "ep-i3903", minSeq: 1, seq: 10, serverTime: NOW, build: "test",
		actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
		openIssues: [], issueDeps: [], recentMessages: [], unreadRepliesCount: 0,
		...overrides,
	};
}

function dragCardTo(container: HTMLElement, issueId: string, targetCol: HTMLElement): void {
	const bag = new Map<string, string>();
	const dt = {
		get types() { return [...bag.keys()]; },
		getData: (k: string) => bag.get(k) ?? "",
		setData: (k: string, v: string) => { bag.set(k, v); },
		effectAllowed: "move",
		dropEffect: "move",
	};
	const make = (type: string) => {
		const ev = new Event(type, { bubbles: true, cancelable: true }) as Event & { dataTransfer?: typeof dt };
		ev.dataTransfer = dt;
		return ev;
	};
	container.querySelector<HTMLElement>(`[data-kanban-card-shell="${issueId}"]`)!.dispatchEvent(make("dragstart"));
	targetCol.dispatchEvent(make("dragover"));
	targetCol.dispatchEvent(make("drop"));
}

describe("Console fixes & interactive Kanban", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
	});

	it.each([
		["title", {}], ["body", { ctrlKey: true }], ["body", { metaKey: true }],
	] as const)("submits from %s with Enter %o outside IME composition", async (field, modifiers) => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const posts: string[] = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			if (init?.method === "POST") posts.push(String(input));
			return jsonRes({ issue: makeIssue("I99", "整理周报"), seq: 11 }, 201);
		};
		act(() => root.render(<KanbanBoard store={store} fetchImpl={fetchImpl} />));
		act(() => container.querySelector<HTMLButtonElement>("[data-kanban-new-issue]")!.click());
		const title = container.querySelector<HTMLInputElement>("[data-create-issue-title]")!;
		const body = container.querySelector<HTMLTextAreaElement>("[data-create-issue-body]")!;
		const enter = (target: HTMLElement, options: KeyboardEventInit) => {
			const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", ...options });
			act(() => { target.dispatchEvent(event); });
			return event.defaultPrevented;
		};
		act(() => setFieldValue(title, "整理周报"));
		const target = field === "title" ? title : body;
		expect(enter(target, { ...modifiers, isComposing: true })).toBe(false);
		expect(enter(body, {})).toBe(false);
		expect(posts).toEqual([]);
		expect(enter(target, modifiers)).toBe(true);
		await flushMicrotasks();
		expect(posts).toEqual(["/api/issues", "/api/issues/I99/say"]);
		expect(container.querySelector("dialog[open]")).toBeNull();
	});

	it.each([
		["title", {}], ["body", { ctrlKey: true }], ["body", { metaKey: true }],
	] as const)("ignores IME keyCode=229 and active composition Enter on %s without creating or dispatching",
		async (field, modifiers) => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const posts: string[] = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			if (init?.method === "POST") posts.push(String(input));
			return jsonRes({ issue: makeIssue("I100", "中文标题测试"), seq: 12 }, 201);
		};
		act(() => root.render(<KanbanBoard store={store} fetchImpl={fetchImpl} />));
		act(() => container.querySelector<HTMLButtonElement>("[data-kanban-new-issue]")!.click());
		const title = container.querySelector<HTMLInputElement>("[data-create-issue-title]")!;
		const body = container.querySelector<HTMLTextAreaElement>("[data-create-issue-body]")!;
		const target = field === "title" ? title : body;
		const dispatchEnter = (options: KeyboardEventInit & { keyCode?: number } = {}) => {
			const { keyCode, ...init } = options;
			const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", ...modifiers, ...init });
			if (keyCode !== undefined) Object.defineProperty(event, "keyCode", { value: keyCode });
			act(() => { target.dispatchEvent(event); });
			return event.defaultPrevented;
		};
		act(() => setFieldValue(title, "中文标题测试"));
		// Chromium / WebKit IME candidate confirm Enter: keyCode === 229 with isComposing === false
		expect(dispatchEnter({ isComposing: false, keyCode: 229 })).toBe(false);
		// Active composition session (compositionstart -> keydown -> compositionend)
		act(() => { target.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
		expect(dispatchEnter({ isComposing: false })).toBe(false);
		act(() => { target.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
		// Interrupted composition cleared on blur does not get stuck
		act(() => {
			target.focus();
			target.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
			target.blur();
		});
		expect(posts).toEqual([]);
		expect(container.querySelector("dialog[open]")).not.toBeNull();
		// Plain Enter after composition ends still submits normally
		expect(dispatchEnter({ isComposing: false })).toBe(true);
		await flushMicrotasks();
		expect(posts).toEqual(["/api/issues", "/api/issues/I100/say"]);
		expect(container.querySelector("dialog[open]")).toBeNull();
	});

	it.each([403,
		503])("keeps HTTP %i errors inside the creation dialog, clears errors on cancel, and preserves draft priority",
		async (status) => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const fetchImpl = async () => jsonRes({ error: "offline" }, status);
		act(() => root.render(<KanbanBoard store={store} fetchImpl={fetchImpl} />));
		const click = (selector: string) => act(() => container.querySelector<HTMLButtonElement>(selector)!.click());
		click("[data-kanban-new-issue]");
		click('[data-create-issue-priority="1"]');
		act(() => setFieldValue(container.querySelector<HTMLInputElement>("[data-create-issue-title]")!, "整理周报"));
		click("[data-create-issue-save]");
		await flushMicrotasks();
		expect(container.querySelector('dialog[open] [role="alert"]')?.textContent).toContain("创建工单失败");
		click("dialog footer button");
		click("[data-kanban-new-issue]");
		expect(container.querySelector('dialog [role="alert"]')).toBeNull();
		expect(container.querySelector('[data-create-issue-priority="1"]')?.getAttribute("aria-checked")).toBe("true");
	});

	it("keeps the created issue when dispatch fails and directs the user to the existing thread", async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			if (String(input) === "/api/issues") return jsonRes({ issue: makeIssue("I99", "整理周报"), seq: 11 }, 201);
			if (String(input).endsWith("/say")) return jsonRes({ error: "offline" }, 503);
			return jsonRes({ issues: [] });
		});
		act(() => root.render(<><KanbanBoard store={store} fetchImpl={fetchImpl} /><ToastHost /></>));
		act(() => container.querySelector<HTMLButtonElement>("[data-kanban-new-issue]")!.click());
		act(() => setFieldValue(container.querySelector<HTMLInputElement>("[data-create-issue-title]")!, "整理周报"));
		act(() => container.querySelector<HTMLButtonElement>("[data-create-issue-submit]")!.click());
		await flushMicrotasks();
		expect(store.getIssueById("I99")?.title).toBe("整理周报");
		expect(document.body.textContent).toContain("I99 已创建，但未确认送达 Leaf");
		expect(container.querySelector("dialog[open]")).toBeNull();
	});

	it("Kanban card title uses line-clamp-2 without conflicting display:block class", () => {
		const store = new SyncStore();
		const longTitle = "超长标题回归测试：移除冲突的 block 类确保真机 Chromium 下 display:-webkit-box 生效并严格 2 行截断";
		store.hydrate(makeBootstrap({ openIssues: [makeIssue("I3903", longTitle, { state: "doing", status: "doing" })] }));

		act(() => root.render(<KanbanBoard store={store} />));

		const titleEl = container.querySelector<HTMLElement>(`[data-kanban-card="I3903"][title="${longTitle}"] span`);
		expect(titleEl).not.toBeNull();
		const tokens = titleEl!.className.split(/\s+/);
		expect(tokens).toContain("line-clamp-2");
		expect(tokens).not.toContain("block");
	});

	it("SpendQuotaView and ResourcesPane reuse describeActorContext to eliminate anonymous 后台助手 labels", async () => {
		const store = new SyncStore();
		const actors: WireActor[] = [
			{ id: "agent1", name: "Master", kind: "root", status: "idle", spentCents: 400, updatedAt: NOW },
			{ id: "agy:del-sim-11111111", name: "agy:del-sim-11111111", kind: "worker", status: "running",
				model: "delegate:agy", issueId: "I3903", statusLine: "修复看板 2 行截断样式", spentCents: 640, updatedAt: NOW },
			{ id: "del-model-22222222", name: "del-model-22222222", kind: "worker", status: "running",
				model: "delegate:codex", issueId: "I3904", spentCents: 520, updatedAt: NOW },
			{ id: "del-claude-33333333", name: "del-claude-33333333", kind: "worker", status: "exited",
				model: "delegate:claude", statusLine: "验证侧栏时间截断修复", spentCents: 440, updatedAt: NOW },
		];
		store.hydrate(makeBootstrap({
			actors,
			openIssues: [
				makeIssue("I3903", "看板卡片超长标题 2 行截断"),
				makeIssue("I3904", "设置页与资源页复用成员上下文"),
			],
		}));

		const spendFetch = vi.fn(async () => jsonRes({
			window: "24h", totalUsd: 20, pools: [],
			byActor: store.getActors().map(({ id, spentCents }) => ({ actorId: id, billedCostCents: spentCents })),
			breakdown: [{ id: "root", label: "Master", amountUsd: 20, sharePct: 100 }],
			destinations: [],
		})) as unknown as typeof fetch;

		act(() => root.render(<SpendQuotaView timeWindow="24h" cache={new ColdCache()} store={store}
			fetchImpl={spendFetch} />));
		await flushMicrotasks();

		const breakdownText = container.querySelector("[data-spend-breakdown]")?.textContent ?? "";
		expect(breakdownText).toContain("I3903 看板卡片超长标题 2 行截断 · Antigravity");
		expect(breakdownText).toContain("I3904 设置页与资源页复用成员上下文 · Codex");
		expect(breakdownText).toContain("验证侧栏时间截断修复 · Claude");
		expect(breakdownText).toContain("Leaf Agent");
		expect(breakdownText).not.toContain("后台助手");

		// ResourcesPane running tasks list
		const m = <T extends number | string>(value: T | null, unit = "") => ({ value, unit, source: "probe",
			window: "instant", limit: null });
		const resFetch = vi.fn(async () => jsonRes({
			sampledAt: NOW,
			verdict: { level: "ok", label: "正常", culprit: null },
			blocks: {
				host: { hostname: "dev", cpuCores: 8, cpuLoad1m: m(0.5, "load"), cpuPct: m(12, "%"),
					ramUsedGb: m(4, "GB"), ramPct: m(25, "%"), diskUsedGb: m(20, "GB"), diskPct: m(20, "%"),
						diskDailyNetGrowthGb: m(0, "GB/day"), diskEstDaysRemaining: m(99, "days"), stateDbMb: m(5, "MB") },
				services: { totalRssMb: m(100, "MB"), totalCpuPct: m(5, "%"), totalPids: m(3, "pids"), items: [] },
				ci: { mainSha: m("abc"), mainCommitAgeMin: m(2), openWorktrees: m(2), mergesPerHour: m(1), queueDepth: m(0) },
				eventLoop: { gatewayP95Ms: m(2), gatewayMaxMs: m(4), gatewayStallCount: m(0), kernelP95Ms: m(
					2), kernelMaxMs: m(4), kernelStallCount: m(0) },
				projects: {
					activeWorkers: m(2), runningWorkers: m(2),
					items: [
						{ id: "agy:del-sim-11111111", name: "agy:del-sim-11111111", kind: "worker", status: "running",
							runningDurationSec: m(45, "s"), tokensPerMin: m(null), rssMb: m(120, "MB"), cpuPct: m(4, "%") },
						{ id: "del-model-22222222", name: "del-model-22222222", kind: "worker", status: "running",
							runningDurationSec: m(120, "s"), tokensPerMin: m(null), rssMb: m(90, "MB"), cpuPct: m(2, "%") },
					],
				},
			},
		})) as unknown as typeof fetch;

		act(() => root.render(<ResourcesPane store={store} fetchImpl={resFetch} />));
		await flushMicrotasks();

		const row1 = container.querySelector('[data-resource-worker="agy:del-sim-11111111"]')?.textContent ?? "";
		const row2 = container.querySelector('[data-resource-worker="del-model-22222222"]')?.textContent ?? "";
		expect(row1).toContain("看板卡片超长标题 2 行截断");
		expect(row1).toContain("Antigravity");
		expect(row1).toContain("修复看板 2 行截断样式");
		expect(row1).not.toContain("后台助手");
		expect(row2).toContain("设置页与资源页复用成员上下文");
		expect(row2).toContain("Codex");
		expect(row2).not.toContain("后台助手");
	});

	it("ConversationsPage sidebar truncates long model names and keeps status + relative time single-line nowrap", () => {
		localStorage.setItem("leaf.chat.treeOpen", "true");
		const store = new SyncStore();
		const longModelWorker: WireActor = {
			id: "del-claude-longmodel",
			name: "del-claude-longmodel",
			kind: "worker",
			status: "exited",
			parentId: "agent1",
			model: "api:anthropic/claude-sonnet-4-6-20260514",
			issueId: "I3905",
			updatedAt: NOW - 3_600_000,
		};
		store.hydrate(makeBootstrap({
			actors: [
				{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW },
				longModelWorker,
			],
			openIssues: [makeIssue("I3905", "左侧对话列表状态标签防折行")],
		}));

		act(() => {
			root.render(
				<ConversationsPage
					actorId={longModelWorker.id}
					store={store}
					onSelectActor={() => {}}
					onOpenIssue={() => {}}
					renderConversation={() => <div>chat</div>}
				/>,
			);
		});

		act(() => container.querySelector<HTMLButtonElement>('[data-branch-filter="all"]')!.click());
		const row = container.querySelector<HTMLElement>(`[data-actor-row="${longModelWorker.id}"]`)!;
		const modelEl = row.querySelector<HTMLElement>("[data-actor-row-model]")!;
		const statusEl = row.querySelector<HTMLElement>("[data-actor-row-status]")!;
		const timeEl = row.querySelector<HTMLElement>("[data-actor-row-time]")!;

		expect(modelEl.className.split(/\s+/)).toContain("truncate");
		expect(modelEl.className.split(/\s+/)).toContain("min-w-0");
		expect(modelEl.className.split(/\s+/)).not.toContain("shrink-0");
		expect(modelEl.getAttribute("title")).toBe("claude-sonnet-4-6-20260514");

		expect(statusEl.textContent).toBe("已结束");
		expect(statusEl.className.split(/\s+/)).toContain("shrink-0");
		expect(statusEl.className.split(/\s+/)).toContain("whitespace-nowrap");

		expect(timeEl.className.split(/\s+/)).toContain("shrink-0");
		expect(timeEl.className.split(/\s+/)).toContain("whitespace-nowrap");
		expect(timeEl.className.split(/\s+/)).not.toContain("truncate");
	});

	it(
		"KanbanBoard supports creating issues, quick priority edits, drag-drop & menu column moves, " +
			"rollback toasts, and read-only guardrails",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			openIssues: [
				makeIssue("I201", "待办测试单", { state: "todo", status: "todo", priority: 2 }),
				makeIssue("I202", "进行中测试单", { state: "doing", status: "doing", priority: 1 }),
				makeIssue("I203", "被阻塞测试单", { state: "todo", status: "todo", priority: 2 }),
				makeIssue("I204", "待审批测试单", { state: "doing", status: "doing", priority: 0 }),
				makeIssue("I205", "搁置项目工单", { state: "todo", status: "todo", priority: 2, projectHeld: true }),
			],
			issueDeps: [{ id: "dep-1", blockerId: "I202", blockedId: "I203", kind: "blocks" }],
		}));

		const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
		let failNextPatch = false;
		let seq = 20;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
			calls.push({ url, method, body });

			if (url === "/api/issues" && method === "POST") {
				seq += 1;
				return jsonRes({ ok: true, seq, issue: { id: `I${300 + seq}`, title: body.title,
					assignee_id: body.assignee, status: "todo", state: "todo", priority: body.priority ?? 2,
						updatedAt: NOW + seq } }, 201);
			}
			if (url.startsWith("/api/issues/") && method === "PATCH") {
				if (failNextPatch) {
					failNextPatch = false;
					return jsonRes({ error: "服务器暂时拒绝修改" }, 403);
				}
				const id = decodeURIComponent(url.split("/")[3]!);
				const cur = store.getIssueById(id)!;
				seq += 1;
				return jsonRes({
					ok: true, seq,
					issue: {
						...cur,
						...(body.priority !== undefined ? { priority: body.priority } : {}),
						...(body.status !== undefined ? { status: body.status, state: body.status } : {}),
						...(body.defer_until !== undefined ? { defer_until: body.defer_until, deferUntil: body.defer_until } : {}),
						updatedAt: NOW + seq,
					},
				});
			}
			if (url.endsWith("/close") && method === "POST") {
				const id = decodeURIComponent(url.split("/")[3]!);
				const cur = store.getIssueById(id)!;
				seq += 1;
				return jsonRes({ ok: true, seq, issue: { ...cur, status: "done", state: "done", defer_until: null,
					updatedAt: NOW + seq } });
			}
			if (url.endsWith("/reopen") && method === "POST") {
				const id = decodeURIComponent(url.split("/")[3]!);
				const cur = store.getIssueById(id)!;
				const st = body.status === "doing" ? "doing" : "todo";
				seq += 1;
				return jsonRes({ ok: true, seq, issue: { ...cur, status: st, state: st, defer_until: null,
					updatedAt: NOW + seq } });
			}
			return jsonRes({ issues: [] });
		}) as unknown as typeof fetch;

		act(() => root.render(<><KanbanBoard store={store} fetchImpl={fetchImpl} /><ToastHost /></>));
		await flushMicrotasks();

		// 1) Create new issue via minimal form
		act(() => container.querySelector<HTMLButtonElement>("[data-kanban-new-issue]")!.click());
		const titleInput = container.querySelector<HTMLInputElement>("[data-create-issue-title]")!;
		const bodyInput = container.querySelector<HTMLTextAreaElement>("[data-create-issue-body]")!;
		act(() => {
			setFieldValue(titleInput, "补齐看板直建工单");
			setFieldValue(bodyInput, "验收标题、优先级与说明提交");
			container.querySelector<HTMLButtonElement>('[data-create-issue-priority="1"]')!.click();
		});
		act(() => container.querySelector<HTMLButtonElement>("[data-create-issue-save]")!.click());
		await flushMicrotasks();

		const createCall = calls.find((c) => c.url === "/api/issues" && c.method === "POST");
		expect(createCall?.body).toEqual({
			title: "补齐看板直建工单", priority: 1, assignee: null, body: "验收标题、优先级与说明提交",
			clientMutationId: expect.any(String), idempotencyKey: createCall?.body.clientMutationId,
		});
		expect(container.querySelector('[data-kanban-column="todo"]')?.textContent).toContain("补齐看板直建工单");

		expect(container.querySelector('[data-kanban-card-shell="I321"] [data-kanban-assignee]')?.textContent).toBe("未指派");
		expect(calls.some(c => c.url.endsWith("/say"))).toBe(false);
		act(() => container.querySelector<HTMLButtonElement>("[data-kanban-new-issue]")!.click());
		act(() => setFieldValue(titleInput, "整理周报"));
		act(() => container.querySelector<HTMLButtonElement>("[data-create-issue-submit]")!.click());
		await flushMicrotasks();
		expect(calls.filter(c => c.url === "/api/issues" && c.method === "POST")[1]?.body).toMatchObject(
			{ title: "整理周报", assignee: "agent1", priority: 2 });
		expect(container.querySelector('[data-kanban-card-shell="I322"] [data-kanban-assignee]')
			?.textContent).toContain("Leaf");
		expect(calls.filter(c => c.url.endsWith("/say"))).toEqual([{ url: "/api/issues/I322/say",
			method: "POST", body: { text: expect.stringContaining("开始处理"), seenRequestSeqs: [] } }]);

		// 2) Quick priority change + failure rollback
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-priority-trigger="I201"]')!.click());
		act(() => document.querySelector<HTMLButtonElement>(
			'[data-kanban-priority-menu="I201"] [data-kanban-priority-option="0"]')!.click());
		await flushMicrotasks();
		expect(store.getIssueById("I201")?.priority).toBe(0);
		expect(calls.some((c) => c.url === "/api/issues/I201" && c.method === "PATCH" && c.body.priority === 0)).toBe(true);

		failNextPatch = true;
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-priority-trigger="I201"]')!.click());
		act(() => document.querySelector<HTMLButtonElement>(
			'[data-kanban-priority-menu="I201"] [data-kanban-priority-option="3"]')!.click());
		await flushMicrotasks();
		expect(store.getIssueById("I201")?.priority).toBe(0); // rolled back!
		expect(container.textContent).toContain("修改优先级失败，已回滚");

		// 3) Drag I201 from todo -> doing, then doing -> parked, then parked -> closed, then menu reopen -> doing
		const doingCol = container.querySelector<HTMLElement>('[data-kanban-column="doing"]')!;
		const parkedCol = container.querySelector<HTMLElement>('[data-kanban-column="parked"]')!;
		const closedCol = container.querySelector<HTMLElement>('[data-kanban-column="closed"]')!;
		const blockedCol = container.querySelector<HTMLElement>('[data-kanban-column="blocked"]')!;

		act(() => { dragCardTo(container, "I201", doingCol); });
		await flushMicrotasks();
		expect(doingCol.querySelector('[data-kanban-card="I201"]')).not.toBeNull();
		expect(calls.some((c) => c.url === "/api/issues/I201" && c.body.status === "doing" &&
			c.body.defer_until === null)).toBe(true);

		// Drag doing -> parked
		act(() => { dragCardTo(container, "I201", parkedCol); });
		await flushMicrotasks();
		expect(parkedCol.querySelector('[data-kanban-card="I201"]')).not.toBeNull();
		expect(calls.some((c) => c.url === "/api/issues/I201" && c.body.defer_until === -1)).toBe(true);

		// Drag parked -> closed (uses POST /close) & closed card priority stays read-only
		act(() => { dragCardTo(container, "I201", closedCol); });
		await flushMicrotasks();
		expect(closedCol.querySelector('[data-kanban-card="I201"]')).not.toBeNull();
		expect(closedCol.querySelector('[data-kanban-priority-trigger="I201"]')).toBeNull();
		expect(calls.some((c) => c.url === "/api/issues/I201/close" && c.method === "POST")).toBe(true);

		// Move closed -> doing via keyboard/mobile menu (uses POST /reopen)
		act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-trigger="I201"]')!.click());
		act(() => container.querySelector<HTMLButtonElement>(
			'[data-kanban-move-menu="I201"] [data-kanban-move-to="doing"]')!.click());
		await flushMicrotasks();
		expect(doingCol.querySelector('[data-kanban-card="I201"]')).not.toBeNull();
		expect(calls.some((c) => c.url === "/api/issues/I201/reopen" && c.body.status === "doing")).toBe(true);

		// Drag failure rolls back to original column with danger toast
		failNextPatch = true;
		act(() => { dragCardTo(container, "I201", parkedCol); });
		await flushMicrotasks();
		expect(doingCol.querySelector('[data-kanban-card="I201"]')).not.toBeNull();
		expect(container.textContent).toContain("移动失败，已回滚");

		// 4) Read-only guardrails: 0 API calls when violated
		const countBeforeGuards = calls.length;
		// Cannot drop into derived blocked column
		act(() => { dragCardTo(container, "I201", blockedCol); });
		// Cannot drag dependency-blocked card I203 into doing
		act(() => { dragCardTo(container, "I203", doingCol); });
		// Cannot drag held-project parked card I205 into doing
		act(() => { dragCardTo(container, "I205", doingCol); });
		await flushMicrotasks();

		expect(calls.length).toBe(countBeforeGuards);
		expect(blockedCol.querySelector('[data-kanban-card="I203"]')).not.toBeNull();
		expect(parkedCol.querySelector('[data-kanban-card="I205"]')).not.toBeNull();

		// dragging I204 into closed calls only the issue endpoint
		act(() => { dragCardTo(container, "I204", closedCol); });
		await flushMicrotasks();
		expect(closedCol.querySelector('[data-kanban-card="I204"]')).not.toBeNull();
		expect(calls.some((c) => c.url === "/api/issues/I204/close" && c.method === "POST")).toBe(true);
		expect(calls.some((c) => c.url.includes("/api/approvals/"))).toBe(false);
	});

	it("rejects plain-text and spoofed drops on Kanban columns while allowing genuine card drags", async () => {
		const store = new SyncStore();
		const issue = makeIssue("I3502", "核心任务不可被纯文本误关单", { status: "todo" });
		store.hydrate(makeBootstrap({ openIssues: [issue] }));
		const calls: Array<{ url: string; method: string }> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			calls.push({ url, method });
			return jsonRes({ issue: { ...issue, status: "done", state: "done", updatedAt: NOW + 10 }, seq: 20 });
		}) as unknown as typeof fetch;
		vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonRes({ issues: [] }));

		act(() => root.render(<KanbanBoard store={store} fetchImpl={fetchImpl} />));
		await flushMicrotasks();

		const makeDt = (initial?: Record<string, string>) => {
			const bag = new Map<string, string>(Object.entries(initial ?? {}));
			return {
				bag,
				dt: {
					get types() { return [...bag.keys()]; },
					getData: (k: string) => bag.get(k) ?? "",
					setData: (k: string, v: string) => { bag.set(k, v); },
					effectAllowed: "none",
					dropEffect: "none",
				},
			};
		};
		const dragEv = (type: string, dt: ReturnType<typeof makeDt>["dt"]) => {
			const ev = new Event(type, { bubbles: true, cancelable: true }) as Event & { dataTransfer?: typeof dt };
			ev.dataTransfer = dt;
			return ev;
		};

		const search = container.querySelector<HTMLInputElement>("[data-kanban-search]")!;
		act(() => setFieldValue(search, "I3502"));
		const todoCol = container.querySelector<HTMLElement>('[data-kanban-column="todo"]')!;
		const closedCol = container.querySelector<HTMLElement>('[data-kanban-column="closed"]')!;
		const doingCol = container.querySelector<HTMLElement>('[data-kanban-column="doing"]')!;

		// 1) Dragging selected plain text "" from filter box over & onto closed/doing columns must be ignored
		const textDt = makeDt({ "text/plain": "I3502" }).dt;
		const overText = dragEv("dragover", textDt);
		const dropTextClosed = dragEv("drop", textDt);
		const dropTextDoing = dragEv("drop", textDt);
		act(() => {
			closedCol.dispatchEvent(overText);
			closedCol.dispatchEvent(dropTextClosed);
			doingCol.dispatchEvent(dropTextDoing);
		});
		await flushMicrotasks();
		expect(overText.defaultPrevented).toBe(false);
		expect(dropTextClosed.defaultPrevented).toBe(false);
		expect(closedCol.getAttribute("data-kanban-drop-active")).toBeNull();
		expect(calls).toEqual([]);
		expect(todoCol.querySelector('[data-kanban-card="I3502"]')).not.toBeNull();

		// 2) Spoofed external custom MIME without internal card dragstart must be ignored
		const spoofDt = makeDt({ "application/x-leaf-kanban-issue": "I3502" }).dt;
		const overSpoof = dragEv("dragover", spoofDt);
		const dropSpoof = dragEv("drop", spoofDt);
		act(() => {
			closedCol.dispatchEvent(overSpoof);
			closedCol.dispatchEvent(dropSpoof);
		});
		await flushMicrotasks();
		expect(overSpoof.defaultPrevented).toBe(false);
		expect(dropSpoof.defaultPrevented).toBe(false);
		expect(calls).toEqual([]);

		// 3) Dragging selected text bubbling from a child inside a card must NOT initiate a card drag
		const innerTextDt = makeDt({ "text/plain": "I3502" });
		const innerSpan = container.querySelector<HTMLElement>('[data-kanban-card="I3502"] span')!;
		act(() => {
			innerSpan.dispatchEvent(dragEv("dragstart", innerTextDt.dt));
			closedCol.dispatchEvent(dragEv("drop", innerTextDt.dt));
		});
		await flushMicrotasks();
		expect(innerTextDt.bag.has("application/x-leaf-kanban-issue")).toBe(false);
		expect(calls).toEqual([]);

		// 4) Stale drag state (dragstart without dragend) + plain-text drop must NOT move or close the card
		const staleStart = makeDt();
		const plainDrop = makeDt({ "text/plain": "I3502" });
		act(() => {
			container.querySelector<HTMLElement>('[data-kanban-card-shell="I3502"]')!.dispatchEvent(dragEv(
				"dragstart", staleStart.dt));
			closedCol.dispatchEvent(dragEv("drop", plainDrop.dt));
		});
		await flushMicrotasks();
		expect(calls).toEqual([]);
		expect(todoCol.querySelector('[data-kanban-card="I3502"]')).not.toBeNull();

		// 5) Genuine card drag (dragstart on card shell -> dragover -> drop with shared DataTransfer) still closes cleanly
		const real = makeDt();
		const overReal = dragEv("dragover", real.dt);
		const dropReal = dragEv("drop", real.dt);
		act(() => {
			container.querySelector<HTMLElement>('[data-kanban-card-shell="I3502"]')!.dispatchEvent(dragEv(
				"dragstart", real.dt));
		});
		expect(real.bag.get("application/x-leaf-kanban-issue")).toBe("I3502");
		expect(real.bag.has("text/plain")).toBe(false);
		act(() => {
			closedCol.dispatchEvent(overReal);
			closedCol.dispatchEvent(dropReal);
		});
		await flushMicrotasks();
		expect(overReal.defaultPrevented).toBe(true);
		expect(dropReal.defaultPrevented).toBe(true);
		expect(calls).toEqual([{ url: "/api/issues/I3502/close", method: "POST" }]);
		expect(closedCol.querySelector('[data-kanban-card="I3502"]')).not.toBeNull();
	});
});
