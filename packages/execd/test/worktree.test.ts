import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import {
	assertWithinWriteScope,
	atomicTrashRemoveDir,
	createWorktreeDriver,
	ensureGroupWritableWorktree,
	GitWorktreeDriver,
	isWithinWriteScope,
	materializeWorktreeDependencies,
	probeCowBetweenDirs,
	resolveWorktreeBaseDir,
	unlinkSymlinksInWorktreeRoot,
	WriteScopeViolationError,
} from "../src/worktree/driver.ts";
import { makeTempDirAsync as makeTempDir, prepareSetgidFixture } from "./helpers/tmp.ts";
import { initGitRepo as initGitRepoBase } from "./helpers/git.ts";

const execFile = promisify(execFileCb);


async function initGitRepo(repoDir: string): Promise<void> {
	await initGitRepoBase(repoDir, {
		files: {
			"src/hello.ts": "export const x = 1;\n",
			"node_modules/pkg-a/index.js": "module.exports = 42;\n",
			".gitignore": "node_modules/\n",
		},
		commitMessage: "initial",
	});
}

describe("worktree/driver", () => {
	it("defaults worktrees to <dataDir>/worktrees without writing sibling .leaf-worktrees and rejects redirected/unwritable containers", async t => {
		const tmp = await makeTempDir("leaf-wt-default-base-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
		const sourceDir = path.join(tmp, "repo");
		const dataDir = path.join(tmp, "data");
		const defaultWorktrees = path.join(dataDir, "worktrees");
		await fsp.mkdir(sourceDir);
		await fsp.mkdir(dataDir);
		const env: NodeJS.ProcessEnv = { LEAF_DATA_DIR: dataDir };
		assert.equal(resolveWorktreeBaseDir(env, undefined, { sourceDir }), defaultWorktrees);
		assert.equal(fs.existsSync(path.join(tmp, ".leaf-worktrees")), false);
		// Symlinked <dataDir>/worktrees must be rejected in favor of temp fallback
		await fsp.symlink(sourceDir, defaultWorktrees, process.platform === "win32" ? "junction" : "dir");
		const tempFallback = resolveWorktreeBaseDir({}, undefined, { isDirWritable: dir => dir === "/var/tmp" });
		assert.equal(
			resolveWorktreeBaseDir(env, undefined, {
				sourceDir,
				isDirWritable: dir => dir === "/var/tmp" || dir === dataDir || dir === defaultWorktrees,
			}),
			tempFallback,
		);
		await fsp.unlink(defaultWorktrees);
		await fsp.mkdir(defaultWorktrees);
		assert.equal(
			resolveWorktreeBaseDir(env, undefined, {
				sourceDir,
				isDirWritable: dir => dir !== defaultWorktrees && dir === "/var/tmp",
			}),
			tempFallback,
		);
	});

	it("creates an isolated git worktree without symlinking node_modules by default, and cleans up cleanly", async () => {
		const tmp = await makeTempDir("leaf-wt-git-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		try {
			await fsp.mkdir(repoDir, { recursive: true });
			await initGitRepo(repoDir);

			const driver = createWorktreeDriver("git", baseDir);
			const handle = await driver.create({
				sourceDir: repoDir,
				id: "worker-1",
				writeScope: ["src"],
			});

			assert.equal(handle.driver, "git");
			assert.equal(fs.existsSync(path.join(handle.worktreeDir, "src", "hello.ts")), true);
			assert.deepEqual(handle.symlinkedDirs, []);

			const nmPath = path.join(handle.worktreeDir, "node_modules");
			if (fs.existsSync(nmPath)) {
				const nmStat = await fsp.lstat(nmPath);
				assert.equal(nmStat.isSymbolicLink(), false, "node_modules must never be symlinked by default");
			}

			// Modifying worktree does not affect source repo
			await fsp.writeFile(path.join(handle.worktreeDir, "src", "hello.ts"), "export const x = 2;\n");
			const srcContent = await fsp.readFile(path.join(repoDir, "src", "hello.ts"), "utf8");
			assert.equal(srcContent, "export const x = 1;\n");

			// Write scope validation
			const allowed = driver.assertWithinWriteScope(handle.worktreeDir, "src/new-file.ts", handle.writeScope);
			assert.ok(allowed.endsWith(path.join("src", "new-file.ts")));
			assert.throws(
				() => driver.assertWithinWriteScope(handle.worktreeDir, "README.md", handle.writeScope),
				WriteScopeViolationError,
			);

			await driver.cleanup(handle);
			assert.equal(fs.existsSync(handle.worktreeDir), false);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("blocks .. traversal, null bytes, and symlink escapes in writeScope checks", async () => {
		const tmp = await makeTempDir("leaf-wt-scope-");
		const wt = path.join(tmp, "wt");
		const outside = path.join(tmp, "outside");
		try {
			await fsp.mkdir(path.join(wt, "packages", "execd"), { recursive: true });
			await fsp.mkdir(outside, { recursive: true });
			await fsp.symlink(outside, path.join(wt, "packages", "execd", "escape-link"));

			// Valid nested new file
			const ok = assertWithinWriteScope(wt, "packages/execd/src/new.ts", ["packages/execd"]);
			assert.ok(ok.endsWith(path.join("packages", "execd", "src", "new.ts")));

			// Traversal outside scope
			assert.equal(isWithinWriteScope(wt, "packages/execd/../kernel/x.ts", ["packages/execd"]), false);

			// Traversal outside worktree root
			assert.throws(() => assertWithinWriteScope(wt, "../../etc/passwd", ["."]), WriteScopeViolationError);

			// Symlink escape out of worktree root
			assert.throws(
				() => assertWithinWriteScope(wt, "packages/execd/escape-link/pwn.txt", ["packages/execd"]),
				WriteScopeViolationError,
			);

			// Null byte rejection
			assert.throws(() => assertWithinWriteScope(wt, "packages/execd/a\0b.ts", ["packages/execd"]), WriteScopeViolationError);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("P0: makes newly created worktree, contents, git admin dir, and branch ref group-writable under umask 0o022", async (t) => {
		if (process.platform === "win32") {
			t.skip("POSIX permission test");
			return;
		}
		const prevUmask = process.umask(0o022);
		const tmp = await makeTempDir("leaf-wt-perms-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		try {
			prepareSetgidFixture(tmp);
			await fsp.mkdir(repoDir, { recursive: true });
			await initGitRepo(repoDir);
			await fsp.mkdir(path.join(repoDir, "scripts"), { recursive: true });
			const scriptPath = path.join(repoDir, "scripts", "run.sh");
			await fsp.writeFile(scriptPath, "#!/bin/sh\necho ok\n");
			await fsp.chmod(scriptPath, 0o755);
			await execFile("git", ["-C", repoDir, "add", "scripts/run.sh"]);
			await execFile("git", ["-C", repoDir, "commit", "-q", "-m", "add script"]);

			// Keep source node_modules non-group-writable to confirm symlinks are never mutated
			const srcNmFile = path.join(repoDir, "node_modules", "pkg-a", "index.js");
			await fsp.chmod(srcNmFile, 0o644);

			await fsp.mkdir(baseDir, { recursive: true, mode: 0o775 });
			await fsp.chmod(baseDir, 0o775); // explicitly no setgid on baseDir (reproduces live shared xwt root)

			const driver = createWorktreeDriver("git", baseDir);
			const handle = await driver.create({
				sourceDir: repoDir,
				id: "worker-umask",
				branch: "leaf/worker-umask",
			});

			const wtMode = fs.lstatSync(handle.worktreeDir).mode & 0o7777;
			assert.equal(wtMode & 0o0070, 0o0070, `worktreeDir must be group rwx, got 0o${wtMode.toString(8)}`);
			assert.equal(wtMode & 0o2000, 0o2000, `worktreeDir should have setgid, got 0o${wtMode.toString(8)}`);

			const srcDirMode = fs.lstatSync(path.join(handle.worktreeDir, "src")).mode & 0o7777;
			assert.equal(srcDirMode & 0o2070, 0o2070, `nested subdir must be group rwx+setgid, got 0o${srcDirMode.toString(8)}`);

			const fileMode = fs.lstatSync(path.join(handle.worktreeDir, "src", "hello.ts")).mode & 0o7777;
			assert.equal(fileMode & 0o0060, 0o0060, `regular file must be group rw, got 0o${fileMode.toString(8)}`);
			assert.equal(fileMode & 0o0010, 0, `non-executable file should not gain group +x, got 0o${fileMode.toString(8)}`);

			const execMode = fs.lstatSync(path.join(handle.worktreeDir, "scripts", "run.sh")).mode & 0o7777;
			assert.equal(execMode & 0o0070, 0o0070, `executable file must be group rwx, got 0o${execMode.toString(8)}`);

			// Symlinked node_modules target must stay untouched
			const nmFileMode = fs.lstatSync(srcNmFile).mode & 0o7777;
			assert.equal(nmFileMode & 0o0020, 0, `symlinked shared file must not be chmodded, got 0o${nmFileMode.toString(8)}`);

			// .git pointer file and .git/worktrees/<name> admin dir + contents must be group-writable
			const dotGitPath = path.join(handle.worktreeDir, ".git");
			const dotGitMode = fs.lstatSync(dotGitPath).mode & 0o7777;
			assert.equal(dotGitMode & 0o0060, 0o0060, `.git pointer must be group rw, got 0o${dotGitMode.toString(8)}`);
			const gitdirMatch = /^gitdir:\s*(.+)$/m.exec(await fsp.readFile(dotGitPath, "utf8"));
			assert.ok(gitdirMatch, "expected gitdir pointer in worktree .git");
			const gitAdminDir = path.resolve(handle.worktreeDir, gitdirMatch[1]!.trim());

			const adminDirMode = fs.lstatSync(gitAdminDir).mode & 0o7777;
			assert.equal(adminDirMode & 0o2070, 0o2070, `.git/worktrees/<name> must be group rwx+setgid, got 0o${adminDirMode.toString(8)}`);
			for (const adminFile of ["HEAD", "gitdir", "commondir"]) {
				const fMode = fs.lstatSync(path.join(gitAdminDir, adminFile)).mode & 0o7777;
				assert.equal(fMode & 0o0060, 0o0060, `.git/worktrees/<name>/${adminFile} must be group rw, got 0o${fMode.toString(8)}`);
			}

			// Newly created branch ref & parent dir must be group-writable for cross-user git commit
			const refParentMode = fs.lstatSync(path.join(repoDir, ".git", "refs", "heads", "leaf")).mode & 0o7777;
			assert.equal(refParentMode & 0o0070, 0o0070, `refs/heads/leaf must be group rwx, got 0o${refParentMode.toString(8)}`);
			const refFileMode = fs.lstatSync(path.join(repoDir, ".git", "refs", "heads", "leaf", "worker-umask")).mode & 0o7777;
			assert.equal(refFileMode & 0o0060, 0o0060, `branch ref file must be group rw, got 0o${refFileMode.toString(8)}`);

			await driver.cleanup(handle, { deleteBranch: true, forceDeleteBranch: true });
		} finally {
			process.umask(prevUmask);
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("P0: handles chown EPERM gracefully without crashing and skips POSIX permission changes on win32", async (t) => {
		if (process.platform === "win32") {
			t.skip("POSIX permission test");
			return;
		}
		const tmp = await makeTempDir("leaf-wt-chown-");
		const baseDir = path.join(tmp, "base");
		const wtDir = path.join(baseDir, "wt-1");
		try {
			await fsp.mkdir(wtDir, { recursive: true, mode: 0o755 });
			await fsp.chmod(wtDir, 0o755);
			const file = path.join(wtDir, "a.txt");
			await fsp.writeFile(file, "hi\n");
			await fsp.chmod(file, 0o644);

			await fsp.chmod(baseDir, 0o755);
			await ensureGroupWritableWorktree(wtDir, baseDir, {
				fsOps: { execFile: async () => { throw new Error("unexpected ACL"); } },
			});
			assert.equal(fs.lstatSync(wtDir).mode & 0o7777, 0o755);
			assert.equal(fs.lstatSync(file).mode & 0o777, 0o644);

			await fsp.chmod(baseDir, 0o775);
			const baseStat = fs.statSync(baseDir);
			const differentGid = baseStat.gid + 999;
			const chownCalls: Array<{ p: string; uid: number; gid: number }> = [];

			// Simulate baseDir having a different gid and chown throwing EPERM
			await ensureGroupWritableWorktree(wtDir, baseDir, {
				fsOps: {
					stat: async p => {
						const real = fs.statSync(p);
						if (String(p) === baseDir) {
							return Object.assign(Object.create(Object.getPrototypeOf(real)), real, { gid: differentGid });
						}
						return real;
					},
					chown: async (p, uid, gid) => {
						chownCalls.push({ p: String(p), uid, gid });
						const err = new Error("EPERM: operation not permitted") as NodeJS.ErrnoException;
						err.code = "EPERM";
						throw err;
					},
				},
			});

			assert.ok(chownCalls.some((c) => c.p === wtDir && c.uid === -1 && c.gid === differentGid));
			assert.ok(chownCalls.some((c) => c.p === file && c.uid === -1 && c.gid === differentGid));
			// Even though chown failed, chmod still made worktreeDir and file group-writable
			assert.equal(fs.lstatSync(wtDir).mode & 0o0070, 0o0070);
			assert.equal(fs.lstatSync(file).mode & 0o0060, 0o0060);

			// Windows skips group write and ownership changes
			await fsp.chmod(file, 0o644);
			let touchedOnWin = false;
			await ensureGroupWritableWorktree(wtDir, baseDir, {
				platform: "win32",
				fsOps: {
					chmod: async () => {
						touchedOnWin = true;
					},
					chown: async () => {
						touchedOnWin = true;
					},
				},
			});
			assert.equal(touchedOnWin, false);
			assert.equal(fs.lstatSync(file).mode & 0o0020, 0);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

describe("Git worktree dependency and build output isolation", () => {
	it("resolves ESM workspaces and bin links locally while sharing only installed packages across devices", async t => {
		const tmp = await makeTempDir("leaf-wt-esm-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
		const repo = path.join(tmp, "repo");
		await initGitRepoBase(repo, { files: {
			".gitignore": "node_modules/\n",
			"package-lock.json": "{}",
			"packages/lib/package.json": '{"type":"module","exports":"./lib.js"}',
			"packages/lib/lib.js": "export default import.meta.url;",
			"node_modules/@mixed/dep/index.js": "module.exports = 42;",
			"node_modules/@vendor/cli/bin.js": "console.log(42);",
			"node_modules/.cache/temp": "ignore",
			"check.mjs": `import assert from "node:assert/strict";
				import lib from "@leaf/lib";
				import alias from "@mixed/lib";
				import dep from "@mixed/dep";
				assert.equal(lib, new URL("./packages/lib/lib.js", import.meta.url).href);
				assert.equal(alias, lib);
				assert.equal(dep, 42);`,
		} });
		const nm = path.join(repo, "node_modules");
		for (const scope of ["@leaf", "@mixed"]) {
			await fsp.mkdir(path.join(nm, scope), { recursive: true });
			await fsp.symlink(path.join(repo, "packages/lib"), path.join(nm, scope, "lib"),
				process.platform === "win32" ? "junction" : "dir");
		}
		await fsp.mkdir(path.join(nm, ".bin"));
		if (process.platform === "win32") await fsp.writeFile(path.join(nm, ".bin/run.cmd"), "@echo 42");
		else await fsp.symlink("../@vendor/cli/bin.js", path.join(nm, ".bin/run"));
		const driver = createWorktreeDriver("git", path.join(tmp, "wt"));
		const handle = await driver.create({
			sourceDir: repo, id: "esm",
			probeCow: async () => ({ supported: false, kind: "none", sameDevice: false }),
		});
		const local = path.join(handle.worktreeDir, "node_modules");
		assert.equal(handle.materialization?.nodeModulesStrategy, "shallow");
		for (const name of [".bin", "@leaf", "@mixed", "@vendor"]) {
			const st = await fsp.lstat(path.join(local, name));
			assert.ok(st.isDirectory() && !st.isSymbolicLink(), `expected ${name} to be a real directory`);
		}
		assert.equal(fs.existsSync(path.join(local, ".cache")), false);
		for (const name of ["@vendor/cli", "@mixed/dep"]) {
			assert.ok((await fsp.lstat(path.join(local, name))).isSymbolicLink(), `expected ${name} to be a symlink`);
			assert.equal(await fsp.realpath(path.join(local, name)), await fsp.realpath(path.join(nm, name)));
		}
		if (process.platform === "win32") assert.ok((await fsp.lstat(path.join(local, ".bin/run.cmd"))).isFile());
		else {
			assert.equal(await fsp.readlink(path.join(local, ".bin/run")), "../@vendor/cli/bin.js");
			assert.equal((await execFile(process.execPath, [".bin/run"], { cwd: local })).stdout.trim(), "42");
		}
		await execFile(process.execPath, ["check.mjs"], { cwd: handle.worktreeDir });
		await driver.cleanup(handle);
		assert.ok(fs.existsSync(path.join(nm, "@vendor/cli/bin.js")));
	});

	for (const mode of ["cow", "copy"] as const) {
		it(`prepares a runnable monorepo with private root and package directories (${mode})`, async t => {
			const tmp = await makeTempDir("leaf-wt-modules-");
			t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
			const repo = path.join(tmp, "repo");
			const baseDir = path.join(tmp, "worktrees");
			await initGitRepoBase(repo, { files: {
				".gitignore": "node_modules/\napps/web/dist/\npackages/lib/dist/\n",
				"package-lock.json": "{}",
				"node_modules/root-pkg/index.js": "module.exports = 1;",
				"apps/web/package-lock.json": "{}",
				"apps/web/node_modules/local/index.js": "module.exports = 2;",
				"apps/web/dist/index.js": "module.exports = 3;",
				"apps/web/dist/.env.production": "omit",
				"packages/lib/package.json": '{"main":"dist/index.js"}',
				"packages/lib/dist/index.js": "module.exports = require('private-pkg');",
				"packages/lib/node_modules/private-pkg/index.js": "module.exports = 4;",
				"packages/tracked/dist/index.js": "tracked",
				"apps/web/app.test.cjs": `require('node:assert/strict').equal(
					require('root-pkg') + require('local') + require('./dist') + require('lib'), 10);`,
			} });
			const linkType = process.platform === "win32" ? "junction" : "dir";
			await fsp.symlink(path.join(repo, "packages/lib"), path.join(repo, "node_modules/lib"), linkType);
			await fsp.symlink(tmp, path.join(repo, "node_modules/external"), linkType);
			const driver = createWorktreeDriver("git", baseDir);
			const native = await probeCowBetweenDirs(repo, baseDir);
			const emulate = mode === "cow" && !native.supported;
			t.diagnostic(emulate ? "CoW command simulated with real directory copy" : mode === "cow" ? native.kind : "shallow dependencies");
			const handle = await driver.create({
				sourceDir: repo, id: "monorepo",
				probeCow: mode === "copy"
					? async () => ({ supported: false, kind: "none", sameDevice: true })
					: emulate ? async () => ({ supported: true, kind: "reflink", sameDevice: true }) : undefined,
				cowExecFileFn: emulate ? async (_file, args) => {
					await fsp.cp(args.at(-2)!, args.at(-1)!, { recursive: true, verbatimSymlinks: true });
					return { stdout: "", stderr: "" };
				} : undefined,
			});
			const wt = handle.worktreeDir;
			const entries = handle.materialization!.directories!;
			const expected = mode === "copy" ? "copy" : native.kind === "apfs" ? "cow_apfs" : "cow_reflink";
			for (const name of ["node_modules", "apps/web/node_modules", "apps/web/dist", "packages/lib/node_modules", "packages/lib/dist"]) {
				assert.equal(entries.find(entry => entry.path === name)?.strategy,
					mode === "copy" && name.endsWith("node_modules") ? "shallow" : expected, name);
				assert.ok((await fsp.lstat(path.join(wt, name))).isDirectory());
			}
			assert.equal(entries.find(e => e.path === "packages/tracked/dist")?.strategy, "already_exists");
			assert.equal(await fsp.readFile(path.join(wt, "packages/tracked/dist/index.js"), "utf8"), "tracked");
			assert.equal(fs.existsSync(path.join(wt, "apps/web/dist/.env.production")), false);
			assert.equal(fs.existsSync(path.join(wt, "node_modules/external")), false);
			assert.equal(await fsp.realpath(path.join(wt, "node_modules/lib")), path.join(wt, "packages/lib"));
			await execFile(process.execPath, ["--test", "apps/web/app.test.cjs"], { cwd: wt });
			const edits = ["node_modules/root-pkg/index.js", "apps/web/node_modules/local/index.js",
				"apps/web/dist/index.js", "node_modules/lib/dist/index.js"];
			if (mode === "copy") {
				// Replace a shared package locally before writing through the install.
				for (const file of edits.slice(0, 2)) {
					const local = path.dirname(path.join(wt, file));
					assert.equal(await fsp.realpath(local), path.dirname(path.join(repo, file)));
					await fsp.unlink(local);
					await fsp.mkdir(local);
				}
			}
			for (const file of edits) await fsp.writeFile(path.join(wt, file), "worker");
			assert.equal((await execFile("git", ["-C", wt, "status", "--porcelain"])).stdout, "");
			await driver.cleanup(handle);
			assert.equal(fs.existsSync(wt), false);
			for (const file of edits) assert.match(await fsp.readFile(path.join(repo, file), "utf8"), /^module.exports/);
			assert.equal((await execFile("git", ["-C", repo, "status", "--porcelain"])).stdout, "");
		});
	}

	it("skips incompatible installs and outputs, and does not follow package symlinks", async t => {
		const tmp = await makeTempDir("leaf-wt-skip-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
		const repo = path.join(tmp, "repo");
		const wt = path.join(tmp, "worktree");
		await initGitRepoBase(repo, { files: {
			".gitignore": "node_modules/\npackages/*/dist/\n",
			"apps/web/package-lock.json": "{}",
			"apps/web/node_modules/demo/index.js": "demo",
			"packages/lib/package.json": "{}",
			"packages/lib/dist/index.js": "build",
		} });
		await execFile("git", ["-C", repo, "worktree", "add", "--detach", wt]);
		await fsp.writeFile(path.join(wt, "apps/web/package-lock.json"), "different");
		await fsp.mkdir(path.join(repo, "apps/other/node_modules"), { recursive: true });
		await fsp.symlink(tmp, path.join(wt, "apps/other"), process.platform === "win32" ? "junction" : "dir");
		await fsp.mkdir(path.join(repo, "dist"));
		const result = await materializeWorktreeDependencies({ sourceDir: repo, worktreeDir: wt, platform: "win32" });
		assert.equal(result.nodeModulesStrategy, "skipped_missing");
		assert.equal(result.directories?.find(e => e.path === "apps/web/node_modules")?.strategy, "skipped_lockfile_mismatch");
		assert.equal(result.directories?.find(e => e.path === "dist")?.strategy, "skipped_not_ignored");
		assert.equal(fs.existsSync(path.join(wt, "apps/web/node_modules")), false);
		assert.equal(fs.existsSync(path.join(tmp, "node_modules")), false);
		assert.equal(await fsp.readFile(path.join(wt, "packages/lib/dist/index.js"), "utf8"), "build");
	});

	it("reuses matched installs but skips newer build output for a pinned older commit", async t => {
		const tmp = await makeTempDir("leaf-wt-pinned-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
		const repo = path.join(tmp, "repo");
		await initGitRepoBase(repo, { files: {
			".gitignore": "node_modules/\ndist/\n",
			"package-lock.json": "{}",
			"node_modules/root-pkg/index.js": "dependency",
			"packages/lib/src.ts": "old",
			"packages/lib/dist/index.js": "new",
		} });
		await fsp.writeFile(path.join(repo, "packages/lib/src.ts"), "new");
		await execFile("git", ["-C", repo, "commit", "-qam", "update source"]);
		const driver = createWorktreeDriver("git", path.join(tmp, "worktrees"));
		const handle = await driver.create({ sourceDir: repo, id: "pinned", ref: "HEAD~1" });
		assert.equal(await fsp.readFile(path.join(handle.worktreeDir, "node_modules/root-pkg/index.js"), "utf8"), "dependency");
		assert.equal(fs.existsSync(path.join(handle.worktreeDir, "packages/lib/dist")), false);
		assert.equal(handle.materialization?.directories?.find(e => e.path === "packages/lib/dist")?.strategy, "skipped_source_changed");
		await driver.cleanup(handle);
	});

	it("discards a partial reflink tree before building shallow dependencies", async t => {
		const tmp = await makeTempDir("leaf-wt-retry-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
		const sourceDir = path.join(tmp, "source");
		const worktreeDir = path.join(tmp, "target");
		await fsp.mkdir(worktreeDir);
		await fsp.mkdir(path.join(sourceDir, "node_modules"), { recursive: true });
		await fsp.writeFile(path.join(sourceDir, "node_modules/file"), "source");
		const report = await materializeWorktreeDependencies({
			sourceDir, worktreeDir,
			probeCow: async () => ({ supported: true, kind: "reflink", sameDevice: true }),
			execFileFn: async (_file, args) => {
				await fsp.mkdir(args.at(-1)!);
				await fsp.writeFile(path.join(args.at(-1)!, "partial"), "partial");
				throw new Error("reflink failed");
			},
		});
		assert.equal(report.nodeModulesStrategy, "shallow");
		assert.deepEqual(await fsp.readdir(worktreeDir), ["node_modules"]);
		assert.deepEqual(await fsp.readdir(path.join(worktreeDir, "node_modules")), ["file"]);
	});

	it("isolates base node_modules from npm install, npm audit fix, npm uninstall, and local cache writes on non-CoW worktrees", async t => {
		const tmp = await makeTempDir("leaf-wt-npm-isolation-");
		const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
		const npmCache = path.join(tmp, "npm-cache");
		const tarDir = path.join(tmp, "tarballs");
		let server: http.Server | undefined;
		t.after(async () => {
			server?.closeAllConnections?.();
			server?.close();
			await GitWorktreeDriver.flushPendingDrains();
			await fsp.rm(tmp, { recursive: true, force: true });
		});

		await fsp.mkdir(tarDir, { recursive: true });
		interface FixturePkg {
			name: string;
			version: string;
			tgzName: string;
			data: Buffer;
			deps: Record<string, string>;
			bin?: Record<string, string>;
		}
		const makeTarball = async (
			name: string,
			version: string,
			deps: Record<string, string> = {},
			bin?: Record<string, string>,
		): Promise<FixturePkg> => {
			const dir = path.join(tmp, `pkg-${name.replace(/[^a-z0-9]/gi, "_")}-${version}`);
			await fsp.mkdir(dir, { recursive: true });
			await fsp.writeFile(path.join(dir, "package.json"), JSON.stringify({
				name,
				version,
				main: "index.js",
				types: "index.d.ts",
				...(Object.keys(deps).length ? { dependencies: deps } : {}),
				...(bin ? { bin } : {}),
			}, null, 2));
			await fsp.writeFile(path.join(dir, "index.js"), `module.exports = ${JSON.stringify(`${name}@${version}`)};\n`);
			await fsp.writeFile(path.join(dir, "index.d.ts"), `export declare const version: ${JSON.stringify(version)};\n`);
			if (bin) {
				for (const binFile of Object.values(bin)) {
					const fullBin = path.join(dir, binFile);
					await fsp.mkdir(path.dirname(fullBin), { recursive: true });
					await fsp.writeFile(fullBin, `#!/usr/bin/env node\nconsole.log(${JSON.stringify(`${name}@${version}`)});\n`, { mode: 0o755 });
				}
			}
			const { stdout } = await execFile(npmCmd, ["pack", "--pack-destination", tarDir, "--silent"], {
				cwd: dir,
				shell: process.platform === "win32",
			});
			const tgzName = stdout.trim().split(/\r?\n/).pop()!.trim();
			const data = await fsp.readFile(path.join(tarDir, tgzName));
			return { name, version, tgzName, data, deps, bin };
		};

		const fixturePkgs: FixturePkg[] = [
			await makeTarball("vuln-pkg", "1.0.0"),
			await makeTarball("vuln-pkg", "1.0.1"),
			await makeTarball("vuln-pkg", "2.0.0"),
			await makeTarball("outer-pkg", "1.0.0", { "vuln-pkg": "^1.0.0" }),
			await makeTarball("@types/node", "20.0.0"),
			await makeTarball("@types/node", "22.0.0"),
			await makeTarball("@rollup/rollup-linux-x64-gnu", "4.0.0"),
			await makeTarball("@nodelib/fs.walk", "1.2.8"),
			await makeTarball("plain-cli", "1.0.0", {}, { "plain-cli": "bin/cli.js" }),
		];

		const byName = new Map<string, FixturePkg[]>();
		for (const p of fixturePkgs) {
			const list = byName.get(p.name) ?? [];
			list.push(p);
			byName.set(p.name, list);
		}
		const byTgz = new Map(fixturePkgs.map(p => [p.tgzName, p]));

		server = http.createServer((req, res) => {
			const urlPath = decodeURIComponent((req.url ?? "/").split("?")[0]!);
			if (urlPath === "/-/npm/v1/security/advisories/bulk") {
				req.resume();
				req.on("end", () => {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({
						"vuln-pkg": [{
							id: 100001,
							url: "https://example.invalid/advisories/1",
							title: "Synthetic advisory for worktree isolation test",
							severity: "high",
							vulnerable_versions: "<1.0.1",
							cwe: ["CWE-79"],
							cvss: { score: 7.5, vectorString: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N" },
						}],
					}));
				});
				return;
			}
			if (urlPath.startsWith("/-/tarball/")) {
				const tgz = byTgz.get(path.basename(urlPath));
				if (!tgz) { res.writeHead(404); res.end(); return; }
				res.writeHead(200, { "content-type": "application/octet-stream" });
				res.end(tgz.data);
				return;
			}
			const pkgName = urlPath.replace(/^\//, "");
			const list = byName.get(pkgName);
			if (!list) { res.writeHead(404); res.end(JSON.stringify({ error: "not found" })); return; }
			const addr = server!.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			const baseUrl = `http://127.0.0.1:${port}`;
			const versions: Record<string, unknown> = {};
			for (const p of list) {
				versions[p.version] = {
					name: p.name,
					version: p.version,
					...(Object.keys(p.deps).length ? { dependencies: p.deps } : {}),
					...(p.bin ? { bin: p.bin } : {}),
					dist: { tarball: `${baseUrl}/-/tarball/${p.tgzName}` },
				};
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({
				name: pkgName,
				"dist-tags": { latest: list.at(-1)!.version },
				versions,
			}));
		});
		await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
		const addr = server.address();
		assert.ok(addr && typeof addr === "object");
		const registryUrl = `http://127.0.0.1:${addr.port}`;

		const repo = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		await initGitRepoBase(repo, {
			files: {
				".gitignore": "node_modules/\npackages/app/node_modules/\n",
				"package.json": JSON.stringify({
					name: "npm-isolation-fixture",
					private: true,
					workspaces: ["packages/*"],
					dependencies: {
						"vuln-pkg": "2.0.0",
						"outer-pkg": "1.0.0",
						"@types/node": "20.0.0",
						"@rollup/rollup-linux-x64-gnu": "4.0.0",
						"@nodelib/fs.walk": "1.2.8",
						"plain-cli": "1.0.0",
					},
				}, null, 2) + "\n",
				"packages/app/package.json": JSON.stringify({
					name: "@demo/app",
					version: "1.0.0",
				}, null, 2) + "\n",
			},
		});

		const runNpm = (cwd: string, args: string[]) => execFile(
			npmCmd,
			[...args, "--registry", registryUrl, "--no-fund", "--cache", npmCache],
			{ cwd, shell: process.platform === "win32" },
		);

		await runNpm(repo, ["install", "--no-audit"]);
		// Pin nested outer-pkg/node_modules/vuln-pkg to 1.0.0 so npm audit fix upgrades it inside the worktree.
		const lockPath = path.join(repo, "package-lock.json");
		const lockData = JSON.parse(await fsp.readFile(lockPath, "utf8")) as {
			packages: Record<string, { version?: string; resolved?: string; integrity?: string }>;
		};
		const nestedEntry = lockData.packages["node_modules/outer-pkg/node_modules/vuln-pkg"];
		assert.ok(nestedEntry, "expected nested outer-pkg/node_modules/vuln-pkg in lockfile");
		nestedEntry.version = "1.0.0";
		nestedEntry.resolved = `${registryUrl}/-/tarball/vuln-pkg-1.0.0.tgz`;
		delete nestedEntry.integrity;
		await fsp.writeFile(lockPath, JSON.stringify(lockData, null, 2) + "\n");
		await runNpm(repo, ["ci", "--no-audit"]);

		// Add hidden ORM/cache artifacts, a retired temp entry under @types, and a subpackage scoped dependency.
		await fsp.mkdir(path.join(repo, "node_modules/.prisma/client"), { recursive: true });
		await fsp.writeFile(path.join(repo, "node_modules/.prisma/client/index.js"), "module.exports = 'prisma';\n");
		await fsp.mkdir(path.join(repo, "node_modules/.cache"), { recursive: true });
		await fsp.writeFile(path.join(repo, "node_modules/.cache/stale.txt"), "stale\n");
		await fsp.mkdir(path.join(repo, "node_modules/@types/.node-retired"), { recursive: true });
		await fsp.writeFile(path.join(repo, "node_modules/@types/.node-retired/index.d.ts"), "stale\n");
		await fsp.mkdir(path.join(repo, "packages/app/node_modules/@subscope/helper"), { recursive: true });
		await fsp.writeFile(
			path.join(repo, "packages/app/node_modules/@subscope/helper/index.d.ts"),
			'export declare const helper: "base";\n',
		);

		await execFile("git", ["-C", repo, "add", "package-lock.json"]);
		await execFile("git", ["-C", repo, "commit", "-qm", "commit lockfile"]);

		const snapshotTree = async (root: string): Promise<Record<string, string>> => {
			const result: Record<string, string> = {};
			const walk = async (cur: string, rel = ""): Promise<void> => {
				for (const entry of await fsp.readdir(cur, { withFileTypes: true })) {
					const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
					const full = path.join(cur, entry.name);
					if (entry.isSymbolicLink()) {
						result[nextRel] = `SYMLINK:${await fsp.readlink(full)}`;
					} else if (entry.isDirectory()) {
						result[nextRel] = "DIR";
						await walk(full, nextRel);
					} else if (entry.isFile()) {
						result[nextRel] = `FILE:${(await fsp.readFile(full)).toString("base64")}`;
					}
				}
			};
			await walk(root);
			return result;
		};

		const baseRootBefore = await snapshotTree(path.join(repo, "node_modules"));
		const baseSubBefore = await snapshotTree(path.join(repo, "packages/app/node_modules"));
		const baseTypesDtsBefore = await fsp.readFile(path.join(repo, "node_modules/@types/node/index.d.ts"), "utf8");
		assert.equal(baseTypesDtsBefore, 'export declare const version: "20.0.0";\n');

		const driver = createWorktreeDriver("git", baseDir);
		const handle = await driver.create({
			sourceDir: repo,
			id: "npm-non-cow",
			probeCow: async () => ({ supported: false, kind: "none", sameDevice: true, reason: "cow_unsupported" }),
		});

		const wt = handle.worktreeDir;
		const wtNm = path.join(wt, "node_modules");
		const wtSubNm = path.join(wt, "packages/app/node_modules");
		assert.equal(handle.materialization?.nodeModulesStrategy, "shallow");
		assert.equal(
			handle.materialization?.directories?.find(d => d.path === "packages/app/node_modules")?.strategy,
			"shallow",
		);

		// Verify root node_modules, subpackage node_modules, and all @scope dirs are real directories.
		for (const realDir of [
			wtNm,
			path.join(wtNm, ".bin"),
			path.join(wtNm, "@types"),
			path.join(wtNm, "@rollup"),
			path.join(wtNm, "@nodelib"),
			path.join(wtNm, "@demo"),
			wtSubNm,
			path.join(wtSubNm, "@subscope"),
		]) {
			const st = await fsp.lstat(realDir);
			assert.ok(st.isDirectory() && !st.isSymbolicLink(), `expected real directory at ${realDir}`);
		}
		for (const pkgLink of [
			path.join(wtNm, "@types/node"),
			path.join(wtNm, "@rollup/rollup-linux-x64-gnu"),
			path.join(wtNm, "@nodelib/fs.walk"),
			path.join(wtSubNm, "@subscope/helper"),
		]) {
			assert.ok((await fsp.lstat(pkgLink)).isSymbolicLink(), `expected package symlink at ${pkgLink}`);
		}
		assert.equal(fs.existsSync(path.join(wtNm, ".cache")), false);
		assert.equal(fs.existsSync(path.join(wtNm, "@types/.node-retired")), false);
		assert.equal(
			await fsp.readFile(path.join(wtNm, ".prisma/client/index.js"), "utf8"),
			"module.exports = 'prisma';\n",
		);

		// 1. Write Vite/Vitest caches locally inside worktree node_modules.
		await fsp.mkdir(path.join(wtNm, ".vite-temp"), { recursive: true });
		await fsp.writeFile(path.join(wtNm, ".vite-temp/vitest.config.mjs"), "export default {};\n");
		await fsp.mkdir(path.join(wtNm, ".cache"), { recursive: true });
		await fsp.writeFile(path.join(wtNm, ".cache/worktree.txt"), "local-cache\n");

		// 2. Run real npm audit fix, scoped npm install upgrade, and scoped npm uninstall inside the worktree.
		await runNpm(wt, ["audit", "fix"]);
		await runNpm(wt, ["install", "@types/node@22.0.0", "--no-audit"]);
		await runNpm(wt, ["uninstall", "@nodelib/fs.walk", "--no-audit"]);

		// 3. Confirm npm pruned the extraneous scoped subpackage link locally (without touching baseRepo),
		//    then recreate a local override inside packages/app/node_modules/@subscope.
		const wtSubHelper = path.join(wtSubNm, "@subscope/helper");
		assert.equal(fs.existsSync(wtSubHelper), false);
		await fsp.mkdir(wtSubHelper, { recursive: true });
		await fsp.writeFile(path.join(wtSubHelper, "index.d.ts"), 'export declare const helper: "worktree";\n');

		// Verify worktree mutations succeeded locally.
		assert.equal(
			JSON.parse(await fsp.readFile(path.join(wtNm, "outer-pkg/node_modules/vuln-pkg/package.json"), "utf8")).version,
			"1.0.1",
		);
		assert.equal(
			await fsp.readFile(path.join(wtNm, "@types/node/index.d.ts"), "utf8"),
			'export declare const version: "22.0.0";\n',
		);
		assert.equal(fs.existsSync(path.join(wtNm, "@nodelib/fs.walk")), false);
		assert.equal(
			await fsp.readFile(path.join(wtNm, ".vite-temp/vitest.config.mjs"), "utf8"),
			"export default {};\n",
		);

		// Verify base repo node_modules and subpackage node_modules remain 100% byte-identical and intact.
		assert.equal(await fsp.readFile(path.join(repo, "node_modules/@types/node/index.d.ts"), "utf8"), baseTypesDtsBefore);
		assert.deepEqual(await snapshotTree(path.join(repo, "node_modules")), baseRootBefore);
		assert.deepEqual(await snapshotTree(path.join(repo, "packages/app/node_modules")), baseSubBefore);

		// Cleanup worktree and confirm fast drain leaves base repo untouched.
		await driver.cleanup(handle, { skipExecdSessionEvict: true });
		await GitWorktreeDriver.flushPendingDrains();
		assert.equal(fs.existsSync(wt), false);
		assert.deepEqual(await snapshotTree(path.join(repo, "node_modules")), baseRootBefore);
		assert.deepEqual(await snapshotTree(path.join(repo, "packages/app/node_modules")), baseSubBefore);
	});
});

describe("Git worktree materialization rollback and permissions", () => {
	const posix = { skip: process.platform === "win32" };
	it("uses BSD-compatible chmod and reports a failed repair without publishing the copy", posix, async t => {
		const tmp = await makeTempDir("leaf-wt-chmod-");
		const originalPath = process.env.PATH!;
		t.after(async () => {
			process.env.PATH = originalPath;
			await fsp.rm(tmp, { recursive: true, force: true });
		});
		const sourceDir = path.join(tmp, "source");
		const worktreeDir = path.join(tmp, "-work tree");
		await fsp.mkdir(worktreeDir);
		await fsp.mkdir(path.join(sourceDir, "dist"), { recursive: true });
		const sourceFile = path.join(sourceDir, "dist/index.js");
		await fsp.writeFile(sourceFile, "build", { mode: 0o444 });
		const chmod = path.join(tmp, "chmod");
		await fsp.writeFile(chmod, `#!/bin/sh
[ "$#" = 4 ] && [ "$1" = -R ] && [ "$2" = -- ] && [ "$3" = u+rw ] || exit 2
[ -f "$0.fail" ] && exit 1
PATH="\${PATH#*:}" exec chmod "$@"
`, { mode: 0o755 });
		process.env.PATH = tmp + path.delimiter + originalPath;
		const copy = () => materializeWorktreeDependencies({
			sourceDir, worktreeDir, platform: "darwin",
			probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
		});
		await fsp.writeFile(chmod + ".fail", "");
		assert.equal((await copy()).directories?.find(d => d.path === "dist")?.strategy, "copy_failed");
		assert.deepEqual(await fsp.readdir(worktreeDir), []);
		await fsp.unlink(chmod + ".fail");
		assert.equal((await copy()).directories?.find(d => d.path === "dist")?.strategy, "copy");
		assert.equal((await fsp.stat(path.join(worktreeDir, "dist/index.js"))).mode & 0o600, 0o600);
		assert.equal((await fsp.stat(sourceFile)).mode & 0o200, 0);
	});

	it("keeps ordinary private dependency modes without synchronous traversal", posix, async t => {
		const tmp = await makeTempDir("leaf-wt-private-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
		const sourceDir = path.join(tmp, "repo");
		const base = path.join(tmp, "worktrees");
		await fsp.mkdir(base);
		await fsp.chmod(base, 0o755);
		await initGitRepoBase(sourceDir, { files: {
			".gitignore": "node_modules/\ndist/\n",
			"apps/web/package.json": "{}",
			"apps/web/node_modules/pkg/index.js": "demo",
			"apps/web/node_modules/pkg/run": "run",
			"dist/output/index.js": "build",
		} });
		const dep = "apps/web/node_modules/pkg/index.js";
		const exe = "apps/web/node_modules/pkg/run";
		const build = "dist/output/index.js";
		await fsp.chmod(path.join(sourceDir, dep), 0o644);
		await fsp.chmod(path.join(sourceDir, exe), 0o755);
		await fsp.chmod(path.join(sourceDir, build), 0o444);
		const sync = [t.mock.method(fs, "readdirSync"), t.mock.method(fs, "lstatSync"), t.mock.method(fs, "chmodSync")];
		const driver = createWorktreeDriver("git", base);
		const handle = await driver.create({
			sourceDir, id: "private",
			probeCow: async () => ({ supported: true, kind: "reflink", sameDevice: true }),
			cowExecFileFn: async (_file, args) => {
				await fsp.cp(args.at(-2)!, args.at(-1)!, { recursive: true, verbatimSymlinks: true });
				return { stdout: "", stderr: "" };
			},
		});
		for (const fn of sync) {
			const paths = fn.mock.calls.map(call => String(call.arguments[0]));
			fn.mock.restore();
			assert.deepEqual(paths.filter(file => /[\\/](?:pkg|output)(?:[\\/]|$)/.test(file)), []);
		}
		const mode = async (file: string) => (await fsp.stat(path.join(handle.worktreeDir, file))).mode & 0o777;
		assert.equal(await mode(dep), 0o644);
		assert.equal(await mode(exe), 0o755);
		assert.equal(await mode(build), 0o644);
		assert.equal((await fsp.stat(path.join(sourceDir, build))).mode & 0o777, 0o444);
		await driver.cleanup(handle);
	});

	it("filters read-only output and restores group access only on private copies", posix, async t => {
		const tmp = await makeTempDir("leaf-wt-readonly-");
		prepareSetgidFixture(tmp);
		const sourceDir = path.join(tmp, "source");
		const output = path.join(sourceDir, "dist/output");
		const mask = process.umask(0o022);
		t.after(async () => {
			process.umask(mask);
			await fsp.chmod(output, 0o755);
			await fsp.rm(tmp, { recursive: true, force: true });
		});
		await initGitRepoBase(sourceDir, { files: {
			".gitignore": "dist/\nnode_modules/\n",
			"dist/output/.env.production": "private",
			"dist/output/index.js": "build",
			"node_modules/demo/index.js": "demo",
		} });
		await fsp.chmod(output, 0o555);
		const dep = path.join(sourceDir, "node_modules/demo/index.js");
		await fsp.chmod(dep, 0o644);
		await fsp.symlink(output, path.join(sourceDir, "node_modules/link"));
		const sharedBase = path.join(tmp, "wt");
		await fsp.mkdir(sharedBase);
		await fsp.chmod(sharedBase, 0o775);
		const driver = createWorktreeDriver("git", sharedBase);
		const handle = await driver.create({
			sourceDir, id: "readonly",
			probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
		});
		const wt = handle.worktreeDir;
		assert.equal((await fsp.stat(path.join(wt, "node_modules"))).mode & 0o2770, 0o2770);
		assert.equal(await fsp.realpath(path.join(wt, "node_modules/demo/index.js")), dep);
		assert.equal((await fsp.stat(path.join(wt, "dist/output"))).mode & 0o2770, 0o2770);
		assert.equal((await fsp.stat(path.join(wt, "dist/output/index.js"))).mode & 0o660, 0o660);
		assert.equal(await fsp.realpath(path.join(wt, "node_modules/link")), path.join(wt, "dist/output"));
		assert.deepEqual(await fsp.readdir(path.join(wt, "dist/output")), ["index.js"]);
		assert.equal((await fsp.readdir(wt)).some(name => name.startsWith(".leaf-deps-")), false);
		assert.equal((await execFile("git", ["-C", wt, "status", "--porcelain", "-uall"])).stdout, "");
		await driver.cleanup(handle);
		assert.equal((await fsp.stat(output)).mode & 0o777, 0o555);
		assert.equal((await fsp.stat(dep)).mode & 0o777, 0o644);
		assert.equal(await fsp.readFile(path.join(output, ".env.production"), "utf8"), "private");
	});

	it("rejects a directory matched only by a wildcard with a re-included child", async t => {
		const tmp = await makeTempDir("leaf-wt-negation-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
		const sourceDir = path.join(tmp, "source");
		await initGitRepoBase(sourceDir, { files: { ".gitignore": "node_modules/*\n!node_modules/keep.js\n" } });
		await fsp.writeFile(path.join(sourceDir, ".gitignore"), "node_modules/\n");
		await execFile("git", ["-C", sourceDir, "commit", "-qam", "ignore entire install"]);
		await fsp.mkdir(path.join(sourceDir, "node_modules"));
		await fsp.writeFile(path.join(sourceDir, "node_modules/keep.js"), "new");
		const driver = createWorktreeDriver("git", path.join(tmp, "wt"));
		const handle = await driver.create({ sourceDir, id: "old", ref: "HEAD~1" });
		assert.equal(handle.materialization?.nodeModulesStrategy, "skipped_not_ignored");
		assert.equal(fs.existsSync(path.join(handle.worktreeDir, "node_modules")), false);
		assert.equal((await execFile("git", ["-C", handle.worktreeDir, "status", "--porcelain", "-uall"])).stdout, "");
		await driver.cleanup(handle);
	});

	async function assertRolledBack(sourceDir: string, baseDir: string) {
		assert.deepEqual(await fsp.readdir(baseDir), []);
		assert.equal((await execFile("git", ["-C", sourceDir, "branch", "--list", "leaf/failed"])).stdout, "");
		const list = await execFile("git", ["-C", sourceDir, "worktree", "list", "--porcelain"]);
		assert.equal(list.stdout.match(/^worktree /gm)?.length, 1);
	}

	it("rolls back registration and branch when even the staging cleanup retry fails", async t => {
		const tmp = await makeTempDir("leaf-wt-cleanup-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
		const sourceDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "wt");
		await initGitRepoBase(sourceDir, { files: { ".gitignore": "dist/\n", "dist/.env.production": "private" } });
		const rm = fsp.rm;
		let attempts = 0;
		const mock = t.mock.method(fsp, "rm", async (file: fs.PathLike, opts?: fs.RmOptions) => {
			const name = path.basename(String(file));
			if (name.startsWith(".leaf-deps-") || name === ".env.production") {
				if (name.startsWith(".leaf-deps-")) attempts++;
				throw Object.assign(new Error("staging cleanup denied"), { code: "EACCES" });
			}
			return rm(file, opts);
		});
		try {
			await assert.rejects(createWorktreeDriver("git", baseDir).create({
				sourceDir, id: "failed", branch: "leaf/failed",
			}), /staging cleanup denied/);
		} finally {
			mock.mock.restore();
		}
		assert.equal(attempts, 2);
		await assertRolledBack(sourceDir, baseDir);
	});

	for (const cow of [false, true]) {
		it(`terminates an in-flight ${cow ? "reflink" : "copy"} before rollback and never starts the next directory`, posix, async t => {
			const tmp = await makeTempDir("leaf-wt-abort-");
			const sourceDir = path.join(tmp, "repo");
			const baseDir = path.join(tmp, "wt");
			const originalPath = process.env.PATH!;
			t.after(async () => {
				process.env.PATH = originalPath;
				await fsp.rm(tmp, { recursive: true, force: true });
			});
			await initGitRepoBase(sourceDir, { files: {
				".gitignore": "node_modules/\ndist/\n",
				"node_modules/demo/index.js": "demo",
				"dist/index.js": "output",
			} });
			const marker = path.join(tmp, "started");
			await fsp.writeFile(path.join(tmp, "package.json"), '{"type":"commonjs"}');
			await fsp.writeFile(path.join(tmp, "cp"), `#!/usr/bin/env node
const fs = require("node:fs");
const dst = process.argv.at(-1);
fs.mkdirSync(dst);
fs.writeFileSync(dst + "/partial", "partial");
fs.appendFileSync(__dirname + "/started", process.pid + "\\n");
setTimeout(() => process.exit(1), 8000);
`, { mode: 0o755 });
			process.env.PATH = tmp + path.delimiter + originalPath;
			const controller = new AbortController();
			const result = createWorktreeDriver("git", baseDir).create({
				sourceDir, id: "failed", branch: "leaf/failed", signal: controller.signal,
				probeCow: async () => ({ supported: cow, kind: cow ? "reflink" : "none", sameDevice: true }),
			});
			const rejected = assert.rejects(result, /AbortError/);
			const deadline = Date.now() + 5000;
			while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
			controller.abort();
			await rejected;
			const calls = (await fsp.readFile(marker, "utf8")).trim().split("\n");
			assert.equal(calls.length, 1);
			assert.throws(() => process.kill(Number(calls[0]), 0), { code: "ESRCH" });
			await assertRolledBack(sourceDir, baseDir);
		});
	}
});

describe("cleanup stays inside a directory when its name is rebound", () => {
	for (const phase of ["queued", "enumerated"] as const) {
		it(`protects the external sentinel when the directory becomes a link (${phase})`, async (t) => {
			const tmp = await makeTempDir("leaf-swap-scan-");
			t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
			const wt = path.join(tmp, "wt");
			const child = path.join(wt, "sub");
			const outside = path.join(tmp, "outside");
			const link = process.platform === "win32" ? "junction" : "dir";
			await fsp.mkdir(child, { recursive: true });
			await fsp.mkdir(outside);
			for (const dir of [outside, child]) await fsp.symlink(tmp, path.join(dir, "victim"), link);
			let swapped = false;
			await unlinkSymlinksInWorktreeRoot(wt, {
				concurrency: 1,
				readdirFn: async dir => {
					const entries = await fsp.readdir(dir, { withFileTypes: true });
					if (!swapped && entries.some(e => e.name === (phase === "queued" ? "sub" : "victim"))) {
						await fsp.rename(child, path.join(wt, "moved"));
						await fsp.symlink(outside, child, link);
						swapped = true;
					}
					return entries;
				},
			});
			assert.ok(swapped);
			assert.ok((await fsp.lstat(path.join(outside, "victim"))).isSymbolicLink());
		});
	}

	it("keeps external files intact during the default background drain, including raw POSIX names", async (t) => {
		if (process.platform !== "linux") return t.skip("[PLATFORM_ONLY] Linux dirfd and invalid UTF-8 filenames");
		const tmp = await makeTempDir("leaf-swap-raw-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
		const wt = path.join(tmp, "wt");
		const outside = path.join(tmp, "outside");
		const victim = (dir: string) => Buffer.concat([Buffer.from(dir + "/"), Buffer.from([0xff])]);
		await fsp.mkdir(path.join(wt, "sub"), { recursive: true });
		await fsp.mkdir(outside);
		await fsp.writeFile(victim(outside), "keep");
		await fsp.writeFile(victim(path.join(wt, "sub")), "inside");
		const result = await atomicTrashRemoveDir(wt, { deferDrain: true, baseDelayMs: 5 });
		const sub = path.join(result.trashedPath!, "sub");
		const readdir = fsp.readdir;
		let swapped = false;
		t.mock.method(fsp, "readdir", async (dir: fs.PathLike, options: { withFileTypes: true; encoding: "buffer" }) => {
			const entries = await readdir(dir, options);
			if (!swapped && entries.some(e => Buffer.isBuffer(e.name) && e.name[0] === 0xff)) {
				await fsp.rename(sub, path.join(result.trashedPath!, "moved"));
				await fsp.symlink(outside, sub, "dir");
				swapped = true;
			}
			return entries;
		});
		await result.drain!();
		assert.ok(swapped);
		assert.ok(result.removed);
		assert.equal(await fsp.readFile(victim(outside), "utf8"), "keep");
	});

	for (const phase of ["lstat", "readdir"] as const) {
		it(`drains only the renamed tree after a swap following ${phase}`, async (t) => {
			const tmp = await makeTempDir("leaf-swap-drain-");
			t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
			const wt = path.join(tmp, "wt");
			const outside = path.join(tmp, "outside");
			await fsp.mkdir(path.join(wt, "sub"), { recursive: true });
			await fsp.mkdir(outside);
			await fsp.writeFile(path.join(wt, "sub", "victim"), "inside");
			await fsp.writeFile(path.join(outside, "victim"), "outside");
			let swapped = false;
			const swap = async (dir: string) => {
				const current = await fsp.realpath(dir);
				assert.ok(path.basename(path.dirname(current)).startsWith(".leaf-wt-trash-"));
				await fsp.rename(current, path.join(path.dirname(current), "moved"));
				await fsp.symlink(outside, current, process.platform === "win32" ? "junction" : "dir");
				swapped = true;
			};
			const result = await atomicTrashRemoveDir(wt, {
				baseDelayMs: 5,
				fsOps: {
					lstat: async p => {
						const st = await fsp.lstat(p);
						if (phase === "lstat" && !swapped && path.basename(p) === "sub") await swap(p);
						return st;
					},
					readdir: async p => {
						const entries = await fsp.readdir(p, { withFileTypes: true });
						if (phase === "readdir" && !swapped && entries.some(e => e.name === "victim")) await swap(p);
						return entries;
					},
				},
			});
			assert.ok(swapped);
			assert.ok(result.removed);
			assert.equal(await fsp.readFile(path.join(outside, "victim"), "utf8"), "outside");
		});
	}
});

describe("Dirent-fast symlink unlink & non-blocking bounded worktree trash drain", () => {
	it("skips redundant per-file/per-dir lstat when Dirent type is known, falls back to lstat on DT_UNKNOWN, and protects external symlink targets", async (t) => {
		const tmp = await makeTempDir("leaf-i5268-dirent-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
		const outside = path.join(tmp, "outside-precious");
		await fsp.mkdir(path.join(outside, "sub"), { recursive: true });
		await fsp.writeFile(path.join(outside, "keep.txt"), "must-not-touch\n");
		await fsp.writeFile(path.join(outside, "sub", "data.json"), "{\"safe\":true}\n");

		const wtDir = path.join(tmp, "wt-many-files");
		await fsp.mkdir(path.join(wtDir, ".git", "objects"), { recursive: true });
		const linkType = process.platform === "win32" ? "junction" : "dir";
		// Symlink inside .git must be ignored (never descend into .git directory)
		await fsp.symlink(outside, path.join(wtDir, ".git", "objects", "keep-git-link"), linkType);

		const nm = path.join(wtDir, "node_modules");
		for (let p = 0; p < 50; p += 1) {
			const pkgDir = path.join(nm, `pkg-${p}`, "lib");
			await fsp.mkdir(pkgDir, { recursive: true });
			for (let f = 0; f < 40; f += 1) {
				fs.writeFileSync(path.join(pkgDir, `mod-${f}.js`), "export const x = 1;\n");
			}
		}
		await fsp.symlink(outside, path.join(wtDir, "ext-root-dir"), linkType);
		await fsp.symlink(outside, path.join(nm, "pkg-0", "ext-pkg-dir"), linkType);
		await fsp.symlink(path.join(outside, "keep.txt"), path.join(nm, "pkg-1", "ext-file"));

		let lstatCalls = 0;
		const unlinked = await unlinkSymlinksInWorktreeRoot(wtDir, {
			lstatFn: (target) => {
				lstatCalls += 1;
				return fsp.lstat(target);
			},
		});
		assert.equal(lstatCalls, 1, `expected only 1 root lstat across 2,000+ entries, got ${lstatCalls}`);
		assert.deepEqual(
			[...unlinked].sort(),
			["ext-root-dir", "node_modules/pkg-0/ext-pkg-dir", "node_modules/pkg-1/ext-file"],
		);
		assert.equal(fs.existsSync(path.join(wtDir, ".git", "objects", "keep-git-link")), true);
		assert.equal(await fsp.readFile(path.join(outside, "keep.txt"), "utf8"), "must-not-touch\n");

		// DT_UNKNOWN fallback: force every Dirent predicate to return false and verify lstat fallback handles symlinks + dirs
		const unknownWt = path.join(tmp, "wt-dt-unknown");
		await fsp.mkdir(path.join(unknownWt, "nested"), { recursive: true });
		await fsp.writeFile(path.join(unknownWt, "nested", "plain.txt"), "plain\n");
		await fsp.symlink(outside, path.join(unknownWt, "nested", "unknown-link"), linkType);

		let unknownLstatCalls = 0;
		const unknownUnlinked = await unlinkSymlinksInWorktreeRoot(unknownWt, {
			readdirFn: async (dir) => {
				const real = await fsp.readdir(dir, { withFileTypes: true });
				return real.map((e) => ({
					name: e.name,
					isFile: () => false,
					isDirectory: () => false,
					isSymbolicLink: () => false,
					isFIFO: () => false,
					isSocket: () => false,
					isCharacterDevice: () => false,
					isBlockDevice: () => false,
				}));
			},
			lstatFn: (target) => {
				unknownLstatCalls += 1;
				return fsp.lstat(target);
			},
		});
		assert.ok(unknownLstatCalls >= 4, `expected DT_UNKNOWN fallback lstat calls, got ${unknownLstatCalls}`);
		assert.deepEqual(unknownUnlinked, ["nested/unknown-link"]);
		assert.equal(await fsp.readFile(path.join(outside, "keep.txt"), "utf8"), "must-not-touch\n");
	});

	it("handles target recreation during deferDrain and drains 4 concurrent multi-thousand-file worktree cleanups with zero orphans on flushPendingDrains()", async (t) => {
		const tmp = await makeTempDir("leaf-i5268-concurrent-");
		t.after(async () => {
			await GitWorktreeDriver.flushPendingDrains();
			fs.rmSync(tmp, { recursive: true, force: true });
		});

		const outside = path.join(tmp, "outside-shared");
		await fsp.mkdir(path.join(outside, "assets"), { recursive: true });
		await fsp.writeFile(path.join(outside, "precious.txt"), "external-intact\n");
		await fsp.writeFile(path.join(outside, "assets", "blob.bin"), "binary-payload\n");

		// 1. Recreating targetDir while deferDrain is in flight still resolves removed: true cleanly
		const reusableDir = path.join(tmp, "reusable-slot");
		await fsp.mkdir(path.join(reusableDir, "sub"), { recursive: true });
		await fsp.writeFile(path.join(reusableDir, "sub", "old.txt"), "old");
		const deferred = await atomicTrashRemoveDir(reusableDir, { deferDrain: true });
		assert.equal(fs.existsSync(reusableDir), false);
		await fsp.mkdir(reusableDir, { recursive: true });
		await fsp.writeFile(path.join(reusableDir, "fresh.txt"), "new-occupant");
		await deferred.drain!();
		assert.equal(deferred.removed, true);
		assert.equal(await fsp.readFile(path.join(reusableDir, "fresh.txt"), "utf8"), "new-occupant");

		// 2. 4 concurrent GitWorktreeDriver.cleanup calls on node_modules trees + external symlinks
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		await initGitRepo(repoDir);
		const driver = createWorktreeDriver("git", baseDir);
		const linkType = process.platform === "win32" ? "junction" : "dir";

		const handles = [];
		for (let i = 0; i < 4; i += 1) {
			const h = await driver.create({
				sourceDir: repoDir,
				id: `wt-fast-${i}`,
				branch: `leaf/wt-fast-${i}`,
				materializeNodeModules: false,
			});
			const nm = path.join(h.worktreeDir, "node_modules");
			for (let p = 0; p < 25; p += 1) {
				const pkgDir = path.join(nm, `pkg-${p}`, "dist");
				await fsp.mkdir(pkgDir, { recursive: true });
				for (let f = 0; f < 30; f += 1) {
					fs.writeFileSync(path.join(pkgDir, `file-${f}.js`), "export const ok = true;\n");
				}
			}
			await fsp.symlink(outside, path.join(nm, "pkg-0", "ext-dir"), linkType);
			await fsp.symlink(path.join(outside, "precious.txt"), path.join(nm, "pkg-1", "ext-file"));
			handles.push(h);
		}

		await Promise.all(
			handles.map((h) =>
				driver.cleanup(h, {
					deleteBranch: true,
					skipExecdSessionEvict: true,
				}),
			),
		);
		for (const h of handles) {
			assert.equal(fs.existsSync(h.worktreeDir), false, `${h.id} must be vacated before cleanup resolves`);
		}

		await GitWorktreeDriver.flushPendingDrains();
		assert.equal(GitWorktreeDriver.getPendingDrainCount(), 0);
		assert.deepEqual(await fsp.readdir(baseDir), [], "baseDir must have zero leftover .leaf-wt-trash-* dirs after flush");
		assert.equal(await fsp.readFile(path.join(outside, "precious.txt"), "utf8"), "external-intact\n");
		assert.equal(await fsp.readFile(path.join(outside, "assets", "blob.bin"), "utf8"), "binary-payload\n");
	});
});
