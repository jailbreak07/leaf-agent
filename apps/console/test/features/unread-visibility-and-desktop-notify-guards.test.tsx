// @vitest-environment jsdom
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, WireArtifactTab, WireFeedItem, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { ColdCache, coldCache } from "@/data/cold-cache.ts";
import { useDesktopAlerts } from "@/data/desktop-notify.ts";
import { SyncStore, syncStore } from "@/data/sync-store.ts";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { makeBootstrap as makeBootstrapBase } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);

function setPageHidden(hidden: boolean): void {
	Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
	Object.defineProperty(document, "visibilityState", { value: hidden ? "hidden" : "visible", configurable: true });
	document.dispatchEvent(new Event("visibilitychange"));
}

function installMockNotification() {
	const instances: Array<{ title: string; options?: NotificationOptions }> = [];
	class MockNotification {
		static permission: NotificationPermission = "granted";
		static requestPermission = vi.fn(async () => "granted" as NotificationPermission);
		title: string;
		options?: NotificationOptions;
		onclick: ((this: Notification, ev: Event) => unknown) | null = null;
		close = vi.fn();
		constructor(title: string, options?: NotificationOptions) {
			this.title = title;
			this.options = options;
			instances.push({ title, options });
		}
	}
	vi.stubGlobal("Notification", MockNotification);
	return { instances };
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-r80",
		seq: 10,
		serverTime: NOW,
		actors: [{ id: "agent1", name: "Leaf", kind: "root", status: "idle", updatedAt: NOW }],
		...overrides,
	});
}

function makeIssue(id: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return {
		id,
		title: `工单 ${id}`,
		state: "doing",
		status: "doing",
		priority: 1,
		assigneeId: "agent1",
		ownerSignal: "notify",
		updatedAt: NOW,
		hasArtifacts: false,
		artifactCount: 0,
		sources: [],
		...overrides,
	};
}

