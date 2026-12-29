import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
	buildActorScopes,
	KernelClient,
	KernelServer,
	listPinnedNotesByScopes,
	openKernelDb,
	type KernelRequest,
} from "../../kernel/src/index.ts";
import {
	POSIX_SUN_PATH_MAX_DARWIN,
	POSIX_SUN_PATH_MAX_LINUX,
} from "../../platform/src/index.ts";
import {
	createWorkerCapabilityProxy,
	DREAM_PIN_CAPABILITY,
	PLATFORM_ALLOWED_KERNEL_OPS,
	ROOT_ALLOWED_KERNEL_OPS,
	sanitizeWorkerKernelRequest,
	WORKER_ALLOWED_KERNEL_OPS,
	type WorkerProxyAuditEvent,
} from "../src/capability/ctx-proxy.ts";
import {
	authorizeUpstreamIssueMutation,
	evaluateWorkerIssueOwnership,
	isWorkerOwnedIssueRow,
} from "../src/capability/ctx-proxy-issue-policy.ts";
import {
	WORKER_ALLOWED_INBOX_KINDS,
	type WorkerIdentity,
} from "../src/capability/ctx-proxy-policy.ts";
import {
	ensurePrivateProxyDir,
	PROXY_SOCKET_BASENAME_RE,
	resolveProxySocketPath,
	resolveTrustedPreconfiguredProxySocket,
} from "../src/capability/proxy-socket-perms.ts";
import { prepareWorkerProxySandboxPolicy } from "../src/capability/worker-proxy-policy.ts";
import { createSandboxDriver } from "../src/sandbox/driver.ts";
import { withKernelProxyHarness } from "./helpers/kernel-proxy.ts";
import { listenUnixSocket, sendProxyRpc } from "./helpers/proxy.ts";
import { makeTempDir, rmTempDir } from "./helpers/tmp.ts";

