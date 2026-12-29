// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ColdCache } from "@/data/cold-cache.ts";
import { issueDetailCacheKey, selectChatLiveState, useMissingFlaggedIssues } from "@/data/issue-feeds.ts";
import { SyncStore } from "@/data/sync-store.ts";

const saved = (count: number) => Array.from({ length: count }, (_, index) => `saved-${index}`);
const known = new Set<string>();

it("keeps a main-chat tail visible while root coordinates a background turn without main ownership", () => {
	const state = selectChatLiveState({ messages: [], liveTurn: null, actorRunning: true, backgroundRunning: true });
	expect(state.active).toBe(true);
	expect(state.showTail).toBe(true);
	expect(state.liveTurn).toBeNull();
});

it("does not make an issue surface inherit an unrelated background running state", () => {
	const state = selectChatLiveState({ messages: [], liveTurn: null, actorRunning: true });
	expect(state.active).toBe(false);
	expect(state.showTail).toBe(false);
});

it("hydrates twenty missing bookmarks in one summary request without poisoning detail entries", async () => {
	const store = new SyncStore(), cache = new ColdCache(), ids = saved(20);
	const flags = new Set([...ids, "invalid,id", "cached"]);
	cache.set(issueDetailCacheKey("cached"), { issue: { id: "cached" } });
	const fetchImpl = vi.fn(async () => Response.json({ issues: ids.toReversed().map(id => ({ id, starred: true })) }));
	const { result, unmount } = renderHook(() => useMissingFlaggedIssues(flags, known, store, cache, true, fetchImpl));
	await waitFor(() => expect(result.current.items.map(row => row.id)).toEqual([...ids, "cached"]));
	expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(`/api/issues?ids=${ids.join(",")}`, expect.anything());
	expect(cache.peek(issueDetailCacheKey(ids[0]!))).toBeUndefined();
	unmount();
});

it("keeps successful chunks, retries a failure and cancels in-flight requests on close", async () => {
	const store = new SyncStore(), cache = new ColdCache(), ids = saved(101), flags = new Set(ids);
	const signals: AbortSignal[] = [];
	let attempt = 0;
	const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const batch = String(input).split("=")[1]!.split(",");
		if (attempt === 2) {
			signals.push(init!.signal!);
			return new Promise<Response>(() => {});
		}
		if (!attempt && batch.length === 1) return new Response(null, { status: 503 });
		return Response.json({ issues: batch.map(id => ({ id })) });
	});
	const { result, unmount } = renderHook(() => useMissingFlaggedIssues(flags, known, store, cache, true, fetchImpl));
	await waitFor(() => expect(result.current.items).toHaveLength(100));
	expect(fetchImpl.mock.calls.map(([url]) => String(url).split(",").length)).toEqual([100, 1]);
	attempt++;
	act(() => result.current.retry());
	await waitFor(() => expect(result.current.items).toHaveLength(101));
	attempt++;
	act(() => result.current.retry());
	unmount();
	expect(signals.map(signal => signal.aborted)).toEqual([true, true]);
});
