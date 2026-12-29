import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { IDLE_PSI_PATHS } from "../../../scripts/run-tests.mjs";
import { createHarnessSession, MockHarnessDriver, prepareSeededHome } from "../../harness/src/index.ts";
import { createAdmissionController } from "../src/admission/psi-cgroup.ts";
import { PersistentDelegateSessionPool } from "../src/delegate/persistent-pool.ts";
import { type ActiveDelegateEntry, type ExecdDelegateAdapterHandle, runExecdDelegate } from "../src/delegate/rpc-runner.ts";
import { ExecdClient, ExecdDaemon } from "../src/index.ts";
import { buildBwrapArgs, probeBwrapAvailable, resolveBwrapBin } from "../src/sandbox/bwrap.ts";
import { createSandboxDriver, ensureAccessibleChildTmpEnv, removeExecdWorkerTmpDir, resolveExecdWorkerTmpDir } from "../src/sandbox/driver.ts";
import { sanitizeSandboxChildEnv } from "../src/sandbox/env-sanitize.ts";
import { BackgroundTaskRegistry } from "../src/tools/background-tasks.ts";
import { createBashAdmissionController, filterRuntimeEnv } from "../src/tools/bash-admission.ts";
import { cancelDaemonDelegateOrActor, type DaemonToolHandlerDeps, handleDaemonExecuteTool, killDaemonActor } from "../src/tools/daemon-tool-handler.ts";
import { WorkDirRefTracker } from "../src/worktree/validation.ts";
import { DEFAULT_RO_ROOT_MAX_PATH_BYTES, isShadowedByLinuxBwrap, probeWritableTempParent, resolveRoRootTmpBase } from "./helpers/ro-root-tmpdir.ts";

