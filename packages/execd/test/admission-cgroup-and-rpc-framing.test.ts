import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { describe, it, mock } from "node:test";
import { IDLE_PSI_PATHS } from "../../../scripts/run-tests.mjs";
import { KernelClient } from "../../kernel/src/protocol/client.ts";
import { KernelTransport } from "../../kernel/src/protocol/transport.ts";
import { probeExecdDiagnostics, probeKernelSocket, queryKernelDiagnostics, resolveIpcEndpoint, PROXY_SOCKET_BASENAME_RE } from "../../platform/src/index.ts";
import { prepareWorkerProxySandboxPolicy } from "../src/capability/worker-proxy-policy.ts";
import { PersistentCtxProxyForwarder } from "../src/delegate/ctx-proxy-forwarder.ts";
import { createSandboxDriver } from "../src/sandbox/driver.ts";
import { releaseExecdWorktreeSessionsBestEffort } from "../src/worktree/execd-notify.ts";
import {
	reconcilePersistedCgroupOrphans,
	removeCgroupTree,
	resolveDefaultAdmissionStateBase,
	sweepStaleCgroupRegistryTmpFiles,
	writePersistedCgroupRegistry,
} from "../src/admission/cgroup-v2.ts";
import { createAdmissionController } from "../src/admission/psi-cgroup.ts";
import { createWorkerCapabilityProxy } from "../src/capability/ctx-proxy.ts";
import { ExecdClientError, createExecdClient } from "../src/client.ts";
import { createExecdDaemon } from "../src/daemon.ts";
import {
	createAuthzActorLookup,
	resolveVerifiedCallerActorKind,
	updateActorLineageCache,
	type ActorLineageNode,
} from "../src/tools/background-authz.ts";
import { createKernelSocketNotifier } from "../src/tools/background-notifier.ts";
import { createBashAdmissionController } from "../src/tools/bash-admission.ts";
import { makeTempDirAsync as makeTempDir } from "./helpers/tmp.ts";

async function writeHealthyPsi(dir: string): Promise<{ cpuPath: string; memPath: string }> {
	const cpuPath = path.join(dir, "psi-cpu");
	const memPath = path.join(dir, "psi-mem");
	await fsp.writeFile(cpuPath, "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n", "utf8");
	await fsp.writeFile(
		memPath,
		"some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
		"utf8",
	);
	return { cpuPath, memPath };
}

function readNdjsonResponses(
	socket: net.Socket,
	expectedCount: number,
	timeoutMs = 15_000,
): Promise<Array<Record<string, unknown>>> {
	return new Promise((resolve, reject) => {
		const responses: Array<Record<string, unknown>> = [];
		let buf = "";
		let settled = false;

		const finish = (err: Error | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (err) reject(err);
			else resolve(responses);
		};

		const timer = setTimeout(() => {
			finish(new Error(`Timed out waiting for ${expectedCount} NDJSON responses (got ${responses.length})`));
		}, timeoutMs);
		timer.unref();

		socket.on("data", (chunk: Buffer | string) => {
			buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			let idx = buf.indexOf("\n");
			while (idx !== -1) {
				const line = buf.slice(0, idx).trim();
				buf = buf.slice(idx + 1);
				if (line.length > 0) {
					responses.push(JSON.parse(line) as Record<string, unknown>);
					if (responses.length >= expectedCount) {
						finish(null);
						return;
					}
				}
				idx = buf.indexOf("\n");
			}
		});
		socket.once("error", (err) => finish(err));
		socket.once("close", () => {
			if (!settled) {
				if (responses.length >= expectedCount) finish(null);
				else finish(new Error(`Socket closed after ${responses.length}/${expectedCount} responses`));
			}
		});
	});
}

async function connectUnix(sockPath: string): Promise<net.Socket> {
	const sock = net.createConnection(sockPath);
	await new Promise<void>((resolve, reject) => {
		sock.once("connect", () => resolve());
		sock.once("error", reject);
	});
	return sock;
}

