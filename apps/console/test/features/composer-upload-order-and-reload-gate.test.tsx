// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDraftAttachments, readDraftAttachments, resetWorkspaceDrafts } from "@/core/state/draft-attachments.ts";
import { lookupCropSourceFile } from "@/core/state/crop-origin.ts";
import { clearLocalBlobCache, resolveLocalBlobUrl } from "@/core/state/local-blob-cache.ts";
import { MarkdownImageLightbox } from "@/ui/markdown/AttachmentPreview.tsx";
import { cancelAllUploads } from "@/core/state/draft-uploads.ts";
import { clearDraft, draftKeyForIssue, draftKeyForThread, readDraft } from "@/core/state/drafts.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { makeBootstrap, makeIssue } from "../helpers/fixtures.ts";

describe("Attachment slot ordering across upload retries", () => {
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

	describe("retrying a failed attachment upload preserves original slot order", () => {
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
			clearLocalBlobCache();
			vi.unstubAllGlobals();
			clearDraft(draftKeyForIssue("I100"));
			clearDraft(draftKeyForThread("main"));
			clearDraftAttachments(draftKeyForIssue("I100"));
			clearDraftAttachments(draftKeyForThread("main"));
			localStorage.clear();
			vi.restoreAllMocks();
		});

		it("caps concurrent images across selections, cancels queued and active slots and preserves selection order", async () => {
			const started: string[] = [], finish = new Map<string, () => void>();
			const store = new SyncStore(), revoke = vi.fn();
			store.hydrate(makeBootstrap({}));
			vi.stubGlobal("URL", class extends URL {
				static override createObjectURL(file: File) { return "blob:" + file.name; }
				static override revokeObjectURL = revoke;
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
				if (url !== "/api/images") return Response.json({});
				const { name } = init!.body as File;
				started.push(name);
				return new Promise<Response>(resolve => finish.set(name, () => resolve(Response.json({ url: "/api/images/" + name }))));
			});
			act(() => root.render(<ChatPane store={store} messages={[]} />));
			const files = Array.from({ length: 6 }, (_, i) => new File(["image"], i + ".png", { type: "image/png" }));
			selectFiles(container, files.slice(0, 5));
			pasteFile(container.querySelector("textarea")!, files[5]!);
			await flush();
			expect(started).toEqual(["0.png", "1.png", "2.png"]);
			expect([...container.querySelectorAll<HTMLImageElement>("[data-composer-attachment] img")].map(el => el.src))
				.toEqual(files.map(file => "blob:" + file.name));
			const remove = (name: string) => act(() => container.querySelector<HTMLButtonElement>(`button[aria-label="移除附件 ${name}"]`)!.click());
			remove("3.png");
			remove("1.png");
			await flush();
			expect(revoke).toHaveBeenCalledWith("blob:3.png");
			expect(revoke).toHaveBeenCalledWith("blob:1.png");
			expect(started).toEqual(["0.png", "1.png", "2.png", "4.png"]);
			finish.get("4.png")!();
			await flush();
			expect(started.at(-1)).toBe("5.png");
			expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);
			for (const i of [5, 2, 0]) { finish.get(i + ".png")!(); await flush(); }
			expect(readDraftAttachments(draftKeyForThread()).map(a => a.name)).toEqual(["0.png", "2.png", "4.png", "5.png"]);
			expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);
		});

		it.each([false, true])("preserves the original thumbnail and crop source while the lightbox shows the posted image (%s)", async normalized => {
			const store = new SyncStore(), revoke = vi.fn(), blobs: File[] = [];
			store.hydrate(makeBootstrap({}));
			vi.stubGlobal("URL", class extends URL {
				static override createObjectURL(file: File) { return "blob:" + location.origin + "/" + blobs.push(file); }
				static override revokeObjectURL = revoke;
			});
			vi.stubGlobal("createImageBitmap", async () => ({ width: 4096, height: 2048, close: vi.fn() }));
			vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
			vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(cb => cb(new Blob(["webp"], { type: "image/webp" })));
			const url = "/api/images/" + (normalized ? "e" : "f").repeat(64), size = normalized ? 3 : 4;
			let posted: File | undefined;
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				if (input !== "/api/images") return Response.json({});
				posted = init!.body as File;
				return Response.json({ url, mime: "image/webp", size });
			});
			act(() => root.render(<ChatPane store={store} messages={[]} />));
			const original = new File(["original"], "shot.png", { type: "image/png" });
			selectFiles(container, [original]);
			const chip = () => container.querySelector<HTMLImageElement>("[data-composer-attachment] img")!;
			expect(chip().getAttribute("src")).toBe(`blob:${location.origin}/1`);
			await act(async () => vi.dynamicImportSettled());
			await flush();
			expect(posted?.name).toBe("shot.webp");
			expect(readDraftAttachments(draftKeyForThread())[0]).toMatchObject({ url, name: "shot.webp", mime: "image/webp", size });
			expect(revoke).not.toHaveBeenCalledWith(`blob:${location.origin}/1`);
			const src = normalized ? url : `blob:${location.origin}/2`;
			expect(resolveLocalBlobUrl(url)).toBe(src);
			expect(chip().getAttribute("src")).toBe(`blob:${location.origin}/1`);
			if (!normalized) expect(blobs[1]).toBe(posted);
			expect(lookupCropSourceFile(url)).toBe(original);
			act(() => root.render(<MarkdownImageLightbox src={url} alt="shot" inAnchor={false} />));
			act(() => container.querySelector<HTMLButtonElement>("[data-md-image-trigger]")!.click());
			expect(document.querySelector("[data-lightbox-img]")?.getAttribute("src")).toBe(src);
		});

		it.each([null, "I100"])(
			"preserves red-before-blue order in thumbnails, draft storage, Markdown, and images[] when " +
				"first image in a multi-select batch fails 503 and is retried (%s)",
				async (issueId) => {
			const store = new SyncStore();
			const issue = issueId ? makeIssue({ id: issueId, title: "改前改后对比" }) : null;
			store.hydrate(makeBootstrap({ openIssues: issue ? [issue] : [] }));

			const sayBodies: Array<{ text: string; images?: string[] }> = [];
			let redAttempts = 0;
			let resolveRedRetry: ((res: Response) => void) | null = null;

			const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url === "/api/images") {
					const file = init?.body as File;
					if (file.name === "before-red.png") {
						redAttempts += 1;
						if (redAttempts === 1) return makeJsonResponse({ error: "service_unavailable" }, 503);
						return new Promise<Response>((resolve) => { resolveRedRetry = resolve; });
					}
					return makeJsonResponse({ url: "/api/images/after-blue" }, 200);
				}
				if (url === "/api/say" || url === `/api/issues/${issueId}/say`) {
					sayBodies.push(JSON.parse(String(init?.body ?? "{}")) as { text: string; images?: string[] });
					return makeJsonResponse({ ok: true, seq: 1 }, 200);
				}
				return makeJsonResponse({ ok: true, replies: [] }, 200);
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

			act(() => root.render(<><ChatPane store={store} selectedIssue={issue} issueId={issueId}
				messages={[]} undoWindowMs={0} fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));

			const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
			act(() => setTextareaValue(textarea, "第一张改前，第二张改后"));
			selectFiles(container, [
				new File(["red"], "before-red.png", { type: "image/png" }),
				new File(["blue"], "after-blue.png", { type: "image/png" }),
			]);
			await flush();

			const key = issueId ? draftKeyForIssue(issueId) : draftKeyForThread("main");
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(1);
			expect(container.querySelector("[data-composer-error]")?.textContent).toContain("before-red.png");
			expect(readDraftAttachments(key).map((a) => a.url)).toEqual(["/api/images/after-blue"]);

			// Click retry on before-red.png: even while retrying, its chip occupies slot 0 before after-blue.png
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
			await flush();
			expect(resolveRedRetry).not.toBeNull();
			expect(chipNames(container)).toEqual(["before-red.png", "after-blue.png"]);

			// Complete retry -> persisted & rendered order must stay [before-red, after-blue]
			resolveRedRetry!(makeJsonResponse({ url: "/api/images/before-red" }, 200));
			await flush();
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(0);
			expect(chipNames(container)).toEqual(["before-red.png", "after-blue.png"]);
			expect(readDraftAttachments(key).map((a) => a.url)).toEqual(["/api/images/before-red", "/api/images/after-blue"]);

			// Send -> Markdown & images[] must both preserve before-red before after-blue
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			await flush();
			expect(sayBodies).toHaveLength(1);
			expect(sayBodies[0]!.images).toEqual(["/api/images/before-red", "/api/images/after-blue"]);
			expect(sayBodies[0]!.text).toBe(
				"第一张改前，第二张改后\n\n![before-red.png](/api/images/before-red)\n![after-blue.png](/api/images/after-blue)");
		});

		it("preserves order across consecutive non-overlapping pastes, thread switch/remount, and repeated retry failure",
			async () => {
			const store = new SyncStore();
			const issue = makeIssue({ id: "I100", title: "其他工单" });
			store.hydrate(makeBootstrap({ openIssues: [issue] }));

			const sayBodies: Array<{ text: string; images?: string[] }> = [];
			let redAttempts = 0;

			const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url === "/api/images") {
					const file = init?.body as File;
					if (file.name === "before.png") {
						redAttempts += 1;
						if (redAttempts <= 2) return makeJsonResponse({ error: "service_unavailable" }, 503);
						return makeJsonResponse({ url: "/api/images/before" }, 200);
					}
					return makeJsonResponse({ url: "/api/images/after" }, 200);
				}
				if (url === "/api/say") {
					sayBodies.push(JSON.parse(String(init?.body ?? "{}")) as { text: string; images?: string[] });
					return makeJsonResponse({ ok: true, seq: 1 }, 200);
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
			const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
			act(() => setTextareaValue(textarea, "改前改后"));

			// Paste 1 fails completely before Paste 2 begins
			pasteFile(textarea, new File(["red"], "before.png", { type: "image/png" }));
			await flush();
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(1);

			// Paste 2 succeeds
			pasteFile(textarea, new File(["blue"], "after.png", { type: "image/png" }));
			await flush();
			expect(readDraftAttachments(draftKeyForThread("main")).map((a) => a.url)).toEqual(["/api/images/after"]);

			// Switch away to I100 and return to main
			renderView("issue");
			renderView("main");
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(1);

			// First retry fails again (503) — must still keep original slot
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
			await flush();
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(1);

			// Second retry succeeds -> [before, after]
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
			await flush();
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(0);
			expect(readDraftAttachments(draftKeyForThread("main")).map((a) => a.url)).toEqual([
				"/api/images/before", "/api/images/after"]);

			act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			await flush();
			expect(sayBodies[0]!.images).toEqual(["/api/images/before", "/api/images/after"]);
			expect(sayBodies[0]!.text).toBe("改前改后\n\n![before.png](/api/images/before)\n![after.png](/api/images/after)");
		});

		it(
			"preserves original order when both uploads fail and the second is retried first, and when " +
				"the middle of three fails",
			async () => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap());

			let shouldFail = true;
			let failMiddle = true;
			const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				if (String(input) === "/api/images") {
					const file = init?.body as File;
					if (file.name.startsWith("pair-") && shouldFail) return makeJsonResponse({ error: "service_unavailable" }, 503);
					if (file.name === "mid.png" && failMiddle) return makeJsonResponse({ error: "service_unavailable" }, 503);
					return makeJsonResponse({ url: `/api/images/${file.name.replace(".png", "")}` }, 200);
				}
				return makeJsonResponse({ ok: true, replies: [] }, 200);
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

			act(() => root.render(<><ChatPane store={store} issueId={null} messages={[]} undoWindowMs={0}
				fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));

			// Case 1: Both fail, retry pair-2 first, then pair-1
			selectFiles(container, [
				new File(["1"], "pair-1.png", { type: "image/png" }),
				new File(["2"], "pair-2.png", { type: "image/png" }),
			]);
			await flush();
			const rows = [...container.querySelectorAll<HTMLElement>("[data-composer-error]")];
			expect(rows).toHaveLength(2);

			shouldFail = false;
			const secondRow = rows.find((r) => r.textContent?.includes("pair-2.png"))!;
			act(() => secondRow.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
			await flush();
			const firstRow = container.querySelector<HTMLElement>("[data-composer-error]")!;
			expect(firstRow.textContent).toContain("pair-1.png");
			act(() => firstRow.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
			await flush();

			const key = draftKeyForThread("main");
			expect(readDraftAttachments(key).map((a) => a.name)).toEqual(["pair-1.png", "pair-2.png"]);

			// Clear and test Case 2: [first, mid (fails), last] -> retry mid -> [first, mid, last]
			act(() => clearDraftAttachments(key));
			selectFiles(container, [
				new File(["a"], "first.png", { type: "image/png" }),
				new File(["b"], "mid.png", { type: "image/png" }),
				new File(["c"], "last.png", { type: "image/png" }),
			]);
			await flush();
			expect(readDraftAttachments(key).map((a) => a.name)).toEqual(["first.png", "last.png"]);

			failMiddle = false;
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
			await flush();
			expect(readDraftAttachments(key).map((a) => a.name)).toEqual(["first.png", "mid.png", "last.png"]);
		});

		it(
			"preserves order when first overlapping paste fails and is retried while second is still " +
				"uploading, and cleans up slots on dismiss",
			async () => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap());

			const pending: Array<{ name: string; resolve: (res: Response) => void }> = [];
			const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				if (String(input) === "/api/images") {
					const file = init?.body as File;
					return new Promise<Response>((resolve) => pending.push({ name: file.name, resolve }));
				}
				return makeJsonResponse({ ok: true, replies: [] }, 200);
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

			act(() => root.render(<><ChatPane store={store} issueId={null} messages={[]} undoWindowMs={0}
				fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));

			const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
			pasteFile(textarea, new File(["r"], "red.png", { type: "image/png" }));
			pasteFile(textarea, new File(["b"], "blue.png", { type: "image/png" }));
			expect(pending.map((p) => p.name)).toEqual(["red.png", "blue.png"]);

			// red fails while blue is still uploading
			pending[0]!.resolve(makeJsonResponse({ error: "service_unavailable" }, 503));
			await flush();
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(1);

			// Retry red while blue is still in flight; blue finishes before red's retry finishes
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
			await flush();
			expect(pending.map((p) => p.name)).toEqual(["red.png", "blue.png", "red.png"]);
			expect(chipNames(container)).toEqual(["red.png", "blue.png"]);

			pending[1]!.resolve(makeJsonResponse({ url: "/api/images/blue" }, 200));
			await flush();
			expect(chipNames(container)).toEqual(["red.png", "blue.png"]);

			pending[2]!.resolve(makeJsonResponse({ url: "/api/images/red" }, 200));
			await flush();
			const key = draftKeyForThread("main");
			expect(readDraftAttachments(key).map((a) => a.url)).toEqual(["/api/images/red", "/api/images/blue"]);

			// Dismissing a later failed upload releases cleanly and does not disrupt subsequent uploads
			pasteFile(textarea, new File(["x"], "drop.png", { type: "image/png" }));
			pending[3]!.resolve(makeJsonResponse({ error: "service_unavailable" }, 503));
			await flush();
			act(() => container.querySelector<HTMLButtonElement>('[aria-label="移除此重试记录"]')!.click());
			await flush();
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(0);
			expect(readDraftAttachments(key).map((a) => a.url)).toEqual(["/api/images/red", "/api/images/blue"]);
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

