// @vitest-environment jsdom
import { clearDraftAttachments, readDraftAttachments } from "@/core/state/draft-attachments.ts";
import { cancelAllUploads } from "@/core/state/draft-uploads.ts";
import { clearDraft, draftKeyForIssue, draftKeyForThread } from "@/core/state/drafts.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeBootstrap, makeIssue } from "../helpers/fixtures.ts";

function makeJsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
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

function chipNames(container: HTMLElement): string[] {
	return [...container.querySelectorAll<HTMLElement>("[data-composer-attachment]")].map(
		(chip) => chip.querySelector<HTMLElement>("[title]")?.title ?? chip.textContent?.trim() ?? "",
	);
}

describe("multi-attachment failure across issue switches preserves retry entry, slot order, and blocks partial send",
	() => {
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
		for (const key of [draftKeyForIssue("I1"), draftKeyForIssue("I2"), draftKeyForThread("main")]) {
			cancelAllUploads();
			clearDraft(key);
			clearDraftAttachments(key);
		}
		localStorage.clear();
		vi.restoreAllMocks();
	});

	it("sends the edited draft once on return to its original pane after Enter during upload", async () => {
		const store = new SyncStore(), upload = deferred<Response>(), onSendMessage = vi.fn(async () => {});
		store.hydrate(makeBootstrap({ openIssues: [makeIssue({ id: "I1" }), makeIssue({ id: "I2" })] }));
		vi.spyOn(globalThis, "fetch").mockImplementation(async input =>
			String(input) === "/api/files" ? upload.promise : makeJsonResponse({ ok: true }));
		const render = (issueId: string) => act(() => root.render(
			<ChatPane key={issueId} store={store} issueId={issueId} messages={[]} undoWindowMs={0} onSendMessage={onSendMessage} />,
		));
		render("I1");
		const input = container.querySelector("textarea")!;
		act(() => setTextareaValue(input, "chek"));
		selectFiles(container, [new File(["data"], "notes.txt", { type: "text/plain" })]);
		act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
		act(() => setTextareaValue(input, "check"));
		expect(container.querySelector("[data-upload-queued-send]")?.textContent).toBe("附件上传完成后自动发送");
		render("I2");
		act(() => setTextareaValue(container.querySelector("textarea")!, "other"));
		upload.resolve(makeJsonResponse({ url: "/api/files/notes" }));
		await flush();
		expect(onSendMessage).not.toHaveBeenCalled();
		expect(container.querySelector("[data-upload-queued-send]")).toBeNull();
		render("I1");
		await flush();
		expect(onSendMessage).toHaveBeenCalledWith(expect.objectContaining({ issueId: "I1", body: "check\n\n[notes.txt](/api/files/notes)" }));
		render("I2");
		expect(container.querySelector("textarea")!.value).toBe("other");
		render("I1");
		await flush();
		expect(onSendMessage).toHaveBeenCalledTimes(1);
	});

	it.each(["network-reset", "http-415"] as const)(
		"preserves failed upload retry, blocks partial send, and keeps original slot order when " +
			"switching I1 -> I2 mid-upload (%s)",
		async (failureKind) => {
			const issue1 = makeIssue({ id: "I1", title: "工单 I1" });
			const issue2 = makeIssue({ id: "I2", title: "工单 I2" });
			const store = new SyncStore();
			store.hydrate(makeBootstrap({ openIssues: [issue1, issue2] }));

			const firstUpload = deferred<Response>();
			const sayCalls: Array<{ url: string; body: { text: string; images?: string[] } }> = [];
			let beforeAttempts = 0;

			const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url === "/api/images") {
					const file = init?.body as File;
					if (file.name === "改前.png") {
						beforeAttempts += 1;
						if (beforeAttempts === 1) return firstUpload.promise;
						return makeJsonResponse({ url: "/api/images/before" }, 200);
					}
					return makeJsonResponse({ url: "/api/images/after" }, 200);
				}
				if (url === "/api/issues/I1/say" || url === "/api/issues/I2/say") {
					sayCalls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as { text: string; images?: string[] } });
					return makeJsonResponse({ ok: true, seq: 1 }, 200);
				}
				return makeJsonResponse({ ok: true, replies: [] }, 200);
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

			const renderIssue = (issue: typeof issue1) => act(() => {
				root.render(
					<>
						<ChatPane store={store} selectedIssue={issue} issueId={issue.id} messages={[]} undoWindowMs={0}
							fetchImpl={fetchMock as unknown as typeof fetch} />
						<ToastHost />
					</>,
				);
			});

			renderIssue(issue1);
			const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
			act(() => setTextareaValue(textarea, "请按顺序对比改前、改后两张图的数量差异"));
			selectFiles(container, [
				new File(["before"], "改前.png", { type: "image/png" }),
				new File(["after"], "改后.png", { type: "image/png" }),
			]);
			expect(beforeAttempts).toBe(1);

			// Switch to I2 while 改前.png is still uploading
			renderIssue(issue2);
			expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(0);

			// First image fails while user is on I2; second image succeeds 200
			if (failureKind === "network-reset") firstUpload.reject(new TypeError("Failed to fetch"));
			else firstUpload.resolve(makeJsonResponse({ error: "unsupported_media_type" }, 415));
			await flush();

			// On I2: toast notified the user, zero leak into I2 composer, I2 can still send normally
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(0);
			expect(container.querySelector("[data-toast-host]")?.textContent).toContain("改前.png");
			act(() => setTextareaValue(container.querySelector<HTMLTextAreaElement>("textarea")!, "I2 正常消息"));
			expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);

			// Switch back to I1: 改后.png is persisted, 改前.png failure + retry MUST be visible, Send MUST be blocked
			renderIssue(issue1);
			expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("请按顺序对比改前、改后两张图的数量差异");
			expect(chipNames(container)).toEqual(["改后.png"]);
			expect(readDraftAttachments(draftKeyForIssue("I1")).map((a) => a.url)).toEqual(["/api/images/after"]);
			const errorRows = [...container.querySelectorAll<HTMLElement>("[data-composer-error]")];
			expect(errorRows).toHaveLength(1);
			expect(errorRows[0]!.textContent).toContain("改前.png");
			const retryBtn = errorRows[0]!.querySelector<HTMLButtonElement>("[data-chat-error-retry]");
			expect(retryBtn).not.toBeNull();

			const sendBtn = container.querySelector<HTMLButtonElement>("[data-chat-send]")!;
			expect(sendBtn.disabled).toBe(true);
			expect(container.querySelector("[data-upload-send-blocked]")).not.toBeNull();

			// Attempt both click and Enter keydown — neither may send partial attachments
			act(() => sendBtn.click());
			act(() => {
				container.querySelector<HTMLTextAreaElement>("textarea")!.dispatchEvent(
					new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
				);
			});
			await flush();
			expect(sayCalls).toHaveLength(0);

			// Retry 改前.png -> succeeds, restores [改前.png, 改后.png] slot order, unblocks send
			act(() => retryBtn!.click());
			await flush();
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(0);
			expect(container.querySelector("[data-upload-send-blocked]")).toBeNull();
			expect(chipNames(container)).toEqual(["改前.png", "改后.png"]);
			expect(readDraftAttachments(draftKeyForIssue("I1")).map((a) => a.url)).toEqual(["/api/images/before",
				"/api/images/after"]);
			expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);

			act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			await flush();
			expect(sayCalls).toHaveLength(1);
			expect(sayCalls[0]!.url).toBe("/api/issues/I1/say");
			expect(sayCalls[0]!.body.images).toEqual(["/api/images/before", "/api/images/after"]);
			expect(sayCalls[0]!.body.text).toBe(
				"请按顺序对比改前、改后两张图的数量差异\n\n![改前.png](/api/images/before)\n![改后.png](/api/images/after)");
		},
	);

	it("preserves failure & retry when switching I1 -> I2 -> I1 before the first upload fails", async () => {
		const issue1 = makeIssue({ id: "I1", title: "工单 I1" });
		const issue2 = makeIssue({ id: "I2", title: "工单 I2" });
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [issue1, issue2] }));

		const firstUpload = deferred<Response>();
		let beforeAttempts = 0;

		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/images") {
				const file = init?.body as File;
				if (file.name === "改前.png") {
					beforeAttempts += 1;
					if (beforeAttempts === 1) return firstUpload.promise;
					return makeJsonResponse({ url: "/api/images/before" }, 200);
				}
				return makeJsonResponse({ url: "/api/images/after" }, 200);
			}
			return makeJsonResponse({ ok: true, replies: [] }, 200);
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

		const renderIssue = (issue: typeof issue1) => act(() => {
			root.render(
				<>
					<ChatPane store={store} selectedIssue={issue} issueId={issue.id} messages={[]} undoWindowMs={0}
						fetchImpl={fetchMock as unknown as typeof fetch} />
					<ToastHost />
				</>,
			);
		});

		renderIssue(issue1);
		selectFiles(container, [
			new File(["before"], "改前.png", { type: "image/png" }),
			new File(["after"], "改后.png", { type: "image/png" }),
		]);

		// Switch away and immediately return to I1 while 改前.png is STILL in flight
		renderIssue(issue2);
		renderIssue(issue1);

		// Now 改前.png fails while user is already back on I1
		firstUpload.resolve(makeJsonResponse({ error: "service_unavailable" }, 503));
		await flush();

		expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(1);
		expect(container.querySelector("[data-composer-error]")?.textContent).toContain("改前.png");
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(true);

		act(() => container.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
		await flush();
		expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(0);
		expect(readDraftAttachments(draftKeyForIssue("I1")).map((a) => a.url)).toEqual(["/api/images/before",
			"/api/images/after"]);
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);
	});

	it("preserves failure & retry across ChatPane unmount/remount and unblocks send once dismissed", async () => {
		const issue1 = makeIssue({ id: "I1", title: "工单 I1" });
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [issue1] }));

		const firstUpload = deferred<Response>();
		const sayBodies: Array<{ text: string; images?: string[] }> = [];

		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/images") {
				const file = init?.body as File;
				if (file.name === "bad.png") return firstUpload.promise;
				return makeJsonResponse({ url: "/api/images/good" }, 200);
			}
			if (url === "/api/issues/I1/say") {
				sayBodies.push(JSON.parse(String(init?.body ?? "{}")) as { text: string; images?: string[] });
				return makeJsonResponse({ ok: true, seq: 1 }, 200);
			}
			return makeJsonResponse({ ok: true, replies: [] }, 200);
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

		const renderView = (view: "issue" | "main") => act(() => {
			root.render(
				<>
					{view === "issue"
						? <ChatPane key="issue-I1" store={store} selectedIssue={issue1} issueId="I1" messages={[]}
							undoWindowMs={0} fetchImpl={fetchMock as unknown as typeof fetch} />
						: <ChatPane key="main" store={store} issueId={null} messages={[]} undoWindowMs={0}
							fetchImpl={fetchMock as unknown as typeof fetch} />}
					<ToastHost />
				</>,
			);
		});

		renderView("issue");
		selectFiles(container, [
			new File(["bad"], "bad.png", { type: "image/png" }),
			new File(["good"], "good.png", { type: "image/png" }),
		]);

		// Unmount I1 ChatPane by switching to main chat with a different React key
		renderView("main");
		firstUpload.resolve(makeJsonResponse({ error: "unsupported_media_type" }, 415));
		await flush();

		// Remount I1 ChatPane: bad.png failure must be present and send must be blocked
		renderView("issue");
		expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(1);
		expect(container.querySelector("[data-composer-error]")?.textContent).toContain("bad.png");
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(true);

		// Explicitly dismissing bad.png unblocks sending good.png
		act(() => container.querySelector<HTMLButtonElement>('[aria-label="移除此重试记录"]')!.click());
		await flush();
		expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(0);
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);

		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();
		expect(sayBodies).toHaveLength(1);
		expect(sayBodies[0]!.images).toEqual(["/api/images/good"]);
	});

	it("only blocks Send for unresolved failed uploads, not for prior failed message sends", async () => {
		const issue1 = makeIssue({ id: "I1", title: "工单 I1" });
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [issue1] }));

		let sayAttempt = 0;
		const sayBodies: Array<{ text: string }> = [];
		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/issues/I1/say") {
				sayAttempt += 1;
				sayBodies.push(JSON.parse(String(init?.body ?? "{}")) as { text: string });
				if (sayAttempt === 1) return makeJsonResponse({ error: "server_error" }, 500);
				return makeJsonResponse({ ok: true, seq: 1 }, 200);
			}
			return makeJsonResponse({ ok: true, replies: [] }, 200);
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

		act(() => root.render(<><ChatPane store={store} selectedIssue={issue1} issueId="I1" messages={[]}
			undoWindowMs={0} fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));

		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => setTextareaValue(textarea, "第一条消息"));
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();

		// Message send failed: error row shown, but Send remains enabled (no upload block)
		expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(1);
		expect(container.querySelector("[data-upload-send-blocked]")).toBeNull();
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);

		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();
		expect(sayBodies).toHaveLength(2);
	});
});
