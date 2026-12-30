import assert from "node:assert/strict";
import { execFile as execFileCb, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { isProcessAlive, isZombieState, readProcessIdentity } from "../../platform/src/index.ts";
import * as execdBarrel from "../src/index.ts";
import {
	buildCleanGitEnv, createSandboxDriver, createSandboxProcessSpawner, createWorktreeDriver,
	generateSeatbeltProfile, isTransientGitLockError, parseSandboxModeEnv, prepareStrictSandboxLaunch,
	SeatbeltProfileError, StrictSandboxDriver, warnStrictSandboxModeDeprecatedOnce,
	withTemporaryGitIndex, withTransientGitLockRetry,
} from "../src/index.ts";
import { runGit } from "../src/worktree/archive-inspect.ts";
import {
	GIT_WORKTREE_LOCK_FILENAME,
	resetGitWorktreeLockRecoveryCooldownForTests,
	resolveGitCommonDir,
	withGitWorktreeLock,
} from "../src/worktree/git-lock.ts";
import { listenUnixSocket } from "./helpers/proxy.ts";

const execFile = promisify(execFileCb);

async function initGitRepo(repoDir: string): Promise<void> {
	await fsp.mkdir(repoDir, { recursive: true });
	const env = buildCleanGitEnv(process.env, {
		GIT_AUTHOR_NAME: "Test User",
		GIT_AUTHOR_EMAIL: "test@example.com",
		GIT_COMMITTER_NAME: "Test User",
		GIT_COMMITTER_EMAIL: "test@example.com",
	});
	await execFile("git", ["init", "-b", "main"], { cwd: repoDir, env });
	await fsp.writeFile(path.join(repoDir, "hello.txt"), "hello world\n", "utf8");
	await execFile("git", ["add", "hello.txt"], { cwd: repoDir, env });
	await execFile("git", ["commit", "-m", "initial commit"], { cwd: repoDir, env });
}

describe("shared .git lock contention mitigation", () => {
	it("buildCleanGitEnv scrubs git overrides and supports noOptionalLocks + gitIndexFile backward-compatibly", () => {
		const polluted: NodeJS.ProcessEnv = {
			PATH: "/usr/bin",
			GIT_DIR: "/evil/.git",
			GIT_WORK_TREE: "/evil/wt",
			GIT_INDEX_FILE: "/evil/index",
			GIT_OPTIONAL_LOCKS: "1",
			KEEP_ME: "yes",
			LANG: "zh_CN.UTF-8",
			LC_ALL: "zh_CN.UTF-8",
			LANGUAGE: "zh_CN",
		};

		const readOnly = buildCleanGitEnv(polluted, { noOptionalLocks: true });
		assert.equal(readOnly.GIT_DIR, undefined);
		assert.equal(readOnly.GIT_WORK_TREE, undefined);
		assert.equal(readOnly.GIT_INDEX_FILE, undefined);
		assert.equal(readOnly.GIT_OPTIONAL_LOCKS, "0");
		assert.equal(readOnly.KEEP_ME, "yes");
		assert.equal(readOnly.LC_ALL, "C");
		assert.equal(readOnly.LANG, "C");
		assert.equal(readOnly.LANGUAGE, "C");
		assert.equal((readOnly as Record<string, unknown>).noOptionalLocks, undefined);

		const withIdx = buildCleanGitEnv(polluted, {
			noOptionalLocks: true,
			gitIndexFile: "/tmp/custom-index",
		});
		assert.equal(withIdx.GIT_OPTIONAL_LOCKS, "0");
		assert.equal(withIdx.GIT_INDEX_FILE, "/tmp/custom-index");

		// Legacy 2nd-arg raw env overrides remain supported
		const legacy = buildCleanGitEnv(polluted, {
			GIT_LITERAL_PATHSPECS: "1",
			GIT_INDEX_FILE: "/tmp/legacy-index",
		});
		assert.equal(legacy.GIT_DIR, undefined);
		assert.equal(legacy.GIT_LITERAL_PATHSPECS, "1");
		assert.equal(legacy.GIT_INDEX_FILE, "/tmp/legacy-index");

		// Legacy 2nd-arg overrides + 3rd-arg options compose cleanly
		const combined = buildCleanGitEnv(
			polluted,
			{ GIT_LITERAL_PATHSPECS: "1" },
			{ noOptionalLocks: true, gitIndexFile: "/tmp/third-index" },
		);
		assert.equal(combined.GIT_LITERAL_PATHSPECS, "1");
		assert.equal(combined.GIT_OPTIONAL_LOCKS, "0");
		assert.equal(combined.GIT_INDEX_FILE, "/tmp/third-index");
	});

	it("withTemporaryGitIndex copies index with 0o600, leaves zero .lock or mutation on real index, and cleans up in finally", async () => {
		const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i3559-idx-"));
		const repoDir = path.join(tmpRoot, "repo");
		const baseDir = path.join(tmpRoot, "worktrees");
		try {
			await initGitRepo(repoDir);
			const driver = createWorktreeDriver("git", baseDir);
			const handle = await driver.create({ sourceDir: repoDir, id: "wt-idx-probe" });

			// Locate the linked worktree's real admin index file
			const dotGitRaw = await fsp.readFile(path.join(handle.worktreeDir, ".git"), "utf8");
			const match = dotGitRaw.match(/^gitdir:\s*(.+)$/m);
			assert.ok(match, "expected linked worktree gitdir pointer");
			const wtGitDir = path.resolve(handle.worktreeDir, match[1]!.trim());
			const realIndexPath = path.join(wtGitDir, "index");
			const realIndexLockPath = path.join(wtGitDir, "index.lock");
			const beforeIndexBytes = await fsp.readFile(realIndexPath);

			// Add an untracked file in the worktree and stage/hash it ONLY in the temporary index
			await fsp.writeFile(path.join(handle.worktreeDir, "scratch.txt"), "temp staged content\n", "utf8");

			let capturedTempPath = "";
			const treeSha = await withTemporaryGitIndex(handle.worktreeDir, async (tempIndexPath) => {
				capturedTempPath = tempIndexPath;
				assert.notEqual(tempIndexPath, realIndexPath);
				const st = await fsp.stat(tempIndexPath);
				if (process.platform !== "win32") {
					assert.equal(st.mode & 0o777, 0o600);
				}

				const env = buildCleanGitEnv(process.env, {
					noOptionalLocks: true,
					gitIndexFile: tempIndexPath,
				});
				await execFile("git", ["-C", handle.worktreeDir, "add", "scratch.txt"], { env });
				const { stdout } = await execFile("git", ["-C", handle.worktreeDir, "write-tree"], { env });

				// Live worktree must have zero index.lock and identical index bytes
				assert.equal(fs.existsSync(realIndexLockPath), false);
				return stdout.trim();
			});

			assert.match(treeSha, /^[0-9a-f]{40}$/);
			// Temp index and parent temp dir cleaned up in finally
			assert.equal(fs.existsSync(capturedTempPath), false);
			assert.equal(fs.existsSync(path.dirname(capturedTempPath)), false);
			// Real worktree index untouched and scratch.txt remains untracked (not staged in live index)
			const afterIndexBytes = await fsp.readFile(realIndexPath);
			assert.deepEqual(afterIndexBytes, beforeIndexBytes);
			assert.equal(fs.existsSync(realIndexLockPath), false);
			const { stdout: statusOut } = await runGit(handle.worktreeDir, ["status", "--porcelain"], {
				noOptionalLocks: true,
			});
			assert.equal(statusOut.trim(), "?? scratch.txt");

			// Also verify cleanup happens when fn throws
			let errTempPath = "";
			await assert.rejects(
				withTemporaryGitIndex(handle.worktreeDir, async (tempIndexPath) => {
					errTempPath = tempIndexPath;
					assert.equal(fs.existsSync(tempIndexPath), true);
					throw new Error("boom-inside-temp-index");
				}),
				/boom-inside-temp-index/,
			);
			assert.equal(fs.existsSync(errTempPath), false);

			await driver.cleanup(handle, { skipArchive: true });
		} finally {
			await fsp.rm(tmpRoot, { recursive: true, force: true });
		}
	});

	it("withTransientGitLockRetry recovers from simulated .lock contention, fails fast on non-lock errors, and handles real git lockfiles", async () => {
		assert.equal(
			isTransientGitLockError(
				new Error("fatal: Unable to create '/repo/.git/index.lock': File exists."),
			),
			true,
		);
		assert.equal(
			isTransientGitLockError({
				message: "Command failed",
				stderr: "Another git process seems to be running in this repository",
			}),
			true,
		);
		assert.equal(isTransientGitLockError(new Error("fatal: invalid reference: nope")), false);
		assert.equal(isTransientGitLockError(new Error("fatal: '/tmp/wt' already exists")), false);

		// Recovers after 3 transient lock failures with bounded delays
		let attempts = 0;
		const delays: number[] = [];
		const recovered = await withTransientGitLockRetry(
			async () => {
				attempts += 1;
				if (attempts <= 3) {
					throw new Error(
						"fatal: Unable to create '/repo/.git/packed-refs.lock': File exists.\nAnother git process seems to be running",
					);
				}
				return "ok-after-retry";
			},
			{
				maxRetries: 5,
				baseDelayMs: 25,
				maxDelayMs: 400,
				sleep: async (ms) => {
					delays.push(ms);
				},
			},
		);
		assert.equal(recovered, "ok-after-retry");
		assert.equal(attempts, 4);
		assert.equal(delays.length, 3);
		for (const d of delays) {
			assert.ok(d >= 1 && d <= 400, `expected bounded delay in 1..400ms, got ${d}`);
		}

		// Fails fast immediately on non-lock error without sleeping
		let nonLockAttempts = 0;
		const nonLockDelays: number[] = [];
		await assert.rejects(
			withTransientGitLockRetry(
				async () => {
					nonLockAttempts += 1;
					throw new Error("fatal: A branch named 'foo' already exists.");
				},
				{
					maxRetries: 5,
					sleep: async (ms) => {
						nonLockDelays.push(ms);
					},
				},
			),
			/already exists/,
		);
		assert.equal(nonLockAttempts, 1);
		assert.equal(nonLockDelays.length, 0);

		// Exhausts maxRetries and rethrows the lock error
		let exhaustedAttempts = 0;
		await assert.rejects(
			withTransientGitLockRetry(
				async () => {
					exhaustedAttempts += 1;
					throw new Error("fatal: Unable to create '/repo/.git/index.lock': File exists.");
				},
				{ maxRetries: 2, baseDelayMs: 1, sleep: async () => {} },
			),
			/index\.lock/,
		);
		assert.equal(exhaustedAttempts, 3);

		// End-to-end test with real git hitting a transiently held .git/packed-refs.lock
		const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i3559-retry-git-"));
		const repoDir = path.join(tmpRoot, "repo");
		try {
			await initGitRepo(repoDir);
			const packedRefsLock = path.join(repoDir, ".git", "packed-refs.lock");
			await fsp.writeFile(packedRefsLock, "held by external host git\n", "utf8");
			const releaseTimer = setTimeout(() => {
				void fsp.rm(packedRefsLock, { force: true }).catch(() => {});
			}, 75);
			try {
				await withTransientGitLockRetry(
					() =>
						execFile("git", ["-C", repoDir, "pack-refs", "--all"], {
							env: buildCleanGitEnv(),
						}),
					{ maxRetries: 6, baseDelayMs: 30, maxDelayMs: 200 },
				);
			} finally {
				clearTimeout(releaseTimer);
				await fsp.rm(packedRefsLock, { force: true }).catch(() => {});
			}
			assert.equal(fs.existsSync(path.join(repoDir, ".git", "packed-refs")), true);
		} finally {
			await fsp.rm(tmpRoot, { recursive: true, force: true });
		}
	});
});

// --- Consolidated regression tests ---
async function spawnLinuxZombie(): Promise<{ zombiePid: number; cleanup: () => Promise<void> } | null> {
	if (process.platform !== "linux") return null;
	const py = spawn(
		"python3",
		[
			"-c",
			[
				"import os, sys, time",
				"pid = os.fork()",
				"if pid == 0:",
				"    os._exit(0)",
				'sys.stdout.write(str(pid) + "\\n")',
				"sys.stdout.flush()",
				"time.sleep(30)",
			].join("\n"),
		],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	const zombiePid = await new Promise<number>((resolve, reject) => {
		let buf = "";
		const onError = (err: Error) => reject(err);
		py.once("error", onError);
		py.stdout.on("data", (chunk: Buffer) => {
			buf += chunk.toString("utf8");
			const line = buf.split("\n")[0]?.trim();
			if (line && /^\d+$/.test(line)) {
				py.off("error", onError);
				resolve(Number.parseInt(line, 10));
			}
		});
	});

	const deadline = Date.now() + 2_000;
	while (Date.now() < deadline) {
		const ident = readProcessIdentity(zombiePid, { platform: "linux" });
		if (ident && isZombieState(ident.state)) break;
		await new Promise((r) => setTimeout(r, 10));
	}

	const cleanup = async () => {
		try {
			py.kill("SIGKILL");
		} catch {
			// Ignore already exited
		}
		await new Promise<void>((resolve) => {
			if (py.exitCode !== null || py.signalCode !== null) {
				resolve();
				return;
			}
			py.once("exit", () => resolve());
		});
	};

	return { zombiePid, cleanup };
}


const darwinNorm = (p: string): string =>
	fs.realpathSync(p).replace(/^\/(tmp|var)(?=\/|$)/, "/private/$1");

describe("Git worktree lock safety", () => {
	it("reclaims Linux zombie-held locks in withGitWorktreeLock instead of deadlocking", async (t) => {
		if (process.platform !== "linux") {
			t.skip("Linux zombie process test requires linux");
			return;
		}
		const zombie = await spawnLinuxZombie();
		assert.ok(zombie, "expected real Linux zombie process");
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i4143-execd-zombie-"));
		const repoDir = path.join(tmp, "repo");
		try {
			await initGitRepo(repoDir);
			const commonDir = await resolveGitCommonDir(repoDir);
			assert.ok(commonDir);

			assert.equal(isProcessAlive(zombie.zombiePid), false);

			const gitLock = path.join(commonDir, GIT_WORKTREE_LOCK_FILENAME);
			await fsp.writeFile(
				gitLock,
				JSON.stringify({
					pid: zombie.zombiePid,
					host: os.hostname(),
					token: "zombie-git",
					op: "crashed",
					createdAt: Date.now(),
				}),
			);
			const gitRes = await withGitWorktreeLock(repoDir, "recover-zombie", async () => "git-ok", {
				timeoutMs: 2_000,
				staleMs: 60_000,
			});
			assert.equal(gitRes, "git-ok");
			assert.equal(fs.existsSync(gitLock), false);
		} finally {
			await zombie.cleanup();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("protects live local PID locks in withGitWorktreeLock even past staleMs and refuses symlink locks via O_NOFOLLOW", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i4143-live-symlink-"));
		const repoDir = path.join(tmp, "repo");
		try {
			await initGitRepo(repoDir);
			const commonDir = await resolveGitCommonDir(repoDir);
			assert.ok(commonDir);

			// 1. Live local PID in git-lock with ancient mtime MUST NOT be stolen even when ageMs >> staleMs
			const gitLock = path.join(commonDir, GIT_WORKTREE_LOCK_FILENAME);
			const oldDate = new Date(Date.now() - 120_000);
			await fsp.writeFile(
				gitLock,
				JSON.stringify({
					pid: process.pid,
					host: os.hostname(),
					token: "live-holder-no-heartbeat",
					op: "long-sync-io",
					createdAt: Date.now() - 120_000,
				}),
			);
			await fsp.utimes(gitLock, oldDate, oldDate);

			await assert.rejects(
				() =>
					withGitWorktreeLock(repoDir, "must-not-steal", async () => "stolen", {
						timeoutMs: 150,
						staleMs: 100,
					}),
				/Timed out waiting for git worktree lock/,
			);
			assert.equal(fs.existsSync(gitLock), true, "live local holder's git lock must remain intact");
			await fsp.unlink(gitLock);

			// 2. Symlinked Git lockfiles are never followed or unlinked
			const victim = path.join(tmp, "victim.txt");
			const victimBody = JSON.stringify({
				pid: 99999991,
				host: os.hostname(),
				token: "dead-victim",
				createdAt: Date.now() - 120_000,
			});
			await fsp.writeFile(victim, victimBody, "utf8");
			await fsp.utimes(victim, oldDate, oldDate);

			await fsp.symlink(victim, gitLock);
			await assert.rejects(
				() => withGitWorktreeLock(repoDir, "symlink-test", async () => "bad", { timeoutMs: 120, staleMs: 100 }),
				/Timed out waiting for git worktree lock/,
			);
			assert.equal((await fsp.lstat(gitLock)).isSymbolicLink(), true);
			assert.equal(await fsp.readFile(victim, "utf8"), victimBody);
			await fsp.unlink(gitLock);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

describe("macOS strict Seatbelt grants proxy socket write literals and injects wrapped OAR temp configs", () => {
	it("grants both file-read* and file-write* literals for real Unix proxy sockets (ctx + bg) while denying writes to non-socket files", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i4142-sock-"));
		const wt = path.join(tmp, "wt");
		const fakeSb = path.join(tmp, "fake-sandbox-exec");
		const ctxSockPath = path.join(tmp, "cp-ctx.sock");
		const bgSockPath = path.join(tmp, "cp-bg.sock");
		const fakeNonSock = path.join(tmp, "not-a-socket.txt");
		const deniedSockPath = path.join(tmp, "denied", "cp-denied.sock");

		await fsp.mkdir(wt, { recursive: true });
		await fsp.mkdir(path.dirname(deniedSockPath), { recursive: true });
		await fsp.writeFile(fakeSb, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		await fsp.writeFile(fakeNonSock, "plain-file");

		const ctxSrv = await listenUnixSocket(ctxSockPath);
		const bgSrv = await listenUnixSocket(bgSockPath);
		const deniedSrv = await listenUnixSocket(deniedSockPath);

		try {
			// Test both RW (writeScope: ["."]) and RO (writeScope: []) modes
			for (const writeScope of [["."], []] as const) {
				const launch = prepareStrictSandboxLaunch({
					command: "/bin/echo",
					args: ["ok"],
					cwd: wt,
					policy: { worktreeRoot: wt, writeScope },
					env: {
						PATH: "/usr/bin:/bin",
						LEAF_CTX_PROXY_SOCK: ctxSockPath,
						LEAF_BG_PROXY_SOCK: bgSockPath,
					},
					platform: "darwin",
					seatbeltBin: fakeSb,
				});
				try {
					const profIdx = launch.args.indexOf("-f");
					assert.ok(profIdx >= 0);
					const sbText = fs.readFileSync(launch.args[profIdx + 1]!, "utf8");
					const allowReadBlock = sbText.slice(sbText.indexOf("(allow file-read*"), sbText.indexOf("(deny file-write*"));
					const allowWriteBlock = sbText.slice(
						sbText.indexOf("(allow file-write*"),
						sbText.indexOf(";; Network egress policy"),
					);
					const normCtx = darwinNorm(ctxSockPath);
					const normBg = darwinNorm(bgSockPath);

					assert.ok(
						allowReadBlock.includes(`(literal "${normCtx}")`),
						`writeScope=${JSON.stringify(writeScope)} must allow file-read* literal for LEAF_CTX_PROXY_SOCK`,
					);
					assert.ok(
						allowWriteBlock.includes(`(literal "${normCtx}")`),
						`writeScope=${JSON.stringify(writeScope)} must allow file-write* literal for LEAF_CTX_PROXY_SOCK (connect EPERM fix)`,
					);
					assert.ok(
						allowReadBlock.includes(`(literal "${normBg}")`),
						`writeScope=${JSON.stringify(writeScope)} must allow file-read* literal for LEAF_BG_PROXY_SOCK`,
					);
					assert.ok(
						allowWriteBlock.includes(`(literal "${normBg}")`),
						`writeScope=${JSON.stringify(writeScope)} must allow file-write* literal for LEAF_BG_PROXY_SOCK (connect EPERM fix)`,
					);
					assert.equal(launch.env.LEAF_CTX_PROXY_SOCK, ctxSockPath);
					assert.equal(launch.env.LEAF_BG_PROXY_SOCK, bgSockPath);
				} finally {
					launch.cleanup?.();
				}
			}

			// Regular file pointed to by LEAF_CTX_PROXY_SOCK MUST NOT receive file-write* permission
			const nonSockLaunch = prepareStrictSandboxLaunch({
				command: "/bin/echo",
				args: ["ok"],
				cwd: wt,
				policy: { worktreeRoot: wt, writeScope: [] },
				env: {
					PATH: "/usr/bin:/bin",
					LEAF_CTX_PROXY_SOCK: fakeNonSock,
					LEAF_BG_PROXY_SOCK: deniedSockPath,
				},
				hostEnv: {
					PATH: "/usr/bin:/bin",
					LEAF_SANDBOX_DENY_READ: path.dirname(deniedSockPath),
				},
				platform: "darwin",
				seatbeltBin: fakeSb,
			});
			try {
				const sbText = fs.readFileSync(nonSockLaunch.args[1]!, "utf8");
				const allowWriteBlock = sbText.slice(
					sbText.indexOf("(allow file-write*"),
					sbText.indexOf(";; Network egress policy"),
				);
				assert.equal(
					allowWriteBlock.includes(darwinNorm(fakeNonSock)),
					false,
					"non-socket regular file MUST NEVER receive file-write* via LEAF_CTX_PROXY_SOCK",
				);
				assert.equal(
					allowWriteBlock.includes(darwinNorm(deniedSockPath)),
					false,
					"denyRead socket MUST NEVER receive file-write*",
				);
				assert.equal(nonSockLaunch.env.LEAF_BG_PROXY_SOCK, undefined, "denyRead proxy sock env must be scrubbed");
			} finally {
				nonSockLaunch.cleanup?.();
			}

			// Offline profile with extraSocketPaths also allows network-outbound literal for Unix socket connect(2)
			const offlineSockProfile = generateSeatbeltProfile({
				homeDir: "/Users/alice",
				worktreePath: "/Users/alice/worktrees/wt-1",
				policy: { allowNetwork: false },
				extraSocketPaths: ["/tmp/leaf-cp-501/cp-1.sock"],
			});
			assert.ok(offlineSockProfile.includes('(literal "/private/tmp/leaf-cp-501/cp-1.sock")'));
			assert.ok(
				offlineSockProfile.includes('(allow network-outbound\n  (literal "/private/tmp/leaf-cp-501/cp-1.sock")'),
				"offline profile with extraSocketPaths must allow network-outbound on the socket literal",
			);
			assert.throws(
				() =>
					generateSeatbeltProfile({
						homeDir: "/Users/alice",
						worktreePath: "/Users/alice/worktrees/wt-1",
						extraSocketPaths: ["/Users/alice/.ssh/agent.sock"],
					}),
				(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_PATH",
			);
		} finally {
			await ctxSrv.close();
			await bgSrv.close();
			await deniedSrv.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("wrapped OAR macOS strict launch injects runtime --mcp-config / --system-prompt-file / OPENCODE_CONFIG_CONTENT into sibling 0600 .sb profile", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i4142-oar-wrap-"));
		const wt = path.join(tmp, "wt");
		const hostTmp = path.join(tmp, "host-tmp");
		const oarMcpDir = path.join(hostTmp, "oar-mcp-001");
		const oarPromptDir = path.join(hostTmp, "oar-prompt-002");
		const oarOpencodeDir = path.join(hostTmp, "oar-opencode-003");
		const decoyDir = path.join(hostTmp, "not-oar-dir");

		await Promise.all([
			fsp.mkdir(wt, { recursive: true }),
			fsp.mkdir(oarMcpDir, { recursive: true }),
			fsp.mkdir(oarPromptDir, { recursive: true }),
			fsp.mkdir(oarOpencodeDir, { recursive: true }),
			fsp.mkdir(decoyDir, { recursive: true }),
		]);

		const oarMcp = path.join(oarMcpDir, "mcp.json");
		const oarPrompt = path.join(oarPromptDir, "sys.txt");
		const oarOpencode = path.join(oarOpencodeDir, "inst.md");
		const decoyFile = path.join(decoyDir, "decoy.json");
		const captureFile = path.join(tmp, "captured-sandbox-exec.json");
		const probeSb = path.join(tmp, "probe-sandbox-exec.mjs");

		await Promise.all([
			fsp.writeFile(oarMcp, '{"mcpServers":{}}'),
			fsp.writeFile(oarPrompt, "system prompt"),
			fsp.writeFile(oarOpencode, "opencode instructions"),
			fsp.writeFile(decoyFile, '{"decoy":true}'),
			fsp.writeFile(
				probeSb,
				[
					`#!${process.execPath}`,
					'import fs from "node:fs";',
					"const args = process.argv.slice(2);",
					'const fIdx = args.indexOf("-f");',
					"const profilePath = fIdx >= 0 ? args[fIdx + 1] : null;",
					"const profileMode = profilePath ? fs.statSync(profilePath).mode & 0o777 : null;",
					'const profileContent = profilePath ? fs.readFileSync(profilePath, "utf8") : "";',
					`fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ args, profilePath, profileMode, profileContent }));`,
				].join("\n"),
				{ mode: 0o755 },
			),
		]);

		const driver = createSandboxDriver({
			mode: "strict",
			platform: "darwin",
			seatbeltBin: probeSb,
		});
		const spawner = createSandboxProcessSpawner({
			driver,
			policy: { worktreeRoot: wt, writeScope: ["."] },
			baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: hostTmp },
		});

		const wrapped = await spawner.createLaunchWrapper()({
			targetBin: "/usr/bin/env",
			targetBaseArgs: ["echo", "base"],
			cwd: wt,
			env: {},
		});

		const baseProfIdx = wrapped.prefixArgs.indexOf("-f");
		assert.ok(baseProfIdx >= 0, "wrapped prefixArgs must expose base Seatbelt -f profilePath");
		const baseProfilePath = wrapped.prefixArgs[baseProfIdx + 1]!;
		const profileDir = path.dirname(baseProfilePath);

		try {
			// Simulate `@botiverse/oar` invoking the wrapped command LATER with dynamic oar-* temp files
			await execFile(
				wrapped.bin,
				[
					...wrapped.prefixArgs,
					"--mcp-config",
					oarMcp,
					"--system-prompt-file",
					oarPrompt,
					"--mcp-config",
					decoyFile,
				],
				{
					cwd: wrapped.cwd,
					env: {
						...wrapped.env,
						OPENCODE_CONFIG_CONTENT: JSON.stringify({ instructions: [oarOpencode, decoyFile] }),
					},
				},
			);

			const captured = JSON.parse(await fsp.readFile(captureFile, "utf8")) as {
				args: string[];
				profilePath: string;
				profileMode: number;
				profileContent: string;
			};

			assert.notEqual(captured.profilePath, baseProfilePath, "must generate an injected sibling .sb profile");
			assert.equal(path.dirname(captured.profilePath), profileDir, "injected .sb must live in the private profileDir");
			assert.equal(captured.profileMode, 0o600, "injected .sb must have 0600 permissions");

			const hardDenyReadIdx = captured.profileContent.lastIndexOf("\n(deny file-read*");
			const lastDenyWriteIdx = captured.profileContent.lastIndexOf("(deny file-write*");
			assert.ok(hardDenyReadIdx > 0 && lastDenyWriteIdx > hardDenyReadIdx);

			const beforeHardDeny = captured.profileContent.slice(0, hardDenyReadIdx);
			const tailDenyWrite = captured.profileContent.slice(lastDenyWriteIdx);

			for (const expectedFile of [oarMcp, oarPrompt, oarOpencode]) {
				const norm = darwinNorm(expectedFile);
				assert.ok(
					beforeHardDeny.includes(`(literal "${norm}")`),
					`injected profile must allow read literal for ${norm} before final hard denies`,
				);
				assert.ok(
					tailDenyWrite.includes(`(literal "${norm}")`),
					`injected profile must deny writes to OAR temp file ${norm}`,
				);
			}
			assert.equal(
				captured.profileContent.includes(darwinNorm(decoyFile)),
				false,
				"non-oar-* temp file must NEVER be injected into Seatbelt profile",
			);
		} finally {
			await wrapped.cleanup?.();
			assert.equal(fs.existsSync(profileDir), false, "cleanup must delete profileDir including injected .sb");
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

describe("LEAF_SANDBOX_MODE=strict never emits false deprecation warning and dead mac-policy.ts is removed", () => {
	it("treats LEAF_SANDBOX_MODE=strict as active fail-closed StrictSandboxDriver with zero misleading deprecation warnings", () => {
		assert.equal(parseSandboxModeEnv({ LEAF_SANDBOX_MODE: "strict" }), "strict");
		const driver = createSandboxDriver({ env: { LEAF_SANDBOX_MODE: "strict", PATH: process.env.PATH } });
		assert.ok(driver instanceof StrictSandboxDriver);
		assert.equal(driver.mode, "strict");

		const warnings: string[] = [];
		const warned = warnStrictSandboxModeDeprecatedOnce((msg) => warnings.push(msg));
		assert.equal(warned, false, "warnStrictSandboxModeDeprecatedOnce must never emit deprecation warning for active strict mode");
		assert.deepEqual(warnings, []);
	});

	it("removes dead mac-policy.ts / mac-policy-schema.ts modules and their zero-caller barrel exports", () => {
		const sandboxDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../src/sandbox");
		assert.equal(fs.existsSync(path.join(sandboxDir, "mac-policy.ts")), false);
		assert.equal(fs.existsSync(path.join(sandboxDir, "mac-policy-schema.ts")), false);

		const barrelRecord = execdBarrel as Record<string, unknown>;
		for (const deadSymbol of [
			"evaluateMacPolicyCommand",
			"loadMacPolicy",
			"saveMacPolicy",
			"parseMacPolicy",
			"validateMacPolicy",
			"computeMacPolicyHash",
			"resolveMacPolicyPath",
			"createDefaultMacPolicy",
			"MacPolicyError",
		]) {
			assert.equal(deadSymbol in barrelRecord, false, `dead symbol ${deadSymbol} must not be exported from @leaf/execd`);
		}
	});
});

describe("Git worktree lock recovery cooldown & contention backoff", () => {
	it("skips per-acquisition worktrees directory scans inside the cooldown window and recovers on lock error", async () => {
		resetGitWorktreeLockRecoveryCooldownForTests();
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-lock-cooldown-"));
		const repoDir = path.join(tmp, "repo");
		try {
			await initGitRepo(repoDir);
			const commonDir = await resolveGitCommonDir(repoDir);
			assert.ok(commonDir);
			const worktreesDir = path.join(commonDir, "worktrees");
			await fsp.mkdir(path.join(worktreesDir, "wt-stale"), { recursive: true });

			const origReaddir = fsp.readdir;
			let worktreeDirScans = 0;
			(fsp as unknown as { readdir: typeof fsp.readdir }).readdir = (async (
				...args: Parameters<typeof fsp.readdir>
			) => {
				if (String(args[0]) === worktreesDir) {
					worktreeDirScans += 1;
				}
				return origReaddir(...args);
			}) as typeof fsp.readdir;

			try {
				await withGitWorktreeLock(repoDir, "first-acq", async () => "ok-1");
				assert.equal(worktreeDirScans, 1, "cold acquisition should run initial recovery once");

				for (let i = 0; i < 10; i += 1) {
					await withGitWorktreeLock(repoDir, `fast-acq-${i}`, async () => `ok-${i}`);
				}
				assert.equal(
					worktreeDirScans,
					1,
					"uncontended acquisitions within 10s cooldown must not walk .git/worktrees",
				);

				// A transient worktree lock error inside fn resets cooldown and triggers immediate recovery
				await assert.rejects(
					() =>
						withGitWorktreeLock(repoDir, "failed-op", async () => {
							throw new Error("fatal: Unable to create '.git/worktrees/wt-stale/locked': File exists.");
						}),
					/File exists/,
				);
				assert.ok(
					worktreeDirScans >= 2,
					"lock error inside critical section must trigger recovery immediately",
				);
			} finally {
				(fsp as unknown as { readdir: typeof fsp.readdir }).readdir = origReaddir;
				resetGitWorktreeLockRecoveryCooldownForTests();
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});
