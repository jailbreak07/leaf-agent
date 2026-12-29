import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runCtxMain } from "../../cli/src/ctx/index.ts";
import {
	createWorkerCapabilityProxy,
	PLATFORM_ALLOWED_KERNEL_OPS,
	ROOT_ALLOWED_KERNEL_OPS,
	sanitizeWorkerKernelRequest,
	TARGET_ACTOR_ID_OPS,
	WORKER_ALLOWED_KERNEL_OPS,
	type WorkerProxyAuditEvent,
} from "../src/capability/ctx-proxy.ts";
import { authorizeUpstreamIssueMutation } from "../src/capability/ctx-proxy-issue-policy.ts";
import { filterWorkerActorQueryResponse } from "../src/capability/ctx-proxy-policy.ts";
import { withKernelProxyHarness, type KernelProxyHarness } from "./helpers/kernel-proxy.ts";
import { sendProxyRpc } from "./helpers/proxy.ts";
import { makeTempDir, rmTempDir } from "./helpers/tmp.ts";

function buildDirectCliEnv(stateDbPath: string, kernelSock: string, actorId: string): NodeJS.ProcessEnv {
	return {
		PATH: process.env.PATH ?? "",
		HOME: process.env.HOME ?? os.tmpdir(),
		NODE_TEST_CONTEXT: "1",
		LEAF_STATE_DB: stateDbPath,
		LEAF_KERNEL_SOCK: kernelSock,
		LEAF_ACTOR_ID: actorId,
	};
}

async function withNdjsonMockProxy(
	prefix: string,
	onRequest: (req: Record<string, unknown>) => Record<string, unknown>,
	fn: (ctx: { proxySock: string; audits: WorkerProxyAuditEvent[] }) => Promise<void>,
): Promise<void> {
	const tmp = makeTempDir(prefix);
	const upstreamSock = path.join(tmp, "upstream.sock");
	const proxySock = path.join(tmp, "proxy.sock");
	const mockUpstream = net.createServer((socket) => {
		socket.setEncoding("utf8");
		let buf = "";
		socket.on("data", (chunk: string) => {
			buf += chunk;
			let nl = buf.indexOf("\n");
			while (nl !== -1) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (line) {
					const req = JSON.parse(line) as Record<string, unknown>;
					socket.write(`${JSON.stringify(onRequest(req))}\n`);
				}
				nl = buf.indexOf("\n");
			}
		});
	});
	await new Promise<void>((resolve) => mockUpstream.listen(upstreamSock, resolve));

	const audits: WorkerProxyAuditEvent[] = [];
	const proxy = createWorkerCapabilityProxy({
		upstreamSocketPath: upstreamSock,
		socketPath: proxySock,
		actorId: "worker-1",
		actorKind: "worker",
		parentId: "agent1",
		onAudit: (ev) => audits.push(ev),
	});
	await proxy.start();
	try {
		await fn({ proxySock, audits });
	} finally {
		await proxy.close();
		await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
		rmTempDir(tmp);
	}
}

async function seedSubtreeActors(h: KernelProxyHarness): Promise<void> {
	for (const actor of [
		{ id: "agent1", kind: "root" as const, name: "Master", status: "idle", workDir: h.tmp },
		{ id: "worker-1", kind: "worker" as const, name: "Worker 1", parentId: "agent1", projectId: null, status: "idle", workDir: h.tmp },
		{ id: "sub-worker-1", kind: "worker" as const, name: "Sub Worker 1", parentId: "worker-1", projectId: null, status: "idle", workDir: h.tmp },
		{ id: "worker-2", kind: "worker" as const, name: "Worker 2", parentId: "agent1", projectId: null, status: "idle", workDir: h.tmp },
	]) {
		await h.admin.request({ op: "actor.upsert", actor });
	}
	const now = Date.now();
	h.db.raw
		.prepare(
			`INSERT INTO actors (id, kind, name, parent_id, project_id, status, work_dir, updated_at)
			VALUES ('proj-1', 'worker', 'Project 1', 'agent1', 'proj-1', 'held', ?, ?),
			       ('proj-2', 'worker', 'Project 2', 'agent1', 'proj-2', 'held', ?, ?)`,
		)
		.run(h.tmp, now, h.tmp, now);
}

