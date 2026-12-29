import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { MockHarnessDriver, type HarnessOpenOptions } from "../../harness/src/index.ts";
import { createDelegateAdapter } from "../src/delegate/rpc-runner.ts";
import { prepareSandboxExecContext } from "../src/sandbox/background-process.ts";
import { buildBwrapArgs } from "../src/sandbox/bwrap.ts";
import { createSandboxDriver } from "../src/sandbox/driver.ts";
import { DEFAULT_SEATBELT_TEMP_DIR, generateSeatbeltProfile } from "../src/sandbox/seatbelt.ts";
import { isSubpath, runEdit, runRead, runWrite, type SharedToolRuntimeContext } from "../src/tools/file-tools.ts";
import { isSensitiveWorktreeEntry } from "../src/worktree/materialize.ts";
import {
	assertWithinWriteScope,
	isWithinWriteScope,
	WriteScopeViolationError,
} from "../src/worktree/driver.ts";
import { RpcValidationError, validateWorktreeAndWorkDir } from "../src/worktree/validation.ts";
import { tryResolveLiveBwrap } from "./helpers/bwrap.ts";
import { makeTempDir, makeTempDirAsync, rmTempDir } from "./helpers/tmp.ts";

function worktreeFixture(t: TestContext, prefix = "leaf-path-policy-") {
	const tmp = fs.realpathSync(makeTempDir(prefix));
	t.after(() => rmTempDir(tmp));
	const wt = path.join(tmp, "wt");
	const extra = path.join(tmp, "extra");
	fs.mkdirSync(wt, { recursive: true });
	fs.mkdirSync(extra, { recursive: true });
	return { tmp, wt, extra };
}

