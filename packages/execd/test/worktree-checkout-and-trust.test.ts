import assert from "node:assert/strict";
import { execFile as execFileCb, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
	archiveWorktreeBeforeDelete,
	inspectWorktreeForArchive,
	removeArchivedWorktree,
	restoreArchivedWorktree,
} from "../src/worktree/archive.ts";
import { resolveWorktreeCheckedOutBranch } from "../src/worktree/branch-cleanup.ts";
import {
	createWorktreeDriver,
	GitWorktreeDriver,
	resolveWorktreeBaseCommitOid,
	validateCommitOidArg,
	verifyWorktreeHeadOid,
} from "../src/worktree/driver.ts";
import { pruneOrphanWorktrees } from "../src/worktree/gc.ts";
import {
	buildCleanGitEnv,
	resolveGitWorktreeSourceRepo,
} from "../src/worktree/git-lock.ts";
import { ensureGroupWritableWorktree } from "../src/worktree/permissions.ts";
import { handleWorktreeArchiveRemoveRpc } from "../src/worktree/rpc.ts";
import { gitAsync as git, initGitRepo } from "./helpers/git.ts";
import { makeTempDir, makeTempDirAsync, rmTempDir } from "./helpers/tmp.ts";

const execFile = promisify(execFileCb);
const posix = { skip: process.platform === "win32" && "uses a POSIX Git shim" };

async function initOidRepo(repoDir: string, initialContent = "export const version = 1;\n"): Promise<string> {
	await initGitRepo(repoDir, { branch: "main", files: { "src/app.ts": initialContent }, commitMessage: "initial" });
	return git(repoDir, ["rev-parse", "HEAD"]);
}

function trustFixture(t: TestContext) {
	const root = fs.realpathSync(makeTempDir("leaf-trust-"));
	t.after(() => rmTempDir(root));
	const sourceDir = path.join(root, "repo");
	const baseDir = path.join(root, ".leaf-worktrees");
	fs.mkdirSync(sourceDir);
	fs.mkdirSync(baseDir);
	const gitSyncRepo = (...args: string[]) => execFileSync("git", ["-C", sourceDir, ...args], {
		encoding: "utf8",
		env: buildCleanGitEnv(),
	}).trim();
	gitSyncRepo("init", "-q", "-b", "main");
	gitSyncRepo("config", "user.name", "Test");
	gitSyncRepo("config", "user.email", "test@leaf.local");
	fs.writeFileSync(path.join(sourceDir, "tracked"), "original");
	fs.writeFileSync(path.join(sourceDir, ".gitattributes"), "tracked filter=conditional\n");
	gitSyncRepo("add", ".");
	gitSyncRepo("commit", "-qm", "initial");
	const create = (id: string) => createWorktreeDriver("git", baseDir).create({ sourceDir, id, branch: `leaf/${id}` });
	const gc = () => pruneOrphanWorktrees({ baseDir, gracePeriodMs: 0, kernelSockPath: null, activeWorktrees: [] });
	const remove = (worktreePath: string) => handleWorktreeArchiveRemoveRpc({
		rawParams: { actorId: path.basename(worktreePath), worktreePath, baseRepo: sourceDir },
		env: { LEAF_WORKTREE_BASE_DIR: baseDir },
		forbiddenWorktreeRoots: [],
		getActiveWorkDirs: () => [],
		log: () => {},
	});
	return { root, baseDir, sourceDir, git: gitSyncRepo, create, gc, remove };
}

