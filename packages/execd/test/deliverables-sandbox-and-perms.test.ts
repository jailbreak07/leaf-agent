import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { applySharedGroupModeToFileHandle, createDeliverablesTurnTracker, ensureIssueDeliverablesDirSync, isForbiddenWritableMountPath, parseIssueDeliverablesDirPath, validateExistingWritableMountDirSync } from "../../platform/src/index.ts";
import { buildPersistentDelegateKey } from "../src/delegate/persistent-pool.ts";
import { createDelegateAdapter, resolveWritableDeliverablesRoots } from "../src/delegate/rpc-runner.ts";
import { buildBwrapArgs, filterRuntimeEnv, LightweightSandboxDriver, prepareAllowedRwBinds, probeBwrapAvailable, resolveBwrapBin, runEdit, runRead, runWrite, sanitizeSandboxChildEnv, type SharedToolRuntimeContext, StrictSandboxDriver } from "../src/index.ts";
import { createSandboxDriver, prepareStrictSandboxLaunch } from "../src/sandbox/driver.ts";
import { generateSeatbeltProfile } from "../src/sandbox/seatbelt.ts";
import { isDeliverablesPath } from "../src/tools/file-tools.ts";
import { extractMountTargets as extractBinds } from "./helpers/bwrap.ts";
import { prepareSetgidFixture } from "./helpers/tmp.ts";

// --- Consolidated deliverables shared group perms tests ---
function hasPosixAclTools(): boolean {
	if (process.platform !== "linux") return false;
	const setRes = spawnSync("setfacl", ["--version"], { stdio: "ignore" });
	const getRes = spawnSync("getfacl", ["--version"], { stdio: "ignore" });
	return setRes.status === 0 && getRes.status === 0;
}