describe("Direct Kernel RPC, WorkerCapabilityProxy & CLI subtree RBAC", () => {
	async function withSubtreeHarness(
		fn: (ctx: KernelProxyHarness & {
			rootProxySock: string;
			proj1ProxySock: string;
			worker1ProxySock: string;
			rootClient: KernelProxyHarness["admin"];
		}) => Promise<void>,
	): Promise<void> {
		await withKernelProxyHarness(
			{ prefix: "leaf-i3623-rbac-", kernelOptions: { groupCommitMs: 2, sandboxMode: "local" } },
			async (h) => {
				const rootEp = await h.addProxy("root-proxy", {
					actorId: "agent1",
					actorKind: "root",
					parentId: null,
					projectId: null,
					allowedOps: ROOT_ALLOWED_KERNEL_OPS,
				});
				const proj1Ep = await h.addProxy("proj1-proxy", {
					actorId: "proj-1",
					actorKind: "project",
					parentId: "agent1",
					projectId: "proj-1",
					allowedOps: PLATFORM_ALLOWED_KERNEL_OPS,
				});
				const worker1Ep = await h.addProxy("worker1-proxy", {
					actorId: "worker-1",
					actorKind: "worker",
					parentId: "agent1",
					projectId: null,
					allowedOps: WORKER_ALLOWED_KERNEL_OPS,
				});
				await seedSubtreeActors(h);
				await fn({
					...h,
					rootProxySock: rootEp.socketPath,
					proj1ProxySock: proj1Ep.socketPath,
					worker1ProxySock: worker1Ep.socketPath,
					rootClient: rootEp.client,
				});
			},
		);
	}

	it("direct Kernel wait.cancel enforces root-all / non-root self-only RBAC, rejects spoofed actorKind, and preserves unauthenticated UDS", async () => {
		await withSubtreeHarness(async ({ db, kernelSock, admin }) => {
			const future = Date.now() + 600_000;
			const reg = async (actorId: string, untilAt = future) =>
				(
					await admin.request<{ id: string }>({
						op: "wait.register",
						wait: { actorId, waitKind: "until", untilAt },
					})
				).id;
			const statusOf = (id: string) =>
				(db.raw.prepare("SELECT status FROM actor_waits WHERE id = ?").get(id) as { status: string } | undefined)?.status;

			const wRoot = await reg("agent1");
			const wProj1 = await reg("proj-1");
			const wWorker1 = await reg("worker-1");
			const wSubWorker1 = await reg("sub-worker-1");
			const wWorker2 = await reg("worker-2");
			const wUnauth = await reg("worker-2", future + 10_000);

			for (const deniedId of [wSubWorker1, wProj1, wRoot, wWorker2]) {
				const resp = await sendProxyRpc(kernelSock, {
					id: `w1-deny-${deniedId}`,
					op: "wait.cancel",
					waitId: deniedId,
					callerActorId: "worker-1",
					actorKind: "worker",
				});
				assert.equal(resp.ok, false, `worker-1 direct RPC must not cancel ${deniedId}`);
				assert.equal((resp.error as { code?: string })?.code, "PERMISSION_DENIED");
				assert.equal(statusOf(deniedId), "waiting");
			}
			const w1Self = await sendProxyRpc(kernelSock, {
				id: "w1-self",
				op: "wait.cancel",
				waitId: wWorker1,
				callerActorId: "worker-1",
			});
			assert.equal(w1Self.ok, true);
			assert.equal((w1Self.data as { cancelled: boolean }).cancelled, true);
			assert.equal(statusOf(wWorker1), "cancelled");

			for (const badReq of [
				{ id: "spoof-w1-proj", op: "wait.cancel", waitId: wSubWorker1, callerActorId: "worker-1", actorKind: "project" },
				{ id: "spoof-p1-root", op: "wait.cancel", waitId: wRoot, callerActorId: "proj-1", actorKind: "root" },
				{ id: "spoof-ghost-root", op: "wait.cancel", waitId: wRoot, callerActorId: "ghost-x", actorKind: "root" },
				{ id: "spoof-ghost-proj", op: "wait.cancel", waitId: wProj1, callerActorId: "ghost-x", actorKind: "project" },
				{ id: "ghost-other", op: "wait.cancel", waitId: wProj1, callerActorId: "ghost-x" },
			]) {
				const resp = await sendProxyRpc(kernelSock, badReq);
				assert.equal(resp.ok, false, `must fail closed for ${badReq.id}`);
				assert.equal((resp.error as { code?: string })?.code, "PERMISSION_DENIED");
			}

			for (const deniedId of [wRoot, wSubWorker1, wWorker2]) {
				const resp = await sendProxyRpc(kernelSock, {
					id: `p1-deny-${deniedId}`,
					op: "wait.cancel",
					waitId: deniedId,
					callerActorId: "proj-1",
				});
				assert.equal(resp.ok, false);
				assert.equal((resp.error as { code?: string })?.code, "PERMISSION_DENIED");
				assert.equal(statusOf(deniedId), "waiting");
			}
			const p1Self = await sendProxyRpc(kernelSock, {
				id: "p1-self",
				op: "wait.cancel",
				waitId: wProj1,
				callerActorId: "proj-1",
			});
			assert.equal(p1Self.ok, true);
			assert.equal(statusOf(wProj1), "cancelled");

			for (const id of [wRoot, wSubWorker1, wWorker2]) {
				const resp = await sendProxyRpc(kernelSock, {
					id: `root-ok-${id}`,
					op: "wait.cancel",
					waitId: id,
					callerActorId: "agent1",
					actorKind: "root",
				});
				assert.equal(resp.ok, true);
				assert.equal(statusOf(id), "cancelled");
			}
			const gwCancel = await admin.request<{ cancelled: boolean }>({ op: "wait.cancel", waitId: wUnauth });
			assert.equal(gwCancel.cancelled, true);
			assert.equal(statusOf(wUnauth), "cancelled");
		});
	});

	it("NB4 + actor.* RBAC: blocks non-root callers across actor.upsert/kill/hold/resume/patch/quarantine/interrupt, retires actor.move, and preserves root authority", async () => {
		await withSubtreeHarness(async ({ tmp, db, kernelSock, proj1ProxySock, worker1ProxySock, rootClient, admin }) => {

			const actorRow = (id: string) =>
				db.raw.prepare("SELECT id, kind, parent_id, project_id, status, status_line FROM actors WHERE id = ?").get(id) as
					| { id: string; kind: string; parent_id: string | null; project_id: string | null; status: string; status_line: string | null }
					| undefined;

			const retiredMove = await sendProxyRpc(kernelSock, {
				id: "retired-actor-move",
				op: "actor.move",
				actorId: "worker-2",
				targetParentId: "agent1",
				callerActorId: "agent1",
				callerActorKind: "root",
			});
			assert.equal(retiredMove.ok, false);
			assert.equal((retiredMove.error as { code?: string })?.code, "RETIRED_OP");

			for (const req of [
				{ id: "nr-hold", op: "actor.hold", actorId: "worker-1" },
				{ id: "nr-resume", op: "actor.resume", actorId: "worker-1" },
				{ id: "nr-kill", op: "actor.kill", actorId: "sub-worker-1" },
				{ id: "nr-patch", op: "actor.patch", actorId: "worker-1", patch: { statusLine: "x" } },
				{ id: "nr-quar", op: "actor.quarantine", actorId: "worker-1", reason: "x", fatal: false },
				{ id: "nr-int", op: "actor.interrupt", actorId: "worker-1", reason: "x" },
			]) {
				const wProxy = await sendProxyRpc(worker1ProxySock, req);
				assert.equal(wProxy.ok, false, `worker-1 proxy must deny ${req.op}`);
				assert.equal((wProxy.error as { code?: string })?.code, "PERMISSION_DENIED");

				const wDirect = await sendProxyRpc(kernelSock, { ...req, callerActorId: "worker-1" });
				assert.equal(wDirect.ok, false, `direct Kernel must deny worker-1 ${req.op}`);
				assert.equal((wDirect.error as { code?: string })?.code, "PERMISSION_DENIED");

				const pProxy = await sendProxyRpc(proj1ProxySock, { ...req, callerActorId: "agent1", callerActorKind: "root" });
				assert.equal(pProxy.ok, false, `legacy proj-1 proxy must deny ${req.op}`);
				assert.equal((pProxy.error as { code?: string })?.code, "PERMISSION_DENIED");

				const pDirect = await sendProxyRpc(kernelSock, { ...req, callerActorId: "proj-1" });
				assert.equal(pDirect.ok, false, `direct Kernel must deny legacy proj-1 ${req.op}`);
				assert.equal((pDirect.error as { code?: string })?.code, "PERMISSION_DENIED");
			}

			const trimmedUpsert = await rootClient.request<{ id: string }>({
				op: "actor.upsert",
				actor: { id: "  w-trimmed-1  ", kind: "worker", name: "Trimmed", parentId: "  agent1  ", status: "idle", workDir: tmp },
			});
			assert.equal(trimmedUpsert.id, "w-trimmed-1");
			assert.equal(actorRow("w-trimmed-1")?.parent_id, "agent1");

			const rootHold = await rootClient.request<{ actorId: string; status: string }>({ op: "actor.hold", actorId: "worker-2", reason: "root hold" });
			assert.equal(rootHold.status, "held");
			const rootResume = await rootClient.request<{ actorId: string; status: string }>({ op: "actor.resume", actorId: "worker-2" });
			assert.equal(rootResume.status, "idle");
			const rootPatch = await rootClient.request<{ id: string }>({ op: "actor.patch", actorId: "worker-2", patch: { statusLine: "root-ok" } });
			assert.equal(rootPatch.id, "worker-2");
			assert.equal(actorRow("worker-2")?.status_line, "root-ok");
			const acqW2 = await admin.request<{ ok: boolean; leaseEpoch?: number }>({ op: "turn.acquire", actorId: "worker-2", turnId: "t-w2" });
			assert.equal(acqW2.ok, true);
			try {
				const intW2 = await rootClient.request<{ interrupted: boolean; turnId?: string }>({
					op: "actor.interrupt",
					actorId: "worker-2",
					reason: "root-interrupt",
				});
				assert.equal(intW2.interrupted, true);
				assert.equal(intW2.turnId, "t-w2");
			} finally {
				await admin.request({ op: "turn.release", actorId: "worker-2", turnId: "t-w2", leaseEpoch: acqW2.leaseEpoch });
			}

			const rootQuar = await rootClient.request<{ actorId: string; quarantined: boolean }>({
				op: "actor.quarantine",
				actorId: "worker-2",
				reason: "root-check",
				fatal: false,
				backoffMs: 500,
			});
			assert.equal(rootQuar.quarantined, true);
		});
	});

	it("CLI over direct LEAF_KERNEL_SOCK enforces worker self-only and root-all RBAC on ctx cancel and actor kill/hold, and handles ctx ps | head EPIPE cleanly", async () => {
		await withSubtreeHarness(async ({ tmp, dbPath, db, kernelSock, admin }) => {
			const future = Date.now() + 600_000;
			const wWorker1 = (
				await admin.request<{ id: string }>({
					op: "wait.register",
					wait: { actorId: "worker-1", waitKind: "until", untilAt: future },
				})
			).id;
			const wSubWorker1 = (
				await admin.request<{ id: string }>({
					op: "wait.register",
					wait: { actorId: "sub-worker-1", waitKind: "until", untilAt: future },
				})
			).id;

			const worker1Env = buildDirectCliEnv(dbPath, kernelSock, "worker-1");
			const rootEnv = buildDirectCliEnv(dbPath, kernelSock, "agent1");

			const w1CancelChild = await runCtxMain(["cancel", wSubWorker1], { env: worker1Env, cwd: tmp });
			assert.equal(w1CancelChild.exitCode, 1);
			assert.match(w1CancelChild.stderr, /PERMISSION_DENIED/);

			const w1CancelSelf = await runCtxMain(["cancel", wWorker1, "--json"], { env: worker1Env, cwd: tmp });
			assert.equal(w1CancelSelf.exitCode, 0, w1CancelSelf.stderr);

			for (const argv of [
				["actor", "kill", "sub-worker-1"],
				["actor", "hold", "worker-1"],
			]) {
				const res = await runCtxMain(argv, { env: worker1Env, cwd: tmp });
				assert.equal(res.exitCode, 1, `worker-1 CLI must deny: ctx ${argv.join(" ")}`);
				assert.match(res.stderr, /PERMISSION_DENIED/);
			}

			const rootCancelAll = await runCtxMain(["cancel", wSubWorker1, "--json"], { env: rootEnv, cwd: tmp });
			assert.equal(rootCancelAll.exitCode, 0, rootCancelAll.stderr);
			const holdOk = await runCtxMain(["actor", "hold", "worker-1", "--reason", "pause"], { env: rootEnv, cwd: tmp });
			assert.equal(holdOk.exitCode, 0, holdOk.stderr);
			const resumeOk = await runCtxMain(["actor", "resume", "worker-1"], { env: rootEnv, cwd: tmp });
			assert.equal(resumeOk.exitCode, 0, resumeOk.stderr);
			const killOk = await runCtxMain(["actor", "kill", "sub-worker-1", "--reason", "done"], { env: rootEnv, cwd: tmp });
			assert.equal(killOk.exitCode, 0, killOk.stderr);

			const insertStmt = db.raw.prepare(
				`INSERT INTO actors (id, kind, name, parent_id, project_id, status, description, status_line, updated_at)
				 VALUES (?, 'worker', ?, 'agent1', NULL, 'idle', ?, ?, ?)`,
			);
			const now = Date.now();
			const pad = "x".repeat(800);
			for (let i = 0; i < 200; i += 1) {
				insertStmt.run(`epipe-w-${i}`, `Epipe Worker ${i} ${pad}`, pad, pad, now + i);
			}
			const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
			const ctxSrc = path.join(repoRoot, "packages/cli/src/ctx/index.ts");
			const binCtx = path.join(repoRoot, "packages/cli/bin/ctx");
			for (const [cmdLine, extraEnv] of [
				[`set -o pipefail; ${JSON.stringify(process.execPath)} ${JSON.stringify(ctxSrc)} ps --all --full | head -n 1`, { LEAF_CTX_USE_SRC: "1" }],
				[`set -o pipefail; ${JSON.stringify(binCtx)} ps --all --full | head -n 1`, {}],
			] as const) {
				const pipeRes = spawnSync("/bin/bash", ["-c", cmdLine], {
					cwd: tmp,
					env: { ...rootEnv, ...extraEnv },
					encoding: "utf8",
				});
				assert.equal(pipeRes.status, 0, `expected exit 0 for piped ctx ps (${cmdLine}), stderr=${pipeRes.stderr}`);
				assert.doesNotMatch(pipeRes.stderr, /EPIPE|Unhandled 'error' event/i);
				assert.ok(pipeRes.stdout.trim().length > 0, "head -n 1 should receive first output line");
			}
		});
	});

	it("R1-B1 + B4 + NB1: enforces boundary.commit, compact.commit, inbox.drain, note/memory/overview direct-socket & proxy RBAC", async () => {
		await withSubtreeHarness(async ({ tmp, dbPath, db, kernelSock, proj1ProxySock, worker1ProxySock, rootClient, admin }) => {
			for (const actorId of ["agent1", "worker-1", "worker-2"]) {
				await admin.request({
					op: "boundary.commit",
					boundary: {
						actorId,
						viewEntries: [{ entryId: `msg-${actorId}-1`, entryKind: "message", position: 1, active: true, tokenCount: 10 }],
					},
				});
			}
			const activeViews = (actorId: string) =>
				Number((db.raw.prepare("SELECT COUNT(*) AS c FROM view_entries WHERE actor_id = ? AND active = 1").get(actorId) as { c: number }).c);

			const rootInbox = await admin.request<{ inboxSeq: number }>({
				op: "inbox.post",
				message: { targetActorId: "agent1", senderId: "user", kind: "message", payload: { text: "root secret" } },
			});

			for (const caller of ["worker-1", "proj-1"]) {
				const dResp = await sendProxyRpc(kernelSock, {
					id: `direct-b1-${caller}`,
					op: "boundary.commit",
					callerActorId: caller,
					boundary: { actorId: "agent1", actorStatus: "killed" },
				});
				assert.equal(dResp.ok, false);
				assert.equal((dResp.error as { code?: string })?.code, "PERMISSION_DENIED");
			}
			const pResp = await sendProxyRpc(proj1ProxySock, {
				id: "proxy-b1-p1",
				op: "boundary.commit",
				boundary: { actorId: "worker-1", viewEntries: [{ entryId: "v", entryKind: "message", position: 2, active: true }] },
			});
			assert.equal(pResp.ok, false);
			assert.equal((pResp.error as { code?: string })?.code, "PERMISSION_DENIED");

			for (const target of ["agent1", "root", "worker-2"]) {
				const wDirect = await sendProxyRpc(kernelSock, {
					id: `w1-compact-${target}`,
					op: "compact.commit",
					callerActorId: "worker-1",
					compact: { actorId: target, notes: [{ content: "wiped" }] },
				});
				assert.equal(wDirect.ok, false);
				assert.equal((wDirect.error as { code?: string })?.code, "PERMISSION_DENIED");

				const wProxy = await sendProxyRpc(worker1ProxySock, {
					id: `w1-proxy-compact-${target}`,
					op: "compact.commit",
					compact: { actorId: target, notes: [{ content: "blocked" }] },
				});
				assert.equal(wProxy.ok, false);
				assert.equal((wProxy.error as { code?: string })?.code, "PERMISSION_DENIED");
			}
			assert.equal(activeViews("agent1"), 1);

			const w1SelfCompact = await runCtxMain(["compact", "-m", "worker-1 self handoff"], {
				env: buildDirectCliEnv(dbPath, kernelSock, "worker-1"),
				cwd: tmp,
			});
			assert.equal(w1SelfCompact.exitCode, 0, w1SelfCompact.stderr);

			const w1ProxySelfCompact = await sendProxyRpc(worker1ProxySock, {
				id: "w1-proxy-compact-self",
				op: "compact.commit",
				compact: { actorId: "worker-1", notes: [{ content: "worker-1 self proxy compact" }] },
			});
			assert.equal(w1ProxySelfCompact.ok, true);

			const rootCompactW2 = await rootClient.request<{ compactNoteId: string }>({
				op: "compact.commit",
				compact: { actorId: "worker-2", notes: [{ content: "root compacting worker-2" }] },
			});
			assert.ok(rootCompactW2.compactNoteId);

			const w1UnscopedDrain = await sendProxyRpc(kernelSock, {
				id: "nb1-w1-drain-unscoped",
				op: "inbox.drain",
				seqs: [rootInbox.inboxSeq],
				callerActorId: "worker-1",
			});
			assert.equal(w1UnscopedDrain.ok, true);
			assert.equal((w1UnscopedDrain.data as { drained: number }).drained, 0);
			assert.equal((db.raw.prepare("SELECT drained_at FROM inbox WHERE seq = ?").get(rootInbox.inboxSeq) as { drained_at: number | null }).drained_at, null);

			const rootNote = await admin.request<{ id: string }>({
				op: "note.create",
				note: { actorId: "agent1", content: "root pinned rule", systemPin: true, scope: "global" },
			});
			for (const caller of ["worker-1", "proj-1"]) {
				const env = buildDirectCliEnv(dbPath, kernelSock, caller);
				for (const argv of [
					["note", "--actor", "agent1", "--pin", "--scope", "global", "-m", "spoofed pin"],
					["note", "--actor", "agent1", "--system-pin", "--scope", "global", "-m", "spoofed pin"],
					["note", "pin", rootNote.id, "--actor", "agent1", "--scope", "global"],
					["note", "unpin", rootNote.id, "--actor", "agent1"],
				]) {
					const res = await runCtxMain(argv, { env, cwd: tmp });
					assert.equal(res.exitCode, 1, `${caller} must be denied: ctx ${argv.join(" ")}`);
					assert.match(res.stderr, /PERMISSION_DENIED/);
				}
			}

			for (const req of [
				{ id: "nb1-w1-actor-kill", op: "actor.kill", callerActorId: "worker-1", actorId: "agent1" },
				{ id: "nb1-w1-inbox-seen", op: "inbox.seen", callerActorId: "worker-1", seqs: [1] },
			]) {
				const resp = await sendProxyRpc(kernelSock, req);
				assert.equal(resp.ok, false, `worker-1 direct ${req.op} must fail closed`);
				assert.equal((resp.error as { code?: string })?.code, "PERMISSION_DENIED");
			}
			for (const req of [
				{ id: "nb1-w1-mem-set", op: "memory.set", callerActorId: "worker-1", memory: { topic: "t", content: "c" } },
				{ id: "nb1-w1-mem-del", op: "memory.delete", callerActorId: "worker-1", memoryId: "mem-x" },
			]) {
				const resp = await sendProxyRpc(kernelSock, req);
				assert.equal(resp.ok, false, `retired ${req.op} must be rejected`);
				assert.match(String((resp.error as { message?: string })?.message ?? ""), /Unknown op: memory\.(set|delete)/);
			}
		});
	});
});

