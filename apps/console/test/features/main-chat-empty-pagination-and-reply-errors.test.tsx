// @vitest-environment jsdom
import type { BootstrapResponse, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { VirtualList } from "@/ui/markdown/VirtualList.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushMicrotasks } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap as makeBootstrapBase, makeIssue as makeIssueBase } from "../helpers/fixtures.ts";

const NOW = 1_765_000_100_000;

function makeIssue(overrides: Partial<WireIssueSummary> & { id: string }): WireIssueSummary {
	return makeIssueBase({
		title: `工单 ${overrides.id}`,
		state: "doing",
		status: "doing",
		priority: 1,
		assigneeId: "agent_worker",
		updatedAt: NOW,
		bodyUpdatedAt: NOW,
		bodyPreview: "正文摘要",
		...overrides,
	});
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-r66",
		seq: 500,
		serverTime: NOW + 10_000,
		actors: [
			{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW },
			{ id: "agent_worker", name: "后端专家", kind: "worker", status: "idle", updatedAt: NOW },
		],
		...overrides,
	});
}

describe("P1 regressions: main-chat empty pagination, issue-replies failure recovery, and shared detail fetch",
	() => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		coldCache.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		act(() => root.unmount());
		container.remove();
	});

	it("VirtualList retains topSlot when items is empty and empty state is rendered", () => {
		act(() => {
			root.render(
				<VirtualList
					items={[]}
					getKey={(_, i) => String(i)}
					renderItem={() => null}
					topSlot={<button type="button" data-test-top-slot="">加载更早消息</button>}
					empty={<div data-test-empty="">近期消息均为工单讨论</div>}
				/>,
			);
		});

		expect(container.querySelector("[data-test-top-slot]")?.textContent).toBe("加载更早消息");
		expect(container.querySelector("[data-test-empty]")?.textContent).toBe("近期消息均为工单讨论");
	});

	it(
		"main chat with 50 issue-only recent messages keeps load-older entry, avoids newbie starters, " +
			"and pages through issue-only batches",
		async () => {
		const issueOnlyWindow: WireMessage[] = Array.from({ length: 50 }, (_, idx) => ({
			id: `inbox:${200 + idx}`,
			seq: 200 + idx,
			threadId: "issue:I900",
			issueId: "I900",
			senderId: "agent_worker",
			role: "agent",
			text: `工单消息 ${idx}`,
			createdAt: NOW + idx * 1000,
		}));
		const store = new SyncStore();
		store.setConnectionStatus("open");
		store.hydrate(makeBootstrap({ recentMessages: issueOnlyWindow, hasOlderMessages: true }));

		let feedCall = 0;
		const fetchImpl: typeof fetch = vi.fn(async (input) => {
			const url = String(input);
			if (url.endsWith("/api/settings")) return jsonRes({ settings: { rootRuntime: "codex-cli" } });
			if (url.includes("/api/feed?")) {
				feedCall += 1;
				if (feedCall === 1) {
					return jsonRes({
						feed: [
							{ ref: "inbox:150", seq: 150, about: "I900", from: "agent_worker", kind: "agent",
								text: "更早的工单讨论", at: NOW - 20_000 },
						],
						more: true,
					});
				}
				return jsonRes({
					feed: [
						{ ref: "inbox:100", seq: 100, from: "root", kind: "assistant", text: "历史主对话消息已找回", at: NOW - 40_000 },
					],
					more: false,
				});
			}
			return jsonRes({});
		});

		await act(async () => {
			root.render(<ChatPane store={store} cache={new ColdCache()} fetchImpl={fetchImpl} />);
			await flushMicrotasks();
		});

		expect(container.textContent).not.toContain("盘点本机在做的项目");
		expect(container.textContent).not.toContain("开始对话");
		expect(container.textContent).toContain("近期消息均为工单讨论");
		const loadOlderBtn = container.querySelector<HTMLButtonElement>("[data-chat-load-older]");
		expect(loadOlderBtn).not.toBeNull();

		await act(async () => {
			loadOlderBtn!.click();
			await flushMicrotasks();
			await flushMicrotasks();
		});

		expect(feedCall).toBe(2);
		expect(container.textContent).toContain("历史主对话消息已找回");
	});

	it("configured empty main chat offers starters that fill the draft without sending", async () => {
		const store = new SyncStore();
		store.setConnectionStatus("open");
		store.hydrate(makeBootstrap({ recentMessages: [], hasOlderMessages: false }));

		const fetchImpl = vi.fn(async () => jsonRes({ settings: { rootRuntime: "codex-cli" } }));
		const onSendMessage = vi.fn();
		await act(async () => {
			root.render(<ChatPane store={store} cache={new ColdCache()} fetchImpl={fetchImpl} onSendMessage={onSendMessage} />);
			await flushMicrotasks();
		});

		expect(container.textContent).toContain("开始对话");
		expect(container.querySelector("[data-chat-load-older]")).toBeNull();
		const starterLabels = [
			["盘点本机在做的项目", "帮我扫一眼这台电脑上最近用 Claude Code 或 Codex 跑过的项目，理一份未收尾事项清单。"],
			["生成可交互方案对比稿", "帮我做一份单页 HTML 交互对比报告：对比本地优先桌面应用在 SQLite、DuckDB 与 PGlite 之间的真实取舍，给出推荐结论供我点选拍板。"],
			["多路并行深挖技术问题", "分派两路独立视角帮我拆解长周期 Agent 上下文压缩最容易丢信息的三个环节，并附上可验证的小实验设计。"],
		] as const;
		const buttons = [...container.querySelectorAll("button")];
		for (const [label, prompt] of starterLabels) {
			const match = buttons.find(button => button.textContent === label);
			expect(match).toBeDefined();
			expect(match!.title).toBe(prompt);
		}
		const starter = buttons.find(button => button.textContent === "盘点本机在做的项目")!;
		act(() => starter.click());
		expect(container.querySelector("textarea")?.value).toBe(starter.title);
		expect(onSendMessage).not.toHaveBeenCalled();
	});

	it("transient issue-replies fetch error surfaces error + manual retry instead of locking into '暂无工单回复'", async () => {
		const issue = makeIssue({ id: "I6602" });
		const store = new SyncStore();
		store.setConnectionStatus("open");
		store.hydrate(makeBootstrap({ openIssues: [issue], recentMessages: [] }));

		let calls = 0;
		const fetchImpl: typeof fetch = vi.fn(async (input) => {
			const url = String(input);
			if (url.endsWith("/api/issues/I6602")) {
				calls += 1;
				if (calls === 1) return jsonRes({ error: "gateway overloaded" }, 503);
				return jsonRes({
					id: "I6602",
					title: issue.title,
					replies: [{ id: "1001", seq: 1001, senderId: "agent_worker", role: "agent", text: "手动重试恢复的回复",
						createdAt: NOW + 5000 }],
				});
			}
			return jsonRes({});
		});

		await act(async () => {
			root.render(<ChatPane issueId="I6602" store={store} cache={new ColdCache()} fetchImpl={fetchImpl} />);
			await flushMicrotasks();
			await flushMicrotasks();
		});

		expect(calls).toBe(1);
		expect(container.textContent).not.toContain("暂无工单回复");
		expect(container.textContent).toContain("加载工单回复失败");
		const retryBtn = container.querySelector<HTMLButtonElement>("[data-issue-replies-retry]");
		expect(retryBtn).not.toBeNull();

		await act(async () => {
			retryBtn!.click();
			await flushMicrotasks();
			await flushMicrotasks();
		});

		expect(calls).toBe(2);
		expect(container.textContent).toContain("手动重试恢复的回复");
		expect(container.querySelector("[data-issue-replies-retry]")).toBeNull();
	});

	it(
		"failed issue-replies auto-recovers when sync-engine reconnects via catchUpDelta " +
			"(connectionStatus -> open without hydrateGen bump)",
		async () => {
		const issue = makeIssue({ id: "I6603" });
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [issue], recentMessages: [] }));
		store.setConnectionStatus("reconnecting");
		const hydrateGenBefore = store.getHydrateGen();

		let calls = 0;
		const fetchImpl: typeof fetch = vi.fn(async (input) => {
			const url = String(input);
			if (url.endsWith("/api/issues/I6603")) {
				calls += 1;
				if (calls === 1) throw new TypeError("Failed to fetch");
				return jsonRes({
					id: "I6603",
					title: issue.title,
					replies: [{ id: "2001", seq: 2001, senderId: "agent_worker", role: "agent", text: "重连自愈后的工单回复",
						createdAt: NOW + 6000 }],
				});
			}
			return jsonRes({});
		});

		await act(async () => {
			root.render(<ChatPane issueId="I6603" store={store} cache={new ColdCache()} fetchImpl={fetchImpl} />);
			await flushMicrotasks();
			await flushMicrotasks();
		});

		expect(calls).toBe(1);
		expect(container.textContent).not.toContain("暂无工单回复");
		expect(container.querySelector("[data-issue-replies-retry]")).not.toBeNull();

		await act(async () => {
			store.setConnectionStatus("open");
			await flushMicrotasks();
			await flushMicrotasks();
		});

		expect(store.getHydrateGen()).toBe(hydrateGenBefore);
		expect(calls).toBe(2);
		expect(container.textContent).toContain("重连自愈后的工单回复");
	});

	it("clicking retry in IssueDetailPane also unsticks a failed ChatPane replies fetch sharing the same ColdCache",
		async () => {
		const issue = makeIssue({ id: "I6604" });
		const store = new SyncStore();
		const cache = new ColdCache();
		store.setConnectionStatus("open");
		store.hydrate(makeBootstrap({ openIssues: [issue], recentMessages: [] }));

		let fullCalls = 0;
		const fetchImpl: typeof fetch = vi.fn(async (input) => {
			const url = String(input);
			if (url.endsWith("/api/issues/I6604")) {
				fullCalls += 1;
				if (fullCalls === 1) return jsonRes({ error: "transient 502" }, 502);
				return jsonRes({
					...issue,
					body: "详情正文恢复",
					replies: [{ id: "2101", seq: 2101, senderId: "agent_worker", role: "agent", text: "联动重试恢复的回复",
						createdAt: NOW + 7000 }],
				});
			}
			return jsonRes({});
		});

		await act(async () => {
			root.render(
				<>
					<IssueDetailPane issueId="I6604" store={store} cache={cache} fetchImpl={fetchImpl} />
					<ChatPane issueId="I6604" store={store} cache={cache} fetchImpl={fetchImpl} />
				</>,
			);
			await flushMicrotasks();
			await flushMicrotasks();
		});

		expect(fullCalls).toBe(1);
		const detailRetry = container.querySelector<HTMLButtonElement>("[data-issue-load-retry]");
		expect(detailRetry).not.toBeNull();
		expect(container.querySelector("[data-issue-replies-retry]")).not.toBeNull();

		await act(async () => {
			detailRetry!.click();
			await flushMicrotasks();
			await flushMicrotasks();
		});

		expect(fullCalls).toBe(2);
		expect(container.textContent).toContain("详情正文恢复");
		expect(container.textContent).toContain("联动重试恢复的回复");
	});

	it("IssueDetailPane hides inline replies while sharing full detail with chat",
		async () => {
		const issue = makeIssue({ id: "I6606", state: "open", status: "open" });
		const store = new SyncStore();
		const cache = new ColdCache();
		store.setConnectionStatus("open");
		store.hydrate(makeBootstrap({ openIssues: [issue], recentMessages: [] }));

		const fetchedUrls: string[] = [];
		const fetchImpl: typeof fetch = vi.fn(async (input) => {
			const url = String(input);
			fetchedUrls.push(url);
			if (url.endsWith(`/api/issues/${issue.id}`)) {
				return jsonRes({ ...issue, body: "普通工单正文。", replies: [
					{ id: "r1", role: "agent", text: "仅在对话中显示", createdAt: NOW },
				] });
			}
			return jsonRes({});
		});

		await act(async () => {
			root.render(<IssueDetailPane issueId="I6606" mobileMode store={store} cache={cache} fetchImpl={fetchImpl} />);
			await flushMicrotasks();
			await flushMicrotasks();
		});

		expect(fetchedUrls.filter((url) => url.includes(issue.id))).toEqual([`/api/issues/${issue.id}`]);
		expect(container.textContent).toContain("普通工单正文。");
		expect(container.textContent).not.toContain("仅在对话中显示");
		expect(container.querySelector("[data-issue-replies]")).toBeNull();
	});

	it("issue ChatPane paginates older replies via beforeSeq and recovers reply #1 on >100-reply issues", async () => {
		const issue = makeIssue({ id: "I9701" });
		const store = new SyncStore();
		store.setConnectionStatus("open");
		store.hydrate(makeBootstrap({ openIssues: [issue], recentMessages: [] }));

		const fetchedUrls: string[] = [];
		const latestWindow = Array.from({ length: 6 }, (_, idx) => {
			const seq = 110 + idx;
			return {
				id: String(seq),
				seq,
				senderId: seq % 2 === 1 ? "user" : "agent_worker",
				role: seq % 2 === 1 ? "user" : "agent",
				text: `工单回复 #${seq}`,
				createdAt: NOW + seq * 1000,
			};
		});
		const olderWindow = Array.from({ length: 4 }, (_, idx) => {
			const seq = 1 + idx;
			return {
				id: String(seq),
				seq,
				senderId: seq % 2 === 1 ? "user" : "agent_worker",
				role: seq % 2 === 1 ? "user" : "agent",
				text: seq === 1 ? "EARLY_DECISION_ANCHOR_999" : `工单回复 #${seq}`,
				createdAt: NOW + seq * 1000,
			};
		});

		const fetchImpl: typeof fetch = vi.fn(async (input) => {
			const url = String(input);
			fetchedUrls.push(url);
			if (url.endsWith("/api/issues/I9701")) {
				return jsonRes({
					id: "I9701",
					title: issue.title,
					replies: latestWindow,
					repliesTotal: 115,
					hasMoreReplies: true,
					repliesTruncated: true,
				});
			}
			if (url.includes("/api/issues/I9701?beforeSeq=110")) {
				return jsonRes({
					id: "I9701",
					title: issue.title,
					replies: olderWindow,
					repliesTotal: 115,
					hasMoreReplies: false,
				});
			}
			return jsonRes({});
		});

		await act(async () => {
			root.render(<ChatPane issueId="I9701" store={store} cache={new ColdCache()} fetchImpl={fetchImpl} />);
			await flushMicrotasks();
			await flushMicrotasks();
		});

		expect(container.textContent).toContain("工单回复 #115");
		expect(container.textContent).not.toContain("EARLY_DECISION_ANCHOR_999");
		const loadOlderBtn = container.querySelector<HTMLButtonElement>("[data-chat-load-older]");
		expect(loadOlderBtn).not.toBeNull();

		await act(async () => {
			loadOlderBtn!.click();
			await flushMicrotasks();
			await flushMicrotasks();
		});

		expect(fetchedUrls.some((u) => u.includes("/api/issues/I9701?beforeSeq=110&limit=100"))).toBe(true);
		expect(container.querySelector("[data-chat-load-older]")).toBeNull();
		expect(container.textContent).toContain("工单回复 #115");
		expect(container.textContent).toContain("EARLY_DECISION_ANCHOR_999");
	});

	it("main chat load-older sends scope=main so 200+ concurrent issue replies never starve early main-chat history",
		async () => {
		const issueOnlyWindow: WireMessage[] = Array.from({ length: 50 }, (_, idx) => ({
			id: `inbox:${300 + idx}`,
			seq: 300 + idx,
			threadId: "issue:I9702",
			issueId: "I9702",
			senderId: "agent_worker",
			role: "agent",
			text: `并发工单消息 ${idx}`,
			createdAt: NOW + idx * 1000,
		}));
		const store = new SyncStore();
		store.setConnectionStatus("open");
		store.hydrate(makeBootstrap({ recentMessages: issueOnlyWindow, hasOlderMessages: true }));

		const feedUrls: string[] = [];
		const fetchImpl: typeof fetch = vi.fn(async (input) => {
			const url = String(input);
			if (url.includes("/api/feed?")) {
				feedUrls.push(url);
				expect(url).toContain("scope=main");
				return jsonRes({
					feed: [
						{ ref: "inbox:3", seq: 3, from: "user", kind: "user", text: "早期主对话锚点消息", at: NOW - 90_000 },
					],
					more: false,
				});
			}
			return jsonRes({});
		});

		await act(async () => {
			root.render(<ChatPane store={store} cache={new ColdCache()} fetchImpl={fetchImpl} />);
			await flushMicrotasks();
		});

		const loadOlderBtn = container.querySelector<HTMLButtonElement>("[data-chat-load-older]");
		expect(loadOlderBtn).not.toBeNull();

		await act(async () => {
			loadOlderBtn!.click();
			await flushMicrotasks();
			await flushMicrotasks();
		});

		expect(feedUrls).toEqual(["/api/feed?before=300&limit=40&scope=main&includeSteps=0"]);
		expect(container.textContent).toContain("早期主对话锚点消息");
		expect(container.querySelector("[data-chat-load-older]")).toBeNull();
	});
});
