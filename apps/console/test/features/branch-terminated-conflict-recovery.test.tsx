// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import { appendDraftAttachments, readDraftAttachments, resetWorkspaceDrafts } from "@/core/state/draft-attachments.ts";
import { readSelectedDraftItems, toggleComposerDraftItem } from "@/core/state/draft-injection.ts";
import { draftKeyForIssue, draftKeyForThread, readDraftState } from "@/core/state/drafts.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { flushUntil, setTextareaValue } from "../helpers/dom.ts";
import { jsonRes } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 25, 8, 30, 0);

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

function make409TerminatedResponse(actorId: string, actorStatus = "exited"): Response {
	return new Response(JSON.stringify({
		ok: false,
		code: "ACTOR_TERMINATED",
		error: `Cannot post inbox message to terminal actor ${actorId} (status=${actorStatus})`,
		targetActorId: actorId,
		actorStatus,
	}), { status: 409, headers: { "content-type": "application/json" } });
}

function makeStore(actors: WireActor[], openIssues: WireIssueSummary[] = []) {
	const store = new SyncStore();
	store.hydrate({
		epoch: "E-5514", minSeq: 1, seq: 10, serverTime: NOW, build: "test", openIssues, issueDeps: [],
		recentMessages: [], unreadRepliesCount: 0, actors,
	});
	return store;
}