describe("WorkerCapabilityProxy protected-issue guards for issue.dep.* and upstream blockers", () => {
	it("blocks worker dep.add, dep.remove, and dep-only issue.update on owner-governed, and Owner-exposed issues against real KernelServer", async () => {
		await withKernelProxyHarness({ prefix: "leaf-i4032-real-" }, async ({ tmp, db, admin, addProxy }) => {
			const workerEp = await addProxy("worker-proxy", {
				actorId: "worker-1",
				actorKind: "worker",
				parentId: "agent1",
			});
			const rootEp = await addProxy("root-proxy", {
				actorId: "agent1",
				actorKind: "root",
				parentId: null,
				allowedOps: ROOT_ALLOWED_KERNEL_OPS,
			});
			const workerProxySock = workerEp.socketPath;
			const rootProxySock = rootEp.socketPath;
			const workerAudits = workerEp.audits;

			const countDeps = (issueId: string) =>
				(db.raw.prepare("SELECT COUNT(*) AS c FROM issue_deps WHERE issue_id = ?").get(issueId) as { c: number }).c;

			await admin.request({
				op: "actor.upsert",
				actor: { id: "agent1", kind: "root", name: "Master", status: "idle", workDir: tmp },
			});
			await admin.request({
				op: "actor.upsert",
				actor: { id: "worker-1", kind: "worker", name: "W1", parentId: "agent1", status: "idle", workDir: tmp },
			});

			for (const issue of [
				{ id: "I-NORM", title: "Normal worker task", assigneeId: "worker-1", status: "doing" },
				{ id: "I-BLK", title: "Ordinary blocker", assigneeId: "worker-1", status: "todo" },
				{ id: "I-DECISION", title: "Needs owner decision", assigneeId: "worker-1", ownerSignal: "needs_decision" },
				{ id: "I-OREQ", title: "Deferred with open owner request", assigneeId: "worker-1" },
				{ id: "I-USER", title: "Owner assigned", exposeToOwner: true },
				{ id: "I-APPROVED", title: "Already approved", assigneeId: "worker-1", status: "doing", meta: { approval: "approved", decidedBy: "user" } },
			]) {
				await admin.request({ op: "issue.create", callerActorId: "agent1", issue });
			}
			await admin.request({
				op: "inbox.post",
				callerActorId: "agent1",
				message: {
					targetActorId: "user",
					senderId: "agent1",
					kind: "issue_say",
					refId: "I-OREQ",
					needsReply: true,
					payload: { text: "Please confirm option A vs B" },
				},
			});
			await admin.request({
				op: "issue.update",
				callerActorId: "agent1",
				issue: { id: "I-OREQ", deferUntil: Date.now() + 3_600_000 },
			});

			const protectedCases: Array<{ id: string; expectedReason: string }> = [
				{ id: "I-DECISION", expectedReason: "owner_exposed_issue_forbidden" },
				{ id: "I-OREQ", expectedReason: "owner_exposed_issue_forbidden" },
				{ id: "I-USER", expectedReason: "owner_exposed_issue_forbidden" },
			];

			for (const tc of protectedCases) {
				workerAudits.length = 0;
				const addRes = await sendProxyRpc(workerProxySock, {
					id: `dep-add-${tc.id}`,
					op: "issue.dep.add",
					issueId: tc.id,
					blockedById: "I-BLK",
				});
				assert.equal(addRes.ok, false, `worker issue.dep.add on ${tc.id} must be denied`);
				assert.equal((addRes.error as { code?: string })?.code, "PERMISSION_DENIED");
				assert.equal(workerAudits.at(-1)?.reason, tc.expectedReason, `dep.add audit reason for ${tc.id}`);
				assert.equal(countDeps(tc.id), 0);

				workerAudits.length = 0;
				const updAddRes = await sendProxyRpc(workerProxySock, {
					id: `upd-add-${tc.id}`,
					op: "issue.update",
					issue: { id: tc.id },
					addBlockers: ["I-BLK"],
				});
				assert.equal(updAddRes.ok, false, `worker dep-only issue.update(addBlockers) on ${tc.id} must be denied`);
				assert.equal((updAddRes.error as { code?: string })?.code, "PERMISSION_DENIED");
				assert.equal(workerAudits.at(-1)?.reason, tc.expectedReason, `upd addBlockers audit reason for ${tc.id}`);
				assert.equal(countDeps(tc.id), 0);

				for (const [tag, payload] of [
					["top-blockedBy", { op: "issue.update", issue: { id: tc.id }, blockedBy: ["I-BLK"] }],
					["nested-blockedBy", { op: "issue.update", issue: { id: tc.id, blockedBy: ["I-BLK"] } }],
				] as const) {
					workerAudits.length = 0;
					const blkRes = await sendProxyRpc(workerProxySock, { id: `${tag}-${tc.id}`, ...payload });
					assert.equal(blkRes.ok, false, `worker ${tag} on ${tc.id} must be denied`);
					assert.equal((blkRes.error as { code?: string })?.code, "PERMISSION_DENIED");
					assert.equal(workerAudits.at(-1)?.reason, tc.expectedReason, `${tag} audit reason for ${tc.id}`);
				}

				const rootAdd = await sendProxyRpc(rootProxySock, {
					id: `root-add-${tc.id}`,
					op: "issue.dep.add",
					issueId: tc.id,
					blockedById: "I-BLK",
				});
				assert.equal(rootAdd.ok, true, `root proxy issue.dep.add on ${tc.id} must succeed`);
				assert.equal(countDeps(tc.id), 1);

				workerAudits.length = 0;
				const remRes = await sendProxyRpc(workerProxySock, {
					id: `dep-rem-${tc.id}`,
					op: "issue.dep.remove",
					issueId: tc.id,
					blockedById: "I-BLK",
				});
				assert.equal(remRes.ok, false, `worker issue.dep.remove on ${tc.id} must be denied`);
				assert.equal((remRes.error as { code?: string })?.code, "PERMISSION_DENIED");
				assert.equal(workerAudits.at(-1)?.reason, tc.expectedReason, `dep.remove audit reason for ${tc.id}`);
				assert.equal(countDeps(tc.id), 1, `dependency on ${tc.id} must remain intact`);

				workerAudits.length = 0;
				const updRemRes = await sendProxyRpc(workerProxySock, {
					id: `upd-rem-${tc.id}`,
					op: "issue.update",
					issue: { id: tc.id },
					removeBlockers: ["I-BLK"],
				});
				assert.equal(updRemRes.ok, false, `worker dep-only issue.update(removeBlockers) on ${tc.id} must be denied`);
				assert.equal((updRemRes.error as { code?: string })?.code, "PERMISSION_DENIED");
				assert.equal(workerAudits.at(-1)?.reason, tc.expectedReason, `upd removeBlockers audit reason for ${tc.id}`);
				assert.equal(countDeps(tc.id), 1, `dependency on ${tc.id} must remain intact after dep-only removeBlockers`);

				const rootRem = await sendProxyRpc(rootProxySock, {
					id: `root-rem-${tc.id}`,
					op: "issue.update",
					issue: { id: tc.id },
					removeBlockers: ["I-BLK"],
				});
				assert.equal(rootRem.ok, true, `root proxy dep-only issue.update(removeBlockers) on ${tc.id} must succeed`);
				assert.equal(countDeps(tc.id), 0);
			}

			const okDepAdd = await sendProxyRpc(workerProxySock, {
				id: "ok-dep-add",
				op: "issue.dep.add",
				issueId: "I-NORM",
				blockedById: "I-DECISION",
			});
			assert.equal(okDepAdd.ok, true, `worker dep.add on normal issue must succeed: ${JSON.stringify(okDepAdd)}`);
			assert.equal(countDeps("I-NORM"), 1);

			const deniedProtectedBlockerRem = await sendProxyRpc(workerProxySock, {
				id: "denied-protected-blocker-rem",
				op: "issue.update",
				issue: { id: "I-NORM" },
				addBlockers: ["I-BLK"],
				removeBlockers: ["I-DECISION"],
			});
			assert.equal(deniedProtectedBlockerRem.ok, false, "worker must not remove protected upstream blocker I-DECISION from ordinary issue I-NORM");
			assert.equal((deniedProtectedBlockerRem.error as { code?: string })?.code, "PERMISSION_DENIED");
			assert.equal(countDeps("I-NORM"), 1);

			const rootCleanAppr = await sendProxyRpc(rootProxySock, {
				id: "root-clean-appr",
				op: "issue.dep.remove",
				issueId: "I-NORM",
				blockedById: "I-DECISION",
			});
			assert.equal(rootCleanAppr.ok, true);
			assert.equal(countDeps("I-NORM"), 0);

			const okDepOnlyUpd = await sendProxyRpc(workerProxySock, {
				id: "ok-dep-upd",
				op: "issue.update",
				issue: { id: "I-NORM" },
				addBlockers: ["I-BLK"],
			});
			assert.equal(okDepOnlyUpd.ok, true, `worker dep-only update on normal issue must succeed: ${JSON.stringify(okDepOnlyUpd)}`);
			assert.equal(countDeps("I-NORM"), 1);

			const okDepRem = await sendProxyRpc(workerProxySock, {
				id: "ok-dep-rem",
				op: "issue.dep.remove",
				issueId: "I-NORM",
				blockedById: "I-BLK",
			});
			assert.equal(okDepRem.ok, true);
			assert.equal(countDeps("I-NORM"), 0);

			const okApprovedDep = await sendProxyRpc(workerProxySock, {
				id: "ok-approved-dep",
				op: "issue.update",
				issue: { id: "I-APPROVED" },
				addBlockers: ["I-BLK"],
			});
			assert.equal(okApprovedDep.ok, true, `worker dep update on already-approved issue must succeed: ${JSON.stringify(okApprovedDep)}`);
		});
	});

	it("fails closed before forwarding when upstream authz lookup fails/returns malformed payloads", async () => {
		const forwardedWrites: Array<Record<string, unknown>> = [];
		let mode: "issue_get_fail" | "issue_get_malformed" | "req_list_fail" | "req_list_malformed" =
			"issue_get_fail";

		await withNdjsonMockProxy(
			"leaf-i4032-mock-",
			(req) => {
				if (req.op === "issue.get") {
					if (mode === "issue_get_fail") return { id: req.id, ok: false, error: { code: "INTERNAL_ERROR", message: "db busy" } };
					if (mode === "issue_get_malformed") return { id: req.id, ok: true, data: "corrupt-string" };
					return {
						id: req.id,
						ok: true,
						data: {
							id: req.issueId,
							status: "doing",
							assigneeId: "worker-1",
							ownerSignal: "quiet",
							meta: {},
						},
					};
				}
				if (req.op === "issue.request.list") {
					if (mode === "req_list_fail") return { id: req.id, ok: false, error: { code: "INTERNAL_ERROR", message: "req lookup failed" } };
					if (mode === "req_list_malformed") return { id: req.id, ok: true, data: { notAnArray: true } };
					return { id: req.id, ok: true, data: [] };
				}
				forwardedWrites.push(req);
				return { id: req.id, ok: true, data: { seq: 1 } };
			},
			async ({ proxySock, audits }) => {
				const writePayloads: Array<Record<string, unknown>> = [
					{ op: "issue.dep.add", issueId: "I-P1", blockedById: "I-B1" },
					{ op: "issue.dep.remove", issueId: "I-P1", blockedById: "I-B1" },
					{ op: "issue.update", issue: { id: "I-P1" }, addBlockers: ["I-B1"] },
					{ op: "issue.update", issue: { id: "I-P1" }, removeBlockers: ["I-B1"] },
				];

				for (const [testMode, expectedReason] of [
					["issue_get_fail", "kernel_authz_check_failed"],
					["issue_get_malformed", "kernel_authz_check_failed"],
					["req_list_fail", "kernel_authz_check_failed"],
					["req_list_malformed", "kernel_authz_check_failed"],
				] as const) {
					mode = testMode;
					for (const [idx, payload] of writePayloads.entries()) {
						audits.length = 0;
						const resp = await sendProxyRpc(proxySock, { id: `${testMode}-${idx}`, ...payload });
						assert.equal(resp.ok, false, `mode=${testMode} payload=${JSON.stringify(payload)} must be denied`);
						assert.equal((resp.error as { code?: string })?.code, "PERMISSION_DENIED");
						assert.equal(audits.at(-1)?.reason, expectedReason);
					}
				}
				assert.deepEqual(forwardedWrites, [], "no blocked issue.dep.* or dep-only issue.update may ever reach upstream kernel");
			},
		);
	});

	it("validates issue.dep.* params and blocks static owner-governance tampering in sanitizeWorkerKernelRequest", () => {
		const worker = { actorId: "worker-1", actorKind: "worker", parentId: "agent1" };

		for (const op of ["issue.dep.add", "issue.dep.remove"] as const) {
			const noIssue = sanitizeWorkerKernelRequest({ op, issueId: "   ", blockedById: "I2" }, worker);
			assert.equal(noIssue.ok, false);
			if (!noIssue.ok) assert.equal(noIssue.code, "INVALID_PARAMS");

			const noBlocker = sanitizeWorkerKernelRequest({ op, issueId: "I1", blockedById: "" }, worker);
			assert.equal(noBlocker.ok, false);
			if (!noBlocker.ok) assert.equal(noBlocker.code, "INVALID_PARAMS");

			const trimmed = sanitizeWorkerKernelRequest({ op, issueId: " I1 ", blockedById: " I2 " }, worker);
			assert.equal(trimmed.ok, true);
			if (trimmed.ok) {
				assert.equal(trimmed.sanitized.issueId, "I1");
				assert.equal(trimmed.sanitized.blockedById, "I2");
			}
		}

		const trimmedUpd = sanitizeWorkerKernelRequest(
			{ op: "issue.update", issue: { id: " I-42 " }, addBlockers: ["I-1"] },
			worker,
		);
		assert.equal(trimmedUpd.ok, true);
		if (trimmedUpd.ok) {
			assert.equal((trimmedUpd.sanitized.issue as Record<string, unknown>).id, "I-42");
		}

		for (const badIssue of [
			{ id: "I-42", ownerSignal: "needs_decision" },
			{ id: "I-42", ownerSignal: "notify" },
			{ id: "I-42", exposeToOwner: true },
		]) {
			const res = sanitizeWorkerKernelRequest({ op: "issue.update", issue: badIssue }, worker);
			assert.equal(res.ok, false, `expected denial for ${JSON.stringify(badIssue)}`);
			if (!res.ok) assert.equal(res.code, "PERMISSION_DENIED");
		}
	});

	it("denies issue.dep.remove and issue.update blocker removals targeting protected upstream issues against real KernelServer while allowing normal blockers", async () => {
		await withKernelProxyHarness({ prefix: "leaf-i4184-real-" }, async ({ tmp, db, admin, addProxy }) => {
			const workerEp = await addProxy("worker-proxy", {
				actorId: "worker-1",
				actorKind: "worker",
				parentId: "agent1",
			});
			const rootEp = await addProxy("root-proxy", {
				actorId: "agent1",
				actorKind: "root",
				parentId: null,
				allowedOps: ROOT_ALLOWED_KERNEL_OPS,
			});
			const workerProxySock = workerEp.socketPath;
			const rootProxySock = rootEp.socketPath;
			const workerAudits = workerEp.audits;

			const hasDep = (issueId: string, blockedById: string) =>
				Boolean(db.raw.prepare("SELECT 1 FROM issue_deps WHERE issue_id = ? AND blocked_by_id = ?").get(issueId, blockedById));

			await admin.request({
				op: "actor.upsert",
				actor: { id: "agent1", kind: "root", name: "Master", status: "idle", workDir: tmp },
			});
			await admin.request({
				op: "actor.upsert",
				actor: { id: "worker-1", kind: "worker", name: "W1", parentId: "agent1", status: "idle", workDir: tmp },
			});

			for (const issue of [
				{ id: "I-DOWN", title: "Downstream deploy task", assigneeId: "worker-1", status: "todo" },
				{ id: "I-NORMAL-BLK", title: "Normal internal task", assigneeId: "worker-1", status: "doing" },
				{ id: "I-APPROVED-BLK", title: "Already approved task", assigneeId: "worker-1", status: "doing", meta: { approval: "approved", decidedBy: "user" } },
				{ id: "I-GATE-USER", title: "Owner assigned gate", exposeToOwner: true },
				{ id: "I-GATE-DECISION", title: "Owner decision gate", assigneeId: "worker-1", ownerSignal: "needs_decision" },
				{ id: "I-GATE-OREQ", title: "Open owner request gate", assigneeId: "worker-1" },
			]) {
				await admin.request({ op: "issue.create", callerActorId: "agent1", issue });
			}
			await admin.request({
				op: "inbox.post",
				callerActorId: "agent1",
				message: {
					targetActorId: "user",
					senderId: "agent1",
					kind: "issue_say",
					refId: "I-GATE-OREQ",
					needsReply: true,
					payload: { text: "Approve production rollout?" },
				},
			});
			await admin.request({
				op: "issue.update",
				callerActorId: "agent1",
				issue: { id: "I-GATE-OREQ", deferUntil: Date.now() + 3_600_000 },
			});
			await admin.request({
				op: "issue.dep.add",
				callerActorId: "agent1",
				issueId: "I-DOWN",
				blockedById: "I-NORMAL-BLK",
			});

			const protectedGates: Array<{ id: string; expectedReason: string }> = [
				{ id: "I-GATE-USER", expectedReason: "owner_exposed_issue_forbidden" },
				{ id: "I-GATE-DECISION", expectedReason: "owner_exposed_issue_forbidden" },
				{ id: "I-GATE-OREQ", expectedReason: "owner_exposed_issue_forbidden" },
			];

			for (const gate of protectedGates) {
				const seed = await admin.request({
					op: "issue.dep.add",
					callerActorId: "agent1",
					issueId: "I-DOWN",
					blockedById: gate.id,
				});
				assert.ok(seed);
				assert.equal(hasDep("I-DOWN", gate.id), true);

				workerAudits.length = 0;
				const depRem = await sendProxyRpc(workerProxySock, {
					id: `dep-rem-${gate.id}`,
					op: "issue.dep.remove",
					issueId: "I-DOWN",
					blockedById: gate.id,
				});
				assert.equal(depRem.ok, false, `worker issue.dep.remove for upstream ${gate.id} must be denied`);
				assert.equal((depRem.error as { code?: string })?.code, "PERMISSION_DENIED");
				assert.equal(workerAudits.at(-1)?.reason, gate.expectedReason);
				assert.equal(hasDep("I-DOWN", gate.id), true, `edge I-DOWN -> ${gate.id} must remain intact`);

				workerAudits.length = 0;
				const updRem = await sendProxyRpc(workerProxySock, {
					id: `upd-rem-${gate.id}`,
					op: "issue.update",
					issue: { id: "I-DOWN" },
					removeBlockers: ["I-NORMAL-BLK", gate.id],
				});
				assert.equal(updRem.ok, false, `worker issue.update(removeBlockers) for ${gate.id} must be denied`);
				assert.equal((updRem.error as { code?: string })?.code, "PERMISSION_DENIED");
				assert.equal(workerAudits.at(-1)?.reason, gate.expectedReason);
				assert.equal(hasDep("I-DOWN", gate.id), true, `edge I-DOWN -> ${gate.id} must remain intact`);
				assert.equal(hasDep("I-DOWN", "I-NORMAL-BLK"), true, "mixed removeBlockers must fail-closed before forwarding any removal");

				const aliasPayloads: Array<[string, Record<string, unknown>]> = [
					["removeBlockedBy", { op: "issue.update", issue: { id: "I-DOWN" }, removeBlockedBy: [gate.id] }],
					["remove_blockers", { op: "issue.update", issue: { id: "I-DOWN" }, remove_blockers: [gate.id] }],
					["remove_blocked_by", { op: "issue.update", issue: { id: "I-DOWN" }, remove_blocked_by: [gate.id] }],
					["nested-removeBlockers", { op: "issue.update", issue: { id: "I-DOWN", removeBlockers: [gate.id] } }],
					["nested-removeBlockedBy", { op: "issue.update", issue: { id: "I-DOWN", removeBlockedBy: [gate.id] } }],
					["replace-blockedBy-empty", { op: "issue.update", issue: { id: "I-DOWN" }, blockedBy: [] }],
					["replace-blockedBy-keep-normal", { op: "issue.update", issue: { id: "I-DOWN" }, blockedBy: ["I-NORMAL-BLK"] }],
					["nested-blocked_by", { op: "issue.update", issue: { id: "I-DOWN", blocked_by: ["I-NORMAL-BLK"] } }],
				];
				for (const [tag, payload] of aliasPayloads) {
					workerAudits.length = 0;
					const res = await sendProxyRpc(workerProxySock, { id: `${tag}-${gate.id}`, ...payload });
					assert.equal(res.ok, false, `worker ${tag} removing ${gate.id} must be denied`);
					assert.equal((res.error as { code?: string })?.code, "PERMISSION_DENIED");
					assert.equal(workerAudits.at(-1)?.reason, gate.expectedReason, `${tag} reason for ${gate.id}`);
					assert.equal(hasDep("I-DOWN", gate.id), true);
				}

				const rootRem = await sendProxyRpc(rootProxySock, {
					id: `root-rem-${gate.id}`,
					op: "issue.dep.remove",
					issueId: "I-DOWN",
					blockedById: gate.id,
				});
				assert.equal(rootRem.ok, true, `root proxy must be allowed to remove ${gate.id}`);
				assert.equal(hasDep("I-DOWN", gate.id), false);
			}

			const addApproved = await sendProxyRpc(workerProxySock, {
				id: "add-approved-blk",
				op: "issue.dep.add",
				issueId: "I-DOWN",
				blockedById: "I-APPROVED-BLK",
			});
			assert.equal(addApproved.ok, true);
			assert.equal(hasDep("I-DOWN", "I-APPROVED-BLK"), true);

			const remNormalViaUpdate = await sendProxyRpc(workerProxySock, {
				id: "rem-normal-update",
				op: "issue.update",
				issue: { id: "I-DOWN" },
				removeBlockers: ["I-NORMAL-BLK"],
			});
			assert.equal(remNormalViaUpdate.ok, true, `worker removing unprotected blocker via issue.update must succeed: ${JSON.stringify(remNormalViaUpdate)}`);
			assert.equal(hasDep("I-DOWN", "I-NORMAL-BLK"), false);

			const remApprovedViaDep = await sendProxyRpc(workerProxySock, {
				id: "rem-approved-dep",
				op: "issue.dep.remove",
				issueId: "I-DOWN",
				blockedById: "I-APPROVED-BLK",
			});
			assert.equal(remApprovedViaDep.ok, true, `worker removing already-approved blocker via issue.dep.remove must succeed: ${JSON.stringify(remApprovedViaDep)}`);
			assert.equal(hasDep("I-DOWN", "I-APPROVED-BLK"), false);

			await sendProxyRpc(workerProxySock, {
				id: "readd-normal",
				op: "issue.dep.add",
				issueId: "I-DOWN",
				blockedById: "I-NORMAL-BLK",
			});
			const remNormalViaDep = await sendProxyRpc(workerProxySock, {
				id: "rem-normal-dep",
				op: "issue.dep.remove",
				issueId: "I-DOWN",
				blockedById: "I-NORMAL-BLK",
			});
			assert.equal(remNormalViaDep.ok, true);
			assert.equal(hasDep("I-DOWN", "I-NORMAL-BLK"), false);
		});
	});

	it("fails closed before forwarding when upstream blocker lookup fails or returns malformed payloads", async () => {
		const forwardedWrites: Array<Record<string, unknown>> = [];
		type Mode =
			| "blocker_get_fail"
			| "blocker_get_malformed"
			| "blocker_req_fail"
			| "blocker_req_malformed"
			| "show_fail"
			| "show_malformed";
		let mode: Mode = "blocker_get_fail";

		const normalRow = (id: unknown) => ({
			id,
			status: "doing",
			assigneeId: "worker-1",
			ownerSignal: "quiet",
			meta: {},
		});

		await withNdjsonMockProxy(
			"leaf-i4184-mock-",
			(req) => {
				if (req.op === "issue.get") {
					if (req.issueId === "I-DOWN") return { id: req.id, ok: true, data: normalRow(req.issueId) };
					if (mode === "blocker_get_fail") return { id: req.id, ok: false, error: { code: "INTERNAL_ERROR", message: "db busy" } };
					if (mode === "blocker_get_malformed") return { id: req.id, ok: true, data: "bad-payload" };
					return { id: req.id, ok: true, data: normalRow(req.issueId) };
				}
				if (req.op === "issue.request.list") {
					if (req.issueId === "I-DOWN") return { id: req.id, ok: true, data: [] };
					if (mode === "blocker_req_fail") return { id: req.id, ok: false, error: { code: "INTERNAL_ERROR", message: "req fail" } };
					if (mode === "blocker_req_malformed") return { id: req.id, ok: true, data: { invalid: true } };
					return { id: req.id, ok: true, data: [] };
				}
				if (req.op === "issue.show") {
					if (mode === "show_fail") return { id: req.id, ok: false, error: { code: "INTERNAL_ERROR", message: "show fail" } };
					if (mode === "show_malformed") return { id: req.id, ok: true, data: { blockers: [42] } };
					return { id: req.id, ok: true, data: { id: req.issueId, blockers: [{ id: "I-GATE" }] } };
				}
				forwardedWrites.push(req);
				return { id: req.id, ok: true, data: { seq: 1 } };
			},
			async ({ proxySock, audits }) => {
				const explicitRemovalPayloads: Array<Record<string, unknown>> = [
					{ op: "issue.dep.remove", issueId: "I-DOWN", blockedById: "I-GATE" },
					{ op: "issue.update", issue: { id: "I-DOWN" }, removeBlockers: ["I-GATE"] },
					{ op: "issue.update", issue: { id: "I-DOWN" }, removeBlockedBy: ["I-GATE"] },
					{ op: "issue.update", issue: { id: "I-DOWN" }, blockedBy: [] },
				];

				for (const [testMode, expectedReason] of [
					["blocker_get_fail", "kernel_authz_check_failed"],
					["blocker_get_malformed", "kernel_authz_check_failed"],
					["blocker_req_fail", "kernel_authz_check_failed"],
					["blocker_req_malformed", "kernel_authz_check_failed"],
				] as const) {
					mode = testMode;
					for (const [idx, payload] of explicitRemovalPayloads.entries()) {
						audits.length = 0;
						const resp = await sendProxyRpc(proxySock, { id: `${testMode}-${idx}`, ...payload });
						assert.equal(resp.ok, false, `mode=${testMode} payload=${JSON.stringify(payload)} must be denied`);
						assert.equal((resp.error as { code?: string })?.code, "PERMISSION_DENIED");
						assert.equal(audits.at(-1)?.reason, expectedReason);
					}
				}

				for (const testMode of ["show_fail", "show_malformed"] as const) {
					mode = testMode;
					audits.length = 0;
					const resp = await sendProxyRpc(proxySock, {
						id: `${testMode}-blockedBy`,
						op: "issue.update",
						issue: { id: "I-DOWN" },
						blockedBy: [],
					});
					assert.equal(resp.ok, false, `mode=${testMode} blockedBy replacement must fail-closed`);
					assert.equal((resp.error as { code?: string })?.code, "PERMISSION_DENIED");
					assert.equal(audits.at(-1)?.reason, "kernel_authz_check_failed");
				}

				for (const [idx, badPayload] of [
					{ op: "issue.update", issue: { id: "I-DOWN" }, removeBlockers: "I-GATE" },
					{ op: "issue.update", issue: { id: "I-DOWN" }, removeBlockers: [""] },
					{ op: "issue.update", issue: { id: "I-DOWN" }, removeBlockedBy: [123] },
					{ op: "issue.update", issue: { id: "I-DOWN" }, blockedBy: null },
				].entries()) {
					const resp = await sendProxyRpc(proxySock, { id: `bad-params-${idx}`, ...badPayload });
					assert.equal(resp.ok, false);
					assert.equal((resp.error as { code?: string })?.code, "INVALID_PARAMS");
				}

				assert.deepEqual(forwardedWrites, [], "no denied or malformed blocker removal may ever reach upstream kernel");
			},
		);
	});

	it("validates direct authorizeUpstreamIssueMutation behavior for meta.blockedBy and row-embedded blockedBy removals", async () => {
		const issues: Record<string, Record<string, unknown>> = {
			"I-DOWN-META": { id: "I-DOWN-META", status: "doing", assigneeId: "worker-1", ownerSignal: "quiet", meta: { blockedBy: ["I-GATE"] } },
			"I-DOWN-ROW": { id: "I-DOWN-ROW", status: "doing", assigneeId: "worker-1", ownerSignal: "quiet", blockedBy: ["I-GATE", "I-NORMAL"], meta: {} },
			"I-GATE": { id: "I-GATE", status: "todo", ownerExposedAt: 1, ownerSignal: "quiet", meta: {} },
			"I-NORMAL": { id: "I-NORMAL", status: "doing", assigneeId: "worker-1", ownerSignal: "quiet", meta: {} },
		};

		const calls: Array<Record<string, unknown>> = [];
		const mockCall = async (payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
			calls.push(payload);
			if (payload.op === "issue.get") return { ok: true, data: issues[String(payload.issueId)] ?? null };
			if (payload.op === "issue.request.list") return { ok: true, data: [] };
			throw new Error(`unexpected op ${String(payload.op)}`);
		};

		const metaErr = await authorizeUpstreamIssueMutation(
			"issue.update",
			{ op: "issue.update", issue: { id: "I-DOWN-META", meta: {} } },
			"worker-1",
			mockCall,
		);
		assert.ok(metaErr);
		assert.equal(metaErr.code, "PERMISSION_DENIED");
		assert.equal(metaErr.reason, "owner_exposed_issue_forbidden");

		calls.length = 0;
		const keepGateErr = await authorizeUpstreamIssueMutation(
			"issue.update",
			{ op: "issue.update", issue: { id: "I-DOWN-ROW" }, blockedBy: ["I-GATE"] },
			"worker-1",
			mockCall,
		);
		assert.equal(keepGateErr, null);
		assert.equal(calls.some((c) => c.op === "issue.show"), false);

		const dropGateErr = await authorizeUpstreamIssueMutation(
			"issue.update",
			{ op: "issue.update", issue: { id: "I-DOWN-ROW" }, blockedBy: ["I-NORMAL"] },
			"worker-1",
			mockCall,
		);
		assert.ok(dropGateErr);
		assert.equal(dropGateErr.code, "PERMISSION_DENIED");
		assert.equal(dropGateErr.reason, "owner_exposed_issue_forbidden");
	});
});