// --- Consolidated bwrap cache and terminal eviction tests ---
describe("bwrap ephemeral tool caches & execd terminal delegate-home eviction", () => {
	const tmpDirs: string[] = [];
	const mkTmp = (prefix: string): string => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
		tmpDirs.push(dir);
		return dir;
	};

	afterEach(() => {
		for (const dir of tmpDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("allows NPM_CONFIG_CACHE, PIP_CACHE_DIR, UV_CACHE_DIR, GOCACHE in sanitizeSandboxChildEnv", () => {
		const sanitized = sanitizeSandboxChildEnv({
			PATH: "/usr/bin:/bin",
			XDG_CACHE_HOME: "/tmp/.cache",
			NPM_CONFIG_CACHE: "/tmp/.npm",
			PIP_CACHE_DIR: "/tmp/.pip",
			UV_CACHE_DIR: "/tmp/.uv",
			GOCACHE: "/tmp/.gocache",
			SECRET_API_TOKEN: "must-be-stripped",
		});
		assert.equal(sanitized.XDG_CACHE_HOME, "/tmp/.cache");
		assert.equal(sanitized.NPM_CONFIG_CACHE, "/tmp/.npm");
		assert.equal(sanitized.PIP_CACHE_DIR, "/tmp/.pip");
		assert.equal(sanitized.UV_CACHE_DIR, "/tmp/.uv");
		assert.equal(sanitized.GOCACHE, "/tmp/.gocache");
		assert.equal(sanitized.SECRET_API_TOKEN, undefined);
	});

	it("buildBwrapArgs pre-creates 0700 /tmp cache dirs and redirects tool caches unless explicitly inside worktreeRoot", () => {
		const worktreeRoot = mkTmp("leaf-i2680-bwrap-wt-");
		const insideCache = path.join(worktreeRoot, ".local-npm-cache");
		const spec = buildBwrapArgs({
			bwrapBin: "bwrap",
			command: "/bin/true",
			args: [],
			cwd: worktreeRoot,
			policy: {
				worktreeRoot,
				writeScope: ["."],
			},
			env: {
				PATH: "/usr/bin:/bin",
				HOME: "/dev/shm/leaf-delegate-homes-1000/agy/del-test",
				XDG_CACHE_HOME: "/dev/shm/leaf-delegate-homes-1000/agy/del-test/.cache",
				NPM_CONFIG_CACHE: insideCache,
				PIP_CACHE_DIR: "/var/lib/leaf/pip-cache",
				UV_CACHE_DIR: "",
				GOCACHE: "/home/user/.cache/go-build",
			},
		});

		const joined = spec.args.join(" ");
		for (const dir of ["/tmp/.cache", "/tmp/.npm", "/tmp/.pip", "/tmp/.uv", "/tmp/.gocache"]) {
			assert.ok(
				joined.includes(`--perms 0700 --dir ${dir}`),
				`Expected bwrap args to pre-create 0700 ${dir}, got: ${joined}`,
			);
		}
		assert.equal(spec.env.XDG_CACHE_HOME, "/tmp/.cache");
		assert.equal(spec.env.NPM_CONFIG_CACHE, insideCache, "cache explicitly inside worktreeRoot should be preserved");
		assert.equal(spec.env.PIP_CACHE_DIR, "/tmp/.pip");
		assert.equal(spec.env.UV_CACHE_DIR, "/tmp/.uv");
		assert.equal(spec.env.GOCACHE, "/tmp/.gocache");

		// NB4 + R2-B1: when extraWritablePaths includes seedHome (as sandbox-spawner.ts does for
		// persistent delegate homes) and writeScope narrows writableRoots inside worktreeRoot:
		//  - XDG_CACHE_HOME inside extraWritablePaths ([seedHome]) MUST still redirect to /tmp/.cache
		//  - cache inside writable worktree subpath MUST be preserved
		//  - cache inside read-only worktree subpath (outside writeScope) MUST redirect to /tmp/.pip
		const seedHome = mkTmp("leaf-i2680-bwrap-seedhome-");
		const narrowedSrc = path.join(worktreeRoot, "src");
		fs.mkdirSync(narrowedSrc, { recursive: true });
		const insideNarrowed = path.join(narrowedSrc, ".npm-cache");
		const outsideNarrowed = path.join(worktreeRoot, ".root-pip-cache");
		const seedHomeCache = path.join(seedHome, ".cache");
		const narrowedSpec = buildBwrapArgs({
			bwrapBin: "bwrap",
			command: "/bin/true",
			args: [],
			cwd: worktreeRoot,
			extraWritablePaths: [seedHome],
			policy: {
				worktreeRoot,
				writeScope: ["src"],
			},
			env: {
				PATH: "/usr/bin:/bin",
				HOME: seedHome,
				XDG_CACHE_HOME: seedHomeCache,
				NPM_CONFIG_CACHE: insideNarrowed,
				PIP_CACHE_DIR: outsideNarrowed,
			},
		});
		const realSeedHome = fs.realpathSync(seedHome);
		assert.ok(
			narrowedSpec.args.includes(realSeedHome),
			`R3-B1: expected extraWritablePaths seedHome (${realSeedHome}) to be bind-mounted writable in bwrap args`,
		);
		assert.equal(
			narrowedSpec.env.XDG_CACHE_HOME,
			"/tmp/.cache",
			"R2-B1: XDG_CACHE_HOME under extraWritablePaths seedHome must redirect to /tmp/.cache",
		);
		assert.equal(
			narrowedSpec.env.NPM_CONFIG_CACHE,
			insideNarrowed,
			"cache inside narrowed writableRoots must be preserved",
		);
		assert.equal(
			narrowedSpec.env.PIP_CACHE_DIR,
			"/tmp/.pip",
			"cache inside worktreeRoot but outside narrowed writableRoots must redirect to /tmp",
		);
	});

	it("runs inside live bwrap (when available) with 0700 /tmp/.cache and keeps bin/ctx V8 compile cache active", (t) => {
		if (process.platform !== "linux") {
			t.skip("bwrap is Linux-only");
			return;
		}
		let bwrapBin: string;
		try {
			bwrapBin = resolveBwrapBin();
			probeBwrapAvailable(bwrapBin);
		} catch (err) {
			t.skip(`bwrap unavailable in this environment: ${err instanceof Error ? err.message : String(err)}`);
			return;
		}
		const worktreeRoot = mkTmp("leaf-i2680-live-bwrap-");
		const spec = buildBwrapArgs({
			bwrapBin,
			command: process.execPath,
			args: [
				"-e",
				`
					const fs = require('node:fs');
					const dirs = ['/tmp/.cache', '/tmp/.npm', '/tmp/.pip', '/tmp/.uv', '/tmp/.gocache'];
					const modes = Object.fromEntries(dirs.map((d) => [d, (fs.lstatSync(d).mode & 0o777).toString(8)]));
					console.log(JSON.stringify({
						modes,
						XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
						NPM_CONFIG_CACHE: process.env.NPM_CONFIG_CACHE,
						PIP_CACHE_DIR: process.env.PIP_CACHE_DIR,
						UV_CACHE_DIR: process.env.UV_CACHE_DIR,
						GOCACHE: process.env.GOCACHE,
					}));
				`,
			],
			cwd: worktreeRoot,
			policy: {
				worktreeRoot,
				writeScope: ["."],
			},
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: worktreeRoot },
		});
		const stdout = execFileSync(spec.bin, spec.args, { env: spec.env, encoding: "utf8" }).trim();
		const parsed = JSON.parse(stdout) as {
			modes: Record<string, string>;
			XDG_CACHE_HOME: string;
			NPM_CONFIG_CACHE: string;
			PIP_CACHE_DIR: string;
			UV_CACHE_DIR: string;
			GOCACHE: string;
		};
		for (const d of ["/tmp/.cache", "/tmp/.npm", "/tmp/.pip", "/tmp/.uv", "/tmp/.gocache"]) {
			assert.equal(parsed.modes[d], "700", `expected ${d} to have mode 0700`);
		}
		assert.equal(parsed.XDG_CACHE_HOME, "/tmp/.cache");
		assert.equal(parsed.NPM_CONFIG_CACHE, "/tmp/.npm");
		assert.equal(parsed.PIP_CACHE_DIR, "/tmp/.pip");
		assert.equal(parsed.UV_CACHE_DIR, "/tmp/.uv");
		assert.equal(parsed.GOCACHE, "/tmp/.gocache");
	});

	it("evicts actor persistent delegate home on actor.kill and terminal delegate.cancel, but NOT on non-terminal cancel", async () => {
		const root = mkTmp("leaf-i2680-execd-evict-");
		const env: NodeJS.ProcessEnv = { LEAF_DELEGATE_HOMES_DIR: root };
		const pool = new PersistentDelegateSessionPool(60_000);
		const activeDelegates = new Map<string, ActiveDelegateEntry>();
		const backgroundTasks = new BackgroundTaskRegistry({ log: () => {} });

		const makeDeps = (): DaemonToolHandlerDeps => ({
			env,
			socketPath: path.join(root, "execd.sock"),
			startedAt: Date.now(),
			admission: {} as DaemonToolHandlerDeps["admission"],
			bashAdmission: {} as DaemonToolHandlerDeps["bashAdmission"],
			backgroundTasks,
			workDirTracker: {} as DaemonToolHandlerDeps["workDirTracker"],
			inFlightControllers: new Map(),
			activeDelegates,
			delegateAdapter: {
				persistentPool: pool,
				closeSession: async (actorId: string) => pool.closeActor(actorId),
				disposeAll: async () => pool.disposeAll(),
			} as unknown as ExecdDelegateAdapterHandle,
			resolveSandboxForActor: () => ({}) as ReturnType<DaemonToolHandlerDeps["resolveSandboxForActor"]>,
			validateWorktree: () => ({ realWorktreeRoot: root, realWorkDir: root }),
			forbiddenWorktreeRoots: [],
			worktreeGcOptions: false,
			getActiveWorkDirs: () => [],
			onWorktreeGcReport: () => {},
			log: () => {},
		});

		try {
			// 1. actor.kill closes warm pooled session (releasing its lease) AND immediately evicts persistent home
			const killHome = await prepareSeededHome({
				mode: "persistent",
				persistentRootDir: root,
				slotId: "agy",
				actorId: "del-kill-target",
				trackActiveLease: true,
			});
			const stubKillSession = createHarnessSession(await new MockHarnessDriver().open({ cwd: process.cwd() }));
			await pool.retain({
				key: "k-kill",
				actorId: "del-kill-target",
				provider: "agy",
				session: stubKillSession,
				seededHome: killHome,
				lastUsedAt: Date.now(),
			});
			assert.equal(fs.existsSync(killHome.homeDir), true);

			const deps = makeDeps();
			await killDaemonActor(deps, "del-kill-target", "actor.kill");
			assert.equal(fs.existsSync(killHome.homeDir), false, "actor.kill must evict actor persistent delegate home");

			// 2. Non-terminal delegate.cancel (e.g. turn_cancelled) must NOT evict persistent delegate home
			const cancelNonTerminalHome = await prepareSeededHome({
				mode: "persistent",
				persistentRootDir: root,
				slotId: "agy",
				actorId: "del-nonterminal-cancel",
				trackActiveLease: true,
			});
			await cancelNonTerminalHome.cleanup();
			await cancelDaemonDelegateOrActor(deps, {
				actorId: "del-nonterminal-cancel",
				reason: "turn_cancelled",
			});
			assert.equal(
				fs.existsSync(cancelNonTerminalHome.homeDir),
				true,
				"non-terminal delegate.cancel must preserve persistent delegate home",
			);

			// 3. Terminal delegate.cancel (reason: actor_closed) MUST evict persistent delegate home
			await cancelDaemonDelegateOrActor(deps, {
				actorId: "del-nonterminal-cancel",
				reason: "actor_closed",
			});
			assert.equal(
				fs.existsSync(cancelNonTerminalHome.homeDir),
				false,
				"terminal delegate.cancel (actor_closed) must evict persistent delegate home",
			);

			// 4. B1: In-flight delegate holding live lease aborted by killDaemonActor & terminal cancel
			//    (killed_by_cli / terminal:true) waits for drain and deterministically evicts persistent home.
			for (const mode of ["killDaemonActor", "killed_by_cli", "terminal_flag"] as const) {
				const actorId = `del-inflight-${mode}`;
				const inflightHome = await prepareSeededHome({
					mode: "persistent",
					persistentRootDir: root,
					slotId: "agy",
					actorId,
					trackActiveLease: true,
				});
				const controller = new AbortController();
				let resolveDone!: () => void;
				const done = new Promise<void>((r) => {
					resolveDone = r;
				});
				const runId = `run-${mode}`;
				const entry: ActiveDelegateEntry = {
					controller,
					lease: null,
					actorId,
					persistentHomeDir: inflightHome.homeDir,
					evictHomeOnExit: false,
					done,
				};
				activeDelegates.set(runId, entry);
				controller.signal.addEventListener(
					"abort",
					() => {
						// Simulate realistic async teardown releasing the lease after 80ms
						setTimeout(async () => {
							await inflightHome.cleanup();
							activeDelegates.delete(runId);
							resolveDone();
						}, 80);
					},
					{ once: true },
				);

				if (mode === "killDaemonActor") {
					await killDaemonActor(deps, actorId, "actor.kill");
				} else if (mode === "killed_by_cli") {
					await cancelDaemonDelegateOrActor(deps, { actorId, reason: "killed_by_cli" });
				} else {
					await cancelDaemonDelegateOrActor(deps, {
						actorId,
						reason: "custom_operator_reason",
						terminal: true,
					});
				}
				assert.equal(entry.evictHomeOnExit, true, `${mode} must mark in-flight entry evictHomeOnExit=true`);
				assert.equal(
					fs.existsSync(inflightHome.homeDir),
					false,
					`${mode} must wait for in-flight delegate drain and deterministically evict persistent home`,
				);
			}
		} finally {
			await pool.disposeAll();
		}
	});

	it("B1 E2E: ExecdDaemon runExecdDelegate evicts persistent home post-drain on terminal cancel, but preserves on non-terminal cancel", async () => {
		const tmp = mkTmp("leaf-i2680-execd-e2e-");
		const homesRoot = path.join(tmp, "del-homes");
		const workDir = path.join(tmp, "work");
		const execdSock = path.join(tmp, "execd.sock");
		const mockAgy = path.join(tmp, "mock-agy-sleep.mjs");
		const readyFile = path.join(tmp, "ready.flag");
		fs.mkdirSync(workDir, { recursive: true });
		fs.writeFileSync(
			mockAgy,
			[
				"#!/usr/bin/env node",
				"import fs from 'node:fs';",
				`fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));`,
				"console.log(JSON.stringify({ type: 'session', conversationId: 'conv-e2e-1' }));",
				"setInterval(() => {}, 1000);",
			].join("\n"),
			{ mode: 0o755 },
		);

		const env: NodeJS.ProcessEnv = {
			...process.env,
			LEAF_DELEGATE_AGY_BIN: mockAgy,
			LEAF_HARNESS_DRIVER: "agy-stream-json",
			LEAF_DELEGATE_HOMES_DIR: homesRoot,
			LEAF_SANDBOX_MODE: "local",
			LEAF_EXECD_AUTH_TOKEN: "",
		};
		const daemon = new ExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: execdSock,
			authToken: "",
			sandboxMode: "local",
			env,
			log: () => {},
		});
		const client = new ExecdClient({ socketPath: execdSock, authToken: "", env });

		const waitForReady = async (): Promise<void> => {
			const deadline = Date.now() + 5_000;
			while (Date.now() < deadline) {
				if (fs.existsSync(readyFile)) return;
				await new Promise((r) => setTimeout(r, 25));
			}
			throw new Error("Timed out waiting for mock agy child to start");
		};

		try {
			await daemon.start();

			// 1. Non-terminal cancel preserves persistent home after abort
			const nonTermRun = client.runDelegate({
				provider: "agy",
				prompt: "stay alive non-terminal",
				worktreeRoot: workDir,
				workDir,
				actorId: "del-e2e-nonterm",
				runId: "run-e2e-nonterm",
			});
			await waitForReady();
			const expectedNonTermHome = path.join(homesRoot, "agy", "del-e2e-nonterm");
			assert.equal(fs.existsSync(expectedNonTermHome), true, "persistent home must exist while running");

			await client.cancelDelegate({ actorId: "del-e2e-nonterm", reason: "turn_cancelled" });
			const nonTermRes = await nonTermRun;
			assert.equal(nonTermRes.aborted, true);
			assert.equal(fs.existsSync(expectedNonTermHome), true, "non-terminal cancel must preserve persistent home");

			// 2. Terminal cancel (terminal: true) while in-flight evicts persistent home deterministically
			fs.rmSync(readyFile, { force: true });
			const termRun = client.runDelegate({
				provider: "agy",
				prompt: "stay alive terminal",
				worktreeRoot: workDir,
				workDir,
				actorId: "del-e2e-term",
				runId: "run-e2e-term",
			});
			await waitForReady();
			const expectedTermHome = path.join(homesRoot, "agy", "del-e2e-term");
			assert.equal(fs.existsSync(expectedTermHome), true, "persistent home must exist while running");

			await client.cancelDelegate({ actorId: "del-e2e-term", reason: "actor_closed", terminal: true });
			const termRes = await termRun;
			assert.equal(termRes.aborted, true);
			assert.equal(fs.existsSync(expectedTermHome), false, "terminal cancel while in-flight must evict persistent home");
		} finally {
			await client.close();
			await daemon.close();
		}
	});
});

