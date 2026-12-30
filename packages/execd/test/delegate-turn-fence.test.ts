import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import path from "node:path";
import { it } from "node:test";
import { watchDelegateLease } from "../src/delegate/dispatch-guard.ts";
import type { ActiveDelegateEntry } from "../src/delegate/provider-registry.ts";
import { fenceDelegateTurn } from "../src/delegate/turn-fence.ts";
import { makeTempDir, rmTempDir } from "./helpers/tmp.ts";

function entry(actorId = "worker"): ActiveDelegateEntry {
	return { actorId, controller: new AbortController(), lease: null, workDir: "workspace", done: Promise.resolve() };
}

function lease(leaseEpoch: number) {
	return { leaseEpoch, turnId: "turn-" + leaseEpoch, kernelSockPath: "kernel.sock" };
}

it("publishes the new lease before waiting, rejecting late or duplicate runs without cancelling the new one", async () => {
	const old = entry(), next = entry(), sibling = entry("sibling"), unrelated = entry();
	const drain = Promise.withResolvers<void>();
	old.done = drain.promise;
	old.turnLease = sibling.turnLease = lease(1);
	unrelated.turnLease = { ...lease(3), kernelSockPath: "other.sock" };
	const active = [old, next, sibling, unrelated];
	const replacing = fenceDelegateTurn(next, active, lease(3));
	assert.equal(old.controller.signal.aborted, true);
	assert.equal(sibling.controller.signal.aborted, false);
	assert.equal(unrelated.controller.signal.aborted, false);
	assert.equal(await fenceDelegateTurn(entry(), active, lease(2)), "turn_not_owned");
	assert.equal(await fenceDelegateTurn(entry(), active, lease(3)), "turn_not_owned");
	assert.equal(next.controller.signal.aborted, false);
	drain.resolve();
	assert.equal(await replacing, "ready");
});

it("refuses to launch on a drain timeout, including when cancellation was already acknowledged", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const old = entry();
	old.turnLease = lease(1);
	old.done = new Promise(() => {});
	old.controller.abort("user_input_interrupt");
	for (const identity of [lease(2), undefined]) {
		const waiting = fenceDelegateTurn(entry(), [old], identity);
		t.mock.timers.tick(10_000);
		assert.equal(await waiting, "drain_timeout");
	}
});

it("cuts off at the last verified deadline even when the next authority RPC stalls", {
	skip: process.platform === "win32" && "Requires Unix domain sockets",
	timeout: 5_000,
}, async t => {
	const dir = makeTempDir("lease-");
	const kernelSockPath = path.join(dir, "kernel.sock");
	const kernel = net.createServer();
	const controller = new AbortController();
	let socket: net.Socket | undefined;
	try {
		await new Promise<void>(resolve => kernel.listen(kernelSockPath, resolve));
		const connected = once(kernel, "connection");
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
		watchDelegateLease({
			actorId: "worker",
			guard: { ...lease(1), kernelSockPath, expectedContextGeneration: 4, expectedCompactBoundary: "before" },
		}, controller, Date.now() + 1_000);
		t.mock.timers.tick(500);
		const [client] = await connected;
		socket = client;
		const [data] = await once(client, "data");
		const request = JSON.parse(data.toString());
		assert.equal(request.op, "turn.verify_authority");
		assert.equal(request.leaseEpoch, 1);
		assert.equal(request.expectedContextGeneration, undefined);
		assert.equal(request.expectedCompactBoundary, undefined);
		t.mock.timers.tick(499);
		assert.equal(controller.signal.aborted, false);
		t.mock.timers.tick(1);
		assert.equal(controller.signal.reason, "turn_lease_expired");
	} finally {
		controller.abort();
		socket?.destroy();
		await new Promise<void>(resolve => kernel.close(() => resolve()));
		rmTempDir(dir);
	}
});