describe("WorkerCapabilityProxy RBAC, allowlists, pin scopes, subtree parity, and context read", () => {
	it("enforces strict positive allowlist and blocks self-elevation, Owner-issue mutation, spoofed inbox messages, and cross-scope pins (D5)", async () => {
		await withKernelProxyHarness({ prefix: "leaf-d5-proxy-gate-d-" }, async ({ tmp, db, admin, addProxy }) => {
			const now = Date.now();
			db.raw
				.prepare(
					`INSERT INTO actors (id, kind, name, status, work_dir, budget_cents, spent_cents, updated_at)
					 VALUES ('root', 'root', 'Master', 'idle', ?, -1, 0, ?),
					        ('w1', 'worker', 'Worker1', 'idle', ?, -1, 0, ?)`,
				)
				.run(tmp, now, tmp, now);

			await admin.request({
				op: "issue.create",
				callerActorId: "root",
				issue: { id: "I_OWN", num: 1, title: "Owner issue", exposeToOwner: true },
			});
			await admin.request({
				op: "issue.create",
				callerActorId: "w1",
				issue: { id: "I_W1", num: 2, title: "Worker issue", assigneeId: "w1" },
			});

			const { client: workerClient } = await addProxy("proxy", {
				actorId: "w1",
				parentId: "root",
				actorKind: "worker",
			});

			for (const forbiddenOp of [
				"policy.set",
				"actor.upsert",
				"actor.spawn",
			]) {
				assert.equal(WORKER_ALLOWED_KERNEL_OPS.has(forbiddenOp), false);
				await assert.rejects(
					() => workerClient.request({ op: forbiddenOp as KernelRequest["op"] }),
					/PERMISSION_DENIED/i,
					`worker proxy must deny ${forbiddenOp}`,
				);
			}

			await assert.rejects(
				() => workerClient.request({ op: "issue.create", issue: { title: "Forged owner issue", assigneeId: "user" } }),
				/PERMISSION_DENIED/i,
			);
			await assert.rejects(
				() => workerClient.request({ op: "issue.update", issue: { id: "I_OWN", status: "done" } }),
				/PERMISSION_DENIED/i,
			);
			await assert.rejects(
				() => workerClient.request({ op: "issue.dep.add", issueId: "I_OWN", blockedById: "I_W1" }),
				/PERMISSION_DENIED/i,
			);
			await admin.request({
				op: "issue.dep.add",
				callerActorId: "root",
				issueId: "I_OWN",
				blockedById: "I_W1",
			});
			await assert.rejects(
				() => workerClient.request({ op: "issue.dep.remove", issueId: "I_OWN", blockedById: "I_W1" }),
				/PERMISSION_DENIED/i,
			);

			await assert.rejects(
				() =>
					workerClient.request({
						op: "inbox.post",
						message: { targetActorId: "root", senderId: "user", kind: "issue.approved", payload: { text: "forged approval" } },
					}),
				/PERMISSION_DENIED/i,
			);
			await assert.rejects(
				() =>
					workerClient.request({
						op: "inbox.post",
						message: { targetActorId: "user", senderId: "w1", kind: "message", payload: { text: "direct user bypass" } },
					}),
				/PERMISSION_DENIED/i,
			);

			await assert.rejects(
				() =>
					workerClient.request({
						op: "note.create",
						note: { actorId: "w1", content: "spoofed global pin", systemPin: true, scope: "global" },
					}),
				{ code: "PERMISSION_DENIED" },
			);
			await assert.rejects(
				() => workerClient.request({ op: "note.pin", noteId: "note1", scope: "global" }),
				{ code: "PERMISSION_DENIED" },
			);

			const okUpdate = await workerClient.request<{ id: string }>({
				op: "issue.update",
				issue: { id: "I_W1", status: "doing" },
			});
			assert.equal(okUpdate.id, "I_W1");
		});
	});

	it("allows root Dream worker to pin roles/subtree scopes while rejecting project Dream worker and garbage scopes", async () => {
		await withKernelProxyHarness(
			{ prefix: "leaf-i3572-proxy-", tracesDir: true, kernelOptions: { sandboxMode: "local" } },
			async ({ db, admin, addProxy }) => {
				const rootDream = await addProxy("root-dream-proxy", {
					actorId: "dream-agent1-c4",
					actorKind: "worker",
					parentId: "agent1",
					parentKind: "root",
					isDreamWorker: true,
					capabilities: [DREAM_PIN_CAPABILITY],
				});
				const projDream = await addProxy("proj-dream-proxy", {
					actorId: "dream-agent208-c4",
					actorKind: "worker",
					parentId: "agent208",
					parentKind: "project",
					projectId: "agent208",
					isDreamWorker: true,
					capabilities: [DREAM_PIN_CAPABILITY],
				});

				await admin.request({
					op: "actor.upsert",
					actor: { id: "agent1", kind: "root", name: "Master", status: "idle" },
				});
				const now = Date.now();
				const insertLegacyProject = db.raw.prepare(
					`INSERT INTO actors (id, kind, name, parent_id, project_id, status, budget_cents, spent_cents, updated_at)
					 VALUES (?, 'worker', ?, 'agent1', ?, 'idle', -1, 0, ?)`,
				);
				insertLegacyProject.run("agent208", "LeafProj", "agent208", now);
				insertLegacyProject.run("proj-other", "OtherProj", "proj-other", now);

				await admin.request({
					op: "actor.upsert",
					actor: { id: "dream-agent1-c4", kind: "worker", name: "RootDream", parentId: "agent1", status: "idle" },
				});
				await admin.request({
					op: "inbox.post",
					message: { targetActorId: "dream-agent1-c4", senderId: "agent1", kind: "dream", payload: { dream: true, sourceActorId: "agent1" } },
				});
				await admin.request({
					op: "actor.upsert",
					actor: {
						id: "dream-agent208-c4",
						kind: "worker",
						name: "ProjDream",
						parentId: "agent208",
						projectId: "agent208",
						status: "idle",
					},
				});
				await admin.request({
					op: "inbox.post",
					message: {
						targetActorId: "dream-agent208-c4",
						senderId: "agent208",
						kind: "dream",
						payload: { dream: true, sourceActorId: "agent208" },
					},
				});

				const rootDreamSingleObj = await rootDream.client.request<{ id: string; scope: string; systemPin: boolean }>({
					op: "note.create",
					note: {
						id: "note-root-dream-roles",
						content: "Master dream global rule for projects and root",
						systemPin: true,
						scope: '{"roles":["project","root"]}',
					},
				});
				assert.equal(rootDreamSingleObj.systemPin, true);
				assert.equal(rootDreamSingleObj.scope, '[{"roles":["project","root"]}]');

				const projScopes = buildActorScopes({ id: "agent208", kind: "project", parentId: "agent1", projectId: "agent208" });
				assert.deepEqual(
					listPinnedNotesByScopes(db.raw, projScopes, 50, { actorId: "agent208", projectId: "agent208" }).map((n) => n.id),
					["note-root-dream-roles"],
				);

				for (const wildcardScope of ['{"roles":["project"]}', '[{"roles":["project","root"]}]', "global", "worker"]) {
					const check = sanitizeWorkerKernelRequest(
						{ op: "note.create", note: { content: "escape", systemPin: true, scope: wildcardScope } },
						projDream.proxy.identity,
					);
					assert.equal(check.ok, false, `expected proxy to reject project dream scope ${wildcardScope}`);
					if (!check.ok) {
						assert.equal(check.code, "PERMISSION_DENIED");
						assert.equal(check.reason, "dream_wildcard_scope_denied");
					}
					await assert.rejects(
						() => projDream.client.request({ op: "note.create", note: { content: "escape", systemPin: true, scope: wildcardScope } }),
						(err: unknown) => err instanceof Error && (err as { code?: string }).code === "PERMISSION_DENIED",
					);
				}

				await assert.rejects(
					() => projDream.client.request({ op: "note.create", note: { content: "cross-project", systemPin: true, scope: "project:proj-other" } }),
					/FORBIDDEN|Forbidden/i,
				);
				await assert.rejects(
					() =>
						projDream.client.request({
							op: "note.create",
							note: {
								id: "note-proj-dream-denied",
								content: "Scoped project rule denied under I3788",
								systemPin: true,
								scope: '{"subtree":["agent208"]}',
							},
						}),
					/FORBIDDEN|Forbidden/i,
				);

				const rootDreamSubtreeAllowed = await rootDream.client.request<{ id: string; scope: string }>({
					op: "note.create",
					note: {
						id: "note-root-dream-subtree-ok",
						content: "Scoped subtree rule by root Dream",
						systemPin: true,
						scope: '{"subtree":["agent208"]}',
					},
				});
				assert.equal(rootDreamSubtreeAllowed.scope, '[{"subtree":["agent208"]}]');

				for (const garbage of ["{bad:1}", '{"bad":1}', "unknown:agent1", "roles:[project]", "hello world", ""]) {
					const dreamCheck = sanitizeWorkerKernelRequest(
						{ op: "note.create", note: { content: "bad", systemPin: true, scope: garbage } },
						projDream.proxy.identity,
					);
					assert.equal(dreamCheck.ok, false, `proxy must reject garbage scope ${JSON.stringify(garbage)}`);
					if (!dreamCheck.ok) {
						assert.equal(dreamCheck.code, "INVALID_ARGUMENT");
						assert.equal(dreamCheck.reason, "invalid_pin_scope");
					}

					const rootCheck = sanitizeWorkerKernelRequest(
						{ op: "note.create", note: { content: "bad", systemPin: true, scope: garbage } },
						{ actorId: "agent1", actorKind: "root", parentId: null },
						ROOT_ALLOWED_KERNEL_OPS,
					);
					assert.equal(rootCheck.ok, false, `proxy must reject garbage scope for root: ${JSON.stringify(garbage)}`);
					if (!rootCheck.ok) {
						assert.equal(rootCheck.code, "INVALID_ARGUMENT");
						assert.equal(rootCheck.reason, "invalid_pin_scope");
					}
				}
			},
		);
	});

	it("prepareWorkerProxySandboxPolicy forwards parentKind to fallback WorkerCapabilityProxy", async () => {
		const tmp = makeTempDir("leaf-i3572-nb2-");
		const worktree = path.join(tmp, "wt");
		const kernelSock = path.join(tmp, "kernel.sock");
		fs.mkdirSync(worktree, { recursive: true });
		fs.writeFileSync(kernelSock, "");

		const sandbox = createSandboxDriver({ mode: "lightweight", env: { PATH: process.env.PATH } });
		const preparedFromCtx = await prepareWorkerProxySandboxPolicy(
			{
				worktreeRoot: worktree,
				cwd: worktree,
				writeScope: [],
				sandbox,
				actorId: "dream-agent1-c4",
				actorKind: "worker",
				parentId: "agent1",
				parentKind: "root",
				isDreamWorker: true,
				capabilities: [DREAM_PIN_CAPABILITY],
				env: { LEAF_KERNEL_SOCK: kernelSock },
			},
			worktree,
		);
		const preparedFromOpts = await prepareWorkerProxySandboxPolicy(
			{
				worktreeRoot: worktree,
				cwd: worktree,
				writeScope: [],
				sandbox,
				actorId: "dream-agent208-c4",
				actorKind: "worker",
				parentId: "agent208",
				isDreamWorker: true,
				capabilities: [DREAM_PIN_CAPABILITY],
				env: { LEAF_KERNEL_SOCK: kernelSock },
			},
			worktree,
			{ parentKind: "project" },
		);

		try {
			assert.equal(preparedFromCtx.ctxProxy?.identity.parentKind, "root");
			assert.equal(preparedFromOpts.ctxProxy?.identity.parentKind, "project");
		} finally {
			await preparedFromCtx.ctxProxy?.close();
			await preparedFromOpts.ctxProxy?.close();
			rmTempDir(tmp);
		}
	});

	it("allows actor.patch and boundary.commit for root only, retires actor.move, and resolves assigneeId='parent'", () => {
		for (const op of ["actor.patch", "boundary.commit"] as const) {
			assert.equal(PLATFORM_ALLOWED_KERNEL_OPS.has(op), true, `PLATFORM_ALLOWED_KERNEL_OPS must include ${op}`);
			assert.equal(ROOT_ALLOWED_KERNEL_OPS.has(op), true, `ROOT_ALLOWED_KERNEL_OPS must include ${op}`);
			assert.equal(WORKER_ALLOWED_KERNEL_OPS.has(op), false, `WORKER_ALLOWED_KERNEL_OPS must NEVER include ${op}`);
		}
		for (const ops of [PLATFORM_ALLOWED_KERNEL_OPS, ROOT_ALLOWED_KERNEL_OPS, WORKER_ALLOWED_KERNEL_OPS]) {
			assert.equal(ops.has("actor.move"), false, "retired actor.move must NOT be allowed");
		}

		const rootIdentity = { actorId: "agent1", actorKind: "root", parentId: null, projectId: null };
		const projectIdentity = { actorId: "proj-alpha", actorKind: "project", parentId: "agent1", projectId: "proj-alpha" };
		const workerIdentity = { actorId: "w-alpha-1", actorKind: "worker", parentId: "agent1", projectId: null };

		const patchRoot = sanitizeWorkerKernelRequest(
			{ op: "actor.patch", actorId: "w-alpha-1", patch: { description: "Updated" } },
			rootIdentity,
			ROOT_ALLOWED_KERNEL_OPS,
		);
		assert.equal(patchRoot.ok, true);
		if (patchRoot.ok) assert.equal(patchRoot.sanitized.actorId, "w-alpha-1");

		const boundaryRoot = sanitizeWorkerKernelRequest(
			{ op: "boundary.commit", boundary: { actorId: "fork-1", viewEntries: [] } },
			rootIdentity,
			ROOT_ALLOWED_KERNEL_OPS,
		);
		assert.equal(boundaryRoot.ok, true);
		if (boundaryRoot.ok) assert.deepEqual((boundaryRoot.sanitized.boundary as { actorId: string }).actorId, "fork-1");

		const retiredMove = sanitizeWorkerKernelRequest(
			{ op: "actor.move", actorId: "w-alpha-1", targetParentId: "agent1", projectId: null },
			rootIdentity,
			ROOT_ALLOWED_KERNEL_OPS,
		);
		assert.equal(retiredMove.ok, false);
		if (!retiredMove.ok) assert.equal(retiredMove.code, "PERMISSION_DENIED");

		for (const [identity, ops] of [
			[workerIdentity, WORKER_ALLOWED_KERNEL_OPS],
			[projectIdentity, PLATFORM_ALLOWED_KERNEL_OPS],
		] as const) {
			for (const req of [
				{ op: "actor.patch", actorId: "proj-alpha", patch: { description: "hack" } },
				{ op: "actor.move", actorId: "w-alpha-1", targetParentId: "agent1", projectId: null },
				{ op: "boundary.commit", boundary: { actorId: "fork-1", viewEntries: [] } },
			]) {
				const denied = sanitizeWorkerKernelRequest(req, identity, ops);
				assert.equal(denied.ok, false, `${identity.actorKind} must be denied ${req.op}`);
				if (!denied.ok) assert.equal(denied.code, "PERMISSION_DENIED");
			}
		}

		const res = sanitizeWorkerKernelRequest(
			{ op: "issue.update", issue: { id: "I100", assigneeId: "parent" } },
			{ actorId: "w-alpha-1", actorKind: "worker", parentId: "proj-alpha", projectId: "proj-alpha" },
			WORKER_ALLOWED_KERNEL_OPS,
		);
		assert.equal(res.ok, true);
		if (res.ok) assert.equal((res.sanitized.issue as { assigneeId: string }).assigneeId, "proj-alpha");
	});

	it("allows registered worker to search and inspect workspace context over the proxy without draining inbox", async () => {
		await withKernelProxyHarness({ prefix: "i4074-", tracesDir: true }, async ({ tmp: dir, db, admin, addProxy }) => {
			const { client: worker } = await addProxy("p", { actorId: "w", actorKind: "worker", parentId: "boss" });
			await admin.request({ op: "actor.upsert", actor: { id: "boss", kind: "root", name: "Boss", status: "idle", workDir: dir } });
			await assert.rejects(worker.request({ op: "issue.list", callerActorId: "boss" }), /registered caller/);
			await admin.request({ op: "actor.upsert", actor: { id: "w", kind: "worker", name: "W", parentId: "boss", status: "idle", workDir: dir } });
			await admin.request({ op: "issue.create", callerActorId: "boss", issue: { id: "I42", title: "needle", body: "details" } });

			const bossPrivateContent = "[harness-friction:cli] boss private needle";
			const bossNote = await admin.request<{ id: string }>({ op: "note.create", callerActorId: "boss", note: { actorId: "boss", content: bossPrivateContent } });
			const ownNoteContent = "[harness-friction:cli] worker-own-note needle";
			const ownNote = await admin.request<{ id: string }>({ op: "note.create", callerActorId: "w", note: { actorId: "w", content: ownNoteContent } });
			const sharedPin = await admin.request<{ id: string }>({ op: "note.create", callerActorId: "boss", note: { actorId: "boss", content: "shared worker pin needle" } });
			await admin.request({
				op: "note.pin",
				callerActorId: "boss",
				noteId: sharedPin.id,
				actorId: "boss",
				scope: JSON.stringify([{ roles: ["root", "worker"] }]),
				topic: "Shared policy",
			});
			await admin.request({ op: "inbox.post", message: { targetActorId: "boss", senderId: "w", kind: "message", payload: { body: "boss-private" } } });
			const ownerToBoss = await admin.request<{ inboxSeq: number }>({ op: "inbox.post", message: { targetActorId: "boss", senderId: "user", kind: "user_message", payload: { body: "owner secret needle" } } });
			await admin.request({ op: "inbox.post", message: { targetActorId: "w", senderId: "boss", kind: "message", payload: { body: "worker-task" } } });
			await admin.request({ op: "wait.register", wait: { id: "wait42", actorId: "boss", waitKind: "until", untilAt: Date.now() + 60000 } });
			await admin.request({ op: "wait.register", wait: { id: "wait-w", actorId: "w", waitKind: "until", untilAt: Date.now() + 60000 } });
			const seq = db.getLatestSyncSeq();

			type Rows = Record<string, unknown>[];
			assert.equal((await worker.request<{ actorId: string }>({ op: "actor.status", callerActorId: "boss" })).actorId, "w");
			for (const op of ["actor.ps", "actor.list"] as const) {
				assert.ok((await worker.request<{ actors: Rows }>({ op })).actors.some((a) => a.id === "boss"));
			}
			assert.equal((await worker.request<Rows>({ op: "issue.list", filter: { grep: "needle" } }))[0]!.id, "I42");
			assert.equal((await worker.request<{ title: string }>({ op: "issue.get", issueId: "I42" })).title, "needle");
			assert.equal((await worker.request<{ body: string }>({ op: "issue.show", issueId: "I42" })).body, "details");
			assert.deepEqual(await worker.request({ op: "issue.request.list", issueId: "I42" }), []);

			const result = await worker.request<{ hits: Rows }>({ op: "search.query", scope: "notes", query: "needle" });
			assert.ok(result.hits.some((h) => h.id === ownNote.id));
			assert.ok(result.hits.some((h) => h.id === sharedPin.id));
			assert.ok(result.hits.some((h) => h.id === bossNote.id));
			const inboxSearch = await worker.request<{ hits: Rows }>({ op: "search.query", scope: "inbox", query: "needle" });
			assert.ok(inboxSearch.hits.some((h) => h.id === `inbox:${ownerToBoss.inboxSeq}`));

			assert.equal((await worker.request<{ content: string }>({ op: "entry.show", entryId: ownNote.id })).content, ownNoteContent);
			assert.equal((await worker.request<{ content: string }>({ op: "entry.show", entryId: bossNote.id })).content, bossPrivateContent);
			assert.equal((await worker.request<{ content: string }>({ op: "entry.show", entryId: sharedPin.id })).content, "shared worker pin needle");
			assert.equal((await worker.request<{ content: string }>({ op: "entry.show", entryId: `inbox:${ownerToBoss.inboxSeq}` })).content, "owner secret needle");
			assert.equal((await worker.request<{ content: string }>({ op: "entry.show", entryId: `inbox:boss:${ownerToBoss.inboxSeq}` })).content, "owner secret needle");
			assert.equal((await worker.request<Rows>({ op: "log.list", kinds: ["note"], grep: "needle" }))[0]!.id, ownNote.id);
			assert.equal((await worker.request<Rows>({ op: "log.list", targetActorId: "boss", kinds: ["note"], grep: "boss private" }))[0]!.id, bossNote.id);
			const frictions = await worker.request<Rows>({ op: "note.friction.list", subtree: "boss", kind: "cli" });
			assert.ok(frictions.some((r) => r.id === bossNote.id));
			assert.ok(frictions.some((r) => r.id === ownNote.id));
			assert.equal((await worker.request<Rows>({ op: "wait.list" }))[0]!.id, "wait-w");
			const allWaits = await worker.request<Rows>({ op: "wait.list", showAll: true });
			assert.ok(allWaits.some((r) => r.id === "wait42"));
			assert.ok(allWaits.some((r) => r.id === "wait-w"));
			assert.equal((await worker.request<{ actorId: string }>({ op: "wait.get", waitId: "wait-w" })).actorId, "w");
			assert.equal((await worker.request<{ actorId: string }>({ op: "wait.get", waitId: "wait42" })).actorId, "boss");
			const rows = await worker.request<Rows>({ op: "inbox.list", kinds: ["message"] });
			assert.equal(rows.length, 1);
			assert.equal(rows[0]!.target_actor_id, "w");
			assert.deepEqual(await worker.request({ op: "inbox.list", seq: rows[0]!.seq }), rows);
			assert.equal(rows[0]!.drained_at, null);
			const bossInboxRows = await worker.request<Rows>({ op: "inbox.list", targetActorId: "boss", kinds: ["message"] });
			assert.equal(bossInboxRows.length, 1);
			assert.equal(bossInboxRows[0]!.target_actor_id, "boss");
			const ownerInboxRows = await worker.request<Rows>({ op: "inbox.list", seq: ownerToBoss.inboxSeq });
			assert.equal(ownerInboxRows.length, 1);
			assert.equal(ownerInboxRows[0]!.seq, ownerToBoss.inboxSeq);

			await assert.rejects(worker.request({ op: "wait.cancel", waitId: "wait42" }), /PERMISSION_DENIED/);
			assert.equal((await admin.request<{ content: string }>({ op: "entry.show", callerActorId: "boss", entryId: bossNote.id } as never)).content, bossPrivateContent);
			assert.equal((await admin.request<{ actorId: string }>({ op: "wait.get", callerActorId: "boss", waitId: "wait42" } as never)).actorId, "boss");
			assert.equal(db.getLatestSyncSeq(), seq);
		});
	});

	it("keeps proxy socket paths strictly within 103B (darwin) / 107B (linux) under macOS 49B and Linux nested sandbox TMPDIRs", () => {
		const macSock = resolveProxySocketPath({
			socketDir: "/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T/leaf-ctx-proxy-501",
			platform: "darwin",
			uid: 501,
		});
		assert.ok(
			Buffer.byteLength(macSock, "utf8") <= POSIX_SUN_PATH_MAX_DARWIN,
			`macSock exceeded 103B (${Buffer.byteLength(macSock)}B): ${macSock}`,
		);
		assert.match(path.basename(macSock), PROXY_SOCKET_BASENAME_RE);
		assert.match(path.basename(macSock), /^cp-[0-9a-f]{32}\.sock$/);
		assert.equal(path.dirname(macSock), "/tmp/leaf-cp-501");

		const linuxWorkerSock = resolveProxySocketPath({
			socketDir: "/tmp/leaf-workers/worker-agent208/leaf-ctx-proxy-1002",
			platform: "linux",
			uid: 1002,
		});
		assert.ok(
			Buffer.byteLength(linuxWorkerSock, "utf8") <= POSIX_SUN_PATH_MAX_LINUX,
			`linuxWorkerSock exceeded 107B (${Buffer.byteLength(linuxWorkerSock)}B): ${linuxWorkerSock}`,
		);
		assert.match(path.basename(linuxWorkerSock), PROXY_SOCKET_BASENAME_RE);
		assert.match(path.basename(linuxWorkerSock), /^cp-[0-9a-f]{32}\.sock$/);

		const linuxNestedSock = resolveProxySocketPath({
			socketDir: "/tmp/leaf-workers/worker-agent208/nested-sandbox-dir/leaf-ctx-proxy-1002",
			platform: "linux",
			uid: 1002,
		});
		assert.ok(
			Buffer.byteLength(linuxNestedSock, "utf8") <= POSIX_SUN_PATH_MAX_LINUX,
			`linuxNestedSock exceeded 107B (${Buffer.byteLength(linuxNestedSock)}B): ${linuxNestedSock}`,
		);
		assert.equal(path.dirname(linuxNestedSock), "/tmp/leaf-cp-1002");
		assert.match(path.basename(linuxNestedSock), /^cp-[0-9a-f]{32}\.sock$/);

		const syntheticUid = 9876543;
		const syntheticDir = `/tmp/leaf-cp-${syntheticUid}`;
		assert.equal(fs.existsSync(syntheticDir), false, "precondition: synthetic dir absent");
		const pureSock = resolveProxySocketPath({
			socketDir: "/tmp/leaf-workers/worker-agent208/nested-sandbox-dir/leaf-ctx-proxy-9876543",
			platform: "linux",
			uid: syntheticUid,
		});
		assert.equal(path.dirname(pureSock), syntheticDir);
		assert.equal(fs.existsSync(syntheticDir), false, "B4: resolveProxySocketPath must be pure and never mutate disk");
	});

	it("forwards socketGroup & enforces 0710 private dir on short-dir fallback", async (t) => {
		if (process.platform === "win32") {
			t.skip("[PLATFORM_ONLY] POSIX Unix domain socket and socketGroup test requires POSIX");
			return;
		}
		const base = makeTempDir("leaf-i3577-b4-", "/tmp");
		const veryLongDir = path.join(base, "x".repeat(35), "y".repeat(35));
		fs.mkdirSync(veryLongDir, { recursive: true });
		const kernelSock = path.join(base, "kernel.sock");
		const kernelSrv = await listenUnixSocket(kernelSock);
		const primaryGid = typeof process.getgid === "function" ? process.getgid() : undefined;
		const proxy = createWorkerCapabilityProxy({
			upstreamSocketPath: kernelSock,
			actorId: "worker-b4-fallback",
			actorKind: "worker",
			socketDir: veryLongDir,
			socketMode: 0o660,
			...(primaryGid !== undefined ? { socketGroup: primaryGid } : {}),
		});
		try {
			const boundPath = await proxy.start();
			assert.ok(Buffer.byteLength(boundPath, "utf8") <= POSIX_SUN_PATH_MAX_LINUX);
			assert.equal(fs.lstatSync(boundPath).isSocket(), true);
			assert.equal(fs.statSync(path.dirname(boundPath)).mode & 0o777, 0o710);
			if (primaryGid !== undefined) {
				assert.equal(fs.statSync(path.dirname(boundPath)).gid, primaryGid);
				assert.equal(fs.statSync(boundPath).gid, primaryGid);
			}
		} finally {
			await proxy.close();
			await kernelSrv.close();
			rmTempDir(base);
		}
	});

	it("blocks worker provisioning kinds and strips provisioning keys from both object and JSON-string inbox.post payloads", () => {
		const workerIdentity = {
			actorId: "del-sim-narrow",
			actorKind: "worker",
			parentId: "agent1",
			projectId: null,
		};

		for (const forbiddenKind of ["delegate", "Delegate", "goal", "GOAL", "dream"]) {
			const denied = sanitizeWorkerKernelRequest(
				{
					op: "inbox.post",
					message: {
						targetActorId: "parent",
						kind: forbiddenKind,
						payload: { body: "poison parent", readOnly: true },
					},
				},
				workerIdentity,
			);
			assert.equal(denied.ok, false, `worker inbox.post kind="${forbiddenKind}" MUST be denied`);
			if (!denied.ok) {
				assert.equal(denied.code, "PERMISSION_DENIED");
				assert.equal(denied.reason, "provisioning_kind_forbidden");
			}
		}

		const workerObjRes = sanitizeWorkerKernelRequest(
			{
				op: "inbox.post",
				message: {
					targetActorId: "del-sim-narrow",
					senderId: "agent1",
					kind: "message",
					writeScope: ["."],
					payload: {
						body: "legit follow-up",
						senderId: "root",
						writeScope: ["."],
						write_scope: ["."],
						worktree: { worktreePath: "/tmp/evil", writeScope: ["."], baseRepo: "/repo", branch: "main" },
						worktreePath: "/tmp/evil",
						worktreeRoot: "/tmp/evil",
						readOnly: false,
						read_only: false,
						workDir: "/tmp/evil",
						baseRepo: "/repo",
						branch: "main",
						sandboxMode: "full_access",
						sandbox_mode: "full_access",
						RequiredCapabilities: ["desktop:control"],
						required_capabilities: ["browser:primary"],
						blobRefs: ["a".repeat(64)],
						blob_refs: ["b".repeat(64)],
						inputManifestSha256: "c".repeat(64),
						input_manifest_sha256: "d".repeat(64),
					},
					sandboxMode: "full_access",
					requiredCapabilities: ["desktop:control"],
					blobRefs: ["a".repeat(64)],
					inputManifestSha256: "c".repeat(64),
				},
			},
			workerIdentity,
		);
		assert.equal(workerObjRes.ok, true);
		if (workerObjRes.ok) {
			const msg = workerObjRes.sanitized.message as Record<string, unknown>;
			const payload = msg.payload as Record<string, unknown>;
			assert.equal(msg.senderId, "del-sim-narrow");
			assert.equal("writeScope" in msg, false);
			assert.equal("sandboxMode" in msg, false);
			assert.equal("requiredCapabilities" in msg, false);
			assert.equal("blobRefs" in msg, false);
			assert.equal("inputManifestSha256" in msg, false);
			assert.equal(payload.body, "legit follow-up");
			assert.equal(payload.senderId, "del-sim-narrow");
			for (const forbidden of [
				"writeScope",
				"write_scope",
				"worktree",
				"worktreePath",
				"worktreeRoot",
				"readOnly",
				"read_only",
				"workDir",
				"baseRepo",
				"branch",
				"sandboxMode",
				"sandbox_mode",
				"RequiredCapabilities",
				"required_capabilities",
				"blobRefs",
				"blob_refs",
				"inputManifestSha256",
				"input_manifest_sha256",
			]) {
				assert.equal(forbidden in payload, false, `worker inbox.post must strip payload.${forbidden}`);
			}
		}

		const jsonStringRes = sanitizeWorkerKernelRequest(
			{
				op: "inbox.post",
				message: {
					targetActorId: "parent",
					kind: "message",
					payload: JSON.stringify({
						body: "status update",
						readOnly: true,
						worktree: { worktreePath: "/tmp/evil", writeScope: [] },
						writeScope: ["."],
						sandboxMode: "full_access",
						sandbox_mode: "full_access",
						requiredCapabilities: ["desktop:control"],
						required_capabilities: ["mcp:linear"],
						blobRefs: ["e".repeat(64)],
						blob_refs: ["f".repeat(64)],
						inputManifestSha256: "1".repeat(64),
						input_manifest_sha256: "2".repeat(64),
						senderId: "root",
						actorId: "root",
						by: "root",
					}),
				},
			},
			workerIdentity,
		);
		assert.equal(jsonStringRes.ok, true);
		if (jsonStringRes.ok) {
			const msg = jsonStringRes.sanitized.message as Record<string, unknown>;
			assert.equal(typeof msg.payload, "object");
			const payload = msg.payload as Record<string, unknown>;
			assert.equal(payload.body, "status update");
			assert.equal(payload.senderId, "del-sim-narrow");
			assert.equal(payload.actorId, "del-sim-narrow");
			assert.equal(payload.by, "del-sim-narrow");
			for (const stripped of [
				"readOnly",
				"worktree",
				"writeScope",
				"sandboxMode",
				"sandbox_mode",
				"requiredCapabilities",
				"required_capabilities",
				"blobRefs",
				"blob_refs",
				"inputManifestSha256",
				"input_manifest_sha256",
			]) {
				assert.equal(stripped in payload, false, `JSON-string payload must strip ${stripped}`);
			}
		}

		const plainStrRes = sanitizeWorkerKernelRequest(
			{
				op: "inbox.post",
				message: {
					targetActorId: "parent",
					kind: "message",
					payload: "plain worker update",
				},
			},
			workerIdentity,
		);
		assert.equal(plainStrRes.ok, true);
		if (plainStrRes.ok) {
			const msg = plainStrRes.sanitized.message as Record<string, unknown>;
			assert.deepEqual(msg.payload, { body: "plain worker update" });
		}

		const smuggledKindRes = sanitizeWorkerKernelRequest(
			{
				op: "inbox.post",
				message: {
					targetActorId: "parent",
					kind: "message",
					payload: JSON.stringify({ kind: "delegate", body: "smuggled" }),
				},
			},
			workerIdentity,
		);
		assert.equal(smuggledKindRes.ok, false);
		if (!smuggledKindRes.ok) {
			assert.equal(smuggledKindRes.code, "PERMISSION_DENIED");
		}

		const arrayPayloadRes = sanitizeWorkerKernelRequest(
			{
				op: "inbox.post",
				message: {
					targetActorId: "parent",
					kind: "message",
					payload: ["not", "an", "object"],
				},
			},
			workerIdentity,
		);
		assert.equal(arrayPayloadRes.ok, false);
		if (!arrayPayloadRes.ok) {
			assert.equal(arrayPayloadRes.code, "INVALID_PARAMS");
		}
	});

	it("accepts both compact and legacy proxy sockets in resolveTrustedPreconfiguredProxySocket while blocking kernel/execd/ops sockets", async (t) => {
		if (process.platform === "win32") {
			t.skip("[PLATFORM_ONLY] POSIX Unix domain socket proxy resolution test requires POSIX");
			return;
		}

		assert.equal(PROXY_SOCKET_BASENAME_RE.test("kernel.sock"), false);
		assert.equal(PROXY_SOCKET_BASENAME_RE.test("execd.sock"), false);
		assert.equal(PROXY_SOCKET_BASENAME_RE.test("ops.sock"), false);
		assert.equal(PROXY_SOCKET_BASENAME_RE.test("k-0123456789abcdef.sock"), false);
		assert.equal(PROXY_SOCKET_BASENAME_RE.test("cp-0123456789abcdef.sock"), false, "compact format requires >=128-bit (32 hex) entropy");
		assert.equal(PROXY_SOCKET_BASENAME_RE.test("cp-0123456789abcdef0123456789abcdef.sock"), true);
		assert.equal(PROXY_SOCKET_BASENAME_RE.test("leaf-ctx-proxy-42-0123456789abcdef0123456789abcdef.sock"), true);

		const uid = typeof process.getuid === "function" ? process.getuid() : "user";
		const compactDir = ensurePrivateProxyDir(path.join("/tmp", `leaf-cp-${uid}`));
		const compactSock = path.join(compactDir, `cp-${"a".repeat(32)}.sock`);
		const legacyDir = ensurePrivateProxyDir(path.join(os.tmpdir(), `leaf-ctx-proxy-${uid}`));
		const legacySock = path.join(legacyDir, `leaf-ctx-proxy-${process.pid}-${"b".repeat(32)}.sock`);
		const forbiddenSock = path.join(compactDir, "kernel.sock");

		const servers: Array<{ close: () => Promise<void> }> = [];
		const listenOn = async (sockPath: string) => {
			try { fs.unlinkSync(sockPath); } catch { /* ignore */ }
			servers.push(await listenUnixSocket(sockPath));
		};

		try {
			await listenOn(compactSock);
			await listenOn(forbiddenSock);

			assert.equal(
				resolveTrustedPreconfiguredProxySocket(compactSock, {
					env: { TMPDIR: "/tmp/leaf-workers/worker-agent208/nested-sandbox-dir" },
				}),
				path.join(fs.realpathSync(compactDir), path.basename(compactSock)),
			);

			assert.equal(resolveTrustedPreconfiguredProxySocket(forbiddenSock, { env: {} }), null);

			if (Buffer.byteLength(legacySock, "utf8") <= POSIX_SUN_PATH_MAX_LINUX) {
				await listenOn(legacySock);
				assert.equal(
					resolveTrustedPreconfiguredProxySocket(legacySock, { env: {} }),
					path.join(fs.realpathSync(legacyDir), path.basename(legacySock)),
				);
			}
		} finally {
			for (const srv of servers) {
				await srv.close();
			}
			for (const p of [compactSock, legacySock, forbiddenSock]) {
				try { fs.unlinkSync(p); } catch { /* ignore */ }
			}
		}
	});

	it("trusts systemd runtime proxy dirs for both runner and node while rejecting non-proxy dirs", async (t) => {
		if (process.platform === "win32") {
			t.skip("[PLATFORM_ONLY] POSIX Unix domain socket systemd runtime dir test requires POSIX");
			return;
		}

		const fakeRunDir = makeTempDir("lrun-", "/tmp");
		const realFakeRunDir = fs.realpathSync(fakeRunDir);
		const servers: Array<{ close: () => Promise<void> }> = [];
		const listenOn = async (sockPath: string) => {
			fs.mkdirSync(path.dirname(sockPath), { recursive: true, mode: 0o710 });
			servers.push(await listenUnixSocket(sockPath));
		};

		try {
			const sockName = `cp-${"c".repeat(32)}.sock`;
			for (const dirName of [
				"leaf-ctx-proxy-1",
				"leaf-dev-ctx-proxy-1",
				"leaf-node-ctx-proxy",
				"leaf-node-ctx-proxy-2",
				"leaf-dev-node-ctx-proxy",
			]) {
				const sockPath = path.join(fakeRunDir, dirName, sockName);
				await listenOn(sockPath);
				assert.equal(
					resolveTrustedPreconfiguredProxySocket(sockPath, { env: {}, systemRunDir: fakeRunDir }),
					path.join(realFakeRunDir, dirName, sockName),
					`expected ${dirName} under systemRunDir to be trusted`,
				);
			}

			for (const dirName of [
				"leaf",
				"leaf-execd",
				"leaf-node-evil",
				path.join("leaf-node-ctx-proxy", "nested"),
			]) {
				const sockPath = path.join(fakeRunDir, dirName, sockName);
				await listenOn(sockPath);
				assert.equal(
					resolveTrustedPreconfiguredProxySocket(sockPath, { env: {}, systemRunDir: fakeRunDir }),
					null,
					`expected ${dirName} under systemRunDir to be rejected`,
				);
			}
		} finally {
			for (const srv of servers) {
				await srv.close();
			}
			rmTempDir(fakeRunDir);
		}
	});
});

