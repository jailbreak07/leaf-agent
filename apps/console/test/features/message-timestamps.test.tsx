// @vitest-environment jsdom
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { WireActor, WireMessage } from "@/core/protocol/types.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { MessageRow } from "@/features/chat/MessageRow.tsx";
import { IssueRepliesSection } from "@/features/issue/IssueRepliesSection.tsx";
import { SpendQuotaView } from "@/features/settings/SpendQuotaView.tsx";
import { useLocalToday } from "@/ui/view-memory.ts";
import { flushMicrotasks } from "../helpers/dom.ts";
import { jsonRes } from "../helpers/fixtures.ts";

afterEach(() => {
	cleanup();
	coldCache.clear();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

const late = new Date(2026, 11, 27, 23, 59, 58).getTime();
const message = (id: string, role: WireMessage["role"], createdAt: number): WireMessage =>
	({ id, threadId: "main", text: id, role, createdAt });

it("skips same-day minute renders and catches up when the page becomes visible", () => {
	vi.useFakeTimers({ now: late - 120_000 });
	const renderToday = vi.fn(useLocalToday);
	const { result } = renderHook(renderToday);
	const initial = renderToday.mock.calls.length;
	act(() => { vi.advanceTimersByTime(120_000); });
	expect(renderToday).toHaveBeenCalledTimes(initial);
	vi.setSystemTime(late + 60_000);
	act(() => { document.dispatchEvent(new Event("visibilitychange")); });
	expect(result.current).toBe(new Date(2026, 11, 28).getTime());
});

it("updates memoized message rows, notices, the divider and receipt at midnight with no new messages", () => {
	vi.useFakeTimers({ now: late });
	const messages = [
		{ ...message("sent", "user", late - 60_000), receipt: { readAt: late } },
		message("reply", "assistant", late),
		message("alert", "system", late),
	];
	const { container } = render(<MessageList messages={messages} store={new SyncStore()} />);
	act(() => container.querySelector<HTMLButtonElement>("[data-notice-group] button")!.click());
	const times = () => Array.from(container.querySelectorAll("time"), el => el.textContent);
	const receipt = container.querySelector<HTMLElement>("[data-receipt-inline]")!;
	expect(times()).toEqual(["23:58", "23:59", "23:59"]);
	expect(receipt.title).toBe("已读于 23:59");
	expect(container.querySelector('[role="separator"]')?.textContent).toBe("今天");

	act(() => { vi.advanceTimersByTime(2_000); });
	expect(times()).toEqual(["12-27 23:58", "12-27 23:59", "12-27 23:59"]);
	expect(receipt.title).toBe("已读于 12-27 23:59");
	expect(receipt.textContent).toBe("已读");
	expect(container.querySelector('[role="separator"]')?.textContent).toBe("昨天");
});

it("keeps adjacent notices together only within a local day", () => {
	vi.useFakeTimers({ now: late + 60_000 });
	const messages = [message("one", "system", late - 1000), message("two", "system", late), message("three", "system", late + 2000)];
	const { container } = render(<MessageList messages={messages} store={new SyncStore()} />);
	expect(Array.from(container.querySelectorAll("[data-notice-group]"), el => el.getAttribute("data-notice-group"))).toEqual(["2", "1"]);
	expect(Array.from(container.querySelectorAll('[role="separator"]'), el => el.textContent)).toEqual(["昨天", "今天"]);
});

it("dates replies and close events across New Year and omits absent reply metadata", () => {
	const yearEnd = new Date(2025, 11, 31, 23, 59, 58).getTime();
	vi.useFakeTimers({ now: yearEnd });
	const replies = [
		{ ...message("sent", "user", yearEnd), receipt: { readAt: yearEnd / 1000 } },
		{ ...message("missing", "user", 0), receipt: { readAt: NaN } },
		{ ...message("closed", "system", yearEnd), kind: "issue.closed" },
	];
	const { container } = render(<IssueRepliesSection replies={replies} attachedTraces={{ byMessageId: new Map(), standaloneTraces: [] }}
		liveActorId={undefined} liveTurn={null} activeArtifactTarget={null} onRefClick={vi.fn()} />);
	const times = () => Array.from(container.querySelectorAll("time"), el => el.textContent);
	expect(times()).toEqual(["23:59", "23:59"]);
	expect(container.querySelector('[data-issue-reply="missing"] [data-receipt-inline]')).toBeNull();
	act(() => { vi.advanceTimersByTime(2_000); });
	expect(times()).toEqual(["2025-12-31 23:59", "2025-12-31 23:59"]);
	expect(container.querySelector("[data-receipt-inline]")?.getAttribute("title")).toBe("已读于 2025-12-31 23:59");
});

it("shows the year on a past close event and keeps the chat placeholder for an invalid time", () => {
	vi.useFakeTimers({ now: late });
	const store = new SyncStore();
	const { container } = render(<>
		<MessageRow store={store} message={{ ...message("end", "system", new Date(2025, 11, 27, 16, 57).getTime()), kind: "issue.closed" }} />
		<MessageRow store={store} message={message("missing", "user", 0)} />
	</>);
	expect(container.querySelector("[data-issue-close-event] time")?.textContent).toBe("2025-12-27 16:57");
	expect(container.querySelector("[data-user-bubble] time")?.textContent).toBe("--:--");
});

it("updates the worker branch message after midnight", async () => {
	vi.useFakeTimers({ now: late });
	const actor: WireActor = { id: "worker", name: "Worker", kind: "worker", status: "idle", updatedAt: late };
	const direct = { ref: "inbox:2", text: "branch reply", at: late, from: "user" };
	vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonRes({ rounds: [], directMessages: [direct] }));
	const { container } = render(<BranchConversation actor={actor} store={new SyncStore()} />);
	await flushMicrotasks();
	const time = () => container.querySelector("[data-branch-message] time")?.textContent;
	expect(time()).toBe("23:59");
	await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
	expect(time()).toBe("12-27 23:59");
});

it("updates the date of the spend snapshot without another fetch", async () => {
	vi.useFakeTimers({ now: late });
	const fetchImpl = vi.fn(async () => jsonRes({ updatedAt: late }));
	const { container } = render(<SpendQuotaView timeWindow="24h" cache={new ColdCache()} store={new SyncStore()} fetchImpl={fetchImpl} />);
	await flushMicrotasks();
	expect(container.textContent).toContain("更新于 23:59");
	act(() => { vi.advanceTimersByTime(2_000); });
	expect(container.textContent).toContain("更新于 12-27 23:59");
	expect(fetchImpl).toHaveBeenCalledTimes(1);
});
