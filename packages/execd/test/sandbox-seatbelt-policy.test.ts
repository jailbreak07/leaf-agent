import { commitForReuse } from "./helpers/session-watermark.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { buildIsolatedHomeEnv } from "../../harness/src/index.ts";
import { DEFAULT_SENSITIVE_READ_PATTERNS } from "../../platform/src/index.ts";
import { buildPersistentDelegateKey } from "../src/delegate/persistent-pool.ts";
import { createDelegateAdapter } from "../src/delegate/rpc-runner.ts";
import { SandboxProcessSpawner } from "../src/delegate/sandbox-spawner.ts";
import { assertSeatbeltExecutionSupported, buildSeatbeltExecArgs, DEFAULT_MAC_DENY_READ_PATHS, DEFAULT_SEATBELT_TEMP_DIR, escapeSeatbeltString, generateSeatbeltProfile, MACOS_PROTECTED_USER_PATHS, SEATBELT_ALLOWED_MACH_SERVICES, SEATBELT_PROFILE_FILE_MODE, SEATBELT_SANDBOX_EXEC_BIN, SeatbeltProfileError, writeSeatbeltProfileFile } from "../src/index.ts";
import { LightweightSandboxDriver, prepareStrictSandboxLaunch, SandboxUnavailableError, StrictSandboxDriver } from "../src/sandbox/driver.ts";
import { collectDenyEntryFilters, compileSeatbeltDenyEntry } from "../src/sandbox/seatbelt-rules.ts";
import { writeFakePersistentCodex } from "./helpers/fake-cli.ts";
import { extractSbplRegexes, splitSeatbeltProfileBlocks } from "./helpers/seatbelt.ts";
import { darwinNorm, makeTempDir, rmTempDir } from "./helpers/tmp.ts";

