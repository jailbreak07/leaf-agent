import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { describe, it } from "node:test";
import { IDLE_PSI_PATHS } from "../../../scripts/run-tests.mjs";
import { createAdmissionController } from "../src/admission/psi-cgroup.ts";
import { verifyDelegateDispatchAuthority } from "../src/delegate/dispatch-guard.ts";
import {
	BackgroundTaskRegistry,
	createExecdClient,
	createExecdDaemon,
	createExecdToolExecutor,
	ExecdClientError,
	runBash,
} from "../src/index.ts";
import { MAX_FRAME_BYTES } from "../src/ndjson.ts";
import { createSandboxDriver } from "../src/sandbox/driver.ts";
import { isPidAlive } from "./helpers/async.ts";
import { makeTempDir } from "./helpers/tmp.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Execd concurrency & IPC regressions (F1, F2, F4, F5)", () => {
	it("F1 (P0): verifyDelegateDispatchAuthority skips notify/live/mismatched frames and handles split multi-byte UTF-8 chunks", async () => {
		const tmp = makeTempDir("leaf-f1-guard-");
		const sockPath = path.join(tmp, "kernel.sock");
		let mode: "allow" | "compacted" | "denied" = "allow";

		const mockKernel = net.createServer((socket) => {
			let buf = "";
			socket.setEncoding("utf8");
			socket.on("data", (chunk: string) => {
				buf += chunk;
				const nl = buf.indexOf("\n");
				if (nl === -1) return;
				const line = buf.slice(0, nl);
				buf = buf.slice(nl + 1);
				const req = JSON.parse(line) as { id: string; op: string };
				assert.equal(req.op, "turn.verify_authority");

				// 1. Broadcast notify frame containing multi-byte UTF-8 split mid-character across two raw Buffer writes
				const notifyFrame = Buffer.from(
					`${JSON.stringify({
						type: "notify",
						event: "wakeup",
						actorId: "sibling-worker",
						reason: "并发广播帧测试🚀",
					})}\n`,
					"utf8",
				);
				const splitOffset = notifyFrame.indexOf(Buffer.from("🚀", "utf8")) + 2;
				socket.write(notifyFrame.subarray(0, splitOffset));

				setTimeout(() => {
					socket.write(notifyFrame.subarray(splitOffset));
					// 2. Live push frame + id-less event + mismatched RPC response id packed in the same TCP/UDS chunk
					const extraFrames =
						`${JSON.stringify({ push: "live", event: { actorId: "agent1", kind: "status", text: "running" } })}\n` +
						`${JSON.stringify({ event: "sync.action", seq: 42 })}\n` +
						`${JSON.stringify({ id: "unrelated-rpc-id", ok: false, error: { code: "NOT_OWNED", message: "other" } })}\n`;
					const actualBody =
						mode === "allow"
							? { ok: true }
							: mode === "compacted"
								? { ok: false, reason: "context_compacted_conflict" }
								: { ok: false, reason: "turn_not_owned" };
					const matchingResp = `${JSON.stringify({ id: req.id, ok: true, data: actualBody })}\n`;
					socket.write(extraFrames + matchingResp);
				}, 5);
			});
		});

		await new Promise<void>((resolve) => mockKernel.listen(sockPath, resolve));
		try {
			const okRes = await verifyDelegateDispatchAuthority({
				actorId: "worker-f1",
				guard: {
					kernelSockPath: sockPath,
					turnId: "turn-f1-1",
					leaseEpoch: 7,
					expectedContextGeneration: 2,
				},
			});
			assert.deepEqual(okRes, { ok: true });

			mode = "compacted";
			const compactedRes = await verifyDelegateDispatchAuthority({
				actorId: "worker-f1",
				guard: {
					kernelSockPath: sockPath,
					turnId: "turn-f1-1",
					leaseEpoch: 7,
					expectedContextGeneration: 2,
				},
			});
			assert.deepEqual(compactedRes, { ok: false, reason: "context_compacted_conflict" });

			mode = "denied";
			const deniedRes = await verifyDelegateDispatchAuthority({
				actorId: "worker-f1",
				guard: {
					kernelSockPath: sockPath,
					turnId: "turn-f1-1",
					leaseEpoch: 7,
				},
			});
			assert.deepEqual(deniedRes, { ok: false, reason: "turn_not_owned" });
		} finally {
			await new Promise<void>((resolve) => mockKernel.close(() => resolve()));
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("P1-2: multiplexes concurrent authority checks, fails closed on malformed frames, and reconnects", async () => {
		const tmp = makeTempDir("leaf-f1-pool-");
		const sockPath = path.join(tmp, "kernel.sock");
		const sockets = new Set<net.Socket>();
		let connectionCount = 0;
		let requestCount = 0;
		let malformedNext = false;
		const mockKernel = net.createServer((socket) => {
			connectionCount += 1;
			sockets.add(socket);
			socket.once("close", () => sockets.delete(socket));
			socket.setEncoding("utf8");
			let buf = "";
			socket.on("data", (chunk: string) => {
				buf += chunk;
				for (;;) {
					const nl = buf.indexOf("\n");
					if (nl < 0) return;
					const line = buf.slice(0, nl);
					buf = buf.slice(nl + 1);
					if (!line.trim()) continue;
					const req = JSON.parse(line) as { id: string; op: string };
					assert.equal(req.op, "turn.verify_authority");
					requestCount += 1;
					if (malformedNext) {
						malformedNext = false;
						socket.write("{malformed\n");
						socket.destroy();
						continue;
					}
					const delay = 35 - (requestCount % 11) * 3;
					setTimeout(() => {
						if (!socket.destroyed) socket.write(`${JSON.stringify({ id: req.id, ok: true, data: { ok: true } })}\n`);
					}, delay);
				}
			});
		});

		await new Promise<void>((resolve) => mockKernel.listen(sockPath, resolve));
		try {
			const results = await Promise.all(Array.from({ length: 36 }, (_, i) => verifyDelegateDispatchAuthority({
				actorId: `worker-f1-${i}`,
				guard: { kernelSockPath: sockPath, turnId: `turn-f1-${i}`, leaseEpoch: 1 },
			})));
			assert.equal(results.filter((result) => result.ok).length, 36);
			assert.equal(connectionCount, 1, "all concurrent checks must share one UDS connection");
			assert.equal(requestCount, 36);

			malformedNext = true;
			const malformed = await verifyDelegateDispatchAuthority({
				actorId: "worker-f1-malformed",
				guard: { kernelSockPath: sockPath, turnId: "turn-f1-malformed", leaseEpoch: 1 },
			});
			assert.deepEqual(malformed, { ok: false, reason: "turn_not_owned" });

			const reconnected = await verifyDelegateDispatchAuthority({
				actorId: "worker-f1-reconnect",
				guard: { kernelSockPath: sockPath, turnId: "turn-f1-reconnect", leaseEpoch: 1 },
			});
			assert.deepEqual(reconnected, { ok: true });
			assert.equal(connectionCount, 2, "a malformed frame must retire the pool entry and reconnect");
			assert.equal(requestCount, 38);
		} finally {
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => mockKernel.close(() => resolve()));
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("F2 (P0): duplicate ExecdDaemon.start() fails fast with EADDRINUSE before orphan/bg reconciliation or renameSync, and reclaims dead stale locks", async () => {
		const tmp = makeTempDir("leaf-f2-lock-");
		const sockPath = path.join(tmp, "execd.sock");
		const bgStatePath = `${sockPath}.bg-tasks.json`;
		const worktree = path.join(tmp, "wt");
		fs.mkdirSync(worktree, { recursive: true });

		const daemon1 = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: sockPath,
			sandboxMode: "local",
			backgroundTaskOptions: { stateFilePath: bgStatePath },
			log: () => {},
		});
		const client1 = createExecdClient({ socketPath: sockPath });
		let bgPid = 0;
		let bgTaskId: string | undefined;
		const pidFile = path.join(worktree, "bg.pid");
		try {
			await daemon1.start();
			// Launch an active backgrounded bash task on daemon1 so a split-brain start would kill it if unguarded
			const bgRes = await client1.execute(
				{
					callId: "f2-bg-1",
					tool: "bash",
					args: {
						command: `printf '%s' "$$" > ${JSON.stringify(pidFile)} && exec sleep 30`,
						waitMs: 60,
					},
				},
				{ workDir: worktree, worktreeRoot: worktree, actorId: "agent1", actorKind: "root" },
			);
			assert.equal(bgRes.backgrounded, true);
			assert.ok(bgRes.taskId);
			bgTaskId = bgRes.taskId;
			const listFilter = { callerActorId: "agent1", callerActorKind: "root" as const };
			const snapBefore = daemon1.backgroundTasks.list(listFilter).tasks.find((t) => t.taskId === bgRes.taskId);
			assert.ok(snapBefore && snapBefore.status === "running");
			const pidDeadline = Date.now() + 2_000;
			while (Date.now() < pidDeadline && !fs.existsSync(pidFile)) {
				await sleep(20);
			}
			bgPid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
			assert.ok(Number.isInteger(bgPid) && bgPid > 1);
			assert.equal(isPidAlive(bgPid), true);

			const boundSockPath = daemon1.socketPath;
			const statBefore = fs.lstatSync(boundSockPath);
			let daemon2ReconcileCalls = 0;
			const baseAdmission = createAdmissionController({ ...IDLE_PSI_PATHS, env: {} });
			const spyAdmission = {
				...baseAdmission,
				async reconcileOrphans() {
					daemon2ReconcileCalls += 1;
					return baseAdmission.reconcileOrphans();
				},
			};

			const daemon2 = createExecdDaemon({
				socketPath: sockPath,
				sandboxMode: "local",
				admission: spyAdmission,
				bashAdmission: spyAdmission,
				backgroundTaskOptions: { stateFilePath: bgStatePath },
				log: () => {},
			});

			await assert.rejects(
				() => daemon2.start(),
				(err: unknown) => (err as NodeJS.ErrnoException)?.code === "EADDRINUSE",
			);
			assert.equal(
				daemon2ReconcileCalls,
				0,
				"duplicate daemon2 MUST fail before running reconcileOrphans",
			);

			const statAfter = fs.lstatSync(boundSockPath);
			assert.equal(statAfter.ino, statBefore.ino, "live execd.sock inode must not be replaced");
			assert.equal(isPidAlive(bgPid), true, "live background task on daemon1 must survive duplicate start");
			const pong = await client1.ping();
			assert.equal(pong.ok, true);

			await daemon2.close();
			assert.equal(fs.lstatSync(boundSockPath).ino, statBefore.ino);
			assert.equal(isPidAlive(bgPid), true);
		} finally {
			if (bgTaskId) {
				await daemon1.backgroundTasks.killSystemTask(bgTaskId, "test_cleanup").catch(() => {});
			}
			await client1.close();
			await daemon1.close();
		}

		// After daemon1 closes, lock file must be gone; simulate a crashed stale lock + dead socket and verify recovery
		const boundSockPath = daemon1.socketPath;
		const lockPath = `${path.join(fs.realpathSync(path.dirname(boundSockPath)), path.basename(boundSockPath))}.lock`;
		assert.equal(fs.existsSync(lockPath), false);
		fs.writeFileSync(
			lockPath,
			`${JSON.stringify({ pid: 99999991, startTime: "1", token: "dead", acquiredAt: Date.now() - 10_000 })}\n`,
		);
		const deadServer = net.createServer();
		await new Promise<void>((resolve) => deadServer.listen(boundSockPath, resolve));
		// Capture dead socket file by closing listener via raw fd close simulation: just close and recreate stale file
		await new Promise<void>((resolve) => deadServer.close(() => resolve()));
		fs.writeFileSync(boundSockPath, "stale-leftover");

		const daemon3 = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: sockPath,
			sandboxMode: "local",
			log: () => {},
		});
		try {
			await daemon3.start();
			const c3 = createExecdClient({ socketPath: sockPath });
			try {
				assert.equal((await c3.ping()).ok, true);
			} finally {
				await c3.close();
			}
		} finally {
			await daemon3.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("F4 (P1): ExecdClient & ExecdDaemon reject >16MiB frames per-call with FRAME_TOO_LARGE without dropping shared socket or sibling calls", async () => {
		const tmp = makeTempDir("leaf-f4-execd-");
		const sockPath = path.join(tmp, "execd.sock");
		const worktree = path.join(tmp, "wt");
		const tracesDir = path.join(tmp, "traces");
		fs.mkdirSync(worktree, { recursive: true });
		fs.mkdirSync(tracesDir, { recursive: true });

		// Remove unused large file setup; test client outbound >16MiB rejection on shared socket
		let siblingPromise: Promise<{ text: string; isError: boolean }> | null = null;

		const daemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: sockPath,
			sandboxMode: "local",
			log: () => {},
		});
		const sharedClient = createExecdClient({ socketPath: sockPath });
		const executor = createExecdToolExecutor({
			client: sharedClient,
			tracesDir,
			worktreeRoot: worktree,
			actorId: "worker-f4",
		});

		try {
			await daemon.start();
			await sharedClient.ping();

			// 1. Start a healthy sibling bash tool call on the shared ExecdClient
			siblingPromise = sharedClient.execute(
				{
					callId: "sibling-healthy-1",
					tool: "bash",
					args: { command: "sleep 0.2 && printf 'sibling-survived'" },
				},
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-sibling" },
			);
			await sleep(30);

			// 2. Concurrently issue an >16 MiB write tool call through ExecdToolExecutor sharing the same client
			const oversizedContent = "X".repeat(MAX_FRAME_BYTES + 256 * 1024);
			const batch = {
				assistantId: "asst-f4",
				started: new Map(),
				results: new Map(),
				finalized: false,
				interruptController: new AbortController(),
			};
			const oversizedOutcome = await executor.executeCall(batch, {
				callId: "oversized-write-1",
				tool: "write",
				args: { path: path.join(worktree, "out.txt"), content: oversizedContent },
			});
			assert.equal(oversizedOutcome.record.isError, true);
			assert.equal(
				oversizedOutcome.record.meta.outcome,
				"error",
				"FRAME_TOO_LARGE must be classified as deterministic pre-exec error, not unknown",
			);
			assert.equal(oversizedOutcome.record.meta.execdDisconnected, undefined);

			// Direct ExecdClient.execute also throws structured FRAME_TOO_LARGE with dispatched=false
			await assert.rejects(
				() =>
					sharedClient.execute(
						{
							callId: "oversized-write-2",
							tool: "write",
							args: { path: path.join(worktree, "out2.txt"), content: oversizedContent },
						},
						{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-f4" },
					),
				(err: unknown) =>
					err instanceof ExecdClientError &&
					err.code === "FRAME_TOO_LARGE" &&
					(err.data as { dispatched?: boolean } | undefined)?.dispatched === false,
			);

			// 3. Sibling in-flight call on the exact same shared socket completes unharmed!
			const siblingRes = await siblingPromise;
			assert.equal(siblingRes.isError, false);
			assert.equal(siblingRes.text.trim(), "sibling-survived");
		} finally {
			if (siblingPromise) await siblingPromise.catch(() => {});
			await sharedClient.close();
			await daemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("F5 (P1): reaps auto-promoted bg-* tasks on flushState/disconnect window and degrades inline when writeTraceBlobAtomic fails", async () => {
		const tmp = makeTempDir("leaf-f5-bg-");
		const worktree = path.join(tmp, "wt");
		fs.mkdirSync(worktree, { recursive: true });

		// --- Part A1: Abort arriving while `runBash` is suspended inside `await flushState()` ---
		const abortDuringFlush = new AbortController();
		const registry = new BackgroundTaskRegistry({
			stateFilePath: path.join(tmp, "bg-state.json"),
			log: () => {},
		});
		const origFlush = registry.flushState.bind(registry);
		let flushHookArmed = true;
		let flushHookFired = false;
		registry.flushState = async () => {
			if (flushHookArmed) {
				flushHookArmed = false;
				flushHookFired = true;
				abortDuringFlush.abort("client_disconnected");
				await sleep(20);
			}
			return origFlush();
		};

		const sandbox = createSandboxDriver({ mode: "local" });
		const flushRacePidFile = path.join(worktree, "f5-flush.pid");
		try {
			const res = await runBash(
				{
					command: `printf '%s' "$$" > ${JSON.stringify(flushRacePidFile)} && exec sleep 30`,
					waitMs: 50,
				},
				{
					cwd: worktree,
					worktreeRoot: worktree,
					writeScope: ["."],
					sandbox,
					actorId: "worker-f5",
					actorKind: "root",
					useWorkerCapabilityProxy: false,
					callId: "call-f5-flush-race",
					backgroundTasks: registry,
				},
				abortDuringFlush.signal,
			);
			assert.equal(flushHookFired, true, "runBash must have promoted child and entered flushState()");
			assert.notEqual(res.backgrounded, true, "aborted promotion during flushState must not return backgrounded");
			assert.equal(res.isError, true);
			const flushRacePid = Number.parseInt(fs.readFileSync(flushRacePidFile, "utf8").trim(), 10);
			assert.ok(Number.isInteger(flushRacePid) && flushRacePid > 1);
			const rootFilter = { callerActorId: "agent1", callerActorKind: "root" as const };
			const runningAfterFlushAbort = registry.list(rootFilter).tasks.filter((t) => t.status === "running");
			assert.equal(runningAfterFlushAbort.length, 0, "auto-promoted ghost bg task must be reaped immediately");
			assert.equal(isPidAlive(flushRacePid), false, "reaped bg process must not remain alive");
		} finally {
			await registry.close("test_done");
		}

		// --- Part A2: Raw UDS disconnect on ExecdDaemon while flushState() is blocked before promoted response reaches client ---
		const sockPath = path.join(tmp, "execd-f5.sock");
		const daemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: sockPath,
			sandboxMode: "local",
			log: () => {},
		});
		await daemon.start();
		const discPidFile = path.join(worktree, "f5-disc.pid");
		const origDaemonFlush = daemon.backgroundTasks.flushState.bind(daemon.backgroundTasks);
		let releaseFlushBarrier!: () => void;
		const flushBarrier = new Promise<void>((r) => {
			releaseFlushBarrier = r;
		});
		let enteredDaemonFlush!: () => void;
		const daemonFlushStarted = new Promise<void>((r) => {
			enteredDaemonFlush = r;
		});
		let interceptFirstDaemonFlush = true;
		daemon.backgroundTasks.flushState = async () => {
			if (interceptFirstDaemonFlush) {
				interceptFirstDaemonFlush = false;
				enteredDaemonFlush();
				await flushBarrier;
			}
			return origDaemonFlush();
		};
		try {
			const rawSock = net.createConnection(daemon.socketPath);
			await new Promise<void>((resolve, reject) => {
				rawSock.once("error", reject);
				rawSock.once("connect", () => {
					const req = {
						id: "raw-f5-1",
						method: "executeTool",
						params: {
							call: {
								callId: "call-f5-disconnect",
								tool: "bash",
								args: {
									command: `printf '%s' "$$" > ${JSON.stringify(discPidFile)} && exec sleep 30`,
									waitMs: 50,
								},
							},
							workDir: worktree,
							worktreeRoot: worktree,
							actorId: "agent1",
							actorKind: "root",
						},
					};
					rawSock.write(`${JSON.stringify(req)}\n`);
					resolve();
				});
			});

			// Wait until the foreground bash has deterministically promoted to bg_* and entered flushState, then drop socket!
			await daemonFlushStarted;
			const discPid = Number.parseInt(fs.readFileSync(discPidFile, "utf8").trim(), 10);
			assert.ok(Number.isInteger(discPid) && discPid > 1);
			assert.equal(isPidAlive(discPid), true);
			rawSock.destroy();
			await sleep(30);
			releaseFlushBarrier();

			const rootFilter2 = { callerActorId: "agent1", callerActorKind: "root" as const };
			const deadline = Date.now() + 2_000;
			while (
				Date.now() < deadline &&
				(daemon.backgroundTasks.list(rootFilter2).tasks.some((t) => t.status === "running") ||
					isPidAlive(discPid))
			) {
				await sleep(25);
			}
			assert.equal(
				daemon.backgroundTasks.list(rootFilter2).tasks.filter((t) => t.status === "running").length,
				0,
				"unresponded promoted task must be killed on client disconnect",
			);
			assert.equal(isPidAlive(discPid), false, "disconnected promoted bg child OS process must be dead");

			// --- Part B: writeTraceBlobAtomic disk write error degrades to inline text without losing taskId or outboundInbox ---
			const blockedTracesFile = path.join(tmp, "traces-is-a-file");
			fs.writeFileSync(blockedTracesFile, "not-a-directory");

			const mockClient = {
				async execute() {
					return {
						text: "B".repeat(512),
						isError: false,
						backgrounded: true,
						taskId: "bg_cas_fallback_1",
						outboundInbox: [
							{
								targetActorId: "agent1",
								senderId: "worker-f5",
								kind: "message",
								payload: { text: "important post" },
							},
						],
						waits: [{ waitType: "command" as const, targetId: "bg_cas_fallback_1" }],
					};
				},
			};

			const executor = createExecdToolExecutor({
				client: mockClient as unknown as ReturnType<typeof createExecdClient>,
				tracesDir: blockedTracesFile,
				worktreeRoot: worktree,
				actorId: "worker-f5",
				maxInlineBytes: 128,
				alwaysSpillToCas: true,
			});
			const batch = {
				assistantId: "asst-f5-cas",
				started: new Map(),
				results: new Map(),
				finalized: false,
				interruptController: new AbortController(),
			};
			const outcome = await executor.executeCall(batch, {
				callId: "call-f5-cas",
				tool: "bash",
				args: { command: "echo ok" },
			});
			assert.equal(outcome.trace, undefined, "failed CAS write must degrade gracefully with trace=undefined");
			assert.equal(outcome.record.isError, false);
			assert.equal(outcome.record.meta.outcome, "ok");
			assert.equal(outcome.record.meta.truncated, true);
			assert.equal(outcome.record.meta.backgrounded, true);
			assert.equal(outcome.record.meta.taskId, "bg_cas_fallback_1");
			assert.equal(outcome.outboundInbox.length, 1);
			assert.equal(outcome.waits?.length, 1);
		} finally {
			await daemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});
