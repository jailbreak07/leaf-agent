// @vitest-environment jsdom
import type { BootstrapResponse, WireIssueSummary } from "@/core/protocol/types.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { ToastHost } from "@/ui/index.ts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushUntil } from "../helpers/dom.ts";

const NOW = 1_766_000_000_000;

function makeBoot(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return {
		epoch: "ep-ux",
		minSeq: 1,
		seq: 10,
		serverTime: NOW,
		build: "test",
		actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
		openIssues: [],
		issueDeps: [],
		recentMessages: [],
		unreadRepliesCount: 0,
		...overrides,
	};
}

function setTextarea(el: HTMLTextAreaElement, value: string): void {
	const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
	setter?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Console UX regressions", () => {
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
		coldCache.clear();
		localStorage.clear();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	describe("awaitingReplyByKey self-healing & stop on no_active_turn", () => {
		it("cancels the exact signed send while its HTTP reply and echo are still delayed", async () => {
			const store = new SyncStore();
			store.hydrate(makeBoot());
			let sign!: (id: string) => void;
			let respond!: (response: Response) => void;
			const signed = new Promise<string>(resolve => { sign = resolve; });
			const delayed = new Promise<Response>(resolve => { respond = resolve; });
			const stops: unknown[] = [];
			const fetchImpl: typeof fetch = async (input, init) => {
				const url = String(input);
				if (url.endsWith("/api/say")) {
					sign(JSON.parse(String(init?.body)).clientMutationId);
					return delayed;
				}
				if (url.endsWith("/interrupt")) {
					stops.push(JSON.parse(String(init?.body)));
					return Response.json({ ok: true, data: { interrupted: false, reason: "cancelled", cancelled: 1 } });
				}
				return Response.json({});
			};
			act(() => root.render(<ChatPane store={store} liveLane={new LiveLaneStore()} issueId={null} fetchImpl={fetchImpl} />));
			const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
			act(() => setTextarea(textarea, "不要执行"));
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			const id = await signed;
			await act(async () => { container.querySelector<HTMLButtonElement>("[data-chat-stop]")!.click(); });
			expect(stops).toEqual([{ text: "owner_stop", clientMutationIds: [id], onlyInflight: true }]);
			await act(async () => { respond(Response.json({ ok: true, inboxSeq: 1 })); });
			expect(textarea.value).toBe("不要执行");
			expect(container.querySelector("[data-chat-stop]")).toBeNull();
		});

		it.each(["Stop", "queued Stop", "timeout"])("clears Stop and thinking after %s with an undrained delivery", async (trigger) => {
			vi.useFakeTimers();
			vi.setSystemTime(NOW);
			const store = new SyncStore();
			const lane = new LiveLaneStore();
			store.hydrate(makeBoot());
			const settleSpy = vi.spyOn(lane, "settleActor");
			const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/interrupt")) {
					const data = trigger === "queued Stop"
						? { interrupted: false, reason: "cancelled", cancelled: 1 }
						: { interrupted: false, reason: "no_active_turn" };
					return new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { "content-type": "application/json" } });
				}
				return new Response(JSON.stringify({ ok: true, seq: 11 }), { status: 200, headers: { "content-type": "application/json" } });
			}) as unknown as typeof fetch;

			act(() => {
				root.render(<><ToastHost /><ChatPane store={store} liveLane={lane} issueId={null} fetchImpl={fetchImpl} /></>);
			});

			act(() => setTextarea(container.querySelector<HTMLTextAreaElement>("textarea")!, "你好"));
			await act(async () => {
				container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click();
				await Promise.resolve();
				await Promise.resolve();
			});
			const [sent] = store.getRecentMessages();
			act(() => {
				store.applyAction({
					seq: 11, op: "upsert", entityType: "message", entityId: "inbox:11",
					payload: {
						id: "inbox:11", seq: 11, threadId: "main", issueId: null, role: "user", senderId: "user",
						clientMutationId: sent!.clientMutationId, text: "你好", createdAt: NOW, receipt: { deliveredAt: NOW },
					},
				});
			});
			act(() => { vi.advanceTimersByTime(1_100); });
			expect(container.textContent).toContain("已发送，等待回复");
			expect(container.querySelector("[data-chat-stop]")).not.toBeNull();

			if (trigger !== "timeout") {
				await act(async () => { container.querySelector<HTMLButtonElement>("[data-chat-stop]")!.click(); });
			} else {
				act(() => { vi.advanceTimersByTime(18_900); });
			}
			expect(container.querySelector("[data-chat-stop]")).toBeNull();
			expect(container.textContent).not.toContain("已发送，等待回复");
			expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();
			expect(settleSpy).not.toHaveBeenCalledWith("root", "interrupted", expect.anything());
			expect(container.textContent).not.toContain("当前没有可中断的活跃回复");
			if (trigger === "queued Stop") expect(container.textContent).toContain("已取消排队中的消息");
		});

		it("auto-heals awaiting state when no active turn transition arrives within timeout", async () => {
			vi.useFakeTimers();
			vi.setSystemTime(NOW);
			const store = new SyncStore();
			const lane = new LiveLaneStore();
			store.hydrate(makeBoot());
			const onSendMessage = vi.fn(async () => {});

			act(() => {
				root.render(<ChatPane store={store} liveLane={lane} issueId={null} onSendMessage={onSendMessage} />);
			});

			act(() => setTextarea(container.querySelector<HTMLTextAreaElement>("textarea")!, "无人响应的消息"));
			await act(async () => {
				container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click();
				await Promise.resolve();
				await Promise.resolve();
			});
			act(() => { vi.advanceTimersByTime(1_100); });
			expect(container.querySelector('[data-turn-trace="live"]')).not.toBeNull();

			// Actor never transitions to running -> self-heals after the pickup grace window
			act(() => { vi.advanceTimersByTime(1_400); });
			expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();
			expect(container.querySelector<HTMLButtonElement>("[data-chat-stop]")).toBeNull();
		});

		it("does not enter awaiting/thinking state when sending a follow-up to a closed issue", async () => {
			vi.useFakeTimers();
			vi.setSystemTime(NOW);
			const store = new SyncStore();
			const lane = new LiveLaneStore();
			const closedIssue: WireIssueSummary = {
				id: "I9001", title: "已关闭工单", state: "closed", status: "done", priority: 2,
				assigneeId: "root", updatedAt: NOW, hasArtifacts: false, artifactCount: 0, sources: [],
			};
			store.hydrate(makeBoot({ openIssues: [closedIssue] }));
			const onSendMessage = vi.fn(async () => {});

			act(() => {
				root.render(<ChatPane store={store} liveLane={lane} selectedIssue={closedIssue} issueId="I9001" onSendMessage={onSendMessage} />);
			});

			act(() => setTextarea(container.querySelector<HTMLTextAreaElement>("textarea")!, "补充一条备注"));
			await act(async () => {
				container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click();
				await Promise.resolve();
				await Promise.resolve();
			});
			act(() => { vi.advanceTimersByTime(1_500); });
			expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();
			expect(container.querySelector<HTMLButtonElement>("[data-chat-stop]")).toBeNull();
		});
	});

	describe("separate drill-down vs keyboard stepping", () => {
		it("separates drill-down clicks (onSelectIssue) from [ / ] stepping (onStepIssue) in IssueDetailPane", async () => {
			const store = new SyncStore();
			const issues: WireIssueSummary[] = [
				{ id: "I501", title: "工单 A", state: "open", priority: 1, updatedAt: NOW, hasArtifacts: false, artifactCount: 0, sources: [] },
				{ id: "I502", title: "工单 B", state: "open", priority: 1, updatedAt: NOW - 1000, hasArtifacts: false, artifactCount: 0, sources: [] },
			];
			store.hydrate(makeBoot({ openIssues: issues, issueDeps: [{ id: "dep-1", blockerId: "I502", blockedId: "I501", kind: "blocks" }] }));

			const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
				id: "I501", title: "工单 A", state: "open", priority: 1, updatedAt: NOW,
				body: "请先查看 [[I502]] 的结论。", replies: [], history: [],
			}), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

			const onSelectIssue = vi.fn();
			const onStepIssue = vi.fn();

			act(() => {
				root.render(
					<IssueDetailPane
						issueId="I501"
						issueOrder={["I501", "I502"]}
						onSelectIssue={onSelectIssue}
						onStepIssue={onStepIssue}
						store={store}
						fetchImpl={fetchImpl}
					/>,
				);
			});

			await flushUntil(() => Boolean(container.querySelector("[data-issue-blocker-pill]")));

			// Clicking blocker pill triggers drill-down (onSelectIssue), NOT onStepIssue
			act(() => container.querySelector<HTMLButtonElement>("[data-issue-blocker-pill]")!.click());
			expect(onSelectIssue).toHaveBeenCalledWith("I502");
			expect(onStepIssue).not.toHaveBeenCalled();

			// Pressing ']' triggers keyboard step (onStepIssue), NOT onSelectIssue
			onSelectIssue.mockClear();
			act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true })); });
			expect(onStepIssue).toHaveBeenCalledWith("I502");
			expect(onSelectIssue).not.toHaveBeenCalled();
		});
	});
});
