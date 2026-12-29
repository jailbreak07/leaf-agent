import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { HarnessSessionKernel } from "../../harness/src/index.ts";
import {
	buildPersistentDelegateKey,
	DEFAULT_MAX_SESSIONS,
	PersistentDelegateSessionPool,
	type RetainedDelegateSession,
} from "../src/delegate/persistent-pool.ts";

interface FakeSessionHandle {
	readonly entry: RetainedDelegateSession;
	readonly sealedReasons: string[];
}

function makeFakeSession(actorId: string, lastUsedAt: number): FakeSessionHandle {
	let sealed = false;
	const sealedReasons: string[] = [];
	const worktreeRoot = `/tmp/wt-${actorId}`;
	const key = buildPersistentDelegateKey({
		actorId,
		provider: "agy",
		runtimeId: "acct-a",
		worktreeRoot,
		cwd: worktreeRoot,
		sandboxMode: "workspace-write",
		interactionMode: "oar",
		bin: "agy",
	});
	const entry: RetainedDelegateSession = {
		key,
		actorId,
		provider: "agy",
		worktreeRoot,
		cwd: worktreeRoot,
		lastUsedAt,
		lastRetainedRunId: `run-${actorId}`,
		persistedSessionWatermark: `wm-${actorId}`,
		inUse: false,
		session: {
			get isSealed() {
				return sealed;
			},
			get externalSessionId() {
				return `conv-${actorId}`;
			},
			status: () => ({
				value: {
					state: sealed ? "exited" : "idle",
					activeBackgroundTasks: 0,
				},
				seq: 1,
			}),
			seal: async (opts?: { reason?: string }) => {
				sealed = true;
				sealedReasons.push(opts?.reason ?? "");
				return {} as never;
			},
		} as unknown as HarnessSessionKernel,
	};
	return { entry, sealedReasons };
}

describe("PersistentDelegateSessionPool idle-only capacity enforcement under 16-20 concurrent turns", () => {
	it("retains up to DEFAULT_MAX_SESSIONS (8) warm idle sessions even while 12-16 other sessions are actively inUse", async () => {
		assert.equal(DEFAULT_MAX_SESSIONS, 8);
		const pool = new PersistentDelegateSessionPool({ idleTtlMs: 5 * 60_000, env: {} });

		// Launch 20 concurrent workers and check them all out as inUse=true (simulating 20 concurrent active turns).
		const handles: FakeSessionHandle[] = [];
		for (let i = 0; i < 20; i += 1) {
			const h = makeFakeSession(`worker-${i}`, 1_000 + i * 10);
			handles.push(h);
			await pool.retain(h.entry);
			const checkedOut = pool.checkoutReusable(h.entry.key, {
				persistedSessionWatermark: `wm-worker-${i}`,
			});
			assert.equal(checkedOut, h.entry, `worker-${i} must check out cleanly without eviction`);
		}

		assert.equal(pool.size, 20);
		assert.equal(pool.idleSize, 0);
		for (const h of handles) {
			assert.equal(h.sealedReasons.length, 0);
		}

		// 8 workers finish their turns (checkin -> inUse=false), while 12 workers remain actively inUse=true.
		// Because idleSize (8) <= maxSessions (8), ZERO warm idle sessions may be evicted!
		for (let i = 0; i < 8; i += 1) {
			pool.checkin(handles[i]!.entry);
			handles[i]!.entry.lastUsedAt = 10_000 + i * 10;
		}
		assert.equal(pool.size, 20);
		assert.equal(pool.idleSize, 8);
		for (let i = 0; i < 20; i += 1) {
			assert.equal(handles[i]!.sealedReasons.length, 0, `worker-${i} must not be evicted when idleSize === 8`);
		}

		// sweepIdle before idleTtlMs must ALSO keep all 8 warm idle + 12 inUse sessions alive.
		const swept = await pool.sweepIdle(10_500);
		assert.equal(swept, 0);
		assert.equal(pool.size, 20);
		assert.equal(pool.idleSize, 8);

		// A 9th worker checks in while 11 remain inUse -> idleSize would hit 9 > 8, so ONLY the single oldest
		// idle session (worker-0) is evicted, preserving 8 warm idle sessions + 11 inUse sessions (size = 19)!
		pool.checkin(handles[8]!.entry);
		await pool.waitPendingDisposalsForActor("worker-0");
		assert.equal(pool.idleSize, 8);
		assert.equal(pool.size, 19);
		assert.deepEqual(handles[0]!.sealedReasons, ["delegate_pool_evict"]);
		for (let i = 1; i < 20; i += 1) {
			assert.equal(handles[i]!.sealedReasons.length, 0, `worker-${i} must remain alive`);
		}

		// Warm reuse on the remaining idle sessions (worker-1..worker-8) succeeds with 100% hit rate.
		for (let i = 1; i <= 8; i += 1) {
			const reused = pool.checkoutReusable(handles[i]!.entry.key, {
				persistedSessionWatermark: `wm-worker-${i}`,
			});
			assert.equal(reused, handles[i]!.entry, `warm idle session worker-${i} must be reusable`);
		}
		assert.equal(pool.idleSize, 0);
		assert.equal(pool.size, 19);

		await pool.disposeAll();
	});
});