describe("Execd cgroup registry isolation, atomic writes, and stale .tmp sweep", () => {
	describe("resolveDefaultAdmissionStateBase precedence & wiring", () => {
		it("enforces dataDir > dbPath > LEAF_DATA_DIR > per-UID tmpdir (+ NODE_TEST_CONTEXT)", () => {
			const tmpBase = path.resolve("/tmp/custom-tmp-i3646");
			const baseEnv: NodeJS.ProcessEnv = {
				LEAF_DATA_DIR: "/tmp/example-workspace/env-data-dir",
				TMPDIR: tmpBase,
				NODE_TEST_CONTEXT: "child-v8",
			};

			assert.equal(
				resolveDefaultAdmissionStateBase({
					dataDir: "  /tmp/example-workspace/explicit-data  ",
					dbPath: "/tmp/example-workspace/db-dir/leaf.sqlite",
					env: baseEnv,
					uid: 1002,
					pid: 4242,
				}),
				path.resolve("/tmp/example-workspace/explicit-data"),
			);
			assert.equal(
				resolveDefaultAdmissionStateBase({
					dataDir: "   ",
					dbPath: "/tmp/example-workspace/db-dir/leaf.sqlite",
					env: baseEnv,
					uid: 1002,
					pid: 4242,
				}),
				path.resolve("/tmp/example-workspace/db-dir"),
			);
			assert.equal(
				resolveDefaultAdmissionStateBase({ dbPath: ":memory:", env: baseEnv, uid: 1002, pid: 4242 }),
				path.resolve("/tmp/example-workspace/env-data-dir"),
			);
			assert.equal(
				resolveDefaultAdmissionStateBase({ dbPath: "file::memory:?cache=shared", env: baseEnv, uid: 1002, pid: 4242 }),
				path.resolve("/tmp/example-workspace/env-data-dir"),
			);
			assert.equal(
				resolveDefaultAdmissionStateBase({ env: baseEnv, uid: 1002, pid: 4242 }),
				path.resolve("/tmp/example-workspace/env-data-dir"),
			);
			assert.equal(
				resolveDefaultAdmissionStateBase({ env: { TMPDIR: tmpBase }, uid: 1002, pid: 4242 }),
				path.join(tmpBase, "leaf-execd-1002"),
			);
			assert.equal(
				resolveDefaultAdmissionStateBase({ env: { TMPDIR: tmpBase }, uid: 0, pid: 4242 }),
				path.join(tmpBase, "leaf-execd-0"),
			);
			assert.equal(
				resolveDefaultAdmissionStateBase({ env: { TMPDIR: tmpBase }, uid: null, pid: 4242 }),
				path.join(tmpBase, "leaf-execd"),
			);
			assert.equal(
				resolveDefaultAdmissionStateBase({ env: { TMPDIR: tmpBase, NODE_TEST_CONTEXT: "child-v8" }, uid: 1002, pid: 9876 }),
				path.join(tmpBase, "leaf-execd-1002", "test-9876"),
			);
			assert.equal(
				resolveDefaultAdmissionStateBase({ env: { TMPDIR: tmpBase, NODE_TEST_CONTEXT: "   " }, uid: 1002, pid: 9876 }),
				path.join(tmpBase, "leaf-execd-1002"),
			);
		});

		it("wires AdmissionController and createBashAdmissionController to resolveDefaultAdmissionStateBase", () => {
			const dataDir = path.resolve("/tmp/leaf-i3646-wired-data");
			const dbPath = path.resolve("/tmp/leaf-i3646-wired-db/state.sqlite");

			const admFromData = createAdmissionController({ dataDir, env: {} });
			assert.equal(admFromData.stateFilePath, path.join(dataDir, "leaf-execd-cgroups.json"));

			const admFromDb = createAdmissionController({ dbPath, env: {} });
			assert.equal(admFromDb.stateFilePath, path.join(path.dirname(dbPath), "leaf-execd-cgroups.json"));

			const bashFromData = createBashAdmissionController({}, undefined, { dataDir });
			assert.equal(bashFromData.stateFilePath, path.join(dataDir, "leaf-execd-bash-cgroups.json"));

			const bashFromDb = createBashAdmissionController({}, undefined, { dbPath });
			assert.equal(bashFromDb.stateFilePath, path.join(path.dirname(dbPath), "leaf-execd-bash-cgroups.json"));

			const bashDerived = createBashAdmissionController({}, admFromData);
			assert.equal(bashDerived.stateFilePath, path.join(dataDir, "leaf-execd-cgroups-bash.json"));

			const testTmp = path.resolve("/tmp/leaf-i3646-test-tmp");
			const expectedUid = typeof process.getuid === "function" ? `leaf-execd-${process.getuid()}` : "leaf-execd";
			const admTestFallback = createAdmissionController({ env: { TMPDIR: testTmp, NODE_TEST_CONTEXT: "child-v8" } });
			assert.equal(admTestFallback.stateFilePath, path.join(testTmp, expectedUid, `test-${process.pid}`, "leaf-execd-cgroups.json"));
			const bashTestFallback = createBashAdmissionController({ TMPDIR: testTmp, NODE_TEST_CONTEXT: "child-v8" });
			assert.equal(bashTestFallback.stateFilePath, path.join(testTmp, expectedUid, `test-${process.pid}`, "leaf-execd-bash-cgroups.json"));

			for (const c of [admFromData, admFromDb, bashFromData, bashFromDb, bashDerived, admTestFallback, bashTestFallback]) {
				c.close();
			}
		});

		it("ignores ambient production LEAF_DATA_DIR and state-file env vars in test runtime while honoring non-prod values ([B2], [NB3])", async () => {
			const testTmp = path.resolve("/tmp/leaf-i3646-b2-tmp");
			const customDataDir = path.resolve("/tmp/leaf-i3646-custom-nonprod");
			const expectedUid = typeof process.getuid === "function" ? `leaf-execd-${process.getuid()}` : "leaf-execd";

			assert.equal(
				resolveDefaultAdmissionStateBase({
					env: { LEAF_DATA_DIR: "/var/lib/leaf", TMPDIR: testTmp, NODE_TEST_CONTEXT: "child-v8" },
					uid: 1002,
					pid: 7777,
				}),
				path.join(testTmp, "leaf-execd-1002", "test-7777"),
			);
			assert.equal(
				resolveDefaultAdmissionStateBase({
					env: { LEAF_DATA_DIR: "/var/lib/leaf", TMPDIR: testTmp, VITEST: "true" },
					uid: 1002,
					pid: 7778,
				}),
				path.join(testTmp, "leaf-execd-1002", "test-7778"),
			);
			assert.equal(
				resolveDefaultAdmissionStateBase({
					env: { LEAF_DATA_DIR: customDataDir, TMPDIR: testTmp, NODE_TEST_CONTEXT: "child-v8" },
					uid: 1002,
					pid: 7779,
				}),
				customDataDir,
			);

			const admProdEnv = createAdmissionController({
				stateFilePath: "   ",
				env: {
					LEAF_DATA_DIR: "/var/lib/leaf",
					LEAF_ADMISSION_STATE_FILE: "/var/lib/leaf/leaf-execd-cgroups.json",
					TMPDIR: testTmp,
					NODE_TEST_CONTEXT: "child-v8",
				},
			});
			assert.equal(admProdEnv.stateFilePath, path.join(testTmp, expectedUid, `test-${process.pid}`, "leaf-execd-cgroups.json"));
			admProdEnv.close();

			const bashProdEnv = createBashAdmissionController({
				LEAF_DATA_DIR: "/var/lib/leaf",
				LEAF_BASH_ADMISSION_STATE_FILE: "/run/leaf/leaf-execd-bash-cgroups.json",
				TMPDIR: testTmp,
				NODE_TEST_CONTEXT: "child-v8",
			});
			assert.equal(bashProdEnv.stateFilePath, path.join(testTmp, expectedUid, `test-${process.pid}`, "leaf-execd-bash-cgroups.json"));
			bashProdEnv.close();

			await assert.rejects(
				() => writePersistedCgroupRegistry("/var/lib/leaf/leaf-execd-cgroups.json", [], { NODE_TEST_CONTEXT: "child-v8" }),
				/TEST_PROD_GUARD_BLOCKED/,
			);
			await assert.rejects(
				() => writePersistedCgroupRegistry("/run/leaf/leaf-execd-cgroups.json", [], { NODE_TEST_CONTEXT: "child-v8" }),
				/TEST_PROD_GUARD_BLOCKED/,
			);
		});
	});

	describe("writePersistedCgroupRegistry atomic write, cleanup, and concurrency", () => {
		it("unlinks the .tmp file on EPERM rename failure with 0 leaked .tmp files", async () => {
			const dir = await makeTempDir("leaf-i3646-eperm-");
			const stateFile = path.join(dir, "sub", "leaf-execd-cgroups.json");
			let observedTmpPath: string | null = null;
			const renameMock = mock.method(fsp, "rename", async (src: fs.PathLike, _dst: fs.PathLike) => {
				observedTmpPath = String(src);
				assert.equal(fs.existsSync(observedTmpPath), true, "expected tmp file to exist before rename");
				throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
			});

			try {
				await assert.rejects(
					() => writePersistedCgroupRegistry(stateFile, []),
					(err: NodeJS.ErrnoException) => err.code === "EPERM",
				);
				assert.ok(observedTmpPath, "expected rename to have been called");
				assert.equal(fs.existsSync(observedTmpPath!), false, "expected .tmp file to be unlinked after EPERM");
				const remaining = await fsp.readdir(path.dirname(stateFile));
				assert.deepEqual(remaining.filter((f) => f.endsWith(".tmp")), [], "expected 0 leaked .tmp files");
			} finally {
				renameMock.mock.restore();
				await fsp.rm(dir, { recursive: true, force: true });
			}
		});

		it("unlinks the .tmp file on real filesystem rename failure (target is a directory) and read-only dir", async () => {
			const dir = await makeTempDir("leaf-i3646-fsfail-");
			const stateFileAsDir = path.join(dir, "leaf-execd-cgroups.json");
			const roDir = path.join(dir, "ro-dir");
			try {
				await fsp.mkdir(stateFileAsDir);
				await assert.rejects(() => writePersistedCgroupRegistry(stateFileAsDir, []));
				const entriesAfterDirTarget = await fsp.readdir(dir);
				assert.deepEqual(entriesAfterDirTarget.filter((f) => f.endsWith(".tmp")), [], "expected 0 leaked .tmp files after EISDIR rename failure");

				if (typeof process.getuid === "function" && process.getuid() !== 0) {
					await fsp.mkdir(roDir, { mode: 0o500 });
					await assert.rejects(() => writePersistedCgroupRegistry(path.join(roDir, "leaf-execd-cgroups.json"), []));
					assert.deepEqual(await fsp.readdir(roDir), [], "expected 0 leaked files in read-only dir");
				}
			} finally {
				if (fs.existsSync(roDir)) await fsp.chmod(roDir, 0o700).catch(() => {});
				await fsp.rm(dir, { recursive: true, force: true });
			}
		});

		it("uses monotonic per-process temp filenames so concurrent writes never race on .tmp", async () => {
			const dir = await makeTempDir("leaf-i3646-concurrent-");
			const nestedDir = path.join(dir, "state");
			const stateFile = path.join(nestedDir, "leaf-execd-cgroups.json");
			const origRename = fsp.rename.bind(fsp);
			const seenTmpPaths: string[] = [];
			const renameSpy = mock.method(fsp, "rename", async (src: fs.PathLike, dst: fs.PathLike) => {
				seenTmpPaths.push(String(src));
				return origRename(src, dst);
			});

			try {
				const count = 24;
				await Promise.all(
					Array.from({ length: count }, (_, i) =>
						writePersistedCgroupRegistry(stateFile, [
							{ callId: `call-${i}`, cgroupPath: `/sys/fs/cgroup/leaf/call-${i}`, createdAt: 1_700_000_000_000 + i },
						]),
					),
				);

				assert.equal(seenTmpPaths.length, count);
				assert.equal(new Set(seenTmpPaths).size, count, "every concurrent write must use a distinct .tmp path");
				for (const p of seenTmpPaths) {
					assert.match(path.basename(p), new RegExp(`^leaf-execd-cgroups\\.json\\.${process.pid}\\.\\d+\\.[0-9a-f]{8}\\.tmp$`));
				}

				assert.deepEqual(await fsp.readdir(nestedDir), ["leaf-execd-cgroups.json"], "no .tmp files should remain");
				const parsed = JSON.parse(await fsp.readFile(stateFile, "utf8"));
				assert.equal(Array.isArray(parsed), true);
				assert.equal(parsed.length, 1);

				if (process.platform !== "win32") {
					assert.equal((await fsp.stat(nestedDir)).mode & 0o777, 0o700, "parent dir should be created with mode 0700");
					assert.equal((await fsp.stat(stateFile)).mode & 0o777, 0o600, "state file should be written with mode 0600");
				}
			} finally {
				renameSpy.mock.restore();
				await fsp.rm(dir, { recursive: true, force: true });
			}
		});

		it("rejects symlinked parent dirs, foreign-UID squatting, unwritable/world-writable dirs, and uses O_EXCL (flag: wx) ([B1])", async () => {
			const dir = await makeTempDir("leaf-i3646-b1-sec-");
			const ownUid = typeof process.getuid === "function" ? process.getuid() : 1000;
			const victimDir = path.join(dir, "victim");
			const symlinkUidDir = path.join(dir, `leaf-execd-${ownUid}`);
			try {
				await fsp.mkdir(victimDir, { mode: 0o700 });
				await fsp.symlink(victimDir, symlinkUidDir);

				await assert.rejects(
					() => writePersistedCgroupRegistry(path.join(symlinkUidDir, "leaf-execd-cgroups.json"), []),
					(err: NodeJS.ErrnoException) => err.code === "EPERM",
				);
				assert.deepEqual(await fsp.readdir(victimDir), [], "must not write into symlink target dir");

				await assert.rejects(
					() => writePersistedCgroupRegistry(path.join(symlinkUidDir, `test-${process.pid}`, "leaf-execd-cgroups.json"), []),
					(err: NodeJS.ErrnoException) => err.code === "EPERM",
				);
				assert.deepEqual(await fsp.readdir(victimDir), [], "must not create nested dir inside symlink target");

				if (process.platform !== "win32") {
					const looseBase = path.join(dir, "loose-base");
					const looseUidDir = path.join(looseBase, `leaf-execd-${ownUid}`);
					await fsp.mkdir(looseUidDir, { recursive: true });
					await fsp.chmod(looseUidDir, 0o777);
					await writePersistedCgroupRegistry(path.join(looseUidDir, "leaf-execd-cgroups.json"), []);
					const tightened = await fsp.lstat(looseUidDir);
					assert.equal(tightened.mode & 0o022, 0, "group/world write bits must be cleared");
					assert.equal(tightened.mode & 0o777, 0o700);
				}

				if (process.platform !== "win32") {
					const foreignBase = path.join(dir, "foreign-base");
					const foreignUidDir = path.join(foreignBase, `leaf-execd-${ownUid}`);
					await fsp.mkdir(foreignUidDir, { recursive: true, mode: 0o700 });
					const origLstat = fsp.lstat.bind(fsp);
					const lstatMock = mock.method(fsp, "lstat", async (p: fs.PathLike) => {
						const st = await origLstat(p);
						if (path.resolve(String(p)) === path.resolve(foreignUidDir)) {
							return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: ownUid + 1 });
						}
						return st;
					});
					try {
						await assert.rejects(
							() => writePersistedCgroupRegistry(path.join(foreignUidDir, "leaf-execd-cgroups.json"), []),
							(err: NodeJS.ErrnoException) => err.code === "EPERM",
						);
						assert.deepEqual(await fsp.readdir(foreignUidDir), [], "must not write into foreign-UID dir");
					} finally {
						lstatMock.mock.restore();
					}
				}

				if (process.platform !== "win32") {
					const stickyBase = path.join(dir, "sticky-base");
					const stickyUidDir = path.join(stickyBase, `leaf-execd-${ownUid}`);
					await fsp.mkdir(stickyUidDir, { recursive: true, mode: 0o700 });
					const origLstat = fsp.lstat.bind(fsp);
					const lstatMock = mock.method(fsp, "lstat", async (p: fs.PathLike) => {
						const st = await origLstat(p);
						if (path.resolve(String(p)) === path.resolve(stickyUidDir)) {
							return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { mode: (st.mode & ~0o777) | 0o777 });
						}
						return st;
					});
					try {
						await assert.rejects(
							() => writePersistedCgroupRegistry(path.join(stickyUidDir, "leaf-execd-cgroups.json"), []),
							(err: NodeJS.ErrnoException) => err.code === "EPERM",
						);
					} finally {
						lstatMock.mock.restore();
					}
				}

				const wxDir = path.join(dir, "wx-dir");
				await fsp.mkdir(wxDir, { mode: 0o700 });
				const sentinel = path.join(wxDir, "attacker-planted.tmp");
				await fsp.writeFile(sentinel, "keep-me");
				let observedFlags: string | undefined;
				let observedMode: number | undefined;
				const writeMock = mock.method(
					fsp,
					"writeFile",
					async (_p: fs.PathLike, _data: unknown, opts?: fs.ObjectEncodingOptions & { mode?: number; flag?: string }) => {
						observedFlags = opts?.flag;
						observedMode = typeof opts?.mode === "number" ? opts.mode : undefined;
						throw Object.assign(new Error("EEXIST: file already exists"), { code: "EEXIST" });
					},
				);
				const unlinkSpy = mock.method(fsp, "unlink");
				try {
					await assert.rejects(
						() => writePersistedCgroupRegistry(path.join(wxDir, "leaf-execd-cgroups.json"), []),
						(err: NodeJS.ErrnoException) => err.code === "EEXIST",
					);
					assert.equal(observedFlags, "wx", "writeFile must use exclusive O_EXCL flag 'wx'");
					assert.equal(observedMode, 0o600, "writeFile must use mode 0600");
					assert.equal(unlinkSpy.mock.callCount(), 0, "EEXIST failure must not unlink pre-existing path");
					assert.equal(await fsp.readFile(sentinel, "utf8"), "keep-me");
				} finally {
					writeMock.mock.restore();
					unlinkSpy.mock.restore();
				}
			} finally {
				await fsp.rm(dir, { recursive: true, force: true });
			}
		});
	});

	describe("persistRegistry no-op empty file skip", () => {
		it("skips creating 2-byte [] when cgroupAvailable=false and stateFilePath does not exist, but clears pre-existing stateFilePath", async () => {
			const dir = await makeTempDir("leaf-i3646-noop-");
			const missingStateFile = path.join(dir, "absent", "leaf-execd-cgroups.json");
			const existingStateFile = path.join(dir, "existing", "leaf-execd-cgroups.json");
			try {
				const ctrlAbsent = createAdmissionController({ platform: "darwin", cgroupRoot: null, stateFilePath: missingStateFile });
				const reportAbsent = await ctrlAbsent.reconcileOrphans();
				assert.equal(ctrlAbsent.status().cgroupAvailable, false);
				assert.deepEqual(reportAbsent, { adopted: [], cleaned: [], staleRemoved: [] });
				assert.equal(fs.existsSync(missingStateFile), false, "must not create pointless 2-byte [] file");
				assert.equal(fs.existsSync(path.dirname(missingStateFile)), false, "must not create parent dir on skip");
				ctrlAbsent.close();

				await fsp.mkdir(path.dirname(existingStateFile), { recursive: true });
				await fsp.writeFile(
					existingStateFile,
					JSON.stringify([{ callId: "stale-call", cgroupPath: "/sys/fs/cgroup/leaf/call-stale", createdAt: Date.now() - 60_000 }]),
				);
				const ctrlExisting = createAdmissionController({ platform: "darwin", cgroupRoot: null, stateFilePath: existingStateFile });
				await ctrlExisting.reconcileOrphans();
				assert.equal(ctrlExisting.status().cgroupAvailable, false);
				assert.equal(fs.existsSync(existingStateFile), true);
				assert.deepEqual(JSON.parse(await fsp.readFile(existingStateFile, "utf8")), []);
				ctrlExisting.close();
			} finally {
				await fsp.rm(dir, { recursive: true, force: true });
			}
		});
	});

	describe("sweepStaleCgroupRegistryTmpFiles", () => {
		it("removes only own-UID stale matching regular .tmp files, preserving fresh files, symlinks, dirs, and other-UID files", async () => {
			const dir = await makeTempDir("leaf-i3646-sweep-");
			const nowMs = 1_800_000_000_000;
			const staleDate = new Date(nowMs - 120_000);
			const freshDate = new Date(nowMs - 5_000);

			const staleMatches = [
				"leaf-execd-cgroups.json.12345.tmp",
				"leaf-execd-cgroups.json.12345.1.tmp",
				"leaf-execd-cgroups.json.12345.2.deadbeef.tmp",
				"leaf-execd-cgroups-bash.json.23456.7.0123abcd.tmp",
				"leaf-execd-bash-cgroups.json.34567.tmp",
			];
			const keptFiles = [
				"leaf-execd-cgroups.json.99999.1.tmp",
				"leaf-execd-cgroups.json",
				"leaf-execd-cgroups-bash.json",
				"other-service.json.12345.tmp",
				"symlink-target.txt",
			];
			const symlinkName = "leaf-execd-cgroups.json.77777.tmp";
			const matchingDirName = "leaf-execd-cgroups.json.88888.tmp";

			try {
				for (const name of staleMatches) {
					const p = path.join(dir, name);
					await fsp.writeFile(p, "[]");
					await fsp.utimes(p, staleDate, staleDate);
				}
				for (const name of keptFiles) {
					const p = path.join(dir, name);
					await fsp.writeFile(p, "[]");
					const ts = name === "leaf-execd-cgroups.json.99999.1.tmp" ? freshDate : staleDate;
					await fsp.utimes(p, ts, ts);
				}
				await fsp.symlink(path.join(dir, "symlink-target.txt"), path.join(dir, symlinkName));
				await fsp.mkdir(path.join(dir, matchingDirName));
				await fsp.utimes(path.join(dir, matchingDirName), staleDate, staleDate);

				const ownUid = typeof process.getuid === "function" ? process.getuid() : 1000;
				assert.equal(await sweepStaleCgroupRegistryTmpFiles(dir, { uid: ownUid + 1, nowMs, maxAgeMs: 60_000 }), 0);
				for (const name of staleMatches) {
					assert.equal(fs.existsSync(path.join(dir, name)), true, `other-UID sweep must not touch ${name}`);
				}
				assert.equal(await sweepStaleCgroupRegistryTmpFiles(dir, { uid: null, nowMs, maxAgeMs: 60_000 }), 0);
				assert.equal(await sweepStaleCgroupRegistryTmpFiles(dir, { nowMs, maxAgeMs: 60_000 }), staleMatches.length);

				for (const name of staleMatches) assert.equal(fs.existsSync(path.join(dir, name)), false, `expected stale ${name} to be removed`);
				for (const name of keptFiles) assert.equal(fs.existsSync(path.join(dir, name)), true, `expected ${name} to remain`);
				assert.equal(fs.lstatSync(path.join(dir, symlinkName)).isSymbolicLink(), true, "symlink must remain untouched");
				assert.equal(fs.lstatSync(path.join(dir, matchingDirName)).isDirectory(), true, "dir must remain untouched");
				assert.equal(await sweepStaleCgroupRegistryTmpFiles(path.join(dir, "does-not-exist")), 0);

				const realTarget = path.join(dir, "real-sweep-target");
				const symlinkDir = path.join(dir, "symlink-sweep-dir");
				await fsp.mkdir(realTarget);
				const targetStale = path.join(realTarget, "leaf-execd-cgroups.json.11111.1.deadbeef.tmp");
				await fsp.writeFile(targetStale, "[]");
				await fsp.utimes(targetStale, staleDate, staleDate);
				await fsp.symlink(realTarget, symlinkDir);
				assert.equal(await sweepStaleCgroupRegistryTmpFiles(symlinkDir, { nowMs, maxAgeMs: 60_000 }), 0, "sweep must refuse symlinked dirPath");
				assert.equal(fs.existsSync(targetStale), true, "file inside symlink target must not be unlinked");
			} finally {
				await fsp.rm(dir, { recursive: true, force: true });
			}
		});

		it("is invoked best-effort inside AdmissionController.reconcileOrphans() on stateFilePath dir and does not sweep TMPDIR in test runtime ([NB1])", async () => {
			const dir = await makeTempDir("leaf-i3646-reconcile-sweep-");
			const stateSubdir = path.join(dir, "state");
			const fakeGlobalTmp = path.join(dir, "global-tmp");
			const stateFile = path.join(stateSubdir, "leaf-execd-cgroups.json");
			const staleTmp = path.join(stateSubdir, "leaf-execd-cgroups.json.54321.1.deadbeef.tmp");
			const freshTmp = path.join(stateSubdir, "leaf-execd-cgroups.json.54321.2.cafebabe.tmp");
			const globalStaleTmp = path.join(fakeGlobalTmp, "leaf-execd-cgroups.json.65432.1.feedface.tmp");
			try {
				await fsp.mkdir(stateSubdir, { recursive: true });
				await fsp.mkdir(fakeGlobalTmp, { recursive: true });
				await fsp.writeFile(staleTmp, "[]");
				await fsp.writeFile(globalStaleTmp, "[]");
				const old = new Date(Date.now() - 120_000);
				await fsp.utimes(staleTmp, old, old);
				await fsp.utimes(globalStaleTmp, old, old);
				await fsp.writeFile(freshTmp, "[]");

				const ctrl = createAdmissionController({
					platform: "darwin",
					cgroupRoot: null,
					stateFilePath: stateFile,
					env: { TMPDIR: fakeGlobalTmp, NODE_TEST_CONTEXT: "child-v8" },
				});
				await ctrl.reconcileOrphans();
				ctrl.close();

				assert.equal(fs.existsSync(staleTmp), false, "expected reconcileOrphans to sweep stale .tmp orphan");
				assert.equal(fs.existsSync(freshTmp), true, "expected reconcileOrphans to preserve fresh .tmp file");
				assert.equal(fs.existsSync(stateFile), false, "expected reconcileOrphans to skip creating 2-byte []");
				assert.equal(fs.existsSync(globalStaleTmp), true, "test runtime reconcileOrphans must NOT sweep global TMPDIR");

				const prodCtrl = createAdmissionController({
					platform: "darwin",
					cgroupRoot: null,
					stateFilePath: stateFile,
					env: { TMPDIR: fakeGlobalTmp },
				});
				await prodCtrl.reconcileOrphans();
				prodCtrl.close();
				assert.equal(fs.existsSync(globalStaleTmp), false, "non-test runtime reconcileOrphans should sweep stale orphans in TMPDIR");
			} finally {
				await fsp.rm(dir, { recursive: true, force: true });
			}
		});

		it("reconcilePersistedCgroupOrphans rejects symlinked state files and group/world-writable leaf-execd-* directories ([B1] read-side)", async () => {
			const dir = await makeTempDir("leaf-i3646-load-guard-");
			try {
				const cgRoot = path.join(dir, "cg");
				const orphanCg = path.join(cgRoot, "call-forged-1");
				await fsp.mkdir(orphanCg, { recursive: true });
				const realFile = path.join(dir, "real.json");
				const symFile = path.join(dir, "symlink.json");
				const payload = JSON.stringify([{ callId: "forged-1", cgroupPath: orphanCg, createdAt: 1 }]);
				await fsp.writeFile(realFile, payload, { mode: 0o600 });
				await fsp.symlink(realFile, symFile);

				const symStatuses: string[] = [];
				const symReport = await reconcilePersistedCgroupOrphans({
					stateFilePath: symFile,
					cgroupRoot: cgRoot,
					platform: process.platform,
					killOrphans: false,
					activeCalls: new Map(),
					detachedCgroups: new Map(),
					onRegistryLoadError: (status) => symStatuses.push(status),
					onError: () => {},
				});
				assert.deepEqual(symStatuses, ["unsafe"], "must reject symlinked state file as unsafe");
				assert.deepEqual(symReport.staleRemoved, [], "must not act on symlinked state file");
				assert.equal(fs.existsSync(orphanCg), true);

				if (process.platform !== "win32") {
					const squattedDir = path.join(dir, "leaf-execd-99999");
					await fsp.mkdir(squattedDir, { mode: 0o777 });
					await fsp.chmod(squattedDir, 0o777);
					const squattedFile = path.join(squattedDir, "leaf-execd-cgroups.json");
					await fsp.writeFile(squattedFile, payload, { mode: 0o600 });

					const squatStatuses: string[] = [];
					const squatReport = await reconcilePersistedCgroupOrphans({
						stateFilePath: squattedFile,
						cgroupRoot: cgRoot,
						platform: process.platform,
						killOrphans: false,
						activeCalls: new Map(),
						detachedCgroups: new Map(),
						onRegistryLoadError: (status) => squatStatuses.push(status),
						onError: () => {},
					});
					assert.deepEqual(squatStatuses, ["unsafe"], "must ignore registry inside group/world-writable leaf-execd-* dir");
					assert.deepEqual(squatReport.staleRemoved, []);
					assert.equal(fs.existsSync(orphanCg), true);

					await fsp.chmod(squattedDir, 0o700);
					const okStatuses: string[] = [];
					const okReport = await reconcilePersistedCgroupOrphans({
						stateFilePath: squattedFile,
						cgroupRoot: cgRoot,
						platform: process.platform,
						killOrphans: false,
						activeCalls: new Map(),
						detachedCgroups: new Map(),
						onRegistryLoadError: (status) => okStatuses.push(status),
						onError: () => {},
					});
					assert.deepEqual(okStatuses, []);
					assert.equal(okReport.staleRemoved.length, 1, "must load registry once leaf-execd-* dir is private 0700 and own-UID");
				}
			} finally {
				await fsp.rm(dir, { recursive: true, force: true });
			}
		});
	});
});

