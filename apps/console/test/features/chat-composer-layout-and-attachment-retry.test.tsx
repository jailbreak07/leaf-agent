// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatComposer, type ComposerAttachment } from "@/features/chat/ChatComposer.tsx";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { uploadComposerFile } from "@/data/upload-attachment.ts";
import { clearDraftAttachments, readDraftAttachments } from "@/core/state/draft-attachments.ts";
import { cancelAllUploads } from "@/core/state/draft-uploads.ts";
import { clearDraft, draftKeyForIssue, draftKeyForThread } from "@/core/state/drafts.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { makeBootstrap, makeIssue } from "../helpers/fixtures.ts";

describe("ChatComposer height measurement", () => {
	it("wraps whole queued items, scrolling to the latest actions only when the queue changes", () => {
		const host = document.createElement("div"), root = createRoot(host), ref = createRef<HTMLTextAreaElement>();
		const render = (count: number, draft: string) => act(() => root.render(
			<ChatComposer textareaRef={ref} draft={draft} issueTag={null} error={null} onSend={vi.fn()}
				pendingQueue={Array.from({ length: count }, (_, i) => ({ id: String(i), body: "queued".repeat(100) }))}
				onRecallPending={vi.fn()} onJumpPending={vi.fn()}
				onDraftChange={vi.fn()} />,
		));
		try {
			render(3, "");
			const list = host.querySelector("[data-chat-pending-item]")!.parentElement!;
			expect(list.classList.contains("flex-col")).toBe(true);
			expect(list.classList.contains("overflow-y-auto")).toBe(true);
			expect(list.closest("[data-chat-status-slot]")).toBeNull();
			expect(host.querySelector("[data-chat-pending-queue]")?.textContent).toContain("等待发送…");
			expect(host.querySelectorAll("[data-chat-pending-recall]")).toHaveLength(3);
			expect(host.querySelectorAll("[data-chat-pending-jump]")).toHaveLength(3);
			Object.defineProperty(list, "scrollHeight", { value: 420 });
			render(8, "");
			expect(list.scrollTop).toBe(420);
			list.scrollTop = 30;
			render(8, "editing");
			expect(list.scrollTop).toBe(30);
		} finally {
			act(() => root.unmount());
		}
	});

	it("leaves an empty composer at two rows and remeasures drafts when its pane changes width", async () => {
		const ref = createRef<HTMLTextAreaElement>();
		const shell = document.createElement("div");
		shell.dataset.workbenchShell = "";
		const root = createRoot(shell);
		const render = (draft: string) => act(() => root.render(
			<ChatComposer textareaRef={ref} draft={draft} issueTag={null} error={null} onSend={vi.fn()}
				onDraftChange={vi.fn()} />,
		));
		let resize!: (width: number) => void;
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
		const paint = () => frames.splice(0).forEach(fn => fn(0));
		const disconnect = vi.fn();
		vi.stubGlobal("ResizeObserver", class {
			constructor(callback: (entries: { contentRect: { width: number } }[]) => void) {
				resize = width => callback([{ contentRect: { width } }]);
			}
			observe() {}
			disconnect = disconnect;
		});
		try {
			render("");
			const el = ref.current!;
			let width = 40;
			const measure = vi.fn(() => width === 40 ? 352 : 64);
			Object.defineProperties(el, {
				clientWidth: { get: () => width },
				scrollHeight: { get: measure },
			});

			render("wrapped draft");
			expect(el.style.height).toBe("240px");
			measure.mockClear();
			render("");
			window.dispatchEvent(new Event("resize"));
			resize(width); paint();
			expect(measure).not.toHaveBeenCalled();
			expect(el.rows).toBe(2);
			expect(el.style.height).toBe("");

			render("wrapped draft");
			resize(width = 0); paint();
			expect(el.style.height).toBe("");
			resize(width = 766); paint();
			expect(el.style.height).toBe("64px");
			measure.mockClear();
			resize(width); paint();
			expect(measure).not.toHaveBeenCalled();
			for (const host of [shell, document.documentElement]) {
				host.dataset.resizing = "true";
				resize(width = 420); paint();
				resize(width = 480); paint();
				expect(measure).not.toHaveBeenCalled();
				delete host.dataset.resizing;
				await Promise.resolve();
				paint();
				expect(measure).toHaveBeenCalledTimes(1);
				measure.mockClear();
			}
		} finally {
			delete document.documentElement.dataset.resizing;
			act(() => root.unmount());
			vi.unstubAllGlobals();
		}
		expect(disconnect).toHaveBeenCalled();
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

describe("ChatComposer attachment upload", () => {
	it("releases frame document listeners on navigation and composer teardown without a body observer", async () => {
		const host = document.createElement("div"), root = createRoot(host), wrapper = document.createElement("section");
		const frame = document.createElement("iframe");
		wrapper.append(frame);
		document.body.append(host, wrapper);
		const original = frame.contentDocument!, replacement = document.implementation.createHTMLDocument();
		const removed = vi.spyOn(original, "removeEventListener"), unloaded = vi.spyOn(frame, "removeEventListener");
		const added = vi.spyOn(replacement, "addEventListener"), detached = vi.spyOn(replacement, "removeEventListener");
		const events = ["paste", "dragenter", "dragover", "dragleave", "drop"];
		try {
			act(() => root.render(<ChatComposer textareaRef={createRef()} draft="" issueTag={null} error={null}
				onSend={vi.fn()} onDraftChange={vi.fn()} onUploadFiles={vi.fn()} />));
			Object.defineProperty(frame, "contentDocument", { configurable: true, value: replacement });
			frame.dispatchEvent(new Event("load"));
			frame.dispatchEvent(new Event("load"));
			expect(removed.mock.calls.map(([type]) => type)).toEqual(events);
			expect(added.mock.calls.map(([type]) => type)).toEqual(events);
			wrapper.remove();
			await Promise.resolve();
			// Removing an unrelated subtree no longer triggers a document.body walk.
			expect(detached.mock.calls).toEqual([]);
			act(() => root.unmount());
			expect(detached.mock.calls).toEqual(added.mock.calls);
			expect(unloaded).toHaveBeenCalledWith("load", expect.any(Function));
		} finally {
			act(() => root.unmount());
			host.remove();
			wrapper.remove();
			vi.restoreAllMocks();
		}
	});

	it("avoids measuring capped long drafts while typing and checks the latest queued text before dispatch", () => {
		vi.useFakeTimers();
		const host = document.createElement("div"), root = createRoot(host), ref = createRef<HTMLTextAreaElement>(), onSend = vi.fn();
		const render = (draft: string, uploading = true) => act(() => root.render(
			<ChatComposer textareaRef={ref} draft={draft} issueTag={null} error={null} onDraftChange={vi.fn()} onSend={onSend}
				attachments={[{ id: "file", kind: "file", url: uploading ? "" : "/api/files/item", name: "item", uploading }]} />,
		));
		try {
			render("");
			const measure = vi.fn(() => 1000), half = "plain ".repeat(4000);
			Object.defineProperties(ref.current!, { clientWidth: { value: 400 }, scrollHeight: { get: measure } });
			render(half);
			expect(ref.current!.style.height).toBe("240px");
			measure.mockClear();
			render(half + "a");
			expect(measure).not.toHaveBeenCalled();
			act(() => host.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			expect(host.querySelector("[data-upload-queued-send]")).not.toBeNull();
			const edited = half + "sk-" + "abcdefg12345".repeat(4) + " " + half;
			render(edited);
			expect(host.querySelector("[data-secret-warning]")).toBeNull();
			render(edited, false);
			expect(onSend).not.toHaveBeenCalled();
			expect(host.querySelector("[data-secret-warning]")).not.toBeNull();
			act(() => { vi.advanceTimersByTime(150); });
			expect(onSend).not.toHaveBeenCalled();
		} finally { act(() => root.unmount()); vi.useRealTimers(); }
	});

	it.each(["Escape", "stop", "empty"])("cancels a pending upload send on %s", action => {
		const host = document.createElement("div"), root = createRoot(host), ref = createRef<HTMLTextAreaElement>(), onSend = vi.fn();
		const render = (draft: string, attachments: ComposerAttachment[]) => act(() => root.render(
			<ChatComposer textareaRef={ref} draft={draft} issueTag={null} error={null} attachments={attachments}
				canStop onStop={vi.fn()} onDraftChange={vi.fn()} onSend={onSend} />,
		));
		const item: ComposerAttachment = { id: "test", name: "test.txt", kind: "file", url: "", uploading: true };
		try {
			render("draft", [item]);
			act(() => host.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			expect(host.querySelector("[data-upload-queued-send]")).not.toBeNull();
			if (action === "empty") render("", []);
			else if (action === "stop") act(() => host.querySelector<HTMLButtonElement>("[data-chat-stop]")!.click());
			else act(() => { ref.current!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
			expect(host.querySelector("[data-upload-queued-send]")).toBeNull();
			render("next", [{ ...item, uploading: false, url: "/api/files/item" }]);
			expect(onSend).not.toHaveBeenCalled();
		} finally { act(() => root.unmount()); }
	});

	it("clears a queued Enter send when an upload fails and the failed attachment is removed", () => {
		const host = document.createElement("div"), root = createRoot(host), ref = createRef<HTMLTextAreaElement>(), onSend = vi.fn();
		let draft = "draft text", failed = false;
		const attachment = (uploading: boolean): ComposerAttachment => ({ id: "failed-upload", name: "broken.txt", kind: "file", url: uploading ? "" : "/api/files/broken", uploading });
		const render = (uploading: boolean) => act(() => root.render(
			<ChatComposer textareaRef={ref} draft={draft} issueTag="#I100" error={null} attachments={[attachment(uploading)]}
				failedSends={failed ? [{ id: "failed-upload", message: "上传失败", quote: null, preview: "", blocksSend: true, dismiss: () => { failed = false; render(false); } }] : []}
				onDraftChange={(value) => { draft = value; }} onSend={onSend} />,
		));
		try {
			render(true);
			act(() => ref.current!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
			expect(host.querySelector("[data-upload-queued-send]")).not.toBeNull();
			failed = true;
			render(false);
			expect(host.querySelector("[data-upload-send-blocked]")).not.toBeNull();
			act(() => host.querySelector<HTMLButtonElement>('[aria-label="移除此重试记录"]')!.click());
			expect(ref.current?.value).toBe("draft text");
			expect(onSend).not.toHaveBeenCalled();
		} finally { act(() => root.unmount()); }
	});

	it.each(["fixed typo", ""])("keeps the latest edit %j while queued and cancels on clear", async edited => {
		const host = document.createElement("div"), root = createRoot(host), ref = createRef<HTMLTextAreaElement>(), onSend = vi.fn();
		let attachments: ComposerAttachment[] = [{ id: "upload-1", kind: "image", name: "shot.png", url: "blob:shot", uploading: true, size: 10 }];
		let draft = "typo";
		const render = () => act(() => root.render(<ChatComposer textareaRef={ref} draft={draft} issueTag={null} error={null}
			attachments={attachments} onDraftChange={value => { draft = value; }} onSend={() => onSend(draft)} />));
		try {
			render();
			const send = () => host.querySelector<HTMLButtonElement>("[data-chat-send]")!;
			expect(send().disabled).toBe(false);
			act(() => send().click());
			expect(host.querySelector("[data-upload-queued-send]")?.textContent).toBe("图片上传完成后将自动发送");
			expect(onSend).not.toHaveBeenCalled();
			act(() => {
				Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ref.current!, edited);
				ref.current!.dispatchEvent(new Event("input", { bubbles: true }));
			});
			render();
			expect(draft).toBe(edited);
			expect(Boolean(host.querySelector("[data-upload-queued-send]"))).toBe(Boolean(edited));
			attachments = [{ ...attachments[0]!, uploading: false, url: "/api/images/shot" }];
			render();
			await act(async () => { await Promise.resolve(); });
			expect(onSend.mock.calls).toEqual(edited ? [[edited]] : []);
		} finally { act(() => root.unmount()); }
	});

	function dispatchDrag(target: Element, type: string, dataTransfer: Partial<DataTransfer>) {
		const ev = new Event(type, { bubbles: true, cancelable: true });
		Object.defineProperty(ev, "dataTransfer", { value: dataTransfer, configurable: true });
		target.dispatchEvent(ev);
		return ev;
	}

	describe("ChatComposer drag-and-drop & upload size limit feedback", () => {
		it("uploads dropped files, shows drop hint while dragging files, and ignores non-file drags", () => {
			const container = document.createElement("div");
			document.body.appendChild(container);
			const root = createRoot(container);
			const ref = createRef<HTMLTextAreaElement>();
			const onUploadFiles = vi.fn();

			try {
				act(() => {
					root.render(
						<ChatComposer
							textareaRef={ref}
							draft=""
							issueTag={null}
							error={null}
							onSend={vi.fn()}
							onDraftChange={vi.fn()}
							onUploadFiles={onUploadFiles}
						/>,
					);
				});

				const composer = container.querySelector("[data-unified-composer]")!;
				expect(composer).toBeTruthy();

				// Non-file drag should not activate drop hint
				act(() => {
					dispatchDrag(composer, "dragenter", { types: ["text/plain"], files: [] as unknown as FileList });
				});
				expect(composer.hasAttribute("data-composer-dragging")).toBe(false);
				expect(container.querySelector("[data-composer-drop-hint]")).toBeNull();

				// File drag activates hint and survives nested child dragenter/dragleave
				const xlsx = new File(["sheet"], "report.xlsx", {
					type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
				});
				const dt = { types: ["Files"], files: [xlsx] as unknown as FileList, dropEffect: "none" as const };
				act(() => {
					dispatchDrag(composer, "dragenter", dt);
					dispatchDrag(composer, "dragenter", dt);
					dispatchDrag(composer, "dragleave", dt);
				});
				expect(composer.hasAttribute("data-composer-dragging")).toBe(true);
				expect(container.querySelector("[data-composer-drop-hint]")?.textContent).toContain("25 MB");

				// Dragover sets copy dropEffect and prevents default
				let overEv!: Event;
				act(() => {
					overEv = dispatchDrag(composer, "dragover", dt);
				});
				expect(overEv.defaultPrevented).toBe(true);
				expect(dt.dropEffect).toBe("copy");

				// Drop triggers onUploadFiles and clears dragging state
				let dropEv!: Event;
				act(() => {
					dropEv = dispatchDrag(composer, "drop", dt);
				});
				expect(dropEv.defaultPrevented).toBe(true);
				expect(composer.hasAttribute("data-composer-dragging")).toBe(false);
				expect(container.querySelector("[data-composer-drop-hint]")).toBeNull();
				expect(onUploadFiles).toHaveBeenCalledTimes(1);
				expect(onUploadFiles).toHaveBeenCalledWith([xlsx]);
			} finally {
				act(() => root.unmount());
				container.remove();
			}
		});

		it("reports 413 from Gateway or a proxy without guessing an upload limit", async () => {
			const bigImg = new File([new Uint8Array(16)], "retina.png", { type: "image/png" });
			const fetchWithLimit: typeof fetch = vi.fn(async () => new Response(
				JSON.stringify({ ok: false, code: "PAYLOAD_TOO_LARGE", error: "too large", maxBytes: 20 * 1024 * 1024 }),
				{ status: 413, headers: { "content-type": "application/json" } },
			));
			await expect(uploadComposerFile(bigImg, fetchWithLimit)).rejects.toThrow("文件超出服务端上限，请重试");

			const bigDoc = new File(["pdf"], "spec.pdf", { type: "application/pdf" });
			const fetchWithoutLimit: typeof fetch = vi.fn(async () => new Response(
				JSON.stringify({ ok: false, code: "PAYLOAD_TOO_LARGE", error: "Request body too large" }),
				{ status: 413, headers: { "content-type": "application/json" } },
			));
			await expect(uploadComposerFile(bigDoc, fetchWithoutLimit)).rejects.toThrow("文件超出服务端上限，请重试");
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

describe("Independent retry for failed composer uploads", () => {
	function makeJsonResponse(body: unknown, status = 200): Response {
		return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
	}

	async function flush(turns = 6): Promise<void> {
		for (let i = 0; i < turns; i++) {
			await act(async () => { await Promise.resolve(); });
		}
	}

	function selectFiles(container: HTMLElement, files: File[]): void {
		const fileInput = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
		Object.defineProperty(fileInput, "files", { value: files, configurable: true });
		act(() => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
	}

	describe("composer failed attachment uploads stay independently retryable", () => {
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
			"preserves both q1.txt and q2.txt across consecutive 503 failures and sends both after retrying (%s)",
				async (issueId) => {
			const store = new SyncStore();
			const issue = issueId ? makeIssue({ id: issueId, title: "工单附件重试" }) : null;
			store.hydrate(makeBootstrap({ openIssues: issue ? [issue] : [] }));

			const sayBodies: Array<{ text: string; files?: string[] }> = [];
			const uploadCalls: string[] = [];
			let shouldFail = true;
			let nextId = 0;

			const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url === "/api/files") {
					const headers = init?.headers as Record<string, string> | undefined;
					const name = decodeURIComponent(headers?.["X-File-Name"] ?? headers?.["x-file-name"] ?? "");
					uploadCalls.push(name);
					if (shouldFail) return makeJsonResponse({ error: "service_unavailable" }, 503);
					const id = `f-${++nextId}-${name.replace(/\W+/g, "")}`;
					return makeJsonResponse({ id, url: `/api/files/${id}`, name }, 200);
				}
				if (url === "/api/say" || url === `/api/issues/${issueId}/say`) {
					sayBodies.push(JSON.parse(String(init?.body ?? "{}")) as { text: string; files?: string[] });
					return makeJsonResponse({ ok: true, seq: 1 }, 200);
				}
				return makeJsonResponse({ ok: true, replies: [] }, 200);
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

			act(() => root.render(<><ChatPane store={store} selectedIssue={issue} issueId={issueId}
				messages={[]} undoWindowMs={0} fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));

			// First pick: q1.txt fails with 503
			selectFiles(container, [new File(["one"], "q1.txt", { type: "text/plain" })]);
			await flush();
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(1);
			expect(container.querySelector("[data-composer-error]")?.textContent).toContain("q1.txt");

			// Second pick: q2.txt also fails with 503 — must NOT overwrite q1.txt
			selectFiles(container, [new File(["two"], "q2.txt", { type: "text/plain" })]);
			await flush();
			const errorRows = [...container.querySelectorAll<HTMLElement>("[data-composer-error]")];
			expect(errorRows).toHaveLength(2);
			expect(errorRows.some((row) => row.textContent?.includes("q1.txt"))).toBe(true);
			expect(errorRows.some((row) => row.textContent?.includes("q2.txt"))).toBe(true);

			// Service recovers; retrying q2.txt must upload q2.txt while keeping q1.txt's error visible
			shouldFail = false;
			const q2Row = errorRows.find((row) => row.textContent?.includes("q2.txt"))!;
			act(() => q2Row.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
			await flush();

			const remainingRows = [...container.querySelectorAll<HTMLElement>("[data-composer-error]")];
			expect(remainingRows).toHaveLength(1);
			expect(remainingRows[0]?.textContent).toContain("q1.txt");

			// Retrying q1.txt uploads q1.txt and clears the last error
			act(() => remainingRows[0]!.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
			await flush();

			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(0);
			const key = issueId ? draftKeyForIssue(issueId) : draftKeyForThread("main");
			expect(readDraftAttachments(key).map((a) => a.name).sort()).toEqual(["q1.txt", "q2.txt"]);
			expect(uploadCalls).toEqual(["q1.txt", "q2.txt", "q2.txt", "q1.txt"]);

			// Sending includes BOTH files in /api/say payload
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			await flush();
			expect(sayBodies).toHaveLength(1);
			expect(sayBodies[0]!.files).toHaveLength(2);
			expect(sayBodies[0]!.text).toContain("q1.txt");
			expect(sayBodies[0]!.text).toContain("q2.txt");
		});

		it("keeps unresolved failed upload visible when a later upload succeeds and blocks partial send until retried",
			async () => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap());

			const sayBodies: Array<{ text: string; files?: string[] }> = [];
			let failQ1 = true;

			const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url === "/api/files") {
					const headers = init?.headers as Record<string, string> | undefined;
					const name = decodeURIComponent(headers?.["X-File-Name"] ?? headers?.["x-file-name"] ?? "");
					if (name === "q1.txt" && failQ1) return makeJsonResponse({ error: "service_unavailable" }, 503);
					return makeJsonResponse({ id: `f-${name}`, url: `/api/files/f-${name}`, name }, 200);
				}
				if (url === "/api/say") {
					sayBodies.push(JSON.parse(String(init?.body ?? "{}")) as { text: string; files?: string[] });
					return makeJsonResponse({ ok: true, seq: 1 }, 200);
				}
				return makeJsonResponse({ ok: true, replies: [] }, 200);
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

			act(() => root.render(<><ChatPane store={store} issueId={null} messages={[]} undoWindowMs={0}
				fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));

			// q1.txt fails 503
			selectFiles(container, [new File(["one"], "q1.txt", { type: "text/plain" })]);
			await flush();
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(1);

			// q2.txt succeeds 200 — must NOT wipe q1.txt's failed upload row
			selectFiles(container, [new File(["two"], "q2.txt", { type: "text/plain" })]);
			await flush();
			expect(readDraftAttachments(draftKeyForThread("main")).map((a) => a.name)).toEqual(["q2.txt"]);
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(1);
			expect(container.querySelector("[data-composer-error]")?.textContent).toContain("q1.txt");

			// Unresolved q1.txt failure blocks silently sending only q2.txt
			const sendBtn = container.querySelector<HTMLButtonElement>("[data-chat-send]")!;
			expect(sendBtn.disabled).toBe(true);
			act(() => sendBtn.click());
			await flush();
			expect(sayBodies).toHaveLength(0);
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(1);
			expect(container.querySelector("[data-composer-error]")?.textContent).toContain("q1.txt");

			// Retrying q1.txt now succeeds, clears the error row, and unlocks sending both files together
			failQ1 = false;
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
			await flush();
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(0);
			expect(readDraftAttachments(draftKeyForThread("main")).map((a) => a.name)).toEqual(["q1.txt", "q2.txt"]);
			expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			await flush();
			expect(sayBodies).toHaveLength(1);
			expect(sayBodies[0]!.files).toEqual(["/api/files/f-q1.txt", "/api/files/f-q2.txt"]);
		});

		it("preserves per-file errors for a multi-file batch and allows dismissing one while retrying the other",
			async () => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap());

			let failQ1 = true;
			const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url === "/api/files") {
					const headers = init?.headers as Record<string, string> | undefined;
					const name = decodeURIComponent(headers?.["X-File-Name"] ?? headers?.["x-file-name"] ?? "");
					if (name === "huge.bin") return makeJsonResponse({ error: "too_large", details: { maxBytes: 25 *
						1024 * 1024 } }, 413);
					if (name === "q1.txt" && failQ1) return makeJsonResponse({ error: "service_unavailable" }, 503);
					return makeJsonResponse({ id: "f-q1", url: "/api/files/f-q1", name }, 200);
				}
				return makeJsonResponse({ ok: true, replies: [] }, 200);
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

			act(() => root.render(<><ChatPane store={store} issueId={null} messages={[]} undoWindowMs={0}
				fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));

			selectFiles(container, [
				new File(["one"], "q1.txt", { type: "text/plain" }),
				new File(["huge"], "huge.bin", { type: "application/octet-stream" }),
			]);
			await flush();

			const rows = [...container.querySelectorAll<HTMLElement>("[data-composer-error]")];
			expect(rows).toHaveLength(2);
			const hugeRow = rows.find((r) => r.textContent?.includes("huge.bin"))!;
			const q1Row = rows.find((r) => r.textContent?.includes("q1.txt"))!;
			expect(hugeRow.textContent).toContain("文件超出服务端上限，请重试");
			expect(q1Row.textContent).toContain("q1.txt：附件上传失败（网络或服务异常），请点击重试");

			// Dismiss huge.bin only; q1.txt remains retryable
			act(() => hugeRow.querySelector<HTMLButtonElement>('[aria-label="移除此重试记录"]')!.click());
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(1);
			expect(container.querySelector("[data-composer-error]")?.textContent).toContain("q1.txt");

			// Retry q1.txt -> succeeds
			failQ1 = false;
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
			await flush();
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(0);
			expect(readDraftAttachments(draftKeyForThread("main")).map((a) => a.name)).toEqual(["q1.txt"]);
		});

		it(
			"preserves failed uploads across thread switches and remounts without leaking across drafts, " +
				"including repeated retry failure",
			async () => {
			const store = new SyncStore();
			const issue = makeIssue({ id: "I100", title: "其他工单" });
			store.hydrate(makeBootstrap({ openIssues: [issue] }));

			let attempts = 0;
			const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				if (String(input) === "/api/files") {
					attempts += 1;
					const headers = init?.headers as Record<string, string> | undefined;
					const name = decodeURIComponent(headers?.["X-File-Name"] ?? headers?.["x-file-name"] ?? "");
					if (attempts <= 2) return makeJsonResponse({ error: "service_unavailable" }, 503);
					return makeJsonResponse({ id: "f-q1", url: "/api/files/f-q1", name }, 200);
				}
				return makeJsonResponse({ ok: true, replies: [] }, 200);
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

			const renderView = (view: "main" | "issue") => act(() => {
				root.render(
					<>
						<ToastHost />
						{view === "main"
							? <ChatPane key="main" store={store} issueId={null} messages={[]} undoWindowMs={0}
								fetchImpl={fetchMock as unknown as typeof fetch} />
							: <ChatPane key="issue" store={store} selectedIssue={issue} issueId="I100" messages={[]}
								undoWindowMs={0} fetchImpl={fetchMock as unknown as typeof fetch} />}
					</>,
				);
			});

			renderView("main");
			selectFiles(container, [new File(["one"], "q1.txt", { type: "text/plain" })]);
			await flush();
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(1);

			// Switch to I100: zero leak
			renderView("issue");
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(0);

			// Return to main: q1.txt failure is still preserved
			renderView("main");
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(1);
			expect(container.querySelector("[data-composer-error]")?.textContent).toContain("q1.txt");

			// First retry fails again -> stays retryable
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
			await flush();
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(1);
			expect(container.querySelector("[data-composer-error]")?.textContent).toContain("q1.txt");

			// Second retry succeeds -> attaches cleanly
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
			await flush();
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(0);
			expect(readDraftAttachments(draftKeyForThread("main")).map((a) => a.name)).toEqual(["q1.txt"]);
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