// --- Consolidated from sandbox-seatbelt-policy.test.ts ---
describe("macOS Seatbelt policy, relative deny descendants, bare-command PATH resolution, and isolated HOME env", () => {
	const homeDir = "/Users/alice";
	const worktreePath = "/Users/alice/wt";

	it("compileSeatbeltDenyEntry & collectDenyEntryFilters match exact path and all descendants for relative entries", () => {
		const relativeEntries = [".vscode", ".git/info", ".husky", "private-dir", "credentials", "./.claude/commands/"];
		for (const entry of relativeEntries) {
			const compiled = compileSeatbeltDenyEntry(homeDir, entry);
			assert.equal(compiled.subpath, undefined);
			assert.ok(compiled.regex, `Expected regex for relative entry ${entry}`);
			assert.equal(compiled.regex!.includes("(?:"), false);
		}

		const filters = collectDenyEntryFilters(homeDir, relativeEntries);
		assert.deepEqual(filters.subpaths, []);
		const regexes = filters.regexes.map((r) => new RegExp(r));

		for (const target of [
			"/Users/alice/wt/.vscode",
			"/Users/alice/wt/.git/info",
			"/Users/alice/wt/.husky",
			"/Users/alice/wt/private-dir",
			"/Users/alice/wt/credentials",
			"/Users/alice/wt/.claude/commands",
			"/Users/alice/wt/.vscode/settings.json",
			"/Users/alice/wt/.VSCODE/tasks/build.json",
			"/Users/alice/wt/packages/app/.vscode/launch.json",
			"/Users/alice/wt/.git/info/exclude",
			"/Users/alice/wt/.GIT/INFO/attributes",
			"/Users/alice/wt/.husky/pre-commit",
			"/Users/alice/wt/.husky/_/husky.sh",
			"/Users/alice/wt/private-dir/secret.txt",
			"/Users/alice/wt/sub/PRIVATE-DIR/nested/deep/key.json",
			"/Users/alice/wt/credentials/service-account.json",
			"/Users/alice/wt/.claude/commands/deploy.md",
		]) {
			assert.equal(regexes.some((re) => re.test(target)), true, `Expected Seatbelt relative deny regexes to block "${target}"`);
		}

		for (const safeTarget of [
			"/Users/alice/wt/.vscode-extensions/ext.json",
			"/Users/alice/wt/my.vscode/settings.json",
			"/Users/alice/wt/.git/info2/exclude",
			"/Users/alice/wt/.husky-config/hook.sh",
			"/Users/alice/wt/private-dir-public/readme.md",
			"/Users/alice/wt/credentials-helper.ts",
			"/Users/alice/wt/src/index.ts",
		]) {
			assert.equal(regexes.some((re) => re.test(safeTarget)), false, `Expected NOT to false-positive block "${safeTarget}"`);
		}
	});

	it("generateSeatbeltProfile enforces descendant read/write hard-denies while preserving leaf glob semantics", () => {
		const profile = generateSeatbeltProfile({
			homeDir,
			worktreePath,
			policy: { allowedWorktreeRoots: [worktreePath], denyReadPaths: [".vscode", ".git/info", "private-dir", "credentials"] },
			tempDir: DEFAULT_SEATBELT_TEMP_DIR,
			extraDenyWritePaths: [".vscode", ".git/info", ".husky", ".git/hooks"],
		});

		const blocks = splitSeatbeltProfileBlocks(profile);
		assert.ok(blocks.hardDenyReadIdx > 0 && blocks.hardDenyWriteIdx > blocks.hardDenyReadIdx);
		const readRegexes = extractSbplRegexes(blocks.hardDenyReadBlock);
		const writeRegexes = extractSbplRegexes(blocks.hardDenyWriteBlock);

		for (const deniedRead of [
			"/Users/alice/wt/.vscode",
			"/Users/alice/wt/.vscode/settings.json",
			"/Users/alice/wt/.git/info/exclude",
			"/Users/alice/wt/private-dir/nested/token.txt",
			"/Users/alice/wt/credentials/oauth.json",
		]) {
			assert.equal(readRegexes.some((re) => re.test(deniedRead)), true, `Expected hard (deny file-read*) to block "${deniedRead}"`);
		}

		for (const deniedWrite of [
			"/Users/alice/wt/.vscode/settings.json",
			"/Users/alice/wt/.vscode/tasks.json",
			"/Users/alice/wt/.git/info/exclude",
			"/Users/alice/wt/.husky/pre-commit",
			"/Users/alice/wt/.git/hooks/post-checkout",
		]) {
			assert.equal(writeRegexes.some((re) => re.test(deniedWrite)), true, `Expected hard (deny file-write*) to block "${deniedWrite}"`);
		}

		assert.equal(
			readRegexes.some((re) => re.test("/Users/alice/wt/packages/auth/src/token/verify.ts")),
			false,
			"Wildcard leaf glob **/token must not block normal code inside a token/ directory",
		);
	});

	it("generateSeatbeltProfile allows Leaf Agent.app, runtime managers, and symlinked targetBin strictly read-only", (t) => {
		if (process.platform === "win32") {
			t.skip("[PLATFORM_ONLY] POSIX symlink test requires POSIX");
			return;
		}
		const tmp = makeTempDir("leaf-i4452-execd-sb-");
		t.after(() => rmTempDir(tmp));

		const appTranslocationNode =
			"/private/var/folders/xy/z987654321/T/AppTranslocation/AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE/d/Leaf Agent.app/Contents/Resources/resources/runtime/node/bin/node";
		const pkgRoot = path.join(tmp, "custom-cli", "lib", "node_modules", "my-cli");
		const pkgBin = path.join(pkgRoot, "bin");
		const linkDir = path.join(tmp, "custom-cli", "bin");
		fs.mkdirSync(pkgBin, { recursive: true });
		fs.mkdirSync(linkDir, { recursive: true });
		fs.writeFileSync(path.join(pkgRoot, "package.json"), '{"name":"my-cli"}');
		const realCli = path.join(pkgBin, "cli.js");
		fs.writeFileSync(realCli, "#!/usr/bin/env node\n", { mode: 0o755 });
		const targetBin = path.join(linkDir, "my-cli");
		fs.symlinkSync(realCli, targetBin);

		const profile = generateSeatbeltProfile({
			homeDir,
			worktreePath: "/Users/alice/worktrees/proj-a",
			tempDir: "/private/tmp/leaf-wt-i4452",
			policy: {
				allowedWorktreeRoots: ["/Users/alice/worktrees"],
				allowNetwork: false,
				denyReadPaths: ["~/.local", "~/.gemini", "~/.pi", "~/.claude", "~/.codex"],
			},
			explicitDenyReadPaths: [],
			env: {
				LEAF_NODE_BIN: appTranslocationNode,
				PATH: "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin:/usr/bin",
			},
			processExecPath: appTranslocationNode,
			targetBin,
		});

		const blocks = splitSeatbeltProfileBlocks(profile);
		assert.ok(blocks.hardDenyReadIdx > blocks.lastAllowIdx, "all (allow ...) blocks must precede (deny file-read* ...)");
		assert.ok(blocks.hardDenyWriteIdx > blocks.hardDenyReadIdx, "(deny file-write* ...) must follow (deny file-read* ...)");

		for (const p of [
			"/private/var/folders/xy/z987654321/T/AppTranslocation/AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE/d/Leaf Agent.app/Contents/Resources",
			"/Applications/Leaf Agent.app/Contents/Resources",
			"/Applications/Antigravity.app",
			"/Applications/Claude.app",
			"/Applications/Codex.app",
			"/Users/alice/.nvm",
			"/Users/alice/.fnm",
			"/Users/alice/.volta",
			"/Users/alice/.local/share/mise",
			"/Users/alice/.local/bin",
			"/Users/alice/.local/share/devin/cli",
			"/Users/alice/.gemini/bin",
			"/Users/alice/.gemini/antigravity-cli/bin",
			"/Users/alice/.kimi-code/bin",
			"/Users/alice/.pi/agent/install",
			darwinNorm(linkDir),
			darwinNorm(pkgRoot),
		]) {
			assert.ok(blocks.allowReadBlock.includes(`(subpath "${p}")`), `expected read subpath ${p}`);
			assert.equal(blocks.allowWriteBlock.includes(p), false, `SECURITY: must NEVER grant file-write* to ${p}`);
		}
		assert.equal(
			blocks.allowReadBlock.includes('(subpath "/Users/alice/.kimi-code")'),
			false,
			"SECURITY: generateSeatbeltProfile must not grant blanket read access to ~/.kimi-code",
		);

		assert.ok(
			blocks.hardDenyReadBlock.includes(
				'(require-all (subpath "/Users/alice/.local")',
			),
		);
		assert.ok(blocks.hardDenyReadBlock.includes('(require-not (subpath "/Users/alice/.local/share/devin/cli"))'));
		assert.ok(blocks.hardDenyReadBlock.includes('(require-all (subpath "/Users/alice/.gemini")'));
		assert.ok(blocks.hardDenyReadBlock.includes('(require-not (subpath "/Users/alice/.gemini/antigravity-cli/bin"))'));
		assert.ok(
			blocks.hardDenyReadBlock.includes(
				'(require-all (subpath "/Users/alice/.pi") (require-not (subpath "/Users/alice/.pi/agent/install")))',
			),
		);
		assert.ok(
			blocks.hardDenyReadBlock.includes(
				'(require-all (subpath "/Users/alice/.kimi-code") (require-not (subpath "/Users/alice/.kimi-code/bin")))',
			),
		);
		assert.ok(blocks.hardDenyReadBlock.includes('(subpath "/Users/alice/.kimi-code/config.toml")'));
		assert.ok(blocks.hardDenyReadBlock.includes('(subpath "/Users/alice/.kimi-code/oauth")'));
		assert.ok(blocks.hardDenyReadBlock.includes('(subpath "/Users/alice/.kimi-code/sessions")'));
		const kimiReadRegexes = extractSbplRegexes(blocks.hardDenyReadBlock);
		assert.equal(
			kimiReadRegexes.some((re) => re.test("/Users/alice/.kimi-code/CONFIG.TOML.BAK")),
			true,
			"Expected APFS case-insensitive regex to deny ~/.kimi-code/config.toml*",
		);
		assert.ok(blocks.hardDenyWriteBlock.includes('(subpath "/Users/alice/.local")'));
		assert.ok(blocks.hardDenyWriteBlock.includes('(subpath "/Users/alice/.pi")'));
		assert.ok(blocks.hardDenyWriteBlock.includes('(subpath "/Users/alice/.kimi-code")'));
		assert.equal(blocks.hardDenyWriteBlock.includes("require-not"), false, "write denies must never have carveout exemptions");
	});

	it("SandboxProcessSpawner pairs symlinked nvm script CLI with sibling node ahead of outer bundled Node 24", async (t) => {
		if (process.platform === "win32") {
			t.skip("[PLATFORM_ONLY] POSIX symlink test requires POSIX");
			return;
		}
		const tmp = makeTempDir("leaf-i4451-execd-spawner-");
		t.after(() => rmTempDir(tmp));

		const wt = path.join(tmp, "wt");
		const bundledBin = path.join(tmp, "bundled", "bin");
		const nvmBin = path.join(tmp, "nvm-v22", "bin");
		const pkgBin = path.join(tmp, "nvm-v22", "lib", "node_modules", "fake-cli", "bin");
		for (const d of [wt, bundledBin, nvmBin, pkgBin]) fs.mkdirSync(d, { recursive: true });

		fs.writeFileSync(
			path.join(bundledBin, "node"),
			'#!/bin/sh\nif [ "$1" = "--version" ]; then echo v20.19.0; else echo WRONG_BUNDLED_24; fi\n',
			{ mode: 0o755 },
		);
		fs.writeFileSync(
			path.join(nvmBin, "node"),
			'#!/bin/sh\nif [ "$1" = "--version" ]; then echo v22.14.0; else echo PAIRED_NVM_22; fi\n',
			{ mode: 0o755 },
		);
		const entry = path.join(pkgBin, "fake.js");
		fs.writeFileSync(entry, "#!/usr/bin/env node\n", { mode: 0o755 });
		const symlinkCli = path.join(nvmBin, "fake-cli");
		fs.symlinkSync(path.relative(nvmBin, entry), symlinkCli);

		const spawner = new SandboxProcessSpawner({
			driver: new LightweightSandboxDriver(),
			policy: { worktreeRoot: wt, writeScope: ["."], denyRead: [], denyWrite: [], roBinds: [], rwBinds: [] },
			baseEnv: { PATH: `${bundledBin}:${nvmBin}:/usr/bin:/bin` },
		});

		const handle = await spawner.spawn({
			bin: symlinkCli,
			args: [],
			cwd: wt,
			env: { PATH: `${bundledBin}:${nvmBin}:/usr/bin:/bin` },
			stdio: "pipe-all",
		});
		let out = "";
		handle.child.stdout?.on("data", (chunk) => {
			out += chunk.toString();
		});
		const exitCode = await new Promise<number | null>((resolve) => {
			handle.child.once("close", (code) => resolve(code));
		});
		await handle.cleanup();
		assert.equal(exitCode, 0);
		assert.equal(out.trim(), "PAIRED_NVM_22");
	});

	it("SandboxProcessSpawner.createLaunchWrapper and prepareStrictSandboxLaunch resolve bare CLI commands via PATH for Seatbelt read-only policy (R56)", async (t) => {
		if (process.platform === "win32") {
			t.skip("[PLATFORM_ONLY] POSIX executable & symlink test requires POSIX");
			return;
		}
		const tmp = makeTempDir("leaf-r56-seatbelt-bare-");
		t.after(() => rmTempDir(tmp));

		const wt = path.join(tmp, "wt");
		const fakeSeatbelt = path.join(tmp, "fake-sandbox-exec");
		const customBin = path.join(tmp, "custom-prefix", "bin");
		const pkgRoot = path.join(tmp, "custom-prefix", "lib", "node_modules", "custom-cli");
		const pkgBin = path.join(pkgRoot, "bin");
		const nativeBinDir = path.join(tmp, "native-prefix", "bin");
		for (const d of [wt, customBin, pkgBin, nativeBinDir]) fs.mkdirSync(d, { recursive: true });

		fs.writeFileSync(fakeSeatbelt, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		fs.writeFileSync(path.join(customBin, "node"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		fs.writeFileSync(path.join(pkgRoot, "package.json"), '{"name":"custom-cli"}');
		const realEntry = path.join(pkgBin, "cli.js");
		fs.writeFileSync(realEntry, "#!/usr/bin/env node\n", { mode: 0o755 });
		const symlinkCli = path.join(customBin, "custom-cli");
		fs.symlinkSync(path.relative(customBin, realEntry), symlinkCli);
		const nativeCli = path.join(nativeBinDir, "my-native-cli");
		fs.writeFileSync(nativeCli, "#!/bin/sh\necho ok\n", { mode: 0o755 });

		const spawner = new SandboxProcessSpawner({
			driver: new StrictSandboxDriver({ platform: "darwin", seatbeltBin: fakeSeatbelt }),
			policy: { worktreeRoot: wt, writeScope: ["."], denyRead: [], denyWrite: [], roBinds: [], rwBinds: [] },
			baseEnv: { PATH: `${customBin}:${nativeBinDir}:/usr/bin:/bin` },
		});

		const wrapped = await spawner.createLaunchWrapper()({
			targetBin: "custom-cli",
			targetBaseArgs: ["--version"],
			cwd: wt,
			env: {},
		});
		try {
			assert.equal(wrapped.sandboxed, true);
			const resolvedSymlink = path.join(fs.realpathSync(customBin), "custom-cli");
			assert.ok(wrapped.prefixArgs.includes(resolvedSymlink));
			assert.equal(wrapped.prefixArgs.includes("custom-cli"), false);

			const fIdx = wrapped.prefixArgs.indexOf("-f");
			assert.ok(fIdx >= 0 && wrapped.prefixArgs[fIdx + 1]);
			const blocks = splitSeatbeltProfileBlocks(fs.readFileSync(wrapped.prefixArgs[fIdx + 1]!, "utf8"));
			const expectedCustomBin = darwinNorm(customBin);
			const expectedPkgRoot = darwinNorm(pkgRoot);
			assert.ok(blocks.allowReadBlock.includes(`(subpath "${expectedCustomBin}")`));
			assert.ok(blocks.allowReadBlock.includes(`(subpath "${expectedPkgRoot}")`));
			assert.equal(blocks.allowWriteBlock.includes(expectedCustomBin), false);
			assert.equal(blocks.allowWriteBlock.includes(expectedPkgRoot), false);
		} finally {
			await wrapped.cleanup?.();
		}

		const directLaunch = prepareStrictSandboxLaunch({
			command: "my-native-cli",
			args: ["--help"],
			cwd: wt,
			policy: { worktreeRoot: wt, writeScope: ["."], denyRead: [], denyWrite: [], roBinds: [], rwBinds: [] },
			env: { PATH: `${nativeBinDir}:/usr/bin:/bin` },
			hostEnv: { PATH: `${nativeBinDir}:/usr/bin:/bin` },
			platform: "darwin",
			seatbeltBin: fakeSeatbelt,
		});
		try {
			assert.ok(directLaunch.args.includes(fs.realpathSync(nativeCli)));
			const fIdx = directLaunch.args.indexOf("-f");
			const blocks = splitSeatbeltProfileBlocks(fs.readFileSync(directLaunch.args[fIdx + 1]!, "utf8"));
			assert.ok(blocks.allowReadBlock.includes(`(subpath "${darwinNorm(nativeBinDir)}")`));
		} finally {
			directLaunch.cleanup?.();
		}
	});

	it("buildIsolatedHomeEnv and DelegateAdapter isolate KIMI/PI/OPENCODE home dirs and strip host OAR_PI_AGENT_DIR (R56)", async (t) => {
		const isolatedHome = path.join(os.tmpdir(), "isolated-home-r56");
		const env = buildIsolatedHomeEnv(
			{
				HOME: "/host/home",
				KIMI_CODE_HOME: "/host/kimi",
				PI_CODING_AGENT_DIR: "/host/pi",
				OAR_PI_AGENT_DIR: "/host/oar-pi",
				OPENCODE_CONFIG_DIR: "/host/opencode",
			},
			isolatedHome,
		);
		assert.equal(env.HOME, isolatedHome);
		assert.equal(env.CODEX_HOME, path.join(isolatedHome, ".codex"));
		assert.equal(env.CLAUDE_CONFIG_DIR, path.join(isolatedHome, ".claude"));
		assert.equal(env.KIMI_CODE_HOME, path.join(isolatedHome, ".kimi-code"));
		assert.equal(env.PI_CODING_AGENT_DIR, path.join(isolatedHome, ".pi", "agent"));
		assert.equal(env.OAR_PI_AGENT_DIR, undefined);
		assert.equal(env.OPENCODE_CONFIG_DIR, path.join(isolatedHome, ".config", "opencode"));

		const withExplicit = buildIsolatedHomeEnv(
			{ OAR_PI_AGENT_DIR: "/host/oar-pi" },
			isolatedHome,
			{ KIMI_CODE_HOME: "/explicit/kimi", OAR_PI_AGENT_DIR: "/explicit/oar-pi", OPENCODE_CONFIG_DIR: "/explicit/opencode" },
		);
		assert.equal(withExplicit.KIMI_CODE_HOME, "/explicit/kimi");
		assert.equal(withExplicit.OAR_PI_AGENT_DIR, "/explicit/oar-pi");
		assert.equal(withExplicit.PI_CODING_AGENT_DIR, undefined);
		assert.equal(withExplicit.OPENCODE_CONFIG_DIR, "/explicit/opencode");

		const tmp = makeTempDir("leaf-r56-execd-home-env-");
		t.after(() => rmTempDir(tmp));
		const wt = path.join(tmp, "wt");
		const seedHome = path.join(tmp, "seed-home");
		const homesRoot = path.join(tmp, "delegate-homes");
		const mockCli = path.join(tmp, "mock-agy.mjs");
		const envDump = path.join(tmp, "env-dump.json");
		for (const d of [wt, path.join(seedHome, ".kimi-code"), path.join(seedHome, ".pi", "agent"), path.join(seedHome, ".config", "opencode")]) {
			await fsp.mkdir(d, { recursive: true });
		}
		await fsp.writeFile(
			mockCli,
			`#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
if (!process.stdin.isTTY) {
  const rl = readline.createInterface({ input: process.stdin });
  for await (const _line of rl) { rl.close(); break; }
}
fs.writeFileSync(${JSON.stringify(envDump)}, JSON.stringify({
  HOME: process.env.HOME,
  CODEX_HOME: process.env.CODEX_HOME,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  KIMI_CODE_HOME: process.env.KIMI_CODE_HOME,
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  OAR_PI_AGENT_DIR: process.env.OAR_PI_AGENT_DIR,
  OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
}));
console.log(JSON.stringify({ event: "init", conversation_id: "sid-r56-1" }));
console.log(JSON.stringify({ event: "result", result: { conversation_id: "sid-r56-1", status: "SUCCESS", response: "ok" } }));
`,
			{ mode: 0o755 },
		);

		const adapter = createDelegateAdapter({
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: "/host/leaked-home",
			KIMI_CODE_HOME: "/host/leaked-kimi",
			PI_CODING_AGENT_DIR: "/host/leaked-pi",
			OAR_PI_AGENT_DIR: "/host/leaked-oar-pi",
			OPENCODE_CONFIG_DIR: "/host/leaked-opencode",
			LEAF_DELEGATE_AGY_BIN: mockCli,
			LEAF_HARNESS_DRIVER: "agy-stream-json",
			LEAF_DELEGATE_HOMES_DIR: homesRoot,
		});

		const res = await adapter.run({ provider: "agy", prompt: "check isolated env", cwd: wt, actorId: "worker-r56", seedHomeDir: seedHome });
		assert.equal(res.exitCode, 0, res.error);
		const seen = JSON.parse(await fsp.readFile(envDump, "utf8")) as Record<string, string | undefined>;
		assert.ok(seen.HOME && seen.HOME !== "/host/leaked-home");
		assert.equal(seen.CODEX_HOME, path.join(seen.HOME, ".codex"));
		assert.equal(seen.CLAUDE_CONFIG_DIR, path.join(seen.HOME, ".claude"));
		assert.equal(seen.KIMI_CODE_HOME, path.join(seen.HOME, ".kimi-code"));
		assert.equal(seen.PI_CODING_AGENT_DIR, path.join(seen.HOME, ".pi", "agent"));
		assert.equal(seen.OAR_PI_AGENT_DIR, undefined);
		assert.equal(seen.OPENCODE_CONFIG_DIR, path.join(seen.HOME, ".config", "opencode"));

		const resExplicit = await adapter.run({
			provider: "agy",
			prompt: "check explicit oar pi env",
			cwd: wt,
			actorId: "worker-r56-explicit",
			seedHomeDir: seedHome,
			env: { OAR_PI_AGENT_DIR: "/explicit/pi-agent" },
		});
		assert.equal(resExplicit.exitCode, 0, resExplicit.error);
		const seenExplicit = JSON.parse(await fsp.readFile(envDump, "utf8")) as Record<string, string | undefined>;
		assert.equal(seenExplicit.OAR_PI_AGENT_DIR, "/explicit/pi-agent");
		assert.equal(seenExplicit.PI_CODING_AGENT_DIR, undefined);
	});
});

// --- Consolidated seatbelt mac policy tests ---
describe("M1b-Seatbelt: macOS Seatbelt (.sb) profile generator & command builder", () => {
	const homeDir = "/Users/alice";
	const worktreePath = "/Users/alice/worktrees/project-a";

	it("converges baseline deny lists with @leaf/platform canonical sensitive paths and macOS protected paths", () => {
		for (const pattern of DEFAULT_SENSITIVE_READ_PATTERNS) {
			assert.ok(
				DEFAULT_MAC_DENY_READ_PATHS.includes(pattern),
				`DEFAULT_MAC_DENY_READ_PATHS must include platform pattern "${pattern}"`,
			);
		}
		for (const macPath of [
			"~/Library/Keychains",
			"~/Library/Application Support/Google/Chrome",
			"~/Library/Safari",
			"~/Library/Messages",
			"~/.ssh",
			"~/.aws",
			"~/.gnupg",
		]) {
			assert.ok(MACOS_PROTECTED_USER_PATHS.includes(macPath));
			assert.ok(DEFAULT_MAC_DENY_READ_PATHS.includes(macPath));
		}
	});

	it("generates deterministic default-deny .sb profile with worktree-only writes and last-match-wins hard denies", () => {
		const policy = {
			allowedWorktreeRoots: ["/Users/alice/worktrees"],
			allowedBinaries: ["/usr/bin/git"],
			denyReadPaths: ["~/Documents/TaxReturns"],
		};

		const profileA = generateSeatbeltProfile({
			homeDir,
			worktreePath,
			policy,
			tempDir: "/private/tmp/leaf-wt-a",
			extraReadPaths: ["/opt/custom-toolchain"],
		});
		const profileB = generateSeatbeltProfile({
			homeDir,
			worktreePath,
			policy,
			tempDir: "/private/tmp/leaf-wt-a",
			extraReadPaths: ["/opt/custom-toolchain"],
		});

		// Purely deterministic
		assert.equal(profileA, profileB);

		// Starts with (version 1) and (deny default)
		assert.ok(profileA.startsWith("(version 1)\n(deny default)\n"));

		// Explicit write confinement: deny all writes first, then allow ONLY worktreePath, tempDir, /dev/null
		assert.ok(profileA.includes('(deny file-write* (subpath "/"))'));
		assert.ok(
			profileA.includes(
				`(allow file-write*\n  (subpath "${worktreePath}")\n  (subpath "/private/tmp/leaf-wt-a")\n  (literal "/dev/null")\n)`,
			),
		);
		assert.ok(!profileA.includes(`(allow file-write*\n  (subpath "${homeDir}")`));

		// Extra read path included in allow file-read*
		assert.ok(profileA.includes('(subpath "/opt/custom-toolchain")'));

		// Network denied by default
		assert.ok(profileA.includes("(deny network*)"));
		assert.ok(profileA.includes("(deny network-outbound)"));
		assert.ok(!profileA.includes("(allow network-outbound"));

		// Fix 3: Minimal explicit mach-lookup allowlist (NO blanket `(allow mach-lookup)`, NO SecurityServer/launchservicesd/pasteboard)
		assert.ok(!profileA.includes("(allow mach-lookup)\n"), "Blanket (allow mach-lookup) must be absent");
		for (const svc of SEATBELT_ALLOWED_MACH_SERVICES) {
			assert.ok(profileA.includes(`(global-name "${svc}")`), `Missing allowlisted mach service ${svc}`);
		}
		for (const dangerousSvc of [
			"com.apple.SecurityServer",
			"com.apple.securityd",
			"com.apple.coreservices.launchservicesd",
			"com.apple.pasteboard.1",
		]) {
			assert.ok(!profileA.includes(dangerousSvc), `Dangerous mach service ${dangerousSvc} must be excluded`);
		}

		// Hard-deny rules appear AFTER all allow rules (SBPL last-match-wins)
		const lastAllowIdx = profileA.lastIndexOf("(allow ");
		const hardDenyReadIdx = profileA.indexOf("(deny file-read*");
		const hardDenyWriteIdx = profileA.lastIndexOf("(deny file-write*");
		assert.ok(hardDenyReadIdx > lastAllowIdx, "Hard deny file-read* must come after all allow rules");
		assert.ok(hardDenyWriteIdx > lastAllowIdx, "Hard deny file-write* must come after all allow rules");

		const hardDenyReadSection = profileA.slice(hardDenyReadIdx, hardDenyWriteIdx);
		const hardDenyWriteSection = profileA.slice(hardDenyWriteIdx);
		for (const protectedSubpath of [
			`${homeDir}/Library/Keychains`,
			`${homeDir}/Library/Application Support/Google/Chrome`,
			`${homeDir}/Library/Safari`,
			`${homeDir}/Library/Messages`,
			`${homeDir}/.ssh`,
			`${homeDir}/.aws`,
			`${homeDir}/.gnupg`,
			`${homeDir}/Documents/TaxReturns`,
		]) {
			const rule = `(subpath "${protectedSubpath}")`;
			assert.ok(hardDenyReadSection.includes(rule), `Missing file-read* deny rule for ${protectedSubpath}`);
			assert.ok(hardDenyWriteSection.includes(rule), `Missing file-write* deny rule for ${protectedSubpath}`);
		}
		// ~/.leaf is protected in final (deny file-write* ...)
		assert.ok(
			hardDenyWriteSection.includes(`(subpath "${homeDir}/.leaf")`),
			`Missing file-write* deny rule for ${homeDir}/.leaf`,
		);

		// Fix 2 & Fix 4: Single-backslash `#"..."` regex literals (NEVER `\\.`) with APFS case-insensitive `[aA]` classes
		const extractRegexes = (section: string): RegExp[] =>
			[...section.matchAll(/\(regex #"([^"]+)"\)/g)].map((m) => new RegExp(m[1]!));

		assert.ok(!profileA.includes("\\\\."), 'Emitted SBPL regex literals must NEVER contain double-escaped "\\\\."');
		assert.ok(hardDenyReadSection.includes("\\.[eE][nN][vV]$"), "Expected single-backslash case-insensitive .env regex");
		assert.ok(hardDenyReadSection.includes("\\.[pP][eE][mM]$"), "Expected single-backslash case-insensitive .pem regex");

		const readRegexes = extractRegexes(hardDenyReadSection);
		for (const sample of [
			"/Users/alice/worktrees/project-a/.env",
			"/Users/alice/worktrees/project-a/.ENV",
			"/Users/alice/worktrees/project-a/certs/SERVER.PEM",
			"/Users/alice/worktrees/project-a/keys/priv.KEY",
			"/Users/alice/worktrees/project-a/ID_RSA",
			"/Users/alice/worktrees/project-a/AUTH.JSON",
			"/Users/alice/library/keychains/login.keychain-db",
			"/Users/alice/worktrees/project-a/cookies.sqlite",
			"/Users/alice/worktrees/project-a/im-state.db-wal",
		]) {
			assert.ok(
				readRegexes.some((re) => re.test(sample)),
				`Expected emitted read-deny SBPL regexes to match "${sample}"`,
			);
		}
		assert.ok(
			!readRegexes.some((re) => re.test("/Users/alice/worktrees/project-a/fooXenv")),
			"Literal dot escape must not match arbitrary character",
		);

		// Fix 9: canonical sensitive write patterns (`**/state.db*`, `**/policy.json`) included in (deny file-write* ...)
		const writeRegexes = extractRegexes(hardDenyWriteSection);
		for (const writeProtected of [
			"/Users/alice/worktrees/project-a/state.db",
			"/Users/alice/worktrees/project-a/STATE.DB-WAL",
			"/Users/alice/worktrees/project-a/policy.json",
			"/Users/alice/worktrees/project-a/nested/POLICY.JSON",
		]) {
			assert.ok(
				writeRegexes.some((re) => re.test(writeProtected)),
				`Expected emitted write-deny SBPL regexes to match "${writeProtected}"`,
			);
		}
	});

	it("Fix 1, Fix 7 & Darwin path normalization: valid libsandbox remote tcp, tilde globs, and /tmp|/var -> /private/*", () => {
		// Policy allowNetwork=false cannot be escalated by per-call allowNetwork=true
		const offlinePolicy = { allowNetwork: false };
		const stillOffline = generateSeatbeltProfile({
			homeDir,
			worktreePath,
			policy: offlinePolicy,
			allowNetwork: true,
		});
		assert.ok(!stillOffline.includes("(allow network-outbound"));

		// Policy allowNetwork=true with no allowedHosts permits outbound network
		const openNetPolicy = { allowNetwork: true };
		const openNetProfile = generateSeatbeltProfile({ homeDir, worktreePath, policy: openNetPolicy });
		assert.ok(openNetProfile.includes("\n(allow network-outbound)\n"));

		// Per-call allowNetwork=false tightens an online policy to offline
		const tightenedProfile = generateSeatbeltProfile({
			homeDir,
			worktreePath,
			policy: openNetPolicy,
			allowNetwork: false,
		});
		assert.ok(!tightenedProfile.includes("(allow network-outbound"));

		// Fix 1: Non-loopback allowedHosts WITHOUT egressProxyPort fails closed (NEVER emits external hostnames!)
		const hostScopedPolicy = {
			allowNetwork: true,
			allowedHosts: ["api.example.com:443", "registry.example.org", "localhost:8080"],
		};
		const noProxyProfile = generateSeatbeltProfile({
			homeDir,
			worktreePath,
			policy: hostScopedPolicy,
		});
		assert.ok(!noProxyProfile.includes("(allow network-outbound"));
		assert.ok(!noProxyProfile.includes("api.example.com"));
		assert.ok(!noProxyProfile.includes("registry.example.org"));

		// Fix 1: Non-loopback allowedHosts WITH egressProxyPort emits ONLY localhost:<port> rules
		const proxyProfile = generateSeatbeltProfile({
			homeDir,
			worktreePath,
			policy: hostScopedPolicy,
			egressProxyPort: 18080,
		});
		assert.ok(!proxyProfile.includes("\n(allow network-outbound)\n"));
		assert.ok(proxyProfile.includes('(remote tcp "localhost:18080")'));
		assert.ok(proxyProfile.includes('(remote tcp "localhost:8080")'));
		assert.ok(!proxyProfile.includes("api.example.com"));
		assert.ok(!proxyProfile.includes("registry.example.org"));

		// Fix 1: Loopback-only allowedHosts work without egressProxyPort using strictly `localhost:<port>`
		const loopbackPolicy = {
			allowNetwork: true,
			allowedHosts: ["localhost:3000", "127.0.0.1:4000", "[::1]:5000"],
		};
		const loopbackProfile = generateSeatbeltProfile({
			homeDir,
			worktreePath,
			policy: loopbackPolicy,
		});
		assert.ok(loopbackProfile.includes('(remote tcp "localhost:3000")'));
		assert.ok(loopbackProfile.includes('(remote tcp "localhost:4000")'));
		assert.ok(loopbackProfile.includes('(remote tcp "localhost:5000")'));

		// Invalid egressProxyPort rejected fail-closed
		for (const badPort of [0, -1, 65536, 1.5, Number.NaN]) {
			assert.throws(
				() => generateSeatbeltProfile({ homeDir, worktreePath, policy: hostScopedPolicy, egressProxyPort: badPort }),
				(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_POLICY",
			);
		}

		// Fix 7: Leading ~/ in denyReadPaths expanded BEFORE glob conversion, escaping homeDir regex metacharacters
		const tildeGlobPolicy = {
			denyReadPaths: ["~/Documents/*.pdf"],
		};
		const metaHome = "/Users/alice.dev+1";
		const tildeProfile = generateSeatbeltProfile({
			homeDir: metaHome,
			worktreePath: "/tmp/wt-a",
			tempDir: "/var/folders/leaf-tmp",
			policy: tildeGlobPolicy,
		});
		// Polish: /tmp -> /private/tmp and /var -> /private/var normalized in SBPL rules
		assert.ok(tildeProfile.includes('(subpath "/private/tmp/wt-a")'));
		assert.ok(tildeProfile.includes('(subpath "/private/var/folders/leaf-tmp")'));

		const regexes = [...tildeProfile.matchAll(/\(regex #"([^"]+)"\)/g)].map((m) => new RegExp(m[1]!));
		assert.ok(regexes.some((re) => re.test("/Users/alice.dev+1/Documents/tax.pdf")));
		assert.ok(regexes.some((re) => re.test("/Users/alice.dev+1/documents/TAX.PDF")));
		assert.ok(!regexes.some((re) => re.test("/Users/aliceXdev+1/Documents/tax.pdf")));
		assert.ok(!regexes.some((re) => re.test("/Users/bob/Documents/tax.pdf")));

		// Polish & Addendum: Reject worktreePath === homeDir (even under broad allowedWorktreeRoots)
		const broadRootPolicy = {
			allowedWorktreeRoots: ["/Users"],
		};
		for (const homeVariant of [homeDir, homeDir.toUpperCase()]) {
			assert.throws(
				() => generateSeatbeltProfile({ homeDir, worktreePath: homeVariant, policy: broadRootPolicy }),
				(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_PATH",
			);
		}

		// Addendum: Validate worktreePath is inside policy.allowedWorktreeRoots when configured
		const rootedPolicy = {
			allowedWorktreeRoots: ["/Users/alice/worktrees", "/tmp/leaf-roots"],
		};
		assert.doesNotThrow(() =>
			generateSeatbeltProfile({ homeDir, worktreePath: "/Users/alice/worktrees/proj-a", policy: rootedPolicy }),
		);
		assert.doesNotThrow(() =>
			generateSeatbeltProfile({ homeDir, worktreePath: "/private/tmp/leaf-roots/proj-b", policy: rootedPolicy }),
		);
		for (const outsideWt of [
			"/Users/alice/other/proj-a",
			"/Users/alice/worktrees-evil/proj-a",
			"/private/tmp/other/proj-b",
		]) {
			assert.throws(
				() => generateSeatbeltProfile({ homeDir, worktreePath: outsideWt, policy: rootedPolicy }),
				(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_PATH",
				`Expected worktreePath "${outsideWt}" outside allowedWorktreeRoots to be rejected`,
			);
		}

		// Addendum: Constrain tempDir strictly under /private/tmp/ or /private/var/folders/ after Darwin normalization
		for (const validTempDir of [
			"/tmp/leaf-run-1",
			"/private/tmp/leaf-run-2",
			"/var/folders/ab/cd/T/leaf-run-3",
			"/private/var/folders/ab/cd/T/leaf-run-4",
		]) {
			const p = generateSeatbeltProfile({ homeDir, worktreePath, policy: offlinePolicy, tempDir: validTempDir });
			const expected = validTempDir.startsWith("/private/") ? validTempDir : `/private${validTempDir}`;
			assert.ok(p.includes(`(subpath "${expected}")`), `Expected normalized tempDir "${expected}" in profile`);
		}
		for (const badTempDir of [
			"/tmp",
			"/private/tmp",
			"/private/tmp/",
			"/var/folders",
			"/private/var/folders",
			"/var/tmp/leaf-run",
			"/private/tmp-evil/run",
			"/private/var/folders-evil/run",
			"/Users/alice/tmp",
			"/etc",
		]) {
			assert.throws(
				() => generateSeatbeltProfile({ homeDir, worktreePath, policy: offlinePolicy, tempDir: badTempDir }),
				(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_PATH",
				`Expected disallowed tempDir "${badTempDir}" to be rejected`,
			);
		}
	});

	it("rejects Scheme string injection, NUL bytes, control chars, invalid policy fields, and path traversal fail-closed", () => {
		const policy = {};

		// Scheme string escape helper rejects control chars/NUL and escapes quotes & backslashes
		assert.equal(escapeSeatbeltString('a"b\\c'), 'a\\"b\\\\c');
		assert.throws(
			() => escapeSeatbeltString("foo\0bar"),
			(err: unknown) => err instanceof SeatbeltProfileError && err.code === "SCHEME_INJECTION",
		);
		assert.throws(
			() => escapeSeatbeltString("foo\n(allow default)"),
			(err: unknown) => err instanceof SeatbeltProfileError && err.code === "SCHEME_INJECTION",
		);

		const injectionPayloads = [
			'/Users/alice/wt") (allow default) (subpath "/tmp',
			"/Users/alice/wt\n(allow default)",
			"/Users/alice/wt\r(allow default)",
			"/Users/alice/wt\0evil",
			"/Users/alice/wt\\escaped",
			"/Users/alice/wt; (allow default)",
			"/Users/alice/wt(allow)",
		];

		for (const payload of injectionPayloads) {
			assert.throws(
				() => generateSeatbeltProfile({ homeDir, worktreePath: payload, policy }),
				(err: unknown) => err instanceof SeatbeltProfileError && err.code === "SCHEME_INJECTION",
				`Expected worktreePath injection payload ${JSON.stringify(payload)} to be rejected`,
			);
			assert.throws(
				() => generateSeatbeltProfile({ homeDir: payload, worktreePath, policy }),
				(err: unknown) => err instanceof SeatbeltProfileError && err.code === "SCHEME_INJECTION",
				`Expected homeDir injection payload ${JSON.stringify(payload)} to be rejected`,
			);
			assert.throws(
				() => generateSeatbeltProfile({ homeDir, worktreePath, policy, extraReadPaths: [payload] }),
				(err: unknown) => err instanceof SeatbeltProfileError && err.code === "SCHEME_INJECTION",
				`Expected extraReadPaths injection payload ${JSON.stringify(payload)} to be rejected`,
			);
		}

		// Path traversal & relative/root paths rejected
		for (const badPath of ["/Users/alice/../bob", "relative/wt", "/"]) {
			assert.throws(
				() => generateSeatbeltProfile({ homeDir, worktreePath: badPath, policy }),
				(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_PATH",
			);
		}

		// Invalid policy entries fail closed
		assert.throws(
			() => generateSeatbeltProfile({ homeDir, worktreePath, policy: { allowedHosts: ["bad host!"] } }),
			(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_POLICY",
		);
		assert.throws(
			() => generateSeatbeltProfile({ homeDir, worktreePath, policy: { allowedBinaries: ["../bin/sh"] } }),
			(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_POLICY",
		);
	});

	it("builds deterministic /usr/bin/sandbox-exec args on Linux and enforces darwin execution guard", async () => {
		const spec = buildSeatbeltExecArgs({
			profilePath: "/private/tmp/leaf-sandbox/job-1.sb",
			command: "/usr/bin/git",
			args: ["status", "--porcelain"],
		});
		assert.equal(spec.bin, SEATBELT_SANDBOX_EXEC_BIN);
		assert.equal(spec.bin, "/usr/bin/sandbox-exec");
		assert.deepEqual(spec.args, [
			"-f",
			"/private/tmp/leaf-sandbox/job-1.sb",
			"--",
			"/usr/bin/git",
			"status",
			"--porcelain",
		]);

		// Darwin execution guard rejects linux/win32 and allows darwin
		assert.throws(
			() => assertSeatbeltExecutionSupported("linux"),
			(err: unknown) => err instanceof SeatbeltProfileError && err.code === "UNSUPPORTED_PLATFORM",
		);
		assert.throws(
			() =>
				buildSeatbeltExecArgs({
					profilePath: "/private/tmp/leaf-sandbox/job-1.sb",
					command: "/usr/bin/git",
					requireDarwin: true,
					platform: "linux",
				}),
			(err: unknown) => err instanceof SeatbeltProfileError && err.code === "UNSUPPORTED_PLATFORM",
		);
		assert.doesNotThrow(() => assertSeatbeltExecutionSupported("darwin"));
		const darwinSpec = buildSeatbeltExecArgs({
			profilePath: "/private/tmp/leaf-sandbox/job-1.sb",
			command: "/usr/bin/git",
			args: ["--version"],
			requireDarwin: true,
			platform: "darwin",
		});
		assert.deepEqual(darwinSpec.args, ["-f", "/private/tmp/leaf-sandbox/job-1.sb", "--", "/usr/bin/git", "--version"]);

		// Rejects traversal, NUL bytes, and Scheme/control chars in buildSeatbeltExecArgs
		assert.throws(
			() => buildSeatbeltExecArgs({ profilePath: "/tmp/../etc/profile.sb", command: "/usr/bin/git" }),
			(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_PATH",
		);
		assert.throws(
			() => buildSeatbeltExecArgs({ profilePath: '/tmp/bad".sb', command: "/usr/bin/git" }),
			(err: unknown) => err instanceof SeatbeltProfileError && err.code === "SCHEME_INJECTION",
		);
		assert.throws(
			() => buildSeatbeltExecArgs({ profilePath: "/tmp/ok.sb", command: "/usr/bin/../bin/sh" }),
			(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_COMMAND",
		);
		assert.throws(
			() => buildSeatbeltExecArgs({ profilePath: "/tmp/ok.sb", command: "/usr/bin/git", args: ["ok", "bad\0arg"] }),
			(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_COMMAND",
		);

		// Atomic 0600 profile file writer + symlink rejection
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-sb-write-"));
		try {
			const profile = generateSeatbeltProfile({
				homeDir,
				worktreePath,
			});
			const outFile = path.posix.join(tmp, "job.sb");
			const written = writeSeatbeltProfileFile(outFile, profile);
			assert.equal(written, outFile);
			assert.equal(fs.readFileSync(outFile, "utf8"), profile);
			if (process.platform !== "win32") {
				assert.equal(fs.statSync(outFile).mode & 0o777, SEATBELT_PROFILE_FILE_MODE);
			}
			const symlinkOut = path.posix.join(tmp, "link.sb");
			fs.symlinkSync(outFile, symlinkOut);
			assert.throws(
				() => writeSeatbeltProfileFile(symlinkOut, profile),
				(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_PATH",
			);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

// --- Consolidated sandbox pool and seatbelt tests ---
function extractWriteAllowBlock(sbText: string): string {
	const start = sbText.indexOf("(allow file-write*");
	const end = sbText.indexOf(";; Network egress policy");
	assert.ok(start >= 0 && end > start, "expected (allow file-write* ...) block in Seatbelt profile");
	return sbText.slice(start, end);
}

function extractWriteDenyBlock(sbText: string): string {
	const idx = sbText.lastIndexOf("(deny file-write*");
	assert.ok(idx >= 0, "expected final (deny file-write* ...) block in Seatbelt profile");
	return sbText.slice(idx);
}

describe("PersistentDelegateSessionPool retention key includes full sandbox policy and driver mode", () => {
	it("1. buildPersistentDelegateKey isolates denyWrite, roBinds, allowGitConfig, noProxy, and sandboxDriverMode with order-insensitive path sorting", () => {
		const base = {
			actorId: "worker-1",
			provider: "codex",
			worktreeRoot: "/tmp/wt",
			cwd: "/tmp/wt",
			sandboxMode: "workspace_write",
			sandboxDriverMode: "lightweight",
			interactionMode: "non_interactive",
			bin: "codex",
			writeScope: ["."],
			denyWrite: ["a.txt", "b.txt"],
			roBinds: ["/ro/a", "/ro/b"],
			allowGitConfig: false,
			noProxy: "127.0.0.1,localhost",
		};

		const baseKey = buildPersistentDelegateKey(base);

		// Order differences / duplicates / outer whitespace in denyWrite and roBinds MUST NOT cause false misses
		assert.equal(
			buildPersistentDelegateKey({
				...base,
				denyWrite: [" b.txt ", "a.txt", "a.txt"],
				roBinds: ["/ro/b", " /ro/a ", "/ro/b"],
				sandboxDriverMode: "LIGHTWEIGHT",
			}),
			baseKey,
		);

		// allowGitConfig: undefined and false have identical semantics (git config denied)
		assert.equal(
			buildPersistentDelegateKey({ ...base, allowGitConfig: undefined }),
			baseKey,
		);

		// Any tightening or change in each of the 5 fields MUST produce a distinct key
		assert.notEqual(
			buildPersistentDelegateKey({ ...base, denyWrite: ["a.txt", "b.txt", "c.txt"] }),
			baseKey,
			"adding denyWrite entry must invalidate reuse key",
		);
		assert.notEqual(
			buildPersistentDelegateKey({ ...base, denyWrite: [] }),
			baseKey,
			"removing denyWrite entries must invalidate reuse key",
		);
		assert.notEqual(
			buildPersistentDelegateKey({ ...base, roBinds: ["/ro/a", "/ro/b", "/ro/c"] }),
			baseKey,
			"adding roBinds entry must invalidate reuse key",
		);
		assert.notEqual(
			buildPersistentDelegateKey({ ...base, roBinds: [] }),
			baseKey,
			"removing roBinds entries must invalidate reuse key",
		);
		assert.notEqual(
			buildPersistentDelegateKey({ ...base, allowGitConfig: true }),
			baseKey,
			"toggling allowGitConfig must invalidate reuse key",
		);
		assert.notEqual(
			buildPersistentDelegateKey({ ...base, noProxy: "127.0.0.1" }),
			baseKey,
			"changing noProxy must invalidate reuse key",
		);
		assert.notEqual(
			buildPersistentDelegateKey({ ...base, noProxy: "" }),
			baseKey,
			"setting noProxy to empty string must differ from non-empty noProxy",
		);
		assert.notEqual(
			buildPersistentDelegateKey({ ...base, noProxy: undefined }),
			buildPersistentDelegateKey({ ...base, noProxy: "" }),
			"omitting noProxy must differ from explicit empty noProxy",
		);
		assert.notEqual(
			buildPersistentDelegateKey({ ...base, sandboxDriverMode: "strict" }),
			baseKey,
			"tightening sandboxDriverMode lightweight -> strict must invalidate reuse key",
		);
		assert.notEqual(
			buildPersistentDelegateKey({ ...base, sandboxDriverMode: "local" }),
			baseKey,
			"changing sandboxDriverMode lightweight -> local must invalidate reuse key",
		);
		assert.notEqual(
			buildPersistentDelegateKey({ ...base, sandboxDriverMode: undefined }),
			baseKey,
			"missing sandboxDriverMode must differ from explicit driver mode",
		);
	});

	it("2. DelegateAdapter reuses warm session when policy is equivalent (even reordered) and refuses reuse whenever denyWrite, roBinds, allowGitConfig, noProxy, or driver.mode changes", async () => {
		const tmpDir = makeTempDir("leaf-i4034-pool-");
		const wtDir = path.join(tmpDir, "wt");
		const roA = path.join(tmpDir, "ro-a");
		const roB = path.join(tmpDir, "ro-b");
		const roC = path.join(tmpDir, "ro-c");
		fs.mkdirSync(wtDir, { recursive: true });
		fs.mkdirSync(roA, { recursive: true });
		fs.mkdirSync(roB, { recursive: true });
		fs.mkdirSync(roC, { recursive: true });

		const fakeBin = writeFakePersistentCodex(tmpDir, "fake-codex.mjs");
		const baseEnv: NodeJS.ProcessEnv = {
			PATH: process.env.PATH,
			HOME: tmpDir,
			LEAF_DELEGATE_CODEX_BIN: fakeBin,
			LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmpDir, "homes"),
		};
		const adapter = createDelegateAdapter(baseEnv);
		const localDriver = new LightweightSandboxDriver({ mode: "local", env: baseEnv });
		const lightweightDriver = new LightweightSandboxDriver({ mode: "lightweight", env: baseEnv });
		const brokenStrictDriver = new StrictSandboxDriver({
			mode: "strict",
			env: baseEnv,
			bwrapBin: path.join(tmpDir, "nonexistent-bwrap"),
			seatbeltBin: path.join(tmpDir, "nonexistent-sandbox-exec"),
		});

		const extractPid = (text: string): string => {
			const m = text.match(/pid=(\d+)/);
			assert.ok(m?.[1], `expected pid=... in output, got: ${JSON.stringify(text)}`);
			return m[1];
		};

		try {
			// Turn 1: initial loose policy
			const r1 = await adapter.run({
				provider: "codex",
				prompt: "turn 1",
				cwd: wtDir,
				actorId: "worker-i4034",
				model: "gpt-5",
				sandbox: {
					driver: localDriver,
					policy: {
						worktreeRoot: wtDir,
						writeScope: ["."],
						denyWrite: ["a.txt", "b.txt"],
						roBinds: [roA, roB],
						allowGitConfig: true,
						noProxy: "127.0.0.1",
					},
				},
			});
			const pid1 = extractPid(r1.text);

			// Turn 2: identical policy with reordered denyWrite & roBinds -> MUST hot-reuse pid1
			const r2 = await adapter.run({
				provider: "codex",
				prompt: "turn 2",
				cwd: wtDir,
				actorId: "worker-i4034",
				model: "gpt-5",
				conversationId: r1.conversationId,
				persistedSessionWatermark: commitForReuse(adapter, "worker-i4034", r1),
				sandbox: {
					driver: localDriver,
					policy: {
						worktreeRoot: wtDir,
						writeScope: ["."],
						denyWrite: ["b.txt", "a.txt"],
						roBinds: [roB, roA],
						allowGitConfig: true,
						noProxy: "127.0.0.1",
					},
				},
			});
			assert.equal(extractPid(r2.text), pid1, "reordered denyWrite/roBinds with identical policy must hot-reuse warm session");

			// Turn 3: tighten denyWrite -> MUST refuse reuse and spawn fresh session
			const r3 = await adapter.run({
				provider: "codex",
				prompt: "turn 3",
				cwd: wtDir,
				actorId: "worker-i4034",
				model: "gpt-5",
				conversationId: r2.conversationId,
				persistedSessionWatermark: commitForReuse(adapter, "worker-i4034", r2),
				sandbox: {
					driver: localDriver,
					policy: {
						worktreeRoot: wtDir,
						writeScope: ["."],
						denyWrite: ["a.txt", "b.txt", "secret.txt"],
						roBinds: [roA, roB],
						allowGitConfig: true,
						noProxy: "127.0.0.1",
					},
				},
			});
			const pid3 = extractPid(r3.text);
			assert.notEqual(pid3, pid1, "tightening denyWrite must not reuse previous warm session");

			// Turn 4: tighten roBinds -> MUST refuse reuse
			const r4 = await adapter.run({
				provider: "codex",
				prompt: "turn 4",
				cwd: wtDir,
				actorId: "worker-i4034",
				model: "gpt-5",
				conversationId: r3.conversationId,
				persistedSessionWatermark: commitForReuse(adapter, "worker-i4034", r3),
				sandbox: {
					driver: localDriver,
					policy: {
						worktreeRoot: wtDir,
						writeScope: ["."],
						denyWrite: ["a.txt", "b.txt", "secret.txt"],
						roBinds: [roA, roB, roC],
						allowGitConfig: true,
						noProxy: "127.0.0.1",
					},
				},
			});
			const pid4 = extractPid(r4.text);
			assert.notEqual(pid4, pid3, "tightening roBinds must not reuse previous warm session");

			// Turn 5: tighten allowGitConfig (true -> false) -> MUST refuse reuse
			const r5 = await adapter.run({
				provider: "codex",
				prompt: "turn 5",
				cwd: wtDir,
				actorId: "worker-i4034",
				model: "gpt-5",
				conversationId: r4.conversationId,
				persistedSessionWatermark: commitForReuse(adapter, "worker-i4034", r4),
				sandbox: {
					driver: localDriver,
					policy: {
						worktreeRoot: wtDir,
						writeScope: ["."],
						denyWrite: ["a.txt", "b.txt", "secret.txt"],
						roBinds: [roA, roB, roC],
						allowGitConfig: false,
						noProxy: "127.0.0.1",
					},
				},
			});
			const pid5 = extractPid(r5.text);
			assert.notEqual(pid5, pid4, "tightening allowGitConfig must not reuse previous warm session");

			// Turn 6: change noProxy -> MUST refuse reuse
			const r6 = await adapter.run({
				provider: "codex",
				prompt: "turn 6",
				cwd: wtDir,
				actorId: "worker-i4034",
				model: "gpt-5",
				conversationId: r5.conversationId,
				persistedSessionWatermark: commitForReuse(adapter, "worker-i4034", r5),
				sandbox: {
					driver: localDriver,
					policy: {
						worktreeRoot: wtDir,
						writeScope: ["."],
						denyWrite: ["a.txt", "b.txt", "secret.txt"],
						roBinds: [roA, roB, roC],
						allowGitConfig: false,
						noProxy: "127.0.0.1,internal.corp",
					},
				},
			});
			const pid6 = extractPid(r6.text);
			assert.notEqual(pid6, pid5, "changing noProxy must not reuse previous warm session");

			// Turn 7: change sandbox.driver.mode (local -> lightweight) -> MUST refuse reuse
			const r7 = await adapter.run({
				provider: "codex",
				prompt: "turn 7",
				cwd: wtDir,
				actorId: "worker-i4034",
				model: "gpt-5",
				conversationId: r6.conversationId,
				persistedSessionWatermark: commitForReuse(adapter, "worker-i4034", r6),
				sandbox: {
					driver: lightweightDriver,
					policy: {
						worktreeRoot: wtDir,
						writeScope: ["."],
						denyWrite: ["a.txt", "b.txt", "secret.txt"],
						roBinds: [roA, roB, roC],
						allowGitConfig: false,
						noProxy: "127.0.0.1,internal.corp",
					},
				},
			});
			const pid7 = extractPid(r7.text);
			assert.notEqual(pid7, pid6, "changing sandbox.driver.mode local -> lightweight must not reuse previous warm session");

			// Turn 8: tighten sandbox.driver.mode (lightweight -> strict) -> MUST miss pool and fail-closed on missing strict binary instead of reusing warm lightweight session
			await assert.rejects(
				() =>
					adapter.run({
						provider: "codex",
						prompt: "turn 8",
						cwd: wtDir,
						actorId: "worker-i4034",
						model: "gpt-5",
						conversationId: r7.conversationId,
						persistedSessionWatermark: commitForReuse(adapter, "worker-i4034", r7),
						sandbox: {
							driver: brokenStrictDriver,
							policy: {
								worktreeRoot: wtDir,
								writeScope: ["."],
								denyWrite: ["a.txt", "b.txt", "secret.txt"],
								roBinds: [roA, roB, roC],
								allowGitConfig: false,
								noProxy: "127.0.0.1,internal.corp",
							},
						},
					}),
				(err: unknown) => err instanceof SandboxUnavailableError,
				"tightening sandbox.driver.mode to strict must not reuse warm lightweight container",
			);
		} finally {
			await adapter.dispose();
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("macOS Strict Seatbelt supports in-worktree policy.rwBinds without widening scope or weakening fail-closed checks", () => {
	it("1. prepareStrictSandboxLaunch (darwin) succeeds when policy.rwBinds is a valid subdir inside worktreeRoot for both full ['.'] and narrowed ['src'] writeScope", async () => {
		const tmp = makeTempDir("leaf-i4035-seatbelt-");
		const worktree = path.join(tmp, "workspace");
		const srcDir = path.join(worktree, "src");
		const otherDir = path.join(worktree, "other");
		const deliverablesDir = path.join(worktree, "deliverables", "I4035");
		const fakeSb = path.join(tmp, "fake-sandbox-exec");
		const capturedProfile = path.join(tmp, "captured.sb");

		try {
			for (const d of [srcDir, otherDir, deliverablesDir]) {
				fs.mkdirSync(d, { recursive: true });
			}
			// Fake sandbox-exec copies the generated profile to capturedProfile and exits 0
			fs.writeFileSync(
				fakeSb,
				`#!/bin/sh
if [ "$1" = "-f" ]; then
  cp "$2" ${JSON.stringify(capturedProfile)}
fi
exit 0
`,
				{ mode: 0o755 },
			);

			// Case A: writeScope: ["."] + in-worktree rwBinds
			const fullLaunch = prepareStrictSandboxLaunch({
				command: "/bin/echo",
				args: ["ok"],
				cwd: worktree,
				policy: {
					worktreeRoot: worktree,
					writeScope: ["."],
					rwBinds: [deliverablesDir],
				},
				env: { PATH: "/usr/bin:/bin" },
				hostEnv: { PATH: "/usr/bin:/bin" },
				platform: "darwin",
				seatbeltBin: fakeSb,
			});
			try {
				const profIdx = fullLaunch.args.indexOf("-f");
				assert.ok(profIdx >= 0);
				const sbText = fs.readFileSync(fullLaunch.args[profIdx + 1]!, "utf8");
				const writeAllow = extractWriteAllowBlock(sbText);
				const writeDeny = extractWriteDenyBlock(sbText);
				assert.equal(writeAllow.includes(`(subpath "${darwinNorm(worktree)}")`), true);
				assert.equal(writeAllow.includes(`(subpath "${darwinNorm(deliverablesDir)}")`), true);
				assert.equal(writeDeny.includes("git"), true, "sensitive .git rules must remain in final deny file-write*");
			} finally {
				fullLaunch.cleanup?.();
			}

			// Case B: narrowed writeScope: ["src"] + in-worktree rwBinds -> BOTH src and deliverablesDir writable, rest of worktree RO
			const narrowLaunch = prepareStrictSandboxLaunch({
				command: "/bin/echo",
				args: ["ok"],
				cwd: worktree,
				policy: {
					worktreeRoot: worktree,
					writeScope: ["src"],
					rwBinds: [deliverablesDir],
				},
				env: { PATH: "/usr/bin:/bin" },
				hostEnv: { PATH: "/usr/bin:/bin" },
				platform: "darwin",
				seatbeltBin: fakeSb,
			});
			try {
				const profIdx = narrowLaunch.args.indexOf("-f");
				assert.ok(profIdx >= 0);
				const sbText = fs.readFileSync(narrowLaunch.args[profIdx + 1]!, "utf8");
				const writeAllow = extractWriteAllowBlock(sbText);
				assert.equal(writeAllow.includes(`(subpath "${darwinNorm(srcDir)}")`), true, "writeScope subdir must be writable");
				assert.equal(writeAllow.includes(`(subpath "${darwinNorm(deliverablesDir)}")`), true, "in-worktree rwBind subdir must be writable");
				assert.equal(writeAllow.includes(`(subpath "${darwinNorm(worktree)}")`), false, "worktree root must remain read-only under narrowed writeScope");
				assert.equal(writeAllow.includes(`(subpath "${darwinNorm(path.dirname(deliverablesDir))}")`), false, "parent deliverables/ dir must remain read-only");
				assert.equal(writeAllow.includes(`(subpath "${darwinNorm(otherDir)}")`), false, "unauthorized sibling subdir must remain read-only");
			} finally {
				narrowLaunch.cleanup?.();
			}

			// Case C: end-to-end StrictSandboxDriver.exec startup on darwin with fake sandbox-exec (both full and narrowed writeScope)
			const driver = new StrictSandboxDriver({
				mode: "strict",
				platform: "darwin",
				seatbeltBin: fakeSb,
				env: { PATH: process.env.PATH },
			});
			const execFullRes = await driver.exec({
				command: "echo hello",
				cwd: worktree,
				policy: {
					worktreeRoot: worktree,
					writeScope: ["."],
					rwBinds: [deliverablesDir],
				},
			});
			assert.equal(execFullRes.exitCode, 0);
			assert.equal(execFullRes.backend, "seatbelt");
			const launchedFullSb = fs.readFileSync(capturedProfile, "utf8");
			assert.equal(extractWriteAllowBlock(launchedFullSb).includes(`(subpath "${darwinNorm(deliverablesDir)}")`), true);

			const execNarrowRes = await driver.exec({
				command: "echo hello",
				cwd: srcDir,
				policy: {
					worktreeRoot: worktree,
					writeScope: ["src"],
					rwBinds: [deliverablesDir],
				},
			});
			assert.equal(execNarrowRes.exitCode, 0);
			assert.equal(execNarrowRes.backend, "seatbelt");
			const launchedNarrowSb = fs.readFileSync(capturedProfile, "utf8");
			const launchedNarrowWriteAllow = extractWriteAllowBlock(launchedNarrowSb);
			assert.equal(launchedNarrowWriteAllow.includes(`(subpath "${darwinNorm(deliverablesDir)}")`), true);
			assert.equal(launchedNarrowWriteAllow.includes(`(subpath "${darwinNorm(srcDir)}")`), true);
			assert.equal(launchedNarrowWriteAllow.includes(`(subpath "${darwinNorm(worktree)}")`), false);

			// Case D: read-only writeScope: [] -> in-worktree rwBinds MUST NOT be writable
			const roLaunch = prepareStrictSandboxLaunch({
				command: "/bin/echo",
				args: ["ok"],
				cwd: worktree,
				policy: {
					worktreeRoot: worktree,
					writeScope: [],
					rwBinds: [deliverablesDir],
				},
				env: { PATH: "/usr/bin:/bin" },
				hostEnv: { PATH: "/usr/bin:/bin" },
				platform: "darwin",
				seatbeltBin: fakeSb,
			});
			try {
				const profIdx = roLaunch.args.indexOf("-f");
				const sbText = fs.readFileSync(roLaunch.args[profIdx + 1]!, "utf8");
				const writeAllow = extractWriteAllowBlock(sbText);
				assert.equal(writeAllow.includes(`(subpath "${darwinNorm(deliverablesDir)}")`), false, "read-only mode must never grant rwBinds");
				assert.equal(writeAllow.includes(`(subpath "${darwinNorm(worktree)}")`), false, "read-only mode must never grant worktreeRoot");
			} finally {
				roLaunch.cleanup?.();
			}
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("2. prepareStrictSandboxLaunch (darwin) refuses worktreeRoot itself, parent/ancestors, sensitive paths, denied paths, symlinks, and traversals in policy.rwBinds", () => {
		const tmp = makeTempDir("leaf-i4035-reject-");
		const parentDir = path.join(tmp, "parent");
		const worktree = path.join(parentDir, "workspace");
		const srcDir = path.join(worktree, "src");
		const deliverablesDir = path.join(worktree, "deliverables", "I4035");
		const gitHooksDir = path.join(worktree, ".git", "hooks");
		const deniedWriteDir = path.join(worktree, "frozen-write");
		const deniedReadDir = path.join(worktree, "secret-read");
		const roSubDir = path.join(worktree, "ro-sub");
		const symlinkTarget = path.join(tmp, "external-target");
		const symlinkInWt = path.join(worktree, "deliverables", "I9999");
		const fakeSb = path.join(tmp, "fake-sandbox-exec");

		try {
			for (const d of [
				srcDir,
				deliverablesDir,
				gitHooksDir,
				deniedWriteDir,
				deniedReadDir,
				roSubDir,
				symlinkTarget,
			]) {
				fs.mkdirSync(d, { recursive: true });
			}
			fs.symlinkSync(symlinkTarget, symlinkInWt);
			fs.writeFileSync(fakeSb, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

			const launch = prepareStrictSandboxLaunch({
				command: "/bin/echo",
				args: ["ok"],
				cwd: worktree,
				policy: {
					worktreeRoot: worktree,
					writeScope: ["src"],
					denyWrite: ["frozen-write"],
					denyRead: ["secret-read"],
					roBinds: [roSubDir],
					rwBinds: [
						deliverablesDir,
						worktree,
						parentDir,
						tmp,
						"/etc/ssl",
						gitHooksDir,
						deniedWriteDir,
						deniedReadDir,
						roSubDir,
						symlinkInWt,
						path.join(worktree, "deliverables", "..", "src"),
						"relative/path",
					],
				},
				env: { PATH: "/usr/bin:/bin" },
				hostEnv: { PATH: "/usr/bin:/bin" },
				platform: "darwin",
				seatbeltBin: fakeSb,
			});

			try {
				const profIdx = launch.args.indexOf("-f");
				const sbText = fs.readFileSync(launch.args[profIdx + 1]!, "utf8");
				const writeAllow = extractWriteAllowBlock(sbText);

				// Authorized paths ARE writable
				assert.equal(writeAllow.includes(`(subpath "${darwinNorm(srcDir)}")`), true);
				assert.equal(writeAllow.includes(`(subpath "${darwinNorm(deliverablesDir)}")`), true);

				// Forbidden/parent/self/sensitive/denied/symlink paths MUST NOT be writable
				for (const forbidden of [
					worktree,
					parentDir,
					tmp,
					"/etc/ssl",
					gitHooksDir,
					deniedWriteDir,
					deniedReadDir,
					roSubDir,
					symlinkTarget,
				]) {
					assert.equal(
						writeAllow.includes(`(subpath "${darwinNorm(forbidden)}")`),
						false,
						`darwin Seatbelt MUST NOT allow file-write* for forbidden rwBinds entry: ${forbidden}`,
					);
				}
			} finally {
				launch.cleanup?.();
			}
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("3. generateSeatbeltProfile defense-in-depth allows valid in-worktree rwBindPaths while fail-closed rejecting parent/self/sensitive/denied/illegal paths and keeping extraWritablePaths strict", () => {
		const homeDir = "/Users/alice";
		const worktreePath = "/Users/alice/projects/ws";
		const deliverablesDir = "/Users/alice/projects/ws/deliverables/I4035";
		const macPolicy = {
			allowedWorktreeRoots: [worktreePath],
			denyReadPaths: ["/private/tmp/explicit-denied", "private-rel"],
		};

		// Valid in-worktree rwBindPaths with narrowed writeScope succeeds
		const narrowProfile = generateSeatbeltProfile({
			homeDir,
			worktreePath,
			policy: macPolicy,
			tempDir: DEFAULT_SEATBELT_TEMP_DIR,
			writeScope: ["src"],
			rwBindPaths: [deliverablesDir],
		});
		const narrowWriteAllow = extractWriteAllowBlock(narrowProfile);
		assert.equal(narrowWriteAllow.includes(`(subpath "${worktreePath}/src")`), true);
		assert.equal(narrowWriteAllow.includes(`(subpath "${deliverablesDir}")`), true);
		assert.equal(narrowWriteAllow.includes(`(subpath "${worktreePath}")`), false);

		// Valid in-worktree rwBindPaths with full writeScope ["."] succeeds
		const fullProfile = generateSeatbeltProfile({
			homeDir,
			worktreePath,
			policy: macPolicy,
			tempDir: DEFAULT_SEATBELT_TEMP_DIR,
			writeScope: ["."],
			rwBindPaths: [deliverablesDir],
		});
		const fullWriteAllow = extractWriteAllowBlock(fullProfile);
		assert.equal(fullWriteAllow.includes(`(subpath "${worktreePath}")`), true);
		assert.equal(fullWriteAllow.includes(`(subpath "${deliverablesDir}")`), true);

		// rwBindPaths MUST fail-closed on worktree self, ancestors/parents, sensitive paths, denied paths, illegal paths
		const forbiddenRwBinds = [
			worktreePath,
			"/Users/alice/projects",
			homeDir,
			"/Users",
			"/",
			"/tmp",
			"/private/tmp",
			"/etc/ssl",
			"/var/lib/leaf/delegate-homes/a1",
			"/dev/shm/leaf-delegate-homes/a1",
			"/Users/alice/.ssh",
			`${worktreePath}/.git`,
			`${worktreePath}/.git/hooks`,
			`${worktreePath}/.ssh`,
			`${worktreePath}/private-rel`,
			`${worktreePath}/private-rel/sub`,
			`${worktreePath}/frozen-sub`,
			"/private/tmp/explicit-denied/child",
			"/private/tmp/leaf-sb-profile-501-evil",
			`${worktreePath}/deliverables/../other`,
			"deliverables/I4035",
		];
		for (const forbidden of forbiddenRwBinds) {
			assert.throws(
				() =>
					generateSeatbeltProfile({
						homeDir,
						worktreePath,
						policy: macPolicy,
						tempDir: DEFAULT_SEATBELT_TEMP_DIR,
						writeScope: ["src"],
						extraDenyWritePaths: ["frozen-sub"],
						rwBindPaths: [forbidden],
					}),
				(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_PATH",
				`generateSeatbeltProfile must reject forbidden rwBindPaths entry: ${forbidden}`,
			);
		}

		// rwBindPaths MUST fail-closed when writeScope is read-only ([])
		assert.throws(
			() =>
				generateSeatbeltProfile({
					homeDir,
					worktreePath,
					policy: macPolicy,
					tempDir: DEFAULT_SEATBELT_TEMP_DIR,
					writeScope: [],
					rwBindPaths: [deliverablesDir],
				}),
			(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_PATH",
			"generateSeatbeltProfile must reject rwBindPaths in read-only mode",
		);

		// extraWritablePaths MUST still strictly forbid worktreePath and its descendants (invariant)
		for (const wtOverlap of [worktreePath, deliverablesDir]) {
			assert.throws(
				() =>
					generateSeatbeltProfile({
						homeDir,
						worktreePath,
						policy: macPolicy,
						tempDir: DEFAULT_SEATBELT_TEMP_DIR,
						writeScope: ["."],
						extraWritablePaths: [wtOverlap],
					}),
				(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_PATH",
				`extraWritablePaths must still forbid worktree overlap: ${wtOverlap}`,
			);
		}
	});
});
