import assert from "node:assert/strict";
import { it } from "node:test";
import { withKernelProxyHarness } from "./helpers/kernel-proxy.ts";

it("limits overview and Owner delivery to the live lead, including after a handoff", async () => {
	await withKernelProxyHarness(async ({ db, admin, addProxy }) => {
		await admin.request({ op: "actor.upsert", actor: { id: "boss", name: "Boss", kind: "root" } });
		for (const title of ["One", "Two"]) {
			await admin.request({ op: "issue.create", issue: { title, status: "doing", assigneeId: "boss", exposeToOwner: true } });
		}
		const clients = [];
		for (const [id, issueRole] of [["first", "lead"], ["second", "candidate"], ["other", "candidate"], ["check", "ephemeral"]] as const) {
			await admin.request({ op: "actor.upsert", actor: {
				id, name: id, kind: "worker", parentId: "boss", issueId: "I1", issueRole, requireOpenIssue: true,
			} });
			await admin.request({ op: "inbox.post", message: {
				kind: "delegate", senderId: "boss", targetActorId: id, refId: "I1", payload: { goal: "Test" },
			} });
			clients.push((await addProxy(id, { actorId: id, actorKind: "worker", parentId: "boss" })).client);
		}
		const say = (index: number, refId = "I1") => clients[index]!.request({
			op: "inbox.post", message: {
				refId, targetActorId: "user", senderId: "boss", kind: "issue_say", payload: { text: "Review" }, needsReply: true,
			},
		});
		const overview = (index: number) => clients[index]!.request({ op: "issue.update", issue: { id: "I1", body: "New body" } });
		await overview(0);
		await say(0);
		await assert.rejects(say(0, "I2"), /PERMISSION_DENIED/);
		await assert.rejects(say(1), /PERMISSION_DENIED/);
		await assert.rejects(say(3), /PERMISSION_DENIED/);
		await assert.rejects(clients[0]!.request({ op: "issue.update", issue: { id: "I1", leadActorId: "second" } }), /PERMISSION_DENIED/);
		assert.equal(db.raw.prepare("SELECT count(*) n FROM owner_requests").get()?.n, 1);
		const copies = db.raw.prepare("SELECT * FROM inbox WHERE target_actor_id='boss' AND kind='issue_say'").all();
		assert.equal(copies.length, 1);
		assert.equal(copies[0]!.read_urgency, "next");
		assert.equal(JSON.parse(String(copies[0]!.payload)).cc, true);
		await admin.request({ op: "issue.update", issue: { id: "I1", leadActorId: "second" } });
		await assert.rejects(say(0), /PERMISSION_DENIED/);
		await assert.rejects(overview(0), /PERMISSION_DENIED/);
		await assert.rejects(say(2), /PERMISSION_DENIED/);
		assert.equal(db.raw.prepare("SELECT role FROM actor_issue_sessions WHERE actor_id='other'").get()?.role, "archived");
		await overview(1);
		await say(1);
		const issue = db.raw.prepare("SELECT * FROM issues WHERE id='I1'").get();
		assert.equal(issue?.lead_epoch, 2);
		assert.equal(issue?.assignee_id, "boss");
		assert.equal(issue?.lead_actor_id, "second");
	});
});
