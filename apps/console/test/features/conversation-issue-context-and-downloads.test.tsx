// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import type { BootstrapResponse, WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import { draftKeyForIssue, draftKeyForThread, readDraft } from "@/core/state/drafts.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { handleDesktopDownload } from "@/data/download.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ConversationsPage } from "@/features/conversations/ConversationsPage.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushLazy } from "../helpers/dom.ts";

const NOW = Date.UTC(2026, 11, 22, 15, 0, 0);

function setInputValue(input: HTMLInputElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
	setter?.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

function makeIssue(id: string, title: string, extra: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return {
		id,
		title,
		state: "in_progress",
		priority: 1,
		assigneeId: "agent1",
		updatedAt: NOW - 1_000,
		hasArtifacts: true,
		artifactCount: 2,
		sources: [],
		...extra,
	};
}

function makeBootstrap(actors: WireActor[], openIssues: WireIssueSummary[]): BootstrapResponse {
	return {
		epoch: "ep-i5181",
		minSeq: 1,
		seq: 50,
		serverTime: NOW,
		build: "test",
		actors,
		openIssues,
		issueDeps: [],
		recentMessages: [],
		unreadRepliesCount: 0,
	};
}

describe("conversations linked issue context, desktop download attributes, and zero-edit rename guard", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
		Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		coldCache.clear();
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it(
		"Fix 1: preserves linked issueId in /conversations/:actorId preview (quote, tabSeen read, " +
			"standalone link) and routes ended worker HTML draft selections to linked issue with toast",
		async () => {
		window.history.replaceState(null, "", "/conversations/del-sim-ended1");
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});

		const readBodies: Array<{ url: string; body: unknown }> = [];
		const mdPath = "deliverables/I5181/report.md";
		const htmlPath = "deliverables/I5181/plan.html";
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/api/issues/I5181/read") && init?.method === "POST") {
				readBodies.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
				return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
			}
			if (url.includes("/rounds")) {
				return new Response(
					JSON.stringify({
						agent: "del-sim-ended1",
						rounds: [
							{
								id: 1,
								at: NOW - 5_000,
								reply: {
									ref: "bm-1",
									at: NOW - 5_000,
									from: "del-sim-ended1",
									text: `报告和方案已产出：\n\n![[${mdPath}]]\n\n![[${htmlPath}]]`,
								},
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.includes("/api/work-file") && url.includes("report.md")) {
				return new Response(
					JSON.stringify({ kind: "markdown", name: "report.md", path: mdPath, text: "# 走查报告\n\n关键结论文本段落。" }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.includes("/api/deliverables/") && url.includes("plan.html") && url.includes("/page")) {
				return new Response("<!doctype html><html><body><h1>方案对比</h1></body></html>", {
					status: 200,
					headers: { "content-type": "text/html; charset=utf-8" },
				});
			}
			if (url.includes("/api/agents")) {
				return new Response(JSON.stringify({ ok: true, agents: [] }), { status: 200, headers: {
					"content-type": "application/json" } });
			}
			return new Response(JSON.stringify({ ok: true, messages: [], hasMore: false }), { status: 200,
				headers: { "content-type": "application/json" } });
		});

		const issue = makeIssue("I5181", "修复三个 Console 交互问题", {
			tabSeenAt: {},
			artifactTabs: [
				{ id: "tab-md", kind: "md", label: "report.md", path: mdPath, updatedAt: NOW - 2_000 },
				{ id: "tab-html", kind: "html", label: "plan.html", path: htmlPath, updatedAt: NOW - 1_500 },
			],
		});
		syncStore.reset();
		syncStore.hydrate(
			makeBootstrap(
				[
					{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW },
					{ id: "del-sim-ended1", name: "del-sim-ended1", kind: "worker", status: "exited",
						issueId: "I5181", updatedAt: NOW - 500 },
				],
				[issue],
			),
		);
		syncStore.setAuthState({ checked: true, authenticated: true });

		act(() => {
			root.render(<><App /><ToastHost /></>);
		});

		await flushLazy(() => container.querySelector(`[data-ref-embed-card="${htmlPath}"]`) !== null);

		// 1. Inline HTML embed card in BranchConversation <MessageBody> includes &issueId=
		const inlineHtmlOpenTab = container.querySelector<HTMLAnchorElement>(
			`[data-ref-embed-card="${htmlPath}"] [data-ref-action="open-tab"]`);
		expect(inlineHtmlOpenTab).not.toBeNull();
		expect(new URL(inlineHtmlOpenTab!.href).searchParams.get("standalone")).toBe("1");
		expect(new URL(inlineHtmlOpenTab!.href).searchParams.get("issueId")).toBe("I5181");

		// 2. Previewing report.md in /conversations/:actorId restores canQuote and marks tabSeen read
		act(() => {
			container.querySelector<HTMLButtonElement>(`[data-ref-embed-card="${mdPath}"] [data-ref-action="open-pane"]`)!
				.click();
		});
		await flushLazy(() => (container.querySelector("[data-chat-artifacts-pane] [data-artifact-markdown]")
			?.textContent ?? "").includes("关键结论文本段落"));
		await flushLazy(() => readBodies.length > 0);
		expect(readBodies[0]).toEqual({
			url: "/api/issues/I5181/read",
			body: { tabSeen: { [mdPath]: NOW - 2_000 } },
		});
		// Quote hint is present because canQuote is enabled via linked issueId
		expect(container.querySelector("[data-chat-artifacts-pane] [data-artifact-actions]")?.textContent).toContain("划选");

		// 3. Previewing plan.html includes &issueId= in standalone header link, and HTML card selection writes to
		// linked issue draft (not dead actor thread) with toast
		act(() => {
			container.querySelector<HTMLButtonElement>(`[data-ref-embed-card="${htmlPath}"] [data-ref-action="open-pane"]`)!
				.click();
		});
		await flushLazy(() => container.querySelector<HTMLIFrameElement>("[data-chat-artifacts-pane] iframe") !== null);

		const paneOpenTab = container.querySelector<HTMLAnchorElement>(
			"[data-chat-artifacts-pane] [data-artifacts-open-tab]");
		expect(paneOpenTab).not.toBeNull();
		expect(new URL(paneOpenTab!.href).searchParams.get("standalone")).toBe("1");
		expect(new URL(paneOpenTab!.href).searchParams.get("issueId")).toBe("I5181");

		const iframe = container.querySelector<HTMLIFrameElement>("[data-chat-artifacts-pane] iframe")!;
		const frameWin = iframe.contentWindow as Window;
		const postSpy = vi.spyOn(frameWin, "postMessage");
		act(() => {
			iframe.dispatchEvent(new Event("load"));
		});
		const challenge = postSpy.mock.calls[0]?.[0] as { key: string; cap?: string };
		vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true, hasBeenActive: true } });
		act(() => {
			iframe.focus();
		});

		// Select an HTML card option -> writes to draftKeyForIssue(""), NOT draftKeyForThread("actor:del-sim-ended1")
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					source: frameWin,
					origin: "null",
					data: { leaf: "draft", key: challenge.key, cap: challenge.cap, id: "opt-1", mode: "toggle",
						itemId: "plan-a", text: "采用方案 A" },
				}),
			);
		});
		await flushLazy(() => readDraft(draftKeyForIssue("I5181")).includes("采用方案 A"));
		expect(readDraft(draftKeyForIssue("I5181"))).toContain("采用方案 A");
		expect(readDraft(draftKeyForThread("actor:del-sim-ended1"))).toBe("");
		expect(container.querySelector("[data-toast-host]")?.textContent).toContain("已写入关联工单 I5181 草稿");

		// Deselect option -> removes from linked issue draft and confirms removal
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					source: frameWin,
					origin: "null",
					data: { leaf: "draft", key: challenge.key, cap: challenge.cap, id: "opt-2", mode: "toggle",
						itemId: "plan-a", text: "采用方案 A" },
				}),
			);
		});
		await flushLazy(() => !readDraft(draftKeyForIssue("I5181")).includes("采用方案 A"));
		expect(readDraft(draftKeyForIssue("I5181"))).toBe("");
		expect(container.querySelector("[data-toast-host]")?.textContent).toContain("已从关联工单 I5181 草稿移除");
	});

	it("Fix 1 fallback: derives linked issueId from deliverable path deliverables//... when actor has no issueId",
		async () => {
		window.history.replaceState(null, "", "/conversations/del-sim-unbound");
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});

		const htmlPath = "deliverables/I5182/summary.html";
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/rounds")) {
				return new Response(
					JSON.stringify({
						agent: "del-sim-unbound",
						rounds: [{ id: 1, at: NOW - 1_000, reply: { ref: "bm-u1", at: NOW - 1_000, from: "del-sim-unbound",
							text: `![[${htmlPath}]]` } }],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.includes("summary.html") && url.includes("/page")) {
				return new Response("<!doctype html><html><body><h1>Unbound</h1></body></html>", { status: 200,
					headers: { "content-type": "text/html" } });
			}
			return new Response(JSON.stringify({ ok: true, agents: [], messages: [], hasMore: false }),
				{ status: 200, headers: { "content-type": "application/json" } });
		});

		syncStore.reset();
		syncStore.hydrate(
			makeBootstrap(
				[
					{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW },
					{ id: "del-sim-unbound", name: "del-sim-unbound", kind: "worker", status: "exited", updatedAt: NOW - 500 },
				],
				[makeIssue("I5182", "路径兜底测试")],
			),
		);
		syncStore.setAuthState({ checked: true, authenticated: true });

		act(() => {
			root.render(<App />);
		});
		await flushLazy(() => container.querySelector(`[data-ref-embed-card="${htmlPath}"]`) !== null);
		act(() => {
			container.querySelector<HTMLButtonElement>(`[data-ref-embed-card="${htmlPath}"] [data-ref-action="open-pane"]`)!
				.click();
		});
		await flushLazy(() => container.querySelector<HTMLAnchorElement>(
			"[data-chat-artifacts-pane] [data-artifacts-open-tab]") !== null);

		const paneOpenTab = container.querySelector<HTMLAnchorElement>(
			"[data-chat-artifacts-pane] [data-artifacts-open-tab]")!;
		expect(new URL(paneOpenTab.href).searchParams.get("issueId")).toBe("I5182");
	});

	it(
		"Fix 2: adds download attribute (no target=_blank) for non-previewable /api/files, " +
			"forced-attachment deliverable links, and hides SVG lightbox raw target=_blank",
		async () => {
		const md = [
			"[arch.svg](/api/files/f-svg-1)",
			"![diagram](/api/deliverables/deliverables%2FI5181%2Farch.svg/1/raw)",
			"![shot.png](/api/images/img-png-1)",
			"[spec.pdf](/api/files/f-pdf-1)",
			"[budget.xlsx](/api/files/f-xlsx-1)",
			"[report.docx](/api/files/f-docx-1)",
			"[archive.zip](/api/files/f-zip-1)",
			"[main.rs](/api/files/f-rs-1)",
			"[../evil.pdf](/api/files/f-evil-1)",
			"[raw-svg](/api/deliverables/deliverables%2FI5181%2Farch.svg/1/raw)",
			"[raw-xlsx](/api/deliverables/deliverables%2FI5181%2Fsheet.xlsx/1/raw)",
			"[raw-js](/api/deliverables/deliverables%2FI5181%2Fapp.js/1/raw)",
			"[safe-md](/api/deliverables/deliverables%2FI5181%2Fplan.md/1/raw)",
			"[safe-html](/api/deliverables/deliverables%2FI5181%2Fplan.html/1/page?standalone=1)",
			"[external](https://example.com/file.zip)",
			"![[deliverables/I5181/arch.svg]]",
			"![[deliverables/I5181/sheet.xlsx]]",
			"![[deliverables/I5181/app.js]]",
			"![[deliverables/I5181/plan.md]]",
		].join("\n\n");

		act(() => {
			root.render(<MarkdownView source={md} />);
		});

		// 1. Uploaded SVG lightbox omits target="_blank" 查看原图 and preserves download="arch.svg"
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-upload-href="/api/files/f-svg-1"]')!.click();
		});
		let dialog = document.querySelector<HTMLDialogElement>('[data-dialog-kind="image-lightbox"]')!;
		expect(dialog).not.toBeNull();
		expect(dialog.querySelector("[data-lightbox-original]")).toBeNull();
		const svgDl = dialog.querySelector<HTMLAnchorElement>("[data-lightbox-download]")!;
		expect(svgDl.getAttribute("href")).toBe("/api/files/f-svg-1?download=1");
		expect(svgDl.getAttribute("download")).toBe("arch.svg");
		act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click());

		// 2. Inline deliverable SVG lightbox also omits target="_blank" 查看原图 and infers .svg download filename
		const imgTriggers = [...container.querySelectorAll<HTMLButtonElement>("[data-md-image-trigger]")];
		act(() => imgTriggers[0]!.click());
		dialog = document.querySelector<HTMLDialogElement>('[data-dialog-kind="image-lightbox"]')!;
		expect(dialog.querySelector("[data-lightbox-original]")).toBeNull();
		expect(dialog.querySelector<HTMLAnchorElement>("[data-lightbox-download]")?.getAttribute(
			"download")).toBe("diagram.svg");
		act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click());

		// 3. Normal PNG lightbox still keeps 查看原图
		act(() => imgTriggers[1]!.click());
		dialog = document.querySelector<HTMLDialogElement>('[data-dialog-kind="image-lightbox"]')!;
		expect(dialog.querySelector<HTMLAnchorElement>("[data-lightbox-original]")?.getAttribute("target")).toBe("_blank");
		act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click());

		// 4. PDFs are inline-previewable, with a separate download link that has no target="_blank"
		const pdfPreview = container.querySelector<HTMLButtonElement>(
			'[data-upload-preview-trigger="pdf"][data-upload-href="/api/files/f-pdf-1"]',
		)!;
		expect(pdfPreview).not.toBeNull();
		const pdfDownload = container.querySelector<HTMLAnchorElement>(
			'a[href="/api/files/f-pdf-1?download=1"][download="spec.pdf"]',
		)!;
		expect(pdfDownload).not.toBeNull();
		expect(pdfDownload.getAttribute("target")).toBeNull();

		// 5. Non-previewable /api/files/:id links get download attribute and NO target="_blank"
		for (const [href, expectedDownload] of [
			["/api/files/f-xlsx-1", "budget.xlsx"],
			["/api/files/f-docx-1", "report.docx"],
			["/api/files/f-zip-1", "archive.zip"],
			["/api/files/f-rs-1", "main.rs"],
			["/api/files/f-evil-1", ""],
		] as const) {
			const link = container.querySelector<HTMLAnchorElement>(`a[href="${href}"]`)!;
			expect(link, href).not.toBeNull();
			expect(link.hasAttribute("download"), href).toBe(true);
			expect(link.getAttribute("download"), href).toBe(expectedDownload);
			expect(link.getAttribute("target"), href).toBeNull();
		}

		// Verify Tauri handleDesktopDownload intercepts the PDF download link cleanly
		const invoke = vi.fn().mockResolvedValue(true);
		const fetchMock = vi.fn(async () => new Response("pdf-bytes"));
		vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
		vi.stubGlobal("fetch", fetchMock);
		const clickEvent = new MouseEvent("click", { cancelable: true });
		Object.defineProperty(clickEvent, "target", { value: pdfDownload });
		await handleDesktopDownload(clickEvent);
		expect(clickEvent.defaultPrevented).toBe(true);
		expect(fetchMock).toHaveBeenCalledWith(`${location.origin}/api/files/f-pdf-1?download=1`, expect.objectContaining(
			{ mode: "same-origin" }));
		expect(invoke).toHaveBeenCalledWith("leaf_desktop_save_text_file", expect.objectContaining({
			phase: "startBinary", name: "spec.pdf" }));

		// 6. Forced-attachment inline deliverable links use download without target="_blank", while safe inline &
		// external links keep target="_blank"
		for (const [href, expectedDownload] of [
			["/api/deliverables/deliverables%2FI5181%2Farch.svg/1/raw", "arch.svg"],
			["/api/deliverables/deliverables%2FI5181%2Fsheet.xlsx/1/raw", "sheet.xlsx"],
			["/api/deliverables/deliverables%2FI5181%2Fapp.js/1/raw", "app.js"],
		] as const) {
			const link = container.querySelector<HTMLAnchorElement>(`a[href="${href}"]`)!;
			expect(link, href).not.toBeNull();
			expect(link.getAttribute("download"), href).toBe(expectedDownload);
			expect(link.getAttribute("target"), href).toBeNull();
		}
		for (const href of [
			"/api/deliverables/deliverables%2FI5181%2Fplan.md/1/raw",
			"/api/deliverables/deliverables%2FI5181%2Fplan.html/1/page?standalone=1",
			"https://example.com/file.zip",
		]) {
			const link = container.querySelector<HTMLAnchorElement>(`a[href="${href}"]`)!;
			expect(link, href).not.toBeNull();
			expect(link.getAttribute("target"), href).toBe("_blank");
			expect(link.hasAttribute("download"), href).toBe(false);
		}

		// 6. Embed cards for forced-attachment deliverables omit broken target="_blank" open-tab button
		for (const target of ["deliverables/I5181/arch.svg", "deliverables/I5181/sheet.xlsx", "deliverables/I5181/app.js"]) {
			expect(container.querySelector(`[data-ref-embed-card="${target}"] [data-ref-action="open-tab"]`), target).toBeNull();
		}
		expect(container.querySelector('[data-ref-embed-card="deliverables/I5181/plan.md"] [data-ref-action="open-tab"]'))
			.not.toBeNull();
	});

	it(
		"Fix 3: prevents zero-edit blur PATCH in both BranchConversation header and ConversationsPage " +
			"sidebar, and resets clear/Escape to display title",
		async () => {
		const patchCalls: Array<{ url: string; body: unknown }> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (init?.method === "PATCH") {
					patchCalls.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
					return new Response(JSON.stringify({ ok: true }), { status: 200, headers: {
						"content-type": "application/json" } });
				}
				if (url.includes("/rounds")) return new Response(JSON.stringify({ rounds: [] }), { status: 200,
					headers: { "content-type": "application/json" } });
				return new Response(JSON.stringify({ ok: true, agents: [] }), { status: 200, headers: {
					"content-type": "application/json" } });
			}),
		);

		const actor: WireActor = {
			id: "del-sim-a1b2c3d4",
			name: "del-sim-a1b2c3d4",
			kind: "worker",
			status: "running",
			issueId: "I5181",
			updatedAt: NOW - 1_000,
			meta: { role: "Console 交互走查" },
		};
		const issue = makeIssue("I5181", "工单标题");
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap(
				[{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW }, actor],
				[issue],
			),
		);

		// Part A: BranchConversation header rename
		const onRenameActor = vi.fn(async () => undefined);
		act(() => {
			root.render(<BranchConversation actor={actor} issues={[issue]} onRenameActor={onRenameActor}
				store={store} liveLane={new LiveLaneStore()} />);
		});

		// Zero-edit blur -> no rename call
		act(() => container.querySelector<HTMLButtonElement>('[data-branch-rename-trigger="del-sim-a1b2c3d4"]')!.click());
		let headerInput = container.querySelector<HTMLInputElement>("[data-branch-rename-input]")!;
		expect(headerInput.value).toBe("Console 交互走查");
		await act(async () => {
			headerInput.blur();
			await Promise.resolve();
		});
		expect(onRenameActor).not.toHaveBeenCalled();
		expect(container.querySelector("[data-branch-rename-input]")).toBeNull();

		// Clear input + blur -> no rename call, resets to display title (NOT raw internal ID)
		act(() => container.querySelector<HTMLButtonElement>('[data-branch-rename-trigger="del-sim-a1b2c3d4"]')!.click());
		headerInput = container.querySelector<HTMLInputElement>("[data-branch-rename-input]")!;
		act(() => setInputValue(headerInput, "   "));
		await act(async () => {
			headerInput.blur();
			await Promise.resolve();
		});
		expect(onRenameActor).not.toHaveBeenCalled();
		act(() => container.querySelector<HTMLButtonElement>('[data-branch-rename-trigger="del-sim-a1b2c3d4"]')!.click());
		headerInput = container.querySelector<HTMLInputElement>("[data-branch-rename-input]")!;
		expect(headerInput.value).toBe("Console 交互走查");

		// Edit + Escape -> no rename call, resets to display title (NOT raw internal ID)
		act(() => setInputValue(headerInput, "临时标题"));
		act(() => {
			headerInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		expect(onRenameActor).not.toHaveBeenCalled();
		act(() => container.querySelector<HTMLButtonElement>('[data-branch-rename-trigger="del-sim-a1b2c3d4"]')!.click());
		headerInput = container.querySelector<HTMLInputElement>("[data-branch-rename-input]")!;
		expect(headerInput.value).toBe("Console 交互走查");

		// Real edit + Enter -> calls onRenameActor once
		act(() => setInputValue(headerInput, "自定义新名称"));
		await act(async () => {
			headerInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
			await Promise.resolve();
		});
		expect(onRenameActor).toHaveBeenCalledTimes(1);
		expect(onRenameActor).toHaveBeenCalledWith("del-sim-a1b2c3d4", "自定义新名称");

		// Part B: ConversationsPage sidebar tree rename + integrated BranchConversation rename
		window.localStorage.setItem("leaf.chat.treeOpen", "true");
		act(() => {
			root.render(
				<>
					<ConversationsPage
						actorId="del-sim-a1b2c3d4"
						store={store}
						onSelectActor={() => {}}
						onOpenIssue={() => {}}
						renderConversation={(ctx) => (
							<BranchConversation actor={ctx.actor} issues={ctx.issues} onRenameActor={ctx.onRenameActor}
								store={store} liveLane={new LiveLaneStore()} />
						)}
					/>
					<ToastHost />
				</>,
			);
		});
		await flushLazy(() => container.querySelector('[data-rename-actor="del-sim-a1b2c3d4"]') !== null);

		// Sidebar zero-edit blur -> ZERO PATCH, ZERO toast
		act(() => container.querySelector<HTMLButtonElement>('[data-rename-actor="del-sim-a1b2c3d4"]')!.click());
		let treeInput = container.querySelector<HTMLInputElement>('[data-actor-rename-input="del-sim-a1b2c3d4"]')!;
		expect(treeInput.value).toBe("Console 交互走查");
		await act(async () => {
			treeInput.blur();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(patchCalls).toHaveLength(0);
		expect(container.querySelector("[data-toast-host]")?.textContent ?? "").not.toContain("已重命名为");

		// Sidebar Escape after edit -> ZERO PATCH, ZERO toast
		act(() => container.querySelector<HTMLButtonElement>('[data-rename-actor="del-sim-a1b2c3d4"]')!.click());
		treeInput = container.querySelector<HTMLInputElement>('[data-actor-rename-input="del-sim-a1b2c3d4"]')!;
		act(() => setInputValue(treeInput, "放弃修改"));
		act(() => {
			treeInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		expect(patchCalls).toHaveLength(0);

		// Sidebar real edit + blur -> fires single PATCH and shows toast
		act(() => container.querySelector<HTMLButtonElement>('[data-rename-actor="del-sim-a1b2c3d4"]')!.click());
		treeInput = container.querySelector<HTMLInputElement>('[data-actor-rename-input="del-sim-a1b2c3d4"]')!;
		act(() => setInputValue(treeInput, "正式自定义名称"));
		await act(async () => {
			treeInput.blur();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(patchCalls).toEqual([{ url: "/api/agents/del-sim-a1b2c3d4", body: { name: "正式自定义名称" } }]);
		expect(container.querySelector("[data-toast-host]")?.textContent).toContain("已重命名为「正式自定义名称」");
	});
});
