// @vitest-environment jsdom
import type { BootstrapResponse, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { draftKeyForIssue, resetDraftMemory, writeDraftQuote } from "@/core/state/drafts.ts";
import { ColdCache, coldCache } from "@/data/cold-cache.ts";
import { matchesReplyAnchor, normalizeIssueReplies } from "@/data/issue-replies.ts";
import { SyncStore, syncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { IssueRepliesSection } from "@/features/issue/IssueRepliesSection.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

async function flushUntil(predicate: () => boolean, attempts = 25): Promise<void> {
	for (let i = 0; i < attempts; i += 1) {
		await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
		if (predicate()) return;
	}
}

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.UTC(2026, 11, 22, 8, 50, 0);

function makeIssue(overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return {
		id: "I5124",
		title: "工单引用草稿刷新后跳转定位",
		state: "doing",
		status: "doing",
		priority: 1,
		assigneeId: "agent1",
		hasArtifacts: false,
		artifactCount: 0,
		sources: [],
		updatedAt: NOW,
		...overrides,
	};
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return {
		epoch: "ep-i5124",
		dbEpoch: "db-i5124",
		minSeq: 0,
		seq: 100,
		serverTime: NOW,
		build: "test",
		actors: [
			{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW },
		],
		openIssues: [],
		issueDeps: [],
		recentMessages: [],
		unreadRepliesCount: 0,
		...overrides,
	};
}

function jsonRes(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function mockScrollMetrics(el: HTMLElement, { scrollHeight, clientHeight }: { scrollHeight: number; clientHeight: number }) {
	Object.defineProperty(el, "scrollHeight", { configurable: true, value: scrollHeight });
	Object.defineProperty(el, "clientHeight", { configurable: true, value: clientHeight });
	Object.defineProperty(el, "getBoundingClientRect", {
		configurable: true,
		value: () => ({ width: 520, height: clientHeight, top: 0, left: 0, right: 520, bottom: clientHeight, x: 0, y: 0, toJSON: () => ({}) }),
	});
}

describe("issue quote draft jump survives recentMessages eviction & inbox:N / N ID mismatch", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		localStorage.clear();
		resetDraftMemory();
		coldCache.clear();
		syncStore.reset();
	});

	afterEach(() => {
		act(() => { root.unmount(); });
		container.remove();
		localStorage.clear();
		resetDraftMemory();
		coldCache.clear();
		syncStore.reset();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it("repro: persisted inbox:176 quote in issue chat jumps and highlights after reload when reply is evicted from recentMessages and /api/issues/:id returns numeric id", async () => {
		const issue = makeIssue();
		// After 28 main chat turns and page reload, recentMessages no longer contains inbox:176
		const recentMainMsgs: WireMessage[] = Array.from({ length: 50 }, (_, i) => ({
			id: `inbox:${200 + i}`,
			seq: 1_000_000_200 + i,
			threadId: "main",
			issueId: null,
			role: i % 2 === 0 ? "user" : "assistant",
			senderId: i % 2 === 0 ? "user" : "agent1",
			text: `主聊推进消息 #${i}`,
			createdAt: NOW - (50 - i) * 1000,
		}));

		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [issue], recentMessages: recentMainMsgs }));

		// Quote draft was saved while inbox:176 was still in live SyncStore
		const draftKey = draftKeyForIssue("I5124");
		writeDraftQuote(draftKey, {
			scopeKey: draftKey,
			sourceMessageId: "inbox:176",
			sourceSeq: 1_000_000_176,
			authorLabel: "Master",
			excerpt: "这是工单里的目标回复 176",
		});

		// Simulate issue detail returning 30 replies where target is #176 near the top (virtualized out when scrolled to bottom)
		// Legacy / pre-fix payload shape: numeric `id: "176"` with `ref: "inbox:176"`, `seq: 176`
		const detailReplies = Array.from({ length: 30 }, (_, i) => {
			const seq = 175 + i;
			return {
				id: String(seq),
				ref: `inbox:${seq}`,
				seq,
				sender_id: i % 2 === 0 ? "user" : "agent1",
				from: i % 2 === 0 ? "user" : "agent1",
				to: i % 2 === 0 ? "agent1" : "user",
				kind: i % 2 === 0 ? "user" : "report",
				about: "I5124",
				text: seq === 176 ? "这是工单里的目标回复 176" : `工单历史回复 #${seq}`,
				at: NOW - (100 - i) * 1000,
			};
		});

		const fetchSpy = vi.fn(async () => jsonRes({ ...issue, body: "工单正文", replies: detailReplies }));
		const fetchImpl = fetchSpy as unknown as typeof fetch;
		const cache = new ColdCache();

		act(() => {
			root.render(<ChatPane store={store} selectedIssue={issue} issueId="I5124" cache={cache} fetchImpl={fetchImpl} />);
		});
		await flushUntil(() => fetchSpy.mock.calls.length > 0 && container.querySelectorAll("[data-message-id]").length > 0);

		const scroller = container.querySelector<HTMLDivElement>("[data-message-list] .overflow-y-auto")!;
		mockScrollMetrics(scroller, { scrollHeight: 30 * 96, clientHeight: 500 });
		scroller.scrollTop = 30 * 96 - 500;
		act(() => { scroller.dispatchEvent(new Event("scroll")); });

		// Target reply is virtualized out at bottom initially
		expect(container.querySelector('[data-message-id="inbox:176"]')).toBeNull();
		expect(container.querySelector('[data-message-id="176"]')).toBeNull();

		// Click the persisted quote jump strip
		const jumpBtn = container.querySelector<HTMLButtonElement>('[data-quote-jump="inbox:176"]')!;
		expect(jumpBtn).not.toBeNull();
		act(() => { jumpBtn.click(); });

		// Must scroll up toward index 1, render canonical data-message-id="inbox:176", and highlight it
		expect(scroller.scrollTop).toBeLessThan(500);
		const targetEl = container.querySelector<HTMLElement>('[data-message-id="inbox:176"]');
		expect(targetEl).not.toBeNull();
		expect(targetEl?.getAttribute("data-quote-highlighted")).toBe("true");
		expect(targetEl?.className).toContain("quote-target-flash");
	});

	it("normalizeIssueReplies canonicalizes numeric inbox reply IDs to inbox:N while preserving non-inbox IDs", () => {
		const replies = normalizeIssueReplies([
			{ id: "176", ref: "inbox:176", seq: 176, sender_id: "agent1", to: "user", kind: "report", text: "with ref", at: NOW - 3000 },
			{ id: "177", seq: 177, sender_id: "agent1", to: "user", kind: "report", text: "numeric only", at: NOW - 2000 },
			{ id: "msg-hist-7", seq: 7, sender_id: "agent1", to: "user", kind: "report", text: "non-inbox hist row", at: NOW - 1000 },
		], "I5124");
		expect(replies.map((m) => m.id)).toEqual(["inbox:176", "inbox:177", "msg-hist-7"]);
	});

	it("MessageList fallback matching handles inbox:N <-> N in both directions without false-matching messages_meta hist rows", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());

		// Direction 1: DOM message has bare numeric id "176" (virtualized out at bottom), quoteJump targets "inbox:176"
		const bareMessages: WireMessage[] = Array.from({ length: 25 }, (_, i) => ({
			id: String(175 + i),
			seq: 175 + i,
			threadId: "issue:I5124",
			issueId: "I5124",
			role: "assistant",
			senderId: "agent1",
			text: `Bare numeric reply ${175 + i}`,
			createdAt: NOW - (25 - i) * 1000,
			seenAt: NOW,
		}));
		act(() => {
			root.render(<MessageList store={store} messages={bareMessages} activeIssueId="I5124" />);
		});
		const scroller = container.querySelector<HTMLDivElement>("[data-message-list] .overflow-y-auto")!;
		mockScrollMetrics(scroller, { scrollHeight: 25 * 96, clientHeight: 500 });
		scroller.scrollTop = 25 * 96 - 500;
		act(() => { scroller.dispatchEvent(new Event("scroll")); });
		expect(container.querySelector('[data-message-id="176"]')).toBeNull();

		act(() => {
			root.render(
				<MessageList
					store={store}
					messages={bareMessages}
					activeIssueId="I5124"
					highlightedMessageId="inbox:176"
					quoteJump={{ messageId: "inbox:176", seq: 1 }}
				/>,
			);
		});
		expect(scroller.scrollTop).toBeLessThan(500);
		const bareTarget = container.querySelector<HTMLElement>('[data-message-id="176"]');
		expect(bareTarget).not.toBeNull();
		expect(bareTarget?.getAttribute("data-quote-highlighted")).toBe("true");

		// Direction 2: DOM message has canonical "inbox:176", legacy persisted quoteJump targets bare "176"
		const canonicalMessages: WireMessage[] = [
			{
				id: "inbox:176",
				seq: 1_000_000_176,
				threadId: "issue:I5124",
				issueId: "I5124",
				role: "assistant",
				senderId: "agent1",
				text: "Canonical reply 176",
				createdAt: NOW - 2000,
			},
			// Non-inbox hist row with seq=7 must NOT match inbox:7
			{
				id: "msg-hist-7",
				seq: 7,
				threadId: "issue:I5124",
				issueId: "I5124",
				role: "assistant",
				senderId: "agent1",
				text: "Hist row 7",
				createdAt: NOW - 1000,
			},
		];
		act(() => {
			root.render(
				<MessageList
					store={store}
					messages={canonicalMessages}
					activeIssueId="I5124"
					highlightedMessageId="176"
					quoteJump={{ messageId: "176", seq: 2 }}
				/>,
			);
		});
		const canonicalTarget = container.querySelector<HTMLElement>('[data-message-id="inbox:176"]');
		expect(canonicalTarget?.getAttribute("data-quote-highlighted")).toBe("true");

		// Non-inbox hist row safety check
		act(() => {
			root.render(
				<MessageList
					store={store}
					messages={canonicalMessages}
					activeIssueId="I5124"
					highlightedMessageId="inbox:7"
					quoteJump={{ messageId: "inbox:7", seq: 3 }}
				/>,
			);
		});
		const histRow = container.querySelector<HTMLElement>('[data-message-id="msg-hist-7"]');
		expect(histRow).not.toBeNull();
		expect(histRow?.getAttribute("data-quote-highlighted")).toBeNull();
	});

	it("matchesReplyAnchor and IssueRepliesSection handle inbox:N <-> N mismatches", async () => {
		expect(matchesReplyAnchor({ id: "176", seq: 176 }, { id: "inbox:176", seq: 1_000_000_176 })).toBe(true);
		expect(matchesReplyAnchor({ id: "inbox:176", seq: 176 }, { id: "176", seq: 0 })).toBe(true);
		expect(matchesReplyAnchor({ id: "msg-hist-7", seq: 7 }, { id: "inbox:7", seq: 1_000_000_007 })).toBe(false);

		const bareReply: WireMessage = {
			id: "176",
			seq: 176,
			threadId: "issue:I5124",
			issueId: "I5124",
			role: "assistant",
			senderId: "agent1",
			text: "Bare reply in IssueRepliesSection",
			createdAt: NOW,
		};
		act(() => {
			root.render(
				<IssueRepliesSection
					replies={[bareReply]}
					attachedTraces={{ byMessageId: new Map(), standaloneTraces: [] }}
					liveActorId="agent1"
					liveTurn={null}
					activeArtifactTarget={null}
					onRefClick={vi.fn()}
					highlightedReplyId="inbox:176"
				/>,
			);
		});
		const replyRow = container.querySelector<HTMLElement>('[data-issue-reply="176"]');
		expect(replyRow?.dataset.quoteHighlighted).toBe("true");
	});
});
