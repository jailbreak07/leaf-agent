import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { IDLE_PSI_PATHS } from "../../../scripts/run-tests.mjs";
import {
	createAdmissionController,
	createExecdClient,
	createExecdDaemon,
} from "../src/index.ts";
import { makeTempDirAsync as makeTempDir } from "./helpers/tmp.ts";


describe("execd/daemon startup orphan cgroup reconciliation", () => {
	it("invokes reconcileOrphans() once on boot, records the report, and logs counts", async () => {
		const tmp = await makeTempDir("leaf-execd-orphan-ok-");
		const sockPath = path.join(tmp, "execd.sock");
		const cpuFile = path.join(tmp, "cpu");
		const memFile = path.join(tmp, "memory");
		const cgroupRoot = path.join(tmp, "cgroup");
		const stateFile = path.join(tmp, "state", "cgroups.json");
		const staleCgroupDir = path.join(cgroupRoot, "call-orphan-1");
		const logs: Record<string, unknown>[] = [];

		await fsp.writeFile(cpuFile, "some avg10=1.00 avg60=1.00 avg300=1.00 total=1\n");
		await fsp.writeFile(memFile, "some avg10=1.00 avg60=1.00 avg300=1.00 total=1\n");
		await fsp.mkdir(staleCgroupDir, { recursive: true });
		await fsp.mkdir(path.dirname(stateFile), { recursive: true });
		await fsp.writeFile(
			stateFile,
			JSON.stringify([
				{
					callId: "orphan-call-1",
					cgroupPath: staleCgroupDir,
					pid: 999_999_991,
					createdAt: Date.now() - 10_000,
				},
			]),
		);

		const admission = createAdmissionController({
			platform: "linux",
			maxConcurrency: 2,
			psiCpuPath: cpuFile,
			psiMemoryPath: memFile,
			cgroupRoot,
			stateFilePath: stateFile,
		});

		let reconcileCalls = 0;
		const origReconcile = admission.reconcileOrphans.bind(admission);
		admission.reconcileOrphans = async (opts) => {
			reconcileCalls += 1;
			return origReconcile(opts);
		};

		const daemon = createExecdDaemon({
			socketPath: sockPath,
			sandboxMode: "local",
			admission,
			log: (entry) => logs.push(entry),
		});

		const beforeStart = daemon.lastOrphanReconcile;
		assert.equal(beforeStart, null);

		try {
			await daemon.start();
			// Calling start() a second time is idempotent and must not re-run reconciliation.
			await daemon.start();

			assert.equal(reconcileCalls, 1);
			assert.ok(daemon.lastOrphanReconcile);
			assert.equal(daemon.lastOrphanReconcile.adopted.length, 0);
			assert.equal(daemon.lastOrphanReconcile.cleaned.length, 0);
			assert.equal(daemon.lastOrphanReconcile.staleRemoved.length, 1);
			assert.equal(daemon.lastOrphanReconcile.staleRemoved[0]!.callId, "orphan-call-1");

			assert.equal(fs.existsSync(staleCgroupDir), false);
			const persistedAfter = JSON.parse(await fsp.readFile(stateFile, "utf8"));
			assert.deepEqual(persistedAfter, []);

			const reconcileLog = logs.find((e) => e.event === "execd.orphans_reconciled");
			assert.ok(reconcileLog, "expected execd.orphans_reconciled log entry");
			assert.equal(reconcileLog.adopted, 0);
			assert.equal(reconcileLog.cleaned, 0);
			assert.equal(reconcileLog.staleRemoved, 1);
			assert.equal(logs.some((e) => e.event === "execd.started"), true);

			const client = createExecdClient({ socketPath: sockPath });
			try {
				const pong = await client.ping();
				assert.equal(pong.ok, true);
			} finally {
				await client.close();
			}
		} finally {
			await daemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("degrades gracefully without blocking daemon startup when reconcileOrphans() throws", async () => {
		const tmp = await makeTempDir("leaf-execd-orphan-err-");
		const sockPath = path.join(tmp, "execd.sock");
		const logs: Record<string, unknown>[] = [];

		const admission = createAdmissionController({
			...IDLE_PSI_PATHS,
			platform: "linux",
			cgroupRoot: "/nonexistent/cgroup/root",
			stateFilePath: path.join(tmp, "cgroups.json"),
		});

		let reconcileCalls = 0;
		admission.reconcileOrphans = async () => {
			reconcileCalls += 1;
			throw new Error("EACCES: cgroup v2 root unavailable in nested container");
		};

		const daemon = createExecdDaemon({
			socketPath: sockPath,
			sandboxMode: "local",
			admission,
			log: (entry) => logs.push(entry),
		});

		try {
			await daemon.start();

			assert.equal(reconcileCalls, 1);
			assert.equal(daemon.lastOrphanReconcile, null);

			const errLog = logs.find((e) => e.event === "execd.orphan_reconcile_failed");
			assert.ok(errLog, "expected execd.orphan_reconcile_failed log entry");
			assert.match(String(errLog.error), /EACCES: cgroup v2 root unavailable/);
			assert.equal(logs.some((e) => e.event === "execd.started"), true);

			const client = createExecdClient({ socketPath: sockPath });
			try {
				const pong = await client.ping();
				assert.equal(pong.ok, true);
			} finally {
				await client.close();
			}
		} finally {
			await daemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("degrades gracefully when cgroup v2 root is unavailable (macOS / nested container)", async () => {
		const tmp = await makeTempDir("leaf-execd-orphan-nocg-");
		const sockPath = path.join(tmp, "execd.sock");
		const logs: Record<string, unknown>[] = [];

		const admission = createAdmissionController({
			platform: "darwin",
			psiCpuPath: "/nonexistent/psi/cpu",
			psiMemoryPath: "/nonexistent/psi/memory",
			cgroupRoot: "/nonexistent/cgroup/v2",
			stateFilePath: path.join(tmp, "cgroups.json"),
		});

		const daemon = createExecdDaemon({
			socketPath: sockPath,
			sandboxMode: "local",
			admission,
			log: (entry) => logs.push(entry),
		});

		try {
			await daemon.start();

			const status = admission.status();
			assert.equal(status.mode, "local-concurrency");
			assert.equal(status.cgroupAvailable, false);
			assert.deepEqual(daemon.lastOrphanReconcile, {
				adopted: [],
				cleaned: [],
				staleRemoved: [],
			});

			const reconcileLog = logs.find((e) => e.event === "execd.orphans_reconciled");
			assert.ok(reconcileLog, "expected execd.orphans_reconciled log entry");
			assert.equal(reconcileLog.adopted, 0);
			assert.equal(reconcileLog.cleaned, 0);
			assert.equal(reconcileLog.staleRemoved, 0);
			assert.equal(logs.some((e) => e.event === "execd.started"), true);

			const client = createExecdClient({ socketPath: sockPath });
			try {
				const pong = await client.ping();
				assert.equal(pong.ok, true);
			} finally {
				await client.close();
			}
		} finally {
			await daemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	// --- Consolidated from r2-execd-safety-fixes.test.ts ---
	it("3. reconcileOrphans refuses out-of-bounds/symlink cgroupPath and skips SIGKILL on PID starttime mismatch", async () => {
		const tmp = await makeTempDir("leaf-r2-cgroup-safety-");
		const cgroupRoot = path.join(tmp, "cgroup");
		const victimOutside = path.join(tmp, "victim-outside");
		const victimDotDot = path.join(tmp, "victim-dotdot");
		const victimSymlinkTarget = path.join(tmp, "victim-symlink-target");
		const symlinkInside = path.join(cgroupRoot, "call-symlink-escape");
		const validPidReuseCg = path.join(cgroupRoot, "call-pid-reuse");
		const stateFile = path.join(tmp, "state", "cgroups.json");

		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
			stdio: "ignore",
		});

		try {
			await fsp.mkdir(cgroupRoot, { recursive: true });
			await fsp.mkdir(victimOutside, { recursive: true });
			await fsp.writeFile(path.join(victimOutside, "keep.txt"), "precious");
			await fsp.writeFile(path.join(victimOutside, "cgroup.kill"), "0");

			await fsp.mkdir(victimDotDot, { recursive: true });
			await fsp.writeFile(path.join(victimDotDot, "keep.txt"), "precious-dotdot");

			await fsp.mkdir(victimSymlinkTarget, { recursive: true });
			await fsp.writeFile(path.join(victimSymlinkTarget, "keep.txt"), "precious-symlink");
			await fsp.symlink(victimSymlinkTarget, symlinkInside);

			await fsp.mkdir(validPidReuseCg, { recursive: true });
			await fsp.writeFile(path.join(validPidReuseCg, "cgroup.procs"), `${sleeper.pid}\n`);

			await fsp.mkdir(path.dirname(stateFile), { recursive: true });
			await fsp.writeFile(
				stateFile,
				JSON.stringify([
					{
						callId: "escape-abs",
						cgroupPath: victimOutside,
						pid: 999_999_992,
						createdAt: Date.now() - 5000,
					},
					{
						callId: "escape-dotdot",
						cgroupPath: path.join(cgroupRoot, "..", "victim-dotdot"),
						pid: 999_999_993,
						createdAt: Date.now() - 5000,
					},
					{
						callId: "escape-root-itself",
						cgroupPath: cgroupRoot,
						pid: 999_999_994,
						createdAt: Date.now() - 5000,
					},
					{
						callId: "escape-symlink",
						cgroupPath: symlinkInside,
						pid: 999_999_995,
						createdAt: Date.now() - 5000,
					},
					{
						callId: "pid-reuse-call",
						cgroupPath: validPidReuseCg,
						pid: sleeper.pid,
						pidStartTime: "1", // guaranteed mismatch with freshly spawned process
						createdAt: Date.now() - 5000,
					},
				]),
			);

			const ctrl = createAdmissionController({
				platform: "linux",
				cgroupRoot,
				stateFilePath: stateFile,
				psiCpuPath: "/nonexistent/psi/cpu",
				psiMemoryPath: "/nonexistent/psi/memory",
			});

			await ctrl.reconcileOrphans({ killOrphans: true });

			// None of the out-of-bounds targets or cgroupRoot may be removed or killed
			assert.equal(fs.existsSync(path.join(victimOutside, "keep.txt")), true, "outside dir must not be removed");
			assert.equal(await fsp.readFile(path.join(victimOutside, "cgroup.kill"), "utf8"), "0", "outside cgroup.kill must not be written");
			assert.equal(fs.existsSync(path.join(victimDotDot, "keep.txt")), true, ".. escape target must not be removed");
			assert.equal(fs.existsSync(cgroupRoot), true, "cgroupRoot itself must not be removed");
			assert.equal(fs.existsSync(path.join(victimSymlinkTarget, "keep.txt")), true, "symlink target must not be removed");

			// Sleeper process with mismatched pidStartTime must NOT have been SIGKILLed
			if (process.platform === "linux" && sleeper.pid) {
				let alive = true;
				try {
					process.kill(sleeper.pid, 0);
				} catch {
					alive = false;
				}
				assert.equal(alive, true, "process with mismatched pidStartTime must NOT be SIGKILLed");
			}

			ctrl.close();
		} finally {
			try {
				sleeper.kill("SIGKILL");
			} catch {
				// ignore
			}
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});
