// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WireArtifactTab, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { hasIssueRedDot, isIssueMessageUnread } from "@/core/state/issue-classify.ts";
import { makeOwnerRail, railItemFromIssue } from "../helpers/owner-rail.ts";
import {
	fetchArtifactHtmlDoc,
	htmlDocCacheKey,
	htmlProbeCacheKey,
	prefetchArtifactHtmlDoc,
	resolveHtmlArtifactUrl,
} from "@/data/artifact-html-cache.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { markIssueRead, markIssueUnread } from "@/data/issue-approval.ts";
import { OWNER_RAIL_PATH, refreshOwnerRail } from "@/data/owner-rail.ts";
import type { SyncStore } from "@/data/sync-store.ts";
import { loadTextArtifact, peekCachedTextArtifact } from "@/features/artifacts/artifact-loader.ts";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { IssueHeaderBar } from "@/features/issue/IssueHeaderBar.tsx";
import { WorkbenchShell } from "@/features/workbench/index.ts";
import { viewMemory } from "@/ui/view-memory.ts";
import { makeIssue as makeIssueBase, makeStore as makeStoreBase } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 16, 4, 0, 0);

const CUTOVER = NOW - 60_000;

function makeIssue(overrides: Partial<WireIssueSummary>): WireIssueSummary {
	return makeIssueBase({
		id: "I3573",
		title: "Test issue",
		status: "todo",
		state: "todo",
		assigneeId: "worker-1",
		ownerSignal: "quiet",
		notifyAt: 0,
		latestUnreadSeq: 0,
		lastReadSeq: 0,
		lastReadAt: 0,
		manualUnread: false,
		tabSeenAt: {},
		updatedAt: NOW - 10_000,
		...overrides,
	});
}

function makeStore(
	openIssues: WireIssueSummary[],
	recentMessages: WireMessage[] = [],
	unreadCutoverAt = CUTOVER,
): SyncStore {
	return makeStoreBase({
		epoch: "ep-i3573",
		seq: 20,
		serverTime: NOW,
		actors: [
			{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW },
			{ id: "worker-1", name: "控制台工作线", kind: "worker", status: "idle", updatedAt: NOW },
		],
		openIssues,
		recentMessages,
		unreadCutoverAt,
	});
}

class MockIntersectionObserver {
	static instances: MockIntersectionObserver[] = [];
	readonly observed = new Set<Element>();
	private readonly cb: IntersectionObserverCallback;

	constructor(cb: IntersectionObserverCallback) {
		this.cb = cb;
		MockIntersectionObserver.instances.push(this);
	}
	observe(el: Element): void {
		this.observed.add(el);
	}
	unobserve(el: Element): void {
		this.observed.delete(el);
	}
	disconnect(): void {
		this.observed.clear();
	}
	takeRecords(): IntersectionObserverEntry[] {
		return [];
	}
	trigger(elements: Element[], isIntersecting = true): void {
		const entries = elements.map(
			(target) =>
				({
					target,
					isIntersecting,
					intersectionRatio: isIntersecting ? 1 : 0,
				}) as IntersectionObserverEntry,
		);
		this.cb(entries, this as unknown as IntersectionObserver);
	}
}

