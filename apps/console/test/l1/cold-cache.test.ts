import { describe, expect, it, vi } from "vitest";
import { ColdCache } from "../../src/data/cold-cache.ts";
import { jsonRes as makeJsonResponse } from "../helpers/fixtures.ts";

function makeAbortError(): Error {
	const err = new Error("Aborted");
	err.name = "AbortError";
	return err;
}

describe("ColdCache inFlight abort-reuse race", () => {
	it("starts a fresh fetch when a caller aborts and a second caller re-fetches synchronously", async () => {
		const cache = new ColdCache();
		let calls = 0;

		const fetchImpl = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
			calls++;
			const callNum = calls;
			return new Promise<Response>((resolve, reject) => {
				const signal = init?.signal;
				if (callNum === 1) {
					signal?.addEventListener(
						"abort",
						() => {
							// Simulate real fetch rejecting asynchronously after abort.
							queueMicrotask(() => reject(makeAbortError()));
						},
						{ once: true },
					);
					return;
				}
				queueMicrotask(() => resolve(makeJsonResponse({ id: "I1", rev: callNum })));
			});
		});

		const c1 = new AbortController();
		const c2 = new AbortController();

		const p1 = cache.fetchJson<{ id: string; rev: number }>("issue:I1", "/api/issues/I1", {
			signal: c1.signal,
			bypassCache: true,
			fetchImpl: fetchImpl as unknown as typeof fetch,
		});

		// Effect 1 cleanup aborts synchronously, followed immediately by Effect 2 re-fetching.
		c1.abort();
		const p2 = cache.fetchJson<{ id: string; rev: number }>("issue:I1", "/api/issues/I1", {
			signal: c2.signal,
			bypassCache: true,
			fetchImpl: fetchImpl as unknown as typeof fetch,
		});

		await expect(p1).rejects.toMatchObject({ name: "AbortError" });
		await expect(p2).resolves.toEqual({ id: "I1", rev: 2 });
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});

	it("does not let an aborted flight's finally cleanup evict a newer replacement flight", async () => {
		const cache = new ColdCache();
		let calls = 0;
		let resolveSecond!: (res: Response) => void;
		let resolveFirstFinally!: () => void;
		const firstAbortedDone = new Promise<void>((r) => {
			resolveFirstFinally = r;
		});

		const fetchImpl = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
			calls++;
			const callNum = calls;
			return new Promise<Response>((resolve, reject) => {
				if (callNum === 1) {
					init?.signal?.addEventListener(
						"abort",
						() => {
							queueMicrotask(() => {
								reject(makeAbortError());
								queueMicrotask(resolveFirstFinally);
							});
						},
						{ once: true },
					);
					return;
				}
				resolveSecond = resolve;
			});
		});

		const c1 = new AbortController();
		const c2 = new AbortController();
		const c3 = new AbortController();

		const p1 = cache.fetchJson<{ id: string; rev: number }>("issue:I2", "/api/issues/I2", {
			signal: c1.signal,
			fetchImpl: fetchImpl as unknown as typeof fetch,
		});

		c1.abort();
		const p2 = cache.fetchJson<{ id: string; rev: number }>("issue:I2", "/api/issues/I2", {
			signal: c2.signal,
			fetchImpl: fetchImpl as unknown as typeof fetch,
		});

		await expect(p1).rejects.toMatchObject({ name: "AbortError" });
		await firstAbortedDone;

		// Flight 2 is still in flight; caller 3 must join flight 2 instead of starting a 3rd fetch.
		const p3 = cache.fetchJson<{ id: string; rev: number }>("issue:I2", "/api/issues/I2", {
			signal: c3.signal,
			fetchImpl: fetchImpl as unknown as typeof fetch,
		});

		expect(fetchImpl).toHaveBeenCalledTimes(2);
		resolveSecond(makeJsonResponse({ id: "I2", rev: 2 }));

		await expect(p2).resolves.toEqual({ id: "I2", rev: 2 });
		await expect(p3).resolves.toEqual({ id: "I2", rev: 2 });
	});

	it("keeps the shared flight alive when one of multiple waiters aborts", async () => {
		const cache = new ColdCache();
		let resolveFetch!: (res: Response) => void;
		const fetchImpl = vi.fn(
			(_input: RequestInfo | URL, init?: RequestInit) =>
				new Promise<Response>((resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(makeAbortError()), { once: true });
					resolveFetch = resolve;
				}),
		);

		const c1 = new AbortController();
		const c2 = new AbortController();

		const p1 = cache.fetchJson<{ id: string }>("issue:I3", "/api/issues/I3", {
			signal: c1.signal,
			fetchImpl: fetchImpl as unknown as typeof fetch,
		});
		const p2 = cache.fetchJson<{ id: string }>("issue:I3", "/api/issues/I3", {
			signal: c2.signal,
			fetchImpl: fetchImpl as unknown as typeof fetch,
		});

		c1.abort();
		await expect(p1).rejects.toMatchObject({ name: "AbortError" });

		resolveFetch(makeJsonResponse({ id: "I3" }));
		await expect(p2).resolves.toEqual({ id: "I3" });
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it("marks unversioned prefetch entry stale for conditional ETag revalidation instead of blind 30s adoption", async () => {
		const cache = new ColdCache();
		const seenIfNoneMatch: Array<string | undefined> = [];
		const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			const inm = (init?.headers as Record<string, string> | undefined)?.["if-none-match"];
			seenIfNoneMatch.push(inm);
			if (inm === '"etag-i3309"') {
				return new Response(null, { status: 304 });
			}
			return new Response(JSON.stringify({ id: "I3309", body: "full body" }), {
				status: 200,
				headers: { "content-type": "application/json", etag: '"etag-i3309"' },
			});
		});

		cache.prefetchJson("issue:I3309", "/api/issues/I3309", {
			fetchImpl: fetchImpl as unknown as typeof fetch,
		});
		// Duplicate prefetch while in-flight is a no-op
		cache.prefetchJson("issue:I3309", "/api/issues/I3309", {
			fetchImpl: fetchImpl as unknown as typeof fetch,
		});
		await new Promise((r) => setTimeout(r, 10));

		expect(fetchImpl).toHaveBeenCalledTimes(1);
		// Unversioned entry is marked stale rather than blindly adopting caller version
		expect(cache.invalidateIfStale("issue:I3309", "1796511140810|0:0:")).toBe(true);
		expect(cache.peek("issue:I3309")).toBeUndefined();
		const data = await cache.fetchJson<{ id: string; body: string }>(
			"issue:I3309",
			"/api/issues/I3309",
			{
				version: "1796511140810|0:0:",
				fetchImpl: fetchImpl as unknown as typeof fetch,
			},
		);
		expect(data).toEqual({ id: "I3309", body: "full body" });
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		expect(seenIfNoneMatch).toEqual([undefined, '"etag-i3309"']);
		// Now versioned via 304 revalidation: same version is fresh, newer version invalidates
		expect(cache.invalidateIfStale("issue:I3309", "1796511140810|0:0:")).toBe(false);
		expect(cache.invalidateIfStale("issue:I3309", "1796511149999|1:1:m1")).toBe(true);
	});

	it("invalidate(key) drops in-flight prefetches so stale T1 cannot coalesce or overwrite T2", async () => {
		const cache = new ColdCache();
		let resolveT1!: (res: Response) => void;
		let calls = 0;
		const fetchImpl = vi.fn(() => {
			calls += 1;
			if (calls === 1) {
				return new Promise<Response>((resolve) => {
					resolveT1 = resolve;
				});
			}
			return Promise.resolve(makeJsonResponse({ id: "I3569", rev: 2 }));
		}) as unknown as typeof fetch;

		cache.prefetchJson("issue:I3569", "/api/issues/I3569", { fetchImpl });
		expect(fetchImpl).toHaveBeenCalledTimes(1);

		// Invalidate while T1 is still in-flight -> next caller starts fresh T2 instead of joining stale T1
		cache.invalidate("issue:I3569");
		const fresh = await cache.fetchJson<{ id: string; rev: number }>("issue:I3569", "/api/issues/I3569", {
			version: "v2",
			fetchImpl,
		});
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		expect(fresh).toEqual({ id: "I3569", rev: 2 });

		// Even when stale T1 resolves later, it must NOT overwrite T2 in cache
		resolveT1(makeJsonResponse({ id: "I3569", rev: 1 }));
		await new Promise((r) => setTimeout(r, 10));
		expect(cache.peek<{ id: string; rev: number }>("issue:I3569")).toEqual({ id: "I3569", rev: 2 });
	});
});
