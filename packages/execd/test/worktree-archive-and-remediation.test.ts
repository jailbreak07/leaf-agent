import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { spawnGit } from "../src/worktree/archive-inspect.ts";
import { archiveWorktreeBeforeDelete, areLockfilesMatched, assertWithinWorktreeRoot, assertWithinWriteScope, atomicTrashRemoveDir, buildGitArgs, createWorktreeDriver, DEFAULT_ARCHIVE_RETENTION_MS, expireArchivedWorktreeRefs, GIT_WORKTREE_LOCK_FILENAME, inspectWorktreeForArchive, isSensitiveWorktreeEntry, isWithinWriteScope, listArchivedWorktrees, materializeWorktreeDependencies, probeCowBetweenDirs, pruneOrphanWorktrees, recoverStaleInitializingWorktreeLocks, resolveGitCommonDir, resolveRealPathWithMissingLeaf, resolveWorktreeBaseDir, restoreArchivedWorktree, unlinkSymlinksInWorktreeRoot, withGitWorktreeLock, WORKTREE_ARCHIVE_REF_PREFIX, WORKTREE_TRASH_PREFIX, type WorktreeArchiveResult, WriteScopeViolationError } from "../src/worktree/driver.ts";
import { isSubpath, normalizeWriteScopes } from "../src/worktree/scope.ts";
import { gitAsync, initGitRepo } from "./helpers/git.ts";
import { makeTempDirAsync as makeTempDir } from "./helpers/tmp.ts";

// --- Consolidated realpath missing leaf tests ---
const execFile = promisify(execFileCb);


