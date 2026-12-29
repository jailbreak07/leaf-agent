// @vitest-environment jsdom
import { flushUntil } from "../helpers/dom.ts";
import { clearDraftAttachments, readDraftAttachments } from "@/core/state/draft-attachments.ts";
import { cancelAllUploads } from "@/core/state/draft-uploads.ts";
import { clearDraft, draftKeyForIssue, draftKeyForThread } from "@/core/state/drafts.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { restoreDraft } from "@/features/chat/chat-helpers.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeBootstrap, makeIssue } from "../helpers/fixtures.ts";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

function makeJsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function flush(turns = 8): Promise<void> {
	for (let i = 0; i < turns; i++) {
		await act(async () => { await Promise.resolve(); });
	}
}

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
	Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
}

function selectFiles(container: HTMLElement, files: File[]): void {
	const fileInput = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
	Object.defineProperty(fileInput, "files", { value: files, configurable: true });
	act(() => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
}

function pasteFile(textarea: HTMLTextAreaElement, file: File): void {
	const event = new Event("paste", { bubbles: true, cancelable: true });
	Object.defineProperty(event, "clipboardData", { value: { files: [file] } });
	act(() => textarea.dispatchEvent(event));
}

function chipNames(container: HTMLElement): string[] {
	return [...container.querySelectorAll<HTMLElement>("[data-composer-attachment]")].map(
		(chip) => chip.querySelector<HTMLElement>("[title]")?.title ?? chip.textContent?.trim() ?? "",
	);
}

describe("draft recovery preserves attachment order aligned with original send order", () => {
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
		cancelAllUploads();
		cancelAllUploads();
		clearDraft(draftKeyForIssue("I100"));
		clearDraft(draftKeyForThread("main"));
		clearDraftAttachments(draftKeyForIssue("I100"));
		clearDraftAttachments(draftKeyForThread("main"));
		localStorage.clear();
		vi.restoreAllMocks();
	});

	it.each([null, "I100"])(
		"places restored failed-send image before live draft image in thumbnails, storage, Markdown and images[] (%s)",
			async (issueId) => {
		const store = new SyncStore();
		const issue = issueId ? makeIssue({ id: issueId, title: "整改前后对比" }) : null;
		store.hydrate(makeBootstrap({ openIssues: issue ? [issue] : [] }));
		const key = issueId ? draftKeyForIssue(issueId) : draftKeyForThread("main");

		const sayPath = issueId ? `/api/issues/${issueId}/say` : "/api/say";
		const sayRequests: Array<{ body: { text: string; images?: string[] };
			d: ReturnType<typeof deferred<Response>> }> = [];

		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/images") {
				const file = init?.body as File;
				const slug = file.name.replace(".png", "");
				return makeJsonResponse({ url: `/api/images/${slug}` }, 200);
			}
			if (url === sayPath) {
				const body = JSON.parse(String(init?.body ?? "{}")) as { text: string; images?: string[] };
				const d = deferred<Response>();
				sayRequests.push({ body, d });
				return d.promise;
			}
			return makeJsonResponse({ ok: true, replies: [] }, 200);
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

		act(() => root.render(<><ChatPane store={store} selectedIssue={issue} issueId={issueId}
			messages={[]} undoWindowMs={0} fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));

		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;

		// 1. Send first message with 改前.png (in-flight)
		act(() => setTextareaValue(textarea, "第一张是整改前"));
		selectFiles(container, [new File(["before"], "before.png", { type: "image/png" })]);
		await flush();
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();
		expect(sayRequests).toHaveLength(1);

		// 2. While first send is in-flight, draft second message with 改后.png
		act(() => setTextareaValue(textarea, "第二张是整改后"));
		selectFiles(container, [new File(["after"], "after.png", { type: "image/png" })]);
		await flush();
		expect(chipNames(container)).toEqual(["after.png"]);

		// 3. First send fails with connection reset -> restores draft
		sayRequests[0]!.d.resolve(makeJsonResponse({ error: "send_failed" }, 500));
		await flush();

		expect(textarea.value).toBe("第一张是整改前\n第二张是整改后");
		expect(chipNames(container)).toEqual(["before.png", "after.png"]);
		expect(readDraftAttachments(key).map((a) => a.url)).toEqual(["/api/images/before", "/api/images/after"]);

		// 4. Send merged draft -> images[] and Markdown must keep before before after
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();
		expect(sayRequests).toHaveLength(2);
		expect(sayRequests[1]!.body.images).toEqual(["/api/images/before", "/api/images/after"]);
		expect(sayRequests[1]!.body.text).toBe(
			"第一张是整改前\n第二张是整改后\n\n![before.png](/api/images/before)\n![after.png](/api/images/after)");
	});

	it("preserves send order when head send fails with a queued image follow-up", async () => {
		const store = new SyncStore();
		const issue = makeIssue({ id: "I100", title: "双发断开顺序" });
		store.hydrate(makeBootstrap({ openIssues: [issue] }));
		const key = draftKeyForIssue("I100");

		const sayRequests: Array<{ body: { text: string; images?: string[] };
			d: ReturnType<typeof deferred<Response>> }> = [];
		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/images") {
				const file = init?.body as File;
				return makeJsonResponse({ url: `/api/images/${file.name.replace(".png", "")}` }, 200);
			}
			if (url === "/api/issues/I100/say") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { text: string; images?: string[] };
				const d = deferred<Response>();
				sayRequests.push({ body, d });
				return d.promise;
			}
			return makeJsonResponse({ ok: true, replies: [] }, 200);
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

		act(() => root.render(<><ChatPane store={store} selectedIssue={issue} issueId="I100" messages={[]}
			undoWindowMs={0} fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;

		// Send 甲
		act(() => setTextareaValue(textarea, "甲：改前"));
		selectFiles(container, [new File(["1"], "before-1.png", { type: "image/png" }), new File(["2"],
			"before-2.png", { type: "image/png" })]);
		await flush();
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();

		// Send 乙 (queued behind 甲 under FIFO queue)
		act(() => setTextareaValue(textarea, "乙：改后"));
		selectFiles(container, [new File(["3"], "after-1.png", { type: "image/png" })]);
		await flush();
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();

		expect(sayRequests).toHaveLength(1);
		sayRequests[0]!.d.resolve(makeJsonResponse({ error: "send_failed" }, 500));
		await flush();

		expect(textarea.value).toBe("甲：改前\n乙：改后");
		expect(chipNames(container)).toEqual(["before-1.png", "before-2.png", "after-1.png"]);
		expect(readDraftAttachments(key).map((a) => a.url)).toEqual(["/api/images/before-1",
			"/api/images/before-2", "/api/images/after-1"]);
	});

	it(
		"preserves sendSeq order across queued failures (A, B, C + live tail draft D) and direct " +
			"out-of-order restoreDraft (C -> A -> B)",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const key = draftKeyForThread("main");

		const sayRequests: Array<{ body: { text: string; images?: string[] };
			d: ReturnType<typeof deferred<Response>> }> = [];
		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/images") {
				const file = init?.body as File;
				return makeJsonResponse({ url: `/api/images/${file.name.replace(".png", "")}` }, 200);
			}
			if (url === "/api/say") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { text: string; images?: string[] };
				const d = deferred<Response>();
				sayRequests.push({ body, d });
				return d.promise;
			}
			return makeJsonResponse({ ok: true, replies: [] }, 200);
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

		act(() => root.render(<><ChatPane store={store} issueId={null} messages={[]} undoWindowMs={0}
			fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;

		// Send A (attachment-only, no text)
		selectFiles(container, [new File(["a"], "img-a.png", { type: "image/png" })]);
		await flush();
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();

		// Send B (queued)
		act(() => setTextareaValue(textarea, "第二段B"));
		selectFiles(container, [new File(["b"], "img-b.png", { type: "image/png" })]);
		await flush();
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();

		// Send C (queued)
		act(() => setTextareaValue(textarea, "第三段C"));
		selectFiles(container, [new File(["c"], "img-c.png", { type: "image/png" })]);
		await flush();
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();

		// Live draft D
		act(() => setTextareaValue(textarea, "第四段D"));
		selectFiles(container, [new File(["d"], "img-d.png", { type: "image/png" })]);
		await flush();

		expect(sayRequests).toHaveLength(1);
		sayRequests[0]!.d.resolve(makeJsonResponse({ error: "fail_a" }, 500));
		await flush();

		expect(textarea.value).toBe("第二段B\n第三段C\n第四段D");
		expect(chipNames(container)).toEqual(["img-a.png", "img-b.png", "img-c.png", "img-d.png"]);
		expect(readDraftAttachments(key).map((a) => a.url)).toEqual([
			"/api/images/img-a", "/api/images/img-b", "/api/images/img-c", "/api/images/img-d",
		]);

		// Also verify out-of-order restoreDraft (C -> A -> B) preserves exact sendSeq attachment order.
		const key2 = draftKeyForIssue("I100");
		restoreDraft(key2, "第三段C", [{ id: "c", kind: "image", name: "img-c.png", url: "/api/images/img-c" }], null, [], 30);
		restoreDraft(key2, "", [{ id: "a", kind: "image", name: "img-a.png", url: "/api/images/img-a" }], null, [], 10);
		restoreDraft(key2, "第二段B", [{ id: "b", kind: "image", name: "img-b.png", url: "/api/images/img-b" }], null, [], 20);
		expect(readDraftAttachments(key2).map((a) => a.url)).toEqual([
			"/api/images/img-a", "/api/images/img-b", "/api/images/img-c",
		]);
	});

	it("keeps restored failed-send attachment ahead of live in-flight and retried upload slots", async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const key = draftKeyForThread("main");

		const sayRequests: Array<{ body: { text: string; images?: string[] };
			d: ReturnType<typeof deferred<Response>> }> = [];
		let resolveAfterSlow: ((res: Response) => void) | null = null;
		let failEarlySlot = true;

		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/images") {
				const file = init?.body as File;
				if (file.name === "early-retry.png" && failEarlySlot) {
					return makeJsonResponse({ error: "service_unavailable" }, 503);
				}
				if (file.name === "after-slow.png") {
					return new Promise<Response>((resolve) => { resolveAfterSlow = resolve; });
				}
				return makeJsonResponse({ url: `/api/images/${file.name.replace(".png", "")}` }, 200);
			}
			if (url === "/api/say") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { text: string; images?: string[] };
				const d = deferred<Response>();
				sayRequests.push({ body, d });
				return d.promise;
			}
			return makeJsonResponse({ ok: true, replies: [] }, 200);
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

		act(() => root.render(<><ChatPane store={store} issueId={null} messages={[]} undoWindowMs={0}
			fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;

		// Send Msg 1 with before.png cleanly ( blocks sending while a failed upload is unresolved)
		act(() => setTextareaValue(textarea, "改前说明"));
		selectFiles(container, [new File(["b"], "before.png", { type: "image/png" })]);
		await flush();
		expect(readDraftAttachments(key).map((a) => a.name)).toEqual(["before.png"]);
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();
		expect(sayRequests).toHaveLength(1);

		// Draft Msg 2: early-retry.png fails 503 (retained slot) while after-slow.png uploads & after-fast.png finishes
		act(() => setTextareaValue(textarea, "改后说明"));
		selectFiles(container, [new File(["x"], "early-retry.png", { type: "image/png" })]);
		await flushUntil(() => !!container.querySelector("[data-failed-upload]"));
		expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(1);
		pasteFile(textarea, new File(["s"], "after-slow.png", { type: "image/png" }));
		pasteFile(textarea, new File(["f"], "after-fast.png", { type: "image/png" }));
		await flush();

		// Retry early-retry.png into its retained slot ahead of after-slow.png & after-fast.png
		failEarlySlot = false;
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
		await flush();
		expect(chipNames(container)).toEqual(["early-retry.png", "after-slow.png", "after-fast.png"]);

		// Msg 1 fails while after-slow.png is still uploading -> before.png MUST land before live draft attachments
		sayRequests[0]!.d.resolve(makeJsonResponse({ error: "send_failed" }, 500));
		await flush();
		expect(textarea.value).toBe("改前说明\n改后说明");
		expect(chipNames(container)).toEqual(["before.png", "early-retry.png", "after-slow.png", "after-fast.png"]);

		// after-slow.png finishes uploading -> upload slot ordering keeps [after-slow, after-fast] after restored before.png
		resolveAfterSlow!(makeJsonResponse({ url: "/api/images/after-slow" }, 200));
		await flush();
		expect(chipNames(container)).toEqual(["before.png", "early-retry.png", "after-slow.png", "after-fast.png"]);
		expect(readDraftAttachments(key).map((a) => a.name)).toEqual(["before.png", "early-retry.png",
			"after-slow.png", "after-fast.png"]);
	});

	it("retrying a restored failed send removes only its attachment and restores ahead of live draft again if retry fails",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const key = draftKeyForThread("main");

		const sayRequests: Array<{ body: { text: string; images?: string[] };
			d: ReturnType<typeof deferred<Response>> }> = [];
		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/images") {
				const file = init?.body as File;
				return makeJsonResponse({ url: `/api/images/${file.name.replace(".png", "")}` }, 200);
			}
			if (url === "/api/say") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { text: string; images?: string[] };
				const d = deferred<Response>();
				sayRequests.push({ body, d });
				return d.promise;
			}
			return makeJsonResponse({ ok: true, replies: [] }, 200);
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

		act(() => root.render(<><ChatPane store={store} issueId={null} messages={[]} undoWindowMs={0}
			fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;

		// Send Msg 1 with before.png
		act(() => setTextareaValue(textarea, "改前说明"));
		selectFiles(container, [new File(["b"], "before.png", { type: "image/png" })]);
		await flush();
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();

		// Draft Msg 2 with after.png
		act(() => setTextareaValue(textarea, "改后说明"));
		selectFiles(container, [new File(["a"], "after.png", { type: "image/png" })]);
		await flush();

		// Msg 1 fails -> merges before Msg 2
		sayRequests[0]!.d.resolve(makeJsonResponse({ error: "send_failed" }, 500));
		await flush();
		expect(textarea.value).toBe("改前说明\n改后说明");
		expect(readDraftAttachments(key).map((a) => a.name)).toEqual(["before.png", "after.png"]);

		// Click Retry on Msg 1 -> removes only Msg 1's text & before.png, resends Msg 1
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
		await flush();
		expect(sayRequests).toHaveLength(2);
		expect(sayRequests[1]!.body.images).toEqual(["/api/images/before"]);
		expect(textarea.value).toBe("改后说明");
		expect(readDraftAttachments(key).map((a) => a.name)).toEqual(["after.png"]);

		// Retry fails again -> still restores before.png ahead of after.png
		sayRequests[1]!.d.resolve(makeJsonResponse({ error: "send_failed" }, 500));
		await flush();
		expect(textarea.value).toBe("改前说明\n改后说明");
		expect(readDraftAttachments(key).map((a) => a.name)).toEqual(["before.png", "after.png"]);
	});

	it("stopping multiple in-flight sends with a live draft restores attachments in send order before live draft",
		async () => {
		const store = new SyncStore();
		const issue = makeIssue({ id: "I100", title: "停止多发恢复" });
		store.hydrate(makeBootstrap({ openIssues: [issue] }));
		const key = draftKeyForIssue("I100");

		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/images") {
				const file = init?.body as File;
				return makeJsonResponse({ url: `/api/images/${file.name.replace(".png", "")}` }, 200);
			}
			if (url === "/api/issues/I100/say") return new Promise<Response>(() => {});
			if (url.endsWith("/interrupt")) return makeJsonResponse({ ok: true, data: { interrupted: true } }, 200);
			return makeJsonResponse({ ok: true, replies: [] }, 200);
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

		act(() => root.render(<><ChatPane store={store} selectedIssue={issue} issueId="I100"
			liveActorId="agent1" messages={[]} undoWindowMs={0}
				fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;

		act(() => setTextareaValue(textarea, "发送1"));
		selectFiles(container, [new File(["1"], "send-1.png", { type: "image/png" })]);
		await flush();
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();

		act(() => setTextareaValue(textarea, "发送2"));
		selectFiles(container, [new File(["2"], "send-2.png", { type: "image/png" })]);
		await flush();
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();

		act(() => setTextareaValue(textarea, "草稿3"));
		selectFiles(container, [new File(["3"], "live-3.png", { type: "image/png" })]);
		await flush();

		act(() => container.querySelector<HTMLButtonElement>("[data-chat-stop]")!.click());
		await flush();

		expect(textarea.value).toBe("发送1\n发送2\n草稿3");
		expect(chipNames(container)).toEqual(["send-1.png", "send-2.png", "live-3.png"]);
		expect(readDraftAttachments(key).map((a) => a.name)).toEqual(["send-1.png", "send-2.png", "live-3.png"]);
	});
});