async function flushMicrotasks(ticks = 8): Promise<void> {
	for (let i = 0; i < ticks; i += 1) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

async function waitForSelector(container: HTMLElement, selector: string, maxTries = 40): Promise<HTMLElement> {
	for (let i = 0; i < maxTries; i += 1) {
		const el = container.querySelector<HTMLElement>(selector);
		if (el) return el;
		await act(async () => {
			await new Promise((r) => setTimeout(r, 10));
		});
	}
	throw new Error(`Timed out waiting for ${selector}`);
}

function AlertsHarness({ store }: { store: SyncStore }) {
	useDesktopAlerts({ store, enabled: true });
	return null;
}

describe("unread & desktop notification regressions", () => {
	let container: HTMLDivElement;
	let root: Root;
	const origTitle = document.title;

	beforeEach(() => {
		localStorage.clear();
		coldCache.clear();
		syncStore.reset();
		document.title = "Leaf";
		setPageHidden(false);
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		coldCache.clear();
		syncStore.reset();
		document.title = origTitle;
		setPageHidden(false);
	});

	it("Bug 1a: ChatPane does not mark read while page is hidden, and marks read after returning visible", async () => {
		syncStore.hydrate(
			makeBootstrap({
				openIssues: [makeIssue("I101", { lastReadSeq: 9, latestUnreadSeq: 9, updatedAt: NOW - 1000 })],
			}),
		);
		let detailReplies: Array<Record<string, unknown>> = [
			{ id: "inbox:9", seq: 9, role: "assistant", senderId: "agent1", text: "旧回复", createdAt: NOW - 2000 },
		];
		const readBodies: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/issues/I101/read")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				readBodies.push(body);
				return new Response(JSON.stringify({ ok: true, lastReadSeq: body.lastReadSeq ?? 11 }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (url.includes("/api/issues/I101")) {
				return new Response(
					JSON.stringify({
						issue: { id: "I101", title: "短工单", state: "doing", status: "doing", priority: 1, body: "短正文", updatedAt: NOW },
						replies: detailReplies,
						history: [],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
		});
		vi.stubGlobal("fetch", fetchMock);

		act(() => {
			root.render(<ChatPane issueId="I101" />);
		});
		const scroller = await waitForSelector(container, "[data-message-list] .overflow-y-auto");
		vi.stubGlobal("IntersectionObserver", undefined);
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 100));
		Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 300 });
		Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 300 });
		Object.defineProperty(scroller, "scrollTop", { configurable: true, writable: true, value: 0 });
		await flushMicrotasks();

		// Switch tab to background, then receive new reply seq=11
		setPageHidden(true);
		detailReplies = [
			...detailReplies,
			{ id: "inbox:11", seq: 11, role: "assistant", senderId: "agent1", text: "缺货，请改期", createdAt: NOW + 1000 },
		];
		vi.useFakeTimers();
		await act(async () => {
			syncStore.applyBatch([
				{
					seq: 11,
					op: "upsert",
					entityType: "message",
					entityId: "inbox:11",
					payload: { id: "inbox:11", seq: 11, issueId: "I101", threadId: "issue:I101", role: "assistant", senderId: "agent1", text: "缺货，请改期", createdAt: NOW + 1000 },
				},
				{
					seq: 12,
					op: "upsert",
					entityType: "issue",
					entityId: "I101",
					payload: makeIssue("I101", { lastReadSeq: 9, latestUnreadSeq: 11, updatedAt: NOW + 1000 }),
				},
			]);
			await Promise.resolve();
			await Promise.resolve();
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(500);
		});
		expect(readBodies).toHaveLength(0);

		// Return to foreground -> marks read after 250ms settle
		await act(async () => {
			setPageHidden(false);
			await vi.advanceTimersByTimeAsync(300);
		});
		expect(readBodies).toHaveLength(1);
		expect(readBodies[0]).toMatchObject({ lastReadSeq: 11 });
	});

	it("ChatPane marks read only after successfully retrying a failed detail load", async () => {
		syncStore.hydrate(
			makeBootstrap({
				openIssues: [makeIssue("I102", { lastReadSeq: 9, latestUnreadSeq: 11, bodyPreview: "旧正文预览", updatedAt: NOW })],
			}),
		);
		const readBodies: Array<Record<string, unknown>> = [];
		let detailAttempt = 0;
		let resolveFirstDetail: ((res: Response) => void) | null = null;
		const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/issues/I102/read")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				readBodies.push(body);
				return Promise.resolve(
					new Response(JSON.stringify({ ok: true, lastReadSeq: body.lastReadSeq ?? 11 }), {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
				);
			}
			if (url.includes("/api/issues/I102")) {
				detailAttempt += 1;
				if (detailAttempt === 1) {
					return new Promise<Response>((resolve) => {
						resolveFirstDetail = resolve;
					});
				}
				return Promise.resolve(
					new Response(
						JSON.stringify({
							issue: { id: "I102", title: "重试工单", state: "doing", status: "doing", priority: 1, body: "完整正文", updatedAt: NOW },
							replies: [{ id: "inbox:11", seq: 11, role: "assistant", senderId: "agent1", text: "最新回复", createdAt: NOW }],
							history: [],
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					),
				);
			}
			return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }));
		});
		vi.stubGlobal("fetch", fetchMock);

		act(() => {
			root.render(<ChatPane issueId="I102" />);
		});
		const scroller = await waitForSelector(container, "[data-message-list] .overflow-y-auto");
		vi.stubGlobal("IntersectionObserver", undefined);
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 100));
		Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 300 });
		Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 300 });
		Object.defineProperty(scroller, "scrollTop", { configurable: true, writable: true, value: 0 });

		// While detail request is still pending -> must NOT mark read
		vi.useFakeTimers();
		await act(async () => {
			scroller.dispatchEvent(new Event("scroll"));
			await vi.advanceTimersByTimeAsync(500);
		});
		expect(readBodies).toHaveLength(0);

		// Detail request fails with 503 -> must STILL NOT mark read
		await act(async () => {
			resolveFirstDetail?.(new Response("Service Unavailable", { status: 503 }));
			await Promise.resolve();
			await Promise.resolve();
			await vi.advanceTimersByTimeAsync(500);
		});
		expect(container.querySelector("[data-issue-replies-retry]")).not.toBeNull();
		expect(readBodies).toHaveLength(0);

		// Retry succeeds with reply rendered -> marks read after 250ms
		const retryBtn = container.querySelector<HTMLButtonElement>("[data-issue-replies-retry]")!;
		await act(async () => {
			retryBtn.click();
		});
		await flushMicrotasks();
		expect(container.querySelector('[data-unread-seq="11"]')).not.toBeNull();
		await act(async () => {
			scroller.dispatchEvent(new Event("scroll"));
			await vi.advanceTimersByTimeAsync(300);
		});
		expect(readBodies).toHaveLength(1);
		expect(readBodies[0]).toMatchObject({ lastReadSeq: 11 });
	});

	it("Bug 2: background full resync (runtime recovery or SSE reset) notifies for newly delivered main replies", () => {
		localStorage.setItem("leaf.pref.desktopNotifyLevel", "all");
		const { instances } = installMockNotification();
		const store = new SyncStore();
		const initialMsg: WireMessage = {
			id: "m-10",
			seq: 10,
			threadId: "main",
			role: "assistant",
			senderId: "agent1",
			text: "初始消息",
			createdAt: NOW - 5000,
		};

		// Mount before first hydrate -> initial hydrate must stay silent even when hidden
		setPageHidden(true);
		act(() => root.render(<AlertsHarness store={store} />));
		act(() => {
			store.hydrate(makeBootstrap({ epoch: "ep-1", seq: 10, recentMessages: [initialMsg] }));
		});
		expect(instances).toHaveLength(0);
		expect(document.title).toBe("Leaf");

		// Desktop runtime recovery (new epoch) brings back new main reply m-12 -> notifies + title badge
		const recoveredMsg: WireMessage = {
			id: "m-12",
			seq: 12,
			threadId: "main",
			role: "assistant",
			senderId: "agent1",
			text: "后台恢复补回的结论",
			createdAt: NOW + 1000,
		};
		act(() => {
			store.hydrate(makeBootstrap({ epoch: "ep-2", seq: 12, recentMessages: [initialMsg, recoveredMsg] }));
		});
		expect(instances).toHaveLength(1);
		expect(instances[0]!.title).toBe("Leaf 有新回复");
		expect(instances[0]!.options?.body).toContain("后台恢复补回的结论");
		expect(document.title).toBe("(1) Leaf");

		// SSE reset (same epoch, higher seq) brings m-14 -> notifies + badge increments to (2)
		const resetMsg: WireMessage = {
			id: "m-14",
			seq: 14,
			threadId: "main",
			role: "assistant",
			senderId: "agent1",
			text: "reset 补回的新交付",
			createdAt: NOW + 2000,
		};
		act(() => {
			store.hydrate(makeBootstrap({ epoch: "ep-2", seq: 14, recentMessages: [initialMsg, recoveredMsg, resetMsg] }));
		});
		expect(instances).toHaveLength(2);
		expect(instances[1]!.options?.body).toContain("reset 补回的新交付");
		expect(document.title).toBe("(2) Leaf");

		// Sign-out reset followed by fresh login hydrate stays silent
		act(() => {
			store.reset();
		});
		act(() => {
			store.hydrate(makeBootstrap({ epoch: "ep-3", seq: 20, recentMessages: [resetMsg] }));
		});
		expect(instances).toHaveLength(2);
	});

	it.each([
		["txt", 503], ["html", 503], ["binary", 403], ["pdf", 500], ["image", "offline"],
	] as const)("I4933 keeps %s unread through a pending version and %s until retry succeeds", async (kind, failure) => {
		const store = new SyncStore(), cache = new ColdCache(), issue = makeIssue("I301");
		store.hydrate(makeBootstrap({ openIssues: [issue], unreadCutoverAt: NOW - 60_000 }));
		const path = "deliverables/I301/report." + kind, reads: unknown[] = [];
		const documentTab = kind === "txt" || kind === "html";
		const content = (text: string) => kind === "html"
			? new Response("<html><body>" + text + "</body></html>", { headers: { "content-type": "text/html" } })
			: new Response(text);
		const preview = () => kind === "html" ? container.querySelector("iframe")?.getAttribute("srcdoc") : container.textContent;
		let requests = 0, settle!: () => void;
		const fetchImpl: typeof fetch = async (url, init) => {
			if (String(url).endsWith("/read")) {
				const body = JSON.parse(String(init?.body));
				reads.push(body);
				return Response.json({ ok: true, tabSeenAt: body.tabSeen });
			}
			expect(init?.method).toBe(documentTab ? "GET" : "HEAD");
			if (++requests === 1 && documentTab) return content("上个版本");
			if (requests === (documentTab ? 2 : 1)) {
				await new Promise<void>((resolve) => { settle = resolve; });
				if (failure === "offline") throw new TypeError("Failed to fetch");
				return Response.json({ error: "不可用" }, { status: failure });
			}
			return documentTab ? content("最新版本") : new Response(null);
		};
		const show = (updatedAt: number) => act(async () => root.render(<ArtifactsPane issue={issue} store={store} cache={cache}
			tabs={[{ id: "tab", label: "报告", path, kind, updatedAt }]} fetchImpl={fetchImpl} />));
		if (documentTab) await show(NOW - 90_000);
		await show(NOW);
		if (documentTab) expect(preview()).toContain("上个版本");
		expect(reads).toEqual([]);
		await act(async () => settle());
		expect(container.querySelector("[data-artifact-error]")).not.toBeNull();
		expect(container.querySelector("[data-artifact-tab-new]")).not.toBeNull();
		expect(cache.peek("artifact:probe:/api/deliverables/" + encodeURIComponent(path) + "/1/raw")).toBeUndefined();
		expect(reads).toEqual([]);
		await act(async () => container.querySelector<HTMLButtonElement>("[data-artifact-error] button")!.click());
		expect(reads).toEqual([{ tabSeen: { [path]: NOW } }]);
		if (documentTab) expect(preview()).toContain("最新版本");
		expect(container.querySelector("[data-artifact-tab-new]")).toBeNull();
	});

	it("keeps the previous HTML deliverable visible while loading an updated version before firing onContentReady", async () => {
		const cache = new ColdCache(), ready = vi.fn(), pages: string[] = [];
		let resolveV2!: (res: Response) => void;
		const fetchImpl: typeof fetch = async (url) => {
			const href = String(url);
			pages.push(href);
			if (pages.length === 1) return new Response("<html><body>旧版附件</body></html>", { headers: { "content-type": "text/html" } });
			return new Promise<Response>((resolve) => { resolveV2 = resolve; });
		};
		const show = (updatedAt: number) => act(async () => root.render(<ArtifactViewer cache={cache} fetchImpl={fetchImpl} onContentReady={ready}
			tab={{ id: "attachment", kind: "html", label: "附件", path: "deliverables/I1/report.html", updatedAt }} />));
		await show(1);
		await show(2);
		expect(pages).toHaveLength(2);
		expect(pages[0]).toContain("/api/deliverables/deliverables%2FI1%2Freport.html/1/page");
		expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toContain("旧版附件");
		expect(ready).toHaveBeenCalledTimes(1);
		await act(async () => resolveV2(new Response("<html><body>新版附件</body></html>", { headers: { "content-type": "text/html" } })));
		expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toContain("新版附件");
		expect(ready).toHaveBeenLastCalledWith(expect.objectContaining({ updatedAt: 2 }));
	});

	it("Bug 3: ArtifactsPane keeps 「新」 badge and skips tabSeen write while loading or on 503, and writes tabSeen only after load succeeds", async () => {
		const CUTOVER = NOW - 60_000;
		const seenTab: WireArtifactTab = {
			id: "tab-img",
			kind: "md",
			label: "配图",
			path: "deliverables/I301/gallery.md",
			updatedAt: NOW - 10_000,
		};
		const newHtmlTab: WireArtifactTab = {
			id: "tab-review",
			kind: "html",
			label: "复核",
			path: "deliverables/I301/review.html",
			url: "/api/deliverables/I301/review.html",
			updatedAt: NOW - 1_000,
		};
		const store = new SyncStore();
		const issue = makeIssue("I301", {
			hasArtifacts: true,
			artifactCount: 2,
			artifactTabs: [seenTab, newHtmlTab],
			tabSeenAt: { "deliverables/I301/gallery.md": NOW - 10_000 },
		});
		store.hydrate(makeBootstrap({ openIssues: [issue], unreadCutoverAt: CUTOVER }));

		const readBodies: Array<Record<string, unknown>> = [];
		let htmlAttempt = 0;
		let resolveFirstHtml: ((res: Response) => void) | null = null;
		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/read")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				readBodies.push(body);
				return Promise.resolve(
					new Response(JSON.stringify({ ok: true, tabSeenAt: body.tabSeen ?? {} }), {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
				);
			}
			if (url.includes("review.html")) {
				htmlAttempt += 1;
				if (htmlAttempt === 1) {
					return new Promise<Response>((resolve) => {
						resolveFirstHtml = resolve;
					});
				}
				return Promise.resolve(new Response("<html><body><h1>复核报告</h1></body></html>", { status: 200, headers: { "content-type": "text/html" } }));
			}
			return Promise.resolve(new Response("# 配图", { status: 200, headers: { "content-type": "text/markdown" } }));
		}) as unknown as typeof fetch;

		act(() => {
			root.render(
				<ArtifactsPane
					issue={issue}
					issueId="I301"
					tabs={[seenTab, newHtmlTab]}
					store={store}
					cache={new ColdCache()}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flushMicrotasks();
		expect(container.querySelector("[data-artifact-tab-new='tab-review']")?.textContent?.trim()).toBe("新");

		// Click "复核" while HTML fetch is pending -> must NOT write tabSeen or drop "新"
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-tab-id='tab-review']")!.click();
		});
		await flushMicrotasks();
		expect(container.querySelector("[data-artifact-loading]")).not.toBeNull();
		expect(readBodies).toHaveLength(0);
		expect(container.querySelector("[data-artifact-tab-new='tab-review']")?.textContent?.trim()).toBe("新");

		// HTML fetch fails with 503 -> must STILL NOT write tabSeen or drop "新"
		await act(async () => {
			resolveFirstHtml?.(new Response("Service Unavailable", { status: 503 }));
			await Promise.resolve();
			await Promise.resolve();
		});
		await flushMicrotasks();
		expect(container.querySelector("[data-artifact-error]")).not.toBeNull();
		expect(readBodies).toHaveLength(0);
		expect(container.querySelector("[data-artifact-tab-new='tab-review']")?.textContent?.trim()).toBe("新");

		// Retry succeeds -> renders HTML and writes tabSeen
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-artifact-error] button")!.click();
		});
		await flushMicrotasks();
		expect(container.querySelector("[data-artifact-html]")).not.toBeNull();
		expect(readBodies).toEqual([{ tabSeen: { "deliverables/I301/review.html": newHtmlTab.updatedAt } }]);
		expect(container.querySelector("[data-artifact-tab-new='tab-review']")).toBeNull();
	});

	it("Bug 4: loading older history messages while hidden does not trigger false notifications or inflate title badge", async () => {
		localStorage.setItem("leaf.pref.desktopNotifyLevel", "all");
		const { instances } = installMockNotification();
		const store = new SyncStore();
		const todayMsg: WireMessage = {
			id: "inbox:100",
			seq: 100,
			threadId: "main",
			role: "assistant",
			senderId: "agent1",
			text: "今天的最新消息",
			createdAt: NOW,
		};
		store.hydrate(makeBootstrap({ seq: 100, recentMessages: [todayMsg], hasOlderMessages: true }));
		act(() => root.render(<AlertsHarness store={store} />));

		const olderFeed: WireFeedItem[] = Array.from({ length: 40 }, (_, i) => ({
			seq: 60 + i,
			ref: `inbox:${60 + i}`,
			from: "agent1",
			to: "user",
			kind: "report",
			text: `昨天的已读历史回复 ${i + 1}`,
			at: NOW - 86_400_000 + i * 1000,
		}));
		let resolveFeed: ((res: Response) => void) | null = null;
		const fetchImpl = vi.fn(
			() =>
				new Promise<Response>((resolve) => {
					resolveFeed = resolve;
				}),
		) as unknown as typeof fetch;

		const loadPromise = store.loadOlderMessages({ limit: 40, fetchImpl });
		setPageHidden(true);
		await act(async () => {
			resolveFeed?.(
				new Response(JSON.stringify({ feed: olderFeed, more: false }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			);
			await loadPromise;
		});

		expect(instances).toHaveLength(0);
		expect(document.title).toBe("Leaf");

		// A genuine new reply arriving afterward triggers 1 notification and (1) Leaf, not (41) Leaf
		act(() => {
			store.applyAction({
				seq: 101,
				op: "upsert",
				entityType: "message",
				entityId: "inbox:101",
				payload: {
					id: "inbox:101",
					seq: 101,
					threadId: "main",
					role: "assistant",
					senderId: "agent1",
					text: "真正的新回复",
					createdAt: NOW + 1000,
				},
			});
		});
		expect(instances).toHaveLength(1);
		expect(instances[0]!.options?.body).toContain("真正的新回复");
		expect(document.title).toBe("(1) Leaf");
	});
});
