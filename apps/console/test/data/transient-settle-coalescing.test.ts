// @vitest-environment jsdom
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeBootstrap } from "../helpers/fixtures.ts";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("transient actor settle fan-out", () => {
	it("coalesces 36 settle timers into one post-settle broadcast", () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_700_000_000_000);
		const workerIds = Array.from({ length: 36 }, (_, i) => `worker-${i}`);
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ actors: [
			{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: Date.now() },
			...workerIds.map((id) => ({ id, name: id, kind: "worker" as const, status: "running" as const, updatedAt: Date.now() })),
		] }));
		const all = vi.fn(), actors = vi.fn(), entity = vi.fn();
		store.subscribe(all);
		store.subscribeActors(actors);
		for (const id of workerIds) store.subscribeEntity("actor", id, entity);
		store.applyBatch(workerIds.map((id, i) => ({
			seq: i + 11, op: "upsert", entityType: "actor", entityId: id,
			payload: { ...store.actors.get(id)!, status: "idle" },
		})));
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(249);
		expect(all).toHaveBeenCalledTimes(1);
		expect(actors).toHaveBeenCalledTimes(1);
		expect(entity).toHaveBeenCalledTimes(36);
		expect(store.getActors().filter(a => a.status === "running")).toHaveLength(36);
		vi.advanceTimersByTime(1);
		expect(all).toHaveBeenCalledTimes(2);
		expect(actors).toHaveBeenCalledTimes(2);
		expect(entity).toHaveBeenCalledTimes(72);
		expect(store.getActors().every(a => a.status === "idle")).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("keeps 48 settled live actor rings before pruning the oldest", () => {
		const lane = new LiveLaneStore();
		for (let i = 0; i < 50; i += 1) {
			const actorId = `worker-${i}`;
			lane.push({ actorId, turnId: `turn-${i}`, kind: "token", text: actorId, ts: i, liveSeq: 1 });
			lane.settleActor(actorId, "idle");
		}
		expect(lane.getTrackedActors()).toHaveLength(48);
		expect(lane.getTrackedActors()).not.toContain("worker-0");
		expect(lane.getTrackedActors()).not.toContain("worker-1");
		expect(lane.getTrackedActors()).toContain("worker-49");
	});
});
