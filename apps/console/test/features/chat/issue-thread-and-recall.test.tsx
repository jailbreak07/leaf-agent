// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WireMessage } from "@/core/protocol/types.ts";
import { appendDraftAttachments, readDraftAttachments, resetWorkspaceDrafts } from "@/core/state/draft-attachments.ts";
import { draftKeyForIssue, draftKeyForThread, readDraftState, writeDraftQuote } from "@/core/state/drafts.ts";
import { toggleComposerDraftItem } from "@/core/state/draft-injection.ts";
import { formatQuotedMessage } from "@/core/state/draft-quote.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { SyncEngine } from "@/data/sync-engine.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { formatAttachmentsMarkdown } from "@/data/upload-attachment.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { flushMicrotasks, setTextareaValue } from "../../helpers/dom.ts";
import { FakeEventSource, jsonRes, makeBootstrap, makeIssue, makeStore } from "../../helpers/fixtures.ts";
import { createDomHarness, type DomHarness } from "../../helpers/render.ts";

const issue = makeIssue(), issueKey = draftKeyForIssue(issue.id), mainKey = draftKeyForThread();
const question: WireMessage = { id: "inbox:21", threadId: "main", role: "user", text: "question", createdAt: 100 };
const answer: WireMessage = { id: "inbox:22", threadId: "main", role: "assistant", text: "answer", createdAt: 200 };
const reply = { ...answer, id: "inbox:23", threadId: `issue:${issue.id}`, issueId: issue.id, text: "reply" };
const mainTab = '[data-chat-tab="main"]', issueTab = '[data-chat-scope-tab="issue"]';
const recall = "[data-message-recall]", edit = "[data-message-edit-resend]", quote = "[data-message-quote]";
const attachment = { id: "file", kind: "file", name: "notes.md", url: "/api/files/notes" } as const;