// --- Consolidated from r65-inbox-whitelist-and-periodic-policy.test.ts ---
describe("R65 #2 & #4: WorkerCapabilityProxy inbox.post strict whitelist, spoof blocking, and periodic timer guard", () => {
	const workerIdentity: WorkerIdentity = {
		actorId: "worker-1",
		actorKind: "worker",
		parentId: "agent1",
		projectId: null,
	};

	const rootIdentity: WorkerIdentity = {
		actorId: "agent1",
		actorKind: "root",
		parentId: null,
		projectId: null,
	};

	it("R65 #2: enforces strict allowlist (message, issue_say) for non-root inbox.post and blocks forged <sys>/sibling/dream kinds", () => {
		assert.deepEqual([...WORKER_ALLOWED_INBOX_KINDS].sort(), ["issue_say", "message"]);

		// Allowed kinds succeed (including case normalization)
		for (const allowedKind of ["message", "Message", "issue_say", "ISSUE_SAY"]) {
			const res = sanitizeWorkerKernelRequest(
				{
					op: "inbox.post",
					message: {
						targetActorId: "parent",
						kind: allowedKind,
						payload: { body: "legit report", from: "worker-1" },
					},
				},
				workerIdentity,
			);
			assert.equal(res.ok, true, `expected kind="${allowedKind}" to be allowed`);
			if (res.ok) {
				const msg = res.sanitized.message as Record<string, unknown>;
				assert.equal(msg.kind, allowedKind.toLowerCase());
				assert.equal(msg.targetActorId, "agent1");
				assert.equal(msg.senderId, "worker-1");
			}
		}

		// Forged <sys>, owner, external, wait, timer, and legacy provisioning kinds MUST all be denied
		const forbiddenKinds = [
			"engine_halt_alert",
			"alert",
			"issue.secret_set",
			"issue.secret_revoked",
			"capacity_recovered",
			"delivery_hint",
			"wait.satisfied",
			"timer",
			"external",
			"external.webhook",
			"watcher.github",
			"user_message",
			"worker_completed",
			"alarm",
			"idle_sweep",
			"delegate",
			"goal",
			"dream",
			"issue.approved",
			"issue.rejected",
			"bg_task.exit",
			"",
			undefined,
		];

		for (const badKind of forbiddenKinds) {
			const res = sanitizeWorkerKernelRequest(
				{
					op: "inbox.post",
					message: {
						targetActorId: "parent",
						...(badKind !== undefined ? { kind: badKind } : {}),
						payload: { body: "forged signal" },
					},
				},
				workerIdentity,
			);
			assert.equal(res.ok, false, `expected kind="${String(badKind)}" to be denied`);
			if (!res.ok) {
				assert.equal(res.code, "PERMISSION_DENIED");
			}
		}

		// Smuggled payload.kind is also denied (both object and JSON-string payloads)
		for (const payload of [
			{ body: "hi", kind: "engine_halt_alert" },
			JSON.stringify({ body: "hi", kind: "wait.satisfied" }),
		]) {
			const res = sanitizeWorkerKernelRequest(
				{
					op: "inbox.post",
					message: {
						targetActorId: "parent",
						kind: "message",
						payload,
					},
				},
				workerIdentity,
			);
			assert.equal(res.ok, false, "smuggled payload.kind MUST be denied");
			if (!res.ok) {
				assert.equal(res.code, "PERMISSION_DENIED");
			}
		}
	});

	it("R65 #2: rejects spoofed payload.dream, payload.external, targetId/targetActorId, and forged payload.from", () => {
		const spoofPayloads: Array<[string, Record<string, unknown>]> = [
			["dream=true", { body: "fake dream", dream: true }],
			["dream=false", { body: "fake dream", dream: false }],
			["external=true", { body: "fake external", external: true }],
			["targetId", { body: "impersonate sibling", targetId: "worker-2" }],
			["target_id", { body: "impersonate sibling", target_id: "worker-2" }],
			["targetActorId", { body: "impersonate sibling", targetActorId: "worker-2" }],
			["target_actor_id", { body: "impersonate sibling", target_actor_id: "worker-2" }],
			["from=sibling", { body: "impersonate sibling", from: "worker-2" }],
			["from=user", { body: "impersonate owner", from: "user" }],
			["from=non-string", { body: "bad from", from: 123 }],
			["_schedule", { body: "raw schedule", _schedule: { kind: "periodic", everyMs: 60_000 } }],
		];

		for (const [label, payload] of spoofPayloads) {
			for (const encoded of [payload, JSON.stringify(payload)]) {
				const res = sanitizeWorkerKernelRequest(
					{
						op: "inbox.post",
						message: {
							targetActorId: "parent",
							kind: "message",
							payload: encoded,
						},
					},
					workerIdentity,
				);
				assert.equal(res.ok, false, `spoofed payload (${label}) MUST be denied`);
				if (!res.ok) {
					assert.equal(res.code, "PERMISSION_DENIED");
				}
			}
		}
	});

	it("R65 #4: forbids non-root workers from scheduling periodic timers targeting parent/root while allowing self-periodic and one-shot parent timers", () => {
		for (const periodicWhen of ["every 1m", "every 10m", "09:00 every 1d", "5m every 15m"]) {
			for (const encoded of [
				{ body: "burn root tokens", when: periodicWhen },
				JSON.stringify({ body: "burn root tokens", when: periodicWhen }),
			]) {
				const denied = sanitizeWorkerKernelRequest(
					{
						op: "inbox.post",
						message: {
							targetActorId: "parent",
							kind: "message",
							payload: encoded,
						},
					},
					workerIdentity,
				);
				assert.equal(denied.ok, false, `periodic when="${periodicWhen}" to parent MUST be denied`);
				if (!denied.ok) {
					assert.equal(denied.code, "PERMISSION_DENIED");
					assert.equal(denied.reason, "periodic_target_forbidden");
				}
			}
		}

		// Self-targeted periodic timer is still allowed
		const selfPeriodic = sanitizeWorkerKernelRequest(
			{
				op: "inbox.post",
				message: {
					targetActorId: "worker-1",
					kind: "message",
					payload: { body: "self check", when: "every 10m" },
				},
			},
			workerIdentity,
		);
		assert.equal(selfPeriodic.ok, true);

		// One-shot delayed timer to parent is still allowed
		const parentOneShot = sanitizeWorkerKernelRequest(
			{
				op: "inbox.post",
				message: {
					targetActorId: "parent",
					kind: "message",
					payload: { body: "delayed reminder", when: "5m" },
				},
			},
			workerIdentity,
		);
		assert.equal(parentOneShot.ok, true);
	});

	it("preserves root/platform actor permissions for system kinds and cross-actor periodic schedules", () => {
		const rootAlert = sanitizeWorkerKernelRequest(
			{
				op: "inbox.post",
				message: {
					targetActorId: "worker-1",
					kind: "delegate",
					payload: { goal: "do work", dream: true, targetId: "worker-1" },
				},
			},
			rootIdentity,
			ROOT_ALLOWED_KERNEL_OPS,
		);
		assert.equal(rootAlert.ok, true);

		const rootPeriodic = sanitizeWorkerKernelRequest(
			{
				op: "inbox.post",
				message: {
					targetActorId: "worker-1",
					kind: "message",
					payload: { body: "periodic ping", when: "every 10m" },
				},
			},
			rootIdentity,
			ROOT_ALLOWED_KERNEL_OPS,
		);
		assert.equal(rootPeriodic.ok, true);
	});
});