describe("Unread reconciliation, quiet signals, and manual-unread race guards", () => {
	let container: HTMLDivElement;

	let root: Root;

	const origIO = globalThis.IntersectionObserver;

	beforeEach(() => {
			viewMemory.inboxTab = "pending";
			viewMemory.inboxQuery = "";
			viewMemory.scroll.clear();
			localStorage.clear();
			MockIntersectionObserver.instances = [];
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

	afterEach(() => {
			act(() => root.unmount());
			container.remove();
			globalThis.IntersectionObserver = origIO;
			vi.useRealTimers();
			vi.restoreAllMocks();
		});

	it("6. Opening embedded card clears subtle 新 badge via POST /read { tabSeen }", async () => {
			const readBodies: Array<Record<string, unknown>> = [];
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url.includes("/read")) {
					const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
					readBodies.push(body);
					return new Response(
						JSON.stringify({
							ok: true,
							issueId: "I600",
							tabSeenAt: body.tabSeen ?? {},
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				if (url.includes("/api/work-file")) {
					return new Response("# v2 content", { status: 200, headers: { "content-type": "text/markdown" } });
				}
				return new Response(
					JSON.stringify({
						id: "I600",
						title: "交付物卡片徽标",
						body: "![[deliver/v1.md]]\n\n![[deliver/v2.md]]",
						status: "doing",
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}) as unknown as typeof fetch;
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchImpl);

			const issue = makeIssue({
				id: "I600",
				title: "交付物卡片徽标",
				status: "doing",
				state: "doing",
				hasArtifacts: true,
				artifactCount: 2,
				artifactTabs: [
					{ id: "path:deliver/v1.md", kind: "md", label: "v1.md", path: "deliver/v1.md", updatedAt: CUTOVER - 1000 },
					{ id: "path:deliver/v2.md", kind: "md", label: "v2.md", path: "deliver/v2.md", updatedAt: NOW - 1000 },
				],
				tabSeenAt: {},
			});
			const store = makeStore([issue]);
			const cache = new ColdCache();

			act(() => {
				root.render(
					<WorkbenchShell
						store={store}
						viewportWidth={1440}
						defaultSelectedIssueId="I600"
						issueDetailPanel={(ctx) => (
							<IssueDetailPane
								issueId={ctx.selectedIssueId!}
								store={store}
								cache={cache}
								fetchImpl={fetchImpl}
								onOpenArtifacts={ctx.openArtifacts}
								onRefClick={ctx.openRef}
							/>
						)}
						artifactsPanel={(ctx) => ctx.paneState.mode !== "three_pane" ? (
							<ArtifactsPane
								issue={ctx.selectedIssue}
								issueId={ctx.selectedIssueId ?? undefined}
								tabs={ctx.artifactTabs}
								activeTabId={ctx.activeArtifactTab?.id ?? null}
								visible={ctx.artifactsOpen}
								store={store}
								cache={cache}
								fetchImpl={fetchImpl}
							/>
						) : null}
						chatPanel={<div />}
					/>,
				);
			});
			await act(async () => {
				await Promise.resolve();
				await Promise.resolve();
			});

			const shell = () => container.querySelector<HTMLElement>("[data-workbench-shell]");
			expect(shell()?.dataset.artifactsOpen).toBe("false");
			// Embedded card for deliver/v2.md displays subtle 新 badge
			expect(container.querySelector('[data-ref-embed-new="deliver/v2.md"]')?.textContent?.trim()).toBe("新");
			expect(container.querySelector('[data-ref-embed-new="deliver/v2.md"]')?.className.split(" "))
				.toEqual(expect.arrayContaining(["text-live-ink"]));

			// Clicking the embedded card opens it and clears the 新 badge via POST /read { tabSeen } once loaded
			await act(async () => {
				container.querySelector<HTMLButtonElement>('[data-ref="deliver/v2.md"][data-ref-embed="card"]')?.click();
				await Promise.resolve();
				await Promise.resolve();
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(shell()?.dataset.artifactsOpen).toBe("true");
			expect(readBodies.some((b) => (b.tabSeen as Record<string, number> | undefined)?.["deliver/v2.md"] ===
				NOW - 1000)).toBe(true);
			expect(container.querySelector('[data-ref-embed-new="deliver/v2.md"]')).toBeNull();
		});

	it("B1: same-path updatedAt bump busts HTML doc, 404 probe, and text/markdown ColdCache + ETag", async () => {
			const cache = new ColdCache();
			let mdVersion = 1;
			let htmlVersion = 0;
			const seenHeaders: Array<HeadersInit | undefined> = [];
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = decodeURIComponent(typeof input === "string" ? input : input instanceof URL
					? input.toString() : input.url);
				seenHeaders.push(init?.headers);
				if (url.includes("deliver/report.md")) {
					return new Response(`# Report v${mdVersion}`, {
						status: 200,
						headers: { "content-type": "text/markdown", etag: `"etag-v${mdVersion}"` },
					});
				}
				if (url.includes("deliver/demo.html")) {
					if (htmlVersion === 0) return new Response("Not Found", { status: 404 });
					return new Response(`<!doctype html><html><body><h1>Demo v${htmlVersion}</h1></body></html>`, {
						status: 200,
						headers: { "content-type": "text/html" },
					});
				}
				return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
			});

			// 1. Markdown text artifact v1 cached -> updatedAt bump to v2 busts peek & skips stale ETag
			const mdTabV1: WireArtifactTab = { id: "path:deliver/report.md", kind: "md", label: "report.md",
				path: "deliver/report.md", updatedAt: NOW - 5000 };
			const mdTabV2: WireArtifactTab = { ...mdTabV1, updatedAt: NOW - 1000 };
			const loadedV1 = await loadTextArtifact(mdTabV1, { cache, fetchImpl });
			expect(loadedV1.text).toBe("# Report v1");
			expect(peekCachedTextArtifact(mdTabV1, cache)?.text).toBe("# Report v1");
			expect(peekCachedTextArtifact(mdTabV2, cache)).toBeUndefined();

			mdVersion = 2;
			const loadedV2 = await loadTextArtifact(mdTabV2, { cache, fetchImpl });
			expect(loadedV2.text).toBe("# Report v2");
			const lastMdHeaders = seenHeaders[seenHeaders.length - 1] as Record<string, string> | undefined;
			expect(lastMdHeaders?.["if-none-match"]).toBeUndefined();

			// 2. HTML 404 probe cached at v0 -> updatedAt bump to v1 busts cached 404 probe, then v2 busts cached HTML doc
			const htmlTabV1: WireArtifactTab = { id: "path:deliver/demo.html", kind: "html", label: "demo.html",
				path: "deliver/demo.html", updatedAt: NOW - 4000 };
			const htmlUrl = resolveHtmlArtifactUrl(htmlTabV1)!;
			prefetchArtifactHtmlDoc(htmlUrl, { cache, fetchImpl, version: NOW - 8000 });
			await act(async () => {
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(cache.peek(htmlProbeCacheKey(htmlUrl))).toBe("not_found");

			htmlVersion = 1;
			await act(async () => {
				root.render(<ArtifactViewer tab={htmlTabV1} cache={cache} fetchImpl={fetchImpl} />);
				await Promise.resolve();
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(cache.peek<string>(htmlDocCacheKey(htmlUrl))).toContain("Demo v1");

			htmlVersion = 2;
			const resV2 = await fetchArtifactHtmlDoc(htmlUrl, { cache, fetchImpl, version: NOW - 1000, inject: (h) => h });
			expect(resV2.status).toBe("ready");
			if (resV2.status === "ready") expect(resV2.srcDoc).toContain("Demo v2");
			expect(cache.peek<string>(htmlDocCacheKey(htmlUrl))).toContain("Demo v2");
		});

	it("B2: signal='quiet' messages never bump latestUnreadSeq, never light red dot, and never trigger unread divider",
		() => {
			const issue = makeIssue({ id: "I700", title: "静默进展工单", ownerSignal: "quiet", latestUnreadSeq: 5, lastReadSeq: 5 });
			const quietMsg: WireMessage = {
				id: "inbox:6", seq: 6, threadId: "issue:I700", issueId: "I700", senderId: "worker-1",
				role: "agent", signal: "quiet", text: "后台静默心跳", createdAt: NOW - 1000, seenAt: null,
			};
			expect(isIssueMessageUnread(quietMsg, 5, CUTOVER)).toBe(false);

			const store = makeStore([issue], []);
			store.applyAction({ seq: 20, op: "upsert", entityType: "message", entityId: quietMsg.id, payload: quietMsg });
			expect(store.getIssueById("I700")?.latestUnreadSeq).toBe(5);
			expect(hasIssueRedDot(store.getIssueById("I700"))).toBe(false);

			act(() => {
				root.render(<ChatPane selectedIssue={store.getIssueById("I700")} issueId="I700" store={store} />);
			});
			expect(container.querySelector("[data-unread-divider]")).toBeNull();
			expect(container.querySelector("[data-unread-seq]")).toBeNull();
		});

	it("B3: reconciles capped/unrendered unread seq, marks SystemNotice unread, and explicit 标为已读 advances lastReadSeq",
		async () => {
			vi.useFakeTimers();
			globalThis.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver;
			const readCalls: Array<Record<string, unknown>> = [];
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				if (!String(input).endsWith("/read")) {
					return new Response(JSON.stringify({ ok: true, replies: [] }), { status: 200, headers: {
						"content-type": "application/json" } });
				}
				const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
				readCalls.push(body);
				return new Response(JSON.stringify({ ok: true, ...body, manualUnread: false }), {
					status: 200, headers: { "content-type": "application/json" },
				});
			});
			vi.stubGlobal("fetch", fetchImpl);

			// A. Issue whose unread seq (99) is outside the 50-item recentMessages cap is NOT passively wiped on mount;
			// it reconciles only after explicit user interaction at the bottom while the document is visible.
			const cappedIssue = makeIssue({ id: "I710", title: "超出 50 条窗口的未读", ownerSignal: "notify",
				latestUnreadSeq: 99, lastReadSeq: 10 });
			const store = makeStore([cappedIssue], [
				{ id: "inbox:10", seq: 10, threadId: "issue:I710", issueId: "I710", senderId: "worker-1",
					role: "agent", text: "旧已读消息", createdAt: NOW - 20_000, seenAt: NOW - 15_000 },
			]);
			act(() => {
				root.render(<ChatPane selectedIssue={cappedIssue} issueId="I710" store={store} />);
			});
			act(() => {
				vi.advanceTimersByTime(300);
			});
			expect(readCalls).toEqual([]);
			expect(store.getIssueById("I710")?.lastReadSeq).toBe(10);
			expect(hasIssueRedDot(store.getIssueById("I710"))).toBe(true);

			const listRoot = container.querySelector<HTMLElement>("[data-message-list]")!;
			act(() => {
				listRoot.dispatchEvent(new Event("wheel", { bubbles: true }));
				vi.advanceTimersByTime(300);
			});
			expect(readCalls).toEqual([{ lastReadSeq: 99 }]);
			expect(store.getIssueById("I710")?.lastReadSeq).toBe(99);
			expect(hasIssueRedDot(store.getIssueById("I710"))).toBe(false);

			// B. Unread SystemNotice emits data-unread-seq and advances to the visible sequence
			const noticeIssue = makeIssue({ id: "I711", title: "系统通知未读", ownerSignal: "notify",
				latestUnreadSeq: 15, lastReadSeq: 10 });
			const store2 = makeStore([noticeIssue], [
				{ id: "inbox:11", seq: 11, threadId: "issue:I711", issueId: "I711", senderId: "hook:ci",
					role: "system", signal: "notify", text: "Hook ci (passed)", createdAt: NOW - 2000, seenAt: null },
			]);
			readCalls.length = 0;
			act(() => {
				root.render(<ChatPane selectedIssue={noticeIssue} issueId="I711" store={store2} />);
			});
			const noticeEl = container.querySelector<HTMLElement>("[data-notice-group][data-unread-seq='11']");
			expect(noticeEl).not.toBeNull();
			const io = MockIntersectionObserver.instances[MockIntersectionObserver.instances.length - 1]!;
			act(() => {
				io.trigger([noticeEl!], true);
				vi.advanceTimersByTime(300);
			});
			expect(readCalls).toEqual([{ lastReadSeq: 11 }]);

			// C. Explicit 「标为已读」 in IssueHeaderBar overflow menu advances lastReadSeq to latestUnreadSeq alongside
			// clearManualUnread: true
			const trappedIssue = makeIssue({ id: "I712", title: "显式标为已读", ownerSignal: "notify",
				latestUnreadSeq: 42, lastReadSeq: 10, manualUnread: true });
			const store3 = makeStore([trappedIssue], []);
			readCalls.length = 0;
			act(() => {
				root.render(
					<IssueHeaderBar
						issueId="I712"
						isModal={false}
						backLabel="收件箱"
						stateMeta={{ column: "doing", label: "进行中", tone: "live", blockers: [] }}
						effectiveIssue={trappedIssue}
						store={store3}
						fetchImpl={fetchImpl}
					/>,
				);
			});
			act(() => container.querySelector<HTMLButtonElement>("[data-issue-more-trigger]")!.click());
			const clearBtn = container.querySelector<HTMLButtonElement>("[data-action-clear-unread]");
			expect(clearBtn).not.toBeNull();
			await act(async () => {
				clearBtn!.click();
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(readCalls).toEqual([{ clearManualUnread: true, lastReadSeq: 42 }]);
			expect(store3.getIssueById("I712")?.lastReadSeq).toBe(42);
			expect(store3.getIssueById("I712")?.manualUnread).toBe(false);
			expect(hasIssueRedDot(store3.getIssueById("I712"))).toBe(false);
		});

	it.each(["alert", "status"])("viewing a signal-less %s clears pending unread across rail refresh", async (kind) => {
			vi.useFakeTimers();
			globalThis.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver;
			const id = "I4367";
			const issue = makeIssue({ id, title: "系统告警", latestUnreadSeq: 6, lastReadSeq: 2 });
			const store = makeStore([issue], [
				{ id: "inbox:6", seq: 1_000_000_006, threadId: "issue:I4367", issueId: id, senderId: "system",
					role: "system", kind, text: "系统通知", createdAt: NOW - 1000 },
			]);
			let lastReadSeq = 2;
			const reads: unknown[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				if (String(input).endsWith(OWNER_RAIL_PATH)) {
					const item = railItemFromIssue({ ...issue, lastReadSeq });
					return Response.json(makeOwnerRail({ [item.section]: [item] }));
				}
				if (String(input).endsWith(`/api/issues/${id}/read`)) {
					const body = JSON.parse(String(init?.body));
					reads.push(body);
					lastReadSeq = body.lastReadSeq;
					return Response.json({ ok: true, issueId: id, lastReadSeq, manualUnread: false });
				}
				return Response.json({ replies: [] });
			});
			await refreshOwnerRail(store);
			expect(store.getOwnerRail()?.counts.pendingUnread).toBe(1);
			act(() => root.render(<ChatPane selectedIssue={issue} issueId={id} store={store} />));
			const notice = container.querySelector("[data-notice-group][data-unread-seq='6']");
			expect(notice).not.toBeNull();
			expect(reads).toEqual([]);
			await act(async () => {
				MockIntersectionObserver.instances.at(-1)!.trigger([notice!], true);
				await vi.advanceTimersByTimeAsync(300);
			});
			expect(reads).toEqual([{ lastReadSeq: 6 }]);
			expect(store.getIssueById(id)?.lastReadSeq).toBe(6);
			expect(store.getOwnerRail()?.counts.pending).toBe(0);
			const refreshed = makeStore([{ ...issue, lastReadSeq }]);
			await refreshOwnerRail(refreshed);
			expect(refreshed.getOwnerRail()?.counts.pendingUnread).toBe(0);
			expect(refreshed.getOwnerRailItemById(id)).toMatchObject({ section: "recent", isUnread: false, lastReadSeq: 6 });
		});

	it("B4: live reply arriving on an already-open fully-read issue never injects 以下为新消息 or breaks bottom stickiness",
		() => {
			const issue = makeIssue({ id: "I720", title: "已全部读完的活跃会话", ownerSignal: "quiet", latestUnreadSeq: 20,
				lastReadSeq: 20 });
			const store = makeStore([issue], [
				{ id: "inbox:19", seq: 19, threadId: "issue:I720", issueId: "I720", senderId: "worker-1",
					role: "agent", text: "历史 19", createdAt: NOW - 20_000, seenAt: NOW - 10_000 },
				{ id: "inbox:20", seq: 20, threadId: "issue:I720", issueId: "I720", senderId: "worker-1",
					role: "agent", text: "历史 20", createdAt: NOW - 15_000, seenAt: NOW - 10_000 },
			]);
			act(() => {
				root.render(<ChatPane selectedIssue={issue} issueId="I720" store={store} />);
			});
			expect(container.querySelector("[data-unread-divider]")).toBeNull();

			// Live reply arrives while user is already viewing the fully-read issue
			act(() => {
				store.applyAction({
					seq: 30, op: "upsert", entityType: "message", entityId: "inbox:21",
					payload: {
						id: "inbox:21", seq: 21, threadId: "issue:I720", issueId: "I720", senderId: "worker-1",
						role: "agent", signal: "notify", text: "实时到达的新回复 21", createdAt: NOW - 1000, seenAt: null,
					},
				});
			});
			// Must NOT retroactively inject `以下为新消息` divider or show jump-to-bottom button
			expect(container.querySelector("[data-unread-divider]")).toBeNull();
			expect(container.querySelector("[data-jump-latest]")).toBeNull();
		});

	it(
		"B5: concurrent markIssueRead / pending viewport timer never clobbers manualUnread, and SSE " +
			"upserts preserve monotonic owner state",
		async () => {
			vi.useFakeTimers();
			globalThis.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver;
			const issue = makeIssue({ id: "I730", title: "并发竞态工单", latestUnreadSeq: 12, lastReadSeq: 10,
				tabSeenAt: { "deliver/a.md": NOW - 2000 } });
			const store = makeStore([issue], [
				{ id: "inbox:11", seq: 11, threadId: "issue:I730", issueId: "I730", senderId: "worker-1",
					role: "agent", text: "未读 11", createdAt: NOW - 5000, seenAt: null },
			]);

			// 1. Concurrent tabSeen /read resolving AFTER markIssueUnread must NOT clear manualUnread
			let resolveRead!: (r: Response) => void;
			const slowReadFetch = vi.fn(() => new Promise<Response>((r) => { resolveRead = r; }));
			const instantUnreadFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true,
				manualUnread: true }), { status: 200, headers: { "content-type": "application/json" } }));

			const tabReq = markIssueRead("I730", { tabSeen: { "deliver/b.md": NOW - 500 } }, { store,
				fetchImpl: slowReadFetch });
			await markIssueUnread("I730", { store, fetchImpl: instantUnreadFetch });
			expect(store.getIssueById("I730")?.manualUnread).toBe(true);

			resolveRead(new Response(JSON.stringify({ ok: true, lastReadSeq: 10, tabSeenAt: {
				"deliver/b.md": NOW - 500 }, manualUnread: false }), { status: 200, headers: {
					"content-type": "application/json" } }));
			await tabReq;
			expect(store.getIssueById("I730")?.manualUnread).toBe(true);
			expect(store.getIssueById("I730")?.tabSeenAt?.["deliver/b.md"]).toBe(NOW - 500);

			// 2. Concurrent lastReadSeq /read resolving AFTER a newer markIssueUnread must NOT clear manualUnread
			const readReq = markIssueRead("I730", { lastReadSeq: 11 }, { store, fetchImpl: slowReadFetch });
			await markIssueUnread("I730", { store, fetchImpl: instantUnreadFetch });
			resolveRead(new Response(JSON.stringify({ ok: true, lastReadSeq: 11, manualUnread: false }),
				{ status: 200, headers: { "content-type": "application/json" } }));
			await readReq;
			expect(store.getIssueById("I730")?.manualUnread).toBe(true);

			// 3. Pending 250ms viewport read timer cancelled when manualUnread becomes true
			const storeTimer = makeStore([makeIssue({ id: "I731", latestUnreadSeq: 12, lastReadSeq: 10,
				manualUnread: false })], [
				{ id: "inbox:11", seq: 11, threadId: "issue:I731", issueId: "I731", senderId: "worker-1",
					role: "agent", text: "未读 11", createdAt: NOW - 4000, seenAt: null },
			]);
			const timerReadFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200,
				headers: { "content-type": "application/json" } }));
			vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
				if (!String(input).endsWith("/read")) {
					return Promise.resolve(new Response(JSON.stringify({ ok: true, replies: [] }), { status: 200,
						headers: { "content-type": "application/json" } }));
				}
				return timerReadFetch();
			}));
			act(() => {
				root.render(<ChatPane selectedIssue={storeTimer.getIssueById("I731")} issueId="I731" store={storeTimer} />);
			});
			const row11 = container.querySelector<HTMLElement>("[data-unread-seq='11']")!;
			const io = MockIntersectionObserver.instances[MockIntersectionObserver.instances.length - 1]!;
			act(() => {
				io.trigger([row11], true);
				vi.advanceTimersByTime(100);
				// Owner clicks 标为未读 before 250ms timer fires
				storeTimer.patchIssueOwnerStateOptimistic("I731", { manualUnread: true });
			});
			act(() => {
				vi.advanceTimersByTime(400);
			});
			expect(timerReadFetch).not.toHaveBeenCalled();
			expect(storeTimer.getIssueById("I731")?.manualUnread).toBe(true);

			// 4. Stale SSE issue upsert never reverts monotonic lastReadSeq / lastReadAt / tabSeenAt
			store.patchIssueOwnerStateOptimistic("I730", { lastReadSeq: 12, lastReadAt: NOW, tabSeen: { "deliver/a.md": NOW } });
			store.applyAction({
				seq: 40, op: "upsert", entityType: "issue", entityId: "I730",
				payload: makeIssue({ id: "I730", lastReadSeq: 5, lastReadAt: NOW - 9000, tabSeenAt: {
					"deliver/a.md": NOW - 8000 } }),
			});
			const merged = store.getIssueById("I730")!;
			expect(merged.lastReadSeq).toBe(12);
			expect(merged.lastReadAt).toBe(NOW);
			expect(merged.tabSeenAt?.["deliver/a.md"]).toBe(NOW);
		});
});