describe("WorkerCapabilityProxy note unpin, root --actor note preservation, and actor query policy alignment", () => {
	it("unit: policy allows worker self-unpin, preserves root --actor targets on note ops, and aligns actor.get/status/ps/list guards", () => {
		assert.equal(TARGET_ACTOR_ID_OPS.has("note.pin"), true);
		assert.equal(TARGET_ACTOR_ID_OPS.has("note.unpin"), true);

		const workerIdentity = { actorId: "worker-1", actorKind: "worker", parentId: "proj-1", projectId: "proj-1" };
		const rootIdentity = { actorId: "agent1", actorKind: "root", parentId: null, projectId: null };

		const workerUnpin = sanitizeWorkerKernelRequest({ op: "note.unpin", noteId: "note-self", actorId: "agent1" }, workerIdentity);
		assert.equal(workerUnpin.ok, true);
		if (workerUnpin.ok) assert.equal(workerUnpin.sanitized.actorId, "worker-1");

		const rootCreateForWorker = sanitizeWorkerKernelRequest(
			{ op: "note.create", note: { actorId: "worker-1", content: "root note for worker", systemPin: true, scope: "actor:worker-1", pinnedBy: "agent1" } },
			rootIdentity,
			ROOT_ALLOWED_KERNEL_OPS,
		);
		assert.equal(rootCreateForWorker.ok, true);
		if (rootCreateForWorker.ok) {
			const note = rootCreateForWorker.sanitized.note as Record<string, unknown>;
			assert.equal(note.actorId, "worker-1");
			assert.equal(note.pinnedBy, "agent1");
		}

		const rootCreateFallback = sanitizeWorkerKernelRequest(
			{ op: "note.create", note: { content: "root own note" } },
			rootIdentity,
			ROOT_ALLOWED_KERNEL_OPS,
		);
		assert.equal(rootCreateFallback.ok, true);
		if (rootCreateFallback.ok) {
			const note = rootCreateFallback.sanitized.note as Record<string, unknown>;
			assert.equal(note.actorId, "agent1");
			assert.equal("pinnedBy" in note, false);
		}

		for (const [req, expectedActor] of [
			[{ op: "note.pin", noteId: "note-1", actorId: "worker-1", scope: "actor:worker-1" }, "worker-1"],
			[{ op: "note.pin", noteId: "note-1", scope: "global" }, "agent1"],
			[{ op: "note.unpin", noteId: "note-1", actorId: "worker-1" }, "worker-1"],
			[{ op: "note.unpin", noteId: "note-1" }, "agent1"],
		] as const) {
			const res = sanitizeWorkerKernelRequest(req, rootIdentity, ROOT_ALLOWED_KERNEL_OPS);
			assert.equal(res.ok, true);
			if (res.ok) assert.equal(res.sanitized.actorId, expectedActor);
		}

		for (const req of [
			{ op: "actor.get", actorId: "worker-2" },
			{ op: "actor.status", targetActorId: "worker-2" },
			{ op: "actor.ps", targetActorId: "worker-2" },
			{ op: "actor.ps", filter: { projectFilter: "proj-2" } },
			{ op: "actor.list", targetActorId: "worker-2" },
			{ op: "actor.list", filter: { projectId: "proj-2" } },
			{ op: "actor.list", filter: { parentId: "proj-2" } },
		]) {
			const denied = sanitizeWorkerKernelRequest(req, workerIdentity);
			assert.equal(denied.ok, false, `expected worker to be denied ${JSON.stringify(req)}`);
			if (!denied.ok) {
				assert.equal(denied.code, "PERMISSION_DENIED");
				assert.equal(denied.reason, "target_actor_forbidden");
			}
		}

		for (const req of [
			{ op: "actor.get", actorId: "proj-1" },
			{ op: "actor.status" },
			{ op: "actor.status", targetActorId: "worker-1" },
			{ op: "actor.status", targetActorId: "proj-1" },
			{ op: "actor.status", targetActorId: "root" },
			{ op: "actor.ps", filter: { projectFilter: "proj-1" } },
			{ op: "actor.list", filter: { parentId: "proj-1" } },
		]) {
			const allowed = sanitizeWorkerKernelRequest(req, workerIdentity);
			assert.equal(allowed.ok, true, `expected worker to be allowed ${JSON.stringify(req)}`);
		}

		const rawPsResp = {
			id: "1",
			ok: true,
			data: {
				actors: [{ id: "worker-2" }, { id: "worker-1" }, { id: "proj-1" }, { id: "proj-2" }],
			},
		};
		const filteredWorkerPs = filterWorkerActorQueryResponse("actor.ps", rawPsResp, workerIdentity, 1);
		assert.deepEqual(((filteredWorkerPs.data as { actors: Array<{ id: string }> }).actors).map((a) => a.id), ["worker-1"]);

		const unfilteredRootPs = filterWorkerActorQueryResponse("actor.ps", rawPsResp, rootIdentity);
		assert.equal((unfilteredRootPs.data as { actors: unknown[] }).actors.length, 4);
	});

	it("e2e: worker self-pins & self-unpins while foreign unpin is denied; root --actor note ops keep target; actor.list/ps/status enforce isolation", async () => {
		await withKernelProxyHarness(
			{ prefix: "leaf-i4157-e2e-", tracesDir: true, kernelOptions: { groupCommitMs: 2, sandboxMode: "local" } },
			async ({ tmp, db, admin, addProxy }) => {
				const rootEp = await addProxy("root-proxy", {
					actorId: "agent1",
					actorKind: "root",
					parentId: null,
					projectId: null,
					allowedOps: ROOT_ALLOWED_KERNEL_OPS,
				});
				const w1Ep = await addProxy("worker1-proxy", {
					actorId: "worker-1",
					actorKind: "worker",
					parentId: "proj-1",
					projectId: "proj-1",
					allowedOps: WORKER_ALLOWED_KERNEL_OPS,
				});
				const w2Ep = await addProxy("worker2-proxy", {
					actorId: "worker-2",
					actorKind: "worker",
					parentId: "agent1",
					projectId: null,
					allowedOps: WORKER_ALLOWED_KERNEL_OPS,
				});
				const rootClient = rootEp.client;
				const worker1Client = w1Ep.client;
				const worker2Client = w2Ep.client;

				await admin.request({ op: "actor.upsert", actor: { id: "agent1", kind: "root", name: "Master", status: "idle", workDir: tmp } });
				const now = Date.now();
				db.raw
					.prepare(
						`INSERT INTO actors (id, kind, name, parent_id, project_id, status, work_dir, updated_at)
						VALUES ('proj-1', 'worker', 'Project 1', 'agent1', 'proj-1', 'idle', ?, ?),
						       ('proj-2', 'worker', 'Project 2', 'agent1', 'proj-2', 'idle', ?, ?)`,
					)
					.run(tmp, now - 5_000, tmp, now - 4_000);
				for (const actor of [
					{ id: "worker-1", kind: "worker", name: "Worker 1", parentId: "proj-1", projectId: "proj-1", status: "idle", workDir: tmp },
					{ id: "worker-2", kind: "worker", name: "Worker 2", parentId: "agent1", projectId: null, status: "idle", workDir: tmp },
					{ id: "worker-other", kind: "worker", name: "Worker Other", parentId: "proj-2", projectId: "proj-2", status: "idle", workDir: tmp },
				]) {
					await admin.request({ op: "actor.upsert", actor });
				}

				const selfSysPin = await worker1Client.request<{ id: string; systemPin: boolean; scope: string }>({
					op: "note.create",
					note: { id: "note-w1-self-syspin", content: "Worker 1 temporary self-pinned rule", systemPin: true, scope: "actor:worker-1" },
				});
				assert.equal(selfSysPin.id, "note-w1-self-syspin");
				assert.equal(selfSysPin.systemPin, true);
				assert.equal(selfSysPin.scope, "actor:worker-1");

				const selfUnpinRes = await worker1Client.request<{ unpinned: boolean; id: string; source: string }>({
					op: "note.unpin",
					noteId: "note-w1-self-syspin",
					reason: "done with task",
				});
				assert.equal(selfUnpinRes.unpinned, true);
				assert.equal(selfUnpinRes.id, "note-w1-self-syspin");
				assert.equal(selfUnpinRes.source, "note");

				const w1Plain = await worker1Client.request<{ id: string }>({
					op: "note.create",
					note: { id: "note-w1-promoted", content: "Worker 1 promoted note" },
				});
				const w1Pin = await worker1Client.request<{ id: string; scope: string; pinnedBy: string }>({ op: "note.pin", noteId: w1Plain.id });
				assert.equal(w1Pin.scope, "actor:worker-1");
				assert.equal(w1Pin.pinnedBy, "worker-1");
				const w1UnpinPromoted = await worker1Client.request<{ unpinned: boolean; id: string }>({ op: "note.unpin", noteId: w1Plain.id });
				assert.equal(w1UnpinPromoted.unpinned, true);

				await rootClient.request({
					op: "note.create",
					note: { id: "note-global-root", actorId: "agent1", content: "Global root rule", systemPin: true, scope: "global" },
				});
				await worker2Client.request({
					op: "note.create",
					note: { id: "note-w2-pin", content: "Worker 2 private pin", systemPin: true, scope: "actor:worker-2" },
				});

				for (const [noteId, spoofActor] of [
					["note-global-root", "agent1"],
					["note-w2-pin", "worker-2"],
				] as const) {
					await assert.rejects(
						() => worker1Client.request({ op: "note.unpin", noteId, actorId: spoofActor }),
						/Forbidden|FORBIDDEN/i,
						`worker-1 must be denied unpinning foreign note ${noteId}`,
					);
					const row = db.raw.prepare("SELECT meta FROM messages_meta WHERE id = ?").get(noteId) as { meta: string };
					assert.equal((JSON.parse(row.meta) as { systemPin?: boolean }).systemPin, true);
				}

				const rootFrictionForW1 = await rootClient.request<{ id: string }>({
					op: "note.create",
					note: { id: "note-root-for-w1", actorId: "worker-1", content: "[harness-friction:sandbox] delegated note on worker-1", attachToView: false },
				});
				assert.equal(rootFrictionForW1.id, "note-root-for-w1");
				const frictionRow = db.raw.prepare("SELECT actor_id FROM messages_meta WHERE id = ?").get("note-root-for-w1") as { actor_id: string };
				assert.equal(frictionRow.actor_id, "worker-1");

				const rootPinForW1 = await rootClient.request<{ id: string; scope: string; pinnedBy: string }>({
					op: "note.pin",
					noteId: "note-root-for-w1",
					actorId: "worker-1",
					scope: "actor:worker-1",
				});
				assert.equal(rootPinForW1.scope, "actor:worker-1");
				assert.equal(rootPinForW1.pinnedBy, "worker-1");

				const rootUnpinForW1 = await rootClient.request<{ unpinned: boolean; id: string }>({
					op: "note.unpin",
					noteId: "note-root-for-w1",
					actorId: "worker-1",
				});
				assert.equal(rootUnpinForW1.unpinned, true);
				const unpinnedRow = db.raw.prepare("SELECT actor_id, meta FROM messages_meta WHERE id = ?").get("note-root-for-w1") as { actor_id: string; meta: string };
				assert.equal(unpinnedRow.actor_id, "worker-1");
				assert.equal((JSON.parse(unpinnedRow.meta) as { unpinnedBy?: string }).unpinnedBy, "worker-1");

				await rootClient.request({
					op: "note.create",
					note: { id: "note-root-audited-w1", actorId: "worker-1", pinnedBy: "agent1", content: "Root-authored pin on worker-1", systemPin: true, scope: "actor:worker-1" },
				});
				const auditedRow = db.raw.prepare("SELECT actor_id, meta FROM messages_meta WHERE id = ?").get("note-root-audited-w1") as { actor_id: string; meta: string };
				assert.equal(auditedRow.actor_id, "worker-1");
				assert.equal((JSON.parse(auditedRow.meta) as { pinnedBy?: string }).pinnedBy, "agent1");
				await assert.rejects(() => worker1Client.request({ op: "note.unpin", noteId: "note-root-audited-w1" }), /Forbidden|FORBIDDEN/i);
				const rootFallbackUnpin = await rootClient.request<{ unpinned: boolean }>({ op: "note.unpin", noteId: "note-root-audited-w1" });
				assert.equal(rootFallbackUnpin.unpinned, true);
				const afterRootUnpin = db.raw.prepare("SELECT meta FROM messages_meta WHERE id = ?").get("note-root-audited-w1") as { meta: string };
				assert.equal((JSON.parse(afterRootUnpin.meta) as { unpinnedBy?: string }).unpinnedBy, "agent1");
				assert.ok(rootEp.audits.length > 0 && rootEp.audits.every((e) => e.actorId === "agent1"));

				for (const forbiddenTarget of ["worker-2", "proj-2", "worker-other"]) {
					await assert.rejects(() => worker1Client.request({ op: "actor.get", actorId: forbiddenTarget }), /PERMISSION_DENIED/);
					await assert.rejects(() => worker1Client.request({ op: "actor.status", targetActorId: forbiddenTarget }), /PERMISSION_DENIED/);
					await assert.rejects(() => worker1Client.request({ op: "actor.ps", targetActorId: forbiddenTarget }), /PERMISSION_DENIED/);
				}
				await assert.rejects(() => worker1Client.request({ op: "actor.ps", filter: { projectFilter: "proj-2" } }), /PERMISSION_DENIED/);
				await assert.rejects(() => worker1Client.request({ op: "actor.list", filter: { projectId: "proj-2" } }), /PERMISSION_DENIED/);
				assert.ok(w1Ep.audits.some((e) => e.op === "actor.status" && !e.allowed && e.reason === "target_actor_forbidden"));

				assert.equal((await worker1Client.request<{ actorId: string }>({ op: "actor.status" })).actorId, "worker-1");
				assert.equal((await worker1Client.request<{ actorId: string }>({ op: "actor.status", targetActorId: "proj-1" })).actorId, "proj-1");

				const w1List = await worker1Client.request<{ actors: Array<{ id: string }> }>({ op: "actor.list" });
				assert.deepEqual(w1List.actors.map((a) => a.id).sort(), ["proj-1", "worker-1"]);

				const w1Ps = await worker1Client.request<{
					actors: Array<{ id: string }>;
				}>({ op: "actor.ps", filter: { showAll: true } });
				assert.deepEqual(w1Ps.actors.map((a) => a.id).sort(), ["proj-1", "worker-1"]);

				db.raw.prepare("UPDATE actors SET updated_at = ? WHERE id IN ('worker-2', 'worker-other', 'proj-2')").run(Date.now() + 60_000);
				const w1PsLimit1 = await worker1Client.request<{ actors: Array<{ id: string }> }>({ op: "actor.ps", filter: { limit: 1 } });
				assert.equal(w1PsLimit1.actors.length, 1);
				assert.ok(["proj-1", "worker-1"].includes(w1PsLimit1.actors[0]!.id));

				const w2List = await worker2Client.request<{ actors: Array<{ id: string }> }>({ op: "actor.list" });
				assert.deepEqual(w2List.actors.map((a) => a.id).sort(), ["agent1", "worker-2"]);
				assert.equal((await worker2Client.request<{ actorId: string }>({ op: "actor.status", targetActorId: "agent1" })).actorId, "agent1");

				assert.equal((await rootClient.request<{ actorId: string }>({ op: "actor.status", targetActorId: "worker-other" })).actorId, "worker-other");
				const rootList = await rootClient.request<{ actors: Array<{ id: string }> }>({ op: "actor.list" });
				const rootListIds = new Set(rootList.actors.map((a) => a.id));
				for (const id of ["agent1", "proj-1", "proj-2", "worker-1", "worker-2", "worker-other"]) {
					assert.equal(rootListIds.has(id), true, `root actor.list must include ${id}`);
				}
				const rootPs = await rootClient.request<{ actors: Array<{ id: string }> }>({
					op: "actor.ps",
					filter: { showAll: true },
				});
				const rootPsIds = new Set(rootPs.actors.map((a) => a.id));
				for (const id of ["agent1", "proj-1", "proj-2", "worker-1", "worker-2", "worker-other"]) {
					assert.equal(rootPsIds.has(id), true, `root actor.ps must include ${id}`);
				}
			},
		);
	});

	it("applies parent resolution and worker scope to every preflight target", () => {
		const check = (target: string) =>
			sanitizeWorkerKernelRequest(
				{ op: "inbox.post", message: { targetActorId: "worker-1", preflightTargetActorIds: [target], kind: "message", payload: {} } },
				{ actorId: "worker-1", actorKind: "worker", parentId: "proj-1", projectId: "proj-1" },
			);
		const allowed = check("parent");
		assert.ok(allowed.ok);
		assert.deepEqual((allowed.sanitized.message as Record<string, unknown>).preflightTargetActorIds, ["proj-1"]);
		assert.equal(check("worker-2").ok, false);
	});
});
