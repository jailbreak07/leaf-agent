// @vitest-environment jsdom
import { afterAll, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { WireActor } from "@/core/protocol/types.ts";
import { parseLiveTurns } from "@/core/state/turn-trace.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { jsonRes, makeBootstrap, makeIssue } from "../helpers/fixtures.ts";
import { flushLazy, flushUntil, setTextareaValue } from "../helpers/dom.ts";
import { App } from "@/app/App.tsx";
import { readView, resetReadingMemory } from "@/core/state/reading-memory.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { createDomHarness } from "../helpers/render.ts";

describe("Main history paging and settled worker branch replies", () => {
	it.each(["manual", "user", "codex_cli_auth_required"])("recovers a held branch in place for %s and keeps its draft", async holdReason => {
		const actor: WireActor = { id: "held-worker", name: "Worker", kind: "worker", status: "held", holdReason, updatedAt: Date.now() };
		const auth = holdReason.endsWith("_auth_required"), dom = createDomHarness(), store = new SyncStore();
		const posts: string[] = [];
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			if (init?.method === "POST") posts.push(url);
			if (url.endsWith("/runtime-pools")) return jsonRes({ ok: true, localNodeId: "local", slots: [] });
			if (url.endsWith("/reauth")) return jsonRes({ job: { jobId: "local", status: "running", deviceCode: "DEMO", reauthMode: "device_auth" } });
			if (url.endsWith("/reauth/local")) return jsonRes({ job: { jobId: "local", status: "succeeded" } });
			if (url.endsWith("/resume")) return jsonRes({ ok: true, status: "idle" });
			return jsonRes({ rounds: [] });
		});
		try {
			dom.render(<BranchConversation actor={actor} store={store} />);
			await flushUntil(() => !!dom.container.querySelector("textarea"));
			const banner = dom.container.querySelector("[data-branch-recovery]")!;
			expect(banner.textContent).toContain(auth ? "当前助手因登录过期已暂停，重新登录后可继续执行" : "当前助手已暂停运行");
			expect(banner.querySelector("button")!.textContent).toBe(auth ? "原地重新登录" : "恢复运行");
			expect(dom.container.textContent).toContain(auth ? "登录状态已过期，需重新登录" : "已手动暂停");
			expect(dom.container.textContent).not.toContain("发往主对话");
			act(() => setTextareaValue(dom.container.querySelector("textarea")!, "Draft"));
			expect(dom.container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(true);
			vi.useFakeTimers();
			await act(async () => { banner.querySelector("button")!.click(); });
			if (auth) {
				await act(async () => { await vi.dynamicImportSettled(); });
				expect(document.querySelector("[data-reauth-device-code]")?.textContent).toBe("DEMO");
				await act(async () => { await vi.advanceTimersByTimeAsync(1300); });
			}
			expect(posts).toEqual([...(auth ? ["/api/runtime-pools/local/codex%3Adefault/reauth"] : []), "/api/actors/held-worker/resume"]);
			dom.render(<BranchConversation actor={{ ...actor, status: "idle", holdReason: null }} store={store} />);
			expect(dom.container.querySelector("[data-branch-recovery]")).toBeNull();
			expect(dom.container.querySelector("textarea")?.value).toBe("Draft");
			expect(dom.container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);
		} finally { dom.unmount(); vi.useRealTimers(); fetchMock.mockRestore(); coldCache.clear(); }
	});

	it("paging main history and reopening a branch keep direct messages and quoted follow-ups in that branch",
		async () => {
		const now = Date.now();
		const actor: WireActor = { id: "worker01", name: "协作者", kind: "worker", status: "idle",
			statusLine: "[turn_failed] delegate_exit_code:1 — spawn EBADF", updatedAt: now };
		const store = new SyncStore(), lane = new LiveLaneStore();
		store.hydrate({
			epoch: "E", minSeq: 1, seq: 10, serverTime: now, build: "test", openIssues: [], issueDeps: [],
			recentMessages: [], unreadRepliesCount: 0,
			actors: [{ ...actor, id: "custom-root", kind: "root", name: "主助手" }, actor],
		});
		const main = { ref: "inbox:1", text: "黄桃对照仅报价格", at: now, from: "user" };
		const direct = { ref: "inbox:2", text: "蓝莓定稿只报价格", at: now + 1, from: "user" };
		store.prependFeedMessages([
			{ ...main, kind: "user", seq: 1, to: "custom-root" },
			{ ...direct, kind: "user", seq: 2, to: actor.id },
			{ ...direct, kind: "user", seq: 3, ref: "inbox:3", to: actor.id, about: "I5" },
		]);
		const posts: { text: string; to: string }[] = [];
		let consumed = false;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			if (String(input).includes("/api/agents/worker01/rounds")) return jsonRes(consumed
				? { rounds: [{ trigger: { messages: [direct] } }] }
				: { rounds: [], directMessages: [direct] });
			if (String(input) === "/api/say" && init?.method === "POST") posts.push(JSON.parse(String(init.body)));
			return jsonRes({ ok: true });
		});
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		try {
			const openBranch = async () => {
				coldCache.clear();
				act(() => root.render(<BranchConversation actor={actor} store={store} liveLane={lane} />));
				await flushUntil(() => !host.textContent?.includes("正在载入"));
				expect.soft(host.querySelectorAll('[data-branch-message="inbox:2"]')).toHaveLength(1);
				expect.soft(host.textContent).toContain(direct.text);
				expect(host.textContent).not.toContain(main.text);
			};
			await openBranch();
			expect(host.querySelector('[role="alert"]')?.textContent).toContain("spawn EBADF");
			act(() => root.render(<ChatPane store={store} liveLane={lane} />));
			expect(host.textContent).toContain(main.text);
			expect.soft(host.textContent).not.toContain(direct.text);
			expect(store.messages.get("inbox:3")?.threadId).toBe("I5");
			consumed = true;
			await openBranch();
			act(() => host.querySelector<HTMLButtonElement>('[data-branch-message="inbox:2"] [data-message-quote]')!.click());
			act(() => setTextareaValue(host.querySelector("textarea")!, "再补充产地"));
			act(() => host.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			await flushUntil(() => posts.length > 0);
			expect(posts).toHaveLength(1);
			expect(posts[0]?.to).toBe(actor.id);
			expect(posts[0]?.text).toContain(direct.text);
			expect(posts[0]?.text).toContain("再补充产地");
		} finally {
			act(() => root.unmount());
			host.remove();
			coldCache.clear();
			localStorage.clear();
			vi.restoreAllMocks();
		}
	});

	it("refreshes the server-backed branch row when a delivered queued message is withdrawn", async () => {
		const actor: WireActor = { id: "branch", name: "Branch", kind: "worker", status: "running", updatedAt: Date.now() };
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ actors: [actor] }));
		const direct = { ref: "inbox:8", text: "branch follow-up", at: Date.now(), from: "user" };
		let queued = false;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			if (String(input).endsWith("/interrupt")) {
				queued = false;
				return jsonRes({ ok: true, data: { reason: "cancelled", cancelled: 1, fenced: 1 } });
			}
			if (String(input) === "/api/say" && init?.method === "POST") {
				queued = true;
				return jsonRes({ ok: true, inboxSeq: 8 });
			}
			return jsonRes({ rounds: [], directMessages: queued ? [direct] : [] });
		});
		const dom = createDomHarness();
		try {
			const lane = new LiveLaneStore();
			lane.push({ actorId: actor.id, turnId: "current", kind: "token", ts: Date.now(), text: "..." });
			lane.flushNow();
			dom.render(<BranchConversation actor={actor} store={store} liveLane={lane} />);
			const input = () => dom.container.querySelector("textarea")!;
			await flushUntil(() => !!input() && !input().disabled);
			act(() => setTextareaValue(input(), direct.text));
			act(() => dom.container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			const row = () => dom.container.querySelector('[data-branch-message="inbox:8"]');
			await flushUntil(() => !!row());
			expect(row()?.textContent).toContain(direct.text);
			expect(lane.getOpenTurnId(actor.id)).toBe("current");
			act(() => dom.container.querySelector<HTMLButtonElement>("[data-chat-pending-recall]")!.click());
			await flushUntil(() => !row());
			expect(row()).toBeNull();
			expect(input().value).toBe(direct.text);
			expect(dom.container.querySelector("[data-chat-pending-queue]")).toBeNull();
		} finally {
			dom.unmount();
			coldCache.clear();
			localStorage.clear();
			vi.restoreAllMocks();
		}
	});

	it("a settled worker turn loads its durable reply once after tools, without rendering live tokens", async () => {
		const now = Date.now();
		const actor: WireActor = { id: "worker02", name: "测试成员", kind: "worker", status: "idle", updatedAt: now };
		const store = new SyncStore(), lane = new LiveLaneStore();
		store.hydrate({
			epoch: "E", minSeq: 1, seq: 10, serverTime: now, build: "test", openIssues: [], issueDeps: [],
			recentMessages: [], unreadRepliesCount: 0, actors: [actor],
		});
		const direct = { ref: "inbox:2", text: "啥进度了？", at: now, from: "user" };
		const reply = { ref: "msg:node:branch:delegate1", text: "第一步完成。\n\n正在**回归**。", at: now + 2, from: actor.id };
		let settled = false;
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonRes({
			rounds: settled ? [
				{ at: reply.at, reply },
				{ at: reply.at, actions: [{ ref: "tool-1", kind: "call", gist: "运行测试" }] },
				{ trigger: { messages: [direct] } },
			] : [],
			directMessages: [direct],
		}));
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		try {
			act(() => root.render(<BranchConversation actor={actor} store={store} liveLane={lane} />));
			await flushUntil(() => !!host.querySelector("[data-branch-message]"));
			act(() => {
				lane.push({ actorId: actor.id, turnId: "t1", kind: "token", ts: now + 1, text: "内部片段" });
				lane.flushNow();
			});
			expect(host.textContent).not.toContain("内部片段");
			settled = true;
			act(() => {
				lane.push({ actorId: actor.id, turnId: "t1", kind: "status", ts: now + 3, text: "completed" });
				lane.flushNow();
			});
			await flushUntil(() => !!host.querySelector('[data-message-role="agent"]'));
			expect([...host.querySelectorAll("[data-branch-message], [data-branch-steps]")].map(el =>
				el.getAttribute("data-branch-message"))).toEqual([direct.ref, null, reply.ref]);
			expect(host.querySelector('[data-message-role="agent"]')?.textContent).toContain("第一步完成。");
			expect(host.querySelector('[data-message-role="agent"] strong')?.textContent).toBe("回归");
			expect(host.textContent).not.toContain("内部片段");
			act(() => root.render(<ChatPane store={store} liveLane={lane} />));
			expect(host.textContent).not.toContain("第一步完成。");
		} finally {
			act(() => root.unmount());
			host.remove();
			coldCache.clear();
			localStorage.clear();
			vi.restoreAllMocks();
		}
	});

	it("a worker brief precedes live tools and stays expandable through commit, follow-up and reload", async () => {
		const now = Date.now();
		const actor: WireActor = { id: "worker03", name: "测试成员", kind: "worker", status: "running", updatedAt: now };
		const store = new SyncStore(), lane = new LiveLaneStore();
		store.hydrate({
			epoch: "E", minSeq: 1, seq: 10, serverTime: now, build: "test", openIssues: [], issueDeps: [],
			recentMessages: [], unreadRepliesCount: 0,
			actors: [actor, { ...actor, id: "p", kind: "project", name: "调研组" }],
		});
		const brief = { ref: "inbox:9", from: "p", inboxKind: "delegate", at: now, text: "对照价格\n" +
			"查清来源\n".repeat(120) + "全文末尾" };
		const followup = { ref: "inbox:10", from: "p", inboxKind: "message", at: now + 2, text: "再补充产地" };
		const report = { ref: "inbox:11", from: actor.id, inboxKind: "message", at: now + 3, text: "调研已完成" };
		let settled = false;
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonRes({
			agent: actor.id, workerMessages: settled ? [report, followup] : [brief],
			rounds: settled ? [
				{ at: now + 3, actions: [{ ref: "tool-2", turnId: "t2", at: followup.at, gist: "查看产地" }] },
				{ at: now + 3, trigger: { messages: [brief] }, actions: [{ ref: "tool-1", turnId: "t1", at: now, gist: "查价" }] },
			] : [],
		}));
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		const order = () => [...host.querySelectorAll(
			"[data-branch-message], [data-branch-steps], [data-live-stream-tail]")].map(el => el.getAttribute(
				"data-branch-message") ?? el.getAttribute("data-branch-steps") ?? "live");
		const button = (label: string) => [...host.querySelectorAll("button")].find(el => el.textContent === label)!;
		try {
			act(() => root.render(<BranchConversation actor={actor} store={store} liveLane={lane} />));
			await flushUntil(() => !!button("展开全文"));
			expect(order()).toEqual([brief.ref, "live"]);
			expect(host.textContent).toContain("调研组任务指令");
			expect(host.querySelector('[data-branch-message] [aria-label="删除消息"]')).toBeNull();
			expect(host.textContent).toContain("对照价格");
			expect(host.textContent).not.toContain("全文末尾");
			act(() => button("展开全文").click());
			expect(host.textContent).toContain("全文末尾");
			act(() => button("收起").click());
			expect(host.textContent).not.toContain("全文末尾");
			settled = true;
			act(() => {
				lane.push({ actorId: actor.id, turnId: "t1", kind: "tool_start", toolName: "查价", ts: now });
				lane.push({ actorId: actor.id, turnId: "t1", kind: "status", text: "completed", ts: now + 1 });
				lane.flushNow();
				root.render(<BranchConversation actor={{ ...actor, status: "idle" }} store={store} liveLane={lane} />);
			});
			await flushUntil(() => !!host.querySelector('[data-branch-instruction="followup"]'));
			const expected = [brief.ref, "1", followup.ref, "1", report.ref];
			expect(order()).toEqual(expected);
			expect(host.textContent).toContain("向上级汇报");
			expect(host.querySelector('[data-branch-steps]')?.className).toContain("group");
			expect(host.querySelector('[data-step-turn-trace]')).not.toBeNull();
			act(() => button("查看任务指令").click());
			expect(host.querySelector('[data-quote-highlighted="true"]')?.getAttribute("data-branch-message")).toBe(brief.ref);
			act(() => root.render(null));
			coldCache.clear();
			act(() => root.render(<BranchConversation actor={{ ...actor, status: "idle" }} store={store}
				liveLane={new LiveLaneStore()} />));
			await flushUntil(() => !!button("展开全文"));
			expect(order()).toEqual(expected);
		} finally {
			act(() => root.unmount());
			host.remove();
			coldCache.clear();
			localStorage.clear();
			vi.restoreAllMocks();
		}
	});

	it("worker worklog streams in paragraphs only while running", async () => {
		const now = Date.now(), actor: WireActor = { id: "stream-worker", name: "成员", kind: "worker",
			status: "running", updatedAt: now };
		const store = new SyncStore(), lane = new LiveLaneStore();
		const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonRes({ rounds: [] }));
		try {
			act(() => root.render(<BranchConversation actor={actor} store={store} liveLane={lane} />));
			await flushUntil(() => !!host.querySelector("[data-turn-trace]"));
			const base = { actorId: actor.id, turnId: "t1" };
			const token = { ...base, kind: "token" as const, meta: { internal: true, channel: "worklog" } };
			act(() => {
				lane.push({ ...token, ts: now, text: "正在" });
				lane.push({ ...token, ts: now + 1, text: "检查" });
				lane.flushNow();
			});
			expect(host.querySelector("[data-turn-lifted-narration]")?.textContent).toBe("正在检查");
			act(() => {
				lane.push({ ...base, kind: "tool_start", ts: now + 2, toolName: "bash" });
				lane.push({ ...token, ts: now + 3, text: "检查中" });
				lane.push({ ...base, kind: "tool_end", ts: now + 4, toolName: "bash" });
				lane.push({ ...token, ts: now + 5, text: "检查完成" });
				lane.flushNow();
			});
			const events = lane.getActorEvents(actor.id);
			expect(parseLiveTurns(events).liveTurn?.narrations).toBeUndefined();
			expect(parseLiveTurns(events, { includeWorklogNarrations: true }).liveTurn?.streamedTokens).toBe("");
			expect(host.querySelector("[data-turn-lifted-narration]")?.textContent).toBe("检查完成");
			expect([...host.querySelectorAll("[data-turn-trace-narration]")].map(el => el.textContent)).toEqual(["正在检查", "检查中"]);
			act(() => {
				lane.push({ ...base, kind: "status", text: "completed", ts: now + 6 });
				lane.flushNow();
			});
			expect(parseLiveTurns(lane.getActorEvents(actor.id), { includeWorklogNarrations: true })
				.completedTurns[0]?.narrations).toBeUndefined();
			expect(host.textContent).not.toContain("检查完成");
		} finally {
			act(() => root.unmount());
			host.remove();
			coldCache.clear();
			vi.restoreAllMocks();
		}
	});

	it("branch badges cover every status and only terminal conversations replace the composer with a read-only draft",
		async () => {
		const actor: WireActor = { id: "status-worker", issueId: "I12", name: "成员", kind: "worker",
			status: "idle", updatedAt: Date.now() };
		const store = new SyncStore(), lane = new LiveLaneStore(), open = vi.fn();
		const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonRes({ rounds: [] }));
		const render = (status: WireActor["status"]) => act(() => root.render(<BranchConversation
			actor={{ ...actor, status }} store={store} liveLane={lane} onOpenIssue={open} />));
		try {
			render("idle");
			await flushUntil(() => !!host.querySelector("textarea"));
			act(() => setTextareaValue(host.querySelector("textarea")!, "待发送的草稿"));
			for (const [status, label] of [["idle", "空闲"], ["running", "运行中"], ["waiting", "待审"], ["paused",
				"暂停"], ["held", "已搁置"], ["failed", "失败"], ["error", "异常"], ["stopped", "已停止"]] as const) {
				render(status);
				expect.soft(host.querySelector("header")?.textContent).toContain(label);
				expect(host.querySelector("textarea")?.value).toBe("待发送的草稿");
				expect(host.querySelector("[data-chat-attach]")).toBeTruthy();
			}
			for (const [status, label] of [["closed", "已关闭"], ["exited", "已退出"], ["killed", "已终止"]] as const) {
				render(status);
				expect(host.querySelector("header")?.textContent).toContain(label);
				expect(host.querySelector("textarea, [data-chat-send], [data-chat-file-input]")).toBeNull();
				expect(host.textContent).toContain("只读");
				expect(host.textContent).toContain("待发送的草稿");
			}
			act(() => [...host.querySelectorAll("button")].find(b => b.textContent?.includes("前往关联工单"))!.click());
			expect(open.mock.calls[0]?.[0]).toBe("I12");
			render("idle");
			expect(host.querySelector("textarea")?.value).toBe("待发送的草稿");
			expect(host.querySelector<HTMLButtonElement>("[data-chat-send]")?.disabled).toBe(false);
		} finally {
			act(() => root.unmount());
			host.remove();
			coldCache.clear();
			localStorage.clear();
			vi.restoreAllMocks();
		}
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

describe("Branch conversation reading position restoration", () => {
	it("keeps an open chat branch and its draft when the worker leaves live sync, but rejects unknown links", async () => {
		const dom = createDomHarness();
		const actor: WireActor = { id: "branch", name: "Branch", kind: "worker", status: "running", updatedAt: 2000 };
		try {
			for (const method of ["start", "stop", "onAuthChange"] as const) vi.spyOn(syncEngine, method).mockImplementation(() => {});
			vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
				const path = input instanceof Request ? input.url : String(input);
				if (path.endsWith("/api/agents/branch")) return jsonRes({ agent: { ...actor, status: "exited", updatedAt: 3000 } });
				if (path.includes("/rounds")) return jsonRes({ agent: actor.id, rounds: [] });
				return jsonRes({ ok: true, agents: [], messages: [] });
			});
			syncStore.reset();
			syncStore.hydrate(makeBootstrap({ actors: [actor], onboardingDone: true }));
			syncStore.setAuthState({ checked: true, authenticated: true });
			history.replaceState(null, "", "/chat/branch");
			dom.render(<App />);
			const input = () => dom.container.querySelector<HTMLTextAreaElement>("[data-branch-conversation] textarea");
			await flushLazy(() => !!input() && !input()!.disabled);
			act(() => setTextareaValue(input()!, "unfinished"));
			act(() => { syncStore.applyAction({ seq: 11, op: "delete", entityType: "actor", entityId: actor.id }); });
			await flushLazy(() => !!dom.container.querySelector("[data-ended-draft]"));
			expect(location.pathname).toBe("/chat/branch");
			expect(dom.container.querySelector("[data-ended-draft]")?.textContent).toBe("unfinished");
			act(() => {
				history.pushState({}, "", "/chat/unknown");
				window.dispatchEvent(new PopStateEvent("popstate"));
			});
			await flushLazy(() => !!dom.container.querySelector("[data-chat-pane] textarea"));
			expect(location.pathname).toBe("/chat");
		} finally {
			dom.unmount();
			vi.restoreAllMocks();
			syncStore.reset();
			coldCache.clear();
			localStorage.clear();
			history.replaceState(null, "", "/");
		}
	});

	it(
		"restores the branch's tabs, selection and reading position without leaking them to another actor on the same issue",
		async () => {
		const dom = createDomHarness();
		const visit = (path: string) => act(() => {
			history.pushState({}, "", path);
			window.dispatchEvent(new PopStateEvent("popstate"));
		});
		const pane = "[data-chat-artifacts-pane]";
		const find = (selector: string) => dom.container.querySelector<HTMLElement>(selector);
		const click = (selector: string) => act(() => find(selector)!.click());
		const tabs = ["one", "two"].map(id => ({ id, kind: "md" as const, label: id, path: `deliverables/I5298/${id}.md` }));
		const paths = tabs.map(t => t.path);
		const rounds = Array.from({ length: 40 }, (_, id) => ({
			id, at: 1000 + id, reply: { ref: "row" + id, from: "worker1", text: id === 39 ? paths.map(
				path => `![[${path}]]`).join("\n\n") : String(id) },
		}));
		try {
			vi.stubGlobal("innerWidth", 1440);
			for (const method of ["start", "stop", "onAuthChange"] as const) vi.spyOn(syncEngine, method)
				.mockImplementation(() => {});
			vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
				const url = input instanceof Request ? input.url : String(input);
				if (url.includes("/rounds")) return jsonRes({ agent: "worker1", rounds });
				if (url.includes("/api/work-file")) return jsonRes({ kind: "markdown", text: "Report" });
				return jsonRes({ ok: true, agents: [], messages: [] });
			});
			syncStore.reset();
			syncStore.hydrate(makeBootstrap({
				actors: ["worker1", "worker2"].map(id => ({ id, name: id, kind: "worker", status: "idle",
					updatedAt: 2000, issueId: "I5298" })),
				openIssues: [makeIssue({ id: "I5298", artifactTabs: tabs })], onboardingDone: true,
			}));
			syncStore.setAuthState({ checked: true, authenticated: true });
			history.replaceState(null, "", "/chat/worker1");
			dom.render(<App />);
			const card = (path: string) => `[data-ref-embed-card="${path}"] [data-ref-action="open-pane"]`;
			await flushLazy(() => !!find(card(paths[0]!)));
			for (const path of paths) click(card(path));
			const active = `${pane} [data-tab-id="two"][aria-selected="true"]`;
			await flushLazy(() => !!find(active));
			expect(find(active)).toBeTruthy();

			const list = "[data-branch-conversation] .scroll-stable";
			const el = find(list)!;
			Object.defineProperties(el, { clientHeight: { value: 360 }, scrollHeight: { value: 3520 } });
			act(() => {
				el.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
				el.scrollTop = 900;
				el.dispatchEvent(new Event("scroll"));
			});
			visit("/board");
			await flushLazy(() => !!find("[data-kanban-board]"));
			expect(find(pane)).toBeNull();
			visit("/chat/worker1");
			await flushLazy(() => !!find(list));
			expect(find(active)).toBeTruthy();
			expect(find(list)?.scrollTop).toBe(900);
			expect(readView("branch:worker1")?.chat).toMatchObject({ id: "row10", offset: 20 });
			expect(readView("branch:worker1")?.pane?.tabs.map(t => t.path)).toEqual(paths);
			expect(readView("issue:I5298")?.pane).toBeUndefined();

			click(`${pane} [data-dominant-toggle]`);
			visit("/chat/worker2");
			expect(find(pane)).toBeNull();
			visit("/conversations/worker1");
			expect(find(`${pane} [data-artifacts-pane]`)?.dataset.dominant).toBe("true");
			expect(find(active)).toBeTruthy();
			click(`${pane} [data-artifacts-close]`);
			visit("/settings");
			await flushLazy(() => !!find("[data-settings-page]"));
			visit("/chat/worker1");
			expect(find(pane)).toBeNull();
			expect(readView("branch:worker1")?.pane).toBeUndefined();
		} finally {
			dom.unmount();
			vi.restoreAllMocks();
			vi.unstubAllGlobals();
			resetReadingMemory(true);
			syncStore.reset();
			coldCache.clear();
			history.replaceState(null, "", "/");
		}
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
