// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { makeBootstrap, makeBootstrap as makeBootstrapBase, makeIssue as makeIssueBase } from "../helpers/fixtures.ts";
import type { BootstrapResponse, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { readDraftAttachments } from "@/core/state/draft-attachments.ts";
import { cancelAllUploads } from "@/core/state/draft-uploads.ts";
import { draftKeyForIssue, draftKeyForThread } from "@/core/state/drafts.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane, type ChatSendPayload } from "@/features/chat/ChatPane.tsx";
import { MarkdownView } from "@/ui/index.ts";
import { flushMicrotasks, flushUntil } from "../helpers/dom.ts";

describe("Single-choice draft undo and failed send preservation", () => {
	afterEach(() => localStorage.clear());

	async function mount(send: (body: string) => Promise<void>, issueId: string | null = null) {
		const { SyncStore } = await import("@/data/sync-store.ts");
		const { ChatPane } = await import("@/features/chat/ChatPane.tsx");
		const { injectArtifactDraft } = await import("@/app/artifact-draft.ts");
		const { draftKeyForThread, draftKeyForIssue } = await import("@/core/state/drafts.ts");
		const key = issueId ? draftKeyForIssue(issueId) : draftKeyForThread();
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const node = document.createElement("div");
		document.body.append(node);
		const root = createRoot(node);
		act(() => root.render(<ChatPane store={store} issueId={issueId} messages={[]} dockedTabs={!issueId}
			undoWindowMs={issueId ? 3000 : 0}
			onSendMessage={async ({ body }) => { await send(body); }} />));
		return {
			pick(itemId: string, frameId: string) {
				let status;
				act(() => {
					status = injectArtifactDraft({
						sourceId: "deliverables/I1/plan.html", frameId, draftId: itemId, createdAt: Date.now(),
						mode: "toggle", group: "release", itemId, text: itemId === "yes" ? "同意今天上线" : "暂缓上线",
					}, key).status;
				});
				return status;
			},
			edit(text: string) {
				const textarea = node.querySelector("textarea")!;
				act(() => {
					Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text);
					textarea.dispatchEvent(new Event("input", { bubbles: true }));
				});
			},
			undo() { act(() => node.querySelector<HTMLButtonElement>("[data-undo-action]")!.click()); },
			text: () => node.querySelector("textarea")!.value,
			async send() { await act(async () => { node.querySelector<HTMLButtonElement>("[data-chat-send]")!.click(); }); },
			close() { act(() => root.unmount()); node.remove(); },
		};
	}

	it.each(["reload", "failure", "remount", "edit"])("single choice after %s", async (mode) => {
		const send = vi.fn(async (_body: string) => {});
		let pane = await mount(send);
		try {
			pane.pick("yes", "first");
			if (mode === "failure") {
				send.mockRejectedValueOnce(new Error("offline"));
				await pane.send();
				expect(send).toHaveBeenCalledWith("同意今天上线");
			}
			if (mode === "edit") pane.edit("同意今天上线（待确认）");
			if (mode === "reload" || mode === "edit") {
				pane.close();
				vi.resetModules();
				pane = await mount(send);
			}
			const edited = mode === "edit";
			expect(pane.text()).toBe(edited ? "同意今天上线（待确认）" : "同意今天上线");
			expect(pane.pick("no", mode === "failure" ? "first" : "second")).toBe(edited ? "appended" : "replaced");
			await pane.send();
			expect(send).toHaveBeenLastCalledWith(edited ? "同意今天上线（待确认）\n\n暂缓上线" : "暂缓上线");
			expect(pane.text()).toBe("");
			pane.edit("暂缓上线");
			expect(pane.pick("yes", "second")).toBe("appended");
		} finally { pane.close(); }
	});

	it("restores single choices when an issue send is undone", async () => {
		const send = vi.fn(async () => {});
		const pane = await mount(send, "I3501");
		try {
			pane.pick("yes", "first");
			await pane.send();
			pane.undo();
			expect(pane.pick("no", "first")).toBe("replaced");
			expect(pane.text()).toBe("暂缓上线");
			expect(send).not.toHaveBeenCalled();
		} finally { pane.close(); }
	});

	it("keeps a newer choice and notes typed during a failed request", async () => {
		let fail!: (error: Error) => void;
		const pending = new Promise<void>((_, reject) => { fail = reject; });
		const pane = await mount(() => pending);
		try {
			pane.pick("yes", "first");
			await pane.send();
			pane.edit("备注");
			pane.pick("no", "first");
			await act(async () => { fail(new Error("offline")); });
			expect(pane.text()).toBe("备注\n\n暂缓上线");
			expect(pane.pick("yes", "first")).toBe("replaced");
			expect(pane.text()).toBe("备注\n\n同意今天上线");
		} finally { pane.close(); }
	});

	it("reselects after reload even when the iframe reuses its ID, then deselects", async () => {
		const send = vi.fn(async () => {});
		let pane = await mount(send);
		pane.pick("yes", "frame");
		pane.close();
		vi.resetModules();
		pane = await mount(send);
		try {
			expect(pane.pick("yes", "frame")).toBe("replaced");
			expect(pane.text()).toBe("同意今天上线");
			expect(pane.pick("yes", "frame")).toBe("removed");
			expect(pane.text()).toBe("");
			pane.edit("同意今天上线");
			expect(pane.pick("no", "frame")).toBe("appended");
		} finally { pane.close(); }
	});

	it.each(["", "等验收", "同意今天上线"])("keeps the handwritten decision when the second project line becomes '%s'",
		async (line) => {
		const send = vi.fn(async (_body: string) => {});
		const pane = await mount(send);
		try {
			const notes = "甲项目\n同意今天上线\n\n乙项目";
			pane.edit(notes);
			pane.pick("yes", "first");
			expect(pane.text()).toBe(notes + "\n\n同意今天上线");
			pane.edit(notes + "\n\n" + line);
			expect(pane.pick("no", "first")).toBe(line === "同意今天上线" ? "replaced" : line ? "appended_after_user_edit"
				: "appended");
			const expected = notes + (line === "等验收" ? "\n\n等验收" : "") + "\n\n暂缓上线";
			expect(pane.text()).toBe(expected);
			await pane.send();
			expect(send).toHaveBeenCalledWith(expected);
		} finally { pane.close(); }
	});

	it("tracks later choices through block replacement, removal and failed-send merging", async () => {
		const { injectComposerDraft, toggleComposerDraftItem } = await import("@/core/state/draft-injection.ts");
		const { readDraftState, clearDraft } = await import("@/core/state/drafts.ts");
		const { restoreDraft } = await import("@/features/chat/chat-helpers.ts");
		const key = "leaf:draft:test:I4548";
		const pick = (group: string, text: string) => toggleComposerDraftItem(key, text, text, "frame", group);
		injectComposerDraft(key, "标题");
		pick("甲", "同意");
		toggleComposerDraftItem(key, "note", "备注");
		pick("乙", "同意");
		injectComposerDraft(key, "上线决定");
		toggleComposerDraftItem(key, "note", "备注");
		const saved = readDraftState(key);
		expect(saved.choices).toHaveLength(2);
		clearDraft(key);
		pick("甲", "推迟");
		restoreDraft(key, saved.text, [], null, saved.choices);
		expect(pick("乙", "待确认").draft).toBe("上线决定\n\n待确认\n推迟");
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

describe("Multi-file upload queue across issue switches", () => {
	const NOW = Date.UTC(2026, 11, 19, 12, 30, 0);

	function makeIssue(id: string, title: string): WireIssueSummary {
		return makeIssueBase({
			id,
			title,
			state: "doing",
			priority: 1,
			updatedAt: NOW - 1_000,
		});
	}

	function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
		return makeBootstrapBase({
			epoch: "ep-i4178",
			serverTime: NOW,
			actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
			...overrides,
		});
	}

	function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(el, value);
		el.dispatchEvent(new Event("input", { bubbles: true }));
		el.dispatchEvent(new Event("change", { bubbles: true }));
	}

	describe("multi-file upload queue across issue switches & direction-neutral preview copy", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			localStorage.clear();
			sessionStorage.clear();
			coldCache.clear();
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			cancelAllUploads();
			vi.restoreAllMocks();
		});

		it.each([null, "I1"])("sends only the selected uploads as structured references (issue %s)", async (issueId) => {
			const issue = issueId ? makeIssue(issueId, "图片") : null;
			const store = new SyncStore();
			store.hydrate(makeBootstrap({ openIssues: issue ? [issue] : [] }));
			const image = `/api/images/${"a".repeat(64)}`;
			const file = "/api/files/notes";
			const route = issueId ? `/api/issues/${issueId}/say` : "/api/say";
			const sent: unknown[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				if (input === "/api/images") return Response.json({ url: image });
				if (input === "/api/files") return Response.json({ url: file });
				if (input === route) sent.push(JSON.parse(String(init?.body)));
				return Response.json({ ok: true, replies: [] });
			});

			act(() => root.render(<ChatPane store={store} issueId={issueId} selectedIssue={issue} undoWindowMs={0} />));
			const text = `> ![previous.png](/api/images/${"b".repeat(64)})\n图中是什么颜色？`;
			act(() => setTextareaValue(container.querySelector("textarea")!, text));
			const input = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
			const files = [new File(["png"], "shot.png", { type: "image/png" }), new File(["notes"],
				"notes.txt", { type: "text/plain" })];
			Object.defineProperty(input, "files", { value: files });
			act(() => input.dispatchEvent(new Event("change", { bubbles: true })));
			await flushMicrotasks();
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			await flushUntil(() => sent.length > 0);
			expect(sent).toEqual([{
				text: `${text}\n\n![shot.png](${image})\n[notes.txt](${file})`,
				clientMutationId: expect.any(String), images: [image], files: [file], ...(issueId ? { seenRequestSeqs: [] } : {}),
			}]);
		});

		it.each(["finish", "remove"])(
			"keeps pasted screenshots in their original slots when the second upload wins (%s first)", async (action) => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap());
			const uploads: Array<(response: Response) => void> = [];
			const sent: unknown[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				if (input === "/api/images") return new Promise<Response>((resolve) => uploads.push(resolve));
				if (input === "/api/say") sent.push(JSON.parse(String(init?.body)));
				return Response.json({ ok: true, replies: [] });
			});
			const renderChat = () => act(() => root.render(<ChatPane store={store} issueId={null} undoWindowMs={0} />));
			renderChat();
			const textarea = container.querySelector("textarea")!;
			const chips = () => Array.from(container.querySelectorAll<HTMLElement>("[data-composer-attachment]"));
			const slots = () => chips().map((chip) => chip.dataset.composerAttachment);
			const send = () => container.querySelector<HTMLButtonElement>("[data-chat-send]")!;
			const text = "第一张是新版，第二张是旧版";
			act(() => setTextareaValue(textarea, text));
			for (const color of ["red", "blue"]) {
				const event = new Event("paste", { bubbles: true, cancelable: true });
				const file = new File([color], "image.png", { type: "image/png" });
				Object.defineProperty(event, "clipboardData", { value: { files: [file] } });
				act(() => textarea.dispatchEvent(event));
			}
			expect(uploads).toHaveLength(2);
			const initial = slots();
			expect(initial).toHaveLength(2);
			const red = "/api/images/red", blue = "/api/images/blue";
			uploads[1]!(Response.json({ url: blue }));
			await flushMicrotasks();
			expect(send().disabled).toBe(false);
			expect(slots()).toEqual(initial);
			expect(chips()[0]!.textContent).toContain("上传中");
			expect(chips()[1]!.textContent).not.toContain("上传中");

			act(() => root.unmount());
			root = createRoot(container);
			renderChat();
			expect(slots()).toEqual(initial);
			if (action === "remove") act(() => chips()[0]!.querySelector("button")!.click());
			uploads[0]!(Response.json({ url: red }));
			await flushMicrotasks();
			const images = action === "remove" ? [blue] : [red, blue];
			expect(slots()).toEqual(action === "remove" ? initial.slice(1) : initial);
			expect(readDraftAttachments(draftKeyForThread()).map((a) => a.url)).toEqual(images);
			expect(send().disabled).toBe(false);
			act(() => send().click());
			await flushMicrotasks();
			expect(sent).toEqual([{
				text: `${text}\n\n${images.map((url) => `![image.png](${url})`).join("\n")}`,
				clientMutationId: expect.any(String), images,
			}]);
		});

		it(
			"keeps all 3 queued attachments uploading when switching I100 -> I200 -> I100 mid-upload, " +
				"blocks early send, and matches non-switching control body",
			async () => {
			const issueA = makeIssue("I100", "多文件附件工单");
			const issueB = makeIssue("I200", "临时查看工单");
			const store = new SyncStore();
			store.hydrate(makeBootstrap({ openIssues: [issueA, issueB] }));

			const uploadResolvers: Array<{ name: string; resolve: (res: Response) => void }> = [];
			vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
				const url = String(input);
				if (url === "/api/files") {
					const headers = init?.headers as Record<string, string> | undefined;
					const rawName = headers?.["X-File-Name"] ?? headers?.["x-file-name"] ?? "";
					const name = decodeURIComponent(rawName);
					return new Promise<Response>((resolve) => {
						uploadResolvers.push({ name, resolve });
					});
				}
				return Promise.resolve(new Response(JSON.stringify({ ok: true, replies: [] }), { status: 200 }));
			});

			const sentBodies: string[] = [];
			const onSendMessage = async (payload: ChatSendPayload) => {
				sentBodies.push(payload.body);
			};

			const selectThreeFiles = (input: HTMLInputElement) => {
				const files = [
					new File(["alpha"], "a.txt", { type: "text/plain" }),
					new File(["beta"], "b.txt", { type: "text/plain" }),
					new File(["gamma"], "c.txt", { type: "text/plain" }),
				];
				Object.defineProperty(input, "files", { value: files, configurable: true });
				expect(input.files?.length).toBe(3);
				act(() => input.dispatchEvent(new Event("change", { bubbles: true })));
			};

			// 1) Switch group: I100 selects [a.txt, b.txt, c.txt], switches to I200 and back to I100 while a.txt is in flight
			act(() => root.render(<ChatPane store={store} selectedIssue={issueA} issueId="I100" undoWindowMs={0}
				onSendMessage={onSendMessage} />));
			const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
			act(() => setTextareaValue(textarea, "检查附件"));

			const fileInput = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
			selectThreeFiles(fileInput);

			// All 3 files appear in uploading state immediately; Send remains available for queued delivery; first request started
			expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(3);
			expect(container.textContent).toContain("a.txt");
			expect(container.textContent).toContain("b.txt");
			expect(container.textContent).toContain("c.txt");
			expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);
			expect(uploadResolvers.map((r) => r.name)).toEqual(["a.txt"]);

			// Switch I100 -> I200: ZERO leak into I200
			act(() => root.render(<ChatPane store={store} selectedIssue={issueB} issueId="I200" undoWindowMs={0}
				onSendMessage={onSendMessage} />));
			expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(0);

			// Switching issues while a.txt is still in flight keeps all 3 chips visible & Send stays available
			act(() => root.render(<ChatPane store={store} selectedIssue={issueA} issueId="I100" undoWindowMs={0}
				onSendMessage={onSendMessage} />));
			expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(3);
			expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);

			// a.txt finishes -> b.txt automatically starts uploading, Send remains available
			uploadResolvers.shift()!.resolve(new Response(JSON.stringify({ id: "123", url: "/api/files/123",
				name: "a.txt" }), { status: 200 }));
			await flushMicrotasks();
			expect(uploadResolvers.map((r) => r.name)).toEqual(["b.txt"]);
			expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);

			// b.txt finishes -> c.txt automatically starts uploading, Send remains available
			uploadResolvers.shift()!.resolve(new Response(JSON.stringify({ id: "124", url: "/api/files/124",
				name: "b.txt" }), { status: 200 }));
			await flushMicrotasks();
			expect(uploadResolvers.map((r) => r.name)).toEqual(["c.txt"]);
			expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);

			// c.txt finishes -> Send enables and sends all 3 links!
			uploadResolvers.shift()!.resolve(new Response(JSON.stringify({ id: "125", url: "/api/files/125",
				name: "c.txt" }), { status: 200 }));
			await flushMicrotasks();
			expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			await flushMicrotasks();
			expect(sentBodies[0]).toBe("检查附件\n\n[a.txt](/api/files/123)\n[b.txt](/api/files/124)\n[c.txt](/api/files/125)");

			// 2) Control group (no issue switch): produces identical message body
			act(() => setTextareaValue(textarea, "检查附件"));
			selectThreeFiles(fileInput);
			uploadResolvers.shift()!.resolve(new Response(JSON.stringify({ id: "123", url: "/api/files/123",
				name: "a.txt" }), { status: 200 }));
			await flushMicrotasks();
			uploadResolvers.shift()!.resolve(new Response(JSON.stringify({ id: "124", url: "/api/files/124",
				name: "b.txt" }), { status: 200 }));
			await flushMicrotasks();
			uploadResolvers.shift()!.resolve(new Response(JSON.stringify({ id: "125", url: "/api/files/125",
				name: "c.txt" }), { status: 200 }));
			await flushMicrotasks();
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			await flushMicrotasks();
			expect(sentBodies[1]).toBe(sentBodies[0]);
		});

		it(
			"completes remaining queued uploads to origin draft while user stays on another issue, and " +
				"skips individually removed queued items",
			async () => {
			const issueA = makeIssue("I100", "源工单");
			const issueB = makeIssue("I200", "其他工单");
			const store = new SyncStore();
			store.hydrate(makeBootstrap({ openIssues: [issueA, issueB] }));

			const requestedFiles: string[] = [];
			const uploadResolvers: Array<(res: Response) => void> = [];
			vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
				const url = String(input);
				if (url === "/api/files") {
					const headers = init?.headers as Record<string, string> | undefined;
					requestedFiles.push(decodeURIComponent(headers?.["X-File-Name"] ?? headers?.["x-file-name"] ?? ""));
					return new Promise<Response>((resolve) => uploadResolvers.push(resolve));
				}
				return Promise.resolve(new Response(JSON.stringify({ ok: true, replies: [] }), { status: 200 }));
			});

			act(() => root.render(<ChatPane store={store} selectedIssue={issueA} issueId="I100" undoWindowMs={0} />));
			const fileInput = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
			Object.defineProperty(fileInput, "files", {
				value: [
					new File(["1"], "f1.txt", { type: "text/plain" }),
					new File(["2"], "f2.txt", { type: "text/plain" }),
					new File(["3"], "f3.txt", { type: "text/plain" }),
				],
				configurable: true,
			});
			act(() => fileInput.dispatchEvent(new Event("change", { bubbles: true })));

			// User removes queued f2.txt before f1.txt finishes
			const removeF2 = container.querySelector<HTMLButtonElement>('button[aria-label="移除附件 f2.txt"]')!;
			act(() => removeF2.click());
			expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(2);

			// Switch to I200 and let remaining uploads complete in background
			act(() => root.render(<ChatPane store={store} selectedIssue={issueB} issueId="I200" undoWindowMs={0} />));
			uploadResolvers.shift()!(new Response(JSON.stringify({ id: "201", url: "/api/files/201",
				name: "f1.txt" }), { status: 200 }));
			await flushMicrotasks();
			uploadResolvers.shift()!(new Response(JSON.stringify({ id: "203", url: "/api/files/203",
				name: "f3.txt" }), { status: 200 }));
			await flushMicrotasks();

			// f2.txt was NEVER uploaded; I200 has zero leaks; I100 retained f1.txt & f3.txt
			expect(requestedFiles).toEqual(["f1.txt", "f3.txt"]);
			expect(readDraftAttachments(draftKeyForIssue("I200"))).toEqual([]);
			expect(readDraftAttachments(draftKeyForIssue("I100")).map((a) => a.name)).toEqual(["f1.txt", "f3.txt"]);
		});

		it(
			"renders direction-neutral '预览' / '预览中' copy on right-side ChatPane and MarkdownView " +
				"artifact cards while preserving split-pane open action",
			() => {
			const store = new SyncStore();
			const msg: WireMessage = {
				id: "m-preview-copy",
				threadId: "main",
				issueId: null,
				role: "assistant",
				senderId: "agent1",
				text: "内联附件 ![[docs/notes.md]] 已更新。\n\n![[deliverables/I4178/report.html]]",
				createdAt: NOW,
			};
			store.hydrate(makeBootstrap({ recentMessages: [msg] }));
			const onRefClick = vi.fn();

			act(() => root.render(<ChatPane store={store} issueId={null} onRefClick={onRefClick} />));

			const openPaneBtn = container.querySelector<HTMLButtonElement>(
				'[data-ref-embed-card="deliverables/I4178/report.html"] [data-ref-action="open-pane"]')!;
			expect(openPaneBtn).not.toBeNull();
			expect(openPaneBtn.textContent).toBe("预览");
			expect(openPaneBtn.getAttribute("title")).toContain("预览");
			expect(openPaneBtn.getAttribute("title")).not.toContain("右侧预览");
			expect(container.textContent).not.toContain("右侧预览");
			expect(container.textContent).not.toContain("已在右侧打开");

			const inlineChip = container.querySelector<HTMLAnchorElement>('a[data-ref="docs/notes.md"][data-ref-chip="file"]')!;
			expect(inlineChip.getAttribute("title")).toContain("预览");
			expect(inlineChip.getAttribute("title")).not.toContain("右侧预览");

			// Clicking '预览' still triggers split-pane preview callback
			act(() => openPaneBtn.click());
			expect(onRefClick).toHaveBeenCalledWith("deliverables/I4178/report.html");

			// Active open state in MarkdownView uses direction-neutral '预览中' (desktop & mobile)
			act(() => root.render(<MarkdownView source="![[deliverables/I4178/report.html]]"
				activeArtifactTarget="deliverables/I4178/report.html" onRefClick={onRefClick} />));
			const activeBtn = container.querySelector<HTMLButtonElement>('[data-ref-action="open-pane"]')!;
			expect(activeBtn.textContent).toBe("预览中");
			expect(activeBtn.getAttribute("aria-current")).toBe("true");
			expect(activeBtn.getAttribute("title")).toBe("预览中");

			// Compact/mobile viewport keeps '打开预览' when closed and '预览中' when open
			act(() => root.render(<MarkdownView source="![[deliverables/I4178/report.html]]" mobileMode
				onRefClick={onRefClick} />));
			expect(container.querySelector('[data-ref-action="open-pane"]')?.textContent).toBe("打开预览");
		});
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