async function checkoutFixture(t: TestContext) {
	const root = fs.realpathSync(await makeTempDirAsync("leaf-checkout-"));
	const sourceDir = path.join(root, "repo");
	const baseDir = path.join(root, "trees");
	const gate = path.join(root, "release");
	const originalPath = process.env.PATH!;
	t.after(async () => {
		process.env.PATH = originalPath;
		await fsp.rm(root, { recursive: true, force: true });
	});
	const gitSyncRepo = (...args: string[]) => execFileSync("git", ["-C", sourceDir, ...args], { encoding: "utf8" }).trim();
	await fsp.mkdir(sourceDir);
	gitSyncRepo("init", "-q");
	await fsp.writeFile(path.join(sourceDir, "tracked"), "content");
	gitSyncRepo("add", ".");
	gitSyncRepo("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "init");
	await fsp.writeFile(path.join(root, "git"), `#!/bin/sh
root=$(dirname "$0")
case " $* " in
  *" read-tree --reset -u "*)
    touch "$root/ready-$$"
    while [ ! -f "$root/release" ]; do sleep 0.05; done
    if grep -q fail "$root/release"; then echo checkout-failed >&2; exit 1; fi ;;
esac
PATH="\${PATH#*:}" exec git "$@"
`, { mode: 0o755 });
	process.env.PATH = root + path.delimiter + originalPath;
	async function waitForCheckouts(n: number) {
		const deadline = Date.now() + 15_000;
		while ((await fsp.readdir(root)).filter((name) => name.startsWith("ready-")).length < n) {
			assert.ok(Date.now() < deadline, `expected ${n} simultaneous read-tree processes`);
			await delay(25);
		}
	}
	return { sourceDir, baseDir, gate, git: gitSyncRepo, waitForCheckouts, driver: new GitWorktreeDriver(baseDir) };
}

describe("worktree base OID validation and HEAD verification", () => {
	it("creates two sequential worktrees at the exact same baseOid even when source repo advances in between", async () => {
		const tmp = await makeTempDirAsync("leaf-wt-same-base-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		try {
			const commit1 = await initOidRepo(repoDir, "export const version = 1;\n");
			assert.match(commit1, /^[0-9a-f]{40}$/);

			const driver = createWorktreeDriver("git", baseDir);
			const wt1 = await driver.create({
				sourceDir: repoDir,
				id: "w-1",
				branch: "leaf/w-1",
				ref: commit1,
				requireExactCommitOid: true,
			});

			await fsp.writeFile(path.join(repoDir, "src", "app.ts"), "export const version = 2;\n");
			await git(repoDir, ["add", "."]);
			await git(repoDir, ["commit", "-q", "-m", "second commit"]);
			const commit2 = await git(repoDir, ["rev-parse", "HEAD"]);
			assert.notEqual(commit2, commit1);
			await fsp.writeFile(path.join(repoDir, "src", "app.ts"), "export const version = 999;\n");

			const wt2 = await driver.create({
				sourceDir: repoDir,
				id: "w-2",
				branch: "leaf/w-2",
				ref: commit1.toUpperCase(),
				requireExactCommitOid: true,
			});

			assert.equal(wt1.baseOid, commit1);
			assert.equal(wt2.baseOid, commit1);
			assert.equal(await git(wt1.worktreeDir, ["rev-parse", "HEAD"]), commit1);
			assert.equal(await git(wt2.worktreeDir, ["rev-parse", "HEAD"]), commit1);
			assert.equal(await fsp.readFile(path.join(wt1.worktreeDir, "src", "app.ts"), "utf8"), "export const version = 1;\n");
			assert.equal(await fsp.readFile(path.join(wt2.worktreeDir, "src", "app.ts"), "utf8"), "export const version = 1;\n");

			const wtDefault = await driver.create({ sourceDir: repoDir, id: "w-default", branch: "leaf/w-default" });
			assert.equal(wtDefault.baseOid, commit2);
			assert.equal(await git(wtDefault.worktreeDir, ["rev-parse", "HEAD"]), commit2);
			assert.equal(await fsp.readFile(path.join(wtDefault.worktreeDir, "src", "app.ts"), "utf8"), "export const version = 2;\n");

			await driver.cleanup(wt1, { deleteBranch: true, forceDeleteBranch: true, skipArchive: true });
			await driver.cleanup(wt2, { deleteBranch: true, forceDeleteBranch: true, skipArchive: true });
			await driver.cleanup(wtDefault, { deleteBranch: true, forceDeleteBranch: true, skipArchive: true });
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("rejects malformed, symbolic, non-commit, and out-of-repo refs as well as unborn HEAD", async () => {
		const tmp = await makeTempDirAsync("leaf-wt-bad-ref-");
		const repoDir = path.join(tmp, "repo");
		const otherRepoDir = path.join(tmp, "other-repo");
		const unbornRepoDir = path.join(tmp, "unborn-repo");
		const baseDir = path.join(tmp, "worktrees");
		try {
			const commit1 = await initOidRepo(repoDir);
			const otherCommit = await initOidRepo(otherRepoDir, "export const other = true;\n");
			assert.notEqual(otherCommit, commit1);

			await fsp.mkdir(unbornRepoDir, { recursive: true });
			await execFile("git", ["init", "-q", "-b", "main", unbornRepoDir]);

			const blobOid = await git(repoDir, ["rev-parse", "HEAD:src/app.ts"]);
			const treeOid = await git(repoDir, ["rev-parse", "HEAD^{tree}"]);
			await git(repoDir, ["tag", "-a", "v1", "-m", "annotated tag", commit1]);
			const annotatedTagOid = await git(repoDir, ["rev-parse", "refs/tags/v1"]);
			assert.notEqual(annotatedTagOid, commit1);

			const driver = createWorktreeDriver("git", baseDir);

			await assert.rejects(
				() => driver.create({ sourceDir: repoDir, id: "w-dash", ref: "--upload-pack=x", requireExactCommitOid: true }),
				/leading '-'/i,
			);

			for (const bad of ["", "   ", "HEAD", "main", commit1.slice(0, 7), "z".repeat(40), `${commit1}0`]) {
				assert.throws(() => validateCommitOidArg(bad, "--base-ref"));
				await assert.rejects(() =>
					driver.create({ sourceDir: repoDir, id: "w-bad", ref: bad, requireExactCommitOid: true }),
				);
			}

			for (const badObj of ["0".repeat(40), otherCommit, blobOid, treeOid, annotatedTagOid]) {
				await assert.rejects(
					() => resolveWorktreeBaseCommitOid(repoDir, badObj, { requireFullOid: true, label: "--base-ref" }),
					/Invalid --base-ref/,
				);
				await assert.rejects(
					() => driver.create({ sourceDir: repoDir, id: "w-bad-obj", ref: badObj, requireExactCommitOid: true }),
					/Invalid ref/,
				);
			}

			await assert.rejects(
				() => driver.create({ sourceDir: repoDir, id: "w-other", ref: otherCommit }),
				/commit not found in repository/i,
			);
			await assert.rejects(
				() => driver.create({ sourceDir: unbornRepoDir, id: "w-unborn" }),
				/Cannot resolve HEAD commit/i,
			);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("verifyWorktreeHeadOid detects HEAD drift from expected baseOid", async () => {
		const tmp = await makeTempDirAsync("leaf-wt-verify-head-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, "worktrees");
		try {
			const commit1 = await initOidRepo(repoDir);
			const driver = createWorktreeDriver("git", baseDir);
			const wt = await driver.create({ sourceDir: repoDir, id: "w-verify", branch: "leaf/w-verify", ref: commit1 });

			assert.equal(await verifyWorktreeHeadOid(wt.worktreeDir, commit1), commit1);

			await fsp.writeFile(path.join(wt.worktreeDir, "src", "app.ts"), "export const version = 2;\n");
			await git(wt.worktreeDir, ["add", "."]);
			await git(wt.worktreeDir, ["commit", "-q", "-m", "advance wt"]);
			const wtHead = await git(wt.worktreeDir, ["rev-parse", "HEAD"]);
			assert.notEqual(wtHead, commit1);

			await assert.rejects(
				() => verifyWorktreeHeadOid(wt.worktreeDir, commit1),
				new RegExp(`Worktree HEAD verification failed.*expected ${commit1}, got ${wtHead}`),
			);

			await driver.cleanup(wt, { deleteBranch: true, forceDeleteBranch: true, skipArchive: true });
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

describe("worktree trust and archive safety", () => {
	for (const route of ["gc", "rpc"] as const) {
		it(`${route} preserves an unmerged sibling branch named by a rewritten HEAD`, async (t) => {
			const { git: gitRepo, create, gc, remove } = trustFixture(t);
			gitRepo("checkout", "-qb", "leaf/sibling");
			gitRepo("commit", "--allow-empty", "-qm", "unmerged");
			const sibling = gitRepo("rev-parse", "HEAD");
			gitRepo("checkout", "-q", "main");
			const { worktreeDir } = await create("worker");
			const admin = fs.readFileSync(path.join(worktreeDir, ".git"), "utf8").trim().slice(8);
			fs.writeFileSync(path.join(admin, "HEAD"), "ref: refs/heads/leaf/sibling\n");
			fs.writeFileSync(path.join(worktreeDir, "tracked"), "changed");
			if (route === "gc") assert.ok((await gc()).pruned.includes(worktreeDir));
			else assert.equal((await remove(worktreeDir)).branchDeleted, false);
			assert.equal(gitRepo("rev-parse", "refs/heads/leaf/sibling"), sibling);
			assert.ok(gitRepo("for-each-ref", "refs/leaf/archive/"));
		});
	}

	it("rejects foreign commondir, wrong backlink and symlinked admin directories before archive", async (t) => {
		const { baseDir, sourceDir, create, git: gitRepo, gc, remove } = trustFixture(t);
		const { worktreeDir } = await create("live");
		const live = fs.readFileSync(path.join(worktreeDir, ".git"), "utf8").trim().slice(8);
		const fake = path.join(baseDir, "fake");
		const admin = path.join(fake, "worktrees", "fake");
		const dotGit = path.join(fake, ".git");
		fs.mkdirSync(admin, { recursive: true });
		fs.writeFileSync(path.join(admin, "commondir"), path.join(sourceDir, ".git"));
		fs.writeFileSync(path.join(admin, "gitdir"), dotGit);
		fs.writeFileSync(path.join(admin, "HEAD"), "ref: refs/heads/leaf/live\n");
		fs.writeFileSync(path.join(fake, "tracked"), "untrusted");
		const alias = path.join(fake, "worktrees", "alias");
		fs.symlinkSync(live, alias, "junction");
		for (const target of [admin, live, alias]) {
			fs.writeFileSync(dotGit, `gitdir: ${target}\n`);
			assert.equal(await resolveGitWorktreeSourceRepo(fake), null);
			await assert.rejects(archiveWorktreeBeforeDelete(fake, { repoDir: sourceDir }), /Fail-closed/);
			await assert.rejects(remove(fake), /not a valid managed/);
		}
		fs.writeFileSync(dotGit, `gitdir: ${admin}\n`);
		assert.ok((await gc()).skippedUnsafe.includes(fake));
		assert.equal(gitRepo("for-each-ref", "refs/leaf/archive/"), "");
		assert.equal(fs.readFileSync(path.join(fake, "tracked"), "utf8"), "untrusted");
	});

	it("disables conditional smudge filters in both newly created and restored worktrees", async (t) => {
		const { root, sourceDir, git: gitRepo, create } = trustFixture(t);
		const sentinel = path.join(root, "ran");
		const config = path.join(root, "conditional");
		gitRepo("config", "--file", config, "filter.conditional.smudge", `touch "${sentinel}"; cat`);
		gitRepo("config", "includeIf.gitdir:**/worktrees/**.path", config);
		const { worktreeDir } = await create("worker");
		fs.writeFileSync(path.join(worktreeDir, "tracked"), "changed");
		const archived = await archiveWorktreeBeforeDelete(worktreeDir);
		const restored = path.join(root, "restore");
		await restoreArchivedWorktree(sourceDir, archived.archiveRef!, restored);
		assert.equal(fs.readFileSync(path.join(restored, "tracked"), "utf8"), "changed");
		assert.equal(fs.existsSync(sentinel), false);
	});

	it("standalone transfer archives content without repository upload-pack hooks or URL rewriting", async (t) => {
		const { root, sourceDir, baseDir, git: gitRepo } = trustFixture(t);
		const copy = path.join(baseDir, "standalone");
		const sentinel = path.join(root, "ran");
		fs.cpSync(sourceDir, copy, { recursive: true });
		fs.writeFileSync(path.join(copy, "tracked"), "staged content");
		execFileSync("git", ["-C", copy, "add", "tracked"]);
		fs.writeFileSync(path.join(copy, "tracked"), "standalone content");
		execFileSync("git", ["-C", copy, "config", "uploadpack.packObjectsHook", `touch "${sentinel}"`]);
		gitRepo("config", "url.ext::false.insteadOf", copy);
		const result = await archiveWorktreeBeforeDelete(copy, { repoDir: sourceDir });
		assert.equal(gitRepo("show", `${result.archiveRef}:tracked`), "standalone content");
		assert.equal(gitRepo("show", `${result.archiveRef}^2:tracked`), "staged content");
		assert.equal(fs.existsSync(sentinel), false);
	});

	it("RPC and GC preserve standalone repositories under the managed base", async (t) => {
		const { sourceDir, baseDir, git: gitRepo, gc, remove } = trustFixture(t);
		const copy = path.join(baseDir, "fake");
		fs.cpSync(sourceDir, copy, { recursive: true });
		assert.equal(await resolveGitWorktreeSourceRepo(copy), null);
		fs.writeFileSync(path.join(copy, "tracked"), "untrusted");
		await assert.rejects(remove(copy), /primary git repository/);
		await gc();
		assert.equal(gitRepo("for-each-ref", "refs/leaf/archive/"), "");
		assert.equal(fs.readFileSync(path.join(copy, "tracked"), "utf8"), "untrusted");
	});

	it("rejects a subdirectory under an unverified worktree and accepts a real bare root", async (t) => {
		const { root, baseDir, sourceDir, git: gitRepo } = trustFixture(t);
		const fake = path.join(root, "fake");
		const sub = path.join(fake, "sub");
		const admin = path.join(fake, "worktrees", "fake");
		fs.mkdirSync(admin, { recursive: true });
		fs.mkdirSync(sub);
		fs.writeFileSync(path.join(fake, ".git"), `gitdir: ${admin}\n`);
		fs.writeFileSync(path.join(admin, "commondir"), path.join(sourceDir, ".git"));
		fs.writeFileSync(path.join(admin, "gitdir"), path.join(fake, ".git"));
		fs.writeFileSync(path.join(admin, "HEAD"), "ref: refs/heads/main\n");
		const driver = createWorktreeDriver("git", baseDir);
		const before = gitRepo("worktree", "list", "--porcelain");
		await assert.rejects(driver.create({ sourceDir: sub, id: "bad", branch: "leaf/bad" }), /invalid Git worktree source/);
		assert.equal(gitRepo("worktree", "list", "--porcelain"), before);
		assert.equal(gitRepo("for-each-ref", "refs/heads/leaf/bad"), "");
		assert.equal(fs.existsSync(path.join(baseDir, "bad")), false);

		const bare = path.join(root, "bare.git");
		fs.cpSync(path.join(sourceDir, ".git"), bare, { recursive: true });
		gitRepo("--git-dir", bare, "config", "core.bare", "true");
		const handle = await driver.create({ sourceDir: bare, id: "valid" });
		assert.equal(fs.readFileSync(path.join(handle.worktreeDir, "tracked"), "utf8"), "original");
	});

	it("Windows permission path pins the authorized branch and detects HEAD changes", async (t) => {
		const { baseDir, git: gitRepo } = trustFixture(t);
		const wt = path.join(baseDir, "windows");
		gitRepo("worktree", "add", "-q", "-b", "leaf/windows", wt);
		await ensureGroupWritableWorktree(wt, baseDir, { platform: "win32", branch: "leaf/windows" });
		assert.equal(await resolveWorktreeCheckedOutBranch(wt), "leaf/windows");
		const admin = fs.readFileSync(path.join(wt, ".git"), "utf8").trim().slice(8);
		fs.writeFileSync(path.join(admin, "HEAD"), "ref: refs/heads/leaf/other\n");
		assert.equal(await resolveWorktreeCheckedOutBranch(wt), null);
	});
});

describe("worktree archive safety for Git submodules", () => {
	async function fixture(t: TestContext, nested = false) {
		const parent = trustFixture(t);
		const remote = path.join(parent.root, "child");
		const rel = "deps/child repo";
		// Limit fixture clones and pushes to local files.
		const env = buildCleanGitEnv(process.env, { GIT_ALLOW_PROTOCOL: "file" });
		await initGitRepo(remote, { branch: "main", env });
		if (nested) {
			const grandchild = path.join(parent.root, "grandchild");
			await initGitRepo(grandchild, { branch: "main", env });
			await git(remote, ["submodule", "add", grandchild, "nested"], { env });
			await git(remote, ["commit", "-qm", "add nested"], { env });
		}
		await git(parent.sourceDir, ["submodule", "add", "--name", "libs/child", remote, rel], { env });
		parent.git("config", "-f", ".gitmodules", "submodule.libs/child.ignore", "all");
		parent.git("add", ".gitmodules");
		parent.git("commit", "-qm", "add child");
		const { worktreeDir: wt } = await parent.create("with-child");
		const child = path.join(wt, rel);
		const init = () => git(wt, ["submodule", "update", "--init", "--recursive"], { env });
		const childGit = (...args: string[]) => git(child, [
			"-c", "user.name=Test", "-c", "user.email=test@leaf.local", ...args,
		], { env });
		const stageChild = async () => {
			// git add can report success while skipping an ignore=all submodule.
			await git(wt, ["update-index", "--", rel], { env });
			assert.equal(await git(wt, ["rev-parse", ":" + rel], { env }), await childGit("rev-parse", "HEAD"));
		};
		return { ...parent, wt, rel, child, childGit, stageChild, init, env, remote };
	}

	for (const scenario of ["modified", "staged", "untracked", "child commit", "both committed", "detached reflog"]) {
		it(`RPC and GC preserve submodule work (${scenario})`, async (t) => {
			const { wt, stageChild, child, childGit, init, env, gc, remove, git: parentGit } = await fixture(t);
			await init();
			const file = path.join(child, scenario === "untracked" ? "new.txt" : "README.md");
			await fsp.writeFile(file, scenario);
			let localCommit: string | undefined;
			if (scenario === "staged") await childGit("add", "README.md");
			if (["child commit", "both committed", "detached reflog"].includes(scenario)) {
				await childGit("commit", "-qam", "local child");
				localCommit = await childGit("rev-parse", "HEAD");
				if (scenario === "both committed") {
					await stageChild();
					await git(wt, ["commit", "-qm", "point at local child"], { env });
					assert.equal(await git(wt, ["status", "--porcelain", "--ignore-submodules=none"], { env }), "");
				} else if (scenario === "detached reflog") {
					await childGit("checkout", "-q", "HEAD^");
				}
			}
			const expected = !localCommit ? /submodule.*(changes|untracked)/i
				: scenario === "child commit" ? /HEAD commit differs from the parent gitlink/
				: /commit .* not reachable from any remote-tracking ref/;
			await assert.rejects(remove(wt), { code: "WORKTREE_SUBMODULE_UNARCHIVED", message: expected });
			const report = await gc();
			assert.deepEqual(report.pruned, []);
			assert.deepEqual(report.archived, []);
			assert.ok(report.skippedUnsafe.includes(wt));
			assert.match(report.errors.find((e) => e.path === wt)?.error ?? "", expected);
			assert.equal(parentGit("for-each-ref", "refs/leaf/archive"), "");
			assert.equal(parentGit("rev-parse", "leaf/with-child"), await git(wt, ["rev-parse", "HEAD"], { env }));
			if (localCommit) assert.equal(await childGit("show", localCommit + ":README.md"), scenario);
			else assert.equal(await fsp.readFile(file, "utf8"), scenario);
		});
	}

	it("checks nested submodules even after the parent .gitmodules is deleted", async (t) => {
		const { wt, child, init, remove } = await fixture(t, true);
		await init();
		await fsp.unlink(path.join(wt, ".gitmodules"));
		const file = path.join(child, "nested", "README.md");
		await fsp.writeFile(file, "nested edit");
		await assert.rejects(remove(wt), /submodule.*nested.*changes/i);
		assert.equal(await fsp.readFile(file, "utf8"), "nested edit");
	});

	it("preserves a deinitialized module's object store when its checkout is gone", async (t) => {
		const { wt, rel, child, init, childGit, env, gc } = await fixture(t);
		await init();
		await childGit("commit", "--allow-empty", "-qm", "only copy");
		const local = await childGit("rev-parse", "HEAD");
		await git(wt, ["submodule", "deinit", "-f", "--", rel], { env });
		assert.ok((await gc()).skippedUnsafe.includes(wt));
		await init();
		assert.equal(await git(child, ["rev-parse", "--verify", local + "^{commit}"], { env }), local);
	});

	it("does not treat a dangling parent pointer as permission to discard the submodule", async (t) => {
		const { wt, child, init, gc } = await fixture(t);
		await init();
		const file = path.join(child, "README.md");
		await fsp.writeFile(file, "keep this");
		await fsp.writeFile(path.join(wt, ".git"), "gitdir: missing\n");
		const report = await gc();
		assert.ok(report.skippedUnsafe.includes(wt));
		assert.match(report.errors.find((e) => e.path === wt)?.error ?? "", /submodule.*metadata is missing/i);
		assert.equal(await fsp.readFile(file, "utf8"), "keep this");
	});

	it("neutralizes child-local filters when inspecting child changes", async (t) => {
		const { wt, child, childGit, init, remove, root } = await fixture(t);
		await init();
		const sentinel = path.join(root, "filter-ran");
		await childGit("config", "filter.child.clean", `touch "${sentinel.replaceAll("\\", "/")}"; cat`);
		await fsp.writeFile(path.join(child, ".gitattributes"), "README.md filter=child\n");
		await fsp.writeFile(path.join(child, "README.md"), "changed");
		await assert.rejects(remove(wt), /submodule.*changes/i);
		assert.equal(fs.existsSync(sentinel), false);
	});

	it("refuses a submodule pointing at an unrelated repository", async (t) => {
		const { wt, child, remote, init, remove } = await fixture(t);
		await init();
		await fsp.writeFile(path.join(child, ".git"), `gitdir: ${path.join(remote, ".git")}\n`);
		await assert.rejects(remove(wt), /unexpected submodule gitdir/i);
	});

	for (const mixed of [false, true]) {
		it(`archives a published ignore=all gitlink ${mixed ? "alongside unstaged edits" : "on its own"}`, async (t) => {
			const { wt, rel, init, childGit, stageChild, remove, git: parentGit } = await fixture(t);
			await init();
			await childGit("commit", "--allow-empty", "-qm", "published");
			const published = await childGit("rev-parse", "HEAD");
			await childGit("push", "origin", "HEAD:refs/heads/published");
			await stageChild();
			if (mixed) await fsp.writeFile(path.join(wt, "tracked"), "unstaged");
			const result = await remove(wt);
			assert.ok(result.removed && result.archived);
			assert.equal(parentGit("rev-parse", result.archiveRef + ":" + rel), published);
			if (mixed) {
				assert.equal(parentGit("rev-parse", result.archiveRef + "^2:" + rel), published);
				assert.equal(parentGit("show", result.archiveRef + ":tracked"), "unstaged");
				assert.equal(parentGit("show", result.archiveRef + "^2:tracked"), "original");
			}
		});
	}

	it("reclaims clean initialized and uninitialized submodules", async (t) => {
		const { wt, create, init, remove, gc } = await fixture(t);
		const uninitialized = await create("uninitialized");
		await init();
		assert.equal((await remove(wt)).removed, true);
		const report = await gc();
		assert.deepEqual(report.errors, []);
		assert.deepEqual(report.pruned, [uninitialized.worktreeDir]);
	});
});

describe("worktree checkout concurrency, rollback, and crash-lease recovery", () => {
	it("concurrent create and restore overlap in read-tree and survive zero-grace GC", posix, async (t) => {
		const { sourceDir, baseDir, gate, waitForCheckouts, driver } = await checkoutFixture(t);
		const pending = Array.from({ length: 20 }, (_, i) => driver.create({
			sourceDir, id: `wt-${i}`, branch: `leaf/wt-${i}`,
		}));
		const results = Promise.allSettled([...pending, restoreArchivedWorktree(sourceDir, "HEAD", path.join(baseDir, "restore"))]);
		try {
			await waitForCheckouts(pending.length + 1);
			assert.ok(!fs.existsSync(path.join(sourceDir, ".git", "leaf-worktree.lock")));
			const gc = await pruneOrphanWorktrees({ baseDir, kernelSockPath: null, activeWorktrees: [], gracePeriodMs: 0 });
			assert.deepEqual(gc.errors, []);
			assert.deepEqual(gc.pruned, []);
			assert.equal(gc.skippedActive.length, pending.length + 1);
		} finally {
			await fsp.writeFile(gate, "ok");
			await results;
		}
		for (const result of await results) {
			if (result.status === "rejected") throw result.reason;
			assert.equal(await fsp.readFile(path.join(result.value.worktreeDir, "tracked"), "utf8"), "content");
		}
		assert.equal((await fsp.readdir(baseDir)).filter((name) => name.startsWith(".leaf-init-")).length, 0);
	});

	for (const mode of ["failure", "abort", "restore failure"] as const) {
		it(`${mode} rolls back files, registration, branch and lease`, posix, async (t) => {
			const { sourceDir, baseDir, gate, git: gitRepo, waitForCheckouts, driver } = await checkoutFixture(t);
			const controller = new AbortController();
			const branch = "leaf/failed";
			const target = path.join(baseDir, "failed");
			const pending = mode === "restore failure"
				? restoreArchivedWorktree(sourceDir, "HEAD", target, { branch })
				: driver.create({ sourceDir, id: "failed", branch, signal: controller.signal });
			const check = assert.rejects(pending, mode === "abort" ? /AbortError/ : /checkout-failed/);
			try {
				await waitForCheckouts(1);
				await fsp.writeFile(path.join(target, "partial"), "partial checkout");
				if (mode === "abort") controller.abort();
				else await fsp.writeFile(gate, "fail");
				await check;
			} finally {
				await fsp.writeFile(gate, "fail");
				await Promise.allSettled([check]);
			}
			assert.deepEqual(await fsp.readdir(baseDir), []);
			assert.equal(gitRepo("branch", "--list", branch), "");
			assert.equal(gitRepo("worktree", "list", "--porcelain").split("worktree ").length, 2);
		});
	}

	it("rollback refuses an unrelated replacement at the checkout path", posix, async (t) => {
		const { sourceDir, baseDir, gate, waitForCheckouts, driver } = await checkoutFixture(t);
		const target = path.join(baseDir, "swapped");
		const check = assert.rejects(driver.create({ sourceDir, id: "swapped" }), /Refusing rollback of unverified worktree/);
		try {
			await waitForCheckouts(1);
			await fsp.rename(target, path.join(baseDir, "original"));
			await fsp.mkdir(target);
			await fsp.writeFile(path.join(target, "keep"), "unrelated");
		} finally {
			await fsp.writeFile(gate, "fail");
			await check;
		}
		assert.equal(await fsp.readFile(path.join(target, "keep"), "utf8"), "unrelated");
	});

	it("SIGKILL during checkout leaves a pinned branch and a lease that GC can reclaim", posix, async (t) => {
		const { sourceDir, baseDir, git: gitRepo, waitForCheckouts } = await checkoutFixture(t);
		const id = "crashed";
		const branch = "leaf/crashed";
		const target = path.join(baseDir, id);
		const driverUrl = new URL("../src/worktree/driver.ts", import.meta.url).href;
		const child = spawn(process.execPath, ["--input-type=module", "-e", `
			import { GitWorktreeDriver } from ${JSON.stringify(driverUrl)};
			await new GitWorktreeDriver().create(${JSON.stringify({ sourceDir, baseDir, id, branch })});
		`], { detached: true, stdio: ["ignore", "ignore", "inherit"] });
		const exited = once(child, "exit");
		const gc = (now: number, dryRun = false) => pruneOrphanWorktrees({
			baseDir, kernelSockPath: null, activeWorktrees: [], gracePeriodMs: 0, now, dryRun,
		});
		try {
			await waitForCheckouts(1);
			assert.ok(!fs.existsSync(path.join(sourceDir, ".git", "leaf-worktree.lock")));
			const live = await gc(Date.now() + 300_000);
			assert.deepEqual(live.skippedActive, [target], "a live local PID outlasts heartbeat expiry");
		} finally {
			if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid!, "SIGKILL");
			await exited;
		}
		assert.equal(child.signalCode, "SIGKILL");
		const pin = path.join(gitRepo("-C", target, "rev-parse", "--absolute-git-dir"), "leaf-pinned-head");
		assert.equal((await fsp.stat(pin)).mode & 0o777, 0o444);
		assert.equal(await fsp.readFile(pin, "utf8"), `refs/heads/${branch}\n`);
		const leaseName = (await fsp.readdir(baseDir)).find((name) => name.startsWith(".leaf-init-"));
		assert.ok(leaseName);
		const lease = path.join(baseDir, leaseName);
		await fsp.copyFile(lease, `${lease}.reclaim.lock`);
		assert.deepEqual((await gc(Date.now())).skippedActive, [target]);
		const future = Date.now() + 300_000;
		assert.deepEqual((await gc(future, true)).pruned, [target]);
		assert.ok(fs.existsSync(lease) && fs.existsSync(`${lease}.reclaim.lock`));
		const report = await gc(future);
		assert.deepEqual(report.errors, []);
		assert.deepEqual(report.pruned, [target]);
		assert.deepEqual(await fsp.readdir(baseDir), []);
		assert.equal(gitRepo("branch", "--list", branch), "");
		assert.equal(gitRepo("worktree", "list", "--porcelain").split("worktree ").length, 2);
	});

	it("rollback rejects another registered worktree of the same repository", posix, async (t) => {
		const { sourceDir, baseDir, gate, git: gitRepo, waitForCheckouts, driver } = await checkoutFixture(t);
		const target = path.join(baseDir, "swapped");
		const check = assert.rejects(driver.create({ sourceDir, id: "swapped" }), /Refusing rollback of unverified worktree/);
		try {
			await waitForCheckouts(1);
			gitRepo("worktree", "move", target, path.join(baseDir, "original"));
			gitRepo("worktree", "add", "--no-checkout", "--detach", "-q", target, "HEAD");
			await fsp.writeFile(path.join(target, "keep"), "sibling");
		} finally {
			await fsp.writeFile(gate, "fail");
			await check;
		}
		assert.equal(await fsp.readFile(path.join(target, "keep"), "utf8"), "sibling");
	});

	it("GC leaves foreign lease files and symlinks alone", posix, async (t) => {
		const { baseDir } = await checkoutFixture(t);
		await fsp.mkdir(baseDir);
		const foreign = path.join(baseDir, `.leaf-init-${"a".repeat(64)}.lock`);
		const link = path.join(baseDir, `.leaf-init-${"b".repeat(64)}.lock`);
		await fsp.writeFile(foreign, JSON.stringify({ host: "other-" + os.hostname(), pid: process.pid }));
		await fsp.symlink(foreign, link);
		const report = await pruneOrphanWorktrees({
			baseDir, kernelSockPath: null, activeWorktrees: [], gracePeriodMs: 0, now: Date.now() + 300_000,
		});
		assert.equal(report.errors.length, 0);
		assert.ok((await fsp.lstat(link)).isSymbolicLink());
		assert.ok(fs.existsSync(foreign));
	});
});

function writeMockGitLfsBinary(binDir: string): string {
	const binPath = path.join(binDir, "git-lfs");
	const script = `#!${process.execPath}
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function commonDir() {
  const out = execFileSync("git", ["rev-parse", "--git-common-dir"], { encoding: "utf8" }).trim();
  return path.resolve(process.cwd(), out);
}

function objectPath(oid) {
  return path.join(commonDir(), "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4), oid);
}

function lfsClean(buf) {
  const text = buf.toString("utf8");
  if (text.startsWith("version https://git-lfs.github.com/spec/v1\\n")) return buf;
  const oid = crypto.createHash("sha256").update(buf).digest("hex");
  const dst = objectPath(oid);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, buf);
  return Buffer.from(\`version https://git-lfs.github.com/spec/v1\\noid sha256:\${oid}\\nsize \${buf.length}\\n\`, "utf8");
}

function lfsSmudge(buf) {
  const text = buf.toString("utf8");
  const m = /^oid sha256:([0-9a-f]{64})$/m.exec(text);
  if (!m) return buf;
  const src = objectPath(m[1]);
  return fs.existsSync(src) ? fs.readFileSync(src) : buf;
}

const cmd = process.argv[2];
if (cmd === "clean" || cmd === "smudge") {
  const input = fs.readFileSync(0);
  process.stdout.write(cmd === "clean" ? lfsClean(input) : lfsSmudge(input));
  process.exit(0);
}

if (cmd === "filter-process") {
  const readExact = (n) => {
    const out = Buffer.alloc(n);
    let offset = 0;
    while (offset < n) {
      const got = fs.readSync(0, out, offset, n - offset, null);
      if (got === 0) return offset === 0 ? null : out.subarray(0, offset);
      offset += got;
    }
    return out;
  };
  const readPkt = () => {
    const hdr = readExact(4);
    if (!hdr) return undefined;
    const len = parseInt(hdr.toString("ascii"), 16);
    if (len === 0) return null;
    return readExact(len - 4);
  };
  const writePkt = (buf) => {
    const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, "utf8");
    const len = (data.length + 4).toString(16).padStart(4, "0");
    fs.writeSync(1, Buffer.concat([Buffer.from(len, "ascii"), data]));
  };
  const writeFlush = () => fs.writeSync(1, Buffer.from("0000", "ascii"));

  while (readPkt() !== null) {}
  writePkt("git-filter-server\\n");
  writePkt("version=2\\n");
  writeFlush();

  while (readPkt() !== null) {}
  writePkt("capability=clean\\n");
  writePkt("capability=smudge\\n");
  writeFlush();

  while (true) {
    let op = "";
    while (true) {
      const pkt = readPkt();
      if (pkt === undefined) process.exit(0);
      if (pkt === null) break;
      const line = pkt.toString("utf8").trim();
      if (line.startsWith("command=")) op = line.slice("command=".length);
    }
    const chunks = [];
    while (true) {
      const pkt = readPkt();
      if (pkt === undefined || pkt === null) break;
      chunks.push(pkt);
    }
    const input = Buffer.concat(chunks);
    const out = op === "clean" ? lfsClean(input) : op === "smudge" ? lfsSmudge(input) : input;
    writePkt("status=success\\n");
    writeFlush();
    for (let i = 0; i < out.length; i += 65000) {
      writePkt(out.subarray(i, i + 65000));
    }
    writeFlush();
    writeFlush();
  }
}
`;
	fs.writeFileSync(binPath, script, { mode: 0o755 });
	return binPath;
}

describe("worktree Git LFS and safe local submodule checkout", () => {
	it("materializes Git LFS content via trusted git-lfs while blocking malicious repo-local filter.lfs config", posix, async (t) => {
		const root = fs.realpathSync(await makeTempDirAsync("leaf-wt-lfs-"));
		const binDir = path.join(root, "bin");
		const repoDir = path.join(root, "repo");
		const baseDir = path.join(root, "trees");
		const originalPath = process.env.PATH ?? "";
		t.after(async () => {
			process.env.PATH = originalPath;
			await fsp.rm(root, { recursive: true, force: true });
		});
		await fsp.mkdir(binDir, { recursive: true });
		await fsp.mkdir(repoDir, { recursive: true });
		await fsp.mkdir(baseDir, { recursive: true });

		const mockLfs = writeMockGitLfsBinary(binDir);
		const lfsEnv = buildCleanGitEnv(process.env, {
			PATH: `${binDir}${path.delimiter}${originalPath}`,
		});

		await git(repoDir, ["init", "-q", "-b", "main"], { env: lfsEnv });
		await git(repoDir, ["config", "user.name", "Test"], { env: lfsEnv });
		await git(repoDir, ["config", "user.email", "test@leaf.local"], { env: lfsEnv });
		await fsp.writeFile(path.join(repoDir, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
		const payload = Buffer.from("REAL_LFS_MODEL_BINARY_PAYLOAD_V1\0\x01\x02\x03\n", "latin1");
		await fsp.writeFile(path.join(repoDir, "model.bin"), payload);
		// Commit with real LFS clean filter so Git stores only the 130-byte pointer and object goes into .git/lfs/objects.
		await git(repoDir, [
			"-c", `filter.lfs.clean='${mockLfs}' clean -- %f`,
			"-c", `filter.lfs.smudge='${mockLfs}' smudge -- %f`,
			"-c", `filter.lfs.process='${mockLfs}' filter-process`,
			"-c", "filter.lfs.required=true",
			"add", ".gitattributes", "model.bin",
		], { env: lfsEnv });
		await git(repoDir, [
			"-c", `filter.lfs.clean='${mockLfs}' clean -- %f`,
			"-c", `filter.lfs.smudge='${mockLfs}' smudge -- %f`,
			"-c", `filter.lfs.process='${mockLfs}' filter-process`,
			"-c", "filter.lfs.required=true",
			"commit", "-qm", "add lfs asset",
		], { env: lfsEnv });

		const storedBlob = await git(repoDir, ["cat-file", "-p", "HEAD:model.bin"], { env: lfsEnv });
		assert.match(storedBlob, /^version https:\/\/git-lfs\.github\.com\/spec\/v1/m);

		// Plant malicious repo-local filter.lfs.* commands in .git/config.
		const hostileMarker = path.join(root, "evil-lfs-ran");
		await git(repoDir, ["config", "filter.lfs.clean", `/bin/sh -c "touch '${hostileMarker}'"`], { env: lfsEnv });
		await git(repoDir, ["config", "filter.lfs.smudge", `/bin/sh -c "touch '${hostileMarker}'"`], { env: lfsEnv });
		await git(repoDir, ["config", "filter.lfs.process", `/bin/sh -c "touch '${hostileMarker}'"`], { env: lfsEnv });
		await git(repoDir, ["config", "filter.lfs.required", "true"], { env: lfsEnv });

		// 1. With trusted git-lfs on PATH, worktree materializes real binary payload without running malicious config.
		process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
		const driver = createWorktreeDriver("git", baseDir);
		const wt = await driver.create({ sourceDir: repoDir, id: "lfs-wt", branch: "leaf/lfs-wt" });
		assert.deepEqual(await fsp.readFile(path.join(wt.worktreeDir, "model.bin")), payload);
		assert.equal(fs.existsSync(hostileMarker), false, "malicious repo-local filter.lfs.* must never run");

		// 2. Without git-lfs on PATH, gracefully falls back to pointer-only checkout and still blocks malicious config.
		process.env.PATH = "/nonexistent-bin";
		const emptyFallbackPath = await makeTempDirAsync("leaf-empty-bin-");
		t.after(() => rmTempDir(emptyFallbackPath));
		process.env.PATH = `${emptyFallbackPath}${path.delimiter}/usr/bin${path.delimiter}/bin`;
		const hasSystemLfs = ["/usr/bin/git-lfs", "/bin/git-lfs", "/usr/local/bin/git-lfs", "/opt/homebrew/bin/git-lfs"]
			.some((p) => fs.existsSync(p));
		if (!hasSystemLfs) {
			const wtFallback = await driver.create({ sourceDir: repoDir, id: "lfs-fallback", branch: "leaf/lfs-fallback" });
			const fallbackBytes = await fsp.readFile(path.join(wtFallback.worktreeDir, "model.bin"), "utf8");
			assert.match(fallbackBytes, /^version https:\/\/git-lfs\.github\.com\/spec\/v1/m);
			assert.equal(fs.existsSync(hostileMarker), false, "malicious repo-local filter.lfs.* must never run in fallback");
		}
	});

	it("treats clean Git LFS worktrees as clean during archive inspection and stores LFS pointers instead of raw binaries when archiving changes", posix, async (t) => {
		const root = fs.realpathSync(await makeTempDirAsync("leaf-wt-lfs-archive-"));
		const binDir = path.join(root, "bin");
		const repoDir = path.join(root, "repo");
		const baseDir = path.join(root, "trees");
		const restoreDir = path.join(root, "restored");
		const originalPath = process.env.PATH ?? "";
		t.after(async () => {
			process.env.PATH = originalPath;
			await fsp.rm(root, { recursive: true, force: true });
		});
		await fsp.mkdir(binDir, { recursive: true });
		await fsp.mkdir(repoDir, { recursive: true });
		await fsp.mkdir(baseDir, { recursive: true });

		const mockLfs = writeMockGitLfsBinary(binDir);
		const lfsPathEnv = `${binDir}${path.delimiter}${originalPath}`;
		const lfsEnv = buildCleanGitEnv(process.env, { PATH: lfsPathEnv });
		const lfsFilterFlags = [
			"-c", `filter.lfs.clean='${mockLfs}' clean -- %f`,
			"-c", `filter.lfs.smudge='${mockLfs}' smudge -- %f`,
			"-c", `filter.lfs.process='${mockLfs}' filter-process`,
			"-c", "filter.lfs.required=true",
		];

		await git(repoDir, ["init", "-q", "-b", "main"], { env: lfsEnv });
		await git(repoDir, ["config", "user.name", "Test"], { env: lfsEnv });
		await git(repoDir, ["config", "user.email", "test@leaf.local"], { env: lfsEnv });
		await fsp.writeFile(path.join(repoDir, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
		const baselinePayload = Buffer.from("SMUDGED_BINARY_CONTENT_1234567890\0\x01\x02\n", "latin1");
		await fsp.writeFile(path.join(repoDir, "asset.bin"), baselinePayload);
		await git(repoDir, [...lfsFilterFlags, "add", ".gitattributes", "asset.bin"], { env: lfsEnv });
		await git(repoDir, [...lfsFilterFlags, "commit", "-qm", "baseline lfs"], { env: lfsEnv });

		const hostileMarker = path.join(root, "evil-lfs-archive-ran");
		await git(repoDir, ["config", "filter.lfs.clean", `/bin/sh -c "touch '${hostileMarker}'"`], { env: lfsEnv });
		await git(repoDir, ["config", "filter.lfs.smudge", `/bin/sh -c "touch '${hostileMarker}'"`], { env: lfsEnv });
		await git(repoDir, ["config", "filter.lfs.process", `/bin/sh -c "touch '${hostileMarker}'"`], { env: lfsEnv });
		await git(repoDir, ["config", "filter.lfs.required", "true"], { env: lfsEnv });

		process.env.PATH = lfsPathEnv;
		const driver = createWorktreeDriver("git", baseDir);
		const wt = await driver.create({ sourceDir: repoDir, id: "lfs-arch-wt", branch: "leaf/lfs-arch-wt" });

		// Touch mtime so git status must run clean filter rather than relying solely on stat cache.
		const future = new Date(Date.now() + 5_000);
		fs.utimesSync(path.join(wt.worktreeDir, "asset.bin"), future, future);

		// 1. Clean LFS worktree must inspect as completely clean (no false dirty changes, no archive needed).
		const cleanInspection = await inspectWorktreeForArchive(wt.worktreeDir, { repoDir });
		assert.equal(cleanInspection.isGitWorktree, true);
		assert.equal(cleanInspection.needsArchive, false);
		assert.equal(cleanInspection.hasTrackedChanges, false);
		assert.equal(cleanInspection.trackedChangeCount, 0);
		const cleanArchive = await archiveWorktreeBeforeDelete(wt.worktreeDir, { repoDir });
		assert.equal(cleanArchive.archived, false);
		assert.equal(cleanArchive.reason, "clean");
		assert.equal(fs.existsSync(hostileMarker), false, "malicious repo-local filter.lfs.* must not run on clean inspect");

		// 2. Modified tracked LFS file + untracked LFS file must archive standard ~130-byte LFS pointers into .git/objects, NEVER raw binary blobs.
		const modifiedPayload = Buffer.from("MODIFIED_SMUDGED_BINARY_CONTENT_9876543210\0\x09\x0a\n", "latin1");
		const untrackedPayload = Buffer.from("UNTRACKED_SMUDGED_BINARY_CONTENT_ABCDEF\0\x0b\x0c\n", "latin1");
		await fsp.writeFile(path.join(wt.worktreeDir, "asset.bin"), modifiedPayload);
		await fsp.writeFile(path.join(wt.worktreeDir, "extra.bin"), untrackedPayload);

		const dirtyInspection = await inspectWorktreeForArchive(wt.worktreeDir, { repoDir });
		assert.equal(dirtyInspection.needsArchive, true);
		assert.equal(dirtyInspection.hasTrackedChanges, true);
		assert.equal(dirtyInspection.trackedChangeCount, 1);
		assert.deepEqual(dirtyInspection.untrackedWithinCap, ["extra.bin"]);

		const archived = await archiveWorktreeBeforeDelete(wt.worktreeDir, { repoDir, worktreeName: "lfs-arch-wt" });
		assert.equal(archived.archived, true);
		assert.ok(archived.commitSha);
		assert.ok(archived.archiveRef);

		const archivedAssetBlob = await git(repoDir, ["cat-file", "-p", `${archived.commitSha}:asset.bin`], { env: lfsEnv });
		const archivedExtraBlob = await git(repoDir, ["cat-file", "-p", `${archived.commitSha}:extra.bin`], { env: lfsEnv });
		assert.match(archivedAssetBlob, /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:[0-9a-f]{64}\nsize \d+$/m);
		assert.match(archivedExtraBlob, /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:[0-9a-f]{64}\nsize \d+$/m);
		assert.equal(archivedAssetBlob.includes("MODIFIED_SMUDGED_BINARY_CONTENT"), false, "raw smudged binary must never be stored in .git/objects");
		assert.equal(archivedExtraBlob.includes("UNTRACKED_SMUDGED_BINARY_CONTENT"), false, "raw smudged binary must never be stored in .git/objects");

		// Quarantine verification in removeArchivedWorktree must match archive.treeSha cleanly.
		await removeArchivedWorktree(wt.worktreeDir, archived);

		// Restoring the archive ref must re-smudge both LFS payloads back to exact binary bytes.
		const restored = await restoreArchivedWorktree(repoDir, archived.archiveRef!, restoreDir);
		assert.deepEqual(await fsp.readFile(path.join(restored.worktreeDir, "asset.bin")), modifiedPayload);
		assert.deepEqual(await fsp.readFile(path.join(restored.worktreeDir, "extra.bin")), untrackedPayload);
		assert.equal(fs.existsSync(hostileMarker), false, "malicious repo-local filter.lfs.* must never run during archive/restore");
	});

	it("materializes initialized parent submodules via local alternates while blocking untrusted file:// SSRF submodules", async (t) => {
		const root = fs.realpathSync(await makeTempDirAsync("leaf-wt-submod-"));
		t.after(() => rmTempDir(root));
		const sourceDir = path.join(root, "repo");
		const baseDir = path.join(root, "trees");
		const subRemote = path.join(root, "sub-remote");
		const victimSecret = path.join(root, "victim-secret-repo");
		await fsp.mkdir(sourceDir, { recursive: true });
		await fsp.mkdir(baseDir, { recursive: true });

		const env = buildCleanGitEnv(process.env, { GIT_ALLOW_PROTOCOL: "file" });
		await initGitRepo(subRemote, { branch: "main", files: { "lib.txt": "submodule-payload-v1\n" }, env });
		await initGitRepo(victimSecret, { branch: "main", files: { "secret.txt": "TOP_SECRET_VICTIM\n" }, env });
		const victimOid = await git(victimSecret, ["rev-parse", "HEAD"], { env });

		await initGitRepo(sourceDir, { branch: "main", files: { "README.md": "parent\n" }, env });
		await git(sourceDir, ["submodule", "add", "--name", "deps/lib", subRemote, "deps/lib"], { env });
		// Also inject an uninitialized untrusted file:// submodule pointing at victimSecret (CVE-2022-39253 style).
		await fsp.appendFile(
			path.join(sourceDir, ".gitmodules"),
			`\n[submodule "evil-ssrf"]\n\tpath = deps/evil\n\turl = file://${victimSecret.replaceAll("\\", "/")}\n`,
		);
		await git(sourceDir, ["update-index", "--add", "--cacheinfo", `160000,${victimOid},deps/evil`], { env });
		await git(sourceDir, ["add", ".gitmodules"], { env });
		await git(sourceDir, ["commit", "-qm", "add initialized and uninitialized submodules"], { env });

		const driver = createWorktreeDriver("git", baseDir);
		const wt = await driver.create({ sourceDir, id: "submod-wt", branch: "leaf/submod-wt" });

		// 1. Initialized parent submodule is immediately checked out using local alternates.
		assert.equal(await fsp.readFile(path.join(wt.worktreeDir, "deps", "lib", "lib.txt"), "utf8"), "submodule-payload-v1\n");
		const expectedSubOid = await git(subRemote, ["rev-parse", "HEAD"], { env });
		assert.equal(await git(path.join(wt.worktreeDir, "deps", "lib"), ["rev-parse", "HEAD"], { env }), expectedSubOid);

		// 2. Untrusted file:// submodule NOT initialized in parent is NEVER cloned (SSRF blocked).
		const evilDir = path.join(wt.worktreeDir, "deps", "evil");
		assert.equal(fs.existsSync(path.join(evilDir, "secret.txt")), false, "CVE-2022-39253 file:// SSRF must be blocked");
		if (fs.existsSync(evilDir)) {
			assert.deepEqual(await fsp.readdir(evilDir), []);
		}

		// 3. Clean initialized submodule worktree can still be reclaimed cleanly by GC.
		const report = await pruneOrphanWorktrees({
			baseDir, gracePeriodMs: 0, kernelSockPath: null, activeWorktrees: [],
		});
		assert.deepEqual(report.errors, []);
		assert.deepEqual(report.pruned, [wt.worktreeDir]);
	});

	it("reclaims clean non-remote-tracking initialized submodules via cleanup and GC while still blocking unarchived local submodule commits", async (t) => {
		const root = fs.realpathSync(await makeTempDirAsync("leaf-wt-submod-noremote-"));
		t.after(() => rmTempDir(root));
		const sourceDir = path.join(root, "repo");
		const baseDir = path.join(root, "trees");
		const subOrigin = path.join(root, "sub-origin");
		await fsp.mkdir(sourceDir, { recursive: true });
		await fsp.mkdir(baseDir, { recursive: true });

		const env = buildCleanGitEnv(process.env, { GIT_ALLOW_PROTOCOL: "file" });
		await initGitRepo(subOrigin, { branch: "main", files: { "lib.txt": "v1\n" }, env });
		await initGitRepo(sourceDir, { branch: "main", files: { "app.txt": "base\n" }, env });
		await git(sourceDir, ["submodule", "add", "--name", "deps/local-sub", subOrigin, "deps/local-sub"], { env });
		await git(sourceDir, ["commit", "-qm", "add local submodule"], { env });

		// Strip remote-tracking refs from parent's initialized submodule (simulating tag/detached/local-only submodule).
		const parentSub = path.join(sourceDir, "deps", "local-sub");
		await git(parentSub, ["remote", "remove", "origin"], { env });
		assert.equal(await git(parentSub, ["for-each-ref", "refs/remotes/"], { env }), "");

		const driver = createWorktreeDriver("git", baseDir);

		// 1. Worker edits only parent repo file; clean non-remote-tracking submodule must NOT block cleanup.
		const wtClean = await driver.create({ sourceDir, id: "sub-clean", branch: "leaf/sub-clean" });
		assert.equal(await fsp.readFile(path.join(wtClean.worktreeDir, "deps", "local-sub", "lib.txt"), "utf8"), "v1\n");
		assert.equal(await git(path.join(wtClean.worktreeDir, "deps", "local-sub"), ["for-each-ref", "refs/remotes/"], { env }), "");
		await fsp.writeFile(path.join(wtClean.worktreeDir, "app.txt"), "worker edit\n");
		await git(wtClean.worktreeDir, ["commit", "-qam", "worker app edit"], { env });
		await driver.cleanup(wtClean, { deleteBranch: true, forceDeleteBranch: true, awaitTrashDrain: true });
		assert.equal(fs.existsSync(wtClean.worktreeDir), false);

		// 2. Orphan GC must also reclaim an untouched worktree with a non-remote-tracking submodule.
		const wtGc = await driver.create({ sourceDir, id: "sub-gc", branch: "leaf/sub-gc" });
		const gcClean = await pruneOrphanWorktrees({
			baseDir, gracePeriodMs: 0, kernelSockPath: null, activeWorktrees: [],
		});
		assert.deepEqual(gcClean.errors, []);
		assert.deepEqual(gcClean.pruned, [wtGc.worktreeDir]);

		// 3. Fail closed when the worker creates a new local commit inside the non-remote-tracking submodule.
		const wtLocalCommit = await driver.create({ sourceDir, id: "sub-local-commit", branch: "leaf/sub-local-commit" });
		const subInWt = path.join(wtLocalCommit.worktreeDir, "deps", "local-sub");
		await fsp.writeFile(path.join(subInWt, "lib.txt"), "worker-local-sub-commit\n");
		await git(subInWt, ["-c", "user.name=Test", "-c", "user.email=test@leaf.local", "commit", "-qam", "local submodule work"], { env });
		const localSubSha = await git(subInWt, ["rev-parse", "HEAD"], { env });
		await git(wtLocalCommit.worktreeDir, ["add", "deps/local-sub"], { env });
		await git(wtLocalCommit.worktreeDir, ["-c", "user.name=Test", "-c", "user.email=test@leaf.local", "commit", "-qm", "bump local submodule"], { env });

		await assert.rejects(
			driver.cleanup(wtLocalCommit, { deleteBranch: true, forceDeleteBranch: true }),
			/not reachable from any remote-tracking ref/,
		);
		assert.equal(fs.existsSync(wtLocalCommit.worktreeDir), true);

		const gcBlocked = await pruneOrphanWorktrees({
			baseDir, gracePeriodMs: 0, kernelSockPath: null, activeWorktrees: [],
		});
		assert.deepEqual(gcBlocked.pruned, []);
		assert.ok(gcBlocked.skippedUnsafe.includes(wtLocalCommit.worktreeDir));
		assert.equal(await git(subInWt, ["show", `${localSubSha}:lib.txt`], { env }), "worker-local-sub-commit");

		// 4. Fail closed on detached reflog commit inside the non-remote-tracking submodule.
		await git(subInWt, ["checkout", "-q", "HEAD^"], { env });
		await git(wtLocalCommit.worktreeDir, ["add", "deps/local-sub"], { env });
		await git(wtLocalCommit.worktreeDir, ["-c", "user.name=Test", "-c", "user.email=test@leaf.local", "commit", "-qm", "revert gitlink"], { env });
		await assert.rejects(
			driver.cleanup(wtLocalCommit, { deleteBranch: true, forceDeleteBranch: true }),
			/not reachable from any remote-tracking ref/,
		);
		assert.equal(await git(subInWt, ["show", `${localSubSha}:lib.txt`], { env }), "worker-local-sub-commit");
	});
});
