// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { markIssueRead, moveIssueColumn, submitIssueAction, toggleIssueFlag, updateIssueFields } from "@/data/issue-approval.ts";
import { OWNER_RAIL_PATH, refreshOwnerRail, useOwnerRail } from "@/data/owner-rail.ts";
import { jsonRes, makeIssue, makeStore } from "../helpers/fixtures.ts";
import { makeOwnerRail, railItemFromIssue, seedOwnerRail } from "../helpers/owner-rail.ts";

function deferredResponse() {
	let resolve!: (response: Response) => void, reject!: (reason: Error) => void;
	const promise = new Promise<Response>((ok, fail) => { resolve = ok; reject = fail; });
	return { promise, resolve, reject };
}

afterEach(() => { vi.useRealTimers(); localStorage.clear(); });

it("keeps a pending read across the debounced SSE refresh while accepting unrelated changes", async () => {
	vi.useFakeTimers();
	const issue = makeIssue({ latestUnreadSeq: 6, lastReadSeq: 1 }), row = railItemFromIssue(issue, { isUnread: true });
	const store = makeStore({ openIssues: [issue] });
	seedOwnerRail(store, { pending: [row] });
	const post = deferredResponse();
	const other = railItemFromIssue(makeIssue({ id: "other" }));
	const fetchImpl = vi.fn<typeof fetch>()
		.mockReturnValueOnce(post.promise)
		.mockResolvedValueOnce(jsonRes(makeOwnerRail({ pending: [row], recent: [other] })))
		.mockResolvedValueOnce(jsonRes(makeOwnerRail({ recent: [{ ...row, lastReadSeq: 6, isUnread: false, attentionKind: null }, other] })));
	const view = renderHook(() => useOwnerRail(store, { fetchImpl }));
	let read!: Promise<void>;
	act(() => {
		read = markIssueRead(issue.id, { lastReadSeq: 6 }, { store, fetchImpl });
		store.invalidateOwnerRail();
	});
	expect(view.result.current?.counts.unread).toBe(0);
	await act(async () => { await vi.advanceTimersByTimeAsync(50); });
	expect(fetchImpl.mock.calls[1]?.[0]).toBe(OWNER_RAIL_PATH);
	expect(store.getOwnerRailItemById(other.id)).toBeDefined();
	expect(view.result.current?.counts.unread).toBe(0);
	expect(store.isOwnerRailOptimistic()).toBe(true);
	await act(async () => { post.resolve(jsonRes({ lastReadSeq: 6 })); await read; });
	expect(fetchImpl).toHaveBeenCalledTimes(3);
	expect(store.isOwnerRailStale()).toBe(false);
	view.unmount();
});

it("fences a GET that starts during the write and completes after it", async () => {
	const issue = makeIssue(), store = makeStore({ openIssues: [issue] });
	const stale = seedOwnerRail(store, { recent: [railItemFromIssue(issue)] });
	const post = deferredResponse(), get = deferredResponse();
	const fetchImpl = vi.fn<typeof fetch>().mockReturnValueOnce(post.promise).mockReturnValueOnce(get.promise)
		.mockResolvedValueOnce(jsonRes(makeOwnerRail({ recent: [railItemFromIssue(issue, { starred: true })] })));
	const write = toggleIssueFlag(issue.id, true, { store, fetchImpl });
	const refresh = refreshOwnerRail(store, { fetchImpl });
	post.resolve(jsonRes({ starred: true }));
	await write;
	const snapshots: boolean[] = [];
	const off = store.subscribe(() => snapshots.push(store.getOwnerRailItemById(issue.id)!.starred));
	get.resolve(jsonRes(stale));
	await refresh;
	await refreshOwnerRail(store, { fetchImpl });
	off();
	expect(snapshots).not.toContain(false);
	expect(store.getOwnerRailItemById(issue.id)?.starred).toBe(true);
	expect(store.isOwnerRailStale()).toBe(false);
});

it.each([
	["title", { title: "edited" }], ["priority", { priority: 0 }], ["defer", { deferUntil: -1 }],
	["status", { status: "doing" }], ["move", { status: "doing", assigneeId: "worker" }], ["close", { status: "done" }],
	["cancel", { status: "cancelled" }], ["return", { status: "todo" }],
] as const)("updates both views before %s returns and rolls both back without a working refresh", async (operation, expected) => {
	const issue = makeIssue(operation === "return" ? { status: "done" } : { openRequestCount: 1 });
	const store = makeStore({ openIssues: [issue] });
	const row = railItemFromIssue(issue);
	const original = seedOwnerRail(store, { [row.section]: [row] });
	const post = deferredResponse();
	const fetchImpl = vi.fn<typeof fetch>().mockReturnValueOnce(post.promise).mockResolvedValue(jsonRes({}, 500));
	const opts = { store, fetchImpl };
	const write = operation === "move" ? moveIssueColumn(issue, "todo", "doing", { ...opts, assigneeId: "worker" })
		: operation === "status" ? updateIssueFields(issue, { status: "doing" }, opts)
		: operation === "title" ? updateIssueFields(issue, { title: "edited" }, opts)
		: operation === "priority" ? updateIssueFields(issue, { priority: 0 }, opts)
		: operation === "defer" ? updateIssueFields(issue, { defer_until: -1 }, opts)
		: submitIssueAction({ issueId: issue.id, kind: operation, body: "" }, undefined, opts);
	expect(store.getIssueById(issue.id)).toMatchObject(expected);
	expect(store.getOwnerRailItemById(issue.id)).toMatchObject(expected);
	if (operation === "close" || operation === "cancel") expect(store.getOwnerRail()?.counts.pendingNeedsReply).toBe(0);
	post.resolve(jsonRes({}, 500));
	await expect(write).rejects.toThrow();
	expect(store.getIssueById(issue.id)).toMatchObject(issue);
	expect(store.getOwnerRail()).toEqual(original);
});

