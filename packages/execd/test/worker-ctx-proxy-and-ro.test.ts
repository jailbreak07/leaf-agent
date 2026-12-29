import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { IDLE_PSI_PATHS } from "../../../scripts/run-tests.mjs";
import { loadCtxEnv } from "../../cli/src/ctx/env.ts";
import { KernelClient, KernelServer, openKernelDb } from "../../kernel/src/index.ts";
import {
	createWorkerCapabilityProxy,
	DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS,
	ROOT_ALLOWED_KERNEL_OPS,
	sanitizeWorkerKernelRequest,
	WORKER_ALLOWED_KERNEL_OPS,
	type WorkerProxyAuditEvent,
} from "../src/capability/ctx-proxy.ts";
import { createExecdClient, ExecdClientError } from "../src/client.ts";
import { createExecdDaemon } from "../src/daemon.ts";
import {
	createSandboxDriver,
	type SandboxDriver,
	type SandboxExecRequest,
	type SandboxExecResult,
} from "../src/sandbox/driver.ts";
import {
	assertWithinWorktreeRoot,
	WriteScopeViolationError,
} from "../src/worktree/driver.ts";
import { sendProxyRpc } from "./helpers/proxy.ts";
import { makeTempDir } from "./helpers/tmp.ts";


describe("Track 1 [S1]: Worker Capability Proxy + true read-only containment", () => {
	it("enforces worker allowlist, pins actorId/parentId server-side, and rejects spoofing & privileged ops end-to-end", async () => {
		const tmp = makeTempDir("leaf-worker-proxy-");
		const dbPath = path.join(tmp, "state.db");
		const kernelSock = path.join(tmp, "kernel.sock");
		const proxySock = path.join(tmp, "worker-proxy.sock");

		const db = openKernelDb(dbPath);
		const kernel = new KernelServer(db, {
			socketPath: kernelSock,
			sandboxMode: "local",
		});
		await kernel.start();

		const auditEvents: WorkerProxyAuditEvent[] = [];
		const proxy = createWorkerCapabilityProxy({
			upstreamSocketPath: kernelSock,
			socketPath: proxySock,
			actorId: "worker-42",
			parentId: "project-7",
			projectId: "project-7",
			onAudit: (ev) => auditEvents.push(ev),
		});
		await proxy.start();

		const adminClient = new KernelClient(kernelSock);
		const workerClient = new KernelClient(proxySock);
		await adminClient.connect();
		await workerClient.connect();

		try {
			// Seed root, parent worker, and child worker actor directly via admin kernel socket
			await adminClient.request({
				op: "actor.upsert",
				actor: { id: "root", kind: "root", name: "Root", budgetCents: -1 },
			});
			await adminClient.request({
				op: "actor.upsert",
				actor: { id: "project-7", kind: "worker", name: "Lead 7", parentId: "root", budgetCents: 1000 },
			});
			await adminClient.request({
				op: "actor.upsert",
				actor: { id: "worker-42", kind: "worker", name: "Worker 42", parentId: "project-7", budgetCents: 100 },
			});

			// 1. Allowed inbox.post with spoofed senderId="user", by="root", targetActorId="parent"
			const postRes = await workerClient.request<{ inboxSeq: number }>({
				op: "inbox.post",
				message: {
					targetActorId: "parent",
					senderId: "user", // spoof attempt!
					kind: "message",
					payload: { text: "progress update", senderId: "root", by: "user" },
				},
			});
			assert.ok(postRes.inboxSeq > 0);
			const inboxRow = db.raw
				.prepare("SELECT target_actor_id, sender_id, payload FROM inbox WHERE seq = ?")
				.get(postRes.inboxSeq) as { target_actor_id: string; sender_id: string; payload: string };
			assert.equal(inboxRow.sender_id, "worker-42", "senderId must be server-side pinned to worker-42");
			assert.equal(inboxRow.target_actor_id, "project-7", 'target "parent" must resolve to pinned parentId');
			const parsedPayload = JSON.parse(inboxRow.payload) as Record<string, unknown>;
			assert.equal(parsedPayload.senderId, "worker-42");
			assert.equal(parsedPayload.by, "worker-42");

			// 2. Allowed note.create with spoofed actorId="root" -> pinned to worker-42
			const noteRes = await workerClient.request<{ id: string }>({
				op: "note.create",
				note: { actorId: "root", content: "worker note" },
			});
			const noteRow = db.raw
				.prepare("SELECT actor_id FROM messages_meta WHERE id = ?")
				.get(noteRes.id) as { actor_id: string };
			assert.equal(noteRow.actor_id, "worker-42");

			// 3. Allowed wait.register with spoofed actorId="root" -> pinned to worker-42
			const waitRes = await workerClient.request<{ id: string }>({
				op: "wait.register",
				wait: { actorId: "root", waitKind: "until", untilAt: Date.now() + 60_000 },
			});
			const waitRow = db.raw
				.prepare("SELECT actor_id FROM actor_waits WHERE id = ?")
				.get(waitRes.id) as { actor_id: string };
			assert.equal(waitRow.actor_id, "worker-42");

			// 4. Allowed issue.create for non-user assignee succeeds
			const okIssue = await workerClient.request<{ id: string; num: number }>({
				op: "issue.create",
				issue: { title: "Worker subtask", assigneeId: "worker-42", projectId: "project-7" },
			});
			assert.ok(okIssue.id);

			const isPermissionDenied = (err: unknown): boolean =>
				err instanceof Error &&
				(err as { code?: string }).code === "PERMISSION_DENIED" &&
				/PERMISSION_DENIED/.test(err.message);

			// 5. Forbidden: actor.upsert (budget/kind escalation) -> PERMISSION_DENIED
			await assert.rejects(
				() =>
					workerClient.request({
						op: "actor.upsert",
						actor: { id: "worker-42", kind: "root", name: "pwn", budgetCents: -1 },
					}),
				isPermissionDenied,
			);
			const workerActor = db.raw
				.prepare("SELECT kind, budget_cents FROM actors WHERE id = 'worker-42'")
				.get() as { kind: string; budget_cents: number };
			assert.equal(workerActor.kind, "worker");
			assert.equal(workerActor.budget_cents, 100);

			// 6. Forbidden: actor.kill -> PERMISSION_DENIED
			await assert.rejects(
				() => workerClient.request({ op: "actor.kill", actorId: "root" }),
				/PERMISSION_DENIED/,
			);
			const rootActor = db.raw
				.prepare("SELECT status FROM actors WHERE id = 'root'")
				.get() as { status: string };
			assert.notEqual(rootActor.status, "killed");

			// 8. Forbidden: memory.set -> PERMISSION_DENIED
			await assert.rejects(
				() =>
					workerClient.request({
						op: "memory.set",
						memory: { topic: "poison", content: "injected" },
					}),
				/PERMISSION_DENIED/,
			);

			// 9. Forbidden: issue.create with assigneeId="user" (or assignee="USER") -> PERMISSION_DENIED
			await assert.rejects(
				() =>
					workerClient.request({
						op: "issue.create",
						issue: { title: "Escalate to owner", assigneeId: "user" },
					}),
				/PERMISSION_DENIED/,
			);
			const rawAssigneeCheck = sanitizeWorkerKernelRequest(
				{
					id: "x1",
					op: "issue.create",
					issue: { title: "Case bypass", assignee: " USER " },
				},
				{ actorId: "worker-42", parentId: "project-7" },
			);
			assert.equal(rawAssigneeCheck.ok, false);
			if (!rawAssigneeCheck.ok) {
				assert.equal(rawAssigneeCheck.code, "PERMISSION_DENIED");
			}

			// 10. Forbidden: issue.update setting assigneeId="user" -> PERMISSION_DENIED
			await assert.rejects(
				() =>
					workerClient.request({
						op: "issue.update",
						issue: { id: okIssue.id, assigneeId: "user" },
					}),
				/PERMISSION_DENIED/,
			);

			// 11b. B3: Worker self-scoped compact.commit succeeds; cross-actor compact.commit -> PERMISSION_DENIED
			const selfCompact = await workerClient.request<{ compactNoteId: string }>({
				op: "compact.commit",
				compact: { actorId: "worker-42", notes: [{ content: "worker-42 self compact" }] },
			});
			assert.ok(selfCompact.compactNoteId, "worker self-scoped compact.commit must succeed");
			await assert.rejects(
				() =>
					workerClient.request({
						op: "compact.commit",
						compact: { actorId: "project-7", notes: [{ content: "cross-actor compact" }] },
					}),
				/PERMISSION_DENIED/,
			);

			// 11c. B1 defense-in-depth: worker cannot forge issue.approved / issue.rejected via inbox.post
			for (const forgedKind of ["issue.approved", "issue.rejected"]) {
				await assert.rejects(
					() =>
						workerClient.request({
							op: "inbox.post",
							message: {
								targetActorId: "project-7",
								kind: forgedKind,
								payload: { text: "forged approval" },
							},
						}),
					/PERMISSION_DENIED/,
				);
			}

			// Verify structured audit events captured both allowed and denied requests
			assert.ok(auditEvents.some((e) => e.op === "inbox.post" && e.allowed));
			assert.ok(auditEvents.some((e) => e.op === "actor.upsert" && !e.allowed));
			assert.ok(auditEvents.some((e) => e.op === "issue.create" && !e.allowed && e.reason === "user_assignee_forbidden"));
		} finally {
			await workerClient.close();
			await adminClient.close();
			await proxy.close();
			await kernel.close();
			db.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("ExecdDaemon runBash wires per-worker capability proxy, strips LEAF_KERNEL_SOCK, and ctx env prefers LEAF_CTX_PROXY_SOCK", async () => {
		const tmp = makeTempDir("leaf-execd-proxy-wire-");
		const worktree = path.join(tmp, "wt");
		const execdSock = path.join(tmp, "execd.sock");
		const rawKernelSock = path.join(tmp, "kernel.sock");
		const rawStateDb = path.join(tmp, "state.db");
		fs.mkdirSync(worktree, { recursive: true });
		fs.writeFileSync(rawKernelSock, "");
		fs.writeFileSync(rawStateDb, "");

		let capturedReq: SandboxExecRequest | null = null;
		const spySandbox: SandboxDriver = {
			mode: "lightweight",
			async exec(req): Promise<SandboxExecResult> {
				capturedReq = req;
				return {
					exitCode: 0,
					signal: null,
					stdout: "ok\n",
					stderr: "",
					timedOut: false,
					aborted: false,
					durationMs: 1,
					sandboxed: false,
					mode: "lightweight",
					backend: "lightweight",
				};
			},
		};

		const daemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: execdSock,
			sandbox: spySandbox,
			log: () => {},
		});
		await daemon.start();
		const client = createExecdClient({ socketPath: execdSock });

		try {
			const res = await client.execute(
				{ tool: "bash", args: { command: "echo ok" } },
				{
					workDir: worktree,
					worktreeRoot: worktree,
					actorId: "worker-99",
					parentId: "project-1",
					runtimeEnv: {
						LEAF_KERNEL_SOCK: rawKernelSock,
						LEAF_STATE_DB: rawStateDb,
					},
				},
			);
			assert.equal(res.isError, false);
			assert.ok(capturedReq !== null);

			const req = capturedReq as SandboxExecRequest;
			const proxySock = req.env?.LEAF_CTX_PROXY_SOCK;
			assert.ok(typeof proxySock === "string" && proxySock.length > 0, "LEAF_CTX_PROXY_SOCK must be set");
			assert.equal(req.env?.LEAF_KERNEL_SOCK, undefined, "raw LEAF_KERNEL_SOCK must NOT be exposed to worker");

			// Verify loadCtxEnv in packages/cli/src/ctx/env.ts prefers LEAF_CTX_PROXY_SOCK
			const ctxEnv = loadCtxEnv(
				{
					LEAF_CTX_PROXY_SOCK: proxySock,
					LEAF_KERNEL_SOCK: rawKernelSock,
					LEAF_ACTOR_ID: "worker-99",
				},
				worktree,
			);
			assert.equal(ctxEnv.socketPath, path.resolve(worktree, proxySock));

			// Proxy socket must be cleaned up after bash completes
			assert.equal(fs.existsSync(proxySock), false, "ephemeral proxy socket must be unlinked on completion");
		} finally {
			await client.close();
			await daemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("writeScope: [] decouples read containment from write containment", async () => {
		const tmp = makeTempDir("leaf-ro-containment-");
		const roDir = path.join(tmp, "ro-wt");
		const outsideDir = path.join(tmp, "outside");
		const execdSock = path.join(tmp, "execd.sock");
		fs.mkdirSync(roDir, { recursive: true });
		fs.mkdirSync(outsideDir, { recursive: true });
		fs.writeFileSync(path.join(roDir, "README.md"), "read-only content\n");
		fs.chmodSync(roDir, 0o555);

		try {
			// 1. assertWithinWorktreeRoot allows valid paths and blocks escapes
			const okPath = assertWithinWorktreeRoot(roDir, "README.md");
			assert.equal(okPath, path.join(fs.realpathSync(roDir), "README.md"));
			assert.throws(() => assertWithinWorktreeRoot(roDir, "../outside"), WriteScopeViolationError);
			assert.throws(() => assertWithinWorktreeRoot(roDir, "bad\0path"), WriteScopeViolationError);

			// 2. LightweightSandboxDriver.exec with writeScope: [] succeeds inside worktreeRoot and rejects escape
			const driver = createSandboxDriver({ mode: "lightweight", env: { PATH: process.env.PATH } });
			const roExec = await driver.exec({
				command: "cat README.md",
				cwd: roDir,
				policy: { worktreeRoot: roDir, writeScope: [] },
			});
			assert.equal(roExec.exitCode, 0);
			assert.equal(roExec.stdout.trim(), "read-only content");

			await assert.rejects(
				() =>
					driver.exec({
						command: "pwd",
						cwd: outsideDir,
						policy: { worktreeRoot: roDir, writeScope: [] },
					}),
				WriteScopeViolationError,
			);

			// 4. ExecdDaemon allows read & bash on 0555 worktreeRoot when writeScope: [] (and rejects write/edit)
			const daemon = createExecdDaemon({
				admissionOptions: IDLE_PSI_PATHS,
				socketPath: execdSock,
				sandboxMode: "local",
				log: () => {},
			});
			await daemon.start();
			const client = createExecdClient({ socketPath: execdSock });

			try {
				const readRes = await client.execute(
					{ tool: "read", args: { path: "README.md" } },
					{ workDir: roDir, worktreeRoot: roDir, writeScope: [], actorId: "ro-worker" },
				);
				assert.equal(readRes.isError, false);
				assert.equal(readRes.text.trim(), "read-only content");

				const bashRes = await client.execute(
					{ tool: "bash", args: { command: "cat README.md" } },
					{ workDir: roDir, worktreeRoot: roDir, writeScope: [], actorId: "ro-worker" },
				);
				assert.equal(bashRes.isError, false);
				assert.equal(bashRes.text.trim(), "read-only content");

				const blankScopeRead = await client.execute(
					{ tool: "read", args: { path: "README.md" } },
					{ workDir: roDir, worktreeRoot: roDir, writeScope: ["", "  "], actorId: "ro-worker" },
				);
				assert.equal(blankScopeRead.text.trim(), "read-only content");

				// write & edit are rejected with WORKTREE_REJECTED when writeScope is []
				await assert.rejects(
					() =>
						client.execute(
							{ tool: "write", args: { path: "nope.txt", content: "x" } },
							{ workDir: roDir, worktreeRoot: roDir, writeScope: [], actorId: "ro-worker" },
						),
					(err: unknown) => err instanceof ExecdClientError && err.code === "WORKTREE_REJECTED",
				);
				await assert.rejects(
					() =>
						client.execute(
							{ tool: "edit", args: { path: "README.md", edits: [{ oldText: "read", newText: "write" }] } },
							{ workDir: roDir, worktreeRoot: roDir, writeScope: [], actorId: "ro-worker" },
						),
					(err: unknown) => err instanceof ExecdClientError && err.code === "WORKTREE_REJECTED",
				);
			} finally {
				await client.close();
				await daemon.close();
			}
		} finally {
			fs.chmodSync(roDir, 0o755);
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

it("root proxy allows management ops and keeps actor.hold/resume targets", () => {
	const identity = { actorId: "agent1", actorKind: "root", parentId: null, projectId: "agent208" };
	const hold = sanitizeWorkerKernelRequest(
		{ op: "actor.hold", actorId: "agent208", reason: "manual" },
		identity,
		ROOT_ALLOWED_KERNEL_OPS,
	);
	assert.equal(hold.ok, true);
	assert.equal(hold.ok && hold.sanitized.actorId, "agent208", "target actorId must not be pinned to caller");
	const spawn = sanitizeWorkerKernelRequest(
		{ op: "actor.upsert", actor: { goal: "x" } },
		identity,
		ROOT_ALLOWED_KERNEL_OPS,
	);
	assert.equal(spawn.ok, true);
	const denied = sanitizeWorkerKernelRequest({ op: "actor.hold", actorId: "agent208" }, identity);
	assert.equal(denied.ok, false);
});

it("ctx-proxy enforces worker scope boundary on note.create(systemPin) and note.pin without crashing", () => {
	const workerId = { actorId: "worker-1", actorKind: "worker", parentId: "proj-1", projectId: "proj-1" };
	const spoofedDreamId = { actorId: "dream-proj-1-c3", actorKind: "worker", parentId: "proj-1", projectId: "proj-1" };
	const dreamId = { actorId: "dream-proj-1-c3", actorKind: "worker", parentId: "proj-1", projectId: "proj-1", isDreamWorker: true, capabilities: ["dream:pin"] };
	const projectId = { actorId: "proj-1", actorKind: "project", parentId: "root", projectId: "proj-1" };

	// Ordinary worker blocked from global systemPin & note.pin outside actor:worker-1
	const wGlobalCreate = sanitizeWorkerKernelRequest(
		{ op: "note.create", note: { actorId: "root", content: "inject", systemPin: true, scope: "global" } },
		workerId,
	);
	assert.equal(wGlobalCreate.ok, false);
	if (!wGlobalCreate.ok) assert.equal(wGlobalCreate.reason, "worker_pin_scope_denied");

	// Spoofed dream-* prefix WITHOUT server-verified capability is also DENIED
	const spoofCreate = sanitizeWorkerKernelRequest(
		{ op: "note.create", note: { actorId: "proj-1", content: "spoofed", systemPin: true, scope: "project:proj-1" } },
		spoofedDreamId,
	);
	assert.equal(spoofCreate.ok, false);
	if (!spoofCreate.ok) assert.equal(spoofCreate.reason, "worker_pin_scope_denied");

	const wSelfCreate = sanitizeWorkerKernelRequest(
		{ op: "note.create", note: { actorId: "root", pinnedBy: "root", content: "self", systemPin: true, scope: "actor:worker-1" } },
		workerId,
	);
	assert.equal(wSelfCreate.ok, true);
	if (wSelfCreate.ok) {
		const note = wSelfCreate.sanitized.note as Record<string, unknown>;
		assert.equal(note.actorId, "worker-1");
		assert.equal(note.pinnedBy, "worker-1");
	}

	const wGlobalPin = sanitizeWorkerKernelRequest(
		{ op: "note.pin", noteId: "note-1", actorId: "root", scope: "global" },
		workerId,
	);
	assert.equal(wGlobalPin.ok, false);
	if (!wGlobalPin.ok) assert.equal(wGlobalPin.reason, "worker_pin_scope_denied");

	// Dream worker forwarded for kernel-side parent-subtree DB verification, with actorId pinned to caller
	const dCreate = sanitizeWorkerKernelRequest(
		{ op: "note.create", note: { actorId: "proj-1", content: "distilled", systemPin: true, scope: "project:proj-1" } },
		dreamId,
	);
	assert.equal(dCreate.ok, true);
	const dPin = sanitizeWorkerKernelRequest(
		{ op: "note.pin", noteId: "note-2", actorId: "proj-1", scope: "project:proj-1" },
		dreamId,
	);
	assert.equal(dPin.ok, true);
	if (dPin.ok) assert.equal(dPin.sanitized.actorId, "dream-proj-1-c3");

	// Retired legacy project actor is downgraded to worker least privilege and denied global pin scope
	const pPin = sanitizeWorkerKernelRequest(
		{ op: "note.pin", noteId: "note-3", actorId: "proj-1", scope: "global" },
		projectId,
		ROOT_ALLOWED_KERNEL_OPS,
	);
	assert.equal(pPin.ok, false);
	if (!pPin.ok) assert.equal(pPin.reason, "worker_pin_scope_denied");

	// Root actor allowed to pin global scope through proxy
	const rootPin = sanitizeWorkerKernelRequest(
		{ op: "note.pin", noteId: "note-3", actorId: "root", scope: "global" },
		{ actorId: "root", actorKind: "root", parentId: null, projectId: null },
		ROOT_ALLOWED_KERNEL_OPS,
	);
	assert.equal(rootPin.ok, true);
});

it("[NB5]: WorkerCapabilityProxy catches throwing mintRootToken callback and returns INTERNAL_ERROR without hanging or forwarding", async () => {
	const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-proxy-nb5-"));
	const upstreamSock = path.join(tmp, "upstream.sock");
	const proxySock = path.join(tmp, "proxy.sock");
	const receivedOps: string[] = [];

	const upstream = net.createServer((socket) => {
		let buf = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			buf += chunk;
			let nl = buf.indexOf("\n");
			while (nl !== -1) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (line) {
					const req = JSON.parse(line) as { id: string; op: string };
					receivedOps.push(req.op);
					socket.write(`${JSON.stringify({ id: req.id, ok: true, data: { op: req.op } })}\n`);
				}
				nl = buf.indexOf("\n");
			}
		});
	});
	await new Promise<void>((resolve) => upstream.listen(upstreamSock, resolve));

	const auditEvents: Array<{ op: string; allowed: boolean; reason?: string }> = [];
	const proxy = createWorkerCapabilityProxy({
		upstreamSocketPath: upstreamSock,
		socketPath: proxySock,
		actorId: "agent1",
		actorKind: "root",
		parentId: null,
		projectId: null,
		allowedOps: ROOT_ALLOWED_KERNEL_OPS,
		mintRootToken: () => {
			throw new Error("simulated mintRootToken failure");
		},
		onAudit: (ev) => auditEvents.push({ op: ev.op, allowed: ev.allowed, reason: ev.reason }),
	});

	const sendRpc = (payload: Record<string, unknown>) =>
		new Promise<Record<string, unknown>>((resolve, reject) => {
			const c = net.createConnection(proxySock);
			let buf = "";
			c.once("error", reject);
			c.once("connect", () => c.write(`${JSON.stringify(payload)}\n`));
			c.on("data", (chunk) => {
				buf += chunk.toString("utf8");
				const idx = buf.indexOf("\n");
				if (idx !== -1) {
					c.destroy();
					resolve(JSON.parse(buf.slice(0, idx)) as Record<string, unknown>);
				}
			});
		});

	try {
		await proxy.start();
		const errResp = await sendRpc({ id: "req-mint-err", op: "policy.set", patch: {} });
		assert.equal(errResp.ok, false);
		assert.equal((errResp.error as { code?: string })?.code, "INTERNAL_ERROR");
		assert.match(String((errResp.error as { message?: string })?.message ?? ""), /simulated mintRootToken failure/);
		assert.deepEqual(receivedOps, [], "upstream must NOT receive policy.set when mintRootToken throws");
		assert.ok(
			auditEvents.some((e) => e.op === "policy.set" && !e.allowed && e.reason === "root_token_mint_failed"),
			`expected audit root_token_mint_failed, got ${JSON.stringify(auditEvents)}`,
		);

		// Subsequent non-root op on the same proxy still works cleanly
		const okResp = await sendRpc({ id: "req-ok", op: "ping" });
		assert.equal(okResp.ok, true);
		assert.deepEqual(receivedOps, ["ping"]);
	} finally {
		await proxy.close();
		await new Promise<void>((resolve) => upstream.close(() => resolve()));
		await fsp.rm(tmp, { recursive: true, force: true });
	}
});

// --- Consolidated from r2-execd-safety-fixes.test.ts ---
it("4. ctx-proxy allows inbox.drain and unconditionally pins ownerActorId to identity.actorId", async () => {
	assert.equal(WORKER_ALLOWED_KERNEL_OPS.has("inbox.drain"), true, "inbox.drain must be in WORKER_ALLOWED_KERNEL_OPS");

	const identity = { actorId: "worker-77", parentId: "project-1" };

	// Spoofed ownerActorId must be unconditionally overwritten
	const spoofed = sanitizeWorkerKernelRequest(
		{ id: "r1", op: "inbox.drain", seqs: [10, 11], ownerActorId: "root" },
		identity,
	);
	assert.equal(spoofed.ok, true);
	if (spoofed.ok) {
		assert.equal(spoofed.sanitized.ownerActorId, "worker-77");
		assert.deepEqual(spoofed.sanitized.seqs, [10, 11]);
	}

	// Missing ownerActorId must be injected
	const missing = sanitizeWorkerKernelRequest(
		{ id: "r2", op: "inbox.drain", seqs: [12] },
		identity,
	);
	assert.equal(missing.ok, true);
	if (missing.ok) {
		assert.equal(missing.sanitized.ownerActorId, "worker-77");
	}

	// End-to-end proxy forwarding check with mock upstream kernel socket
	const tmp = makeTempDir("leaf-r2-ctx-proxy-drain-");
	const upstreamSock = path.join(tmp, "kernel.sock");
	const proxySock = path.join(tmp, "proxy.sock");
	const receivedByUpstream: Record<string, unknown>[] = [];

	const upstreamServer = net.createServer((sock) => {
		sock.setEncoding("utf8");
		let buf = "";
		sock.on("data", (chunk: string) => {
			buf += chunk;
			let idx = buf.indexOf("\n");
			while (idx !== -1) {
				const line = buf.slice(0, idx).trim();
				buf = buf.slice(idx + 1);
				if (line) {
					const req = JSON.parse(line) as Record<string, unknown>;
					receivedByUpstream.push(req);
					sock.write(`${JSON.stringify({ id: req.id, ok: true, result: { drained: 1 } })}\n`);
				}
				idx = buf.indexOf("\n");
			}
		});
	});

	await new Promise<void>((resolve) => upstreamServer.listen(upstreamSock, resolve));
	const proxy = createWorkerCapabilityProxy({
		upstreamSocketPath: upstreamSock,
		socketPath: proxySock,
		actorId: "worker-77",
		parentId: "project-1",
	});

	try {
		await proxy.start();
		const resp = await sendProxyRpc(proxySock, {
			id: "drain-1",
			op: "inbox.drain",
			seqs: [42],
			ownerActorId: "victim-actor",
		});
		assert.equal(resp.ok, true);
		assert.equal(receivedByUpstream.length, 1);
		assert.equal(receivedByUpstream[0]!.op, "inbox.drain");
		assert.equal(receivedByUpstream[0]!.ownerActorId, "worker-77");
		assert.deepEqual(receivedByUpstream[0]!.seqs, [42]);

		const drain = { id: "drain-2", op: "inbox.drain", seqs: [43] };
		const denied = async (fields = {}) => {
			const response = await sendProxyRpc(proxySock, { ...drain, ...fields });
			assert.equal(response.ok, false);
			assert.equal((response.error as { code: string }).code, "TURN_NOT_OWNED");
		};
		proxy.setExecutionLease(null);
		await denied();
		proxy.setExecutionLease({ turnId: "first" });
		await denied();
		proxy.setExecutionLease({ turnId: "second", leaseEpoch: 2 });
		await denied({ turnId: "first", leaseEpoch: 2 });
		await denied({ turnId: "second", leaseEpoch: 1 });
		assert.equal(receivedByUpstream.length, 1);
		assert.equal((await sendProxyRpc(proxySock, drain)).ok, true);
		assert.equal(receivedByUpstream[1]!.turnId, "second");
		assert.equal(receivedByUpstream[1]!.leaseEpoch, 2);
		proxy.setExecutionLease(null);
		await denied({ turnId: "second", leaseEpoch: 2 });
		assert.equal(receivedByUpstream.length, 2);
	} finally {
		await proxy.close();
		await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
		await fsp.rm(tmp, { recursive: true, force: true });
	}
});

describe("WorkerCapabilityProxy lazy pooled upstream UDS connection, concurrent multiplexing & auto-reconnect", () => {
	it("lazily opens 1 upstream UDS socket, multiplexes concurrent duplicate client requestIds out-of-order, closes on idle TTL, and auto-reconnects", async () => {
		assert.equal(DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS, 30_000);
		const tmpDir = makeTempDir("leaf-ctx-pool-");
		const upstreamSock = path.join(tmpDir, "upstream-kernel.sock");
		const proxySock = path.join(tmpDir, "worker-proxy.sock");

		let acceptedConnections = 0;
		const activeUpstreamSockets = new Set<net.Socket>();

		const upstreamServer = net.createServer((sock) => {
			acceptedConnections += 1;
			activeUpstreamSockets.add(sock);
			sock.on("close", () => activeUpstreamSockets.delete(sock));
			sock.setEncoding("utf8");
			let buf = "";
			sock.on("data", (chunk: string) => {
				buf += chunk;
				let idx = buf.indexOf("\n");
				while (idx !== -1) {
					const line = buf.slice(0, idx).trim();
					buf = buf.slice(idx + 1);
					if (line) {
						const req = JSON.parse(line) as {
							id: string;
							op: string;
							waitId?: string;
							note?: { content?: string };
						};
						if (req.op === "wait.get") {
							sock.write(
								`${JSON.stringify({ id: req.id, ok: true, data: { id: req.waitId, actorId: "worker-pool-1" } })}\n`,
							);
						} else if (req.op === "wait.cancel") {
							sock.write(`${JSON.stringify({ id: req.id, ok: true, data: { cancelled: true } })}\n`);
						} else if (req.op === "note.create") {
							const content = req.note?.content ?? "";
							// Reply out-of-order so req #0 finishes AFTER req #3
							const delayMs = content === "msg-0" ? 35 : content === "msg-1" ? 20 : 5;
							setTimeout(() => {
								if (!sock.destroyed) {
									sock.write(
										`${JSON.stringify({ id: req.id, ok: true, data: { echoedContent: content } })}\n`,
									);
								}
							}, delayMs);
						} else {
							sock.write(`${JSON.stringify({ id: req.id, ok: true, data: { op: req.op, wireId: req.id } })}\n`);
						}
					}
					idx = buf.indexOf("\n");
				}
			});
		});

		await new Promise<void>((resolve, reject) => {
			upstreamServer.once("error", reject);
			upstreamServer.listen(upstreamSock, () => resolve());
		});

		const proxy = createWorkerCapabilityProxy({
			upstreamSocketPath: upstreamSock,
			socketPath: proxySock,
			actorId: "worker-pool-1",
			parentId: "agent1",
			actorKind: "worker",
			upstreamIdleTimeoutMs: 80,
		});
		await proxy.start();

		try {
			// 1. Lazy: 0 upstream connections before first forwarded RPC
			assert.equal(acceptedConnections, 0);
			assert.equal(proxy.upstreamConnectionCount, 0);

			// 2. 4 concurrent clients ALL sending duplicate `id: "r1"` plus a one-hop `wait.cancel`
			const concurrentResults = await Promise.all([
				...Array.from({ length: 4 }, (_, i) =>
					sendProxyRpc(proxySock, {
						id: "r1",
						op: "note.create",
						note: { content: `msg-${i}` },
					}),
				),
				sendProxyRpc(proxySock, {
					id: "r1",
					op: "wait.cancel",
					waitId: "wait-owned-1",
				}),
			]);

			for (let i = 0; i < 4; i += 1) {
				const resp = concurrentResults[i]!;
				assert.equal(resp.id, "r1", "original client request id must be preserved even under wireId collision");
				assert.equal(resp.ok, true);
				assert.deepEqual(resp.data, { echoedContent: `msg-${i}` });
			}
			assert.equal(concurrentResults[4]!.id, "r1");
			assert.equal(concurrentResults[4]!.ok, true);
			assert.deepEqual(concurrentResults[4]!.data, { cancelled: true });

			// All 6 upstream RPC round-trips shared a SINGLE pooled UDS connection!
			assert.equal(acceptedConnections, 1);
			assert.equal(proxy.upstreamConnectionCount, 1);
			assert.equal(activeUpstreamSockets.size, 1);

			// 3. Verbatim wireId preserved when there is no concurrent ID collision
			const singleResp = await sendProxyRpc(proxySock, {
				id: "verbatim-req-42",
				op: "actor.get",
				actorId: "worker-pool-1",
			});
			assert.equal(singleResp.ok, true);
			assert.deepEqual(singleResp.data, { op: "actor.get", wireId: "verbatim-req-42" });
			assert.equal(acceptedConnections, 1);

			// 4. Idle timeout closes pooled upstream socket automatically
			for (let i = 0; i < 20 && activeUpstreamSockets.size > 0; i += 1) {
				await new Promise((r) => setTimeout(r, 20));
			}
			assert.equal(activeUpstreamSockets.size, 0, "pooled upstream UDS socket must close after idle TTL");

			// 5. Subsequent RPC transparently reconnects; abrupt server-side disconnect also auto-reconnects
			const afterIdle = await sendProxyRpc(proxySock, {
				id: "after-idle",
				op: "actor.get",
				actorId: "worker-pool-1",
			});
			assert.equal(afterIdle.ok, true);
			assert.equal(acceptedConnections, 2);

			for (const s of activeUpstreamSockets) {
				s.destroy();
			}
			for (let i = 0; i < 20 && activeUpstreamSockets.size > 0; i += 1) {
				await new Promise((r) => setTimeout(r, 10));
			}

			const afterDisconnect = await sendProxyRpc(proxySock, {
				id: "after-drop",
				op: "actor.get",
				actorId: "worker-pool-1",
			});
			assert.equal(afterDisconnect.ok, true);
			assert.equal(acceptedConnections, 3);
		} finally {
			await proxy.close();
			for (const s of activeUpstreamSockets) {
				try { s.destroy(); } catch { /* ignore */ }
			}
			await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});
});