describe("Path policy, dot-prefixed descendants, and unified blank writeScope read-only enforcement", () => {
	it("keeps external projects read-only across file tools, git status and bwrap", async t => {
		const { wt, extra, tmp } = worktreeFixture(t);
		const other = path.join(tmp, "other");
		fs.mkdirSync(other);
		const file = path.join(extra, "main.ts");
		const secret = path.join(extra, ".env");
		fs.writeFileSync(file, "source");
		fs.writeFileSync(secret, "hidden");
		fs.writeFileSync(path.join(other, "main.ts"), "unselected");
		fs.symlinkSync(other, path.join(extra, "link"), "junction");
		execFileSync("git", ["init", "-q", extra]);
		const policy = { worktreeRoot: wt, writeScope: ["."], roBinds: [extra], fileReadRoots: [extra], readOnlyProjects: [extra] };
		const sandbox = createSandboxDriver({ mode: "local" });
		const ctx = { actorId: "root", sandbox, worktreeRoot: wt, cwd: wt, writeScope: ["."], sandboxPolicy: policy };
		assert.equal((await runRead({ path: file }, ctx)).text, "source");
		for (const target of [secret, path.join(other, "main.ts"), path.join(extra, "link", "main.ts")]) {
			assert.equal((await runRead({ path: target }, ctx)).isError, true, target);
		}
		assert.equal((await runWrite({ path: file, content: "changed" }, ctx)).isError, true);
		assert.equal((await runEdit({ path: file, oldText: "source", newText: "changed" }, ctx)).isError, true);
		const req = { command: "git status --short", cwd: extra, policy };
		const status = await sandbox.exec(req);
		assert.equal(status.exitCode, 0, status.stderr);
		assert.match(status.stdout, /main.ts/);
		await assert.rejects(sandbox.exec({ ...req, command: "git status; echo changed > main.ts" }), /only git status/);
		await assert.rejects(sandbox.exec({ ...req, cwd: other }), /Write scope violation/);
		await assert.rejects(sandbox.exec({ ...req, cwd: path.join(extra, "link") }), /Write scope violation/);
		await assert.rejects(sandbox.exec({ ...req, policy: { ...policy, readOnlyProjects: [] } }), /Write scope violation/);
		assert.equal(fs.readFileSync(file, "utf8"), "source");
		const build = () => buildBwrapArgs({ ...req, bwrapBin: "bwrap", args: [], env: {} }).args;
		const args = build();
		assert.ok(args.some((v, i) => v === "--ro-bind" && args[i + 1] === extra && args[i + 2] === extra));
		assert.ok(args.some((v, i) => v === "--ro-bind" && args[i + 1] === "/dev/null" && args[i + 2] === secret));
		assert.ok(!args.some((v, i) => v === "--bind" && args[i + 2] === extra));
		const local = await sandbox.exec({ ...req, cwd: wt, command: "echo ready",
			policy: { ...policy, roBinds: [wt], readOnlyProjects: [wt] } });
		assert.equal(local.stdout.trim(), "ready");
		const bwrapBin = tryResolveLiveBwrap();
		if (bwrapBin) {
			const strict = createSandboxDriver({ mode: "strict", bwrapBin });
			const checked = await strict.exec(req);
			assert.equal(checked.exitCode, 0, checked.stderr);
			assert.match(checked.stdout, /main.ts/);
			const read = await strict.exec({ ...req, command: "cat main.ts && test ! -s .env" });
			assert.equal(read.exitCode, 0, read.stderr);
			assert.equal(read.stdout, "source");
			const write = await strict.exec({ ...req, command: "echo changed > main.ts" });
			assert.notEqual(write.exitCode, 0);
			assert.equal(fs.readFileSync(file, "utf8"), "source");
		}
		fs.renameSync(extra, extra + "-old");
		fs.symlinkSync(other, extra, "junction");
		assert.equal((await runRead({ path: file }, ctx)).isError, true);
		await assert.rejects(sandbox.exec(req), /redirected/);
		assert.throws(build, /Invalid or denied/);
	});

	it("distinguishes parent traversal from dot-prefixed descendants in worktree checks", (t) => {
		const { wt, extra } = worktreeFixture(t);
		const staging = path.join(wt, "..staging");
		fs.mkdirSync(staging);
		assert.equal(isSubpath(wt, wt), true);
		assert.equal(isSubpath(wt, staging), true);
		assert.equal(isSubpath(wt, path.dirname(wt)), false);
		assert.equal(isSubpath(wt, extra), false);
		assert.equal(isSensitiveWorktreeEntry(path.join(wt, "..dir/.aws/config"), wt), true);
		assert.equal(isSensitiveWorktreeEntry(path.join(wt, "..dir/doc"), wt), false);
		const alias = path.join(extra, "alias");
		fs.symlinkSync(staging, alias);
		for (const root of [staging, alias]) {
			assert.throws(
				() =>
					validateWorktreeAndWorkDir({
						worktreeRoot: root,
						workDir: root,
						tool: "read",
						writeScope: [],
						forbiddenWorktreeRoots: [wt],
					}),
				{ code: "WORKTREE_REJECTED" },
			);
		}
	});

	it("applies directory denies and writable binds to dot-prefixed descendants", async (t) => {
		const { wt, extra } = worktreeFixture(t);
		const ctx = {
			cwd: wt,
			worktreeRoot: wt,
			writeScope: ["."],
			actorId: "worker",
			sandbox: createSandboxDriver({ mode: "local" }),
			env: { LEAF_STATE_DB: path.join(wt, "state") },
			sandboxPolicy: { denyRead: ["private"], denyWrite: ["readonly"], roBinds: [path.join(wt, "ro")], rwBinds: [extra] },
		};
		fs.mkdirSync(path.join(wt, "private"));
		fs.writeFileSync(path.join(wt, "private/..data"), "secret");
		assert.match((await runRead({ path: "private/..data" }, ctx)).text, /read denied/);
		for (const file of ["readonly/..cfg", "ro/..cfg", "state/..cfg", "..nested/.git/hooks/pre-commit"]) {
			const target = path.join(wt, file);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, "original");
			assert.match((await runWrite({ path: file, content: "changed" }, ctx)).text, /write denied/, file);
			assert.match((await runEdit({ path: file, oldText: "original", newText: "changed" }, ctx)).text, /edit denied/, file);
			assert.equal(fs.readFileSync(target, "utf8"), "original");
		}
		const notes = path.join(extra, "..notes.md");
		const result = await runWrite({ path: notes, content: "notes" }, ctx);
		assert.equal(result.isError, false, result.text);
		assert.equal((await runRead({ path: notes }, ctx)).text.trim(), "notes");
	});

	it("blank writeScope entries grant no scope in worktree checks, bwrap or seatbelt", (t) => {
		const { wt, extra } = worktreeFixture(t);
		const src = path.join(wt, "src");
		fs.mkdirSync(src);
		const worktreePath = "/Users/test/worktrees/wt";
		const policy = { allowedWorktreeRoots: [worktreePath], allowNetwork: true };
		for (const blank of ["", "  ", "\t"]) {
			for (const writeScope of [[blank], ["src", blank], [blank, "."]]) {
				const full = writeScope.includes(".");
				const narrow = writeScope.includes("src");
				assert.equal(isWithinWriteScope(wt, path.join(wt, "other"), writeScope), full);
				assert.equal(isWithinWriteScope(wt, src, writeScope), full || narrow);
				const { args } = buildBwrapArgs({
					bwrapBin: "bwrap",
					command: "/bin/true",
					args: [],
					env: {},
					cwd: src,
					policy: { worktreeRoot: wt, writeScope, rwBinds: [extra] },
				});
				const binds = (flag: string, dir: string) => args.some((arg, i) => arg === flag && args[i + 2] === dir);
				assert.equal(binds("--bind", wt), full);
				assert.equal(binds("--ro-bind", wt), !full);
				assert.equal(binds("--bind", src), narrow);
				assert.equal(binds("--bind", extra), full || narrow);
				const profile = generateSeatbeltProfile({
					homeDir: "/Users/test",
					worktreePath,
					policy,
					tempDir: DEFAULT_SEATBELT_TEMP_DIR,
					writeScope,
				});
				const writes = profile.slice(profile.indexOf("(allow file-write*"), profile.indexOf(";; Network egress policy"));
				assert.equal(writes.includes(`(subpath "${worktreePath}")`), full);
				assert.equal(writes.includes(`(subpath "${worktreePath}/src")`), narrow);
			}
		}
	});

	it("file-tools treats whitespace-only writeScope as read-only and blocks rwBinds read/write/edit/mkdir bypass", async (t) => {
		const { tmp: root, wt } = worktreeFixture(t, "leaf-i4018-filetools-");
		const rwBindDir = path.join(root, "deliverables", "I4018");
		fs.mkdirSync(rwBindDir, { recursive: true });
		fs.writeFileSync(path.join(wt, "inside.txt"), "hello-wt\n", "utf8");
		const existingRwFile = path.join(rwBindDir, "existing.txt");
		fs.writeFileSync(existingRwFile, "before\n", "utf8");

		const ctx: SharedToolRuntimeContext = {
			worktreeRoot: wt,
			cwd: wt,
			writeScope: ["  ", "\t"],
			sandbox: createSandboxDriver({ env: { LEAF_SANDBOX_MODE: "local" } }),
			actorId: "worker-i4018",
			sandboxPolicy: { rwBinds: [rwBindDir] },
		};

		const readInside = await runRead({ path: "inside.txt" }, ctx);
		assert.equal(readInside.isError, false);
		assert.equal(readInside.text, "hello-wt\n");

		const writeBind = await runWrite({ path: path.join(rwBindDir, "pwn.txt"), content: "pwn" }, ctx);
		assert.equal(writeBind.isError, true, "runWrite must deny rwBind target for blank writeScope");
		assert.equal(fs.existsSync(path.join(rwBindDir, "pwn.txt")), false);

		const writeBindNested = await runWrite({ path: path.join(rwBindDir, "nested", "pwn.txt"), content: "pwn" }, ctx);
		assert.equal(writeBindNested.isError, true, "runWrite must deny nested mkdir in rwBind for blank writeScope");
		assert.equal(fs.existsSync(path.join(rwBindDir, "nested")), false);

		const editBind = await runEdit({ path: existingRwFile, oldText: "before", newText: "after" }, ctx);
		assert.equal(editBind.isError, true, "runEdit must deny rwBind target for blank writeScope");
		assert.equal(fs.readFileSync(existingRwFile, "utf8"), "before\n");

		const readBind = await runRead({ path: existingRwFile }, ctx);
		assert.equal(readBind.isError, true, "runRead must deny rwBind target for blank writeScope");
	});

	it("prepareSandboxExecContext and validateWorktreeAndWorkDir treat blank writeScope as read-only", async (t) => {
		const { wt } = worktreeFixture(t, "leaf-i4018-validation-");
		const sub = path.join(wt, "sub");
		fs.mkdirSync(sub, { recursive: true });
		const realSub = fs.realpathSync(sub);

		const resRoot = await prepareSandboxExecContext({}, { command: "true", cwd: wt, policy: { worktreeRoot: wt, writeScope: ["  "] } });
		assert.equal(resRoot.safeCwd, wt);
		const resSub = await prepareSandboxExecContext({}, { command: "true", cwd: sub, policy: { worktreeRoot: wt, writeScope: ["", "\t"] } });
		assert.equal(resSub.safeCwd, realSub);
		await assert.rejects(() =>
			prepareSandboxExecContext({}, { command: "true", cwd: path.dirname(wt), policy: { worktreeRoot: wt, writeScope: ["  "] } }),
		);

		for (const tool of ["write", "edit"]) {
			assert.throws(
				() =>
					validateWorktreeAndWorkDir({
						worktreeRoot: wt,
						workDir: wt,
						writeScope: ["  ", ""],
						tool,
						forbiddenWorktreeRoots: [],
					}),
				(err: unknown) => {
					assert.ok(err instanceof RpcValidationError);
					assert.equal(err.code, "WORKTREE_REJECTED");
					assert.match(err.message, /forbidden when writeScope is empty \(read-only\)/);
					return true;
				},
			);
		}
		const bashRes = validateWorktreeAndWorkDir({
			worktreeRoot: wt,
			workDir: wt,
			writeScope: ["  "],
			tool: "bash",
			forbiddenWorktreeRoots: [],
		});
		assert.equal(bashRes.realWorktreeRoot, wt);
		assert.equal(bashRes.realWorkDir, wt);
	});

	it("DelegateAdapter.run clamps workspace_write sandboxMode to read_only when writeScope is whitespace-only", async (t) => {
		const tmp = makeTempDir("leaf-i4018-rpc-runner-");
		t.after(() => rmTempDir(tmp));
		const captured: HarnessOpenOptions[] = [];
		const origOpen = MockHarnessDriver.prototype.open;
		MockHarnessDriver.prototype.open = async function patchedOpen(opts: HarnessOpenOptions) {
			captured.push(opts);
			return origOpen.call(this, opts);
		};
		try {
			const adapter = createDelegateAdapter({ ...process.env });
			const sandbox = createSandboxDriver({ env: { LEAF_SANDBOX_MODE: "local" } });
			const r = await adapter.run({
				provider: "mock",
				prompt: "inspect only via whitespace writeScope",
				cwd: tmp,
				sandboxMode: "workspace_write",
				sandbox: { driver: sandbox, policy: { worktreeRoot: tmp, writeScope: ["  ", ""] } },
			});
			assert.equal(r.exitCode, 0);
			assert.equal(captured[0]?.sandboxMode, "read_only");
		} finally {
			MockHarnessDriver.prototype.open = origOpen;
		}
	});
});