describe("Admission slotKey uniqueness, getActor RPC errors, UDS framing, client close race, proxy start cleanup", () => {
	describe("[P1-1] AdmissionController.acquire() slotKey uniqueness across activeCalls, detachedCgroups, and waiters", () => {
		it("prevents queued duplicate callIds from bypassing maxConcurrency or colliding on cgroupPath", async () => {
			const tmpDir = await makeTempDir("leaf-i3670-adm-");
			const cgroupRoot = path.join(tmpDir, "cg");
			await fsp.mkdir(cgroupRoot, { recursive: true });
			const { cpuPath, memPath } = await writeHealthyPsi(tmpDir);

			const ctrl = createAdmissionController({
				platform: "linux",
				maxConcurrency: 2,
				psiCpuPath: cpuPath,
				psiMemoryPath: memPath,
				cgroupRoot,
				stateFilePath: path.join(tmpDir, "cgroups.json"),
				pollIntervalMs: 15,
			});

			try {
				const blocker1 = await ctrl.acquire("blocker-1");
				const blocker2 = await ctrl.acquire("blocker-2");
				assert.equal(ctrl.status().activeCount, 2);

				let resolvedCount = 0;
				const p1 = ctrl.acquire("dup-call").then((lease) => { resolvedCount += 1; return lease; });
				const p2 = ctrl.acquire("dup-call").then((lease) => { resolvedCount += 1; return lease; });
				const p3 = ctrl.acquire("dup-call").then((lease) => { resolvedCount += 1; return lease; });
				assert.equal(ctrl.status().queuedCount, 3);

				await blocker1.release();
				await blocker2.release();

				const lease1 = await p1;
				const lease2 = await p2;
				await new Promise((r) => setTimeout(r, 40));

				assert.equal(resolvedCount, 2, "must not bypass maxConcurrency when queued waiters share a callId");
				assert.equal(ctrl.status().activeCount, 2);
				assert.equal(ctrl.status().queuedCount, 1);
				assert.ok(lease1.cgroupPath);
				assert.ok(lease2.cgroupPath);
				assert.notEqual(lease1.cgroupPath, lease2.cgroupPath, "duplicate queued callIds must get distinct cgroup paths");
				assert.equal(fs.existsSync(lease1.cgroupPath), true);
				assert.equal(fs.existsSync(lease2.cgroupPath), true);

				await lease1.release();
				const lease3 = await p3;
				assert.equal(fs.existsSync(lease1.cgroupPath), false);
				assert.equal(fs.existsSync(lease2.cgroupPath), true, "releasing sibling must preserve live lease2 cgroup");
				assert.ok(lease3.cgroupPath);
				assert.notEqual(lease3.cgroupPath, lease2.cgroupPath);
				assert.equal(fs.existsSync(lease3.cgroupPath), true);

				await lease2.release();
				await lease3.release();
				assert.equal(ctrl.status().activeCount, 0);
				assert.equal(ctrl.status().queuedCount, 0);
			} finally {
				ctrl.close();
				await fsp.rm(tmpDir, { recursive: true, force: true });
			}
		});

		it("maintains unique slotKey across detachedCgroups and subsequent queued duplicates", async () => {
			const tmpDir = await makeTempDir("leaf-i3670-adm-detach-");
			const cgroupRoot = path.join(tmpDir, "cg");
			await fsp.mkdir(cgroupRoot, { recursive: true });
			const { cpuPath, memPath } = await writeHealthyPsi(tmpDir);

			const ctrl = createAdmissionController({
				platform: "linux",
				maxConcurrency: 1,
				psiCpuPath: cpuPath,
				psiMemoryPath: memPath,
				cgroupRoot,
				stateFilePath: path.join(tmpDir, "cgroups.json"),
				pollIntervalMs: 15,
			});

			try {
				const lease1 = await ctrl.acquire("shared-id");
				const cleanupDetached1 = await lease1.detachSlot!();
				assert.equal(ctrl.status().activeCount, 0);

				const lease2 = await ctrl.acquire("shared-id");
				assert.notEqual(lease2.cgroupPath, lease1.cgroupPath);

				const p3 = ctrl.acquire("shared-id");
				const p4 = ctrl.acquire("shared-id");
				assert.equal(ctrl.status().queuedCount, 2);

				await cleanupDetached1();
				assert.equal(fs.existsSync(lease2.cgroupPath!), true);

				await lease2.release();
				const lease3 = await p3;
				assert.notEqual(lease3.cgroupPath, lease1.cgroupPath);
				assert.notEqual(lease3.cgroupPath, lease2.cgroupPath);
				assert.equal(ctrl.status().activeCount, 1);
				assert.equal(ctrl.status().queuedCount, 1);

				await lease3.release();
				const lease4 = await p4;
				assert.notEqual(lease4.cgroupPath, lease3.cgroupPath);
				await lease4.release();
			} finally {
				ctrl.close();
				await fsp.rm(tmpDir, { recursive: true, force: true });
			}
		});
	});

	describe("[P1-2] createKernelSocketNotifier().getActor() RPC error classification", () => {
		it("returns null only for NOT_FOUND (or ok:true null data) and throws on all other !resp.ok RPC errors", async () => {
			const tmpDir = await makeTempDir("leaf-i3670-rpc-");
			const kernelSock = path.join(tmpDir, "kernel.sock");

			const server = net.createServer((sock) => {
				sock.setEncoding("utf8");
				let buf = "";
				sock.on("data", (chunk: string) => {
					buf += chunk;
					if (!chunk.includes("\n")) return;
					let idx = buf.indexOf("\n");
					while (idx !== -1) {
						const line = buf.slice(0, idx).trim();
						buf = buf.slice(idx + 1);
						if (line) {
							const req = JSON.parse(line) as { id: string; op: string; actorId?: string };
							let resp: Record<string, unknown>;
							switch (req.actorId) {
								case "missing-not-found":
									resp = { id: req.id, ok: false, error: { code: "NOT_FOUND", message: "no such actor" } };
									break;
								case "missing-ok-null":
									resp = { id: req.id, ok: true, data: null };
									break;
								case "err-internal":
									resp = { id: req.id, ok: false, error: { code: "INTERNAL_ERROR", message: "database failure" } };
									break;
								case "err-db-locked":
									resp = { id: req.id, ok: false, error: { code: "DB_LOCKED" } };
									break;
								case "err-unauthorized":
									resp = { id: req.id, ok: false, error: { code: "UNAUTHORIZED", message: "bad credentials" } };
									break;
								case "err-bare":
									resp = { id: req.id, ok: false };
									break;
								case "proj-alpha":
									resp = { id: req.id, ok: true, data: { id: "proj-alpha", kind: "project", status: "running", parentId: "root", projectId: "proj-alpha" } };
									break;
								default:
									resp = { id: req.id, ok: false, error: { code: "DB_LOCKED", message: "sqlite busy" } };
									break;
							}
							sock.write(`${JSON.stringify(resp)}\n`);
						}
						idx = buf.indexOf("\n");
					}
				});
			});

			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(kernelSock, () => resolve());
			});

			try {
				const notifier = createKernelSocketNotifier(kernelSock);
				assert.equal(await notifier.getActor!("missing-not-found"), null);
				assert.equal(await notifier.getActor!("missing-ok-null"), null);

				const actor = await notifier.getActor!("proj-alpha");
				assert.equal(actor?.id, "proj-alpha");
				assert.equal(actor?.kind, "project");

				await assert.rejects(() => notifier.getActor!("err-internal"), /database failure/);
				await assert.rejects(() => notifier.getActor!("err-db-locked"), /DB_LOCKED/);
				await assert.rejects(() => notifier.getActor!("err-unauthorized"), /bad credentials/);
				await assert.rejects(() => notifier.getActor!("err-bare"), /actor\.get RPC failed/);

				const lineage = new Map<string, ActorLineageNode>();
				updateActorLineageCache(lineage, { actorId: "proj-busy", actorKind: "project", parentId: "root", projectId: "proj-busy" });
				const lookupActorState = createAuthzActorLookup({
					notifier,
					hasCustomGetActor: false,
					defaultKernelSockPath: kernelSock,
					tasks: new Map(),
				});
				assert.deepEqual(await lookupActorState("proj-busy"), { known: false, actor: null });

				const verifiedKind = await resolveVerifiedCallerActorKind("proj-busy", "project", undefined, {
					lineageCache: lineage,
					lookupActorState,
				});
				assert.equal(verifiedKind, "project", "transient kernel RPC error must not downgrade cached project RBAC");
			} finally {
				await new Promise<void>((resolve) => server.close(() => resolve()));
				await fsp.rm(tmpDir, { recursive: true, force: true });
			}
		});
	});

	it("uses the Darwin 88-byte budget for execd, worktree eviction, kernel and proxy calls", {
		skip: process.platform === "win32" && "[PLATFORM_ONLY] POSIX socket paths",
	}, async (t) => {
		const dir = await makeTempDir("leaf-uds-", "/tmp");
		t.after(() => fsp.rm(dir, { recursive: true, force: true }));
		const platform = "darwin";
		const at91Bytes = (name: string) => {
			const prefix = path.join(dir, `${name}-目录-`);
			const socket = prefix + "x".repeat(91 - Buffer.byteLength(prefix));
			assert.equal(Buffer.byteLength(socket), 91);
			return socket;
		};
		const socketPath = at91Bytes("execd");
		const daemon = createExecdDaemon({
			socketPath, platform, admissionOptions: IDLE_PSI_PATHS, sandboxMode: "local", worktreeGc: false, log: () => {},
		});
		const client = createExecdClient({ socketPath, platform });
		t.after(async () => { await client.close(); await daemon.close(); });
		assert.notEqual(daemon.socketPath, socketPath);
		assert.equal(client.socketPath, daemon.socketPath);
		await daemon.start();
		assert.equal((await client.ping()).ok, true);
		const eviction = await releaseExecdWorktreeSessionsBestEffort(dir, { socketPath, platform });
		assert.equal(eviction.ok, true);

		const upstream = at91Bytes("kernel");
		const resolved = resolveIpcEndpoint({ explicit: upstream, dataDir: dir, role: "kernel", platform });
		assert.equal(resolved.shortenedFrom, upstream);
		const transport = new KernelTransport(upstream, 0o600, {
			handleRequest: async () => "delivered",
			onConnectionClosed: () => {},
		}, "local", { platform });
		await transport.start();
		t.after(() => transport.closeServer());
		assert.equal(transport.socketPath, resolved.address);
		const kernel = new KernelClient(upstream, { platform });
		await kernel.connect();
		assert.equal(await kernel.request({ op: "ping" }), "delivered");
		await kernel.close();

		const explicit = path.join(dir, "long".repeat(28), "proxy.sock");
		const proxy = createWorkerCapabilityProxy({
			socketPath: explicit, upstreamSocketPath: upstream, platform, actorId: "worker", parentId: "parent",
		});
		const actual = await proxy.start();
		t.after(() => proxy.close());
		assert.ok(Buffer.byteLength(actual) <= 103);
		assert.match(path.basename(actual), PROXY_SOCKET_BASENAME_RE);
		assert.equal(actual, resolveIpcEndpoint({ explicit, dataDir: dir, role: "ctx-proxy", platform }).address);
		const forwarder = new PersistentCtxProxyForwarder(explicit, path.join(dir, "long".repeat(28), "forwarder.sock"));
		await forwarder.start();
		t.after(() => forwarder.close());
		const peer = await connectUnix(forwarder.socketPath);
		try {
			const response = readNdjsonResponses(peer, 1);
			peer.write(JSON.stringify({
				id: "post", op: "inbox.post", message: { targetActorId: "parent", kind: "message", payload: {} },
			}) + "\n");
			assert.equal((await response)[0]?.data, "delivered");
		} finally {
			peer.destroy();
		}
	});

	it("discovers shortened kernel and execd sockets for sandbox policies and diagnostics", {
		skip: process.platform === "win32" && "[PLATFORM_ONLY] POSIX socket paths",
	}, async (t) => {
		const dir = await makeTempDir("leaf-discovery-", "/tmp");
		t.after(() => fsp.rm(dir, { recursive: true, force: true }));
		const dataDir = path.join(dir, "d".repeat(110));
		const kernelSock = path.join(dataDir, "kernel.sock");
		const socketPath = path.join(dataDir, "execd.sock");
		const env = { LEAF_DATA_DIR: dataDir, TMPDIR: dir };
		const daemon = createExecdDaemon({
			socketPath, env, admissionOptions: IDLE_PSI_PATHS, sandboxMode: "local", worktreeGc: false, log: () => {},
		});
		await daemon.start();
		t.after(() => daemon.close());
		assert.equal((await probeExecdDiagnostics({ socketPath, env })).available, true);
		const transport = new KernelTransport(kernelSock, 0o600, {
			handleRequest: async () => ({}),
			onConnectionClosed: () => {},
		}, "local", { tmpDir: dir });
		await transport.start();
		t.after(() => transport.closeServer());
		assert.equal(await probeKernelSocket(kernelSock, { env }), "connected");
		assert.equal((await queryKernelDiagnostics(kernelSock, 1500, { env })).available, true);

		const prepared = await prepareWorkerProxySandboxPolicy({
			actorId: "worker", cwd: dir, worktreeRoot: dir, writeScope: [],
			sandbox: createSandboxDriver({ mode: "local" }), pathEnv: env, env: { TMPDIR: path.join(dir, "guest") },
		}, dir, { deferProxyStart: true });
		assert.equal(prepared.upstreamKernelSock, transport.socketPath);
		assert.ok(prepared.policy.denyRead?.includes(transport.socketPath));
		assert.ok(prepared.policy.denyRead?.includes(kernelSock));
	});

	it("rechecks directly bound canonical sockets at connect time under the Darwin budget", {
		skip: process.platform === "win32" && "[PLATFORM_ONLY] POSIX socket paths",
	}, async () => {
		const dir = await makeTempDir("leaf-direct-", "/tmp");
		const socketPath = path.join(dir, "s".repeat(96 - Buffer.byteLength(dir) - 1));
		const platform = "darwin";
		const client = createExecdClient({ socketPath, platform });
		const kernel = new KernelClient(socketPath, { platform });
		const server = net.createServer((sock) => {
			sock.once("data", (line) => {
				const { id, method } = JSON.parse(line.toString());
				sock.end(JSON.stringify({ id, ok: true, data: "pong", result: { ok: true, method, total: 2 } }) + "\n");
			});
		});
		try {
			assert.notEqual(client.socketPath, socketPath);
			await once(server.listen(socketPath), "listening");
			assert.equal(client.socketPath, socketPath);
			assert.equal((await client.ping()).ok, true);
			await kernel.connect();
			assert.equal(await kernel.request({ op: "ping" }), "pong");
			const eviction = await releaseExecdWorktreeSessionsBestEffort(dir, { socketPath, platform });
			assert.equal(eviction.total, 2);
		} finally {
			await client.close();
			await kernel.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("ExecdClient accepts a chunked bash response larger than the 16 MiB request limit", async () => {
		const dir = await makeTempDir("leaf-execd-response-");
		const socketPath = path.join(dir, "execd.sock");
		const server = net.createServer();
		const client = createExecdClient({ socketPath });
		try {
			await once(server.listen(socketPath), "listening");
			const accepted = once(server, "connection");
			await client.connect();
			const [socket] = await accepted;
			const request = readNdjsonResponses(socket, 1);
			const result = client.execute(
				{ tool: "bash", args: { command: "echo test" } },
				{ workDir: dir, worktreeRoot: dir, actorId: "worker" },
			);
			const [req] = await request;
			const chunk = "x".repeat(64 * 1024);
			socket.write(`{"id":${JSON.stringify(req!.id)},"ok":true,"result":{"isError":false,"text":"`);
			for (let i = 0; i < 128; i++) socket.write(chunk);
			socket.write("\\n[stderr]\\n");
			for (let i = 0; i < 128; i++) socket.write(chunk);
			socket.end('"}}\n');

			const { text } = await result;
			const half = 128 * chunk.length;
			const separator = "\n[stderr]\n";
			assert.equal(text.length, 2 * half + separator.length);
			assert.equal(text.indexOf(separator), half);
		} finally {
			await client.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	describe("[P1-8] UDS newline framing in ExecdDaemon and WorkerCapabilityProxy", () => {
		it("ExecdDaemon accepts pipelined valid frames totaling >16 MiB and flushes FRAME_TOO_LARGE on a single >16 MiB frame", async () => {
			const tmpDir = await makeTempDir("leaf-i3670-daemon-frame-");
			const sockPath = path.join(tmpDir, "execd.sock");
			const daemon = createExecdDaemon({ admissionOptions: IDLE_PSI_PATHS, socketPath: sockPath, worktreeGc: false, log: () => {} });
			await daemon.start();

			try {
				const sock1 = await connectUnix(daemon.socketPath);
				try {
					const respPromise = readNdjsonResponses(sock1, 2);
					const pad9m = "a".repeat(9 * 1024 * 1024);
					sock1.write(
						`${JSON.stringify({ id: "pipe-1", method: "ping", params: { pad: pad9m } })}\n` +
						`${JSON.stringify({ id: "pipe-2", method: "ping", params: { pad: pad9m } })}\n`,
					);
					const byId = new Map((await respPromise).map((r) => [String(r.id), r]));
					assert.equal(byId.get("pipe-1")?.ok, true);
					assert.equal(byId.get("pipe-2")?.ok, true);
				} finally {
					sock1.destroy();
				}

				const sock2 = await connectUnix(daemon.socketPath);
				try {
					const respPromise = readNdjsonResponses(sock2, 1);
					const closePromise = new Promise<void>((resolve) => sock2.once("close", () => resolve()));
					sock2.write(`${"x".repeat(16 * 1024 * 1024 + 1024)}\n`);
					const [errResp] = await respPromise;
					assert.equal(errResp?.ok, false);
					assert.equal((errResp?.error as { code?: string } | undefined)?.code, "FRAME_TOO_LARGE");
					await closePromise;
				} finally {
					sock2.destroy();
				}

				const sock3 = await connectUnix(daemon.socketPath);
				try {
					const respPromise = readNdjsonResponses(sock3, 1);
					const closePromise = new Promise<void>((resolve) => sock3.once("close", () => resolve()));
					sock3.write("y".repeat(16 * 1024 * 1024 + 512));
					const [errResp] = await respPromise;
					assert.equal(errResp?.ok, false);
					assert.equal((errResp?.error as { code?: string } | undefined)?.code, "FRAME_TOO_LARGE");
					await closePromise;
				} finally {
					sock3.destroy();
				}
			} finally {
				await daemon.close("test_done");
				await fsp.rm(tmpDir, { recursive: true, force: true });
			}
		});

		it("WorkerCapabilityProxy handles pipelined >16 MiB client & upstream frames and rejects single >16 MiB frames", async () => {
			const tmpDir = await makeTempDir("leaf-frames-");
			const upstreamSock = path.join(tmpDir, "upstream.sock");
			const proxySock = path.join(tmpDir, "proxy.sock");

			const upstreamServer = net.createServer((sock) => {
				sock.setEncoding("utf8");
				let buf = "";
				sock.on("data", (chunk: string) => {
					buf += chunk;
					if (!chunk.includes("\n")) return;
					let idx = buf.indexOf("\n");
					while (idx !== -1) {
						const line = buf.slice(0, idx).trim();
						buf = buf.slice(idx + 1);
						if (line) {
							const req = JSON.parse(line) as { id: string };
							if (req.id === "up-pipelined-notify") {
								const bigNotifyPad = "n".repeat(9 * 1024 * 1024);
								sock.write(
									`${JSON.stringify({ type: "notify", pad: bigNotifyPad })}\n` +
									`${JSON.stringify({ type: "notify", pad: bigNotifyPad })}\n` +
									`${JSON.stringify({ id: req.id, ok: true, data: { delivered: true } })}\n`,
								);
							} else if (req.id === "up-single-oversized") {
								sock.write(`${JSON.stringify({ id: req.id, ok: true, data: "z".repeat(16 * 1024 * 1024 + 1024) })}\n`);
							} else {
								sock.write(`${JSON.stringify({ id: req.id, ok: true, data: { echoed: req.id } })}\n`);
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
				actorId: "worker-1",
				parentId: "proj-1",
				actorKind: "worker",
			});
			await proxy.start();

			try {
				const c1 = await connectUnix(proxy.socketPath);
				try {
					const respPromise = readNdjsonResponses(c1, 2);
					const pad9m = "p".repeat(9 * 1024 * 1024);
					c1.write(
						`${JSON.stringify({ id: "cli-pipe-1", op: "inbox.post", message: { targetActorId: "parent", kind: "message", payload: { pad: pad9m } } })}\n` +
						`${JSON.stringify({ id: "cli-pipe-2", op: "inbox.post", message: { targetActorId: "parent", kind: "message", payload: { pad: pad9m } } })}\n`,
					);
					const byId = new Map((await respPromise).map((r) => [String(r.id), r]));
					assert.equal(byId.get("cli-pipe-1")?.ok, true);
					assert.equal(byId.get("cli-pipe-2")?.ok, true);
				} finally {
					c1.destroy();
				}

				const c2 = await connectUnix(proxy.socketPath);
				try {
					const respPromise = readNdjsonResponses(c2, 1);
					const closePromise = new Promise<void>((resolve) => c2.once("close", () => resolve()));
					c2.write(`${"q".repeat(16 * 1024 * 1024 + 1024)}\n`);
					const [errResp] = await respPromise;
					assert.equal(errResp?.ok, false);
					assert.equal((errResp?.error as { code?: string } | undefined)?.code, "FRAME_TOO_LARGE");
					await closePromise;
				} finally {
					c2.destroy();
				}

				const c3 = await connectUnix(proxy.socketPath);
				try {
					const respPromise = readNdjsonResponses(c3, 1);
					c3.write(`${JSON.stringify({ id: "up-pipelined-notify", op: "actor.get", actorId: "worker-1" })}\n`);
					const [resp] = await respPromise;
					assert.equal(resp?.ok, true);
					assert.deepEqual(resp?.data, { delivered: true });
				} finally {
					c3.destroy();
				}

				const c4 = await connectUnix(proxy.socketPath);
				try {
					const respPromise = readNdjsonResponses(c4, 1);
					c4.write(`${JSON.stringify({ id: "up-single-oversized", op: "actor.get", actorId: "worker-1" })}\n`);
					const [resp] = await respPromise;
					assert.equal(resp?.ok, false);
					assert.equal((resp?.error as { code?: string } | undefined)?.code, "UPSTREAM_UNAVAILABLE");
					assert.match(String((resp?.error as { message?: string } | undefined)?.message ?? ""), /maximum frame size/);
				} finally {
					c4.destroy();
				}
			} finally {
				await proxy.close();
				await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
				await fsp.rm(tmpDir, { recursive: true, force: true });
			}
		});
	});

	describe("[P2-1] ExecdClient.close() vs in-flight connect() race (connectingSocket + connectEpoch)", () => {
		it("destroys in-flight connectingSocket, rejects connecting, and never attaches a stale socket on late connect", async () => {
			const tmpDir = await makeTempDir("leaf-i3670-client-race-");
			const sockPath = path.join(tmpDir, "execd.sock");
			const daemon = createExecdDaemon({ admissionOptions: IDLE_PSI_PATHS, socketPath: sockPath, worktreeGc: false, log: () => {} });
			await daemon.start();

			try {
				const client = createExecdClient({ socketPath: sockPath });
				const connectPromise = client.connect();
				const closePromise = client.close();
				await assert.rejects(() => connectPromise, (err: unknown) => err instanceof ExecdClientError && err.code === "CLOSED");
				await closePromise;

				await new Promise((r) => setTimeout(r, 30));
				const internal = client as unknown as { socket: net.Socket | null; connecting: Promise<void> | null; connectingSocket: net.Socket | null };
				assert.equal(internal.socket, null, "closed client must never retain an attached socket");
				assert.equal(internal.connecting, null);
				assert.equal(internal.connectingSocket, null);

				const staleSocket = new net.Socket();
				let staleDestroyed = false;
				const origDestroy = staleSocket.destroy.bind(staleSocket);
				staleSocket.destroy = ((...args: Parameters<net.Socket["destroy"]>) => {
					staleDestroyed = true;
					return origDestroy(...args);
				}) as net.Socket["destroy"];

				let firstCall = true;
				const realCreateConnection = net.createConnection.bind(net);
				const createConnMock = mock.method(net, "createConnection", ((...args: unknown[]) => {
					if (firstCall) {
						firstCall = false;
						return staleSocket;
					}
					return (realCreateConnection as (...a: unknown[]) => net.Socket)(...args);
				}) as typeof net.createConnection);

				const client2 = createExecdClient({ socketPath: sockPath });
				try {
					const p1 = client2.connect();
					const lateConnectListeners = staleSocket.listeners("connect");
					assert.equal(lateConnectListeners.length, 1);

					await client2.close();
					await assert.rejects(() => p1, (err: unknown) => err instanceof ExecdClientError && err.code === "CLOSED");
					assert.equal(staleDestroyed, true, "close() must destroy in-flight connectingSocket");

					staleDestroyed = false;
					(lateConnectListeners[0] as () => void)();
					assert.equal(staleDestroyed, true, "stale onConnect must immediately call sock.destroy()");
					assert.equal((client2 as unknown as { socket: net.Socket | null }).socket, null);

					assert.equal((await client2.ping()).ok, true);
				} finally {
					createConnMock.mock.restore();
					await client2.close();
				}
			} finally {
				await daemon.close("test_done");
				await fsp.rm(tmpDir, { recursive: true, force: true });
			}
		});
	});

	describe("[P2-2] WorkerCapabilityProxy.start() post-listen cleanup", () => {
		it("closes listening server FD and unlinks socketPath when post-listen setup throws", async () => {
			const tmpDir = await makeTempDir("leaf-i3670-proxy-start-");
			const sockPath = path.join(tmpDir, "cp-post-listen-fail.sock");

			let capturedServer: net.Server | null = null;
			const origCreateServer = net.createServer.bind(net);
			const createServerMock = mock.method(net, "createServer", ((...args: unknown[]) => {
				const srv = (origCreateServer as (...a: unknown[]) => net.Server)(...args);
				capturedServer = srv;
				return srv;
			}) as typeof net.createServer);

			const explodingMode = {
				toString() {
					throw new Error("injected post-listen permission failure");
				},
			} as unknown as number;

			const proxy = createWorkerCapabilityProxy({
				upstreamSocketPath: path.join(tmpDir, "unused-upstream.sock"),
				socketPath: sockPath,
				actorId: "worker-p2-2",
				socketMode: explodingMode,
			});

			try {
				await assert.rejects(() => proxy.start(), /injected post-listen permission failure/);
				assert.ok(capturedServer, "server should have been created");
				assert.equal((capturedServer as net.Server).listening, false, "listening UDS server FD must be closed on post-listen failure");
				assert.equal(fs.existsSync(proxy.socketPath), false, "orphaned UDS socket file must be unlinked on failure");
				assert.equal((proxy as unknown as { server: net.Server | null }).server, null);

				await assert.rejects(
					() =>
						new Promise<void>((resolve, reject) => {
							const s = net.createConnection(proxy.socketPath);
							s.once("connect", () => { s.destroy(); resolve(); });
							s.once("error", reject);
						}),
					(err: unknown) => (err as NodeJS.ErrnoException)?.code === "ENOENT",
				);
			} finally {
				createServerMock.mock.restore();
				await proxy.close();
				await fsp.rm(tmpDir, { recursive: true, force: true });
			}
		});
	});
});

// --- Consolidated from p0-wave3-execd-hotfixes.test.ts ---
describe("Phase 0 Wave 3: cgroup removal retry & corrupt registry preservation", () => {
	it("Bug 5: removeCgroupTree reports removal failure accurately, preserves failed entries for retry, and never overwrites corrupt/unreadable registries as []", async () => {
		const tmp = await makeTempDir("leaf-w3-cgroup-retry-");
		const cgRoot = path.join(tmp, "cgroup");
		const stateFile = path.join(tmp, "state", "cgroups.json");
		const stuckDir = path.join(cgRoot, "call-stuck-1");
		const blockerFile = path.join(stuckDir, "not-a-synthetic-file.txt");

		try {
			await fsp.mkdir(stuckDir, { recursive: true });
			await fsp.mkdir(path.dirname(stateFile), { recursive: true });
			const { cpuPath: cpuFile, memPath: memFile } = await writeHealthyPsi(tmp);
			await fsp.writeFile(blockerFile, "blocks rmdir with ENOTEMPTY\n");

			// 5a: removeCgroupTree returns false on failure and invokes onError
			let errCount = 0;
			const okDirect = await removeCgroupTree(stuckDir, "linux", "test_rm", () => { errCount += 1; });
			assert.equal(okDirect, false, "removeCgroupTree must return false when rmdir fails");
			assert.equal(errCount, 1);

			// 5b: reconcileOrphans keeps failed entry in registry and does NOT report it in staleRemoved/cleaned
			const entry = { callId: "stuck-1", cgroupPath: stuckDir, createdAt: Date.now() - 5_000 };
			await fsp.writeFile(stateFile, JSON.stringify([entry]));

			const ctrl = createAdmissionController({
				platform: "linux",
				psiCpuPath: cpuFile,
				psiMemoryPath: memFile,
				cgroupRoot: cgRoot,
				stateFilePath: stateFile,
				warnLogStream: { write: () => {} },
			});
			const rep1 = await ctrl.reconcileOrphans();
			assert.equal(rep1.staleRemoved.length, 0, "failed removal must NOT be reported as staleRemoved");
			assert.equal(rep1.cleaned.length, 0, "failed removal must NOT be reported as cleaned");
			const persisted1 = JSON.parse(await fsp.readFile(stateFile, "utf8")) as Array<{ callId: string }>;
			assert.equal(persisted1.length, 1, "failed entry must remain in leaf-execd-cgroups.json for retry");
			assert.equal(persisted1[0]!.callId, "stuck-1");

			// Once blocker clears, retry succeeds and removes entry from registry
			await fsp.unlink(blockerFile);
			const rep2 = await ctrl.reconcileOrphans();
			assert.equal(rep2.staleRemoved.length, 1, "retry must succeed once removal blocker is cleared");
			assert.equal(fs.existsSync(stuckDir), false);
			const persisted2 = JSON.parse(await fsp.readFile(stateFile, "utf8")) as unknown[];
			assert.deepEqual(persisted2, []);
			await ctrl.close();

			// 5c: Corrupt JSON registry must NEVER be overwritten as []
			const corruptRaw = "{corrupt-json-content";
			await fsp.writeFile(stateFile, corruptRaw);
			const ctrlCorrupt = createAdmissionController({
				platform: "linux",
				psiCpuPath: cpuFile,
				psiMemoryPath: memFile,
				cgroupRoot: cgRoot,
				stateFilePath: stateFile,
				warnLogStream: { write: () => {} },
			});
			await ctrlCorrupt.reconcileOrphans();
			assert.equal(await fsp.readFile(stateFile, "utf8"), corruptRaw, "corrupt registry file must NOT be overwritten with []");
			assert.ok((ctrlCorrupt.status().errorCounts.load_registry ?? 0) >= 1, "corrupt registry load must record load_registry error");
			await ctrlCorrupt.close();
			assert.equal(await fsp.readFile(stateFile, "utf8"), corruptRaw, "close() must also preserve corrupt registry file");
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("P1-8: AdmissionController preserves corrupt registry via .corrupt-<ts> backup on first new cgroup allocation and refuses overwrite on unsafe/unreadable target", async () => {
		const tmp = await makeTempDir("leaf-p1-8-corrupt-backup-");
		try {
			const cgRoot = path.join(tmp, "cg-root");
			const stateFile = path.join(tmp, "cgroups-registry.json");
			await fsp.mkdir(cgRoot, { recursive: true });
			const { cpuPath: cpuFile, memPath: memFile } = await writeHealthyPsi(tmp);

			// Case A: Regular corrupt JSON file -> preserved to `.corrupt-<ts>` when first new cgroup allocates!
			const corruptRaw = '{"corrupt_forensic":"orphan-cgroup-record"';
			await fsp.writeFile(stateFile, corruptRaw);
			const ctrl = createAdmissionController({
				platform: "linux",
				psiCpuPath: cpuFile,
				psiMemoryPath: memFile,
				cgroupRoot: cgRoot,
				stateFilePath: stateFile,
				warnLogStream: { write: () => {} },
			});
			await ctrl.reconcileOrphans();
			assert.equal(await fsp.readFile(stateFile, "utf8"), corruptRaw);

			const lease = await ctrl.acquire("p18-first-call");
			try {
				const files = await fsp.readdir(tmp);
				const backups = files.filter((f) => f.startsWith("cgroups-registry.json.corrupt-"));
				assert.equal(backups.length, 1, `expected exactly one .corrupt-<ts> forensic backup, found ${JSON.stringify(backups)}`);
				assert.equal(
					await fsp.readFile(path.join(tmp, backups[0]!), "utf8"),
					corruptRaw,
					"forensic backup must preserve exact original corrupt registry content",
				);
				const liveRegistry = JSON.parse(await fsp.readFile(stateFile, "utf8")) as Array<{ callId: string }>;
				assert.equal(liveRegistry.length, 1);
				assert.equal(liveRegistry[0]?.callId, "p18-first-call");
			} finally {
				await lease.release();
				await ctrl.close();
			}

			// Case B: Unsafe symlinked registry file -> refuses to overwrite on first new cgroup allocation!
			if (process.platform !== "win32") {
				const targetFile = path.join(tmp, "victim.txt");
				const symlinkState = path.join(tmp, "symlink-registry.json");
				await fsp.writeFile(targetFile, "DO_NOT_CLOBBER");
				await fsp.symlink(targetFile, symlinkState);
				const ctrlSym = createAdmissionController({
					platform: "linux",
					psiCpuPath: cpuFile,
					psiMemoryPath: memFile,
					cgroupRoot: cgRoot,
					stateFilePath: symlinkState,
					warnLogStream: { write: () => {} },
				});
				await ctrlSym.reconcileOrphans();
				const symLease = await ctrlSym.acquire("p18-sym-call");
				try {
					assert.equal(await fsp.readFile(targetFile, "utf8"), "DO_NOT_CLOBBER", "symlink target must never be overwritten");
					assert.equal((await fsp.lstat(symlinkState)).isSymbolicLink(), true, "symlink registry must not be replaced");
					assert.ok((ctrlSym.status().errorCounts.preserve_corrupt_registry ?? 0) >= 1);
				} finally {
					await symLease.release();
					await ctrlSym.close();
				}
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

it("retires a silent or corrupt execd connection and reconnects on the next ping", async () => {
	const dir = await makeTempDir("leaf-execd-frames-");
	const socketPath = path.join(dir, "rpc.sock");
	let connections = 0;
	const server = net.createServer(sock => {
		const n = ++connections;
		sock.on("error", () => {});
		let firstConnectionRaw = "";
		const onFirstConnectionData = (chunk: Buffer) => {
			firstConnectionRaw += chunk.toString();
			if (n === 1) {
				// Keep the shared socket healthy after the first request times out,
				// then complete its sibling to prove the timeout is isolated by id.
				const lines = firstConnectionRaw.split("\n").filter(Boolean);
				if (lines.length < 2) return;
				const frames = lines.map(line => JSON.parse(line) as { id: string });
				const siblingId = frames[1]?.id;
				if (siblingId) setTimeout(() => {
					sock.write(JSON.stringify({ id: siblingId, ok: true, result: { ready: true } }) + "\n", () => sock.end());
				}, 150);
				sock.off("data", onFirstConnectionData);
				return;
			}
			sock.off("data", onFirstConnectionData);
			if (n === 2) return sock.write("{broken\n");
			if (n === 3) return sock.write("x".repeat(1025));
			if (n === 4) return sock.write("[]\n");
			const { id } = JSON.parse(chunk.toString());
			sock.write(JSON.stringify({ id, ok: true, result: { ready: true } }) + "\n");
		};
		sock.on("data", onFirstConnectionData);
	});
	server.listen(socketPath);
	await once(server, "listening");
	const client = createExecdClient({ socketPath, maxFrameBytes: 1024 });
	try {
		await Promise.all([
			assert.rejects(client.ping(100), { code: "TIMEOUT" }),
			client.ping(3000).then(result => assert.deepEqual(result, { ready: true })),
		]);
		// Let the server-side EOF retire the first socket before the next request
		// exercises reconnect and malformed-frame handling.
		await new Promise(resolve => setTimeout(resolve, 20));
		for (const code of ["INVALID_JSON", "FRAME_TOO_LARGE", "INVALID_FRAME"]) {
			await assert.rejects(client.ping(2000), { code });
		}
		assert.deepEqual(await client.ping(), { ready: true });
		assert.equal(connections, 5);
	} finally {
		await client.close();
		await new Promise<void>(resolve => server.close(() => resolve()));
		await fsp.rm(dir, { recursive: true, force: true });
	}
});
