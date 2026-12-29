import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { IDLE_PSI_PATHS, makeCleanEnv } from "../../../scripts/run-tests.mjs";
import {
	createAdmissionController,
	isPsiUnderPressure,
	parsePsiContent,
	readPsiSnapshot,
} from "../src/admission/psi-cgroup.ts";
import { createExecdClient } from "../src/client.ts";
import { createExecdDaemon } from "../src/daemon.ts";
import { createSandboxDriver, LightweightSandboxDriver, StrictSandboxDriver } from "../src/sandbox/driver.ts";
import { createBashAdmissionController } from "../src/tools/bash-admission.ts";
import { makeTempDir, makeTempDirAsync, rmTempDir } from "./helpers/tmp.ts";


describe("admission/psi-cgroup", () => {
	it("keeps the runner's idle PSI sample for delegate and Bash with a minimal daemon env", async (t) => {
		const ambient = makeCleanEnv([], {
			LEAF_PSI_CPU_PATH: "inherited-cpu",
			LEAF_PSI_MEMORY_PATH: "inherited-memory",
			NODE_DISABLE_COMPILE_CACHE: "1",
		});
		t.mock.property(process, "env", { ...process.env, ...ambient });
		const primary = createAdmissionController({ env: {}, platform: "linux" });
		const bash = createBashAdmissionController({}, primary);
		for (const ctrl of [primary, bash]) {
			t.after(() => ctrl.close());
			assert.equal(ctrl.psiCpuPath, IDLE_PSI_PATHS.psiCpuPath);
			assert.equal(ctrl.psiMemoryPath, IDLE_PSI_PATHS.psiMemoryPath);
			const { lastPsi } = await ctrl.init();
			assert.equal(lastPsi?.cpu.some.avg10, 0);
			assert.equal(lastPsi?.memory.some.avg10, 0);
			assert.equal(lastPsi?.memory.full?.avg10, 0);
		}
	});

	it("parses Linux /proc/pressure/{cpu,memory} format accurately", () => {
		const sample = [
			"some avg10=12.50 avg60=8.25 avg300=4.00 total=12345678",
			"full avg10=1.25 avg60=0.50 avg300=0.10 total=98765",
		].join("\n");

		const parsed = parsePsiContent(sample);
		assert.ok(parsed);
		assert.equal(parsed.some.avg10, 12.5);
		assert.equal(parsed.some.avg60, 8.25);
		assert.equal(parsed.some.avg300, 4);
		assert.equal(parsed.some.total, 12345678);
		assert.equal(parsed.full?.avg10, 1.25);
		assert.equal(parsed.full?.total, 98765);

		assert.equal(parsePsiContent("malformed content"), null);
	});

	it("local-concurrency never probes Linux pressure or cgroups, even when pumping queued calls", async (t) => {
		const dir = await makeTempDirAsync("leaf-adm-local-");
		t.after(() => rmTempDir(dir));
		const root = path.join(dir, "ignored");
		const registry = path.join(dir, "cgroups.json");
		const entry = JSON.stringify([{ callId: "old", cgroupPath: path.join(root, "call-old"), createdAt: 1 }]);
		await fsp.writeFile(registry, entry);
		const ctrl = createAdmissionController({
			platform: "linux",
			env: { LEAF_ADMISSION_MODE: "local-concurrency", LEAF_CGROUP_ROOT: root, LEAF_DATA_DIR: dir },
			stateFilePath: registry,
			maxConcurrency: 1,
			readPsi: () => assert.fail("local concurrency must not read /proc/pressure"),
		});
		t.after(() => ctrl.close());
		await ctrl.reconcileOrphans();
		const status = ctrl.status();
		assert.equal(status.mode, "local-concurrency");
		assert.equal(status.psiAvailable, false);
		assert.equal(status.lastPsi, null);
		assert.equal(status.cgroupAvailable, false);

		const first = await ctrl.acquire("first");
		const queued = ctrl.acquire("second", { waitTimeoutMs: 2_000 });
		assert.equal(ctrl.status().queuedCount, 1);
		await first.release();
		const second = await queued;
		assert.equal(second.mode, "local-concurrency");
		assert.equal(second.cgroupPath, null);
		await second.release();
		assert.equal(fs.existsSync(root), false);
		assert.equal(await fsp.readFile(registry, "utf8"), entry);
	});

	async function linuxAdmissionEnv(t: TestContext) {
		const dir = await makeTempDirAsync("leaf-adm-mode-");
		t.after(() => rmTempDir(dir));
		const pressure = path.join(dir, "pressure");
		await fsp.writeFile(pressure, "some avg10=1.00 avg60=1.00 avg300=1.00 total=1\n");
		return {
			LEAF_ADMISSION_MODE: "linux-psi-cgroup", LEAF_CGROUP_ROOT: path.join(dir, "cgroup"), LEAF_DATA_DIR: dir,
			LEAF_PSI_CPU_PATH: pressure, LEAF_PSI_MEMORY_PATH: pressure,
		};
	}

	it("uses the explicit mode for both delegate and Bash admission", async (t) => {
		const env = await linuxAdmissionEnv(t);
		const primary = createAdmissionController({ env, platform: "linux", mode: "linux-psi-only" });
		const bash = createBashAdmissionController(env, primary);
		for (const ctrl of [primary, bash]) {
			t.after(() => ctrl.close());
			const status = await ctrl.init();
			assert.equal(status.mode, "linux-psi-only");
			assert.equal(status.psiAvailable, true);
			assert.equal(status.cgroupAvailable, false);
			const lease = await ctrl.acquire("psi-only");
			assert.equal(lease.cgroupPath, null);
			await lease.release();
		}
		assert.equal(fs.existsSync(env.LEAF_CGROUP_ROOT), false);
	});

	it("resolves Linux admission from available resources and rejects unknown settings", async (t) => {
		const env = await linuxAdmissionEnv(t);
		for (const [mode, expected] of [
			["local-concurrency", "local-concurrency"],
			["linux-psi-only", "linux-psi-only"],
			["linux-psi-cgroup", "linux-psi-cgroup"],
			["auto", "linux-psi-cgroup"],
		] as const) {
			const ctrl = createAdmissionController({ platform: "linux", env: { ...env, LEAF_ADMISSION_MODE: mode } });
			t.after(() => ctrl.close());
			assert.equal((await ctrl.init()).mode, expected);
		}
		const noRoot = createAdmissionController({ platform: "linux", env, cgroupRoot: null });
		t.after(() => noRoot.close());
		assert.equal((await noRoot.init()).mode, "linux-psi-only");
		assert.throws(() => createAdmissionController({ env: { LEAF_ADMISSION_MODE: "typo" } }), /LEAF_ADMISSION_MODE/);
	});

	it("evaluates PSI thresholds and gates admission until pressure subsides", async () => {
		const tmp = await makeTempDirAsync("leaf-adm-psi-");
		const cpuFile = path.join(tmp, "cpu");
		const memFile = path.join(tmp, "memory");
		try {
			// Start with high CPU pressure
			await fsp.writeFile(cpuFile, "some avg10=85.00 avg60=50.00 avg300=20.00 total=100\n");
			await fsp.writeFile(
				memFile,
				"some avg10=5.00 avg60=2.00 avg300=1.00 total=10\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
			);

			const snap = await readPsiSnapshot(cpuFile, memFile);
			assert.ok(snap);
			assert.equal(
				isPsiUnderPressure(snap, { cpuSomeAvg10: 60, memorySomeAvg10: 40, memoryFullAvg10: 15 }),
				true,
			);

			const ctrl = createAdmissionController({
				platform: "linux",
				maxConcurrency: 4,
				psiCpuPath: cpuFile,
				psiMemoryPath: memFile,
				psiThresholds: { cpuSomeAvg10: 60, memorySomeAvg10: 40, memoryFullAvg10: 15 },
				cgroupRoot: null,
				pollIntervalMs: 30,
			});
			const st = await ctrl.init();
			assert.equal(st.mode, "linux-psi-only");

			// Schedule pressure drop after 80ms
			setTimeout(async () => {
				await fsp.writeFile(cpuFile, "some avg10=10.00 avg60=10.00 avg300=10.00 total=100\n");
			}, 80);

			const t0 = Date.now();
			const lease = await ctrl.acquire("call-psi-1", { waitTimeoutMs: 2_000 });
			const elapsed = Date.now() - t0;
			assert.ok(elapsed >= 50, `expected admission to wait for PSI drop, got ${elapsed}ms`);
			assert.equal(lease.mode, "linux-psi-only");
			await lease.release();
			ctrl.close();
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("keeps one forward-progress slot under CPU PSI pressure while retaining memory overload gating", async () => {
		const tmp = await makeTempDirAsync("leaf-adm-psi-progress-");
		const cpuFile = path.join(tmp, "cpu");
		const memFile = path.join(tmp, "memory");
		try {
			await fsp.writeFile(cpuFile, "some avg10=85.00 avg60=50.00 avg300=20.00 total=100\n");
			await fsp.writeFile(memFile, "some avg10=0.00 avg60=0.00 avg300=0.00 total=10\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n");
			const ctrl = createAdmissionController({
				platform: "linux",
				maxConcurrency: 2,
				psiCpuPath: cpuFile,
				psiMemoryPath: memFile,
				psiThresholds: { cpuSomeAvg10: 60, memorySomeAvg10: 40, memoryFullAvg10: 15 },
				cgroupRoot: null,
				pollIntervalMs: 20,
			});
			const first = await ctrl.acquire("progress-1", { waitTimeoutMs: 500, allowForwardProgress: true });
			let secondSettled = false;
			const secondPromise = ctrl.acquire("progress-2", { waitTimeoutMs: 500, allowForwardProgress: true }).then((lease) => {
				secondSettled = true;
				return lease;
			});
			await new Promise((resolve) => setTimeout(resolve, 60));
			assert.equal(secondSettled, false, "CPU pressure must still bound excess concurrency after the progress slot");
			await first.release();
			const second = await secondPromise;
			await second.release();
			assert.equal(ctrl.status().activeCount, 0);
			ctrl.close();
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("persists call_id -> cgroup_path, writes cgroup v2 limits, and reconciles orphans after restart", async () => {
		const tmp = await makeTempDirAsync("leaf-adm-cg-");
		const cpuFile = path.join(tmp, "cpu");
		const memFile = path.join(tmp, "memory");
		const cgroupRoot = path.join(tmp, "cgroup");
		const stateFile = path.join(tmp, "state", "cgroups.json");
		let ctrl1: ReturnType<typeof createAdmissionController> | undefined;
		let ctrl2: ReturnType<typeof createAdmissionController> | undefined;
		try {
			await fsp.writeFile(cpuFile, "some avg10=1.00 avg60=1.00 avg300=1.00 total=1\n");
			await fsp.writeFile(memFile, "some avg10=1.00 avg60=1.00 avg300=1.00 total=1\n");

			ctrl1 = createAdmissionController({
				platform: "linux",
				maxConcurrency: 2,
				psiCpuPath: cpuFile,
				psiMemoryPath: memFile,
				cgroupRoot,
				stateFilePath: stateFile,
			});
			const st = await ctrl1.init();
			assert.equal(st.mode, "linux-psi-cgroup");

			const lease = await ctrl1.acquire("call/42", {
				limits: { memoryMaxBytes: 512 * 1024 * 1024, cpuQuotaUs: 100_000, pidsMax: 64 },
			});
			assert.ok(lease.cgroupPath);
			assert.equal(fs.existsSync(lease.cgroupPath), true);
			assert.equal(await fsp.readFile(path.join(lease.cgroupPath, "memory.max"), "utf8"), String(512 * 1024 * 1024));
			assert.equal(await fsp.readFile(path.join(lease.cgroupPath, "cpu.max"), "utf8"), "100000 100000");
			assert.equal(await fsp.readFile(path.join(lease.cgroupPath, "pids.max"), "utf8"), "64");

			await lease.attachPid(999_999_991); // non-existent PID simulating dead process after crash
			const persisted = JSON.parse(await fsp.readFile(stateFile, "utf8"));
			assert.equal(persisted.length, 1);
			assert.equal(persisted[0].callId, "call/42");
			assert.equal(persisted[0].cgroupPath, lease.cgroupPath);
			// Simulate a daemon crash by leaving ctrl1's active cgroup registered while a
			// fresh controller reconciles the persisted orphan.
			ctrl2 = createAdmissionController({
				platform: "linux",
				maxConcurrency: 2,
				psiCpuPath: cpuFile,
				psiMemoryPath: memFile,
				cgroupRoot,
				stateFilePath: stateFile,
			});
			const report = await ctrl2.reconcileOrphans({ killOrphans: true });
			assert.equal(report.staleRemoved.length, 1);
			assert.equal(report.staleRemoved[0]!.callId, "call/42");
			assert.equal(fs.existsSync(lease.cgroupPath), false);

			const after = JSON.parse(await fsp.readFile(stateFile, "utf8"));
			assert.equal(after.length, 0);
		} finally {
			await ctrl2?.close();
			await ctrl1?.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("gracefully degrades to lightweight local concurrency cap on macOS or missing PSI/cgroup", async () => {
		const ctrl = createAdmissionController({
			platform: "darwin",
			maxConcurrency: 2,
			psiCpuPath: "/nonexistent/psi/cpu",
			psiMemoryPath: "/nonexistent/psi/memory",
			cgroupRoot: "/nonexistent/cgroup",
			pollIntervalMs: 20,
		});

		const st = await ctrl.init();
		assert.equal(st.mode, "local-concurrency");
		assert.equal(st.psiAvailable, false);
		assert.equal(st.cgroupAvailable, false);

		const l1 = await ctrl.acquire("local-1");
		const l2 = await ctrl.acquire("local-2");
		assert.equal(l1.cgroupPath, null);
		assert.equal(ctrl.status().activeCount, 2);

		let l3Acquired = false;
		const l3Promise = ctrl.acquire("local-3").then((lease) => {
			l3Acquired = true;
			return lease;
		});

		await new Promise((r) => setTimeout(r, 40));
		assert.equal(l3Acquired, false);
		assert.equal(ctrl.status().queuedCount, 1);

		await l1.release();
		const l3 = await l3Promise;
		assert.equal(l3Acquired, true);

		await l2.release();
		await l3.release();
		assert.equal(ctrl.status().activeCount, 0);
		ctrl.close();
	});

	it("logs rate-limited structured JSON warnings on cgroup/PSI failures and exposes error counts via status and execd ping", async () => {
		const dir = makeTempDir("leaf-i3518-execd-");
		const warnLogs: string[] = [];
		const daemonLogs: Array<Record<string, unknown>> = [];
		const sockPath = path.join(dir, "execd.sock");

		const cgRoot = path.join(dir, "cg");
		const callCg = path.join(cgRoot, "call-err-1");
		fs.mkdirSync(path.join(callCg, "memory.max"), { recursive: true });
		fs.mkdirSync(path.join(callCg, "cgroup.procs"), { recursive: true });

		const admission = createAdmissionController({
			platform: "linux",
			cgroupRoot: cgRoot,
			psiCpuPath: path.join(dir, "missing-cpu-psi"),
			psiMemoryPath: path.join(dir, "missing-mem-psi"),
			stateFilePath: path.join(dir, "state.json"),
			warnLogStream: { write: (c) => warnLogs.push(c) },
			warnRateLimitMs: 60_000,
		});
		const daemon = createExecdDaemon({
			socketPath: sockPath,
			sandboxMode: "strict",
			admission,
			worktreeGc: false,
			log: (entry) => daemonLogs.push(entry),
		});

		try {
			await daemon.start();
			const startedLog = daemonLogs.find((e) => e.event === "execd.started");
			assert.ok(startedLog, "expected execd.started log");
			assert.equal(startedLog.requestedAdmissionMode, admission.requestedMode);
			assert.equal(startedLog.admissionMode, admission.status().mode);
			assert.equal(startedLog!.sandboxMode, "strict");
			assert.equal(startedLog!.sandboxBackend, process.platform === "darwin" ? "seatbelt" : "bwrap");

			const lease1 = await admission.acquire("err-1", { limits: { memoryMaxBytes: 1024 } });
			await lease1.attachPid(process.pid);
			await lease1.attachPid(process.pid);
			await lease1.release();

			const st = admission.status();
			assert.equal(st.errorCounts.write_memory_max, 1);
			assert.equal(st.errorCounts.attach_pid, 2);
			assert.ok(st.totalErrors >= 3);

			const attachWarns = warnLogs
				.map((l) => JSON.parse(l) as Record<string, unknown>)
				.filter((e) => e.event === "execd.psi_cgroup.error" && e.op === "attach_pid");
			assert.equal(attachWarns.length, 1, "expected rate-limited deduplication for repeated attach_pid warnings");

			const client = createExecdClient({ socketPath: sockPath });
			const ping = await client.ping();
			assert.equal(ping.ok, true);
			assert.equal(ping.admissionErrorTotal, st.totalErrors);
			assert.deepEqual(ping.admissionErrorCounts, st.errorCounts);
		} finally {
			await daemon.close();
			rmTempDir(dir);
		}
	});

	it("keeps LEAF_SANDBOX_MODE=strict on StrictSandboxDriver and explicit lightweight on LightweightSandboxDriver with honest labels", async () => {
		const dir = makeTempDir("leaf-i3518-sb-");
		try {
			const strictDriver = createSandboxDriver({ env: { LEAF_SANDBOX_MODE: "strict", PATH: process.env.PATH } });
			assert.ok(strictDriver instanceof StrictSandboxDriver);
			assert.equal(strictDriver.mode, "strict");
			const strictRes = await strictDriver.exec({
				command: "echo ok",
				cwd: dir,
				policy: { worktreeRoot: dir, writeScope: ["."] },
			});
			assert.equal(strictRes.exitCode, 0);
			assert.equal(strictRes.sandboxed, true);
			assert.equal(strictRes.backend, process.platform === "darwin" ? "seatbelt" : "bwrap");
			assert.equal(strictRes.mode, "strict");

			const lwDriver = createSandboxDriver({ env: { LEAF_SANDBOX_MODE: "lightweight", PATH: process.env.PATH } });
			assert.ok(lwDriver instanceof LightweightSandboxDriver);
			assert.equal(lwDriver.mode, "lightweight");
			const lwRes = await lwDriver.exec({
				command: "echo ok",
				cwd: dir,
				policy: { worktreeRoot: dir, writeScope: ["."] },
			});
			assert.equal(lwRes.exitCode, 0);
			assert.equal(lwRes.sandboxed, false);
			assert.equal(lwRes.backend, "lightweight");
			assert.equal(lwRes.mode, "lightweight");
		} finally {
			rmTempDir(dir);
		}
	});

	// --- Consolidated from m4d-regressions.test.ts ---
	it("A-F4: AdmissionController.acquire() prevents async TOCTOU concurrency overshoot", async () => {
		const tmp = await makeTempDirAsync("leaf-m4d-adm-");
		const stateFilePath = path.join(tmp, "cgroups.json");
		const ctrl = createAdmissionController({
			platform: "darwin",
			maxConcurrency: 1,
			stateFilePath,
			pollIntervalMs: 15,
		});

		try {
			const settled: string[] = [];
			const p1 = ctrl.acquire("call-1").then((lease) => {
				settled.push("call-1");
				return lease;
			});
			const p2 = ctrl.acquire("call-2").then((lease) => {
				settled.push("call-2");
				return lease;
			});
			const p3 = ctrl.acquire("call-3").then((lease) => {
				settled.push("call-3");
				return lease;
			});

			// Synchronously before any await resolves, slot 1 is reserved and 2 waiters are queued.
			const syncStatus = ctrl.status();
			assert.equal(syncStatus.activeCount, 1);
			assert.equal(syncStatus.queuedCount, 2);

			const lease1 = await p1;
			await new Promise((r) => setTimeout(r, 30));

			assert.deepEqual(settled, ["call-1"]);
			assert.equal(ctrl.status().activeCount, 1);
			assert.equal(ctrl.status().queuedCount, 2);

			await lease1.release();
			const lease2 = await p2;
			await new Promise((r) => setTimeout(r, 30));

			assert.deepEqual(settled, ["call-1", "call-2"]);
			assert.equal(ctrl.status().activeCount, 1);
			assert.equal(ctrl.status().queuedCount, 1);

			await lease2.release();
			const lease3 = await p3;
			assert.deepEqual(settled, ["call-1", "call-2", "call-3"]);
			assert.equal(ctrl.status().activeCount, 1);
			assert.equal(ctrl.status().queuedCount, 0);

			await lease3.release();
			assert.equal(ctrl.status().activeCount, 0);
			assert.equal(ctrl.status().queuedCount, 0);
		} finally {
			ctrl.close();
			rmTempDir(tmp);
		}
	});
});
