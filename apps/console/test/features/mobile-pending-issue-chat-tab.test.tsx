// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/app/App.tsx";
import type { WireIssueDetail, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { SyncStore, syncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueHeaderBar } from "@/features/issue/IssueHeaderBar.tsx";
import { WorkbenchShell, type WorkbenchPaneContext } from "@/features/workbench/WorkbenchShell.tsx";
import { flushLazy } from "../helpers/dom.ts";
import { makeBootstrap, makeIssue } from "../helpers/fixtures.ts";
import { makeOwnerRail, makeOwnerRailItem, railItemFromIssue, seedOwnerRail } from "../helpers/owner-rail.ts";

const NOW = Date.UTC(2026, 11, 21, 16, 0, 0);

function jsonRes(body: unknown): Response {
	return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

describe("mobile pending issue defaults to chat tab and shows pending badge", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		window.history.replaceState(null, "", "/");
		Object.defineProperty(window, "innerWidth", { value: 390, configurable: true, writable: true });
		Object.defineProperty(document.documentElement, "clientWidth", { value: 390, configurable: true, writable: true });
		if (typeof HTMLDialogElement !== "undefined") {
			HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute("open", ""); });
			HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute("open"); });
		}
		coldCache.clear();
		syncStore.reset();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("opens pending issue directly into chat pane on mobile mount, async hydration, and non-rail openRef while preserving manual switch to detail", async () => {
		const pendingIssue = makeIssue({ id: "I4851", title: "需要拍板的方案", status: "doing", openRequestCount: 1, ownerSignal: "needs_decision" });
		const normalIssue = makeIssue({ id: "I4852", title: "普通进行中工单", status: "doing", openRequestCount: 0 });
		const closedIssue = makeIssue({ id: "I4853", title: "已关闭工单", status: "done", state: "closed", openRequestCount: 1, ownerSignal: "needs_decision" });
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [pendingIssue, normalIssue, closedIssue], recentMessages: [] }));
		seedOwnerRail(store, {
			pending: [makeOwnerRailItem({
				id: "I4851", title: pendingIssue.title, attentionKind: "needs_reply", openRequestCount: 1,
				openRequests: [{ issueId: "I4851", inboxSeq: 20, requestNum: 1, requestRef: "Q1", senderId: "root", summary: "选方案 A 还是 B？", createdAt: NOW, resolvedAt: null, resolvedReason: null, resolvedBy: null, resolvedSourceSeq: null }],
			})],
			recent: [makeOwnerRailItem({ id: "I4852", title: normalIssue.title, section: "recent", attentionKind: null, openRequestCount: 0, openRequests: [] })],
		});
		const messages: WireMessage[] = [{
			id: "inbox:20", seq: 20, threadId: "issue:I4851", issueId: "I4851",
			senderId: "root", role: "assistant", text: "选方案 A 还是 B？", createdAt: NOW,
		}];
		vi.stubGlobal("fetch", vi.fn(async () => jsonRes({ ...pendingIssue, replies: [] })));

		let latestCtx!: WorkbenchPaneContext;
		const renderShell = (issueId: string | null) => {
			act(() => {
				root.render(
					<WorkbenchShell
						store={store}
						viewportWidth={390}
						defaultSelectedIssueId={issueId}
						issueDetailPanel={(ctx) => {
							latestCtx = ctx;
							return (
								<IssueHeaderBar
									issueId={ctx.selectedIssueId!}
									isModal={false}
									backLabel="收件箱"
									stateMeta={{ column: "doing", label: "进行中", tone: "live", blockers: [] }}
									effectiveIssue={ctx.selectedIssue}
									mobileMode={ctx.isMobile}
									mobileSegment={ctx.mobileSegment}
									onMobileSegmentChange={ctx.setMobileSegment}
									onMobileBack={ctx.mobileBackToInbox}
									store={store}
								/>
							);
						}}
						artifactsPanel={(ctx) => <div data-test-art="">{ctx.activeArtifactTab?.label}</div>}
						chatPanel={(ctx) => {
							latestCtx = ctx;
							return (
								<ChatPane
									store={store}
									messages={messages}
									issueId={ctx.selectedIssueId}
									selectedIssue={ctx.selectedIssue ?? null}
									mobileMode={ctx.isMobile}
									onMobileSegmentChange={ctx.setMobileSegment}
									onMobileBack={ctx.mobileBackToInbox}
									dockedTabs
								/>
							);
						}}
					/>,
				);
			});
		};

		// 1. Direct mount on a pending issue lands in chat
		renderShell("I4851");
		const shell = () => container.querySelector("[data-workbench-shell]")!;
		expect(shell().getAttribute("data-compact-pane")).toBe("chat");
		expect(container.textContent).toContain("选方案 A 还是 B？");
		expect(container.querySelector('[data-mobile-issue-tab="chat"] [data-mobile-chat-pending-badge]')?.textContent).toBe("1");

		// 2. Manual switch to detail stays on detail even after store update and artifact open/close
		act(() => container.querySelector<HTMLButtonElement>('[data-mobile-issue-tab="detail"]')!.click());
		expect(shell().getAttribute("data-compact-pane")).toBe("main");
		expect(container.querySelector('[data-mobile-issue-tab="chat"]')?.getAttribute("data-mobile-chat-pending")).toBe("1");
		expect(container.querySelector('[data-mobile-issue-tab="chat"] [data-mobile-chat-pending-badge]')?.textContent).toBe("1");

		// Owner rail refresh while user is on detail must NOT yank back to chat
		act(() => {
			seedOwnerRail(store, {
				pending: [makeOwnerRailItem({
					id: "I4851", title: pendingIssue.title, attentionKind: "needs_reply", openRequestCount: 2,
					openRequests: [
						{ issueId: "I4851", inboxSeq: 20, requestNum: 1, requestRef: "Q1", senderId: "root", summary: "选方案 A 还是 B？", createdAt: NOW, resolvedAt: null, resolvedReason: null, resolvedBy: null, resolvedSourceSeq: null },
						{ issueId: "I4851", inboxSeq: 21, requestNum: 2, requestRef: "Q2", senderId: "root", summary: "是否今晚发布？", createdAt: NOW + 1000, resolvedAt: null, resolvedReason: null, resolvedBy: null, resolvedSourceSeq: null },
					],
				})],
			});
		});
		expect(shell().getAttribute("data-compact-pane")).toBe("main");
		expect(container.querySelector('[data-mobile-issue-tab="chat"] [data-mobile-chat-pending-badge]')?.textContent).toBe("2");

		// Opening & closing an artifact from detail returns to detail
		act(() => latestCtx.openArtifactTab({ id: "art-1", kind: "md", label: "report.md", path: "deliverables/I4851/report.md" }));
		expect(shell().getAttribute("data-compact-pane")).toBe("artifacts");
		act(() => latestCtx.returnToIssue());
		await flushLazy();
		expect(shell().getAttribute("data-compact-pane")).toBe("main");

		// 3. Opening a non-pending issue defaults to detail
		act(() => latestCtx.selectIssue("I4852"));
		expect(shell().getAttribute("data-compact-pane")).toBe("main");
		expect(container.querySelector('[data-mobile-issue-tab="chat"] [data-mobile-chat-pending-badge]')).toBeNull();

		// Live SSE new request while reading a non-pending issue must NOT hijack mid-read, only light up the badge
		act(() => {
			seedOwnerRail(store, {
				pending: [makeOwnerRailItem({ id: "I4852", title: normalIssue.title, attentionKind: "needs_reply", openRequestCount: 1 })],
			});
		});
		expect(shell().getAttribute("data-compact-pane")).toBe("main");
		expect(container.querySelector('[data-mobile-issue-tab="chat"] [data-mobile-chat-pending-badge]')?.textContent).toBe("1");

		// 4. Opening a pending issue via reference lands directly in chat
		act(() => latestCtx.openRef("I4851"));
		expect(shell().getAttribute("data-compact-pane")).toBe("chat");

		// 5. Closed issue never auto-switches to chat
		act(() => latestCtx.selectIssue("I4853"));
		expect(shell().getAttribute("data-compact-pane")).toBe("main");
	});

	it("auto-focuses chat pane on mobile cold-boot once async owner-rail / bootstrap hydration reveals pending requests", () => {
		const store = new SyncStore();
		vi.stubGlobal("fetch", undefined);
		act(() => {
			root.render(
				<WorkbenchShell
					store={store}
					viewportWidth={390}
					selectedIssueId="I4851"
					issueDetailPanel={<div data-test-detail="">详情</div>}
					chatPanel={<div data-test-chat="">对话</div>}
				/>,
			);
		});
		const shell = container.querySelector("[data-workbench-shell]")!;
		expect(shell.getAttribute("data-compact-pane")).toBe("main");

		// Async hydration arrives with pending request
		act(() => {
			store.hydrate(makeBootstrap({ openIssues: [makeIssue({ id: "I4851", status: "doing" })] }));
			seedOwnerRail(store, {
				pending: [makeOwnerRailItem({ id: "I4851", attentionKind: "needs_reply", openRequestCount: 1 })],
			});
		});
		expect(shell.getAttribute("data-compact-pane")).toBe("chat");
	});

	it("renders pending reply badge and unread dot cleanly in IssueHeaderBar mobile tabs", () => {
		const store = new SyncStore();
		const issue: WireIssueSummary = makeIssue({ id: "I4851", status: "doing", openRequestCount: 1, ownerSignal: "needs_decision" });
		const renderHeader = (effectiveIssue: WireIssueSummary, mobileSegment: "detail" | "chat" = "detail") => {
			act(() => {
				root.render(
					<IssueHeaderBar
						issueId={effectiveIssue.id}
						isModal={false}
						backLabel="收件箱"
						stateMeta={{ column: "doing", label: "进行中", tone: "live", blockers: [] }}
						effectiveIssue={effectiveIssue}
						mobileMode
						mobileSegment={mobileSegment}
						onMobileSegmentChange={() => {}}
						store={store}
					/>,
				);
			});
		};

		// Fallback to effectiveIssue before owner-rail loads
		renderHeader(issue, "detail");
		const chatTab = () => container.querySelector<HTMLButtonElement>('[data-mobile-issue-tab="chat"]')!;
		expect(chatTab().getAttribute("data-mobile-chat-pending")).toBe("1");
		expect(chatTab().getAttribute("aria-label")).toContain("待拍板");
		expect(chatTab().querySelector("[data-mobile-chat-pending-badge]")?.textContent).toBe("1");
		expect(chatTab().className).toContain("text-warn-ink");

		// Owner-rail clears pending request (after reply) -> badge disappears even before issue summary updates
		act(() => {
			seedOwnerRail(store, {
				recent: [makeOwnerRailItem({ id: "I4851", section: "recent", attentionKind: null, openRequestCount: 0, openRequests: [], isUnread: false })],
			});
		});
		expect(chatTab().getAttribute("data-mobile-chat-pending")).toBeNull();
		expect(chatTab().querySelector("[data-mobile-chat-pending-badge]")).toBeNull();

		// Unread-only non-pending issue shows unread dot on inactive chat tab
		act(() => {
			seedOwnerRail(store, {
				pending: [makeOwnerRailItem({ id: "I4851", section: "pending", attentionKind: "unread", openRequestCount: 0, openRequests: [], isUnread: true })],
			});
		});
		expect(chatTab().querySelector("[data-mobile-chat-pending-badge]")).toBeNull();
		expect(chatTab().querySelector("[data-mobile-chat-unread-dot]")).not.toBeNull();
	});

	it("opens /issue/direct URL and Kanban/Artifacts issue links into chat pane at 390px in full App", async () => {
		const pendingIssue = makeIssue({ id: "I4851", title: "待拍板工单", status: "doing", openRequestCount: 1, ownerSignal: "needs_decision" });
		const normalIssue = makeIssue({ id: "I4852", title: "普通工单", status: "doing", openRequestCount: 0 });
		const boot = makeBootstrap({
			epoch: "e-4851",
			onboardingDone: true,
			actors: [{ id: "root", name: "主助手", kind: "root", status: "idle", updatedAt: NOW }],
			openIssues: [pendingIssue, normalIssue],
			recentMessages: [{
				id: "inbox:30", seq: 30, threadId: "issue:I4851", issueId: "I4851",
				senderId: "root", role: "assistant", text: "请确认是否采用方案 A？", createdAt: NOW,
			}],
		});
		const rail = makeOwnerRail({
			pending: [railItemFromIssue(pendingIssue, {
				attentionKind: "needs_reply", openRequestCount: 1,
				openRequests: [{ issueId: "I4851", inboxSeq: 30, requestNum: 1, requestRef: "Q1", senderId: "root", summary: "请确认是否采用方案 A？", createdAt: NOW, resolvedAt: null, resolvedReason: null, resolvedBy: null, resolvedSourceSeq: null }],
			})],
			recent: [railItemFromIssue(normalIssue, { section: "recent", attentionKind: null, openRequestCount: 0, openRequests: [] })],
		});
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/api/issues/owner-rail")) return jsonRes(rail);
			if (url.includes("/api/issues/I4851")) return jsonRes({ ...pendingIssue, body: "# 方案说明", replies: boot.recentMessages } satisfies WireIssueDetail);
			if (url.includes("/api/issues/I4852")) return jsonRes({ ...normalIssue, body: "# 普通说明", replies: [] } satisfies WireIssueDetail);
			if (url.includes("/api/artifacts")) {
				return jsonRes({
					ok: true,
					items: [{ id: "I4851:deliverables/I4851/plan.md", path: "deliverables/I4851/plan.md", name: "plan.md", label: "方案文档", kind: "md", format: "md", issueId: "I4851", issueTitle: pendingIssue.title, issueStatus: "doing", projectId: null, updatedAt: NOW }],
				});
			}
			return jsonRes({});
		});

		syncStore.setAuthState({ authenticated: true, checked: true });
		syncStore.hydrate(boot);
		seedOwnerRail(syncStore, rail);

		// Direct URL /issue/<id> -> lands directly in chat pane
		window.history.replaceState(null, "", "/issue/I4851");
		act(() => { root.render(<App />); });
		await flushLazy(() => !!container.querySelector('textarea[placeholder*="I4851"]'));

		expect(window.location.pathname).toBe("/issue/I4851");
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("chat");
		expect(container.textContent).toContain("请确认是否采用方案 A？");
		expect(container.querySelector('textarea[placeholder*="I4851"]')).not.toBeNull();

		// User can switch to detail tab and still see pending badge on chat tab
		act(() => container.querySelector<HTMLButtonElement>('[data-mobile-issue-tab="detail"]')!.click());
		await flushLazy(() => !!container.querySelector('[data-issue-sticky-header] [data-mobile-issue-tab="chat"]'));
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("main");
		expect(container.querySelector('[data-issue-sticky-header] [data-mobile-issue-tab="chat"] [data-mobile-chat-pending-badge]')?.textContent).toBe("1");

		// Navigate via popstate to non-pending /issue/<id> -> defaults to detail
		window.history.replaceState(null, "", "/issue/I4852");
		act(() => { window.dispatchEvent(new PopStateEvent("popstate", { state: {} })); });
		await flushLazy(() => container.querySelector("[data-issue-detail-pane]")?.getAttribute("data-issue-detail-pane") === "I4852");
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("main");
		expect(container.querySelector('[data-issue-sticky-header] [data-mobile-issue-tab="chat"] [data-mobile-chat-pending-badge]')).toBeNull();

		// Navigate back via popstate to pending /issue/<id> -> defaults to chat again
		window.history.replaceState(null, "", "/issue/I4851");
		act(() => { window.dispatchEvent(new PopStateEvent("popstate", { state: {} })); });
		await flushLazy();
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("chat");

		// Open pending issue from Artifacts library (#查看工单) -> lands directly in chat pane
		window.history.replaceState(null, "", "/artifacts?path=deliverables%2FI4851%2Fplan.md&issue=I4851");
		act(() => { window.dispatchEvent(new PopStateEvent("popstate", { state: {} })); });
		await flushLazy(() => !!container.querySelector('[data-artifact-open-issue="I4851"]'));
		const openIssueBtn = container.querySelector<HTMLButtonElement>('[data-artifact-open-issue="I4851"]')!;
		expect(openIssueBtn).not.toBeNull();
		act(() => openIssueBtn.click());
		await flushLazy(() => window.location.pathname === "/issue/I4851");
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("chat");

		// Open pending issue from Kanban board -> lands directly in chat pane
		window.history.replaceState(null, "", "/board");
		act(() => { window.dispatchEvent(new PopStateEvent("popstate", { state: {} })); });
		await flushLazy(() => !!container.querySelector('[data-kanban-card="I4851"]'));
		act(() => container.querySelector<HTMLElement>('[data-kanban-card="I4851"]')!.click());
		await flushLazy(() => window.location.pathname === "/issue/I4851");
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("chat");
	});
});
