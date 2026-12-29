import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { createWorktreeDriver } from "../src/worktree/driver.ts";
import { pruneOrphanWorktrees } from "../src/worktree/gc.ts";
import { handleWorktreeArchiveRemoveRpc } from "../src/worktree/rpc.ts";
import { gitSync, initGitRepo } from "./helpers/git.ts";
import { makeTempDir, rmTempDir } from "./helpers/tmp.ts";

async function fixture(t: TestContext) {
	const root = fs.realpathSync(makeTempDir("leaf-close-"));
	t.after(() => rmTempDir(root));
	const sourceDir = path.join(root, "repo");
	const baseDir = path.join(root, "worktrees");
	await initGitRepo(sourceDir);
	const driver = createWorktreeDriver("git", baseDir);
	const id = "concurrent";
	const branch = "leaf/concurrent/head";
	const handle = await driver.create({ sourceDir, id, branch });
	const wt = handle.worktreeDir;
	const file = path.join(wt, "README.md");
	const close = (afterArchive: () => void) => {
		let checks = 0;
		return handleWorktreeArchiveRemoveRpc({
			rawParams: { actorId: id, worktreePath: wt, reason: "actor_closed" },
			env: { ...process.env, LEAF_WORKTREE_BASE_DIR: baseDir },
			forbiddenWorktreeRoots: [],
			getActiveWorkDirs: () => {
				if (++checks === 2) afterArchive();
				return [];
			},
			log: () => {},
		});
	};
	return { sourceDir, baseDir, driver, handle, wt, branch, file, close };
}

it("actor close preserves a commit made after pinning the archive, then safely retries", async t => {
	const { sourceDir, wt, branch, file, close } = await fixture(t);
	fs.writeFileSync(file, "before");
	let tip = "";
	const result = await close(() => {
		fs.writeFileSync(file, "concurrent");
		gitSync(wt, ["commit", "-qam", "late commit"]);
		tip = gitSync(wt, ["rev-parse", "HEAD"]);
	});
	assert.ok(tip);
	assert.equal(gitSync(sourceDir, ["show", result.archiveRef + ":README.md"]), "before");
	assert.equal(result.branchDeleted, false);
	assert.equal(result.removed, false);
	assert.equal(result.skippedReason, "worktree_changed");
	assert.equal(gitSync(sourceDir, ["rev-parse", branch]), tip);
	assert.equal(gitSync(wt, ["reflog", "show", "-1", "--format=%H", branch]), tip);
	const retry = await close(() => {});
	assert.equal(retry.removed, true);
	assert.equal(retry.branchDeleted, true);
	assert.equal(gitSync(sourceDir, ["rev-parse", retry.archiveRef + "^1"]), tip);
});

for (const change of ["new file", "new file after archive", "same size edit", "index only"] as const) {
	it(`actor close preserves a late ${change}`, async t => {
		const { wt, file, close, branch } = await fixture(t);
		const late = change.startsWith("new file") ? path.join(wt, "late") : file;
		if (change === "index only") {
			fs.writeFileSync(file, "staged");
			gitSync(wt, ["add", "README.md"]);
		}
		if (change !== "new file") fs.writeFileSync(file, "before");
		const result = await close(() => {
			fs.writeFileSync(late, "after!");
			if (change === "index only") {
				gitSync(wt, ["add", "README.md"]);
				fs.writeFileSync(file, "before");
			}
		});
		assert.equal(result.removed, false);
		assert.equal(result.branchDeleted, false);
		assert.equal(result.skippedReason, "worktree_changed");
		assert.equal(gitSync(wt, ["branch", "--show-current"]), branch);
		assert.equal(change === "index only" ? gitSync(wt, ["show", ":README.md"]) : fs.readFileSync(late, "utf8"), "after!");
	});
}

it("GC and driver cleanup preserve files written after archival", async t => {
	const { baseDir, driver, handle, wt, file } = await fixture(t);
	let checks = 0;
	const report = await pruneOrphanWorktrees({
		baseDir, gracePeriodMs: 0, activeWorktrees: [], kernelSockPath: null,
		canPrune: async () => {
			if (++checks === 2) fs.writeFileSync(file, "late GC edit");
			return true;
		},
	});
	assert.ok(report.skippedUnsafe.includes(wt));
	assert.equal(fs.readFileSync(file, "utf8"), "late GC edit");
	await assert.rejects(driver.cleanup(handle, {
		deleteBranch: true, forceDeleteBranch: true, skipExecdSessionEvict: true,
		onArchive: () => fs.writeFileSync(file, "late driver edit"),
	}), /changed/i);
	assert.equal(fs.readFileSync(file, "utf8"), "late driver edit");
});

for (const dirty of [true, false]) {
	it(`atomic deletion refuses a new tip at the last Git command (${dirty ? "archived" : "clean"})`, {
		skip: process.platform === "win32" && "uses a POSIX Git shim",
	}, async t => {
		const { sourceDir, branch, file, close } = await fixture(t);
		if (dirty) fs.writeFileSync(file, "archive me");
		const tip = gitSync(sourceDir, ["commit-tree", "HEAD^{tree}", "-p", branch, "-m", "last instant"]);
		const originalPath = process.env.PATH!;
		const root = path.dirname(sourceDir);
		t.after(() => { process.env.PATH = originalPath; });
		fs.writeFileSync(path.join(root, "git"), `#!/bin/sh
set -e
PATH="\${PATH#*:}"
case " $* " in
  *" update-ref --no-deref --stdin "*)
    git -C "$(dirname "$0")/repo" update-ref refs/heads/${branch} ${tip} ;;
esac
exec git "$@"
`, { mode: 0o755 });
		process.env.PATH = root + path.delimiter + originalPath;
		const result = await close(() => {});
		assert.equal(result.archived, dirty);
		assert.equal(result.removed, true);
		assert.equal(result.branchDeleted, false);
		assert.equal(gitSync(sourceDir, ["rev-parse", branch]), tip);
		assert.equal(gitSync(sourceDir, ["reflog", "show", "-1", "--format=%H", branch]), tip);
	});
}

it("leave another Git writer's index lock intact and release prune protection after rollback", async t => {
	const { wt, file, close } = await fixture(t);
	const admin = gitSync(wt, ["rev-parse", "--absolute-git-dir"]);
	const lock = path.join(admin, "index.lock");
	fs.writeFileSync(file, "draft");
	const result = await close(() => fs.writeFileSync(lock, "busy", { flag: "wx" }));
	assert.equal(result.branchDeleted, false);
	assert.equal(result.removed, false);
	assert.equal(fs.readFileSync(lock, "utf8"), "busy");
	assert.equal(fs.existsSync(path.join(admin, "locked")), false);
	assert.equal(fs.readFileSync(file, "utf8"), "draft");
});

it("compare-and-delete keeps a branch that is also checked out elsewhere", async t => {
	const { baseDir, sourceDir, branch, file, close } = await fixture(t);
	const sibling = path.join(baseDir, "sibling");
	gitSync(sourceDir, ["worktree", "add", "--force", sibling, branch]);
	fs.writeFileSync(file, "draft");
	const result = await close(() => {});
	assert.equal(result.removed, true);
	assert.equal(result.archived, true);
	assert.equal(result.branchDeleted, false);
	assert.equal(gitSync(sibling, ["rev-parse", "HEAD"]), gitSync(sourceDir, ["rev-parse", branch]));
});
