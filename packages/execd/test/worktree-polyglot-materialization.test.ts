import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import {
	areLockfilesMatched,
	createWorktreeDriver,
	detectOfflineInstallHint,
	isSensitiveWorktreeSegment,
	LOCKFILE_CANDIDATES,
	materializeWorktreeDependencies,
} from "../src/worktree/driver.ts";
import { clearCowProbeCache, probeCowBetweenDirs } from "../src/worktree/materialize.ts";
import { initGitRepo } from "./helpers/git.ts";
import { makeTempDirAsync as makeTempDir } from "./helpers/tmp.ts";

const execFile = promisify(execFileCb);

async function pathExistsOrLink(targetPath: string): Promise<boolean> {
	try {
		await fsp.lstat(targetPath);
		return true;
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
		throw err;
	}
}

async function detectRunnablePythonVenv(): Promise<string | null> {
	const candidates = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
	for (const cmd of candidates) {
		try {
			await execFile(cmd, ["-c", "import sys, venv; assert sys.version_info >= (3, 8)"], {
				timeout: 10_000,
			});
			return cmd;
		} catch {
			continue;
		}
	}
	return null;
}

function makeSimulatedCowExec() {
	const calls: Array<{ file: string; args: readonly string[] }> = [];
	const execFn = async (file: string, args: readonly string[]) => {
		calls.push({ file, args });
		const ddIdx = args.indexOf("--");
		assert.ok(ddIdx >= 0, "expected -- separator in CoW cp arguments");
		const src = args[ddIdx + 1]!;
		const dst = args[ddIdx + 2]!;
		await fsp.cp(src, dst, { recursive: true, verbatimSymlinks: true });
		return { stdout: "", stderr: "" };
	};
	return { calls, execFn };
}

