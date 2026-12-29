// @vitest-environment jsdom
import type { BootstrapResponse, WireActor, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { writeDraftQuote } from "@/core/state/draft-attachments.ts";
import { localUploads } from "@/core/state/draft-uploads.ts";
import { draftKeyForThread } from "@/core/state/drafts.ts";
import { clearAuthRequiredHandler, setAuthRequiredHandler } from "@/data/api.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { readUi } from "@/core/state/ui-prefs.ts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes } from "../helpers/fixtures.ts";
import { flushUntil } from "../helpers/dom.ts";
import { loadConsoleCss, loadConsoleIndexBootScript, mediaStyleRules, mountStylesheet } from "../helpers/cssom.ts";

const NOW = Date.UTC(2026, 11, 19, 10, 0, 0);

function makeIssue(id: string, title: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return { id, title, state: "open", status: "doing", priority: 1, updatedAt: NOW - 1000,
		hasArtifacts: false, artifactCount: 0, sources: [], ...overrides };
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return {
		epoch: "ep-i4052", minSeq: 1, seq: 100, serverTime: NOW, build: "test", unreadCutoverAt: NOW - 3_600_000,
		actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
		openIssues: [], issueDeps: [], recentMessages: [], unreadRepliesCount: 0,
		...overrides,
	};
}

function mockScrollMetrics(el: HTMLElement, { scrollHeight, clientHeight }: { scrollHeight: number;
	clientHeight: number }): void {
	Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => scrollHeight });
	Object.defineProperty(el, "clientHeight", { configurable: true, get: () => clientHeight });
	el.getBoundingClientRect = () => ({
		width: 400, height: clientHeight, top: 0, left: 0, right: 400, bottom: clientHeight, x: 0, y: 0, toJSON: () => ({}),
	});
}

