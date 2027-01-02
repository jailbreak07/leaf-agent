import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { IDLE_PSI_ENV } from "../../../scripts/run-tests.mjs";
import { KernelClient, KernelServer, mintRootToken, openKernelDb } from "../../kernel/src/index.ts";
import { createAdmissionController } from "../src/admission/psi-cgroup.ts";
import { createExecdClient, ExecdClientError } from "../src/client.ts";
import { createExecdDaemon } from "../src/daemon.ts";
import {
	BackgroundTaskError,
	BoundedOutputBuffer,
	DEFAULT_BG_NOTIFY_COORDINATOR_MS,
	DEFAULT_BG_NOTIFY_WORKER_MS,
	registerDelegateProvider,
	resolveMultiHopEscalationTargets,
	sanitizeCallId,
	sanitizeWorkerKernelRequest,
	unregisterDelegateProvider,
	type BackgroundTaskInboxMessage,
} from "../src/index.ts";

import { spawnBackgroundableProcess } from "../src/sandbox/background-process.ts";
import {
	applyAuthorizedTaskExtension,
	type InternalBackgroundTask,
} from "../src/tools/background-authz.ts";
import { resolveRoRootTmpBase } from "./helpers/ro-root-tmpdir.ts";
import { makeTempDir, makeTempDirAsync } from "./helpers/tmp.ts";
import { isPidAlive } from "./helpers/async.ts";

// Preserve the test runner’s CPU admission setting in otherwise isolated daemon environments.
const daemonEnv = { PATH: process.env.PATH, ...IDLE_PSI_ENV };



async function waitForCondition<T>(
	fn: () => T | Promise<T>,
	pred: (val: T) => boolean,
	timeoutMs = 6_000,
	intervalMs = 30,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let last!: T;
	while (Date.now() < deadline) {
		last = await fn();
		if (pred(last)) return last;
		await new Promise((r) => setTimeout(r, intervalMs));
	}
	last = await fn();
	return last;
}