describe("deliverables/ shared-group permissions & POSIX ACL mask preservation", () => {
	const tempDirs: string[] = [];

	function makeTmpDir(prefix = "leaf-i3709-"): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
		tempDirs.push(dir);
		prepareSetgidFixture(dir);
		return dir;
	}

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	function makeWriteCtx(worktreeRoot: string, writeScope: readonly string[] = ["."]): SharedToolRuntimeContext {
		return {
			worktreeRoot,
			cwd: worktreeRoot,
			writeScope,
			sandbox: createSandboxDriver({ mode: "local" }),
			actorId: "worker-i3709",
		};
	}

	it("identifies deliverable file paths without false-positiving on unrelated paths", () => {
		assert.equal(isDeliverablesPath("/work/deliverables/report.html"), true);
		assert.equal(isDeliverablesPath("/work/deliverables/I3709/sub/report.html"), true);
		assert.equal(isDeliverablesPath("/work/src/deliverables-helper.ts"), false);
		assert.equal(isDeliverablesPath("/work/deliverables"), false);
	});

	it("enforces setgid + group-writable modes ONLY at/under deliverables/ and inside writeScope without spilling onto ancestors or sibling private dirs", { skip: process.platform === "win32" }, async () => {
		const root = makeTmpDir();
		fs.chmodSync(root, 0o755);
		const prevUmask = process.umask(0o022);
		try {
			// 1. Scoped write to team/deliverables/I1/out.html must NOT widen ancestor `team/` above deliverables/ or outside writeScope
			const scopedCtx = makeWriteCtx(root, ["team/deliverables"]);
			const scopedRes = await runWrite(
				{ path: "team/deliverables/I1/out.html", content: "<h1>Deliverable</h1>\n" },
				scopedCtx,
			);
			assert.equal(scopedRes.isError, false, scopedRes.text);

			const teamMode = fs.lstatSync(path.join(root, "team")).mode & 0o7777;
			const delivMode = fs.lstatSync(path.join(root, "team", "deliverables")).mode & 0o7777;
			const issueDirMode = fs.lstatSync(path.join(root, "team", "deliverables", "I1")).mode & 0o7777;
			const fileMode = fs.lstatSync(path.join(root, "team", "deliverables", "I1", "out.html")).mode & 0o7777;

			assert.equal(teamMode & 0o2020, 0, `ancestor team/ outside deliverables/ & writeScope must not gain setgid/g+w, got 0o${teamMode.toString(8)}`);
			assert.equal(delivMode & 0o2070, 0o2070, `team/deliverables expected setgid+g+rwx, got 0o${delivMode.toString(8)}`);
			assert.equal(issueDirMode & 0o2070, 0o2070, `team/deliverables/I1 expected setgid+g+rwx, got 0o${issueDirMode.toString(8)}`);
			assert.equal(fileMode & 0o0060, 0o0060, `out.html expected g+rw, got 0o${fileMode.toString(8)}`);
			assert.equal(fileMode & 0o0010, 0, `out.html must not gain g+x, got 0o${fileMode.toString(8)}`);

			// 2. Subsequent write to sibling team/private/local-note.txt must stay 0755/0644 (proves team/ was not poisoned with setgid)
			const fullCtx = makeWriteCtx(root, ["."]);
			const privRes = await runWrite({ path: "team/private/local-note.txt", content: "private\n" }, fullCtx);
			assert.equal(privRes.isError, false, privRes.text);
			const privDirMode = fs.lstatSync(path.join(root, "team", "private")).mode & 0o7777;
			const privFileMode = fs.lstatSync(path.join(root, "team", "private", "local-note.txt")).mode & 0o7777;
			assert.equal(privDirMode & 0o2020, 0, `team/private/ must not gain setgid/g+w, got 0o${privDirMode.toString(8)}`);
			assert.equal(privFileMode & 0o0020, 0, `team/private/local-note.txt must not gain g+w, got 0o${privFileMode.toString(8)}`);

			// 3. Even with full writeScope ["."], newly created ancestor above deliverables/ stays 0755
			const nestedRes = await runWrite(
				{ path: "org/deliverables/I2/summary.html", content: "<p>ok</p>\n" },
				fullCtx,
			);
			assert.equal(nestedRes.isError, false, nestedRes.text);
			const orgMode = fs.lstatSync(path.join(root, "org")).mode & 0o7777;
			assert.equal(orgMode & 0o2020, 0, `ancestor org/ above deliverables/ must not gain setgid/g+w, got 0o${orgMode.toString(8)}`);
			assert.equal(fs.lstatSync(path.join(root, "org", "deliverables")).mode & 0o2070, 0o2070);

			// 4. Non-deliverables write under an explicit setgid shared parent inherits shared-group modes ONLY inside writeScope
			const sharedParent = path.join(root, "shared-collab");
			fs.mkdirSync(sharedParent, { mode: 0o770 });
			fs.chmodSync(sharedParent, 0o2770);
			const sharedRes = await runWrite({ path: "shared-collab/nested/notes.md", content: "shared\n" }, fullCtx);
			assert.equal(sharedRes.isError, false, sharedRes.text);
			const sharedSubMode = fs.lstatSync(path.join(sharedParent, "nested")).mode & 0o7777;
			const sharedFileMode = fs.lstatSync(path.join(sharedParent, "nested", "notes.md")).mode & 0o7777;
			assert.equal(sharedSubMode & 0o2070, 0o2070, `setgid child dir expected setgid+g+rwx, got 0o${sharedSubMode.toString(8)}`);
			assert.equal(sharedFileMode & 0o0060, 0o0060, `setgid child file expected g+rw, got 0o${sharedFileMode.toString(8)}`);
		} finally {
			process.umask(prevUmask);
		}
	});

	it("applies shared permissions only to the opened file after a path swap", { skip: process.platform === "win32" }, async () => {
		const root = makeTmpDir();
		const target = path.join(root, "report");
		const original = path.join(root, "original");
		const handle = await fs.promises.open(target, "wx", 0o600);
		try {
			fs.renameSync(target, original);
			fs.writeFileSync(target, "private", { mode: 0o600 });
			await applySharedGroupModeToFileHandle(handle);
			assert.equal(fs.statSync(original).mode & 0o060, 0o060);
			assert.equal(fs.statSync(target).mode & 0o060, 0);
		} finally {
			await handle.close();
		}
	});

	it("preserves POSIX.1e default ACL mask (rwx / rw-) and other::--- under umask 0022 without mutating pre-existing siblings", { skip: !hasPosixAclTools() }, async () => {
		const root = makeTmpDir();
		const deliverablesRoot = path.join(root, "deliverables");
		fs.mkdirSync(deliverablesRoot, { mode: 0o770 });
		fs.chmodSync(deliverablesRoot, 0o770);
		try {
			execFileSync("setfacl", ["-m", "g::rwx,m::rwx", "-d", "-m", "u::rwx,g::rwx,m::rwx,o::---", deliverablesRoot], {
				stdio: "pipe",
			});
		} catch {
			return; // Filesystem does not support POSIX ACLs
		}

		// Pre-existing sibling with restrictive mode must NOT be touched (no recursive chmod hack!)
		const existingSiblingDir = path.join(deliverablesRoot, "preexisting-legacy");
		fs.mkdirSync(existingSiblingDir, { mode: 0o750 });
		fs.chmodSync(existingSiblingDir, 0o750);
		const existingSiblingModeBefore = fs.lstatSync(existingSiblingDir).mode & 0o7777;

		const ctx = makeWriteCtx(root);
		const prevUmask = process.umask(0o022);
		try {
			// 1. runWrite creates nested subdir + file with 0o2770/mask::rwx and 0o660/mask::rw-
			const res = await runWrite(
				{ path: "deliverables/I3709/sub/summary.html", content: "<!doctype html><html></html>\n" },
				ctx,
			);
			assert.equal(res.isError, false, res.text);

			const issueDir = path.join(deliverablesRoot, "I3709");
			const subDir = path.join(issueDir, "sub");
			const htmlFile = path.join(subDir, "summary.html");

			for (const d of [issueDir, subDir]) {
				const st = fs.lstatSync(d);
				const mode = st.mode & 0o7777;
				assert.equal(mode, 0o2770, `${d}: expected 0o2770 (preserving other::---), got 0o${mode.toString(8)}`);
				const acl = execFileSync("getfacl", ["-p", "--", d], { encoding: "utf8" });
				assert.match(acl, /^mask::rwx$/m, `${d}: ACL mask must not collapse to r-x:\n${acl}`);
				assert.match(acl, /^other::---$/m, `${d}: other::--- must stay closed:\n${acl}`);
			}

			const fileMode = fs.lstatSync(htmlFile).mode & 0o7777;
			assert.equal(fileMode, 0o660, `summary.html: expected 0o660 (preserving other::---), got 0o${fileMode.toString(8)}`);
			const fileAcl = execFileSync("getfacl", ["-p", "--", htmlFile], { encoding: "utf8" });
			assert.match(fileAcl, /^mask::rw-$/m, `summary.html: ACL mask must not collapse to r--:\n${fileAcl}`);
			assert.match(fileAcl, /^other::---$/m, `summary.html: other::--- must stay closed:\n${fileAcl}`);

			// 2. Verify POSIX.1e default ACL overrides umask 0022 even for plain child mkdir/open (no UMask=0002 needed on leaf-execd)
			const shellSub = path.join(issueDir, "plain-umask-0022");
			fs.mkdirSync(shellSub);
			const shellFile = path.join(shellSub, "plain.html");
			fs.writeFileSync(shellFile, "ok\n");
			assert.match(execFileSync("getfacl", ["-p", "--", shellSub], { encoding: "utf8" }), /^mask::rwx$/m);
			assert.match(execFileSync("getfacl", ["-p", "--", shellFile], { encoding: "utf8" }), /^mask::rw-$/m);

			// 3. Pre-existing sibling dir untouched
			assert.equal(
				fs.lstatSync(existingSiblingDir).mode & 0o7777,
				existingSiblingModeBefore,
				"runWrite must never recursively chmod pre-existing sibling directories",
			);
		} finally {
			process.umask(prevUmask);
		}
	});

	it("DelegateAdapter (rpc-runner) normalizes deliverables/ on tool_ended and turn-end within writeScope while skipping out-of-scope and read-only runs", { skip: process.platform === "win32" }, async () => {
		const root = makeTmpDir("leaf-i3709-rpc-");
		const delivDir = path.join(root, "deliverables");
		fs.mkdirSync(delivDir, { mode: 0o770 });
		fs.chmodSync(delivDir, 0o2770);

		let aclEnabled = false;
		if (hasPosixAclTools()) {
			try {
				execFileSync("setfacl", ["-m", "g::rwx,m::rwx", "-d", "-m", "u::rwx,g::rwx,m::rwx,o::---", delivDir], {
					stdio: "pipe",
				});
				aclEnabled = true;
			} catch {
				aclEnabled = false;
			}
		}

		// Mock agy CLI that simulates agy's mkdir(0755) + writeFile(0640) on write_file AND shell run_command
		const mockAgy = path.join(root, "mock-agy.mjs");
		fs.writeFileSync(
			mockAgy,
			`#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const cwd = process.cwd();
const relFile = "deliverables/I3709/sub/worker.html";
const absFile = path.join(cwd, relFile);
console.log(JSON.stringify({ type: "tool_use", id: "call-w1", name: "write_file", input: { file_path: relFile } }));
fs.mkdirSync(path.dirname(absFile), { recursive: true, mode: 0o755 });
fs.writeFileSync(absFile, "<h1>from worker</h1>\\n", { mode: 0o640 });
console.log(JSON.stringify({ type: "tool_result", id: "call-w1", name: "write_file", output: "ok" }));

const shellDir = path.join(cwd, "deliverables/I3709/shell-sub");
const shellFile = path.join(shellDir, "shell.html");
console.log(JSON.stringify({ type: "tool_use", id: "call-sh1", name: "run_command", input: { command: "echo ok > deliverables/I3709/shell-sub/shell.html" } }));
fs.mkdirSync(shellDir, { recursive: true, mode: 0o755 });
fs.writeFileSync(shellFile, "<p>shell</p>\\n", { mode: 0o640 });
console.log(JSON.stringify({ type: "tool_result", id: "call-sh1", name: "run_command", output: "ok" }));

console.log(JSON.stringify({ type: "result", result: "done" }));
`,
			{ mode: 0o755 },
		);

		const adapter = createDelegateAdapter({
			...process.env,
			LEAF_DELEGATE_AGY_BIN: mockAgy,
			LEAF_HARNESS_DRIVER: "agy-stream-json",
		});
		const sandboxDriver = createSandboxDriver({ mode: "local" });
		const prevUmask = process.umask(0o022);
		try {
			// 1. Writable scoped run (`writeScope: ["deliverables"]`) normalizes without touching sibling `deliverables/untouched`
			const untouchedDir = path.join(delivDir, "untouched");
			const untouchedFile = path.join(untouchedDir, "legacy.html");
			fs.mkdirSync(untouchedDir, { mode: 0o750 });
			fs.chmodSync(untouchedDir, 0o750);
			fs.writeFileSync(untouchedFile, "legacy", { mode: 0o640 });
			fs.chmodSync(untouchedFile, 0o640);

			const res = await adapter.run({
				provider: "agy",
				prompt: "write deliverables",
				cwd: root,
				sandboxMode: "workspace_write",
				sandbox: {
					driver: sandboxDriver,
					policy: { worktreeRoot: root, writeScope: ["deliverables/I3709"] },
				},
			});
			assert.equal(res.exitCode, 0, res.stderr);

			const issueDir = path.join(delivDir, "I3709");
			const subDir = path.join(issueDir, "sub");
			const workerFile = path.join(subDir, "worker.html");
			const shellDir = path.join(issueDir, "shell-sub");
			const shellFile = path.join(shellDir, "shell.html");

			for (const d of [issueDir, subDir, shellDir]) {
				const mode = fs.lstatSync(d).mode & 0o7777;
				assert.equal(mode & 0o2070, 0o2070, `${d}: expected setgid+g+rwx, got 0o${mode.toString(8)}`);
				if (aclEnabled) {
					const acl = execFileSync("getfacl", ["-p", "--", d], { encoding: "utf8" });
					assert.match(acl, /^mask::rwx$/m, `${d}: ACL mask must be rwx:\n${acl}`);
					assert.match(acl, /^other::---$/m, `${d}: other::--- must stay closed:\n${acl}`);
				}
			}
			for (const f of [workerFile, shellFile]) {
				const mode = fs.lstatSync(f).mode & 0o7777;
				assert.equal(mode & 0o0060, 0o0060, `${f}: expected g+rw, got 0o${mode.toString(8)}`);
				assert.equal(mode & 0o0010, 0, `${f}: must not gain g+x, got 0o${mode.toString(8)}`);
				if (aclEnabled) {
					const acl = execFileSync("getfacl", ["-p", "--", f], { encoding: "utf8" });
					assert.match(acl, /^mask::rw-$/m, `${f}: ACL mask must be rw-:\n${acl}`);
					assert.match(acl, /^other::---$/m, `${f}: other::--- must stay closed:\n${acl}`);
				}
			}
			// Out-of-scope sibling under deliverables/ must stay untouched!
			assert.equal(fs.lstatSync(untouchedDir).mode & 0o7777, 0o750);
			assert.equal(fs.lstatSync(untouchedFile).mode & 0o7777, 0o640);

			// 2. Read-only run or writeScope excluding deliverables/ must NOT mutate drifted files
			const roRes = await adapter.run({
				provider: "agy",
				prompt: "noop",
				cwd: root,
				sandboxMode: "read_only",
				sandbox: {
					driver: sandboxDriver,
					policy: { worktreeRoot: root, writeScope: [] },
				},
			});
			assert.equal(roRes.exitCode, 0, roRes.stderr);
			assert.equal(fs.lstatSync(untouchedDir).mode & 0o7777, 0o750);
			assert.equal(fs.lstatSync(untouchedFile).mode & 0o7777, 0o640);

			const unrelatedScopeRes = await adapter.run({
				provider: "agy",
				prompt: "noop",
				cwd: root,
				sandboxMode: "workspace_write",
				sandbox: {
					driver: sandboxDriver,
					policy: { worktreeRoot: root, writeScope: ["packages/execd"] },
				},
			});
			assert.equal(unrelatedScopeRes.exitCode, 0, unrelatedScopeRes.stderr);
			assert.equal(fs.lstatSync(untouchedDir).mode & 0o7777, 0o750);
			assert.equal(fs.lstatSync(untouchedFile).mode & 0o7777, 0o640);

			// 3. Glob writeScope (`deliverables/**`) normalizes cleanly while still leaving untouched sibling alone
			fs.chmodSync(workerFile, 0o640);
			const globScopeRes = await adapter.run({
				provider: "agy",
				prompt: "write deliverables via glob scope",
				cwd: root,
				sandboxMode: "workspace_write",
				sandbox: {
					driver: sandboxDriver,
					policy: { worktreeRoot: root, writeScope: ["deliverables/I3709/**"] },
				},
			});
			assert.equal(globScopeRes.exitCode, 0, globScopeRes.stderr);
			assert.equal(fs.lstatSync(workerFile).mode & 0o0060, 0o0060);
			assert.equal(fs.lstatSync(untouchedDir).mode & 0o7777, 0o750);
			assert.equal(fs.lstatSync(untouchedFile).mode & 0o7777, 0o640);
		} finally {
			process.umask(prevUmask);
			await adapter.dispose();
		}
	});

	it("P2: resolveWritableDeliverablesRoots normalizes glob suffixes (/**, /*, **) and ignores unrelated deliverables ancestors above worktreeRoot", { skip: process.platform === "win32" }, () => {
		const root = makeTmpDir("leaf-i3709-roots-");
		const repoUnderDeliv = path.join(root, "deliverables", "project-repo");
		fs.mkdirSync(path.join(repoUnderDeliv, "src"), { recursive: true });
		fs.mkdirSync(path.join(repoUnderDeliv, "deliverables", "I3709"), { recursive: true });

		// Ancestor `deliverables/` above worktreeRoot must NOT cause `src/**` to be treated as deliverables
		assert.deepEqual(resolveWritableDeliverablesRoots(repoUnderDeliv, repoUnderDeliv, ["src/**"]), []);
		// Glob patterns targeting deliverables inside worktreeRoot MUST normalize cleanly before isWithinWriteScope
		assert.deepEqual(
			resolveWritableDeliverablesRoots(repoUnderDeliv, repoUnderDeliv, ["deliverables/**"]),
			[path.join(repoUnderDeliv, "deliverables")],
		);
		assert.deepEqual(
			resolveWritableDeliverablesRoots(repoUnderDeliv, repoUnderDeliv, ["deliverables/I3709/*"]),
			[path.join(repoUnderDeliv, "deliverables", "I3709")],
		);
		assert.deepEqual(
			resolveWritableDeliverablesRoots(repoUnderDeliv, repoUnderDeliv, ["**"]),
			[path.join(repoUnderDeliv, "deliverables")],
		);
		assert.deepEqual(
			resolveWritableDeliverablesRoots(repoUnderDeliv, repoUnderDeliv, []),
			[],
		);
	});
});

