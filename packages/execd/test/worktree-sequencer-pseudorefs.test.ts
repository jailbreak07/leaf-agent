import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { StrictSandboxDriver } from "../src/sandbox/driver.ts";
import {
	inspectWorktreeForArchive,
	recoverOrphanedGitPseudoRefs,
	recoverOrphanedGitPseudoRefsSync,
} from "../src/worktree/archive-inspect.ts";
import { tryResolveLiveBwrap } from "./helpers/bwrap.ts";
import { resolveRoRootTmpBase } from "./helpers/ro-root-tmpdir.ts";
import { makeTempDirAsync } from "./helpers/tmp.ts";

const PSEUDO_REFS = ["CHERRY_PICK_HEAD", "REBASE_HEAD"] as const;

function git(cwd: string, args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function pseudoRefPaths(gitDir: string): string[] {
	return PSEUDO_REFS.map(name => path.join(gitDir, name));
}

describe("Git 2.43 worktree pseudo-ref recovery", () => {
	it("heals rebase --continue and cherry-pick --quit leftovers before status/archive checks", async t => {
		if (process.platform !== "linux" || !tryResolveLiveBwrap()) {
			t.skip("requires a live Linux bwrap sandbox");
			return;
		}
		const version = git(process.cwd(), ["--version"]);
		if (!/^git version 2\.43\./.test(version)) {
			t.skip(`requires Git 2.43.x, found ${version}`);
			return;
		}
		const base = resolveRoRootTmpBase({ candidates: [process.cwd(), "/var/tmp"] });
		if (!base) {
			t.skip("requires a writable non-/tmp bwrap bind root");
			return;
		}

		const tmp = await makeTempDirAsync("leaf-pseudorefs-", base);
		const repo = path.join(tmp, "repo");
		const worktree = path.join(tmp, "wt");
		try {
			await fsp.mkdir(repo, { recursive: true });
			git(repo, ["init", "-q", "-b", "main"]);
			git(repo, ["config", "user.name", "Sequencer Test"]);
			git(repo, ["config", "user.email", "sequencer@example.invalid"]);
			await fsp.writeFile(path.join(repo, "f"), "base\n");
			git(repo, ["add", "f"]);
			git(repo, ["commit", "-qm", "base"]);
			const baseOid = git(repo, ["rev-parse", "HEAD"]);
			git(repo, ["worktree", "add", "-q", "-b", "leaf/pseudoref/head", worktree, baseOid]);

			await fsp.writeFile(path.join(repo, "f"), "main\n");
			git(repo, ["commit", "-qam", "main"]);
			await fsp.writeFile(path.join(worktree, "f"), "worker\n");
			git(worktree, ["add", "f"]);
			git(worktree, ["commit", "-qm", "worker"]);

			const driver = new StrictSandboxDriver({ env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
			const sandbox = { cwd: worktree, policy: { worktreeRoot: worktree, writeScope: ["."] } } as const;
			const conflict = await driver.exec({ ...sandbox, command: "git rebase main" });
			assert.equal(conflict.exitCode, 1, "the fixture must stop at a real rebase conflict");

			const continued = await driver.exec({
				...sandbox,
				command: "printf 'worker-resolved\\n' > f && git add f && GIT_EDITOR=true git rebase --continue",
			});
			assert.equal(continued.exitCode, 0, continued.stderr);
			assert.match(`${continued.stdout}\n${continued.stderr}`, /Successfully rebased/);

			const gitDir = path.resolve(worktree, git(worktree, ["rev-parse", "--git-dir"]));
			const pseudoPaths = pseudoRefPaths(gitDir);
			assert.ok(pseudoPaths.every(file => fs.existsSync(file)), "Git 2.43 must reproduce the stranded markers");
			assert.equal(fs.existsSync(path.join(gitDir, "rebase-merge")), false);
			assert.equal(fs.existsSync(path.join(repo, ".git", "packed-refs.lock")), false);

			const status = await driver.exec({ ...sandbox, command: "git status --short --branch" });
			assert.equal(status.exitCode, 0, status.stderr);
			assert.match(status.stdout, /^## leaf\/pseudoref\/head/m);
			assert.doesNotMatch(status.stdout, /cherry-pick|rebase in progress/i);
			assert.ok(pseudoPaths.every(file => !fs.existsSync(file)), "bwrap launch must heal private markers");

			for (const file of pseudoPaths) await fsp.writeFile(file, `${git(worktree, ["rev-parse", "HEAD"])}\n`);
			const quit = await driver.exec({ ...sandbox, command: "git cherry-pick --quit" });
			assert.equal(quit.exitCode, 0, quit.stderr);
			assert.ok(pseudoPaths.every(file => !fs.existsSync(file)), "cherry-pick --quit must see a healed gitDir");

			for (const file of pseudoPaths) await fsp.writeFile(file, `${git(worktree, ["rev-parse", "HEAD"])}\n`);
			const inspection = await inspectWorktreeForArchive(worktree, {
				repoDir: repo,
				targetBranch: "leaf/pseudoref/head",
				worktreeName: "pseudoref",
			});
			assert.equal(inspection.hasTrackedChanges, false);
			assert.equal(inspection.untrackedWithinCap.length, 0);
			assert.equal(inspection.needsArchive, false);
			assert.ok(pseudoPaths.every(file => !fs.existsSync(file)), "archive inspection must heal private markers");

			await fsp.writeFile(path.join(worktree, "f"), "pending-resolution\n");
			git(worktree, ["add", "f"]);
			for (const file of pseudoPaths) await fsp.writeFile(file, `${git(worktree, ["rev-parse", "HEAD"])}\n`);
			assert.deepEqual(recoverOrphanedGitPseudoRefsSync(worktree, gitDir), []);
			assert.ok(pseudoPaths.every(file => fs.existsSync(file)), "staged conflict resolution must preserve markers");
			git(worktree, ["restore", "--staged", "--worktree", "f"]);

			await fsp.mkdir(path.join(gitDir, "rebase-merge"));
			for (const file of pseudoPaths) await fsp.writeFile(file, `${git(worktree, ["rev-parse", "HEAD"])}\n`);
			assert.deepEqual(recoverOrphanedGitPseudoRefsSync(worktree, gitDir), []);
			assert.ok(pseudoPaths.every(file => fs.existsSync(file)), "active rebase metadata must preserve markers");
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

describe("ORIG_HEAD preservation during pseudo-ref recovery", () => {
	it("preserves a deliberate ORIG_HEAD while healing stranded sequencer markers", async () => {
		const tmp = await makeTempDirAsync("leaf-orig-head-");
		const repo = path.join(tmp, "repo");
		const worktree = path.join(tmp, "wt");
		try {
			await fsp.mkdir(repo, { recursive: true });
			git(repo, ["init", "-q", "-b", "main"]);
			git(repo, ["config", "user.name", "Sequencer Test"]);
			git(repo, ["config", "user.email", "sequencer@example.invalid"]);
			await fsp.writeFile(path.join(repo, "f"), "base\n");
			git(repo, ["add", "f"]);
			git(repo, ["commit", "-qm", "base"]);
			const head = git(repo, ["rev-parse", "HEAD"]);
			git(repo, ["worktree", "add", "-q", "-b", "leaf/orig-head/head", worktree, head]);

			const gitDir = path.resolve(worktree, git(worktree, ["rev-parse", "--git-dir"]));
			const origHead = path.join(gitDir, "ORIG_HEAD");
			const cherryPickHead = path.join(gitDir, "CHERRY_PICK_HEAD");
			const rebaseHead = path.join(gitDir, "REBASE_HEAD");
			for (const file of [origHead, cherryPickHead, rebaseHead]) {
				await fsp.writeFile(file, `${head}\n`);
			}

			assert.deepEqual(recoverOrphanedGitPseudoRefsSync(worktree, gitDir), [
				"CHERRY_PICK_HEAD",
				"REBASE_HEAD",
			]);
			assert.equal(fs.existsSync(origHead), true);
			assert.equal(fs.readFileSync(origHead, "utf8"), `${head}\n`);
			assert.equal(fs.existsSync(cherryPickHead), false);
			assert.equal(fs.existsSync(rebaseHead), false);

			await fsp.writeFile(cherryPickHead, `${head}\n`);
			await fsp.writeFile(rebaseHead, `${head}\n`);
			assert.deepEqual(await recoverOrphanedGitPseudoRefs(worktree, gitDir), [
				"CHERRY_PICK_HEAD",
				"REBASE_HEAD",
			]);
			assert.equal(fs.existsSync(origHead), true);
			assert.equal(fs.existsSync(cherryPickHead), false);
			assert.equal(fs.existsSync(rebaseHead), false);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});
