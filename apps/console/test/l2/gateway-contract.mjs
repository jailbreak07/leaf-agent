// Run in a clean Node process so Gateway and Kernel see only the test environment at import time.
import assert from "node:assert/strict";
import { fetchJson, postJson } from "../../../../packages/gateway/test/helpers/http.ts";
import { startGatewayStack } from "../../../../packages/gateway/test/helpers/stack.ts";
import { KernelClient } from "../../../../packages/kernel/src/index.ts";

const stack = await startGatewayStack({ dir: process.argv[2] });
const kernel = new KernelClient(stack.socketPath);
try {
	await kernel.connect();
	await kernel.request({ op: "actor.upsert", actor: { id: "root", kind: "root", name: "Root", status: "idle" } });

	const issue = await postJson(stack.baseUrl + "/api/issues", {
		id: "I115",
		num: 115,
		title: "Sync contract",
		body: "![[deliverables/I115/sample.diff]]",
	});
	assert.equal(issue.status, 201, issue.rawText);
	const followUp = await postJson(stack.baseUrl + "/api/issues", {
		id: "I116",
		num: 116,
		title: "Follow-up",
		blockedBy: ["I115"],
	});
	assert.equal(followUp.status, 201, followUp.rawText);
	const message = await postJson(stack.baseUrl + "/api/say", { text: "L2 message", clientMutationId: "l2-main" });
	assert.equal(message.status, 200, message.rawText);

	const wait = await kernel.request({
		op: "wait.register",
		wait: { actorId: "root", waitKind: "issue", targetId: "I115" },
	});
	await kernel.request({ op: "wait.cancel", waitId: wait.id });
	await kernel.request({
		op: "wait.register",
		wait: { actorId: "root", waitKind: "until", untilAt: Date.now() + 3_600_000 },
	});

	const bootstrap = await fetchJson(stack.baseUrl + "/api/bootstrap");
	const sync = await fetchJson(stack.baseUrl + "/api/sync?since=0");
	assert.equal(bootstrap.status, 200, bootstrap.rawText);
	assert.equal(sync.status, 200, sync.rawText);
	await kernel.request({ op: "issue.dep.remove", issueId: "I116", blockedById: "I115" });
	const afterDepRemove = await fetchJson(`${stack.baseUrl}/api/sync?since=${bootstrap.body.seq}`);
	assert.equal(afterDepRemove.status, 200, afterDepRemove.rawText);
	process.stdout.write(JSON.stringify({ bootstrap: bootstrap.body, sync: sync.body, afterDepRemove: afterDepRemove.body }));
} finally {
	await kernel.close();
	await stack.cleanup();
}