// --- Consolidated ro root tmpdir fallback tests ---
describe("ro-root-tmpdir probe and EROFS fallback", () => {
	it("detects /tmp and /dev subtrees shadowed by Linux bwrap", () => {
		assert.equal(isShadowedByLinuxBwrap("/tmp"), true);
		assert.equal(isShadowedByLinuxBwrap("/tmp/nested"), true);
		assert.equal(isShadowedByLinuxBwrap("/dev"), true);
		assert.equal(isShadowedByLinuxBwrap("/dev/shm"), true);
		assert.equal(isShadowedByLinuxBwrap("/var/tmp"), false);
		assert.equal(isShadowedByLinuxBwrap("/opt/example-workspace/worktree"), false);
	});

	it("prefers /var/tmp when writable on Linux", () => {
		const probed: string[] = [];
		const result = resolveRoRootTmpBase({
			platform: "linux",
			env: {},
			cwd: "/opt/example-workspace/worktree",
			tmpdir: "/tmp",
			probeDir: (dir) => {
				probed.push(dir);
				return dir === "/var/tmp";
			},
		});
		assert.equal(result, "/var/tmp");
		assert.deepEqual(probed, ["/var/tmp"]);
	});

	it("falls back past EROFS /var/tmp, skips /tmp and /dev, and selects LEAF_TEST_RO_BASE or writable cwd", () => {
		const probedEnv: string[] = [];
		const fromEnv = resolveRoRootTmpBase({
			platform: "linux",
			env: { LEAF_TEST_RO_BASE: "/opt/writable-base" },
			cwd: "/opt/example-workspace/worktree",
			tmpdir: "/tmp",
			probeDir: (dir) => {
				probedEnv.push(dir);
				return dir === "/opt/writable-base";
			},
		});
		assert.equal(fromEnv, "/opt/writable-base");
		assert.deepEqual(probedEnv, ["/var/tmp", "/opt/writable-base"]);

		const probedCwd: string[] = [];
		const fromCwd = resolveRoRootTmpBase({
			platform: "linux",
			env: { LEAF_TEST_RO_BASE: "/dev/shm/ignored" },
			cwd: "/opt/example-workspace/worktree",
			tmpdir: "/tmp",
			probeDir: (dir) => {
				probedCwd.push(dir);
				return dir === "/opt/example-workspace/worktree";
			},
		});
		assert.equal(fromCwd, "/opt/example-workspace/worktree");
		assert.deepEqual(probedCwd, ["/var/tmp", "/opt/example-workspace/worktree"]);
	});

	it("enforces maxPathLength and returns null when no non-/tmp non-/dev parent is writable", () => {
		const tooLong = resolveRoRootTmpBase({
			platform: "linux",
			env: {},
			cwd: "/opt/example-workspace/very/long/worktree/path/that/would/overflow/af-unix-socket-length",
			tmpdir: "/tmp",
			maxPathLength: 40,
			probeDir: (dir) => dir !== "/var/tmp",
		});
		assert.equal(tooLong, null);

		const allRo = resolveRoRootTmpBase({
			platform: "linux",
			env: {},
			cwd: "/opt/example-workspace/ro",
			tmpdir: "/tmp",
			probeDir: () => false,
		});
		assert.equal(allRo, null);
	});

	it("returns tmpdir directly on non-Linux platforms", () => {
		const mac = resolveRoRootTmpBase({
			platform: "darwin",
			tmpdir: "/private/var/folders/xx",
			probeDir: () => {
				throw new Error("should not probe on non-Linux");
			},
		});
		assert.equal(mac, "/private/var/folders/xx");
	});

	it("probeWritableTempParent creates and removes probe directory cleanly", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leaf-i3612-probe-"));
		try {
			assert.equal(probeWritableTempParent(dir), true);
			assert.deepEqual(fs.readdirSync(dir), []);
			assert.equal(probeWritableTempParent(path.join(dir, "nonexistent")), false);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("NB2: enforces UTF-8 byte length (default 64 bytes) against multi-byte paths", () => {
		assert.equal(DEFAULT_RO_ROOT_MAX_PATH_BYTES, 64);
		// 22 CJK chars -> JS .length is 27 (<= 64), but UTF-8 byteLength is 5 + 66 = 71 (> 64)!
		const cjkPath = `/opt/${"中".repeat(22)}`;
		assert.ok(cjkPath.length < 64);
		assert.ok(Buffer.byteLength(cjkPath, "utf8") > 64);

		const probed: string[] = [];
		const rejected = resolveRoRootTmpBase({
			platform: "linux",
			candidates: [cjkPath],
			probeDir: (dir) => {
				probed.push(dir);
				return true;
			},
		});
		assert.equal(rejected, null);
		assert.deepEqual(probed, []);

		// 18 CJK chars -> UTF-8 byteLength is 5 + 54 = 59 (<= 64) -> accepted!
		const shortCjk = `/opt/${"中".repeat(18)}`;
		assert.ok(Buffer.byteLength(shortCjk, "utf8") <= 64);
		const accepted = resolveRoRootTmpBase({
			platform: "linux",
			candidates: [shortCjk],
			probeDir: () => true,
		});
		assert.equal(accepted, shortCjk);
	});

	it("NB2: resolves symlinks via fs.realpathSync, checks realpath UTF-8 byte length, and returns resolved path", () => {
		const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "leaf-nb2-sym-"));
		try {
			const shortTarget = path.join(sandbox, "t");
			const longTarget = path.join(sandbox, "very-long-real-directory-name-exceeding-unix-socket-budget-1234567890");
			fs.mkdirSync(shortTarget, { recursive: true });
			fs.mkdirSync(longTarget, { recursive: true });

			// Symlink under sandbox pointing to longTarget -> realpathSync expands to > 64 bytes -> rejected
			const shortLinkToLong = path.join(sandbox, "l1");
			fs.symlinkSync(longTarget, shortLinkToLong);
			// Even if we bypass /tmp shadowing check by using a custom dir or checking length directly,
			// test a real symlink outside /tmp if available or test via realpath expansion with a non-/tmp parent or explicit check.
			const realShortTarget = fs.realpathSync(shortTarget);
			const realLongTarget = fs.realpathSync(longTarget);
			assert.ok(Buffer.byteLength(realLongTarget, "utf8") > 64);
			// Symlink pointing into /tmp must be detected as shadowed via realpathSync
			assert.equal(isShadowedByLinuxBwrap(shortLinkToLong), true);

			// Create a symlink inside a non-/tmp writable dir if available (e.g. /var/tmp or cwd) to test end-to-end return of resolved realpath
			const nonTmpBase = resolveRoRootTmpBase({ maxPathLength: 200 });
			if (nonTmpBase && !isShadowedByLinuxBwrap(nonTmpBase)) {
				const holder = fs.mkdtempSync(path.join(nonTmpBase, "nb2-"));
				try {
					const realDir = path.join(holder, "real");
					const longRealDir = path.join(holder, "a".repeat(80));
					fs.mkdirSync(realDir);
					fs.mkdirSync(longRealDir);
					const linkToReal = path.join(holder, "s");
					const linkToLong = path.join(holder, "b");
					const linkToTmp = path.join(holder, "t");
					fs.symlinkSync(realDir, linkToReal);
					fs.symlinkSync(longRealDir, linkToLong);
					fs.symlinkSync(realShortTarget, linkToTmp);

					// 1. Symlink to /tmp target is rejected as shadowed
					assert.equal(
						resolveRoRootTmpBase({ platform: "linux", candidates: [linkToTmp], maxPathLength: 200 }),
						null,
					);
					// 2. Short symlink expanding past maxPathLength (64) is rejected
					assert.equal(
						resolveRoRootTmpBase({ platform: "linux", candidates: [linkToLong], maxPathLength: 64 }),
						null,
					);
					// 3. Valid symlink returns fs.realpathSync(linkToReal) === fs.realpathSync(realDir)
					const resolved = resolveRoRootTmpBase({
						platform: "linux",
						candidates: [linkToReal],
						maxPathLength: Math.max(64, Buffer.byteLength(fs.realpathSync(realDir), "utf8")),
					});
					assert.equal(resolved, fs.realpathSync(realDir));
					assert.notEqual(resolved, linkToReal);
				} finally {
					fs.rmSync(holder, { recursive: true, force: true });
				}
			}
		} finally {
			fs.rmSync(sandbox, { recursive: true, force: true });
		}
	});
});

