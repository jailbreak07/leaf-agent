// @vitest-environment jsdom
import { classifyMessageSource, feedItemToWireMessage, normalizeIncomingMessage } from "@/data/sync-store-normalizers.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeBootstrap } from "../helpers/fixtures.ts";

describe("Bug 2 regression: runtime auth_required & kind=alert never leak as worker chat bubbles", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
	});

	it("classifies kind=alert, meta.event=runner.runtime.auth_required, engine_halt_alert, and legacy WARN: Runtime text as system notices, not worker bubbles", () => {
		const now = Date.UTC(2026, 11, 16, 11, 0, 0);

		// 1. Structured kind=alert with worker senderId/role=agent (defense-in-depth even if backend omits role=system)
		const structuredAuth = classifyMessageSource({
			id: "inbox:901",
			threadId: "main",
			senderId: "del-sim-worker1",
			senderName: "Worker One",
			role: "agent",
			kind: "alert",
			meta: { event: "runner.runtime.auth_required" },
			text: "运行槽位 acct-alpha 登录已失效",
			createdAt: now,
		});
		expect(structuredAuth).toEqual({
			role: "system",
			isSystemNotice: true,
			label: "系统告警",
			tone: "warn",
		});

		// 2. Structured meta.event alone (without kind=alert or EXPLICIT_ALERT_TEXT_RE prefix)
		const eventOnly = classifyMessageSource({
			id: "inbox:902",
			threadId: "main",
			senderId: "del-sim-worker2",
			senderName: "Worker Two",
			role: "agent",
			meta: { event: "runner.runtime.halted_fatal" },
			text: "Slot halted due to 403",
			createdAt: now + 1000,
		});
		expect(eventOnly).toEqual({
			role: "system",
			isSystemNotice: true,
			label: "系统告警",
			tone: "danger",
		});

		// 3. Legacy raw WARN: Runtime English stderr row with no kind/meta
		const legacyRaw = classifyMessageSource({
			id: "inbox:903",
			threadId: "main",
			senderId: "del-sim-worker3",
			senderName: "del-sim-worker3",
			role: "agent",
			text: "WARN: Runtime acct-alpha (pool:agy) quarantined (AUTH_REQUIRED): Error: authentication required. Run 'agy' to log in.",
			createdAt: now + 2000,
		});
		expect(legacyRaw).toEqual({
			role: "system",
			isSystemNotice: true,
			label: "系统告警",
			tone: "warn",
		});

		// 4. feedItemToWireMessage preserves alert author/event metadata
		const fromFeed = normalizeIncomingMessage(
			feedItemToWireMessage(
				{
					kind: "event",
					at: now + 3000,
					text: "运行槽位 acct-alpha 已隔离",
					ref: "inbox:904",
					from: "alert",
					author: { kind: "alert", human: false },
					event: "runner.runtime.auth_required",
					seq: 1_000_000_904,
				},
				new Map(),
			),
		);
		expect(fromFeed.role).toBe("system");
		expect(fromFeed.kind).toBe("alert");
		expect(fromFeed.meta?.event).toBe("runner.runtime.auth_required");
	});

	it("folds runtime auth_required alerts into collapsed NoticeGroup in ChatPane with 0 worker bubbles and 0 unreadRepliesCount", () => {
		const now = Date.UTC(2026, 11, 16, 11, 5, 0);
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			epoch: "ep-bug2",
			serverTime: now,
			actors: [
				{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: now },
				{ id: "del-sim-w1", name: "Worker One", kind: "worker", status: "idle", updatedAt: now },
			],
			recentMessages: [
				{
					id: "msg-owner-1",
					threadId: "main",
					senderId: "user",
					senderName: "Owner",
					role: "user",
					text: "哈喽？",
					createdAt: now,
				},
				{
					id: "inbox:910",
					threadId: "main",
					senderId: "del-sim-w1",
					senderName: "Worker One",
					role: "agent",
					kind: "alert",
					meta: { kind: "alert", event: "runner.runtime.auth_required" },
					text: "WARN: Runtime acct-alpha (pool:agy) quarantined (AUTH_REQUIRED): Error: authentication required.",
					createdAt: now + 1000,
				},
			],
		}));

		// Live SSE alert upsert must ALSO normalize to system notice
		store.applyAction({
			seq: 11,
			entityType: "message",
			entityId: "inbox:911",
			op: "upsert",
			payload: {
				id: "inbox:911",
				threadId: "main",
				senderId: "del-sim-w1",
				senderName: "Worker One",
				role: "agent",
				meta: { event: "runner.runtime.auth_required" },
				text: "运行槽位 acct-beta 登录已失效",
				createdAt: now + 2000,
			},
		});

		act(() => {
			root.render(<ChatPane store={store} issueId={null} />);
		});

		// Zero ugly worker chat bubbles!
		expect(container.querySelectorAll("[data-agent-bubble]").length).toBe(0);

		// Both alerts folded into one collapsed NoticeGroup by default
		const noticeGroupBtn = container.querySelector<HTMLButtonElement>("[data-notice-group] > button");
		expect(noticeGroupBtn).not.toBeNull();
		expect(noticeGroupBtn?.textContent).toContain("2 条系统通知");

		// Expand to verify structured alert rendering & label
		act(() => {
			noticeGroupBtn?.click();
		});
		for (const id of ["inbox:910", "inbox:911"]) {
			const notice = container.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
			expect(notice).not.toBeNull();
			expect(notice?.getAttribute("data-message-role")).toBe("system");
			expect(notice?.getAttribute("data-notice-tone")).toBe("warn");
			expect(notice?.hasAttribute("data-system-notice")).toBe(true);
			expect(notice?.querySelector("[data-notice-label]")?.textContent).toBe("系统告警");
		}
	});
});
