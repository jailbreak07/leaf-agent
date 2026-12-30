import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it, type TestContext } from "node:test";
import { promisify } from "node:util";
import { IDLE_PSI_PATHS } from "../../../scripts/run-tests.mjs";
import { KernelClient, KernelServer, openKernelDb } from "../../kernel/src/index.ts";
import { isTestRuntime } from "../../platform/src/index.ts";
import {
	createExecdClient,
	createExecdDaemon,
	createWorktreeDriver,
	ExecdClientError,
	pruneOrphanWorktrees,
} from "../src/index.ts";
import {
	atomicTrashRemoveDir,
	inspectWorktreeForArchive,
	startWorktreeGcLoop,
	WORKTREE_TRASH_PREFIX,
} from "../src/worktree/driver.ts";
import {
	DEFAULT_WORKTREE_GC_INTERVAL_MS,
	DEFAULT_WORKTREE_GC_MAX_PRUNE,
	MAX_WORKTREE_GC_MAX_PRUNE,
	resolveWorktreeGcIntervalMs,
	resolveWorktreeGcMaxPrune,
} from "../src/worktree/gc.ts";
import { collectCandidateBaseDirs } from "../src/worktree/gc-scan.ts";
import { handleWorktreeArchiveRemoveRpc } from "../src/worktree/rpc.ts";
import { waitFor } from "./helpers/async.ts";
import { gitAsync, initGitRepo } from "./helpers/git.ts";
import { startKernelProxyHarness } from "./helpers/kernel-proxy.ts";
import { makeTempDirAsync as makeTempDir } from "./helpers/tmp.ts";

const execFile = promisify(execFileCb);

async function startGcKernel(t: TestContext) {
	const harness = await startKernelProxyHarness({ kernelOptions: { sandboxMode: "local" } });
	t.after(harness.close);
	await harness.admin.request({ op: "actor.upsert", actor: {
		id: "root", name: "root", kind: "root", status: "idle", workDir: harness.tmp,
	} });
	return harness;
}

async function backdateWorktree(dir: string, mtime: Date): Promise<void> {
	for (const name of await fsp.readdir(dir)) {
		await fsp.utimes(path.join(dir, name), mtime, mtime).catch(() => {});
	}
	const dotGit = await fsp.readFile(path.join(dir, ".git"), "utf8").catch(() => "");
	const match = dotGit.match(/^gitdir:\s*(.+)$/m);
	if (match) {
		const gitDir = path.resolve(dir, match[1]!.trim());
		await fsp.utimes(path.join(gitDir, "HEAD"), mtime, mtime).catch(() => {});
		await fsp.utimes(path.join(gitDir, "index"), mtime, mtime).catch(() => {});
	}
	await fsp.utimes(dir, mtime, mtime);
}

async function listRefs(repoDir: string, prefix: string): Promise<string[]> {
	const { stdout } = await execFile("git", ["-C", repoDir, "for-each-ref", "--format=%(refname)", prefix]);
	return stdout
		.split(/\r?\n/)
		.map((s) => s.trim())
		.filter(Boolean);
}

async function createMarkerWorktreeDir(dir: string): Promise<string> {
	await fsp.mkdir(dir, { recursive: true });
	await fsp.writeFile(path.join(dir, "marker.txt"), "orphan\n", "utf8");
	return fs.realpathSync(dir);
}

async function populateOldFiles(dir: string, count: number, prefix: string, mtime: Date): Promise<void> {
	const batchSize = 100;
	for (let start = 0; start < count; start += batchSize) {
		const end = Math.min(start + batchSize, count);
		const tasks: Promise<void>[] = [];
		for (let i = start; i < end; i += 1) {
			const filePath = path.join(dir, `${prefix}-${String(i).padStart(4, "0")}.txt`);
			tasks.push(fsp.writeFile(filePath, "").then(() => fsp.utimes(filePath, mtime, mtime)));
		}
		await Promise.all(tasks);
	}
}

