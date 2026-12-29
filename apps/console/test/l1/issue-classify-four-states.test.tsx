// @vitest-environment jsdom
import type { WireIssueSummary } from "@/core/protocol/types.ts";
import { buildIssueDeps, classifyIssue, hasOpenOwnerRequests, isClosedIssue } from "@/core/state/issue-classify.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeIssue as makeIssueBase } from "../helpers/fixtures.ts";

function makeIssue(overrides: Partial<WireIssueSummary>): WireIssueSummary {
	return makeIssueBase({
		id: "I500",
		title: "Test issue",
		state: "todo",
		status: "todo",
		assigneeId: "worker-1",
		updatedAt: Date.now(),
		...overrides,
	});
}

describe("4-state issue classification & owner request count", () => {
	it("classifies all 4 canonical states (todo, doing, done, cancelled) and derived deps/defer_until", () => {
		const todo = makeIssue({ id: "I1", state: "todo", status: "todo" });
		const doing = makeIssue({ id: "I2", state: "doing", status: "doing" });
		const exposed = makeIssue({ id: "I3", state: "doing", status: "doing", ownerExposedAt: 1 });
		const done = makeIssue({ id: "I4", state: "done", status: "done" });
		const cancelled = makeIssue({ id: "I5", state: "cancelled", status: "cancelled" });
		const deferred = makeIssue({
			id: "I6",
			state: "doing",
			status: "doing",
			deferUntil: Date.now() + 3_600_000,
		});
		const expiredDefer = makeIssue({
			id: "I7",
			state: "doing",
			status: "doing",
			deferUntil: Date.now() - 1000,
		});

		const map = new Map([todo, doing, exposed, done, cancelled, deferred, expiredDefer].map((i) => [i.id, i]));
		const deps = buildIssueDeps(map, [
			{ id: "I2->I1", blockerId: "I2", blockedId: "I1", kind: "blocks" },
			{ id: "I4->I3", blockerId: "I4", blockedId: "I3", kind: "blocks" }, // closed blocker ignored
			{ id: "I5->I3", blockerId: "I5", blockedId: "I3", kind: "blocks" }, // cancelled blocker ignored
		]);

		expect(classifyIssue(todo, deps).column).toBe("blocked");
		expect(classifyIssue(todo, deps).blockers).toEqual(["I2"]);
		expect(classifyIssue(doing, deps).column).toBe("doing");
		expect(classifyIssue(exposed, deps).column).toBe("doing");
		expect(classifyIssue(exposed, deps).blockers).toEqual([]);
		expect(classifyIssue(done, deps).column).toBe("closed");
		expect(classifyIssue(cancelled, deps).column).toBe("closed");
		expect(classifyIssue(cancelled, deps).label).toBe("已取消");
		expect(isClosedIssue(done)).toBe(true);
		expect(isClosedIssue(cancelled)).toBe(true);
		expect(classifyIssue(deferred, deps).column).toBe("parked");
		expect(classifyIssue(expiredDefer, deps).column).toBe("doing");
	});

	it("treats only open owner_requests as Owner pending reply and ignores owner signals alone", () => {
		const openRequestQuestion = makeIssue({
			id: "I10",
			state: "doing",
			status: "doing",
			assigneeId: "worker-1",
			openRequestCount: 1,
		});
		const signalOnly = makeIssue({
			id: "I11",
			state: "doing",
			status: "doing",
			ownerExposedAt: 1,
			openRequestCount: 0,
			ownerSignal: "needs_decision",
		});

		expect(hasOpenOwnerRequests(openRequestQuestion)).toBe(true);
		expect(hasOpenOwnerRequests(signalOnly)).toBe(false);
	});

	describe("ChatPane retired approval bar removal", () => {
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

		it("never renders dead Approve/Reject controls on issues with or without an owner signal", () => {
			const signaledIssue = makeIssue({
				id: "I20",
				state: "doing",
				status: "doing",
				ownerExposedAt: 1,
				ownerSignal: "needs_decision",
			});
			act(() => {
				root.render(<ChatPane store={new SyncStore()} selectedIssue={signaledIssue} issueId="I20" />);
			});
			expect(container.querySelector("[data-action-approve]")).toBeNull();
			expect(container.querySelector("[data-action-reject]")).toBeNull();
			expect(container.querySelector("[data-approval-bar]")).toBeNull();

			const quietIssue = makeIssue({
				id: "I21",
				state: "doing",
				status: "doing",
				ownerExposedAt: 1,
			});
			const now = Date.now();
			const store = new SyncStore();
			store.hydrate({
				epoch: "ep-i3500",
				minSeq: 1,
				seq: 1,
				serverTime: now,
				build: "test",
				actors: [],
				openIssues: [quietIssue],
				issueDeps: [],
				recentMessages: [],
				unreadRepliesCount: 0,
			});
			act(() => {
				root.render(
					<ChatPane
						store={store}
						selectedIssue={quietIssue}
						issueId="I21"
					/>,
				);
			});
			expect(container.querySelector("[data-action-approve]")).toBeNull();
			expect(container.querySelector("[data-action-reject]")).toBeNull();
			expect(container.querySelector("[data-approval-bar]")).toBeNull();
		});
	});
});