describe("Issue chat scope and message revisions", () => {
	let dom: DomHarness;
	const find = (selector: string) => dom.container.querySelector<HTMLButtonElement>(selector);
	const click = (selector: string) => act(() => find(selector)!.click());
	const choose = (label: string) => act(() => [...document.querySelectorAll<HTMLButtonElement>("dialog button")].find(b => b.textContent === label)!.click());
	const textarea = () => dom.container.querySelector("textarea")!;
	const type = (value: string) => act(() => setTextareaValue(textarea(), value));
	const send = (value: string) => { type(value); click("[data-chat-send]"); };
	const dock = () => {
		const store = makeStore({ openIssues: [issue] });
		const props = { dockedTabs: true, store, liveLane: new LiveLaneStore(), messages: [answer, reply] };
		dom.render(<ChatPane {...props} issueId={issue.id} />);
		return props;
	};
	beforeEach(() => {
		localStorage.clear();
		resetWorkspaceDrafts(true);
		dom = createDomHarness();
		vi.stubGlobal("fetch", async () => jsonRes({}));
	});
	afterEach(() => {
		dom.unmount();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("makes the destination explicit and resets on issue navigation and split preview", () => {
		const props = dock();
		expect(find(issueTab)?.textContent).toBe("本单对话");
		click(mainTab);
		expect(textarea().placeholder).toBe("交代新任务，或跨工单提问…");
		expect(find("[data-chat-context]")?.textContent).toContain("发往主对话 · 不写入当前工单");
		type("main draft");
		const next = `${issue.id}0`;
		dom.render(<ChatPane {...props} issueId={next} />);
		expect(find(issueTab)?.getAttribute("aria-selected")).toBe("true");
		expect(textarea().value).toBe("");
		click(mainTab);
		expect(textarea().value).toBe("main draft");
		dom.render(<ChatPane {...props} issueId={next} activeArtifactTarget="report.md" />);
		expect(find(issueTab)?.getAttribute("aria-selected")).toBe("true");
		expect(textarea().placeholder).toContain(next);
	});

	it("keeps the acknowledged issue input above a mid-turn reply through late receipt, replay and reload", async () => {
		const store = makeStore(), live = new LiveLaneStore(), source = new FakeEventSource("/api/sync/stream");
		const now = Date.now(), scope = { issueId: issue.id, threadId: issue.id };
		const bootstrap = makeBootstrap({ openIssues: [issue], actors: [
			{ id: "root", kind: "root", name: "Root", status: "running", updatedAt: now },
			{ id: "worker", kind: "worker", name: "Worker", status: "running", issueId: issue.id, updatedAt: now },
		] });
		const input = { ...question, ...scope, seq: 1_000_000_021, createdAt: now, clientMutationId: "ask",
			receipt: { replyId: question.id, deliveredAt: now } };
		const posted = { ...reply, ...scope, seq: 1_000_000_023, createdAt: now + 150_000, senderId: "root", meta: { turnId: "ongoing" } };
		const drained = { ...input, receipt: { ...input.receipt, readAt: now + 230_000 } };
		const upsert = (seq: number, payload: WireMessage) => ({ seq, entityId: payload.id, entityType: "message", op: "upsert", payload });
		const engine = new SyncEngine({ store, live, createChannel: () => null, createEventSource: () => source,
			fetchJson: async <T,>(path: string) => (path === "/api/bootstrap" ? bootstrap : {
				epoch: bootstrap.epoch, seq: 15, minSeq: 1, hasMore: false, actions: [upsert(14, posted), upsert(15, drained)],
			}) as T });
		const rows = () => Array.from(dom.container.querySelectorAll("[data-message-id]"), el => el.getAttribute("data-message-id"));
		try {
			engine.start();
			await flushMicrotasks();
			source.open();
			dom.render(<ChatPane store={store} liveLane={live} cache={new ColdCache()} issueId={issue.id} dockedTabs />);
			await flushMicrotasks();
			act(() => {
				store.addOptimisticMessage("ask", { ...question, ...scope, id: "opt:ask", createdAt: now + 500_000 });
				store.confirmOptimistic("ask", 11, 21);
				source.emit("sync", JSON.stringify(upsert(11, posted)));
			});
			expect(rows()).toEqual(["opt:ask", posted.id]);
			act(() => source.emit("sync", JSON.stringify(upsert(12, input))));
			expect(rows()).toEqual([input.id, posted.id]);
			act(() => source.emit("sync_batch", JSON.stringify([upsert(13, drained)])));
			expect(rows()).toEqual([input.id, posted.id]);
			act(() => source.emit("sync", JSON.stringify(upsert(15, drained))));
			await flushMicrotasks();
			expect(store.appliedSeq).toBe(15);
			expect(rows()).toEqual([input.id, posted.id]);
			act(() => store.hydrate({ ...bootstrap, seq: 15, recentMessages: [posted, drained] }));
			await flushMicrotasks();
			expect(rows()).toEqual([input.id, posted.id]);
		} finally { act(() => engine.stop()); }
	});

	it("moves an attachment-only draft in either direction without dropping the destination", () => {
		const photo = { id: "photo", kind: "image", name: "pic.png", url: "/api/images/photo" } as const;
		appendDraftAttachments(issueKey, [photo]);
		appendDraftAttachments(mainKey, [attachment]);
		dock();
		click(mainTab);
		expect(find("[data-draft-ferry]")?.textContent).toBe("带去主对话");
		click("[data-draft-ferry]");
		expect(readDraftAttachments(issueKey)).toEqual([]);
		expect(readDraftAttachments(mainKey)).toEqual([attachment, photo]);
		click(issueTab);
		expect(find("[data-draft-ferry]")?.textContent).toBe("带回本单");
		click("[data-draft-ferry]");
		expect(readDraftAttachments(mainKey)).toEqual([]);
		expect(readDraftAttachments(issueKey)).toEqual([attachment, photo]);
		expect(find('[data-composer-attachment="photo"]')).toBeTruthy();
	});

	it("moves text only on request, preserves the destination and follows the selected issue", () => {
		dock();
		type("issue note");
		click(mainTab);
		expect(find("[data-draft-ferry]")?.textContent).toBe("带去主对话");
		type("main note");
		click("[data-draft-ferry]");
		expect(textarea().value).toBe("main note\n\nissue note");
		expect(readDraftState(issueKey).text).toBe("");
		click(issueTab);
		expect(find("[data-draft-ferry]")?.textContent).toBe("带回本单");
		click("[data-draft-ferry]");
		expect(textarea().value).toBe("main note\n\nissue note");
		expect(readDraftState(mainKey).text).toBe("");
	});
	it("only removes intact choices from the active draft and leaves hand-edited text alone", () => {
		dock();
		type("note");
		act(() => { toggleComposerDraftItem(issueKey, "b", "choose B", "report", "plan"); });
		expect(find("[data-draft-choice]")?.textContent).toBe("choose B");
		click("[data-draft-choice]");
		expect(textarea().value).toBe("note");
		act(() => { toggleComposerDraftItem(issueKey, "b", "choose B", "report", "plan"); });
		type("note\n\nchoose B later");
		expect(find("[data-draft-choice]")).toBeNull();
		expect(textarea().value).toContain("later");
	});

	it("moves a quote both ways while keeping each tab's body and the quote source intact", () => {
		dock();
		click(mainTab);
		click(quote);
		click(issueTab);
		expect(readDraftState(mainKey).quote).toBeNull();
		expect(readDraftState(issueKey).quote).toMatchObject({ sourceMessageId: answer.id, sourceScopeKey: mainKey, scopeKey: issueKey });
		expect(find("[data-quote-excerpt]")?.textContent).toBe(answer.text);
		click(quote);
		click(mainTab);
		expect(readDraftState(issueKey).quote).toBeNull();
		expect(readDraftState(mainKey).quote).toMatchObject({ sourceMessageId: reply.id, sourceScopeKey: issueKey, scopeKey: mainKey });
		type("keep");
		click(issueTab);
		expect(find("[data-quote-strip]")).toBeNull();
		click(quote);
		click(mainTab);
		expect(textarea().value).toBe("keep");
		expect(readDraftState(mainKey).quote?.sourceMessageId).toBe(reply.id);
		expect(readDraftState(issueKey).quote?.sourceMessageId).toBe(reply.id);
	});

	it("returns to the quote's original tab without moving the destination draft", () => {
		dock();
		click(quote);
		click(mainTab);
		type("pending");
		click("[data-quote-jump]");
		expect(find(issueTab)?.getAttribute("aria-selected")).toBe("true");
		expect(find("[data-quote-highlighted]")?.dataset.messageId).toBe(reply.id);
		expect(readDraftState(mainKey).text).toBe("pending");
	});

	it("follows a sent quote and restores quote and uploaded files on edit after reload", () => {
		const origin = { scopeKey: mainKey, sourceScopeKey: issueKey, authorLabel: "Agent", sourceMessageId: reply.id, excerpt: "one\n\ntwo" };
		const text = formatQuotedMessage(origin, "new body\n\n![p.png](/api/images/photo)\n[notes.md](/api/files/notes)");
		const props = dock();
		dom.render(<ChatPane {...props} issueId={issue.id} messages={[{ ...question, text }, answer, reply]} />);
		click(mainTab);
		click(edit);
		expect(textarea().value).toBe("new body");
		expect(document.activeElement).toBe(textarea());
		expect(readDraftState(mainKey).quote).toEqual(origin);
		expect(readDraftAttachments(mainKey)).toMatchObject([{ kind: "image", name: "p.png" }, { kind: "file", url: attachment.url }]);
		click("blockquote a");
		expect(find("[data-quote-highlighted]")?.dataset.messageId).toBe(reply.id);
	});

	it("keeps attachment names literal in the bubble and when editing a delivered message", () => {
		const files = [
			"super_input_deep_research_2026 (1).md", "foo_bar_baz (2).md",
			"[v2] _1_ *draft* ~~old~~ `notes` &amp; &#95; <tag> $x$.md",
		].map((name, i) => ({ ...attachment, name, url: attachment.url + i }));
		const photo = { kind: "image", name: "[chart] (2) _x_.png", url: "/api/images/chart" } as const;
		const text = formatAttachmentsMarkdown([...files, photo]);
		dom.render(<ChatPane store={makeStore()} liveLane={new LiveLaneStore()} messages={[{ ...question, text }]} />);
		const pills = dom.container.querySelectorAll("[data-upload-attachment]");
		expect(pills).toHaveLength(files.length);
		files.forEach(({ name, url }, i) => {
			const trigger = pills[i]!.querySelector("button")!;
			expect(trigger.textContent).toBe(name + "预览");
			expect(trigger.title).toBe("预览 " + name);
			expect(trigger.querySelector("em, strong, del, code")).toBeNull();
			const link = pills[i]!.querySelector("a")!;
			expect(link.download).toBe(name);
			expect(link.getAttribute("href")).toBe(url + "?download=1");
		});
		expect(dom.container.querySelector("img")?.alt).toBe(photo.name);
		expect(find(quote)).toBeNull();
		click(edit);
		expect(textarea().value).toBe("");
		const restored = readDraftAttachments(mainKey);
		expect(restored.map(a => a.name)).toEqual([...files, photo].map(a => a.name));
		expect(formatAttachmentsMarkdown(restored)).toBe(text);
	});

	it("walks issue history until it finds the quoted reply and stops there", async () => {
		const store = makeStore({ openIssues: [issue] }), cursors: number[] = [];
		writeDraftQuote(issueKey, { scopeKey: issueKey, sourceMessageId: "inbox:4", authorLabel: "Agent", excerpt: "earlier" });
		const fetchImpl: typeof fetch = async url => {
			if (!String(url).includes("/api/issues/")) return jsonRes({});
			const before = Number(new URL(String(url), location.href).searchParams.get("beforeSeq") ?? 10);
			cursors.push(before);
			const seq = before - 2;
			return jsonRes({ ...issue, hasMoreReplies: seq > 1, replies: [{ id: String(seq), ref: "inbox:" + seq, seq, about: issue.id, at: seq, kind: "report", from: "agent1", to: "user", text: "reply " + seq }] });
		};
		dom.render(<ChatPane store={store} issueId={issue.id} cache={new ColdCache()} fetchImpl={fetchImpl} />);
		await act(async () => { await flushMicrotasks(); });
		click("[data-quote-jump]");
		await vi.waitFor(async () => {
			await act(async () => { await flushMicrotasks(); });
			expect(find("[data-quote-highlighted]")?.dataset.messageId).toBe("inbox:4");
		});
		expect(cursors).toEqual([10, 8, 6]);
	});

	it("protects an existing destination quote even when both drafts have no body", () => {
		dock();
		act(() => { writeDraftQuote(mainKey, { scopeKey: mainKey, sourceMessageId: answer.id, excerpt: "prior", authorLabel: "A" }); });
		click(quote);
		click(mainTab);
		expect(find("[data-quote-excerpt]")?.textContent).toBe("prior");
		expect(readDraftState(issueKey).quote?.sourceMessageId).toBe(reply.id);
	});

	it("edits only user messages after an answer and appends without sending or deleting", () => {
		const store = makeStore({ recentMessages: [question, answer] });
		const onSend = vi.fn();
		dom.render(<ChatPane store={store} liveLane={new LiveLaneStore()} onSendMessage={onSend} />);
		expect(find(recall)).toBeNull();
		expect(dom.container.querySelectorAll(edit)).toHaveLength(1);
		expect(find(edit)?.title).toBe("改写重发");
		type("intro");
		click(edit);
		expect(textarea().value).toBe("intro");
		choose("取消");
		expect(textarea().value).toBe("intro");
		click(edit);
		choose("追加到末尾");
		expect(textarea().value).toBe("intro\n\nquestion");
		expect(document.activeElement).toBe(textarea());
		expect(store.getThreadMessages("main")).toHaveLength(2);
		expect(onSend).not.toHaveBeenCalled();
	});

	it("confirms attachment-only replacement and leaves a clean, focused draft", () => {
		appendDraftAttachments(mainKey, [attachment]);
		dom.render(<ChatPane store={makeStore({ recentMessages: [question, answer] })} liveLane={new LiveLaneStore()} />);
		click(edit);
		expect(textarea().value).toBe("");
		expect(readDraftAttachments(mainKey)).toEqual([attachment]);
		choose("覆盖当前草稿");
		expect(textarea().value).toBe(question.text);
		expect(readDraftAttachments(mainKey)).toEqual([]);
		expect(textarea().selectionStart).toBe(question.text.length);
		expect(document.activeElement).toBe(textarea());
	});

	it("sends immediately and cancels only the newest queued message before aborting the pending POST", async () => {
		const store = makeStore();
		let signal: AbortSignal | null | undefined;
		const posts: string[] = [];
		const fetchImpl: typeof fetch = async (url, init) => {
			if (String(url) === "/api/say") {
				posts.push(String(init?.body));
				signal = init?.signal;
				return new Promise(() => {});
			}
			if (String(url).endsWith("/interrupt")) {
				posts.push(String(init?.body));
				return jsonRes({ ok: true, data: { reason: "cancelled", fenced: 1 } });
			}
			return jsonRes({});
		};
		dom.render(<ChatPane store={store} liveLane={new LiveLaneStore()} fetchImpl={fetchImpl} />);
		send("first");
		expect(posts).toHaveLength(1);
		expect(find(recall)?.title).toBe("撤回重改");
		send("second");
		expect(dom.container.querySelectorAll(recall)).toHaveLength(1);
		click(recall);
		await flushMicrotasks();
		expect(textarea().value).toBe("second");
		expect(signal?.aborted).toBe(false);
		expect(posts).toHaveLength(1);
		expect(store.getPendingMutationCount()).toBe(1);
		type("");
		click(recall);
		await flushMicrotasks();
		expect(signal?.aborted).toBe(true);
		expect(JSON.parse(posts[1]!)).toMatchObject({ onlyInflight: true, clientMutationIds: [JSON.parse(posts[0]!).clientMutationId] });
		expect(textarea().value).toBe("first");
		expect(document.activeElement).toBe(textarea());
		expect(store.getPendingMutationCount()).toBe(0);
		expect(find("[data-user-bubble]")).toBeNull();
	});

	it.each([false, true])("recalls acknowledged messages with quote and attachment (synced=%s)", async synced => {
		const store = makeStore({ dbEpoch: "test", recentMessages: [answer] });
		const confirm = vi.spyOn(window, "confirm");
		const calls: string[] = [];
		const fetchImpl: typeof fetch = async (url, init) => {
			if (init?.method === "DELETE" || String(url).endsWith("/interrupt")) calls.push(String(url));
			if (String(url) === "/api/say") return jsonRes({ inboxSeq: 24 });
			return jsonRes({ ok: true, interrupted: true });
		};
		appendDraftAttachments(mainKey, [attachment]);
		dom.render(<><ChatPane store={store} liveLane={new LiveLaneStore()} fetchImpl={fetchImpl} /><ToastHost /></>);
		click(quote);
		send("body");
		await flushMicrotasks();
		const optimistic = store.getThreadMessages("main").at(-1)!;
		expect(optimistic.pending).toBe(false);
		if (synced) act(() => {
			store.applyBatch([{ seq: 11, op: "upsert", entityType: "message", entityId: "inbox:24",
				payload: { ...optimistic, id: "inbox:24" } }]);
		});
		click(recall);
		await flushMicrotasks();
		expect(confirm).not.toHaveBeenCalled();
		expect(calls).toEqual(["/api/agents/root/interrupt", "/api/inbox/24?confirm=true&dbEpoch=test"]);
		expect(store.getThreadMessages("main").map(m => m.id)).toEqual([answer.id]);
		expect(readDraftAttachments(mainKey)).toEqual([attachment]);
		expect(find("[data-quote-excerpt]")?.textContent).toBe(answer.text);
		expect(textarea().value).toBe("body");
		expect(document.activeElement).toBe(textarea());
		expect(find("[data-toast-host]")?.textContent).toContain("已撤回至输入框，修改后可重新发送");
	});

	it("leaves the active tab alone when an issue recall finishes after switching to main chat", async () => {
		const store = makeStore({ openIssues: [issue] });
		let finish!: (response: Response) => void;
		const deletion = new Promise<Response>(resolve => { finish = resolve; });
		const interrupts: unknown[] = [];
		const fetchImpl: typeof fetch = async (url, init) => {
			if (String(url) === `/api/issues/${issue.id}/say`) return jsonRes({ input: { seq: 27, targetActorId: "root" } });
			if (String(url).endsWith("/interrupt")) {
				interrupts.push(JSON.parse(String(init?.body)));
				return jsonRes({ ok: true, interrupted: true });
			}
			if (init?.method === "DELETE") return deletion;
			return jsonRes({ issue, replies: [] });
		};
		dom.render(<ChatPane dockedTabs issueId={issue.id} store={store} liveLane={new LiveLaneStore()}
			cache={new ColdCache()} fetchImpl={fetchImpl} />);
		send("issue body");
		await flushMicrotasks();
		click(recall);
		await flushMicrotasks();
		expect(interrupts).toEqual([expect.objectContaining({ issueId: issue.id, throughInboxSeq: 27 })]);
		click(mainTab);
		type("main draft");
		finish(jsonRes({ ok: true }));
		await flushMicrotasks();
		expect(textarea().value).toBe("main draft");
		expect(find(mainTab)?.getAttribute("aria-selected")).toBe("true");
		click(issueTab);
		expect(textarea().value).toBe("issue body");
		expect(find("[data-user-bubble]")).toBeNull();
	});

	it("allows only the last unanswered user message to be recalled while the actor runs", () => {
		const store = makeStore({ actors: [{ id: "root", kind: "root", name: "assistant", status: "running", updatedAt: 300 }] });
		const props = { store, liveLane: new LiveLaneStore() };
		const followup = { ...question, id: "inbox:26", createdAt: 150 };
		dom.render(<ChatPane {...props} messages={[question, followup]} />);
		expect(find(recall)?.closest("article")?.dataset.messageId).toBe(followup.id);
		expect(find(edit)?.closest("article")?.dataset.messageId).toBe(question.id);
		dom.render(<ChatPane {...props} messages={[question, followup, answer]} />);
		expect(find(recall)).toBeNull();
		expect(dom.container.querySelectorAll(edit)).toHaveLength(2);
	});

	it("keeps the message and newer draft intact on delete failure", async () => {
		const store = makeStore();
		const fetchImpl: typeof fetch = async (url, init) => {
			if (init?.method === "DELETE") return jsonRes({}, 500);
			return jsonRes({ ok: true, interrupted: true, inboxSeq: 25 });
		};
		dom.render(<><ChatPane store={store} liveLane={new LiveLaneStore()} fetchImpl={fetchImpl} /><ToastHost /></>);
		send("original");
		await flushMicrotasks();
		type("newer");
		click(recall);
		await flushMicrotasks();
		expect(find("[data-toast-host]")?.textContent).toContain("撤回失败，请重试");
		expect(store.getThreadMessages("main")[0]?.text).toBe("original");
		expect(textarea().value).toBe("newer");
	});

	it("renders live issue replies with deliverables and needs-decision signal across sync_batch, gap_seq recovery, reset resync, and visibility wake without duplicate bubbles", async () => {
		const store = makeStore(), live = new LiveLaneStore(), cache = new ColdCache();
		const sources: FakeEventSource[] = [];
		const now = Date.now();
		const baseIssue = { ...issue, updatedAt: now };
		const userComment: WireMessage = {
			id: "inbox:21", seq: 1_000_000_021, threadId: `issue:${issue.id}`, issueId: issue.id,
			senderId: "user", senderName: "Owner", role: "user", text: "请给出结论", createdAt: now,
			receipt: { replyId: "inbox:21", deliveredAt: now, readAt: now + 500 },
		};
		const batchReply: WireMessage = {
			id: "inbox:22", seq: 1_000_000_022, threadId: `issue:${issue.id.toLowerCase()}`, issueId: issue.id.toLowerCase(),
			senderId: "agent1", senderName: "Assistant", role: "assistant", signal: "needs_decision",
			text: "主控已整理方案，请拍板：\n\n![[deliverables/I1/decision-report.html]]", createdAt: now + 1_000,
		};
		const gapReply: WireMessage = {
			id: "inbox:23", seq: 1_000_000_023, threadId: `issue:${issue.id}`, issueId: issue.id,
			senderId: "agent1", senderName: "Assistant", role: "assistant",
			text: "gap_seq 补拉到的跟进回复", createdAt: now + 2_000,
		};
		const resetReply: WireMessage = {
			id: "inbox:24", seq: 1_000_000_024, threadId: `issue:${issue.id}`, issueId: issue.id,
			senderId: "agent1", senderName: "Assistant", role: "assistant", signal: "needs_decision",
			text: "reset 重建后拉回的最新回复", createdAt: now + 3_000,
		};
		const wakeReply: WireMessage = {
			id: "inbox:25", seq: 1_000_000_025, threadId: `issue:${issue.id}`, issueId: issue.id,
			senderId: "agent1", senderName: "Assistant", role: "assistant", signal: "needs_decision",
			text: "切回标签页唤醒补拉的新回复", createdAt: now + 4_000,
		};
		const upsertMsg = (seq: number, payload: WireMessage) => ({ seq, entityId: payload.id, entityType: "message" as const, op: "upsert" as const, payload });
		const upsertIssue = (seq: number, patch: Partial<typeof baseIssue>) => ({ seq, entityId: issue.id, entityType: "issue" as const, op: "upsert" as const, payload: { ...baseIssue, ...patch } });

		let bootGen = 0;
		let releaseStaleSync!: () => void;
		const staleSyncGate = new Promise<void>(resolve => { releaseStaleSync = resolve; });
		let syncCalls = 0;
		let wakeReady = false;
		let detailPhase: "initial" | "reset_inflight" | "after_reset" = "initial";
		let detailCalls = 0;
		const engine = new SyncEngine({
			store, live, cache, createChannel: () => null,
			createEventSource: (url) => { const es = new FakeEventSource(url); sources.push(es); return es; },
			fetchJson: async <T,>(path: string) => {
				if (path === "/api/bootstrap") {
					bootGen += 1;
					const latestUpdated = bootGen === 1 ? now : now + 3_000;
					const latestUnread = bootGen === 1 ? 0 : 24;
					return makeBootstrap({
						epoch: `ep-issue-sync-${bootGen}`, seq: bootGen === 1 ? 10 : 20,
						openIssues: [{ ...baseIssue, updatedAt: latestUpdated, latestUnreadSeq: latestUnread }],
						actors: [
							{ id: "agent1", kind: "root", name: "Assistant", status: "idle", updatedAt: now },
							{ id: "worker-1", kind: "worker", name: "Worker", status: "running", issueId: issue.id, updatedAt: now },
						],
						recentMessages: [],
					}) as T;
				}
				if (path.startsWith("/api/sync?")) {
					syncCalls += 1;
					if (syncCalls === 1) {
						await staleSyncGate;
						return { epoch: "ep-issue-sync-1", seq: 12, minSeq: 1, hasMore: false, actions: [] } as T;
					}
					if (!wakeReady) {
						return {
							epoch: "ep-issue-sync-1", seq: 14, minSeq: 1, hasMore: false,
							actions: [upsertMsg(13, gapReply), upsertIssue(14, { updatedAt: now + 2_000, latestUnreadSeq: 23 })],
						} as T;
					}
					return {
						epoch: `ep-issue-sync-${bootGen}`, seq: 22, minSeq: 1, hasMore: false,
						actions: [upsertMsg(21, wakeReply), upsertIssue(22, { updatedAt: now + 4_000, latestUnreadSeq: 25 })],
					} as T;
				}
				return {} as T;
			},
		});

		let abortableDetail!: (signal?: AbortSignal | null) => Promise<Response>;
		abortableDetail = (signal) => new Promise<Response>((_resolve, reject) => {
			signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
		});
		const detailFetch: typeof fetch = async (url, init) => {
			if (!String(url).includes(`/api/issues/${issue.id}`)) return jsonRes({});
			detailCalls += 1;
			if (detailPhase === "initial") {
				return jsonRes({
					...baseIssue,
					replies: [{ id: "21", ref: "inbox:21", seq: 21, about: issue.id, at: now, kind: "issue_say", from: "user", to: "agent1", text: userComment.text, receipt: userComment.receipt }],
				});
			}
			if (detailPhase === "reset_inflight") {
				detailPhase = "after_reset";
				return abortableDetail(init?.signal);
			}
			return jsonRes({
				...baseIssue, updatedAt: now + 3_000, latestUnreadSeq: 24,
				replies: [
					{ id: "21", ref: "inbox:21", seq: 21, about: issue.id, at: now, kind: "issue_say", from: "user", to: "agent1", text: userComment.text },
					{ id: "22", ref: "inbox:22", seq: 22, about: issue.id, at: now + 1_000, kind: "issue_say", from: "agent1", to: "user", signal: "needs_decision", text: batchReply.text },
					{ id: "23", ref: "inbox:23", seq: 23, about: issue.id, at: now + 2_000, kind: "issue_say", from: "agent1", to: "user", text: gapReply.text },
					{ id: "24", ref: "inbox:24", seq: 24, about: issue.id, at: now + 3_000, kind: "issue_say", from: "agent1", to: "user", signal: "needs_decision", text: resetReply.text },
				],
			});
		};

		const messageIds = () => Array.from(dom.container.querySelectorAll("[data-message-id]"), el => el.getAttribute("data-message-id"));
		const origVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
		try {
			engine.start();
			await flushMicrotasks();
			sources[0]!.open();
			dom.render(<ChatPane store={store} liveLane={live} cache={cache} fetchImpl={detailFetch} issueId={issue.id} dockedTabs />);
			await vi.waitFor(() => expect(messageIds()).toEqual(["inbox:21"]));
			expect(find(issueTab)?.getAttribute("aria-selected")).toBe("true");

			// 1. Live SSE sync_batch delivers issue_say (with lowercase issueId + deliverable card + needs_decision)
			act(() => {
				sources[0]!.emit("sync_batch", JSON.stringify([
					upsertMsg(11, batchReply),
					upsertIssue(12, { updatedAt: now + 1_000, latestUnreadSeq: 22, ownerSignal: "needs_decision" }),
				]));
			});
			await vi.waitFor(() => expect(messageIds()).toEqual(["inbox:21", "inbox:22"]));
			expect(dom.container.textContent).toContain("主控已整理方案，请拍板");
			expect(dom.container.textContent).toContain("decision-report.html");

			// 2. gap_seq arrives while an older stale catchUpDelta() is already in flight
			act(() => {
				sources[0]!.emit("live", JSON.stringify({ actorId: "agent1", kind: "status", text: "running", ts: now + 1_500 }));
				sources[0]!.emit("sync", JSON.stringify(upsertIssue(14, { updatedAt: now + 2_000, latestUnreadSeq: 23 })));
			});
			releaseStaleSync();
			await vi.waitFor(() => expect(messageIds()).toEqual(["inbox:21", "inbox:22", "inbox:23"]));
			expect(sources).toHaveLength(1);
			expect(sources[0]!.closed).toBe(false);
			expect(dom.container.textContent).toContain("gap_seq 补拉到的跟进回复");

			// 3. event: reset clears ColdCache mid-flight while useIssueReplies is refreshing -> must recover without wedging
			detailPhase = "reset_inflight";
			act(() => {
				store.upsertIssue({ ...baseIssue, updatedAt: now + 2_500, latestUnreadSeq: 23 });
			});
			await flushMicrotasks();
			act(() => {
				sources[0]!.emit("reset", JSON.stringify({ epoch: "ep-issue-sync-2", minSeq: 20 }));
			});
			await vi.waitFor(() => expect(sources).toHaveLength(2));
			sources[1]!.open();
			await vi.waitFor(() => expect(messageIds()).toEqual(["inbox:21", "inbox:22", "inbox:23", "inbox:24"]));
			expect(dom.container.textContent).toContain("reset 重建后拉回的最新回复");
			expect(detailCalls).toBeGreaterThanOrEqual(3);

			// 4. Tab visibility wake triggers delta catch-up and renders new issue_say with zero duplicates
			wakeReady = true;
			Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
			act(() => {
				document.dispatchEvent(new Event("visibilitychange"));
			});
			await vi.waitFor(() => expect(messageIds()).toEqual(["inbox:21", "inbox:22", "inbox:23", "inbox:24", "inbox:25"]));
			expect(dom.container.textContent).toContain("切回标签页唤醒补拉的新回复");
			expect(new Set(messageIds()).size).toBe(5);
		} finally {
			if (origVisibility) Object.defineProperty(document, "visibilityState", origVisibility);
			else delete (document as unknown as Record<string, unknown>).visibilityState;
			act(() => engine.stop());
		}
	});
});