describe("Failed upload persistence and send gate across reload", () => {
	const okJson = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

	async function flush(turns = 8): Promise<void> {
		for (let i = 0; i < turns; i++) await act(async () => { await Promise.resolve(); });
	}

	function setDraftText(container: HTMLElement, value: string): void {
		const ta = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(ta, value);
			ta.dispatchEvent(new Event("input", { bubbles: true }));
		});
	}

	function pickFiles(container: HTMLElement, files: File[]): void {
		const input = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
		Object.defineProperty(input, "files", { value: files, configurable: true });
		act(() => input.dispatchEvent(new Event("change", { bubbles: true })));
	}

	describe("failed and interrupted attachment uploads survive page reload and gate Send", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			localStorage.clear();
			resetWorkspaceDrafts(true);
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			cancelAllUploads();
			clearLocalBlobCache();
			vi.unstubAllGlobals();
			clearDraft(draftKeyForIssue("I5373"));
			clearDraft(draftKeyForThread("main"));
			clearDraftAttachments(draftKeyForIssue("I5373"));
			clearDraftAttachments(draftKeyForThread("main"));
			localStorage.clear();
			vi.restoreAllMocks();
		});

		it.each([null, "I5373"])(
			"persists HTTP 500 failed upload metadata across reload, blocks Send, and unlocks after re-select (%s)",
				async (issueId) => {
			const issue = issueId ? makeIssue({ id: issueId, title: "附件刷新门禁" }) : null;
			const key = issueId ? draftKeyForIssue(issueId) : draftKeyForThread("main");
			const sayBodies: Array<{ text: string; files?: string[] }> = [];
			let failUploads = true;

			const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url === "/api/files") {
					const headers = init?.headers as Record<string, string> | undefined;
					const name = decodeURIComponent(headers?.["X-File-Name"] ?? headers?.["x-file-name"] ?? "");
					if (failUploads) return okJson({ error: "internal_server_error" }, 500);
					return okJson({ id: `f-${name}`, url: `/api/files/f-${name}`, name }, 200);
				}
				if (url === "/api/say" || url === `/api/issues/${issueId}/say`) {
					sayBodies.push(JSON.parse(String(init?.body ?? "{}")) as { text: string; files?: string[] });
					return okJson({ ok: true, seq: 1 }, 200);
				}
				return okJson({ ok: true, replies: [] }, 200);
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

			const mountFresh = () => {
				const store = new SyncStore();
				store.hydrate(makeBootstrap({ openIssues: issue ? [issue] : [] }));
				act(() => root.render(<><ChatPane store={store} selectedIssue={issue} issueId={issueId}
					messages={[]} undoWindowMs={0} fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));
			};

			mountFresh();
			setDraftText(container, "请核对崩溃日志");
			pickFiles(container, [new File(["x".repeat(4096)], "crash.log", { type: "text/plain" })]);
			await flush();

			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(1);
			expect(container.querySelector("[data-upload-send-blocked]")).not.toBeNull();
			expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(true);

			// Simulate full browser page reload (new React root + new SyncStore, localStorage preserved)
			act(() => root.unmount());
			root = createRoot(container);
			mountFresh();
			await flush();

			// Draft text AND failed upload warning row survive; Send remains strictly gated
			expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("请核对崩溃日志");
			expect(readDraft(key)).toBe("请核对崩溃日志");
			const reloadedRow = container.querySelector<HTMLElement>("[data-composer-error]");
			expect(reloadedRow).not.toBeNull();
			expect(reloadedRow?.textContent).toContain("crash.log");
			expect(reloadedRow?.textContent).toContain("文件 · 4 KB");
			expect(reloadedRow?.textContent).toContain("重新选择");
			expect(container.querySelector("[data-upload-send-blocked]")).not.toBeNull();

			const sendBtn = container.querySelector<HTMLButtonElement>("[data-chat-send]")!;
			expect(sendBtn.disabled).toBe(true);
			act(() => sendBtn.click());
			act(() => {
				container.querySelector<HTMLTextAreaElement>("textarea")!.dispatchEvent(
					new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
				);
			});
			await flush();
			expect(sayBodies).toHaveLength(0);

			// Re-select replacement file after service recovers -> clears failed row & unlocks Send
			failUploads = false;
			const reselectBtn = reloadedRow!.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!;
			expect(reselectBtn.textContent).toContain("重新选择");
			act(() => reselectBtn.click());
			pickFiles(container, [new File(["fixed log"], "crash-v2.log", { type: "text/plain" })]);
			await flush();

			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(0);
			expect(container.querySelector("[data-upload-send-blocked]")).toBeNull();
			expect(readDraftAttachments(key).map((a) => a.name)).toEqual(["crash-v2.log"]);
			expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);

			// Send succeeds with both text and replaced attachment, and leaves zero persisted failed upload metadata
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			await flush();
			expect(sayBodies).toHaveLength(1);
			expect(sayBodies[0]!.text).toContain("请核对崩溃日志");
			expect(sayBodies[0]!.files).toEqual(["/api/files/f-crash-v2.log"]);
			expect(Object.keys(localStorage).filter((k) => k.startsWith("leaf:draft-retry:upload:"))).toEqual([]);

			// Reloading again must not resurrect the resolved failed upload
			act(() => root.unmount());
			root = createRoot(container);
			mountFresh();
			await flush();
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(0);
		});

		it("unlocks Send cleanly when explicitly dismissing a reloaded failed image upload and keeps isolation across scopes",
			async () => {
			const issue = makeIssue({ id: "I5373", title: "图片失败移除" });
			const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url === "/api/images") return okJson({ error: "server_error" }, 500);
				if (url === "/api/files") {
					const headers = init?.headers as Record<string, string> | undefined;
					const name = decodeURIComponent(headers?.["X-File-Name"] ?? headers?.["x-file-name"] ?? "");
					return okJson({ id: `f-${name}`, url: `/api/files/f-${name}`, name }, 200);
				}
				return okJson({ ok: true, replies: [] }, 200);
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

			const renderScope = (issueId: string | null) => {
				const store = new SyncStore();
				store.hydrate(makeBootstrap({ openIssues: [issue] }));
				act(() => root.render(<><ChatPane store={store} selectedIssue={issueId ? issue : null}
					issueId={issueId} messages={[]} undoWindowMs={0}
						fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));
			};

			renderScope("I5373");
			setDraftText(container, "附带截图与文档");
			pickFiles(container, [
				new File(["ok"], "ok.txt", { type: "text/plain" }),
				new File(["p".repeat(2048)], "broken.png", { type: "image/png" }),
			]);
			await flush();
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(1);
			expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(true);

			// Reload into main thread -> zero leak from
			act(() => root.unmount());
			root = createRoot(container);
			renderScope(null);
			await flush();
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(0);
			setDraftText(container, "主对话正常草稿");
			expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);

			// Reload into -> ok.txt chip + broken.png failed row survive, Send still blocked
			act(() => root.unmount());
			root = createRoot(container);
			renderScope("I5373");
			await flush();
			expect(readDraftAttachments(draftKeyForIssue("I5373")).map((a) => a.name)).toEqual(["ok.txt"]);
			const row = container.querySelector<HTMLElement>("[data-composer-error]")!;
			expect(row.textContent).toContain("broken.png");
			expect(row.textContent).toContain("图片 · 2 KB");
			expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(true);

			// Explicitly dismiss broken.png -> removes persisted entry and unlocks Send
			act(() => row.querySelector<HTMLButtonElement>('[aria-label="移除此重试记录"]')!.click());
			await flush();
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(0);
			expect(container.querySelector("[data-upload-send-blocked]")).toBeNull();
			expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);
			expect(Object.keys(localStorage).filter((k) => k.startsWith("leaf:draft-retry:upload:"))).toEqual([]);

			// Reloading again keeps ok.txt + text and does not resurrect broken.png
			act(() => root.unmount());
			root = createRoot(container);
			renderScope("I5373");
			await flush();
			expect(container.querySelectorAll("[data-composer-error]")).toHaveLength(0);
			expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("附带截图与文档");
			expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);
		});

		it("persists an in-flight upload interrupted by page reload (beforeunload/pagehide) and gates Send", async () => {
			const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
				if (String(input) === "/api/files") {
					return new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
					});
				}
				return Promise.resolve(okJson({ ok: true, replies: [] }, 200));
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

			const mountMain = () => {
				const store = new SyncStore();
				store.hydrate(makeBootstrap());
				act(() => root.render(<><ChatPane store={store} issueId={null} messages={[]} undoWindowMs={0}
					fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));
			};

			mountMain();
			setDraftText(container, "上传中断测试");
			pickFiles(container, [new File(["slow"], "slow.bin", { type: "application/octet-stream" })]);
			await flush(2);

			act(() => {
				window.dispatchEvent(new Event("beforeunload"));
				window.dispatchEvent(new Event("pagehide"));
			});
			await flush();

			// Full page reload restores the interrupted attachment warning and keeps Send disabled
			act(() => root.unmount());
			root = createRoot(container);
			mountMain();
			await flush();

			expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("上传中断测试");
			const row = container.querySelector<HTMLElement>("[data-composer-error]");
			expect(row).not.toBeNull();
			expect(row?.textContent).toContain("slow.bin");
			expect(row?.textContent).toContain("中断");
			expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(true);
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
