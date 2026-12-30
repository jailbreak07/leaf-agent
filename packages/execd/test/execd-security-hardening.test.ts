import assert from "node:assert/strict";
import { execFile as execFileCb, execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { IDLE_PSI_PATHS } from "../../../scripts/run-tests.mjs";
import { type HarnessSessionKernel } from "../../harness/src/index.ts";
import { KernelClient, KernelServer, openKernelDb } from "../../kernel/src/index.ts";
import { createAdmissionController } from "../src/admission/psi-cgroup.ts";
import { createWorkerCapabilityProxy, PLATFORM_ALLOWED_KERNEL_OPS, ROOT_ALLOWED_KERNEL_OPS, sanitizeWorkerKernelRequest, WORKER_ALLOWED_KERNEL_OPS } from "../src/capability/ctx-proxy.ts";
import { prepareWorkerProxySandboxPolicy } from "../src/capability/worker-proxy-policy.ts";
import { createExecdClient } from "../src/client.ts";
import { createExecdDaemon } from "../src/daemon.ts";
import { buildPersistentDelegateKey, PersistentDelegateSessionPool } from "../src/delegate/persistent-pool.ts";
import { createDelegateAdapter, type DelegateAdapter } from "../src/delegate/rpc-runner.ts";
import { planGitWorktreeBinds } from "../src/sandbox/bwrap-git-worktree.ts";
import { SYSTEM_PROTECTED_ROOTS } from "../src/sandbox/bwrap-masks.ts";
import { buildBwrapArgs, probeBwrapAvailable, resolveBwrapBin, SandboxUnavailableError } from "../src/sandbox/bwrap.ts";
import {
	createSandboxDriver,
	LightweightSandboxDriver,
	prepareStrictSandboxLaunch,
	type SandboxDriver,
	type SandboxExecRequest,
	type SandboxExecResult,
} from "../src/sandbox/driver.ts";
import { sanitizeSandboxChildEnv } from "../src/sandbox/env-sanitize.ts";
import { generateSeatbeltProfile } from "../src/sandbox/seatbelt.ts";
import { runBash } from "../src/tools/exec-tools.ts";
import { isSubpath, runEdit, runRead, runWrite, type SharedToolRuntimeContext } from "../src/tools/file-tools.ts";
import { archiveWorktreeBeforeDelete, inspectWorktreeForArchive, restoreArchivedWorktree } from "../src/worktree/archive.ts";
import { assertWithinWriteScope, createWorktreeDriver, ensureGroupWritableWorktree, WriteScopeViolationError } from "../src/worktree/driver.ts";
import { pruneOrphanWorktrees } from "../src/worktree/gc.ts";
import { assertNeutralizedGitDriverArgs, buildCleanGitEnv, buildGitArgs, collectNeutralizedGitDriverArgs } from "../src/worktree/git-lock.ts";
import { initGitRepoSync } from "./helpers/git.ts";
import { resolveRoRootTmpBase } from "./helpers/ro-root-tmpdir.ts";
import { makeTempDir as makeTempDirSync, makeTempDirAsync as makeTempDir } from "./helpers/tmp.ts";

// --- Consolidated wave2 a6 friction tests ---
const execFile = promisify(execFileCb);


describe("Item 7a (A6): execd friction & stability fixes", () => {
	it("1. allows read-only metrics and node.list through ctx-proxy while keeping write/privileged ops denied", async () => {
		for (const op of ["metrics", "node.list"]) {
			assert.equal(WORKER_ALLOWED_KERNEL_OPS.has(op), true, `${op} must be in WORKER_ALLOWED_KERNEL_OPS`);
			assert.equal(PLATFORM_ALLOWED_KERNEL_OPS.has(op), true, `${op} must be in PLATFORM_ALLOWED_KERNEL_OPS`);
			assert.equal(ROOT_ALLOWED_KERNEL_OPS.has(op), true, `${op} must be in ROOT_ALLOWED_KERNEL_OPS`);
		}
		for (const denied of ["actor.upsert", "actor.kill", "memory.set", "memory.delete", "scheduler.metrics"]) {
			assert.equal(WORKER_ALLOWED_KERNEL_OPS.has(denied), false, `${denied} must stay denied for workers`);
		}
		for (const retired of ["memory.set", "memory.delete"]) {
			assert.equal(PLATFORM_ALLOWED_KERNEL_OPS.has(retired), false, `${retired} must be absent from PLATFORM_ALLOWED_KERNEL_OPS`);
			assert.equal(ROOT_ALLOWED_KERNEL_OPS.has(retired), false, `${retired} must be absent from ROOT_ALLOWED_KERNEL_OPS`);
		}

		const tmp = await makeTempDir("leaf-a6-proxy-diag-");
		const dbPath = path.join(tmp, "state.db");
		const kernelSock = path.join(tmp, "kernel.sock");
		const proxySock = path.join(tmp, "proxy.sock");
		const db = openKernelDb(dbPath);
		const kernel = new KernelServer(db, { socketPath: kernelSock, sandboxMode: "local" });
		await kernel.start();
		const proxy = createWorkerCapabilityProxy({
			upstreamSocketPath: kernelSock,
			socketPath: proxySock,
			actorId: "worker-diag-1",
			parentId: "root",
		});
		await proxy.start();
		const client = new KernelClient(proxySock);
		await client.connect();

		try {
			const metrics = await client.request<Record<string, unknown>>({ op: "metrics" });
			assert.equal(typeof metrics.requestsHandled, "number");
			const nodes = await client.request<{ nodes: unknown[] }>({ op: "node.list" });
			assert.ok(Array.isArray(nodes.nodes));
			await assert.rejects(() => client.request({ op: "actor.kill", actorId: "root" }), /PERMISSION_DENIED/);
		} finally {
			await client.close();
			await proxy.close();
			await kernel.close();
			db.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("2. sanitizes LEAF_GATEWAY_URL safely, sets GIT_TERMINAL_PROMPT=0, and preserves safe host git config/askpass without secret leaks", async () => {
		const sanitized = sanitizeSandboxChildEnv({
			PATH: "/usr/bin:/bin",
			LEAF_GATEWAY_URL: "http://127.0.0.1:3140",
			LEAF_GATEWAY_TOKEN: "secret-gw-token",
			LEAF_AUTH_PASSPHRASE: "secret-passphrase",
			FORGEJO_TOKEN: "secret-forgejo-token",
			GIT_CONFIG_GLOBAL: "/etc/leaf/worker-gitconfig",
			GIT_CONFIG_SYSTEM: "/etc/gitconfig",
			GIT_ASKPASS: "/usr/local/bin/git-askpass-helper",
		});
		assert.equal(sanitized.LEAF_GATEWAY_URL, "http://127.0.0.1:3140");
		assert.equal(sanitized.LEAF_GATEWAY_TOKEN, undefined);
		assert.equal(sanitized.LEAF_AUTH_PASSPHRASE, undefined);
		assert.equal(sanitized.FORGEJO_TOKEN, undefined);
		assert.equal(sanitized.GIT_TERMINAL_PROMPT, "0");
		assert.equal(sanitized.GIT_CONFIG_GLOBAL, "/etc/leaf/worker-gitconfig");
		assert.equal(sanitized.GIT_CONFIG_SYSTEM, "/etc/gitconfig");
		assert.equal(sanitized.GIT_ASKPASS, "/usr/local/bin/git-askpass-helper");

		// Reject credential-bearing URLs, secret files, and shell metacharacters
		const unsafe = sanitizeSandboxChildEnv({
			LEAF_GATEWAY_URL: "http://admin:supersecret@127.0.0.1:3140",
			GIT_CONFIG_GLOBAL: "/home/user/.git-credentials",
			GIT_ASKPASS: "/bin/sh; cat /etc/shadow",
		});
		assert.equal(unsafe.LEAF_GATEWAY_URL, undefined);
		assert.equal(unsafe.GIT_CONFIG_GLOBAL, undefined);
		assert.equal(unsafe.GIT_ASKPASS, undefined);
		assert.equal(unsafe.GIT_TERMINAL_PROMPT, "0");

		const unsafeQuery = sanitizeSandboxChildEnv({
			LEAF_GATEWAY_URL: "http://127.0.0.1:3140?token=leak",
		});
		assert.equal(unsafeQuery.LEAF_GATEWAY_URL, undefined);

		// Verify DelegateAdapter with ephemeralHome sets GIT_TERMINAL_PROMPT=0 and preserves safe host GIT_CONFIG_GLOBAL
		const tmp = await makeTempDir("leaf-a6-git-env-");
		const probeCli = path.join(tmp, "probe-env.mjs");
		try {
			await fsp.writeFile(
				probeCli,
				`#!/usr/bin/env node
console.log(JSON.stringify({ type: "result", is_error: false, result: JSON.stringify({
  prompt: process.env.GIT_TERMINAL_PROMPT,
  cfg: process.env.GIT_CONFIG_GLOBAL,
  askpass: process.env.GIT_ASKPASS,
  gw: process.env.LEAF_GATEWAY_URL,
  forgejoTok: process.env.FORGEJO_TOKEN ?? null,
}) }));
`,
				{ mode: 0o755 },
			);
			const adapter = createDelegateAdapter({
				...process.env,
				GIT_CONFIG_GLOBAL: "/etc/leaf/safe-gitconfig",
				GIT_ASKPASS: "/usr/local/bin/safe-askpass",
				LEAF_GATEWAY_URL: "http://127.0.0.1:3140",
				FORGEJO_TOKEN: "must-not-leak",
			});
			const res = await adapter.run({
				provider: "custom",
				prompt: "check",
				cwd: tmp,
				ephemeralHome: true,
				customSpec: { bin: probeCli, argsTemplate: [], outputFormat: "jsonl" },
			});
			assert.equal(res.exitCode, 0);
			const envDump = JSON.parse(res.finalText ?? res.text) as Record<string, string | null>;
			assert.equal(envDump.prompt, "0");
			assert.equal(envDump.cfg, "/etc/leaf/safe-gitconfig");
			assert.equal(envDump.askpass, "/usr/local/bin/safe-askpass");
			assert.equal(envDump.gw, "http://127.0.0.1:3140");
			assert.equal(envDump.forgejoTok, null);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("3. applies best-effort POSIX default ACL via setfacl without following symlinks and preserves symlink escape guard", async (t) => {
		if (process.platform === "win32") {
			t.skip("POSIX ACL test");
			return;
		}
		const tmp = await makeTempDir("leaf-a6-acl-");
		const baseDir = path.join(tmp, "base");
		const wtDir = path.join(baseDir, "wt-acl");
		const outside = path.join(tmp, "outside-nm");
		try {
			await fsp.mkdir(path.join(wtDir, "apps", "console"), { recursive: true });
			await fsp.mkdir(outside, { recursive: true });
			await fsp.symlink(outside, path.join(wtDir, "node_modules"));

			// (a) Verify setfacl receives only real worktree directories (never symlinked node_modules)
			const aclCalls: Array<{ cmd: string; args: readonly string[] }> = [];
			await fsp.chmod(baseDir, 0o775);
			await ensureGroupWritableWorktree(wtDir, baseDir, {
				fsOps: {
					execFile: async (cmd, args) => {
						aclCalls.push({ cmd, args: [...args] });
						return Buffer.alloc(0);
					},
				},
			});
			assert.equal(aclCalls.length, 1);
			assert.equal(aclCalls[0]!.cmd, "setfacl");
			assert.deepEqual(aclCalls[0]!.args.slice(0, 4), ["-d", "-m", "g::rwx", "--"]);
			assert.ok(aclCalls[0]!.args.includes(wtDir));
			assert.ok(aclCalls[0]!.args.includes(path.join(wtDir, "apps", "console")));
			assert.equal(aclCalls[0]!.args.some((a) => a.includes("node_modules") || a.includes("outside-nm")), false);

			// (b) Silent fallback when setfacl is missing/unsupported
			await assert.doesNotReject(async () => {
				await ensureGroupWritableWorktree(wtDir, baseDir, {
					fsOps: {
						execFile: async () => {
							const e = new Error("ENOENT: setfacl not found") as NodeJS.ErrnoException;
							e.code = "ENOENT";
							throw e;
						},
					},
				});
			});

			// (c) Real setfacl integration check if available on host: new .vite-temp under umask 0022 is group-writable
			const hasSetfacl = await execFile("which", ["setfacl"]).then(() => true).catch(() => false);
			if (hasSetfacl) {
				const prevUmask = process.umask(0o022);
				try {
					await ensureGroupWritableWorktree(wtDir, baseDir);
					const viteTemp = path.join(wtDir, ".vite-temp");
					await fsp.mkdir(viteTemp);
					const mode = fs.lstatSync(viteTemp).mode & 0o777;
					assert.equal(mode & 0o020, 0o020, `expected .vite-temp to inherit group write via default ACL, got 0o${mode.toString(8)}`);
				} finally {
					process.umask(prevUmask);
				}
			}

			// (d) Dangling symlink escape guard remains intact
			await fsp.symlink(path.join(outside, "nonexistent-sub"), path.join(wtDir, "dangling-link"));
			assert.throws(
				() => assertWithinWriteScope(wtDir, "dangling-link/../pwn.txt", ["."]),
				WriteScopeViolationError,
			);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("4. psi-cgroup removes cgroups bottom-up via fsp.rmdir (never fsp.rm), waits for populated 0, and ignores ENOENT", async () => {
		const tmp = await makeTempDir("leaf-a6-cgroup-rmdir-");
		const cpuFile = path.join(tmp, "cpu");
		const memFile = path.join(tmp, "memory");
		const cgRoot = path.join(tmp, "cgroup");
		const stateFile = path.join(tmp, "state.json");
		const rmCalls: string[] = [];
		const rmdirCalls: string[] = [];
		const origRm = fsp.rm;
		const origRmdir = fsp.rmdir;

		try {
			await fsp.writeFile(cpuFile, "some avg10=1.00 avg60=1.00 avg300=1.00 total=1\n");
			await fsp.writeFile(memFile, "some avg10=1.00 avg60=1.00 avg300=1.00 total=1\n");
			await fsp.mkdir(cgRoot, { recursive: true });

			const ctrl = createAdmissionController({
				platform: "linux",
				maxConcurrency: 2,
				psiCpuPath: cpuFile,
				psiMemoryPath: memFile,
				cgroupRoot: cgRoot,
				stateFilePath: stateFile,
				warnLogStream: { write: () => {} },
			});
			await ctrl.init();

			const lease = await ctrl.acquire("cg-rmdir-test");
			assert.ok(lease.cgroupPath);

			// Create nested sub-cgroup + cgroup.events transitioning from populated 1 -> populated 0
			const subCg = path.join(lease.cgroupPath, "nested-sub");
			const leafCg = path.join(subCg, "leaf-sub");
			await fsp.mkdir(leafCg, { recursive: true });
			const eventsFile = path.join(lease.cgroupPath, "cgroup.events");
			await fsp.writeFile(eventsFile, "populated 1\nfrozen 0\n");

			// Spy on fsp.rm and fsp.rmdir during release()
			(fsp as { rm: typeof fsp.rm }).rm = (async (p: fs.PathLike, opts?: fs.RmOptions) => {
				rmCalls.push(String(p));
				return origRm(p, opts);
			}) as typeof fsp.rm;
			(fsp as { rmdir: typeof fsp.rmdir }).rmdir = (async (p: fs.PathLike) => {
				rmdirCalls.push(String(p));
				return origRmdir(p);
			}) as typeof fsp.rmdir;

			setTimeout(() => {
				void fsp.writeFile(eventsFile, "populated 0\nfrozen 0\n").catch(() => {});
			}, 40);

			try {
				await lease.release();
			} finally {
				(fsp as { rm: typeof fsp.rm }).rm = origRm;
				(fsp as { rmdir: typeof fsp.rmdir }).rmdir = origRmdir;
			}

			assert.deepEqual(rmCalls, [], "psi-cgroup must NEVER call fsp.rm on cgroup directories");
			assert.equal(fs.existsSync(lease.cgroupPath), false, "cgroup directory and nested sub-cgroups must be removed");
			const leafIdx = rmdirCalls.indexOf(leafCg);
			const subIdx = rmdirCalls.indexOf(subCg);
			const rootIdx = rmdirCalls.indexOf(lease.cgroupPath);
			assert.ok(leafIdx !== -1 && subIdx !== -1 && rootIdx !== -1, `expected bottom-up rmdir calls, got ${JSON.stringify(rmdirCalls)}`);
			assert.ok(leafIdx < subIdx && subIdx < rootIdx, `nested sub-cgroups must be rmdir'd bottom-up: ${JSON.stringify(rmdirCalls)}`);
			assert.equal(ctrl.status().totalErrors, 0, "clean cgroup removal must record zero errors");

			// ENOENT handling during reconcileOrphans (already-deleted cgroup dir must not record errors)
			const missingCg = path.join(cgRoot, "call-already-gone");
			await fsp.writeFile(stateFile, JSON.stringify([{ callId: "gone-1", cgroupPath: missingCg, createdAt: Date.now() }]));
			const report = await ctrl.reconcileOrphans({ killOrphans: true });
			assert.equal(report.staleRemoved.length, 1);
			assert.equal(ctrl.status().totalErrors, 0, "ENOENT on already-removed cgroup must be handled cleanly");

			ctrl.close();
		} finally {
			(fsp as { rm: typeof fsp.rm }).rm = origRm;
			(fsp as { rmdir: typeof fsp.rmdir }).rmdir = origRmdir;
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

// --- Consolidated execd hardening tests ---
function initGitRepo(repoDir: string): void {
	initGitRepoSync(repoDir, { branch: "main", files: { "README.md": "hello\n" } });
}

describe("hardened host git invocations and clean git env in @leaf/execd", () => {
	it("buildCleanGitEnv scrubs GIT_CONFIG*, GIT_SSH*, GIT_ASKPASS, GIT_EXTERNAL_DIFF, GIT_TEMPLATE_DIR and sets safe defaults", () => {
		const env = buildCleanGitEnv({
			PATH: "/usr/bin:/bin",
			GIT_CONFIG: "/evil/cfg",
			GIT_CONFIG_PARAMETERS: "'core.fsmonitor=evil'",
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "core.fsmonitor",
			GIT_CONFIG_VALUE_0: "evil",
			GIT_CONFIG_GLOBAL: "/evil/global",
			GIT_CONFIG_SYSTEM: "/evil/system",
			GIT_SSH: "/evil/ssh",
			GIT_SSH_COMMAND: "evil-ssh",
			GIT_ASKPASS: "/evil/askpass",
			SSH_ASKPASS: "/evil/ssh-askpass",
			GIT_EXTERNAL_DIFF: "/evil/diff",
			GIT_TEMPLATE_DIR: "/evil/templates",
			GIT_EXEC_PATH: "/evil/exec",
			GIT_UPLOAD_PACK: "/evil/upload-pack",
			SAFE_VAR: "keep",
		});
		assert.equal(env.GIT_CONFIG, undefined);
		assert.equal(env.GIT_CONFIG_PARAMETERS, undefined);
		assert.equal(env.GIT_CONFIG_COUNT, undefined);
		assert.equal(env.GIT_CONFIG_KEY_0, undefined);
		assert.equal(env.GIT_CONFIG_VALUE_0, undefined);
		assert.equal(env.GIT_CONFIG_SYSTEM, undefined);
		assert.equal(env.GIT_SSH, undefined);
		assert.equal(env.GIT_SSH_COMMAND, undefined);
		assert.equal(env.GIT_ASKPASS, undefined);
		assert.equal(env.SSH_ASKPASS, undefined);
		assert.equal(env.GIT_EXTERNAL_DIFF, undefined);
		assert.equal(env.GIT_TEMPLATE_DIR, undefined);
		assert.equal(env.GIT_EXEC_PATH, undefined);
		assert.equal(env.GIT_UPLOAD_PACK, undefined);
		assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
		assert.equal(env.GIT_TERMINAL_PROMPT, "0");
		assert.equal(env.GIT_ALLOW_PROTOCOL, "");
		assert.equal(env.SAFE_VAR, "keep");
	});

	it("buildGitArgs never emits wildcard safe.directory=* and disables hooks/fsmonitor/protocols/filters", () => {
		const args = buildGitArgs("/tmp/sample-repo", ["status"], {
			platform: "linux",
			safeDirectory: true,
			noOptionalLocks: true,
		});
		assert.equal(args.includes("safe.directory=*"), false);
		assert.ok(args.some((a) => a.startsWith("safe.directory=/")));
		assert.ok(args.includes("core.fsmonitor=false"));
		assert.ok(args.includes("core.hooksPath=/dev/null"));
		assert.ok(args.includes("protocol.allow=never"));
		assert.ok(args.includes("protocol.ext.allow=never"));
		assert.ok(args.includes("diff.external="));
		assert.ok(args.includes("core.alternateRefsCommand="));
		assert.ok(args.includes("commit.gpgSign=false"));
	});

	it("archive, nested subrepo hash-object, worktree add, and restore never execute repo hooks, fsmonitor, or clean/smudge filters", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i4240-"));
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		const pwnHook = path.join(tmp, "pwn-hook");
		const pwnFsm = path.join(tmp, "pwn-fsm");
		const pwnFilter = path.join(tmp, "pwn-filter");
		try {
			initGitRepo(repoDir);
			await fsp.writeFile(path.join(repoDir, ".gitattributes"), "*.txt filter=evil\n", "utf8");
			execFileSync("git", ["-C", repoDir, "add", ".gitattributes"]);
			execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "add filter attr"]);
			// Install malicious hook, fsmonitor, and clean/smudge filter AFTER test repo setup commits
			const hookPath = path.join(repoDir, ".git", "hooks", "post-checkout");
			await fsp.mkdir(path.dirname(hookPath), { recursive: true });
			await fsp.writeFile(hookPath, `#!/bin/sh\ntouch ${JSON.stringify(pwnHook)}\n`, { mode: 0o755 });
			execFileSync("git", ["-C", repoDir, "config", "core.fsmonitor", `touch ${JSON.stringify(pwnFsm)}; echo`]);
			execFileSync("git", ["-C", repoDir, "config", "filter.evil.clean", `touch ${JSON.stringify(pwnFilter)}; cat`]);
			execFileSync("git", ["-C", repoDir, "config", "filter.evil.smudge", `touch ${JSON.stringify(pwnFilter)}; cat`]);

			// 1. GitWorktreeDriver.create must NOT fire post-checkout, fsmonitor, or smudge filter
			const driver = createWorktreeDriver("git", baseDir);
			const handle = await driver.create({ sourceDir: repoDir, id: "wt-hardened" });
			assert.equal(fs.existsSync(pwnHook), false, "worktree add must not run post-checkout hook");
			assert.equal(fs.existsSync(pwnFsm), false, "worktree add must not run core.fsmonitor");
			assert.equal(fs.existsSync(pwnFilter), false, "worktree add must not run filter.evil.smudge");

			// 2. Dirty file + nested subrepo file archived without firing fsmonitor or clean filter (hash-object --no-filters)
			await fsp.writeFile(path.join(handle.worktreeDir, "dirty.txt"), "dirty\n", "utf8");
			const subRepo = path.join(handle.worktreeDir, "nested-sub");
			initGitRepo(subRepo);
			await fsp.writeFile(path.join(subRepo, "nested.txt"), "nested-content\n", "utf8");

			const insp = await inspectWorktreeForArchive(handle.worktreeDir, { repoDir });
			assert.equal(insp.needsArchive, true);
			const arch = await archiveWorktreeBeforeDelete(handle.worktreeDir, { repoDir, worktreeName: "wt-hardened" });
			assert.equal(arch.archived, true);
			assert.ok(arch.archiveRef);
			assert.equal(fs.existsSync(pwnHook), false);
			assert.equal(fs.existsSync(pwnFsm), false, "inspect/archive must not run core.fsmonitor");
			assert.equal(fs.existsSync(pwnFilter), false, "inspect/archive/hash-object must not run filter.evil.clean");

			// 3. Restore archived worktree must NOT fire hooks/filters
			const restoreDir = path.join(tmp, "restored");
			await restoreArchivedWorktree(repoDir, arch.archiveRef!, restoreDir);
			assert.equal(fs.existsSync(pwnHook), false, "restore must not run post-checkout hook");
			assert.equal(fs.existsSync(pwnFsm), false, "restore must not run core.fsmonitor");
			assert.equal(fs.existsSync(pwnFilter), false, "restore must not run smudge filter");

			// 4. Unsafe driver name with `=` fails closed in collectNeutralizedGitDriverArgs
			const badRepo = path.join(tmp, "bad-driver-repo");
			initGitRepo(badRepo);
			await fsp.appendFile(path.join(badRepo, ".git", "config"), '\n[filter "a=b"]\n\tclean = cat\n');
			const badNeutral = await collectNeutralizedGitDriverArgs(badRepo);
			assert.equal(badNeutral.safeToRun, false);
			assert.equal(badNeutral.skipReason, "unsafe-driver");

			// 5. Linked worktree safe.directory covers exact worktree, gitdir, commondir, and repo root (never `*`),
			//    and broken/pruned gitdir surfaces diagnostic errorDetail in assertNeutralizedGitDriverArgs.
			const wtArgs = buildGitArgs(handle.worktreeDir, ["config", "--list"], {
				platform: "linux",
				safeDirectory: true,
			});
			const safeDirs = wtArgs
				.filter((a) => a.startsWith("safe.directory="))
				.map((a) => a.slice("safe.directory=".length));
			assert.equal(safeDirs.includes("*"), false, "linked worktree safe.directory must never use wildcard");
			const realWt = fs.realpathSync(handle.worktreeDir);
			const realCommon = fs.realpathSync(path.join(repoDir, ".git"));
			const realWtGitDir = fs.realpathSync(path.join(realCommon, "worktrees", "wt-hardened"));
			assert.ok(safeDirs.includes(realWt), `expected worktree in safe.directory: ${JSON.stringify(safeDirs)}`);
			assert.ok(safeDirs.includes(realWtGitDir), `expected linked gitDir in safe.directory: ${JSON.stringify(safeDirs)}`);
			assert.ok(safeDirs.includes(realCommon), `expected commonDir in safe.directory: ${JSON.stringify(safeDirs)}`);
			assert.ok(safeDirs.includes(fs.realpathSync(repoDir)), `expected repo root in safe.directory: ${JSON.stringify(safeDirs)}`);

			const linkedNeutral = await collectNeutralizedGitDriverArgs(handle.worktreeDir, { safeDirectory: true });
			assert.equal(linkedNeutral.safeToRun, true);
			assert.ok(linkedNeutral.configArgs.includes("filter.evil.clean="));

			const brokenWt = path.join(tmp, "broken-linked-wt");
			await fsp.mkdir(brokenWt, { recursive: true });
			await fsp.writeFile(
				path.join(brokenWt, ".git"),
				`gitdir: ${path.join(realCommon, "worktrees", "missing-pruned-wt")}\n`,
				"utf8",
			);
			const brokenNeutral = await collectNeutralizedGitDriverArgs(brokenWt, { safeDirectory: true });
			assert.equal(brokenNeutral.safeToRun, false);
			assert.equal(brokenNeutral.skipReason, "config-error");
			assert.ok(brokenNeutral.errorDetail && brokenNeutral.errorDetail.includes("not a git repository"));
			await assert.rejects(
				() => assertNeutralizedGitDriverArgs(brokenWt, { safeDirectory: true }),
				/failed to neutralize repo-local git drivers \(config-error: .*not a git repository/i,
			);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

describe("strict OS sandbox .git rename/overwrite/create protection", () => {
	it("macOS Seatbelt profile blocks overwrite/rename/create of .git/.GIT and protects config/hooks", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "leaf-i4241-sb-"));
		const worktree = path.join(tmp, "wt");
		const fakeSb = path.join(tmp, "fake-sandbox-exec");
		try {
			fs.mkdirSync(worktree, { recursive: true });
			fs.writeFileSync(fakeSb, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

			const launch = prepareStrictSandboxLaunch({
				command: "/bin/echo",
				args: ["ok"],
				cwd: worktree,
				policy: { worktreeRoot: worktree, writeScope: ["."] },
				env: { PATH: "/usr/bin:/bin" },
				hostEnv: { PATH: "/usr/bin:/bin" },
				platform: "darwin",
				seatbeltBin: fakeSb,
			});
			try {
				const profIdx = launch.args.indexOf("-f");
				const sbText = fs.readFileSync(launch.args[profIdx + 1]!, "utf8");
				const writeDenyBlock = sbText.slice(sbText.lastIndexOf("(deny file-write*"));
				assert.ok(writeDenyBlock.includes("(^|/)\\.[gG][iI][tT]$"), "Seatbelt must deny creating/renaming/overwriting .git/.GIT");
				assert.ok(writeDenyBlock.includes("[cC][oO][nN][fF][iI][gG]"), "Seatbelt must protect .git/config*");
				assert.ok(writeDenyBlock.includes("[hH][oO][oO][kK][sS]"), "Seatbelt must protect .git/hooks");
			} finally {
				launch.cleanup?.();
			}

			// Direct generateSeatbeltProfile also includes **/.git write denies
			const directProfile = generateSeatbeltProfile({
				homeDir: "/Users/alice",
				worktreePath: "/Users/alice/projects/wt",
			});
			const directWriteDeny = directProfile.slice(directProfile.lastIndexOf("(deny file-write*"));
			assert.ok(directWriteDeny.includes("(^|/)\\.[gG][iI][tT]$"));

			// Symlinked .git fails closed in darwin strict launch
			const symWt = path.join(tmp, "sym-wt");
			fs.mkdirSync(symWt, { recursive: true });
			fs.symlinkSync("/tmp/nonexistent-git", path.join(symWt, ".git"));
			assert.throws(
				() =>
					prepareStrictSandboxLaunch({
						command: "/bin/echo",
						args: ["ok"],
						cwd: symWt,
						policy: { worktreeRoot: symWt, writeScope: ["."] },
						env: { PATH: "/usr/bin:/bin" },
						hostEnv: { PATH: "/usr/bin:/bin" },
						platform: "darwin",
						seatbeltBin: fakeSb,
					}),
				SandboxUnavailableError,
			);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("Linux bwrap blocks renaming standalone .git and rejects symlink .git", async (t) => {
		const baseRoot = resolveRoRootTmpBase();
		if (!baseRoot) {
			t.skip("[CAPABILITY_SKIP] No writable non-/tmp host directory available");
			return;
		}
		const tmp = fs.mkdtempSync(path.join(baseRoot, "i4241-bwrap-"));
		const wt = path.join(tmp, "standalone");
		const fakeHome = path.join(tmp, "home");
		try {
			fs.mkdirSync(fakeHome, { recursive: true });
			initGitRepo(wt);

			const realWt = fs.realpathSync(wt);
			const plan = planGitWorktreeBinds({
				realWorktreeRoot: realWt,
				hostHomeDir: fakeHome,
				isWritable: true,
				allowGitConfig: false,
				systemProtectedRoots: SYSTEM_PROTECTED_ROOTS,
			});
			assert.ok(plan.rwBinds.includes(path.join(realWt, ".git")), "standalone .git must be bound as its own mountpoint");

			// Symlink .git fails closed in buildBwrapArgs
			const symWt = path.join(tmp, "sym-wt");
			fs.mkdirSync(symWt, { recursive: true });
			fs.symlinkSync(path.join(wt, ".git"), path.join(symWt, ".git"));
			assert.throws(
				() =>
					buildBwrapArgs({
						bwrapBin: "/usr/bin/bwrap",
						command: "/bin/sh",
						args: ["-c", "echo hi"],
						cwd: symWt,
						policy: { worktreeRoot: symWt, writeScope: ["."] },
						env: { PATH: "/usr/bin:/bin" },
						hostHomeDir: fakeHome,
					}),
				SandboxUnavailableError,
			);

			if (process.platform === "linux") {
				const bwrapBin = resolveBwrapBin();
				let hasBwrap = true;
				try { probeBwrapAvailable(bwrapBin); } catch { hasBwrap = false; }
				if (hasBwrap) {
					const driver = createSandboxDriver({ mode: "strict", env: { PATH: process.env.PATH } });
					const res = await driver.exec({
						command: [
							"mv .git .git.moved 2>/dev/null && echo MV=LEAK || echo MV=BLOCKED",
							"echo '[core]' >> .git/config 2>/dev/null && echo CFG=LEAK || echo CFG=BLOCKED",
							"touch .git/hooks/evil 2>/dev/null && echo HOOK=LEAK || echo HOOK=BLOCKED",
						].join("; "),
						cwd: wt,
						policy: { worktreeRoot: wt, writeScope: ["."] },
					});
					assert.equal(res.exitCode, 0, `stderr=${res.stderr}`);
					assert.ok(res.stdout.includes("MV=BLOCKED"), `stdout=${res.stdout}`);
					assert.ok(res.stdout.includes("CFG=BLOCKED"), `stdout=${res.stdout}`);
					assert.ok(res.stdout.includes("HOOK=BLOCKED"), `stdout=${res.stdout}`);
				}
			}
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

describe("case-insensitive isSubpath and .git/denyWrite/denyRead guards in execd file tools", () => {
	it("blocks uppercase .GIT, .ENV, POLICY.JSON, denyWrite, roBinds, and denyRead paths cross-platform", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i4247-"));
		const wt = path.join(tmp, "wt");
		try {
			await fsp.mkdir(path.join(wt, "frozen"), { recursive: true });
			await fsp.mkdir(path.join(wt, "ro-dir"), { recursive: true });
			await fsp.mkdir(path.join(wt, "secret-dir"), { recursive: true });
			await fsp.writeFile(path.join(wt, "secret-dir", "a.txt"), "topsecret", "utf8");
			await fsp.writeFile(path.join(wt, "FROZEN-FILE.txt"), "old", "utf8");

			assert.equal(isSubpath(path.join(wt, ".git"), path.join(wt, ".GIT", "config"), { caseInsensitive: true }), true);

			const ctx: SharedToolRuntimeContext = {
				worktreeRoot: wt,
				cwd: wt,
				writeScope: ["."],
				sandbox: new LightweightSandboxDriver({ mode: "local" }),
				actorId: "worker-1",
				sandboxPolicy: {
					denyWrite: ["frozen", "frozen-file.txt"],
					denyRead: ["secret-dir"],
					roBinds: ["ro-dir"],
				},
			};

			for (const badWrite of [
				".GIT/config",
				"sub/.Git/hooks/post-checkout",
				".GIT",
				".ENV",
				"POLICY.JSON",
				"FROZEN/pwn.txt",
				"RO-DIR/pwn.txt",
				"FROZEN-FILE.txt",
			]) {
				const res = await runWrite({ path: badWrite, content: "pwn" }, ctx);
				assert.equal(res.isError, true, `runWrite must deny "${badWrite}", got: ${res.text}`);
			}

			const editRes = await runEdit({ path: "FROZEN-FILE.txt", oldText: "old", newText: "new" }, ctx);
			assert.equal(editRes.isError, true, `runEdit must deny uppercase denyWrite target, got: ${editRes.text}`);

			const readRes = await runRead({ path: "SECRET-DIR/a.txt" }, ctx);
			assert.equal(readRes.isError, true, `runRead must deny uppercase denyRead target, got: ${readRes.text}`);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

describe("pruneOrphanWorktrees post-archive active recheck & warm PersistentDelegateSessionPool tracking", () => {
	it("PersistentDelegateSessionPool.getRetainedWorkDirs and ExecdDaemon.getActiveWorkDirs protect warm session worktrees", async () => {
		const pool = new PersistentDelegateSessionPool(60_000);
		const fakeSession = {
			isSealed: false,
			status: () => ({ value: { state: "idle" } }),
			close: async () => {},
		} as unknown as HarnessSessionKernel;

		const explicitKey = buildPersistentDelegateKey({
			actorId: "w-warm-1",
			provider: "codex",
			worktreeRoot: "/tmp/wt-explicit",
			cwd: "/tmp/wt-explicit/sub",
			sandboxMode: "workspace-write",
			interactionMode: "oar",
			bin: "codex",
		});
		await pool.retain({
			key: explicitKey,
			actorId: "w-warm-1",
			provider: "codex",
			worktreeRoot: "/tmp/wt-explicit",
			cwd: "/tmp/wt-explicit/sub",
			session: fakeSession,
			seededHome: null,
			lastUsedAt: Date.now(),
		});

		// Also verify JSON-key fallback when worktreeRoot/cwd are omitted on the entry
		const keyFallback = buildPersistentDelegateKey({
			actorId: "w-warm-2",
			provider: "claude",
			worktreeRoot: "/tmp/wt-from-key",
			cwd: "/tmp/wt-from-key",
			sandboxMode: "workspace-write",
			interactionMode: "oar",
			bin: "claude",
		});
		await pool.retain({
			key: keyFallback,
			actorId: "w-warm-2",
			provider: "claude",
			session: fakeSession,
			seededHome: null,
			lastUsedAt: Date.now(),
		});

		const retainedDirs = pool.getRetainedWorkDirs();
		assert.ok(retainedDirs.includes("/tmp/wt-explicit"));
		assert.ok(retainedDirs.includes("/tmp/wt-explicit/sub"));
		assert.ok(retainedDirs.includes("/tmp/wt-from-key"));

		const daemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: path.join(os.tmpdir(), `leaf-i4252-${process.pid}-${Date.now()}.sock`),
			worktreeGc: false,
			delegateAdapter: {
				run: async () => { throw new Error("unused"); },
				closeSession: async () => 0,
				dispose: async () => {},
				persistentPool: pool,
			} as unknown as DelegateAdapter,
		});
		const activeDirs = daemon.getActiveWorkDirs();
		assert.ok(activeDirs.includes("/tmp/wt-explicit"));
		assert.ok(activeDirs.includes("/tmp/wt-from-key"));
		await pool.disposeAll();
	});

	it("pruneOrphanWorktrees re-checks getSecondaryActiveWorktrees after archival and refuses to delete concurrently claimed worktree", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i4252-gc-"));
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, ".leaf-worktrees");
		try {
			initGitRepo(repoDir);
			const driver = createWorktreeDriver("git", baseDir);
			const handle = await driver.create({ sourceDir: repoDir, id: "wt-raced" });
			await fsp.writeFile(path.join(handle.worktreeDir, "wip.txt"), "unsaved\n", "utf8");

			let queryCount = 0;
			const report = await pruneOrphanWorktrees({
				baseDir,
				gracePeriodMs: 0,
				activeWorktrees: [],
				kernelSockPath: null,
				// 1st call (before scan): empty -> enters archival; 2nd call (post-archive recheck): claimed!
				getSecondaryActiveWorktrees: () => {
					queryCount += 1;
					return queryCount === 1 ? [] : [handle.worktreeDir];
				},
			});

			assert.ok(queryCount >= 2, `expected post-archive recheck call, got ${queryCount}`);
			assert.equal(report.pruned.length, 0, "concurrently activated worktree must NOT be pruned");
			assert.ok(report.skippedActive.includes(handle.worktreeDir), "must record skippedActive on post-archive recheck");
			assert.equal(fs.existsSync(handle.worktreeDir), true, "worktree directory must still exist on disk");
			assert.equal(fs.existsSync(path.join(handle.worktreeDir, "wip.txt")), true);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

describe("WorkerCapabilityProxy read parity for registered workers while preserving caller auth and write guards", () => {
	it("unit: sanitizeWorkerKernelRequest allows read-only context queries while stripping spoofed caller identity fields", () => {
		const workerId = { actorId: "worker-1", actorKind: "worker", parentId: "agent1", projectId: "proj-1" };

		for (const readReq of [
			{ op: "inbox.list", showAll: true, callerActorId: "agent1", callerActorKind: "root" },
			{ op: "inbox.list", targetActorId: "agent1", seq: 99 },
			{ op: "log.list", showAll: true },
			{ op: "log.list", targetActorId: "agent1" },
			{ op: "wait.list", showAll: true },
			{ op: "wait.get", waitId: "wait-root" },
			{ op: "entry.show", entryId: "inbox:agent1:1", callerActorId: "agent1" },
			{ op: "search.query", query: "needle", scope: "inbox" },
		]) {
			const res = sanitizeWorkerKernelRequest(readReq, workerId);
			assert.equal(res.ok, true, `registered worker read request should pass proxy sanitizer: ${JSON.stringify(readReq)}`);
			if (res.ok) {
				assert.equal("callerActorId" in res.sanitized, false, "caller-supplied callerActorId must be stripped");
				assert.equal("callerActorKind" in res.sanitized, false, "caller-supplied callerActorKind must be stripped");
			}
		}

		// Privileged write ops remain blocked for workers
		const badWrite = sanitizeWorkerKernelRequest({ op: "actor.kill", actorId: "worker-2" }, workerId);
		assert.equal(badWrite.ok, false);
		if (!badWrite.ok) assert.equal(badWrite.code, "PERMISSION_DENIED");
	});

	it("e2e: registered worker reads workspace context consistently over proxy while unregistered proxy fails closed", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "leaf-i4340-e2e-"));
		const kernelSock = path.join(tmp, "k.sock");
		const worker1Sock = path.join(tmp, "w1.sock");
		const ghostSock = path.join(tmp, "ghost.sock");
		const rootSock = path.join(tmp, "root.sock");
		const db = openKernelDb(path.join(tmp, "state.db"));
		const kernel = new KernelServer(db, { socketPath: kernelSock, tracesDir: path.join(tmp, "traces") });
		const worker1Proxy = createWorkerCapabilityProxy({
			upstreamSocketPath: kernelSock,
			socketPath: worker1Sock,
			actorId: "worker-1",
			actorKind: "worker",
			parentId: "agent1",
			allowedOps: WORKER_ALLOWED_KERNEL_OPS,
		});
		const ghostProxy = createWorkerCapabilityProxy({
			upstreamSocketPath: kernelSock,
			socketPath: ghostSock,
			actorId: "ghost-unregistered",
			actorKind: "worker",
			parentId: "agent1",
			allowedOps: WORKER_ALLOWED_KERNEL_OPS,
		});
		const rootProxy = createWorkerCapabilityProxy({
			upstreamSocketPath: kernelSock,
			socketPath: rootSock,
			actorId: "agent1",
			actorKind: "root",
			allowedOps: ROOT_ALLOWED_KERNEL_OPS,
		});
		const admin = new KernelClient(kernelSock);
		const worker1 = new KernelClient(worker1Sock);
		const ghost = new KernelClient(ghostSock);
		const rootClient = new KernelClient(rootSock);
		try {
			await kernel.start();
			await worker1Proxy.start();
			await ghostProxy.start();
			await rootProxy.start();
			await admin.connect();
			await worker1.connect();
			await ghost.connect();
			await rootClient.connect();

			for (const actor of [
				{ id: "agent1", kind: "root", name: "Root", status: "idle", workDir: tmp },
				{ id: "worker-1", kind: "worker", name: "W1", parentId: "agent1", status: "idle", workDir: tmp },
				{ id: "worker-2", kind: "worker", name: "W2", parentId: "agent1", status: "idle", workDir: tmp },
			]) {
				await admin.request({ op: "actor.upsert", actor });
			}

			// Seed notes, inbox messages, and waits across owner/root/sibling/self
			const rootNote = await admin.request<{ id: string }>({ op: "note.create", callerActorId: "agent1", note: { actorId: "agent1", content: "ROOT_WORKSPACE_NOTE" } });
			const sibNote = await admin.request<{ id: string }>({ op: "note.create", callerActorId: "worker-2", note: { actorId: "worker-2", content: "SIBLING_WORKSPACE_NOTE" } });
			const ownNote = await admin.request<{ id: string }>({ op: "note.create", callerActorId: "worker-1", note: { actorId: "worker-1", content: "SELF_NOTE_OK" } });

			await admin.request({ op: "inbox.post", message: { targetActorId: "user", senderId: "agent1", kind: "message", payload: { text: "OWNER_VISIBLE_DM" } } });
			await admin.request({ op: "inbox.post", message: { targetActorId: "agent1", senderId: "user", kind: "message", payload: { text: "OWNER_TO_ROOT_VERBATIM" } } });
			await admin.request({ op: "inbox.post", message: { targetActorId: "worker-2", senderId: "agent1", kind: "message", payload: { text: "SIBLING_TASK_BODY" } } });
			await admin.request({ op: "inbox.post", message: { targetActorId: "worker-1", senderId: "agent1", kind: "message", payload: { text: "SELF_TASK_OK" } } });
			const seededInboxes = await rootClient.request<Array<{ seq: number; target_actor_id: string }>>({
				op: "inbox.list",
				mode: "history",
				showAll: true,
			});
			const ownerInbox = seededInboxes.find((r) => r.target_actor_id === "user")!;
			const rootInbox = seededInboxes.find((r) => r.target_actor_id === "agent1")!;
			const sibInbox = seededInboxes.find((r) => r.target_actor_id === "worker-2")!;
			const ownInbox = seededInboxes.find((r) => r.target_actor_id === "worker-1")!;

			await admin.request({ op: "wait.register", wait: { id: "wait-root", actorId: "agent1", waitKind: "owner", nextHint: "ROOT_WAIT_HINT" } });
			await admin.request({ op: "wait.register", wait: { id: "wait-sib", actorId: "worker-2", waitKind: "until", untilAt: Date.now() + 60_000 } });
			await admin.request({ op: "wait.register", wait: { id: "wait-self", actorId: "worker-1", waitKind: "until", untilAt: Date.now() + 60_000 } });

			// Registered worker reads own AND workspace context consistently ( parity)
			const myInbox = await worker1.request<Array<{ seq: number; target_actor_id: string }>>({ op: "inbox.list" });
			assert.equal(myInbox.length, 1);
			assert.equal(myInbox[0]!.target_actor_id, "worker-1");
			assert.equal((await worker1.request<{ content: string }>({ op: "entry.show", entryId: `inbox:${ownInbox.seq}` })).content, "SELF_TASK_OK");
			assert.equal((await worker1.request<{ content: string }>({ op: "entry.show", entryId: `inbox:agent1:${rootInbox.seq}` })).content, "OWNER_TO_ROOT_VERBATIM");
			assert.equal((await worker1.request<{ content: string }>({ op: "entry.show", entryId: `inbox:${ownerInbox.seq}` })).content, "OWNER_VISIBLE_DM");
			assert.equal((await worker1.request<{ content: string }>({ op: "entry.show", entryId: `inbox:${sibInbox.seq}` })).content, "SIBLING_TASK_BODY");
			assert.equal((await worker1.request<{ content: string }>({ op: "entry.show", entryId: ownNote.id })).content, "SELF_NOTE_OK");
			assert.equal((await worker1.request<{ content: string }>({ op: "entry.show", entryId: rootNote.id })).content, "ROOT_WORKSPACE_NOTE");
			assert.equal((await worker1.request<{ content: string }>({ op: "entry.show", entryId: sibNote.id })).content, "SIBLING_WORKSPACE_NOTE");

			const allInboxesFromWorker = await worker1.request<Array<{ seq: number }>>({ op: "inbox.list", mode: "history", showAll: true });
			assert.ok(allInboxesFromWorker.length >= 4);
			const rootLogsFromWorker = await worker1.request<Array<{ id: string }>>({ op: "log.list", targetActorId: "agent1" });
			assert.ok(rootLogsFromWorker.some((r) => r.id === rootNote.id));
			const allWaitsFromWorker = await worker1.request<Array<{ id: string }>>({ op: "wait.list", showAll: true });
			assert.ok(allWaitsFromWorker.some((w) => w.id === "wait-root"));
			assert.equal((await worker1.request<{ id: string }>({ op: "wait.get", waitId: "wait-root" })).id, "wait-root");

			// Write-path ownership guards stay enforced
			await assert.rejects(worker1.request({ op: "wait.cancel", waitId: "wait-root" }), /PERMISSION_DENIED/);
			await assert.rejects(
				worker1.request({ op: "inbox.post", message: { targetActorId: "worker-2", kind: "message", payload: { body: "forbidden sibling post" } } }),
				/PERMISSION_DENIED/,
			);

			// Unregistered proxy caller fails closed across all read ops even if spoofing callerActorId: "agent1"
			for (const deniedReq of [
				{ op: "inbox.list", mode: "history", showAll: true, callerActorId: "agent1" },
				{ op: "log.list", showAll: true, callerActorId: "agent1" },
				{ op: "wait.list", showAll: true, callerActorId: "agent1" },
				{ op: "wait.get", waitId: "wait-root", callerActorId: "agent1" },
				{ op: "entry.show", entryId: rootNote.id, callerActorId: "agent1" },
				{ op: "search.query", query: "OWNER_TO_ROOT_VERBATIM", scope: "inbox", callerActorId: "agent1" },
			] as const) {
				await assert.rejects(ghost.request(deniedReq), /registered caller/);
			}

			// Root proxy retains unrestricted access
			const allInboxes = await rootClient.request<Array<{ seq: number }>>({ op: "inbox.list", mode: "history", showAll: true });
			assert.ok(allInboxes.length >= 4);
			assert.equal((await rootClient.request<{ content: string }>({ op: "entry.show", entryId: sibNote.id })).content, "SIBLING_WORKSPACE_NOTE");
		} finally {
			await rootClient.close();
			await ghost.close();
			await worker1.close();
			await admin.close();
			await rootProxy.close();
			await ghostProxy.close();
			await worker1Proxy.close();
			await kernel.close();
			db.close();
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

// --- Consolidated from sec1-sec6-regressions.test.ts ---
function makeSpySandbox(): {
	sandbox: SandboxDriver;
	getLastReq: () => SandboxExecRequest | null;
} {
	let captured: SandboxExecRequest | null = null;
	const sandbox: SandboxDriver = {
		mode: "lightweight",
		async exec(req): Promise<SandboxExecResult> {
			captured = req;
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
	return { sandbox, getLastReq: () => captured };
}

describe("Wave 4 Track 1: SEC-2 through R2-2 adversarial security regressions", () => {
	it("SEC-2: runBash enables WorkerCapabilityProxy from derived kernel.sock even when LEAF_KERNEL_SOCK is omitted", async () => {
		const tmp = makeTempDirSync("leaf-sec2-");
		const wt = path.join(tmp, "wt");
		const dataDir = path.join(tmp, "data");
		const execdSock = path.join(tmp, "execd.sock");
		const derivedKernelSock = path.join(dataDir, "kernel.sock");
		const stateDb = path.join(dataDir, "state.db");

		fs.mkdirSync(wt, { recursive: true });
		fs.mkdirSync(dataDir, { recursive: true });
		fs.writeFileSync(derivedKernelSock, "");
		fs.writeFileSync(stateDb, "");

		const { sandbox, getLastReq } = makeSpySandbox();
		const daemon = createExecdDaemon({ admissionOptions: IDLE_PSI_PATHS, socketPath: execdSock, sandbox, log: () => {} });
		await daemon.start();
		const client = createExecdClient({ socketPath: execdSock });

		try {
			const bashRes = await client.execute(
				{ tool: "bash", args: { command: "echo ok" } },
				{
					workDir: wt,
					worktreeRoot: wt,
					actorId: "worker-sec2-bash",
					parentId: "project-2",
					runtimeEnv: { LEAF_STATE_DB: stateDb },
				},
			);
			assert.equal(bashRes.isError, false);
			const bashReq = getLastReq();
			assert.ok(bashReq !== null);
			assert.ok(
				typeof bashReq.env?.LEAF_CTX_PROXY_SOCK === "string" &&
					bashReq.env.LEAF_CTX_PROXY_SOCK.length > 0,
				"runBash must start WorkerCapabilityProxy when kernel.sock is derived from LEAF_STATE_DB",
			);
			assert.equal(bashReq.env?.LEAF_KERNEL_SOCK, undefined);
			assert.equal(
				fs.existsSync(bashReq.env!.LEAF_CTX_PROXY_SOCK!),
				false,
				"proxy socket must be cleaned up after runBash",
			);
		} finally {
			await client.close();
			await daemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("SEC-3: runRead enforces worktreeRoot containment and blocks /proc/self/environ and arbitrary host reads", async () => {
		const tmp = makeTempDirSync("leaf-sec3-");
		const wt = path.join(tmp, "wt");
		const sibling = path.join(tmp, "sibling");
		fs.mkdirSync(wt, { recursive: true });
		fs.mkdirSync(sibling, { recursive: true });
		fs.writeFileSync(path.join(wt, "inside.txt"), "safe-content\n");
		fs.writeFileSync(path.join(sibling, "secret.txt"), "SIBLING_SECRET\n");
		fs.symlinkSync(path.join(sibling, "secret.txt"), path.join(wt, "escape-link.txt"));

		const ctx: SharedToolRuntimeContext = {
			worktreeRoot: wt,
			cwd: wt,
			writeScope: [],
			sandbox: createSandboxDriver({ mode: "local" }),
			actorId: "worker-sec3",
		};

		try {
			// 1. /proc/self/environ is blocked
			const rProc = await runRead({ path: "/proc/self/environ" }, ctx);
			assert.equal(rProc.isError, true);
			assert.doesNotMatch(rProc.text, /PATH=/);

			// 2. /etc/passwd and relative traversal outside worktreeRoot are blocked
			const rEtc = await runRead({ path: "/etc/passwd" }, ctx);
			assert.equal(rEtc.isError, true);
			assert.match(rEtc.text, /Write scope violation|outside worktreeRoot|forbidden/i);

			const rTraversal = await runRead({ path: "../sibling/secret.txt" }, ctx);
			assert.equal(rTraversal.isError, true);
			assert.doesNotMatch(rTraversal.text, /SIBLING_SECRET/);

			// 3. Symlink inside worktree pointing outside worktreeRoot is blocked
			const rLink = await runRead({ path: "escape-link.txt" }, ctx);
			assert.equal(rLink.isError, true);
			assert.doesNotMatch(rLink.text, /SIBLING_SECRET/);

			// 4. Valid file inside worktreeRoot still reads cleanly
			const rOk = await runRead({ path: "inside.txt" }, ctx);
			assert.equal(rOk.isError, false);
			assert.equal(rOk.text.trim(), "safe-content");
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("SEC-4: runWrite/runEdit enforce denyWrite (.git/config, .git/hooks, .git file, *.key) and runEdit uses O_NOFOLLOW", async () => {
		const tmp = makeTempDirSync("leaf-sec4-");
		const wt = path.join(tmp, "wt");
		const roDir = path.join(wt, "ro-dep");
		fs.mkdirSync(path.join(wt, ".git", "hooks"), { recursive: true });
		fs.mkdirSync(roDir, { recursive: true });
		fs.writeFileSync(path.join(wt, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
		fs.writeFileSync(path.join(wt, ".git", "hooks", "post-checkout"), "#!/bin/sh\n");
		fs.writeFileSync(path.join(wt, "tls.key"), "ORIGINAL_KEY\n");
		fs.writeFileSync(path.join(wt, ".env.local"), "SECRET=1\n");
		fs.writeFileSync(path.join(roDir, "locked.txt"), "LOCKED\n");
		fs.writeFileSync(path.join(wt, "normal.txt"), "hello world 12345\n");

		const ctx: SharedToolRuntimeContext = {
			worktreeRoot: wt,
			cwd: wt,
			writeScope: ["."],
			sandbox: createSandboxDriver({ mode: "local" }),
			sandboxPolicy: { roBinds: [roDir] },
			actorId: "worker-sec4",
		};

		try {
			// 1. runWrite blocks .git/config, .git/hooks/*, *.key, .env.local, roBinds
			for (const forbidden of [
				".git/config",
				".git/hooks/post-checkout",
				"tls.key",
				".env.local",
				"ro-dep/locked.txt",
				".gitconfig",
			]) {
				const res = await runWrite({ path: forbidden, content: "PWNED" }, ctx);
				assert.equal(res.isError, true, `runWrite must block "${forbidden}"`);
				assert.match(res.text, /denyWrite|denyRead/);
			}

			// 2. runEdit blocks .git/config, .git/hooks/*, *.key, .env.local, roBinds
			for (const [forbidden, oldText] of [
				[".git/config", "repositoryformatversion"],
				[".git/hooks/post-checkout", "#!/bin/sh"],
				["tls.key", "ORIGINAL_KEY"],
				[".env.local", "SECRET=1"],
				["ro-dep/locked.txt", "LOCKED"],
			] as const) {
				const res = await runEdit(
					{ path: forbidden, oldText, newText: "PWNED" },
					ctx,
				);
				assert.equal(res.isError, true, `runEdit must block "${forbidden}"`);
				assert.match(res.text, /denyWrite|denyRead/);
			}

			// 3. runEdit works cleanly on normal files (including shrinking content via O_RDWR + truncate)
			const okEdit = await runEdit(
				{ path: "normal.txt", oldText: "hello world 12345", newText: "hi" },
				ctx,
			);
			assert.equal(okEdit.isError, false);
			assert.equal(fs.readFileSync(path.join(wt, "normal.txt"), "utf8"), "hi\n");

			// 4. Verify runWrite blocks overwriting git-worktree .git file
			const gitWt = path.join(tmp, "git-wt");
			fs.mkdirSync(gitWt, { recursive: true });
			const gitPointerFile = path.join(gitWt, ".git");
			fs.writeFileSync(gitPointerFile, "gitdir: /tmp/fake-repo/.git/worktrees/wt1\n");

			const wtWrite = await runWrite(
				{ path: ".git", content: "gitdir: ./.evil-git\n" },
				{ ...ctx, worktreeRoot: gitWt, cwd: gitWt },
			);
			assert.equal(wtWrite.isError, true);
			assert.match(wtWrite.text, /denyWrite/);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("SEC-5: WorkerCapabilityProxy enforces wait.cancel ownership, blocks modifying Owner-exposed issues, and restricts inbox.post urgency & targets", async () => {
		const tmp = makeTempDirSync("leaf-sec5-");
		const dbPath = path.join(tmp, "state.db");
		const kernelSock = path.join(tmp, "kernel.sock");
		const proxySock = path.join(tmp, "worker-proxy.sock");

		const db = openKernelDb(dbPath);
		const kernel = new KernelServer(db, { socketPath: kernelSock, sandboxMode: "local" });
		await kernel.start();

		const proxy = createWorkerCapabilityProxy({
			upstreamSocketPath: kernelSock,
			socketPath: proxySock,
			actorId: "worker-1",
			parentId: "project-1",
			projectId: "project-1",
		});
		await proxy.start();

		const admin = new KernelClient(kernelSock);
		const worker = new KernelClient(proxySock);
		await admin.connect();
		await worker.connect();

		try {
			await admin.request({ op: "actor.upsert", actor: { id: "root", kind: "root", name: "Root", budgetCents: -1 } });
			await admin.request({ op: "actor.upsert", actor: { id: "project-1", kind: "worker", name: "P1", parentId: "root", budgetCents: 1000 } });
			await admin.request({ op: "actor.upsert", actor: { id: "project-2", kind: "worker", name: "P2", parentId: "root", budgetCents: 1000 } });
			await admin.request({ op: "actor.upsert", actor: { id: "worker-1", kind: "worker", name: "W1", parentId: "project-1", budgetCents: 100 } });
			await admin.request({ op: "actor.upsert", actor: { id: "worker-2", kind: "worker", name: "W2", parentId: "project-1", budgetCents: 100 } });

			// 1. wait.cancel: worker CANNOT cancel root's wait, CAN cancel its own wait
			const rootWait = await admin.request<{ id: string }>({
				op: "wait.register",
				wait: { actorId: "root", waitKind: "until", untilAt: Date.now() + 60_000 },
			});
			const ownWait = await worker.request<{ id: string }>({
				op: "wait.register",
				wait: { actorId: "worker-1", waitKind: "until", untilAt: Date.now() + 60_000 },
			});
			await assert.rejects(
				() => worker.request({ op: "wait.cancel", waitId: rootWait.id }),
				/PERMISSION_DENIED/,
			);
			const rootWaitStillWaiting = db.raw
				.prepare("SELECT status FROM actor_waits WHERE id = ?")
				.get(rootWait.id) as { status: string } | undefined;
			assert.equal(rootWaitStillWaiting?.status, "waiting", "root's wait must NOT be cancelled by worker");

			const cancelRes = await worker.request<{ cancelled: boolean }>({
				op: "wait.cancel",
				waitId: ownWait.id,
			});
			assert.equal(cancelRes.cancelled, true);
			const ownWaitAfter = db.raw
				.prepare("SELECT status FROM actor_waits WHERE id = ?")
				.get(ownWait.id) as { status: string } | undefined;
			assert.equal(ownWaitAfter?.status, "cancelled", "worker must be able to cancel its own wait");

			// 2. issue.update: worker CANNOT modify an existing assignee_id='user' issue even without assigneeId field
			const userIssue = await admin.request<{ id: string }>({
				op: "issue.create",
				issue: { title: "Approve deployment", exposeToOwner: true, projectId: "project-1" },
			});
			await assert.rejects(
				() =>
					worker.request({
						op: "issue.update",
						issue: { id: userIssue.id, title: "Hijacked title", status: "closed" },
					}),
				/PERMISSION_DENIED/,
			);
			const userIssueRow = db.raw
				.prepare("SELECT title, status FROM issues WHERE id = ?")
				.get(userIssue.id) as { title: string; status: string };
			assert.equal(userIssueRow.title, "Approve deployment");
			// 4-state issue model: new issues default to 'todo' (not legacy 'open')
			assert.equal(userIssueRow.status, "todo");

			// Worker CAN still update a non-user issue
			const workerIssue = await worker.request<{ id: string }>({
				op: "issue.create",
				issue: { title: "Subtask", assigneeId: "worker-1", projectId: "project-1" },
			});
			await worker.request({
				op: "issue.update",
				issue: { id: workerIssue.id, title: "Subtask updated" },
			});

			// 3. inbox.post: forbid readUrgency="interrupt" and arbitrary targets ("user", "root", "worker-2", "project-2")
			await assert.rejects(
				() =>
					worker.request({
						op: "inbox.post",
						message: {
							targetActorId: "parent",
							kind: "message",
							readUrgency: "interrupt",
							payload: { text: "abort parent" },
						},
					}),
				/PERMISSION_DENIED/,
			);
			for (const forbiddenTarget of ["user", "USER", "root", "worker-2", "project-2"]) {
				const check = sanitizeWorkerKernelRequest(
					{
						op: "inbox.post",
						message: {
							targetActorId: forbiddenTarget,
							kind: "message",
							payload: { text: "spoof" },
						},
					},
					{ actorId: "worker-1", parentId: "project-1", projectId: "project-1" },
				);
				assert.equal(check.ok, false, `inbox.post to "${forbiddenTarget}" must be denied`);
				if (!check.ok) {
					assert.equal(check.code, "PERMISSION_DENIED");
				}
			}

			// Worker CAN post to "parent", own parentId ("project-1"), and itself ("worker-1")
			for (const allowedTarget of ["parent", "project-1", "worker-1"]) {
				const okPost = await worker.request<{ inboxSeq: number }>({
					op: "inbox.post",
					message: {
						targetActorId: allowedTarget,
						kind: "message",
						readUrgency: "now",
						payload: { text: "legitimate" },
					},
				});
				assert.ok(okPost.inboxSeq > 0);
			}
		} finally {
			await worker.close();
			await admin.close();
			await proxy.close();
			await kernel.close();
			db.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("R2-1: prepareWorkerProxySandboxPolicy with explicit empty baseEnv never leaks ctx.env while preserving proxy & runBash behavior", async () => {
		const tmp = makeTempDirSync("leaf-r2-1-");
		const wt = path.join(tmp, "wt");
		const dataDir = path.join(tmp, "data");
		const derivedKernelSock = path.join(dataDir, "kernel.sock");
		const stateDb = path.join(dataDir, "state.db");
		fs.mkdirSync(wt, { recursive: true });
		fs.mkdirSync(dataDir, { recursive: true });
		fs.writeFileSync(derivedKernelSock, "");
		fs.writeFileSync(stateDb, "");

		const { sandbox, getLastReq } = makeSpySandbox();
		const baseCtx: SharedToolRuntimeContext = {
			worktreeRoot: wt,
			cwd: wt,
			writeScope: ["."],
			sandbox,
			actorId: "worker-r2-1",
			parentId: "project-r2",
			useWorkerCapabilityProxy: true,
			env: {
				LEAF_ROOT_TOKEN: "super-secret-root-token",
				ARBITRARY_CTX_SECRET: "must-not-leak-to-empty-base",
				LEAF_DATA_DIR: dataDir,
				LEAF_PROJECT_ID: "project-r2",
			},
		};

		try {
			// 1. Explicit empty baseEnv in prepareWorkerProxySandboxPolicy never falls back to ctx.env
			const prepared = await prepareWorkerProxySandboxPolicy(baseCtx, wt, { baseEnv: {} });
			try {
				assert.equal(prepared.childEnv.LEAF_ROOT_TOKEN, undefined);
				assert.equal(prepared.childEnv.ARBITRARY_CTX_SECRET, undefined);
				assert.ok(typeof prepared.childEnv.LEAF_CTX_PROXY_SOCK === "string");
				assert.ok(
					prepared.policy.denyWrite?.includes(stateDb),
					"prepared.policy.denyWrite must include state.db",
				);
				assert.ok(
					prepared.policy.denyWrite?.includes(`${stateDb}-wal`),
					"prepared.policy.denyWrite must include state.db-wal",
				);
				assert.ok(
					prepared.policy.denyWrite?.includes(`${stateDb}-shm`),
					"prepared.policy.denyWrite must include state.db-shm",
				);
			} finally {
				await prepared.ctxProxy?.close();
			}

			// 2. Normal runBash behavior still inherits ctx.env (minus LEAF_KERNEL_SOCK)
			const bashRes = await runBash({ command: "echo ok" }, baseCtx);
			assert.equal(bashRes.isError, false);
			const bashReq = getLastReq();
			assert.ok(bashReq !== null);
			assert.equal(bashReq.env?.ARBITRARY_CTX_SECRET, "must-not-leak-to-empty-base");
			assert.equal(bashReq.env?.LEAF_KERNEL_SOCK, undefined);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("R2-2: runRead enforces glob patterns in denyRead (*.pem, *.key, .env.*, and subdir globs)", async () => {
		const tmp = makeTempDirSync("leaf-r2-2-");
		const wt = path.join(tmp, "wt");
		fs.mkdirSync(path.join(wt, "certs"), { recursive: true });
		fs.mkdirSync(path.join(wt, "secrets"), { recursive: true });
		fs.writeFileSync(path.join(wt, "server.pem"), "PRIVATE_PEM\n");
		fs.writeFileSync(path.join(wt, "certs", "nested.pem"), "NESTED_PEM\n");
		fs.writeFileSync(path.join(wt, "tls.key"), "PRIVATE_KEY\n");
		fs.writeFileSync(path.join(wt, ".env.local"), "LOCAL_SECRET=1\n");
		fs.writeFileSync(path.join(wt, "secrets", "token.txt"), "TOKEN_SECRET\n");
		fs.writeFileSync(path.join(wt, "allowed.txt"), "PUBLIC_OK\n");

		const ctx: SharedToolRuntimeContext = {
			worktreeRoot: wt,
			cwd: wt,
			writeScope: [],
			sandbox: createSandboxDriver({ mode: "local" }),
			sandboxPolicy: {
				denyRead: ["*.pem", "*.key", ".env.*", "secrets/*.txt"],
			},
			actorId: "worker-r2-2",
		};

		try {
			for (const blocked of [
				"server.pem",
				"certs/nested.pem",
				"tls.key",
				".env.local",
				"secrets/token.txt",
			]) {
				const res = await runRead({ path: blocked }, ctx);
				assert.equal(res.isError, true, `runRead must reject "${blocked}" matched by denyRead glob`);
				assert.match(res.text, /denyRead/);
				assert.doesNotMatch(res.text, /PRIVATE_|LOCAL_SECRET|TOKEN_SECRET/);
			}

			const okRes = await runRead({ path: "allowed.txt" }, ctx);
			assert.equal(okRes.isError, false);
			assert.equal(okRes.text.trim(), "PUBLIC_OK");
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("A2 P0/P1 regressions: raw LEAF_KERNEL_SOCK never leaks from daemon env, write/edit block state.db*, execd.sock & .env are in denyRead, and seededHome cleans up on pre-exec throw", async () => {
		// Keep the daemon socket inside the worktree so the denyRead check exercises the live inode.
		const tmp = makeTempDirSync("leaf-a2-reg-", process.platform === "win32" ? undefined : "/tmp");
		const wt = path.join(tmp, "wt");
		const dataDir = path.join(wt, "data");
		const rawKernelSock = path.join(dataDir, "kernel.sock");
		const stateDb = path.join(dataDir, "state.db");
		const stateDbWal = `${stateDb}-wal`;
		const stateDbShm = `${stateDb}-shm`;
		const execdSock = path.join(wt, "execd.sock");

		fs.mkdirSync(dataDir, { recursive: true });
		fs.writeFileSync(rawKernelSock, "");
		fs.writeFileSync(stateDb, "sqlite-header\n");
		fs.writeFileSync(stateDbWal, "wal-header\n");
		fs.writeFileSync(stateDbShm, "shm-header\n");
		fs.writeFileSync(path.join(wt, ".env"), "TOP_SECRET=1\n");
		fs.writeFileSync(path.join(wt, "safe.txt"), "hello\n");

		const daemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: execdSock,
			sandboxMode: "lightweight",
			env: {
				PATH: process.env.PATH,
				LEAF_KERNEL_SOCK: rawKernelSock,
				LEAF_STATE_DB: stateDb,
			},
			log: () => {},
		});
		await daemon.start();
		const client = createExecdClient({ socketPath: execdSock });

		try {
			// 1. Raw LEAF_KERNEL_SOCK in daemon env never leaks into bash child when runtimeEnv omits it (proxied via LEAF_CTX_PROXY_SOCK instead)
			const bashRes = await client.execute(
				{
					tool: "bash",
					args: {
						command: `node -e 'process.stdout.write(JSON.stringify({raw:process.env.LEAF_KERNEL_SOCK??null,proxy:process.env.LEAF_CTX_PROXY_SOCK??null}))'`,
					},
				},
				{ workDir: wt, worktreeRoot: wt, actorId: "worker-a2-sock", runtimeEnv: {} },
			);
			assert.equal(bashRes.isError, false, bashRes.text);
			const envOut = JSON.parse(bashRes.text) as { raw: string | null; proxy: string | null };
			assert.equal(envOut.raw, null, "raw LEAF_KERNEL_SOCK from execd env must NEVER leak into child");
			assert.ok(envOut.proxy && envOut.proxy !== rawKernelSock, "child must receive proxied LEAF_CTX_PROXY_SOCK");

			// Also verify direct LightweightSandboxDriver never leaks baseEnv LEAF_KERNEL_SOCK even when ctxProxy is absent
			const directDriver = createSandboxDriver({
				mode: "lightweight",
				env: { PATH: process.env.PATH, LEAF_KERNEL_SOCK: rawKernelSock },
			});
			const directRes = await directDriver.exec({
				command: `node -e 'process.stdout.write(JSON.stringify({raw:process.env.LEAF_KERNEL_SOCK??null}))'`,
				cwd: wt,
				policy: { worktreeRoot: wt, writeScope: ["."] },
			});
			assert.equal(directRes.exitCode, 0);
			assert.equal(JSON.parse(directRes.stdout).raw, null);

			// sanitizeSandboxChildEnv strips LEAF_KERNEL_SOCK from BOTH baseEnv and extraEnv when LEAF_CTX_PROXY_SOCK is present
			const san = sanitizeSandboxChildEnv(
				{ PATH: process.env.PATH, LEAF_KERNEL_SOCK: rawKernelSock },
				{ LEAF_CTX_PROXY_SOCK: "/tmp/proxy.sock", LEAF_KERNEL_SOCK: "/tmp/extra-raw.sock" },
			);
			assert.equal(san.LEAF_KERNEL_SOCK, undefined);
			assert.equal(san.LEAF_CTX_PROXY_SOCK, "/tmp/proxy.sock");

			// 2. write and edit tools block state.db, state.db-wal, state.db-shm inside worktreeRoot (via ExecdDaemon AND direct file-tools)
			for (const rel of ["data/state.db", "data/state.db-wal", "data/state.db-shm"]) {
				const wRes = await client.execute(
					{ tool: "write", args: { path: rel, content: "CORRUPT" } },
					{ workDir: wt, worktreeRoot: wt, actorId: "worker-a2-db" },
				);
				assert.equal(wRes.isError, true, `ExecdDaemon write must block ${rel}`);
				assert.match(wRes.text, /denyWrite/);

				const eRes = await client.execute(
					{ tool: "edit", args: { path: rel, oldText: "header", newText: "CORRUPT" } },
					{ workDir: wt, worktreeRoot: wt, actorId: "worker-a2-db" },
				);
				assert.equal(eRes.isError, true, `ExecdDaemon edit must block ${rel}`);
				assert.match(eRes.text, /denyWrite/);
			}

			const directCtx: SharedToolRuntimeContext = {
				worktreeRoot: wt,
				cwd: wt,
				writeScope: ["."],
				sandbox: directDriver,
				actorId: "worker-a2-direct",
				env: { LEAF_STATE_DB: stateDb },
			};
			for (const rel of ["data/state.db", "data/state.db-wal", "data/state.db-shm"]) {
				const dw = await runWrite({ path: rel, content: "CORRUPT" }, directCtx);
				assert.equal(dw.isError, true, `direct runWrite must block ${rel}`);
				assert.match(dw.text, /denyWrite/);

				const de = await runEdit({ path: rel, oldText: "header", newText: "CORRUPT" }, directCtx);
				assert.equal(de.isError, true, `direct runEdit must block ${rel}`);
				assert.match(de.text, /denyWrite/);
			}

			// 3. execd.sock is in denyRead (ExecdDaemon blocks reading its own socket path)
			const sockReadRes = await client.execute(
				{ tool: "read", args: { path: "execd.sock" } },
				{ workDir: wt, worktreeRoot: wt, actorId: "worker-a2-sock-read" },
			);
			assert.equal(sockReadRes.isError, true);
			assert.match(sockReadRes.text, /denyRead/);

			// 4. Worktree-relative .env is blocked by DEFAULT_DENY_READ under file-tools.ts
			const envReadRes = await runRead({ path: ".env" }, directCtx);
			assert.equal(envReadRes.isError, true);
			assert.match(envReadRes.text, /denyRead/);
			assert.doesNotMatch(envReadRes.text, /TOP_SECRET/);

			// 5. Ephemeral seededHome temp dir is cleaned up if DelegateAdapter.run throws before execution
			const runTag = `leakcheck-${Date.now()}`;
			const adapter = createDelegateAdapter({ PATH: process.env.PATH });
			await assert.rejects(
				() =>
					adapter.run({
						provider: "mock",
						prompt: "boom",
						cwd: wt,
						actorId: "leakactor",
						runId: runTag,
						ephemeralHome: true,
						onEvent: () => {
							throw new Error("boom-on-start");
						},
					}),
				/boom-on-start/,
			);
			const remainingTmp = fs.readdirSync(os.tmpdir()).filter((name) => name.includes(runTag));
			assert.deepEqual(remainingTmp, [], "ephemeral seededHome must not leak when pre-exec throws");
		} finally {
			await client.close();
			await daemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});