// --- Consolidated execd accessible tmpdir tests ---
function safeTestTmpBase(): string {
	if (process.platform !== "win32") {
		try {
			fs.accessSync("/tmp", fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
			return "/tmp";
		} catch {
			// fall through
		}
	}
	return os.tmpdir();
}

// Codex 0.179 checks this fixed path regardless of HOME, TMPDIR or XDG_RUNTIME_DIR.
// An outer Codex sandbox hides it under a read-only mode-000 tmpfs.
function maskedCodexSocketDir(): string | undefined {
	const dir = path.join(fs.realpathSync("/tmp"), `codex-daemon-${process.geteuid!()}`);
	const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
	if (!stat?.isDirectory() || (stat.mode & 0o777) !== 0) return;
	const masked = fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n").some((line) => {
		const [, , , , target, options] = line.split(" ");
		return target === dir && options.split(",").includes("ro") && line.includes(" - tmpfs ");
	});
	return masked ? dir : undefined;
}

describe("execd accessible per-UID worker TMPDIR containment", () => {
	const tempDirs: string[] = [];
	const lockedDirs: string[] = [];

	afterEach(() => {
		for (const dir of lockedDirs.splice(0)) {
			try { fs.chmodSync(dir, 0o700); } catch {}
		}
		for (const dir of tempDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("ensureAccessibleChildTmpEnv rebinds inaccessible/missing TMPDIR/TEMP/TMP to an execd-owned 0700 per-UID dir", () => {
		const base = fs.mkdtempSync(path.join(safeTestTmpBase(), "leaf-i3748-execd-tmp-"));
		tempDirs.push(base);

		const expectedSubdir = typeof process.getuid === "function" ? `leaf-workers-${process.getuid()}` : "leaf-workers";

		// 1. Missing TMPDIR with allocateWhenMissing=true allocates isolated per-UID per-actor dir
		const missingEnv: Record<string, string> = {};
		ensureAccessibleChildTmpEnv(missingEnv, {
			actorId: "del-model-a3e2bee9",
			baseEnv: { TMPDIR: base },
			allocateWhenMissing: true,
		});
		assert.equal(missingEnv.TMPDIR, path.join(base, expectedSubdir, "worker-del-model-a3e2bee9"));
		assert.equal(missingEnv.TEMP, missingEnv.TMPDIR);
		assert.equal(missingEnv.TMP, missingEnv.TMPDIR);
		assert.equal(fs.existsSync(missingEnv.TMPDIR!), true);
		if (process.platform !== "win32") {
			assert.equal(fs.statSync(missingEnv.TMPDIR!).mode & 0o777, 0o700);
		}

		// 2. Existing accessible writable TMPDIR is preserved (and broken TEMP/TMP are synced)
		const validCustom = path.join(base, "custom-writable");
		fs.mkdirSync(validCustom, { recursive: true, mode: 0o700 });
		const preservedEnv: Record<string, string> = {
			TMPDIR: validCustom,
			TEMP: path.join(base, "does-not-exist"),
		};
		ensureAccessibleChildTmpEnv(preservedEnv, { actorId: "del-model-a3e2bee9", baseEnv: { TMPDIR: base } });
		assert.equal(preservedEnv.TMPDIR, validCustom);
		assert.equal(preservedEnv.TEMP, validCustom);
		assert.equal(preservedEnv.TMP, validCustom);

		// 3. Inaccessible (0000 / cross-UID 0700) TMPDIR is replaced with execd-owned accessible worker dir
		if (process.platform !== "win32") {
			const lockedRoot = path.join(base, "foreign-leaf-workers");
			const lockedChild = path.join(lockedRoot, "worker-del-model-a3e2bee9");
			fs.mkdirSync(lockedChild, { recursive: true, mode: 0o700 });
			fs.chmodSync(lockedChild, 0o000);
			fs.chmodSync(lockedRoot, 0o000);
			lockedDirs.push(lockedRoot, lockedChild);

			const poisonedEnv: Record<string, string> = {
				TMPDIR: lockedChild,
				TEMP: lockedChild,
				TMP: lockedChild,
			};
			ensureAccessibleChildTmpEnv(poisonedEnv, {
				actorId: "del-model-a3e2bee9",
				baseEnv: { TMPDIR: base },
				allocateWhenMissing: true,
			});
			assert.equal(poisonedEnv.TMPDIR, path.join(base, expectedSubdir, "worker-del-model-a3e2bee9"));
			assert.equal(poisonedEnv.TEMP, poisonedEnv.TMPDIR);
			assert.equal(poisonedEnv.TMP, poisonedEnv.TMPDIR);
			fs.accessSync(poisonedEnv.TMPDIR!, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
		}
	});

	it("removeExecdWorkerTmpDir deletes only the expected managed actor directory", async () => {
		const root = fs.mkdtempSync(path.join(safeTestTmpBase(), "leaf-worker-cleanup-"));
		tempDirs.push(root);
		const env = { LEAF_WORKER_TMP_ROOT: root };
		const actorTmp = resolveExecdWorkerTmpDir("cleanup-worker", { baseEnv: env });
		fs.writeFileSync(path.join(actorTmp, "scratch"), "discardable");
		assert.equal(await removeExecdWorkerTmpDir("cleanup-worker", { baseEnv: env }), true);
		assert.equal(fs.existsSync(actorTmp), false);
		const outside = path.join(root, "outside");
		fs.mkdirSync(outside);
		const link = path.join(root, "worker-link");
		fs.symlinkSync(outside, link, "dir");
		assert.equal(await removeExecdWorkerTmpDir("link", { baseEnv: { LEAF_WORKER_TMP_ROOT: root } }), false);
		assert.equal(fs.existsSync(outside), true);
	});

	it("runExecdDelegate under lightweight sandbox rebinds inaccessible caller TMPDIR before spawning delegate child", async () => {
		const base = fs.mkdtempSync(path.join(safeTestTmpBase(), "leaf-i3748-delegate-run-"));
		tempDirs.push(base);
		const wt = path.join(base, "wt");
		fs.mkdirSync(wt, { recursive: true });
		const lockedTmp = path.join(base, "locked-foreign-tmp");
		fs.mkdirSync(lockedTmp, { recursive: true, mode: 0o700 });
		if (process.platform !== "win32") {
			fs.chmodSync(lockedTmp, 0o000);
			lockedDirs.push(lockedTmp);
		}
		const inaccessiblePath = process.platform !== "win32"
			? path.join(lockedTmp, "worker-del-model-a3e2bee9")
			: path.join(base, "nonexistent-cross-uid-tmp");

		const stateDir = path.join(base, "adm");
		fs.mkdirSync(stateDir, { recursive: true });
		const admission = createAdmissionController({
			...IDLE_PSI_PATHS,
			maxConcurrency: 2,
			stateFilePath: path.join(stateDir, "adm.json"),
		});
		const execdEnv: NodeJS.ProcessEnv = {
			...process.env,
			TMPDIR: base,
			LEAF_SANDBOX_MODE: "lightweight",
		};
		const activeDelegates = new Map<string, ActiveDelegateEntry>();

		const probeScriptPath = path.join(base, "fake-codex.mjs");
		fs.writeFileSync(
			probeScriptPath,
			[
				`#!${process.execPath}`,
				"import fs from 'node:fs';",
				"import path from 'node:path';",
				"const t = process.env.TMPDIR;",
				"fs.accessSync(t, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);",
				"const f = path.join(t, 'probe.txt');",
				"fs.writeFileSync(f, 'ok');",
				"fs.unlinkSync(f);",
				"console.log(JSON.stringify({ tmpdir: t, temp: process.env.TEMP, tmp: process.env.TMP }));",
			].join("\n"),
			{ mode: 0o755 },
		);

		const result = await runExecdDelegate({
			onEvent: () => {},
			rawParams: {
				provider: "codex",
				prompt: "probe",
				cwd: wt,
				worktreeRoot: wt,
				actorId: "del-model-a3e2bee9",
				actorKind: "worker",
				runtimeEnv: {
					PATH: process.env.PATH ?? "",
					TMPDIR: inaccessiblePath,
					TEMP: inaccessiblePath,
					TMP: inaccessiblePath,
				},
				customSpec: {
					bin: probeScriptPath,
					argsTemplate: [],
					transport: "cli-jsonl",
					outputFormat: "text",
				},
			},
			env: execdEnv,
			socketPath: path.join(base, "execd.sock"),
			sandbox: createSandboxDriver({ mode: "lightweight", env: execdEnv }),
			admission,
			activeDelegates,
			validateWorktree: (w, d) => ({ realWorktreeRoot: fs.realpathSync(w), realWorkDir: fs.realpathSync(d) }),
			filterEnv: filterRuntimeEnv,
			validationError: (code, message) => Object.assign(new Error(message), { code }),
			log: () => {},
		});

		assert.equal(result.exitCode, 0, `expected probe delegate exit 0, stderr=${result.stderr}`);
		const parsed = JSON.parse(result.text.trim()) as { tmpdir: string; temp: string; tmp: string };
		assert.notEqual(parsed.tmpdir, inaccessiblePath);
		assert.equal(parsed.tmpdir, resolveExecdWorkerTmpDir("del-model-a3e2bee9", { baseEnv: execdEnv, ensureDir: false }));
		assert.equal(parsed.temp, parsed.tmpdir);
		assert.equal(parsed.tmp, parsed.tmpdir);
	});

	it("handleDaemonExecuteTool bash rebinds inaccessible caller TMPDIR so child temp ops succeed", async (t) => {
		if (process.platform === "win32") {
			t.skip("[PLATFORM_ONLY] POSIX chmod 0o000 and bash mktemp test requires POSIX");
			return;
		}
		const base = fs.mkdtempSync(path.join(safeTestTmpBase(), "leaf-i3748-bash-tmp-"));
		tempDirs.push(base);
		const wt = path.join(base, "wt");
		fs.mkdirSync(wt, { recursive: true });
		const lockedTmp = path.join(base, "locked-foreign-bash");
		fs.mkdirSync(lockedTmp, { recursive: true, mode: 0o700 });
		fs.chmodSync(lockedTmp, 0o000);
		lockedDirs.push(lockedTmp);

		const execdEnv: NodeJS.ProcessEnv = {
			...process.env,
			TMPDIR: base,
			LEAF_SANDBOX_MODE: "lightweight",
		};
		const admission = createAdmissionController({
			...IDLE_PSI_PATHS,
			maxConcurrency: 2,
			stateFilePath: path.join(base, "adm.json"),
		});
		const bashAdmission = createBashAdmissionController(execdEnv, admission, { dataDir: base });
		const backgroundTasks = new BackgroundTaskRegistry({ log: () => {} });
		const sandbox = createSandboxDriver({ mode: "lightweight", env: execdEnv });

		const res = await handleDaemonExecuteTool(
			{
				env: execdEnv,
				socketPath: path.join(base, "execd.sock"),
				startedAt: Date.now(),
				admission,
				bashAdmission,
				backgroundTasks,
				workDirTracker: new WorkDirRefTracker(),
				inFlightControllers: new Map(),
				activeDelegates: new Map(),
				resolveSandboxForActor: () => sandbox,
				validateWorktree: (w, d) => ({ realWorktreeRoot: fs.realpathSync(w), realWorkDir: fs.realpathSync(d) }),
				forbiddenWorktreeRoots: [],
				worktreeGcOptions: false,
				getActiveWorkDirs: () => [],
				onWorktreeGcReport: () => {},
				log: () => {},
			},
			{
				call: {
					tool: "bash",
					args: { command: 'D=$(mktemp -d) && printf "%s" "$TMPDIR" && rm -rf "$D"' },
				},
				worktreeRoot: wt,
				workDir: wt,
				writeScope: ["."],
				actorId: "del-model-bash1",
				actorKind: "worker",
				runtimeEnv: {
					PATH: process.env.PATH ?? "",
					TMPDIR: path.join(lockedTmp, "worker-del-model-bash1"),
					TEMP: path.join(lockedTmp, "worker-del-model-bash1"),
					TMP: path.join(lockedTmp, "worker-del-model-bash1"),
				},
			},
		);

		assert.equal(res.isError, false, `expected bash mktemp to succeed, got: ${res.text}`);
		assert.ok(
			res.text.includes("worker-del-model-bash1") && !res.text.includes("locked-foreign-bash"),
			`expected execd-owned worker TMPDIR, got: ${res.text}`,
		);
	});

	it("strict bwrap still rewrites non-worktree TMPDIR to container /tmp", (t) => {
		if (process.platform !== "linux") {
			t.skip("[PLATFORM_ONLY] Linux bwrap TMPDIR rewrite test requires Linux");
			return;
		}
		const base = fs.mkdtempSync(path.join(safeTestTmpBase(), "leaf-i3748-bwrap-tmp-"));
		tempDirs.push(base);
		const wt = path.join(base, "wt");
		fs.mkdirSync(wt, { recursive: true });
		const workerTmp = resolveExecdWorkerTmpDir("del-model-bwrap1", { baseEnv: { TMPDIR: base } });
		const spec = buildBwrapArgs({
			bwrapBin: "/usr/bin/bwrap",
			command: "/bin/echo",
			args: ["hi"],
			cwd: wt,
			policy: { worktreeRoot: wt, writeScope: ["."] },
			env: { PATH: "/usr/bin:/bin", TMPDIR: workerTmp, TEMP: workerTmp, TMP: workerTmp },
			hostEnv: { TMPDIR: base },
		});
		assert.equal(spec.env.TMPDIR, "/tmp");
		assert.equal(spec.env.TEMP, "/tmp");
		assert.equal(spec.env.TMP, "/tmp");
	});

	it("live codex sandbox accepts execd-rebound 0700 per-UID TMPDIR (regression for exit 101)", (t) => {
		if (process.platform !== "linux") {
			t.skip("[PLATFORM_ONLY] Linux-only codex sandbox check");
			return;
		}
		const probe = spawnSync("codex", ["--version"], { encoding: "utf8" });
		if (probe.error || probe.status !== 0) {
			t.skip("[CAPABILITY_SKIP] codex binary unavailable");
			return;
		}
		const base = fs.mkdtempSync(path.join(safeTestTmpBase(), "leaf-i3748-codex-live-"));
		tempDirs.push(base);
		const codexHome = path.join(base, ".codex");
		fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });

		const lockedDir = path.join(base, "foreign-locked");
		const poisonedTmp = path.join(lockedDir, "worker-del-model-a3e2bee9");
		fs.mkdirSync(poisonedTmp, { recursive: true, mode: 0o700 });
		fs.chmodSync(poisonedTmp, 0o000);
		fs.chmodSync(lockedDir, 0o000);
		lockedDirs.push(lockedDir, poisonedTmp);

		const childEnv: NodeJS.ProcessEnv = {
			PATH: process.env.PATH,
			HOME: base,
			CODEX_HOME: codexHome,
			TMPDIR: poisonedTmp,
			TEMP: poisonedTmp,
			TMP: poisonedTmp,
		};
		ensureAccessibleChildTmpEnv(childEnv, {
			actorId: "del-model-a3e2bee9",
			baseEnv: { TMPDIR: base },
			allocateWhenMissing: true,
		});

		assert.equal(childEnv.TMPDIR, resolveExecdWorkerTmpDir("del-model-a3e2bee9", {
			baseEnv: { TMPDIR: base }, ensureDir: false,
		}));
		const tmp = fs.lstatSync(childEnv.TMPDIR!);
		assert.ok(tmp.isDirectory());
		assert.equal(tmp.uid, process.geteuid!());
		assert.equal(tmp.mode & 0o777, 0o700);
		fs.accessSync(childEnv.TMPDIR!, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);

		const run = spawnSync(
			"codex",
			["sandbox", "-c", "sandbox_mode=workspace-write", "--", "sh", "-c", 'D=$(mktemp -d) && echo "OK:$TMPDIR" && rm -rf "$D"'],
			{ cwd: base, env: childEnv, encoding: "utf8", timeout: 15_000 },
		);
		if (run.error) throw run.error;
		if (
			run.status === 1 &&
			run.stderr.trim() === "error building bubblewrap command: app-server socket directory must be a user-owned directory with mode 0700"
		) {
			const maskedDir = maskedCodexSocketDir();
			if (maskedDir) {
				t.skip(`[CAPABILITY_SKIP] ${probe.stdout.trim()} requires 0700 at ${maskedDir}, masked by read-only 0000 tmpfs. Run outside the outer sandbox.`);
				return;
			}
		}
		assert.equal(
			run.status,
			0,
			`Expected codex sandbox exit 0 with rebound TMPDIR=${childEnv.TMPDIR}, got status=${run.status} stderr=${run.stderr}`,
		);
		assert.ok(run.stdout.includes(`OK:${childEnv.TMPDIR}`));
	});
});
