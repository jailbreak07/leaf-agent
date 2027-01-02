import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runCtxMain } from "../../cli/src/ctx/index.ts";
import { it } from "node:test";
import { withKernelProxyHarness, type KernelProxyHarness } from "./helpers/kernel-proxy.ts";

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
		const resolve = (index: number, issueId: string) => clients[index]!.request({
			op: "inbox.post", message: {
				refId: "I1", targetActorId: "user", senderId: "writer", kind: "issue_say", payload: { text: "Withdraw" },
				resolveRequests: [{ issueId, requestRef: "Q1", reason: "obsolete" }],
			},
		});
		await assert.rejects(resolve(0, "I2"), /PERMISSION_DENIED/);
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
		await assert.rejects(resolve(0, "I1"), /PERMISSION_DENIED/);
		await assert.rejects(resolve(1, "I1"), /PERMISSION_DENIED/);
		await overview(1);
		await say(1);
		const issue = db.raw.prepare("SELECT * FROM issues WHERE id='I1'").get();
		assert.equal(issue?.lead_epoch, 2);
		assert.equal(issue?.assignee_id, "boss");
		assert.equal(issue?.lead_actor_id, "second");
	});
});

async function sessionCli({ tmp, admin, addProxy }: KernelProxyHarness, role: "lead" | "candidate") {
	await admin.request({ op: "actor.upsert", actor: { id: "boss", name: "Boss", kind: "root" } });
	await admin.request({ op: "issue.create", issue: { title: "Draft", status: "doing", assigneeId: "boss", exposeToOwner: true } });
	await admin.request({ op: "actor.upsert", actor: {
		id: "writer", name: "Writer", kind: "worker", parentId: "boss", issueId: "I1", issueRole: role, requireOpenIssue: true,
	} });
	await admin.request({ op: "inbox.post", message: {
		kind: "delegate", senderId: "boss", targetActorId: "writer", refId: "I1", payload: { goal: "Draft" },
	} });
	const cli = async (actorId: string, actorKind: "worker" | "root") => {
		const proxy = await addProxy(actorId, { actorId, actorKind, parentId: actorKind === "worker" ? "boss" : null });
		const env = { LEAF_CTX_PROXY_SOCK: proxy.socketPath, LEAF_ACTOR_ID: actorId, LEAF_STATE_DB: path.join(tmp, "absent.db"), HOME: tmp };
		return async (...argv: string[]) => {
			const result = await runCtxMain(argv, { env, cwd: tmp });
			assert.equal(result.exitCode, 0, result.stderr);
		};
	};
	return { writer: await cli("writer", "worker"), root: await cli("boss", "root") };
}

it("touches Owner signals and syncs both notifications and questions from the lead proxy", async () => {
	await withKernelProxyHarness(async h => {
		const { writer } = await sessionCli(h, "lead");
		const sql = h.db.raw;
		const events = sql.prepare("SELECT payload FROM sync_actions WHERE entity_type='issue' AND entity_id='I1' AND op='event' ORDER BY seq");
		for (const signal of ["notify", "needs_decision"]) {
			const before = events.all().length;
			sql.exec("UPDATE issues SET updated_at=1, notify_at=0 WHERE id='I1'");
			await writer("issue", "say", "I1", signal, "--to", "user", ...(signal === "notify" ? [] : ["--needs-reply"]));
			const row = sql.prepare("SELECT owner_signal,updated_at,notify_at FROM issues WHERE id='I1'").get()!;
			assert.equal(row.owner_signal, signal);
			assert.ok(Number(row.updated_at) > 1);
			assert.equal(row.notify_at, row.updated_at);
			const emitted = events.all().slice(before).map(r => JSON.parse(String(r.payload)));
			assert.deepEqual(emitted, [{ id: "I1", updatedAt: row.updated_at, touchOnly: true, ownerSignal: signal, notifyAt: row.notify_at }]);
		}
	});
});

it("allows inline resolution of the lead's own question only on its current issue", async () => {
	await withKernelProxyHarness(async h => {
		const { writer } = await sessionCli(h, "lead");
		await writer("issue", "say", "I1", "Question", "--to", "user", "--needs-reply");
		await writer("issue", "say", "I1", "No longer needed", "--to", "user", "--resolve", "Q1");
		const row = h.db.raw.prepare("SELECT resolved_reason, resolved_by, resolved_source_seq FROM owner_requests").get()!;
		assert.equal(row.resolved_reason, "obsolete");
		assert.equal(row.resolved_by, "writer");
		assert.equal(h.db.raw.prepare("SELECT target_actor_id FROM inbox WHERE seq=?").get(row.resolved_source_seq)?.target_actor_id, "user");
	});
});

it("delivers one passive receipt per lead question including implicit Owner routing and keyed retries", async () => {
	await withKernelProxyHarness(async h => {
		const { writer } = await sessionCli(h, "lead");
		for (const explicit of [false, true]) for (const keyed of [false, true]) {
			const text = `question-${explicit}-${keyed}`;
			const ask = () => writer("issue", "say", "I1", text, "--needs-reply",
				...(explicit ? ["--to", "user"] : []), ...(keyed ? ["--idempotency-key", text] : []));
			await ask();
			if (keyed) await ask();
			const rows = h.db.raw.prepare(`SELECT target_actor_id, read_urgency, json_extract(payload,'$.cc') cc
				FROM inbox WHERE sender_id='writer' AND json_extract(payload,'$.text')=? ORDER BY seq`).all(text);
			assert.deepEqual(rows.map(r => [r.target_actor_id, r.read_urgency, r.cc]), [["user", "now", null], ["boss", "next", 1]]);
		}
		assert.equal(h.db.raw.prepare("SELECT COUNT(*) n FROM owner_requests").get()?.n, 4);
	});
});

it("keeps a private candidate report out of published files and credits it on same-issue publication", async () => {
	await withKernelProxyHarness(async h => {
		const { writer, root } = await sessionCli(h, "candidate");
		const sql = h.db.raw;
		const files = ["overview.html", "reply.html"].map(name => path.join(h.tmp, name));
		for (const file of files) fs.writeFileSync(file, "<p>Draft</p>");
		const links = files.map(file => `![[${file}]]`);
		await writer("post", "--to", "parent", "--end", "--body", links.join("\n"));
		assert.equal(sql.prepare("SELECT COUNT(*) n FROM deliverables WHERE human_exposed_at IS NOT NULL").get()?.n, 0);
		await root("issue", "set", "I1", "--replace-body", "--body", links[0]!);
		await root("issue", "say", "I1", "--to", "user", links[1]!);
		await h.admin.request({ op: "issue.create", issue: { title: "Other", status: "doing", assigneeId: "boss", exposeToOwner: true } });
		await root("issue", "say", "I2", "--to", "user", links[0]!);
		const rows = sql.prepare(`SELECT source_id, file_path, from_actor, produced_by_actor_id FROM deliverables
			WHERE source_kind='issue' AND human_exposed_at IS NOT NULL ORDER BY rowid`).all();
		assert.deepEqual(rows.map(r => [r.source_id, r.file_path, r.from_actor, r.produced_by_actor_id]), [
			["I1", files[0], "boss", "writer"], ["I1", files[1], "boss", "writer"], ["I2", files[0], "boss", "boss"],
		]);
	});
});
