// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { hasIssueRedDot, isIssueMessageUnread } from "@/core/state/issue-classify.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { normalizeIssueReplies } from "@/data/issue-replies.ts";
import { normalizeIncomingMessage } from "@/data/sync-store-normalizers.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { MessageRow } from "@/features/chat/MessageRow.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { IssueRepliesSection } from "@/features/issue/IssueRepliesSection.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { railItemFromIssue, seedOwnerRail } from "../helpers/owner-rail.ts";
import { makeBootstrap, makeIssue as makeIssueBase } from "../helpers/fixtures.ts";

const NOW = 1_765_100_000_000;

function makeIssue(id: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return makeIssueBase({
		id,
		title: `工单 ${id}`,
		status: "doing",
		state: "doing",
		priority: 1,
		projectId: null,
		assigneeId: "agent1",
		createdBy: "user",
		updatedAt: NOW - 1_000,
		...overrides,
	});
}

function hydrateStore(issues: WireIssueSummary[], recentMessages: WireMessage[] = []): SyncStore {
	const store = new SyncStore();
	const bootstrap: BootstrapResponse = makeBootstrap({
		epoch: "ep-i3832",
		seq: 100,
		serverTime: NOW,
		actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
		openIssues: issues,
		recentMessages,
	});
	store.hydrate(bootstrap);
	return store;
}

const flushMicrotasks = async () => {
	for (let i = 0; i < 6; i += 1) {
		await act(async () => {
			await Promise.resolve();
		});
	}
};

