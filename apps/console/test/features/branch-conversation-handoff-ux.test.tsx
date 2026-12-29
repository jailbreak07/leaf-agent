// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WireActor } from "@/core/protocol/types.ts";
import { appendDraftAttachments, readDraftAttachments } from "@/core/state/draft-attachments.ts";
import { draftKeyForThread, readDraftState } from "@/core/state/drafts.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { flushUntil, setTextareaValue } from "../helpers/dom.ts";
import { jsonRes } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 22, 7, 30, 0);

function makeStore(actors: WireActor[], openIssues: Parameters<SyncStore["hydrate"]>[0]["openIssues"] = []) {
	const store = new SyncStore();
	store.hydrate({
		epoch: "E", minSeq: 1, seq: 10, serverTime: NOW, build: "test", openIssues, issueDeps: [],
		recentMessages: [], unreadRepliesCount: 0, actors,
	});
	return store;
}

describe("BranchConversation 5 UX parity & read-only handoff fixes", () => {
	afterEach(() => {
		coldCache.clear();
		localStorage.clear();
		vi.restoreAllMocks();
	});

	it("1) renders WorkerInstruction as Markdown and avoids fake '展开全文' in 121-500 char range", async () => {
		const actor: WireActor = { id: "w-inst", name: "成员1", kind: "worker", status: "idle", updatedAt: NOW };
		const parent: WireActor = { id: "p-1", name: "主控", kind: "root", status: "idle", updatedAt: NOW };
		const store = makeStore([parent, actor]);
		const shortRichText =
			"请处理 [[I3501]] 并核对 ![[deliverables/I3501/report.md]] 中的 **核心结论**，确保所有字段与主对话完全一致，" +
				"不要遗漏任何边界条件与错误恢复路径。这段指令总共约一百六十字且只有两行。\n" +
				"第二行补充说明细节。";
		const longTwoLineText = `这是超过三百二十字但只有两行的长指令开头，${"包含详细背景信息与验收要求，".repeat(25)}请务必核对收尾标记。`;
		expect(shortRichText.length).toBeGreaterThan(120);
		expect(shortRichText.length).toBeLessThan(300);
		expect(longTwoLineText.length).toBeGreaterThan(320);
		expect(longTwoLineText.length).toBeLessThan(500);

		vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonRes({
			agent: actor.id,
			workerMessages: [
				{ ref: "inbox:1", from: parent.id, inboxKind: "delegate", at: NOW, text: shortRichText },
				{ ref: "inbox:2", from: parent.id, inboxKind: "message", at: NOW + 1, text: longTwoLineText },
			],
			rounds: [],
		}));

		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		try {
			act(() => root.render(<BranchConversation actor={actor} store={store} liveLane={new LiveLaneStore()} />));
			await flushUntil(() => !!host.querySelector('[data-branch-message="inbox:1"]'));

			const first = host.querySelector('[data-branch-message="inbox:1"]')!;
			expect(first.querySelector('[data-ref="I3501"]')).not.toBeNull();
			expect(first.querySelector('[data-ref="deliverables/I3501/report.md"]')).not.toBeNull();
			expect(first.querySelector("strong")?.textContent).toBe("核心结论");
			expect([...first.querySelectorAll("button")].find((b) => b.textContent === "展开全文")).toBeUndefined();

			const second = host.querySelector('[data-branch-message="inbox:2"]')!;
			const expandBtn = [...second.querySelectorAll("button")].find((b) => b.textContent === "展开全文")!;
			expect(expandBtn).toBeTruthy();
			expect(second.textContent).not.toContain("收尾标记");
			act(() => expandBtn.click());
			expect(second.textContent).toContain("收尾标记");
			const collapseBtn = [...second.querySelectorAll("button")].find((b) => b.textContent === "收起")!;
			expect(collapseBtn).toBeTruthy();
			act(() => collapseBtn.click());
			expect(second.textContent).not.toContain("收尾标记");
		} finally {
			act(() => root.unmount());
			host.remove();
		}
	});

	it("2) renders ![[I42]] issue cards, artifact meta titles, and supports text-selection quote in branch replies",
		async () => {
		const actor: WireActor = { id: "w-body", name: "成员2", kind: "worker", status: "idle", updatedAt: NOW };
		const store = makeStore([actor], [{
			id: "I3501", title: "分支对齐主聊体验", status: "doing", state: "doing", priority: 2, updatedAt: NOW, bodyPreview: "摘要内容",
			hasArtifacts: true, artifactCount: 1, sources: [],
			artifactTabs: [{ id: "tab-html", kind: "html", path: "deliverables/I3501/demo.html",
				label: "demo.html", title: "交互演示报告", updatedAt: NOW }],
		}]);

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			if (String(input).includes("/rounds")) {
				return jsonRes({
					agent: actor.id,
					rounds: [{
						id: 1, at: NOW,
						reply: {
							ref: "msg:1", from: actor.id, at: NOW,
							text: "请核对这段关键结论。\n\n![[I3501]]\n\n![[deliverables/I3501/demo.html]]",
						},
					}],
				});
			}
			return jsonRes({});
		});

		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		try {
			act(() => root.render(<BranchConversation actor={actor} store={store} liveLane={new LiveLaneStore()} />));
			await flushUntil(() => !!host.querySelector('[data-branch-message="msg:1"]'));

			const card = host.querySelector<HTMLButtonElement>('[data-issue-card="I3501"]');
			expect(card).not.toBeNull();
			expect(card?.textContent).toContain("分支对齐主聊体验");
			expect(host.textContent).toContain("交互演示报告");

			const msgBody = host.querySelector<HTMLElement>('[data-branch-message="msg:1"] p')!;
			const textNode = msgBody.firstChild!;
			const range = document.createRange();
			range.setStart(textNode, 3);
			range.setEnd(textNode, 9);
			const sel = window.getSelection()!;
			sel.removeAllRanges();
			sel.addRange(range);
			act(() => {
				msgBody.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
				document.dispatchEvent(new Event("selectionchange"));
			});

			const quoteSelBtn = host.querySelector<HTMLButtonElement>('[data-branch-message="msg:1"] [data-quote-selection]');
			expect(quoteSelBtn).not.toBeNull();
			act(() => quoteSelBtn!.click());
			expect(host.querySelector("[data-quote-strip] [data-quote-excerpt]")?.textContent).toContain("这段关键结论");
		} finally {
			window.getSelection()?.removeAllRanges();
			act(() => root.unmount());
			host.remove();
		}
	});

	it(
		"3) keeps narrow-screen view on chat when clicking a non-artifact ref, and switches to " +
			"artifact only for artifact refs",
		async () => {
		const actor: WireActor = { id: "w-narrow", name: "成员3", kind: "worker", status: "idle", updatedAt: NOW };
		const store = makeStore([actor]);
		const onRefClick = vi.fn();

		vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonRes({
			agent: actor.id,
			rounds: [{
				id: 1, at: NOW,
				reply: {
					ref: "msg:narrow", from: actor.id, at: NOW,
					text: "先看 [[I3501]]，再看 ![[deliverables/I3501/old.md]]。",
				},
			}],
		}));

		const shell = document.body.appendChild(document.createElement("div"));
		shell.setAttribute("data-chat-page-shell", "");
		const mount = shell.appendChild(document.createElement("div"));
		const root = createRoot(mount);
		try {
			act(() => root.render(
				<BranchConversation
					actor={actor} store={store} liveLane={new LiveLaneStore()}
					onRefClick={onRefClick} activeArtifactTarget="deliverables/I3501/old.md"
				/>,
			));
			await flushUntil(() => !!shell.querySelector('[data-branch-message="msg:narrow"]') &&
				!!shell.querySelector("[data-branch-view]"));

			const nav = shell.querySelector<HTMLElement>("[data-branch-view]")!;
			const chatTab = [...nav.querySelectorAll("button")].find((b) => b.textContent === "对话")!;
			act(() => chatTab.click());
			expect(nav.dataset.branchView).toBe("chat");

			// Clicking issue ref (non-artifact) must NOT kick user back to old artifact pane
			act(() => shell.querySelector<HTMLElement>('[data-ref="I3501"]')!.click());
			expect(onRefClick).toHaveBeenCalledWith("I3501");
			expect(nav.dataset.branchView).toBe("chat");

			// Clicking artifact ref switches back to artifact view even if same target is already active
			act(() => shell.querySelector<HTMLElement>('[data-ref="deliverables/I3501/old.md"]')!.click());
			expect(onRefClick).toHaveBeenCalledWith("deliverables/I3501/old.md");
			expect(nav.dataset.branchView).toBe("artifact");
		} finally {
			act(() => root.unmount());
			shell.remove();
		}
	});

	it("4) shows retry button and blocks blind sending when /rounds fails, then recovers on retry", async () => {
		const actor: WireActor = { id: "w-err", name: "成员4", kind: "worker", status: "idle", updatedAt: NOW };
		const store = makeStore([actor]);
		let roundsCalls = 0;
		const sayPosts: unknown[] = [];

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			if (String(input).includes("/rounds")) {
				roundsCalls += 1;
				if (roundsCalls === 1) return new Response(JSON.stringify({ error: "boom" }), { status: 500,
					headers: { "content-type": "application/json" } });
				return jsonRes({ agent: actor.id, rounds: [{ id: 1, at: NOW, reply: { ref: "msg:ok",
					from: actor.id, at: NOW, text: "已恢复历史记录" } }] });
			}
			if (String(input) === "/api/say" && init?.method === "POST") {
				sayPosts.push(JSON.parse(String(init.body)));
				return jsonRes({ ok: true });
			}
			return jsonRes({});
		});

		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		try {
			act(() => root.render(<BranchConversation actor={actor} store={store} liveLane={new LiveLaneStore()} />));
			await flushUntil(() => host.textContent?.includes("对话记录暂时无法加载") ?? false);

			const retryBtn = host.querySelector<HTMLButtonElement>("[data-branch-retry]");
			expect(retryBtn).not.toBeNull();

			const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;
			act(() => setTextareaValue(textarea, "不要盲发"));
			const sendBtn = host.querySelector<HTMLButtonElement>("[data-chat-send]")!;
			expect(sendBtn.disabled).toBe(true);
			act(() => textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
			expect(sayPosts).toHaveLength(0);

			act(() => retryBtn!.click());
			await flushUntil(() => host.textContent?.includes("已恢复历史记录") ?? false);
			expect(roundsCalls).toBe(2);
			expect(host.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);
		} finally {
			act(() => root.unmount());
			host.remove();
		}

		// Also verify running actor (live tail present, virtualItems.length > 0) still shows banner retry & blocks
		// send on /rounds error
		const runningActor: WireActor = { id: "w-err-run", name: "运行中成员", kind: "worker", status: "running", updatedAt: NOW };
		const runStore = makeStore([runningActor]);
		let runCalls = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			if (String(input).includes("/rounds")) {
				runCalls += 1;
				if (runCalls === 1) return new Response(JSON.stringify({ error: "fail" }), { status: 503,
					headers: { "content-type": "application/json" } });
				return jsonRes({ agent: runningActor.id, rounds: [{ id: 1, at: NOW, reply: { ref: "msg:run-ok",
					from: runningActor.id, at: NOW, text: "恢复成功" } }] });
			}
			return jsonRes({});
		});
		const runHost = document.body.appendChild(document.createElement("div"));
		const runRoot = createRoot(runHost);
		try {
			act(() => runRoot.render(<BranchConversation actor={runningActor} store={runStore}
				liveLane={new LiveLaneStore()} />));
			await flushUntil(() => !!runHost.querySelector("[data-branch-stream-error]"));
			act(() => setTextareaValue(runHost.querySelector("textarea")!, "运行中草稿"));
			expect(runHost.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(true);
			act(() => runHost.querySelector<HTMLButtonElement>("[data-branch-stream-error] [data-branch-retry]")!.click());
			await flushUntil(() => runHost.textContent?.includes("恢复成功") ?? false);
			expect(runHost.querySelector("[data-branch-stream-error]")).toBeNull();
			expect(runHost.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);
		} finally {
			act(() => runRoot.unmount());
			runHost.remove();
		}
	});

	it("5) preserves attachments & quote in ended read-only footer, separates issue link, and supports copy & clear",
		async () => {
		const actor: WireActor = { id: "w-end", issueId: "I3501", name: "成员5", kind: "worker",
			status: "idle", updatedAt: NOW };
		const store = makeStore([actor]);
		const draftKey = draftKeyForThread(`actor:${actor.id}`);
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

		vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonRes({
			agent: actor.id,
			rounds: [{ id: 1, at: NOW, reply: { ref: "msg:q1", from: actor.id, at: NOW, text: "可供引用的回复正文" } }],
		}));

		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		try {
			act(() => root.render(<BranchConversation actor={actor} store={store} liveLane={new LiveLaneStore()}
				onOpenIssue={vi.fn()} />));
			await flushUntil(() => !!host.querySelector('[data-branch-message="msg:q1"]'));

			act(() => host.querySelector<HTMLButtonElement>('[data-branch-message="msg:q1"] [data-message-quote]')!.click());
			act(() => appendDraftAttachments(draftKey, [{ id: "att-1", kind: "file", name: "patch.diff",
				url: "/api/files/f1", size: 2048 }]));
			act(() => setTextareaValue(host.querySelector("textarea")!, "半截未发草稿"));

			// Transition to exited: quote, attachment, and draft must all stay visible
			act(() => root.render(<BranchConversation actor={{ ...actor, status: "exited" }} store={store}
				liveLane={new LiveLaneStore()} onOpenIssue={vi.fn()} />));
			const footer = host.querySelector("footer")!;
			expect(footer.textContent).toContain("此对话已结束，当前为只读模式。");
			expect(footer.textContent).toContain("前往关联工单继续追问 · I3501");
			// Period span and issue link button must be distinct elements in a spaced row, not glued raw text
			const statusRow = footer.querySelector("button")?.parentElement;
			expect(statusRow?.className).toContain("gap-");
			expect(footer.querySelector("[data-quote-strip]")?.textContent).toContain("可供引用的回复正文");
			expect(footer.textContent).toContain("patch.diff");
			expect(footer.textContent).toContain("半截未发草稿");
			act(() => footer.querySelector<HTMLButtonElement>('[data-quote-jump="msg:q1"]')!.click());
			expect(host.querySelector('[data-branch-message="msg:q1"]')?.getAttribute("data-quote-highlighted")).toBe("true");

			const copyBtn = footer.querySelector<HTMLButtonElement>("[data-ended-draft-copy]")!;
			expect(copyBtn).not.toBeNull();
			await act(async () => { copyBtn.click(); await Promise.resolve(); });
			expect(writeText).toHaveBeenCalledWith("半截未发草稿");
			expect(copyBtn.textContent).toBe("已复制");

			const clearBtn = footer.querySelector<HTMLButtonElement>("[data-ended-draft-clear]")!;
			expect(clearBtn).not.toBeNull();
			act(() => clearBtn.click());
			expect(footer.textContent).not.toContain("半截未发草稿");
			expect(footer.textContent).not.toContain("patch.diff");
			expect(footer.querySelector("[data-quote-strip]")).toBeNull();
			expect(readDraftState(draftKey).text).toBe("");
			expect(readDraftState(draftKey).quote).toBeNull();
			expect(readDraftAttachments(draftKey)).toHaveLength(0);

			// Attachment-only (empty draft) must also remain visible in killed read-only state
			act(() => appendDraftAttachments(draftKey, [{ id: "att-2", kind: "file", name: "only-file.diff",
				url: "/api/files/f2", size: 512 }]));
			act(() => root.render(<BranchConversation actor={{ ...actor, status: "killed" }} store={store}
				liveLane={new LiveLaneStore()} onOpenIssue={vi.fn()} />));
			expect(host.querySelector("footer")?.textContent).toContain("only-file.diff");
			expect(host.querySelector("footer [data-ended-draft-clear]")).not.toBeNull();
		} finally {
			act(() => root.unmount());
			host.remove();
		}
	});
});