describe("Polyglot Python and Rust worktree dependency materialization", () => {
	it("copies nested env files and .worktreeinclude entries without following symlinks", async (t) => {
		const tmp = await makeTempDir("leaf-wt-worktreeinclude-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
		const repoDir = path.join(tmp, "repo");
		const wtDir = path.join(tmp, "worktree");
		await initGitRepo(repoDir, {
			files: {
				".gitignore": "apps/web/.env.local\nconfig/local.json\nconfig/escape.json\n",
				".worktreeinclude": "config/local.json\napps/**/.env.local\nconfig/escape.json\n",
				"package.json": '{"name":"include-fixture"}\n',
				"package-lock.json": '{"lockfileVersion":3}\n',
			},
		});
		await fsp.mkdir(path.join(repoDir, "apps/web"), { recursive: true });
		await fsp.mkdir(path.join(repoDir, "config"), { recursive: true });
		await fsp.writeFile(path.join(repoDir, "apps/web/.env.local"), "WEB_TOKEN=local\n");
		await fsp.writeFile(path.join(repoDir, "config/local.json"), '{"local":true}\n');
		await fsp.symlink(path.join(tmp, "outside-secret"), path.join(repoDir, "config/escape.json"));
		await fsp.writeFile(path.join(tmp, "outside-secret"), "must not copy\n");
		await execFile("git", ["-C", repoDir, "worktree", "add", "--detach", wtDir]);

		const report = await materializeWorktreeDependencies({
			sourceDir: repoDir,
			worktreeDir: wtDir,
			materializeNodeModules: false,
		});
		assert.deepEqual(report.envFilesCopied.sort(), ["apps/web/.env.local", "config/local.json"]);
		assert.equal(await fsp.readFile(path.join(wtDir, "apps/web/.env.local"), "utf8"), "WEB_TOKEN=local\n");
		assert.equal(await fsp.readFile(path.join(wtDir, "config/local.json"), "utf8"), '{"local":true}\n');
		assert.equal(await pathExistsOrLink(path.join(wtDir, "config/escape.json")), false);
	});

	it("rewrites copied venv shebangs, activation paths, and editable package roots", async (t) => {
		const tmp = await makeTempDir("leaf-wt-venv-rewrite-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
		const repoDir = path.join(tmp, "repo");
		const wtDir = path.join(tmp, "worktree");
		await initGitRepo(repoDir, {
			files: {
				".gitignore": "venv/\n",
				"pyproject.toml": "[project]\nname='rewrite_fixture'\n",
				"requirements.txt": "# fixture\n",
				"src/rewrite_fixture/__init__.py": "VALUE = 1\n",
			},
		});
		const sourceVenv = path.join(repoDir, "venv");
		await fsp.mkdir(path.join(sourceVenv, "bin"), { recursive: true });
		await fsp.mkdir(path.join(sourceVenv, "lib/python3.12/site-packages"), { recursive: true });
		await fsp.mkdir(path.join(sourceVenv, "lib64/python3.12/site-packages/demo.dist-info"), { recursive: true });
		await fsp.mkdir(path.join(sourceVenv, "Lib/site-packages"), { recursive: true });
		const scriptVenv = process.platform === "darwin" ? sourceVenv.replace(/^\/private(?=\/(?:tmp|var)\/)/, "") : sourceVenv;
		await fsp.writeFile(path.join(sourceVenv, "bin/pytest"), `#!${scriptVenv}/bin/python\nprint('ok')\n`);
		await fsp.writeFile(path.join(sourceVenv, "bin/activate"), `VIRTUAL_ENV='${sourceVenv}'\n`);
		await fsp.writeFile(
			path.join(sourceVenv, "lib/python3.12/site-packages/__editable___rewrite_fixture.pth"),
			`${repoDir}/src\n`,
		);
		await fsp.writeFile(
			path.join(sourceVenv, "lib64/python3.12/site-packages/__editable___rewrite_fixture_finder.py"),
			`MAPPING = {'rewrite_fixture': '${repoDir}/src/rewrite_fixture'}\n`,
		);
		await fsp.writeFile(path.join(sourceVenv, "lib64/python3.12/site-packages/easy-install.pth"), `${repoDir}/src\n${repoDir}-other/src\n`);
		await fsp.writeFile(path.join(sourceVenv, "lib64/python3.12/site-packages/rewrite_fixture.egg-link"), `${repoDir}\n`);
		await fsp.writeFile(
			path.join(sourceVenv, "lib64/python3.12/site-packages/demo.dist-info/direct_url.json"),
			`{"url":"file://${repoDir}"}\n`,
		);
		await fsp.writeFile(path.join(sourceVenv, "Lib/site-packages/windows-style.pth"), `${repoDir}/src\n`);
		await execFile("git", ["-C", repoDir, "worktree", "add", "--detach", wtDir]);

		const report = await materializeWorktreeDependencies({
			sourceDir: repoDir,
			worktreeDir: wtDir,
			probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
		});
		assert.equal(report.directories?.find((entry) => entry.path === "venv")?.strategy, "copy");
		assert.equal(await fsp.readFile(path.join(wtDir, "venv/bin/pytest"), "utf8"), `#!${path.join(wtDir, "venv")}/bin/python\nprint('ok')\n`);
		assert.equal(await fsp.readFile(path.join(wtDir, "venv/bin/activate"), "utf8"), `VIRTUAL_ENV='${path.join(wtDir, "venv")}'\n`);
		assert.equal(await fsp.readFile(path.join(wtDir, "venv/lib/python3.12/site-packages/__editable___rewrite_fixture.pth"), "utf8"), `${path.join(wtDir, "src")}\n`);
		assert.match(await fsp.readFile(path.join(wtDir, "venv/lib64/python3.12/site-packages/__editable___rewrite_fixture_finder.py"), "utf8"), new RegExp(path.join(wtDir, "src/rewrite_fixture").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		assert.equal(await fsp.readFile(path.join(wtDir, "venv/lib64/python3.12/site-packages/easy-install.pth"), "utf8"), `${path.join(wtDir, "src")}\n${repoDir}-other/src\n`);
		assert.equal(await fsp.readFile(path.join(wtDir, "venv/lib64/python3.12/site-packages/rewrite_fixture.egg-link"), "utf8"), `${wtDir}\n`);
		assert.equal(await fsp.readFile(path.join(wtDir, "venv/lib64/python3.12/site-packages/demo.dist-info/direct_url.json"), "utf8"), `{"url":"file://${wtDir}"}\n`);
		assert.equal(await fsp.readFile(path.join(wtDir, "venv/Lib/site-packages/windows-style.pth"), "utf8"), `${path.join(wtDir, "src")}\n`);
	});

	it("materializes pnpm metadata, ORM output, and nested package links on non-CoW filesystems", async (t) => {
		const tmp = await makeTempDir("leaf-wt-pnpm-shallow-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
		const repoDir = path.join(tmp, "repo");
		const wtDir = path.join(tmp, "worktree");
		await initGitRepo(repoDir, {
			files: {
				".gitignore": "node_modules/\napps/web/node_modules/\n",
				"package.json": "{}\n",
				"package-lock.json": "{}\n",
				"apps/web/package-lock.json": "{}\n",
			},
		});
		const pnpmPkg = path.join(repoDir, "node_modules/.pnpm/demo@1/node_modules/demo");
		await fsp.mkdir(pnpmPkg, { recursive: true });
		await fsp.writeFile(path.join(pnpmPkg, "index.js"), "module.exports = 'worktree';\n");
		await fsp.mkdir(path.join(repoDir, "node_modules/.prisma/client"), { recursive: true });
		await fsp.writeFile(path.join(repoDir, "node_modules/.prisma/client/index.js"), "generated\n");
		await fsp.mkdir(path.join(repoDir, "node_modules/.vite"), { recursive: true });
		await fsp.writeFile(path.join(repoDir, "node_modules/.vite/manifest.json"), "{}\n");
		await fsp.writeFile(path.join(repoDir, "node_modules/.modules.yaml"), "lockfileVersion: 9\n");
		await fsp.symlink(".pnpm/demo@1/node_modules/demo", path.join(repoDir, "node_modules/demo"));
		await fsp.mkdir(path.join(repoDir, "node_modules/.bin"), { recursive: true });
		await fsp.symlink("../.pnpm/demo@1/node_modules/demo/index.js", path.join(repoDir, "node_modules/.bin/demo"));
		await fsp.mkdir(path.join(repoDir, "apps/web/node_modules/.bin"), { recursive: true });
		await fsp.symlink("../../../../node_modules/.pnpm/demo@1/node_modules/demo/index.js", path.join(repoDir, "apps/web/node_modules/.bin/demo"));
		await execFile("git", ["-C", repoDir, "worktree", "add", "--detach", wtDir]);

		const report = await materializeWorktreeDependencies({
			sourceDir: repoDir,
			worktreeDir: wtDir,
			probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
		});
		assert.equal(report.nodeModulesStrategy, "shallow");
		assert.equal(await fsp.readFile(path.join(wtDir, "node_modules/.modules.yaml"), "utf8"), "lockfileVersion: 9\n");
		assert.equal(await fsp.readFile(path.join(wtDir, "node_modules/.prisma/client/index.js"), "utf8"), "generated\n");
		assert.equal(await fsp.readFile(path.join(wtDir, "node_modules/.vite/manifest.json"), "utf8"), "{}\n");
		assert.equal(await fsp.realpath(path.join(wtDir, "apps/web/node_modules/.bin/demo")), path.join(wtDir, "node_modules/.pnpm/demo@1/node_modules/demo/index.js"));
		assert.equal(await fsp.realpath(path.join(wtDir, "node_modules/.bin/demo")), path.join(wtDir, "node_modules/.pnpm/demo@1/node_modules/demo/index.js"));
	});

	it("recognizes JS, Python, and Rust lockfiles, manifests, and offline install hints", async (t) => {
		const tmp = await makeTempDir("leaf-wt-polyglot-hints-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));

		for (const expected of [
			"pnpm-lock.yaml",
			"package-lock.json",
			"yarn.lock",
			"bun.lock",
			"uv.lock",
			"poetry.lock",
			"Pipfile.lock",
			"requirements.txt",
			"Cargo.lock",
		]) {
			assert.ok(
				(LOCKFILE_CANDIDATES as readonly string[]).includes(expected),
				`expected LOCKFILE_CANDIDATES to include ${expected}`,
			);
		}
		assert.equal(isSensitiveWorktreeSegment(".venv"), false);

		const cases: ReadonlyArray<{
			name: string;
			files: Record<string, string>;
			expectedHint: string;
		}> = [
			{
				name: "uv-lock",
				files: { "pyproject.toml": "[project]\nname = 'demo'\n", "uv.lock": "version = 1\n" },
				expectedHint: "uv sync --offline --frozen",
			},
			{
				name: "poetry-lock",
				files: { "pyproject.toml": "[tool.poetry]\nname = 'demo'\n", "poetry.lock": "[[package]]\n" },
				expectedHint: "poetry install --no-interaction",
			},
			{
				name: "pipfile-lock",
				files: { Pipfile: "[packages]\n", "Pipfile.lock": "{}\n" },
				expectedHint: "pipenv install --deploy",
			},
			{
				name: "requirements-txt",
				files: { "requirements.txt": "pytest==8.3.0\n" },
				expectedHint: "pip install --no-index -r requirements.txt",
			},
			{
				name: "pyproject-plain",
				files: { "pyproject.toml": "[project]\nname = 'demo'\n" },
				expectedHint: "pip install --no-index --no-build-isolation -e .",
			},
			{
				name: "pyproject-uv-tool",
				files: { "pyproject.toml": "[project]\nname = 'demo'\n[tool.uv]\ndev-dependencies = []\n" },
				expectedHint: "uv sync --offline",
			},
			{
				name: "cargo-lock",
				files: { "Cargo.toml": "[package]\nname = 'demo'\n", "Cargo.lock": "version = 3\n" },
				expectedHint: "cargo build --offline",
			},
			{
				name: "cargo-toml-only",
				files: { "Cargo.toml": "[package]\nname = 'demo-lib'\n" },
				expectedHint: "cargo build --offline",
			},
		];

		for (const testCase of cases) {
			const dir = path.join(tmp, testCase.name);
			await fsp.mkdir(dir, { recursive: true });
			for (const [rel, content] of Object.entries(testCase.files)) {
				await fsp.writeFile(path.join(dir, rel), content, "utf8");
			}
			assert.equal(detectOfflineInstallHint(dir), testCase.expectedHint, testCase.name);
		}

		// Verify areLockfilesMatched across Python and Rust lockfiles and fallback manifests
		const pySrc = path.join(tmp, "py-match-src");
		const pyDst = path.join(tmp, "py-match-dst");
		await fsp.mkdir(pySrc, { recursive: true });
		await fsp.mkdir(pyDst, { recursive: true });
		await fsp.writeFile(path.join(pySrc, "uv.lock"), "revision = 1\n");
		await fsp.writeFile(path.join(pyDst, "uv.lock"), "revision = 1\n");
		assert.deepEqual(await areLockfilesMatched(pySrc, pyDst), {
			matched: true,
			checkedFiles: ["uv.lock"],
		});
		await fsp.writeFile(path.join(pyDst, "uv.lock"), "revision = 2\n");
		const pyMismatch = await areLockfilesMatched(pySrc, pyDst);
		assert.equal(pyMismatch.matched, false);
		assert.equal(pyMismatch.mismatchedFile, "uv.lock");

		// Verify gitignored Cargo.lock in Rust library crates falls back to Cargo.toml cleanly
		const rustLibRepo = path.join(tmp, "rust-lib-repo");
		const rustLibWt = path.join(tmp, "rust-lib-wt");
		await initGitRepo(rustLibRepo, {
			files: {
				".gitignore": "/target\nCargo.lock\n",
				"Cargo.toml": "[package]\nname = 'demo_lib'\nversion = '0.1.0'\n",
				"src/lib.rs": "pub fn answer() -> u32 { 42 }\n",
			},
		});
		await fsp.writeFile(path.join(rustLibRepo, "Cargo.lock"), "# local untracked lock\n");
		await execFile("git", ["-C", rustLibRepo, "worktree", "add", "--detach", rustLibWt]);
		const rustLibMatch = await areLockfilesMatched(rustLibRepo, rustLibWt);
		assert.equal(rustLibMatch.matched, true);
		assert.deepEqual(rustLibMatch.checkedFiles, ["Cargo.toml"]);
	});

	it("clones Rust target only when CoW is supported and skips cleanly on non-CoW or mid-copy reflink failure", async (t) => {
		const tmp = await makeTempDir("leaf-wt-rust-cow-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
		const repoDir = path.join(tmp, "rust-repo");
		const baseDir = path.join(tmp, "worktrees");

		await initGitRepo(repoDir, {
			files: {
				".gitignore": "/target/\n",
				"Cargo.toml": "[package]\nname = 'demo_app'\nversion = '0.1.0'\n",
				"Cargo.lock": "version = 3\n[[package]]\nname = 'demo_app'\nversion = '0.1.0'\n",
				"src/main.rs": "fn main() {}\n",
			},
		});
		await fsp.mkdir(path.join(repoDir, "target/debug/deps"), { recursive: true });
		await fsp.writeFile(path.join(repoDir, "target/debug/deps/libcached.rlib"), "compiled-rlib");

		const driver = createWorktreeDriver("git", baseDir);

		// 1. Non-CoW (e.g. Linux ext4 / Windows NTFS): must NEVER copy target, records skipped_cow_unsupported + hint
		const nonCowCalls: string[] = [];
		const nonCowHandle = await driver.create({
			sourceDir: repoDir,
			id: "rust-ext4",
			probeCow: async () => ({
				supported: false,
				kind: "none",
				sameDevice: true,
				reason: "cow_unsupported",
			}),
			cowExecFileFn: async (file) => {
				nonCowCalls.push(file);
				return { stdout: "", stderr: "" };
			},
		});
		assert.deepEqual(nonCowCalls, []);
		assert.equal(nonCowHandle.materialization?.cowSupported, false);
		assert.equal(nonCowHandle.materialization?.nodeModulesStrategy, "skipped_missing");
		assert.equal(nonCowHandle.materialization?.offlineInstallHint, "cargo build --offline");
		const nonCowTarget = nonCowHandle.materialization?.directories?.find((d) => d.path === "target");
		assert.deepEqual(nonCowTarget, {
			path: "target",
			strategy: "skipped_cow_unsupported",
			offlineInstallHint: "cargo build --offline",
		});
		assert.equal(await pathExistsOrLink(path.join(nonCowHandle.worktreeDir, "target")), false);

		// 2. CoW Linux reflink: clones target instantaneously via cp -a --reflink=always
		const reflinkSim = makeSimulatedCowExec();
		const reflinkHandle = await driver.create({
			sourceDir: repoDir,
			id: "rust-reflink",
			probeCow: async () => ({ supported: true, kind: "reflink", sameDevice: true }),
			cowExecFileFn: reflinkSim.execFn,
		});
		assert.equal(reflinkSim.calls.length, 1);
		assert.deepEqual(reflinkSim.calls[0]!.args.slice(0, 3), ["-a", "--reflink=always", "--"]);
		assert.equal(reflinkHandle.materialization?.cowSupported, true);
		assert.equal(reflinkHandle.materialization?.cowKind, "reflink");
		assert.equal(reflinkHandle.materialization?.nodeModulesStrategy, "skipped_missing");
		assert.equal(reflinkHandle.materialization?.offlineInstallHint, undefined);
		assert.equal(
			reflinkHandle.materialization?.directories?.find((d) => d.path === "target")?.strategy,
			"cow_reflink",
		);
		assert.equal(
			await fsp.readFile(
				path.join(reflinkHandle.worktreeDir, "target/debug/deps/libcached.rlib"),
				"utf8",
			),
			"compiled-rlib",
		);
		assert.equal(
			(await execFile("git", ["-C", reflinkHandle.worktreeDir, "status", "--porcelain", "-uall"]))
				.stdout,
			"",
		);

		// 3. CoW macOS APFS: clones target via cp -c -R -p
		const apfsSim = makeSimulatedCowExec();
		const apfsReport = await materializeWorktreeDependencies({
			sourceDir: repoDir,
			worktreeDir: nonCowHandle.worktreeDir,
			platform: "darwin",
			probeCow: async () => ({ supported: true, kind: "apfs", sameDevice: true }),
			execFileFn: apfsSim.execFn,
		});
		assert.equal(apfsSim.calls.length, 1);
		assert.equal(apfsSim.calls[0]!.file, "/bin/cp");
		assert.deepEqual(apfsSim.calls[0]!.args.slice(0, 4), ["-c", "-R", "-p", "--"]);
		assert.equal(
			apfsReport.directories?.find((d) => d.path === "target")?.strategy,
			"cow_apfs",
		);

		// 4. Mid-copy CoW failure on target: must clean staging dir and skip without falling back to physical cp -R
		await fsp.rm(path.join(nonCowHandle.worktreeDir, "target"), { recursive: true, force: true });
		const partialReport = await materializeWorktreeDependencies({
			sourceDir: repoDir,
			worktreeDir: nonCowHandle.worktreeDir,
			probeCow: async () => ({ supported: true, kind: "reflink", sameDevice: true }),
			execFileFn: async (_file, args) => {
				const dst = args.at(-1)!;
				await fsp.mkdir(dst, { recursive: true });
				await fsp.writeFile(path.join(dst, "partial.rlib"), "partial");
				throw new Error("ENOSPC or EOPNOTSUPP on reflink extent");
			},
		});
		assert.equal(
			partialReport.directories?.find((d) => d.path === "target")?.strategy,
			"skipped_cow_unsupported",
		);
		assert.equal(await pathExistsOrLink(path.join(nonCowHandle.worktreeDir, "target")), false);
		assert.equal(
			(await fsp.readdir(nonCowHandle.worktreeDir)).some((e) => e.startsWith(".leaf-deps-")),
			false,
		);

		// 5. Cargo.lock mismatch skips target even when CoW is supported
		await fsp.writeFile(
			path.join(repoDir, "Cargo.lock"),
			"version = 3\n[[package]]\nname = 'demo_app'\nversion = '0.2.0'\n",
		);
		await execFile("git", ["-C", repoDir, "add", "Cargo.lock"]);
		await execFile("git", ["-C", repoDir, "commit", "-qm", "bump lockfile"]);
		const mismatchHandle = await driver.create({
			sourceDir: repoDir,
			id: "rust-lock-mismatch",
			ref: "HEAD~1",
			probeCow: async () => ({ supported: true, kind: "reflink", sameDevice: true }),
			cowExecFileFn: makeSimulatedCowExec().execFn,
		});
		assert.deepEqual(
			mismatchHandle.materialization?.directories?.find((d) => d.path === "target"),
			{
				path: "target",
				strategy: "skipped_lockfile_mismatch",
				offlineInstallHint: "cargo build --offline",
			},
		);
		assert.equal(await pathExistsOrLink(path.join(mismatchHandle.worktreeDir, "target")), false);

		await driver.cleanup(nonCowHandle);
		await driver.cleanup(reflinkHandle);
		await driver.cleanup(mismatchHandle);
	});

	it("preserves external read-only Python toolchain symlinks, re-roots internal symlinks, and blocks sensitive symlinks", async (t) => {
		const tmp = await makeTempDir("leaf-wt-venv-links-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));

		const fakeToolchainBin = path.join(
			tmp,
			"fake-user-home/.local/share/uv/python/cpython-3.12.7-linux-x86_64-gnu/bin/python3.12",
		);
		await fsp.mkdir(path.dirname(fakeToolchainBin), { recursive: true });
		await fsp.writeFile(fakeToolchainBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

		const fakeHome = path.join(tmp, "fake-user-home");
		const sshSecret = path.join(fakeHome, ".ssh/id_rsa");
		const gpgSecret = path.join(fakeHome, ".gnupg/secring.gpg");
		const awsSecret = path.join(fakeHome, ".aws/credentials");
		const configSecret = path.join(fakeHome, ".config/cli/auth.json");
		const externalEnv = path.join(tmp, "outside-secrets/.env");
		const externalDir = path.join(tmp, "outside-shared-dir");
		const trampolineLink = path.join(tmp, "trampoline-bin");

		for (const secretFile of [sshSecret, gpgSecret, awsSecret, configSecret, externalEnv]) {
			await fsp.mkdir(path.dirname(secretFile), { recursive: true });
			await fsp.writeFile(secretFile, "TOP_SECRET\n");
		}
		await fsp.mkdir(externalDir, { recursive: true });
		await fsp.writeFile(path.join(externalDir, "marker.txt"), "external");
		await fsp.symlink(sshSecret, trampolineLink);

		const repoDir = path.join(tmp, "py-repo");
		const baseDir = path.join(tmp, "worktrees");
		await initGitRepo(repoDir, {
			files: {
				".gitignore": ".venv/\n.env\n",
				"pyproject.toml": "[project]\nname = 'local_pkg'\nversion = '0.1.0'\n",
				"uv.lock": "version = 1\n",
				"src/local_pkg/__init__.py": " ORIGIN = 'worktree'\n",
			},
		});
		await fsp.writeFile(path.join(repoDir, ".env"), "DEV_TOKEN=allowlisted-env\n");

		// Construct synthetic .venv in sourceDir
		const venvDir = path.join(repoDir, ".venv");
		await fsp.mkdir(path.join(venvDir, "bin"), { recursive: true });
		await fsp.mkdir(path.join(venvDir, "lib/python3.12/site-packages"), { recursive: true });
		await fsp.writeFile(path.join(venvDir, "pyvenv.cfg"), "home = /usr/bin\n");
		await fsp.writeFile(
			path.join(venvDir, "lib/python3.12/site-packages/installed_mod.py"),
			"STATE = 'source'\n",
		);

		// Legitimate external toolchain links (direct + chained relative)
		await fsp.symlink(fakeToolchainBin, path.join(venvDir, "bin/python3"));
		await fsp.symlink("python3", path.join(venvDir, "bin/python"));

		// Legitimate internal links (intra-.venv lib64 -> lib and editable package -> repo src)
		const dirLinkType = process.platform === "win32" ? "junction" : "dir";
		await fsp.symlink(path.join(venvDir, "lib"), path.join(venvDir, "lib64"), dirLinkType);
		await fsp.symlink(
			path.join(repoDir, "src/local_pkg"),
			path.join(venvDir, "lib/python3.12/site-packages/local_pkg"),
			dirLinkType,
		);

		// Malicious / sensitive links that MUST be blocked
		await fsp.symlink(sshSecret, path.join(venvDir, "bin/leak-ssh"));
		await fsp.symlink(gpgSecret, path.join(venvDir, "bin/leak-gnupg"));
		await fsp.symlink(awsSecret, path.join(venvDir, "bin/leak-aws"));
		await fsp.symlink(configSecret, path.join(venvDir, "bin/leak-config"));
		await fsp.symlink(externalEnv, path.join(venvDir, "bin/leak-ext-env"));
		await fsp.symlink(path.join(repoDir, ".env"), path.join(venvDir, "bin/leak-repo-env"));
		await fsp.symlink(trampolineLink, path.join(venvDir, "bin/leak-trampoline"));
		await fsp.symlink(externalDir, path.join(venvDir, "lib/leak-ext-dir"), dirLinkType);

		const driver = createWorktreeDriver("git", baseDir);

		for (const mode of ["copy", "cow"] as const) {
			const sim = makeSimulatedCowExec();
			const handle = await driver.create({
				sourceDir: repoDir,
				id: `py-links-${mode}`,
				probeCow:
					mode === "copy"
						? async () => ({ supported: false, kind: "none", sameDevice: true })
						: async () => ({ supported: true, kind: "reflink", sameDevice: true }),
				cowExecFileFn: mode === "cow" ? sim.execFn : undefined,
			});

			const wt = handle.worktreeDir;
			const venvEntry = handle.materialization?.directories?.find((d) => d.path === ".venv");
			assert.equal(venvEntry?.strategy, mode === "copy" ? "copy" : "cow_reflink");
			if (mode === "copy") {
				assert.equal(venvEntry?.offlineInstallHint, "uv sync --offline --frozen");
				assert.equal(handle.materialization?.offlineInstallHint, "uv sync --offline --frozen");
			} else {
				assert.equal(venvEntry?.offlineInstallHint, undefined);
			}

			// 1. External toolchain links resolve to external binary and never reference sourceDir
			const realToolchain = await fsp.realpath(fakeToolchainBin);
			for (const binName of ["bin/python", "bin/python3"]) {
				const linkPath = path.join(wt, ".venv", binName);
				const st = await fsp.lstat(linkPath);
				assert.ok(st.isSymbolicLink() || st.isFile(), `expected ${binName} to exist`);
				assert.equal(await fsp.realpath(linkPath), realToolchain);
				if (st.isSymbolicLink()) {
					const rawTarget = await fsp.readlink(linkPath);
					assert.equal(rawTarget.includes(repoDir), false);
				}
			}

			// 2. Internal links are re-rooted inside worktreeDir (never mutating sourceDir)
			assert.equal(
				await fsp.realpath(path.join(wt, ".venv/lib64")),
				await fsp.realpath(path.join(wt, ".venv/lib")),
			);
			const rerootedPkg = await fsp.realpath(
				path.join(wt, ".venv/lib/python3.12/site-packages/local_pkg"),
			);
			assert.equal(rerootedPkg, await fsp.realpath(path.join(wt, "src/local_pkg")));
			await fsp.writeFile(
				path.join(wt, ".venv/lib/python3.12/site-packages/local_pkg/__init__.py"),
				"ORIGIN = 'mutated-in-worktree'\n",
			);
			assert.equal(
				await fsp.readFile(path.join(repoDir, "src/local_pkg/__init__.py"), "utf8"),
				" ORIGIN = 'worktree'\n",
			);

			// 3. Every sensitive or external-directory symlink is omitted
			for (const blockedRel of [
				".venv/bin/leak-ssh",
				".venv/bin/leak-gnupg",
				".venv/bin/leak-aws",
				".venv/bin/leak-config",
				".venv/bin/leak-ext-env",
				".venv/bin/leak-repo-env",
				".venv/bin/leak-trampoline",
				".venv/lib/leak-ext-dir",
			]) {
				assert.equal(
					await pathExistsOrLink(path.join(wt, blockedRel)),
					false,
					`expected sensitive/unsafe link ${blockedRel} to remain blocked (${mode})`,
				);
			}

			await driver.cleanup(handle);
			assert.equal(await pathExistsOrLink(fakeToolchainBin), true);
		}
	});

	it("executes real python inside materialized .venv with isolated worktree sys.prefix", async (t) => {
		const pythonCmd = await detectRunnablePythonVenv();
		if (!pythonCmd) {
			t.skip("python3 with venv module is not installed on this runner");
			return;
		}

		const tmp = await makeTempDir("leaf-wt-real-venv-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
		const repoDir = path.join(tmp, "real-py-repo");
		const baseDir = path.join(tmp, "worktrees");
		const sourceDir = process.platform === "win32" ? repoDir : path.join(tmp, "linked+repo");

		await initGitRepo(repoDir, {
			files: {
				".gitignore": ".venv/\n__pycache__/\n",
				"pyproject.toml": "[project]\nname = 'real_venv_app'\nversion = '0.1.0'\n",
				"requirements.txt": "# offline fixture\n",
				"app.py": "import demo_dep\nprint(demo_dep.GREETING)\n",
			},
		});

		if (sourceDir !== repoDir) await fsp.symlink(repoDir, sourceDir);
		await execFile(pythonCmd, ["-m", "venv", "--without-pip", path.join(sourceDir, ".venv")], {
			timeout: 30_000,
		});

		const venvPythonRel =
			process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python";
		const { stdout: siteDirRaw } = await execFile(
			path.join(repoDir, venvPythonRel),
			["-c", "import sysconfig; print(sysconfig.get_path('purelib'))"],
			{ timeout: 10_000 },
		);
		const srcSitePackages = siteDirRaw.trim();
		await fsp.mkdir(srcSitePackages, { recursive: true });
		await fsp.writeFile(path.join(srcSitePackages, "demo_dep.py"), "GREETING = 'from-venv'\n");

		const driver = createWorktreeDriver("git", baseDir);

		for (const mode of ["copy", "cow"] as const) {
			const sim = makeSimulatedCowExec();
			const handle = await driver.create({
				sourceDir,
				id: `real-venv-${mode}`,
				probeCow:
					mode === "copy"
						? async () => ({ supported: false, kind: "none", sameDevice: true })
						: async () => ({ supported: true, kind: "reflink", sameDevice: true }),
				cowExecFileFn: mode === "cow" ? sim.execFn : undefined,
			});

			const wt = handle.worktreeDir;
			const wtPython = path.join(wt, venvPythonRel);
			const expectedPrefix = await fsp.realpath(path.join(wt, ".venv"));
			const { stdout } = await execFile(
				wtPython,
				["-c", "import os, sys, demo_dep; print(os.path.realpath(sys.prefix)); print(demo_dep.GREETING)"],
				{ cwd: wt, timeout: 10_000 },
			);
			const lines = stdout.trim().split(/\r?\n/);
			assert.equal(lines[0], expectedPrefix);
			assert.notEqual(lines[0], await fsp.realpath(path.join(repoDir, ".venv")));
			assert.equal(lines[1], "from-venv");
			if (process.platform !== "win32") {
				// Direct invocation alone won't catch an activation script pointing back to the source.
				const activated = await execFile("/bin/sh", ["-c",
					`. ./.venv/bin/activate && python -c 'import os, sys; print(os.path.realpath(sys.prefix))'`,
				], { cwd: wt, timeout: 10_000 });
				assert.equal(activated.stdout.trim(), expectedPrefix);
			}

			// Mutate package inside worktree .venv and confirm sourceDir .venv is untouched
			const wtSitePackagesRel = path.relative(repoDir, srcSitePackages);
			await fsp.writeFile(
				path.join(wt, wtSitePackagesRel, "demo_dep.py"),
				"GREETING = 'mutated-in-worktree'\n",
			);
			assert.equal(
				await fsp.readFile(path.join(srcSitePackages, "demo_dep.py"), "utf8"),
				"GREETING = 'from-venv'\n",
			);
			assert.equal(
				(await execFile("git", ["-C", wt, "status", "--porcelain", "-uall"])).stdout,
				"",
			);

			await driver.cleanup(handle);
		}
	});

	it("discovers polyglot monorepo subprojects and isolates per-ecosystem lockfile mismatches", async (t) => {
		const tmp = await makeTempDir("leaf-wt-polyglot-mono-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
		const repoDir = path.join(tmp, "mono-repo");
		const baseDir = path.join(tmp, "worktrees");

		await initGitRepo(repoDir, {
			files: {
				".gitignore": "node_modules/\n.venv/\ntarget/\n",
				"package.json": '{"name":"mono-root"}\n',
				"package-lock.json": '{"name":"mono-root","lockfileVersion":3}\n',
				"apps/desktop/src-tauri/Cargo.toml": "[package]\nname = 'desktop_shell'\nversion = '0.1.0'\n",
				"apps/desktop/src-tauri/Cargo.lock": "version = 3\n",
				"crates/core/Cargo.toml": "[package]\nname = 'core_crate'\nversion = '0.1.0'\n",
				"services/api/pyproject.toml": "[project]\nname = 'api_svc'\nversion = '0.1.0'\n",
				"services/api/uv.lock": "version = 1\n",
			},
		});

		await fsp.mkdir(path.join(repoDir, "node_modules/js-dep"), { recursive: true });
		await fsp.writeFile(path.join(repoDir, "node_modules/js-dep/index.js"), "module.exports = 1;\n");
		await fsp.mkdir(path.join(repoDir, "apps/desktop/src-tauri/target/debug"), { recursive: true });
		await fsp.writeFile(path.join(repoDir, "apps/desktop/src-tauri/target/debug/app"), "rust-bin");
		await fsp.mkdir(path.join(repoDir, "services/api/.venv/lib"), { recursive: true });
		await fsp.writeFile(path.join(repoDir, "services/api/.venv/pyvenv.cfg"), "home = /usr/bin\n");

		const driver = createWorktreeDriver("git", baseDir);

		// 1. CoW mode: materializes JS node_modules, nested Tauri target, and nested Python .venv
		const cowHandle = await driver.create({
			sourceDir: repoDir,
			id: "mono-cow",
			probeCow: async () => ({ supported: true, kind: "reflink", sameDevice: true }),
			cowExecFileFn: makeSimulatedCowExec().execFn,
		});
		const cowDirs = cowHandle.materialization?.directories ?? [];
		assert.equal(cowHandle.materialization?.nodeModulesStrategy, "cow_reflink");
		assert.equal(cowDirs.find((d) => d.path === "node_modules")?.strategy, "cow_reflink");
		assert.equal(
			cowDirs.find((d) => d.path === "apps/desktop/src-tauri/target")?.strategy,
			"cow_reflink",
		);
		assert.equal(cowDirs.find((d) => d.path === "services/api/.venv")?.strategy, "cow_reflink");
		assert.equal(
			cowDirs.find((d) => d.path === "crates/core/target"),
			undefined,
			"member crate without its own target dir must not emit spurious skipped_missing",
		);

		// 2. Non-CoW mode: links JS packages, copies Python .venv, skips nested Rust target cleanly
		const copyHandle = await driver.create({
			sourceDir: repoDir,
			id: "mono-copy",
			probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
		});
		const copyDirs = copyHandle.materialization?.directories ?? [];
		assert.equal(copyHandle.materialization?.nodeModulesStrategy, "shallow");
		assert.equal(copyDirs.find((d) => d.path === "services/api/.venv")?.strategy, "copy");
		assert.deepEqual(copyDirs.find((d) => d.path === "apps/desktop/src-tauri/target"), {
			path: "apps/desktop/src-tauri/target",
			strategy: "skipped_cow_unsupported",
			offlineInstallHint: "cargo build --offline",
		});

		// 3. Per-ecosystem lockfile mismatch: JS lockfile change skips node_modules without blocking Python or Rust
		await fsp.writeFile(
			path.join(repoDir, "package-lock.json"),
			'{"name":"mono-root","lockfileVersion":3,"updated":true}\n',
		);
		await execFile("git", ["-C", repoDir, "add", "package-lock.json"]);
		await execFile("git", ["-C", repoDir, "commit", "-qm", "update js lockfile only"]);
		const isolatedHandle = await driver.create({
			sourceDir: repoDir,
			id: "mono-js-mismatch",
			ref: "HEAD~1",
			probeCow: async () => ({ supported: true, kind: "reflink", sameDevice: true }),
			cowExecFileFn: makeSimulatedCowExec().execFn,
		});
		const isoDirs = isolatedHandle.materialization?.directories ?? [];
		assert.equal(isolatedHandle.materialization?.nodeModulesStrategy, "skipped_lockfile_mismatch");
		assert.equal(
			isoDirs.find((d) => d.path === "apps/desktop/src-tauri/target")?.strategy,
			"cow_reflink",
		);
		assert.equal(isoDirs.find((d) => d.path === "services/api/.venv")?.strategy, "cow_reflink");

		// 4. materializeNodeModules: false preserves backward-compatible skipped_disabled report
		const disabledReport = await materializeWorktreeDependencies({
			sourceDir: path.join(repoDir, "services/api"),
			worktreeDir: path.join(isolatedHandle.worktreeDir, "services/api"),
			materializeNodeModules: false,
		});
		assert.equal(disabledReport.nodeModulesStrategy, "skipped_disabled");
		assert.equal(disabledReport.offlineInstallHint, "uv sync --offline --frozen");

		await driver.cleanup(cowHandle);
		await driver.cleanup(copyHandle);
		await driver.cleanup(isolatedHandle);
	});

	it("uses cp --reflink=auto on Linux copy fallback, degrades cleanly on non-GNU cp, and avoids per-file JS lstat walks", async (t) => {
		if (process.platform === "win32") {
			t.skip("POSIX native cp/chmod path");
			return;
		}
		const tmp = await makeTempDir("leaf-wt-fast-copy-");
		const originalPath = process.env.PATH ?? "";
		t.after(async () => {
			process.env.PATH = originalPath;
			await fsp.rm(tmp, { recursive: true, force: true });
		});

		const repoDir = path.join(tmp, "poly-repo");
		const baseDir = path.join(tmp, "worktrees");
		await fsp.mkdir(baseDir, { recursive: true });
		await fsp.chmod(baseDir, 0o755);

		await initGitRepo(repoDir, {
			files: {
				".gitignore": "node_modules/\n.venv/\ntarget/\n",
				"package.json": '{"name":"fast-poly"}\n',
				"package-lock.json": '{"lockfileVersion":3}\n',
				"pyproject.toml": "[project]\nname = 'fast_poly'\n",
				"uv.lock": "version = 1\n",
				"Cargo.toml": "[package]\nname = 'fast_poly'\nversion = '0.1.0'\n",
				"Cargo.lock": "version = 3\n",
			},
		});

		for (let i = 0; i < 60; i += 1) {
			const jsDir = path.join(repoDir, "node_modules", `pkg-${i}`);
			await fsp.mkdir(jsDir, { recursive: true });
			await fsp.writeFile(path.join(jsDir, "index.js"), `module.exports = ${i};\n`);
			const pyDir = path.join(repoDir, ".venv", "lib", `mod_${i}`);
			await fsp.mkdir(pyDir, { recursive: true });
			await fsp.writeFile(path.join(pyDir, "mod.py"), `VALUE = ${i}\n`);
		}
		const readOnlyJs = path.join(repoDir, "node_modules", "pkg-0", "index.js");
		const execJs = path.join(repoDir, "node_modules", "pkg-1", "cli.sh");
		await fsp.writeFile(execJs, "#!/bin/sh\nexit 0\n");
		await fsp.chmod(readOnlyJs, 0o444);
		await fsp.chmod(execJs, 0o755);
		await fsp.mkdir(path.join(repoDir, "target", "debug"), { recursive: true });
		await fsp.writeFile(path.join(repoDir, "target", "debug", "artifact.rlib"), "rlib");

		// 1. Verify Linux copy fallback invokes --reflink=auto first and gracefully falls back when cp lacks --reflink
		const fakeBin = path.join(tmp, "fake-bin");
		const cpLog = path.join(tmp, "cp-calls.log");
		await fsp.mkdir(fakeBin, { recursive: true });
		await fsp.writeFile(path.join(fakeBin, "package.json"), '{"type":"commonjs"}');
		await fsp.writeFile(
			path.join(fakeBin, "cp"),
			`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(cpLog)}, JSON.stringify(args) + "\\n");
if (args.includes("--reflink=auto")) {
  process.stderr.write("cp: unrecognized option '--reflink=auto'\\n");
  process.exit(1);
}
const dd = args.indexOf("--");
fs.cpSync(args[dd + 1], args[dd + 2], { recursive: true, verbatimSymlinks: true });
`,
			{ mode: 0o755 },
		);
		process.env.PATH = `${fakeBin}${path.delimiter}${originalPath}`;

		const wtDir = path.join(baseDir, "wt-fallback");
		await execFile("git", ["-C", repoDir, "worktree", "add", "--detach", wtDir]);
		await fsp.chmod(baseDir, 0o755);

		let stagedFileLstats = 0;
		const realLstat = fsp.lstat.bind(fsp);
		const lstatMock = t.mock.method(fsp, "lstat", (target: fs.PathLike, opts?: fs.StatOptions) => {
			const s = String(target);
			if (s.includes(".leaf-deps-") && (s.endsWith(".js") || s.endsWith(".py") || s.endsWith(".sh"))) {
				stagedFileLstats += 1;
			}
			return realLstat(target, opts as never);
		});

		try {
			const report = await materializeWorktreeDependencies({
				sourceDir: repoDir,
				worktreeDir: wtDir,
				platform: "linux",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});
			assert.equal(report.nodeModulesStrategy, "shallow");
			assert.equal(report.directories?.find((d) => d.path === ".venv")?.strategy, "copy");
			assert.equal(
				report.directories?.find((d) => d.path === "target")?.strategy,
				"skipped_cow_unsupported",
			);
		} finally {
			lstatMock.mock.restore();
			process.env.PATH = originalPath;
		}

		const cpCalls = (await fsp.readFile(cpLog, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as string[]);
		assert.equal(cpCalls.length, 2, "only .venv needs auto-reflink + fallback");
		assert.equal(cpCalls[0]!.includes("--reflink=auto"), true);
		assert.equal(cpCalls[1]!.includes("--reflink=auto"), false);
		assert.ok(cpCalls.every(args => path.basename(args.at(-2)!) === ".venv"));

		// Single-user worktree skips per-file JS lstat calls and preserves shared package modes
		assert.equal(stagedFileLstats, 0, `expected zero per-file JS lstat calls, got ${stagedFileLstats}`);
		assert.equal(
			(await fsp.stat(path.join(wtDir, "node_modules/pkg-0/index.js"))).mode & 0o777,
			0o444,
		);
		assert.equal(
			(await fsp.stat(path.join(wtDir, "node_modules/pkg-1/cli.sh"))).mode & 0o777,
			0o755,
		);
		// Source repo remains untouched
		assert.equal((await fsp.stat(readOnlyJs)).mode & 0o777, 0o444);
		assert.equal(await fsp.realpath(path.join(wtDir, "node_modules/pkg-0/index.js")), readOnlyJs);
		await fsp.writeFile(path.join(wtDir, ".venv/lib/mod_0/mod.py"), "VALUE = 999\n");
		assert.equal(await fsp.readFile(readOnlyJs, "utf8"), "module.exports = 0;\n");
		assert.equal(
			await fsp.readFile(path.join(repoDir, ".venv/lib/mod_0/mod.py"), "utf8"),
			"VALUE = 0\n",
		);
	});

	it("caches probeCowBetweenDirs per (srcDev, dstDev) device pair and deduplicates 36 concurrent spawns", async (t) => {
		if (process.platform === "win32") {
			t.skip("POSIX CoW probe caching test");
			return;
		}
		clearCowProbeCache();
		t.after(() => clearCowProbeCache());

		const tmp = await makeTempDir("leaf-wt-cow-cache-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
		const srcDir = path.join(tmp, "src");
		const dstDirs: string[] = [];
		await fsp.mkdir(srcDir, { recursive: true });
		await fsp.writeFile(path.join(srcDir, "probe-seed.txt"), "hello\n");
		for (let i = 0; i < 36; i++) {
			const dst = path.join(tmp, `wt-${i}`);
			await fsp.mkdir(dst, { recursive: true });
			dstDirs.push(dst);
		}

		// Spy on fsp.readdir (invoked only on uncached probe walks for a source file)
		let probeReaddirCalls = 0;
		const origReaddir = fsp.readdir.bind(fsp);
		const spy = t.mock.method(fsp, "readdir", (...args: Parameters<typeof fsp.readdir>) => {
			if (String(args[0]) === srcDir) probeReaddirCalls += 1;
			return origReaddir(...args);
		});
		try {
			const results = await Promise.all(
				dstDirs.map((dst) => probeCowBetweenDirs(srcDir, dst)),
			);
			assert.equal(results.length, 36);
			for (const res of results) {
				assert.equal(res.sameDevice, results[0]!.sameDevice);
				assert.equal(res.supported, results[0]!.supported);
				assert.equal(res.kind, results[0]!.kind);
			}
			assert.equal(probeReaddirCalls, 1, `expected exactly 1 uncached probe across 36 concurrent spawns, got ${probeReaddirCalls}`);

			// Subsequent sequential probe on the same device pair also hits cache (0 new probes).
			const cachedRes = await probeCowBetweenDirs(srcDir, dstDirs[0]!);
			assert.deepEqual(cachedRes, results[0]);
			assert.equal(probeReaddirCalls, 1);
		} finally {
			spy.mock.restore();
		}
	});
});