describe("Stage 2 Slice 3: Bash Wait-Timeout Backgrounding & Overdue Watchdog", { concurrency: 4 }, () => {
	it("promotes timed-out bash under real Linux bwrap strict sandbox, keeps ctxProxy & worktree ref alive, and posts bg_task.exit wakeup", async (t) => {
		const roRootBase = resolveRoRootTmpBase({ maxPathLength: 64 });
		if (!roRootBase) {
			t.skip("No writable non-/tmp, non-/dev host directory available for real Linux bwrap test (/var/tmp is read-only)");
			return;
		}
		const base = makeTempDir("leaf-i2528-bwrap-", roRootBase);
		const worktree = path.join(base, "wt");
		fs.mkdirSync(worktree, { recursive: true });
		const dbPath = path.join(base, "state.db");
		const kernelSock = path.join(base, "kernel.sock");
		const execdSock = path.join(base, "execd.sock");

		const db = openKernelDb(dbPath);
		const kernel = new KernelServer(db, { socketPath: kernelSock, execdSockPath: execdSock, groupCommitMs: 2 });
		const kClient = new KernelClient(kernelSock);
		const notifications: BackgroundTaskInboxMessage[] = [];
		const daemon = createExecdDaemon({
			socketPath: execdSock,
			sandboxMode: "strict",
			env: { ...daemonEnv, LEAF_DATA_DIR: base, LEAF_KERNEL_SOCK: kernelSock, LEAF_STATE_DB: dbPath },
			backgroundTaskOptions: {
				onNotification: (msg) => {
					notifications.push(msg);
				},
			},
			log: () => {},
		});
		const client = createExecdClient({ socketPath: execdSock });

		try {
			await kernel.start();
			await kClient.connect();
			await kClient.request({
				op: "actor.upsert",
				actor: { id: "root", kind: "root", name: "Master", status: "idle", workDir: worktree },
			});
			await kClient.request({
				op: "actor.upsert",
				actor: {
					id: "worker-bwrap-1",
					kind: "worker",
					name: "Worker1",
					parentId: "root",
					status: "idle",
					workDir: worktree,
				},
			});
			await daemon.start();

			// Verify worker uses strict bwrap on Linux
			if (process.platform === "linux") {
				assert.equal(daemon.workerSandbox.mode, "strict");
				assert.equal(daemon.workerSandbox.backend, "bwrap");
			}

			// Script emits initial line, sleeps past foreground timeoutMs (150ms), then queries LEAF_CTX_PROXY_SOCK
			// AFTER foreground execute() has returned (proving ctxProxy was NOT closed in runBash finally!),
			// writes a file in worktree, and exits 0.
			const proxyProbeJs = [
				"const net = require('node:net');",
				"const sock = net.createConnection(process.env.LEAF_CTX_PROXY_SOCK);",
				"sock.setEncoding('utf8');",
				"sock.on('connect', () => sock.write(JSON.stringify({ id: 'p1', op: 'ping' }) + '\\n'));",
				"sock.on('data', (d) => { const m = JSON.parse(d.trim().split('\\n')[0]); console.log('PROXY_AFTER_DETACH=' + Boolean(m.ok)); sock.destroy(); });",
				"sock.on('error', (e) => { console.log('PROXY_ERR=' + e.message); process.exit(2); });",
			].join(" ");

			const cmd = [
				"echo PHASE1_STARTED",
				"sleep 0.45",
				`${JSON.stringify(process.execPath)} -e ${JSON.stringify(proxyProbeJs)}`,
				`printf 'done-payload' > ${JSON.stringify(path.join(worktree, "bg-out.txt"))}`,
				"echo PHASE2_FINISHED",
			].join(" && ");

			const res = await client.execute(
				{ callId: "c-bg-1", tool: "bash", args: { command: cmd, timeoutMs: 120 } },
				{
					workDir: worktree,
					worktreeRoot: worktree,
					writeScope: ["."],
					actorId: "worker-bwrap-1",
					actorKind: "worker",
					parentId: "root",
					runtimeEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", LEAF_STATE_DB: dbPath },
				},
			);

			assert.equal(res.isError, false, `Expected non-error background promotion, got: ${res.text}`);
			assert.equal(res.backgrounded, true);
			assert.equal(res.exitCode, undefined);
			assert.ok(res.taskId && /^bg_[0-9a-f]{12}$/.test(res.taskId), `Unexpected taskId: ${res.taskId}`);
			// Check the 3 mandatory facts in tool output:
			assert.match(res.text, /STILL RUNNING in background/i);
			assert.match(res.text, new RegExp(res.taskId!));
			assert.match(res.text, /ctx show/);
			assert.match(res.text, /ctx wait extend/);
			assert.match(res.text, /ctx cancel/);
			assert.match(res.text, /bg_task\.exit/);

			const taskId = res.taskId!;

			// Worktree ref-count MUST remain held while background task is running!
			const realWt = fs.realpathSync(worktree);
			assert.equal(
				daemon.getActiveWorkDirs().includes(realWt),
				true,
				"Expected worktreeRoot ref-count to stay active while background process runs",
			);

			const runningStatus = await client.bgStatus({
				taskId,
				callerActorId: "worker-bwrap-1",
				callerActorKind: "worker",
			});
			assert.equal(runningStatus.status, "running");
			assert.equal(runningStatus.actorId, "worker-bwrap-1");
			assert.ok(typeof runningStatus.pid === "number" && runningStatus.pid > 0);

			// Wait for background task to exit naturally
			const finalStatus = await waitForCondition(
				() => client.bgStatus({ taskId, callerActorId: "worker-bwrap-1", callerActorKind: "worker" }),
				(s) => s.status === "exited",
				6_000,
			);
			assert.equal(finalStatus.status, "exited");
			assert.equal(finalStatus.exitCode, 0);
			assert.match(finalStatus.stdoutTail, /PROXY_AFTER_DETACH=true/);
			assert.match(finalStatus.stdoutTail, /PHASE2_FINISHED/);
			assert.equal(fs.readFileSync(path.join(worktree, "bg-out.txt"), "utf8"), "done-payload");

			// Worktree ref-count MUST be released once background process exits!
			assert.deepEqual(daemon.getActiveWorkDirs(), []);

			// Kernel inbox for worker-bwrap-1 MUST contain the bg_task.exit wakeup!
			const inboxRows = await waitForCondition(
				() =>
					db.raw
						.prepare("SELECT sender_id, kind, read_urgency, payload FROM inbox WHERE target_actor_id = ?")
						.all("worker-bwrap-1") as Array<{
						sender_id: string;
						kind: string;
						read_urgency: string;
						payload: string;
					}>,
				(rows) => rows.some((r) => r.kind === "bg_task.exit"),
				3_000,
			);
			const exitRow = inboxRows.find((r) => r.kind === "bg_task.exit");
			assert.ok(exitRow, "Expected bg_task.exit message in Kernel inbox");
			assert.equal(exitRow!.read_urgency, "now");
			const exitPayload = JSON.parse(exitRow!.payload) as Record<string, unknown>;
			assert.equal(exitPayload.taskId, taskId);
			assert.equal(exitPayload.exitCode, 0);
			assert.match(String(exitPayload.stdoutTail), /PHASE2_FINISHED/);
			await waitForCondition(
				async () => notifications.some((n) => n.kind === "bg_task.exit" && n.payload.taskId === taskId),
				(ok) => ok === true,
				3_000,
			);
		} finally {
			await client.close();
			await daemon.close();
			await kClient.close();
			await kernel.close();
			db.close();
			await fsp.rm(base, { recursive: true, force: true });
		}
	});

	it("escalates bg_task.exit wakeup to parentId ?? root when owning worker is already terminal", async () => {
		const base = makeTempDir("leaf-i2528-exit-escalate-");
		const worktree = path.join(base, "wt");
		fs.mkdirSync(worktree, { recursive: true });
		const dbPath = path.join(base, "state.db");
		const kernelSock = path.join(base, "kernel.sock");
		const execdSock = path.join(base, "execd.sock");

		const db = openKernelDb(dbPath);
		const kernel = new KernelServer(db, { socketPath: kernelSock, groupCommitMs: 2 });
		const kClient = new KernelClient(kernelSock);
		const daemon = createExecdDaemon({
			socketPath: execdSock,
			sandboxMode: "local",
			env: { ...daemonEnv, LEAF_KERNEL_SOCK: kernelSock, LEAF_STATE_DB: dbPath },
			log: () => {},
		});
		const client = createExecdClient({ socketPath: execdSock });

		try {
			await kernel.start();
			await kClient.connect();
			await kClient.request({
				op: "actor.upsert",
				actor: { id: "root", kind: "root", name: "Master", status: "idle", workDir: worktree },
			});
			await kClient.request({
				op: "actor.upsert",
				actor: { id: "lead-1", kind: "worker", name: "Lead1", parentId: "root", status: "idle", workDir: worktree },
			});
			await kClient.request({
				op: "actor.upsert",
				actor: {
					id: "worker-ephemeral",
					kind: "worker",
					name: "EphemeralWorker",
					parentId: "lead-1",
					status: "running",
					workDir: worktree,
				},
			});
			await daemon.start();

			const res = await client.execute(
				{ callId: "c-esc", tool: "bash", args: { command: "sleep 0.35 && echo LATE_FINISH", timeoutMs: 80 } },
				{
					workDir: worktree,
					worktreeRoot: worktree,
					actorId: "worker-ephemeral",
					actorKind: "worker",
					parentId: "lead-1",
				},
			);
			assert.equal(res.backgrounded, true);

			// Transition worker to terminal `closed` BEFORE its background command exits
			await kClient.request({
				op: "actor.patch",
				actorId: "worker-ephemeral",
				patch: { status: "closed" },
			});

			const parentInbox = await waitForCondition(
				() =>
					db.raw
						.prepare("SELECT kind, payload FROM inbox WHERE target_actor_id = ?")
						.all("lead-1") as Array<{ kind: string; payload: string }>,
				(rows) => rows.some((r) => r.kind === "bg_task.exit"),
				4_000,
			);
			const escalated = parentInbox.find((r) => r.kind === "bg_task.exit");
			assert.ok(escalated, "Expected bg_task.exit to escalate to lead-1 when worker is closed");
			const payload = JSON.parse(escalated!.payload) as Record<string, unknown>;
			assert.equal(payload.taskId, res.taskId);
			assert.equal(payload.escalated, true);
			assert.equal(payload.escalatedFrom, "worker-ephemeral");
			assert.match(String(payload.stdoutTail), /LATE_FINISH/);
		} finally {
			await client.close();
			await daemon.close();
			await kClient.close();
			await kernel.close();
			db.close();
			await fsp.rm(base, { recursive: true, force: true });
		}
	});

	it("killOnTimeout: true, killActor(actorId), and daemon.close reap process trees (0 leaked PIDs) & release refs", async () => {
		const base = makeTempDir("leaf-i2528-teardown-");
		const worktree = path.join(base, "wt");
		fs.mkdirSync(worktree, { recursive: true });
		const execdSock = path.join(base, "execd.sock");

		const daemon = createExecdDaemon({
			socketPath: execdSock,
			sandboxMode: "local",
			env: { ...daemonEnv, LEAF_DATA_DIR: base },
			log: () => {},
		});
		const client = createExecdClient({ socketPath: execdSock });

		try {
			await daemon.start();

			// 1. Explicit killOnTimeout: true terminates on timeout without promoting to background
			const pidFile1 = path.join(worktree, "kot.pid");
			const kotRes = await client.execute(
				{
					callId: "c-kot",
					tool: "bash",
					args: {
						command: `echo $$ > ${JSON.stringify(pidFile1)} && exec sleep 30`,
						timeoutMs: 100,
						killOnTimeout: true,
					},
				},
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-kot", actorKind: "worker" },
			);
			assert.equal(kotRes.isError, true);
			assert.equal(kotRes.backgrounded, undefined);
			assert.match(kotRes.text, /timed out after 100ms/);
			const kotPid = Number(fs.readFileSync(pidFile1, "utf8").trim());
			await waitForCondition(() => isPidAlive(kotPid), (alive) => !alive, 3_000);
			assert.equal(isPidAlive(kotPid), false, "killOnTimeout: true must reap timed-out process");
			assert.equal(daemon.backgroundTasks.activeCount(), 0);
			assert.deepEqual(daemon.getActiveWorkDirs(), []);

			// 2. killActor(actorId) reaps all background tasks owned by that actor
			const bg1 = await client.execute(
				{ callId: "c-ka", tool: "bash", args: { command: "sleep 30", timeoutMs: 80 } },
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-doomed", actorKind: "worker" },
			);
			assert.equal(bg1.backgrounded, true);
			const st1 = await client.bgStatus({
				taskId: bg1.taskId!,
				callerActorId: "root",
				callerActorKind: "root",
			});
			assert.ok(st1.pid && isPidAlive(st1.pid));
			assert.equal(daemon.getActiveWorkDirs().length, 1);

			const killRes = await client.killActor("worker-doomed", "test_kill_actor");
			assert.equal(killRes.cancelled, true);
			assert.deepEqual(killRes.killedTaskIds, [bg1.taskId]);
			await waitForCondition(() => isPidAlive(st1.pid), (alive) => !alive, 3_000);
			assert.equal(isPidAlive(st1.pid), false, "killActor must reap background PID");
			const st1After = await client.bgStatus({
				taskId: bg1.taskId!,
				callerActorId: "root",
				callerActorKind: "root",
			});
			assert.equal(st1After.status, "killed");
			assert.deepEqual(daemon.getActiveWorkDirs(), []);

			// 3. daemon.close() reaps all surviving background tasks across all actors
			const bg2 = await client.execute(
				{ callId: "c-dc", tool: "bash", args: { command: "sleep 30", timeoutMs: 80 } },
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-close", actorKind: "worker" },
			);
			assert.equal(bg2.backgrounded, true);
			const st2 = await client.bgStatus({
				taskId: bg2.taskId!,
				callerActorId: "root",
				callerActorKind: "root",
			});
			assert.ok(st2.pid && isPidAlive(st2.pid));

			await client.close();
			await daemon.close();
			await waitForCondition(() => isPidAlive(st2.pid), (alive) => !alive, 3_000);
			assert.equal(isPidAlive(st2.pid), false, "daemon.close() must reap all background PIDs");
			assert.deepEqual(daemon.getActiveWorkDirs(), []);
		} finally {
			await client.close().catch(() => {});
			await daemon.close().catch(() => {});
			await fsp.rm(base, { recursive: true, force: true });
		}
	});

	it("releases foreground bashAdmission slot & preserves cgroup on backgrounding, enforces pool capacity, and bounds ring buffer memory", async () => {
		// 1. BoundedOutputBuffer UTF-8 + CJK + memory cap verification
		const ring = new BoundedOutputBuffer(4_096);
		const prefix = "HEAD_MARKER:后台任务开始\n";
		ring.append(Buffer.from(prefix, "utf8"));
		const spamLine = "滚滚长江东逝水-0123456789-abcdefghijklmnopqrstuvwxyz\n";
		for (let i = 0; i < 400; i += 1) {
			ring.append(Buffer.from(`${i}:${spamLine}`, "utf8"));
		}
		ring.append(Buffer.from("FINAL_TAIL_MARKER:完成\n", "utf8"));
		assert.equal(ring.truncated, true);
		assert.ok(ring.totalBytes > 20_000);
		const snap = ring.readSnapshot();
		assert.match(snap, /^HEAD_MARKER:后台任务开始/);
		assert.match(snap, /\.\.\.\[omitted \d+ bytes\]\.\.\./);
		assert.match(snap, /FINAL_TAIL_MARKER:完成\n$/);
		assert.equal(snap.includes("\uFFFD"), false, "Must never slice mid-UTF8 CJK sequence");
		assert.ok(Buffer.byteLength(snap, "utf8") <= 4_300);

		// 2. bashAdmission maxConcurrency=1 + synthetic cgroupRoot + maxPerActor=2 capacity rejection
		const base = makeTempDir("leaf-i2528-adm-");
		const worktree = path.join(base, "wt");
		const cgRoot = path.join(base, "cgroups");
		const psiCpu = path.join(base, "psi-cpu");
		const psiMem = path.join(base, "psi-mem");
		fs.mkdirSync(worktree, { recursive: true });
		fs.mkdirSync(cgRoot, { recursive: true });
		fs.writeFileSync(psiCpu, "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n");
		fs.writeFileSync(psiMem, "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n");
		const execdSock = path.join(base, "execd.sock");

		const bashAdmission = createAdmissionController({
			platform: "linux",
			maxConcurrency: 1,
			dataDir: base,
			psiCpuPath: psiCpu,
			psiMemoryPath: psiMem,
			cgroupRoot: cgRoot,
			stateFilePath: path.join(base, "bash-cg.json"),
		});
		const daemon = createExecdDaemon({
			socketPath: execdSock,
			sandboxMode: "local",
			bashAdmission,
			backgroundTaskOptions: { maxPerActor: 2, maxTotal: 4 },
			env: { ...daemonEnv, LEAF_DATA_DIR: base },
			log: () => {},
		});
		const client = createExecdClient({ socketPath: execdSock });

		try {
			await daemon.start();

			// Background task #1 with maxConcurrency=1
			const bg1 = await client.execute(
				{ callId: "slot1", tool: "bash", args: { command: "sleep 10", timeoutMs: 70 } },
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-pool", actorKind: "worker" },
			);
			assert.equal(bg1.backgrounded, true);
			const st1 = await client.bgStatus({
				taskId: bg1.taskId!,
				callerActorId: "root",
				callerActorKind: "root",
			});
			assert.equal(isPidAlive(st1.pid), true, "Cgroup detach must NOT kill backgrounded process!");
			assert.equal(bashAdmission.status().activeCount, 0, "Foreground bashAdmission concurrency slot must be freed");
			// Cgroup directory for slot1 must still exist while bg1 runs!
			const cgDirsWhileRunning = fs.readdirSync(cgRoot);
			assert.equal(cgDirsWhileRunning.length, 1, "Detached cgroup directory must persist while background task runs");

			// Immediate foreground short bash call REUSING THE SAME callId ("slot1") must succeed despite maxConcurrency=1
			// AND must NEVER collide with or kill bg1's detached cgroup!
			const fastFg = await client.execute(
				{ callId: "slot1", tool: "bash", args: { command: "echo FAST_OK", timeoutMs: 2_000 } },
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-pool", actorKind: "worker" },
			);
			assert.equal(fastFg.isError, false);
			assert.equal(fastFg.text, "FAST_OK");
			assert.equal(isPidAlive(st1.pid), true, "Reusing callId across turns must NEVER kill detached background cgroup!");

			// Background task #2 fills actor pool (2/2)
			const bg2 = await client.execute(
				{ callId: "slot2", tool: "bash", args: { command: "sleep 10", timeoutMs: 70 } },
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-pool", actorKind: "worker" },
			);
			assert.equal(bg2.backgrounded, true);

			// 3rd timed-out task for same actor exceeds maxPerActor=2 -> gracefully terminated with clear capacity error!
			const pidFile3 = path.join(worktree, "overflow.pid");
			const bg3 = await client.execute(
				{
					callId: "slot3",
					tool: "bash",
					args: { command: `echo $$ > ${JSON.stringify(pidFile3)} && exec sleep 10`, timeoutMs: 80 },
				},
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-pool", actorKind: "worker" },
			);
			assert.equal(bg3.isError, true);
			assert.equal(bg3.backgrounded, undefined);
			assert.match(bg3.text, /reached max background tasks \(2\/2\)/);
			assert.match(bg3.text, /ctx ps --bg.*ctx cancel <taskId>/);
			assert.doesNotMatch(bg3.text, /ctx bg list|ctx bg kill/);
			const overflowPid = Number(fs.readFileSync(pidFile3, "utf8").trim());
			await waitForCondition(() => isPidAlive(overflowPid), (alive) => !alive, 2_000);
			assert.equal(isPidAlive(overflowPid), false);

			// Killing bg1 and bg2 cleans up detached cgroup directories!
			await client.bgKill({ taskId: bg1.taskId!, callerActorId: "root", callerActorKind: "root" });
			await client.bgKill({ taskId: bg2.taskId!, callerActorId: "root", callerActorKind: "root" });
			assert.deepEqual(fs.readdirSync(cgRoot), [], "Cgroups must be removed when background tasks exit");
		} finally {
			await client.close();
			await daemon.close();
			await fsp.rm(base, { recursive: true, force: true });
		}
	});

	it("differentiates coordinator vs worker notifyAfterMs, marks overdue WITHOUT killing, deduplicates alerts, escalates when worker is held/closed/idle, and supports extend & kill", async () => {
		const base = makeTempDir("leaf-i2529-watchdog-");
		const worktree = path.join(base, "wt");
		fs.mkdirSync(worktree, { recursive: true });
		const dbPath = path.join(base, "state.db");
		const kernelSock = path.join(base, "kernel.sock");
		const execdSock = path.join(base, "execd.sock");

		const db = openKernelDb(dbPath);
		const kernel = new KernelServer(db, { socketPath: kernelSock, groupCommitMs: 2 });
		const kClient = new KernelClient(kernelSock);
		const notifications: BackgroundTaskInboxMessage[] = [];
		const daemon = createExecdDaemon({
			socketPath: execdSock,
			sandboxMode: "local",
			env: { ...daemonEnv, LEAF_KERNEL_SOCK: kernelSock, LEAF_STATE_DB: dbPath },
			backgroundTaskOptions: {
				onNotification: (msg) => {
					notifications.push(msg);
				},
			},
			log: () => {},
		});
		const client = createExecdClient({ socketPath: execdSock });

		try {
			// Verify default attendance thresholds (15m root coordinator vs 5m worker; retired project maps to worker)
			assert.equal(daemon.backgroundTasks.resolveNotifyAfterMs("root"), DEFAULT_BG_NOTIFY_COORDINATOR_MS);
			assert.equal(daemon.backgroundTasks.resolveNotifyAfterMs("project"), DEFAULT_BG_NOTIFY_WORKER_MS);
			assert.equal(daemon.backgroundTasks.resolveNotifyAfterMs("worker"), DEFAULT_BG_NOTIFY_WORKER_MS);
			assert.equal(daemon.backgroundTasks.resolveNotifyAfterMs(null), DEFAULT_BG_NOTIFY_WORKER_MS);

			await kernel.start();
			await kClient.connect();
			await kClient.request({
				op: "actor.upsert",
				actor: { id: "root", kind: "root", name: "Master", status: "idle", workDir: worktree },
			});
			await kClient.request({
				op: "actor.upsert",
				actor: {
					id: "worker-idle-done",
					kind: "worker",
					name: "IdleFinishedWorker",
					parentId: "root",
					status: "idle", // Worker already finished its turn and stopped!
					workDir: worktree,
				},
			});
			await kClient.request({
				op: "actor.upsert",
				actor: {
					id: "worker-held",
					kind: "worker",
					name: "HeldWorker",
					parentId: "root",
					status: "held",
					workDir: worktree,
				},
			});
			await daemon.start();

			// 1. Spawn background task on idle-finished worker with short notifyAfterMs=120ms
			const bgIdle = await client.execute(
				{
					callId: "c-ov-1",
					tool: "bash",
					args: { command: "echo WORKING_STILL; sleep 30", timeoutMs: 60, notifyAfterMs: 120 },
				},
				{
					workDir: worktree,
					worktreeRoot: worktree,
					actorId: "worker-idle-done",
					actorKind: "worker",
					parentId: "root",
				},
			);
			assert.equal(bgIdle.backgrounded, true);
			const taskId = bgIdle.taskId!;

			// Wait for transition running -> overdue
			const overdueSnap = await waitForCondition(
				() => client.bgStatus({ taskId, callerActorId: "root", callerActorKind: "root" }),
				(s) => s.status === "overdue",
				3_000,
			);
			assert.equal(overdueSnap.status, "overdue");
			// ZERO SILENT KILL invariant: process MUST still be alive!
			assert.equal(isPidAlive(overdueSnap.pid), true, "Overdue soft-deadline watchdog MUST NOT kill the process!");

			// Wait for overdue notification delivery & verify deduplication + escalation to root coordinator!
			await waitForCondition(
				() => notifications.filter((n) => n.kind === "bg_task.overdue" && n.payload.taskId === taskId),
				(list) => list.some((n) => n.targetActorId === "root"),
				3_000,
			);
			await new Promise((r) => setTimeout(r, 120)); // Ensure no duplicate spam ticks fire
			const coordAlertsWindow0 = notifications.filter(
				(n) => n.kind === "bg_task.overdue" && n.payload.taskId === taskId && n.targetActorId === "root",
			);
			assert.equal(coordAlertsWindow0.length, 1, "Overdue alert must fire ONCE per deadline window (deduplicated)");
			assert.equal(coordAlertsWindow0[0]!.dedupKey, `bg_overdue:${taskId}:0`);
			assert.equal(coordAlertsWindow0[0]!.payload.escalated, true);
			assert.match(String(coordAlertsWindow0[0]!.payload.text), /ctx wait extend/);
			assert.match(String(coordAlertsWindow0[0]!.payload.text), /ctx cancel/);

			// 2. Extend deadline (`overdue -> running`) and verify renewalCount increments & re-notifies ONLY if new deadline expires
			const extended = await client.bgExtend({
				taskId,
				by: "160ms",
				callerActorId: "root",
				callerActorKind: "root",
			});
			assert.equal(extended.status, "running");
			assert.equal(extended.renewalCount, 1);
			assert.equal(isPidAlive(extended.pid), true);

			// Wait for second deadline window to expire -> fires bg_overdue:<taskId>:1
			await waitForCondition(
				() =>
					notifications.filter(
						(n) =>
							n.kind === "bg_task.overdue" &&
							n.payload.taskId === taskId &&
							n.targetActorId === "root" &&
							n.dedupKey === `bg_overdue:${taskId}:1`,
					),
				(list) => list.length === 1,
				3_000,
			);

			// 3. Held worker overdue escalates ONLY to root (not dead/held worker)
			const bgHeld = await client.execute(
				{
					callId: "c-ov-2",
					tool: "bash",
					args: { command: "sleep 30", timeoutMs: 60, notifyAfterMs: 100 },
				},
				{
					workDir: worktree,
					worktreeRoot: worktree,
					actorId: "worker-held",
					actorKind: "worker",
					parentId: "root",
				},
			);
			assert.equal(bgHeld.backgrounded, true);
			await waitForCondition(
				() => notifications.filter((n) => n.kind === "bg_task.overdue" && n.payload.taskId === bgHeld.taskId),
				(list) => list.length >= 1,
				3_000,
			);
			const heldAlerts = notifications.filter(
				(n) => n.kind === "bg_task.overdue" && n.payload.taskId === bgHeld.taskId,
			);
			assert.equal(heldAlerts.length, 1);
			assert.equal(heldAlerts[0]!.targetActorId, "root");
			assert.equal(heldAlerts[0]!.payload.escalatedFrom, "worker-held");

			// 4. Coordinator terminates both tasks cleanly via bg.kill
			const killed1 = await client.bgKill({
				taskId,
				callerActorId: "root",
				callerActorKind: "root",
			});
			assert.equal(killed1.status, "killed");
			assert.equal(isPidAlive(killed1.pid), false);

			const killed2 = await client.bgKill({
				taskId: bgHeld.taskId!,
				callerActorId: "root",
				callerActorKind: "root",
			});
			assert.equal(killed2.status, "killed");
			assert.equal(isPidAlive(killed2.pid), false);
		} finally {
			await client.close();
			await daemon.close();
			await kClient.close();
			await kernel.close();
			db.close();
			await fsp.rm(base, { recursive: true, force: true });
		}
	});

	it("Enforces strict privilege isolation: Worker A cannot view/extend/kill Worker B's task (PERMISSION_DENIED), while project/root Coordinator can", async () => {
		const base = makeTempDir("leaf-i2528-priv-");
		const worktree = path.join(base, "wt");
		fs.mkdirSync(worktree, { recursive: true });
		const execdSock = path.join(base, "execd.sock");

		const daemon = createExecdDaemon({
			socketPath: execdSock,
			sandboxMode: "local",
			env: { ...daemonEnv, LEAF_DATA_DIR: base },
			log: () => {},
		});
		const client = createExecdClient({ socketPath: execdSock });

		try {
			await daemon.start();

			const resA = await client.execute(
				{ callId: "ca", tool: "bash", args: { command: "sleep 30", timeoutMs: 60 } },
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-a", actorKind: "worker", parentId: "proj-1" },
			);
			const resRoot = await client.execute(
				{ callId: "cr", tool: "bash", args: { command: "sleep 30", timeoutMs: 60 } },
				{ workDir: worktree, worktreeRoot: worktree, actorId: "root", actorKind: "root" },
			);
			assert.equal(resA.backgrounded, true);
			assert.equal(resRoot.backgrounded, true);
			const taskA = resA.taskId!;
			const taskRoot = resRoot.taskId!;

			// Worker B listing its own tasks sees 0 tasks
			const listB = await client.bgList({ callerActorId: "worker-b", callerActorKind: "worker" });
			assert.deepEqual(listB.tasks, []);

			// Worker B trying to list Worker A's tasks, or status/extend/kill taskA -> PERMISSION_DENIED
			await assert.rejects(
				() => client.bgList({ callerActorId: "worker-b", callerActorKind: "worker", actorId: "worker-a" }),
				(err: unknown) => err instanceof ExecdClientError && err.code === "PERMISSION_DENIED",
			);
			await assert.rejects(
				() => client.bgStatus({ taskId: taskA, callerActorId: "worker-b", callerActorKind: "worker" }),
				(err: unknown) => err instanceof ExecdClientError && err.code === "PERMISSION_DENIED",
			);
			await assert.rejects(
				() => client.bgExtend({ taskId: taskA, by: "10m", callerActorId: "worker-b", callerActorKind: "worker" }),
				(err: unknown) => err instanceof ExecdClientError && err.code === "PERMISSION_DENIED",
			);
			await assert.rejects(
				() => client.bgKill({ taskId: taskA, callerActorId: "worker-b", callerActorKind: "worker" }),
				(err: unknown) => err instanceof ExecdClientError && err.code === "PERMISSION_DENIED",
			);

			// Retired project role claims are downgraded to worker and CANNOT inspect, extend, or kill other actors' tasks.
			const projList = await client.bgList({ callerActorId: "proj-1", callerActorKind: "project" });
			assert.deepEqual(projList.tasks, []);
			await assert.rejects(
				() => client.bgStatus({ taskId: taskA, callerActorId: "proj-1", callerActorKind: "project" }),
				(err: unknown) => err instanceof ExecdClientError && err.code === "PERMISSION_DENIED",
			);
			await assert.rejects(
				() => client.bgExtend({ taskId: taskA, by: "10m", callerActorId: "proj-1", callerActorKind: "project" }),
				(err: unknown) => err instanceof ExecdClientError && err.code === "PERMISSION_DENIED",
			);
			await assert.rejects(
				() => client.bgKill({ taskId: taskA, callerActorId: "proj-1", callerActorKind: "project" }),
				(err: unknown) => err instanceof ExecdClientError && err.code === "PERMISSION_DENIED",
			);
			await assert.rejects(
				() => client.bgKill({ taskId: taskRoot, callerActorId: "proj-1", callerActorKind: "project" }),
				(err: unknown) => err instanceof ExecdClientError && err.code === "PERMISSION_DENIED",
			);

			// Root coordinator CAN inspect, extend, and kill any task
			const rootList = await client.bgList({ callerActorId: "root", callerActorKind: "root" });
			assert.deepEqual(rootList.tasks.map((t) => t.taskId).sort(), [taskA, taskRoot].sort());

			const rootExtended = await client.bgExtend({
				taskId: taskA,
				by: "10m",
				callerActorId: "root",
				callerActorKind: "root",
			});
			assert.equal(rootExtended.renewalCount, 1);

			const rootKilledA = await client.bgKill({
				taskId: taskA,
				callerActorId: "root",
				callerActorKind: "root",
			});
			assert.equal(rootKilledA.status, "killed");

			const rootKilled = await client.bgKill({
				taskId: taskRoot,
				callerActorId: "root",
				callerActorKind: "root",
			});
			assert.equal(rootKilled.status, "killed");
		} finally {
			await client.close();
			await daemon.close();
			await fsp.rm(base, { recursive: true, force: true });
		}
	});

	it("Adversarial lifecycle: AbortSignal pre-timeout abort, multi-child grandchild tree reaping, and Kernel actor.kill cascade", async () => {
		const base = makeTempDir("leaf-i2528-adv-");
		const worktree = path.join(base, "wt");
		fs.mkdirSync(worktree, { recursive: true });
		const dbPath = path.join(base, "state.db");
		const kernelSock = path.join(base, "kernel.sock");
		const execdSock = path.join(base, "execd.sock");

		const db = openKernelDb(dbPath);
		const kernel = new KernelServer(db, { socketPath: kernelSock, execdSockPath: execdSock, groupCommitMs: 2 });
		const kClient = new KernelClient(kernelSock);
		const daemon = createExecdDaemon({
			socketPath: execdSock,
			sandboxMode: "local",
			env: { ...daemonEnv, LEAF_DATA_DIR: base, LEAF_KERNEL_SOCK: kernelSock, LEAF_STATE_DB: dbPath },
			log: () => {},
		});
		const client = createExecdClient({ socketPath: execdSock });

		try {
			await kernel.start();
			await kClient.connect();
			await kClient.request({
				op: "actor.upsert",
				actor: { id: "worker-cascade", kind: "worker", name: "Cascade", status: "running", workDir: worktree },
			});
			await daemon.start();

			// 1. AbortSignal cancellation before foreground wait timeout must reap child and NEVER promote to background
			const abortPidFile = path.join(worktree, "abort.pid");
			const ac = new AbortController();
			const abortPromise = client.execute(
				{
					callId: "c-abort",
					tool: "bash",
					args: { command: `echo $$ > ${JSON.stringify(abortPidFile)} && exec sleep 30`, timeoutMs: 5_000 },
				},
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-cascade", actorKind: "worker" },
				ac.signal,
			);
			await waitForCondition(() => fs.existsSync(abortPidFile), (ok) => ok, 2_000);
			const abortedPid = Number(fs.readFileSync(abortPidFile, "utf8").trim());
			ac.abort("user_abort");
			await assert.rejects(() => abortPromise);
			await waitForCondition(() => isPidAlive(abortedPid), (alive) => !alive, 3_000);
			assert.equal(isPidAlive(abortedPid), false);
			assert.equal(daemon.backgroundTasks.activeCount(), 0);

			// 2. Multi-level grandchild process tree reaped completely on bg.kill
			const grandchildFile = path.join(worktree, "grandchild.pid");
			const treeRes = await client.execute(
				{
					callId: "c-tree",
					tool: "bash",
					args: {
						command: `sleep 30 & echo $! > ${JSON.stringify(grandchildFile)}; wait`,
						timeoutMs: 80,
					},
				},
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-cascade", actorKind: "worker" },
			);
			assert.equal(treeRes.backgrounded, true);
			await waitForCondition(() => fs.existsSync(grandchildFile), (ok) => ok, 2_000);
			const grandchildPid = Number(fs.readFileSync(grandchildFile, "utf8").trim());
			const treeSnap = await client.bgStatus({
				taskId: treeRes.taskId!,
				callerActorId: "root",
				callerActorKind: "root",
			});
			assert.equal(isPidAlive(treeSnap.pid), true);
			assert.equal(isPidAlive(grandchildPid), true);

			await client.bgKill({ taskId: treeRes.taskId!, callerActorId: "root", callerActorKind: "root" });
			await waitForCondition(() => isPidAlive(grandchildPid), (alive) => !alive, 3_000);
			assert.equal(isPidAlive(treeSnap.pid), false);
			assert.equal(isPidAlive(grandchildPid), false, "Grandchild PID must be reaped with zero survivors");

			// 3. KernelServer `actor.kill` RPC cascades to ExecdDaemon and reaps the killed actor's background tasks!
			const cascadeBg = await client.execute(
				{ callId: "c-kern-kill", tool: "bash", args: { command: "sleep 30", timeoutMs: 70 } },
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-cascade", actorKind: "worker" },
			);
			assert.equal(cascadeBg.backgrounded, true);
			const cascadeSnap = await client.bgStatus({
				taskId: cascadeBg.taskId!,
				callerActorId: "root",
				callerActorKind: "root",
			});
			assert.equal(isPidAlive(cascadeSnap.pid), true);

			const kernKill = await kClient.request<{ execdCancelled: boolean }>({
				op: "actor.kill",
				actorId: "worker-cascade",
				reason: "killed_via_kernel",
			});
			assert.equal(kernKill.execdCancelled, true);
			await waitForCondition(() => isPidAlive(cascadeSnap.pid), (alive) => !alive, 3_000);
			assert.equal(isPidAlive(cascadeSnap.pid), false);
			assert.equal(
				(await client.bgStatus({ taskId: cascadeBg.taskId!, callerActorId: "root", callerActorKind: "root" }))
					.status,
				"killed",
			);
		} finally {
			await client.close();
			await daemon.close();
			await kClient.close();
			await kernel.close();
			db.close();
			await fsp.rm(base, { recursive: true, force: true });
		}
	});

	it("Adversarial multi-hop escalation (closed project -> root) and bounded initial output preview (< 16 KiB inline budget)", async () => {
		const base = makeTempDir("leaf-i2529-multihop-");
		const worktree = path.join(base, "wt");
		fs.mkdirSync(worktree, { recursive: true });
		const dbPath = path.join(base, "state.db");
		const kernelSock = path.join(base, "kernel.sock");
		const execdSock = path.join(base, "execd.sock");

		const db = openKernelDb(dbPath);
		const kernel = new KernelServer(db, { socketPath: kernelSock, execdSockPath: execdSock, groupCommitMs: 2 });
		const kClient = new KernelClient(kernelSock);
		const daemon = createExecdDaemon({
			socketPath: execdSock,
			sandboxMode: "local",
			env: { ...daemonEnv, LEAF_DATA_DIR: base, LEAF_KERNEL_SOCK: kernelSock, LEAF_STATE_DB: dbPath },
			log: () => {},
		});
		const client = createExecdClient({ socketPath: execdSock });

		try {
			await kernel.start();
			await kClient.connect();
			await kClient.request({
				op: "actor.upsert",
				actor: { id: "root", kind: "root", name: "Master", status: "idle", workDir: worktree },
			});
			db.raw
				.prepare(
					`INSERT INTO actors (id, kind, name, parent_id, project_id, status, work_dir, budget_cents, spent_cents, updated_at)
					 VALUES (?, 'worker', ?, 'root', ?, 'closed', ?, -1, 0, ?)`,
				)
				.run("proj-dead", "DeadProj", "proj-dead", worktree, Date.now());
			await kClient.request({
				op: "actor.upsert",
				actor: {
					id: "worker-orphan",
					kind: "worker",
					name: "OrphanWorker",
					parentId: "proj-dead",
					projectId: "proj-dead",
					status: "closed",
					workDir: worktree,
				},
			});
			await daemon.start();

			// Emit 40 KiB of initial stdout BEFORE hitting foreground wait timeoutMs=120ms, with notifyAfterMs=90ms
			const spamJs = "process.stdout.write('X'.repeat(40000) + '\\n'); setTimeout(() => { console.log('MULTIHOP_EXIT'); }, 450);";
			const res = await client.execute(
				{
					callId: "c-mh",
					tool: "bash",
					args: {
						command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(spamJs)}`,
						timeoutMs: 120,
						notifyAfterMs: 90,
					},
				},
				{
					workDir: worktree,
					worktreeRoot: worktree,
					actorId: "worker-orphan",
					actorKind: "worker",
					parentId: "proj-dead",
					projectId: "proj-dead",
				},
			);
			assert.equal(res.backgrounded, true);
			// Even with 40 KiB of initial stdout, inline tool text MUST stay < 16 KiB so capToolOutput never truncates taskId / Next actions!
			assert.ok(Buffer.byteLength(res.text, "utf8") < 16 * 1024, `Expected inline preview < 16 KiB, got ${Buffer.byteLength(res.text, "utf8")}`);
			assert.match(res.text, /STILL RUNNING in background/);
			assert.match(res.text, new RegExp(res.taskId!));
			assert.match(res.text, /ctx show/);

			// Both bg_task.overdue AND bg_task.exit MUST skip closed proj-dead and land in root's inbox!
			const rootRows = await waitForCondition(
				() =>
					db.raw
						.prepare("SELECT kind, payload FROM inbox WHERE target_actor_id = ?")
						.all("root") as Array<{ kind: string; payload: string }>,
				(rows) => rows.some((r) => r.kind === "bg_task.overdue") && rows.some((r) => r.kind === "bg_task.exit"),
				5_000,
			);
			assert.equal(rootRows.some((r) => r.kind === "bg_task.overdue"), true, "Expected bg_task.overdue to escalate past closed proj-dead to root");
			assert.equal(rootRows.some((r) => r.kind === "bg_task.exit"), true, "Expected bg_task.exit to escalate past closed proj-dead to root");
		} finally {
			await client.close();
			await daemon.close();
			await kClient.close();
			await kernel.close();
			db.close();
			await fsp.rm(base, { recursive: true, force: true });
		}
	});

	it("r2 B1 & Stage 3: blocks guest bg_task.* forgery, permits read-only actor.get on root, and walks 3+ hops with cycle guard without burying alerts in closed actors", async () => {
		// 1. Guest inbox.post with bg_task.* kind (top-level, message.kind, or payload.kind) is rejected with PERMISSION_DENIED
		const workerIdentity = {
			actorId: "worker-sub",
			parentId: "proj-1",
			projectId: "proj-1",
			actorKind: "worker",
		};
		for (const forged of [
			{ op: "inbox.post", message: { targetActorId: "proj-1", kind: "bg_task.exit", payload: { text: "fake" } } },
			{ op: "inbox.post", message: { targetActorId: "proj-1", kind: "BG_TASK.OVERDUE", payload: { text: "fake" } } },
			{ op: "inbox.post", kind: "bg_task.exit", message: { targetActorId: "proj-1", payload: { text: "fake" } } },
			{ op: "inbox.post", message: { targetActorId: "proj-1", kind: "message", payload: { kind: "bg_task.exit" } } },
		]) {
			const check = sanitizeWorkerKernelRequest(forged, workerIdentity);
			assert.equal(check.ok, false);
			if (!check.ok) {
				assert.equal(check.code, "PERMISSION_DENIED");
				assert.match(check.message, /Reserved system wakeup kind bg_task\.\* cannot be posted by guest actors/);
			}
		}

		// Stage 3 Invariant 3: Read-only actor.get on "root" is permitted even when parentId is "proj-1",
		// while inbox.post to "root" remains forbidden for non-root-parented workers!
		const getRootCheck = sanitizeWorkerKernelRequest({ op: "actor.get", actorId: "root" }, workerIdentity);
		assert.equal(getRootCheck.ok, true);
		const postRootCheck = sanitizeWorkerKernelRequest(
			{ op: "inbox.post", message: { targetActorId: "root", kind: "message", payload: { text: "hi" } } },
			workerIdentity,
		);
		assert.equal(postRootCheck.ok, false);
		if (!postRootCheck.ok) assert.equal(postRootCheck.code, "PERMISSION_DENIED");

		// 2. Cycle guard in resolveMultiHopEscalationTargets (`a -> b -> a` never loops infinitely and lands on "root")
		const cycleTargets = await resolveMultiHopEscalationTargets({
			ownerActorId: "worker-cycle-0",
			initialParentId: "lead-a",
			projectId: null,
			lookupActor: async (id) => ({
				known: true,
				reachable: true,
				actor:
					id === "lead-a"
						? { id: "lead-a", status: "closed", parentId: "lead-b" }
						: { id: "lead-b", status: "closed", parentId: "lead-a" },
			}),
		});
		assert.deepEqual(cycleTargets, ["root"]);

		// 3. Live 3-hop Kernel escalation: root (idle) -> proj-1 (closed) -> lead (closed) -> sub (closed)
		const base = makeTempDir("leaf-r2-b1-3hop-");
		const worktree = path.join(base, "wt");
		fs.mkdirSync(worktree, { recursive: true });
		const dbPath = path.join(base, "state.db");
		const kernelSock = path.join(base, "kernel.sock");
		const execdSock = path.join(base, "execd.sock");

		const db = openKernelDb(dbPath);
		const kernel = new KernelServer(db, { socketPath: kernelSock, execdSockPath: execdSock, groupCommitMs: 2 });
		const kClient = new KernelClient(kernelSock);
		const daemon = createExecdDaemon({
			socketPath: execdSock,
			sandboxMode: "local",
			env: { ...daemonEnv, LEAF_DATA_DIR: base, LEAF_KERNEL_SOCK: kernelSock, LEAF_STATE_DB: dbPath },
			log: () => {},
		});
		const client = createExecdClient({ socketPath: execdSock });

		try {
			await kernel.start();
			await kClient.connect();
			await kClient.request({
				op: "actor.upsert",
				actor: { id: "root", kind: "root", name: "Root", status: "idle", workDir: worktree },
			});
			db.raw
				.prepare(
					`INSERT INTO actors (id, kind, name, parent_id, project_id, status, work_dir, budget_cents, spent_cents, updated_at)
					 VALUES (?, 'worker', ?, 'root', ?, 'closed', ?, -1, 0, ?)`,
				)
				.run("proj-1", "Proj1", "proj-1", worktree, Date.now());
			await kClient.request({
				op: "actor.upsert",
				actor: {
					id: "lead",
					kind: "worker",
					name: "Lead",
					parentId: "proj-1",
					projectId: "proj-1",
					status: "closed",
					workDir: worktree,
				},
			});
			await kClient.request({
				op: "actor.upsert",
				actor: {
					id: "sub",
					kind: "worker",
					name: "Sub",
					parentId: "lead",
					projectId: "proj-1",
					status: "closed",
					workDir: worktree,
				},
			});
			await daemon.start();

			const res = await client.execute(
				{
					callId: "c-3hop",
					tool: "bash",
					args: { command: "sleep 0.45 && echo THREE_HOP_DONE", timeoutMs: 80, notifyAfterMs: 80 },
				},
				{
					workDir: worktree,
					worktreeRoot: worktree,
					actorId: "sub",
					actorKind: "worker",
					parentId: "lead",
					projectId: "proj-1",
				},
			);
			assert.equal(res.backgrounded, true);

			const rootRows = await waitForCondition(
				() =>
					db.raw
						.prepare("SELECT kind, payload FROM inbox WHERE target_actor_id = ?")
						.all("root") as Array<{ kind: string; payload: string }>,
				(rows) => rows.some((r) => r.kind === "bg_task.overdue") && rows.some((r) => r.kind === "bg_task.exit"),
				5_000,
			);
			assert.equal(rootRows.some((r) => r.kind === "bg_task.overdue"), true);
			assert.equal(rootRows.some((r) => r.kind === "bg_task.exit"), true);

			// Closed ancestors `lead` and `proj-1` MUST have 0 buried bg_task notifications!
			const buriedRows = db.raw
				.prepare("SELECT target_actor_id, kind FROM inbox WHERE target_actor_id IN ('lead', 'proj-1', 'sub')")
				.all();
			assert.deepEqual(buriedRows, [], "Closed ancestors must never receive buried bg_task notifications");
		} finally {
			await client.close();
			await daemon.close();
			await kClient.close();
			await kernel.close();
			db.close();
			await fsp.rm(base, { recursive: true, force: true });
		}
	});

	it("r2 B2 & Stage 3: normalizes relative socketPath, fails closed on missing callerActorId or spoofed callerActorKind, and hashes >=97-char sanitizeCallId without collision", async () => {
		// 1. Collision-free 96-char sanitizeCallId for two 110-char IDs sharing a 100-char prefix
		const sharedPrefix = "x".repeat(100);
		const longIdA = `${sharedPrefix}-suffixAA01`;
		const longIdB = `${sharedPrefix}-suffixBB02`;
		assert.equal(longIdA.length, 111);
		assert.equal(longIdB.length, 111);
		const cleanA = sanitizeCallId(longIdA);
		const cleanB = sanitizeCallId(longIdB);
		assert.equal(cleanA.length, 96);
		assert.equal(cleanB.length, 96);
		assert.notEqual(cleanA, cleanB, "Two >96-char callIds sharing a 100-char prefix must never collide");

		// 2. Relative ExecdDaemon socketPath normalized to absolute path + fail-closed handleRpc & server-side role verification
		const base = makeTempDir("leaf-r2-b2-");
		const worktree = path.join(base, "wt");
		fs.mkdirSync(worktree, { recursive: true });
		const dbPath = path.join(base, "state.db");
		const kernelSock = path.join(base, "kernel.sock");
		const absExecdSock = path.join(base, "rel-sock", "execd.sock");
		const relExecdSock = path.relative(process.cwd(), absExecdSock);
		assert.equal(path.isAbsolute(relExecdSock), false);

		const rootSecret = "r2-test-root-secret-0123456789abcdef";
		const db = openKernelDb(dbPath);
		const kernel = new KernelServer(db, { socketPath: kernelSock, groupCommitMs: 2 });
		const kClient = new KernelClient(kernelSock);
		const daemon = createExecdDaemon({
			socketPath: relExecdSock,
			sandboxMode: "local",
			env: {
				...daemonEnv,
				LEAF_DATA_DIR: base,
				LEAF_KERNEL_SOCK: kernelSock,
				LEAF_STATE_DB: dbPath,
				LEAF_ROOT_TOKEN_SECRET: rootSecret,
			},
			log: () => {},
		});
		assert.equal(path.isAbsolute(daemon.socketPath), true);
		assert.equal(daemon.socketPath, createExecdClient({ socketPath: absExecdSock }).socketPath);

		const client = createExecdClient({ socketPath: daemon.socketPath });
		try {
			await kernel.start();
			await kClient.connect();
			await kClient.request({
				op: "actor.upsert",
				actor: { id: "root", kind: "root", name: "Master", status: "idle", workDir: worktree },
			});
			db.raw
				.prepare(
					`INSERT INTO actors (id, kind, name, parent_id, project_id, status, work_dir, budget_cents, spent_cents, updated_at)
					 VALUES (?, 'worker', ?, 'root', ?, 'idle', ?, -1, 0, ?)`,
				)
				.run("proj-real", "ProjReal", "proj-real", worktree, Date.now());
			await kClient.request({
				op: "actor.upsert",
				actor: {
					id: "w1",
					kind: "worker",
					name: "Worker1",
					parentId: "proj-real",
					projectId: "proj-real",
					status: "running",
					workDir: worktree,
				},
			});
			await kClient.request({
				op: "actor.upsert",
				actor: {
					id: "w2",
					kind: "worker",
					name: "Worker2",
					parentId: "proj-real",
					projectId: "proj-real",
					status: "running",
					workDir: worktree,
				},
			});
			await daemon.start();

			// Missing or empty callerActorId MUST reject fail-closed with INVALID_PARAMS
			await assert.rejects(
				() => daemon.backgroundTasks.handleRpc("bg.list", {}),
				(err: unknown) =>
					err instanceof BackgroundTaskError &&
					err.code === "INVALID_PARAMS" &&
					/bg\.\* requires non-empty callerActorId/.test(err.message),
			);
			await assert.rejects(
				() => daemon.backgroundTasks.handleRpc("bg.list", { callerActorId: "   " }),
				(err: unknown) => err instanceof BackgroundTaskError && err.code === "INVALID_PARAMS",
			);

			const bgW2 = await client.execute(
				{ callId: "c-w2", tool: "bash", args: { command: "sleep 30", timeoutMs: 60 } },
				{
					workDir: worktree,
					worktreeRoot: worktree,
					actorId: "w2",
					actorKind: "worker",
					parentId: "proj-real",
					projectId: "proj-real",
				},
			);
			assert.equal(bgW2.backgrounded, true);
			const taskW2 = bgW2.taskId!;

			// Stage 3 Invariant 1: Worker w1 spoofing callerActorKind: "root" or "project" over raw execd.sock is downgraded to "worker"!
			const spoofedRootList = await client.bgList({ callerActorId: "w1", callerActorKind: "root" });
			assert.deepEqual(spoofedRootList.tasks, [], "Worker w1 spoofing callerActorKind=root must see 0 sibling tasks");
			const spoofedProjList = await client.bgList({ callerActorId: "w1", callerActorKind: "project" });
			assert.deepEqual(spoofedProjList.tasks, [], "Worker w1 spoofing callerActorKind=project must see 0 sibling tasks");
			await assert.rejects(
				() => client.bgKill({ taskId: taskW2, callerActorId: "w1", callerActorKind: "root" }),
				(err: unknown) => err instanceof ExecdClientError && err.code === "PERMISSION_DENIED",
			);
			await assert.rejects(
				() => client.bgKill({ taskId: taskW2, callerActorId: "w1", callerActorKind: "project" }),
				(err: unknown) => err instanceof ExecdClientError && err.code === "PERMISSION_DENIED",
			);

			// Valid rootToken minted for a non-worker admin actor grants root access, while forged token is denied
			const validAdminToken = mintRootToken("ops-admin", rootSecret, { actorKind: "project" });
			const adminList = await client.bgList({
				callerActorId: "ops-admin",
				callerActorKind: "root",
				rootToken: validAdminToken,
			});
			assert.deepEqual(adminList.tasks.map((t) => t.taskId), [taskW2]);

			// A worker claiming a retired role cannot see another worker’s task.
			const realProjList = await client.bgList({ callerActorId: "proj-real", callerActorKind: "project" });
			assert.deepEqual(realProjList.tasks.map((t) => t.taskId), []);
			const killed = await client.bgKill({
				taskId: taskW2,
				callerActorId: "w2",
				callerActorKind: "worker",
			});
			assert.equal(killed.status, "killed");
		} finally {
			await client.close();
			await daemon.close();
			await kClient.close();
			await kernel.close();
			db.close();
			await fsp.rm(base, { recursive: true, force: true });
		}
	});

	it("r2 B3/B4/NB3: unconditional delegate.cancel({ actorId }) reaps bg tasks alongside active delegates, records intermediate lineage, and serves ctx bg via bgProxyHandler in delegate.run", async () => {
		const base = makeTempDir("leaf-r2-b3b4-");
		const worktree = path.join(base, "wt");
		fs.mkdirSync(worktree, { recursive: true });
		const execdSock = path.join(base, "execd.sock");
		const providerName = "r2-bg-probe-cli";

		const daemon = createExecdDaemon({
			socketPath: execdSock,
			sandboxMode: "local",
			env: { ...daemonEnv, LEAF_DATA_DIR: base },
			log: () => {},
		});
		const client = createExecdClient({ socketPath: execdSock });

		// Custom JSONL delegate provider that queries bg.list & bg.status over LEAF_CTX_PROXY_SOCK inside delegate.run
		// and optionally blocks until cancelled when PROMPT === "HOLD_OPEN".
		const delegateScriptPath = path.join(base, "mock-delegate-bg.mjs");
		fs.writeFileSync(
			delegateScriptPath,
			[
				'import net from "node:net";',
				"const prompt = process.argv[2] ?? '';",
				"if (prompt === 'HOLD_OPEN') {",
				"  console.log(JSON.stringify({ type: 'text', text: 'DELEGATE_STARTED' }));",
				"  setInterval(() => {}, 1000);",
				"} else {",
				"  const sockPath = process.env.LEAF_CTX_PROXY_SOCK || process.env.LEAF_BG_PROXY_SOCK;",
				"  const rpc = (payload) => new Promise((resolve, reject) => {",
				"    const s = net.createConnection(sockPath);",
				"    s.setEncoding('utf8');",
				"    let buf = '';",
				"    s.on('connect', () => s.write(JSON.stringify(payload) + '\\n'));",
				"    s.on('data', (d) => { buf += d; const nl = buf.indexOf('\\n'); if (nl !== -1) { s.destroy(); resolve(JSON.parse(buf.slice(0, nl))); } });",
				"    s.on('error', reject);",
				"  });",
				"  const listResp = await rpc({ id: '1', op: 'bg.list' });",
				"  const tid = listResp.data?.tasks?.[0]?.taskId ?? 'none';",
				"  const stResp = tid !== 'none' ? await rpc({ id: '2', op: 'bg.status', taskId: tid }) : { ok: false };",
				"  console.log(JSON.stringify({ type: 'final_text', text: `BG_IN_DELEGATE=${listResp.ok}:${tid}:${stResp.ok}` }));",
				"  process.exit(0);",
				"}",
			].join("\n"),
			"utf8",
		);
		registerDelegateProvider({
			provider: providerName,
			bin: process.execPath,
			argsTemplate: [delegateScriptPath, "{{prompt}}"],
			outputFormat: "jsonl",
			promptMode: "arg",
		});

		try {
			await daemon.start();

			// 1. NB3: Intermediate worker-mid runs a fast non-backgrounded read tool (never backgrounds a command!),
			// then sub-worker worker-leaf backgrounds a command with parentId="worker-mid" (no explicit projectId).
			// Project coordinator proj-tree MUST still resolve proj-tree -> worker-mid -> worker-leaf lineage!
			fs.writeFileSync(path.join(worktree, "hello.txt"), "lineage-ok", "utf8");
			await client.execute(
				{ callId: "c-mid-read", tool: "read", args: { path: "hello.txt" } },
				{
					workDir: worktree,
					worktreeRoot: worktree,
					actorId: "worker-mid",
					actorKind: "worker",
					parentId: "proj-tree",
					projectId: "proj-tree",
				},
			);
			const leafBg = await client.execute(
				{ callId: "c-leaf-bg", tool: "bash", args: { command: "sleep 30", timeoutMs: 70 } },
				{
					workDir: worktree,
					worktreeRoot: worktree,
					actorId: "worker-leaf",
					actorKind: "worker",
					parentId: "worker-mid",
				},
			);
			assert.equal(leafBg.backgrounded, true);
			const projTreeList = await client.bgList({ callerActorId: "proj-tree", callerActorKind: "project" });
			assert.deepEqual(projTreeList.tasks, []);
			const rootTreeList = await client.bgList({ callerActorId: "root", callerActorKind: "root" });
			assert.deepEqual(rootTreeList.tasks.map((t) => t.taskId), [leafBg.taskId]);

			// 2. B4.3: Inside `delegate.run`, `bgProxyHandler` serves `bg.list` & `bg.status` over `LEAF_CTX_PROXY_SOCK`!
			const delProbe = await client.runDelegate({
				runId: "del-bg-probe",
				provider: providerName,
				prompt: "PROBE_BG",
				worktreeRoot: worktree,
				workDir: worktree,
				actorId: "worker-leaf",
				actorKind: "worker",
				parentId: "worker-mid",
				projectId: "proj-tree",
			});
			assert.equal(delProbe.exitCode, 0, delProbe.stderr);
			assert.match(delProbe.text, new RegExp(`BG_IN_DELEGATE=true:${leafBg.taskId}:true`));

			// 3. B3.2: `delegate.cancel({ runId: callId })` kills background task by `originCallId`
			const byOriginCancel = await client.cancelDelegate({ runId: "c-leaf-bg", reason: "cancel_origin_call" });
			assert.equal(byOriginCancel.cancelled, true);
			const leafAfterOriginCancel = await client.bgStatus({
				taskId: leafBg.taskId!,
				callerActorId: "root",
				callerActorKind: "root",
			});
			assert.equal(leafAfterOriginCancel.status, "killed");

			// 4. B4.1: `delegate.cancel({ actorId })` MUST reap background tasks EVEN WHEN `activeDelegates` has a live entry keyed by `actorId`!
			const dualBg = await client.execute(
				{ callId: "c-dual-bg", tool: "bash", args: { command: "sleep 30", timeoutMs: 70 } },
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-dual", actorKind: "worker" },
			);
			assert.equal(dualBg.backgrounded, true);
			const dualSnapBefore = await client.bgStatus({
				taskId: dualBg.taskId!,
				callerActorId: "root",
				callerActorKind: "root",
			});
			assert.equal(isPidAlive(dualSnapBefore.pid), true);

			let sawDelegateStart = false;
			const holdRunPromise = client.runDelegate(
				{
					// Key the active delegate directly by actorId ("worker-dual") to trigger the former `direct` short-circuit bug!
					runId: "worker-dual",
					provider: providerName,
					prompt: "HOLD_OPEN",
					worktreeRoot: worktree,
					workDir: worktree,
					actorId: "worker-dual",
					actorKind: "worker",
				},
				(ev) => {
					if (ev.type === "text" && ev.text.includes("DELEGATE_STARTED")) sawDelegateStart = true;
				},
			);
			await waitForCondition(() => sawDelegateStart, (ok) => ok, 3_000);

			const cancelBoth = await client.cancelDelegate({ actorId: "worker-dual", reason: "actor_cancelled" });
			assert.equal(cancelBoth.cancelled, true);
			const holdOutcome = await holdRunPromise;
			assert.equal(holdOutcome.aborted, true);
			await waitForCondition(() => isPidAlive(dualSnapBefore.pid), (alive) => !alive, 3_000);
			assert.equal(isPidAlive(dualSnapBefore.pid), false, "delegate.cancel({ actorId }) must reap background tasks even when activeDelegates.get(actorId) exists");
			const dualSnapAfter = await client.bgStatus({
				taskId: dualBg.taskId!,
				callerActorId: "root",
				callerActorKind: "root",
			});
			assert.equal(dualSnapAfter.status, "killed");
		} finally {
			unregisterDelegateProvider(providerName);
			await client.close();
			await daemon.close();
			await fsp.rm(base, { recursive: true, force: true });
		}
	});

	it("r2 B5: BoundedOutputBuffer preserves 3-byte CJK and 4-byte emoji across exact headMaxBytes seam with zero U+FFFD characters (droppedBytes === 0 and > 0)", () => {
		// BoundedOutputBuffer(1024) -> headMaxBytes = 256, tailMaxBytes = 768
		for (const token of ["中", "🚀"]) {
			const tokenBuf = Buffer.from(token, "utf8");
			const tokenLen = tokenBuf.byteLength; // 3 for CJK, 4 for emoji

			for (let cutOffset = 1; cutOffset < tokenLen; cutOffset += 1) {
				// Case A: droppedBytes === 0, multi-byte sequence straddles exact headMaxBytes (256) boundary!
				const bufNoDrop = new BoundedOutputBuffer(1024);
				assert.equal(bufNoDrop.headMaxBytes, 256);
				const padLen = 256 - cutOffset;
				const pad = "A".repeat(padLen);
				const suffix = `${token}TAIL_OK_${token}`;
				// Feed in 1-byte chunks across the seam to stress chunk-boundary splitting as well
				const fullPayload = Buffer.from(`${pad}${suffix}`, "utf8");
				bufNoDrop.append(fullPayload.subarray(0, 256));
				bufNoDrop.append(fullPayload.subarray(256));

				assert.equal(bufNoDrop.truncated, false);
				assert.equal(bufNoDrop.readTail(Buffer.byteLength(suffix)), suffix);
				const snapNoDrop = bufNoDrop.readSnapshot();
				assert.equal(snapNoDrop.includes("\uFFFD"), false, `Unexpected U+FFFD for ${token} at cutOffset=${cutOffset} (no drop)`);
				assert.equal(snapNoDrop, `${pad}${suffix}`, `Split codepoint across headMaxBytes was corrupted at cutOffset=${cutOffset}`);

				// Case B: droppedBytes > 0, multi-byte sequences straddle BOTH headMaxBytes and rolling tail eviction cuts!
				const bufDropped = new BoundedOutputBuffer(1024);
				const repeatedTokens = token.repeat(600); // 1800–2400 bytes (> 1024 maxBytes)
				const droppedPayload = Buffer.from(`${pad}${repeatedTokens}END_${token}`, "utf8");
				for (let pos = 0; pos < droppedPayload.byteLength; pos += 37) {
					bufDropped.append(droppedPayload.subarray(pos, Math.min(droppedPayload.byteLength, pos + 37)));
				}
				assert.equal(bufDropped.truncated, true);
				const snapDropped = bufDropped.readSnapshot();
				assert.equal(snapDropped.includes("\uFFFD"), false, `Unexpected U+FFFD in snapshot for ${token} at cutOffset=${cutOffset} (dropped)`);
				assert.match(snapDropped, new RegExp(`END_${token}$`));
				assert.equal(bufDropped.readSnapshot(), snapDropped);

				for (const tailBytes of [17, 64, 255, 512]) {
					const tail = bufDropped.readTail(tailBytes);
					assert.equal(tail.includes("\uFFFD"), false, `Unexpected U+FFFD in readTail(${tailBytes}) for ${token}`);
					assert.equal(tail, token.repeat(Math.floor((tailBytes - 4 - tokenLen) / tokenLen)) + "END_" + token);
				}
				bufDropped.append(Buffer.from("!"));
				assert.ok(bufDropped.readSnapshot().endsWith(`END_${token}!`));
			}
		}
	});

	// --- Consolidated from p0-wave3-execd-hotfixes.test.ts ---
	it("Bug 6: repeated background-process kill() calls pin the initial SIGKILL deadline instead of resetting the grace timer", async (t) => {
		if (process.platform === "win32") {
			t.skip("POSIX SIGTERM/SIGKILL test");
			return;
		}
		const tmp = await makeTempDirAsync("leaf-w3-kill-pin-");
		try {
			const outcome = await spawnBackgroundableProcess(
				"/bin/sh",
				["-c", "trap '' TERM; echo ready; sleep 30"],
				{
					cwd: tmp,
					env: { PATH: process.env.PATH },
					timeoutMs: 80,
					sandboxed: false,
					mode: "local",
					backend: "lightweight",
				},
			);
			assert.equal(outcome.kind, "wait_timeout");
			const { handle } = outcome;
			const startKillAt = Date.now();
			handle.kill(220);
			// Repeatedly call kill(220) every 60ms — previously this kept resetting the 220ms timer forever!
			const spammer = setInterval(() => handle.kill(220), 60);
			spammer.unref?.();
			try {
				const res = await handle.exitPromise;
				const killDurationMs = Date.now() - startKillAt;
				assert.equal(res.signal, "SIGKILL", "SIGTERM-ignoring process must be escalated to SIGKILL");
				assert.ok(
					killDurationMs < 1_000,
					`repeated kill() calls must NOT reset SIGKILL timer (took ${killDurationMs}ms)`,
				);
			} finally {
				clearInterval(spammer);
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

it("inline foreground gate preserves stdin, unregisters on exit and blocks execution on registration failure", {
	skip: process.platform !== "linux",
}, async (t) => {
	const { createSandboxDriver } = await import("../src/index.ts");
	const cwd = makeTempDir();
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const sandbox = createSandboxDriver({
		mode: "local",
		env: { PATH: process.env.PATH, LEAF_PROCESS_MODEL: "inline", LEAF_DATA_DIR: cwd },
	});
	const policy = { worktreeRoot: cwd, writeScope: ["."] };
	const result = await sandbox.exec({ cwd, policy, stdin: "hello\n", command: 'read -r msg; printf "%s" "$msg"' });
	assert.equal(result.stdout, "hello");
	const dir = path.join(cwd, "run", "foreground");
	assert.deepEqual(fs.readdirSync(dir), []);
	fs.rmdirSync(dir);
	fs.writeFileSync(dir, "blocked");
	await assert.rejects(sandbox.exec({ cwd, policy, command: "echo old > report" }), { code: "EEXIST" });
	assert.equal(fs.existsSync(path.join(cwd, "report")), false);
});

it("explicit stop keeps tracking a detached untagged child after the leader exits", {
	skip: process.platform !== "linux",
}, async (t) => {
	const { readProcessIdentity, signalPidVerified, verifyProcessIdentity } = await import("../../platform/src/index.ts");
	const cwd = makeTempDir();
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	// Only the live parent link identifies this child. After TERM it has neither
	// the leader's process group nor its envelope tag.
	const outcome = await spawnBackgroundableProcess(process.execPath, ["-e", `
		require("node:child_process").spawn("/bin/sh", ["-c", "trap '' TERM; echo $$; exec /bin/sleep 10 >/dev/null"],
			{ detached: true, env: {}, stdio: ["ignore", "inherit", "ignore"] });
	`], { cwd, env: {}, timeoutMs: 50, sandboxed: false, mode: "local", backend: "lightweight" });
	assert.equal(outcome.kind, "wait_timeout");
	const { handle } = outcome;
	t.after(() => handle.kill(50));
	const pid = await waitForCondition(() => Number(handle.readOutput().stdout), (n) => n > 1);
	assert.ok(pid > 1);
	const child = readProcessIdentity(pid)!;
	assert.equal(child.ppid, handle.pid);
	t.after(() => { signalPidVerified(child, "SIGKILL"); });
	handle.kill(100);
	assert.equal((await handle.exitPromise).signal, "SIGTERM");
	assert.equal(await waitForCondition(() => verifyProcessIdentity(child, readProcessIdentity(pid)), (alive) => !alive, 1500), false);
});

describe("background wait extension deadline arithmetic", () => {
	function makeExtensionEntry(notifyAt: number, notifyAfterMs: number): InternalBackgroundTask {
		return {
			taskId: "bg_ext",
			finishedAt: null,
			status: "running",
			notifyAt,
			notifyAfterMs,
			renewalCount: 0,
		} as unknown as InternalBackgroundTask;
	}

	it("adds --by to a future notifyAt instead of shortening the existing window", () => {
		const nowMs = 1_000_000;
		const initialNotifyAt = nowMs + 15 * 60_000;
		const entry = makeExtensionEntry(initialNotifyAt, 15 * 60_000);

		applyAuthorizedTaskExtension(entry, { by: "5m" }, nowMs);

		assert.equal(entry.renewalCount, 1);
		assert.equal(entry.status, "running");
		assert.equal(entry.notifyAt, initialNotifyAt + 5 * 60_000);
		assert.equal(entry.notifyAfterMs, 20 * 60_000);
	});

	it("starts a fresh window when the previous notifyAt is already overdue", () => {
		const nowMs = 2_000_000;
		const entry = makeExtensionEntry(nowMs - 1, 15 * 60_000);

		applyAuthorizedTaskExtension(entry, { by: "5m" }, nowMs);

		assert.equal(entry.notifyAt, nowMs + 5 * 60_000);
		assert.equal(entry.notifyAfterMs, 5 * 60_000);
	});
});