describe(
	"BranchConversation 409 ACTOR_TERMINATED status-transition race, concurrent draft/choice/quote " +
		"merge, and separate failedSends continuation",
	() => {
	afterEach(() => {
		coldCache.clear();
		resetWorkspaceDrafts(true);
		localStorage.clear();
		window.history.replaceState(null, "", "/");
		vi.restoreAllMocks();
	});

	it(
		"1) keeps terminatedNotice, [data-ended-race-notice], and [data-ended-draft-transfer] mounted " +
			"when actor.status transitions running -> idle (or exited) while /api/say is in flight, and " +
			"clears only on genuine active revival",
		async () => {
		const actorRunning: WireActor = {
			id: "w-closure-race", name: "临界状态助手", kind: "worker", status: "running", delegatedAt: NOW - 5_000, updatedAt: NOW,
		};
		const store = makeStore([actorRunning]);
		const liveLane = new LiveLaneStore();
		const branchKey = draftKeyForThread(`actor:${actorRunning.id}`);
		const sayDeferred = deferred<Response>();

		vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/say")) return sayDeferred.promise;
			return Promise.resolve(jsonRes({ agent: actorRunning.id, rounds: [] }));
		});

		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		try {
			act(() => root.render(<BranchConversation actor={actorRunning} store={store} liveLane={liveLane} />));
			await flushUntil(() => !!host.querySelector("textarea"));

			act(() => appendDraftAttachments(branchKey, [
				{ id: "att-race-log", kind: "file", name: "race.log", url: "/api/files/file-race-log", size: 1024 },
			]));
			act(() => setTextareaValue(host.querySelector("textarea")!, "在途状态跃迁时的补充指令"));
			act(() => host.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());

			// Sync stream transitions actor from "running" to non-terminal "idle" BEFORE /api/say returns 409
			const actorIdle: WireActor = { ...actorRunning, status: "idle", updatedAt: NOW + 1_000 };
			act(() => root.render(<BranchConversation actor={actorIdle} store={store} liveLane={liveLane} />));

			// Now /api/say resolves with 409 ACTOR_TERMINATED (stale commitSend closure captured "running")
			await act(async () => {
				sayDeferred.resolve(make409TerminatedResponse(actorRunning.id));
			});
			await flushUntil(() => !!host.querySelector("[data-ended-race-notice]"));

			expect(host.querySelector("[data-ended-race-notice]")?.textContent).toContain("已结束运行");
			expect(host.querySelector("[data-ended-draft-transfer]")?.textContent).toBe("带草稿转到主对话");
			expect(host.querySelector("[data-ended-draft]")?.textContent).toBe("在途状态跃迁时的补充指令");
			expect(host.querySelector('[data-ended-attachment="att-race-log"]')?.textContent).toContain("race.log");
			// Dead session must stay read-only, never reopening an editable textarea
			expect(host.querySelector("textarea")).toBeNull();

			// Subsequent sync catching up to terminal "exited" keeps the race notice and transfer bar intact
			const actorExited: WireActor = { ...actorIdle, status: "exited", updatedAt: NOW + 2_000 };
			act(() => root.render(<BranchConversation actor={actorExited} store={store} liveLane={liveLane} />));
			expect(host.querySelector("[data-ended-race-notice]")?.textContent).toContain("已结束运行");
			expect(host.querySelector("[data-ended-draft-transfer]")).not.toBeNull();
			expect(host.querySelector("textarea")).toBeNull();

			// Only when actor genuinely revives into a new active generation does terminatedNotice clear and composer reopen
			const actorRevived: WireActor = { ...actorExited, status: "running", delegatedAt: NOW + 10_000,
				updatedAt: NOW + 10_000 };
			act(() => root.render(<BranchConversation actor={actorRevived} store={store} liveLane={liveLane} />));
			await flushUntil(() => !!host.querySelector("textarea"));
			expect(host.querySelector("[data-ended-race-notice]")).toBeNull();
			expect(host.querySelector("textarea")?.value).toBe("在途状态跃迁时的补充指令");
		} finally {
			act(() => root.unmount());
			host.remove();
		}
	});

	it(
		"2) losslessly merges first rejected send's quote, deliverable choices, and attachment order " +
			"['first.log', 'second.log'] with concurrent in-flight draft/quote edits on 409",
		async () => {
		const issue: WireIssueSummary = {
			id: "I5514", title: "分支对话 409 竞态恢复", state: "open", status: "doing", priority: 2,
			updatedAt: NOW, hasArtifacts: true, artifactCount: 1, sources: [],
		};
		const actor: WireActor = { id: "w-concurrent-409", issueId: "I5514", name: "排查助手", kind: "worker",
			status: "running", updatedAt: NOW };
		const store = makeStore([actor], [issue]);
		const liveLane = new LiveLaneStore();
		const branchKey = draftKeyForThread(`actor:${actor.id}`);
		const artifactSourceId = "deliverables/I5514/plan.html";
		const openIssue = vi.fn();
		const sayDeferred = deferred<Response>();

		vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/say")) return sayDeferred.promise;
			return Promise.resolve(jsonRes({
				agent: actor.id,
				rounds: [
					{ id: 1, at: NOW - 2_000, reply: { ref: "msg:q1", from: actor.id, at: NOW - 2_000, text: "第一处结论：连接池未释放导致句柄耗尽。" } },
					{ id: 2, at: NOW - 1_000, reply: { ref: "msg:q2", from: actor.id, at: NOW - 1_000, text: "第二处结论：重试退避缺少抖动上限。" } },
				],
			}));
		});

		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		try {
			act(() => root.render(<BranchConversation actor={actor} issues={[issue]} store={store}
				liveLane={liveLane} onOpenIssue={openIssue} />));
			await flushUntil(() => !!host.querySelector('[data-branch-message="msg:q1"]') && !!host.querySelector(
				'[data-branch-message="msg:q2"]'));

			// 1. First send: quote msg:q1 + deliverable choice + first.log
			act(() => host.querySelector<HTMLButtonElement>('[data-branch-message="msg:q1"] [data-message-quote]')!.click());
			act(() => {
				toggleComposerDraftItem(branchKey, "fix-pool", "采用方案A：立即修复连接池泄漏", artifactSourceId, "pool-strategy");
			});
			act(() => appendDraftAttachments(branchKey, [
				{ id: "att-first", kind: "file", name: "first.log", url: "/api/files/first-log", size: 1200 },
			]));
			expect(readDraftState(branchKey).choices).toHaveLength(1);
			act(() => host.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());

			// 2. While first send is in flight: switch quote to msg:q2, pick another choice + type text, attach
			// second.log, and transition actor to idle
			act(() => host.querySelector<HTMLButtonElement>('[data-branch-message="msg:q2"] [data-message-quote]')!.click());
			act(() => setTextareaValue(host.querySelector("textarea")!, "同时请核对压测曲线"));
			act(() => {
				toggleComposerDraftItem(branchKey, "jitter-cap", "启用指数退避抖动上限", artifactSourceId, "retry-strategy");
			});
			act(() => appendDraftAttachments(branchKey, [
				{ id: "att-second", kind: "file", name: "second.log", url: "/api/files/second-log", size: 2400 },
			]));
			act(() => root.render(<BranchConversation actor={{ ...actor, status: "idle", updatedAt: NOW +
				500 }} issues={[issue]} store={store} liveLane={liveLane} onOpenIssue={openIssue} />));

			// 3. First send rejects with 409 ACTOR_TERMINATED
			await act(async () => {
				sayDeferred.resolve(make409TerminatedResponse(actor.id));
			});
			await flushUntil(() => !!host.querySelector("[data-ended-race-notice]"));

			// Verify lossless branch draft merge
			const mergedBranch = readDraftState(branchKey);
			expect(mergedBranch.quote?.sourceMessageId).toBe("msg:q1");
			expect(mergedBranch.quote?.excerpt).toContain("第一处结论：连接池未释放导致句柄耗尽");
			expect(mergedBranch.text).toContain("采用方案A：立即修复连接池泄漏");
			expect(mergedBranch.text).toContain("第二处结论：重试退避缺少抖动上限");
			expect(mergedBranch.text).toContain("同时请核对压测曲线");
			expect(mergedBranch.text).toContain("启用指数退避抖动上限");
			expect(mergedBranch.text.indexOf("采用方案A：立即修复连接池泄漏")).toBeLessThan(mergedBranch.text.indexOf("同时请核对压测曲线"));

			// Both deliverable choices survive with intact line offsets
			expect(mergedBranch.choices).toHaveLength(2);
			for (const c of mergedBranch.choices) {
				expect(mergedBranch.text.slice(c.start, c.start + c.text.length)).toBe(c.text);
			}
			expect(readSelectedDraftItems(branchKey, artifactSourceId)).toEqual([
				{ id: "fix-pool", group: "pool-strategy" },
				{ id: "jitter-cap", group: "retry-strategy" },
			]);

			// Attachment chronological order is strictly ["first.log", "second.log"], both in storage and DOM
			expect(readDraftAttachments(branchKey).map((a) => a.name)).toEqual(["first.log", "second.log"]);
			const domAttNames = [...host.querySelectorAll<HTMLElement>("[data-ended-attachment]")].map((
				el) => el.textContent?.trim());
			expect(domAttNames).toEqual(["first.log", "second.log"]);

			// 4. Transfer to linked issue -> carries both quotes, both choices, and ["first.log", "second.log"] cleanly
			const transferBtn = host.querySelector<HTMLButtonElement>("[data-ended-draft-transfer]");
			expect(transferBtn).not.toBeNull();
			act(() => transferBtn!.click());

			expect(openIssue).toHaveBeenCalledWith("I5514", ["I5514"]);
			expect(readDraftState(branchKey).text).toBe("");
			expect(readDraftState(branchKey).quote).toBeNull();
			expect(readDraftAttachments(branchKey)).toHaveLength(0);

			const issueKey = draftKeyForIssue("I5514");
			const issueDraft = readDraftState(issueKey);
			expect(issueDraft.quote?.scopeKey).toBe(issueKey);
			expect(issueDraft.quote?.sourceMessageId).toBe("msg:q1");
			expect(issueDraft.quote?.excerpt).toContain("第一处结论：连接池未释放导致句柄耗尽");
			expect(issueDraft.quote?.authorLabel).toContain("w-concurrent-409");
			expect(issueDraft.text).toContain("采用方案A：立即修复连接池泄漏");
			expect(issueDraft.text).toContain("第二处结论：重试退避缺少抖动上限");
			expect(issueDraft.text).toContain("同时请核对压测曲线");
			expect(issueDraft.choices).toHaveLength(2);
			expect(readSelectedDraftItems(issueKey, artifactSourceId)).toEqual([
				{ id: "fix-pool", group: "pool-strategy" },
				{ id: "jitter-cap", group: "retry-strategy" },
			]);
			expect(readDraftAttachments(issueKey).map((a) => a.name)).toEqual(["first.log", "second.log"]);
		} finally {
			act(() => root.unmount());
			host.remove();
		}
	});

	it(
		"3a) renders separate failedSends in ended read-only footer even when live composer is empty " +
			"and transfers body, quote, choices, and attachments to linked issue",
		async () => {
		const issue: WireIssueSummary = {
			id: "I5514", title: "独立失败项转投", state: "open", status: "doing", priority: 2,
			updatedAt: NOW, hasArtifacts: false, artifactCount: 0, sources: [],
		};
		const actor: WireActor = { id: "w-sep-failed", issueId: "I5514", name: "采集助手", kind: "worker",
			status: "running", updatedAt: NOW };
		const store = makeStore([actor], [issue]);
		const liveLane = new LiveLaneStore();
		const branchKey = draftKeyForThread(`actor:${actor.id}`);
		const openIssue = vi.fn();
		const sayDeferred = deferred<Response>();

		vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/say")) return sayDeferred.promise;
			return Promise.resolve(jsonRes({
				agent: actor.id,
				rounds: [
					{ id: 1, at: NOW - 2_000, reply: { ref: "msg:f1", from: actor.id, at: NOW - 2_000, text: "已抓取前 50 页原始样本。" } },
					{ id: 2, at: NOW - 1_000, reply: { ref: "msg:f2", from: actor.id, at: NOW - 1_000, text: "剩余样本因限流暂停。" } },
				],
			}));
		});

		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		try {
			act(() => root.render(<BranchConversation actor={actor} issues={[issue]} store={store}
				liveLane={liveLane} onOpenIssue={openIssue} />));
			await flushUntil(() => !!host.querySelector('[data-branch-message="msg:f1"]'));

			// Send message 1 with quote msg:f1 + choice + attachment
			act(() => host.querySelector<HTMLButtonElement>('[data-branch-message="msg:f1"] [data-message-quote]')!.click());
			act(() => {
				toggleComposerDraftItem(branchKey, "keep-50", "保留前50页有效样本", "deliverables/I5514/data.html", "sample-policy");
			});
			act(() => appendDraftAttachments(branchKey, [
				{ id: "att-sep-1", kind: "file", name: "sample-error.log", url: "/api/files/sample-error-1", size: 4096 },
			]));
			act(() => host.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());

			// While in flight, user briefly quotes msg:f2 so message 1 lands in separate failedSends on transient network
			// failure
			act(() => host.querySelector<HTMLButtonElement>('[data-branch-message="msg:f2"] [data-message-quote]')!.click());
			await act(async () => {
				sayDeferred.reject(new TypeError("Failed to fetch"));
			});
			await flushUntil(() => !!host.querySelector("[data-composer-error]"));

			// User clears the live quote so live composer is completely empty; only separate failedSends holds the unsent input
			act(() => host.querySelector<HTMLButtonElement>("[data-quote-clear]")!.click());
			expect(readDraftState(branchKey).text).toBe("");
			expect(readDraftState(branchKey).quote).toBeNull();
			expect(readDraftAttachments(branchKey)).toHaveLength(0);

			// Worker exits -> read-only footer MUST still render the separate failed send and transfer button
			act(() => root.render(<BranchConversation actor={{ ...actor, status: "exited", updatedAt: NOW +
				1_000 }} issues={[issue]} store={store} liveLane={liveLane} onOpenIssue={openIssue} />));

			const unsentCard = host.querySelector<HTMLElement>("[data-ended-unsent]");
			expect(unsentCard).not.toBeNull();
			expect(host.querySelector("[data-ended-failed-send]")).not.toBeNull();
			expect(unsentCard?.textContent).toContain("保留前50页有效样本");
			expect(unsentCard?.textContent).toContain("已抓取前 50 页原始样本");
			expect(host.querySelector('[data-ended-attachment="att-sep-1"]')?.textContent).toContain("sample-error.log");

			const transferBtn = host.querySelector<HTMLButtonElement>("[data-ended-draft-transfer]");
			expect(transferBtn?.textContent).toBe("带草稿转到关联工单");
			act(() => transferBtn!.click());

			expect(openIssue).toHaveBeenCalledWith("I5514", ["I5514"]);
			expect(host.querySelector("[data-ended-unsent]")).toBeNull();
			expect(localStorage.getItem(`leaf:draft-retry:branch:${branchKey}`)).toBeNull();

			const issueKey = draftKeyForIssue("I5514");
			const issueDraft = readDraftState(issueKey);
			expect(issueDraft.text).toBe("保留前50页有效样本");
			expect(issueDraft.quote?.scopeKey).toBe(issueKey);
			expect(issueDraft.quote?.sourceMessageId).toBe("msg:f1");
			expect(issueDraft.quote?.excerpt).toContain("已抓取前 50 页原始样本");
			expect(issueDraft.quote?.authorLabel).toContain("w-sep-failed");
			expect(issueDraft.choices).toHaveLength(1);
			expect(readDraftAttachments(issueKey).map((a) => a.name)).toEqual(["sample-error.log"]);

			// Verify target issue ChatPane hydrates everything ready to send
			act(() => root.render(<ChatPane issueId={issue.id} messages={[]} store={store} liveLane={new LiveLaneStore()} />));
			expect(host.querySelector("textarea")?.value).toBe("保留前50页有效样本");
			expect(host.querySelector("[data-quote-excerpt]")?.textContent).toContain("已抓取前 50 页原始样本");
			expect(host.querySelector('[data-composer-attachment="att-sep-1"]')?.textContent).toContain("sample-error.log");
		} finally {
			act(() => root.unmount());
			host.remove();
		}
	});

	it(
		"3b) transfers both separate failedSends and concurrent live composer draft/quote/attachments " +
			"in chronological order to Main Chat when unlinked worker exits",
		async () => {
		const actor: WireActor = { id: "w-sep-and-live", name: "无工单分析助手", kind: "worker", status: "running", updatedAt: NOW };
		const store = makeStore([actor]);
		const liveLane = new LiveLaneStore();
		const branchKey = draftKeyForThread(`actor:${actor.id}`);
		const sayDeferred = deferred<Response>();

		vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/say")) return sayDeferred.promise;
			return Promise.resolve(jsonRes({
				agent: actor.id,
				rounds: [
					{ id: 1, at: NOW - 2_000, reply: { ref: "msg:m1", from: actor.id, at: NOW - 2_000, text: "阶段一内存火焰图已生成。" } },
					{ id: 2, at: NOW - 1_000, reply: { ref: "msg:m2", from: actor.id, at: NOW - 1_000, text: "阶段二锁竞争热点已定位。" } },
				],
			}));
		});

		window.history.replaceState(null, "", `/conversations/${actor.id}`);
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		try {
			act(() => root.render(<BranchConversation actor={actor} store={store} liveLane={liveLane} />));
			await flushUntil(() => !!host.querySelector('[data-branch-message="msg:m1"]'));

			// 1. Send first message with quote msg:m1 + first.log
			act(() => host.querySelector<HTMLButtonElement>('[data-branch-message="msg:m1"] [data-message-quote]')!.click());
			act(() => appendDraftAttachments(branchKey, [
				{ id: "att-net-1", kind: "file", name: "first.log", url: "/api/files/net-first", size: 1024 },
			]));
			act(() => setTextareaValue(host.querySelector("textarea")!, "请补充阶段一分配栈明细"));
			act(() => host.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());

			// 2. Draft second message with quote msg:m2 + second.log while first is in flight
			act(() => host.querySelector<HTMLButtonElement>('[data-branch-message="msg:m2"] [data-message-quote]')!.click());
			act(() => appendDraftAttachments(branchKey, [
				{ id: "att-live-2", kind: "file", name: "second.log", url: "/api/files/live-second", size: 2048 },
			]));
			act(() => setTextareaValue(host.querySelector("textarea")!, "并对比阶段二锁等待耗时"));

			// 3. First send fails transiently into separate failedSends, then worker exits
			await act(async () => {
				sayDeferred.reject(new TypeError("Failed to fetch"));
			});
			await flushUntil(() => !!host.querySelector("[data-composer-error]"));

			act(() => root.render(<BranchConversation actor={{ ...actor, status: "exited", updatedAt: NOW +
				1_000 }} store={store} liveLane={liveLane} />));

			expect(host.querySelector("[data-ended-failed-send]")).not.toBeNull();
			expect(host.querySelector("[data-ended-draft]")?.textContent).toBe("并对比阶段二锁等待耗时");
			expect([...host.querySelectorAll<HTMLElement>("[data-ended-attachment]")].map((el) =>
				el.textContent?.trim())).toEqual([
				"first.log",
				"second.log",
			]);

			act(() => host.querySelector<HTMLButtonElement>("[data-ended-draft-transfer]")!.click());
			expect(window.location.pathname).toBe("/");

			const mainKey = draftKeyForThread();
			const mainDraft = readDraftState(mainKey);
			expect(mainDraft.quote?.scopeKey).toBe(mainKey);
			expect(mainDraft.quote?.sourceMessageId).toBe("msg:m1");
			expect(mainDraft.quote?.excerpt).toContain("阶段一内存火焰图已生成");
			expect(mainDraft.text).toContain("请补充阶段一分配栈明细");
			expect(mainDraft.text).toContain("阶段二锁竞争热点已定位");
			expect(mainDraft.text).toContain("并对比阶段二锁等待耗时");
			expect(mainDraft.text.indexOf("请补充阶段一分配栈明细")).toBeLessThan(mainDraft.text.indexOf("并对比阶段二锁等待耗时"));
			expect(readDraftAttachments(mainKey).map((a) => a.name)).toEqual(["first.log", "second.log"]);
		} finally {
			act(() => root.unmount());
			host.remove();
		}
	});
});