describe("segment-by-segment symlink-safe resolveRealPathWithMissingLeaf", () => {
	it("(a) blocks <symlink-to-outside>/../outside-sibling escape instead of lexically collapsing to in-root sibling", async () => {
		const tmp = await makeTempDir("leaf-i3533-s1-a-");
		const wt = path.join(tmp, "wt");
		const outsideDeepSub = path.join(tmp, "outside", "deep", "sub");
		try {
			await fsp.mkdir(path.join(wt, "dir"), { recursive: true });
			await fsp.mkdir(outsideDeepSub, { recursive: true });
			const realOutsideDeep = fs.realpathSync(path.join(tmp, "outside", "deep"));

			// dir/link -> /outside/deep/sub (both absolute and relative symlink variants)
			await fsp.symlink(outsideDeepSub, path.join(wt, "dir", "link"));
			await fsp.symlink(
				path.relative(path.join(wt, "dir"), outsideDeepSub),
				path.join(wt, "dir", "rel-link"),
			);

			// Physical resolution of dir/link/../secret MUST be /outside/deep/secret (NOT wt/dir/secret)
			const resolvedAbsLink = resolveRealPathWithMissingLeaf(
				path.join(wt, "dir") + `${path.sep}link${path.sep}..${path.sep}secret`,
			);
			assert.equal(resolvedAbsLink, path.join(realOutsideDeep, "secret"));

			const resolvedRelLink = resolveRealPathWithMissingLeaf(
				path.join(wt, "dir") + `${path.sep}rel-link${path.sep}..${path.sep}secret`,
			);
			assert.equal(resolvedRelLink, path.join(realOutsideDeep, "secret"));

			// assertWithinWorktreeRoot and assertWithinWriteScope MUST fail closed
			for (const candidate of [
				"dir/link/../secret",
				"dir/link/../existing-or-missing/leaf.txt",
				"dir/rel-link/../secret",
				"dir/missing-first/../link/../secret",
			]) {
				assert.throws(
					() => assertWithinWorktreeRoot(wt, candidate),
					WriteScopeViolationError,
					`Expected assertWithinWorktreeRoot to reject "${candidate}"`,
				);
				assert.throws(
					() => assertWithinWriteScope(wt, candidate, ["."]),
					WriteScopeViolationError,
					`Expected assertWithinWriteScope to reject "${candidate}"`,
				);
				assert.equal(isWithinWriteScope(wt, candidate, ["."]), false);
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("(b) resolves <symlink-to-deep-inside>/../inside-sibling to true physical target and enforces narrow writeScope", async () => {
		const tmp = await makeTempDir("leaf-i3533-s1-b-");
		const wt = path.join(tmp, "wt");
		const deepTarget = path.join(wt, "packages", "core", "deep", "sub");
		try {
			await fsp.mkdir(path.join(wt, "shortcuts"), { recursive: true });
			await fsp.mkdir(deepTarget, { recursive: true });
			const realWt = fs.realpathSync(wt);

			// shortcuts/jump -> wt/packages/core/deep/sub
			await fsp.symlink(deepTarget, path.join(wt, "shortcuts", "jump"));
			await fsp.symlink(
				path.relative(path.join(wt, "shortcuts"), deepTarget),
				path.join(wt, "shortcuts", "rel-jump"),
			);

			const expectedPhysical = path.join(realWt, "packages", "core", "deep", "inside-sibling.ts");

			// Must resolve to wt/packages/core/deep/inside-sibling.ts (NOT wt/shortcuts/inside-sibling.ts!)
			assert.equal(
				assertWithinWorktreeRoot(wt, "shortcuts/jump/../inside-sibling.ts"),
				expectedPhysical,
			);
			assert.equal(
				assertWithinWorktreeRoot(wt, "shortcuts/rel-jump/../inside-sibling.ts"),
				expectedPhysical,
			);
			assert.equal(
				assertWithinWriteScope(wt, "shortcuts/jump/../inside-sibling.ts", ["packages/core"]),
				expectedPhysical,
			);

			// Conversely, if writeScope ONLY permits ["shortcuts"], jumping out to packages/core/deep MUST fail closed!
			assert.throws(
				() => assertWithinWriteScope(wt, "shortcuts/jump/../inside-sibling.ts", ["shortcuts"]),
				WriteScopeViolationError,
			);
			assert.equal(isWithinWriteScope(wt, "shortcuts/jump/../inside-sibling.ts", ["shortcuts"]), false);

			// And if an outside-root symlink points back deep inside wt, <outside-hop>/.. stays outside and is rejected,
			// while <inside-deep>/../inside-sibling resolves inside.
			const topEscapeFromRootLink = path.join(wt, "packages", "core", "deep", "back-to-root");
			await fsp.symlink(realWt, topEscapeFromRootLink);
			assert.throws(
				() => assertWithinWorktreeRoot(wt, "packages/core/deep/back-to-root/../outside-peer.txt"),
				WriteScopeViolationError,
			);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("(c) handles dangling symlinks followed by '..' or trailing leaf segments fail-closed", async () => {
		const tmp = await makeTempDir("leaf-i3533-s1-c-");
		const wt = path.join(tmp, "wt");
		const outside = path.join(tmp, "outside");
		try {
			await fsp.mkdir(path.join(wt, "allowed"), { recursive: true });
			await fsp.mkdir(path.join(wt, "restricted"), { recursive: true });
			await fsp.mkdir(outside, { recursive: true });
			const realWt = fs.realpathSync(wt);
			const realOutside = fs.realpathSync(outside);

			// 1. Dangling symlink pointing to non-existent directory outside wt, followed by '..' or leaf
			await fsp.symlink(path.join(outside, "missing-dir"), path.join(wt, "dangling-out"));
			assert.equal(
				resolveRealPathWithMissingLeaf(`${realWt}${path.sep}dangling-out${path.sep}..${path.sep}pwn.txt`),
				path.join(realOutside, "pwn.txt"),
			);
			assert.equal(
				resolveRealPathWithMissingLeaf(`${realWt}${path.sep}dangling-out${path.sep}nested${path.sep}leaf.txt`),
				path.join(realOutside, "missing-dir", "nested", "leaf.txt"),
			);
			assert.throws(
				() => assertWithinWorktreeRoot(wt, "dangling-out/../pwn.txt"),
				WriteScopeViolationError,
			);
			assert.throws(
				() => assertWithinWorktreeRoot(wt, "dangling-out/nested/leaf.txt"),
				WriteScopeViolationError,
			);

			// 2. Relative multi-segment dangling symlink inside allowed/ escaping into restricted/ via '..'
			await fsp.symlink("../restricted/nonexistent-sub", path.join(wt, "allowed", "dangling-cross"));
			const resolvedCross = assertWithinWorktreeRoot(wt, "allowed/dangling-cross/../target.txt");
			assert.equal(resolvedCross, path.join(realWt, "restricted", "target.txt"));
			assert.throws(
				() => assertWithinWriteScope(wt, "allowed/dangling-cross/../target.txt", ["allowed"]),
				WriteScopeViolationError,
			);
			assert.equal(
				assertWithinWriteScope(wt, "allowed/dangling-cross/../target.txt", ["restricted"]),
				path.join(realWt, "restricted", "target.txt"),
			);

			// 3. Dangling symlink strictly inside allowed/ followed by '..' or leaf segment succeeds within allowed/
			await fsp.symlink("missing-sub/deep", path.join(wt, "allowed", "dangling-in"));
			assert.equal(
				assertWithinWriteScope(wt, "allowed/dangling-in/../sibling.txt", ["allowed"]),
				path.join(realWt, "allowed", "missing-sub", "sibling.txt"),
			);
			assert.equal(
				assertWithinWriteScope(wt, "allowed/dangling-in/leaf.txt", ["allowed"]),
				path.join(realWt, "allowed", "missing-sub", "deep", "leaf.txt"),
			);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("(d) resolves chained symlinks up to hop cap and enforces ELOOP cycle protection", async () => {
		const tmp = await makeTempDir("leaf-i3533-s1-d-");
		const wt = path.join(tmp, "wt");
		const outside = path.join(tmp, "outside");
		try {
			await fsp.mkdir(path.join(wt, "real", "sub"), { recursive: true });
			await fsp.mkdir(outside, { recursive: true });
			const realWt = fs.realpathSync(wt);

			// Valid multi-hop chain (10 hops) resolving inside wt with trailing '..' + missing leaf
			let prevTarget = path.join(wt, "real", "sub");
			for (let i = 1; i <= 10; i += 1) {
				const linkPath = path.join(wt, `hop-${i}`);
				await fsp.symlink(prevTarget, linkPath);
				prevTarget = linkPath;
			}
			const resolvedChain = assertWithinWriteScope(wt, "hop-10/../ok-leaf.ts", ["real"]);
			assert.equal(resolvedChain, path.join(realWt, "real", "ok-leaf.ts"));

			// Direct 2-node and 3-node symlink cycles -> ELOOP -> WriteScopeViolationError
			await fsp.symlink("cycle-b", path.join(wt, "cycle-a"));
			await fsp.symlink("cycle-a", path.join(wt, "cycle-b"));
			assert.throws(
				() => resolveRealPathWithMissingLeaf(path.join(realWt, "cycle-a", "leaf.txt")),
				(err: unknown) => (err as NodeJS.ErrnoException).code === "ELOOP",
			);
			assert.throws(
				() => assertWithinWorktreeRoot(wt, "cycle-a/leaf.txt"),
				WriteScopeViolationError,
			);
			assert.throws(
				() => assertWithinWriteScope(wt, "cycle-a/../leaf.txt", ["."]),
				WriteScopeViolationError,
			);

			// Chain exceeding 40 hops (45 hops) -> ELOOP -> WriteScopeViolationError
			let deepChainTarget = path.join(wt, "real", "sub");
			for (let i = 1; i <= 45; i += 1) {
				const linkPath = path.join(wt, `long-hop-${i}`);
				await fsp.symlink(deepChainTarget, linkPath);
				deepChainTarget = linkPath;
			}
			assert.throws(
				() => resolveRealPathWithMissingLeaf(path.join(realWt, "long-hop-45", "leaf.txt")),
				(err: unknown) => (err as NodeJS.ErrnoException).code === "ELOOP",
			);
			assert.throws(
				() => assertWithinWorktreeRoot(wt, "long-hop-45/leaf.txt"),
				WriteScopeViolationError,
			);

			// Malformed cyclic writeScope entry fails closed with WriteScopeViolationError (never leaks raw ELOOP)
			assert.throws(
				() => assertWithinWriteScope(wt, "real/ok.ts", ["cycle-a"]),
				WriteScopeViolationError,
			);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("(e) resolves multi-level missing leaf paths (including '..' inside missing suffixes) and worktree driver writeScope normalization", async () => {
		const tmp = await makeTempDir("leaf-i3533-s1-e-");
		const wt = path.join(tmp, "wt");
		const outside = path.join(tmp, "outside");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		try {
			await fsp.mkdir(path.join(wt, "src", "existing"), { recursive: true });
			await fsp.mkdir(outside, { recursive: true });
			const realWt = fs.realpathSync(wt);

			// Multi-level missing leaf path inside valid root
			const multiMissing = assertWithinWriteScope(
				wt,
				"src/existing/a/b/c/d/new-module.ts",
				["src/existing"],
			);
			assert.equal(
				multiMissing,
				path.join(realWt, "src", "existing", "a", "b", "c", "d", "new-module.ts"),
			);

			// '..' strictly inside missing suffix normalizes cleanly without touching disk
			const missingWithDotDot = assertWithinWriteScope(
				wt,
				"src/existing/missing-1/missing-2/../missing-3/./leaf.ts",
				["src/existing"],
			);
			assert.equal(
				missingWithDotDot,
				path.join(realWt, "src", "existing", "missing-1", "missing-3", "leaf.ts"),
			);

			// '..' climbing out of missing suffix above allowed writeScope or worktreeRoot is blocked
			assert.throws(
				() =>
					assertWithinWriteScope(
						wt,
						"src/existing/missing-1/../../outside-scope/leaf.ts",
						["src/existing"],
					),
				WriteScopeViolationError,
			);
			assert.throws(
				() =>
					assertWithinWorktreeRoot(
						wt,
						"src/existing/missing-1/../../../../outside/pwn.ts",
					),
				WriteScopeViolationError,
			);

			// Null byte in direct resolveRealPathWithMissingLeaf or worktreeRoot fails closed
			assert.throws(
				() => resolveRealPathWithMissingLeaf(`${realWt}${path.sep}bad\0leaf.ts`),
				(err: unknown) => (err as NodeJS.ErrnoException).code === "EINVAL",
			);
			assert.throws(
				() => assertWithinWorktreeRoot(`${wt}\0evil`, "src/a.ts"),
				WriteScopeViolationError,
			);

			// normalizeWriteScopes inside GitWorktreeDriver.create MUST reject writeScope entries with <symlink-to-outside>/..
			await fsp.mkdir(repoDir, { recursive: true });
			await execFile("git", ["init", "-q", repoDir]);
			await execFile("git", ["-C", repoDir, "config", "user.email", "test@leaf.local"]);
			await execFile("git", ["-C", repoDir, "config", "user.name", "Leaf Test"]);
			await fsp.mkdir(path.join(repoDir, "dir"), { recursive: true });
			await fsp.symlink(path.join(outside, "deep"), path.join(repoDir, "dir", "out-link"));
			await execFile("git", ["-C", repoDir, "add", "."]);
			await execFile("git", ["-C", repoDir, "commit", "-q", "-m", "init with symlink"]);

			const driver = createWorktreeDriver("git", baseDir);
			await assert.rejects(
				() =>
					driver.create({
						sourceDir: repoDir,
						id: "wt-bad-scope",
						writeScope: ["dir/out-link/../secret"],
					}),
				WriteScopeViolationError,
			);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("(f) rejects regular-file-as-directory traversals (ENOTDIR) fail-closed across root, writeScope, normalizeWriteScopes, and baseDir", async () => {
		const tmp = await makeTempDir("leaf-i3533-s1-f-");
		const wt = path.join(tmp, "wt");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		try {
			await fsp.mkdir(path.join(wt, "src"), { recursive: true });
			await fsp.writeFile(path.join(wt, "package.json"), '{"name":"wt"}\n');
			await fsp.symlink("package.json", path.join(wt, "pkg-link"));
			await fsp.symlink("package.json/", path.join(wt, "pkg-slash-link"));
			const realWt = fs.realpathSync(wt);

			// Direct file leaf still resolves cleanly
			assert.equal(assertWithinWriteScope(wt, "package.json", ["."]), path.join(realWt, "package.json"));
			assert.equal(assertWithinWriteScope(wt, "package.json", ["package.json"]), path.join(realWt, "package.json"));

			// File-as-directory paths throw ENOTDIR in resolveRealPathWithMissingLeaf and WriteScopeViolationError in guards
			for (const badTarget of [
				"package.json/",
				"package.json/..",
				"package.json/.",
				"package.json/missing/leaf.ts",
				"pkg-link/",
				"pkg-link/..",
				"pkg-link/missing.ts",
				"pkg-slash-link",
			]) {
				assert.throws(
					() => resolveRealPathWithMissingLeaf(`${realWt}${path.sep}${badTarget}`),
					(err: unknown) => (err as NodeJS.ErrnoException).code === "ENOTDIR",
					`Expected ENOTDIR for "${badTarget}"`,
				);
				assert.throws(
					() => assertWithinWorktreeRoot(wt, badTarget),
					WriteScopeViolationError,
					`Expected WriteScopeViolationError from assertWithinWorktreeRoot for "${badTarget}"`,
				);
				assert.throws(
					() => assertWithinWriteScope(wt, badTarget, ["."]),
					WriteScopeViolationError,
					`Expected WriteScopeViolationError from assertWithinWriteScope for "${badTarget}"`,
				);
				assert.equal(isWithinWriteScope(wt, badTarget, ["."]), false);
			}

			// Malformed ENOTDIR writeScope entry fails closed with WriteScopeViolationError (never leaks raw ENOTDIR)
			assert.throws(
				() => assertWithinWriteScope(wt, "src/ok.ts", ["package.json/sub"]),
				WriteScopeViolationError,
			);

			// normalizeWriteScopes in driver.create converts ENOTDIR writeScope entries into WriteScopeViolationError
			await fsp.mkdir(repoDir, { recursive: true });
			await execFile("git", ["init", "-q", repoDir]);
			await execFile("git", ["-C", repoDir, "config", "user.email", "test@leaf.local"]);
			await execFile("git", ["-C", repoDir, "config", "user.name", "Leaf Test"]);
			await fsp.writeFile(path.join(repoDir, "package.json"), "{}\n");
			await execFile("git", ["-C", repoDir, "add", "."]);
			await execFile("git", ["-C", repoDir, "commit", "-q", "-m", "init with package.json"]);

			const driver = createWorktreeDriver("git", baseDir);
			await assert.rejects(
				() =>
					driver.create({
						sourceDir: repoDir,
						id: "wt-enotdir-scope",
						writeScope: ["package.json/missing"],
					}),
				WriteScopeViolationError,
			);

			// resolveValidatedWorktreeDir fails closed if target id pre-exists as a cyclic symlink in baseDir
			await fsp.mkdir(baseDir, { recursive: true });
			await fsp.symlink("wt-loop", path.join(baseDir, "wt-loop"));
			await assert.rejects(
				() =>
					driver.create({
						sourceDir: repoDir,
						id: "wt-loop",
					}),
				/Invalid worktree path/,
			);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

// --- Consolidated worktree cow archive tests ---
describe("Worktree CoW materialization, soft-archive, safe removal & git locking", () => {
	async function initRepo(repoDir: string, extra?: { lockfile?: "pnpm" | "npm" }): Promise<void> {
		const lockfile = extra?.lockfile === "pnpm"
			? { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" }
			: { "package-lock.json": '{"lockfileVersion":3}\n' };
		await initGitRepo(repoDir, {
			files: {
				".gitignore": "node_modules/\ndist/\n.env\n.env.local\n.env.production\n",
				"package.json": JSON.stringify({ name: "i3554-fixture", version: "1.0.0" }, null, 2),
				...lockfile,
				"src/hello.ts": "export const v = 1;\n",
				"node_modules/demo-pkg/index.js": "module.exports = 'demo';\n",
			},
			commitMessage: "initial commit",
		});
	}
	it("1. defaults baseDir to <dataDir>/worktrees or /var/tmp instead of sibling .leaf-worktrees and probes cross-dir CoW", async () => {
		const tmp = await makeTempDir("leaf-wt-basedir-");
		const repoDir = path.join(tmp, "repo");
		const dataDir = path.join(tmp, "data");
		try {
			await fsp.mkdir(repoDir, { recursive: true });
			await fsp.mkdir(dataDir, { recursive: true });

			// With sourceDir -> defaults to <dataDir>/worktrees (never sibling `.leaf-worktrees`)
			const dataDirBase = resolveWorktreeBaseDir({ LEAF_DATA_DIR: dataDir }, undefined, { sourceDir: repoDir, platform: "linux" });
			assert.equal(dataDirBase, path.join(dataDir, "worktrees"));
			assert.equal(fs.existsSync(path.join(tmp, ".leaf-worktrees")), false);

			const linuxName = process.getuid ? `leaf-worktrees-${process.getuid()}` : "leaf-worktrees";
			const linuxDefault = resolveWorktreeBaseDir({}, undefined, {
				platform: "linux",
				isDirWritable: (dir) => dir === "/var/tmp",
			});
			assert.equal(linuxDefault, path.join("/var/tmp", linuxName));
			const macDefault = resolveWorktreeBaseDir({}, undefined, {
				platform: "darwin",
				isDirWritable: (dir) => dir === "/var/tmp",
			});
			assert.equal(macDefault, path.join("/var/tmp", "leaf-worktrees"));
			// Read-only /var/tmp retains UID isolation under os.tmpdir()
			const roFallback = resolveWorktreeBaseDir({}, undefined, {
				platform: "linux",
				isDirWritable: () => false,
			});
			assert.equal(roFallback, path.join(os.tmpdir(), linuxName));

			// Explicit env overrides default
			const envBase = resolveWorktreeBaseDir({ LEAF_WORKTREE_BASE_DIR: path.join(tmp, "custom") }, undefined, {
				sourceDir: repoDir,
			});
			assert.equal(envBase, path.resolve(path.join(tmp, "custom")));

			// probeCowBetweenDirs uses `cp -c` on darwin and `cp --reflink=always` on linux
			const targetDir = path.join(tmp, "probe-dst");
			const calls: Array<{ file: string; args: readonly string[] }> = [];
			const macProbe = await probeCowBetweenDirs(repoDir, targetDir, {
				platform: "darwin",
				execFileFn: async (file, args) => {
					calls.push({ file, args });
					return { stdout: "", stderr: "" };
				},
			});
			assert.equal(macProbe.supported, true);
			assert.equal(macProbe.kind, "apfs");
			assert.equal(calls[0]!.file, "/bin/cp");
			assert.equal(calls[0]!.args[0], "-c");
			assert.equal(calls[0]!.args[1], "--");
			assert.ok(calls[0]!.args[2]!.startsWith(path.resolve(repoDir)));
			assert.ok(calls[0]!.args[3]!.startsWith(path.resolve(targetDir)));

			const linuxProbe = await probeCowBetweenDirs(repoDir, targetDir, {
				platform: "linux",
				execFileFn: async (file, args) => {
					calls.push({ file, args });
					return { stdout: "", stderr: "" };
				},
			});
			assert.equal(linuxProbe.supported, true);
			assert.equal(linuxProbe.kind, "reflink");
			assert.equal(calls[1]!.file, "cp");
			assert.equal(calls[1]!.args[0], "--reflink=always");
			assert.equal(calls[1]!.args[1], "--");

			// Windows always reports non-CoW cleanly
			const winProbe = await probeCowBetweenDirs(repoDir, targetDir, { platform: "win32" });
			assert.equal(winProbe.supported, false);
			assert.equal(winProbe.kind, "none");
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("2. keeps a local node_modules root, copies allowlisted .env only, and links packages with offline hint on non-CoW", async () => {
		const tmp = await makeTempDir("leaf-i3554-mat-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		try {
			await initRepo(repoDir, { lockfile: "pnpm" });
			await fsp.writeFile(path.join(repoDir, ".env"), "APP_MODE=dev\n");
			await fsp.writeFile(path.join(repoDir, ".env.local"), "LOCAL_FLAG=1\n");
			await fsp.writeFile(path.join(repoDir, ".env.production"), "PROD_SECRET=never-copy\n");
			await fsp.writeFile(path.join(repoDir, ".env.unignored"), "LOCAL_ONLY=1\n");
			await fsp.symlink(path.join(repoDir, ".env.production"), path.join(repoDir, ".env.test"));

			const repoConfigBefore = await fsp.readFile(path.join(repoDir, ".git", "config"), "utf8");
			const driver = createWorktreeDriver("git", baseDir);

			// (a) Non-CoW filesystem (e.g. ext4 / Windows NTFS): shallow dependencies, ignored .env copied, offline hint returned
			const nonCowHandle = await driver.create({
				sourceDir: repoDir,
				id: "wt-non-cow",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true, reason: "cow_unsupported" }),
			});
			assert.deepEqual(nonCowHandle.symlinkedDirs, []);
			assert.ok((await fsp.lstat(path.join(nonCowHandle.worktreeDir, "node_modules"))).isDirectory());
			assert.equal(nonCowHandle.materialization?.nodeModulesStrategy, "shallow");
			assert.equal(nonCowHandle.materialization?.offlineInstallHint, "pnpm install --offline --frozen-lockfile");
			assert.deepEqual(nonCowHandle.materialization?.envFilesCopied, [".env", ".env.local", ".env.production"]);
			assert.equal(await fsp.readFile(path.join(nonCowHandle.worktreeDir, ".env"), "utf8"), "APP_MODE=dev\n");
			assert.equal(await fsp.readFile(path.join(nonCowHandle.worktreeDir, ".env.production"), "utf8"), "PROD_SECRET=never-copy\n");
			assert.equal(fs.existsSync(path.join(nonCowHandle.worktreeDir, ".env.unignored")), false, "unignored .env files must not be copied as dirty untracked files");
			const cleanStatus = await execFile("git", ["-C", nonCowHandle.worktreeDir, "status", "--porcelain"]);
			assert.equal(cleanStatus.stdout, "", "worktree status must stay clean without mutating git config");
			const sourceStatus = await execFile("git", ["-C", repoDir, "status", "--porcelain"]);
			assert.match(sourceStatus.stdout, /\.env\.unignored/);
			assert.equal(await fsp.readFile(path.join(repoDir, ".git", "config"), "utf8"), repoConfigBefore, "shared .git/config must remain untouched");
			assert.equal(fs.existsSync(path.join(nonCowHandle.worktreeDir, ".env.test")), false, "symlinked .env must not be copied");

			// (b) CoW-capable Linux (Btrfs/XFS): runs `cp -a --reflink=always --` for lockfile-matched node_modules
			const linuxCpCalls: Array<readonly string[]> = [];
			const reflinkHandle = await driver.create({
				sourceDir: repoDir,
				id: "wt-linux-cow",
				probeCow: async () => ({ supported: true, kind: "reflink", sameDevice: true }),
				cowExecFileFn: async (_file, args) => {
					linuxCpCalls.push(args);
					const ddIdx = args.indexOf("--");
					assert.ok(ddIdx >= 0, "cp args must include -- guard");
					await fsp.cp(args[ddIdx + 1]!, args[ddIdx + 2]!, { recursive: true });
					return { stdout: "", stderr: "" };
				},
			});
			assert.deepEqual(reflinkHandle.symlinkedDirs, []);
			assert.equal(reflinkHandle.materialization?.nodeModulesStrategy, "cow_reflink");
			assert.equal(linuxCpCalls.length, 1);
			assert.deepEqual(linuxCpCalls[0]!.slice(0, 3), ["-a", "--reflink=always", "--"]);
			const clonedNmStat = await fsp.lstat(path.join(reflinkHandle.worktreeDir, "node_modules"));
			assert.equal(clonedNmStat.isDirectory(), true);
			assert.equal(clonedNmStat.isSymbolicLink(), false);

			// (c) CoW-capable macOS (APFS): runs `cp -c -R -p --` for lockfile-matched node_modules
			await fsp.rm(path.join(nonCowHandle.worktreeDir, "node_modules"), { recursive: true });
			const macCpCalls: Array<readonly string[]> = [];
			const apfsRes = await materializeWorktreeDependencies({
				sourceDir: repoDir,
				worktreeDir: nonCowHandle.worktreeDir,
				probeCow: async () => ({ supported: true, kind: "apfs", sameDevice: true }),
				execFileFn: async (_file, args) => {
					macCpCalls.push(args);
					const ddIdx = args.indexOf("--");
					assert.ok(ddIdx >= 0, "cp args must include -- guard");
					await fsp.cp(args[ddIdx + 1]!, args[ddIdx + 2]!, { recursive: true });
					return { stdout: "", stderr: "" };
				},
			});
			assert.equal(apfsRes.nodeModulesStrategy, "cow_apfs");
			assert.deepEqual(macCpCalls[0]!.slice(0, 4), ["-c", "-R", "-p", "--"]);

			// (d) Lockfile mismatch: refuses CoW clone even on CoW-capable FS
			await fsp.writeFile(path.join(repoDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n# updated\n");
			await execFile("git", ["-C", repoDir, "add", "pnpm-lock.yaml"]);
			await execFile("git", ["-C", repoDir, "commit", "-q", "-m", "update lockfile"]);
			const mismatchHandle = await driver.create({
				sourceDir: repoDir,
				id: "wt-lock-mismatch",
				ref: "HEAD~1",
				probeCow: async () => ({ supported: true, kind: "reflink", sameDevice: true }),
			});
			assert.equal(mismatchHandle.materialization?.nodeModulesStrategy, "skipped_lockfile_mismatch");
			assert.equal(fs.existsSync(path.join(mismatchHandle.worktreeDir, "node_modules")), false);
			const matchCheck = await areLockfilesMatched(repoDir, mismatchHandle.worktreeDir);
			assert.equal(matchCheck.matched, false);
			assert.equal(matchCheck.mismatchedFile, "pnpm-lock.yaml");

			await driver.cleanup(nonCowHandle);
			await driver.cleanup(reflinkHandle);
			await driver.cleanup(mismatchHandle);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("3. unlinks symlinks/junctions before removal, uses atomic same-volume trash rename, and sets Windows core.longpaths", async () => {
		const tmp = await makeTempDir("leaf-i3554-saferm-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		const preciousOutside = path.join(tmp, "precious-main-node-modules");
		try {
			await initRepo(repoDir);
			await fsp.mkdir(preciousOutside, { recursive: true });
			await fsp.writeFile(path.join(preciousOutside, "keep.js"), "do-not-delete\n");

			// Verify hardened flags, Windows -c core.longpaths=true, --no-optional-locks, and zero safe.directory=*
			const winArgs = buildGitArgs(repoDir, ["worktree", "prune"], { platform: "win32" });
			assert.ok(winArgs.includes("gc.auto=0"));
			assert.ok(winArgs.includes("core.fsmonitor=false"));
			assert.ok(winArgs.includes("core.hooksPath=NUL"));
			assert.ok(winArgs.includes("core.longpaths=true"));
			assert.equal(winArgs.includes("safe.directory=*"), false);
			assert.deepEqual(winArgs.slice(-4), ["-C", repoDir, "worktree", "prune"]);

			const linuxArgs = buildGitArgs(repoDir, ["status"], { platform: "linux", noOptionalLocks: true });
			assert.ok(linuxArgs.includes("gc.auto=0"));
			assert.ok(linuxArgs.includes("core.fsmonitor=false"));
			assert.ok(linuxArgs.includes("core.hooksPath=/dev/null"));
			assert.ok(linuxArgs.includes("--no-optional-locks"));
			assert.equal(linuxArgs.includes("safe.directory=*"), false);
			assert.deepEqual(linuxArgs.slice(-3), ["-C", repoDir, "status"]);

			// Direct atomicTrashRemoveDir unlinks symlinks first and renames via `.leaf-wt-trash-<uuid>`
			const directDir = path.join(baseDir, "wt-direct-trash");
			await fsp.mkdir(path.join(directDir, "packages", "web"), { recursive: true });
			await fsp.symlink(preciousOutside, path.join(directDir, "node_modules"));
			await fsp.symlink(preciousOutside, path.join(directDir, "packages", "web", "node_modules"));

			const trashRes = await atomicTrashRemoveDir(directDir);
			assert.equal(trashRes.removed, true);
			assert.ok(trashRes.trashedPath && path.basename(trashRes.trashedPath).startsWith(WORKTREE_TRASH_PREFIX));
			assert.ok(trashRes.unlinkedSymlinks.includes("node_modules"));
			assert.ok(trashRes.unlinkedSymlinks.includes("packages/web/node_modules"));
			assert.equal(fs.existsSync(directDir), false);
			assert.equal(await fsp.readFile(path.join(preciousOutside, "keep.js"), "utf8"), "do-not-delete\n");

			// Same guarantee through GitWorktreeDriver.cleanup even if a symlink exists in worktree root
			const driver = createWorktreeDriver("git", baseDir);
			const handle = await driver.create({
				sourceDir: repoDir,
				id: "wt-with-manual-link",
				materializeNodeModules: false,
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});
			await fsp.symlink(preciousOutside, path.join(handle.worktreeDir, "node_modules"));
			await driver.cleanup(handle);
			assert.equal(fs.existsSync(handle.worktreeDir), false);
			assert.equal(await fsp.readFile(path.join(preciousOutside, "keep.js"), "utf8"), "do-not-delete\n");
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("4. mandatory 30-day soft-archive snapshots committed + modified + staged + untracked files and restores 100% in one call", async () => {
		const tmp = await makeTempDir("leaf-i3554-archive-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		const restoreDir = path.join(tmp, "restored-wt");
		try {
			await initRepo(repoDir);
			const driver = createWorktreeDriver("git", baseDir);
			const handle = await driver.create({
				sourceDir: repoDir,
				id: "worker-accidental-delete",
				branch: "leaf/worker-accidental-delete",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});

			// 1. Committed work ahead of main
			await fsp.writeFile(path.join(handle.worktreeDir, "src", "committed.ts"), "export const committed = true;\n");
			await execFile("git", ["-C", handle.worktreeDir, "add", "src/committed.ts"]);
			await execFile("git", ["-C", handle.worktreeDir, "commit", "-q", "-m", "worker feature commit"]);

			// 2. Uncommitted tracked modification
			await fsp.writeFile(path.join(handle.worktreeDir, "src", "hello.ts"), "export const v = 999;\n");

			// 3. Staged brand-new file
			await fsp.writeFile(path.join(handle.worktreeDir, "src", "staged.ts"), "export const staged = 'yes';\n");
			await execFile("git", ["-C", handle.worktreeDir, "add", "src/staged.ts"]);

			// 4. Untracked non-ignored source file
			await fsp.mkdir(path.join(handle.worktreeDir, "notes"), { recursive: true });
			await fsp.writeFile(path.join(handle.worktreeDir, "notes", "wip.md"), "# precious uncommitted notes\n");

			// 5. Ignored file (must NOT pollute archive)
			await fsp.mkdir(path.join(handle.worktreeDir, "dist"), { recursive: true });
			await fsp.writeFile(path.join(handle.worktreeDir, "dist", "bundle.js"), "ignored\n");

			// Accidentally destroy worktree AND force-delete its branch!
			const t0 = Date.UTC(2026, 11, 13, 6, 0, 0);
			let archiveRes: WorktreeArchiveResult | undefined;
			await driver.cleanup(handle, {
				deleteBranch: true,
				forceDeleteBranch: true,
				now: t0,
				onArchive: (res) => {
					archiveRes = res;
				},
			});

			assert.equal(fs.existsSync(handle.worktreeDir), false);
			assert.ok(archiveRes?.archived, "dirty/unmerged worktree MUST be soft-archived before deletion");
			assert.ok(archiveRes.archiveRef?.startsWith(`${WORKTREE_ARCHIVE_REF_PREFIX}worker-accidental-delete-`));
			assert.equal(archiveRes.metadata?.commitsAhead, 1);
			assert.equal(archiveRes.metadata?.untrackedCount, 1);
			assert.ok((archiveRes.metadata?.trackedChanges ?? 0) >= 2);

			// Restore 100% of committed + uncommitted files in ONE call
			const restored = await restoreArchivedWorktree(repoDir, archiveRes.archiveRef!, restoreDir);
			assert.equal(await fsp.readFile(path.join(restored.worktreeDir, "src", "committed.ts"), "utf8"), "export const committed = true;\n");
			assert.equal(await fsp.readFile(path.join(restored.worktreeDir, "src", "hello.ts"), "utf8"), "export const v = 999;\n");
			assert.equal(await fsp.readFile(path.join(restored.worktreeDir, "src", "staged.ts"), "utf8"), "export const staged = 'yes';\n");
			assert.equal(await fsp.readFile(path.join(restored.worktreeDir, "notes", "wip.md"), "utf8"), "# precious uncommitted notes\n");
			assert.equal(fs.existsSync(path.join(restored.worktreeDir, "dist", "bundle.js")), false, "ignored files must not be archived");

			// Original worker commit history is preserved in HEAD^
			const { stdout: logOut } = await execFile("git", ["-C", restored.worktreeDir, "log", "-n", "2", "--format=%s"]);
			assert.match(logOut, /worker feature commit/);
			assert.equal(restored.metadata?.branch, "leaf/worker-accidental-delete");

			// Clean worktree with 0 commits ahead and 0 dirty files does NOT create an archive ref
			const cleanHandle = await driver.create({
				sourceDir: repoDir,
				id: "wt-clean",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});
			let cleanArchiveRes: WorktreeArchiveResult | undefined;
			await driver.cleanup(cleanHandle, { onArchive: (r) => { cleanArchiveRes = r; } });
			assert.equal(cleanArchiveRes?.archived, false);
			assert.equal(cleanArchiveRes?.reason, "clean");

			// 30-day archive ref expiry helper: keeps at day 29, expires after day 30
			const keptRes = await expireArchivedWorktreeRefs(repoDir, {
				now: t0 + DEFAULT_ARCHIVE_RETENTION_MS - 60_000,
			});
			assert.equal(keptRes.expired.length, 0);
			assert.equal(keptRes.kept.length, 1);

			const expiredRes = await expireArchivedWorktreeRefs(repoDir, {
				now: t0 + DEFAULT_ARCHIVE_RETENTION_MS + 1_000,
			});
			assert.deepEqual(expiredRes.expired, [archiveRes.archiveRef!]);
			assert.equal((await listArchivedWorktrees(repoDir)).length, 0);

			// Clean up restored worktree
			await driver.cleanup(restored.worktreeDir, { skipArchive: true });
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("preserves global and repo gitignore rules without mutating .git/config when materializing .env files", async () => {
		const tmp = await makeTempDir("leaf-env-global-ignore-");
		const origHome = process.env.HOME;
		const origXdg = process.env.XDG_CONFIG_HOME;
		const origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
		try {
			const fakeHome = path.join(tmp, "home");
			const xdgGitDir = path.join(fakeHome, ".config", "git");
			await fsp.mkdir(xdgGitDir, { recursive: true });
			await fsp.writeFile(
				path.join(xdgGitDir, "ignore"),
				".DS_Store\n*.my-global-ignore\n.env.global\n",
				"utf8",
			);

			process.env.HOME = fakeHome;
			delete process.env.XDG_CONFIG_HOME;
			delete process.env.GIT_CONFIG_GLOBAL;

			const repoDir = path.join(tmp, "repo");
			const baseDir = path.join(tmp, "worktrees");
			await initRepo(repoDir);
			await fsp.writeFile(path.join(repoDir, ".env"), "APP_MODE=dev\n");
			await fsp.writeFile(path.join(repoDir, ".env.global"), "GLOBAL_IGNORED=1\n");
			await fsp.writeFile(path.join(repoDir, ".env.unignored"), "NOT_IGNORED=1\n");

			const repoConfigPath = path.join(repoDir, ".git", "config");
			const repoExcludePath = path.join(repoDir, ".git", "info", "exclude");
			const configBefore = await fsp.readFile(repoConfigPath, "utf8");
			const excludeBefore = await fsp.readFile(repoExcludePath, "utf8");
			assert.doesNotMatch(configBefore, /worktreeConfig/i);

			const driver = createWorktreeDriver("git", baseDir);
			const handle = await driver.create({
				sourceDir: repoDir,
				id: "wt-global-ignore",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});

			// Ignored .env (repo .gitignore) and .env.global ($HOME/.config/git/ignore) are materialized; unignored .env.unignored is skipped.
			assert.deepEqual(handle.materialization?.envFilesCopied?.sort(), [".env", ".env.global"]);
			assert.equal(await fsp.readFile(path.join(handle.worktreeDir, ".env"), "utf8"), "APP_MODE=dev\n");
			assert.equal(await fsp.readFile(path.join(handle.worktreeDir, ".env.global"), "utf8"), "GLOBAL_IGNORED=1\n");
			assert.equal(fs.existsSync(path.join(handle.worktreeDir, ".env.unignored")), false);

			// Global ~/.config/git/ignore patterns remain active inside the linked worktree.
			await fsp.writeFile(path.join(handle.worktreeDir, ".DS_Store"), "finder\n");
			await fsp.writeFile(path.join(handle.worktreeDir, "notes.my-global-ignore"), "scratch\n");
			const userEnv = { ...process.env, HOME: fakeHome };
			delete userEnv.XDG_CONFIG_HOME;
			delete userEnv.GIT_CONFIG_GLOBAL;
			const wtStatus = await execFile("git", ["-C", handle.worktreeDir, "status", "--short"], { env: userEnv });
			assert.equal(wtStatus.stdout, "", "global ~/.config/git/ignore rules must remain effective in linked worktrees");

			// Shared .git/config and .git/info/exclude must be byte-for-byte unchanged, and no worktree config.worktree created.
			assert.equal(await fsp.readFile(repoConfigPath, "utf8"), configBefore);
			assert.equal(await fsp.readFile(repoExcludePath, "utf8"), excludeBefore);
			const wtGitDir = (await execFile("git", ["-C", handle.worktreeDir, "rev-parse", "--git-dir"], { env: userEnv })).stdout.trim();
			assert.equal(fs.existsSync(path.join(wtGitDir, "config.worktree")), false);
			assert.equal(fs.existsSync(path.join(wtGitDir, "info", "leaf-materialized-exclude")), false);

			await driver.cleanup(handle.worktreeDir, { skipArchive: true });
			assert.equal(await fsp.readFile(repoConfigPath, "utf8"), configBefore);

			// Also verify explicit user ~/.gitconfig core.excludesFile (~/.gitignore_global) is preserved and honored.
			const userGlobalIgnore = path.join(fakeHome, ".gitignore_global");
			await fsp.writeFile(userGlobalIgnore, "*.user-global-ignore\n.env.user-global\n", "utf8");
			await fsp.writeFile(
				path.join(fakeHome, ".gitconfig"),
				`[core]\n\texcludesFile = ${userGlobalIgnore}\n`,
				"utf8",
			);
			await fsp.writeFile(path.join(repoDir, ".env.user-global"), "USER_GLOBAL=1\n");

			const handle2 = await driver.create({
				sourceDir: repoDir,
				id: "wt-user-excludesfile",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});
			assert.deepEqual(handle2.materialization?.envFilesCopied?.sort(), [".env", ".env.user-global"]);
			await fsp.writeFile(path.join(handle2.worktreeDir, "editor.user-global-ignore"), "swap\n");
			const wt2Status = await execFile("git", ["-C", handle2.worktreeDir, "status", "--short"], { env: userEnv });
			assert.equal(wt2Status.stdout, "", "user ~/.gitconfig core.excludesFile must remain effective in linked worktrees");
			assert.equal(await fsp.readFile(repoConfigPath, "utf8"), configBefore);
			await driver.cleanup(handle2.worktreeDir, { skipArchive: true });

			// Also verify repo-level core.excludesFile is preserved without being shadowed.
			const repoCustomIgnore = path.join(tmp, "repo-custom.ignore");
			await fsp.writeFile(repoCustomIgnore, "*.repo-custom-ignore\n", "utf8");
			await execFile("git", ["-C", repoDir, "config", "core.excludesFile", repoCustomIgnore], { env: userEnv });
			const configWithRepoExcludes = await fsp.readFile(repoConfigPath, "utf8");
			const handle3 = await driver.create({
				sourceDir: repoDir,
				id: "wt-repo-excludesfile",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});
			await fsp.writeFile(path.join(handle3.worktreeDir, "local.repo-custom-ignore"), "ignored\n");
			const wt3Status = await execFile("git", ["-C", handle3.worktreeDir, "status", "--short"], { env: userEnv });
			assert.equal(wt3Status.stdout, "", "repo-level core.excludesFile must remain effective in linked worktrees");
			assert.equal(await fsp.readFile(repoConfigPath, "utf8"), configWithRepoExcludes);
			await driver.cleanup(handle3.worktreeDir, { skipArchive: true });
		} finally {
			if (origHome === undefined) delete process.env.HOME;
			else process.env.HOME = origHome;
			if (origXdg === undefined) delete process.env.XDG_CONFIG_HOME;
			else process.env.XDG_CONFIG_HOME = origXdg;
			if (origGitConfigGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
			else process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("never stores local environment or sensitive key files in archive objects", async () => {
		const tmp = await makeTempDir("leaf-archive-sensitive-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		try {
			await initRepo(repoDir);
			await fsp.writeFile(path.join(repoDir, ".env"), "TRACKED_LOCAL=omit\n");
			await execFile("git", ["-C", repoDir, "add", "-f", ".env"]);
			await execFile("git", ["-C", repoDir, "commit", "-q", "-m", "add local config fixture"]);
			const driver = createWorktreeDriver("git", baseDir);
			const handle = await driver.create({ sourceDir: repoDir, id: "sensitive", probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }) });
			await fsp.writeFile(path.join(handle.worktreeDir, ".env.local"), "RUNTIME_SECRET=do-not-store\n");
			await fsp.writeFile(path.join(handle.worktreeDir, "private.pem"), "PRIVATE KEY MATERIAL\n");
			const archive = await archiveWorktreeBeforeDelete(handle.worktreeDir, { repoDir, worktreeName: "sensitive" });
			assert.equal(archive.archived, true);
			const tree = await execFile("git", ["-C", repoDir, "ls-tree", "-r", "--name-only", archive.commitSha!]);
			assert.doesNotMatch(tree.stdout, /\.env\.local|private\.pem/);
			await driver.cleanup(handle.worktreeDir, { skipArchive: true });
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("5. enforces untracked archive size cap and soft-archives dirty orphans during pruneOrphanWorktrees GC", async () => {
		const tmp = await makeTempDir("leaf-i3554-gc-archive-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		const restoreDir = path.join(tmp, "restored-from-gc");
		try {
			await initRepo(repoDir);
			const driver = createWorktreeDriver("git", baseDir);

			// Test untracked size cap directly
			const capHandle = await driver.create({
				sourceDir: repoDir,
				id: "wt-size-cap",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});
			await fsp.writeFile(path.join(capHandle.worktreeDir, "small.txt"), "ok\n");
			await fsp.writeFile(path.join(capHandle.worktreeDir, "huge.bin"), Buffer.alloc(4096, 0x41));
			const capArchive = await archiveWorktreeBeforeDelete(capHandle.worktreeDir, {
				repoDir,
				worktreeName: "wt-size-cap",
				maxUntrackedBytes: 512,
			});
			assert.equal(capArchive.archived, true);
			assert.equal(capArchive.metadata?.untrackedCount, 1);
			assert.equal(capArchive.metadata?.skippedOversizeCount, 1);
			await driver.cleanup(capHandle, { skipArchive: true });

			// Test orphan GC soft-archiving a dirty stale worktree before deletion
			const staleHandle = await driver.create({
				sourceDir: repoDir,
				id: "wt-gc-dirty",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});
			const lostFile = path.join(staleHandle.worktreeDir, "important-uncommitted.ts");
			await fsp.writeFile(lostFile, "export const rescued = 42;\n");

			const now = Date.now();
			const oldTime = new Date(now - 2 * 60 * 60 * 1000);
			for (const rel of [".", "src", "src/hello.ts", "important-uncommitted.ts", ".git", "package.json", "package-lock.json", ".gitignore"]) {
				await fsp.utimes(path.join(staleHandle.worktreeDir, rel), oldTime, oldTime).catch(() => {});
			}
			const dotGit = await fsp.readFile(path.join(staleHandle.worktreeDir, ".git"), "utf8");
			const gitDir = path.resolve(staleHandle.worktreeDir, dotGit.match(/^gitdir:\s*(.+)$/m)![1]!.trim());
			for (const rel of ["HEAD", "index"]) {
				await fsp.utimes(path.join(gitDir, rel), oldTime, oldTime).catch(() => {});
			}

			const gcReport = await pruneOrphanWorktrees({
				baseDir,
				gracePeriodMs: 30 * 60 * 1000,
				kernelSockPath: null,
				activeWorktrees: [],
				now,
			});
			assert.equal(gcReport.pruned.length, 1);
			assert.equal(gcReport.archived.length, 1, "orphan GC must soft-archive dirty worktree before removal");
			assert.equal(fs.existsSync(staleHandle.worktreeDir), false);

			const restored = await restoreArchivedWorktree(repoDir, gcReport.archived[0]!.archiveRef, restoreDir);
			assert.equal(await fsp.readFile(path.join(restored.worktreeDir, "important-uncommitted.ts"), "utf8"), "export const rescued = 42;\n");
			await driver.cleanup(restored.worktreeDir, { skipArchive: true });
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("6. serializes gitCommonDir advisory lock, evicts dead-PID locks, and unlocks crashed initializing locks", async () => {
		const tmp = await makeTempDir("leaf-i3554-lock-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		try {
			await initRepo(repoDir);
			const commonDir = await resolveGitCommonDir(repoDir);
			assert.ok(commonDir);

			// (a) Mutual exclusion across concurrent lock holders
			let inFlight = 0;
			let maxInFlight = 0;
			await Promise.all(
				Array.from({ length: 4 }, (_, idx) =>
					withGitWorktreeLock(repoDir, `test-op-${idx}`, async () => {
						inFlight += 1;
						maxInFlight = Math.max(maxInFlight, inFlight);
						await new Promise((r) => setTimeout(r, 25));
						inFlight -= 1;
					}),
				),
			);
			assert.equal(maxInFlight, 1, "gitCommonDir advisory lock must strictly serialize operations");
			assert.equal(fs.existsSync(path.join(commonDir, GIT_WORKTREE_LOCK_FILENAME)), false);

			// (b) Evicts stale lock left behind by a dead PID on same host
			const lockFile = path.join(commonDir, GIT_WORKTREE_LOCK_FILENAME);
			await fsp.writeFile(
				lockFile,
				JSON.stringify({ pid: 999999, host: os.hostname(), token: "dead", op: "crashed", createdAt: Date.now() }),
			);
			let enteredAfterEvict = false;
			await withGitWorktreeLock(repoDir, "after-dead-pid", async () => {
				enteredAfterEvict = true;
			});
			assert.equal(enteredAfterEvict, true);

			// (c) Auto-detects & unlocks crashed `initializing` worktree locks while preserving manual locks
			const crashedAdminDir = path.join(commonDir, "worktrees", "wt-crashed-init");
			const manualAdminDir = path.join(commonDir, "worktrees", "wt-manual-lock");
			await fsp.mkdir(crashedAdminDir, { recursive: true });
			await fsp.mkdir(manualAdminDir, { recursive: true });
			const crashedLock = path.join(crashedAdminDir, "locked");
			const manualLock = path.join(manualAdminDir, "locked");
			await fsp.writeFile(crashedLock, "initializing\n");
			await fsp.writeFile(manualLock, "pinned by operator\n");
			const staleDate = new Date(Date.now() - 120_000);
			await fsp.utimes(crashedLock, staleDate, staleDate);
			await fsp.utimes(manualLock, staleDate, staleDate);

			const recovered = await recoverStaleInitializingWorktreeLocks(commonDir, { staleMs: 30_000 });
			assert.deepEqual(recovered.unlocked, ["wt-crashed-init"]);
			assert.deepEqual(recovered.preserved, ["wt-manual-lock"]);
			assert.equal(fs.existsSync(crashedLock), false, "stale initializing lock must be auto-unlocked");
			assert.equal(fs.existsSync(manualLock), true, "manual worktree lock must NEVER be removed");

			// (d) Concurrent GitWorktreeDriver.create calls succeed cleanly under advisory lock
			const driver = createWorktreeDriver("git", baseDir);
			const [h1, h2] = await Promise.all([
				driver.create({
					sourceDir: repoDir,
					id: "wt-concurrent-1",
					probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
				}),
				driver.create({
					sourceDir: repoDir,
					id: "wt-concurrent-2",
					probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
				}),
			]);
			assert.equal(fs.existsSync(h1.worktreeDir), true);
			assert.equal(fs.existsSync(h2.worktreeDir), true);
			await driver.cleanup(h1);
			await driver.cleanup(h2);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

// --- Consolidated d2 worktree remediation tests ---
describe("Domain 2 adversarial remediation ([D2-B1..B8] & [D2-NB1..NB7])", () => {
	async function initRepo(repoDir: string): Promise<void> {
		await initGitRepo(repoDir, {
			files: {
				".gitignore": "node_modules/\nignored-dir/\n.env\n.env.production\n",
				"src/app.ts": "export const v = 1;\n",
				"node_modules/pkg/index.js": "module.exports = 1;\n",
			},
		});
	}
	it("[D2-B2 & D2-NB7] inspectWorktreeForArchive fails closed on broken .git and scrubs inherited GIT_DIR/GIT_WORK_TREE", async () => {
		const tmp = await makeTempDir("leaf-d2-b2-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		const decoyRepo = path.join(tmp, "decoy");
		try {
			await initRepo(repoDir);
			await initRepo(decoyRepo);

			// Corrupt `.git` pointer -> MUST throw (never return clean or not_git_worktree!)
			const brokenWt = path.join(baseDir, "wt-corrupt-git");
			await fsp.mkdir(brokenWt, { recursive: true });
			await fsp.writeFile(path.join(brokenWt, ".git"), "gitdir: /nonexistent/corrupt/path\n");
			await fsp.writeFile(path.join(brokenWt, "important.txt"), "do not delete\n");

			await assert.rejects(
				() => inspectWorktreeForArchive(brokenWt),
				/Fail-closed|common-dir/i,
			);
			const driver = createWorktreeDriver("git", baseDir);
			await assert.rejects(() => driver.cleanup(brokenWt));
			assert.equal(fs.existsSync(path.join(brokenWt, "important.txt")), true);

			// Corrupt index inside a valid worktree -> git status fails -> MUST throw fail-closed!
			const wt = await driver.create({
				sourceDir: repoDir,
				id: "wt-corrupt-index",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});
			const dotGit = await fsp.readFile(path.join(wt.worktreeDir, ".git"), "utf8");
			const adminDir = path.resolve(wt.worktreeDir, dotGit.match(/^gitdir:\s*(.+)$/m)![1]!.trim());
			await fsp.writeFile(path.join(adminDir, "index"), "CORRUPT_INDEX_BYTES");
			await assert.rejects(() => inspectWorktreeForArchive(wt.worktreeDir));
			await driver.cleanup(wt, { skipArchive: true });

			// Inherited GIT_DIR / GIT_WORK_TREE pointing at clean decoyRepo must NOT blind inspection of dirty worktree!
			const dirtyWt = await driver.create({
				sourceDir: repoDir,
				id: "wt-env-hijack",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});
			await fsp.writeFile(path.join(dirtyWt.worktreeDir, "new-untracked.ts"), "export const z = 9;\n");
			const prevGitDir = process.env.GIT_DIR;
			const prevGitWt = process.env.GIT_WORK_TREE;
			process.env.GIT_DIR = path.join(decoyRepo, ".git");
			process.env.GIT_WORK_TREE = decoyRepo;
			try {
				const insp = await inspectWorktreeForArchive(dirtyWt.worktreeDir, { repoDir });
				assert.equal(insp.needsArchive, true);
				assert.ok(insp.untrackedWithinCap.includes("new-untracked.ts"));
			} finally {
				if (prevGitDir === undefined) delete process.env.GIT_DIR;
				else process.env.GIT_DIR = prevGitDir;
				if (prevGitWt === undefined) delete process.env.GIT_WORK_TREE;
				else process.env.GIT_WORK_TREE = prevGitWt;
			}
			await driver.cleanup(dirtyWt, { skipArchive: true });
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("Git cleanup refuses a lost .git pointer, while a missing checkout remains removable", async t => {
		const root = await makeTempDir("leaf-lost-pointer-");
		t.after(() => fsp.rm(root, { recursive: true, force: true }));
		const sourceDir = path.join(root, "repo");
		const base = path.join(root, "worktrees");
		await initRepo(sourceDir);
		const driver = createWorktreeDriver("git", base);
		const wt = await driver.create({ sourceDir, id: "lost", branch: "leaf/lost" });
		const precious = path.join(wt.worktreeDir, "draft");
		await fsp.writeFile(precious, "keep");
		await gitAsync(wt.worktreeDir, ["add", "draft"]);
		const admin = await gitAsync(wt.worktreeDir, ["rev-parse", "--absolute-git-dir"]);
		await fsp.unlink(path.join(wt.worktreeDir, ".git"));
		for (const target of [wt, wt.worktreeDir]) {
			await assert.rejects(driver.cleanup(target, { deleteBranch: true }), /missing.*\.git/i);
			assert.equal(await fsp.readFile(precious, "utf8"), "keep");
			await gitAsync(sourceDir, ["rev-parse", "--verify", "refs/heads/leaf/lost"]);
		}
		const sibling = await driver.create({ sourceDir, id: "sibling", branch: "leaf/sibling" });
		const gc = await pruneOrphanWorktrees({
			baseDir: base, kernelSockPath: null, activeWorktrees: [], gracePeriodMs: 0,
		});
		assert.ok(gc.skippedUnsafe.includes(wt.worktreeDir));
		assert.ok(gc.pruned.includes(sibling.worktreeDir));
		assert.ok(gc.prunedBranches?.includes("leaf/sibling"));
		assert.equal(fs.existsSync(path.join(admin, "locked")), false);
		assert.equal(await fsp.readFile(precious, "utf8"), "keep");
		assert.ok(fs.existsSync(path.join(admin, "index")));
		await fsp.rm(wt.worktreeDir, { recursive: true });
		await driver.cleanup(wt, { deleteBranch: true });
		assert.equal(await gitAsync(sourceDir, ["branch", "--list", "leaf/lost"]), "");
	});

	it("archive keeps the exact AD and MM index as parent two after worktree removal", async t => {
		const root = await makeTempDir("leaf-index-");
		t.after(() => fsp.rm(root, { recursive: true, force: true }));
		const sourceDir = path.join(root, "repo");
		await initRepo(sourceDir);
		const driver = createWorktreeDriver("git", path.join(root, "worktrees"));
		const wt = await driver.create({ sourceDir, id: "split" });
		const dir = wt.worktreeDir;
		const head = await gitAsync(dir, ["rev-parse", "HEAD"]);
		await fsp.writeFile(path.join(dir, "gone"), "only staged");
		await fsp.writeFile(path.join(dir, "src/app.ts"), "staged");
		await gitAsync(dir, ["add", "gone", "src/app.ts"]);
		const indexTree = await gitAsync(dir, ["write-tree"]);
		await fsp.unlink(path.join(dir, "gone"));
		await fsp.writeFile(path.join(dir, "src/app.ts"), "working copy");
		assert.equal(await gitAsync(dir, ["status", "--porcelain"]), "AD gone\nMM src/app.ts");
		await driver.cleanup(wt);
		assert.equal(fs.existsSync(dir), false);
		const [entry] = await listArchivedWorktrees(sourceDir);
		assert.ok(entry);
		const { ref } = entry;
		const git = (...args: string[]) => gitAsync(sourceDir, args);
		assert.equal(await git("rev-parse", ref + "^1"), head);
		assert.equal(await git("rev-parse", ref + "^2^{tree}"), indexTree);
		assert.equal(await git("show", ref + "^2:gone"), "only staged");
		assert.equal(await git("show", ref + "^2:src/app.ts"), "staged");
		assert.equal(await git("show", ref + ":src/app.ts"), "working copy");
		assert.equal(await git("ls-tree", ref, "gone"), "");
	});

	it("[D2-B3] handles pathspec globs, force-staged ignored files, UA/DU/UU conflicts, sockets/FIFOs, nested subrepos, size-sorted cap & oversize fail-closed", async (t) => {
		const tmp = await makeTempDir("leaf-d2-b3-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		const restoreDir = path.join(tmp, "restored");
		const servers: net.Server[] = [];
		try {
			await initRepo(repoDir);
			const driver = createWorktreeDriver("git", baseDir);

			// Create a branch conflict setup (for UA / UU conflict states)
			await execFile("git", ["-C", repoDir, "checkout", "-q", "-b", "branch-other"]);
			await fsp.writeFile(path.join(repoDir, "src", "app.ts"), "export const v = 'other';\n");
			await fsp.writeFile(path.join(repoDir, "src", "conflict-added.ts"), "export const c = 'other';\n");
			await execFile("git", ["-C", repoDir, "add", "."]);
			await execFile("git", ["-C", repoDir, "commit", "-q", "-m", "other side"]);
			await execFile("git", ["-C", repoDir, "checkout", "-q", "-"]);
			await fsp.writeFile(path.join(repoDir, "src", "app.ts"), "export const v = 'main';\n");
			await fsp.writeFile(path.join(repoDir, "src", "conflict-added.ts"), "export const c = 'main';\n");
			await execFile("git", ["-C", repoDir, "add", "."]);
			await execFile("git", ["-C", repoDir, "commit", "-q", "-m", "main side"]);

			const wt = await driver.create({
				sourceDir: repoDir,
				id: "wt-corner-cases",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});

			// Trigger UU + AA merge conflicts (merge exits non-zero as expected)
			await execFile("git", ["-C", wt.worktreeDir, "merge", "branch-other"]).catch(() => {});

			const stages = await gitAsync(wt.worktreeDir, ["ls-files", "-u"]);
			assert.ok(stages);
			await assert.rejects(driver.cleanup(wt), /unmerged|write-tree/i);
			assert.equal(await gitAsync(wt.worktreeDir, ["ls-files", "-u"]), stages);
			// Mark the files resolved, retaining their marker text for the restore check.
			await gitAsync(wt.worktreeDir, ["add", "src"]);

			// Pathspec glob & magic-prefix filenames
			await fsp.writeFile(path.join(wt.worktreeDir, "foo[1].ts"), "export const bracket = 1;\n");
			await fsp.writeFile(path.join(wt.worktreeDir, ":notes.txt"), "colon magic\n");

			// Force-staged gitignored file (`A ` status)
			await fsp.mkdir(path.join(wt.worktreeDir, "ignored-dir"), { recursive: true });
			await fsp.writeFile(path.join(wt.worktreeDir, "ignored-dir", "forced.txt"), "force staged\n");
			await execFile("git", ["-C", wt.worktreeDir, "add", "-f", "ignored-dir/forced.txt"]);

			// Untracked nested unborn .git subrepo
			const subrepoDir = path.join(wt.worktreeDir, "nested-subrepo");
			await execFile("git", ["init", "-q", subrepoDir]);
			await fsp.writeFile(path.join(subrepoDir, "sub.ts"), "export const nested = true;\n");

			// Unix domain socket & FIFO (POSIX only)
			if (process.platform !== "win32") {
				// Bind at a short sibling, then move the live socket inode into the deep worktree.
				const sockPath = path.join(tmp, "live.sock");
				const srv = net.createServer();
				await new Promise<void>((resolve, reject) => {
					srv.once("error", reject);
					srv.listen(sockPath, resolve);
				});
				servers.push(srv);
				const liveSocket = path.join(wt.worktreeDir, "live.sock");
				await fsp.rename(sockPath, liveSocket);
				assert.ok((await fsp.lstat(liveSocket)).isSocket());
				await execFile("mkfifo", [path.join(wt.worktreeDir, "pipe.fifo")]).catch(() => {});
			}

			const archived = await archiveWorktreeBeforeDelete(wt.worktreeDir, {
				repoDir,
				worktreeName: "wt-corner-cases",
			});
			assert.equal(archived.archived, true);
			assert.ok(archived.archiveRef);

			const restored = await restoreArchivedWorktree(repoDir, archived.archiveRef!, restoreDir);
			assert.equal(fs.existsSync(path.join(restored.worktreeDir, "live.sock")), false);
			assert.equal(await fsp.readFile(path.join(restored.worktreeDir, "foo[1].ts"), "utf8"), "export const bracket = 1;\n");
			assert.equal(await fsp.readFile(path.join(restored.worktreeDir, ":notes.txt"), "utf8"), "colon magic\n");
			assert.equal(await fsp.readFile(path.join(restored.worktreeDir, "ignored-dir", "forced.txt"), "utf8"), "force staged\n");
			assert.equal(await fsp.readFile(path.join(restored.worktreeDir, "nested-subrepo", "sub.ts"), "utf8"), "export const nested = true;\n");
			assert.match(await fsp.readFile(path.join(restored.worktreeDir, "src", "conflict-added.ts"), "utf8"), /<<<<<<</);

			for (const srv of servers) await new Promise<void>((r) => srv.close(() => r()));
			servers.length = 0;
			await driver.cleanup(wt, { skipArchive: true });
			await driver.cleanup(restored.worktreeDir, { skipArchive: true });

			// Size-sorted cap: early large `a-huge.bin` must NEVER starve later tiny `z-small.ts`
			const wtCap = await driver.create({
				sourceDir: repoDir,
				id: "wt-cap-sort",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});
			await fsp.writeFile(path.join(wtCap.worktreeDir, "a-huge.bin"), Buffer.alloc(4096, 0x58));
			await fsp.writeFile(path.join(wtCap.worktreeDir, "z-small.ts"), "export const tiny = 1;\n");
			const capInsp = await inspectWorktreeForArchive(wtCap.worktreeDir, { repoDir, maxUntrackedBytes: 512 });
			assert.deepEqual(capInsp.untrackedWithinCap, ["z-small.ts"]);
			assert.deepEqual(capInsp.skippedOversizeFiles, ["a-huge.bin"]);

			// Cleanup MUST fail closed when oversize files were skipped (unless allowDeleteOversizeFiles: true)
			await assert.rejects(
				() => driver.cleanup(wtCap, { maxUntrackedBytes: 512 }),
				/oversize untracked file/i,
			);
			assert.equal(fs.existsSync(path.join(wtCap.worktreeDir, "a-huge.bin")), true);
			await driver.cleanup(wtCap, { maxUntrackedBytes: 512, allowDeleteOversizeFiles: true });
			assert.equal(fs.existsSync(wtCap.worktreeDir), false);

			// Only an oversize file (0 commits ahead, 0 tracked changes, 0 within-cap files): NEVER "clean"!
			const wtOnlyHuge = await driver.create({
				sourceDir: repoDir,
				id: "wt-only-huge",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});
			await fsp.writeFile(path.join(wtOnlyHuge.worktreeDir, "only-huge.bin"), Buffer.alloc(4096, 0x42));
			const onlyHugeRes = await archiveWorktreeBeforeDelete(wtOnlyHuge.worktreeDir, {
				repoDir,
				maxUntrackedBytes: 512,
			});
			assert.equal(onlyHugeRes.archived, false);
			assert.notEqual(onlyHugeRes.reason, "clean");
			assert.equal(onlyHugeRes.inspection.needsArchive, true);
			await assert.rejects(() => driver.cleanup(wtOnlyHuge, { maxUntrackedBytes: 512 }));
			assert.equal(fs.existsSync(path.join(wtOnlyHuge.worktreeDir, "only-huge.bin")), true);
			await driver.cleanup(wtOnlyHuge, { skipArchive: true });
		} finally {
			for (const srv of servers) await new Promise<void>((r) => srv.close(() => r()));
			await fsp.rm(tmp, { recursive: true, force: true });
		}
		void t;
	});

	it("[D2-B4 & D2-NB4] blocks dangling .env symlink external write and probes CoW without mutating sourceDir", async () => {
		const tmp = await makeTempDir("leaf-d2-b4-");
		const srcDir = path.join(tmp, "src");
		const wtDir = path.join(tmp, "wt");
		const outsideSecret = path.join(tmp, "outside-target.txt");
		try {
			await fsp.mkdir(srcDir, { recursive: true });
			await fsp.mkdir(wtDir, { recursive: true });
			await fsp.writeFile(path.join(srcDir, ".env"), "HOST_SECRET=topsecret\n");
			await fsp.writeFile(path.join(srcDir, "existing.txt"), "probe-me\n");
			await fsp.mkdir(path.join(srcDir, "node_modules"), { recursive: true });

			// Tracked dangling symlinks in worktree pointing outside!
			await fsp.symlink(outsideSecret, path.join(wtDir, ".env"));
			await fsp.symlink(path.join(tmp, "dangling-nm-target"), path.join(wtDir, "node_modules"));

			const mat = await materializeWorktreeDependencies({
				sourceDir: srcDir,
				worktreeDir: wtDir,
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});
			assert.equal(fs.existsSync(outsideSecret), false, "dangling .env symlink MUST NOT write outside worktree");
			assert.deepEqual(mat.envFilesCopied, []);
			assert.equal(mat.nodeModulesStrategy, "already_exists");

			// probeCowBetweenDirs prefers existing regular file without creating temp files in sourceDir
			const probedSources: string[] = [];
			await probeCowBetweenDirs(srcDir, wtDir, {
				platform: "linux",
				execFileFn: async (_file, args) => {
					probedSources.push(args[2]!);
					return { stdout: "", stderr: "" };
				},
			});
			assert.equal(probedSources[0], path.resolve(srcDir, "existing.txt"));
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("[D2-B5] recursively unlinks deep symlinks, validates sharedReadOnlyDirs, and safely sweeps leftover trash dirs", async () => {
		const tmp = await makeTempDir("leaf-d2-b5-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		const outside = path.join(tmp, "outside-precious");
		try {
			await initRepo(repoDir);
			await fsp.mkdir(outside, { recursive: true });
			await fsp.writeFile(path.join(outside, "keep.txt"), "untouched\n");

			// Deep symlinks at depth 3+ under src/, services/, and node_modules/
			const wtDir = path.join(baseDir, "wt-deep");
			await fsp.mkdir(path.join(wtDir, "src", "a", "b", "c"), { recursive: true });
			await fsp.mkdir(path.join(wtDir, "services", "api"), { recursive: true });
			await fsp.mkdir(path.join(wtDir, "node_modules", "pkg"), { recursive: true });
			await fsp.symlink(outside, path.join(wtDir, "src", "a", "b", "c", "link"));
			await fsp.symlink(outside, path.join(wtDir, "services", "api", "link"));
			await fsp.symlink(outside, path.join(wtDir, "node_modules", "pkg", "link"));

			const unlinked = await unlinkSymlinksInWorktreeRoot(wtDir);
			assert.ok(unlinked.includes("src/a/b/c/link"));
			assert.ok(unlinked.includes("services/api/link"));
			assert.ok(unlinked.includes("node_modules/pkg/link"));
			assert.equal(await fsp.readFile(path.join(outside, "keep.txt"), "utf8"), "untouched\n");

			// sharedReadOnlyDirs rejects traversal / absolute / .git entries
			const driver = createWorktreeDriver("git", baseDir);
			for (const bad of ["../escape", "/etc", ".git", "a/../../b"]) {
				await assert.rejects(
					() => driver.create({ sourceDir: repoDir, id: "wt-bad-shared", sharedReadOnlyDirs: [bad] }),
					/sharedReadOnlyDirs/i,
				);
			}

			// gc.ts leftover trash cleanup routes through atomicTrashRemoveDir (never follows symlinks)
			const trashDir = path.join(baseDir, `${WORKTREE_TRASH_PREFIX}leftover`);
			await fsp.mkdir(path.join(trashDir, "nested"), { recursive: true });
			await fsp.symlink(outside, path.join(trashDir, "nested", "ext-link"));
			const oldTime = new Date(Date.now() - 3_600_000);
			await fsp.utimes(trashDir, oldTime, oldTime);

			await pruneOrphanWorktrees({
				baseDir,
				gracePeriodMs: 60_000,
				kernelSockPath: null,
				activeWorktrees: ["wt-deep"],
				now: Date.now(),
			});
			assert.equal(fs.existsSync(trashDir), false);
			assert.equal(await fsp.readFile(path.join(outside, "keep.txt"), "utf8"), "untouched\n");
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("[D2-B6] withGitWorktreeLock heartbeat prevents live eviction, serializes eviction, fails closed on non-git dir, and preserves active initializing locks", async () => {
		const tmp = await makeTempDir("leaf-d2-b6-");
		const repoDir = path.join(tmp, "repo");
		const nonGitDir = path.join(tmp, "plain-dir");
		try {
			await initRepo(repoDir);
			await fsp.mkdir(nonGitDir, { recursive: true });
			const commonDir = await resolveGitCommonDir(repoDir);
			assert.ok(commonDir);

			// 1. Fail closed when resolveGitCommonDir returns null
			await assert.rejects(
				() => withGitWorktreeLock(nonGitDir, "test-fail-closed", async () => "bad"),
				/refusing unlocked/i,
			);

			// 2. Heartbeat keeps a live lock alive past staleMs!
			let overlap = false;
			let holderActive = false;
			const p1 = withGitWorktreeLock(
				repoDir,
				"slow-live-holder",
				async () => {
					holderActive = true;
					await new Promise((r) => setTimeout(r, 320));
					holderActive = false;
				},
				{ staleMs: 150, heartbeatMs: 40, timeoutMs: 2_000 },
			);
			await new Promise((r) => setTimeout(r, 30));
			const p2 = withGitWorktreeLock(
				repoDir,
				"waiter-must-not-evict",
				async () => {
					if (holderActive) overlap = true;
				},
				{ staleMs: 150, heartbeatMs: 40, timeoutMs: 2_000 },
			);
			await Promise.all([p1, p2]);
			assert.equal(overlap, false, "live holder with heartbeat must NEVER be evicted after staleMs");

			// 3. Concurrent waiters racing a dead-PID lock serialize cleanly via secondary eviction lock
			const lockFile = path.join(commonDir, GIT_WORKTREE_LOCK_FILENAME);
			await fsp.writeFile(
				lockFile,
				JSON.stringify({ pid: 999999, host: os.hostname(), token: "dead", op: "crashed", createdAt: Date.now() - 120_000 }),
			);
			let inFlight = 0;
			let maxInFlight = 0;
			await Promise.all(
				Array.from({ length: 6 }, (_, i) =>
					withGitWorktreeLock(repoDir, `racer-${i}`, async () => {
						inFlight += 1;
						maxInFlight = Math.max(maxInFlight, inFlight);
						await new Promise((r) => setTimeout(r, 25));
						inFlight -= 1;
					}),
				),
			);
			assert.equal(maxInFlight, 1, "racing waiters must never double-evict a newly acquired lock");

			// 4. Active `initializing` lock whose linked worktree has recent activity is preserved
			const activeAdmin = path.join(commonDir, "worktrees", "wt-active-init");
			const activeWtDir = path.join(tmp, "wt-active-init");
			await fsp.mkdir(activeAdmin, { recursive: true });
			await fsp.mkdir(activeWtDir, { recursive: true });
			await fsp.writeFile(path.join(activeAdmin, "gitdir"), `${path.join(activeWtDir, ".git")}\n`);
			const initLock = path.join(activeAdmin, "locked");
			await fsp.writeFile(initLock, "initializing\n");
			const oldDate = new Date(Date.now() - 120_000);
			await fsp.utimes(initLock, oldDate, oldDate);
			// activeWtDir has fresh mtime (checkout still writing files) -> MUST be preserved!
			const rec = await recoverStaleInitializingWorktreeLocks(commonDir, { staleMs: 30_000 });
			assert.ok(rec.preserved.includes("wt-active-init"));
			assert.equal(fs.existsSync(initLock), true);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("[D2-B8 & D2-NB1/NB3/NB5/NB6] hardens scope.ts, rejects leading-dash refs, uses CAS archive refs + expiresAtMs, and discovers sibling .leaf-worktrees in GC", async () => {
		const tmp = await makeTempDir("leaf-d2-b8-");
		const repoDir = path.join(tmp, "repo");
		const wtDir = path.join(tmp, "wt-scope");
		try {
			await initRepo(repoDir);
			await fsp.mkdir(wtDir, { recursive: true });

			// [D2-B8] Empty / absolute root globs MUST throw WriteScopeViolationError (never widen to ".")
			for (const badScope of ["", "   ", "/", "/*", "/**", "/etc/**"]) {
				assert.throws(() => normalizeWriteScopes(wtDir, [badScope]), WriteScopeViolationError);
			}

			// [D2-NB5] isSubpath allows `..hidden` files inside worktree root while rejecting `..` traversal
			const realWt = fs.realpathSync(wtDir);
			assert.equal(isSubpath(realWt, path.join(realWt, "..hidden")), true);
			assert.equal(isSubpath(realWt, path.resolve(realWt, "..", "escape")), false);
			assert.ok(assertWithinWriteScope(wtDir, "..hidden", ["."]).endsWith("..hidden"));

			// [D2-NB1] Reject leading '-' in branch, ref, and archiveRef
			const driver = createWorktreeDriver("git");
			await assert.rejects(() => driver.create({ sourceDir: repoDir, branch: "--evil" }), /leading '-'/i);
			await assert.rejects(() => driver.create({ sourceDir: repoDir, ref: "--upload-pack=x" }), /leading '-'/i);
			await assert.rejects(() => restoreArchivedWorktree(repoDir, "--bad-ref", path.join(tmp, "r")), /leading '-'/i);

			// [D2-NB3] Concurrent archiveWorktreeBeforeDelete at identical `now` uses CAS zero-OID without collision
			const h1 = await driver.create({
				sourceDir: repoDir,
				id: "wt-cas",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});
			await fsp.writeFile(path.join(h1.worktreeDir, "a.txt"), "v1\n");
			const t0 = Date.UTC(2026, 11, 13, 10, 0, 0);
			const [a1, a2] = await Promise.all([
				archiveWorktreeBeforeDelete(h1.worktreeDir, { repoDir, worktreeName: "wt-cas", now: t0, retentionMs: 5_000 }),
				archiveWorktreeBeforeDelete(h1.worktreeDir, { repoDir, worktreeName: "wt-cas", now: t0, retentionMs: 50_000 }),
			]);
			assert.equal(a1.archived, true);
			assert.equal(a2.archived, true);
			assert.notEqual(a1.archiveRef, a2.archiveRef, "zero-OID CAS must never overwrite an existing archive ref");

			// expireArchivedWorktreeRefs respects per-ref expiresAtMs (5s expires at +10s while 50s stays kept!)
			const exp = await expireArchivedWorktreeRefs(repoDir, { now: t0 + 10_000 });
			assert.deepEqual(exp.expired, [a1.archiveRef!]);
			assert.deepEqual(exp.kept, [a2.archiveRef!]);
			assert.equal((await listArchivedWorktrees(repoDir)).length, 1);

			// [D2-NB6] Orphan GC discovers sibling `.leaf-worktrees` via sourceDir AND expires old archive refs even when 0 orphans are pruned!
			const gcReport = await pruneOrphanWorktrees({
				sourceDir: repoDir,
				gracePeriodMs: 60 * 60 * 1000,
				kernelSockPath: null,
				activeWorktrees: [h1.worktreeDir],
				now: t0 + 100_000,
			});
			assert.equal(gcReport.pruned.length, 0);
			assert.ok(gcReport.skippedActive.includes(h1.worktreeDir), "GC must discover sibling .leaf-worktrees");
			assert.deepEqual(gcReport.expiredArchiveRefs, [a2.archiveRef!], "GC must expire archive refs even when 0 orphans pruned");

			await driver.cleanup(h1, { skipArchive: true });
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

// --- Consolidated d2 r2 worktree remediation tests ---
function splitNul(buf: Buffer): Buffer[] {
	const out: Buffer[] = [];
	let start = 0;
	for (let i = 0; i < buf.length; i += 1) {
		if (buf[i] === 0) {
			out.push(buf.subarray(start, i));
			start = i + 1;
		}
	}
	if (start < buf.length) out.push(buf.subarray(start));
	return out;
}

describe("Round-2 Domain 2 remediation ([D2-B1a/b], [D2-B3], [D2-B7], [NB-D2-1..2])", () => {
	async function initRepo(repoDir: string): Promise<string> {
		return initGitRepo(repoDir, {
			files: {
				".gitignore": "node_modules/\n.env\n.env.production\n",
				"src/app.ts": "export const v = 1;\n",
			},
		});
	}

	it("[D2-B1a] checks a standalone repository's commits against the external archive destination", async t => {
		const tmp = await makeTempDir("leaf-archive-external-");
		t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
		const repoDir = path.join(tmp, "repo");
		const copy = path.join(tmp, "standalone");
		const targetBranch = await initRepo(repoDir);
		await fsp.cp(repoDir, copy, { recursive: true });
		await gitAsync(repoDir, ["commit", "--allow-empty", "-qm", "advance target"]);
		const clean = await archiveWorktreeBeforeDelete(copy, { repoDir, targetBranch });
		assert.equal(clean.reason, "clean");

		await fsp.writeFile(path.join(copy, "src/app.ts"), "only in the standalone commit");
		await gitAsync(copy, ["commit", "-qam", "diverge from target"]);
		const result = await archiveWorktreeBeforeDelete(copy, { repoDir, targetBranch });
		assert.ok(result.archived && result.archiveRef);
		assert.equal(await gitAsync(repoDir, ["show", result.archiveRef + ":src/app.ts"]), "only in the standalone commit");
	});

	it("[D2-B1a] standalone repositories require an external archive destination even with no pending changes", async () => {
		const tmp = await makeTempDir("leaf-d2-r2-b1a-");
		const baseDir = path.join(tmp, "worktrees");
		try {
			const selfOnly = path.join(baseDir, "wt-self-clean-main");
			const defaultBranch = await initRepo(selfOnly);
			await assert.rejects(
				() => archiveWorktreeBeforeDelete(selfOnly, { targetBranch: defaultBranch }),
				/into itself|external source repository/i,
			);
			await assert.rejects(
				() => createWorktreeDriver("git", baseDir).cleanup(selfOnly, { targetBranch: defaultBranch }),
				/into itself|external source repository/i,
			);
			assert.equal(fs.existsSync(path.join(selfOnly, "src", "app.ts")), true);

			// Unborn standalone repo with NO external source repo -> self-archive guard MUST throw BEFORE clean short-circuit
			const unbornSelf = path.join(baseDir, "wt-unborn-self");
			await execFile("git", ["init", "-q", unbornSelf]);
			await assert.rejects(
				() => archiveWorktreeBeforeDelete(unbornSelf),
				/into itself|external source repository/i,
			);

			// Standalone worktree pointing to a missing/deleted external repoDir -> MUST throw fail-closed
			await assert.rejects(
				() => archiveWorktreeBeforeDelete(selfOnly, { repoDir: path.join(tmp, "missing-external-repo") }),
				/into itself|external source repository/i,
			);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("[D2-B1b] gc.ts does not swallow EACCES on lstat(.git) and preserves unreadable unarchived worktrees", async (t) => {
		if (process.platform === "win32" || process.getuid?.() === 0) {
			t.skip("POSIX non-root chmod 0o000 EACCES test");
			return;
		}
		const tmp = await makeTempDir("leaf-d2-r2-b1b-");
		const baseDir = path.join(tmp, "worktrees");
		const lockedWt = path.join(baseDir, "wt-eacces-000");
		try {
			await initRepo(lockedWt);
			const preciousFile = path.join(lockedWt, "precious-unarchived.txt");
			await fsp.writeFile(preciousFile, "MUST SURVIVE EACCES\n");

			const now = Date.now();
			const oldTime = new Date(now - 3 * 60 * 60 * 1000);
			await fsp.utimes(preciousFile, oldTime, oldTime);
			await fsp.utimes(lockedWt, oldTime, oldTime);
			await fsp.chmod(lockedWt, 0o000);

			const report = await pruneOrphanWorktrees({
				baseDir,
				gracePeriodMs: 60_000,
				kernelSockPath: null,
				activeWorktrees: [],
				now,
			});

			assert.equal(report.pruned.length, 0, "0o000 orphan worktree MUST NOT be pruned when lstat(.git) hits EACCES");
			assert.ok(
				report.skippedUnsafe.some((p) => path.basename(p) === "wt-eacces-000"),
				"unreadable worktree must be recorded in skippedUnsafe",
			);
			assert.ok(
				report.errors.some((e) => /EACCES|cannot lstat \.git/i.test(e.error)),
				`expected EACCES error in report.errors, got ${JSON.stringify(report.errors)}`,
			);

			await fsp.chmod(lockedWt, 0o700);
			assert.equal(await fsp.readFile(preciousFile, "utf8"), "MUST SURVIVE EACCES\n");
		} finally {
			await fsp.chmod(lockedWt, 0o700).catch(() => {});
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("[D2-B3] POSIX raw Buffer lstat archives both tracked and untracked non-UTF8 filenames without dropping or deleting them", async (t) => {
		if (process.platform === "win32") {
			t.skip("POSIX raw byte filename test");
			return;
		}
		const tmp = await makeTempDir("leaf-d2-r2-b3-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		try {
			await initRepo(repoDir);

			const trackedRawName = Buffer.concat([Buffer.from("tracked-"), Buffer.from([0x80, 0xfe]), Buffer.from(".txt")]);
			const untrackedRawName = Buffer.concat([Buffer.from("untracked-"), Buffer.from([0x80, 0xfe]), Buffer.from(".txt")]);
			const trackedInRepo = Buffer.concat([Buffer.from(`${repoDir}${path.sep}`), trackedRawName]);

			try {
				await fsp.writeFile(trackedInRepo, "initial tracked non-utf8\n");
			} catch (err) {
				const code = (err as NodeJS.ErrnoException)?.code;
				if (code === "EILSEQ" || code === "EINVAL") {
					t.skip(`Filesystem rejects non-UTF8 filenames (${code})`);
					return;
				}
				throw err;
			}

			await spawnGit(repoDir, ["add", "--pathspec-from-file=-", "--pathspec-file-nul"], {
				stdin: Buffer.concat([trackedRawName, Buffer.from([0])]),
			});
			await execFile("git", ["-C", repoDir, "commit", "-q", "-m", "add non-utf8 tracked file"]);

			const driver = createWorktreeDriver("git", baseDir);
			const wt = await driver.create({
				sourceDir: repoDir,
				id: "wt-non-utf8",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});

			// Modify tracked non-UTF8 file and create untracked non-UTF8 file
			const trackedInWt = Buffer.concat([Buffer.from(`${wt.worktreeDir}${path.sep}`), trackedRawName]);
			const untrackedInWt = Buffer.concat([Buffer.from(`${wt.worktreeDir}${path.sep}`), untrackedRawName]);
			await fsp.writeFile(trackedInWt, "MODIFIED tracked non-utf8\n");
			await fsp.writeFile(untrackedInWt, "NEW untracked non-utf8\n");

			const archived = await archiveWorktreeBeforeDelete(wt.worktreeDir, {
				repoDir,
				worktreeName: "wt-non-utf8",
			});
			assert.equal(archived.archived, true);
			assert.ok(archived.commitSha);

			// Verify both exact raw byte paths exist in the archived commit tree
			const { stdout: lsTreeBuf } = await spawnGit(repoDir, [
				"ls-tree",
				"-r",
				"-z",
				archived.commitSha!,
			]);
			const entries = splitNul(lsTreeBuf);
			const blobByRawPath = new Map<string, string>();
			for (const entry of entries) {
				const tabIdx = entry.indexOf(0x09);
				if (tabIdx < 0) continue;
				const meta = entry.subarray(0, tabIdx).toString("ascii").split(" ");
				const sha = meta[2]!;
				const rawPathHex = entry.subarray(tabIdx + 1).toString("hex");
				blobByRawPath.set(rawPathHex, sha);
			}

			const trackedBlobSha = blobByRawPath.get(trackedRawName.toString("hex"));
			const untrackedBlobSha = blobByRawPath.get(untrackedRawName.toString("hex"));
			assert.ok(trackedBlobSha, "tracked non-UTF8 file MUST remain present in archived commit tree (not force-removed)");
			assert.ok(untrackedBlobSha, "untracked non-UTF8 file MUST be present in archived commit tree (not dropped)");

			const { stdout: trackedContent } = await execFile("git", ["-C", repoDir, "cat-file", "blob", trackedBlobSha!]);
			const { stdout: untrackedContent } = await execFile("git", ["-C", repoDir, "cat-file", "blob", untrackedBlobSha!]);
			assert.equal(trackedContent, "MODIFIED tracked non-utf8\n");
			assert.equal(untrackedContent, "NEW untracked non-utf8\n");

			await driver.cleanup(wt, { skipArchive: true });

			// Untracked-only non-UTF8 file MUST NOT report clean
			const wtUntrackedOnly = await driver.create({
				sourceDir: repoDir,
				id: "wt-non-utf8-untracked-only",
				probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
			});
			const onlyUntrackedPath = Buffer.concat([Buffer.from(`${wtUntrackedOnly.worktreeDir}${path.sep}`), untrackedRawName]);
			await fsp.writeFile(onlyUntrackedPath, "only untracked\n");
			const insp = await inspectWorktreeForArchive(wtUntrackedOnly.worktreeDir, { repoDir });
			assert.equal(insp.needsArchive, true, "untracked non-UTF8 file must trigger archive");
			assert.equal(insp.untrackedWithinCap.length, 1);
			await driver.cleanup(wtUntrackedOnly, { skipArchive: true });
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("[D2-B7] distinguishes ordinary dotfiles from nested secrets", () => {
		const repoDir = path.resolve("repo");
		assert.equal(isSensitiveWorktreeEntry(path.join(repoDir, ".gitignore"), repoDir), false);
		assert.equal(isSensitiveWorktreeEntry(path.join(repoDir, ".github/workflows/ci.yml"), repoDir), false);
		assert.equal(isSensitiveWorktreeEntry(path.join(repoDir, "apps/sub/.env.production"), repoDir), true);
		assert.equal(isSensitiveWorktreeEntry(path.join(repoDir, "certs/server.key"), repoDir), true);
	});

	it("[NB-D2-1 & NB-D2-2] assertWithinWriteScope skips empty scope entries and linkSharedReadOnlyDir blocks tracked symlink escape", async () => {
		const tmp = await makeTempDir("leaf-d2-r2-nb-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		const outsideDir = path.join(tmp, "outside-host");
		const wtScopeDir = path.join(tmp, "wt-scope");
		try {
			await fsp.mkdir(path.join(wtScopeDir, "src"), { recursive: true });
			await fsp.mkdir(outsideDir, { recursive: true });

			// [NB-D2-1] Empty / whitespace-only writeScope entries MUST NOT resolve to realRoot
			assert.throws(() => assertWithinWriteScope(wtScopeDir, "secret.txt", [""]), WriteScopeViolationError);
			assert.throws(() => assertWithinWriteScope(wtScopeDir, "secret.txt", ["   ", "\t"]), WriteScopeViolationError);
			assert.equal(isWithinWriteScope(wtScopeDir, "secret.txt", [""]), false);
			assert.ok(assertWithinWriteScope(wtScopeDir, "src/ok.ts", ["", "   ", "src"]).endsWith(path.join("src", "ok.ts")));
			assert.throws(() => assertWithinWriteScope(wtScopeDir, "README.md", ["", "src"]), WriteScopeViolationError);

			// [NB-D2-2] Tracked intermediate symlink `apps -> outsideDir` in repo MUST NOT allow sharedReadOnlyDirs: ["apps/cache"] to create symlinks outside worktreeDir
			await initRepo(repoDir);
			await fsp.mkdir(path.join(outsideDir, "cache"), { recursive: true });
			await fsp.symlink(outsideDir, path.join(repoDir, "apps"));
			await execFile("git", ["-C", repoDir, "add", "apps"]);
			await execFile("git", ["-C", repoDir, "commit", "-q", "-m", "add tracked symlink apps"]);

			// Ensure outsideDir/shared-target does not exist before test
			const escapedLinkPath = path.join(outsideDir, "shared-target");
			assert.equal(fs.existsSync(escapedLinkPath), false);

			const gitDriver = createWorktreeDriver("git", baseDir);
			await assert.rejects(
				() =>
					gitDriver.create({
						sourceDir: repoDir,
						id: "wt-symlink-escape-git",
						sharedReadOnlyDirs: ["apps/shared-target"],
						probeCow: async () => ({ supported: false, kind: "none", sameDevice: true }),
					}),
				/escapes worktreeDir|outside worktreeDir/i,
			);
			assert.equal(fs.existsSync(escapedLinkPath), false, "symlink MUST NOT be created in outsideDir");
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});