// --- Consolidated phase2 issue deliverables sandbox tests ---
function buildScrubbedEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (v === undefined) continue;
		if (/^(?:LEAF|MAGPIE|PI_PLUS|FEISHU)_/i.test(k)) continue;
		out[k] = v;
	}
	return { ...out, ...extra };
}


function extractTmpfsMasks(args: readonly string[]): string[] {
	const dirs: string[] = [];
	for (let i = 0; i < args.length - 3; i += 1) {
		if (args[i] === "--perms" && args[i + 1] === "0000" && args[i + 2] === "--tmpfs") {
			dirs.push(args[i + 3]!);
			i += 3;
		}
	}
	return dirs;
}

const cleanupDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	cleanupDirs.push(dir);
	return fs.realpathSync(dir);
}

afterEach(() => {
	while (cleanupDirs.length > 0) {
		const dir = cleanupDirs.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("Worker-writable issue-scoped deliverables sandbox contract", () => {
	it("1. parseIssueDeliverablesDirPath & ensureIssueDeliverablesDirSync validate strictly and provision 277x dir", () => {
		const tmp = makeTempDir("leaf-i3714-p2-dir-");
		const masterWorkDir = path.join(tmp, "Master");
		fs.mkdirSync(masterWorkDir, { recursive: true });
		const issueDir = path.join(masterWorkDir, "deliverables", "I3714");

		const parsed = parseIssueDeliverablesDirPath(issueDir);
		assert.ok(parsed);
		assert.equal(parsed.issueId, "I3714");
		assert.equal(parsed.baseDir, masterWorkDir);

		// Rejects non-issue directories, parent deliverables/, traversal, system roots, and host $HOME
		assert.equal(parseIssueDeliverablesDirPath(path.join(masterWorkDir, "deliverables")), null);
		assert.equal(parseIssueDeliverablesDirPath(path.join(masterWorkDir, "deliverables", "not-an-issue")), null);
		assert.equal(parseIssueDeliverablesDirPath(path.join(masterWorkDir, "deliverables", "I3714", "sub")), null);
		assert.equal(parseIssueDeliverablesDirPath(`${masterWorkDir}/deliverables/../I3714`), null);
		assert.equal(parseIssueDeliverablesDirPath("/tmp/deliverables/I3714"), null);
		assert.equal(parseIssueDeliverablesDirPath(path.join(os.homedir(), "deliverables", "I3714")), null);

		// Refuses nonexistent base workspace root (never mkdir -p arbitrary roots)
		const missingBaseIssue = path.join(tmp, "does-not-exist", "deliverables", "I3714");
		assert.equal(ensureIssueDeliverablesDirSync(missingBaseIssue), null);
		assert.equal(fs.existsSync(path.join(tmp, "does-not-exist")), false);

		// Creates deliverables under existing base workspace root with shared-group perms
		const ensured = ensureIssueDeliverablesDirSync(issueDir);
		assert.equal(ensured, fs.realpathSync(issueDir));
		assert.equal(fs.statSync(ensured!).isDirectory(), true);
		if (process.platform !== "win32") {
			const mode = fs.statSync(ensured!).mode & 0o7777;
			assert.equal((mode & 0o0070) === 0o0070, true, `expected g+rwx on ${ensured}, got 0o${mode.toString(8)}`);
		}

		// Refuses symlinked issue dir
		const outside = path.join(tmp, "outside");
		fs.mkdirSync(outside, { recursive: true });
		const symlinkIssue = path.join(masterWorkDir, "deliverables", "I9999");
		fs.symlinkSync(outside, symlinkIssue);
		assert.equal(ensureIssueDeliverablesDirSync(symlinkIssue), null);
	});

	it("2. bwrap mounts ONLY issue-scoped rwBinds writable, preserves worktree writeScope & sibling RO isolation, and blocks read-only mode", () => {
		const tmp = makeTempDir("leaf-i3714-p2-bwrap-");
		const worktree = path.join(tmp, "wt-del-1");
		const scopedSubdir = path.join(worktree, "packages", "foo");
		const masterWorkDir = path.join(tmp, "Master");
		const issueDir = path.join(masterWorkDir, "deliverables", "I3714");
		const siblingDir = path.join(masterWorkDir, "deliverables", "I9999");
		const fakeHome = path.join(tmp, "fake-home");
		const sshDir = path.join(fakeHome, ".ssh");
		const symlinkDir = path.join(tmp, "sym-deliv");

		fs.mkdirSync(scopedSubdir, { recursive: true });
		fs.mkdirSync(issueDir, { recursive: true });
		fs.mkdirSync(siblingDir, { recursive: true });
		fs.mkdirSync(sshDir, { recursive: true });
		fs.symlinkSync(siblingDir, symlinkDir);

		const scrubbedEnv = buildScrubbedEnv({ LEAF_DELIVERABLES_DIR: issueDir });

		// Narrow writeScope + issue rwBind: binds scopedSubdir and bound issue deliverables RW, NEVER widens worktree or exposes I9999/deliverables/
		const spec = buildBwrapArgs({
			bwrapBin: "/usr/bin/bwrap",
			command: "/bin/sh",
			args: ["-c", "true"],
			cwd: worktree,
			policy: {
				worktreeRoot: worktree,
				writeScope: ["packages/foo"],
				rwBinds: [issueDir, symlinkDir, "/etc", fakeHome, sshDir],
			},
			env: scrubbedEnv,
			hostEnv: scrubbedEnv,
			hostHomeDir: fakeHome,
		});

		const rwBinds = extractBinds(spec.args, "--bind").map(([, dst]) => dst);
		assert.equal(rwBinds.includes(fs.realpathSync(scopedSubdir)), true);
		assert.equal(rwBinds.includes(fs.realpathSync(issueDir)), true);
		assert.equal(rwBinds.includes(fs.realpathSync(worktree)), false, "must not widen narrow worktree writeScope");
		assert.equal(rwBinds.includes(fs.realpathSync(siblingDir)), false, "must never bind sibling issue dir RW");
		assert.equal(rwBinds.includes(fs.realpathSync(path.dirname(issueDir))), false, "must never bind parent deliverables/ RW");
		assert.equal(rwBinds.includes(symlinkDir), false, "must refuse symlink rwBind");
		assert.equal(rwBinds.includes("/etc"), false, "must refuse system root rwBind");
		assert.equal(rwBinds.includes(fs.realpathSync(fakeHome)), false, "must refuse hostHomeDir rwBind");
		assert.equal(rwBinds.includes(fs.realpathSync(sshDir)), false, "must refuse sensitive .ssh rwBind");

		// Read-only turn (writeScope: []): rwBinds MUST be completely ignored
		const roSpec = buildBwrapArgs({
			bwrapBin: "/usr/bin/bwrap",
			command: "/bin/sh",
			args: ["-c", "true"],
			cwd: worktree,
			policy: {
				worktreeRoot: worktree,
				writeScope: [],
				rwBinds: [issueDir],
			},
			env: scrubbedEnv,
			hostEnv: scrubbedEnv,
			hostHomeDir: fakeHome,
		});
		const roRwBinds = extractBinds(roSpec.args, "--bind").map(([, dst]) => dst);
		assert.equal(roRwBinds.includes(fs.realpathSync(issueDir)), false, "read-only mode must never mount rwBinds");
	});

	it("3. macOS Seatbelt profile allows extraWritablePaths for issue deliverables while keeping worktree scope & homeDir hard-denied", () => {
		const tmp = makeTempDir("leaf-i3714-p2-sb-");
		const worktree = path.join(tmp, "wt");
		const issueDir = path.join(tmp, "Master", "deliverables", "I3714");
		const fakeHome = path.join(tmp, "home");
		fs.mkdirSync(worktree, { recursive: true });
		fs.mkdirSync(issueDir, { recursive: true });
		fs.mkdirSync(fakeHome, { recursive: true });

		const macPolicy = { allowedWorktreeRoots: [worktree], allowNetwork: true };
		const profile = generateSeatbeltProfile({
			homeDir: fakeHome,
			worktreePath: worktree,
			policy: macPolicy,
			tempDir: "/private/tmp/leaf-sandbox-test",
			writeScope: ["packages/foo"],
			extraWritablePaths: [issueDir],
		});
		const expectedSubpath = issueDir.startsWith("/tmp/") ? `/private${issueDir}` : issueDir;
		assert.ok(profile.includes(`(subpath "${expectedSubpath}")`));
		assert.equal(profile.includes(`(subpath "${path.dirname(expectedSubpath)}")`), false);
	});

	it("4. file-tools (runWrite/runEdit/runRead) & prepareAllowedRwBinds allow issue deliverables dir, block siblings & read-only turns", async () => {
		const tmp = makeTempDir("leaf-i3714-p2-ft-");
		const worktree = path.join(tmp, "wt");
		const masterWorkDir = path.join(tmp, "Master");
		const issueDir = path.join(masterWorkDir, "deliverables", "I3714");
		const siblingDir = path.join(masterWorkDir, "deliverables", "I9999");
		fs.mkdirSync(worktree, { recursive: true });
		fs.mkdirSync(masterWorkDir, { recursive: true });
		fs.mkdirSync(siblingDir, { recursive: true });

		// prepareAllowedRwBinds auto-provisions deliverables when writable, strips when read-only
		assert.equal(prepareAllowedRwBinds([issueDir], true), undefined);
		const prepared = prepareAllowedRwBinds([issueDir], false);
		assert.deepEqual(prepared, [fs.realpathSync(issueDir)]);

		const ctx: SharedToolRuntimeContext = {
			worktreeRoot: worktree,
			cwd: worktree,
			writeScope: ["."],
			sandbox: new LightweightSandboxDriver({ mode: "local", env: buildScrubbedEnv() }),
			sandboxPolicy: { rwBinds: prepared },
			actorId: "del-sim-test",
			env: buildScrubbedEnv(),
		};

		const reportPath = path.join(issueDir, "sub", "report.md");
		const writeRes = await runWrite({ path: reportPath, content: "# Report\ninitial\n" }, ctx);
		assert.equal(writeRes.isError, false, writeRes.text);

		const editRes = await runEdit({ path: reportPath, oldText: "initial", newText: "updated" }, ctx);
		assert.equal(editRes.isError, false, editRes.text);

		const readRes = await runRead({ path: reportPath }, ctx);
		assert.equal(readRes.isError, false, readRes.text);
		assert.equal(readRes.text, "# Report\nupdated\n");

		// Sibling issue dir MUST remain blocked for write, edit, and read
		const siblingFile = path.join(siblingDir, "secret.md");
		fs.writeFileSync(siblingFile, "other issue", "utf8");
		assert.equal((await runWrite({ path: path.join(siblingDir, "evil.md"), content: "x" }, ctx)).isError, true);
		assert.equal((await runEdit({ path: siblingFile, oldText: "other", newText: "pwn" }, ctx)).isError, true);
		assert.equal((await runRead({ path: siblingFile }, ctx)).isError, true);

		// Read-only context (writeScope: []) MUST refuse writes even if rwBinds is present
		const roCtx: SharedToolRuntimeContext = { ...ctx, writeScope: [] };
		assert.equal((await runWrite({ path: reportPath, content: "nope" }, roCtx)).isError, true);
	});

	it("5. createDeliverablesTurnTracker normalizes files in external rwBinds deliverables dir & pool key isolates rwBinds + env allowlist", async () => {
		const tmp = makeTempDir("leaf-i3714-p2-track-");
		const worktree = path.join(tmp, "wt");
		const masterWorkDir = path.join(tmp, "Master");
		fs.mkdirSync(masterWorkDir, { recursive: true });
		const issueDir = ensureIssueDeliverablesDirSync(path.join(masterWorkDir, "deliverables", "I3714"))!;
		fs.mkdirSync(worktree, { recursive: true });

		const reportPath = path.join(issueDir, "summary.html");
		fs.writeFileSync(reportPath, "<h1>Hi</h1>", { mode: 0o600 });
		if (process.platform !== "win32") {
			fs.chmodSync(reportPath, 0o600);
		}

		const tracker = createDeliverablesTurnTracker({
			cwd: worktree,
			allowedRoot: worktree,
			extraAllowedRoots: [issueDir],
			writableDeliverablesRoots: [issueDir],
			isPathAllowed: (p) => p.startsWith(issueDir),
		});
		tracker.onToolStarted({ callId: "c1", toolName: "write_file", writing: true, input: { filePath: reportPath } });
		tracker.onToolEnded({ callId: "c1" });
		await tracker.flush();

		if (process.platform !== "win32") {
			const mode = fs.statSync(reportPath).mode & 0o777;
			assert.equal((mode & 0o060) === 0o060, true, `expected g+rw after tracker flush, got 0o${mode.toString(8)}`);
		}

		// PersistentDelegateSessionPool key changes when rwBinds changes
		const k1 = buildPersistentDelegateKey({
			actorId: "del-1", provider: "agy", worktreeRoot: worktree, sandboxMode: "workspace_write",
			interactionMode: "non_interactive", bin: "agy", rwBinds: [issueDir],
		});
		const k2 = buildPersistentDelegateKey({
			actorId: "del-1", provider: "agy", worktreeRoot: worktree, sandboxMode: "workspace_write",
			interactionMode: "non_interactive", bin: "agy", rwBinds: [path.join(masterWorkDir, "deliverables", "I3715")],
		});
		assert.notEqual(k1, k2);

		// Env allowlists preserve LEAF_DELIVERABLES_DIR
		const filtered = filterRuntimeEnv({ LEAF_DELIVERABLES_DIR: issueDir, OPENAI_API_KEY: "sk-secret" });
		assert.equal(filtered.LEAF_DELIVERABLES_DIR, issueDir);
		assert.equal(filtered.OPENAI_API_KEY, undefined);

		const sanitized = sanitizeSandboxChildEnv(buildScrubbedEnv(), { LEAF_DELIVERABLES_DIR: issueDir });
		assert.equal(sanitized.LEAF_DELIVERABLES_DIR, issueDir);
	});

	it("6. R1-P1-1 regression: prepareAllowedRwBinds, bwrap, and file-tools reject '..' traversal without falling through", async () => {
		const tmp = makeTempDir("leaf-i3714-r1-p1-1-");
		const worktree = path.join(tmp, "wt");
		const masterWorkDir = path.join(tmp, "Master");
		const issueDir = path.join(masterWorkDir, "deliverables", "I3714");
		const siblingDir = path.join(masterWorkDir, "deliverables", "I9999");
		fs.mkdirSync(worktree, { recursive: true });
		fs.mkdirSync(issueDir, { recursive: true });
		fs.mkdirSync(siblingDir, { recursive: true });

		const traversalParent = `${issueDir}/..`;
		const traversalSibling = `${issueDir}/../I9999`;

		assert.equal(prepareAllowedRwBinds([traversalParent], false), undefined);
		assert.equal(prepareAllowedRwBinds([traversalSibling], false), undefined);
		assert.equal(prepareAllowedRwBinds([traversalParent, traversalSibling], false), undefined);
		assert.equal(validateExistingWritableMountDirSync(traversalParent), null);
		assert.equal(validateExistingWritableMountDirSync(traversalSibling), null);

		const scrubbedEnv = buildScrubbedEnv();
		const spec = buildBwrapArgs({
			bwrapBin: "/usr/bin/bwrap",
			command: "/bin/sh",
			args: ["-c", "true"],
			cwd: worktree,
			policy: {
				worktreeRoot: worktree,
				writeScope: ["."],
				rwBinds: [traversalParent, traversalSibling],
			},
			env: scrubbedEnv,
			hostEnv: scrubbedEnv,
		});
		const rwBinds = extractBinds(spec.args, "--bind").map(([, dst]) => dst);
		assert.equal(rwBinds.includes(path.dirname(issueDir)), false, "must not bind parent deliverables/ via '..'");
		assert.equal(rwBinds.includes(siblingDir), false, "must not bind sibling I9999 via '..'");

		const ctx: SharedToolRuntimeContext = {
			worktreeRoot: worktree,
			cwd: worktree,
			writeScope: ["."],
			sandbox: new LightweightSandboxDriver({ mode: "local", env: scrubbedEnv }),
			sandboxPolicy: { rwBinds: [traversalParent, traversalSibling] },
			actorId: "del-sim-r1",
			env: scrubbedEnv,
		};
		assert.equal((await runWrite({ path: path.join(siblingDir, "pwn.md"), content: "x" }, ctx)).isError, true);
		assert.equal(fs.existsSync(path.join(siblingDir, "pwn.md")), false);
	});

	it("7. R1-P1-2 regression: intermediate deliverables/ symlink is blocked across platform, bwrap, Seatbelt, and file-tools", async () => {
		const tmp = makeTempDir("leaf-i3714-r1-p1-2-");
		const worktree = path.join(tmp, "wt");
		const victimRoot = path.join(tmp, "victim-root");
		const victimIssue = path.join(victimRoot, "I3714");
		const ws2 = path.join(tmp, "ws2");
		const symWs = path.join(tmp, "sym-ws");
		const realBase = path.join(tmp, "real-base");
		fs.mkdirSync(worktree, { recursive: true });
		fs.mkdirSync(victimIssue, { recursive: true });
		fs.mkdirSync(ws2, { recursive: true });
		fs.mkdirSync(path.join(realBase, "deliverables", "I3714"), { recursive: true });

		// Exact R1 PoC: ws2/deliverables -> victim-root (containing real dir)
		fs.symlinkSync(victimRoot, path.join(ws2, "deliverables"));
		fs.symlinkSync(realBase, symWs);
		const symlinkedDeliverablesIssue = path.join(ws2, "deliverables", "I3714");
		const symlinkedBaseIssue = path.join(symWs, "deliverables", "I3714");

		assert.equal(ensureIssueDeliverablesDirSync(symlinkedDeliverablesIssue), null);
		assert.equal(ensureIssueDeliverablesDirSync(symlinkedBaseIssue), null);
		assert.equal(validateExistingWritableMountDirSync(symlinkedDeliverablesIssue), null);
		assert.equal(validateExistingWritableMountDirSync(symlinkedBaseIssue), null);
		assert.equal(prepareAllowedRwBinds([symlinkedDeliverablesIssue, symlinkedBaseIssue], false), undefined);

		const scrubbedEnv = buildScrubbedEnv();
		const spec = buildBwrapArgs({
			bwrapBin: "/usr/bin/bwrap",
			command: "/bin/sh",
			args: ["-c", "true"],
			cwd: worktree,
			policy: {
				worktreeRoot: worktree,
				writeScope: ["."],
				rwBinds: [symlinkedDeliverablesIssue, symlinkedBaseIssue],
			},
			env: scrubbedEnv,
			hostEnv: scrubbedEnv,
		});
		const rwBinds = extractBinds(spec.args, "--bind").map(([, dst]) => dst);
		assert.equal(rwBinds.includes(victimIssue), false, "bwrap must not follow intermediate deliverables/ symlink");
		assert.equal(rwBinds.includes(path.join(realBase, "deliverables", "I3714")), false, "bwrap must not follow symlinked baseDir");

		const ctx: SharedToolRuntimeContext = {
			worktreeRoot: worktree,
			cwd: worktree,
			writeScope: ["."],
			sandbox: new LightweightSandboxDriver({ mode: "local", env: scrubbedEnv }),
			sandboxPolicy: { rwBinds: [symlinkedDeliverablesIssue, symlinkedBaseIssue] },
			actorId: "del-sim-r1",
			env: scrubbedEnv,
		};
		const writeRes = await runWrite({ path: path.join(symlinkedDeliverablesIssue, "pwn.txt"), content: "escaped" }, ctx);
		assert.equal(writeRes.isError, true);
		assert.equal(fs.existsSync(path.join(victimIssue, "pwn.txt")), false);
	});

	it("8. R1-P1-3 regression: bwrap enforces denyWrite/roBinds ancestors & glob denyRead/denyWrite inside rwBinds (+ Seatbelt roBinds parity)", async () => {
		const tmp = makeTempDir("leaf-i3714-r1-p1-3-");
		const worktree = path.join(tmp, "wt");
		const masterWorkDir = path.join(tmp, "Master");
		const delivRoot = path.join(masterWorkDir, "deliverables");
		const issueDir = path.join(delivRoot, "I3714");
		const secretSubdir = path.join(issueDir, "secrets");
		const certSubdir = path.join(issueDir, "sub");
		fs.mkdirSync(worktree, { recursive: true });
		fs.mkdirSync(secretSubdir, { recursive: true });
		fs.mkdirSync(certSubdir, { recursive: true });

		const envFile = path.join(issueDir, ".env");
		const envExample = path.join(issueDir, ".env.example");
		const keyFile = path.join(issueDir, "private.key");
		const pemFile = path.join(certSubdir, "cert.pem");
		const secretToken = path.join(secretSubdir, "token.json");
		const looseSecretFile = path.join(issueDir, "api-secret.json");
		const policyFile = path.join(issueDir, "policy.json");
		const mcpFile = path.join(issueDir, ".mcp.json");
		const reportFile = path.join(issueDir, "report.md");
		fs.writeFileSync(envFile, "SECRET=from-env\n");
		fs.writeFileSync(envExample, "EXAMPLE=1\n");
		fs.writeFileSync(keyFile, "PRIVATE KEY\n");
		fs.writeFileSync(pemFile, "CERT\n");
		fs.writeFileSync(secretToken, '{"token":"abc"}\n');
		fs.writeFileSync(looseSecretFile, '{"secret":"xyz"}\n');
		fs.writeFileSync(policyFile, "{}\n");
		fs.writeFileSync(mcpFile, "{}\n");
		fs.writeFileSync(reportFile, "# Safe\n");

		const scrubbedEnv = buildScrubbedEnv();

		// 3a. Ancestor denyWrite MUST prevent rwBinds from mounting issueDir RW
		const dwSpec = buildBwrapArgs({
			bwrapBin: "/usr/bin/bwrap",
			command: "/bin/sh",
			args: ["-c", "true"],
			cwd: worktree,
			policy: {
				worktreeRoot: worktree,
				writeScope: ["."],
				rwBinds: [issueDir],
				denyWrite: [delivRoot],
			},
			env: scrubbedEnv,
			hostEnv: scrubbedEnv,
		});
		assert.equal(
			extractBinds(dwSpec.args, "--bind").some(([, dst]) => dst === issueDir),
			false,
			"denyWrite ancestor must prevent rwBinds from mounting issueDir RW",
		);

		// 3b. Ancestor roBinds MUST prevent rwBinds from mounting issueDir RW
		const roAncestorSpec = buildBwrapArgs({
			bwrapBin: "/usr/bin/bwrap",
			command: "/bin/sh",
			args: ["-c", "true"],
			cwd: worktree,
			policy: {
				worktreeRoot: worktree,
				writeScope: ["."],
				rwBinds: [issueDir],
				roBinds: [delivRoot],
			},
			env: scrubbedEnv,
			hostEnv: scrubbedEnv,
		});
		assert.equal(
			extractBinds(roAncestorSpec.args, "--bind").some(([, dst]) => dst === issueDir),
			false,
			"roBinds ancestor must prevent rwBinds from mounting issueDir RW",
		);

		// 3c. Glob & relative denyRead/denyWrite rules MUST mask secrets inside rwBinds
		const maskSpec = buildBwrapArgs({
			bwrapBin: "/usr/bin/bwrap",
			command: "/bin/sh",
			args: ["-c", "true"],
			cwd: worktree,
			policy: {
				worktreeRoot: worktree,
				writeScope: ["."],
				rwBinds: [issueDir],
			},
			env: scrubbedEnv,
			hostEnv: scrubbedEnv,
		});
		const roPairs = extractBinds(maskSpec.args, "--ro-bind");
		const nullMasked = new Set(roPairs.filter(([src]) => src === "/dev/null").map(([, dst]) => dst));
		const roWriteMasked = new Set(roPairs.filter(([src, dst]) => src === dst).map(([, dst]) => dst));
		const tmpfsMasked = new Set(extractTmpfsMasks(maskSpec.args));
		assert.equal(nullMasked.has(envFile), true, ".env inside rwBinds must be masked to /dev/null");
		assert.equal(nullMasked.has(keyFile), true, "*.key inside rwBinds must be masked to /dev/null");
		assert.equal(nullMasked.has(pemFile), true, "*.pem inside rwBinds must be masked to /dev/null");
		assert.equal(nullMasked.has(looseSecretFile), true, "*secret*.json inside rwBinds must be masked to /dev/null");
		assert.equal(
			tmpfsMasked.has(secretSubdir) || nullMasked.has(secretToken),
			true,
			"secrets/ dir (or secrets/token.json) inside rwBinds must be masked",
		);
		assert.equal(roWriteMasked.has(policyFile), true, "policy.json inside rwBinds must be re-mounted RO");
		assert.equal(roWriteMasked.has(mcpFile), true, ".mcp.json inside rwBinds must be re-mounted RO");
		assert.equal(nullMasked.has(envExample), false, ".env.example template must remain readable");
		assert.equal(nullMasked.has(reportFile), false, "normal deliverable report.md must remain readable");

		// 3d. file-tools relative denyWrite rules apply inside rwBinds too
		const ctx: SharedToolRuntimeContext = {
			worktreeRoot: worktree,
			cwd: worktree,
			writeScope: ["."],
			sandbox: new LightweightSandboxDriver({ mode: "local", env: scrubbedEnv }),
			sandboxPolicy: { rwBinds: [issueDir] },
			actorId: "del-sim-r1",
			env: scrubbedEnv,
		};
		assert.equal((await runRead({ path: envFile }, ctx)).isError, true);
		assert.equal((await runWrite({ path: mcpFile, content: "{}" }, ctx)).isError, true);
		assert.equal((await runWrite({ path: path.join(issueDir, ".git", "config"), content: "x" }, ctx)).isError, true);

		// 3e. macOS Seatbelt prepareStrictSandboxLaunch parity: roBinds in deny file-write*, and blocked rwBinds excluded
		const sbTempDir = path.join(tmp, "sb-temp");
		const roDir = path.join(tmp, "ro-bound-dir");
		const blockedByDwDir = path.join(tmp, "dw-parent", "I3714");
		fs.mkdirSync(roDir, { recursive: true });
		fs.mkdirSync(blockedByDwDir, { recursive: true });
		const launch = prepareStrictSandboxLaunch({
			command: "/bin/sh",
			args: ["-c", "true"],
			cwd: worktree,
			policy: {
				worktreeRoot: worktree,
				writeScope: ["."],
				roBinds: [roDir],
				denyWrite: [path.dirname(blockedByDwDir)],
				rwBinds: [issueDir, blockedByDwDir, roDir, "/etc/ssl"],
			},
			env: scrubbedEnv,
			hostEnv: scrubbedEnv,
			platform: "darwin",
			seatbeltBin: "/bin/sh",
			seatbeltTempDir: sbTempDir,
		});
		try {
			const profileIdx = launch.args.indexOf("-f");
			assert.ok(profileIdx >= 0);
			const profileText = fs.readFileSync(launch.args[profileIdx + 1]!, "utf8");
			const norm = (p: string) => (p.startsWith("/tmp/") || p.startsWith("/var/") ? `/private${p}` : p);
			const writeAllowBlock = profileText.slice(
				profileText.indexOf("(allow file-write*"),
				profileText.indexOf(";; Network egress policy"),
			);
			const writeDenyBlock = profileText.slice(profileText.lastIndexOf("(deny file-write*"));
			assert.equal(writeAllowBlock.includes(`(subpath "${norm(issueDir)}")`), true);
			assert.equal(writeAllowBlock.includes(`(subpath "${norm(blockedByDwDir)}")`), false);
			assert.equal(writeAllowBlock.includes(`(subpath "${norm(roDir)}")`), false);
			assert.equal(writeAllowBlock.includes("/etc/ssl"), false);
			assert.equal(writeDenyBlock.includes(`(subpath "${norm(roDir)}")`), true, "Seatbelt must place roBinds in final deny file-write*");
		} finally {
			launch.cleanup?.();
		}
	});

	it("9. R1-P1-4 regression: SSoT prefix containment rejects system & Leaf-state subdirs while allowing legitimate workspace roots", () => {
		const fakeHome = "/home/alice";

		// Forbidden prefix trees (exact AND descendants)
		for (const forbidden of [
			"/etc",
			"/etc/ssl",
			"/etc/cron.d",
			"/private/etc/ssl",
			"/usr",
			"/usr/local/bin",
			"/bin/sh",
			"/sbin/init",
			"/lib/systemd",
			"/lib64/ld.so",
			"/boot/grub",
			"/proc/self",
			"/sys/fs",
			"/dev/shm",
			"/root",
			"/root/sub",
			"/run/leaf",
			"/var/run/docker",
			"/var/lib/leaf",
			"/var/lib/leaf/v4",
			"/var/lib/leaf-dev",
			"/System/Library",
			"/Library/Preferences",
		]) {
			assert.equal(
				isForbiddenWritableMountPath(forbidden, { hostHomeDir: fakeHome }),
				true,
				`expected ${forbidden} to be prefix-forbidden`,
			);
		}

		// Exact-only forbidden roots
		for (const exactForbidden of ["/", "/tmp", "/var", "/home", "/Users", "/srv", "/opt", "/private", "/private/tmp", "/private/var", fakeHome]) {
			assert.equal(
				isForbiddenWritableMountPath(exactForbidden, { hostHomeDir: fakeHome }),
				true,
				`expected exact root ${exactForbidden} to be forbidden`,
			);
		}

		// Issue deliverables paths under system/Leaf-state prefixes MUST be rejected
		assert.equal(parseIssueDeliverablesDirPath("/etc/foo/deliverables/I1", { hostHomeDir: fakeHome }), null);
		assert.equal(parseIssueDeliverablesDirPath("/var/lib/leaf/deliverables/I1", { hostHomeDir: fakeHome }), null);
		assert.equal(parseIssueDeliverablesDirPath("/var/lib/leaf-dev/deliverables/I1", { hostHomeDir: fakeHome }), null);
		assert.equal(parseIssueDeliverablesDirPath("/usr/local/deliverables/I1", { hostHomeDir: fakeHome }), null);
		assert.equal(parseIssueDeliverablesDirPath("/root/work/deliverables/I1", { hostHomeDir: fakeHome }), null);

		// Legitimate workspace roots MUST remain allowed
		for (const allowed of [
			"/tmp/example-workspace/deliverables/I3714",
			"/home/alice/LeafAgent/Master/deliverables/I3714",
			"/Users/alice/LeafAgent/Master/deliverables/I3714",
			"/tmp/ws-test/Master/deliverables/I3714",
			"/var/folders/ab/cd/T/ws-test/Master/deliverables/I3714",
			"/private/tmp/ws-test/Master/deliverables/I3714",
			"/private/var/folders/ab/cd/T/ws-test/Master/deliverables/I3714",
		]) {
			assert.ok(
				parseIssueDeliverablesDirPath(allowed, { hostHomeDir: fakeHome }),
				`expected legitimate workspace path ${allowed} to be allowed`,
			);
		}

		// bwrap & prepareAllowedRwBinds reject real system subdirs like /etc/ssl and /usr/bin
		const tmp = makeTempDir("leaf-i3714-r1-p1-4-");
		const worktree = path.join(tmp, "wt");
		fs.mkdirSync(worktree, { recursive: true });
		const existingSysDirs = ["/etc/ssl", "/usr/bin", "/var/lib/leaf"].filter((p) => fs.existsSync(p));
		assert.equal(prepareAllowedRwBinds([...existingSysDirs, "/var/lib/leaf/deliverables/I1"], false), undefined);
		const scrubbedEnv = buildScrubbedEnv();
		const spec = buildBwrapArgs({
			bwrapBin: "/usr/bin/bwrap",
			command: "/bin/sh",
			args: ["-c", "true"],
			cwd: worktree,
			policy: {
				worktreeRoot: worktree,
				writeScope: ["."],
				rwBinds: existingSysDirs,
			},
			env: scrubbedEnv,
			hostEnv: scrubbedEnv,
		});
		const rwBinds = extractBinds(spec.args, "--bind").map(([, dst]) => dst);
		for (const sysDir of existingSysDirs) {
			assert.equal(rwBinds.includes(sysDir), false, `bwrap must never mount system subdir ${sysDir} RW`);
		}
	});

	it("10. Live Linux bwrap probes: blocks intermediate symlink, ancestor denyWrite, and .env/key reads inside rwBinds while allowing issue writes", async (t) => {
		if (process.platform !== "linux") {
			t.skip("Linux-only live bwrap probe");
			return;
		}
		const scrubbedEnv = buildScrubbedEnv();
		let bwrapBin: string;
		try {
			bwrapBin = resolveBwrapBin(undefined, scrubbedEnv);
			probeBwrapAvailable(bwrapBin, "linux");
		} catch {
			t.skip("bwrap unavailable in this Linux environment");
			return;
		}

		const driver = new StrictSandboxDriver({ env: scrubbedEnv, bwrapBin, platform: "linux" });
		const tmp = makeTempDir("leaf-i3714-live-bwrap-");
		const worktree = path.join(tmp, "wt");
		const master = path.join(tmp, "Master");
		const delivRoot = path.join(master, "deliverables");
		const issueDir = path.join(delivRoot, "I3714");
		const siblingDir = path.join(delivRoot, "I9999");
		const victimRoot = path.join(tmp, "victim-root");
		const victimIssue = path.join(victimRoot, "I3714");
		const ws2 = path.join(tmp, "ws2");
		fs.mkdirSync(worktree, { recursive: true });
		fs.mkdirSync(issueDir, { recursive: true });
		fs.mkdirSync(siblingDir, { recursive: true });
		fs.mkdirSync(victimIssue, { recursive: true });
		fs.mkdirSync(ws2, { recursive: true });
		fs.symlinkSync(victimRoot, path.join(ws2, "deliverables"));
		fs.writeFileSync(path.join(issueDir, ".env"), "SECRET=from-env\n");
		fs.writeFileSync(path.join(issueDir, "private.key"), "KEY=supersecret\n");

		// Probe A: intermediate symlink escape attempt MUST fail
		const symRes = await driver.exec({
			command: `echo escaped > ${JSON.stringify(path.join(victimIssue, "escaped.txt"))}`,
			cwd: worktree,
			policy: {
				worktreeRoot: worktree,
				writeScope: ["."],
				rwBinds: [path.join(ws2, "deliverables", "I3714")],
			},
			env: scrubbedEnv,
		});
		assert.notEqual(symRes.exitCode, 0, "intermediate symlink write must fail under bwrap");
		assert.equal(fs.existsSync(path.join(victimIssue, "escaped.txt")), false);

		// Probe B: ancestor denyWrite MUST block writes inside rwBind
		const dwRes = await driver.exec({
			command: `echo bypassed > ${JSON.stringify(path.join(issueDir, "denywrite-bypass.txt"))}`,
			cwd: worktree,
			policy: {
				worktreeRoot: worktree,
				writeScope: ["."],
				rwBinds: [issueDir],
				denyWrite: [delivRoot],
			},
			env: scrubbedEnv,
		});
		assert.notEqual(dwRes.exitCode, 0, "ancestor denyWrite must block writes inside rwBinds under bwrap");
		assert.equal(fs.existsSync(path.join(issueDir, "denywrite-bypass.txt")), false);

		// Probe C: .env & private.key inside rwBinds MUST NOT leak (masked via /dev/null: either empty EOF or EACCES)
		const secretRes = await driver.exec({
			command: `cat ${JSON.stringify(path.join(issueDir, ".env"))} ${JSON.stringify(path.join(issueDir, "private.key"))}`,
			cwd: worktree,
			policy: {
				worktreeRoot: worktree,
				writeScope: ["."],
				rwBinds: [issueDir],
			},
			env: scrubbedEnv,
		});
		assert.equal(secretRes.stdout, "", ".env and private.key inside rwBinds must never leak contents");
		assert.equal(secretRes.stderr.includes("SECRET=from-env"), false);
		assert.equal(secretRes.stderr.includes("KEY=supersecret"), false);

		const okWrite = await driver.exec({
			command: `printf ok > ${JSON.stringify(path.join(issueDir, "report.md"))}`,
			cwd: worktree,
			policy: {
				worktreeRoot: worktree,
				writeScope: ["."],
				rwBinds: [issueDir],
			},
			env: scrubbedEnv,
		});
		assert.equal(okWrite.exitCode, 0, `expected issue deliverables write to succeed, stderr=${okWrite.stderr}`);
		assert.equal(fs.readFileSync(path.join(issueDir, "report.md"), "utf8"), "ok");

		const siblingWrite = await driver.exec({
			command: `printf evil > ${JSON.stringify(path.join(siblingDir, "evil.md"))}`,
			cwd: worktree,
			policy: {
				worktreeRoot: worktree,
				writeScope: ["."],
				rwBinds: [issueDir],
			},
			env: scrubbedEnv,
		});
		assert.notEqual(siblingWrite.exitCode, 0, "sibling issue dir must remain read-only under bwrap");
		assert.equal(fs.existsSync(path.join(siblingDir, "evil.md")), false);
	});
});