// --- Consolidated from m4d-regressions.test.ts ---
describe("M4-D execd writeScope & symlink adversarial regressions (B-F5, F1-2, W7-1)", () => {
	it("B-F5: writeScope: [] enforces read-only (never falls back to ['.'])", async () => {
		const tmp = await makeTempDirAsync("leaf-m4d-ws-");
		const wt = path.join(tmp, "wt");
		try {
			await fsp.mkdir(wt, { recursive: true });

			assert.throws(
				() => assertWithinWriteScope(wt, "ro.txt", []),
				WriteScopeViolationError,
			);
			assert.throws(
				() => assertWithinWriteScope(wt, ".", []),
				WriteScopeViolationError,
			);
			assert.equal(isWithinWriteScope(wt, "ro.txt", []), false);

			// undefined still uses the default whole-worktree policy
			const okPath = assertWithinWriteScope(wt, "ok.txt", undefined);
			assert.equal(okPath, path.join(fs.realpathSync(wt), "ok.txt"));
		} finally {
			rmTempDir(tmp);
		}
	});

	it("F1-2: resolveRealPathWithMissingLeaf rejects dangling symlinks escaping writeScope and symlink loops", async () => {
		const tmp = await makeTempDirAsync("leaf-f1-2-dangling-");
		const wt = path.join(tmp, "wt");
		const outside = path.join(tmp, "outside");
		try {
			await fsp.mkdir(wt, { recursive: true });
			await fsp.mkdir(outside, { recursive: true });

			// 1. Direct dangling symlink pointing outside worktreeRoot
			const danglingOut = path.join(wt, "dangling-out.txt");
			await fsp.symlink(path.join(outside, "outside-target.txt"), danglingOut);
			assert.throws(
				() => assertWithinWriteScope(wt, "dangling-out.txt", ["."]),
				WriteScopeViolationError,
			);
			assert.equal(isWithinWriteScope(wt, "dangling-out.txt", ["."]), false);

			// 2. Relative dangling symlink escaping worktreeRoot
			const relDangling = path.join(wt, "rel-dangling.txt");
			await fsp.symlink(path.join("..", "outside", "rel-target.txt"), relDangling);
			assert.throws(
				() => assertWithinWriteScope(wt, "rel-dangling.txt", ["."]),
				WriteScopeViolationError,
			);

			// 3. Intermediate dangling symlink directory
			const linkDir = path.join(wt, "linkdir");
			await fsp.symlink(path.join(outside, "missing-dir"), linkDir);
			assert.throws(
				() => assertWithinWriteScope(wt, "linkdir/sub/file.txt", ["."]),
				WriteScopeViolationError,
			);

			// 4. Chained dangling symlinks escaping worktreeRoot
			const chain2 = path.join(wt, "chain2");
			const chain1 = path.join(wt, "chain1");
			await fsp.symlink(path.join(outside, "chain-target.txt"), chain2);
			await fsp.symlink(chain2, chain1);
			assert.throws(
				() => assertWithinWriteScope(wt, "chain1", ["."]),
				WriteScopeViolationError,
			);

			// 5. Symlink loop (ELOOP protection)
			const loopA = path.join(wt, "loop-a");
			const loopB = path.join(wt, "loop-b");
			await fsp.symlink(loopB, loopA);
			await fsp.symlink(loopA, loopB);
			assert.throws(
				() => assertWithinWriteScope(wt, "loop-a", ["."]),
				WriteScopeViolationError,
			);

			// 6. Dangling symlink pointing strictly INSIDE writeScope resolves cleanly
			const danglingIn = path.join(wt, "dangling-in.txt");
			await fsp.symlink(path.join(wt, "real-in.txt"), danglingIn);
			const resolvedIn = assertWithinWriteScope(wt, "dangling-in.txt", ["."]);
			assert.equal(resolvedIn, path.join(fs.realpathSync(wt), "real-in.txt"));
		} finally {
			rmTempDir(tmp);
		}
	});

	it("W7-1: relative dangling symlink inside a symlinked parent dir pointing outside writeScope is rejected", async () => {
		const tmp = await makeTempDirAsync("leaf-w7-parent-sym-");
		const wt = path.join(tmp, "wt");
		const nested = path.join(wt, "sub", "nested");
		const outside = path.join(tmp, "outside");
		try {
			await fsp.mkdir(nested, { recursive: true });
			await fsp.mkdir(outside, { recursive: true });

			// Directory symlink deep inside worktree pointing back to worktree root.
			const linkToWt = path.join(nested, "link-to-wt");
			await fsp.symlink(wt, linkToWt);

			// Relative dangling symlink at wt/escape.txt -> ../outside/escaped.txt.
			// Lexically resolving `wt/sub/nested/link-to-wt/escape.txt` without normalizing
			// the symlinked parent dir first would cancel `link-to-wt` with `..` and falsely
			// resolve inside `wt/sub/nested/outside/escaped.txt`.
			await fsp.symlink(path.join("..", "outside", "escaped.txt"), path.join(wt, "escape.txt"));

			assert.throws(
				() => assertWithinWriteScope(wt, "sub/nested/link-to-wt/escape.txt", ["."]),
				WriteScopeViolationError,
			);
			assert.equal(isWithinWriteScope(wt, "sub/nested/link-to-wt/escape.txt", ["."]), false);

			// Also verify when writeScope is narrowed to ["sub/nested"]: a relative dangling symlink
			// escaping to wt/sibling.txt via link-to-wt must be rejected as outside writeScope.
			await fsp.symlink(path.join(".", "sibling.txt"), path.join(wt, "to-sibling.txt"));
			assert.throws(
				() => assertWithinWriteScope(wt, "sub/nested/link-to-wt/to-sibling.txt", ["sub/nested"]),
				WriteScopeViolationError,
			);

			// Regression: dangling symlink whose own target contains `<symlink>/..` must resolve
			// the intermediate symlink BEFORE applying `..` (not lexically collapse to wt/pwn.txt).
			const outsideSub = path.join(outside, "sub");
			await fsp.mkdir(outsideSub, { recursive: true });
			await fsp.symlink(outsideSub, path.join(wt, "link-sub"));
			await fsp.symlink("link-sub/../pwn.txt", path.join(wt, "sneaky"));
			assert.throws(
				() => assertWithinWriteScope(wt, "sneaky", ["."]),
				WriteScopeViolationError,
			);
			assert.equal(isWithinWriteScope(wt, "sneaky", ["."]), false);
			assert.throws(
				() => assertWithinWriteScope(wt, "link-sub/../pwn.txt", ["."]),
				WriteScopeViolationError,
			);
		} finally {
			rmTempDir(tmp);
		}
	});

	it("enforces read-only write denies on fileReadRoots across symlinked vs canonical spellings", async (t) => {
		if (process.platform === "win32") {
			t.skip("[PLATFORM_ONLY] POSIX symlink alias test requires POSIX");
			return;
		}
		const { wt, extra, tmp } = worktreeFixture(t);
		const aliasExtra = path.join(tmp, "alias-extra");
		fs.symlinkSync(extra, aliasExtra);
		const file = path.join(extra, "main.ts");
		fs.writeFileSync(file, "immutable");
		const sandbox = createSandboxDriver({ mode: "local" });
		const ctx: SharedToolRuntimeContext = {
			actorId: "root",
			sandbox,
			worktreeRoot: wt,
			cwd: wt,
			writeScope: ["."],
			sandboxPolicy: {
				worktreeRoot: wt,
				writeScope: ["."],
				roBinds: [aliasExtra],
				fileReadRoots: [aliasExtra],
			},
		};
		// Even when fileReadRoots uses an aliased path and target uses the canonical path, writes stay blocked.
		const writeRes = await runWrite({ path: file, content: "mutated" }, ctx);
		assert.equal(writeRes.isError, true);
		assert.equal(fs.readFileSync(file, "utf8"), "immutable");
	});
});
