// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { undoScheduler } from "@/core/state/receipt-undo.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { flush, setInputValue } from "../../helpers/dom.ts";
import { makeIssue, makeStore } from "../../helpers/fixtures.ts";
import { makeOwnerRail, makeOwnerRailItem, seedOwnerRail } from "../../helpers/owner-rail.ts";
import { createDomHarness, type DomHarness } from "../../helpers/render.ts";

let dom: DomHarness;
const get = (selector: string) => dom.container.querySelector<HTMLElement>(selector)!;
const click = async (selector: string) => {
	act(() => get(selector).click());
	await flush();
};
beforeEach(() => { dom = createDomHarness(); });
afterEach(() => { dom.unmount(); undoScheduler.discardAll(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function mount(board = false) {
	let issue = makeIssue({ status: "doing", title: "Original" });
	const store = makeStore({ openIssues: [issue] });
	const writes: unknown[] = [];
	const fetchImpl: typeof fetch = async (url, init) => {
		if (init?.method === "PATCH" || init?.method === "POST") {
			const body = JSON.parse(String(init.body));
			const path = String(url);
			writes.push([path, body]);
			const status = path.endsWith("/close") ? body.status ?? "done"
				: path.endsWith("/reopen") ? "todo" : issue.status;
			issue = { ...issue, ...body, status, state: status, updatedAt: Date.now() };
		}
		return Response.json({ issue, replies: [], issues: [] });
	};
	dom.render(<><ToastHost />{board
		? <KanbanBoard store={store} fetchImpl={fetchImpl} />
		: <IssueDetailPane issueId={issue.id} store={store} cache={new ColdCache()} fetchImpl={fetchImpl} />}</>);
	return { store, writes };
}

it("edits the title, guards IME input and Escape, and changes priority", async () => {
	const { writes } = mount();
	await click("[data-issue-title] button");
	const input = get("[data-issue-title-input]") as HTMLInputElement;
	const key = (key: string, isComposing = false) =>
		act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key, isComposing, bubbles: true })); });
	act(() => setInputValue(input, "Updated"));
	key("Enter", true);
	expect(writes).toEqual([]);
	key("Escape");
	expect(get("[data-issue-title]").textContent).toBe("Original");
	await click("[data-issue-title] button");
	const editor = get("[data-issue-title-input]") as HTMLInputElement;
	act(() => {
		setInputValue(editor, " Updated ");
		editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
	});
	await flush();
	expect(get("[data-issue-title]").textContent).toBe("Updated");
	const trigger = get("[data-issue-priority]");
	expect(trigger.getAttribute("aria-haspopup")).toBe("listbox");
	await click("[data-issue-priority]");
	const options = document.querySelectorAll('[role="listbox"] [data-issue-priority-option]');
	expect(Array.from(options, el => el.getAttribute("data-issue-priority-option"))).toEqual(["0", "1", "2", "3"]);
	expect(document.activeElement).toBe(options[2]);
	expect(options[2]?.getAttribute("aria-selected")).toBe("true");
	expect(options[2]?.className).toContain("aria-selected:bg-selected");
	expect(options[2]?.className).not.toContain("aria-selected:bg-well");
	expect(options[2]?.querySelector("svg.lucide-check")).not.toBeNull();
	expect(options[1]?.textContent).toBe("P1 · 高优");
	expect(options[1]?.querySelector(".fill-high")).not.toBeNull();
	for (const [index, option] of options.entries()) {
		expect(option.querySelectorAll(`[data-priority="P${index}"] svg`)).toHaveLength(1);
	}
	const press = (key: string) => act(() => {
		document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
	});
	press("ArrowUp");
	expect(document.activeElement).toBe(options[1]);
	press("ArrowDown");
	expect(document.activeElement).toBe(options[2]);
	press("Escape");
	expect(document.activeElement).toBe(trigger);
	expect(trigger.getAttribute("aria-expanded")).toBe("false");
	press("ArrowDown");
	expect(trigger.getAttribute("aria-expanded")).toBe("true");
	act(() => { document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
	expect(trigger.getAttribute("aria-expanded")).toBe("false");
	await click("[data-issue-priority]");
	act(() => document.querySelector<HTMLElement>('[data-issue-priority-option="0"]')!.click());
	await flush();
	expect(trigger.textContent).toBe("P0 · 紧急");
	expect(writes).toEqual([["/api/issues/I1", { title: "Updated" }], ["/api/issues/I1", { priority: 0 }]]);
});

it("keeps a dragged title selection intact instead of opening the editor", async () => {
	mount();
	const titleButton = get("[data-issue-title] button");
	const range = document.createRange();
	range.selectNodeContents(titleButton);
	const selection = window.getSelection()!;
	selection.removeAllRanges();
	selection.addRange(range);
	act(() => { titleButton.click(); });
	expect(get("[data-issue-title-input]")).toBeNull();
	selection.removeAllRanges();
	await click("[data-issue-title] button");
	expect(get("[data-issue-title-input]")).not.toBeNull();
});

