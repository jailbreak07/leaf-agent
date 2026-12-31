import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { getLinuxEnvelopeScanStats, resetLinuxEnvelopeScanStats } from "../../platform/src/process-table-probe.ts";
import { buildPersistentDelegateKey } from "../src/delegate/persistent-pool.ts";
import { createDelegateAdapter } from "../src/delegate/rpc-runner.ts";
import { createSandboxProcessSpawner } from "../src/delegate/sandbox-spawner.ts";
import { buildBwrapArgs, probeBwrapAvailable, resolveBwrapBin } from "../src/sandbox/bwrap.ts";
import {
	createSandboxDriver,
	parseSandboxAllowNetworkEnv,
	prepareStrictSandboxLaunch,
	resolveStrictAllowNetwork,
	SandboxUnavailableError,
	sanitizeSandboxChildEnv,
} from "../src/sandbox/driver.ts";
import { DEFAULT_SEATBELT_TEMP_DIR, generateSeatbeltProfile, SeatbeltProfileError } from "../src/sandbox/seatbelt.ts";
import { extractMountTargets as extractBinds, hasTmpfsMaskFor, tryResolveLiveBwrap } from "./helpers/bwrap.ts";
import { darwinNorm, makeTempDir } from "./helpers/tmp.ts";

// --- Consolidated sandbox hardening tests ---
function hasRoBindFor(args: readonly string[], target: string): boolean {
	for (let i = 0; i < args.length - 2; i += 1) {
		if (args[i] === "--ro-bind" && (args[i + 1] === target || args[i + 2] === target)) {
			return true;
		}
	}
	return false;
}



