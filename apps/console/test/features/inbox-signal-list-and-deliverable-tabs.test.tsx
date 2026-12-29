// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WireArtifactTab, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { classifyIssue, hasIssueRedDot, ISSUE_COLUMN_META } from "@/core/state/issue-classify.ts";
import { railItemFromIssue, seedOwnerRail } from "../helpers/owner-rail.ts";
import { isDeliverableTabNew } from "@/core/state/issue-artifacts.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import type { SyncStore } from "@/data/sync-store.ts";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { InboxRail, WorkbenchShell } from "@/features/workbench/index.ts";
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

describe("Unified signal list, viewport unread divider, and deliverable tab badges", () => {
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

	it(
		"1. InboxRail deletes legacy pending/handled split, supports persisted grouped vs unified " +
			"toggle, priority+recency sorting, and red-dot rules",
		() => {
			const issues: WireIssueSummary[] = [
				makeIssue({
					id: "I101",
					title: "P2 等你拍板（较新 notifyAt）",
					priority: 2,
					ownerSignal: "needs_decision",
					notifyAt: NOW - 1_000,
					updatedAt: NOW - 9_000,
				}),
				makeIssue({
					id: "I102",
					title: "P1 等你拍板",
					priority: 1,
					ownerSignal: "needs_decision",
					notifyAt: NOW - 5_000,
					updatedAt: NOW - 5_000,
				}),
				makeIssue({
					id: "I103",
					title: "P0 其余但有新未读消息",
					priority: 0,
					ownerSignal: "notify",
					notifyAt: NOW - 2_000,
					latestUnreadSeq: 12,
					lastReadSeq: 10,
				}),
				makeIssue({
					id: "I104",
					title: "P1 其余且手动标为未读",
					priority: 1,
					ownerSignal: "quiet",
					manualUnread: true,
					updatedAt: NOW - 3_000,
				}),
				makeIssue({
					id: "I105",
					title: "P1 其余已读但有新交付物标签（不应亮红点）",
					priority: 1,
					ownerSignal: "quiet",
					latestUnreadSeq: 5,
					lastReadSeq: 5,
					updatedAt: NOW - 8_000,
					hasArtifacts: true,
					artifactCount: 1,
					artifactTabs: [{ id: "path:deliver/doc.md", kind: "md", label: "doc.md", path: "deliver/doc.md",
						updatedAt: NOW - 500 }],
					tabSeenAt: {},
				}),
			];
			const store = makeStore(issues);
			const initialPending = [
				railItemFromIssue(issues[2]!, { attentionKind: "unread", isUnread: true }),
				railItemFromIssue(issues[1]!, { attentionKind: "needs_reply", openRequestCount: 1, isUnread: false }),
				railItemFromIssue(issues[3]!, { attentionKind: "unread", isUnread: true }),
				railItemFromIssue(issues[0]!, { attentionKind: "needs_reply", openRequestCount: 1, isUnread: false }),
			];
			const initialRecent = [railItemFromIssue(issues[4]!, { section: "recent", attentionKind: null, isUnread: false })];
			seedOwnerRail(store, { pending: initialPending, recent: initialRecent });

			act(() => {
				root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} />);
			});

			// Legacy 2-tab split is completely deleted
			expect(container.querySelector("[data-inbox-filter]")).toBeNull();

			// Priority + category + recency ordering in 待处理 (P0 I103 -> P1 待拍板 I102 -> P1 待阅 I104 -> P2 待拍板 I101;
			// recently handled I105 below dashed divider)
			const orderedIds = [...container.querySelectorAll("[data-inbox-item]")].map((el) => el.getAttribute(
				"data-inbox-item"));
			expect(orderedIds).toEqual(["I103", "I102", "I104", "I101", "I105"]);

			// Red dot rules : green dot only indicates unread messages (I103 latestUnreadSeq > lastReadSeq, I104 manualUnread);
			// read needs_decision issues (I101/I102) stay in Pending with the 「等你拍板」 label without an unread dot, and I105
			// (deliverable tab only) has no dot.
			expect(container.querySelector("[data-inbox-unread-dot='I101']")).toBeNull();
			expect(container.querySelector("[data-inbox-unread-dot='I102']")).toBeNull();
			expect(container.querySelector("[data-inbox-item='I101']")?.textContent).toContain("等你拍板");
			expect(container.querySelector("[data-inbox-item='I102']")?.textContent).toContain("等你拍板");
			expect(container.querySelector("[data-inbox-unread-dot='I103']")).not.toBeNull();
			expect(container.querySelector("[data-inbox-unread-dot='I104']")).not.toBeNull();
			expect(container.querySelector("[data-inbox-unread-dot='I105']")).toBeNull();
			expect(hasIssueRedDot(issues[4])).toBe(false);

			// Owner rail refresh clears I103 red dot live when server advances lastReadSeq to 12
			act(() => {
				seedOwnerRail(store, {
					pending: initialPending.filter((x) => x.id !== "I103"),
					recent: [railItemFromIssue({ ...issues[2]!, lastReadSeq: 12 }, { section: "recent",
						attentionKind: null, isUnread: false }), ...initialRecent],
				});
			});
			expect(container.querySelector("[data-inbox-unread-dot='I103']")).toBeNull();
		});

	it(
		"2. Viewport-only unread progression + 以下为新消息 divider + first-unread scroll stop + " +
			"needs_decision unread clears on view while staying 待拍板",
		async () => {
			vi.useFakeTimers();
			globalThis.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver;

			const readCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const url = String(input);
				if (!url.endsWith("/read")) {
					return new Response(JSON.stringify({ ok: true, replies: [] }), { status: 200, headers: {
						"content-type": "application/json" } });
				}
				const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
				readCalls.push({ url, body });
				return new Response(
					JSON.stringify({
						ok: true,
						issueId: "I200",
						lastReadSeq: body.lastReadSeq ?? 10,
						manualUnread: false,
						tabSeenAt: {},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			});

			const notifyIssue = makeIssue({
				id: "I200",
				title: "长消息线程",
				ownerSignal: "notify",
				latestUnreadSeq: 13,
				lastReadSeq: 10,
			});
			const decisionIssue = makeIssue({
				id: "I201",
				title: "需要拍板工单",
				ownerSignal: "needs_decision",
				latestUnreadSeq: 22,
				lastReadSeq: 20,
			});
			const msgs: WireMessage[] = [
				{ id: "inbox:9", seq: 9, threadId: "issue:I200", issueId: "I200", senderId: "worker-1",
					role: "agent", text: "旧消息 9", createdAt: NOW - 50_000, seenAt: NOW - 40_000 },
				{ id: "inbox:10", seq: 10, threadId: "issue:I200", issueId: "I200", senderId: "worker-1",
					role: "agent", text: "旧消息 10", createdAt: NOW - 45_000, seenAt: NOW - 40_000 },
				{ id: "inbox:11", seq: 11, threadId: "issue:I200", issueId: "I200", senderId: "worker-1",
					role: "agent", text: "第一条未读 11", createdAt: NOW - 20_000, seenAt: null },
				{ id: "inbox:12", seq: 12, threadId: "issue:I200", issueId: "I200", senderId: "worker-1",
					role: "agent", text: "第二条未读 12", createdAt: NOW - 15_000, seenAt: null },
				{ id: "inbox:13", seq: 13, threadId: "issue:I200", issueId: "I200", senderId: "worker-1",
					role: "agent", text: "最后一条未读 13", createdAt: NOW - 10_000, seenAt: null },
				{ id: "inbox:21", seq: 21, threadId: "issue:I201", issueId: "I201", senderId: "worker-1",
					role: "agent", text: "请拍板方案 A/B", createdAt: NOW - 5_000, seenAt: null },
				{ id: "inbox:22", seq: 22, threadId: "issue:I201", issueId: "I201", senderId: "worker-1",
					role: "agent", text: "补充风险点", createdAt: NOW - 4_000, seenAt: null },
			];
			const store = makeStore([notifyIssue, decisionIssue], msgs);
			seedOwnerRail(store, {
				pending: [
					railItemFromIssue(notifyIssue, { attentionKind: "unread", isUnread: true, latestVisibleSeq: 13, lastReadSeq: 10 }),
					railItemFromIssue(decisionIssue, { attentionKind: "needs_reply", openRequestCount: 1,
						isUnread: true, latestVisibleSeq: 22, lastReadSeq: 20 }),
				],
			});

			act(() => {
				root.render(
					<div>
						<InboxRail selectedIssueId="I200" onSelectIssue={() => {}} store={store} />
						<ChatPane selectedIssue={notifyIssue} issueId="I200" store={store} />
					</div>,
				);
			});

			// 1. Divider `以下为新消息` renders immediately above the first unread message (seq 11)
			const divider = container.querySelector("[data-unread-divider]");
			expect(divider).not.toBeNull();
			expect(divider?.textContent).toContain("以下为新消息");
			const firstUnreadEl = container.querySelector<HTMLElement>("[data-unread-seq='11']");
			expect(firstUnreadEl).not.toBeNull();
			expect(divider?.nextElementSibling).toBe(firstUnreadEl);

			// 2. First-unread scroll stop: scrollTop stops at first unread (index 2 * 96 = 192), NOT slammed to bottom
			const chatScroller = container.querySelector<HTMLDivElement>("[data-message-list] .overflow-y-auto");
			expect(chatScroller).not.toBeNull();
			expect(chatScroller!.scrollTop).toBe(2 * 96);

			// 3. NO instant clear-all on click! Before IntersectionObserver reports intersection, 0 /read calls happen.
			act(() => {
				vi.advanceTimersByTime(500);
			});
			expect(readCalls).toHaveLength(0);
			expect(container.querySelector("[data-inbox-item='I200']")?.getAttribute("data-inbox-unread")).toBe("true");

			// 4. Only message 11 enters viewport -> advances lastReadSeq to 11 (NOT 13!), later messages stay unread
			const io = MockIntersectionObserver.instances[MockIntersectionObserver.instances.length - 1]!;
			act(() => {
				io.trigger([firstUnreadEl!], true);
				vi.advanceTimersByTime(300);
			});
			expect(readCalls).toHaveLength(1);
			expect(readCalls[0]).toEqual({ url: "/api/issues/I200/read", body: { lastReadSeq: 11 } });
			expect(store.getIssueById("I200")?.lastReadSeq).toBe(11);
			expect(container.querySelector("[data-inbox-item='I200']")?.getAttribute("data-inbox-unread")).toBe("true");
			expect(container.querySelector("[data-unread-divider]")).toBeNull();

			// 5. User scrolls down and message 13 enters viewport -> advances lastReadSeq to 13 -> unread clears
			const lastUnreadEl = container.querySelector<HTMLElement>("[data-unread-seq='13']")!;
			act(() => {
				io.trigger([lastUnreadEl], true);
				vi.advanceTimersByTime(300);
			});
			expect(readCalls).toHaveLength(2);
			expect(readCalls[1]).toEqual({ url: "/api/issues/I200/read", body: { lastReadSeq: 13 } });
			expect(store.getIssueById("I200")?.lastReadSeq).toBe(13);
			expect(container.querySelector("[data-inbox-item='I200']")?.getAttribute("data-inbox-unread")).toBe("false");

			// 6. Switch to needs_decision issue I201: unread before viewing seq 22, then clears once read while I201
			// stays in Pending with 「等你拍板」 label.
			act(() => {
				root.render(
					<div>
						<InboxRail selectedIssueId="I201" onSelectIssue={() => {}} store={store} />
						<ChatPane selectedIssue={decisionIssue} issueId="I201" store={store} />
					</div>,
				);
			});
			expect(container.querySelector("[data-inbox-item='I201']")?.getAttribute("data-inbox-unread")).toBe("true");
			const io2 = MockIntersectionObserver.instances[MockIntersectionObserver.instances.length - 1]!;
			const decLastEl = container.querySelector<HTMLElement>("[data-unread-seq='22']")!;
			act(() => {
				io2.trigger([decLastEl], true);
				vi.advanceTimersByTime(300);
			});
			expect(store.getIssueById("I201")?.lastReadSeq).toBe(22);
			expect(container.querySelector("[data-inbox-item='I201']")?.getAttribute("data-inbox-unread")).toBe("false");
			expect(container.querySelector("[data-inbox-item='I201']")?.getAttribute("data-inbox-zone")).toBe("pending");
			expect(container.querySelector("[data-inbox-item='I201']")?.textContent).toContain("等你拍板");
			expect(fetchSpy).toHaveBeenCalled();
		});

	it("3. Embedded ![[...]] starts on the issue, activates an artifact on card click, and manual 标为未读 never opens artifacts",
		async () => {
			const requests: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const method = init?.method ?? "GET";
				const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
				requests.push({ url, method, body });
				if (url.includes("/api/issues/I301/read")) {
					return new Response(
						JSON.stringify({ ok: true, issueId: "I301", manualUnread: false, tabSeenAt: body.tabSeen ?? {} }),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				if (url.includes("/api/issues/I301/unread")) {
					return new Response(
						JSON.stringify({ ok: true, issueId: "I301", manualUnread: true }),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response(
					JSON.stringify({
						id: "I301",
						title: "工单详情",
						body: "参考链接 [[deliver/ref.md]]\n\n![[deliver/spec.md]]",
						status: "todo",
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}) as unknown as typeof fetch;
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchImpl);

			const embedOnlyIssue = makeIssue({
				id: "I301",
				title: "仅嵌入文件不弹窗",
				hasArtifacts: true,
				artifactCount: 1,
				artifactTabs: [{ id: "path:deliver/spec.md", kind: "md", label: "spec.md", path: "deliver/spec.md" }],
			});
			const store = makeStore([embedOnlyIssue]);
			seedOwnerRail(store, {
				recent: [railItemFromIssue(embedOnlyIssue, { section: "recent", attentionKind: null, isUnread: false })],
			});
			const cache = new ColdCache();

			// A. Issue with ![[...]] and artifactTabs stays on the issue; ![[...]] renders as compact card and [[...]] as inline link
			act(() => {
				root.render(
					<WorkbenchShell
						store={store}
						viewportWidth={1440}
						defaultSelectedIssueId="I301"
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
						artifactsPanel={(ctx) => <div data-active-artifact={ctx.activeArtifactTab?.path ?? ""} />}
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
			expect(container.querySelector('[data-ref-embed-card="deliver/spec.md"]')).not.toBeNull();
			expect(container.querySelector('a[data-ref="deliver/ref.md"]')).not.toBeNull();

			// B. Clicking embedded ![[deliver/spec.md]] card activates deliver/spec.md
			act(() => {
				container.querySelector<HTMLButtonElement>('[data-ref="deliver/spec.md"][data-ref-embed="card"]')?.click();
			});
			expect(shell()?.dataset.artifactsOpen).toBe("true");
			expect(container.querySelector("[data-active-artifact]")?.getAttribute("data-active-artifact"))
				.toBe("deliver/spec.md");

			// C. Close artifact drawer, click 「标为未读」 -> posts /unread, marks the issue unread, stays on the issue
			act(() => {
				container.querySelector<HTMLButtonElement>("[data-tab-id='issue']")?.click();
			});
			expect(shell()?.dataset.artifactsOpen).toBe("false");

			act(() => {
				container.querySelector<HTMLButtonElement>("[data-issue-more-trigger]")?.click();
			});
			const markUnreadBtn = container.querySelector<HTMLButtonElement>("[data-action-mark-unread]");
			expect(markUnreadBtn).not.toBeNull();
			expect(markUnreadBtn?.textContent).toContain("标为未读");
			await act(async () => {
				markUnreadBtn!.click();
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(requests.some((r) => r.url === "/api/issues/I301/unread")).toBe(true);
			expect(store.getIssueById("I301")?.manualUnread).toBe(true);
			expect(container.querySelector("[data-inbox-item='I301']")?.getAttribute("data-inbox-unread")).toBe("true");
			expect(container.querySelector("[data-inbox-unread-dot='I301']")).toBeNull();
			expect(shell()?.dataset.artifactsOpen).toBe("false");
			act(() => container.querySelector<HTMLButtonElement>("[data-inbox-main-chat]")!.click());
			expect(container.querySelector("[data-inbox-unread-dot='I301']")).not.toBeNull();
		});

	it(
		"4. Subtle 「新」 deliverable tab badge clears via POST /api/issues/:id/read { tabSeen } on tab " +
			"open, and todo label is 待办",
		async () => {
			const readBodies: Array<Record<string, unknown>> = [];
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url.includes("/read")) {
					const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
					readBodies.push(body);
					return new Response(
						JSON.stringify({ ok: true, issueId: "I400", tabSeenAt: body.tabSeen ?? {} }),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response("# Spec", { status: 200, headers: { "content-type": "text/markdown" } });
			}) as unknown as typeof fetch;

			const tabOld: WireArtifactTab = { id: "t-old", kind: "md", label: "old.md", path: "deliver/old.md",
				updatedAt: CUTOVER - 5_000 };
			const tabNew: WireArtifactTab = { id: "t-new", kind: "md", label: "new.md", path: "deliver/new.md",
				updatedAt: NOW - 1_000 };
			const issue = makeIssue({
				id: "I400",
				title: "交付物新徽标与状态标签验证",
				status: "todo",
				state: "todo",
				hasArtifacts: true,
				artifactCount: 2,
				artifactTabs: [tabOld, tabNew],
				tabSeenAt: {},
			});
			const store = makeStore([issue]);

			// Status label de-collision: todo -> 待办 (never 待处理)
			expect(ISSUE_COLUMN_META.todo.label).toBe("待办");
			expect(classifyIssue(issue).label).toBe("待办");
			expect(isDeliverableTabNew(tabOld, {}, CUTOVER)).toBe(false);
			expect(isDeliverableTabNew(tabNew, {}, CUTOVER)).toBe(true);

			act(() => {
				root.render(
					<ArtifactsPane
						issue={issue}
						issueId="I400"
						tabs={[tabOld, tabNew]}
						store={store}
						cache={new ColdCache()}
						fetchImpl={fetchImpl}
					/>,
				);
			});

			// Pre-cutover tab has NO 新 badge; post-cutover unseen tab shows subtle 新 badge
			expect(container.querySelector("[data-artifact-tab-new='t-old']")).toBeNull();
			expect(container.querySelector("[data-artifact-tab-new='t-new']")?.textContent?.trim()).toBe("新");
			expect(container.querySelector("[data-artifact-tab-new='t-new']")?.className.split(" "))
				.toEqual(expect.arrayContaining(["size-1.5", "rounded-pill", "bg-accent"]));

			// Clicking t-new posts { tabSeen: { 'deliver/new.md': tabNew.updatedAt } } and clears the 新 badge
			await act(async () => {
				container.querySelector<HTMLButtonElement>("[data-tab-id='t-new']")?.click();
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(readBodies).toEqual([{ tabSeen: { "deliver/new.md": tabNew.updatedAt } }]);
			expect(container.querySelector("[data-artifact-tab-new='t-new']")).toBeNull();
		});

	it(
		"5. All-read thread keeps bottom scroll without divider; pre-cutover messages stay read; short " +
			"unread thread settles via viewport",
		() => {
			vi.useFakeTimers();
			globalThis.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver;

			const posted: Array<Record<string, unknown>> = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				if (!String(input).endsWith("/read")) {
					return new Response(JSON.stringify({ ok: true, replies: [] }), { status: 200, headers: {
						"content-type": "application/json" } });
				}
				posted.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return new Response(JSON.stringify({ ok: true, lastReadSeq: 50, manualUnread: false }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			});

			const readIssue = makeIssue({ id: "I500", title: "全部已读线程", latestUnreadSeq: 30, lastReadSeq: 30 });
			const preCutoverIssue = makeIssue({ id: "I501", title: "切线前历史消息", latestUnreadSeq: 0, lastReadSeq: 0 });
			const shortUnreadIssue = makeIssue({ id: "I502", title: "短未读线程", ownerSignal: "notify",
				latestUnreadSeq: 50, lastReadSeq: 40 });
			const msgs: WireMessage[] = [
				{ id: "inbox:29", seq: 29, threadId: "issue:I500", issueId: "I500", senderId: "worker-1",
					role: "agent", text: "已读 29", createdAt: NOW - 20_000, seenAt: NOW - 10_000 },
				{ id: "inbox:30", seq: 30, threadId: "issue:I500", issueId: "I500", senderId: "worker-1",
					role: "agent", text: "已读 30", createdAt: NOW - 15_000, seenAt: NOW - 10_000 },
				{ id: "inbox:1", seq: 1, threadId: "issue:I501", issueId: "I501", senderId: "worker-1",
					role: "agent", text: "切线前旧消息", createdAt: CUTOVER - 10_000, seenAt: null },
				{ id: "inbox:50", seq: 50, threadId: "issue:I502", issueId: "I502", senderId: "worker-1",
					role: "agent", text: "短线程新消息", createdAt: NOW - 2_000, seenAt: null },
			];
			const store = makeStore([readIssue, preCutoverIssue, shortUnreadIssue], msgs);

			// A. All-read thread -> no unread divider
			act(() => {
				root.render(<ChatPane selectedIssue={readIssue} issueId="I500" store={store} />);
			});
			expect(container.querySelector("[data-unread-divider]")).toBeNull();
			expect(container.querySelector("[data-unread-seq]")).toBeNull();

			// B. Pre-cutover messages -> never marked unread or showing divider
			act(() => {
				root.render(<ChatPane selectedIssue={preCutoverIssue} issueId="I501" store={store} />);
			});
			expect(container.querySelector("[data-unread-divider]")).toBeNull();
			expect(container.querySelector("[data-unread-seq]")).toBeNull();

			// C. Short unread thread -> entire thread enters viewport immediately, settles after 250ms and clears red dot
			act(() => {
				root.render(<ChatPane selectedIssue={shortUnreadIssue} issueId="I502" store={store} />);
			});
			const shortUnreadEl = container.querySelector<HTMLElement>("[data-unread-seq='50']")!;
			expect(shortUnreadEl).not.toBeNull();
			const io = MockIntersectionObserver.instances[MockIntersectionObserver.instances.length - 1]!;
			act(() => {
				io.trigger([shortUnreadEl], true);
				vi.advanceTimersByTime(300);
			});
			expect(posted).toEqual([{ lastReadSeq: 50 }]);
			expect(store.getIssueById("I502")?.lastReadSeq).toBe(50);
		});
});