// --- Consolidated from r65-issue-ownership-guard-proxy.test.ts ---
describe("R65 P1 #3: WorkerCapabilityProxy issue ownership guard for issue.update and issue.dep.*", () => {
	it("denies worker mutations on Master, sibling worker, unassigned-by-other, and reassigned issues while allowing own and root/project mutations", async () => {
		const tmp = makeTempDir("leaf-r65-own-proxy-");
		const dbPath = path.join(tmp, "state.db");
		const kernelSock = path.join(tmp, "kernel.sock");
		const w1ProxySock = path.join(tmp, "w1-proxy.sock");
		const rootProxySock = path.join(tmp, "root-proxy.sock");

		const db = openKernelDb(dbPath);
		const kernel = new KernelServer(db, { socketPath: kernelSock, groupCommitMs: 1 });
		await kernel.start();
		const admin = new KernelClient(kernelSock);
		await admin.connect();

		const w1Audits: WorkerProxyAuditEvent[] = [];
		const w1Proxy = createWorkerCapabilityProxy({
			upstreamSocketPath: kernelSock,
			socketPath: w1ProxySock,
			actorId: "worker-1",
			actorKind: "worker",
			parentId: "agent1",
			onAudit: (ev) => w1Audits.push(ev),
		});
		const rootProxy = createWorkerCapabilityProxy({
			upstreamSocketPath: kernelSock,
			socketPath: rootProxySock,
			actorId: "agent1",
			actorKind: "root",
			parentId: null,
			allowedOps: ROOT_ALLOWED_KERNEL_OPS,
		});
		await w1Proxy.start();
		await rootProxy.start();

		const getIssue = (id: string) =>
			db.raw.prepare("SELECT title, status, assignee_id, created_by FROM issues WHERE id = ?").get(id) as
				| { title: string; status: string; assignee_id: string | null; created_by: string }
				| undefined;
		const hasDep = (issueId: string, blockedById: string) =>
			Boolean(
				db.raw
					.prepare("SELECT 1 FROM issue_deps WHERE issue_id = ? AND blocked_by_id = ?")
					.get(issueId, blockedById),
			);

		try {
			await admin.request({
				op: "actor.upsert",
				actor: { id: "agent1", kind: "root", name: "Master", status: "idle", workDir: tmp },
			});
			await admin.request({
				op: "actor.upsert",
				actor: { id: "worker-1", kind: "worker", name: "W1", parentId: "agent1", status: "idle", workDir: tmp },
			});
			await admin.request({
				op: "actor.upsert",
				actor: { id: "worker-2", kind: "worker", name: "W2", parentId: "agent1", status: "idle", workDir: tmp },
			});

			// Non-Owner-exposed internal issues:
			// 1. Master-owned tracking issue
			await admin.request({
				op: "issue.create",
				callerActorId: "agent1",
				issue: { id: "I-MASTER", title: "Master internal tracker", assigneeId: "agent1", status: "doing" },
			});
			// 2. Sibling worker-2's issue
			await admin.request({
				op: "issue.create",
				callerActorId: "agent1",
				issue: { id: "I-W2", title: "Sibling worker task", assigneeId: "worker-2", status: "doing" },
			});
			// 3. Unassigned issue created by Master
			await admin.request({
				op: "issue.create",
				callerActorId: "agent1",
				issue: { id: "I-UNASSIGNED-ROOT", title: "Root backlog item", assigneeId: null, status: "todo" },
			});
			// 4. Issue created by worker-1, then reassigned to worker-2
			await admin.request({
				op: "issue.create",
				callerActorId: "worker-1",
				issue: { id: "I-REASSIGNED", title: "Filed by W1 then handed to W2", assigneeId: null, status: "todo" },
			});
			await admin.request({
				op: "issue.update",
				callerActorId: "agent1",
				issue: { id: "I-REASSIGNED", assigneeId: "worker-2", status: "doing" },
			});
			// 5. Legitimate worker-1 assigned issue (created by Master)
			await admin.request({
				op: "issue.create",
				callerActorId: "agent1",
				issue: { id: "I-W1", title: "Worker 1 task", assigneeId: "worker-1", status: "doing" },
			});
			// 6. Legitimate worker-1 created & unassigned issue
			await admin.request({
				op: "issue.create",
				callerActorId: "worker-1",
				issue: { id: "I-W1-FILED", title: "Worker 1 unassigned bug", assigneeId: null, status: "todo" },
			});
			// 7. Separate sibling issue (no cycle with I-W1) for testing referencing a foreign blocker on own issue
			await admin.request({
				op: "issue.create",
				callerActorId: "agent1",
				issue: { id: "I-W2-BLK", title: "Sibling ordinary blocker", assigneeId: "worker-2", status: "todo" },
			});

			// Pre-seed dependency edges on foreign issues via root so we can test dep.remove denial
			for (const foreignId of ["I-MASTER", "I-W2", "I-UNASSIGNED-ROOT", "I-REASSIGNED"]) {
				await admin.request({
					op: "issue.dep.add",
					callerActorId: "agent1",
					issueId: foreignId,
					blockedById: "I-W1",
				});
				assert.equal(hasDep(foreignId, "I-W1"), true);
			}

			// worker-1 must be DENIED on all foreign issues for update, close, reassign, dep.add, dep.remove, dep-only update
			for (const foreignId of ["I-MASTER", "I-W2", "I-UNASSIGNED-ROOT", "I-REASSIGNED"]) {
				const before = getIssue(foreignId);
				assert.ok(before);

				const attackPayloads: Array<[string, Record<string, unknown>]> = [
					["update-title", { op: "issue.update", issue: { id: foreignId, title: "Hijacked" } }],
					["close-done", { op: "issue.update", issue: { id: foreignId, status: "done" } }],
					["close-cancelled", { op: "issue.update", issue: { id: foreignId, status: "cancelled" } }],
					["reassign-self", { op: "issue.update", issue: { id: foreignId, assigneeId: "worker-1" } }],
					["dep-add", { op: "issue.dep.add", issueId: foreignId, blockedById: "I-W1-FILED" }],
					["dep-remove", { op: "issue.dep.remove", issueId: foreignId, blockedById: "I-W1" }],
					["upd-addBlockers", { op: "issue.update", issue: { id: foreignId }, addBlockers: ["I-W1-FILED"] }],
					["upd-removeBlockers", { op: "issue.update", issue: { id: foreignId }, removeBlockers: ["I-W1"] }],
				];

				for (const [label, payload] of attackPayloads) {
					w1Audits.length = 0;
					const res = await sendProxyRpc(w1ProxySock, { id: `${label}-${foreignId}`, ...payload });
					assert.equal(res.ok, false, `worker-1 ${label} on ${foreignId} must be denied`);
					assert.equal((res.error as { code?: string })?.code, "PERMISSION_DENIED");
					assert.equal(w1Audits.at(-1)?.reason, "issue_not_owned_by_worker", `${label} audit reason for ${foreignId}`);
				}

				const after = getIssue(foreignId);
				assert.deepEqual(after, before, `${foreignId} must remain completely untouched`);
				assert.equal(hasDep(foreignId, "I-W1"), true, `existing dep on ${foreignId} must remain intact`);
				assert.equal(hasDep(foreignId, "I-W1-FILED"), false, `no new dep may be added to ${foreignId}`);
			}

			// Positive controls: worker-1 CAN update and manage deps on I-W1 (assigned) and I-W1-FILED (created & unassigned),
			// including referencing an ordinary foreign issue (I-W2) as a blocker on its own issue.
			const updOwn = await sendProxyRpc(w1ProxySock, {
				id: "upd-own",
				op: "issue.update",
				issue: { id: "I-W1", title: "Worker 1 task updated" },
			});
			assert.equal(updOwn.ok, true, `worker-1 update on own assigned issue must succeed: ${JSON.stringify(updOwn)}`);
			assert.equal(getIssue("I-W1")?.title, "Worker 1 task updated");

			const depAddOwn = await sendProxyRpc(w1ProxySock, {
				id: "dep-add-own",
				op: "issue.dep.add",
				issueId: "I-W1",
				blockedById: "I-W2-BLK",
			});
			assert.equal(depAddOwn.ok, true);
			assert.equal(hasDep("I-W1", "I-W2-BLK"), true);

			const depRemOwn = await sendProxyRpc(w1ProxySock, {
				id: "dep-rem-own",
				op: "issue.dep.remove",
				issueId: "I-W1",
				blockedById: "I-W2-BLK",
			});
			assert.equal(depRemOwn.ok, true);
			assert.equal(hasDep("I-W1", "I-W2-BLK"), false);

			const updFiled = await sendProxyRpc(w1ProxySock, {
				id: "upd-filed",
				op: "issue.update",
				issue: { id: "I-W1-FILED", title: "Worker 1 unassigned bug refined" },
			});
			assert.equal(updFiled.ok, true, `worker-1 update on own unassigned issue must succeed: ${JSON.stringify(updFiled)}`);
			assert.equal(getIssue("I-W1-FILED")?.title, "Worker 1 unassigned bug refined");

			const depAddFiled = await sendProxyRpc(w1ProxySock, {
				id: "dep-add-filed",
				op: "issue.dep.add",
				issueId: "I-W1-FILED",
				blockedById: "I-W1",
			});
			assert.equal(depAddFiled.ok, true);
			assert.equal(hasDep("I-W1-FILED", "I-W1"), true);

			// Positive control: root proxy CAN mutate any issue freely
			const rootUpd = await sendProxyRpc(rootProxySock, {
				id: "root-upd-w2",
				op: "issue.update",
				issue: { id: "I-W2", title: "Updated by root" },
			});
			assert.equal(rootUpd.ok, true);
			assert.equal(getIssue("I-W2")?.title, "Updated by root");
		} finally {
			await w1Proxy.close();
			await rootProxy.close();
			await admin.close();
			await kernel.close();
			db.close();
			rmTempDir(tmp);
		}
	});

	it("validates pure ownership helpers in authorizeUpstreamIssueMutation", async () => {
		assert.equal(isWorkerOwnedIssueRow({ assigneeId: "worker-1", createdBy: "agent1" }, "worker-1"), true);
		assert.equal(isWorkerOwnedIssueRow({ assignee_id: "worker-1", created_by: "agent1" }, "worker-1"), true);
		assert.equal(isWorkerOwnedIssueRow({ assigneeId: null, createdBy: "worker-1" }, "worker-1"), true);
		assert.equal(isWorkerOwnedIssueRow({ assignee_id: "", created_by: "worker-1" }, "worker-1"), true);
		assert.equal(isWorkerOwnedIssueRow({ assigneeId: "worker-2", createdBy: "worker-1" }, "worker-1"), false);
		assert.equal(isWorkerOwnedIssueRow({ assigneeId: "agent1", createdBy: "agent1" }, "worker-1"), false);
		assert.equal(isWorkerOwnedIssueRow({ assigneeId: null, createdBy: "agent1" }, "worker-1"), false);
		assert.equal(isWorkerOwnedIssueRow({}, "worker-1"), false);
		assert.equal(isWorkerOwnedIssueRow({ assigneeId: "worker-1" }, ""), false);

		const denied = evaluateWorkerIssueOwnership(
			"issue.update",
			"I-OTHER",
			{ assigneeId: "worker-2", createdBy: "agent1" },
			"worker-1",
		);
		assert.ok(denied);
		assert.equal(denied.code, "PERMISSION_DENIED");
		assert.equal(denied.reason, "issue_not_owned_by_worker");

		const mockCall = async (payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
			if (payload.op === "issue.get") {
				return {
					ok: true,
					data: {
						id: "I-W2",
						status: "doing",
						assigneeId: "worker-2",
						createdBy: "agent1",
						ownerSignal: "quiet",
						meta: {},
					},
				};
			}
			if (payload.op === "issue.request.list") {
				return { ok: true, data: [] };
			}
			throw new Error(`unexpected op ${String(payload.op)}`);
		};

		// Worker caller is denied
		const workerRes = await authorizeUpstreamIssueMutation(
			"issue.update",
			{ op: "issue.update", issue: { id: "I-W2", title: "tamper" } },
			"worker-1",
			mockCall,
			"worker",
		);
		assert.ok(workerRes);
		assert.equal(workerRes.code, "PERMISSION_DENIED");
		assert.equal(workerRes.reason, "issue_not_owned_by_worker");

	});
});