describe("Console UX regressions", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		coldCache.clear();
		clearAuthRequiredHandler();
		document.documentElement.removeAttribute("data-theme");
		document.documentElement.removeAttribute("data-skin");
		document.querySelector('meta[name="leaf-api-base"]')?.remove();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => { root.unmount(); });
		container.remove();
		coldCache.clear();
		clearAuthRequiredHandler();
		document.documentElement.removeAttribute("data-theme");
		document.documentElement.removeAttribute("data-skin");
		document.querySelector('meta[name="leaf-api-base"]')?.remove();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("A: anchors async-loaded unread replies without deadlocking stickToBottom on subsequent messages", async () => {
		let resolveReplies!: (res: Response) => void;
		const repliesPromise = new Promise<Response>((resolve) => { resolveReplies = resolve; });

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/api/issues/I4052")) return repliesPromise;
			return jsonRes({ ok: true });
		});

		const issue = makeIssue("I4052", "异步未读锚点工单", { lastReadSeq: 2, latestUnreadSeq: 12, ownerSignal: "notify" });
		// Initially store has 1 already-read message so VirtualList completes initialBottomDone=true while
		// loadingIssueReplies=true
		const initialReadMsg: WireMessage = {
			id: "inbox:2", seq: 2, threadId: "issue:I4052", issueId: "I4052",
			senderId: "agent1", role: "agent", text: "已读历史 2", createdAt: NOW - 60_000, seenAt: NOW - 50_000,
		};
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [issue], recentMessages: [initialReadMsg] }));

		act(() => { root.render(<ChatPane selectedIssue={issue} issueId="I4052" store={store} />); });
		const scroller = container.querySelector<HTMLDivElement>("[data-message-list] .overflow-y-auto")!;
		expect(scroller).not.toBeNull();
		expect(container.querySelector("[data-unread-divider]")).toBeNull();

		// Async full replies arrive with 12 messages (seq 1..12); first unread is seq 3 (index 2)
		const asyncReplies = Array.from({ length: 12 }, (_, idx) => ({
			id: `inbox:${idx + 1}`, seq: idx + 1, from: "agent1", role: "agent",
			text: `工单回复 ${idx + 1}`, at: NOW - (12 - idx) * 1000, seenAt: idx < 2 ? NOW - 50_000 : null,
		}));
		await act(async () => {
			resolveReplies(jsonRes({ id: "I4052", title: issue.title, status: "doing", replies: asyncReplies }));
			await Promise.resolve();
		});
		await flushUntil(() => container.querySelector("[data-unread-divider]") !== null);

		// First unread divider sits above seq 3 (index 2) and scroller anchors to index 2 (2 * 96 = 192), showing
		// jump-to-bottom
		expect(scroller.scrollTop).toBe(2 * 96);
		expect(container.querySelector("[data-jump-latest]")).not.toBeNull();

		// User jumps back to bottom (re-attaching stickToBottom)
		mockScrollMetrics(scroller, { scrollHeight: 12 * 96, clientHeight: 400 });
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-jump-latest]")!.click();
		});
		expect(container.querySelector("[data-jump-latest]")).toBeNull();

		// New streaming / live reply arrives -> stickToBottom MUST NOT be deadlocked and auto-scrolls to new scrollHeight
		mockScrollMetrics(scroller, { scrollHeight: 13 * 96, clientHeight: 400 });
		act(() => {
			store.applyAction({
				seq: 101, op: "upsert", entityType: "message", entityId: "inbox:13",
				payload: {
					id: "inbox:13", seq: 13, threadId: "issue:I4052", issueId: "I4052",
					senderId: "agent1", role: "agent", text: "新到达的实时回复 13", createdAt: NOW + 1000, seenAt: null,
				},
			});
		});
		expect(scroller.scrollTop).toBeGreaterThanOrEqual(13 * 96 - 400);
	});

	it(
		"B: quote jump scrolls virtualized-out message into view, highlights it, and never bounces " +
			"back to bottom when idle >1.2s",
		async () => {
		let fakeNow = NOW;
		vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

		const messages: WireMessage[] = Array.from({ length: 40 }, (_, i) => ({
			id: `m-${i}`, seq: i + 1, threadId: "main", issueId: null,
			role: i % 2 === 0 ? "user" : "assistant", senderId: i % 2 === 0 ? "user" : "agent1",
			text: `主对话消息 #${i}`, createdAt: NOW - (40 - i) * 1000,
		}));
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ recentMessages: messages }));
		const mainDraftKey = draftKeyForThread("main");
		writeDraftQuote(mainDraftKey, { sourceMessageId: "m-2", authorLabel: "你", excerpt: "主对话消息 #2",
			scopeKey: mainDraftKey });

		act(() => { root.render(<ChatPane store={store} issueId={null} />); });
		const scroller = container.querySelector<HTMLDivElement>("[data-message-list] .overflow-y-auto")!;
		mockScrollMetrics(scroller, { scrollHeight: 40 * 96, clientHeight: 600 });
		scroller.scrollTop = 40 * 96 - 600;
		act(() => { scroller.dispatchEvent(new Event("scroll")); });

		// Verify m-2 is scrolled outside the virtual window initially
		expect(container.querySelector('[data-message-id="m-2"]')).toBeNull();

		// Stay idle > 1.2s while stuck at bottom so hasRecentUserInteraction() is false
		fakeNow += 3_000;

		// Click quote jump button
		const jumpBtn = container.querySelector<HTMLButtonElement>('[data-quote-jump="m-2"]')!;
		expect(jumpBtn).not.toBeNull();
		act(() => { jumpBtn.click(); });

		// VirtualList jumps up to m-2, mounts it, and applies highlight
		const jumpedTop = scroller.scrollTop;
		expect(jumpedTop).toBeLessThan(600);
		const targetEl = container.querySelector<HTMLElement>('[data-message-id="m-2"]');
		expect(targetEl).not.toBeNull();
		expect(targetEl?.getAttribute("data-quote-highlighted")).toBe("true");
		expect(targetEl?.className).toContain("quote-target-flash");

		// Simulate async scroll event fired > 1.2s later: must NOT bounce back to bottom!
		fakeNow += 2_000;
		act(() => { scroller.dispatchEvent(new Event("scroll")); });
		expect(scroller.scrollTop).toBe(jumpedTop);
		expect(container.querySelector("[data-jump-latest]")).not.toBeNull();

		// Also verify BranchConversation quote jump works for virtualized-out messages
		const actor: WireActor = { id: "worker-1", name: "Worker 1", kind: "worker", status: "idle", updatedAt: NOW };
		const branchRounds = Array.from({ length: 40 }, (_, i) => ({
			id: i + 1,
			at: NOW - (40 - i) * 1000,
			trigger: { messages: [{ ref: `bm-${i}`, at: NOW - (40 - i) * 1000, from: i % 2 === 0 ? "user"
				: "worker-1", text: `分支消息 #${i}` }] },
		}));
		vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonRes({ ok: true, rounds: branchRounds }));
		const branchDraftKey = draftKeyForThread("actor:worker-1");
		writeDraftQuote(branchDraftKey, { sourceMessageId: "bm-1", authorLabel: "Worker 1",
			excerpt: "分支消息 #1", scopeKey: branchDraftKey });

		act(() => { root.render(<BranchConversation actor={actor} store={store} />); });
		await flushUntil(() => container.querySelector("[data-branch-conversation='worker-1'] .overflow-y-auto") !==
			null && container.querySelectorAll("[data-branch-message]").length > 0);
		const bScroller = container.querySelector<HTMLDivElement>("[data-branch-conversation='worker-1'] .overflow-y-auto")!;
		mockScrollMetrics(bScroller, { scrollHeight: 40 * 88, clientHeight: 600 });
		bScroller.scrollTop = 40 * 88 - 600;
		act(() => { bScroller.dispatchEvent(new Event("scroll")); });
		expect(container.querySelector('[data-message-id="bm-1"]')).toBeNull();

		fakeNow += 3_000;
		act(() => { container.querySelector<HTMLButtonElement>('[data-quote-jump="bm-1"]')!.click(); });
		const bJumpedTop = bScroller.scrollTop;
		expect(bJumpedTop).toBeLessThan(600);
		expect(container.querySelector('[data-message-id="bm-1"]')?.getAttribute("data-quote-highlighted")).toBe("true");
		fakeNow += 2_000;
		act(() => { bScroller.dispatchEvent(new Event("scroll")); });
		expect(bScroller.scrollTop).toBe(bJumpedTop);
	});

	it("IssueDetailPane offers loadError retry and reloads detail, replies, and diff panel", async () => {
		const store = new SyncStore();
		const issue = makeIssue("I4060", "工单加载失败重试恢复", { bodyPreview: "" });
		store.hydrate(makeBootstrap({ openIssues: [issue] }));

		let detailCalls = 0;
		let diffCalls = 0;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/diff")) { diffCalls += 1; return jsonRes({ ok: true, reviews: [] }); }
			if (url.includes("/api/issues/I4060")) {
				detailCalls += 1;
				if (detailCalls === 1) return jsonRes({ error: "网关暂时不可用" }, 503);
				return jsonRes({
					id: "I4060", title: "工单加载失败重试恢复", status: "doing", body: "重试恢复后的工单正文",
					replies: [{ id: "r-1", from: "agent1", role: "agent", text: "等待老板拍板", at: NOW - 100 }],
				});
			}
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<IssueDetailPane issueId="I4060" showReplies store={store} cache={new ColdCache()}
				fetchImpl={fetchImpl} />);
		});
		await flushUntil(() => container.querySelector("[data-issue-load-error]") !== null);

		// Error banner includes an inline retry button
		const retryBtn = container.querySelector<HTMLButtonElement>("[data-issue-load-retry]");
		expect(retryBtn).not.toBeNull();
		expect(retryBtn?.textContent).toContain("重试");

		// Click retry -> reloads detail, replies, and mounts diff panel
		act(() => { retryBtn!.click(); });
		await flushUntil(() => container.textContent?.includes("重试恢复后的工单正文") === true);
		expect(container.querySelector("[data-issue-load-error]")).toBeNull();
		expect(container.textContent).not.toContain("暂无正文内容");
		expect(container.textContent).toContain("等待老板拍板");
		await flushUntil(() => diffCalls > 0);
	});

	it(
		"routes SVG to /api/files, raster images to /api/images, honors resolveApiUrl & " +
			"credentials:include, and triggers 401 reauth",
		async () => {
		const meta = document.createElement("meta");
		meta.name = "leaf-api-base";
		meta.content = "https://gw.example.test:8443";
		document.head.appendChild(meta);

		const onAuthRequired = vi.fn();
		setAuthRequiredHandler(onAuthRequired);

		const requests: Array<{ url: string; init?: RequestInit }> = [];
		let failNext401 = false;
		let quotaFull = false;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			requests.push({ url, init });
			if (quotaFull) return jsonRes({ code: "UPLOAD_QUOTA_EXCEEDED" }, 507);
			if (failNext401) {
				return jsonRes({ code: "UNAUTHORIZED", error: "会话已过期" }, 401);
			}
			if (url.endsWith("/api/images")) return jsonRes({ ok: true, blob: "sha-png", url: "/api/images/sha-png" });
			if (url.endsWith("/api/files")) return jsonRes({ ok: true, id: "file-1", url: "/api/files/file-1",
				name: "uploaded" });
			return jsonRes({ ok: true });
		});

		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const mainDraftKey = draftKeyForThread("main");
		act(() => { root.render(<ChatPane store={store} issueId={null} />); });
		const fileInput = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;

		const uploadFiles = async (files: File[]) => {
			Object.defineProperty(fileInput, "files", { configurable: true, value: files });
			await act(async () => {
				fileInput.dispatchEvent(new Event("change", { bubbles: true }));
				await Promise.resolve();
			});
		};

		// SVG is a document. Only raster images go through the model image endpoint.
		const fileFormats = [
			new File(["<svg/>"], "logo.svg", { type: "image/svg+xml" }),
		];
		await uploadFiles(fileFormats);
		await flushUntil(() => requests.length >= fileFormats.length && localUploads(mainDraftKey).length === 0);

		for (let i = 0; i < fileFormats.length; i++) {
			expect(requests[i]!.url).toBe("https://gw.example.test:8443/api/files");
			expect(requests[i]!.init?.credentials).toBe("include");
			expect((requests[i]!.init?.headers as Record<string, string>)?.["X-File-Name"]).toBeTruthy();
		}

		// Supported model image formats -> MUST hit /api/images via resolveApiUrl + credentials: "include"
		const modelImages = [
			new File(["avif-bytes"], "pic.avif", { type: "image/avif" }),
			new File(["bmp-bytes"], "pic.bmp", { type: "image/bmp" }),
			new File(["heic-bytes"], "photo.heic", { type: "image/heic" }),
			new File(["tiff-bytes"], "scan.tiff", { type: "image/tiff" }),
			new File(["ico-bytes"], "favicon.ico", { type: "image/x-icon" }),
			new File(["jpeg"], "camera.JPG", { type: "application/octet-stream" }),
			new File(["png"], "shot.png"),
			new File(["png-bytes"], "shot.png", { type: "image/png" }),
			new File(["jpeg-bytes"], "pic.jpg", { type: "image/jpeg" }),
			new File(["gif-bytes"], "pic.gif", { type: "image/gif" }),
			new File(["webp-bytes"], "pic.webp", { type: "image/webp" }),
		];
		await uploadFiles(modelImages);
		await flushUntil(
			() => requests.length >= fileFormats.length + modelImages.length && localUploads(mainDraftKey).length === 0,
		);
		for (const request of requests.slice(fileFormats.length)) {
			expect(request.url).toBe("https://gw.example.test:8443/api/images");
			expect(request.init?.credentials).toBe("include");
		}

		quotaFull = true;
		for (const file of [modelImages[0]!, fileFormats[0]!]) {
			const expectedError = `${file.name}：附件存储空间不足，请缩小文件后重试`;
			await uploadFiles([file]);
			await flushUntil(
				() =>
					localUploads(mainDraftKey).length === 0 &&
					container.querySelector("[data-composer-error]")?.textContent?.includes(expectedError) === true,
			);
			expect(container.querySelector("[data-composer-error]")?.textContent).toContain(expectedError);
		}
		quotaFull = false;

		// 401 response triggers global authRequiredHandler and shows composer error
		failNext401 = true;
		const expected401Error = "expired.png：登录状态已失效，请刷新页面重新登录后重试";
		await uploadFiles([new File(["png-bytes"], "expired.png", { type: "image/png" })]);
		await flushUntil(
			() =>
				onAuthRequired.mock.calls.length > 0 &&
				localUploads(mainDraftKey).length === 0 &&
				container.querySelector("[data-composer-error]")?.textContent?.includes(expected401Error) === true,
		);
		expect(onAuthRequired).toHaveBeenCalledWith("会话已过期");
		expect(container.querySelector("[data-composer-error]")?.textContent).toContain(expected401Error);
	});

	it(
		"pre-injects data-theme=dark on cold start in system dark mode without locking stored " +
			"preference, plus CSS dark fallback",
		() => {
		const bootScript = loadConsoleIndexBootScript();

		const runBoot = (prefersDark: boolean) => {
			document.documentElement.removeAttribute("data-theme");
			document.documentElement.removeAttribute("data-skin");
			Object.defineProperty(window, "matchMedia", {
				configurable: true,
				value: vi.fn((query: string) => ({ matches: prefersDark && query.includes("dark"), media: query })),
			});
			new Function(bootScript)();
		};

		// 1) Unset theme + system dark -> immediate data-theme="dark", while readStoredTheme() stays "system"
		localStorage.clear();
		runBoot(true);
		expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
		expect(readUi("theme")).toBe("system");

		// 2) Stored "system" + system dark -> immediate data-theme="dark"
		localStorage.setItem("leaf.theme", "system");
		runBoot(true);
		expect(document.documentElement.getAttribute("data-theme")).toBe("dark");

		// 3) Stored "light" + system dark -> respects explicit "light"
		localStorage.setItem("leaf.theme", "light");
		runBoot(true);
		expect(document.documentElement.getAttribute("data-theme")).toBe("light");

		// 4) Unset theme + system light -> does not force dark
		localStorage.clear();
		runBoot(false);
		expect(document.documentElement.getAttribute("data-theme")).toBeNull();

		// 5) Storage throws (private browsing) + system dark -> still applies data-theme="dark"
		const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error(
			"SecurityError"); });
		try {
			runBoot(true);
			expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
		} finally {
			getItemSpy.mockRestore();
		}

		// 6) skin-theme.css provides @media (prefers-color-scheme: dark) fallback for :root:not([data-theme])
		const style = mountStylesheet(loadConsoleCss("skin-theme.css"));
		try {
			const darkRules = mediaStyleRules(style, "prefers-color-scheme: dark");
			expect(
				darkRules.some((r) => r.selectorText.includes(":root:not([data-theme])")),
			).toBe(true);
		} finally {
			style.remove();
		}
	});
});
