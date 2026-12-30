import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import fsp, { writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { describe, it, mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { IDLE_PSI_ENV } from "../../../scripts/run-tests.mjs";
import { KernelClient, KernelServer, openKernelDb } from "../../kernel/src/index.ts";
import { isZombieState, readProcessIdentity } from "../../platform/src/index.ts";
import {
	BackgroundTaskRegistry,
	createExecdClient,
	createExecdDaemon,
	createWorkerCapabilityProxy,
	ExecdClientError,
	reapForegroundGroups,
	type BackgroundTaskInboxMessage,
	type BackgroundTaskKernelActorInfo,
	type BackgroundTaskNotifier,
	type SandboxExecResult,
	type SandboxLiveProcessHandle,
} from "../src/index.ts";
import { DEFAULT_BG_MAX_STREAM_BYTES, spawnBackgroundableProcess } from "../src/sandbox/background-process.ts";
import {
	type ActorLineageNode,
	DEFAULT_MAX_KNOWN_ACTOR_LINEAGE,
	resolveVerifiedCallerActorKind,
	updateActorLineageCache,
} from "../src/tools/background-authz.ts";
import { createKernelSocketNotifier } from "../src/tools/background-notifier.ts";
import {
	captureBackgroundGroup,
	MAX_PERSISTED_PENDING_AGE_MS,
	parseDarwinBootTimeOutput,
	parseWindowsBootTimeOutput,
	resolveBackgroundTasksStateFilePath,
	terminateBackgroundGroup,
	type BackgroundProcessOps,
} from "../src/tools/background-persistence.ts";
import { cancelDaemonDelegateOrActor, killDaemonActor } from "../src/tools/daemon-tool-handler.ts";
import { sendProxyRpc as sendRawUnixRpc } from "./helpers/proxy.ts";
import { makeTempDir, rmTempDir } from "./helpers/tmp.ts";

const daemonEnv = { PATH: process.env.PATH, ...IDLE_PSI_ENV };

interface FakeHandleControl {
	handle: SandboxLiveProcessHandle;
	killCalls: number[];
	finish: (res?: Partial<SandboxExecResult>) => void;
}

function createFakeProcessHandle(opts: {
	pid?: number;
	startedAt?: number;
	autoExitOnKill?: boolean;
	stdoutTail?: string;
	stderrTail?: string;
} = {}): FakeHandleControl {
	const startedAt = opts.startedAt ?? Date.now();
	const autoExitOnKill = opts.autoExitOnKill ?? true;
	const killCalls: number[] = [];
	let resolved = false;
	let resolveExit!: (res: SandboxExecResult) => void;
	const exitPromise = new Promise<SandboxExecResult>((res) => {
		resolveExit = res;
	});
	const finish = (partial: Partial<SandboxExecResult> = {}) => {
		if (resolved) return;
		resolved = true;
		resolveExit({
			stdout: opts.stdoutTail ?? "",
			stderr: opts.stderrTail ?? "",
			exitCode: partial.exitCode ?? null,
			signal: partial.signal ?? "SIGTERM",
			timedOut: false,
			aborted: false,
			durationMs: Math.max(0, Date.now() - startedAt),
			sandboxed: false,
			mode: "lightweight",
			backend: "lightweight",
			...partial,
		});
	};
	const handle: SandboxLiveProcessHandle = {
		pid: opts.pid ?? 42424,
		startedAt,
		detached: true,
		sandboxed: false,
		mode: "lightweight",
		backend: "lightweight",
		exitPromise,
		promoteToBackground: () => ({
			stdout: opts.stdoutTail ?? "",
			stderr: opts.stderrTail ?? "",
			stdoutBytes: Buffer.byteLength(opts.stdoutTail ?? ""),
			stderrBytes: Buffer.byteLength(opts.stderrTail ?? ""),
			truncated: false,
		}),
		readOutputTail() { return this.readOutput(); },
		readOutput: () => ({
			stdout: opts.stdoutTail ?? "",
			stderr: opts.stderrTail ?? "",
			stdoutTail: opts.stdoutTail ?? "",
			stderrTail: opts.stderrTail ?? "",
			stdoutBytes: Buffer.byteLength(opts.stdoutTail ?? ""),
			stderrBytes: Buffer.byteLength(opts.stderrTail ?? ""),
			truncated: false,
		}),
		kill: (graceMs?: number) => {
			killCalls.push(graceMs ?? 0);
			if (autoExitOnKill) {
				queueMicrotask(() => finish({ exitCode: null, signal: "SIGTERM" }));
			}
		},
	};
	return { handle, killCalls, finish };
}

class FakeSocket extends EventEmitter {
	destroyed = false;
	autoEmitCloseOnDestroy = true;
	encoding: BufferEncoding | null = null;
	writtenFrames: string[] = [];
	writeHandler?: (frame: string, cb?: (err?: Error | null) => void) => boolean;

	setEncoding(enc: BufferEncoding): this {
		this.encoding = enc;
		return this;
	}

	write(chunk: string, cb?: (err?: Error | null) => void): boolean {
		this.writtenFrames.push(chunk);
		if (this.writeHandler) return this.writeHandler(chunk, cb);
		cb?.(null);
		return true;
	}

	end(): this {
		return this;
	}

	destroy(): this {
		if (this.destroyed) return this;
		this.destroyed = true;
		if (this.autoEmitCloseOnDestroy) queueMicrotask(() => this.emit("close"));
		return this;
	}
}

async function waitForCondition<T>(
	fn: () => T | Promise<T>,
	pred: (val: T) => boolean,
	timeoutMs = 4_000,
	intervalMs = 20,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let last!: T;
	while (Date.now() < deadline) {
		last = await fn();
		if (pred(last)) return last;
		await new Promise((r) => setTimeout(r, intervalMs));
	}
	return fn();
}

const baseSpawnOpts = {
	cwd: process.cwd(),
	env: process.env,
	sandboxed: false,
	mode: "lightweight",
	backend: "lightweight",
	timeoutMs: 50,
} as const;

function recorder(messages: BackgroundTaskInboxMessage[]) {
	return {
		async getActor(id: string) {
			return { id, kind: "worker", status: "idle", parentId: "root" };
		},
		async postInbox(msg: BackgroundTaskInboxMessage) {
			messages.push(msg);
			return true;
		},
	};
}

describe("Background process spawning, output promotion, notifier lookup, and crash recovery", () => {
	it("notifier treats ACTOR_NOT_FOUND alongside NOT_FOUND as null and throws on other RPC errors", async (t) => {
		const tmpDir = makeTempDir("leaf-i3684-bg-");
		const sockPath = path.join(tmpDir, "kernel.sock");
		const server = net.createServer((conn) => {
			conn.setEncoding("utf8");
			let buf = "";
			conn.on("data", (chunk: string) => {
				buf += chunk;
				let idx = buf.indexOf("\n");
				while (idx !== -1) {
					const line = buf.slice(0, idx).trim();
					buf = buf.slice(idx + 1);
					if (line) {
						const req = JSON.parse(line) as { id: string; op: string; actorId?: string };
						const resp =
							req.actorId === "missing-actor-code"
								? { id: req.id, ok: false, error: { code: "ACTOR_NOT_FOUND", message: "Actor not found" } }
								: req.actorId === "missing-generic-code"
									? { id: req.id, ok: false, error: { code: "NOT_FOUND", message: "Not found" } }
									: req.actorId === "internal-err"
										? { id: req.id, ok: false, error: { code: "INTERNAL_ERROR", message: "db locked" } }
										: {
												id: req.id,
												ok: true,
												data: { id: req.actorId, kind: "worker", status: "running", parentId: "root", projectId: "proj-1" },
											};
						conn.write(`${JSON.stringify(resp)}\n`);
					}
					idx = buf.indexOf("\n");
				}
			});
		});
		await new Promise<void>((resolve) => server.listen(sockPath, resolve));
		t.after(async () => {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			rmTempDir(tmpDir);
		});

		const notifier = createKernelSocketNotifier(sockPath);
		assert.equal(await notifier.getActor!("missing-actor-code"), null);
		assert.equal(await notifier.getActor!("missing-generic-code"), null);
		assert.deepEqual(await notifier.getActor!("worker-1"), {
			id: "worker-1",
			kind: "worker",
			status: "running",
			parentId: "root",
			projectId: "proj-1",
		});
		await assert.rejects(() => notifier.getActor!("internal-err"), /db locked/);
	});

	for (const asyncHook of [false, true]) {
		it(`reaps child and cleans up once on ${asyncHook ? "async rejection" : "sync throw"}`, async () => {
			let pid = 0;
			let cleanups = 0;
			const error = new Error("hook");
			await assert.rejects(
				spawnBackgroundableProcess(process.execPath, ["-e", "setTimeout(()=>{}, 3000)"], {
					...baseSpawnOpts,
					onSpawn(child) {
						pid = child;
						if (asyncHook) return Promise.reject(error);
						throw error;
					},
					onCloseCleanup() {
						cleanups++;
					},
				}),
				(err) => err === error,
			);
			assert.ok(pid > 0);
			assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
			assert.equal(cleanups, 1);
		});
	}

	it("successful hook leaves the timeout handle managed through exit", async (t) => {
		const cwd = makeTempDir("leaf-hook-exit-");
		t.after(() => rmTempDir(cwd));
		const gate = path.join(cwd, "release");
		let cleanups = 0;
		let pid = 0;
		const code = `const fs=require("node:fs");const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(gate)})){clearInterval(t);}},10);setTimeout(()=>process.exit(1),5000).unref();`;
		const result = await spawnBackgroundableProcess(process.execPath, ["-e", code], {
			...baseSpawnOpts,
			async onSpawn(child) {
				pid = child;
			},
			onCloseCleanup() {
				cleanups++;
			},
		});
		assert.equal(result.kind, "wait_timeout");
		assert.equal(result.handle.pid, pid);
		assert.equal(cleanups, 0);
		await writeFile(gate, "");
		assert.equal((await result.handle.exitPromise).exitCode, 0);
		assert.equal(cleanups, 1);
	});

	for (const size of [1024, 4096, 17 * 1024 * 1024]) {
		it(`preserves counts, truncation and true tails for ${size} bytes across promotion`, async (t) => {
			const cwd = makeTempDir("leaf-output-");
			t.after(() => rmTempDir(cwd));
			const large = size > 4096;
			const more = size === 4096;
			const code = `
				const fs = require("node:fs");
				const timer = setInterval(() => {
					if (!fs.existsSync("resume")) return;
					clearInterval(timer);
					if (${more}) { process.stdout.write("late"); process.stderr.write("last"); }
				}, 10);
				setTimeout(() => process.exit(1), 15000).unref();
				process.stdout.write("a".repeat(${size - 3}) + "END");
				process.stderr.write("b".repeat(${size - 3}) + "尾");
			`;
			let received = 0;
			const count = (chunk: Buffer) => {
				received += chunk.length;
			};
			const result = await spawnBackgroundableProcess(process.execPath, ["-e", code], {
				...baseSpawnOpts,
				cwd,
				maxOutputBytes: large ? undefined : 1024,
				timeoutMs: large ? 600 : 50,
				onStdout: count,
				onStderr: count,
			});
			assert.equal(result.kind, "wait_timeout");
			const { handle } = result;
			t.after(() => handle.kill());
			for (let i = 0; received < size * 2 && i < 500; i++) await delay(10);
			const before = handle.readOutput(3);
			assert.equal(before.stdoutBytes, size);
			assert.equal(before.stderrBytes, size);
			assert.equal(before.truncated, size > 1024);
			assert.equal(before.stdoutTail, "END");
			assert.equal(before.stderrTail, "尾");
			const limit = large ? 2048 : DEFAULT_BG_MAX_STREAM_BYTES;
			handle.promoteToBackground(limit);
			await writeFile(path.join(cwd, "resume"), "");
			assert.equal((await handle.exitPromise).exitCode, 0);
			const after = handle.readOutput(7);
			assert.equal(after.stdoutBytes, size + (more ? 4 : 0));
			assert.equal(after.stderrBytes, size + (more ? 4 : 0));
			assert.equal(after.truncated, before.truncated);
			assert.ok(after.stdoutTail.endsWith(more ? "ENDlate" : "END"));
			assert.ok(after.stderrTail.endsWith(more ? "尾last" : "尾"));
			assert.equal(handle.readOutput(0).stdoutTail, "");
			const { stdout, stderr, ...tail } = after;
			assert.deepEqual(handle.readOutputTail(7), tail);
			for (const stream of [stdout, stderr]) {
				assert.ok(Buffer.byteLength(stream) <= limit + 64);
				if (large) assert.ok(stream.includes(`omitted ${size - limit} bytes`));
			}
		});
	}

	it("replays a successful exit after notifier downtime", { skip: process.platform === "win32" }, async (t) => {
		const cwd = makeTempDir();
		t.after(() => rmTempDir(cwd));
		const stateFilePath = path.join(cwd, "state.json");
		const registry = new BackgroundTaskRegistry({
			stateFilePath,
			notifier: {
				async getActor() {
					throw new Error("ECONNREFUSED");
				},
				async postInbox() {
					throw new Error("ECONNREFUSED");
				},
			},
		});
		const run = await spawnBackgroundableProcess("/bin/sleep", ["0.25"], { ...baseSpawnOpts, cwd, timeoutMs: 30 });
		assert.equal(run.kind, "wait_timeout");
		assert.ok(
			registry.promoteProcess({
				handle: run.handle,
				command: "/bin/sleep 0.25",
				cwd,
				actorId: "worker",
				actorKind: "worker",
				parentId: "root",
			}).ok,
		);
		await run.handle.exitPromise;
		await registry.close();
		assert.equal(JSON.parse(fs.readFileSync(stateFilePath, "utf8")).tasks[0].state, "pending_notify");
		const messages: BackgroundTaskInboxMessage[] = [];
		const restarted = new BackgroundTaskRegistry({ stateFilePath, notifier: recorder(messages) });
		t.after(() => restarted.close());
		assert.equal((await restarted.reconcileInterruptedTasks()).delivered, 1);
		const { payload } = messages[0]!;
		assert.equal(payload.status, "exited");
		assert.equal(payload.exitCode, 0);
		assert.equal(payload.signal, null);
		assert.equal(payload.interrupted, false);
		assert.equal(payload.killReason, undefined);
		assert.equal(payload.killedBy, undefined);
	});

	it("reaps the detached group after daemon SIGKILL before notifying", {
		skip: process.platform !== "linux",
		timeout: 15000,
	}, async (t) => {
		const cwd = makeTempDir();
		t.after(() => rmTempDir(cwd));
		const socketPath = path.join(cwd, "execd.sock");
		const stateFilePath = path.join(cwd, "state.json");
		const options = { socketPath, sandboxMode: "local" as const, env: { ...daemonEnv, LEAF_DATA_DIR: cwd } };
		const child = spawn(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
				import { createExecdDaemon, createExecdClient } from "${new URL("../src/index.ts", import.meta.url).href}";
				const daemon = createExecdDaemon({ ...${JSON.stringify(options)},
					backgroundTaskOptions: { stateFilePath: ${JSON.stringify(stateFilePath)} }, log: () => {} });
				await daemon.start();
				const client = createExecdClient({ socketPath: ${JSON.stringify(socketPath)} });
				const dir = ${JSON.stringify(cwd)};
				await client.execute(
					{ callId: "orphan", tool: "bash", args: { command: "echo $$ > pid; while [ ! -f gate ]; do sleep 0.02; done; echo done > mark", timeoutMs: 80 } },
					{ workDir: dir, worktreeRoot: dir, actorId: "worker", actorKind: "worker", parentId: "root" },
				);
				await daemon.backgroundTasks.flushState();
				process.send("ready");
			`,
			],
			{ stdio: ["ignore", "ignore", "inherit", "ipc"] },
		);
		t.after(() => {
			if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
		});
		const exit = once(child, "exit");
		assert.equal((await Promise.race([once(child, "message"), exit]))[0], "ready");
		const state = JSON.parse(fs.readFileSync(stateFilePath, "utf8"));
		const pid = Number(fs.readFileSync(path.join(cwd, "pid"), "utf8"));
		assert.equal(state.tasks[0].group.pid, pid);
		child.kill("SIGKILL");
		assert.equal((await exit)[1], "SIGKILL");
		assert.equal(isZombieState(readProcessIdentity(pid)?.state), false);
		process.kill(pid, 0);

		const stalePath = path.join(cwd, "stale.json");
		state.tasks[0].group.startTime = "0";
		fs.writeFileSync(stalePath, JSON.stringify(state));
		const stale = new BackgroundTaskRegistry({ stateFilePath: stalePath, notifier: recorder([]) });
		await stale.reconcileInterruptedTasks();
		await stale.close();
		assert.equal(isZombieState(readProcessIdentity(pid)?.state), false);
		process.kill(pid, 0);

		const messages: BackgroundTaskInboxMessage[] = [];
		const notifier = recorder(messages);
		let aliveAtDelivery = true;
		const daemon = createExecdDaemon({
			...options,
			backgroundTaskOptions: {
				stateFilePath,
				notifier: {
					...notifier,
					async postInbox(msg) {
						const current = readProcessIdentity(pid);
						aliveAtDelivery = !!current && !isZombieState(current.state);
						return notifier.postInbox(msg);
					},
				},
			},
			log: () => {},
		});
		t.after(() => daemon.close());
		await daemon.start();
		assert.equal(messages.length, 1);
		assert.equal(aliveAtDelivery, false);
		assert.equal(messages[0]!.payload.status, "killed");
		assert.equal(messages[0]!.payload.killReason, "execd_restarted");
		assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
		await writeFile(path.join(cwd, "gate"), "");
		await delay(40);
		assert.equal(fs.existsSync(path.join(cwd, "mark")), false);
	});

	it("escalates when a detached process ignores SIGTERM", { skip: process.platform !== "linux" }, async (t) => {
		const cwd = makeTempDir();
		t.after(() => rmTempDir(cwd));
		const stateFilePath = path.join(cwd, "state.json");
		const registry = new BackgroundTaskRegistry({ stateFilePath, notifier: recorder([]) });
		t.after(() => registry.close());
		const command = "trap '' TERM; exec /bin/sleep 5";
		const run = await spawnBackgroundableProcess("/bin/bash", ["-c", command], { ...baseSpawnOpts, cwd, timeoutMs: 100 });
		assert.equal(run.kind, "wait_timeout");
		assert.ok(
			registry.promoteProcess({
				handle: run.handle,
				command,
				cwd,
				actorId: "worker",
				actorKind: "worker",
				parentId: "root",
			}).ok,
		);
		await registry.flushState();
		const restarted = new BackgroundTaskRegistry({ stateFilePath, notifier: recorder([]) });
		t.after(() => restarted.close());
		assert.equal((await restarted.reconcileInterruptedTasks()).delivered, 1);
		assert.equal((await run.handle.exitPromise).signal, "SIGKILL");
	});
});

describe("Background snapshot lifetime across exit and daemon replacement", () => {
	it("keeps the real exit through a concurrent promotion while actor lookup is blocked", async (t) => {
		const cwd = makeTempDir("leaf-i4967-exit-");
		const stateFilePath = path.join(cwd, "state.json");
		const lookup = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let lookups = 0;
		const live: BackgroundTaskInboxMessage[] = [];
		const notifier = recorder(live);
		const registry = new BackgroundTaskRegistry({
			stateFilePath,
			notifier: {
				...notifier,
				async getActor(id) {
					if (id === "worker-a" && ++lookups === 1) {
						lookup.resolve();
						await resume.promise;
					}
					return notifier.getActor(id);
				},
			},
		});
		t.after(async () => {
			resume.resolve();
			await registry.close();
			rmTempDir(cwd);
		});
		const a = createFakeProcessHandle({ pid: 0, stdoutTail: "result A", stderrTail: "warning A" });
		const first = registry.promoteProcess({ handle: a.handle, command: "a", cwd, actorId: "worker-a" });
		assert.ok(first.ok);
		await registry.flushState();
		a.finish({ exitCode: 7, signal: null });
		await lookup.promise;
		const beforePromotion = JSON.parse(await fsp.readFile(stateFilePath, "utf8"));
		const b = createFakeProcessHandle({ pid: 0 });
		const second = registry.promoteProcess({ handle: b.handle, command: "b", cwd, actorId: "worker-b" });
		assert.ok(second.ok);
		await registry.flushState();
		assert.equal(live.length, 0);

		const copy = path.join(cwd, "crash.json");
		await fsp.copyFile(stateFilePath, copy);
		// A retry pass on the live registry must not race the initial delivery.
		assert.equal((await registry.reconcileInterruptedTasks()).reconciled, 0);
		assert.equal(lookups, 1);
		const recovered: BackgroundTaskInboxMessage[] = [];
		const restarted = new BackgroundTaskRegistry({ stateFilePath: copy, notifier: recorder(recovered) });
		try {
			assert.equal((await restarted.reconcileInterruptedTasks()).delivered, 2);
			const result = recovered.find((msg) => msg.refId === first.snapshot.taskId)?.payload;
			assert.equal(result?.status, "exited");
			assert.equal(result.exitCode, 7);
			assert.equal(result.signal, null);
			assert.equal(result.stdoutTail, "result A");
			assert.equal(result.stderrTail, "warning A");
			assert.equal(result.interrupted, false);
			assert.equal(recovered.find((msg) => msg.refId === second.snapshot.taskId)?.payload.interrupted, true);
			assert.equal(beforePromotion.tasks[0].state, "pending_notify");
		} finally {
			await restarted.close();
		}
		resume.resolve();
		await registry.close();
		assert.equal(live.filter((msg) => msg.refId === first.snapshot.taskId).length, 1);
		assert.equal(fs.existsSync(stateFilePath), false);
	});

	it("keeps an unacknowledged post during and after close timeout, then clears it on late success", async (t) => {
		const cwd = makeTempDir("leaf-i4967-ack-");
		const stateFilePath = path.join(cwd, "state.json");
		const posting = Promise.withResolvers<void>();
		const ack = Promise.withResolvers<boolean>();
		const registry = new BackgroundTaskRegistry({
			stateFilePath, closeNotifyTimeoutMs: 50,
			notifier: {
				...recorder([]),
				postInbox() {
					posting.resolve();
					return ack.promise;
				},
			},
		});
		// The registry's own shutdown deadline is unref'ed.
		const watchdog = setTimeout(() => ack.resolve(false), 5_000);
		t.after(async () => {
			clearTimeout(watchdog);
			ack.resolve(true);
			await registry.close();
			rmTempDir(cwd);
		});
		const proc = createFakeProcessHandle({ pid: 0 });
		const promoted = registry.promoteProcess({ handle: proc.handle, command: "a", cwd, actorId: "worker" });
		assert.ok(promoted.ok);
		await registry.flushState();
		proc.finish({ exitCode: 0, signal: null });
		await posting.promise;
		const closing = registry.close();
		await registry.flushState();
		const during = JSON.parse(await fsp.readFile(stateFilePath, "utf8"));
		assert.equal(during.tasks[0].state, "pending_notify");
		await closing;
		assert.deepEqual(JSON.parse(await fsp.readFile(stateFilePath, "utf8")).tasks, during.tasks);
		ack.resolve(true);
		await waitForCondition(() => fs.existsSync(stateFilePath), (exists) => !exists);
		assert.equal(fs.existsSync(stateFilePath), false);
	});

	it("preserves the replacement daemon's active snapshot when the old daemon finishes draining", {
		skip: process.platform === "win32",
	}, async (t) => {
		const cwd = makeTempDir("leaf-i4967-roll-");
		const socketPath = path.join(cwd, "execd.sock");
		const options = {
			socketPath, sandboxMode: "local" as const, worktreeGc: false as const, delegateHomeGcIntervalMs: 0,
			env: { ...daemonEnv, LEAF_DATA_DIR: cwd }, backgroundTaskOptions: { notifier: recorder([]) }, log: () => {},
		};
		const old = createExecdDaemon(options);
		const next = createExecdDaemon(options);
		const stateFilePath = old.backgroundTasks.stateFilePath;
		const client = createExecdClient({ socketPath });
		const drain = Promise.withResolvers<void>();
		const dispose = old.delegateAdapter.dispose.bind(old.delegateAdapter);
		t.mock.method(old.delegateAdapter, "dispose", async () => {
			await drain.promise;
			await dispose();
		});
		try {
			await old.start();
			const closing = old.close("rolling-restart");
			await next.start();
			const bg = await client.execute(
				{ tool: "bash", args: { command: "sleep 30", timeoutMs: 50 } },
				{ workDir: cwd, worktreeRoot: cwd, actorId: "worker", actorKind: "worker", parentId: "root" },
			);
			assert.equal(bg.backgrounded, true);
			const snapshot = await fsp.readFile(stateFilePath, "utf8");
			assert.equal(JSON.parse(snapshot).tasks[0].taskId, bg.taskId);
			drain.resolve();
			await closing;
			assert.equal(await fsp.readFile(stateFilePath, "utf8"), snapshot);
			assert.equal((await client.bgActive()).activeCount, 1);
		} finally {
			drain.resolve();
			await client.close();
			await old.close();
			await next.close();
			rmTempDir(cwd);
		}
	});

	it("does not let late writes or retries of an old registry take over a newer snapshot", async (t) => {
		const cwd = makeTempDir("leaf-i4967-write-");
		const stateFilePath = path.join(cwd, "state.json");
		const oldPosts: BackgroundTaskInboxMessage[] = [];
		const old = new BackgroundTaskRegistry({ stateFilePath, notifier: recorder(oldPosts) });
		const next = new BackgroundTaskRegistry({ stateFilePath, notifier: recorder([]) });
		t.after(async () => {
			await old.close();
			await next.close();
			rmTempDir(cwd);
		});
		await old.reconcileInterruptedTasks();
		const a = createFakeProcessHandle({ pid: 0 });
		assert.ok(old.promoteProcess({ handle: a.handle, command: "a", cwd, actorId: "worker-a" }).ok);
		await old.flushState();
		assert.equal((await next.reconcileInterruptedTasks()).delivered, 1);
		const b = createFakeProcessHandle({ pid: 0 });
		assert.ok(next.promoteProcess({ handle: b.handle, command: "b", cwd, actorId: "worker-b" }).ok);
		await next.flushState();
		const snapshot = await fsp.readFile(stateFilePath, "utf8");
		await old.flushState();
		assert.equal(await fsp.readFile(stateFilePath, "utf8"), snapshot);
		assert.equal((await old.reconcileInterruptedTasks()).reconciled, 0);
		assert.equal(oldPosts.length, 0);
		await old.close();
		assert.equal(await fsp.readFile(stateFilePath, "utf8"), snapshot);
	});

	it("expires only stale notifications and retries an equally old active group until verified reap", async (t) => {
		const cwd = makeTempDir("leaf-i4967-age-");
		const stateFilePath = path.join(cwd, "state.json");
		const now = Date.now();
		const then = now - MAX_PERSISTED_PENDING_AGE_MS - 1;
		const common = { actorId: "worker", command: "long", cwd, startedAt: then, updatedAt: then };
		const group = { pid: 91001, startTime: "123", bootId: "boot" };
		await writeFile(stateFilePath, JSON.stringify({
			version: 1, instanceId: "previous", daemonPid: 91000, updatedAt: then,
			tasks: [
				{ ...common, taskId: "bg_active", state: "active", group },
				{ ...common, taskId: "bg_expired", state: "pending_notify", terminalStatus: "exited", finishedAt: then },
			],
		}));
		const messages: BackgroundTaskInboxMessage[] = [];
		let boot: string | undefined;
		let alive = true;
		const signals: string[] = [];
		const restarted = new BackgroundTaskRegistry({
			stateFilePath, now: () => now, notifier: recorder(messages), reconcileRetryDelaysMs: [],
			processOps: {
				platform: "linux", selfPid: 91002, getBootId: () => boot,
				readIdentity: (pid) => alive && pid === group.pid ? { pid, pgid: pid, startTime: group.startTime } : null,
				listMembers: () => ({ targets: [], exemptPids: [], skippedRecycledPids: [] }),
				signalGroup: (pid, signal) => {
					signals.push(`${pid}:${signal}`);
					alive = false;
				},
			},
		});
		t.after(async () => {
			await restarted.close();
			rmTempDir(cwd);
		});
		assert.deepEqual(await restarted.reconcileInterruptedTasks(), { reconciled: 1, delivered: 0, suppressed: 0, retained: 1 });
		assert.deepEqual(signals, []);
		assert.equal(messages.length, 0);
		const persisted = JSON.parse(await fsp.readFile(stateFilePath, "utf8"));
		assert.equal(persisted.tasks.length, 1);
		assert.equal(persisted.tasks[0].state, "active");
		boot = group.bootId;
		assert.equal((await restarted.reconcileInterruptedTasks()).delivered, 1);
		assert.deepEqual(signals, ["91001:SIGTERM"]);
		assert.equal(messages.length, 1);
		assert.equal(messages[0]!.refId, "bg_active");
		assert.equal(messages[0]!.payload.interrupted, true);
		assert.equal(messages[0]!.payload.killReason, "execd_restarted");
		assert.equal(fs.existsSync(stateFilePath), false);
	});
});

describe("Background task shutdown wakeups, restart reconciliation & active query API", () => {
	it("BackgroundTaskRegistry.close() notifies each host Actor once (idempotent across concurrent & repeated close calls)", async () => {
		const posted: BackgroundTaskInboxMessage[] = [];
		const actors: Record<string, BackgroundTaskKernelActorInfo> = {
			"worker-a": { id: "worker-a", kind: "worker", status: "idle", parentId: "root" },
			"worker-b": { id: "worker-b", kind: "worker", status: "running", parentId: "root" },
		};
		const notifier: BackgroundTaskNotifier = {
			async getActor(actorId) {
				return actors[actorId] ?? null;
			},
			async postInbox(msg) {
				await new Promise((r) => setTimeout(r, 15));
				posted.push(msg);
				return true;
			},
		};

		const registry = new BackgroundTaskRegistry({ notifier, stateFilePath: null });
		const procA = createFakeProcessHandle({ pid: 1001, stdoutTail: "step-a\n" });
		const procB = createFakeProcessHandle({ pid: 1002, stderrTail: "step-b-err\n" });

		const promA = registry.promoteProcess({
			handle: procA.handle,
			command: "npm run build",
			cwd: "/tmp/wt-a",
			actorId: "worker-a",
			actorKind: "worker",
			parentId: "root",
		});
		const promB = registry.promoteProcess({
			handle: procB.handle,
			command: "npm test",
			cwd: "/tmp/wt-b",
			actorId: "worker-b",
			actorKind: "worker",
			parentId: "root",
		});
		assert.equal(promA.ok, true);
		assert.equal(promB.ok, true);
		assert.equal(registry.activeCount(), 2);

		const close1 = registry.close("execd SIGTERM");
		const close2 = registry.close("execd SIGINT");
		assert.equal(close1, close2);
		await Promise.all([close1, close2]);
		await registry.close("execd duplicate");

		assert.equal(procA.killCalls.length, 1);
		assert.equal(procB.killCalls.length, 1);
		assert.equal(posted.length, 2, `Expected exactly 2 shutdown notifications, got ${posted.length}`);

		const msgA = posted.find((m) => m.targetActorId === "worker-a");
		const msgB = posted.find((m) => m.targetActorId === "worker-b");
		assert.ok(msgA, "Expected worker-a to receive bg_task.exit notification on close()");
		assert.ok(msgB, "Expected worker-b to receive bg_task.exit notification on close()");

		assert.equal(msgA!.kind, "bg_task.exit");
		assert.equal(msgA!.readUrgency, "now");
		assert.equal(msgA!.dedupKey, `bg_exit:${promA.snapshot.taskId}`);
		assert.equal(msgA!.payload.status, "killed");
		assert.equal(msgA!.payload.killedBy, "daemon");
		assert.equal(msgA!.payload.killReason, "execd SIGTERM");
		assert.equal(msgA!.payload.interrupted, true);
		assert.match(String(msgA!.payload.text), /execd shut down/i);
		assert.match(String(msgA!.payload.stdoutTail), /step-a/);

		assert.equal(msgB!.kind, "bg_task.exit");
		assert.equal(msgB!.payload.interrupted, true);
		assert.equal(msgB!.payload.killedBy, "daemon");
		assert.equal(msgB!.payload.killReason, "execd SIGTERM");
	});

	it("notifies once before close() returns even when a stubborn child exceeds teardownWaitBoundMs and exits later", async () => {
		const posted: BackgroundTaskInboxMessage[] = [];
		const registry = new BackgroundTaskRegistry({
			notifier: recorder(posted),
			stateFilePath: null,
			teardownWaitBoundMs: 60,
			closeNotifyTimeoutMs: 500,
		});
		const stubborn = createFakeProcessHandle({ pid: 2001, autoExitOnKill: false });
		const prom = registry.promoteProcess({
			handle: stubborn.handle,
			command: "stubborn-cmd",
			cwd: "/tmp/wt",
			actorId: "worker-stubborn",
			actorKind: "worker",
			parentId: "root",
		});
		assert.equal(prom.ok, true);

		await registry.close("execd restart");
		assert.equal(stubborn.killCalls.length, 1);
		assert.equal(posted.length, 1, "Stubborn task must still emit interruption wakeup before close() resolves");
		assert.equal(posted[0]!.targetActorId, "worker-stubborn");
		assert.equal(posted[0]!.payload.interrupted, true);
		assert.equal(posted[0]!.payload.killReason, "execd restart");

		stubborn.finish({ exitCode: null, signal: "SIGKILL" });
		await new Promise((r) => setTimeout(r, 40));
		assert.equal(posted.length, 1, "Late process exit after close() must not send duplicate notification");
	});

	it("preserves in-flight natural exit wakeup during close() while keeping suppressed/self kills silent", async () => {
		const posted: BackgroundTaskInboxMessage[] = [];
		const registry = new BackgroundTaskRegistry({ notifier: recorder(posted), stateFilePath: null });

		let releaseCleanup!: () => void;
		const cleanupGate = new Promise<void>((res) => {
			releaseCleanup = res;
		});
		const procNatural = createFakeProcessHandle({ pid: 3001, autoExitOnKill: false });
		const promNatural = registry.promoteProcess({
			handle: procNatural.handle,
			command: "echo natural",
			cwd: "/tmp/wt",
			actorId: "worker-natural",
			actorKind: "worker",
			parentId: "root",
			cleanupCgroup: () => cleanupGate,
		});
		assert.equal(promNatural.ok, true);

		const procActorKilled = createFakeProcessHandle({ pid: 3002 });
		const promActorKilled = registry.promoteProcess({
			handle: procActorKilled.handle,
			command: "sleep 60",
			cwd: "/tmp/wt",
			actorId: "worker-doomed",
			actorKind: "worker",
			parentId: "root",
		});
		assert.equal(promActorKilled.ok, true);

		const procSelfKilled = createFakeProcessHandle({ pid: 3003 });
		const promSelfKilled = registry.promoteProcess({
			handle: procSelfKilled.handle,
			command: "sleep 60",
			cwd: "/tmp/wt",
			actorId: "worker-self",
			actorKind: "worker",
			parentId: "root",
		});
		assert.equal(promSelfKilled.ok, true);

		await registry.killActorTasks("worker-doomed", "actor.kill");
		await registry.kill({
			callerActorId: "worker-self",
			callerActorKind: "worker",
			taskId: promSelfKilled.snapshot.taskId,
			reason: "user_cancel",
		});

		procNatural.finish({ exitCode: 0, signal: null });
		await new Promise((r) => setTimeout(r, 10));
		const closePromise = registry.close("execd SIGTERM");
		await new Promise((r) => setTimeout(r, 15));
		releaseCleanup();
		await closePromise;

		assert.equal(posted.length, 1, `Expected only the natural exit wakeup, got: ${JSON.stringify(posted)}`);
		assert.equal(posted[0]!.targetActorId, "worker-natural");
		assert.equal(posted[0]!.payload.status, "exited");
		assert.equal(posted[0]!.payload.exitCode, 0);
	});

	it("persists undelivered shutdown notifications & crash-orphaned active tasks (without secrets) and reconciles once on restart", async () => {
		const tmpDir = makeTempDir("leaf-i4133-persist-");
		const stateFilePath = path.join(tmpDir, "execd.sock.bg-tasks.json");

		try {
			const downNotifier: BackgroundTaskNotifier = {
				async getActor() {
					throw new Error("ECONNREFUSED");
				},
				async postInbox() {
					return false;
				},
			};
			const reg1 = new BackgroundTaskRegistry({ notifier: downNotifier, stateFilePath });
			const proc1 = createFakeProcessHandle({ pid: 4001 });
			const prom1 = reg1.promoteProcess({
				handle: proc1.handle,
				command: "long-compile",
				cwd: "/tmp/wt1",
				actorId: "worker-offline",
				actorKind: "worker",
				parentId: "root",
				bgNotifyToken: "super-secret-token-must-never-be-persisted",
			});
			assert.equal(prom1.ok, true);
			await reg1.close("execd SIGTERM");

			assert.equal(fs.existsSync(stateFilePath), true, "Pending notification state file must exist after failed delivery");
			const rawPending = fs.readFileSync(stateFilePath, "utf8");
			assert.equal(rawPending.includes("super-secret-token-must-never-be-persisted"), false, "bgNotifyToken must NEVER be written to disk");
			assert.match(rawPending, /"state":"pending_notify"/);

			const recoveredMsgs: BackgroundTaskInboxMessage[] = [];
			const healthyNotifier = recorder(recoveredMsgs);
			const reg2 = new BackgroundTaskRegistry({ notifier: healthyNotifier, stateFilePath });
			const rec1 = await reg2.reconcileInterruptedTasks("execd_restarted");
			assert.deepEqual(rec1, { reconciled: 1, delivered: 1, suppressed: 0, retained: 0 });
			assert.equal(recoveredMsgs.length, 1);
			assert.equal(recoveredMsgs[0]!.targetActorId, "worker-offline");
			assert.equal(recoveredMsgs[0]!.payload.taskId, prom1.snapshot.taskId);
			assert.equal(recoveredMsgs[0]!.payload.killReason, "execd SIGTERM");
			assert.equal(recoveredMsgs[0]!.payload.interrupted, true);
			assert.equal(fs.existsSync(stateFilePath), false, "State file must be unlinked once all pending records are delivered");

			const recRepeat = await reg2.reconcileInterruptedTasks("execd_restarted");
			assert.deepEqual(recRepeat, { reconciled: 0, delivered: 0, suppressed: 0, retained: 0 });
			assert.equal(recoveredMsgs.length, 1);

			const regCrash = new BackgroundTaskRegistry({ notifier: healthyNotifier, stateFilePath });
			const procCrash = createFakeProcessHandle({ pid: 4002, autoExitOnKill: false });
			const promCrash = regCrash.promoteProcess({
				handle: procCrash.handle,
				command: "cargo test",
				cwd: "/tmp/wt2",
				actorId: "worker-crashed",
				actorKind: "worker",
				parentId: "root",
			});
			assert.equal(promCrash.ok, true);
			await regCrash.flushState();
			assert.equal(fs.existsSync(stateFilePath), true);
			assert.match(fs.readFileSync(stateFilePath, "utf8"), /"state":"active"/);

			let kernelUp = false;
			const flakyMsgs: BackgroundTaskInboxMessage[] = [];
			const flakyNotifier: BackgroundTaskNotifier = {
				async getActor(actorId) {
					if (!kernelUp) throw new Error("ECONNREFUSED");
					return { id: actorId, kind: "worker", status: "idle", parentId: "root" };
				},
				async postInbox(msg) {
					if (!kernelUp) return false;
					flakyMsgs.push(msg);
					return true;
				},
			};
			const regRestarted = new BackgroundTaskRegistry({
				notifier: flakyNotifier,
				stateFilePath,
				reconcileRetryDelaysMs: [35, 100],
			});
			const firstAttempt = await regRestarted.reconcileInterruptedTasks("execd_restarted");
			assert.deepEqual(firstAttempt, { reconciled: 1, delivered: 0, suppressed: 0, retained: 1 });
			assert.equal(flakyMsgs.length, 0);

			kernelUp = true;
			await waitForCondition(() => flakyMsgs.length, (len) => len === 1, 2_000, 15);
			assert.equal(flakyMsgs.length, 1);
			assert.equal(flakyMsgs[0]!.targetActorId, "worker-crashed");
			assert.equal(flakyMsgs[0]!.payload.taskId, promCrash.snapshot.taskId);
			assert.equal(flakyMsgs[0]!.payload.killReason, "execd_restarted");
			assert.equal(flakyMsgs[0]!.payload.interrupted, true);
			await waitForCondition(() => fs.existsSync(stateFilePath), (exists) => !exists, 1_000, 15);
			assert.equal(fs.existsSync(stateFilePath), false);

			await regRestarted.close();
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("exposes bg.active query API (registry + daemon RPC + client), isolates guest proxy, and delivers daemon.close() wakeup to Kernel inbox without restart duplicates", async () => {
		const base = makeTempDir("leaf-i4133-e2e-");
		const worktree = path.join(base, "wt");
		fs.mkdirSync(worktree, { recursive: true });
		const dbPath = path.join(base, "state.db");
		const kernelSock = path.join(base, "kernel.sock");
		const execdSock = path.join(base, "execd.sock");

		const db = openKernelDb(dbPath);
		const kernel = new KernelServer(db, { socketPath: kernelSock, execdSockPath: execdSock, groupCommitMs: 2 });
		const kClient = new KernelClient(kernelSock);
		const daemon1 = createExecdDaemon({
			socketPath: execdSock,
			sandboxMode: "local",
			env: { ...daemonEnv, LEAF_DATA_DIR: base, LEAF_KERNEL_SOCK: kernelSock, LEAF_STATE_DB: dbPath },
			log: () => {},
		});
		const client1 = createExecdClient({ socketPath: execdSock });

		let daemon2: ReturnType<typeof createExecdDaemon> | null = null;
		let client2: ReturnType<typeof createExecdClient> | null = null;
		let guestProxy: Awaited<ReturnType<typeof createWorkerCapabilityProxy>> | null = null;

		try {
			await kernel.start();
			await kClient.connect();
			for (const actor of [
				{ id: "root", kind: "root" as const, name: "Master", status: "idle", workDir: worktree },
				{ id: "worker-1", kind: "worker" as const, name: "Worker1", parentId: "root", status: "idle", workDir: worktree },
				{ id: "worker-2", kind: "worker" as const, name: "Worker2", parentId: "root", status: "running", workDir: worktree },
			]) {
				await kClient.request({ op: "actor.upsert", actor });
			}
			await daemon1.start();

			assert.equal(daemon1.backgroundTasks.hasActiveTasks(), false);
			assert.equal(daemon1.backgroundTasks.hasActiveTasks("worker-1"), false);
			assert.deepEqual(await client1.bgActive(), { activeCount: 0, hasActive: false, activeByActor: {}, tasks: [] });

			const bg1 = await client1.execute(
				{ callId: "c-w1", tool: "bash", args: { command: "echo W1_START && sleep 30", timeoutMs: 80 } },
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-1", actorKind: "worker", parentId: "root" },
			);
			const bg2 = await client1.execute(
				{ callId: "c-w2", tool: "bash", args: { command: "echo W2_START && sleep 30", timeoutMs: 80 } },
				{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-2", actorKind: "worker", parentId: "root" },
			);
			assert.equal(bg1.backgrounded, true);
			assert.equal(bg2.backgrounded, true);

			assert.equal(daemon1.backgroundTasks.hasActiveTasks(), true);
			assert.equal(daemon1.backgroundTasks.hasActiveTasks("worker-1"), true);
			assert.equal(daemon1.backgroundTasks.hasActiveTasks("worker-none"), false);

			const allActive = await client1.bgActive();
			assert.equal(allActive.activeCount, 2);
			assert.equal(allActive.hasActive, true);
			assert.deepEqual(allActive.activeByActor, { "worker-1": 1, "worker-2": 1 });
			assert.equal(allActive.tasks.length, 2);
			assert.equal("stdoutTail" in (allActive.tasks[0] as unknown as Record<string, unknown>), false);

			const onlyW1 = await client1.bgActive({ actorId: "worker-1" });
			assert.equal(onlyW1.activeCount, 1);
			assert.equal(onlyW1.hasActive, true);
			assert.deepEqual(onlyW1.activeByActor, { "worker-1": 1 });
			assert.equal(onlyW1.tasks[0]!.taskId, bg1.taskId);
			assert.equal(onlyW1.tasks[0]!.actorId, "worker-1");

			const batchActive = await client1.bgActive({ actorIds: ["worker-2", "worker-missing"] });
			assert.equal(batchActive.activeCount, 1);
			assert.equal(batchActive.hasActive, true);
			assert.equal(batchActive.tasks[0]!.taskId, bg2.taskId);

			assert.deepEqual(await client1.bgActive({ actorIds: [] }), { activeCount: 0, hasActive: false, activeByActor: {}, tasks: [] });

			await assert.rejects(
				() => client1.bgActive({ actorId: 123 as unknown as string }),
				(err: unknown) => err instanceof ExecdClientError && err.code === "INVALID_PARAMS",
			);
			await assert.rejects(
				() => client1.bgActive({ actorIds: [123 as unknown as string] }),
				(err: unknown) => err instanceof ExecdClientError && err.code === "INVALID_PARAMS",
			);

			guestProxy = createWorkerCapabilityProxy({
				upstreamSocketPath: kernelSock,
				socketPath: path.join(base, "guest-proxy.sock"),
				actorId: "worker-1",
				actorKind: "worker",
				parentId: "root",
				bgHandler: (op, p) => daemon1.backgroundTasks.handleRpc(op, p),
			});
			await guestProxy.start();
			const guestResp = await sendRawUnixRpc(guestProxy.socketPath, { id: "g-1", op: "bg.active" });
			assert.equal(guestResp.ok, false);
			assert.equal((guestResp.error as { code?: string })?.code, "PERMISSION_DENIED");
			await guestProxy.close();
			guestProxy = null;

			await client1.close();
			await daemon1.close("SIGTERM");

			const w1Rows = db.raw
				.prepare("SELECT sender_id, kind, read_urgency, payload FROM inbox WHERE target_actor_id = ? AND kind = 'bg_task.exit'")
				.all("worker-1") as Array<{ sender_id: string; kind: string; read_urgency: string; payload: string }>;
			const w2Rows = db.raw
				.prepare("SELECT sender_id, kind, read_urgency, payload FROM inbox WHERE target_actor_id = ? AND kind = 'bg_task.exit'")
				.all("worker-2") as Array<{ sender_id: string; kind: string; read_urgency: string; payload: string }>;

			assert.equal(w1Rows.length, 1, "Idle worker-1 must receive bg_task.exit interruption wakeup on daemon.close()");
			assert.equal(w2Rows.length, 1, "worker-2 must receive bg_task.exit interruption wakeup on daemon.close()");
			assert.equal(w1Rows[0]!.read_urgency, "now");
			const w1Payload = JSON.parse(w1Rows[0]!.payload) as Record<string, unknown>;
			assert.equal(w1Payload.taskId, bg1.taskId);
			assert.equal(w1Payload.status, "killed");
			assert.equal(w1Payload.killedBy, "daemon");
			assert.equal(w1Payload.killReason, "execd SIGTERM");
			assert.equal(w1Payload.interrupted, true);
			assert.equal(fs.existsSync(`${execdSock}.bg-tasks.json`), false);

			daemon2 = createExecdDaemon({
				socketPath: execdSock,
				sandboxMode: "local",
				env: { ...daemonEnv, LEAF_DATA_DIR: base, LEAF_KERNEL_SOCK: kernelSock, LEAF_STATE_DB: dbPath },
				log: () => {},
			});
			await daemon2.start();
			client2 = createExecdClient({ socketPath: execdSock });
			assert.deepEqual(await client2.bgActive(), { activeCount: 0, hasActive: false, activeByActor: {}, tasks: [] });

			const w1RowsAfterRestart = db.raw
				.prepare("SELECT seq FROM inbox WHERE target_actor_id = ? AND kind = 'bg_task.exit'")
				.all("worker-1") as Array<{ seq: number }>;
			assert.equal(w1RowsAfterRestart.length, 1, "Restarting execd after successful close delivery must not duplicate bg_task.exit");
		} finally {
			if (guestProxy) await guestProxy.close().catch(() => {});
			if (client2) await client2.close().catch(() => {});
			if (daemon2) await daemon2.close().catch(() => {});
			await client1.close().catch(() => {});
			await daemon1.close().catch(() => {});
			await kClient.close().catch(() => {});
			await kernel.close().catch(() => {});
			db.close();
			await fsp.rm(base, { recursive: true, force: true });
		}
	});
});

describe("ExecdClient stale socket isolation & knownActorLineage bounded eviction", () => {
	it("ignores delayed data/error/close from a failed old socket without corrupting new socket buffer or killing in-flight requests", async () => {
		const sock1 = new FakeSocket();
		sock1.autoEmitCloseOnDestroy = false;
		const sock2 = new FakeSocket();
		const created: FakeSocket[] = [sock1, sock2];
		let idx = 0;

		const createConnMock = mock.method(net, "createConnection", (() => {
			const next = created[idx++];
			assert.ok(next, "unexpected extra net.createConnection call");
			queueMicrotask(() => next.emit("connect"));
			return next as unknown as net.Socket;
		}) as typeof net.createConnection);

		const client = createExecdClient({ socketPath: "/tmp/i4083-fake-execd.sock", defaultTimeoutMs: 5_000 });

		try {
			let writeCount = 0;
			sock1.writeHandler = (_frame, cb) => {
				writeCount += 1;
				if (writeCount === 1) {
					cb?.(null);
					return true;
				}
				queueMicrotask(() => cb?.(new Error("EPIPE: broken pipe")));
				return false;
			};

			const req1 = client.ping(5_000);
			await new Promise((r) => setImmediate(r));
			assert.equal(sock1.writtenFrames.length, 1);

			const req2 = client.ping(5_000);
			await Promise.all([
				assert.rejects(() => req1, (err: unknown) => err instanceof ExecdClientError && err.code === "CLOSED" && /EPIPE/.test(err.message)),
				assert.rejects(() => req2, (err: unknown) => err instanceof ExecdClientError && err.code === "CLOSED" && /EPIPE/.test(err.message)),
			]);
			assert.equal(sock1.destroyed, true, "old socket must be destroyed after write failure");

			const req3 = client.ping(5_000);
			await new Promise((r) => setImmediate(r));
			assert.equal(sock2.writtenFrames.length, 1);
			const req3Parsed = JSON.parse(sock2.writtenFrames[0]!) as { id: string };

			const fullResp3 = `${JSON.stringify({ id: req3Parsed.id, ok: true, result: { ok: true, uid: 1000, gid: 1000, pid: 4242, uptimeMs: 123 } })}\n`;
			const splitAt = Math.floor(fullResp3.length / 2);
			sock2.emit("data", fullResp3.slice(0, splitAt));

			sock1.emit("data", '{"stale_corrupt_prefix":');
			sock1.emit("data", `${JSON.stringify({ id: req3Parsed.id, ok: false, error: { code: "STALE_POISON", message: "poisoned from sock1" } })}\n`);
			sock1.emit("error", new Error("delayed ECONNRESET from sock1"));
			sock1.emit("close");

			sock2.emit("data", fullResp3.slice(splitAt));
			const ping3 = await req3;
			assert.equal(ping3.ok, true);
			assert.equal(ping3.pid, 4242);

			const req4 = client.ping(5_000);
			await new Promise((r) => setImmediate(r));
			assert.equal(idx, 2, "client must reuse healthy sock2 without creating a third connection");
			assert.equal(sock2.writtenFrames.length, 2);
			const req4Parsed = JSON.parse(sock2.writtenFrames[1]!) as { id: string };
			sock2.emit("data", `${JSON.stringify({ id: req4Parsed.id, ok: true, result: { ok: true, uid: 1000, gid: 1000, pid: 9001, uptimeMs: 456 } })}\n`);
			assert.equal((await req4).pid, 9001);
		} finally {
			createConnMock.mock.restore();
			await client.close();
		}
	});

	it("fails only old socket pending requests when replaced by a new socket and ignores old socket delayed close/error/data", async () => {
		const sock1 = new FakeSocket();
		sock1.autoEmitCloseOnDestroy = false;
		const sock2 = new FakeSocket();
		const created: FakeSocket[] = [sock1, sock2];
		let idx = 0;

		const createConnMock = mock.method(net, "createConnection", (() => {
			const next = created[idx++];
			assert.ok(next, "unexpected extra net.createConnection call");
			queueMicrotask(() => next.emit("connect"));
			return next as unknown as net.Socket;
		}) as typeof net.createConnection);

		const client = createExecdClient({ socketPath: "/tmp/i4083-replace-execd.sock", defaultTimeoutMs: 5_000 });

		try {
			const req1 = client.ping(5_000);
			await new Promise((r) => setImmediate(r));
			assert.equal(sock1.writtenFrames.length, 1);

			sock1.destroyed = true;
			const req2 = client.ping(5_000);
			await assert.rejects(() => req1, (err: unknown) => err instanceof ExecdClientError && err.code === "CLOSED");

			await new Promise((r) => setImmediate(r));
			assert.equal(sock2.writtenFrames.length, 1);
			const req2Parsed = JSON.parse(sock2.writtenFrames[0]!) as { id: string };

			sock1.emit("data", "not-json-at-all");
			sock1.emit("error", new Error("stale error"));
			sock1.emit("close");

			sock2.emit("data", `${JSON.stringify({ id: req2Parsed.id, ok: true, result: { ok: true, uid: 1000, gid: 1000, pid: 7777, uptimeMs: 10 } })}\n`);
			assert.equal((await req2).pid, 7777);
		} finally {
			createConnMock.mock.restore();
			await client.close();
		}
	});

	it("enforces bounded LRU eviction in updateActorLineageCache while refreshing recency on updates", () => {
		const cache = new Map<string, ActorLineageNode>();
		updateActorLineageCache(cache, { actorId: "w1", actorKind: "worker", parentId: "root" }, { maxEntries: 3 });
		updateActorLineageCache(cache, { actorId: "w2", actorKind: "worker", parentId: "root" }, { maxEntries: 3 });
		updateActorLineageCache(cache, { actorId: "w3", actorKind: "worker", parentId: "root" }, { maxEntries: 3 });
		updateActorLineageCache(cache, { actorId: "w1", actorKind: "worker", parentId: "root" }, { maxEntries: 3 });
		updateActorLineageCache(cache, { actorId: "w4", actorKind: "worker", parentId: "root" }, { maxEntries: 3 });

		assert.equal(cache.size, 3);
		assert.equal(cache.has("w2"), false, "oldest idle actor w2 should be evicted");
		assert.equal(cache.has("w1"), true, "recently refreshed actor w1 must be retained");
		assert.equal(cache.has("w3"), true);
		assert.equal(cache.has("w4"), true);
	});

	it("protects active background task owners and their multi-hop lineage ancestors during churn", async () => {
		const registry = new BackgroundTaskRegistry({ maxKnownActorLineage: 4, log: () => {} });
		const live = createFakeProcessHandle({ pid: 424242 });

		try {
			registry.recordActorLineage({ actorId: "proj-active", actorKind: "project", parentId: "root", projectId: "proj-active" });
			registry.recordActorLineage({ actorId: "sub-coord", actorKind: "worker", parentId: "proj-active", projectId: null });
			registry.recordActorLineage({ actorId: "worker-active", actorKind: "worker", parentId: "sub-coord", projectId: null });

			const promoted = registry.promoteProcess({
				handle: live.handle,
				command: "sleep 60",
				cwd: "/tmp",
				actorId: "worker-active",
				actorKind: "worker",
				parentId: "sub-coord",
				projectId: null,
			});
			assert.equal(promoted.ok, true);
			const taskId = promoted.snapshot.taskId;

			for (let i = 0; i < 60; i += 1) {
				registry.recordActorLineage({ actorId: `ephemeral-${i}`, actorKind: "worker", parentId: "root", projectId: null });
			}

			assert.ok(registry.knownActorLineageSize <= 4, `knownActorLineage must stay bounded <= 4, got ${registry.knownActorLineageSize}`);

			const listRes = (await registry.handleRpc("bg.list", { callerActorId: "proj-active", callerActorKind: "project" })) as {
				tasks: Array<{ taskId: string }>;
			};
			assert.equal(listRes.tasks.length, 1);
			assert.equal(listRes.tasks[0]?.taskId, taskId);

			const statusRes = (await registry.handleRpc("bg.status", { callerActorId: "proj-active", callerActorKind: "project", taskId })) as {
				taskId: string;
				actorId: string;
			};
			assert.equal(statusRes.taskId, taskId);
			assert.equal(statusRes.actorId, "worker-active");
		} finally {
			live.finish({ exitCode: 0, signal: null });
			await registry.close();
		}
	});

	it("evicts lineage on actor.kill and terminal delegate.cancel, preserves on non-terminal cancel, and protects active task ancestors", async () => {
		const registry = new BackgroundTaskRegistry({ log: () => {} });
		const deps = { activeDelegates: new Map(), inFlightControllers: new Map(), backgroundTasks: registry };
		const live = createFakeProcessHandle({ pid: 424243 });

		try {
			registry.recordActorLineage({ actorId: "w-kill", actorKind: "worker", parentId: "root" });
			registry.recordActorLineage({ actorId: "w-term-reason", actorKind: "worker", parentId: "root" });
			registry.recordActorLineage({ actorId: "w-nonterm", actorKind: "worker", parentId: "root" });
			registry.recordActorLineage({ actorId: "parent-live", actorKind: "project", parentId: "root", projectId: "parent-live" });
			registry.recordActorLineage({ actorId: "child-live", actorKind: "worker", parentId: "parent-live" });
			assert.equal(registry.knownActorLineageSize, 5);

			await killDaemonActor(deps, "w-kill", "actor.kill");
			assert.equal(registry.knownActorLineageSize, 4);

			await cancelDaemonDelegateOrActor(deps, { actorId: "w-nonterm", reason: "turn_cancelled" });
			assert.equal(registry.knownActorLineageSize, 4);

			await cancelDaemonDelegateOrActor(deps, { actorId: "w-term-reason", reason: "actor_closed" });
			assert.equal(registry.knownActorLineageSize, 3);

			await cancelDaemonDelegateOrActor(deps, { actorId: "w-nonterm", reason: "custom_stop", terminal: true });
			assert.equal(registry.knownActorLineageSize, 2);

			const promoted = registry.promoteProcess({
				handle: live.handle,
				command: "sleep 60",
				cwd: "/tmp",
				actorId: "child-live",
				actorKind: "worker",
				parentId: "parent-live",
			});
			assert.equal(promoted.ok, true);
			assert.equal(registry.evictActorLineage("parent-live"), false, "must not evict ancestor of active task");
			assert.equal(registry.evictActorLineage("child-live"), false, "must not evict owner of active task");

			live.finish({ exitCode: 0, signal: null });
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(registry.evictActorLineage("child-live"), true);
			assert.equal(registry.evictActorLineage("parent-live"), true);
			assert.equal(registry.knownActorLineageSize, 0);
		} finally {
			live.finish({ exitCode: 0, signal: null });
			await registry.close();
		}
	});

	it("bounds lineage growth from resolveVerifiedCallerActorKind, purges deleted/terminal actors, and clears on close", async () => {
		const cache = new Map<string, ActorLineageNode>();
		for (let i = 0; i < 6; i += 1) {
			const kind = await resolveVerifiedCallerActorKind(`proj-${i}`, "project", undefined, {
				lineageCache: cache,
				maxLineageEntries: 3,
				lookupActorState: async (id) => ({
					known: true,
					actor: { id, kind: "project", status: "running", parentId: "root", projectId: id },
				}),
			});
			assert.equal(kind, "project");
		}
		assert.equal(cache.size, 3, "resolveVerifiedCallerActorKind must honor maxLineageEntries");

		assert.equal(cache.has("proj-5"), true);
		const missingKind = await resolveVerifiedCallerActorKind("proj-5", "project", undefined, {
			lineageCache: cache,
			maxLineageEntries: 3,
			lookupActorState: async () => ({ known: true, actor: null }),
		});
		assert.equal(missingKind, "worker");
		assert.equal(cache.has("proj-5"), false, "missing actor lookup must purge stale lineage entry");

		assert.equal(cache.has("proj-4"), true);
		await resolveVerifiedCallerActorKind("proj-4", "project", undefined, {
			lineageCache: cache,
			maxLineageEntries: 3,
			lookupActorState: async (id) => ({
				known: true,
				actor: { id, kind: "project", status: "closed", parentId: "root", projectId: id },
			}),
		});
		assert.equal(cache.has("proj-4"), false, "closed actor lookup must purge lineage entry");

		const registry = new BackgroundTaskRegistry({ log: () => {} });
		for (let i = 0; i < DEFAULT_MAX_KNOWN_ACTOR_LINEAGE + 500; i += 1) {
			registry.recordActorLineage({ actorId: `longrun-worker-${i}`, actorKind: "worker", parentId: "root" });
		}
		assert.equal(registry.knownActorLineageSize, DEFAULT_MAX_KNOWN_ACTOR_LINEAGE);
		await registry.close();
		assert.equal(registry.knownActorLineageSize, 0, "close() must clear knownActorLineage");
	});
});

describe("Cross-platform macOS/Windows background persistence recovery & anti-false-reporting guard (R82)", () => {
	it("parses macOS kern.boottime and Windows LastBootUpTime outputs deterministically", () => {
		assert.equal(
			parseDarwinBootTimeOutput("{ sec = 1712345678, usec = 123456 } Fri Apr  5 12:34:38 2024\n"),
			"darwin:boot:1712345678.123456",
		);
		assert.equal(parseDarwinBootTimeOutput("{ sec = 1712345678 }"), "darwin:boot:1712345678.0");
		assert.equal(parseDarwinBootTimeOutput("malformed output"), undefined);

		assert.equal(
			parseWindowsBootTimeOutput("\r\n2026-12-20T08:15:30.1234567Z\r\n"),
			"win32:2026-12-20T08:15:30.1234567Z",
		);
		assert.equal(parseWindowsBootTimeOutput("not-a-timestamp"), undefined);
	});

	it("captures and reaps macOS detached process groups with SIGTERM->SIGKILL escalation and LaunchServices exemption", async (t) => {
		const tmpDir = makeTempDir("leaf-r82-darwin-");
		t.after(() => rmTempDir(tmpDir));
		const stateFilePath = path.join(tmpDir, "bg-darwin.json");

		const bootToken = "darwin:boot:1712345678.123456";
		const leaderPid = 51001;
		const childPid = 51002;
		const leaderStart = "Sun Dec 20 16:30:00 2026";
		const childStart = "Sun Dec 20 16:30:01 2026";
		let leaderAlive = true;
		let childAlive = true;
		const groupSignals: Array<{ pgid: number; sig: NodeJS.Signals }> = [];

		const darwinOps: BackgroundProcessOps = {
			platform: "darwin",
			selfPid: 50000,
			getBootId: () => bootToken,
			readIdentity: (pid) => {
				if (pid === leaderPid && leaderAlive) {
					return { pid: leaderPid, ppid: 50000, pgid: leaderPid, state: "S", startTime: leaderStart };
				}
				if (pid === childPid && childAlive) {
					return { pid: childPid, ppid: leaderPid, pgid: leaderPid, state: "S", startTime: childStart };
				}
				return null;
			},
			listMembers: () => ({
				targets: [
					...(leaderAlive ? [{ pid: leaderPid, ppid: 50000, pgid: leaderPid, state: "S", startTime: leaderStart }] : []),
					...(childAlive ? [{ pid: childPid, ppid: leaderPid, pgid: leaderPid, state: "S", startTime: childStart }] : []),
				],
				exemptPids: [],
				skippedRecycledPids: [],
			}),
			signalGroup: (pgid, sig) => {
				groupSignals.push({ pgid, sig });
				if (sig === "SIGTERM") {
					// Leader exits on SIGTERM, child ignores SIGTERM and requires SIGKILL escalation.
					leaderAlive = false;
				} else if (sig === "SIGKILL") {
					leaderAlive = false;
					childAlive = false;
				}
			},
			pollIntervalMs: 5,
			pollAttempts: 3,
		};

		const captured = captureBackgroundGroup(leaderPid, { detached: true, ops: darwinOps });
		assert.deepEqual(captured, {
			pid: leaderPid,
			startTime: leaderStart,
			bootId: bootToken,
			platform: "darwin",
			detached: true,
		});

		const reg1 = new BackgroundTaskRegistry({
			stateFilePath,
			notifier: recorder([]),
			processOps: darwinOps,
			teardownWaitBoundMs: 50,
		});
		const fake = createFakeProcessHandle({ pid: leaderPid, autoExitOnKill: false });
		t.after(() => {
			fake.finish();
			return reg1.close();
		});
		assert.equal(
			reg1.promoteProcess({
				handle: fake.handle,
				command: "npm run dev",
				cwd: tmpDir,
				actorId: "worker-mac",
				actorKind: "worker",
				parentId: "root",
			}).ok,
			true,
		);
		await reg1.flushState();
		const persisted = JSON.parse(fs.readFileSync(stateFilePath, "utf8"));
		assert.equal(persisted.tasks[0].group.platform, "darwin");
		assert.equal(persisted.tasks[0].group.bootId, bootToken);

		const messages: BackgroundTaskInboxMessage[] = [];
		const reg2 = new BackgroundTaskRegistry({ stateFilePath, notifier: recorder(messages), processOps: darwinOps });
		t.after(() => reg2.close());
		const rec = await reg2.reconcileInterruptedTasks("execd_restarted");
		assert.deepEqual(rec, { reconciled: 1, delivered: 1, suppressed: 0, retained: 0 });
		assert.deepEqual(groupSignals, [
			{ pgid: leaderPid, sig: "SIGTERM" },
			{ pgid: leaderPid, sig: "SIGKILL" },
		]);
		assert.equal(leaderAlive, false);
		assert.equal(childAlive, false);
		assert.equal(messages.length, 1);
		assert.equal(messages[0]!.payload.status, "killed");

		// LaunchServices exempt GUI app in same pgid: must NEVER blind-signal -pgid.
		const exemptStatePath = path.join(tmpDir, "bg-darwin-exempt.json");
		fs.writeFileSync(exemptStatePath, JSON.stringify(persisted));
		let nonExemptAlive = true;
		let blindGroupCalled = false;
		const perPidSignals: Array<{ pid: number; sig: NodeJS.Signals }> = [];
		const exemptOps: BackgroundProcessOps = {
			platform: "darwin",
			selfPid: 50001,
			getBootId: () => bootToken,
			readIdentity: (pid) => {
				if (pid === leaderPid && nonExemptAlive) {
					return { pid: leaderPid, ppid: 50000, pgid: leaderPid, state: "S", startTime: leaderStart };
				}
				return null;
			},
			listMembers: () => ({
				targets: nonExemptAlive
					? [{ pid: leaderPid, ppid: 50000, pgid: leaderPid, state: "S", startTime: leaderStart }]
					: [],
				exemptPids: [51099],
				skippedRecycledPids: [],
			}),
			signalGroup: () => {
				blindGroupCalled = true;
			},
			signalPid: (target, sig) => {
				perPidSignals.push({ pid: target.pid, sig });
				if (target.pid === leaderPid) nonExemptAlive = false;
				return "signaled";
			},
			pollIntervalMs: 5,
			pollAttempts: 3,
		};
		const exemptMsgs: BackgroundTaskInboxMessage[] = [];
		const regExempt = new BackgroundTaskRegistry({
			stateFilePath: exemptStatePath,
			notifier: recorder(exemptMsgs),
			processOps: exemptOps,
		});
		t.after(() => regExempt.close());
		assert.equal((await regExempt.reconcileInterruptedTasks("execd_restarted")).delivered, 1);
		assert.equal(blindGroupCalled, false, "must not blind-signal -pgid when LaunchServices exempt app is in group");
		assert.deepEqual(perPidSignals, [{ pid: leaderPid, sig: "SIGTERM" }]);
	});

	it("captures and reaps Windows non-detached process trees with CreationDate verification and PID-reuse refusal", async (t) => {
		const tmpDir = makeTempDir("leaf-r82-win32-");
		t.after(() => rmTempDir(tmpDir));
		const stateFilePath = path.join(tmpDir, "bg-win32.json");

		const bootToken = "win32:2026-12-20T08:00:00.0000000Z";
		const rootPid = 62001;
		const grandChildPid = 62002;
		const rootStart = "2026-12-20T16:31:00.1234567Z";
		const childStart = "2026-12-20T16:31:01.1234567Z";
		let rootAlive = true;
		let childAlive = true;
		const killedTreePids: number[] = [];

		const winOps: BackgroundProcessOps = {
			platform: "win32",
			selfPid: 60000,
			getBootId: () => bootToken,
			readIdentity: (pid) => {
				if (pid === rootPid && rootAlive) {
					return { pid: rootPid, ppid: 60000, startTime: rootStart };
				}
				if (pid === grandChildPid && childAlive) {
					return { pid: grandChildPid, ppid: rootPid, startTime: childStart };
				}
				return null;
			},
			listMembers: () => ({
				targets: [
					...(rootAlive ? [{ pid: rootPid, ppid: 60000, startTime: rootStart }] : []),
					...(childAlive ? [{ pid: grandChildPid, ppid: rootPid, startTime: childStart }] : []),
				],
				exemptPids: [],
				skippedRecycledPids: [],
			}),
			terminateWin32Tree: (pid) => {
				killedTreePids.push(pid);
				if (pid === rootPid) {
					rootAlive = false;
					childAlive = false;
				}
			},
			pollIntervalMs: 5,
			pollAttempts: 3,
		};

		const reg1 = new BackgroundTaskRegistry({
			stateFilePath,
			notifier: recorder([]),
			processOps: winOps,
			teardownWaitBoundMs: 50,
		});
		const fake = createFakeProcessHandle({ pid: rootPid, autoExitOnKill: false });
		t.after(() => {
			fake.finish();
			return reg1.close();
		});
		// Simulate Windows spawnBackgroundableProcess where handle.detached === false.
		const winHandle: SandboxLiveProcessHandle = { ...fake.handle, detached: false };
		assert.equal(
			reg1.promoteProcess({
				handle: winHandle,
				command: "pnpm build",
				cwd: tmpDir,
				actorId: "worker-win",
				actorKind: "worker",
				parentId: "root",
			}).ok,
			true,
		);
		await reg1.flushState();
		const persisted = JSON.parse(fs.readFileSync(stateFilePath, "utf8"));
		assert.deepEqual(persisted.tasks[0].group, {
			pid: rootPid,
			startTime: rootStart,
			bootId: bootToken,
			platform: "win32",
			detached: false,
		});

		// Recycled PID (different CreationDate): must NOT call taskkill.
		const recycledPath = path.join(tmpDir, "bg-win32-recycled.json");
		const recycledState = structuredClone(persisted);
		recycledState.tasks[0].group.startTime = "2026-12-20T12:00:00.0000000Z";
		fs.writeFileSync(recycledPath, JSON.stringify(recycledState));
		const regRecycled = new BackgroundTaskRegistry({ stateFilePath: recycledPath, notifier: recorder([]), processOps: winOps });
		t.after(() => regRecycled.close());
		assert.equal((await regRecycled.reconcileInterruptedTasks("execd_restarted")).delivered, 1);
		assert.deepEqual(killedTreePids, [], "recycled Windows PID must never be terminated");
		assert.equal(rootAlive, true);

		// Matching CreationDate: must terminate tree before emitting bg_task.exit.
		const winMsgs: BackgroundTaskInboxMessage[] = [];
		const reg2 = new BackgroundTaskRegistry({ stateFilePath, notifier: recorder(winMsgs), processOps: winOps });
		t.after(() => reg2.close());
		const rec = await reg2.reconcileInterruptedTasks("execd_restarted");
		assert.deepEqual(rec, { reconciled: 1, delivered: 1, suppressed: 0, retained: 0 });
		assert.deepEqual(killedTreePids, [rootPid]);
		assert.equal(rootAlive, false);
		assert.equal(childAlive, false);
		assert.equal(winMsgs.length, 1);
		assert.equal(winMsgs[0]!.payload.status, "killed");
	});

	it("refuses to emit false killed notifications when bootId is unavailable, reap fails, or untracked live child survives (R82)", async (t) => {
		const tmpDir = makeTempDir("leaf-r82-guard-");
		t.after(() => rmTempDir(tmpDir));

		// Case 1: bootId unavailable on restart -> fail closed, retain record, 0 false notifications.
		const statePathBoot = path.join(tmpDir, "bg-no-boot.json");
		fs.writeFileSync(
			statePathBoot,
			JSON.stringify({
				version: 1,
				instanceId: "inst-1",
				daemonPid: 70000,
				updatedAt: Date.now(),
				tasks: [
					{
						taskId: "bg_no_boot",
						actorId: "worker-1",
						actorKind: "worker",
						parentId: "root",
						projectId: null,
						command: "sleep 60",
						cwd: tmpDir,
						startedAt: Date.now() - 1000,
						finishedAt: null,
						kernelSockPath: null,
						killReason: null,
						state: "active",
						updatedAt: Date.now(),
						group: {
							pid: 71001,
							startTime: "2026-12-20T16:30:00.0000000Z",
							bootId: "win32:2026-12-20T08:00:00.0000000Z",
							platform: "win32",
							detached: false,
						},
					},
				],
			}),
		);
		const bootMsgs: BackgroundTaskInboxMessage[] = [];
		const bootLogs: Record<string, unknown>[] = [];
		const regBoot = new BackgroundTaskRegistry({
			stateFilePath: statePathBoot,
			notifier: recorder(bootMsgs),
			processOps: {
				platform: "win32",
				getBootId: () => undefined,
			},
			log: (e) => bootLogs.push(e),
		});
		t.after(() => regBoot.close());
		const bootRec = await regBoot.reconcileInterruptedTasks("execd_restarted");
		assert.deepEqual(bootRec, { reconciled: 1, delivered: 0, suppressed: 0, retained: 1 });
		assert.equal(bootMsgs.length, 0, "must not emit false bg_task.exit when bootId cannot be verified");
		assert.equal(bootLogs.some((e) => e.event === "execd.bg_tasks.reap_failed"), true);

		// Case 2: captureBackgroundGroup failed at promotion while child was alive (untrackedPid persisted).
		// Must refuse false killed notification while process is alive, then deliver once it exits.
		const statePathUntracked = path.join(tmpDir, "bg-untracked.json");
		let untrackedAlive = true;
		const captureFailOps: BackgroundProcessOps = {
			platform: "darwin",
			selfPid: 80000,
			getBootId: () => undefined,
			readIdentity: () => null,
			isPidAlive: (pid) => pid === 81001 && untrackedAlive,
		};
		const regPromote = new BackgroundTaskRegistry({
			stateFilePath: statePathUntracked,
			notifier: recorder([]),
			processOps: captureFailOps,
			teardownWaitBoundMs: 50,
		});
		const fakeLive = createFakeProcessHandle({ pid: 81001, autoExitOnKill: false });
		t.after(() => {
			fakeLive.finish();
			return regPromote.close();
		});
		assert.equal(
			regPromote.promoteProcess({
				handle: fakeLive.handle,
				command: "node server.js",
				cwd: tmpDir,
				actorId: "worker-untracked",
				actorKind: "worker",
				parentId: "root",
			}).ok,
			true,
		);
		await regPromote.flushState();
		const untrackedPersisted = JSON.parse(fs.readFileSync(statePathUntracked, "utf8"));
		assert.equal(untrackedPersisted.tasks[0].group, undefined);
		assert.equal(untrackedPersisted.tasks[0].untrackedPid, 81001);

		const untrackedMsgs: BackgroundTaskInboxMessage[] = [];
		const regUntracked = new BackgroundTaskRegistry({
			stateFilePath: statePathUntracked,
			notifier: recorder(untrackedMsgs),
			processOps: captureFailOps,
			reconcileRetryDelaysMs: [],
		});
		t.after(() => regUntracked.close());
		const r1 = await regUntracked.reconcileInterruptedTasks("execd_restarted");
		assert.deepEqual(r1, { reconciled: 1, delivered: 0, suppressed: 0, retained: 1 });
		assert.equal(untrackedMsgs.length, 0, "must not lie that live untracked process was killed");

		untrackedAlive = false;
		const r2 = await regUntracked.reconcileInterruptedTasks("execd_restarted");
		assert.deepEqual(r2, { reconciled: 1, delivered: 1, suppressed: 0, retained: 0 });
		assert.equal(untrackedMsgs.length, 1);
		assert.equal(untrackedMsgs[0]!.payload.status, "killed");

		// Case 3: stubborn Windows process survives taskkill -> fail closed, retain record, 0 false notifications.
		const stubbornPath = path.join(tmpDir, "bg-win32-stubborn.json");
		fs.writeFileSync(
			stubbornPath,
			JSON.stringify({
				version: 1,
				instanceId: "inst-2",
				daemonPid: 90000,
				updatedAt: Date.now(),
				tasks: [
					{
						taskId: "bg_win_stubborn",
						actorId: "worker-stubborn-win",
						actorKind: "worker",
						parentId: "root",
						projectId: null,
						command: "stubborn.exe",
						cwd: tmpDir,
						startedAt: Date.now() - 1000,
						finishedAt: null,
						kernelSockPath: null,
						killReason: null,
						state: "active",
						updatedAt: Date.now(),
						group: {
							pid: 91001,
							startTime: "2026-12-20T16:30:00.0000000Z",
							bootId: "win32:2026-12-20T08:00:00.0000000Z",
							platform: "win32",
							detached: false,
						},
					},
				],
			}),
		);
		const stubbornMsgs: BackgroundTaskInboxMessage[] = [];
		const stubbornLogs: Record<string, unknown>[] = [];
		const regStubborn = new BackgroundTaskRegistry({
			stateFilePath: stubbornPath,
			notifier: recorder(stubbornMsgs),
			reconcileRetryDelaysMs: [],
			processOps: {
				platform: "win32",
				selfPid: 90001,
				getBootId: () => "win32:2026-12-20T08:00:00.0000000Z",
				readIdentity: (pid) =>
					pid === 91001
						? { pid: 91001, ppid: 90000, startTime: "2026-12-20T16:30:00.0000000Z" }
						: null,
				listMembers: () => ({
					targets: [{ pid: 91001, ppid: 90000, startTime: "2026-12-20T16:30:00.0000000Z" }],
					exemptPids: [],
					skippedRecycledPids: [],
				}),
				terminateWin32Tree: () => {
					// Simulate process surviving taskkill
				},
				pollIntervalMs: 5,
				pollAttempts: 2,
			},
			log: (e) => stubbornLogs.push(e),
		});
		t.after(() => regStubborn.close());
		const stubbornRec = await regStubborn.reconcileInterruptedTasks("execd_restarted");
		assert.deepEqual(stubbornRec, { reconciled: 1, delivered: 0, suppressed: 0, retained: 1 });
		assert.equal(stubbornMsgs.length, 0);
		assert.equal(stubbornLogs.some((e) => e.event === "execd.bg_tasks.reap_failed"), true);
	});
});

describe("exit notification retry/backoff non-starvation & orphan pgid cleanup after leader exit", () => {
	it("automatically retries exit notifications across transient Kernel outages past fixed attempt counts without restart", async (t) => {
		const tmpDir = makeTempDir("leaf-i4901-retry-");
		t.after(() => rmTempDir(tmpDir));
		const stateFilePath = path.join(tmpDir, "bg-retry.json");

		let outageRounds = 0;
		const delivered: BackgroundTaskInboxMessage[] = [];
		const flakyNotifier: BackgroundTaskNotifier = {
			async getActor(actorId) {
				if (actorId === "worker-transient") {
					outageRounds += 1;
				}
				// Stay unreachable across initial exit + 4 retry rounds (exceeding the 2-entry delay array).
				if (outageRounds <= 5) throw new Error("ECONNREFUSED");
				return { id: actorId, kind: "worker", status: "idle", parentId: "root" };
			},
			async postInbox(msg) {
				if (outageRounds <= 5) {
					if (outageRounds === 1) throw new Error("ECONNREFUSED");
					return false;
				}
				delivered.push(msg);
				return true;
			},
		};

		const registry = new BackgroundTaskRegistry({
			stateFilePath,
			notifier: flakyNotifier,
			reconcileRetryDelaysMs: [15, 25],
		});
		t.after(() => registry.close());

		const proc = createFakeProcessHandle({ pid: 94001, autoExitOnKill: false, stdoutTail: "all-done\n" });
		const prom = registry.promoteProcess({
			handle: proc.handle,
			command: "npm test",
			cwd: tmpDir,
			actorId: "worker-transient",
			actorKind: "worker",
			parentId: "root",
		});
		assert.equal(prom.ok, true);

		// Exit during Kernel outage without calling reconcileInterruptedTasks manually.
		proc.finish({ exitCode: 0, signal: null });

		await waitForCondition(() => delivered.length, (len) => len === 1, 3_000, 15);
		assert.equal(delivered.length, 1);
		assert.ok(outageRounds >= 6, `Expected capped periodic retry past 2-element delay schedule, got ${outageRounds}`);
		assert.equal(delivered[0]!.targetActorId, "worker-transient");
		assert.equal(delivered[0]!.payload.taskId, prom.snapshot.taskId);
		assert.equal(delivered[0]!.payload.status, "exited");
		assert.equal(delivered[0]!.payload.exitCode, 0);
		assert.equal(delivered[0]!.payload.interrupted, false);
		await waitForCondition(() => fs.existsSync(stateFilePath), (exists) => !exists, 1_000, 15);
		assert.equal(fs.existsSync(stateFilePath), false);
	});

	it("resets retry backoff on newly failed task so a stuck entry never starves later exits, and stops after MAX_PERSISTED_PENDING_AGE_MS", async (t) => {
		const tmpDir = makeTempDir("leaf-i4901-starve-");
		t.after(() => rmTempDir(tmpDir));
		const stateFilePath = path.join(tmpDir, "bg-starve.json");

		let clockMs = 1_700_000_000_000;
		let stuckTaskId = "";
		let freshTaskId = "";
		let stuckRounds = 0;
		let freshRounds = 0;
		const delivered: BackgroundTaskInboxMessage[] = [];

		const notifier: BackgroundTaskNotifier = {
			async getActor(actorId) {
				if (actorId === "worker-stuck") stuckRounds += 1;
				if (actorId === "worker-fresh") freshRounds += 1;
				return { id: actorId, kind: "worker", status: "idle", parentId: "root" };
			},
			async postInbox(msg) {
				const taskId = String(msg.payload.taskId ?? "");
				if (taskId === stuckTaskId) {
					return false;
				}
				if (taskId === freshTaskId) {
					// Fail the entire initial delivery pass (owner + escalation) so it enters pendingRestartNotifications, then succeed on retry.
					if (freshRounds <= 1) return false;
					delivered.push(msg);
					return true;
				}
				return false;
			},
		};

		// Second delay is intentionally long (3s) so if backoff isn't reset on new enqueue, task 2 would time out our 800ms check.
		const registry = new BackgroundTaskRegistry({
			stateFilePath,
			notifier,
			reconcileRetryDelaysMs: [20, 3_000],
			now: () => clockMs,
		});
		t.after(() => registry.close());

		const procStuck = createFakeProcessHandle({ pid: 94101, autoExitOnKill: false });
		const promStuck = registry.promoteProcess({
			handle: procStuck.handle,
			command: "stuck-cmd",
			cwd: tmpDir,
			actorId: "worker-stuck",
			actorKind: "worker",
			parentId: "root",
		});
		assert.equal(promStuck.ok, true);
		stuckTaskId = promStuck.snapshot.taskId;
		procStuck.finish({ exitCode: 1, signal: null });

		// Wait until stuck task fails initial notify + first 20ms retry, leaving the retry timer armed at the 3_000ms cap.
		await waitForCondition(() => stuckRounds, (n) => n >= 2, 1_500, 10);
		const stuckBeforeFresh = stuckRounds;

		const procFresh = createFakeProcessHandle({ pid: 94102, autoExitOnKill: false });
		const promFresh = registry.promoteProcess({
			handle: procFresh.handle,
			command: "fresh-cmd",
			cwd: tmpDir,
			actorId: "worker-fresh",
			actorKind: "worker",
			parentId: "root",
		});
		assert.equal(promFresh.ok, true);
		freshTaskId = promFresh.snapshot.taskId;

		const freshExitStarted = Date.now();
		procFresh.finish({ exitCode: 0, signal: null });

		// Fresh task must be delivered promptly (on reset 20ms tier), NOT starved behind stuck task's 3_000ms timer.
		await waitForCondition(() => delivered.length, (len) => len === 1, 800, 10);
		const elapsedMs = Date.now() - freshExitStarted;
		assert.equal(delivered.length, 1);
		assert.equal(delivered[0]!.targetActorId, "worker-fresh");
		assert.equal(delivered[0]!.payload.taskId, freshTaskId);
		assert.ok(elapsedMs < 1_000, `Fresh task was starved behind stuck backoff (${elapsedMs}ms)`);
		assert.ok(stuckRounds > stuckBeforeFresh, "Stuck task should also have been retried in the same pass");

		// Wait for the in-flight 20ms retry reconcile pass to settle before advancing clockMs so expiry_check cannot coalesce with it.
		await registry.reconcileInterruptedTasks("drain_in_flight");

		// Advance clock past MAX_PERSISTED_PENDING_AGE_MS -> stuck entry expires cleanly without refreshing updatedAt.
		clockMs += MAX_PERSISTED_PENDING_AGE_MS + 1_000;
		const expiredRec = await registry.reconcileInterruptedTasks("expiry_check");
		assert.deepEqual(expiredRec, { reconciled: 0, delivered: 0, suppressed: 0, retained: 0 });
		await waitForCondition(() => fs.existsSync(stateFilePath), (exists) => !exists, 1_000, 15);
		assert.equal(fs.existsSync(stateFilePath), false);
	});

	it("reaps surviving orphan child in same pgid on Linux after detached leader already exited", {
		skip: process.platform !== "linux",
		timeout: 15_000,
	}, async (t) => {
		const cwd = makeTempDir("leaf-i4901-orphan-pgid-");
		t.after(() => rmTempDir(cwd));
		const leaderPidFile = path.join(cwd, "leader.pid");
		const childPidFile = path.join(cwd, "child.pid");
		const goFile = path.join(cwd, "go");

		// Detached leader spawns a child ignoring SIGTERM in the same pgid, waits for `go`, then exits.
		const cmd = [
			`(trap '' TERM; exec /bin/sleep 30) </dev/null >/dev/null 2>&1 &`,
			`echo $! > ${JSON.stringify(childPidFile)}`,
			`echo $$ > ${JSON.stringify(leaderPidFile)}`,
			`while [ ! -f ${JSON.stringify(goFile)} ]; do /bin/sleep 0.02; done`,
			`exit 0`,
		].join("\n");

		const run = await spawnBackgroundableProcess("/bin/bash", ["-c", cmd], {
			...baseSpawnOpts,
			cwd,
			timeoutMs: 80,
		});
		assert.equal(run.kind, "wait_timeout");
		let childPid = 0;
		t.after(() => {
			if (childPid > 1) {
				try {
					process.kill(childPid, "SIGKILL");
				} catch {
					// Already dead
				}
			}
			run.handle.kill();
		});

		await waitForCondition(
			() => fs.existsSync(leaderPidFile) && fs.existsSync(childPidFile),
			(ready) => ready,
			3_000,
			15,
		);
		const leaderPid = Number(fs.readFileSync(leaderPidFile, "utf8").trim());
		childPid = Number(fs.readFileSync(childPidFile, "utf8").trim());
		assert.ok(leaderPid > 1 && childPid > 1 && leaderPid !== childPid);

		const group = captureBackgroundGroup(leaderPid, { detached: true });
		assert.ok(group, "must capture group identity while leader is alive");
		assert.equal(group.pid, leaderPid);
		assert.equal(readProcessIdentity(childPid)?.pgid, leaderPid);

		// Allow leader to exit and be reaped while child remains alive in the same pgid.
		await writeFile(goFile, "go");
		const exitRes = await run.handle.exitPromise;
		assert.equal(exitRes.exitCode, 0);
		await waitForCondition(() => readProcessIdentity(leaderPid), (ident) => ident === null, 2_000, 15);
		assert.equal(readProcessIdentity(leaderPid), null, "leader must have exited before terminateBackgroundGroup");
		assert.equal(readProcessIdentity(childPid)?.pgid, leaderPid, "orphan child must still be alive in leader pgid");

		// terminateBackgroundGroup must NOT early-return; it must SIGTERM -> SIGKILL the surviving child.
		await terminateBackgroundGroup(group);
		const afterChild = readProcessIdentity(childPid);
		assert.ok(afterChild === null || isZombieState(afterChild.state), "orphan child must be terminated");
	});

	it("handles zombie leader, PID reuse (startTime or pgid mismatch), LaunchServices exemption, and reap failure without false killed reports", async (t) => {
		const tmpDir = makeTempDir("leaf-i4901-pgid-ops-");
		t.after(() => rmTempDir(tmpDir));
		const bootToken = "linux-boot-i4901";
		const leaderPid = 73001;
		const childPid = 73002;
		const leaderStart = "1000";
		const childStart = "1005";

		// Case 1: Matching zombie leader + surviving child -> reaps child via SIGTERM -> SIGKILL.
		let childAlive = true;
		const zombieSignals: Array<{ pgid: number; sig: NodeJS.Signals }> = [];
		await terminateBackgroundGroup(
			{ pid: leaderPid, startTime: leaderStart, bootId: bootToken, platform: "linux", detached: true },
			{
				platform: "linux",
				selfPid: 70000,
				getBootId: () => bootToken,
				readIdentity: (p) => {
					if (p === leaderPid) return { pid: leaderPid, ppid: 70000, pgid: leaderPid, state: "Z", startTime: leaderStart };
					if (p === childPid && childAlive) return { pid: childPid, ppid: 1, pgid: leaderPid, state: "S", startTime: childStart };
					return null;
				},
				listMembers: () => ({
					targets: childAlive ? [{ pid: childPid, ppid: 1, pgid: leaderPid, state: "S", startTime: childStart }] : [],
					exemptPids: [],
					skippedRecycledPids: [],
				}),
				signalGroup: (pgid, sig) => {
					zombieSignals.push({ pgid, sig });
					if (sig === "SIGKILL") childAlive = false;
				},
				pollIntervalMs: 5,
				pollAttempts: 2,
			},
		);
		assert.deepEqual(zombieSignals, [
			{ pgid: leaderPid, sig: "SIGTERM" },
			{ pgid: leaderPid, sig: "SIGKILL" },
		]);
		assert.equal(childAlive, false);

		// Case 2: Recycled live PID (startTime mismatch OR pgid mismatch) -> must return without scanning or signaling.
		for (const recycledIdent of [
			{ pid: leaderPid, ppid: 1, pgid: leaderPid, state: "S", startTime: "9999" },
			{ pid: leaderPid, ppid: 1, pgid: 73999, state: "S", startTime: leaderStart },
		]) {
			let listCalled = false;
			let signalCalled = false;
			await terminateBackgroundGroup(
				{ pid: leaderPid, startTime: leaderStart, bootId: bootToken, platform: "linux", detached: true },
				{
					platform: "linux",
					selfPid: 70000,
					getBootId: () => bootToken,
					readIdentity: (p) => (p === leaderPid ? recycledIdent : null),
					listMembers: () => {
						listCalled = true;
						return { targets: [], exemptPids: [], skippedRecycledPids: [] };
					},
					signalGroup: () => {
						signalCalled = true;
					},
					pollIntervalMs: 5,
					pollAttempts: 2,
				},
			);
			assert.equal(listCalled, false);
			assert.equal(signalCalled, false);
		}

		// Case 3: Exited leader + surviving child + LaunchServices exempt app -> per-PID signal only, never -pgid.
		let macChildAlive = true;
		let blindGroupSignaled = false;
		const perPidSignals: Array<{ pid: number; sig: NodeJS.Signals }> = [];
		await terminateBackgroundGroup(
			{ pid: leaderPid, startTime: leaderStart, bootId: bootToken, platform: "darwin", detached: true },
			{
				platform: "darwin",
				selfPid: 70000,
				getBootId: () => bootToken,
				readIdentity: (p) =>
					p === childPid && macChildAlive
						? { pid: childPid, ppid: 1, pgid: leaderPid, state: "S", startTime: childStart }
						: null,
				listMembers: () => ({
					targets: macChildAlive ? [{ pid: childPid, ppid: 1, pgid: leaderPid, state: "S", startTime: childStart }] : [],
					exemptPids: [73099],
					skippedRecycledPids: [],
				}),
				signalGroup: () => {
					blindGroupSignaled = true;
				},
				signalPid: (target, sig) => {
					perPidSignals.push({ pid: target.pid, sig });
					if (target.pid === childPid) macChildAlive = false;
					return "signaled";
				},
				pollIntervalMs: 5,
				pollAttempts: 2,
			},
		);
		assert.equal(blindGroupSignaled, false);
		assert.deepEqual(perPidSignals, [{ pid: childPid, sig: "SIGTERM" }]);

		// Case 4: Exited leader + unkillable child in same pgid -> reconcile must fail closed and NOT emit false killed alert.
		const statePath = path.join(tmpDir, "bg-orphan-stubborn.json");
		fs.writeFileSync(
			statePath,
			JSON.stringify({
				version: 1,
				instanceId: "inst-i4901",
				daemonPid: 70000,
				updatedAt: Date.now(),
				tasks: [
					{
						taskId: "bg_orphan_stubborn",
						actorId: "worker-orphan",
						actorKind: "worker",
						parentId: "root",
						projectId: null,
						command: "orphan-child",
						cwd: tmpDir,
						startedAt: Date.now() - 1000,
						finishedAt: null,
						kernelSockPath: null,
						killReason: null,
						state: "active",
						updatedAt: Date.now(),
						group: { pid: leaderPid, startTime: leaderStart, bootId: bootToken, platform: "linux", detached: true },
					},
				],
			}),
		);
		const msgs: BackgroundTaskInboxMessage[] = [];
		const logs: Record<string, unknown>[] = [];
		const reg = new BackgroundTaskRegistry({
			stateFilePath: statePath,
			notifier: recorder(msgs),
			reconcileRetryDelaysMs: [],
			processOps: {
				platform: "linux",
				selfPid: 70001,
				getBootId: () => bootToken,
				readIdentity: (p) =>
					p === childPid ? { pid: childPid, ppid: 1, pgid: leaderPid, state: "S", startTime: childStart } : null,
				listMembers: () => ({
					targets: [{ pid: childPid, ppid: 1, pgid: leaderPid, state: "S", startTime: childStart }],
					exemptPids: [],
					skippedRecycledPids: [],
				}),
				signalGroup: () => {},
				pollIntervalMs: 5,
				pollAttempts: 2,
			},
			log: (e) => logs.push(e),
		});
		t.after(() => reg.close());
		const rec = await reg.reconcileInterruptedTasks("execd_restarted");
		assert.deepEqual(rec, { reconciled: 1, delivered: 0, suppressed: 0, retained: 1 });
		assert.equal(msgs.length, 0, "must not report killed while orphan child in pgid survives");
		assert.equal(logs.some((e) => e.event === "execd.bg_tasks.reap_failed"), true);
	});
});

it("foreground recovery retains failed groups, tolerates unlink ENOENT and continues", async (t) => {
	const dir = makeTempDir();
	t.after(() => rmTempDir(dir));
	const boot = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
	const file = (pid: number) => path.join(dir, `${pid}.10.${boot}`);
	const alive = new Set([101, 102, 103, 104]);
	for (const pid of alive) fs.writeFileSync(file(pid), "");
	const logs: Record<string, unknown>[] = [];
	const ops: BackgroundProcessOps = {
		selfPid: 100,
		getBootId: () => boot,
		readIdentity: (pid) => alive.has(pid) ? { pid, pgid: pid, startTime: "10" } : null,
		listMembers: () => ({ targets: [], exemptPids: [], skippedRecycledPids: [] }),
		pollIntervalMs: 5, pollAttempts: 1,
		signalGroup: (pid) => {
			if (pid === 101) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
			if (pid === 102) return; // Still alive after KILL.
			if (pid === 103) fs.unlinkSync(file(pid)); // Concurrent unregister.
			alive.delete(pid);
		},
	};
	await reapForegroundGroups(dir, { processOps: ops, log: (entry) => logs.push(entry) });
	assert.deepEqual([...alive], [101, 102]);
	assert.deepEqual(fs.readdirSync(dir).sort(), [101, 102].map((pid) => path.basename(file(pid))));
	assert.equal(logs.length, 2);
	assert.ok(logs.every((entry) => entry.event === "execd.foreground_groups.reap_failed" && entry.phase === "terminate"));
	assert.match(String(logs.find((entry) => entry.pid === 101)?.error), /EPERM/);
	assert.match(String(logs.find((entry) => entry.pid === 102)?.error), /still alive/);
	await reapForegroundGroups(dir, { processOps: { ...ops, signalGroup: (pid) => { alive.delete(pid); } } });
	assert.deepEqual(fs.readdirSync(dir), []);
});

describe("upfront batch reaping before SQLite-locked notifications & honest pre-reap exit reporting", () => {
	it(
		"reaps ALL crash-orphaned background groups upfront before awaiting SQLite-write-locked Kernel notifications",
		{ skip: process.platform !== "linux", timeout: 20_000 },
		async (t) => {
			const base = makeTempDir("leaf-i5252-lock-");
			t.after(() => rmTempDir(base));
			const worktree = path.join(base, "wt");
			const runDir = path.join(base, "run");
			const dataDir = path.join(base, "data");
			fs.mkdirSync(worktree, { recursive: true });
			fs.mkdirSync(runDir, { recursive: true });
			fs.mkdirSync(dataDir, { recursive: true });

			const dbPath = path.join(dataDir, "state.db");
			const kernelSock = path.join(runDir, "kernel.sock");
			const execdSock = path.join(runDir, "execd.sock");
			const pidAFile = path.join(worktree, "a.pid");
			const pidBFile = path.join(worktree, "b.pid");
			const gateBFile = path.join(worktree, "b.gate");
			const markFile = path.join(worktree, "b.mark");

			const db = openKernelDb(dbPath);
			const kernel = new KernelServer(db, { socketPath: kernelSock, execdSockPath: execdSock, groupCommitMs: 2 });
			const kClient = new KernelClient(kernelSock);
			await kernel.start();
			await kClient.connect();
			await kClient.request({
				op: "actor.upsert",
				actor: { id: "root", kind: "root", name: "Master", status: "idle", workDir: worktree },
			});
			await kClient.request({
				op: "actor.upsert",
				actor: { id: "worker-1", kind: "worker", name: "Worker1", parentId: "root", status: "running", workDir: worktree },
			});

			const isolatedEnv = {
				...IDLE_PSI_ENV,
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HOME: base,
				TMPDIR: base,
				LEAF_DATA_DIR: dataDir,
				LEAF_STATE_DB: dbPath,
				LEAF_TRACES_DIR: path.join(dataDir, "traces"),
				LEAF_KERNEL_SOCK: kernel.socketPath,
				LEAF_EXECD_SOCK: execdSock,
			};

			const oldChild = spawn(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`
					import { createExecdDaemon, createExecdClient } from "${new URL("../src/index.ts", import.meta.url).href}";
					const daemon = createExecdDaemon({
						socketPath: ${JSON.stringify(execdSock)},
						sandboxMode: "local",
						worktreeGc: false,
						delegateHomeGcIntervalMs: 0,
						env: process.env,
						log: () => {},
					});
					await daemon.start();
					const client = createExecdClient({ socketPath: ${JSON.stringify(execdSock)} });
					const dir = ${JSON.stringify(worktree)};
					const rA = await client.execute(
						{ callId: "cmd-a", tool: "bash", args: { command: "echo $$ > " + ${JSON.stringify(pidAFile)} + "; exec /bin/sleep 30", timeoutMs: 100 } },
						{ workDir: dir, worktreeRoot: dir, actorId: "worker-1", actorKind: "worker", parentId: "root" },
					);
					const rB = await client.execute(
						{ callId: "cmd-b", tool: "bash", args: { command: "echo $$ > " + ${JSON.stringify(pidBFile)} + "; while [ ! -f " + ${JSON.stringify(gateBFile)} + " ]; do sleep 0.02; done; echo side_effect > " + ${JSON.stringify(markFile)}, timeoutMs: 100 } },
						{ workDir: dir, worktreeRoot: dir, actorId: "worker-1", actorKind: "worker", parentId: "root" },
					);
					await daemon.backgroundTasks.flushState();
					process.send({ ready: true, stateFilePath: daemon.backgroundTasks.stateFilePath, taskA: rA.taskId, taskB: rB.taskId });
				`,
				],
				{ env: isolatedEnv, stdio: ["ignore", "ignore", "inherit", "ipc"] },
			);

			let lockChild: ReturnType<typeof spawn> | null = null;
			let daemon2: ReturnType<typeof createExecdDaemon> | null = null;
			let pidA = 0;
			let pidB = 0;
			t.after(async () => {
				if (oldChild.exitCode === null && !oldChild.signalCode) oldChild.kill("SIGKILL");
				if (lockChild && lockChild.exitCode === null && !lockChild.signalCode) lockChild.kill("SIGKILL");
				for (const pid of [pidA, pidB]) {
					if (pid > 1) {
						try { process.kill(-pid, "SIGKILL"); } catch { /* dead */ }
					}
				}
				if (daemon2) await daemon2.close().catch(() => {});
				await kClient.close().catch(() => {});
				await kernel.close().catch(() => {});
				db.close();
			});

			const oldExit = once(oldChild, "exit");
			const [msg] = (await Promise.race([once(oldChild, "message"), oldExit])) as [{ ready?: boolean; stateFilePath: string; taskA: string; taskB: string }];
			assert.equal(msg?.ready, true);
			await waitForCondition(() => fs.existsSync(pidAFile) && fs.existsSync(pidBFile), Boolean, 2_000, 15);
			pidA = Number(fs.readFileSync(pidAFile, "utf8").trim());
			pidB = Number(fs.readFileSync(pidBFile, "utf8").trim());
			assert.ok(pidA > 1 && pidB > 1);

			const { stateFilePath } = msg;
			assert.equal(path.dirname(stateFilePath), dataDir);
			const persisted = JSON.parse(fs.readFileSync(stateFilePath, "utf8")) as { tasks: Array<{ taskId: string; state: string; group?: { pid: number } }> };
			assert.equal(persisted.tasks.length, 2);
			assert.ok(persisted.tasks.every((item) => item.state === "active" && item.group && item.group.pid > 1));

			// Abrupt crash of old Execd while both A and B are active.
			oldChild.kill("SIGKILL");
			assert.equal((await oldExit)[1], "SIGKILL");

			// Hold an immediate SQLite write lock in an independent process for 500ms and open Task B's gate at 200ms
			// (while SQLite is still locked) so Task B would write markFile if not reaped upfront.
			lockChild = spawn(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`
					import fs from "node:fs";
					import { DatabaseSync } from "node:sqlite";
					const db = new DatabaseSync(${JSON.stringify(dbPath)});
					db.exec("PRAGMA busy_timeout = 5000");
					db.exec("BEGIN IMMEDIATE");
					process.send("locked");
					setTimeout(() => {
						try { fs.writeFileSync(${JSON.stringify(gateBFile)}, ""); } catch {}
					}, 200);
					setTimeout(() => {
						try { db.exec("ROLLBACK"); } catch {}
						try { db.close(); } catch {}
						process.exit(0);
					}, 500);
				`,
				],
				{ env: isolatedEnv, stdio: ["ignore", "ignore", "inherit", "ipc"] },
			);
			const lockExit = once(lockChild, "exit");
			assert.equal((await Promise.race([once(lockChild, "message"), lockExit]))[0], "locked");

			daemon2 = createExecdDaemon({
				socketPath: execdSock,
				sandboxMode: "local",
				worktreeGc: false,
				delegateHomeGcIntervalMs: 0,
				env: isolatedEnv,
				log: () => {},
			});
			await daemon2.start();
			await lockExit;

			const identA = readProcessIdentity(pidA);
			const identB = readProcessIdentity(pidB);
			assert.ok(identA === null || isZombieState(identA.state), "Task A must be terminated");
			assert.ok(identB === null || isZombieState(identB.state), "Task B must be terminated upfront before A's SQLite wait");
			assert.equal(fs.existsSync(markFile), false, "Task B must NEVER execute side effects while Task A's notification waits on SQLite write lock");

			const rows = db.raw
				.prepare("SELECT payload FROM inbox WHERE target_actor_id = 'worker-1' AND kind = 'bg_task.exit' ORDER BY seq ASC")
				.all() as Array<{ payload: string }>;
			assert.equal(rows.length, 2);
			const byTask = new Map(rows.map((r) => {
				const p = JSON.parse(r.payload) as Record<string, unknown>;
				return [String(p.taskId), p];
			}));
			for (const taskId of [msg.taskA, msg.taskB]) {
				const payload = byTask.get(taskId);
				assert.ok(payload, `Expected bg_task.exit for ${taskId}`);
				assert.equal(payload.status, "killed");
				assert.equal(payload.interrupted, true);
				assert.equal(payload.killReason, "execd_restarted");
			}
			assert.equal(fs.existsSync(stateFilePath), false);
		},
	);

	it(
		"reports tasks that already finished on their own before restart sampling as exited (interrupted=false) rather than falsely claiming killed before completion",
		{ skip: process.platform !== "linux", timeout: 15_000 },
		async (t) => {
			const base = makeTempDir("leaf-i5252-prereap-");
			t.after(() => rmTempDir(base));
			const worktree = path.join(base, "wt");
			const runDir = path.join(base, "run");
			const dataDir = path.join(base, "data");
			fs.mkdirSync(worktree, { recursive: true });
			fs.mkdirSync(runDir, { recursive: true });
			fs.mkdirSync(dataDir, { recursive: true });

			const dbPath = path.join(dataDir, "state.db");
			const kernelSock = path.join(runDir, "kernel.sock");
			const execdSock = path.join(runDir, "execd.sock");
			const pidAFile = path.join(worktree, "a.pid");
			const pidBFile = path.join(worktree, "b.pid");
			const markFile = path.join(worktree, "b-done.mark");

			const db = openKernelDb(dbPath);
			const kernel = new KernelServer(db, { socketPath: kernelSock, execdSockPath: execdSock, groupCommitMs: 2 });
			const kClient = new KernelClient(kernelSock);
			await kernel.start();
			await kClient.connect();
			await kClient.request({
				op: "actor.upsert",
				actor: { id: "root", kind: "root", name: "Master", status: "idle", workDir: worktree },
			});
			await kClient.request({
				op: "actor.upsert",
				actor: { id: "worker-1", kind: "worker", name: "Worker1", parentId: "root", status: "idle", workDir: worktree },
			});

			const isolatedEnv = {
				...IDLE_PSI_ENV,
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HOME: base,
				TMPDIR: base,
				LEAF_DATA_DIR: dataDir,
				LEAF_STATE_DB: dbPath,
				LEAF_TRACES_DIR: path.join(dataDir, "traces"),
				LEAF_KERNEL_SOCK: kernel.socketPath,
				LEAF_EXECD_SOCK: execdSock,
			};

			const oldChild = spawn(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`
					import { createExecdDaemon, createExecdClient } from "${new URL("../src/index.ts", import.meta.url).href}";
					const daemon = createExecdDaemon({
						socketPath: ${JSON.stringify(execdSock)},
						sandboxMode: "local",
						worktreeGc: false,
						delegateHomeGcIntervalMs: 0,
						env: process.env,
						log: () => {},
					});
					await daemon.start();
					const client = createExecdClient({ socketPath: ${JSON.stringify(execdSock)} });
					const dir = ${JSON.stringify(worktree)};
					const rA = await client.execute(
						{ callId: "cmd-a", tool: "bash", args: { command: "echo $$ > " + ${JSON.stringify(pidAFile)} + "; exec /bin/sleep 30", timeoutMs: 80 } },
						{ workDir: dir, worktreeRoot: dir, actorId: "worker-1", actorKind: "worker", parentId: "root" },
					);
					const rB = await client.execute(
						{ callId: "cmd-b", tool: "bash", args: { command: "echo $$ > " + ${JSON.stringify(pidBFile)} + "; /bin/sleep 0.2; printf 'done\\\\n' > " + ${JSON.stringify(markFile)} + "; exit 0", timeoutMs: 80 } },
						{ workDir: dir, worktreeRoot: dir, actorId: "worker-1", actorKind: "worker", parentId: "root" },
					);
					await daemon.backgroundTasks.flushState();
					process.send({ ready: true, taskA: rA.taskId, taskB: rB.taskId });
				`,
				],
				{ env: isolatedEnv, stdio: ["ignore", "ignore", "inherit", "ipc"] },
			);

			let daemon2: ReturnType<typeof createExecdDaemon> | null = null;
			let pidA = 0;
			let pidB = 0;
			t.after(async () => {
				if (oldChild.exitCode === null && !oldChild.signalCode) oldChild.kill("SIGKILL");
				for (const pid of [pidA, pidB]) {
					if (pid > 1) {
						try { process.kill(-pid, "SIGKILL"); } catch { /* dead */ }
					}
				}
				if (daemon2) await daemon2.close().catch(() => {});
				await kClient.close().catch(() => {});
				await kernel.close().catch(() => {});
				db.close();
			});

			const oldExit = once(oldChild, "exit");
			const [msg] = (await Promise.race([once(oldChild, "message"), oldExit])) as [{ ready?: boolean; taskA: string; taskB: string }];
			assert.equal(msg?.ready, true);
			await waitForCondition(() => fs.existsSync(pidAFile) && fs.existsSync(pidBFile), Boolean, 2_000, 15);
			pidA = Number(fs.readFileSync(pidAFile, "utf8").trim());
			pidB = Number(fs.readFileSync(pidBFile, "utf8").trim());

			oldChild.kill("SIGKILL");
			assert.equal((await oldExit)[1], "SIGKILL");

			// Simulate systemd RestartSec=2s window: Task B completes naturally and writes mark while Execd is down, whereas Task A remains alive.
			await waitForCondition(
				() => {
					const identB = readProcessIdentity(pidB);
					return fs.existsSync(markFile) && (identB === null || isZombieState(identB.state));
				},
				Boolean,
				3_000,
				20,
			);
			assert.equal(fs.readFileSync(markFile, "utf8"), "done\n");
			assert.ok(readProcessIdentity(pidA) !== null, "Task A should still be alive before replacement Execd boots");

			daemon2 = createExecdDaemon({
				socketPath: execdSock,
				sandboxMode: "local",
				worktreeGc: false,
				delegateHomeGcIntervalMs: 0,
				env: isolatedEnv,
				log: () => {},
			});
			await daemon2.start();

			const rows = db.raw
				.prepare("SELECT payload FROM inbox WHERE target_actor_id = 'worker-1' AND kind = 'bg_task.exit' ORDER BY seq ASC")
				.all() as Array<{ payload: string }>;
			assert.equal(rows.length, 2);
			const byTask = new Map(rows.map((r) => {
				const p = JSON.parse(r.payload) as Record<string, unknown>;
				return [String(p.taskId), p];
			}));

			const payloadA = byTask.get(msg.taskA)!;
			assert.equal(payloadA.status, "killed");
			assert.equal(payloadA.interrupted, true);
			assert.equal(payloadA.killedBy, "daemon");
			assert.equal(payloadA.killReason, "execd_restarted");
			assert.match(String(payloadA.text), /terminated before completion/i);

			const payloadB = byTask.get(msg.taskB)!;
			assert.equal(payloadB.status, "exited");
			assert.equal(payloadB.interrupted, false);
			assert.equal(payloadB.killedBy, undefined);
			assert.equal(payloadB.killReason, undefined);
			assert.doesNotMatch(String(payloadB.text), /terminated before completion/i);
			assert.match(String(payloadB.text), /exited on its own before execd restarted/i);
		},
	);
});

describe("persistent background state outside volatile RuntimeDirectory & legacy migration", () => {
	it("resolves background state path precedence and blocks production paths in test runtime", () => {
		const tmp = makeTempDir("leaf-i5253-paths-");
		try {
			const sock = path.join(tmp, "run", "execd.sock");
			const dataDir = path.join(tmp, "data");
			const stateDir = path.join(tmp, "state");
			const envFile1 = path.join(tmp, "custom1.json");
			const envFile2 = path.join(tmp, "custom2.json");
			const explicit = path.join(tmp, "explicit.json");

			assert.equal(resolveBackgroundTasksStateFilePath({ explicitPath: null, socketPath: sock, env: { LEAF_DATA_DIR: dataDir } }), null);
			assert.equal(
				resolveBackgroundTasksStateFilePath({
					explicitPath: explicit,
					socketPath: sock,
					env: { LEAF_BG_TASKS_STATE_FILE: envFile1, LEAF_EXECD_STATE_DIR: stateDir, LEAF_DATA_DIR: dataDir },
				}),
				explicit,
			);
			assert.equal(
				resolveBackgroundTasksStateFilePath({
					socketPath: sock,
					env: { LEAF_BG_TASKS_STATE_FILE: envFile1, LEAF_EXECD_BG_STATE_FILE: envFile2, LEAF_EXECD_STATE_DIR: stateDir, LEAF_DATA_DIR: dataDir },
				}),
				envFile1,
			);
			assert.equal(
				resolveBackgroundTasksStateFilePath({
					socketPath: sock,
					env: { LEAF_EXECD_BG_STATE_FILE: envFile2, LEAF_EXECD_STATE_DIR: stateDir, LEAF_DATA_DIR: dataDir },
				}),
				envFile2,
			);
			assert.equal(
				resolveBackgroundTasksStateFilePath({
					socketPath: sock,
					env: { LEAF_EXECD_STATE_DIR: stateDir, LEAF_DATA_DIR: dataDir },
				}),
				path.join(stateDir, "execd.sock.bg-tasks.json"),
			);
			assert.equal(
				resolveBackgroundTasksStateFilePath({
					socketPath: sock,
					env: { LEAF_DATA_DIR: dataDir },
				}),
				path.join(dataDir, "execd.sock.bg-tasks.json"),
			);
			assert.equal(
				resolveBackgroundTasksStateFilePath({
					socketPath: sock,
					env: {},
				}),
				`${sock}.bg-tasks.json`,
			);

			// Production path guard in test runtime
			assert.equal(
				resolveBackgroundTasksStateFilePath({
					socketPath: "/run/leaf-execd/execd.sock",
					env: { LEAF_EXECD_STATE_DIR: "/var/lib/leaf-execd", LEAF_DATA_DIR: "/var/lib/leaf", NODE_TEST_CONTEXT: "child-v8" },
				}),
				null,
			);
		} finally {
			rmTempDir(tmp);
		}
	});

	it(
		"preserves pending_notify exit records across volatile RuntimeDirectory wipe & recreation (LEAF_DATA_DIR and LEAF_EXECD_STATE_DIR) and migrates legacy socket-dir files",
		{ skip: process.platform === "win32", timeout: 20_000 },
		async (t) => {
			// Keep the socket inside the directory we wipe. A long TMPDIR would
			// relocate it and also change the basename of the persisted snapshot.
			const base = makeTempDir("leaf-bg-", "/tmp");
			t.after(() => rmTempDir(base));

			for (const mode of ["data_dir_only", "state_dir_systemd"] as const) {
				const subBase = path.join(base, mode);
				const worktree = path.join(subBase, "wt");
				const runDir = path.join(subBase, "run-leaf-execd");
				const dataDir = path.join(subBase, "var-lib-leaf");
				const stateDir = path.join(subBase, "var-lib-leaf-execd");
				const kernelRunDir = path.join(subBase, "run-kernel");
				fs.mkdirSync(worktree, { recursive: true });
				fs.mkdirSync(runDir, { recursive: true });
				fs.mkdirSync(dataDir, { recursive: true });
				fs.mkdirSync(kernelRunDir, { recursive: true });

				const dbPath = path.join(dataDir, "state.db");
				const kernelSock = path.join(kernelRunDir, "kernel.sock");
				const execdSock = path.join(runDir, "execd.sock");
				const doneFile = path.join(worktree, "done.txt");
				const expectedStateFile =
					mode === "state_dir_systemd"
						? path.join(stateDir, "execd.sock.bg-tasks.json")
						: path.join(dataDir, "execd.sock.bg-tasks.json");

				const env: NodeJS.ProcessEnv = {
					...daemonEnv,
					LEAF_DATA_DIR: dataDir,
					LEAF_STATE_DB: dbPath,
					LEAF_KERNEL_SOCK: kernelSock,
					LEAF_EXECD_SOCK: execdSock,
					...(mode === "state_dir_systemd" ? { LEAF_EXECD_STATE_DIR: stateDir } : {}),
				};

				// 1. Kernel is temporarily offline while a background command completes and Execd stops cleanly.
				const daemon1 = createExecdDaemon({
					socketPath: execdSock,
					sandboxMode: "local",
					worktreeGc: false,
					delegateHomeGcIntervalMs: 0,
					env,
					backgroundTaskOptions: { closeNotifyTimeoutMs: 150, reconcileRetryDelaysMs: [10_000] },
					log: () => {},
				});
				const client1 = createExecdClient({ socketPath: execdSock });
				assert.equal(daemon1.socketPath, execdSock);
				let taskId: string;
				try {
					await daemon1.start();
					const bg = await client1.execute(
						{ callId: `c-${mode}`, tool: "bash", args: { command: `/bin/sleep 0.15; printf 'ok\\n' > ${JSON.stringify(doneFile)}`, timeoutMs: 40 } },
						{ workDir: worktree, worktreeRoot: worktree, actorId: "worker-1", actorKind: "worker", parentId: "root" },
					);
					assert.equal(bg.backgrounded, true);
					assert.ok(bg.taskId);
					taskId = bg.taskId;
					await waitForCondition(() => fs.existsSync(doneFile), Boolean, 3_000, 15);
					// Wait briefly for handleProcessExit + failed offline notification to stage pending_notify.
					await waitForCondition(
						() => {
							if (!fs.existsSync(expectedStateFile)) return false;
							const parsed = JSON.parse(fs.readFileSync(expectedStateFile, "utf8")) as { tasks?: Array<{ state?: string; terminalStatus?: string }> };
							return parsed.tasks?.[0]?.state === "pending_notify" && parsed.tasks?.[0]?.terminalStatus === "exited";
						},
						Boolean,
						3_000,
						20,
					);
				} finally {
					await client1.close();
					await daemon1.close("SIGTERM");
				}

				assert.equal(fs.existsSync(`${execdSock}.bg-tasks.json`), false, "Volatile RuntimeDirectory must NOT hold sole bg-tasks.json");
				assert.equal(fs.existsSync(expectedStateFile), true, `Persistent state file must exist at ${expectedStateFile}`);
				const snap = JSON.parse(fs.readFileSync(expectedStateFile, "utf8"));
				assert.equal(snap.tasks[0].state, "pending_notify");
				assert.equal(snap.tasks[0].terminalStatus, "exited");
				assert.equal(snap.tasks[0].exitCode, 0);

				// 2. Simulate systemd stopping & restarting leaf-execd.service with RuntimeDirectoryPreserve=no:
				// completely remove and recreate /run/leaf-execd!
				fs.rmSync(runDir, { recursive: true, force: true });
				fs.mkdirSync(runDir, { recursive: true });

				// 3. Bring Kernel online and start replacement Execd.
				const db = openKernelDb(dbPath);
				const kernel = new KernelServer(db, { socketPath: kernelSock, execdSockPath: execdSock, groupCommitMs: 2 });
				const kClient = new KernelClient(kernelSock);
				const daemon2 = createExecdDaemon({
					socketPath: execdSock,
					sandboxMode: "local",
					worktreeGc: false,
					delegateHomeGcIntervalMs: 0,
					env,
					log: () => {},
				});
				try {
					await kernel.start();
					await kClient.connect();
					await kClient.request({
						op: "actor.upsert",
						actor: { id: "root", kind: "root", name: "Master", status: "idle", workDir: worktree },
					});
					await kClient.request({
						op: "actor.upsert",
						actor: { id: "worker-1", kind: "worker", name: "Worker1", parentId: "root", status: "idle", workDir: worktree },
					});

					await daemon2.start();

					const rows = db.raw
						.prepare("SELECT payload FROM inbox WHERE target_actor_id = 'worker-1' AND kind = 'bg_task.exit'")
						.all() as Array<{ payload: string }>;
					assert.equal(rows.length, 1, `Expected pending_notify replay after RuntimeDirectory wipe in mode=${mode}`);
					const payload = JSON.parse(rows[0]!.payload) as Record<string, unknown>;
					assert.equal(payload.taskId, taskId);
					assert.equal(payload.status, "exited");
					assert.equal(payload.exitCode, 0);
					assert.equal(payload.interrupted, false);
					assert.equal(fs.existsSync(expectedStateFile), false, "Persistent state file must be unlinked once delivered");
				} finally {
					await daemon2.close().catch(() => {});
					await kClient.close().catch(() => {});
					await kernel.close().catch(() => {});
					db.close();
				}
			}

			// 4. Smooth upgrade migration from legacy `${socketPath}.bg-tasks.json` into persistent stateDir.
			const migBase = path.join(base, "legacy-migration");
			const migRunDir = path.join(migBase, "run");
			const migStateDir = path.join(migBase, "state");
			const migDataDir = path.join(migBase, "data");
			fs.mkdirSync(migRunDir, { recursive: true });
			fs.mkdirSync(migDataDir, { recursive: true });
			const migSock = path.join(migRunDir, "execd.sock");
			const migKernelSock = path.join(migBase, "kernel.sock");
			const legacyPath = `${migSock}.bg-tasks.json`;
			const persistentPath = path.join(migStateDir, "execd.sock.bg-tasks.json");
			const nowMs = Date.now();
			fs.writeFileSync(
				legacyPath,
				JSON.stringify({
					version: 1,
					instanceId: "legacy-inst",
					daemonPid: 99999,
					updatedAt: nowMs,
					tasks: [
						{
							taskId: "bg_legacy_mig_1",
							actorId: "worker-mig",
							actorKind: "worker",
							parentId: "root",
							projectId: null,
							command: "echo migrated",
							cwd: migDataDir,
							startedAt: nowMs - 500,
							finishedAt: nowMs - 100,
							kernelSockPath: migKernelSock,
							killReason: null,
							state: "pending_notify",
							terminalStatus: "exited",
							exitCode: 0,
							signal: null,
							stdoutTail: "migrated\n",
							stderrTail: "",
							updatedAt: nowMs - 100,
						},
					],
				}),
				"utf8",
			);

			const migEnv: NodeJS.ProcessEnv = {
				...daemonEnv,
				LEAF_DATA_DIR: migDataDir,
				LEAF_EXECD_STATE_DIR: migStateDir,
				LEAF_KERNEL_SOCK: migKernelSock,
				LEAF_EXECD_SOCK: migSock,
			};
			// Boot once while Kernel is still offline: migrates legacyPath -> persistentPath and removes legacyPath.
			const migDaemon1 = createExecdDaemon({
				socketPath: migSock,
				sandboxMode: "local",
				worktreeGc: false,
				delegateHomeGcIntervalMs: 0,
				env: migEnv,
				backgroundTaskOptions: { reconcileRetryDelaysMs: [] },
				log: () => {},
			});
			await migDaemon1.start();
			await migDaemon1.close();
			assert.equal(fs.existsSync(legacyPath), false, "Legacy socket-dir snapshot must be removed after migration");
			assert.equal(fs.existsSync(persistentPath), true, "Migrated snapshot must be persisted in LEAF_EXECD_STATE_DIR");

			// Wipe runDir completely, bring Kernel online, and verify delivery from persistentPath.
			fs.rmSync(migRunDir, { recursive: true, force: true });
			fs.mkdirSync(migRunDir, { recursive: true });
			const migDb = openKernelDb(path.join(migDataDir, "state.db"));
			const migKernel = new KernelServer(migDb, { socketPath: migKernelSock, execdSockPath: migSock, groupCommitMs: 2 });
			const migKClient = new KernelClient(migKernelSock);
			const migDaemon2 = createExecdDaemon({
				socketPath: migSock,
				sandboxMode: "local",
				worktreeGc: false,
				delegateHomeGcIntervalMs: 0,
				env: migEnv,
				log: () => {},
			});
			try {
				await migKernel.start();
				await migKClient.connect();
				await migKClient.request({
					op: "actor.upsert",
					actor: { id: "root", kind: "root", name: "Master", status: "idle", workDir: migDataDir },
				});
				await migKClient.request({
					op: "actor.upsert",
					actor: { id: "worker-mig", kind: "worker", name: "WorkerMig", parentId: "root", status: "idle", workDir: migDataDir },
				});
				await migDaemon2.start();
				const migRows = migDb.raw
					.prepare("SELECT payload FROM inbox WHERE target_actor_id = 'worker-mig' AND kind = 'bg_task.exit'")
					.all() as Array<{ payload: string }>;
				assert.equal(migRows.length, 1);
				const migPayload = JSON.parse(migRows[0]!.payload) as Record<string, unknown>;
				assert.equal(migPayload.taskId, "bg_legacy_mig_1");
				assert.equal(migPayload.status, "exited");
				assert.equal(migPayload.exitCode, 0);
				assert.equal(migPayload.interrupted, false);
				assert.equal(fs.existsSync(persistentPath), false);
			} finally {
				await migDaemon2.close().catch(() => {});
				await migKClient.close().catch(() => {});
				await migKernel.close().catch(() => {});
				migDb.close();
			}
		},
	);
});