describe("worktree GC: orphan pruning, safety boundaries, and daemon wiring", () => {
	it("keeps leased worktrees and branches and refuses unverified kernel snapshots", async (t) => {
		const tmp = await makeTempDir("leaf-gc-lease-");
		const repo = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		const kernelSockPath = path.join(tmp, "kernel.sock");
		const db = openKernelDb(path.join(tmp, "state.db"));
		const kernel = new KernelServer(db, { socketPath: kernelSockPath, sandboxMode: "local" });
		const admin = new KernelClient(kernelSockPath);
		t.after(async () => {
			await admin.close();
			await kernel.close();
			db.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		});
		await kernel.start();
		await admin.connect();
		await initGitRepo(repo);
		const driver = createWorktreeDriver("git", baseDir);
		const wt = await driver.create({ sourceDir: repo, id: "leased", branch: "leaf/leased" });
		const opts = { baseDir, kernelSockPath, gracePeriodMs: 0 };
		await admin.request({ op: "actor.upsert", actor: {
			id: "terminated", name: "terminated", kind: "worker", status: "exited", workDir: wt.worktreeDir,
		} });
		assert.equal((await pruneOrphanWorktrees(opts)).skippedReason, "actor_list_empty");
		assert.ok(fs.existsSync(wt.worktreeDir));
		await admin.request({ op: "actor.upsert", actor: {
			id: "alive", name: "alive", kind: "worker", status: "running", workDir: repo,
		} });
		const now = Date.now();
		db.raw.prepare(`INSERT INTO worktree_leases
			(lease_id, node_id, actor_id, worktree_path, branch, status, acquired_at, heartbeat_at, expires_at)
			VALUES ('lease', 'node', 'terminated', ?, 'refs/heads/leaf/other', 'active', ?, ?, ?)`)
			.run(wt.worktreeDir, now, now, now + 600_000);
		await execFile("git", ["-C", repo, "branch", "leaf/other"]);
		for (const status of ["active", "waiting_node"]) {
			db.raw.prepare("UPDATE worktree_leases SET status = ?").run(status);
			const report = await pruneOrphanWorktrees(opts);
			assert.deepEqual(report.skippedActive, [wt.worktreeDir]);
			assert.ok(fs.existsSync(wt.worktreeDir));
			await execFile("git", ["-C", repo, "show-ref", "--verify", "refs/heads/leaf/other"]);
		}
		db.raw.exec("UPDATE worktree_leases SET status = 'released'");
		assert.deepEqual((await pruneOrphanWorktrees({ ...opts, dryRun: true })).pruned, [wt.worktreeDir]);
		let checks = 0;
		const acquired = await pruneOrphanWorktrees({
			...opts, activeWorktrees: [],
			canPrune: async () => {
				if (++checks === 2) db.raw.exec("UPDATE worktree_leases SET status = 'active'");
				return true;
			},
		});
		assert.equal(checks, 2);
		assert.deepEqual(acquired.skippedActive, [wt.worktreeDir]);
		db.raw.exec("UPDATE worktree_leases SET status = 'released'");
		const late = await driver.create({ sourceDir: repo, id: "late", branch: "leaf/late" });
		const afterDrain = await pruneOrphanWorktrees({
			...opts, activeWorktrees: [wt.worktreeDir],
			trashRemoveOptions: {
				beforeBackgroundDrain: async () => {
					db.raw.exec("UPDATE worktree_leases SET status = 'active', branch = 'refs/heads/leaf/late'");
				},
			},
		});
		assert.deepEqual(afterDrain.pruned, [late.worktreeDir]);
		await execFile("git", ["-C", repo, "show-ref", "--verify", "refs/heads/leaf/late"]);
		db.raw.exec("ALTER TABLE worktree_leases RENAME TO unavailable_leases");
		const failed = await pruneOrphanWorktrees(opts);
		assert.equal(failed.skippedReason, "worktree_leases_failed");
		assert.equal(failed.scanned, 0);
		assert.ok(fs.existsSync(wt.worktreeDir));
		await execFile("git", ["-C", repo, "show-ref", "--verify", "refs/heads/leaf/leased"]);
	});

	it("prunes stale orphan git worktrees, preserves active and recent worktrees, and respects kernel active actors via read-only RPC", async () => {
		const tmp = await makeTempDir("leaf-wt-gc-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		const dbPath = path.join(tmp, "state.db");
		const kernelSock = path.join(tmp, "kernel.sock");
		const db = openKernelDb(dbPath);
		const kernel = new KernelServer(db, { socketPath: kernelSock, sandboxMode: "local" });
		const admin = new KernelClient(kernelSock);

		try {
			await kernel.start();
			await admin.connect();
			await initGitRepo(repoDir);
			await fsp.mkdir(baseDir, { recursive: true });

			const driver = createWorktreeDriver("git", baseDir);
			const staleWt = await driver.create({ sourceDir: repoDir, id: "wt-stale-orphan" });
			const activeExplicitWt = await driver.create({ sourceDir: repoDir, id: "wt-active-explicit" });
			const activeDbWt = await driver.create({ sourceDir: repoDir, id: "wt-active-db" });
			const recentWt = await driver.create({ sourceDir: repoDir, id: "wt-recent" });

			const now = Date.now();
			const oldTime = new Date(now - 2 * 60 * 60 * 1000);
			await backdateWorktree(staleWt.worktreeDir, oldTime);
			await backdateWorktree(activeExplicitWt.worktreeDir, oldTime);
			await backdateWorktree(activeDbWt.worktreeDir, oldTime);

			await admin.request({
				op: "actor.upsert",
				actor: { id: "actor-alive", kind: "worker", name: "alive", status: "running", workDir: activeDbWt.worktreeDir },
			});
			await admin.request({
				op: "actor.upsert",
				actor: { id: "actor-dead", kind: "worker", name: "dead", status: "exited", workDir: staleWt.worktreeDir },
			});

			// History alone exceeds the 16 MiB RPC frame limit unless GC requests activeOnly.
			db.raw.exec(`
				WITH RECURSIVE history(i) AS (
					VALUES(1) UNION ALL SELECT i + 1 FROM history WHERE i < 50000
				)
				INSERT INTO actors(id, kind, name, status, description, updated_at)
				SELECT 'history-' || i, 'worker', 'old', 'closed', printf('%0350d', i), i FROM history
			`);

			const report = await pruneOrphanWorktrees({
				baseDir,
				gracePeriodMs: 30 * 60 * 1000,
				activeWorktrees: [activeExplicitWt.worktreeDir],
				kernelSockPath: kernelSock,
				now,
			});

			assert.equal(report.scanned, 4);
			assert.deepEqual(report.pruned, [staleWt.worktreeDir]);
			assert.equal(report.skippedActive.length, 2);
			assert.deepEqual(report.skippedRecent, [recentWt.worktreeDir]);
			assert.equal(report.errors.length, 0);

			assert.equal(fs.existsSync(staleWt.worktreeDir), false, "stale orphan must be removed");
			assert.equal(fs.existsSync(activeExplicitWt.worktreeDir), true, "explicit active worktree must remain");
			assert.equal(fs.existsSync(activeDbWt.worktreeDir), true, "kernel active actor worktree must remain");
			assert.equal(fs.existsSync(recentWt.worktreeDir), true, "recent worktree must remain");

			const { stdout: wtList } = await execFile("git", ["-C", repoDir, "worktree", "list", "--porcelain"]);
			assert.equal(wtList.includes("wt-stale-orphan"), false, "stale git worktree metadata must be pruned");
		} finally {
			await admin.close().catch(() => {});
			await kernel.close().catch(() => {});
			db.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("never touches symlinked paths pointing outside the managed worktree root", async () => {
		const tmp = await makeTempDir("leaf-wt-safety-");
		const baseDir = path.join(tmp, "worktrees");
		const outsideDir = path.join(tmp, "outside-precious");
		const outsideFile = path.join(outsideDir, "keep.txt");

		try {
			await fsp.mkdir(baseDir, { recursive: true });
			await fsp.mkdir(outsideDir, { recursive: true });
			await fsp.writeFile(outsideFile, "do not delete");
			await fsp.symlink(outsideDir, path.join(baseDir, "wt-escape-symlink"));

			const report = await pruneOrphanWorktrees({
				baseDir,
				gracePeriodMs: 0,
				kernelSockPath: null,
				activeWorktrees: [],
				now: Date.now() + 60_000,
			});

			assert.equal(report.pruned.length, 0);
			assert.equal(report.skippedUnsafe.length, 1);
			assert.equal(fs.existsSync(outsideFile), true);
			assert.equal(await fsp.readFile(outsideFile, "utf8"), "do not delete");

			const tmpRootReport = await pruneOrphanWorktrees({
				baseDir: os.tmpdir(),
				gracePeriodMs: 0,
				kernelSockPath: null,
			});
			assert.equal(tmpRootReport.pruned.length, 0);
			assert.equal(tmpRootReport.skippedUnsafe.length, 1);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("wires orphan worktree GC into ExecdDaemon.start() with fail-safe logging and clean close()", async () => {
		const tmp = await makeTempDir("leaf-daemon-gc-");
		const sockPath = path.join(tmp, "execd.sock");
		const baseDir = path.join(tmp, "worktrees");
		const staleDir = path.join(baseDir, "wt-boot-orphan");
		const logs: Record<string, unknown>[] = [];

		try {
			await fsp.mkdir(staleDir, { recursive: true });
			const orphanFile = path.join(staleDir, "orphan.txt");
			await fsp.writeFile(orphanFile, "stale");
			const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
			await fsp.utimes(orphanFile, oldTime, oldTime);
			await fsp.utimes(staleDir, oldTime, oldTime);

			const daemon = createExecdDaemon({
				admissionOptions: IDLE_PSI_PATHS,
				socketPath: sockPath,
				sandboxMode: "local",
				worktreeGc: { baseDir, gracePeriodMs: 60_000, kernelSockPath: null, activeWorktrees: [] },
				worktreeGcIntervalMs: 0,
				log: (entry) => logs.push(entry),
			});

			try {
				await daemon.start();
				await waitFor(() => Boolean(daemon.lastWorktreeGc), 5_000, 15);
				assert.equal(daemon.lastWorktreeGc!.pruned.length, 1);
				assert.equal(fs.existsSync(staleDir), false, "boot GC must prune stale orphan");
				assert.equal(logs.some((e) => e.event === "execd.worktree_gc" && e.pruned === 1), true);

				const client = createExecdClient({ socketPath: sockPath });
				try {
					assert.equal((await client.ping()).ok, true);
				} finally {
					await client.close();
				}
			} finally {
				await daemon.close();
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

describe("worktree GC: authoritative worktree.gc & worktree.archive_remove RPCs", () => {
	it("refuses stale or missing coordinator checks and sees sessions opened during the round trip", async t => {
		const tmp = await makeTempDir("leaf-gc-recheck-");
		const baseDir = path.join(tmp, "worktrees");
		const candidate = await createMarkerWorktreeDir(path.join(baseDir, "old"));
		const socketPath = path.join(tmp, "execd.sock");
		const worktreeGc = { baseDir, kernelSockPath: null, rpcTimeoutMs: 3_000 };
		const daemon = createExecdDaemon({ admissionOptions: IDLE_PSI_PATHS, socketPath, worktreeGc, sandboxMode: "local", log: () => {} });
		const client = createExecdClient({ socketPath });
		t.after(async () => {
			await client.close();
			await daemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		});
		let localDirs: string[] = [];
		t.mock.method(daemon, "getActiveWorkDirs", () => localDirs);
		await daemon.start();
		const snapshot = { activeWorktrees: [], activeActorIds: ["root"], activeBranches: [] };
		const params = { baseDir, minAgeMs: 0, coordinatorSnapshot: snapshot };
		const invalid = (err: unknown) => err instanceof ExecdClientError && err.code === "INVALID_PARAMS";
		const direct = await client.pruneWorktrees({ baseDir, minAgeMs: 0, activeWorktrees: [] });
		assert.equal(direct.skippedReason, "no_active_source");
		const mixed = { ...params, activeWorktrees: [] };
		await assert.rejects(client.pruneWorktrees(mixed), invalid);
		const first = await client.pruneWorktrees(params);
		assert.equal(first.recheck?.candidate, candidate);
		const recheckId = first.recheck!.id;
		await assert.rejects(client.pruneWorktrees({
			recheckId, coordinatorSnapshot: { ...snapshot, activeActorIds: [] },
		}), invalid);
		const denied = await client.pruneWorktrees({ recheckId, coordinatorSnapshot: null });
		assert.equal(denied.skippedReason, "coordinator_recheck_failed");
		assert.deepEqual(denied.pruned, []);
		assert.equal(daemon.lastAuthoritativeGcPushAt, 0);
		await assert.rejects(client.pruneWorktrees({ recheckId, coordinatorSnapshot: snapshot }), invalid);

		const next = await client.pruneWorktrees(params);
		localDirs = [candidate];
		const claimed = await client.pruneWorktrees({ recheckId: next.recheck!.id, coordinatorSnapshot: snapshot });
		assert.deepEqual(claimed.skippedActive, [candidate]);
		assert.deepEqual(claimed.pruned, []);
		localDirs = [];

		worktreeGc.rpcTimeoutMs = 50;
		const abandoned = await client.pruneWorktrees(params);
		// A subsequent pass waits for the abandoned check to time out and release serialization.
		const retry = await client.pruneWorktrees({ ...params, dryRun: true });
		assert.deepEqual(retry.pruned, [candidate]);
		await assert.rejects(client.pruneWorktrees({ recheckId: abandoned.recheck!.id, coordinatorSnapshot: snapshot }), invalid);
		assert.equal(fs.existsSync(candidate), true);
	});

	it("requires a live daemon-owned Kernel for direct worktree.gc before pruning clean & dirty worktrees and branches", async t => {
		const tmp = await makeTempDir("leaf-execd-gc-rpc-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "xwt", "leaf-vnext");
		const sockPath = path.join(tmp, "execd.sock");
		const unreachableKernelSock = path.join(tmp, "no-access", "kernel.sock");
		const authToken = "gc-rpc-secret-token";
		const logs: Record<string, unknown>[] = [];

		try {
			await initGitRepo(repoDir);
			await fsp.mkdir(baseDir, { recursive: true });

			const driver = createWorktreeDriver("git", baseDir);
			const activeWt = await driver.create({ sourceDir: repoDir, id: "wt-active-1", branch: "leaf/wt-active-1" });
			const cleanTerminalWt = await driver.create({ sourceDir: repoDir, id: "wt-clean-term", branch: "leaf/wt-clean-term" });
			const dirtyTerminalWt = await driver.create({ sourceDir: repoDir, id: "wt-dirty-term", branch: "leaf/wt-dirty-term" });
			await fsp.writeFile(path.join(dirtyTerminalWt.worktreeDir, "WIP.txt"), "unmerged work must archive\n");

			const oldDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
			await backdateWorktree(activeWt.worktreeDir, oldDate);
			await backdateWorktree(cleanTerminalWt.worktreeDir, oldDate);
			await backdateWorktree(dirtyTerminalWt.worktreeDir, oldDate);

			const worktreeGc = { baseDir, kernelSockPath: unreachableKernelSock, gracePeriodMs: 30 * 60 * 1000 };
			const daemon = createExecdDaemon({
				admissionOptions: IDLE_PSI_PATHS,
				socketPath: sockPath,
				authToken,
				sandboxMode: "local",
				worktreeGc,
				worktreeGcIntervalMs: 0,
				log: (entry) => logs.push(entry),
			});
			const client = createExecdClient({ socketPath: sockPath, authToken });
			try {
				await daemon.start();
				await waitFor(() => logs.some((e) => e.event === "execd.worktree_gc_skipped" && e.level === "warn"), 3_000, 15);
				const skipWarn = logs.find((e) => e.event === "execd.worktree_gc_skipped")!;
				assert.equal(skipWarn.level, "warn");
				assert.equal(skipWarn.skippedReason, "kernel_unavailable");
				assert.equal(skipWarn.consecutiveSkips, 1);

				await assert.rejects(
					() => client.pruneWorktrees({ activeWorktrees: "not-an-array" as unknown as string[] }),
					(err: unknown) => err instanceof ExecdClientError && err.code === "INVALID_PARAMS",
				);

				const kernel = await startGcKernel(t);
				const injected = { activeWorktrees: [], baseDir, kernelSockPath: kernel.kernelSock };
				await assert.rejects(
					() => client.pruneWorktrees(injected),
					(err: unknown) => err instanceof ExecdClientError && err.code === "INVALID_PARAMS",
				);
				const skipped = await client.pruneWorktrees({ activeWorktrees: [], baseDir });
				assert.equal(skipped.skippedReason, "kernel_unavailable");
				assert.equal(skipped.scanned, 0);
				assert.equal(fs.existsSync(activeWt.worktreeDir), true);

				worktreeGc.kernelSockPath = kernel.kernelSock;
				const dryReport = await client.pruneWorktrees({
					activeWorktrees: [activeWt.worktreeDir],
					baseDir,
					minAgeMs: 30 * 60 * 1000,
					dryRun: true,
				});
				assert.equal(dryReport.scanned, 3);
				assert.equal(dryReport.pruned.length, 2);
				assert.equal(fs.existsSync(cleanTerminalWt.worktreeDir), true);
				assert.equal(fs.existsSync(dirtyTerminalWt.worktreeDir), true);
				assert.equal(daemon.lastAuthoritativeGcPushAt, 0);

				const report = await client.pruneWorktrees({
					activeWorktrees: [activeWt.worktreeDir],
					baseDir,
					minAgeMs: 30 * 60 * 1000,
				});
				assert.equal(report.scanned, 3);
				assert.equal(report.errors.length, 0);
				assert.deepEqual(report.skippedActive, [activeWt.worktreeDir]);
				assert.equal(report.pruned.length, 2);
				assert.equal(report.archived.length, 1);
				assert.equal(report.archived[0]!.worktreeDir, dirtyTerminalWt.worktreeDir);
				assert.ok(report.archived[0]!.archiveRef.startsWith("refs/leaf/archive/"));
				assert.ok(daemon.lastAuthoritativeGcPushAt > 0);
				assert.equal(daemon.lastWorktreeGc?.pruned.length, 2);

				assert.equal(fs.existsSync(activeWt.worktreeDir), true);
				assert.equal(fs.existsSync(cleanTerminalWt.worktreeDir), false);
				assert.equal(fs.existsSync(dirtyTerminalWt.worktreeDir), false);

				assert.deepEqual(await listRefs(repoDir, "refs/heads/leaf/"), ["refs/heads/leaf/wt-active-1"]);
				assert.ok((await listRefs(repoDir, "refs/leaf/archive/")).includes(report.archived[0]!.archiveRef));
			} finally {
				await client.close().catch(() => {});
				await daemon.close().catch(() => {});
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("handles worktree.archive_remove fail-closed for dirty/clean managed worktrees and rejects forbidden or active paths", async () => {
		const tmp = await makeTempDir("leaf-archive-remove-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "xwt", "leaf-vnext");
		const sockPath = path.join(tmp, "execd.sock");

		try {
			await initGitRepo(repoDir);
			await fsp.mkdir(baseDir, { recursive: true });

			const driver = createWorktreeDriver("git", baseDir);
			const dirtyWt = await driver.create({ sourceDir: repoDir, id: "worker-dirty-close", branch: "leaf/worker-dirty-close" });
			await fsp.writeFile(path.join(dirtyWt.worktreeDir, "draft.ts"), "export const x = 42;\n");
			const cleanWt = await driver.create({ sourceDir: repoDir, id: "worker-clean-close", branch: "leaf/worker-clean-close" });
			const symlinkEscape = path.join(baseDir, "escape-link");
			await fsp.symlink(repoDir, symlinkEscape);

			const daemon = createExecdDaemon({
				admissionOptions: IDLE_PSI_PATHS,
				socketPath: sockPath,
				sandboxMode: "local",
				worktreeGc: false,
				env: { ...process.env, LEAF_WORKTREE_BASE_DIR: baseDir },
			});
			const client = createExecdClient({ socketPath: sockPath });

			try {
				await daemon.start();

				for (const params of [
					{ actorId: "worker-bad", worktreePath: repoDir, baseRepo: repoDir },
					{ actorId: "worker-home", worktreePath: os.homedir() },
					{ actorId: "worker-symlink", worktreePath: symlinkEscape },
				]) {
					await assert.rejects(
						() => client.archiveAndRemoveWorktree(params),
						(err: unknown) => err instanceof ExecdClientError && err.code === "WORKTREE_REJECTED",
					);
				}
				assert.equal(fs.existsSync(repoDir), true);

				const archivesBeforeReject = await listRefs(repoDir, "refs/leaf/archive/");
				await assert.rejects(
					() => client.archiveAndRemoveWorktree({ actorId: "rev-foreign", worktreePath: dirtyWt.worktreeDir, reason: "actor_cancelled" }),
					(err: unknown) => err instanceof ExecdClientError && err.code === "WORKTREE_NOT_OWNED",
				);
				assert.equal(fs.existsSync(dirtyWt.worktreeDir), true);
				assert.equal(await fsp.readFile(path.join(dirtyWt.worktreeDir, "draft.ts"), "utf8"), "export const x = 42;\n");
				assert.equal((await listRefs(repoDir, "refs/heads/leaf/")).includes("refs/heads/leaf/worker-dirty-close"), true);
				assert.deepEqual(await listRefs(repoDir, "refs/leaf/archive/"), archivesBeforeReject);

				const branchOwnedWt = await driver.create({
					sourceDir: repoDir,
					id: "custom-dir-name",
					branch: "leaf/worker-branch-owner",
				});
				await assert.rejects(
					() => client.archiveAndRemoveWorktree({ actorId: "rev-foreign", worktreePath: branchOwnedWt.worktreeDir, reason: "actor_closed" }),
					(err: unknown) => err instanceof ExecdClientError && err.code === "WORKTREE_NOT_OWNED",
				);
				const branchOwnedRes = await client.archiveAndRemoveWorktree({
					actorId: "worker-branch-owner",
					worktreePath: branchOwnedWt.worktreeDir,
					reason: "actor_closed",
				});
				assert.equal(branchOwnedRes.removed, true);
				assert.equal(branchOwnedRes.branchDeleted, true);
				assert.equal(branchOwnedRes.deletedBranch, "leaf/worker-branch-owner");

				const releaseActive = (daemon as unknown as { workDirTracker: { retain: (d: string[]) => () => void } })
					.workDirTracker.retain([fs.realpathSync(cleanWt.worktreeDir)]);
				try {
					await assert.rejects(
						() => client.archiveAndRemoveWorktree({ actorId: "worker-clean-close", worktreePath: cleanWt.worktreeDir, reason: "actor_closed" }),
						(err: unknown) => err instanceof ExecdClientError && err.code === "WORKTREE_ACTIVE",
					);
					assert.equal(fs.existsSync(cleanWt.worktreeDir), true);
				} finally {
					releaseActive();
				}

				const dirtyRes = await client.archiveAndRemoveWorktree({
					actorId: "worker-dirty-close",
					worktreePath: dirtyWt.worktreeDir,
					reason: "actor_cancelled",
				});
				assert.equal(dirtyRes.removed, true);
				assert.equal(dirtyRes.archived, true);
				assert.ok(dirtyRes.archiveRef?.startsWith("refs/leaf/archive/"));
				assert.equal(dirtyRes.branchDeleted, true);
				assert.equal(dirtyRes.deletedBranch, "leaf/worker-dirty-close");
				assert.equal(fs.existsSync(dirtyWt.worktreeDir), false);

				const cleanRes = await client.archiveAndRemoveWorktree({
					actorId: "worker-clean-close",
					worktreePath: cleanWt.worktreeDir,
					reason: "actor_closed",
				});
				assert.equal(cleanRes.removed, true);
				assert.equal(cleanRes.archived, false);
				assert.equal(cleanRes.branchDeleted, true);
				assert.equal(cleanRes.deletedBranch, "leaf/worker-clean-close");
				assert.equal(fs.existsSync(cleanWt.worktreeDir), false);

				const repeatRes = await client.archiveAndRemoveWorktree({
					actorId: "worker-clean-close",
					worktreePath: cleanWt.worktreeDir,
					reason: "actor_closed",
				});
				assert.equal(repeatRes.removed, false);
				assert.equal(repeatRes.skippedReason, "not_found");
			} finally {
				await client.close().catch(() => {});
				await daemon.close().catch(() => {});
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("suppresses redundant local kernel.sock polling in startWorktreeGcLoop after recent authoritative push and tracks consecutiveSkips", async () => {
		const tmp = await makeTempDir("leaf-gc-loop-");
		const logs: Record<string, unknown>[] = [];
		let reports = 0;
		let nowMs = 5_000_000;
		let lastPushAt = 0;

		try {
			const wtBase = path.join(tmp, "wt");
			await fsp.mkdir(wtBase, { recursive: true });
			const handle = startWorktreeGcLoop({
				options: { baseDir: wtBase, kernelSockPath: path.join(tmp, "missing-kernel.sock") },
				intervalMs: 40,
				env: process.env,
				getLastAuthoritativeGcPushAt: () => lastPushAt,
				now: () => nowMs,
				onReport: () => { reports += 1; },
				log: (entry) => logs.push(entry),
			});

			try {
				await new Promise((r) => setTimeout(r, 100));
				assert.equal(reports, 0, "no fallback during Runner startup jitter");
				nowMs += 70_000;
				await waitFor(() => logs.filter((e) => e.event === "execd.worktree_gc_skipped").length >= 2, 2_000, 15);
				const skipLogs = logs.filter((e) => e.event === "execd.worktree_gc_skipped");
				assert.equal(skipLogs[0]!.consecutiveSkips, 1);
				assert.equal(skipLogs[1]!.consecutiveSkips, 2);

				lastPushAt = nowMs - 30 * 60_000;
				const reportsBefore = reports;
				await new Promise((r) => setTimeout(r, 120));
				assert.equal(reports, reportsBefore, "local polling must be suppressed while lastAuthoritativeGcPushAt is within the Runner push window");
				nowMs += 31 * 60_000;
				await waitFor(() => reports > reportsBefore, 2_000, 15);
			} finally {
				handle.stop();
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("refuses worktree.archive_remove on xwt containers and non-git dirs, re-checks active workDirs after archival, and owns renamed leaf/<actorId>/head dirs", async () => {
		const tmp = await makeTempDir("leaf-container-guard-");
		const repoDir = path.join(tmp, "repo");
		const xwtRoot = path.join(tmp, "xwt");
		const baseDir = path.join(xwtRoot, "leaf-vnext");
		const siblingRepoContainer = path.join(xwtRoot, "other-repo");
		const nonGitChild = path.join(baseDir, "not-a-worktree");
		const sockPath = path.join(tmp, "execd.sock");

		try {
			await initGitRepo(repoDir);
			await fsp.mkdir(baseDir, { recursive: true });
			await fsp.mkdir(siblingRepoContainer, { recursive: true });
			await fsp.mkdir(nonGitChild, { recursive: true });
			await fsp.writeFile(path.join(nonGitChild, "precious.txt"), "keep\n");
			await fsp.writeFile(path.join(siblingRepoContainer, "sentinel.txt"), "keep\n");

			const driver = createWorktreeDriver("git", baseDir);
			const childWt = await driver.create({ sourceDir: repoDir, id: "w-child-1", branch: "leaf/w-child-1" });

			const daemon = createExecdDaemon({
				admissionOptions: IDLE_PSI_PATHS,
				socketPath: sockPath,
				sandboxMode: "local",
				worktreeGc: false,
				env: { ...process.env, LEAF_WORKTREE_BASE_DIR: baseDir, LEAF_COMMAND_WORKTREE_ROOT: siblingRepoContainer },
			});
			const client = createExecdClient({ socketPath: sockPath });

			try {
				await daemon.start();
				for (const forbiddenTarget of [xwtRoot, baseDir, siblingRepoContainer, nonGitChild]) {
					await assert.rejects(
						() => client.archiveAndRemoveWorktree({ actorId: "w-bad", worktreePath: forbiddenTarget }),
						(err: unknown) => err instanceof ExecdClientError && err.code === "WORKTREE_REJECTED",
					);
				}
				assert.equal(fs.existsSync(childWt.worktreeDir), true);
				assert.equal(fs.existsSync(path.join(nonGitChild, "precious.txt")), true);
				assert.equal(fs.existsSync(path.join(siblingRepoContainer, "sentinel.txt")), true);
			} finally {
				await client.close().catch(() => {});
				await daemon.close().catch(() => {});
			}

			// TOCTOU race: worktree becomes active during async archival -> must abort with WORKTREE_ACTIVE
			const toctouWt = await driver.create({ sourceDir: repoDir, id: "w-toctou", branch: "leaf/w-toctou" });
			let activeCheckCalls = 0;
			await assert.rejects(
				() =>
					handleWorktreeArchiveRemoveRpc({
						rawParams: { actorId: "w-toctou", worktreePath: toctouWt.worktreeDir, reason: "actor_closed" },
						env: { ...process.env, LEAF_WORKTREE_BASE_DIR: baseDir },
						forbiddenWorktreeRoots: [],
						getActiveWorkDirs: () => {
							activeCheckCalls += 1;
							return activeCheckCalls >= 2 ? [toctouWt.worktreeDir] : [];
						},
						log: () => {},
					}),
				(err: unknown) => (err as { code?: string })?.code === "WORKTREE_ACTIVE",
			);
			assert.ok(activeCheckCalls >= 2);
			assert.equal(fs.existsSync(toctouWt.worktreeDir), true);

			// Renamed worktree checked out on leaf/<actorId>/head is owned by <actorId>
			const aliceWt = await driver.create({ sourceDir: repoDir, id: "renamed", branch: "leaf/alice/head" });
			await fsp.writeFile(path.join(aliceWt.worktreeDir, "alice.txt"), "alice-work\n");
			await assert.rejects(
				() =>
					handleWorktreeArchiveRemoveRpc({
						rawParams: { actorId: "bob", worktreePath: aliceWt.worktreeDir, reason: "actor_closed" },
						env: { ...process.env, LEAF_WORKTREE_BASE_DIR: baseDir },
						forbiddenWorktreeRoots: [],
						getActiveWorkDirs: () => [],
						log: () => {},
					}),
				(err: unknown) => (err as { code?: string })?.code === "WORKTREE_NOT_OWNED",
			);
			assert.equal(fs.existsSync(aliceWt.worktreeDir), true);
			const aliceRemoveRes = await handleWorktreeArchiveRemoveRpc({
				rawParams: { actorId: "alice", worktreePath: aliceWt.worktreeDir, reason: "actor_closed" },
				env: { ...process.env, LEAF_WORKTREE_BASE_DIR: baseDir },
				forbiddenWorktreeRoots: [],
				getActiveWorkDirs: () => [],
				log: () => {},
			});
			assert.equal(aliceRemoveRes.removed, true);
			assert.equal(aliceRemoveRes.archived, true);
			assert.equal(fs.existsSync(aliceWt.worktreeDir), false);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("worktree.gc rejects primary repo / forbidden / non-container baseDir & extraBaseDirs, hardens pruneOrphanWorktrees, and serializes concurrent passes", async t => {
		const tmp = await makeTempDir("leaf-gc-validate-");
		const repoDir = path.join(tmp, "leaf-vnext");
		const packagesDir = path.join(repoDir, "packages");
		const masterDir = path.join(tmp, "Master");
		const optLeafDir = path.join(tmp, "opt-leaf");
		const xwtRoot = path.join(tmp, "xwt");
		const validBaseDir = path.join(xwtRoot, "leaf-vnext");
		const sockPath = path.join(tmp, "execd.sock");

		try {
			await initGitRepo(repoDir);
			await fsp.mkdir(packagesDir, { recursive: true });
			await fsp.writeFile(path.join(packagesDir, "index.ts"), "export const ok = true;\n");
			await fsp.mkdir(path.join(masterDir, "notes"), { recursive: true });
			await fsp.writeFile(path.join(masterDir, "notes", "keep.md"), "keep\n");
			await fsp.mkdir(path.join(optLeafDir, "current"), { recursive: true });
			await fsp.mkdir(validBaseDir, { recursive: true });

			const oldDate = new Date(Date.now() - 4 * 60 * 60 * 1000);
			await fsp.utimes(path.join(packagesDir, "index.ts"), oldDate, oldDate);
			await fsp.utimes(packagesDir, oldDate, oldDate);
			await fsp.utimes(path.join(masterDir, "notes", "keep.md"), oldDate, oldDate);
			await fsp.utimes(path.join(masterDir, "notes"), oldDate, oldDate);

			const directRepoReport = await pruneOrphanWorktrees({
				baseDir: repoDir,
				gracePeriodMs: 0,
				activeWorktrees: [],
				kernelSockPath: null,
			});
			assert.equal(directRepoReport.pruned.length, 0);
			assert.equal(directRepoReport.skippedUnsafe.length, 1);
			assert.equal(fs.existsSync(path.join(packagesDir, "index.ts")), true);

			const daemon = createExecdDaemon({
				admissionOptions: IDLE_PSI_PATHS,
				socketPath: sockPath,
				sandboxMode: "local",
				forbiddenWorktreeRoots: [optLeafDir],
				worktreeGc: { baseDir: validBaseDir, kernelSockPath: (await startGcKernel(t)).kernelSock },
				env: { ...process.env, LEAF_WORKSPACE_DIR: repoDir, LEAF_WORKTREE_BASE_DIR: validBaseDir },
				log: () => {},
			});
			const client = createExecdClient({ socketPath: sockPath });

			try {
				await daemon.start();
				for (const badBase of [repoDir, packagesDir, masterDir, optLeafDir, xwtRoot]) {
					await assert.rejects(
						() => client.pruneWorktrees({ activeWorktrees: [], baseDir: badBase, minAgeMs: 0 }),
						(err: unknown) => err instanceof ExecdClientError && err.code === "WORKTREE_REJECTED",
					);
				}
				await assert.rejects(
					() => client.pruneWorktrees({ activeWorktrees: [], baseDir: validBaseDir, extraBaseDirs: [masterDir], minAgeMs: 0 }),
					(err: unknown) => err instanceof ExecdClientError && err.code === "WORKTREE_REJECTED",
				);

				assert.equal(fs.existsSync(path.join(packagesDir, "index.ts")), true);
				assert.equal(fs.existsSync(path.join(masterDir, "notes", "keep.md")), true);

				const driver = createWorktreeDriver("git", validBaseDir);
				const wt1 = await driver.create({ sourceDir: repoDir, id: "w-conc-1", branch: "leaf/w-conc-1" });
				await backdateWorktree(wt1.worktreeDir, oldDate);

				const [r1, r2] = await Promise.all([
					client.pruneWorktrees({ activeWorktrees: [], baseDir: validBaseDir, minAgeMs: 60_000 }),
					client.pruneWorktrees({ activeWorktrees: [], baseDir: validBaseDir, minAgeMs: 60_000 }),
				]);
				assert.equal(r1.errors.length, 0);
				assert.equal(r2.errors.length, 0);
				assert.equal(r1.pruned.length + r2.pruned.length, 1);
				assert.equal(fs.existsSync(wt1.worktreeDir), false);
			} finally {
				await client.close().catch(() => {});
				await daemon.close().catch(() => {});
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

describe("worktree GC: xwt/<repo> discovery and test-runtime HOME isolation", () => {
	it("keeps strict env -i execd resolution inside its data/worktree instance", async () => {
		const tmp = await makeTempDir("leaf-i5357-env-i-");
		const home = path.join(tmp, "home");
		const dataDir = path.join(tmp, "data");
		const stateDir = path.join(tmp, "execd-state");
		const worktreeBase = path.join(tmp, "worktrees");
		const externalRepo = path.join(home, "xwt", "foreign-repo");
		await fsp.mkdir(path.join(externalRepo, "foreign-worker"), { recursive: true });
		await fsp.mkdir(path.join(dataDir), { recursive: true });
		await fsp.mkdir(path.join(stateDir), { recursive: true });
		await fsp.mkdir(path.join(worktreeBase), { recursive: true });
		await fsp.mkdir(path.join(tmp, "tmp"), { recursive: true });
		await fsp.mkdir(path.join(tmp, "traces"), { recursive: true });

		try {
			const harnessModule = pathToFileURL(path.resolve("packages/harness/src/spawner/persistent-home-leases.ts")).href;
			const gcScanModule = pathToFileURL(path.resolve("packages/execd/src/worktree/gc-scan.ts")).href;
			const childScript = `
			import path from "node:path";
			import { resolvePersistentDelegateHomeRoot } from ${JSON.stringify(harnessModule)};
			import { collectCandidateBaseDirs } from ${JSON.stringify(gcScanModule)};
			const env = process.env;
			const homeRoot = resolvePersistentDelegateHomeRoot(env);
			const baseRoot = path.resolve(env.LEAF_WORKTREE_BASE_DIR);
			const candidates = collectCandidateBaseDirs(baseRoot, {}, env, []);
			const sharedRoot = path.join("/dev/shm", "leaf-delegate-homes-" + (process.getuid?.() ?? "default"));
			if (homeRoot === sharedRoot) throw new Error("shared delegate home root: " + homeRoot);
			if (candidates.length !== 1 || candidates[0] !== baseRoot) throw new Error("unexpected candidate roots: " + JSON.stringify(candidates));
			console.log(JSON.stringify({ homeRoot, candidates }));
			`;
			const { stdout } = await execFile(process.execPath, ["--input-type=module", "--eval", childScript], {
			cwd: path.resolve("."),
			env: {
				HOME: home,
				TMPDIR: path.join(tmp, "tmp"),
				LEAF_DATA_DIR: dataDir,
				LEAF_EXECD_STATE_DIR: stateDir,
				LEAF_WORKTREE_BASE_DIR: worktreeBase,
				LEAF_STATE_DB: path.join(tmp, "state.db"),
				LEAF_TRACES_DIR: path.join(tmp, "traces"),
				LEAF_KERNEL_SOCK: path.join(tmp, "kernel.sock"),
				LEAF_KERNEL_SOCKET: path.join(tmp, "kernel.sock"),
			},
			});
			const observed = JSON.parse(stdout.trim()) as { homeRoot: string; candidates: string[] };
			assert.notEqual(observed.homeRoot, path.join("/dev/shm", `leaf-delegate-homes-${typeof process.getuid === "function" ? process.getuid() : "default"}`));
			assert.deepEqual(observed.candidates, [path.resolve(worktreeBase)]);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("discovers .../xwt/<repo> from activeWorktrees paths even when LEAF_WORKTREE_BASE_DIR and HOME do not point there", async () => {
		const tmp = await makeTempDir("leaf-xwt-active-");
		const unrelatedHome = path.join(tmp, "empty-home");
		const xwtRoot = path.join(tmp, "custom-root", "xwt");
		const repoContainer = path.join(xwtRoot, "leaf-vnext");
		await fsp.mkdir(unrelatedHome, { recursive: true });
		await fsp.mkdir(repoContainer, { recursive: true });

		try {
			const activeWt = await createMarkerWorktreeDir(path.join(repoContainer, "del-sim-active"));
			const orphanWt = await createMarkerWorktreeDir(path.join(repoContainer, "del-sim-orphan"));

			const report = await pruneOrphanWorktrees({
				env: { HOME: unrelatedHome },
				kernelSockPath: null,
				activeWorktrees: [activeWt],
				gracePeriodMs: 0,
			});

			assert.equal(report.skippedReason, undefined);
			assert.ok(report.pruned.includes(orphanWt));
			assert.ok(report.skippedActive.includes(activeWt));
			assert.equal(fs.existsSync(orphanWt), false);
			assert.equal(fs.existsSync(activeWt), true);
			assert.equal(fs.existsSync(repoContainer), true);
			assert.equal(fs.existsSync(xwtRoot), true);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("auto-discovers <tmpHome>/xwt/<repo> with zero active actors when LEAF_WORKTREE_BASE_DIR is unset, skipping hidden dirs and .git repos", async () => {
		const tmpHome = await makeTempDir("leaf-xwt-home-");
		const xwtRoot = path.join(tmpHome, "xwt");
		const repoContainer = path.join(xwtRoot, "leaf-vnext");
		const hiddenDir = path.join(xwtRoot, ".hidden-cache");
		const gitRepoDir = path.join(xwtRoot, "real-git-repo");
		await fsp.mkdir(repoContainer, { recursive: true });
		await fsp.mkdir(hiddenDir, { recursive: true });
		await fsp.mkdir(path.join(gitRepoDir, ".git"), { recursive: true });

		try {
			const orphanWt1 = await createMarkerWorktreeDir(path.join(repoContainer, "del-sim-stale-1"));
			const orphanWt2 = await createMarkerWorktreeDir(path.join(repoContainer, "del-sim-stale-2"));
			const hiddenChild = await createMarkerWorktreeDir(path.join(hiddenDir, "should-not-prune"));
			const gitRepoChild = await createMarkerWorktreeDir(path.join(gitRepoDir, "src-dir"));

			const report = await pruneOrphanWorktrees({
				env: { HOME: tmpHome },
				kernelSockPath: null,
				activeWorktrees: [],
				gracePeriodMs: 0,
			});

			assert.equal(report.skippedReason, undefined);
			assert.ok(report.pruned.includes(orphanWt1));
			assert.ok(report.pruned.includes(orphanWt2));
			assert.equal(fs.existsSync(orphanWt1), false);
			assert.equal(fs.existsSync(orphanWt2), false);
			assert.equal(fs.existsSync(hiddenChild), true);
			assert.equal(fs.existsSync(gitRepoChild), true);
			assert.equal(fs.existsSync(repoContainer), true);
			assert.equal(fs.existsSync(xwtRoot), true);
		} finally {
			await fsp.rm(tmpHome, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("deduplicates baseDirs when both activePaths and HOME/xwt/<repo> resolve to the same container and refuses explicit xwt root", async () => {
		const tmpHome = await makeTempDir("leaf-xwt-dedup-");
		const xwtRoot = path.join(tmpHome, "xwt");
		const repoContainer = path.join(xwtRoot, "leaf-vnext");
		await fsp.mkdir(repoContainer, { recursive: true });

		try {
			const activeWt = await createMarkerWorktreeDir(path.join(repoContainer, "del-sim-active"));
			const orphanWt = await createMarkerWorktreeDir(path.join(repoContainer, "del-sim-orphan"));

			const report = await pruneOrphanWorktrees({
				env: { HOME: tmpHome },
				kernelSockPath: null,
				activeWorktrees: [activeWt],
				gracePeriodMs: 0,
			});

			assert.equal(report.pruned.filter((p) => p === orphanWt).length, 1);
			assert.equal(report.skippedActive.filter((p) => p === activeWt).length, 1);
			if (report.scannedBaseDirs) {
				const realRepo = fs.realpathSync(repoContainer);
				assert.equal(report.scannedBaseDirs.filter((d) => d === realRepo).length, 1);
			}

			const unsafeReport = await pruneOrphanWorktrees({
				baseDir: xwtRoot,
				env: { HOME: tmpHome },
				kernelSockPath: null,
				activeWorktrees: [],
				gracePeriodMs: 0,
			});
			assert.ok(unsafeReport.skippedUnsafe.includes(fs.realpathSync(xwtRoot)));
			assert.equal(unsafeReport.pruned.length, 0);
			assert.equal(fs.existsSync(repoContainer), true);
		} finally {
			await fsp.rm(tmpHome, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("env: { HOME: isolatedHome } and env: {} never leak into process.env.HOME/xwt/* or os.homedir()/xwt/*", async () => {
		const tmp = await makeTempDir("leaf-xwt-isolation-");
		const isolatedHome = path.join(tmp, "isolated-home");
		const simulatedHostHome = path.join(tmp, "host-home");
		const hostXwtRepo = path.join(simulatedHostHome, "xwt", "leaf-vnext");
		const origEnvHome = process.env.HOME;

		await fsp.mkdir(isolatedHome, { recursive: true });
		await fsp.mkdir(hostXwtRepo, { recursive: true });
		const hostWorktree = await createMarkerWorktreeDir(path.join(hostXwtRepo, "del-sim-live-host-wt"));

		const realHome = os.homedir();
		const realHomeXwt = path.join(realHome, "xwt");
		const hadRealXwt = fs.existsSync(realHomeXwt);
		const realHomeRepo = path.join(realHomeXwt, "i3597-sentinel-repo");
		let realHomeSentinel: string | null = null;
		try {
			realHomeSentinel = await createMarkerWorktreeDir(path.join(realHomeRepo, "del-sim-real-home-wt"));
		} catch {
			realHomeSentinel = null;
		}

		try {
			process.env.HOME = simulatedHostHome;

			for (const env of [{ HOME: isolatedHome }, {}]) {
				const report = await pruneOrphanWorktrees({ env, kernelSockPath: null, activeWorktrees: [], gracePeriodMs: 0 });
				assert.equal(fs.existsSync(hostWorktree), true);
				assert.ok(!report.pruned.includes(hostWorktree));
				if (realHomeSentinel) {
					assert.equal(fs.existsSync(realHomeSentinel), true);
					assert.ok(!report.pruned.includes(realHomeSentinel));
				}
			}
		} finally {
			if (origEnvHome === undefined) delete process.env.HOME;
			else process.env.HOME = origEnvHome;
			if (realHomeSentinel) {
				await fsp.rm(realHomeRepo, { recursive: true, force: true }).catch(() => {});
				if (!hadRealXwt) await fsp.rmdir(realHomeXwt).catch(() => {});
			}
			await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("fails closed when <home>/xwt is a symlink or <home>/xwt/<symlink> points to an external dir", async () => {
		const tmp = await makeTempDir("leaf-xwt-symlinks-");
		const externalTarget = path.join(tmp, "external-target");
		const extRepoDir = path.join(externalTarget, "leaf-vnext");
		const homeWithSymlinkXwt = path.join(tmp, "home-symlink-xwt");
		const homeWithSymlinkRepo = path.join(tmp, "home-symlink-repo");
		await fsp.mkdir(extRepoDir, { recursive: true });
		await fsp.mkdir(homeWithSymlinkXwt, { recursive: true });
		await fsp.mkdir(path.join(homeWithSymlinkRepo, "xwt"), { recursive: true });

		try {
			const externalWt = await createMarkerWorktreeDir(path.join(extRepoDir, "do-not-delete"));
			await fsp.symlink(externalTarget, path.join(homeWithSymlinkXwt, "xwt"));
			await fsp.symlink(extRepoDir, path.join(homeWithSymlinkRepo, "xwt", "linked-repo"));

			for (const home of [homeWithSymlinkXwt, homeWithSymlinkRepo]) {
				const report = await pruneOrphanWorktrees({
					env: { HOME: home },
					kernelSockPath: null,
					activeWorktrees: [],
					gracePeriodMs: 0,
				});
				assert.equal(report.pruned.length, 0);
				assert.equal(fs.existsSync(path.join(externalWt, "marker.txt")), true);
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("under NODE_TEST_CONTEXT, omitted env and { ...process.env } discover 0 host ~/xwt/* dirs while an explicit worktree root blocks HOME/xwt discovery", async t => {
		assert.ok(isTestRuntime(process.env));
		const tmp = await makeTempDir("leaf-xwt-test-ctx-");
		const isolatedHome = path.join(tmp, "isolated-home");
		const isolatedRepo = path.join(isolatedHome, "xwt", "leaf-vnext");
		await fsp.mkdir(isolatedRepo, { recursive: true });
		const isolatedWt = await createMarkerWorktreeDir(path.join(isolatedRepo, "del-sim-isolated"));
		const realUserHome = path.join(fs.realpathSync(tmp), "host-home");
		const userInfo = os.userInfo();
		t.mock.method(os, "userInfo", () => ({ ...userInfo, homedir: realUserHome }));
		const hostXwtPrefix = `${path.join(realUserHome, "xwt")}${path.sep}`;
		const origHome = process.env.HOME;

		await fsp.mkdir(path.join(realUserHome, "xwt", "i3597-r2-b2-sentinel"), { recursive: true });

		try {
			process.env.HOME = realUserHome;
			const dummyPrimary = path.join(tmp, "nonexistent-primary");

			const omittedCandidates = collectCandidateBaseDirs(dummyPrimary, { explicitEnvProvided: false }, process.env, []);
			assert.deepEqual(omittedCandidates.filter((d) => d.startsWith(hostXwtPrefix)), []);
			const omittedDryRun = await pruneOrphanWorktrees({ kernelSockPath: null, activeWorktrees: [], gracePeriodMs: 0, dryRun: true });
			assert.deepEqual((omittedDryRun.scannedBaseDirs ?? [omittedDryRun.baseDir]).filter((d) => d.startsWith(hostXwtPrefix)), []);

			const clonedEnv: NodeJS.ProcessEnv = { ...process.env };
			const clonedCandidates = collectCandidateBaseDirs(dummyPrimary, { explicitEnvProvided: true }, clonedEnv, []);
			assert.deepEqual(clonedCandidates.filter((d) => d.startsWith(hostXwtPrefix)), []);
			const clonedDryRun = await pruneOrphanWorktrees({ env: clonedEnv, kernelSockPath: null, activeWorktrees: [], gracePeriodMs: 0, dryRun: true });
			assert.deepEqual((clonedDryRun.scannedBaseDirs ?? [clonedDryRun.baseDir]).filter((d) => d.startsWith(hostXwtPrefix)), []);

			const isolatedHomeOnlyEnv: NodeJS.ProcessEnv = { HOME: isolatedHome };
			const homeOnlyCandidates = collectCandidateBaseDirs(dummyPrimary, { explicitEnvProvided: true }, isolatedHomeOnlyEnv, []);
			assert.ok(homeOnlyCandidates.includes(fs.realpathSync(isolatedRepo)));

			const isolatedEnv: NodeJS.ProcessEnv = { ...process.env, HOME: isolatedHome, LEAF_WORKTREE_BASE_DIR: dummyPrimary };
			const isolatedCandidates = collectCandidateBaseDirs(dummyPrimary, { explicitEnvProvided: true }, isolatedEnv, []);
			assert.deepEqual(isolatedCandidates, [path.resolve(dummyPrimary)]);
			const isolatedDryRun = await pruneOrphanWorktrees({ env: isolatedEnv, kernelSockPath: null, activeWorktrees: [], gracePeriodMs: 0, dryRun: true });
			assert.equal(isolatedDryRun.pruned.includes(isolatedWt), false);
			assert.equal(fs.existsSync(isolatedWt), true);
		} finally {
			if (origHome === undefined) delete process.env.HOME;
			else process.env.HOME = origHome;
			await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
		}
	});
});

describe("worktree GC: dangling .git recovery, trash drain observability, and bounded mtime scan", () => {
	it("prunes dangling .git pointer orphans without blocking healthy orphans or bypassing standalone fail-closed", async () => {
		const tmp = await makeTempDir("leaf-gc-dangling-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		const inaccessibleParent = path.join(tmp, "locked-foreign-repo");
		try {
			await initGitRepo(repoDir, { files: { "src/index.ts": "export const v = 1;\n" } });
			await fsp.mkdir(baseDir, { recursive: true });
			const driver = createWorktreeDriver("git", baseDir);

			const danglingLiveRepoWt = path.join(baseDir, "wt-dangling-live-repo");
			await fsp.mkdir(danglingLiveRepoWt, { recursive: true });
			await fsp.writeFile(path.join(danglingLiveRepoWt, ".git"), `gitdir: ${path.join(repoDir, ".git", "worktrees", "wt-dangling-live-repo")}\n`);
			await fsp.writeFile(path.join(danglingLiveRepoWt, "stale.txt"), "stale orphan\n");

			const danglingMissingRepoWt = path.join(baseDir, "wt-dangling-missing-repo");
			await fsp.mkdir(danglingMissingRepoWt, { recursive: true });
			await fsp.writeFile(path.join(danglingMissingRepoWt, ".git"), `gitdir: ${path.join(tmp, "deleted-repo", ".git", "worktrees", "wt-dangling-missing-repo")}\n`);
			await fsp.writeFile(path.join(danglingMissingRepoWt, "stale.txt"), "gone repo\n");

			const canTestEacces = process.platform !== "win32" && process.getuid?.() !== 0;
			const danglingEaccesWt = path.join(baseDir, "wt-dangling-eacces");
			if (canTestEacces) {
				const foreignGitDir = path.join(inaccessibleParent, ".git", "worktrees", "wt-dangling-eacces");
				await fsp.mkdir(foreignGitDir, { recursive: true });
				await fsp.chmod(inaccessibleParent, 0o000);
				await fsp.mkdir(danglingEaccesWt, { recursive: true });
				await fsp.writeFile(path.join(danglingEaccesWt, ".git"), `gitdir: ${foreignGitDir}\n`);
			}

			const danglingSymlinkWt = path.join(baseDir, "wt-dangling-symlink");
			await fsp.mkdir(danglingSymlinkWt, { recursive: true });
			await fsp.symlink(path.join(tmp, "missing-symlink-target"), path.join(danglingSymlinkWt, ".git"));

			const healthyDirtyWt = await driver.create({
				sourceDir: repoDir,
				id: "wt-healthy-dirty",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});
			await fsp.writeFile(path.join(healthyDirtyWt.worktreeDir, "rescued.txt"), "must archive\n");

			const standaloneNoSource = path.join(baseDir, "wt-standalone-preserve");
			await initGitRepo(standaloneNoSource, { files: { "src/index.ts": "export const v = 1;\n" } });
			await fsp.writeFile(path.join(standaloneNoSource, "keep.txt"), "preserve standalone\n");

			await assert.rejects(() => inspectWorktreeForArchive(danglingLiveRepoWt), /Fail-closed|common-dir/i);
			await assert.rejects(() => driver.cleanup(danglingMissingRepoWt), /Fail-closed|common-dir/i);

			const report = await pruneOrphanWorktrees({
				baseDir,
				gracePeriodMs: 0,
				kernelSockPath: null,
				activeWorktrees: [],
				now: Date.now() + 60_000,
			});

			assert.equal(fs.existsSync(danglingLiveRepoWt), false);
			assert.equal(fs.existsSync(danglingMissingRepoWt), false);
			assert.equal(fs.existsSync(danglingSymlinkWt), false);
			if (canTestEacces) assert.equal(fs.existsSync(danglingEaccesWt), false);
			assert.ok(report.prunedDangling && report.prunedDangling.length >= (canTestEacces ? 4 : 3));

			assert.equal(fs.existsSync(healthyDirtyWt.worktreeDir), false);
			assert.equal(report.archived.length, 1);

			assert.equal(fs.existsSync(standaloneNoSource), true);
			assert.equal(report.errors.length, 1);
			assert.equal(report.errors[0]!.path, fs.realpathSync(standaloneNoSource));
		} finally {
			await fsp.chmod(inaccessibleParent, 0o700).catch(() => {});
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("atomicTrashRemoveDir(deferDrain: true) surfaces drain failures via drain() and onDrainError instead of silently swallowing them", async () => {
		const tmp = await makeTempDir("leaf-defer-drain-");
		const targetFail = path.join(tmp, "wt-drain-fail");
		const targetOk = path.join(tmp, "wt-drain-ok");
		try {
			await fsp.mkdir(path.join(targetFail, "sub"), { recursive: true });
			await fsp.writeFile(path.join(targetFail, "sub", "locked.bin"), "x");

			const drainErrors: Array<{ err: unknown; trashedPath: string }> = [];
			const eacces = Object.assign(new Error("EACCES: permission denied, unlink"), { code: "EACCES" });
			const resFail = await atomicTrashRemoveDir(targetFail, {
				deferDrain: true,
				maxDrainPasses: 2,
				baseDelayMs: 5,
				onDrainError: (err, trashedPath) => drainErrors.push({ err, trashedPath }),
				fsOps: {
					unlink: async () => { throw eacces; },
					rmdir: async () => { throw eacces; },
				},
			});

			assert.equal(resFail.removed, false);
			assert.ok(resFail.trashedPath);
			assert.equal(fs.existsSync(targetFail), false);

			await assert.rejects(() => resFail.drain!(), /EACCES/);
			assert.equal(resFail.removed, false);
			assert.match(resFail.drainError ?? "", /EACCES/);
			assert.equal(drainErrors.length, 1);
			assert.equal(drainErrors[0]!.trashedPath, resFail.trashedPath);
			assert.equal(fs.existsSync(resFail.trashedPath!), true);

			await fsp.mkdir(path.join(targetOk, "nested"), { recursive: true });
			await fsp.writeFile(path.join(targetOk, "nested", "file.txt"), "ok\n");
			const resOk = await atomicTrashRemoveDir(targetOk, { deferDrain: true });
			await resOk.drain!();
			assert.equal(resOk.removed, true);
			assert.equal(fs.existsSync(targetOk), false);
			assert.equal(resOk.trashedPath ? fs.existsSync(resOk.trashedPath) : false, false);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("leftover .leaf-wt-trash-* sweep recovers owned read-only/no-exec/000 directories without following symlinks, and reports unremovable trash errors with warn logs", async (t) => {
		if (process.platform === "win32" || process.getuid?.() === 0) {
			t.skip("POSIX non-root chmod test");
			return;
		}
		const tmp = await makeTempDir("leaf-trash-sweep-");
		const baseDir = path.join(tmp, "worktrees");
		const lockedBaseDir = path.join(tmp, "locked-worktrees");
		const outside = path.join(tmp, "outside-precious");
		try {
			await fsp.mkdir(baseDir, { recursive: true });
			await fsp.mkdir(lockedBaseDir, { recursive: true });
			await fsp.mkdir(outside, { recursive: true });
			await fsp.writeFile(path.join(outside, "precious.txt"), "untouched\n");

			const roTrash = path.join(baseDir, `${WORKTREE_TRASH_PREFIX}recoverable`);
			const dir555 = path.join(roTrash, "dir-555");
			const dir600 = path.join(roTrash, "dir-600");
			const dir000 = path.join(roTrash, "dir-000");
			await fsp.mkdir(dir555, { recursive: true });
			await fsp.mkdir(dir600, { recursive: true });
			await fsp.mkdir(dir000, { recursive: true });
			await fsp.writeFile(path.join(dir555, "ro.txt"), "readonly\n", { mode: 0o444 });
			await fsp.symlink(outside, path.join(dir555, "ext-link"));
			await fsp.writeFile(path.join(dir600, "noexec.txt"), "noexec\n");
			await fsp.writeFile(path.join(dir000, "sealed.txt"), "sealed\n");
			await fsp.chmod(dir555, 0o555);
			await fsp.chmod(dir600, 0o600);
			await fsp.chmod(dir000, 0o000);
			const oldTime = new Date(Date.now() - 3_600_000);
			await fsp.utimes(roTrash, oldTime, oldTime);

			const cleanReport = await pruneOrphanWorktrees({
				baseDir,
				gracePeriodMs: 60_000,
				kernelSockPath: null,
				activeWorktrees: [],
				now: Date.now(),
			});
			assert.equal(cleanReport.errors.length, 0);
			assert.equal(fs.existsSync(roTrash), false);
			assert.deepEqual(cleanReport.prunedTrash, [`${fs.realpathSync(baseDir)}/${path.basename(roTrash)}`]);
			assert.equal(await fsp.readFile(path.join(outside, "precious.txt"), "utf8"), "untouched\n");

			const stuckTrash = path.join(baseDir, `${WORKTREE_TRASH_PREFIX}stuck-perm`);
			const foreignSubdir = path.join(stuckTrash, "desktop-artifacts");
			await fsp.mkdir(foreignSubdir, { recursive: true });
			await fsp.writeFile(path.join(stuckTrash, "drainable-payload.bin"), "shrink me\n");
			await fsp.writeFile(path.join(foreignSubdir, "foreign.bin"), "owned by foreign user\n");
			await fsp.utimes(stuckTrash, oldTime, oldTime);

			const eacces = Object.assign(new Error("EACCES: permission denied, unlink foreign.bin"), { code: "EACCES" });
			const logs: Array<Record<string, unknown>> = [];
			const reports: Awaited<ReturnType<typeof pruneOrphanWorktrees>>[] = [];
			const loop = startWorktreeGcLoop({
				options: {
					baseDir,
					gracePeriodMs: 60_000,
					kernelSockPath: null,
					activeWorktrees: [],
					trashRemoveOptions: {
						maxDrainPasses: 2,
						baseDelayMs: 5,
						fsOps: {
							unlink: async (target) => {
								if (target.includes("desktop-artifacts")) throw eacces;
								await fsp.unlink(target);
							},
							rmdir: async (target) => {
								if (target.includes("desktop-artifacts")) throw eacces;
								await fsp.rmdir(target);
							},
						},
					},
				},
				intervalMs: 0,
				env: {},
				onReport: (r) => { reports.push(r); },
				log: (entry) => { logs.push(entry); },
			});
			try {
				await waitFor(() => reports.length > 0, 5_000, 20);
			} finally {
				loop.stop();
			}

			const reported = reports.at(-1)!;
			assert.equal(fs.existsSync(stuckTrash), true);
			assert.equal(fs.existsSync(path.join(stuckTrash, "drainable-payload.bin")), false);
			assert.ok(reported.errors.some((e) => e.path.endsWith(`${WORKTREE_TRASH_PREFIX}stuck-perm`) && /EACCES|permission/i.test(e.error)));
			const warnLog = logs.find((e) => e.event === "execd.worktree_gc" && e.level === "warn");
			assert.ok(warnLog);
			assert.ok(Number(warnLog.errors) >= 1);
			assert.ok(Array.isArray(warnLog.errorSamples) && warnLog.errorSamples.length >= 1);

			await fsp.mkdir(path.join(lockedBaseDir, "foreign-orphan-1"), { recursive: true });
			await fsp.chmod(lockedBaseDir, 0o555);
			const roBaseReport = await pruneOrphanWorktrees({
				baseDir: lockedBaseDir,
				gracePeriodMs: 0,
				kernelSockPath: null,
				activeWorktrees: [],
			});
			assert.equal(roBaseReport.pruned.length, 0);
			assert.ok(roBaseReport.errors.some((e) => e.path === fs.realpathSync(lockedBaseDir) && /not writable/i.test(e.error)));
		} finally {
			await fsp.chmod(lockedBaseDir, 0o700).catch(() => {});
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("pruneOrphanWorktrees surfaces deferDrain failures on linked worktrees without falsely reporting them pruned or blocking siblings", async () => {
		const tmp = await makeTempDir("leaf-gc-defer-fail-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		try {
			await initGitRepo(repoDir, { files: { "src/index.ts": "export const v = 1;\n" } });
			const driver = createWorktreeDriver("git", baseDir);
			const wtFail = await driver.create({
				sourceDir: repoDir,
				id: "wt-drain-stuck",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});
			const wtOk = await driver.create({
				sourceDir: repoDir,
				id: "wt-drain-clean",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});
			await fsp.writeFile(path.join(wtFail.worktreeDir, "stuck-marker.bin"), "locked\n");

			const eacces = Object.assign(new Error("EACCES: permission denied, unlink stuck-marker.bin"), { code: "EACCES" });
			const report = await pruneOrphanWorktrees({
				baseDir,
				gracePeriodMs: 0,
				kernelSockPath: null,
				activeWorktrees: [],
				now: Date.now() + 60_000,
				trashRemoveOptions: {
					maxDrainPasses: 2,
					baseDelayMs: 5,
					fsOps: {
						unlink: async (target) => {
							if (target.endsWith("stuck-marker.bin")) throw eacces;
							await fsp.unlink(target);
						},
					},
				},
			});

			assert.ok(!report.pruned.includes(wtFail.worktreeDir));
			assert.ok(report.errors.some((e) => e.path.includes(WORKTREE_TRASH_PREFIX) && /EACCES/.test(e.error)));
			assert.ok(report.pruned.includes(wtOk.worktreeDir));
			assert.equal(fs.existsSync(wtOk.worktreeDir), false);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("prunes a stale monorepo worktree exceeding 2,000 files when sampled entries + top-level/.git are stale", async () => {
		const tmp = await makeTempDir("leaf-gc-cap-");
		const baseDir = path.join(tmp, "worktrees");
		const largeWt = path.join(baseDir, "wt-large-over-cap");
		const smallStaleWt = path.join(baseDir, "wt-small-stale");

		try {
			await fsp.mkdir(path.join(largeWt, ".git"), { recursive: true });
			await fsp.mkdir(smallStaleWt, { recursive: true });

			const now = Date.now();
			const oldTime = new Date(now - 2 * 60 * 60 * 1000);
			await populateOldFiles(largeWt, 2010, "f", oldTime);
			for (const rel of ["HEAD", "index"]) {
				const p = path.join(largeWt, ".git", rel);
				await fsp.writeFile(p, "ref: refs/heads/main\n");
				await fsp.utimes(p, oldTime, oldTime);
			}
			await fsp.utimes(path.join(largeWt, ".git"), oldTime, oldTime);
			await fsp.utimes(largeWt, oldTime, oldTime);

			const staleFile = path.join(smallStaleWt, "old.txt");
			await fsp.writeFile(staleFile, "stale\n");
			await fsp.utimes(staleFile, oldTime, oldTime);
			await fsp.utimes(smallStaleWt, oldTime, oldTime);

			const report = await pruneOrphanWorktrees({
				baseDir,
				gracePeriodMs: 30 * 60 * 1000,
				kernelSockPath: null,
				activeWorktrees: [],
				now,
			});

			assert.equal(fs.existsSync(largeWt), false);
			assert.equal(fs.existsSync(smallStaleWt), false);
			assert.equal(report.pruned.length, 2);
			assert.equal(report.skippedRecent.length, 0);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("preserves a >2,000-file worktree when .git/index or .git/HEAD is recent, and prunes stale queued-subdir worktrees", async () => {
		const tmp = await makeTempDir("leaf-gc-cap-queue-");
		const baseDir = path.join(tmp, "worktrees");
		const staleQueuedWt = path.join(baseDir, "wt-queued-stale");
		const recentGitWt = path.join(baseDir, "wt-large-recent-git");

		try {
			const now = Date.now();
			const oldTime = new Date(now - 2 * 60 * 60 * 1000);
			const recentTime = new Date(now - 60 * 1000);

			const subDir = path.join(staleQueuedWt, "z-sub");
			await fsp.mkdir(subDir, { recursive: true });
			await populateOldFiles(staleQueuedWt, 1999, "a", oldTime);
			const deepFile = path.join(subDir, "deep.txt");
			await fsp.writeFile(deepFile, "deep\n");
			await fsp.utimes(deepFile, oldTime, oldTime);
			await fsp.utimes(subDir, oldTime, oldTime);
			await fsp.utimes(staleQueuedWt, oldTime, oldTime);

			await fsp.mkdir(path.join(recentGitWt, ".git"), { recursive: true });
			await populateOldFiles(recentGitWt, 2010, "b", oldTime);
			const headFile = path.join(recentGitWt, ".git", "HEAD");
			const indexFile = path.join(recentGitWt, ".git", "index");
			await fsp.writeFile(headFile, "ref: refs/heads/main\n");
			await fsp.writeFile(indexFile, "index-bytes");
			await fsp.utimes(headFile, oldTime, oldTime);
			await fsp.utimes(indexFile, recentTime, recentTime);
			await fsp.utimes(path.join(recentGitWt, ".git"), oldTime, oldTime);
			await fsp.utimes(recentGitWt, oldTime, oldTime);

			const report = await pruneOrphanWorktrees({
				baseDir,
				gracePeriodMs: 30 * 60 * 1000,
				kernelSockPath: null,
				activeWorktrees: [],
				now,
			});

			assert.equal(fs.existsSync(staleQueuedWt), false);
			assert.equal(report.pruned.length, 1);
			assert.equal(fs.existsSync(recentGitWt), true);
			assert.equal(report.skippedRecent.includes(fs.realpathSync(recentGitWt)), true);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("detached review protects both a just-archived branch and a directory-less orphan", async t => {
		const root = await makeTempDir("leaf-detached-gc-");
		t.after(() => fsp.rm(root, { recursive: true, force: true }));
		const sourceDir = path.join(root, "repo");
		const baseDir = path.join(root, "worktrees");
		await initGitRepo(sourceDir, { branch: "main" });
		const git = (...args: string[]) => gitAsync(sourceDir, args);
		const branch = "leaf/review/head";
		const orphan = "leaf/orphan/head";
		const driver = createWorktreeDriver("git", baseDir);
		const wt = await driver.create({ sourceDir, id: "review", branch });
		await gitAsync(wt.worktreeDir, ["commit", "--allow-empty", "-m", "unmerged"]);
		const tip = await git("rev-parse", branch);
		await git("branch", orphan, tip);
		await git("switch", "--detach", tip);
		await fsp.writeFile(path.join(wt.worktreeDir, "draft"), "wip");
		const prune = () => pruneOrphanWorktrees({
			baseDir, sourceDir, kernelSockPath: null, activeWorktrees: [], gracePeriodMs: 0,
		});
		const report = await prune();
		assert.deepEqual(report.errors, []);
		assert.equal(report.archived.length, 1);
		assert.ok(report.pruned.includes(wt.worktreeDir));
		assert.deepEqual(report.prunedBranches ?? [], []);
		for (const b of [branch, orphan]) assert.equal(await git("rev-parse", b), tip);
		await git("switch", "main");
		await git("merge", "--ff-only", branch);
		assert.deepEqual((await prune()).prunedBranches?.sort(), [branch, orphan].sort());
	});

	it("R84 #2: sweeps directory-less merged orphan leaf/* and legacy managed branches while strictly preserving unmerged, active, checked-out, and non-managed branches (direct + worktree.gc RPC + fail-closed recheck)", async t => {
		const tmp = await makeTempDir("leaf-r84-orphan-branch-gc-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		const execdSock = path.join(tmp, "execd.sock");
		await fsp.mkdir(repoDir, { recursive: true });
		await fsp.mkdir(baseDir, { recursive: true });
		await initGitRepo(repoDir);

		const git = (args: string[], cwd = repoDir) => execFile("git", args, { cwd });
		const branchExists = async (name: string): Promise<boolean> => {
			try {
				await git(["rev-parse", "--verify", `refs/heads/${name}`]);
				return true;
			} catch {
				return false;
			}
		};

		let execd: ReturnType<typeof createExecdDaemon> | null = null;
		let client: ReturnType<typeof createExecdClient> | null = null;
		try {
			// 1. Directory-less merged dead `leaf/*` worker branch -> MUST be pruned; non-`leaf/*` prefix -> NOT scanned by GC
			await git(["branch", "leaf/del-dead-merged/head"]);
			await git(["branch", "legacy/agent-legacy-merged"]);

			// 2. Directory-less unmerged dead worker branch -> MUST be preserved (ahead=1)
			await git(["checkout", "-b", "leaf/del-dead-unmerged/head"]);
			await fsp.writeFile(path.join(repoDir, "unmerged.txt"), "do not lose me\n");
			await git(["add", "unmerged.txt"]);
			await git(["commit", "-q", "-m", "feat: unmerged orphan commit"]);
			await git(["checkout", "-"]);

			// 3. Directory-less merged branch belonging to an active worker -> MUST be preserved
			await git(["branch", "leaf/del-active-worker/head"]);
			await git(["branch", "leaf/del-active-by-branch/head"]);

			// 4. Non-managed merged user branch -> MUST be preserved
			await git(["branch", "feature/user-merged"]);

			// 5. Checked-out merged managed branch in a live worktree -> MUST be preserved
			const driver = createWorktreeDriver("git", baseDir);
			const activeWt = await driver.create({
				sourceDir: repoDir,
				worktreeId: "del-checked-out",
				branch: "leaf/del-checked-out/head",
			});

			// A. Fail-closed recheck: if getSecondaryActiveWorktrees throws during orphan-branch recheck, delete 0 branches!
			let secondaryCalls = 0;
			const failClosedReport = await pruneOrphanWorktrees({
				baseDir,
				sourceDir: repoDir,
				kernelSockPath: null,
				activeWorktrees: [activeWt.worktreeDir],
				activeActorIds: ["del-active-worker"],
				activeBranches: ["leaf/del-active-by-branch/head"],
				getSecondaryActiveWorktrees: async () => {
					secondaryCalls += 1;
					if (secondaryCalls > 1) throw new Error("simulated live recheck failure");
					return [activeWt.worktreeDir];
				},
				gracePeriodMs: 0,
			});
			assert.equal(failClosedReport.prunedBranches, undefined);
			assert.equal(await branchExists("leaf/del-dead-merged/head"), true);
			assert.equal(await branchExists("legacy/agent-legacy-merged"), true);

			// B. Authoritative `worktree.gc` RPC over Unix socket sweeps ONLY directory-less merged orphan managed branches
			execd = createExecdDaemon({
				admissionOptions: IDLE_PSI_PATHS,
				socketPath: execdSock,
				worktreeGc: { baseDir, sourceDir: repoDir, kernelSockPath: (await startGcKernel(t)).kernelSock },
			});
			await execd.start();
			client = createExecdClient({ socketPath: execdSock });

			const rpcReport = await client.pruneWorktrees({
				activeWorktrees: [activeWt.worktreeDir],
				activeActorIds: ["del-active-worker"],
				activeBranches: ["leaf/del-active-by-branch/head"],
				sourceRepos: [repoDir],
				baseDir,
				minAgeMs: 0,
			});

			assert.ok(rpcReport.prunedBranches?.includes("leaf/del-dead-merged/head"));
			assert.ok(!rpcReport.prunedBranches?.includes("legacy/agent-legacy-merged"));
			assert.equal(await branchExists("leaf/del-dead-merged/head"), false);
			assert.equal(await branchExists("legacy/agent-legacy-merged"), true);

			// Safety invariants: unmerged, active-by-id, active-by-branch, checked-out, and non-managed MUST survive!
			assert.equal(await branchExists("leaf/del-dead-unmerged/head"), true, "unmerged branch MUST be preserved");
			assert.equal(await branchExists("leaf/del-active-worker/head"), true, "active actorId branch MUST be preserved");
			assert.equal(await branchExists("leaf/del-active-by-branch/head"), true, "active branch MUST be preserved");
			assert.equal(await branchExists("leaf/del-checked-out/head"), true, "checked-out branch MUST be preserved");
			assert.equal(await branchExists("feature/user-merged"), true, "non-managed branch MUST be preserved");

			// C. Even when no worktree baseDir exists on disk (realBaseDirs is empty), pruneOrphanWorktrees with sourceDir still sweeps!
			await git(["branch", "leaf/del-nodir-merged/head"]);
			const missingBaseDir = path.join(tmp, "nonexistent-wt-dir");
			const noDirReport = await pruneOrphanWorktrees({
				env: { LEAF_WORKTREE_BASE_DIR: missingBaseDir },
				sourceDir: repoDir,
				kernelSockPath: null,
				activeWorktrees: [activeWt.worktreeDir],
				activeActorIds: ["del-active-worker"],
				activeBranches: ["leaf/del-active-by-branch/head"],
				gracePeriodMs: 0,
			});
			assert.ok(noDirReport.prunedBranches?.includes("leaf/del-nodir-merged/head"));
			assert.equal(await branchExists("leaf/del-nodir-merged/head"), false);
			assert.equal(await branchExists("leaf/del-dead-unmerged/head"), true);
		} finally {
			await client?.close().catch(() => {});
			await execd?.close().catch(() => {});
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

// --- Consolidated from r2-execd-safety-fixes.test.ts ---
describe("R2-E Execd worktree GC safety fixes", () => {
	it("1. pruneOrphanWorktrees fails closed (prunes 0) when kernelSockPath is missing, unreachable, or no active source is provided", async () => {
		const tmp = await makeTempDir("leaf-gc-", process.platform === "win32" ? undefined : "/tmp");
		const baseDir = path.join(tmp, "worktrees");
		const staleDir = path.join(baseDir, "wt-stale-1");
		const staleFile = path.join(staleDir, "README.md");
		const missingSockPath = path.join(tmp, "does-not-exist.sock");
		const brokenSockPath = path.join(tmp, "not-a-socket.sock");

		try {
			await fsp.mkdir(staleDir, { recursive: true });
			await fsp.writeFile(staleFile, "keep me safe\n");
			const now = Date.now();
			const oldTime = new Date(now - 2 * 60 * 60 * 1000);
			await fsp.utimes(staleFile, oldTime, oldTime);
			await fsp.utimes(staleDir, oldTime, oldTime);

			// Case A: missing kernelSockPath -> fail closed
			const missingReport = await pruneOrphanWorktrees({
				baseDir,
				gracePeriodMs: 60_000,
				kernelSockPath: missingSockPath,
				now,
			});
			assert.equal(missingReport.pruned.length, 0, "missing kernel.sock must prune 0");
			assert.equal(missingReport.skippedReason, "kernel_unavailable");
			assert.equal(fs.existsSync(staleDir), true, "worktree must survive missing kernel.sock");

			// Case B: unreachable/non-socket kernelSockPath -> fail closed
			await fsp.writeFile(brokenSockPath, "not a unix socket!");
			const corruptReport = await pruneOrphanWorktrees({
				baseDir,
				gracePeriodMs: 60_000,
				kernelSockPath: brokenSockPath,
				now,
			});
			assert.equal(corruptReport.pruned.length, 0, "unreachable kernel.sock must prune 0");
			assert.equal(corruptReport.skippedReason, "kernel_rpc_error");
			assert.equal(fs.existsSync(staleDir), true, "worktree must survive unreachable kernel.sock");

			// Case C: neither kernelSockPath nor explicit activeWorktrees provided -> fail closed
			const noSourceReport = await pruneOrphanWorktrees({
				baseDir,
				env: {},
				gracePeriodMs: 60_000,
				now,
			});
			assert.equal(noSourceReport.pruned.length, 0, "no active source must prune 0");
			assert.ok(noSourceReport.skippedReason, "expected skippedReason when no active source is provided");
			assert.equal(fs.existsSync(staleDir), true, "worktree must survive when no active source is given");

			// Case D: stalled kernel socket that accepts connections but never replies -> times out and fails closed
			const stalledSockPath = path.join(tmp, "stalled-kernel.sock");
			const stalledSockets = new Set<net.Socket>();
			const stalledServer = net.createServer((s) => {
				stalledSockets.add(s);
				s.on("close", () => stalledSockets.delete(s));
			});
			await new Promise<void>((resolve) => stalledServer.listen(stalledSockPath, resolve));
			try {
				const t0 = Date.now();
				const stalledReport = await pruneOrphanWorktrees({
					baseDir,
					gracePeriodMs: 60_000,
					kernelSockPath: stalledSockPath,
					rpcTimeoutMs: 120,
					now,
				});
				assert.equal(stalledReport.pruned.length, 0, "stalled kernel RPC must prune 0");
				assert.equal(stalledReport.skippedReason, "kernel_rpc_error");
				assert.ok(Date.now() - t0 < 2_000, "stalled kernel RPC must time out promptly");
				assert.equal(fs.existsSync(staleDir), true, "worktree must survive stalled kernel RPC");
			} finally {
				for (const s of stalledSockets) s.destroy();
				await new Promise<void>((resolve) => stalledServer.close(() => resolve()));
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("2. pruneOrphanWorktrees preserves a worktree whose nested src/file.ts was modified recently even when top-level dir mtime is old", async () => {
		const tmp = await makeTempDir("leaf-r2-gc-mtime-");
		const baseDir = path.join(tmp, "worktrees");
		const activeNestedWt = path.join(baseDir, "wt-nested-recent");
		const nestedSrcDir = path.join(activeNestedWt, "src");
		const nestedFile = path.join(nestedSrcDir, "file.ts");
		const trulyStaleWt = path.join(baseDir, "wt-truly-stale");
		const trulyStaleFile = path.join(trulyStaleWt, "old.txt");

		try {
			await fsp.mkdir(nestedSrcDir, { recursive: true });
			await fsp.writeFile(nestedFile, "export const x = 1;\n");
			await fsp.mkdir(trulyStaleWt, { recursive: true });
			await fsp.writeFile(trulyStaleFile, "old\n");

			const now = Date.now();
			const oldTime = new Date(now - 2 * 60 * 60 * 1000);
			const recentTime = new Date(now - 5 * 1000);

			// Backdate top-level dir and src dir of activeNestedWt, but keep nestedFile recent
			await fsp.utimes(nestedFile, recentTime, recentTime);
			await fsp.utimes(nestedSrcDir, oldTime, oldTime);
			await fsp.utimes(activeNestedWt, oldTime, oldTime);

			// Backdate both file and dir of trulyStaleWt
			await fsp.utimes(trulyStaleFile, oldTime, oldTime);
			await fsp.utimes(trulyStaleWt, oldTime, oldTime);

			const report = await pruneOrphanWorktrees({
				baseDir,
				gracePeriodMs: 30 * 60 * 1000,
				kernelSockPath: null,
				activeWorktrees: [],
				now,
			});

			assert.equal(fs.existsSync(activeNestedWt), true, "worktree with recently modified nested file must be preserved");
			assert.equal(report.skippedRecent.includes(fs.realpathSync(activeNestedWt)), true);
			assert.equal(fs.existsSync(trulyStaleWt), false, "truly stale worktree must be pruned");
			assert.equal(report.pruned.length, 1);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	// --- Consolidated from r70-execd-pool-cap-and-gc.test.ts ---
	it("R70 #5: raises default orphan worktree GC throughput (128 per 10m) with bounded guardrails and env overrides", async () => {
		assert.equal(DEFAULT_WORKTREE_GC_MAX_PRUNE, 128);
		assert.equal(DEFAULT_WORKTREE_GC_INTERVAL_MS, 10 * 60 * 1000);
		assert.equal(resolveWorktreeGcIntervalMs(undefined, {}), 10 * 60 * 1000);
		assert.equal(resolveWorktreeGcIntervalMs(undefined, { LEAF_WORKTREE_GC_INTERVAL_MS: "120000" }), 120_000);

		assert.equal(resolveWorktreeGcMaxPrune(undefined, {}), 128);
		assert.equal(resolveWorktreeGcMaxPrune(undefined, { LEAF_WORKTREE_GC_MAX_PRUNE: "200" }), 200);
		assert.equal(resolveWorktreeGcMaxPrune(undefined, { LEAF_WORKTREE_GC_MAX_PRUNE: "999999" }), MAX_WORKTREE_GC_MAX_PRUNE);
		assert.equal(resolveWorktreeGcMaxPrune(undefined, { LEAF_WORKTREE_GC_MAX_PRUNE: "0" }), 128);
		assert.equal(resolveWorktreeGcMaxPrune(50, { LEAF_WORKTREE_GC_MAX_PRUNE: "200" }), 50);

		const tmpBase = await makeTempDir("leaf-r70-wt-gc-");
		try {
			const staleEpochSec = Math.floor((Date.now() - 2 * 60 * 60 * 1000) / 1000);
			// Create 40 stale orphan directories (exceeds legacy cap of 32).
			for (let i = 0; i < 40; i += 1) {
				const dir = path.join(tmpBase, `orphan-${String(i).padStart(2, "0")}`);
				fs.mkdirSync(dir);
				fs.writeFileSync(path.join(dir, "note.txt"), `orphan-${i}`);
				fs.utimesSync(path.join(dir, "note.txt"), staleEpochSec, staleEpochSec);
				fs.utimesSync(dir, staleEpochSec, staleEpochSec);
			}

			// Env guardrail respected when bounded lower (e.g. 10).
			const boundedReport = await pruneOrphanWorktrees({
				baseDir: tmpBase,
				activeWorktrees: [],
				kernelSockPath: null,
				env: { LEAF_WORKTREE_GC_MAX_PRUNE: "10" },
			});
			assert.equal(boundedReport.errors.length, 0);
			assert.equal(boundedReport.pruned.length, 10);

			// Remaining 30 + 10 new = 40 stale orphans pruned in a single default pass (proving cap > 32).
			for (let i = 40; i < 50; i += 1) {
				const dir = path.join(tmpBase, `orphan-${String(i).padStart(2, "0")}`);
				fs.mkdirSync(dir);
				fs.writeFileSync(path.join(dir, "note.txt"), `orphan-${i}`);
				fs.utimesSync(path.join(dir, "note.txt"), staleEpochSec, staleEpochSec);
				fs.utimesSync(dir, staleEpochSec, staleEpochSec);
			}
			const fullReport = await pruneOrphanWorktrees({
				baseDir: tmpBase,
				activeWorktrees: [],
				kernelSockPath: null,
				env: {},
			});
			assert.equal(fullReport.errors.length, 0);
			assert.equal(fullReport.pruned.length, 40, "default maxPrune (128) must prune >32 orphans in one pass");
		} finally {
			await fsp.rm(tmpBase, { recursive: true, force: true });
		}
	});
});
