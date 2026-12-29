// @vitest-environment jsdom
import type { WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import type { SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ConversationsPage } from "@/features/conversations/ConversationsPage.tsx";
import { buildActorIssueIndex, issuesForActor } from "@/features/conversations/worklines-model.ts";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushLazy, setInputValue } from "../../helpers/dom.ts";
import { makeStore as makeStoreBase } from "../../helpers/fixtures.ts";

const NOW = 1_765_000_000_000;

function makeStore(): SyncStore {
	return makeStoreBase({
		epoch: "ep-chat-w3",
		serverTime: NOW,
		actors: [
			{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW - 10_000 },
			{ id: "agent2", name: "旧工作线名称", kind: "project", status: "running", updatedAt: NOW - 5_000 },
		],
		openIssues: [
			{
				id: "I401",
				title: "关联工作线工单",
				state: "in_progress",
				priority: 1,
				assigneeId: "agent2",
				updatedAt: NOW - 4_000,
				hasArtifacts: false,
				artifactCount: 0,
				sources: [],
			},
		],
	});
}

describe("ConversationsPage (/chat slim layout, persisted panels & inline rename)", () => {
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
		act(() => {
			root.unmount();
		});
		container.remove();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("respects a saved collapsed tree, persists toggle to localStorage, and supports inline actor rename via PATCH", async () => {
		localStorage.setItem("leaf.chat.treeOpen", "false");
		const store = makeStore();
		const patchCalls: Array<{ url: string; method: string; body: unknown }> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const method = init?.method ?? "GET";
				const body = init?.body ? JSON.parse(String(init.body)) : undefined;
				patchCalls.push({ url, method, body });
				return new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}),
		);

		act(() => {
			root.render(
				<ConversationsPage
					actorId="agent2"
					store={store}
					onSelectActor={() => {}}
					onOpenIssue={() => {}}
					renderConversation={(ctx) => (
						<div data-test-conv="">
							{ctx.headerLeading}
							{ctx.headerTrailing}
							<span data-active-actor-name="">{ctx.actor.name}</span>
						</div>
					)}
				/>,
			);
		});

		const page = container.querySelector<HTMLElement>("[data-conversations-page]")!;
		expect(page.getAttribute("data-chat-tree-open")).toBe("false");
		expect(page.getAttribute("data-chat-issues-open")).toBe("false");
		expect(container.querySelector("[data-branch-tree]")).toBeNull();
		expect(container.querySelector("[data-branch-summary-pane]")).toBeNull();

		// Expand worklines tree -> persists to localStorage
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-chat-toggle-tree]")?.click();
		});
		expect(page.getAttribute("data-chat-tree-open")).toBe("true");
		expect(container.querySelector("[data-branch-tree]")).not.toBeNull();
		expect(localStorage.getItem("leaf.chat.treeOpen")).toBe("true");

		// Inline rename agent2 in worklines tree
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-rename-actor="agent2"]')?.click();
		});
		const input = container.querySelector<HTMLInputElement>('[data-actor-rename-input="agent2"]');
		expect(input).not.toBeNull();
		const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
		await act(async () => {
			setter?.call(input, "新工作线名称");
			input!.dispatchEvent(new Event("input", { bubbles: true }));
			input!.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await act(async () => {
			input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(patchCalls.some((c) => c.method === "PATCH" && c.url.includes("/api/agents/agent2"))).toBe(true);
		expect(store.actors.get("agent2")?.name).toBe("新工作线名称");
		expect(container.querySelector("[data-active-actor-name]")?.textContent).toBe("新工作线名称");

		// Left-rail actor rows use keyboard-only focus-visible outline and blur on mouse click (no stuck green focus ring)
		act(() => container.querySelector<HTMLButtonElement>('[data-branch-filter="all"]')!.click());
		const rootRowBtn = container.querySelector<HTMLButtonElement>('[data-actor-row="agent1"]')!;
		expect(rootRowBtn.className).toContain("outline-none");
		expect(rootRowBtn.className).toContain("focus-visible:outline-2");
		act(() => {
			rootRowBtn.focus();
			rootRowBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
		});
		expect(document.activeElement).not.toBe(rootRowBtn);
	});

	it("includes paused and failed assistants in the active filter without showing an idle root or closed history", () => {
		const statuses = ["idle", "closed", "killed", "exited", "stopped", "paused", "held", "failed", "error", "running", "waiting"] as const;
		const actors = statuses.map((status): WireActor => ({ id: status, name: status, kind: "worker", status, updatedAt: Date.now() }));
		const store = makeStoreBase({ actors: [{ id: "agent1", name: "Leaf", kind: "root", status: "idle", updatedAt: Date.now() }, ...actors] });
		localStorage.setItem("leaf.chat.treeOpen", "true");
		act(() => root.render(<ConversationsPage actorId="closed" store={store} onSelectActor={() => {}} onOpenIssue={() => {}}
			renderConversation={ctx => <div data-selected={ctx.actor.id} />} />));
		const rows = () => [...container.querySelectorAll<HTMLElement>("[data-actor-row]")].map(row => row.dataset.actorRow);
		const active = container.querySelector<HTMLButtonElement>('[data-branch-filter="active"]')!;
		expect(active.textContent).toBe("活跃6");
		expect(active.className).toContain("bg-selected");
		expect(active.className).not.toContain("bg-inverse");
		expect(rows().sort()).toEqual(["error", "failed", "held", "paused", "running", "waiting"]);
		expect(container.querySelector('[data-actor-row="held"] .bg-warn')).not.toBeNull();
		expect(container.querySelector('[data-actor-row="paused"] .bg-warn')).not.toBeNull();
		expect(container.querySelector('[data-selected="closed"]')).not.toBeNull();
		const search = container.querySelector<HTMLInputElement>("[data-branch-search]")!;
		act(() => setInputValue(search, "closed"));
		expect(container.querySelector('[data-branch-filter="all"]')?.getAttribute("aria-pressed")).toBe("true");
		expect(rows()).toEqual(["closed"]);
		act(() => active.click());
		expect(rows()).toEqual([]);
		act(() => setInputValue(search, ""));
		vi.useFakeTimers();
		for (const actor of actors.slice(-6)) {
			act(() => store.applyAction({ seq: store.appliedSeq + 1, op: "upsert", entityType: "actor", entityId: actor.id, payload: { ...actor, status: "idle" } }));
		}
		act(() => vi.advanceTimersByTime(250));
		expect(active.textContent).toBe("活跃0");
		expect(rows()).toEqual([]);
		act(() => container.querySelector<HTMLButtonElement>("[data-branch-show-all]")!.click());
		expect(rows()).toHaveLength(actors.length + 1);
	});

	it("keeps the desktop tree beside a selected assistant and resolves its closed issue by ID", async () => {
		vi.stubGlobal("innerWidth", 1440);
		const actor: WireActor = { id: "archived", name: "Archive assistant", kind: "worker", status: "killed", updatedAt: NOW, issueId: "I7", model: "delegate:codex" };
		const store = makeStoreBase({ actors: [actor], openIssues: [{ ...makeStore().getOpenIssues()[0]!, id: "I8", assigneeId: actor.id }] });
		const requests: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
			const url = String(input);
			if (url.includes("/api/issues?ids=")) {
				requests.push(url);
				return Response.json({ issues: [{ id: "I7", title: "Archived work", state: "done", updatedAt: NOW }] });
			}
			return Response.json({ actors: [], rounds: [] });
		});
		const render = (id: string | null) => root.render(<ConversationsPage actorId={id} store={store} onSelectActor={render} onOpenIssue={() => {}}
			renderConversation={ctx => <BranchConversation store={store} actor={ctx.actor} issues={ctx.issues} />} />);
		act(() => render(null));
		await flushLazy(() => !!container.querySelector('[data-actor-row-issue="I7"]')?.textContent?.includes("Archived work"));
		const row = container.querySelector<HTMLButtonElement>('[data-actor-row="archived"]')!;
		expect(row.querySelector("[data-actor-row-title]")?.parentElement).toBe(row.querySelector("[data-actor-row-time]")?.parentElement);
		expect(row.querySelector("[data-actor-row-issue]")?.parentElement).toBe(row.querySelector("[data-actor-row-model]")?.parentElement);
		expect(row.textContent).toContain("已终止");
		act(() => row.click());
		await flushLazy(() => !!container.querySelector('[data-branch-issue-card="I7"]'));
		expect(container.querySelector("[data-branch-tree]")).not.toBeNull();
		expect(container.querySelector("[data-branch-conversation] header")?.textContent).toContain("已终止");
		expect(container.querySelector('[data-branch-issue-card="I7"]')?.textContent).toContain("Archived work");
		expect(requests).toEqual(["/api/issues?ids=I7"]);
	});

	it("buildActorIssueIndex matches issuesForActor semantics and avoids O(N^2) work when collapsed or searching large actor sets", () => {
		localStorage.setItem("leaf.chat.treeOpen", "false");
		const rootActor: WireActor = { id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW };
		const projActor: WireActor = { id: "proj-1", name: "Console Line", kind: "project", status: "running", parentId: "agent1", updatedAt: NOW - 1_000 };
		const workerA: WireActor = { id: "w-a", name: "Worker A", kind: "worker", status: "running", parentId: "proj-1", projectId: "proj-1", issueId: "I100", updatedAt: NOW - 2_000 };
		const workerB: WireActor = { id: "w-b", name: "Worker B", kind: "worker", status: "idle", parentId: "agent1", projectId: "proj-1", updatedAt: NOW - 3_000 };
		const extraWorkers: WireActor[] = Array.from({ length: 1_200 }, (_, i) => ({
			id: `w-hist-${i}`,
			name: `Worker Hist ${i}`,
			kind: "worker",
			status: "idle",
			parentId: "agent1",
			issueId: `I${2000 + (i % 80)}`,
			updatedAt: NOW - (i + 10) * 1_000,
		}));
		const actors: WireActor[] = [rootActor, projActor, workerA, workerB, ...extraWorkers];
		const issues: WireIssueSummary[] = [
			{ id: "I100", title: "Direct worker issue", state: "in_progress", priority: 1, assigneeId: "root", updatedAt: NOW - 100, hasArtifacts: false, artifactCount: 0, sources: [] },
			{ id: "I101", title: "Project owned issue", state: "todo", priority: 2, projectId: "proj-1", updatedAt: NOW - 200, hasArtifacts: false, artifactCount: 0, sources: [] },
			{ id: "I102", title: "Child worker issue", state: "in_progress", priority: 1, assigneeId: "w-b", updatedAt: NOW - 300, hasArtifacts: false, artifactCount: 0, sources: [] },
			{ id: "I103", title: "Root assigned issue", state: "todo", priority: 2, assigneeId: "agent1", updatedAt: NOW - 400, hasArtifacts: false, artifactCount: 0, sources: [] },
			...Array.from({ length: 80 }, (_, i): WireIssueSummary => ({
				id: `I${2000 + i}`,
				title: `Bulk issue ${i}`,
				state: "todo",
				priority: 2,
				assigneeId: i === 42 ? "w-hist-42" : "agent1",
				updatedAt: NOW - 1_000 - i,
				hasArtifacts: false,
				artifactCount: 0,
				sources: [],
			})),
		];

		const index = buildActorIssueIndex(actors, issues);
		for (const actor of [rootActor, projActor, workerA, workerB, extraWorkers[42]!]) {
			expect(index.getIssuesForActor(actor).map((i) => i.id)).toEqual(
				issuesForActor(actor, actors, issues).map((i) => i.id),
			);
		}
		expect(index.getPrimaryIssue(workerA)?.id).toBe("I100");
		expect(index.getPrimaryIssue(projActor)?.id).toBe("I101");

		const store = makeStoreBase({ epoch: "ep-i4617", serverTime: NOW, actors, openIssues: issues });
		act(() => {
			root.render(
				<ConversationsPage
					actorId="proj-1"
					store={store}
					onSelectActor={() => {}}
					onOpenIssue={() => {}}
					renderConversation={(ctx) => (
						<div data-test-conv="">
							{ctx.headerLeading}
							<span data-selected-issue-count="">{ctx.issues.length}</span>
						</div>
					)}
				/>,
			);
		});

		// Collapsed by default: selected project still gets its issues (I101 + child I102)
		expect(container.querySelector("[data-branch-tree]")).toBeNull();
		expect(container.querySelector("[data-selected-issue-count]")?.textContent).toBe("2");

		// Single actor update while collapsed stays fast (O(N), not O(N^2))
		const t0 = performance.now();
		for (let step = 1; step <= 5; step++) {
			act(() => {
				store.applyAction({
					seq: 100 + step,
					op: "upsert",
					entityType: "actor",
					entityId: "proj-1",
					payload: { ...projActor, updatedAt: NOW + step * 1_000 },
				});
			});
		}
		const elapsedCollapsed = performance.now() - t0;
		expect(elapsedCollapsed).toBeLessThan(1_000);

		// Expand tree and search for a specific historical worker's issue
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-chat-toggle-tree]")?.click();
		});
		const search = container.querySelector<HTMLInputElement>("[data-branch-search]")!;
		const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
		act(() => {
			setter?.call(search, "w-hist-42");
			search.dispatchEvent(new Event("input", { bubbles: true }));
			search.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(container.querySelector('[data-actor-row="w-hist-42"]')).not.toBeNull();
	});

	it("renames a historical actor beyond bootstrap 64-item window via PATCH, updates list/detail state, and rolls back with a Chinese error toast on failure", async () => {
		const store = makeStore(); // Only has agent1 & agent2; hist-old-65 is absent from store.actors
		expect(store.actors.has("hist-old-65")).toBe(false);
		localStorage.setItem("leaf.chat.treeOpen", "true");

		const patchCalls: Array<{ url: string; method: string; body: unknown }> = [];
		let failPatch = false;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const method = init?.method ?? "GET";
				const body = init?.body ? JSON.parse(String(init.body)) : undefined;
				if (method === "PATCH") {
					patchCalls.push({ url, method, body });
					if (failPatch) {
						return new Response(JSON.stringify({ code: "INTERNAL_ERROR", error: "rename db failed" }), {
							status: 500,
							headers: { "content-type": "application/json" },
						});
					}
					return new Response(JSON.stringify({ ok: true, actor: { id: "hist-old-65", name: body?.name }, seq: 99 }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				}
				if (url.endsWith("&cursor=older%2Bpage")) return Response.json({
					agents: [{ id: "previous", name: "earlier", kind: "worker", status: "exited", updated_at: NOW - 172_800_000 }],
					more: false,
				});
				if (url.includes("/api/agents?limit=100")) {
					return new Response(
						JSON.stringify({
							agents: [{
								id: "hist-old-65",
								name: "旧历史会话",
								kind: "worker",
								status: "exited",
								parent_id: "agent1",
								issue_id: "I5157",
								updated_at: NOW - 86_400_000,
							}],
							total: 2,
							more: true,
							nextCursor: "older+page",
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}),
		);

		act(() => {
			root.render(
				<>
					<ConversationsPage
						actorId="hist-old-65"
						store={store}
						onSelectActor={() => {}}
						onOpenIssue={() => {}}
						renderConversation={(ctx) => (
							<div data-test-conv="">
								<span data-active-actor-name="">{ctx.actor.name}</span>
							</div>
						)}
					/>
					<ToastHost />
				</>,
			);
		});

		await flushLazy(() => container.querySelector("[data-active-actor-name]")?.textContent === "旧历史会话");
		act(() => container.querySelector<HTMLButtonElement>('[data-branch-filter="all"]')?.click());
		await act(async () => container.querySelector<HTMLButtonElement>("[data-branch-load-more]")!.click());
		expect(container.querySelector('[data-actor-row-title="previous"]')?.textContent).toBe("earlier");
		expect(container.querySelector("[data-branch-load-more]")).toBeNull();
		expect(container.querySelector('[data-actor-row-title="hist-old-65"]')?.textContent).toBe("旧历史会话");

		// 1. Inline rename succeeds -> sends PATCH and updates both list item & selected detail
		act(() => container.querySelector<HTMLButtonElement>('[data-rename-actor="hist-old-65"]')?.click());
		const input1 = container.querySelector<HTMLInputElement>('[data-actor-rename-input="hist-old-65"]')!;
		expect(input1).not.toBeNull();
		await act(async () => {
			setInputValue(input1, "新历史会话");
		});
		await act(async () => {
			input1.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(patchCalls).toEqual([{ url: "/api/agents/hist-old-65", method: "PATCH", body: { name: "新历史会话" } }]);
		expect(container.querySelector('[data-actor-row-title="hist-old-65"]')?.textContent).toBe("新历史会话");
		expect(container.querySelector("[data-active-actor-name]")?.textContent).toBe("新历史会话");
		expect(store.actors.has("hist-old-65")).toBe(false);

		// 2. Inline rename fails -> rolls back list & detail name and shows clear Chinese error toast
		failPatch = true;
		act(() => container.querySelector<HTMLButtonElement>('[data-rename-actor="hist-old-65"]')?.click());
		const input2 = container.querySelector<HTMLInputElement>('[data-actor-rename-input="hist-old-65"]')!;
		await act(async () => {
			setInputValue(input2, "会失败的名称");
		});
		await act(async () => {
			input2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(patchCalls).toHaveLength(2);
		expect(patchCalls[1]).toEqual({ url: "/api/agents/hist-old-65", method: "PATCH", body: { name: "会失败的名称" } });
		expect(container.querySelector('[data-actor-row-title="hist-old-65"]')?.textContent).toBe("新历史会话");
		expect(container.querySelector("[data-active-actor-name]")?.textContent).toBe("新历史会话");
		expect(container.querySelector("[data-toast-host]")?.textContent).toContain("服务内部错误，请稍后重试");
		for (const btn of container.querySelectorAll<HTMLButtonElement>('[data-toast-host] button[aria-label="关闭提示"]')) {
			act(() => btn.click());
		}
	});

	it("renames a single-fetched historical actor (tree collapsed) via detail callback and rolls back on PATCH failure", async () => {
		const store = makeStore();
		let failPatch = false;
		const patchCalls: Array<{ url: string; body: unknown }> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const method = init?.method ?? "GET";
				const body = init?.body ? JSON.parse(String(init.body)) : undefined;
				if (method === "PATCH") {
					patchCalls.push({ url, body });
					if (failPatch) {
						return new Response(JSON.stringify({ code: "NOT_FOUND", error: "Agent not found" }), {
							status: 404,
							headers: { "content-type": "application/json" },
						});
					}
					return new Response(JSON.stringify({ ok: true, actor: { id: "hist-deep-120", name: body?.name } }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				}
				if (url.includes("/api/agents/hist-deep-120")) {
					return new Response(
						JSON.stringify({
							agent: {
								id: "hist-deep-120",
								name: "超远历史会话",
								kind: "worker",
								status: "exited",
								updated_at: NOW - 172_800_000,
							},
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
			}),
		);

		let renameFn: ((id: string, next: string) => Promise<void>) | undefined;
		act(() => {
			root.render(
				<>
					<ConversationsPage
						actorId="hist-deep-120"
						store={store}
						onSelectActor={() => {}}
						onOpenIssue={() => {}}
						renderConversation={(ctx) => {
							renameFn = ctx.onRenameActor;
							return <span data-active-actor-name="">{ctx.actor.name}</span>;
						}}
					/>
					<ToastHost />
				</>,
			);
		});

		await flushLazy(() => container.querySelector("[data-active-actor-name]")?.textContent === "超远历史会话");
		await act(async () => {
			await renameFn?.("hist-deep-120", "归档详情名");
		});
		expect(patchCalls).toEqual([{ url: "/api/agents/hist-deep-120", body: { name: "归档详情名" } }]);
		expect(container.querySelector("[data-active-actor-name]")?.textContent).toBe("归档详情名");

		failPatch = true;
		await act(async () => {
			await renameFn?.("hist-deep-120", "不存在的名称");
		});
		expect(patchCalls).toHaveLength(2);
		expect(container.querySelector("[data-active-actor-name]")?.textContent).toBe("归档详情名");
		expect(container.querySelector("[data-toast-host]")?.textContent).toContain("请求的资源不存在或已被移除");
		for (const btn of container.querySelectorAll<HTMLButtonElement>('[data-toast-host] button[aria-label="关闭提示"]')) {
			act(() => btn.click());
		}
	});
});