describe("close-event timeline divider, hide spec-drift on closed issues, and client pending-inbox guard", () => {
	let container: HTMLDivElement | null = null;
	let root: Root | null = null;

	const mount = () => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		return { container, root };
	};

	afterEach(async () => {
		if (root) {
			await act(async () => {
				root?.unmount();
			});
			root = null;
		}
		container?.remove();
		container = null;
	});

	it(
		"1a. renders issue.closed in MessageRow as a centered system timeline divider (no Leaf Agent " +
			"speaker name, chat bubble, or boxy badge)",
		async () => {
		const store = hydrateStore([]);
		const msg = normalizeIncomingMessage({
			id: "inbox:86928",
			seq: 86928,
			threadId: "issue:I3775",
			issueId: "I3775",
			senderId: "agent1",
			senderName: "Leaf Agent",
			role: "assistant",
			kind: "issue.closed",
			text: "已合并上线并通过验收",
			createdAt: NOW,
			meta: { status: "done" },
		});

		const { container: el, root: r } = mount();
		await act(async () => {
			r.render(<MessageRow message={msg} store={store} unreadSeq={86928} />);
		});

		const divider = el.querySelector("[data-issue-close-event]");
		expect(divider).not.toBeNull();
		expect(divider?.getAttribute("role")).toBe("separator");
		expect(divider?.querySelector("time")?.classList.contains("opacity-80")).toBe(false);
		expect(divider?.getAttribute("data-message-align")).toBe("center");
		expect(divider?.getAttribute("data-issue-close-status")).toBe("done");
		expect(divider?.getAttribute("data-unread-seq")).toBeNull();
		expect(el.querySelector("[data-agent-bubble]")).toBeNull();
		expect(el.querySelector("[data-user-bubble]")).toBeNull();
		expect(el.querySelector("[data-issue-close-badge]")).toBeNull();
		expect(el.textContent).not.toContain("Leaf Agent");
		expect(el.textContent).toContain("已完成");
		expect(el.querySelector("[data-issue-close-summary]")?.textContent).toContain("已合并上线并通过验收");
	});

	it("1b. renders issue.closed in IssueRepliesSection as a centered system divider without speaker name or badge",
		async () => {
		const replies = normalizeIssueReplies(
			[
				{
					id: "inbox:901",
					seq: 901,
					senderId: "agent1",
					senderName: "Leaf Agent",
					kind: "issue.closed",
					status: "done",
					text: "",
					createdAt: NOW,
				},
			],
			"I3775",
		);

		const { container: el, root: r } = mount();
		await act(async () => {
			r.render(
				<IssueRepliesSection
					replies={replies}
					attachedTraces={{ byMessageId: new Map(), standaloneTraces: [] }}
					liveActorId={undefined}
					liveTurn={null}
					activeArtifactTarget={null}
					onRefClick={vi.fn()}
				/>,
			);
		});

		const divider = el.querySelector("[data-issue-close-event]");
		expect(divider).not.toBeNull();
		expect(divider?.getAttribute("role")).toBe("separator");
		expect(divider?.querySelector("time")?.classList.contains("opacity-80")).toBe(false);
		expect(el.textContent).not.toContain("Leaf Agent");
		expect(el.textContent).toContain("已完成");
	});

	it("2. hides 「尚未同步到正文」 banner on closed issues and open issues", async () => {
		const baseTs = NOW - 60_000;
		const makeFetch = (status: string) =>
			vi.fn(async () =>
				new Response(
					JSON.stringify({
						id: "I3775",
						title: "已完结工单正文",
						status,
						state: status,
						body: "最终正文内容。",
						createdAt: baseTs - 10_000,
						updatedAt: baseTs,
						bodyUpdatedAt: baseTs,
						meta: { specState: "aligning" },
						replyMeta: [
							{ id: "inbox:1", createdAt: baseTs + 1_000, kind: "reply", role: "assistant" },
							{ id: "inbox:2", createdAt: baseTs + 2_000, kind: "user", role: "user" },
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
			) as unknown as typeof fetch;

		const closedStore = hydrateStore([makeIssue("I3775", { status: "done", state: "done", updatedAt: baseTs })]);
		const { container: el, root: r } = mount();
		act(() => {
			r.render(
				<IssueDetailPane
					issueId="I3775"
					showReplies={false}
					store={closedStore}
					cache={new ColdCache()}
					fetchImpl={makeFetch("done")}
				/>,
			);
		});
		await flushMicrotasks();

		expect(el.querySelector("[data-issue-spec-drift]")).toBeNull();

		const openStore = hydrateStore([makeIssue("I3775", { status: "doing", state: "doing", updatedAt: baseTs })]);
		act(() => {
			r.render(
				<IssueDetailPane
					issueId="I3775"
					showReplies={false}
					store={openStore}
					cache={new ColdCache()}
					fetchImpl={makeFetch("doing")}
				/>,
			);
		});
		await flushMicrotasks();

		expect(el.querySelector("[data-issue-spec-drift]")).toBeNull();
	});

	it(
		"3a. preserves red dots on closed issues with projected unread delivery while blocking quiet " +
			"closed issues and issue.closed events",
		async () => {
		const closedQuiet = makeIssue("I3775", {
			title: "已关闭无未读交付工单",
			status: "done",
			state: "done",
			ownerSignal: "quiet",
			notifyAt: NOW - 500,
			latestUnreadSeq: 0,
			lastReadSeq: 0,
			manualUnread: false,
		});
		const closedWithStaleState = makeIssue("I3776", {
			title: "status=done 但保留未读交付",
			status: "done",
			state: "open",
			ownerSignal: "quiet",
			notifyAt: NOW - 400,
			latestUnreadSeq: 86929,
			lastReadSeq: 0,
		});
		const openUnread = makeIssue("I3777", {
			title: "真正未完结待阅工单",
			status: "doing",
			state: "doing",
			ownerSignal: "notify",
			notifyAt: NOW - 300,
			latestUnreadSeq: 86930,
			lastReadSeq: 0,
		});

		expect(hasIssueRedDot(closedQuiet)).toBe(false);
		expect(hasIssueRedDot(closedWithStaleState)).toBe(true);
		expect(hasIssueRedDot(openUnread)).toBe(true);

		const closeMsg = normalizeIncomingMessage({
			id: "inbox:86928",
			seq: 86928,
			threadId: "issue:I3775",
			issueId: "I3775",
			senderId: "agent1",
			senderName: "Leaf Agent",
			role: "assistant",
			kind: "issue.closed",
			signal: "notify",
			seenAt: null,
			text: "",
			createdAt: NOW,
			meta: { status: "done" },
		});
		expect(isIssueMessageUnread(closeMsg, 0, 0)).toBe(false);

		const store = hydrateStore([closedQuiet, closedWithStaleState, openUnread]);
		seedOwnerRail(store, {
			pending: [railItemFromIssue(openUnread, { attentionKind: "unread", isUnread: true })],
			recent: [
				railItemFromIssue(closedQuiet, { section: "recent", attentionKind: null, isUnread: false }),
				railItemFromIssue(closedWithStaleState, { section: "recent", attentionKind: null, isUnread: false }),
			],
		});
		// sortOpenIssues must exclude status=done even if legacy state='open'
		expect(store.getOpenIssues().map((i) => i.id)).toEqual(["I3777"]);

		store.applyAction({ seq: 101, entityType: "message", entityId: closeMsg.id, op: "upsert",
			payload: closeMsg, ts: NOW });

		const { container: el, root: r } = mount();
		await act(async () => {
			r.render(<InboxRail selectedIssueId={null} onSelectIssue={vi.fn()} store={store} />);
		});

		// Pending count must only count (never or )
		expect(el.querySelector("[data-inbox-count]")?.textContent).toBe("1");
		expect(el.querySelector('[data-inbox-tab="pending"]')?.textContent).toContain("1");

		const item3775 = el.querySelector('[data-inbox-item="I3775"]');
		expect(item3775?.getAttribute("data-inbox-zone")).toBe("recent");
		expect(item3775?.getAttribute("data-inbox-unread")).toBe("false");
		expect(el.querySelector('[data-inbox-unread-dot="I3775"]')).toBeNull();

		const item3776 = el.querySelector('[data-inbox-item="I3776"]');
		expect(item3776?.getAttribute("data-inbox-zone")).toBe("recent");
		expect(item3776?.getAttribute("data-inbox-unread")).toBe("false");
		expect(el.querySelector('[data-inbox-unread-dot="I3776"]')).toBeNull();

		const item3777 = el.querySelector('[data-inbox-item="I3777"]');
		expect(item3777?.getAttribute("data-inbox-zone")).toBe("pending");
		expect(el.querySelector('[data-inbox-unread-dot="I3777"]')).not.toBeNull();

		// Expanded sidebar footer unifies 交付物 / 看板 / 设置 as icon + text buttons
		const footer = el.querySelector("[data-inbox-footer]");
		expect(footer?.querySelector("[data-rail-artifacts]")?.textContent).toBe("交付物");
		expect(footer?.querySelector("[data-rail-kanban]")?.textContent).toBe("看板");
		const settingsBtn = footer?.querySelector("[data-rail-settings]");
		expect(settingsBtn?.textContent).toBe("设置");
		expect(settingsBtn?.className).toContain("gap-1.5");
		expect(settingsBtn?.className).not.toContain("rail-action");
	});

	it("3b. MessageList never renders 「以下为新消息」 or data-unread-seq for closed issues or issue.closed events", async () => {
		const closedIssue = makeIssue("I3775", { status: "done", state: "done", latestUnreadSeq: 86928, lastReadSeq: 0 });
		const store = hydrateStore([closedIssue]);
		const messages: WireMessage[] = [
			normalizeIncomingMessage({
				id: "inbox:86927",
				seq: 86927,
				threadId: "issue:I3775",
				issueId: "I3775",
				senderId: "agent1",
				senderName: "Leaf Agent",
				role: "assistant",
				signal: "notify",
				seenAt: null,
				text: "已完成全部改动。",
				createdAt: NOW - 1_000,
			}),
			normalizeIncomingMessage({
				id: "inbox:86928",
				seq: 86928,
				threadId: "issue:I3775",
				issueId: "I3775",
				senderId: "agent1",
				senderName: "Leaf Agent",
				role: "system",
				kind: "issue.closed",
				signal: "notify",
				seenAt: null,
				text: "",
				createdAt: NOW,
				meta: { status: "done" },
			}),
		];

		const { container: el, root: r } = mount();
		await act(async () => {
			r.render(
				<MessageList
					messages={messages}
					activeIssueId="I3775"
					store={store}
					issueLastReadSeq={0}
					issueLatestUnreadSeq={86928}
				/>,
			);
		});

		expect(el.querySelector("[data-unread-divider]")).toBeNull();
		expect(el.querySelector("[data-unread-seq]")).toBeNull();
		expect(el.querySelector("[data-issue-close-event]")).not.toBeNull();
	});
});