it("rolls back one failed edit without undoing an overlapping star", async () => {
	const issue = makeIssue(), store = makeStore({ openIssues: [issue] });
	seedOwnerRail(store, { recent: [railItemFromIssue(issue)] });
	const patch = deferredResponse(), star = deferredResponse();
	const fetchImpl = vi.fn<typeof fetch>().mockReturnValueOnce(patch.promise).mockReturnValueOnce(star.promise)
		.mockResolvedValue(jsonRes({}, 500));
	const edit = updateIssueFields(issue, { title: "edited" }, { store, fetchImpl });
	const flag = toggleIssueFlag(issue.id, true, { store, fetchImpl });
	patch.reject(new Error("offline"));
	await expect(edit).rejects.toThrow("offline");
	expect(store.getIssueById(issue.id)).toMatchObject({ title: issue.title, flagged: true });
	expect(store.getOwnerRailItemById(issue.id)).toMatchObject({ title: issue.title, starred: true });
	star.resolve(jsonRes({ starred: true }));
	await flag;
});

it("isolates simultaneous title and priority rollbacks on the same issue", async () => {
	const issue = makeIssue(), store = makeStore({ openIssues: [issue] });
	seedOwnerRail(store, { recent: [railItemFromIssue(issue)] });
	const title = deferredResponse(), priority = deferredResponse();
	const fetchImpl = vi.fn<typeof fetch>().mockReturnValueOnce(title.promise).mockReturnValueOnce(priority.promise)
		.mockResolvedValue(jsonRes({}, 500));
	const first = updateIssueFields(issue, { title: "edited" }, { store, fetchImpl });
	const second = updateIssueFields(issue, { priority: 1 }, { store, fetchImpl });
	title.resolve(jsonRes({}, 500));
	await expect(first).rejects.toThrow();
	for (const row of [store.getIssueById(issue.id), store.getOwnerRailItemById(issue.id)]) {
		expect(row).toMatchObject({ title: issue.title, priority: 1 });
	}
	priority.resolve(jsonRes({}, 500));
	await expect(second).rejects.toThrow();
	for (const row of [store.getIssueById(issue.id), store.getOwnerRailItemById(issue.id)]) {
		expect(row).toMatchObject({ title: issue.title, priority: issue.priority });
	}
});

it("reopens a rail-only archive immediately and retains the reopen when a follow-up reply fails", async () => {
	const issue = makeIssue({ status: "done" }), store = makeStore();
	seedOwnerRail(store, { recent: [railItemFromIssue(issue)] });
	const reopen = deferredResponse();
	const fetchImpl = vi.fn<typeof fetch>(async input => String(input).endsWith("/reopen") ? reopen.promise : jsonRes({}, 500));
	const request = submitIssueAction({ issueId: issue.id, kind: "return", body: "follow up" }, undefined, { store, fetchImpl });
	expect(store.getIssueById(issue.id)?.state).toBe("todo");
	expect(store.getOwnerRailItemById(issue.id)?.status).toBe("todo");
	reopen.resolve(jsonRes({ ok: true }));
	await expect(request).rejects.toThrow();
	expect(store.getIssueById(issue.id)?.state).toBe("todo");
	expect(store.getOwnerRailItemById(issue.id)?.status).toBe("todo");
});

it("accepts newer server fields on a settled issue while another request is still outstanding", async () => {
	const a = makeIssue({ id: "a" }), b = makeIssue({ id: "b" });
	const store = makeStore({ openIssues: [a, b] });
	seedOwnerRail(store, { recent: [railItemFromIssue(a), railItemFromIssue(b)] });
	const slow = deferredResponse();
	const server = makeOwnerRail({ recent: [railItemFromIssue(a), railItemFromIssue(b, { title: "newer" })] });
	const fetchImpl = vi.fn<typeof fetch>(async input => {
		if (String(input).endsWith("/a/read")) return slow.promise;
		return jsonRes(String(input) === OWNER_RAIL_PATH ? server : { ok: true });
	});
	const flag = toggleIssueFlag(a.id, true, { store, fetchImpl });
	await updateIssueFields(b, { title: "edited" }, { store, fetchImpl });
	await refreshOwnerRail(store, { fetchImpl });
	expect(store.getOwnerRailItemById(a.id)?.starred).toBe(true);
	expect(store.getOwnerRailItemById(b.id)?.title).toBe("newer");
	slow.resolve(jsonRes({}, 500));
	await expect(flag).rejects.toThrow();
	expect(store.getOwnerRailItemById(a.id)?.starred).toBe(false);
	expect(store.getOwnerRailItemById(b.id)?.title).toBe("newer");
});