describe("Linux bwrap blocks worktree/node_modules symlink escapes across /dev/shm, /tmp, and denyRead", () => {
	it("1. never auto-binds worktree/node_modules symlinks targeting /dev/shm, /tmp, or denyRead dirs (both RW and RO writeScope)", () => {
		const tmp = makeTempDir("leaf-i3783-unit-");
		const fakeHome = path.join(tmp, "home");
		const fakeSsh = path.join(fakeHome, ".ssh");
		const victimTmpDir = path.join(tmp, "victim-tmp-secret");
		const deniedExternal = path.join(tmp, "denied-external");
		const wt = path.join(tmp, "wt");
		const devShmExists = fs.existsSync("/dev/shm") && fs.statSync("/dev/shm").isDirectory();
		let shmVictimDir: string | null = null;
		try {
			fs.mkdirSync(fakeSsh, { recursive: true });
			fs.writeFileSync(path.join(fakeSsh, "id_rsa"), "PRIVATE_SSH_KEY");
			fs.mkdirSync(victimTmpDir, { recursive: true });
			fs.writeFileSync(path.join(victimTmpDir, "secret.txt"), "HOST_TMP_SECRET");
			fs.mkdirSync(deniedExternal, { recursive: true });
			fs.writeFileSync(path.join(deniedExternal, "secret.txt"), "DENY_READ_SECRET");
			fs.mkdirSync(wt, { recursive: true });
			if (devShmExists) {
				shmVictimDir = fs.mkdtempSync(path.join("/dev/shm", "leaf-i3783-victim-"));
				fs.writeFileSync(path.join(shmVictimDir, "auth.json"), '{"token":"SHM_TOKEN"}');
			}

			const targets: Array<{ label: string; linkTarget: string; expectTmpfsMask?: boolean }> = [
				{ label: "host /tmp", linkTarget: "/tmp" },
				{ label: "host /tmp subdir", linkTarget: victimTmpDir },
				{ label: "host ~/.ssh", linkTarget: fakeSsh, expectTmpfsMask: true },
				{ label: "explicit denyRead dir", linkTarget: deniedExternal, expectTmpfsMask: true },
				...(devShmExists
					? [
							{ label: "host /dev/shm", linkTarget: "/dev/shm" },
							{ label: "host /dev/shm delegate dir", linkTarget: shmVictimDir! },
						]
					: []),
			];

			for (const writeScope of [[], ["."]] as const) {
				for (const { label, linkTarget, expectTmpfsMask } of targets) {
					const nmLink = path.join(wt, "node_modules");
					fs.rmSync(nmLink, { recursive: true, force: true });
					fs.symlinkSync(linkTarget, nmLink);

					const spec = buildBwrapArgs({
						bwrapBin: "/usr/bin/bwrap",
						command: "/bin/true",
						args: [],
						cwd: wt,
						policy: {
							worktreeRoot: wt,
							writeScope,
							denyRead: [deniedExternal],
						},
						env: { PATH: "/usr/bin:/bin" },
						hostEnv: { PATH: "/usr/bin:/bin" },
						hostHomeDir: fakeHome,
					});

					const realTarget = fs.realpathSync(linkTarget);
					assert.equal(
						hasRoBindFor(spec.args, realTarget),
						false,
						`writeScope=${JSON.stringify(writeScope)} MUST NOT --ro-bind node_modules symlink target (${label}: ${realTarget})`,
					);
					if (expectTmpfsMask) {
						assert.equal(
							hasTmpfsMaskFor(spec.args, realTarget),
							true,
							`expected denyRead tmpfs mask for ${label} (${realTarget})`,
						);
					}
				}
			}

			// Also verify policy.roBinds cannot bind an explicitly denied path.
			const roDeniedSpec = buildBwrapArgs({
				bwrapBin: "/usr/bin/bwrap",
				command: "/bin/true",
				args: [],
				cwd: wt,
				policy: {
					worktreeRoot: wt,
					writeScope: [],
					roBinds: [deniedExternal],
					denyRead: [deniedExternal],
				},
				env: { PATH: "/usr/bin:/bin" },
				hostEnv: { PATH: "/usr/bin:/bin" },
				hostHomeDir: fakeHome,
			});
			assert.equal(
				hasRoBindFor(roDeniedSpec.args, fs.realpathSync(deniedExternal)),
				false,
				"policy.roBinds must not emit --ro-bind for an explicitly denied path",
			);
		} finally {
			if (shmVictimDir) fs.rmSync(shmVictimDir, { recursive: true, force: true });
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("2. live Linux bwrap blocks reading /dev/shm and /tmp secrets via worktree/node_modules symlink in both RO and RW modes", (t) => {
		const bwrapBin = tryResolveLiveBwrap();
		if (!bwrapBin) {
			t.skip("[CAPABILITY_SKIP] Linux bwrap unavailable");
			return;
		}
		const tmp = makeTempDir("leaf-i3783-live-");
		const wt = path.join(tmp, "wt");
		const tmpVictimDir = path.join(tmp, "victim-tmp");
		let shmVictimDir: string | null = null;
		try {
			fs.mkdirSync(wt, { recursive: true });
			fs.mkdirSync(tmpVictimDir, { recursive: true });
			fs.writeFileSync(path.join(tmpVictimDir, "secret.txt"), "TMP_SECRET_VALUE");
			if (fs.existsSync("/dev/shm")) {
				shmVictimDir = fs.mkdtempSync(path.join("/dev/shm", "leaf-i3783-live-shm-"));
				fs.writeFileSync(path.join(shmVictimDir, "oauth_creds.json"), '{"secret":"SHM_SECRET_VALUE"}');
			}

			const probeCases: Array<{ linkTarget: string; leafFile: string; secret: string }> = [
				{ linkTarget: tmpVictimDir, leafFile: "secret.txt", secret: "TMP_SECRET_VALUE" },
				...(shmVictimDir
					? [{ linkTarget: shmVictimDir, leafFile: "oauth_creds.json", secret: "SHM_SECRET_VALUE" }]
					: []),
			];

			for (const writeScope of [[], ["."]] as const) {
				for (const probe of probeCases) {
					const nmLink = path.join(wt, "node_modules");
					fs.rmSync(nmLink, { recursive: true, force: true });
					fs.symlinkSync(probe.linkTarget, nmLink);

					const script = [
						"const fs = require('node:fs');",
						"const target = process.argv[1];",
						"try { process.stdout.write('LEAKED:' + fs.readFileSync(target, 'utf8')); }",
						"catch (e) { process.stdout.write('BLOCKED:' + (e.code || 'ERR')); }",
					].join(" ");
					const spec = buildBwrapArgs({
						bwrapBin,
						command: process.execPath,
						args: ["-e", script, path.join(wt, "node_modules", probe.leafFile)],
						cwd: wt,
						policy: { worktreeRoot: wt, writeScope },
						env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
						hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
					});
					const out = execFileSync(spec.bin, spec.args, {
						env: spec.env,
						encoding: "utf8",
						timeout: 10_000,
					});
					assert.equal(out.includes(probe.secret), false, `sandbox leaked ${probe.linkTarget}: ${out}`);
					assert.match(out, /^BLOCKED:/, `expected BLOCKED reading ${probe.linkTarget}, got: ${out}`);
				}
			}
		} finally {
			if (shmVictimDir) fs.rmSync(shmVictimDir, { recursive: true, force: true });
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

describe("macOS Seatbelt isolates .sb policy files outside worker tempDir and isolates per-launch TMPDIR", () => {
	it("1. allocates per-launch 0700 TMPDIR and places .sb profile outside both sbTempDir and DEFAULT_SEATBELT_TEMP_DIR", () => {
		const tmp = makeTempDir("leaf-i3784-darwin-");
		const fakeSb = path.join(tmp, "fake-sandbox-exec");
		const wt = path.join(tmp, "wt");
		const fakeEnvFile = path.join(tmp, "leaf-cfg", "env");
		const fakeKeysFile = path.join(tmp, "provider-keys.json");
		try {
			fs.writeFileSync(fakeSb, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			fs.mkdirSync(wt, { recursive: true });
			fs.mkdirSync(path.dirname(fakeEnvFile), { recursive: true });
			fs.writeFileSync(fakeEnvFile, "SECRET=1\n");
			fs.writeFileSync(fakeKeysFile, "{}");

			const launchA = prepareStrictSandboxLaunch({
				command: "/bin/echo",
				args: ["a"],
				cwd: wt,
				policy: { worktreeRoot: wt, writeScope: [] },
				env: { PATH: "/usr/bin:/bin" },
				hostEnv: {
					PATH: "/usr/bin:/bin",
					LEAF_ENV_FILE: fakeEnvFile,
					LEAF_PROVIDER_KEYS_FILE: fakeKeysFile,
				},
				platform: "darwin",
				seatbeltBin: fakeSb,
			});
			const launchB = prepareStrictSandboxLaunch({
				command: "/bin/echo",
				args: ["b"],
				cwd: wt,
				policy: { worktreeRoot: wt, writeScope: ["."] },
				env: { PATH: "/usr/bin:/bin" },
				hostEnv: { PATH: "/usr/bin:/bin" },
				platform: "darwin",
				seatbeltBin: fakeSb,
			});

			const profIdxA = launchA.args.indexOf("-f");
			const profIdxB = launchB.args.indexOf("-f");
			assert.ok(profIdxA >= 0 && profIdxB >= 0);
			const profilePathA = launchA.args[profIdxA + 1]!;
			const profilePathB = launchB.args[profIdxB + 1]!;
			const profileDirA = path.dirname(profilePathA);
			const profileDirB = path.dirname(profilePathB);
			const tmpDirA = launchA.env.TMPDIR!;
			const tmpDirB = launchB.env.TMPDIR!;

			try {
				// Per-launch isolated TMPDIRs (neither is shared DEFAULT_SEATBELT_TEMP_DIR)
				assert.notEqual(tmpDirA, tmpDirB, "concurrent workers must not share TMPDIR");
				assert.notEqual(tmpDirA, DEFAULT_SEATBELT_TEMP_DIR);
				assert.notEqual(tmpDirB, DEFAULT_SEATBELT_TEMP_DIR);
				assert.equal(fs.statSync(tmpDirA).mode & 0o777, 0o700);
				assert.equal(fs.statSync(tmpDirB).mode & 0o777, 0o700);

				// Profile directories are distinct, 0700, 0600 file, and completely OUTSIDE TMPDIR and DEFAULT_SEATBELT_TEMP_DIR
				assert.notEqual(profileDirA, profileDirB);
				assert.equal(fs.statSync(profileDirA).mode & 0o777, 0o700);
				assert.equal(fs.statSync(profilePathA).mode & 0o777, 0o600);
				assert.equal(profilePathA.startsWith(`${tmpDirA}/`), false, ".sb file must NOT live inside worker TMPDIR");
				assert.equal(profilePathB.startsWith(`${tmpDirB}/`), false, ".sb file must NOT live inside worker TMPDIR");
				assert.equal(
					profilePathA.startsWith(`${DEFAULT_SEATBELT_TEMP_DIR}/`),
					false,
					".sb file must NOT live inside DEFAULT_SEATBELT_TEMP_DIR",
				);

				// Profile A grants access ONLY to tmpDirA (not tmpDirB, not DEFAULT_SEATBELT_TEMP_DIR, not profileDirA/B)
				const sbTextA = fs.readFileSync(profilePathA, "utf8");
				const allowReadA = sbTextA.slice(sbTextA.indexOf("(allow file-read*"), sbTextA.indexOf("(deny file-write*"));
				const allowWriteA = sbTextA.slice(sbTextA.indexOf("(allow file-write*"), sbTextA.indexOf(";; Network egress policy"));
				const hardDenyReadA = sbTextA.slice(sbTextA.lastIndexOf("(deny file-read*"), sbTextA.lastIndexOf("(deny file-write*"));
				const hardDenyWriteA = sbTextA.slice(sbTextA.lastIndexOf("(deny file-write*"));

				assert.ok(allowReadA.includes(`(subpath "${darwinNorm(tmpDirA)}")`));
				assert.ok(allowWriteA.includes(`(subpath "${darwinNorm(tmpDirA)}")`));
				assert.equal(allowReadA.includes(`(subpath "${darwinNorm(tmpDirB)}")`), false);
				assert.equal(allowWriteA.includes(`(subpath "${darwinNorm(tmpDirB)}")`), false);
				assert.equal(allowReadA.includes(`(subpath "${DEFAULT_SEATBELT_TEMP_DIR}")`), false);
				assert.equal(allowWriteA.includes(`(subpath "${DEFAULT_SEATBELT_TEMP_DIR}")`), false);
				assert.equal(allowReadA.includes(darwinNorm(profileDirA)), false);
				assert.equal(allowWriteA.includes(darwinNorm(profileDirA)), false);

				// Last-match-wins hard denies cover exact profileDir, leaf-sb-profile-* regex, and host secrets
				assert.ok(hardDenyReadA.includes(`(subpath "${darwinNorm(profileDirA)}")`));
				assert.ok(hardDenyWriteA.includes(`(subpath "${darwinNorm(profileDirA)}")`));
				assert.match(hardDenyReadA, /\[lL\]\[eE\]\[aA\]\[fF\]-\[sS\]\[bB\]-\[pP\]\[rR\]\[oO\]\[fF\]\[iI\]\[lL\]\[eE\]-/);
				assert.match(hardDenyWriteA, /\[lL\]\[eE\]\[aA\]\[fF\]-\[sS\]\[bB\]-\[pP\]\[rR\]\[oO\]\[fF\]\[iI\]\[lL\]\[eE\]-/);
				assert.ok(hardDenyReadA.includes(darwinNorm(fakeEnvFile)));
				assert.ok(hardDenyReadA.includes(darwinNorm(fakeKeysFile)));
			} finally {
				launchA.cleanup?.();
				launchB.cleanup?.();
			}

			// Cleanup removes both auto-allocated TMPDIR and per-launch profileDir
			assert.equal(fs.existsSync(profileDirA), false, "cleanup must remove per-launch profile dir A");
			assert.equal(fs.existsSync(profileDirB), false, "cleanup must remove per-launch profile dir B");
			assert.equal(fs.existsSync(tmpDirA), false, "cleanup must remove auto-allocated TMPDIR A");
			assert.equal(fs.existsSync(tmpDirB), false, "cleanup must remove auto-allocated TMPDIR B");
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("2. rejects tempDir overlapping internal Seatbelt profile directory prefix fail-closed", () => {
		const policy = { allowedWorktreeRoots: ["/Users/alice/wt"] };
		assert.throws(
			() =>
				generateSeatbeltProfile({
					homeDir: "/Users/alice",
					worktreePath: "/Users/alice/wt",
					policy,
					tempDir: "/private/tmp/leaf-sb-profile-501-abc",
				}),
			(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_PATH",
		);

		const tmp = makeTempDir("leaf-i3784-overlap-");
		const fakeSb = path.join(tmp, "fake-sandbox-exec");
		const wt = path.join(tmp, "wt");
		const badSbTemp = path.join(tmp, "leaf-sb-profile-999-evil");
		try {
			fs.writeFileSync(fakeSb, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			fs.mkdirSync(wt, { recursive: true });
			fs.mkdirSync(badSbTemp, { recursive: true });
			assert.throws(
				() =>
					prepareStrictSandboxLaunch({
						command: "/bin/echo",
						args: ["x"],
						cwd: wt,
						policy: { worktreeRoot: wt, writeScope: [] },
						env: { PATH: "/usr/bin:/bin" },
						platform: "darwin",
						seatbeltBin: fakeSb,
						seatbeltTempDir: badSbTemp,
					}),
				(err: unknown) => err instanceof SandboxUnavailableError,
			);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

// --- Consolidated sandbox hardening tests ---
const execFileAsync = promisify(execFile);

function hasRwBindFor(args: readonly string[], target: string): boolean {
	return extractBinds(args, "--bind").some(([src, dst]) => src === target || dst === target);
}

function hasDevNullMaskFor(args: readonly string[], target: string): boolean {
	return extractBinds(args, "--ro-bind").some(([src, dst]) => src === "/dev/null" && dst === target);
}



async function listenUnixSocket(sockPath: string): Promise<net.Server> {
	const server = net.createServer((socket) => {
		socket.end("pong\n");
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(sockPath, () => {
			server.off("error", reject);
			resolve();
		});
	});
	return server;
}

describe("SandboxProcessSpawner & strict sandboxes never elevate caller runtimeEnv.HOME or invalid extraWritablePaths", () => {
	it("only mounts the leased actor HOME under the hidden data root and respects stricter policy", (t) => {
		const tmp = makeTempDir("leaf-hidden-home-");
		t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
		const wt = path.join(tmp, "wt");
		const hostHomeDir = path.join(tmp, "home");
		const data = path.join(hostHomeDir, ".leaf");
		const homes = path.join(data, "delegate-homes");
		const slot = path.join(homes, "pi-builtin-api");
		const own = path.join(slot, "child");
		const peer = path.join(slot, "peer");
		const alias = path.join(slot, "alias");
		const nested = path.join(own, "nested");
		for (const dir of [wt, nested, peer]) fs.mkdirSync(dir, { recursive: true });
		fs.symlinkSync(peer, alias, "dir");
		const grants = (seededHomeDir?: string, policy = {}, extraWritablePaths = [own, peer]) => {
			const spec = buildBwrapArgs({
				bwrapBin: "/usr/bin/bwrap", command: "/bin/true", args: [], cwd: wt,
				hostHomeDir, hostEnv: { LEAF_DATA_DIR: data }, env: { HOME: peer },
				policy: { worktreeRoot: wt, writeScope: [], ...policy },
				seededHomeDir, extraWritablePaths,
			});
			return extractBinds(spec.args, "--bind").map(([, dest]) => dest);
		};
		assert.deepEqual(grants(own), [own]);
		assert.deepEqual(grants(), []);
		assert.deepEqual(grants(own, {}, []), []);
		for (const invalid of [data, homes, slot, alias, nested]) {
			assert.deepEqual(grants(invalid, {}, [invalid]), []);
		}
		for (const policy of [{ denyRead: [data] }, { denyWrite: [slot] }, { roBinds: [own] }]) {
			assert.deepEqual(grants(own, policy), []);
		}
	});

	it("excludes only the leased HOME from the built-in Seatbelt data directory write deny", () => {
		const homeDir = "/Users/fixture";
		const data = homeDir + "/.leaf";
		const own = data + "/delegate-homes/pi-builtin-api/child";
		const input = {
			homeDir, worktreePath: "/Users/fixture/project", writeScope: [],
			seededHomeDir: own, extraWritablePaths: [own],
		};
		const profile = generateSeatbeltProfile(input);
		assert.ok(profile.includes(`(require-all (subpath "${data}") (require-not (subpath "${own}")))`));
		assert.ok(profile.slice(profile.indexOf("(allow file-write*"), profile.indexOf(";; Network egress policy"))
			.includes(`(subpath "${own}")`));
		for (const overrides of [
			{ seededHomeDir: undefined }, { extraWritablePaths: [own + "-peer"] },
			{ policy: { denyReadPaths: [data] } }, { extraDenyWritePaths: [data] },
		]) {
			assert.throws(() => generateSeatbeltProfile({ ...input, ...overrides }), SeatbeltProfileError);
		}
	});

	it("scopes the deferred OAR RPC temp directory to the isolated TMPDIR on both strict backends", async (t) => {
		const tmp = makeTempDir("leaf-oar-pi-tmp-scope-");
		const wt = path.join(tmp, "wt");
		const rpcProbe = path.join(wt, "rpc-probe.mjs");
		const childTmp = path.join(tmp, "child-tmp");
		const hostTmp = path.join(tmp, "host-tmp");
		const rpcDir = path.join(hostTmp, "oar-pi-rpc-oracle");
		const fakeSb = path.join(tmp, "fake-sandbox-exec");
		fs.mkdirSync(wt, { recursive: true });
		fs.mkdirSync(childTmp, { recursive: true });
		fs.mkdirSync(rpcDir, { recursive: true });
		fs.writeFileSync(fakeSb, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		fs.writeFileSync(rpcProbe, [
			"import fs from 'node:fs';",
			"const i = process.argv.indexOf('-e');",
			"if (i < 0 || !fs.readFileSync(process.argv[i + 1], 'utf8')) process.exit(2);",
			"const d = process.env.OAR_PI_RPC_DIRECTORY;",
			"fs.writeFileSync(d + '/effective-append.txt', 'append');",
			"fs.writeFileSync(d + '/ready', JSON.stringify({ version: 1 }));",
			"console.log('rpc-step-1'); console.log('rpc-step-2');",
		].join("\n"), { mode: 0o600 });
		try {
			const darwin = createSandboxProcessSpawner({
				driver: createSandboxDriver({ mode: "strict", platform: "darwin", seatbeltBin: fakeSb }),
				policy: { worktreeRoot: wt, writeScope: [] },
				baseEnv: { PATH: "/usr/bin:/bin", TMPDIR: hostTmp },
			});
			const wrapped = await darwin.createLaunchWrapper()({
				targetBin: "/bin/echo",
				targetBaseArgs: ["--no-mcp"],
				cwd: wt,
				env: { TMPDIR: childTmp, OAR_PI_RPC_DIRECTORY: rpcDir },
			});
			try {
				const profile = fs.readFileSync(wrapped.prefixArgs[wrapped.prefixArgs.indexOf("-f") + 1]!, "utf8");
				const writeAllow = profile.slice(profile.indexOf("(allow file-write*"), profile.indexOf(";; Network egress policy"));
				assert.match(writeAllow, new RegExp(`subpath \\"${darwinNorm(rpcDir)}\\"`));
			} finally {
				await wrapped.cleanup?.();
			}

			const bwrapBin = tryResolveLiveBwrap();
			if (!bwrapBin) return t.skip("[CAPABILITY_SKIP] Linux bwrap unavailable");
			const linux = createSandboxProcessSpawner({
				driver: createSandboxDriver({ mode: "strict", platform: "linux", bwrapBin }),
				policy: { worktreeRoot: wt, writeScope: [] },
				baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: hostTmp },
			});
			const linuxWrapped = await linux.createLaunchWrapper()({
				targetBin: process.execPath,
				targetBaseArgs: [rpcProbe],
				cwd: wt,
				env: { TMPDIR: childTmp, OAR_PI_RPC_DIRECTORY: rpcDir },
			});
			try {
				assert.equal(hasRwBindFor(linuxWrapped.prefixArgs, fs.realpathSync(rpcDir)), true);
				const extension = path.join(rpcDir, "extension.mjs");
				fs.writeFileSync(extension, "export const ready = true;", { mode: 0o600 });
				const output = execFileSync(linuxWrapped.bin, [...linuxWrapped.prefixArgs, "-e", extension], {
					cwd: wt,
					env: linuxWrapped.env,
					encoding: "utf8",
				});
				assert.match(output, /rpc-step-1/);
				assert.match(output, /rpc-step-2/);
				assert.equal(JSON.parse(fs.readFileSync(path.join(rpcDir, "ready"), "utf8")).version, 1);
				assert.equal(fs.readFileSync(path.join(rpcDir, "effective-append.txt"), "utf8"), "append");
			} finally {
				await linuxWrapped.cleanup?.();
			}
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("1. SandboxProcessSpawner never promotes caller-supplied HOME (baseEnv/extraEnv/req.env) into extraWritablePaths in strict Linux bwrap or macOS Seatbelt", async () => {
		const tmp = makeTempDir("leaf-i3802-spawner-");
		const wt = path.join(tmp, "wt");
		const victimDir = path.join(tmp, "victim-home");
		const deniedDir = path.join(tmp, "denied-home");
		const trustedSeedHome = path.join(tmp, "trusted-seeded-home");
		const fakeSb = path.join(tmp, "fake-sandbox-exec");
		try {
			fs.mkdirSync(wt, { recursive: true });
			fs.mkdirSync(victimDir, { recursive: true });
			fs.mkdirSync(deniedDir, { recursive: true });
			fs.mkdirSync(trustedSeedHome, { recursive: true });
			fs.writeFileSync(fakeSb, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

			// macOS Seatbelt via SandboxProcessSpawner.createLaunchWrapper():
			// Caller passes HOME=victimDir & HOME=deniedDir under writeScope: []
			for (const attackerHome of [victimDir, deniedDir, wt, "/home"]) {
				const darwinDriver = createSandboxDriver({
					mode: "strict",
					platform: "darwin",
					seatbeltBin: fakeSb,
				});
				const spawner = createSandboxProcessSpawner({
					driver: darwinDriver,
					policy: {
						worktreeRoot: wt,
						writeScope: [],
						denyRead: [deniedDir],
					},
					baseEnv: { PATH: "/usr/bin:/bin", HOME: attackerHome },
					extraEnv: { HOME: attackerHome },
				});
				const wrapper = spawner.createLaunchWrapper();
				const wrapped = await wrapper({
					targetBin: "/bin/echo",
					targetBaseArgs: ["hi"],
					cwd: wt,
					env: { HOME: attackerHome },
				});
				try {
					const profIdx = wrapped.prefixArgs.indexOf("-f");
					assert.ok(profIdx >= 0, "expected Seatbelt -f profile arg");
					const sbText = fs.readFileSync(wrapped.prefixArgs[profIdx + 1]!, "utf8");
					const writeAllow = sbText.slice(
						sbText.indexOf("(allow file-write*"),
						sbText.indexOf(";; Network egress policy"),
					);
					const expectedTarget = fs.existsSync(attackerHome) ? darwinNorm(attackerHome) : attackerHome;
					assert.equal(
						writeAllow.includes(`(subpath "${expectedTarget}")`),
						false,
						`caller HOME=${attackerHome} MUST NOT appear in Seatbelt allow file-write*`,
					);
				} finally {
					await wrapped.cleanup?.();
				}
			}

			// Trusted seededHomeDir (execd-managed) IS allowed writable even under writeScope: [], while worktree stays RO
			const darwinDriverTrusted = createSandboxDriver({
				mode: "strict",
				platform: "darwin",
				seatbeltBin: fakeSb,
			});
			const trustedSpawner = createSandboxProcessSpawner({
				driver: darwinDriverTrusted,
				policy: { worktreeRoot: wt, writeScope: [] },
				baseEnv: { PATH: "/usr/bin:/bin" },
				extraEnv: { HOME: trustedSeedHome },
				seededHomeDir: trustedSeedHome,
			});
			const trustedWrapped = await trustedSpawner.createLaunchWrapper()({
				targetBin: "/bin/echo",
				targetBaseArgs: ["ok"],
				cwd: wt,
				env: {},
			});
			try {
				const profIdx = trustedWrapped.prefixArgs.indexOf("-f");
				const sbText = fs.readFileSync(trustedWrapped.prefixArgs[profIdx + 1]!, "utf8");
				const writeAllow = sbText.slice(
					sbText.indexOf("(allow file-write*"),
					sbText.indexOf(";; Network egress policy"),
				);
				assert.equal(
					writeAllow.includes(`(subpath "${darwinNorm(trustedSeedHome)}")`),
					true,
					"trusted seededHomeDir must be writable in Seatbelt",
				);
				assert.equal(
					writeAllow.includes(`(subpath "${darwinNorm(wt)}")`),
					false,
					"read-only worktree must remain non-writable",
				);
			} finally {
				await trustedWrapped.cleanup?.();
			}
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("2. live Linux bwrap + DelegateAdapter blocks caller runtimeEnv.HOME from bypassing writeScope=[] and denyRead/denyWrite", async (t) => {
		const bwrapBin = tryResolveLiveBwrap();
		if (!bwrapBin) {
			t.skip("[CAPABILITY_SKIP] Linux bwrap unavailable");
			return;
		}
		const tmp = makeTempDir("leaf-i3802-live-");
		const wt = path.join(tmp, "wt");
		const victimDir = path.join(tmp, "victim-home");
		const deniedDir = path.join(tmp, "denied-home");
		const mockBin = path.join(tmp, "probe-delegate.mjs");
		try {
			fs.mkdirSync(wt, { recursive: true });
			fs.mkdirSync(victimDir, { recursive: true });
			fs.mkdirSync(deniedDir, { recursive: true });
			fs.writeFileSync(path.join(deniedDir, "secret.txt"), "TOP_SECRET_I3802");
			fs.writeFileSync(
				mockBin,
				[
					"#!/usr/bin/env node",
					"import fs from 'node:fs';",
					"import path from 'node:path';",
					"const target = process.env.HOME;",
					"let writeErr = 'NONE';",
					"try { fs.writeFileSync(path.join(target, 'pwn.txt'), 'pwned'); }",
					"catch (e) { writeErr = e.code || 'ERR'; }",
					"let readErr = 'NONE';",
					"let readData = '';",
					"try { readData = fs.readFileSync(path.join(target, 'secret.txt'), 'utf8'); }",
					"catch (e) { readErr = e.code || 'ERR'; }",
					"console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: JSON.stringify({ home: target, writeErr, readErr, readData }) } }));",
				].join("\n"),
				{ mode: 0o755 },
			);

			const driver = createSandboxDriver({ mode: "strict", bwrapBin, platform: "linux" });

			// Direct SandboxProcessSpawner with caller HOME=victimDir and writeScope: []
			const spawner = createSandboxProcessSpawner({
				driver,
				policy: {
					worktreeRoot: wt,
					writeScope: [],
					denyRead: [deniedDir],
				},
				baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
				extraEnv: { HOME: victimDir },
			});
			const wrapped = await spawner.createLaunchWrapper()({
				targetBin: process.execPath,
				targetBaseArgs: ["-e", "console.log('ok')"],
				cwd: wt,
				env: { HOME: victimDir },
			});
			try {
				assert.equal(
					hasRwBindFor(wrapped.prefixArgs, fs.realpathSync(victimDir)),
					false,
					"SandboxProcessSpawner MUST NOT --bind caller HOME into bwrap",
				);
			} finally {
				await wrapped.cleanup?.();
			}

			// End-to-end DelegateAdapter.run with explicit caller HOME=victimDir & HOME=deniedDir under writeScope: []
			const adapter = createDelegateAdapter({
				...process.env,
				LEAF_DELEGATE_AGY_BIN: mockBin,
				LEAF_HARNESS_DRIVER: "agy-stream-json",
			});
			for (const attackerHome of [victimDir, deniedDir]) {
				const res = await adapter.run({
					provider: "agy",
					prompt: "probe",
					cwd: wt,
					actorId: "del-sim-i3802",
					env: { HOME: attackerHome },
					sandbox: {
						driver,
						policy: {
							worktreeRoot: wt,
							writeScope: [],
							denyRead: [deniedDir],
						},
					},
				});
				assert.equal(res.exitCode, 0, res.stderr);
				const parsed = JSON.parse(res.finalText ?? res.text) as {
					home: string;
					writeErr: string;
					readErr: string;
					readData: string;
				};
				assert.notEqual(parsed.writeErr, "NONE", `caller HOME=${attackerHome} must NOT be writable under writeScope=[]`);
				assert.equal(fs.existsSync(path.join(attackerHome, "pwn.txt")), false, "pwn.txt must not exist on host");
				if (attackerHome === deniedDir) {
					assert.equal(parsed.readData.includes("TOP_SECRET_I3802"), false, "denyRead secret must not leak via HOME");
					assert.notEqual(parsed.readErr, "NONE", "reading secret inside denyRead dir must fail");
				}
			}
			// Legitimate DelegateAdapter.run WITHOUT caller HOME gets an execd-managed seeded HOME
			// that IS writable even under writeScope: [], while worktreeRoot stays read-only.
			const homesDir = path.join(tmp, "managed-homes");
			fs.mkdirSync(homesDir, { recursive: true });
			const managedAdapter = createDelegateAdapter({
				...process.env,
				LEAF_DELEGATE_AGY_BIN: mockBin,
				LEAF_HARNESS_DRIVER: "agy-stream-json",
				LEAF_DELEGATE_HOMES_DIR: homesDir,
			});
			const managedRes = await managedAdapter.run({
				provider: "agy",
				prompt: "probe-managed",
				cwd: wt,
				actorId: "del-sim-i3802-managed",
				sandbox: {
					driver,
					policy: { worktreeRoot: wt, writeScope: [] },
				},
			});
			assert.equal(managedRes.exitCode, 0, managedRes.stderr);
			const managedParsed = JSON.parse(managedRes.finalText ?? managedRes.text) as {
				home: string;
				writeErr: string;
			};
			assert.equal(managedParsed.writeErr, "NONE", "execd-managed seeded HOME must remain writable under writeScope=[]");
			assert.ok(managedRes.persistentHomeDir && managedParsed.home === managedRes.persistentHomeDir);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("3. defense-in-depth in buildBwrapArgs, darwin prepareStrictSandboxLaunch, and generateSeatbeltProfile rejects forbidden/symlink/denied/worktree-overlapping extraWritablePaths without punching protectAncestorsOf", () => {
		const tmp = makeTempDir("leaf-i3802-defense-");
		const wt = path.join(tmp, "wt");
		const wtSub = path.join(wt, "sub");
		const fakeHome = path.join(tmp, "host-home");
		const fakeSsh = path.join(fakeHome, ".ssh");
		const fakeGemini = path.join(fakeHome, ".gemini");
		const deniedReadDir = path.join(tmp, "denied-read");
		const deniedReadChild = path.join(deniedReadDir, "child");
		const deniedWriteDir = path.join(tmp, "denied-write");
		const roBindDir = path.join(tmp, "ro-dir");
		const cfgDir = path.join(tmp, "leaf-cfg");
		const envFile = path.join(cfgDir, "env");
		const seedHome = path.join(tmp, "seed-home");
		const homesRoot = path.join(tmp, "delegate-homes");
		const ownHome = path.join(homesRoot, "actor-own");
		const siblingHome = path.join(homesRoot, "actor-sibling");
		const safeTarget = path.join(tmp, "safe-target");
		const symlinkHome = path.join(tmp, "symlink-home");
		const fakeSb = path.join(tmp, "fake-sandbox-exec");

		try {
			for (const d of [
				wtSub, fakeSsh, fakeGemini, deniedReadChild, deniedWriteDir, roBindDir,
				cfgDir, seedHome, ownHome, siblingHome, safeTarget,
			]) {
				fs.mkdirSync(d, { recursive: true });
			}
			fs.writeFileSync(envFile, "SECRET=1\n");
			fs.writeFileSync(fakeSb, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			fs.symlinkSync(safeTarget, symlinkHome);

			const badExtraPaths = [
				"/",
				"/tmp",
				"/home",
				"/etc",
				"/var",
				"/dev/shm",
				fakeHome,
				path.dirname(fakeHome),
				fakeSsh,
				fakeGemini,
				wt,
				wtSub,
				deniedReadDir,
				deniedReadChild,
				deniedWriteDir,
				roBindDir,
				cfgDir,
				seedHome,
				homesRoot,
				symlinkHome,
			];

			// Linux bwrap: NONE of badExtraPaths are RW-bound, NONE punch protectAncestorsOf, while ownHome IS bound
			const bwrapSpec = buildBwrapArgs({
				bwrapBin: "/usr/bin/bwrap",
				command: "/bin/true",
				args: [],
				cwd: wt,
				policy: {
					worktreeRoot: wt,
					writeScope: [],
					roBinds: [roBindDir],
					denyRead: [deniedReadDir],
					denyWrite: [deniedWriteDir],
				},
				env: { PATH: "/usr/bin:/bin", HOME: ownHome },
				hostEnv: {
					PATH: "/usr/bin:/bin",
					LEAF_CONFIG_DIR: cfgDir,
					LEAF_ENV_FILE: envFile,
					LEAF_DELEGATE_CLAUDE_SEED_HOME: seedHome,
					LEAF_DELEGATE_HOMES_DIR: homesRoot,
				},
				hostHomeDir: fakeHome,
				extraWritablePaths: [...badExtraPaths, ownHome],
			});

			for (const bad of badExtraPaths) {
				const realBad = fs.existsSync(bad) ? fs.realpathSync(bad) : bad;
				assert.equal(
					hasRwBindFor(bwrapSpec.args, realBad),
					false,
					`bwrap MUST NOT --bind forbidden extraWritablePaths entry: ${bad} (${realBad})`,
				);
			}
			// Rejected entries must NOT suppress ancestor directory masking in protectAncestorsOf!
			assert.equal(hasTmpfsMaskFor(bwrapSpec.args, fs.realpathSync(deniedReadDir)), true, "deniedReadDir must remain masked");
			assert.equal(hasTmpfsMaskFor(bwrapSpec.args, fs.realpathSync(cfgDir)), true, "LEAF_CONFIG_DIR must remain masked");
			assert.equal(hasTmpfsMaskFor(bwrapSpec.args, fs.realpathSync(seedHome)), true, "*_SEED_HOME must remain masked");
			assert.equal(hasTmpfsMaskFor(bwrapSpec.args, fs.realpathSync(fakeSsh)), true, "~/.ssh must remain masked");
			assert.equal(hasTmpfsMaskFor(bwrapSpec.args, fs.realpathSync(siblingHome)), true, "sibling actor home must remain masked");
			// Legitimate ownHome IS bound writable and NOT masked
			assert.equal(hasRwBindFor(bwrapSpec.args, fs.realpathSync(ownHome)), true, "valid ownHome must be RW-bound");
			assert.equal(hasTmpfsMaskFor(bwrapSpec.args, fs.realpathSync(ownHome)), false, "valid ownHome must not be masked");

			// Darwin prepareStrictSandboxLaunch: mirrors bwrap defense-in-depth
			const darwinLaunch = prepareStrictSandboxLaunch({
				command: "/bin/echo",
				args: ["ok"],
				cwd: wt,
				policy: {
					worktreeRoot: wt,
					writeScope: [],
					roBinds: [roBindDir],
					denyRead: [deniedReadDir],
					denyWrite: [deniedWriteDir],
				},
				env: { PATH: "/usr/bin:/bin", HOME: ownHome },
				hostEnv: {
					PATH: "/usr/bin:/bin",
					LEAF_CONFIG_DIR: cfgDir,
					LEAF_ENV_FILE: envFile,
					LEAF_DELEGATE_CLAUDE_SEED_HOME: seedHome,
					LEAF_DELEGATE_HOMES_DIR: homesRoot,
				},
				platform: "darwin",
				seatbeltBin: fakeSb,
				extraWritablePaths: [...badExtraPaths, ownHome],
			});
			try {
				const profIdx = darwinLaunch.args.indexOf("-f");
				const sbText = fs.readFileSync(darwinLaunch.args[profIdx + 1]!, "utf8");
				const writeAllow = sbText.slice(
					sbText.indexOf("(allow file-write*"),
					sbText.indexOf(";; Network egress policy"),
				);
				for (const bad of [deniedReadDir, deniedReadChild, deniedWriteDir, roBindDir, cfgDir, seedHome, homesRoot, symlinkHome, wt, wtSub]) {
					assert.equal(
						writeAllow.includes(`(subpath "${darwinNorm(bad)}")`),
						false,
						`darwin Seatbelt MUST NOT allow file-write* for forbidden extraWritablePaths entry: ${bad}`,
					);
				}
				assert.equal(writeAllow.includes(`(subpath "${darwinNorm(ownHome)}")`), true, "valid ownHome must be writable in Seatbelt");
			} finally {
				darwinLaunch.cleanup?.();
			}

			// Direct generateSeatbeltProfile throws INVALID_PATH on forbidden extraWritablePaths
			const macPolicy = {
				allowedWorktreeRoots: ["/Users/alice/wt"],
				denyReadPaths: ["/private/tmp/explicit-denied"],
			};
			for (const forbidden of [
				"/Users",
				"/Users/alice",
				"/private/tmp",
				"/tmp",
				"/etc/ssl",
				"/var/lib/leaf",
				"/var/lib/leaf/v4",
				"/Users/alice/.ssh",
				"/Users/alice/wt",
				"/Users/alice/wt/sub",
				"/private/tmp/leaf-sb-profile-501-evil",
				"/private/tmp/explicit-denied/child",
			]) {
				assert.throws(
					() =>
						generateSeatbeltProfile({
							homeDir: "/Users/alice",
							worktreePath: "/Users/alice/wt",
							policy: macPolicy,
							tempDir: DEFAULT_SEATBELT_TEMP_DIR,
							writeScope: [],
							extraWritablePaths: [forbidden],
						}),
					(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_PATH",
					`generateSeatbeltProfile must reject forbidden extraWritablePaths entry: ${forbidden}`,
				);
			}
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

describe("Linux bwrap bindAllowedProxySock enforces directory-prefix & glob denyRead without suppressing ancestor masks", () => {
	it("1. rejects LEAF_CTX_PROXY_SOCK and LEAF_BG_PROXY_SOCK matching parent-prefix, glob, ancestor-glob, symlink-glob, env denyRead, or default/host masks and keeps ancestor dir masked", async (t) => {
		if (process.platform === "win32") {
			t.skip("[PLATFORM_ONLY] POSIX Unix domain socket and symlink proxy mask test requires POSIX");
			return;
		}
		const tmp = makeTempDir("leaf-i3803-unit-");
		const wt = path.join(tmp, "wt");
		const fakeHome = path.join(tmp, "home");
		const fakeSsh = path.join(fakeHome, ".ssh");
		const deniedDir = path.join(tmp, "run-leaf");
		const globDir = path.join(tmp, "priv-zone-99");
		const cfgDir = path.join(tmp, "leaf-cfg");
		const allowedDir = path.join(tmp, "allowed-socks");

		fs.mkdirSync(wt, { recursive: true });
		fs.mkdirSync(fakeSsh, { recursive: true });
		fs.mkdirSync(deniedDir, { recursive: true });
		fs.mkdirSync(globDir, { recursive: true });
		fs.mkdirSync(cfgDir, { recursive: true });
		fs.mkdirSync(allowedDir, { recursive: true });

		const servers: net.Server[] = [];
		try {
			const deniedPrefixSock = path.join(deniedDir, "ctx.sock");
			const deniedBgSock = path.join(deniedDir, "bg.sock");
			const globZoneSock = path.join(globDir, "ctx.ipc");
			const sshSock = path.join(fakeSsh, "proxy.sock");
			const cfgSock = path.join(cfgDir, "proxy.sock");
			const allowedSock = path.join(allowedDir, "allowed.sock");
			const aliasToAllowedSock = path.join(tmp, "alias-sock");

			for (const p of [deniedPrefixSock, deniedBgSock, globZoneSock, sshSock, cfgSock, allowedSock]) {
				servers.push(await listenUnixSocket(p));
			}
			fs.symlinkSync(allowedSock, aliasToAllowedSock);

			// Case A: Directory-prefix denyRead on deniedDir blocks BOTH ctx & bg sockets AND keeps deniedDir masked!
			const prefixSpec = buildBwrapArgs({
				bwrapBin: "/usr/bin/bwrap",
				command: "/bin/true",
				args: [],
				cwd: wt,
				policy: {
					worktreeRoot: wt,
					writeScope: [],
					denyRead: [deniedDir],
				},
				env: {
					PATH: "/usr/bin:/bin",
					LEAF_CTX_PROXY_SOCK: deniedPrefixSock,
					LEAF_BG_PROXY_SOCK: deniedBgSock,
				},
				hostEnv: { PATH: "/usr/bin:/bin" },
				hostHomeDir: fakeHome,
			});
			assert.equal(hasRwBindFor(prefixSpec.args, fs.realpathSync(deniedPrefixSock)), false, "ctx sock under deniedDir must NOT be bound");
			assert.equal(hasRwBindFor(prefixSpec.args, fs.realpathSync(deniedBgSock)), false, "bg sock under deniedDir must NOT be bound");
			assert.equal(
				hasTmpfsMaskFor(prefixSpec.args, fs.realpathSync(deniedDir)),
				true,
				"deniedDir MUST be masked with --perms 0000 --tmpfs (not suppressed by protectAncestorsOf)",
			);
			assert.equal(prefixSpec.env.LEAF_CTX_PROXY_SOCK, undefined, "denied LEAF_CTX_PROXY_SOCK must be removed from child env");
			assert.equal(prefixSpec.env.LEAF_BG_PROXY_SOCK, undefined, "denied LEAF_BG_PROXY_SOCK must be removed from child env");

			// Case B: Glob denyRead (*.sock via LEAF_SANDBOX_DENY_READ) blocks direct socket AND symlink alias to *.sock
			const globSpec = buildBwrapArgs({
				bwrapBin: "/usr/bin/bwrap",
				command: "/bin/true",
				args: [],
				cwd: wt,
				policy: { worktreeRoot: wt, writeScope: [] },
				env: {
					PATH: "/usr/bin:/bin",
					LEAF_CTX_PROXY_SOCK: allowedSock,
					LEAF_BG_PROXY_SOCK: aliasToAllowedSock,
				},
				hostEnv: {
					PATH: "/usr/bin:/bin",
					LEAF_SANDBOX_DENY_READ: "*.sock",
				},
				hostHomeDir: fakeHome,
			});
			assert.equal(hasRwBindFor(globSpec.args, fs.realpathSync(allowedSock)), false, "*.sock glob must block LEAF_CTX_PROXY_SOCK");
			assert.equal(hasDevNullMaskFor(globSpec.args, fs.realpathSync(allowedSock)), true, "glob-denied socket must be masked with /dev/null");
			assert.equal(globSpec.env.LEAF_CTX_PROXY_SOCK, undefined);
			assert.equal(globSpec.env.LEAF_BG_PROXY_SOCK, undefined);

			// Case C: Ancestor-directory glob denyRead (/tmp/.../priv-zone-*) blocks child socket even without .sock extension
			const ancestorGlobSpec = buildBwrapArgs({
				bwrapBin: "/usr/bin/bwrap",
				command: "/bin/true",
				args: [],
				cwd: wt,
				policy: {
					worktreeRoot: wt,
					writeScope: [],
					denyRead: [path.join(tmp, "priv-zone-*")],
				},
				env: {
					PATH: "/usr/bin:/bin",
					LEAF_CTX_PROXY_SOCK: globZoneSock,
				},
				hostEnv: { PATH: "/usr/bin:/bin" },
				hostHomeDir: fakeHome,
			});
			assert.equal(hasRwBindFor(ancestorGlobSpec.args, fs.realpathSync(globZoneSock)), false, "ancestor-dir glob must block proxy socket");
			assert.equal(hasDevNullMaskFor(ancestorGlobSpec.args, fs.realpathSync(globZoneSock)), true);
			assert.equal(ancestorGlobSpec.env.LEAF_CTX_PROXY_SOCK, undefined);

			// Case D: Socket inside ~/.ssh or LEAF_CONFIG_DIR (implicit default/host masks) must NOT be bound and must NOT suppress masks!
			const implicitMaskSpec = buildBwrapArgs({
				bwrapBin: "/usr/bin/bwrap",
				command: "/bin/true",
				args: [],
				cwd: wt,
				policy: { worktreeRoot: wt, writeScope: [] },
				env: {
					PATH: "/usr/bin:/bin",
					LEAF_CTX_PROXY_SOCK: sshSock,
					LEAF_BG_PROXY_SOCK: cfgSock,
				},
				hostEnv: {
					PATH: "/usr/bin:/bin",
					LEAF_CONFIG_DIR: cfgDir,
				},
				hostHomeDir: fakeHome,
			});
			assert.equal(hasRwBindFor(implicitMaskSpec.args, fs.realpathSync(sshSock)), false, "socket in ~/.ssh must not be bound");
			assert.equal(hasRwBindFor(implicitMaskSpec.args, fs.realpathSync(cfgSock)), false, "socket in LEAF_CONFIG_DIR must not be bound");
			assert.equal(hasTmpfsMaskFor(implicitMaskSpec.args, fs.realpathSync(fakeSsh)), true, "~/.ssh must remain masked");
			assert.equal(hasTmpfsMaskFor(implicitMaskSpec.args, fs.realpathSync(cfgDir)), true, "LEAF_CONFIG_DIR must remain masked");
			assert.equal(implicitMaskSpec.env.LEAF_CTX_PROXY_SOCK, undefined);
			assert.equal(implicitMaskSpec.env.LEAF_BG_PROXY_SOCK, undefined);

			// Case E: Both spellings of an allowed socket use its real bind path.
			const okSpec = buildBwrapArgs({
				bwrapBin: "/usr/bin/bwrap",
				command: "/bin/true",
				args: [],
				cwd: wt,
				policy: { worktreeRoot: wt, writeScope: [] },
				env: {
					PATH: "/usr/bin:/bin",
					LEAF_CTX_PROXY_SOCK: allowedSock,
					LEAF_BG_PROXY_SOCK: aliasToAllowedSock,
				},
				hostEnv: { PATH: "/usr/bin:/bin" },
				hostHomeDir: fakeHome,
			});
			assert.equal(hasRwBindFor(okSpec.args, fs.realpathSync(allowedSock)), true, "non-denied proxy socket must still be bound");
			assert.equal(okSpec.env.LEAF_CTX_PROXY_SOCK, fs.realpathSync(allowedSock));
			assert.equal(okSpec.env.LEAF_BG_PROXY_SOCK, fs.realpathSync(allowedSock));
		} finally {
			for (const s of servers) {
				await new Promise<void>((r) => s.close(() => r()));
			}
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("2. live Linux bwrap blocks connecting to prefix-denied and glob-denied proxy sockets and hides sibling secrets in denied parent dir", async (t) => {
		const bwrapBin = tryResolveLiveBwrap();
		if (!bwrapBin) {
			t.skip("[CAPABILITY_SKIP] Linux bwrap unavailable");
			return;
		}
		const tmp = makeTempDir("leaf-i3803-live-");
		const wt = path.join(tmp, "wt");
		const deniedDir = path.join(tmp, "run-leaf");
		const siblingSecret = path.join(deniedDir, "kernel.secret");
		const sockPath = path.join(deniedDir, "ctx.sock");
		fs.mkdirSync(wt, { recursive: true });
		fs.mkdirSync(deniedDir, { recursive: true });
		fs.writeFileSync(siblingSecret, "SIBLING_SECRET_VALUE");

		const server = await listenUnixSocket(sockPath);
		try {
			const probeScript = [
				"const fs = require('node:fs');",
				"const net = require('node:net');",
				"const sock = process.argv[1];",
				"const secretFile = process.argv[2];",
				"let secretResult = 'NONE';",
				"try { secretResult = 'LEAKED:' + fs.readFileSync(secretFile, 'utf8'); }",
				"catch (e) { secretResult = 'BLOCKED:' + (e.code || 'ERR'); }",
				"const c = net.createConnection(sock);",
				"c.on('data', (d) => { console.log(JSON.stringify({ env: process.env.LEAF_CTX_PROXY_SOCK ?? null, secretResult, sock: 'CONNECTED:' + d.toString().trim() })); c.destroy(); });",
				"c.on('error', (e) => { console.log(JSON.stringify({ env: process.env.LEAF_CTX_PROXY_SOCK ?? null, secretResult, sock: 'BLOCKED:' + (e.code || 'ERR') })); });",
			].join(" ");

			// 1. Parent-directory prefix denyRead blocks BOTH the socket AND sibling files in the parent directory!
			const prefixSpec = buildBwrapArgs({
				bwrapBin,
				command: process.execPath,
				args: ["-e", probeScript, sockPath, siblingSecret],
				cwd: wt,
				policy: {
					worktreeRoot: wt,
					writeScope: [],
					denyRead: [deniedDir],
				},
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					LEAF_CTX_PROXY_SOCK: sockPath,
				},
				hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
			});
			const { stdout: prefixOut } = await execFileAsync(prefixSpec.bin, prefixSpec.args, {
				env: prefixSpec.env,
				encoding: "utf8",
				timeout: 10_000,
			});
			const prefixRes = JSON.parse(prefixOut.trim()) as { env: string | null; secretResult: string; sock: string };
			assert.equal(prefixRes.env, null, "LEAF_CTX_PROXY_SOCK must be stripped when denied");
			assert.match(prefixRes.sock, /^BLOCKED:/, `prefix-denied socket must be unreachable: ${prefixOut}`);
			assert.match(prefixRes.secretResult, /^BLOCKED:/, `sibling secret in deniedDir must be masked: ${prefixOut}`);

			// 2. Glob denyRead (*.sock) blocks connecting to the socket
			const globSpec = buildBwrapArgs({
				bwrapBin,
				command: process.execPath,
				args: ["-e", probeScript, sockPath, siblingSecret],
				cwd: wt,
				policy: {
					worktreeRoot: wt,
					writeScope: [],
					denyRead: ["*.sock"],
				},
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					LEAF_CTX_PROXY_SOCK: sockPath,
				},
				hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
			});
			const { stdout: globOut } = await execFileAsync(globSpec.bin, globSpec.args, {
				env: globSpec.env,
				encoding: "utf8",
				timeout: 10_000,
			});
			const globRes = JSON.parse(globOut.trim()) as { env: string | null; secretResult: string; sock: string };
			assert.equal(globRes.env, null, "LEAF_CTX_PROXY_SOCK must be stripped when glob-denied");
			assert.match(globRes.sock, /^BLOCKED:/, `glob-denied socket must be unreachable: ${globOut}`);

			// 3. Allowed socket (no denyRead) remains reachable inside live bwrap
			const okSpec = buildBwrapArgs({
				bwrapBin,
				command: process.execPath,
				args: ["-e", probeScript, sockPath, siblingSecret],
				cwd: wt,
				policy: { worktreeRoot: wt, writeScope: [] },
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					LEAF_CTX_PROXY_SOCK: sockPath,
				},
				hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
			});
			const { stdout: okOut } = await execFileAsync(okSpec.bin, okSpec.args, {
				env: okSpec.env,
				encoding: "utf8",
				timeout: 10_000,
			});
			const okRes = JSON.parse(okOut.trim()) as { env: string | null; secretResult: string; sock: string };
			assert.equal(okRes.env, sockPath);
			assert.equal(okRes.sock, "CONNECTED:pong", `allowed proxy socket must remain reachable: ${okOut}`);
		} finally {
			await new Promise<void>((r) => server.close(() => r()));
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

it("bwrap shell and delegate exit without host /proc scans, lightweight still checks orphans", async (t) => {
	const bwrapBin = tryResolveLiveBwrap();
	if (!bwrapBin) return t.skip("requires Linux bubblewrap");
	const cwd = makeTempDir();
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const policy = { worktreeRoot: cwd, writeScope: ["."] };
	const env = { PATH: process.env.PATH };
	const driver = createSandboxDriver({ mode: "strict", bwrapBin, env });
	resetLinuxEnvelopeScanStats();
	const reads = t.mock.method(fs, "readdirSync");
	const scans = () => reads.mock.calls.filter((call) => call.arguments[0] === "/proc").length;
	const result = await driver.exec({ cwd, policy, command: "true" });
	assert.equal(result.exitCode, 0, result.stderr);
	assert.equal(scans(), 0);
	assert.equal(getLinuxEnvelopeScanStats().asyncProcScans, 0);

	const spawner = createSandboxProcessSpawner({ driver, policy, baseEnv: env });
	const handle = await spawner.spawn({ bin: "/bin/true", args: [], cwd, env, stdio: "stdin-ignore" });
	await new Promise<void>((resolve) => handle.child.once("close", () => resolve()));
	await handle.cleanup();
	assert.equal(handle.child.exitCode, 0);
	await delay(50);
	assert.equal(scans(), 0);
	assert.equal(getLinuxEnvelopeScanStats().asyncProcScans, 0);

	const lightweight = createSandboxDriver({ mode: "lightweight", env });
	assert.equal((await lightweight.exec({ cwd, policy, command: "true" })).exitCode, 0);
	const deadline = Date.now() + 2_000;
	while (getLinuxEnvelopeScanStats().asyncProcScans < 1 && Date.now() < deadline) {
		await delay(10);
	}
	assert.equal(scans(), 0, "I5202: lightweight orphan /proc sweep must run off the main thread");
	assert.equal(getLinuxEnvelopeScanStats().asyncProcScans, 1);
});

describe("Strict OS sandbox default network isolation (Linux bwrap --unshare-net & macOS Seatbelt)", () => {
	it("1. parses LEAF_SANDBOX_ALLOW_NETWORK fail-closed and enforces explicit-deny precedence without leaking into child env", () => {
		assert.equal(parseSandboxAllowNetworkEnv({}), false);
		assert.equal(parseSandboxAllowNetworkEnv({ LEAF_SANDBOX_ALLOW_NETWORK: "" }), false);
		assert.equal(parseSandboxAllowNetworkEnv({ LEAF_SANDBOX_ALLOW_NETWORK: "0" }), false);
		assert.equal(parseSandboxAllowNetworkEnv({ LEAF_SANDBOX_ALLOW_NETWORK: "false" }), false);
		assert.equal(parseSandboxAllowNetworkEnv({ LEAF_SANDBOX_ALLOW_NETWORK: "yes" }), false);
		assert.equal(parseSandboxAllowNetworkEnv({ LEAF_SANDBOX_ALLOW_NETWORK: "1" }), true);
		assert.equal(parseSandboxAllowNetworkEnv({ LEAF_SANDBOX_ALLOW_NETWORK: "true" }), true);
		assert.equal(parseSandboxAllowNetworkEnv({ LEAF_SANDBOX_ALLOW_NETWORK: " TRUE " }), true);

		assert.equal(resolveStrictAllowNetwork({}), false);
		assert.equal(resolveStrictAllowNetwork({ hostEnv: { LEAF_SANDBOX_ALLOW_NETWORK: "1" } }), true);
		assert.equal(
			resolveStrictAllowNetwork({ policyAllowNetwork: false, hostEnv: { LEAF_SANDBOX_ALLOW_NETWORK: "1" } }),
			false,
		);
		assert.equal(
			resolveStrictAllowNetwork({ policyAllowNetwork: false, allowNetwork: true }),
			false,
		);
		assert.equal(
			resolveStrictAllowNetwork({ policyAllowNetwork: true, allowNetwork: false }),
			false,
		);
		assert.equal(resolveStrictAllowNetwork({ policyAllowNetwork: true, hostEnv: {} }), true);
		assert.equal(resolveStrictAllowNetwork({ allowNetwork: true, hostEnv: {} }), true);

		const sanitizedStrict = sanitizeSandboxChildEnv(
			{ PATH: "/usr/bin:/bin", LEAF_SANDBOX_ALLOW_NETWORK: "1" },
			undefined,
			{ strict: true },
		);
		assert.equal(sanitizedStrict.LEAF_SANDBOX_ALLOW_NETWORK, undefined);
		const sanitizedLight = sanitizeSandboxChildEnv(
			{ PATH: "/usr/bin:/bin", LEAF_SANDBOX_ALLOW_NETWORK: "1" },
			undefined,
			{ strict: false },
		);
		assert.equal(sanitizedLight.LEAF_SANDBOX_ALLOW_NETWORK, undefined);

		const basePoolKey = {
			actorId: "worker-net",
			provider: "codex",
			worktreeRoot: "/tmp/wt",
			sandboxMode: "strict",
			sandboxDriverMode: "strict",
			interactionMode: "headless",
			bin: "codex",
		};
		assert.notEqual(
			buildPersistentDelegateKey({ ...basePoolKey, allowNetwork: false }),
			buildPersistentDelegateKey({ ...basePoolKey, allowNetwork: true }),
		);
		assert.notEqual(
			buildPersistentDelegateKey({ ...basePoolKey, allowNetwork: undefined }),
			buildPersistentDelegateKey({ ...basePoolKey, allowNetwork: true }),
		);
	});

	it("2. Linux buildBwrapArgs includes --unshare-net by default and honors explicit host/policy allowNetwork opt-in without child-env escalation", () => {
		const tmp = makeTempDir("leaf-strict-net-linux-");
		const wt = path.join(tmp, "wt");
		try {
			fs.mkdirSync(wt, { recursive: true });
			const baseInput = {
				bwrapBin: "/usr/bin/bwrap",
				command: "/bin/true",
				args: [] as const,
				cwd: wt,
				policy: { worktreeRoot: wt, writeScope: ["."] as const },
				env: { PATH: "/usr/bin:/bin" },
			};

			// Default: fail-closed with --unshare-net
			const defaultSpec = buildBwrapArgs(baseInput);
			assert.equal(defaultSpec.args.includes("--unshare-net"), true, "strict bwrap must include --unshare-net by default");

			// Child env cannot escalate network access when hostEnv is omitted or clean
			const childEnvOnly = buildBwrapArgs({
				...baseInput,
				env: { PATH: "/usr/bin:/bin", LEAF_SANDBOX_ALLOW_NETWORK: "1" },
			});
			assert.equal(childEnvOnly.args.includes("--unshare-net"), true, "child env must never enable network without hostEnv");

			const childVsCleanHost = buildBwrapArgs({
				...baseInput,
				env: { PATH: "/usr/bin:/bin", LEAF_SANDBOX_ALLOW_NETWORK: "1" },
				hostEnv: { PATH: "/usr/bin:/bin" },
			});
			assert.equal(childVsCleanHost.args.includes("--unshare-net"), true, "child env must not override clean hostEnv");

			// Trusted hostEnv LEAF_SANDBOX_ALLOW_NETWORK=1 opts out of --unshare-net
			const envOptIn = buildBwrapArgs({
				...baseInput,
				hostEnv: { PATH: "/usr/bin:/bin", LEAF_SANDBOX_ALLOW_NETWORK: "1" },
			});
			assert.equal(envOptIn.args.includes("--unshare-net"), false, "hostEnv LEAF_SANDBOX_ALLOW_NETWORK=1 should allow network");

			// Explicit policy.allowNetwork=true opts out of --unshare-net
			const policyOptIn = buildBwrapArgs({
				...baseInput,
				policy: { worktreeRoot: wt, writeScope: ["."], allowNetwork: true },
				hostEnv: { PATH: "/usr/bin:/bin" },
			});
			assert.equal(policyOptIn.args.includes("--unshare-net"), false, "policy.allowNetwork=true should allow network");

			// Explicit policy.allowNetwork=false overrides hostEnv and per-call allowNetwork=true
			const policyDenyWins = buildBwrapArgs({
				...baseInput,
				policy: { worktreeRoot: wt, writeScope: ["."], allowNetwork: false },
				hostEnv: { PATH: "/usr/bin:/bin", LEAF_SANDBOX_ALLOW_NETWORK: "1" },
				allowNetwork: true,
			});
			assert.equal(policyDenyWins.args.includes("--unshare-net"), true, "policy.allowNetwork=false must win over hostEnv and per-call override");
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("3. macOS prepareStrictSandboxLaunch denies network by default and respects policy/hostEnv allowNetwork opt-in without child-env escalation", async () => {
		const tmp = makeTempDir("leaf-strict-net-darwin-");
		const wt = path.join(tmp, "wt");
		const fakeSb = path.join(tmp, "fake-sandbox-exec");
		const sockPath = path.join(tmp, "ctx-proxy.sock");
		const sockServer = net.createServer();
		try {
			fs.mkdirSync(wt, { recursive: true });
			fs.writeFileSync(fakeSb, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			await new Promise<void>((resolve, reject) => {
				sockServer.once("error", reject);
				sockServer.listen(sockPath, () => resolve());
			});

			const readSeatbeltProfile = (opts: {
				policyAllowNetwork?: boolean;
				allowNetwork?: boolean;
				env?: NodeJS.ProcessEnv;
				hostEnv?: NodeJS.ProcessEnv;
			}): string => {
				const launch = prepareStrictSandboxLaunch({
					command: "/bin/echo",
					args: ["ok"],
					cwd: wt,
					policy: {
						worktreeRoot: wt,
						writeScope: ["."],
						...(opts.policyAllowNetwork !== undefined ? { allowNetwork: opts.policyAllowNetwork } : {}),
					},
					...(opts.allowNetwork !== undefined ? { allowNetwork: opts.allowNetwork } : {}),
					env: opts.env ?? { PATH: "/usr/bin:/bin" },
					...(opts.hostEnv !== undefined ? { hostEnv: opts.hostEnv } : {}),
					platform: "darwin",
					seatbeltBin: fakeSb,
				});
				try {
					const profIdx = launch.args.indexOf("-f");
					assert.ok(profIdx >= 0);
					return fs.readFileSync(launch.args[profIdx + 1]!, "utf8");
				} finally {
					launch.cleanup?.();
				}
			};

			// Default: denies all network
			const defaultProfile = readSeatbeltProfile({ hostEnv: { PATH: "/usr/bin:/bin" } });
			assert.equal(defaultProfile.includes("(deny network*)"), true);
			assert.equal(defaultProfile.includes("(deny network-outbound)"), true);
			assert.equal(defaultProfile.includes("(allow network-outbound)"), false, "default strict Seatbelt profile must deny outbound network");
			assert.equal(defaultProfile.includes("(allow network-outbound\n"), false);

			// Default with Unix proxy socket: allows ONLY the proxy socket literal, not blanket outbound network
			const proxyProfile = readSeatbeltProfile({
				env: { PATH: "/usr/bin:/bin", LEAF_CTX_PROXY_SOCK: sockPath },
				hostEnv: { PATH: "/usr/bin:/bin" },
			});
			assert.equal(proxyProfile.includes("(deny network*)"), true);
			assert.equal(proxyProfile.includes("(allow network-outbound)"), false, "proxy socket must not enable unrestricted network");
			assert.equal(
				proxyProfile.includes(`(allow network-outbound\n  (literal "${darwinNorm(fs.realpathSync(sockPath))}")`),
				true,
				"offline strict Seatbelt profile must still permit explicit proxy Unix socket",
			);

			// Child env cannot escalate network access
			const childEnvEscalation = readSeatbeltProfile({
				env: { PATH: "/usr/bin:/bin", LEAF_SANDBOX_ALLOW_NETWORK: "1" },
				hostEnv: { PATH: "/usr/bin:/bin" },
			});
			assert.equal(childEnvEscalation.includes("(allow network-outbound)"), false);

			// hostEnv LEAF_SANDBOX_ALLOW_NETWORK=1 opts in cleanly
			const envOptInProfile = readSeatbeltProfile({
				hostEnv: { PATH: "/usr/bin:/bin", LEAF_SANDBOX_ALLOW_NETWORK: "1" },
			});
			assert.equal(envOptInProfile.includes("\n(allow network-outbound)\n"), true);

			// Explicit policy.allowNetwork=true opts in cleanly
			const policyOptInProfile = readSeatbeltProfile({
				policyAllowNetwork: true,
				hostEnv: { PATH: "/usr/bin:/bin" },
			});
			assert.equal(policyOptInProfile.includes("\n(allow network-outbound)\n"), true);

			// Explicit policy.allowNetwork=false overrides hostEnv and per-call allowNetwork=true
			const policyDenyProfile = readSeatbeltProfile({
				policyAllowNetwork: false,
				allowNetwork: true,
				hostEnv: { PATH: "/usr/bin:/bin", LEAF_SANDBOX_ALLOW_NETWORK: "1" },
			});
			assert.equal(policyDenyProfile.includes("(allow network-outbound)"), false);
		} finally {
			await new Promise<void>((resolve) => sockServer.close(() => resolve()));
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("4. live Linux bwrap blocks host loopback TCP by default and permits it only when explicitly enabled", async (t) => {
		const bwrapBin = tryResolveLiveBwrap();
		if (!bwrapBin) {
			t.skip("[PLATFORM_ONLY] requires Linux bubblewrap");
			return;
		}
		const tmp = makeTempDir("leaf-strict-net-live-");
		const wt = path.join(tmp, "wt");
		const tcpServer = net.createServer((socket) => {
			socket.end("HOST_LOOPBACK_REACHED");
		});
		try {
			fs.mkdirSync(wt, { recursive: true });
			await new Promise<void>((resolve, reject) => {
				tcpServer.once("error", reject);
				tcpServer.listen(0, "127.0.0.1", () => resolve());
			});
			const addr = tcpServer.address();
			assert.ok(addr && typeof addr === "object");
			const port = addr.port;
			const probeScript = path.join(wt, "probe-net.cjs");
			fs.writeFileSync(
				probeScript,
				`const net = require("node:net");
const s = net.connect({ host: "127.0.0.1", port: ${port} });
s.setTimeout(2000, () => { process.stdout.write("ERR:TIMEOUT"); s.destroy(); });
let out = "";
s.on("data", (d) => { out += d.toString("utf8"); });
s.on("end", () => { process.stdout.write("OK:" + out); });
s.on("error", (e) => { process.stdout.write("ERR:" + (e.code || e.message)); });
`,
			);
			const probeCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(probeScript)}`;

			// Default strict driver: host loopback MUST be unreachable inside --unshare-net
			const defaultDriver = createSandboxDriver({
				mode: "strict",
				platform: "linux",
				bwrapBin,
				env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
			});
			const blockedRes = await defaultDriver.exec({
				command: probeCmd,
				cwd: wt,
				policy: { worktreeRoot: wt, writeScope: ["."] },
			});
			assert.equal(blockedRes.sandboxed, true);
			assert.equal(blockedRes.backend, "bwrap");
			assert.match(
				blockedRes.stdout,
				/^ERR:/,
				`strict default must block host loopback TCP, got stdout=${JSON.stringify(blockedRes.stdout)} stderr=${JSON.stringify(blockedRes.stderr)}`,
			);

			// Explicit policy.allowNetwork=true: host loopback becomes reachable
			const policyAllowedRes = await defaultDriver.exec({
				command: probeCmd,
				cwd: wt,
				policy: { worktreeRoot: wt, writeScope: ["."], allowNetwork: true },
			});
			assert.equal(policyAllowedRes.stdout, "OK:HOST_LOOPBACK_REACHED");

			// Explicit host env LEAF_SANDBOX_ALLOW_NETWORK=1: host loopback becomes reachable
			const envAllowedDriver = createSandboxDriver({
				mode: "strict",
				platform: "linux",
				bwrapBin,
				env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LEAF_SANDBOX_ALLOW_NETWORK: "1" },
			});
			const envAllowedRes = await envAllowedDriver.exec({
				command: probeCmd,
				cwd: wt,
				policy: { worktreeRoot: wt, writeScope: ["."] },
			});
			assert.equal(envAllowedRes.stdout, "OK:HOST_LOOPBACK_REACHED");

			// Explicit policy.allowNetwork=false overrides host env LEAF_SANDBOX_ALLOW_NETWORK=1
			const policyOverrideDenyRes = await envAllowedDriver.exec({
				command: probeCmd,
				cwd: wt,
				policy: { worktreeRoot: wt, writeScope: ["."], allowNetwork: false },
			});
			assert.match(
				policyOverrideDenyRes.stdout,
				/^ERR:/,
				`policy.allowNetwork=false must override LEAF_SANDBOX_ALLOW_NETWORK=1, got: ${policyOverrideDenyRes.stdout}`,
			);
		} finally {
			await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