async function cancelAfterUndoWindow(board: boolean, writes: unknown[]) {
	vi.useFakeTimers();
	const before = writes.length;
	const open = board ? "[data-kanban-move-trigger]" : "[data-issue-more-trigger]";
	const cancel = board ? "[data-kanban-cancel]" : "[data-action-cancel]";
	await click(open);
	await click(cancel);
	const toast = Array.from(dom.container.querySelectorAll('[role="status"]')).find(el => el.textContent?.includes("已取消工单"));
	const undo = Array.from(toast!.querySelectorAll("button")).find(el => el.textContent === "撤回")!;
	act(() => undo.click());
	await act(async () => vi.advanceTimersByTimeAsync(5000));
	expect(writes).toHaveLength(before);
	await click(open);
	await click(cancel);
	await act(async () => vi.advanceTimersByTimeAsync(4999));
	expect(writes).toHaveLength(before);
	await act(async () => vi.advanceTimersByTimeAsync(1));
	expect(writes).toHaveLength(before + 1);
	vi.useRealTimers();
}

it("resumes the original state and keeps cancellation distinct from completion and deletion", async () => {
	const { writes } = mount();
	await click("[data-issue-more-trigger]");
	await click("[data-action-park]");
	expect(get("[data-issue-status-badge]").textContent).toBe("已搁置");
	await click('[data-action-park="resume"]');
	expect(get("[data-issue-status-badge]").textContent).toBe("待继续");
	await cancelAfterUndoWindow(false, writes);
	expect(get("[data-issue-status-badge]").textContent).toBe("已取消");
	await click("[data-issue-more-trigger]");
	expect(get("[data-action-cancel]")).toBeNull();
	await click("[data-action-reopen]");
	expect(get("[data-issue-status-badge]").textContent).toBe("待办");
	expect(writes).toEqual([
		["/api/issues/I1", { defer_until: -1 }],
		["/api/issues/I1", { defer_until: null }],
		["/api/issues/I1/close", { status: "cancelled" }],
		["/api/issues/I1/reopen", {}],
	]);
});

it.each(["done", "cancelled"])("closes a board card as %s and reopens it without navigating", async status => {
	const { writes, store } = mount(true);
	if (status === "cancelled") await cancelAfterUndoWindow(true, writes);
	else {
		await click("[data-kanban-move-trigger]");
		await click('[data-kanban-move-to="closed"]');
	}
	expect(writes).toEqual([["/api/issues/I1/close", status === "done" ? {} : { status }]]);
	expect(store.getIssueById("I1")?.status).toBe(status);
	await click("[data-kanban-move-trigger]");
	expect(get("[data-kanban-cancel]")).toBeNull();
	const reopen = '[data-kanban-move-to="todo"]';
	expect(get(reopen).textContent).toBe("重新打开");
	await click(reopen);
	expect(writes[1]).toEqual(["/api/issues/I1/reopen", { status: "todo" }]);
	expect(store.getIssueById("I1")?.status).toBe("todo");
});

it("shows unread todo status in the rail without duplicating the open-request card", async () => {
	const issue = makeIssue({ openRequestCount: 1, status: "doing" });
	const request = {
		issueId: issue.id, inboxSeq: 21, requestNum: 1, requestRef: "Q1", senderId: "root", summary: "Which path",
		createdAt: 100, resolvedAt: null, resolvedReason: null, resolvedBy: null, resolvedSourceSeq: null,
	};
	const rail = makeOwnerRail({ pending: [
		makeOwnerRailItem({ id: issue.id, attentionKind: "needs_reply", openRequests: [request] }),
		makeOwnerRailItem({ id: "I2", status: "todo", isUnread: true, hasUnreadDeliverable: true }),
	] });
	const store = makeStore({ openIssues: [issue] });
	seedOwnerRail(store, rail);
	vi.stubGlobal("fetch", async (url: string) => Response.json(String(url).includes("owner-rail") ? rail : {
		issue, replies: [{ id: "inbox:21", seq: 21, role: "assistant", text: "Which path should we take?", createdAt: 100 }],
	}));
	dom.render(<>
		<InboxRail store={store} selectedIssueId={issue.id} onSelectIssue={vi.fn()} />
		<IssueDetailPane issueId={issue.id} store={store} cache={new ColdCache()} />
	</>);
	await flush();
	expect(get('[data-inbox-status="I2"]').textContent).toBe("新交付待看");
	expect(get(`[data-inbox-status="${issue.id}"]`).textContent).toBe("等你拍板");
	expect(get("[data-inbox-rail]").textContent).not.toContain(request.summary);
	expect(get("[data-issue-questions]")).toBeNull();
	act(() => { seedOwnerRail(store, {}); });
	expect(get("[data-issue-questions]")).toBeNull();
});
