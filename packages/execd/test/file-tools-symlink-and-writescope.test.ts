import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { IDLE_PSI_PATHS } from "../../../scripts/run-tests.mjs";
import { createExecdClient, ExecdClientError } from "../src/client.ts";
import { createExecdDaemon } from "../src/daemon.ts";
import { prepareSandboxExecContext } from "../src/sandbox/background-process.ts";
import { buildBwrapArgs, probeBwrapAvailable, resolveBwrapBin } from "../src/sandbox/bwrap.ts";
import { createSandboxDriver } from "../src/sandbox/driver.ts";
import { DEFAULT_SEATBELT_TEMP_DIR, generateSeatbeltProfile, SeatbeltProfileError } from "../src/sandbox/seatbelt.ts";
import { runEdit, runRead, runWrite, type SharedToolRuntimeContext } from "../src/tools/file-tools.ts";
import { assertWithinWriteScope, assertWorkDirWithinWriteScope, isWithinWriteScope, normalizeWriteScopes, WriteScopeViolationError } from "../src/worktree/scope.ts";
import { RpcValidationError, validateWorktreeAndWorkDir } from "../src/worktree/validation.ts";
import { makeTempDir } from "./helpers/tmp.ts";

// --- Consolidated file tools hardlink special files tests ---
function makeCtx(
	wt: string,
	overrides: Partial<SharedToolRuntimeContext> = {},
): SharedToolRuntimeContext {
	return {
		worktreeRoot: wt,
		cwd: wt,
		writeScope: ["."],
		sandbox: createSandboxDriver({ mode: "local" }),
		actorId: "worker-i3804",
		...overrides,
	};
}

describe("file-tools runWrite & runEdit hardlink (nlink > 1) and non-regular file (isFile + O_NONBLOCK) hardening", () => {
	it("1. blocks hardlinked targets in runWrite and runEdit without truncating or mutating victim files", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i3804-hl-"));
		const wt = path.join(tmp, "wt");
		const outside = path.join(tmp, "outside");
		fs.mkdirSync(path.join(wt, "allowed"), { recursive: true });
		fs.mkdirSync(path.join(wt, "restricted"), { recursive: true });
		fs.mkdirSync(path.join(wt, ".git"), { recursive: true });
		fs.mkdirSync(outside, { recursive: true });

		const outsideVictim = path.join(outside, "victim.txt");
		const outsideContent = "OUTSIDE_SECRET_LINE_DO_NOT_TRUNCATE\n";
		fs.writeFileSync(outsideVictim, outsideContent, "utf8");
		const outsideLink = path.join(wt, "allowed", "outside-hl.txt");
		fs.linkSync(outsideVictim, outsideLink);

		const envFile = path.join(wt, ".env");
		const envContent = "API_KEY=TOP_SECRET_VALUE\n";
		fs.writeFileSync(envFile, envContent, "utf8");
		const envLink = path.join(wt, "allowed", "env-hl.txt");
		fs.linkSync(envFile, envLink);

		const gitConfig = path.join(wt, ".git", "config");
		const gitConfigContent = "[core]\n\trepositoryformatversion = 0\n";
		fs.writeFileSync(gitConfig, gitConfigContent, "utf8");
		const gitLink = path.join(wt, "allowed", "git-hl.txt");
		fs.linkSync(gitConfig, gitLink);

		const restrictedFile = path.join(wt, "restricted", "locked.txt");
		const restrictedContent = "RESTRICTED_SCOPE_CONTENT\n";
		fs.writeFileSync(restrictedFile, restrictedContent, "utf8");
		const scopeLink = path.join(wt, "allowed", "scope-hl.txt");
		fs.linkSync(restrictedFile, scopeLink);

		const ctx = makeCtx(wt, { writeScope: ["allowed"] });

		try {
			const cases: ReadonlyArray<{ rel: string; victimPath: string; original: string; needle: string }> = [
				{ rel: "allowed/outside-hl.txt", victimPath: outsideVictim, original: outsideContent, needle: "OUTSIDE_SECRET" },
				{ rel: "allowed/env-hl.txt", victimPath: envFile, original: envContent, needle: "TOP_SECRET_VALUE" },
				{ rel: "allowed/git-hl.txt", victimPath: gitConfig, original: gitConfigContent, needle: "repositoryformatversion" },
				{ rel: "allowed/scope-hl.txt", victimPath: restrictedFile, original: restrictedContent, needle: "RESTRICTED_SCOPE" },
			];

			for (const c of cases) {
				// runRead baseline parity
				const readRes = await runRead({ path: c.rel }, ctx);
				assert.equal(readRes.isError, true, `runRead must reject hardlink ${c.rel}`);
				assert.match(readRes.text, /hardlink/i);

				// runWrite must reject WITHOUT truncating the target (no O_TRUNC before stat)
				const writeRes = await runWrite({ path: c.rel, content: "OVERWRITTEN" }, ctx);
				assert.equal(writeRes.isError, true, `runWrite must reject hardlink ${c.rel}`);
				assert.match(writeRes.text, /hardlink/i);
				assert.equal(
					fs.readFileSync(c.victimPath, "utf8"),
					c.original,
					`runWrite must leave victim ${c.victimPath} byte-for-byte intact`,
				);

				// runEdit must reject BEFORE reading or truncating the target
				const editRes = await runEdit({ path: c.rel, oldText: c.needle, newText: "PWNED" }, ctx);
				assert.equal(editRes.isError, true, `runEdit must reject hardlink ${c.rel}`);
				assert.match(editRes.text, /hardlink/i);
				assert.doesNotMatch(editRes.text, /TOP_SECRET_VALUE|OUTSIDE_SECRET/);
				assert.equal(
					fs.readFileSync(c.victimPath, "utf8"),
					c.original,
					`runEdit must leave victim ${c.victimPath} byte-for-byte intact`,
				);
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("maps Darwin socket open errors to regular-file denials", async (t) => {
		const wt = makeTempDir("leaf-errno-");
		t.after(() => fsp.rm(wt, { recursive: true, force: true }));
		const target = path.join(wt, "socket");
		fs.writeFileSync(target, "unchanged");
		const open = fsp.open;
		let error: NodeJS.ErrnoException;
		t.mock.method(fsp, "open", async (p: string, flags: number, mode: number) => {
			if (p === target) throw error;
			return open(p, flags, mode);
		});
		for (const fields of [{ errno: -102 }, { code: "Unknown system error -102" }]) {
			error = Object.assign(new Error("open failed"), fields);
			const res = await runWrite({ path: "socket", content: "x" }, makeCtx(wt));
			assert.equal(res.isError, true);
			assert.match(res.text, /not a regular file/);
		}
		assert.equal(fs.readFileSync(target, "utf8"), "unchanged");
	});

	it("2. rejects FIFOs (without and with active reader), UNIX sockets, and directories non-blockingly in runWrite and runEdit", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i3804-special-"));
		const wt = path.join(tmp, "wt");
		const subDir = path.join(wt, "subdir");
		fs.mkdirSync(subDir, { recursive: true });
		const ctx = makeCtx(wt);

		let sockServer: net.Server | null = null;
		let fifoReaderFh: fsp.FileHandle | null = null;

		try {
			// Directory target
			const dirWrite = await runWrite({ path: "subdir", content: "x" }, ctx);
			assert.equal(dirWrite.isError, true, "runWrite must reject directory target");
			assert.match(dirWrite.text, /is a directory/i);

			const dirEdit = await runEdit({ path: "subdir", oldText: "a", newText: "b" }, ctx);
			assert.equal(dirEdit.isError, true, "runEdit must reject directory target");
			assert.match(dirEdit.text, /is a directory/i);

			if (process.platform !== "win32") {
				// FIFO with NO reader: must not block on open(O_WRONLY) or readFile(O_RDWR)
				const fifoPath = path.join(wt, "no-reader.fifo");
				execFileSync("mkfifo", [fifoPath]);

				const t0 = Date.now();
				const fifoWriteNoReader = await runWrite({ path: "no-reader.fifo", content: "hello" }, ctx);
				assert.equal(fifoWriteNoReader.isError, true, "runWrite must reject FIFO with no reader");
				assert.match(fifoWriteNoReader.text, /not a regular file/i);
				assert.ok(Date.now() - t0 < 2000, "runWrite must not hang on FIFO without reader");

				const t1 = Date.now();
				const fifoEditNoReader = await runEdit({ path: "no-reader.fifo", oldText: "a", newText: "b" }, ctx);
				assert.equal(fifoEditNoReader.isError, true, "runEdit must reject FIFO with no reader");
				assert.match(fifoEditNoReader.text, /not a regular file/i);
				assert.ok(Date.now() - t1 < 2000, "runEdit must not hang on FIFO without reader");

				// FIFO WITH an active non-blocking reader: open(O_WRONLY | O_NONBLOCK) succeeds,
				// so fh.stat().isFile() MUST reject before any write occurs.
				const fifoWithReaderPath = path.join(wt, "with-reader.fifo");
				execFileSync("mkfifo", [fifoWithReaderPath]);
				fifoReaderFh = await fsp.open(
					fifoWithReaderPath,
					fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0),
				);

				const t2 = Date.now();
				const fifoWriteWithReader = await runWrite({ path: "with-reader.fifo", content: "LEAK_DATA" }, ctx);
				assert.equal(fifoWriteWithReader.isError, true, "runWrite must reject FIFO even when reader is attached");
				assert.match(fifoWriteWithReader.text, /not a regular file/i);
				assert.ok(Date.now() - t2 < 2000, "runWrite must not hang on FIFO with reader");

				const t3 = Date.now();
				const fifoEditWithReader = await runEdit({ path: "with-reader.fifo", oldText: "a", newText: "b" }, ctx);
				assert.equal(fifoEditWithReader.isError, true, "runEdit must reject FIFO with reader");
				assert.match(fifoEditWithReader.text, /not a regular file/i);
				assert.ok(Date.now() - t3 < 2000, "runEdit must not hang on FIFO with reader");

				// Confirm zero bytes were written to the FIFO (returns 0/EOF after writer closed, or EAGAIN)
				const probeBuf = Buffer.alloc(64);
				try {
					const { bytesRead } = await fifoReaderFh!.read(probeBuf, 0, probeBuf.length, null);
					assert.equal(bytesRead, 0, "No bytes may be written to FIFO when rejected");
				} catch (err) {
					const code = (err as NodeJS.ErrnoException)?.code;
					assert.ok(
						code === "EAGAIN" || code === "EWOULDBLOCK",
						`Expected 0 bytes or EAGAIN on FIFO probe, got: ${String(err)}`,
					);
				}

				// UNIX domain socket inside worktree
				const sockPath = path.join(wt, "ipc.sock");
				sockServer = net.createServer();
				await new Promise<void>((resolve, reject) => {
					sockServer!.once("error", reject);
					sockServer!.listen(sockPath, () => resolve());
				});

				const t4 = Date.now();
				const sockWrite = await runWrite({ path: "ipc.sock", content: "x" }, ctx);
				assert.equal(sockWrite.isError, true, "runWrite must reject UNIX socket");
				assert.match(sockWrite.text, /not a regular file/i);
				assert.ok(Date.now() - t4 < 2000, "runWrite must not hang on UNIX socket");

				const t5 = Date.now();
				const sockEdit = await runEdit({ path: "ipc.sock", oldText: "a", newText: "b" }, ctx);
				assert.equal(sockEdit.isError, true, "runEdit must reject UNIX socket");
				assert.match(sockEdit.text, /not a regular file/i);
				assert.ok(Date.now() - t5 < 2000, "runEdit must not hang on UNIX socket");
			}
		} finally {
			if (fifoReaderFh) await fifoReaderFh.close().catch(() => {});
			if (sockServer) {
				await new Promise<void>((resolve) => sockServer!.close(() => resolve()));
			}
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("3. blocks symlink escapes, cyclic symlinks, and symlinks chained to hardlinks or FIFOs in runWrite and runEdit", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i3804-sym-"));
		const wt = path.join(tmp, "wt");
		const outside = path.join(tmp, "outside");
		fs.mkdirSync(path.join(wt, "allowed"), { recursive: true });
		fs.mkdirSync(path.join(wt, "restricted"), { recursive: true });
		fs.mkdirSync(outside, { recursive: true });

		const outsideFile = path.join(outside, "secret.txt");
		fs.writeFileSync(outsideFile, "OUTSIDE_ORIG\n", "utf8");
		const restrictedFile = path.join(wt, "restricted", "priv.txt");
		fs.writeFileSync(restrictedFile, "RESTRICTED_ORIG\n", "utf8");
		const envFile = path.join(wt, ".env");
		fs.writeFileSync(envFile, "SECRET=KEEP\n", "utf8");

		// Symlink escaping worktreeRoot (existing & dangling)
		fs.symlinkSync(outsideFile, path.join(wt, "allowed", "sym-outside.txt"));
		fs.symlinkSync(path.join(outside, "dangling-new.txt"), path.join(wt, "allowed", "sym-dangling-out.txt"));
		// Symlink escaping narrow writeScope
		fs.symlinkSync(restrictedFile, path.join(wt, "allowed", "sym-restricted.txt"));
		// Symlink to denyRead/denyWrite target
		fs.symlinkSync(envFile, path.join(wt, "allowed", "sym-env.txt"));
		// Symlink loop
		fs.symlinkSync("loop-b", path.join(wt, "allowed", "loop-a"));
		fs.symlinkSync("loop-a", path.join(wt, "allowed", "loop-b"));
		// Symlink -> hardlink -> outside file
		const hlAlias = path.join(wt, "allowed", "hl-outside.txt");
		fs.linkSync(outsideFile, hlAlias);
		fs.symlinkSync(hlAlias, path.join(wt, "allowed", "sym-to-hl.txt"));

		if (process.platform !== "win32") {
			const fifoPath = path.join(wt, "allowed", "inner.fifo");
			execFileSync("mkfifo", [fifoPath]);
			fs.symlinkSync(fifoPath, path.join(wt, "allowed", "sym-to-fifo"));
		}

		const ctx = makeCtx(wt, { writeScope: ["allowed"] });

		try {
			for (const rel of [
				"allowed/sym-outside.txt",
				"allowed/sym-dangling-out.txt",
				"allowed/sym-restricted.txt",
				"allowed/sym-env.txt",
				"allowed/loop-a",
				"allowed/sym-to-hl.txt",
			]) {
				const w = await runWrite({ path: rel, content: "PWNED" }, ctx);
				assert.equal(w.isError, true, `runWrite must reject symlink vector ${rel}`);

				const e = await runEdit({ path: rel, oldText: "ORIG", newText: "PWNED" }, ctx);
				assert.equal(e.isError, true, `runEdit must reject symlink vector ${rel}`);
			}

			// Symlink to hardlink specifically triggers hardlink rejection
			const symHlWrite = await runWrite({ path: "allowed/sym-to-hl.txt", content: "PWNED" }, ctx);
			assert.match(symHlWrite.text, /hardlink/i);
			const symHlEdit = await runEdit({ path: "allowed/sym-to-hl.txt", oldText: "OUTSIDE_ORIG", newText: "PWNED" }, ctx);
			assert.match(symHlEdit.text, /hardlink/i);

			if (process.platform !== "win32") {
				const t0 = Date.now();
				const symFifoWrite = await runWrite({ path: "allowed/sym-to-fifo", content: "x" }, ctx);
				assert.equal(symFifoWrite.isError, true);
				assert.match(symFifoWrite.text, /not a regular file/i);
				assert.ok(Date.now() - t0 < 2000);

				const t1 = Date.now();
				const symFifoEdit = await runEdit({ path: "allowed/sym-to-fifo", oldText: "a", newText: "b" }, ctx);
				assert.equal(symFifoEdit.isError, true);
				assert.match(symFifoEdit.text, /not a regular file/i);
				assert.ok(Date.now() - t1 < 2000);
			}

			assert.equal(fs.readFileSync(outsideFile, "utf8"), "OUTSIDE_ORIG\n");
			assert.equal(fs.existsSync(path.join(outside, "dangling-new.txt")), false);
			assert.equal(fs.readFileSync(restrictedFile, "utf8"), "RESTRICTED_ORIG\n");
			assert.equal(fs.readFileSync(envFile, "utf8"), "SECRET=KEEP\n");
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("4. closes TOCTOU race windows: O_NOFOLLOW blocks pre-open symlink swap, and post-open lstat blocks concurrent hardlinking before truncation", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i3804-toctou-"));
		const wt = path.join(tmp, "wt");
		const outside = path.join(tmp, "outside");
		fs.mkdirSync(wt, { recursive: true });
		fs.mkdirSync(outside, { recursive: true });

		const realWt = fs.realpathSync(wt);
		const outsideVictim = path.join(outside, "toctou-victim.txt");
		fs.writeFileSync(outsideVictim, "VICTIM_INTACT\n", "utf8");
		const ctx = makeCtx(wt);

		const origOpen = fsp.open;
		const origLstat = fsp.lstat;

		try {
			// 4a. Pre-open symlink swap on runWrite & runEdit -> O_NOFOLLOW rejects with ELOOP
			for (const op of ["write", "edit"] as const) {
				const targetFile = path.join(realWt, `swap-${op}.txt`);
				fs.writeFileSync(targetFile, "ORIGINAL_DATA\n", "utf8");
				let swapped = false;
				(fsp as { open: typeof fsp.open }).open = (async (p, flags, mode) => {
					if (!swapped && path.resolve(String(p)) === targetFile) {
						swapped = true;
						fs.unlinkSync(targetFile);
						fs.symlinkSync(outsideVictim, targetFile);
					}
					return origOpen.call(fsp, p, flags, mode);
				}) as typeof fsp.open;

				const res =
					op === "write"
						? await runWrite({ path: `swap-${op}.txt`, content: "PWNED" }, ctx)
						: await runEdit({ path: `swap-${op}.txt`, oldText: "ORIGINAL_DATA", newText: "PWNED" }, ctx);
				(fsp as { open: typeof fsp.open }).open = origOpen;

				assert.equal(swapped, true, `expected TOCTOU swap hook to trigger for ${op}`);
				assert.equal(res.isError, true, `run${op} must reject pre-open symlink swap via O_NOFOLLOW`);
				assert.match(res.text, /symbolic link|ELOOP/i);
				assert.equal(fs.readFileSync(outsideVictim, "utf8"), "VICTIM_INTACT\n");
			}

			// 4b. Concurrent hardlink added right after fsp.open and before postLstat in runWrite
			{
				const raceWriteFile = path.join(realWt, "race-write.txt");
				const raceWriteLink = path.join(realWt, "race-write-hl.txt");
				fs.writeFileSync(raceWriteFile, "PRESERVE_ME_WRITE\n", "utf8");
				let linked = false;
				(fsp as { lstat: typeof fsp.lstat }).lstat = (async (p, opts) => {
					if (!linked && path.resolve(String(p)) === raceWriteFile) {
						linked = true;
						fs.linkSync(raceWriteFile, raceWriteLink);
					}
					return origLstat.call(fsp, p, opts as never);
				}) as typeof fsp.lstat;

				const res = await runWrite({ path: "race-write.txt", content: "CORRUPTED" }, ctx);
				(fsp as { lstat: typeof fsp.lstat }).lstat = origLstat;

				assert.equal(linked, true);
				assert.equal(res.isError, true, "runWrite must reject concurrent hardlink via post-open lstat");
				assert.match(res.text, /changed or hardlinked/i);
				assert.equal(fs.readFileSync(raceWriteFile, "utf8"), "PRESERVE_ME_WRITE\n");
				assert.equal(fs.readFileSync(raceWriteLink, "utf8"), "PRESERVE_ME_WRITE\n");
			}

			// 4c. Concurrent hardlink added during runEdit AFTER readFile and BEFORE truncate(0)
			{
				const raceEditFile = path.join(realWt, "race-edit.txt");
				const raceEditLink = path.join(realWt, "race-edit-hl.txt");
				fs.writeFileSync(raceEditFile, "PRESERVE_ME_EDIT\n", "utf8");
				let lstatCalls = 0;
				(fsp as { lstat: typeof fsp.lstat }).lstat = (async (p, opts) => {
					if (path.resolve(String(p)) === raceEditFile) {
						lstatCalls += 1;
						if (lstatCalls === 2) {
							fs.linkSync(raceEditFile, raceEditLink);
						}
					}
					return origLstat.call(fsp, p, opts as never);
				}) as typeof fsp.lstat;

				const res = await runEdit({ path: "race-edit.txt", oldText: "PRESERVE_ME_EDIT", newText: "CORRUPTED" }, ctx);
				(fsp as { lstat: typeof fsp.lstat }).lstat = origLstat;

				assert.equal(lstatCalls, 2, "expected pre-read and pre-write lstat verification in runEdit");
				assert.equal(res.isError, true, "runEdit must reject hardlink created between read and write");
				assert.match(res.text, /hardlink/i);
				assert.equal(fs.readFileSync(raceEditFile, "utf8"), "PRESERVE_ME_EDIT\n");
				assert.equal(fs.readFileSync(raceEditLink, "utf8"), "PRESERVE_ME_EDIT\n");
			}
		} finally {
			(fsp as { open: typeof fsp.open }).open = origOpen;
			(fsp as { lstat: typeof fsp.lstat }).lstat = origLstat;
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("5. preserves normal regular-file create, shrink-overwrite, empty-overwrite, and edit semantics", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i3804-normal-"));
		const wt = path.join(tmp, "wt");
		fs.mkdirSync(wt, { recursive: true });
		const ctx = makeCtx(wt);

		try {
			// Create new nested file
			const w1 = await runWrite({ path: "nested/doc.txt", content: "alpha beta gamma delta\n" }, ctx);
			assert.equal(w1.isError, false, w1.text);
			assert.equal(fs.readFileSync(path.join(wt, "nested/doc.txt"), "utf8"), "alpha beta gamma delta\n");

			// Overwrite longer file with shorter content (verifies explicit truncate(0) without O_TRUNC)
			const w2 = await runWrite({ path: "nested/doc.txt", content: "short\n" }, ctx);
			assert.equal(w2.isError, false, w2.text);
			assert.equal(fs.readFileSync(path.join(wt, "nested/doc.txt"), "utf8"), "short\n");

			// Edit normal file (expand & shrink)
			const e1 = await runEdit({ path: "nested/doc.txt", oldText: "short", newText: "expanded-value-12345" }, ctx);
			assert.equal(e1.isError, false, e1.text);
			assert.equal(fs.readFileSync(path.join(wt, "nested/doc.txt"), "utf8"), "expanded-value-12345\n");

			const e2 = await runEdit({ path: "nested/doc.txt", oldText: "expanded-value-12345", newText: "ok" }, ctx);
			assert.equal(e2.isError, false, e2.text);
			assert.equal(fs.readFileSync(path.join(wt, "nested/doc.txt"), "utf8"), "ok\n");

			// Overwrite with empty string
			const w3 = await runWrite({ path: "nested/doc.txt", content: "" }, ctx);
			assert.equal(w3.isError, false, w3.text);
			assert.equal(fs.readFileSync(path.join(wt, "nested/doc.txt"), "utf8"), "");
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

// --- Consolidated glob and subdir writescope tests ---
function collectBindTargets(args: readonly string[], flag: "--bind" | "--ro-bind"): string[] {
	const out: string[] = [];
	for (let i = 0; i < args.length - 2; i += 1) {
		if (args[i] === flag) {
			out.push(args[i + 2]!);
			i += 2;
		}
	}
	return out;
}

describe("Glob & subdirectory writeScope across scope.ts, validation, file-tools, bwrap, and seatbelt", () => {
	it("assertWithinWriteScope / normalizeWriteScopes allow valid glob & subdir targets and reject out-of-scope, root, traversal, and symlink escapes", () => {
		const root = makeTempDir("leaf-i4196-scope-");
		const wt = path.join(root, "wt");
		const outside = path.join(root, "outside");
		try {
			fs.mkdirSync(path.join(wt, "src", "deep"), { recursive: true });
			fs.mkdirSync(path.join(wt, "src2"), { recursive: true });
			fs.mkdirSync(path.join(wt, "other"), { recursive: true });
			fs.mkdirSync(path.join(wt, "packages", "a", "src"), { recursive: true });
			fs.mkdirSync(path.join(wt, "packages", "b", "src"), { recursive: true });
			fs.mkdirSync(path.join(wt, "packages", "c", "src"), { recursive: true });
			fs.mkdirSync(outside, { recursive: true });
			fs.writeFileSync(path.join(wt, "README.md"), "root\n", "utf8");
			fs.writeFileSync(path.join(wt, "src", "index.ts"), "export {};\n", "utf8");
			fs.writeFileSync(path.join(wt, "src", "deep", "nested.ts"), "export {};\n", "utf8");
			fs.writeFileSync(path.join(wt, "src", "note.js"), "console.log(1);\n", "utf8");
			fs.writeFileSync(path.join(wt, "package.json"), "{}\n", "utf8");
			fs.symlinkSync(outside, path.join(wt, "src", "escape-out"));
			fs.symlinkSync(path.join(wt, "other"), path.join(wt, "src", "escape-sibling"));

			const realWt = fs.realpathSync(wt);

			// 1. Recursive directory glob `src/**` and `./src/**` and absolute `${wt}/src/**`
			for (const scope of [["src/**"], ["./src/**"], [`${wt}/src/**`]]) {
				assert.equal(assertWithinWriteScope(wt, "src/index.ts", scope), path.join(realWt, "src", "index.ts"));
				assert.equal(
					assertWithinWriteScope(wt, "src/deep/nested.ts", scope),
					path.join(realWt, "src", "deep", "nested.ts"),
				);
				assert.equal(
					assertWithinWriteScope(wt, "src/newdir/created.ts", scope),
					path.join(realWt, "src", "newdir", "created.ts"),
				);
				assert.equal(assertWithinWriteScope(wt, "src", scope), path.join(realWt, "src"));
				assert.throws(() => assertWithinWriteScope(wt, "README.md", scope), WriteScopeViolationError);
				assert.throws(() => assertWithinWriteScope(wt, "src2/a.ts", scope), WriteScopeViolationError);
				assert.throws(() => assertWithinWriteScope(wt, "other/a.ts", scope), WriteScopeViolationError);
				assert.throws(() => assertWithinWriteScope(wt, "../outside/a.ts", scope), WriteScopeViolationError);
				assert.throws(() => assertWithinWriteScope(wt, "src/escape-out/pwn.ts", scope), WriteScopeViolationError);
				assert.throws(() => assertWithinWriteScope(wt, "src/escape-sibling/pwn.ts", scope), WriteScopeViolationError);
			}

			// Trailing `/**` on an existing regular file must not match that file itself
			assert.throws(() => assertWithinWriteScope(wt, "package.json", ["package.json/**"]), WriteScopeViolationError);

			// 2. Full-worktree globs `**`, `./**`, `${wt}/**`
			for (const scope of [["**"], ["./**"], [`${wt}/**`]]) {
				assert.equal(assertWithinWriteScope(wt, "README.md", scope), path.join(realWt, "README.md"));
				assert.equal(assertWithinWriteScope(wt, "src/deep/nested.ts", scope), path.join(realWt, "src", "deep", "nested.ts"));
				assert.throws(() => assertWithinWriteScope(wt, "../outside/pwn.txt", scope), WriteScopeViolationError);
				assert.throws(() => assertWithinWriteScope(wt, "src/escape-out/pwn.txt", scope), WriteScopeViolationError);
			}

			// 3. Single-level, extension, and middle globs
			assert.equal(isWithinWriteScope(wt, "README.md", ["*"]), true);
			assert.equal(isWithinWriteScope(wt, "src/index.ts", ["*"]), false);
			assert.equal(isWithinWriteScope(wt, "src/index.ts", ["src/*"]), true);
			assert.equal(isWithinWriteScope(wt, "src/deep/nested.ts", ["src/*"]), false);
			assert.equal(isWithinWriteScope(wt, "src/index.ts", ["src/*.ts"]), true);
			assert.equal(isWithinWriteScope(wt, "src/note.js", ["src/*.ts"]), false);
			assert.equal(isWithinWriteScope(wt, "src/deep/nested.ts", ["src/*.ts"]), false);
			assert.equal(isWithinWriteScope(wt, "src/index.ts", ["src/**/*.ts"]), true);
			assert.equal(isWithinWriteScope(wt, "src/deep/nested.ts", ["src/**/*.ts"]), true);
			assert.equal(isWithinWriteScope(wt, "src/note.js", ["src/**/*.ts"]), false);
			assert.equal(isWithinWriteScope(wt, "packages/a/src/x.ts", ["packages/*/src/**"]), true);
			assert.equal(isWithinWriteScope(wt, "packages/a/test/x.ts", ["packages/*/src/**"]), false);

			// 4. Brace alternation `packages/{a,b}/**`
			assert.equal(isWithinWriteScope(wt, "packages/a/src/x.ts", ["packages/{a,b}/**"]), true);
			assert.equal(isWithinWriteScope(wt, "packages/b/src/y.ts", ["packages/{a,b}/**"]), true);
			assert.equal(isWithinWriteScope(wt, "packages/c/src/z.ts", ["packages/{a,b}/**"]), false);
			assert.equal(isWithinWriteScope(wt, "packages/a/src/x.ts", ["packages/{a,}/**"]), false);
			assert.equal(isWithinWriteScope(wt, "outside/x.ts", ["packages/{..,a}/**"]), false);

			// 5. Subdirectory writeScope `["src"]`
			assert.equal(assertWithinWriteScope(wt, "src/deep/nested.ts", ["src"]), path.join(realWt, "src", "deep", "nested.ts"));
			assert.throws(() => assertWithinWriteScope(wt, "README.md", ["src"]), WriteScopeViolationError);
			assert.throws(() => assertWithinWriteScope(wt, "src2/a.ts", ["src"]), WriteScopeViolationError);

			// 6. Hostile / root / traversal globs rejected fail-closed
			for (const bad of ["/", "/*", "/**", "/etc/**", "../outside/**", "src/**/../outside", "src/escape-out/**"]) {
				assert.equal(isWithinWriteScope(wt, "src/index.ts", [bad]), false, `expected ${bad} to be rejected`);
				assert.throws(() => normalizeWriteScopes(wt, [bad]), WriteScopeViolationError, `expected normalizeWriteScopes to reject ${bad}`);
			}

			// 7. normalizeWriteScopes returns deduplicated resolved base dirs
			assert.deepEqual(normalizeWriteScopes(wt, ["**"]), [realWt]);
			assert.deepEqual(normalizeWriteScopes(wt, ["src/**"]), [path.join(realWt, "src")]);
			assert.deepEqual(normalizeWriteScopes(wt, ["packages/{a,b}/**"]), [
				path.join(realWt, "packages", "a"),
				path.join(realWt, "packages", "b"),
			]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("file-tools (runWrite/runEdit/runRead) work with cwd=worktreeRoot and glob or subdir writeScope", async () => {
		const wt = makeTempDir("leaf-i4196-filetools-");
		try {
			fs.mkdirSync(path.join(wt, "src"), { recursive: true });
			fs.mkdirSync(path.join(wt, "docs"), { recursive: true });
			fs.writeFileSync(path.join(wt, "src", "app.ts"), "const v = 1;\n", "utf8");
			fs.writeFileSync(path.join(wt, "docs", "readme.md"), "doc\n", "utf8");

			const sandbox = createSandboxDriver({ mode: "local" });
			for (const writeScope of [["src/**"], ["src"], ["**"]] as const) {
				const ctx: SharedToolRuntimeContext = {
					worktreeRoot: wt,
					cwd: wt,
					writeScope,
					sandbox,
					actorId: "worker-i4196",
				};

				const wr = await runWrite({ path: "src/created.ts", content: "export const ok = 1;\n" }, ctx);
				assert.equal(wr.isError, false, `writeScope=${JSON.stringify(writeScope)}: ${wr.text}`);

				const ed = await runEdit(
					{ path: "src/created.ts", oldText: "ok = 1", newText: "ok = 2" },
					ctx,
				);
				assert.equal(ed.isError, false, `writeScope=${JSON.stringify(writeScope)}: ${ed.text}`);

				// Reading docs/ is always allowed inside worktreeRoot
				const rd = await runRead({ path: "docs/readme.md" }, ctx);
				assert.equal(rd.isError, false);
				assert.equal(rd.text.trim(), "doc");

				// Writing docs/ must fail for narrowed scopes and succeed for `**`
				const wrDocs = await runWrite({ path: "docs/out.md", content: "x\n" }, ctx);
				if (writeScope[0] === "**") {
					assert.equal(wrDocs.isError, false, wrDocs.text);
				} else {
					assert.equal(wrDocs.isError, true, `expected docs write denied for ${JSON.stringify(writeScope)}`);
				}
			}
		} finally {
			fs.rmSync(wt, { recursive: true, force: true });
		}
	});

	it("validateWorktreeAndWorkDir & prepareSandboxExecContext allow workDir=worktreeRoot and ancestors for subdir/glob writeScope while rejecting disjoint subdirs and escapes", async () => {
		const root = makeTempDir("leaf-i4196-val-");
		const wt = path.join(root, "wt");
		const outside = path.join(root, "outside");
		try {
			const srcSub = path.join(wt, "packages", "execd", "src");
			const pkgDir = path.join(wt, "packages", "execd");
			const otherDir = path.join(wt, "other");
			fs.mkdirSync(srcSub, { recursive: true });
			fs.mkdirSync(otherDir, { recursive: true });
			fs.mkdirSync(outside, { recursive: true });
			const realWt = fs.realpathSync(wt);
			const realPkg = fs.realpathSync(pkgDir);
			const realSrcSub = fs.realpathSync(srcSub);

			// workDir === worktreeRoot MUST succeed for write/edit/bash/delegate with subdir and glob writeScope
			for (const writeScope of [
				["packages/execd/src"],
				["packages/execd/src/**"],
				["packages/{execd,other}/**"],
				["**"],
				["./**"],
			]) {
				for (const tool of ["write", "edit", "bash", "delegate", "read"]) {
					const res = validateWorktreeAndWorkDir({
						worktreeRoot: wt,
						workDir: wt,
						writeScope,
						tool,
						forbiddenWorktreeRoots: [],
					});
					assert.equal(res.realWorktreeRoot, realWt);
					assert.equal(res.realWorkDir, realWt);
				}
				const ctx = await prepareSandboxExecContext(
					{},
					{ command: "true", cwd: wt, policy: { worktreeRoot: wt, writeScope } },
				);
				assert.equal(ctx.safeCwd, realWt);
			}

			// Ancestor dir (`packages/execd`) and descendant dir (`packages/execd/src`) MUST succeed
			assert.equal(
				assertWorkDirWithinWriteScope(wt, pkgDir, ["packages/execd/src/**"]),
				realPkg,
			);
			assert.equal(
				assertWorkDirWithinWriteScope(wt, srcSub, ["packages/execd/src/**"]),
				realSrcSub,
			);

			// Disjoint sibling dir (`other`) MUST be rejected for writable tools & prepareSandboxExecContext
			for (const writeScope of [["packages/execd/src"], ["packages/execd/src/**"]]) {
				for (const tool of ["write", "edit", "bash"]) {
					assert.throws(
						() =>
							validateWorktreeAndWorkDir({
								worktreeRoot: wt,
								workDir: otherDir,
								writeScope,
								tool,
								forbiddenWorktreeRoots: [],
							}),
						(err: unknown) => err instanceof RpcValidationError && err.code === "WORKTREE_REJECTED",
					);
				}
				await assert.rejects(
					() =>
						prepareSandboxExecContext(
							{},
							{ command: "true", cwd: otherDir, policy: { worktreeRoot: wt, writeScope } },
						),
					WriteScopeViolationError,
				);
			}

			// workDir outside worktreeRoot MUST be rejected even for `**`
			assert.throws(
				() =>
					validateWorktreeAndWorkDir({
						worktreeRoot: wt,
						workDir: outside,
						writeScope: ["**"],
						tool: "bash",
						forbiddenWorktreeRoots: [],
					}),
				(err: unknown) => err instanceof RpcValidationError && err.code === "WORKTREE_REJECTED",
			);

			// Hostile/invalid writeScope MUST be rejected even when workDir === worktreeRoot
			for (const badScope of [["../outside/**"], ["/**"], ["/etc/**"]]) {
				assert.throws(
					() =>
						validateWorktreeAndWorkDir({
							worktreeRoot: wt,
							workDir: wt,
							writeScope: badScope,
							tool: "write",
							forbiddenWorktreeRoots: [],
						}),
					(err: unknown) => err instanceof RpcValidationError && err.code === "WORKTREE_REJECTED",
				);
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("ExecdDaemon IPC executes write, edit, and bash from workDir=worktreeRoot with subdir and glob writeScope", async () => {
		const tmp = makeTempDir("leaf-i4196-daemon-");
		const wt = path.join(tmp, "wt");
		const sockPath = path.join(tmp, "execd.sock");
		fs.mkdirSync(path.join(wt, "src"), { recursive: true });
		fs.writeFileSync(path.join(wt, "README.md"), "root\n", "utf8");

		const daemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: sockPath,
			authToken: "i4196-tok",
			sandboxMode: "local",
			log: () => {},
		});
		await daemon.start();
		const client = createExecdClient({ socketPath: sockPath, authToken: "i4196-tok" });
		try {
			for (const writeScope of [["src/**"], ["src"], ["**"]] as const) {
				const wRes = await client.execute(
					{ tool: "write", args: { path: "src/hello.ts", content: "export const n = 1;\n" } },
					{ worktreeRoot: wt, workDir: wt, writeScope, actorId: "w-i4196" },
				);
				assert.equal(wRes.isError, false, wRes.text);

				const eRes = await client.execute(
					{ tool: "edit", args: { path: "src/hello.ts", oldText: "n = 1", newText: "n = 2" } },
					{ worktreeRoot: wt, workDir: wt, writeScope, actorId: "w-i4196" },
				);
				assert.equal(eRes.isError, false, eRes.text);

				const bRes = await client.execute(
					{ tool: "bash", args: { command: "printf 'bash-ok'" } },
					{ worktreeRoot: wt, workDir: wt, writeScope, actorId: "w-i4196" },
				);
				assert.equal(bRes.isError, false, bRes.text);
				assert.equal(bRes.text, "bash-ok");
			}

			// Out-of-scope write returns error without modifying file
			const denied = await client.execute(
				{ tool: "write", args: { path: "README.md", content: "tampered\n" } },
				{ worktreeRoot: wt, workDir: wt, writeScope: ["src/**"], actorId: "w-i4196" },
			);
			assert.equal(denied.isError, true);
			assert.equal(fs.readFileSync(path.join(wt, "README.md"), "utf8"), "root\n");

			// Disjoint sibling workDir still rejected with WORKTREE_REJECTED
			const otherDir = path.join(wt, "other");
			fs.mkdirSync(otherDir, { recursive: true });
			await assert.rejects(
				() =>
					client.execute(
						{ tool: "bash", args: { command: "echo nope" } },
						{ worktreeRoot: wt, workDir: otherDir, writeScope: ["src/**"], actorId: "w-i4196" },
					),
				(err: unknown) => err instanceof ExecdClientError && err.code === "WORKTREE_REJECTED",
			);
		} finally {
			await client.close();
			await daemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("Linux bwrap buildBwrapArgs handles **, ./ **, *, src/**, packages/{a,b}/** accurately and fails closed on escapes", () => {
		const root = makeTempDir("leaf-i4196-bwrap-");
		const wt = path.join(root, "wt");
		const outside = path.join(root, "outside");
		try {
			const srcDir = path.join(wt, "src");
			const pkgA = path.join(wt, "packages", "a");
			const pkgB = path.join(wt, "packages", "b");
			const pkgC = path.join(wt, "packages", "c");
			fs.mkdirSync(srcDir, { recursive: true });
			fs.mkdirSync(pkgA, { recursive: true });
			fs.mkdirSync(pkgB, { recursive: true });
			fs.mkdirSync(pkgC, { recursive: true });
			fs.mkdirSync(outside, { recursive: true });
			fs.symlinkSync(outside, path.join(srcDir, "escape-link"));

			const realWt = fs.realpathSync(wt);
			const realSrc = fs.realpathSync(srcDir);
			const realPkgA = fs.realpathSync(pkgA);
			const realPkgB = fs.realpathSync(pkgB);
			const realPkgC = fs.realpathSync(pkgC);

			// 1. Full-worktree globs MUST emit `--bind <realWt> <realWt>` (never silently read-only!)
			for (const writeScope of [["**"], ["./**"], ["*"], ["./*"], [`${wt}/**`]]) {
				const spec = buildBwrapArgs({
					bwrapBin: "bwrap",
					command: "/bin/true",
					args: [],
					cwd: wt,
					policy: { worktreeRoot: wt, writeScope },
					env: { PATH: "/usr/bin:/bin" },
				});
				const rw = collectBindTargets(spec.args, "--bind");
				const ro = collectBindTargets(spec.args, "--ro-bind");
				assert.ok(rw.includes(realWt), `writeScope=${JSON.stringify(writeScope)} must --bind realWt`);
				assert.equal(ro.includes(realWt), false, `writeScope=${JSON.stringify(writeScope)} must not --ro-bind realWt`);
			}

			// 2. Subdirectory globs (`src/**`, `./src/**`, `src/*.ts`, `${wt}/src/**`, `src`) mount wt RO and src RW
			for (const writeScope of [["src/**"], ["./src/**"], ["src/*.ts"], [`${wt}/src/**`], ["src"]]) {
				const spec = buildBwrapArgs({
					bwrapBin: "bwrap",
					command: "/bin/true",
					args: [],
					cwd: wt,
					policy: { worktreeRoot: wt, writeScope },
					env: { PATH: "/usr/bin:/bin" },
				});
				const rw = collectBindTargets(spec.args, "--bind");
				const ro = collectBindTargets(spec.args, "--ro-bind");
				assert.ok(ro.includes(realWt), `writeScope=${JSON.stringify(writeScope)} must --ro-bind realWt`);
				assert.equal(rw.includes(realWt), false, `writeScope=${JSON.stringify(writeScope)} must not --bind realWt`);
				assert.ok(rw.includes(realSrc), `writeScope=${JSON.stringify(writeScope)} must --bind realSrc`);
				assert.equal(rw.some((p) => p.includes("*")), false, "bwrap binds must never contain literal wildcard");
			}

			// 3. Brace glob `packages/{a,b}/**` binds only a and b, never c or parent packages/
			const braceSpec = buildBwrapArgs({
				bwrapBin: "bwrap",
				command: "/bin/true",
				args: [],
				cwd: wt,
				policy: { worktreeRoot: wt, writeScope: ["packages/{a,b}/**"] },
				env: { PATH: "/usr/bin:/bin" },
			});
			const braceRw = collectBindTargets(braceSpec.args, "--bind");
			assert.ok(braceRw.includes(realPkgA));
			assert.ok(braceRw.includes(realPkgB));
			assert.equal(braceRw.includes(realPkgC), false);
			assert.equal(braceRw.includes(path.dirname(realPkgA)), false);

			// 4. Escaping / root / symlink-escape globs fail closed with WriteScopeViolationError
			for (const badScope of [
				["/**"],
				["/*"],
				["/etc/**"],
				["../outside/**"],
				["**", "../outside"],
				["src/escape-link/**"],
			]) {
				assert.throws(
					() =>
						buildBwrapArgs({
							bwrapBin: "bwrap",
							command: "/bin/true",
							args: [],
							cwd: wt,
							policy: { worktreeRoot: wt, writeScope: badScope },
							env: { PATH: "/usr/bin:/bin" },
						}),
					WriteScopeViolationError,
					`expected buildBwrapArgs to reject ${JSON.stringify(badScope)}`,
				);
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("Linux live bwrap enforces writes for **, src/**, and src with cwd=worktreeRoot", (t) => {
		if (process.platform !== "linux") {
			t.skip("bwrap is Linux-only");
			return;
		}
		let bwrapBin: string;
		try {
			bwrapBin = resolveBwrapBin();
			probeBwrapAvailable(bwrapBin);
		} catch (err) {
			t.skip(`bwrap unavailable: ${err instanceof Error ? err.message : String(err)}`);
			return;
		}

		const wt = makeTempDir("leaf-i4196-live-bwrap-");
		try {
			fs.mkdirSync(path.join(wt, "src"), { recursive: true });
			fs.mkdirSync(path.join(wt, "other"), { recursive: true });

			// 1. writeScope: ["**"] allows writing root and src/
			const fullSpec = buildBwrapArgs({
				bwrapBin,
				command: process.execPath,
				args: [
					"-e",
					`const fs = require('node:fs'); fs.writeFileSync('root-ok.txt', 'ok'); fs.writeFileSync('src/ok.txt', 'ok'); console.log('FULL_OK');`,
				],
				cwd: wt,
				policy: { worktreeRoot: wt, writeScope: ["**"] },
				env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: wt },
			});
			const fullOut = execFileSync(fullSpec.bin, fullSpec.args, { env: fullSpec.env, encoding: "utf8" }).trim();
			assert.equal(fullOut, "FULL_OK");
			assert.equal(fs.readFileSync(path.join(wt, "root-ok.txt"), "utf8"), "ok");

			// 2. writeScope: ["src/**"] and ["src"] with cwd=wt allow writing src/ and block root & other/
			for (const writeScope of [["src/**"], ["src"]]) {
				const scopedSpec = buildBwrapArgs({
					bwrapBin,
					command: process.execPath,
					args: [
						"-e",
						`
							const fs = require('node:fs');
							fs.writeFileSync('src/scoped-ok.txt', 'allowed');
							let rootBlocked = false;
							let otherBlocked = false;
							try { fs.writeFileSync('root-blocked.txt', 'nope'); } catch { rootBlocked = true; }
							try { fs.writeFileSync('other/other-blocked.txt', 'nope'); } catch { otherBlocked = true; }
							console.log(JSON.stringify({ rootBlocked, otherBlocked }));
						`,
					],
					cwd: wt,
					policy: { worktreeRoot: wt, writeScope },
					env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: wt },
				});
				const out = JSON.parse(
					execFileSync(scopedSpec.bin, scopedSpec.args, { env: scopedSpec.env, encoding: "utf8" }).trim(),
				) as { rootBlocked: boolean; otherBlocked: boolean };
				assert.equal(out.rootBlocked, true, `writeScope=${JSON.stringify(writeScope)} must block writes to worktree root`);
				assert.equal(out.otherBlocked, true, `writeScope=${JSON.stringify(writeScope)} must block writes to sibling dir`);
				assert.equal(fs.readFileSync(path.join(wt, "src", "scoped-ok.txt"), "utf8"), "allowed");
				assert.equal(fs.existsSync(path.join(wt, "root-blocked.txt")), false);
				assert.equal(fs.existsSync(path.join(wt, "other", "other-blocked.txt")), false);
			}
		} finally {
			fs.rmSync(wt, { recursive: true, force: true });
		}
	});

	it("macOS Seatbelt generateSeatbeltProfile compiles glob & subdir writeScope into clean (subpath ...) rules and rejects escapes/injection", () => {
		const homeDir = "/Users/alice";
		const worktreePath = "/Users/alice/worktrees/wt-i4196";
		const policy = { allowedWorktreeRoots: [worktreePath], allowNetwork: false };

		const extractWriteAllowSubpaths = (profile: string): string[] => {
			const block = profile.slice(
				profile.indexOf("(allow file-write*"),
				profile.indexOf(";; Network egress policy"),
			);
			return [...block.matchAll(/\(subpath "([^"]+)"\)/g)].map((m) => m[1]!);
		};

		// 1. Full-worktree globs emit `(subpath "${worktreePath}")` (no literal `/**` or `*`)
		for (const writeScope of [["**"], ["./**"], ["*"], ["./*"], [`${worktreePath}/**`]]) {
			const profile = generateSeatbeltProfile({
				homeDir,
				worktreePath,
				policy,
				tempDir: DEFAULT_SEATBELT_TEMP_DIR,
				writeScope,
			});
			const subpaths = extractWriteAllowSubpaths(profile);
			assert.ok(
				subpaths.includes(worktreePath),
				`writeScope=${JSON.stringify(writeScope)} must allow full worktreePath`,
			);
			assert.equal(
				subpaths.some((p) => p.includes("*")),
				false,
				`writeScope=${JSON.stringify(writeScope)} must not emit literal wildcard`,
			);
		}

		// 2. Subdirectory globs (`src/**`, `./src/**`, `src/*.ts`, `${worktreePath}/src/**`, `src`) emit `(subpath "${worktreePath}/src")`
		for (const writeScope of [["src/**"], ["./src/**"], ["src/*.ts"], [`${worktreePath}/src/**`], ["src"]]) {
			const profile = generateSeatbeltProfile({
				homeDir,
				worktreePath,
				policy,
				tempDir: DEFAULT_SEATBELT_TEMP_DIR,
				writeScope,
			});
			const subpaths = extractWriteAllowSubpaths(profile);
			assert.ok(
				subpaths.includes(`${worktreePath}/src`),
				`writeScope=${JSON.stringify(writeScope)} must allow ${worktreePath}/src`,
			);
			assert.equal(
				subpaths.includes(worktreePath),
				false,
				`writeScope=${JSON.stringify(writeScope)} must not widen to full worktreePath`,
			);
			assert.equal(
				subpaths.some((p) => p.includes("*")),
				false,
				`writeScope=${JSON.stringify(writeScope)} must not emit literal wildcard`,
			);
		}

		// 3. Brace glob `packages/{a,b}/**` emits both subpaths and nothing wider
		const braceProfile = generateSeatbeltProfile({
			homeDir,
			worktreePath,
			policy,
			tempDir: DEFAULT_SEATBELT_TEMP_DIR,
			writeScope: ["packages/{a,b}/**"],
		});
		const braceSubpaths = extractWriteAllowSubpaths(braceProfile);
		assert.ok(braceSubpaths.includes(`${worktreePath}/packages/a`));
		assert.ok(braceSubpaths.includes(`${worktreePath}/packages/b`));
		assert.equal(braceSubpaths.includes(`${worktreePath}/packages`), false);
		assert.equal(braceSubpaths.includes(worktreePath), false);

		// 4. Escapes, filesystem root globs, traversal after glob, and invalid brace alternation fail closed
		for (const badScope of [
			["/**"],
			["/*"],
			["/etc/**"],
			["../outside/**"],
			["src/**/../outside"],
			["**", "../outside"],
			["packages/{..,a}/**"],
			["packages/{a,}/**"],
		]) {
			assert.throws(
				() =>
					generateSeatbeltProfile({
						homeDir,
						worktreePath,
						policy,
						tempDir: DEFAULT_SEATBELT_TEMP_DIR,
						writeScope: badScope,
					}),
				(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_PATH",
				`expected INVALID_PATH for ${JSON.stringify(badScope)}`,
			);
		}

		// 5. Scheme injection still throws SCHEME_INJECTION
		assert.throws(
			() =>
				generateSeatbeltProfile({
					homeDir,
					worktreePath,
					policy,
					tempDir: DEFAULT_SEATBELT_TEMP_DIR,
					writeScope: ['src/") (allow file-write* (subpath "/"))'],
				}),
			(err: unknown) => err instanceof SeatbeltProfileError && err.code === "SCHEME_INJECTION",
		);
	});
});

// --- Consolidated intermediate symlink toctou tests ---
function swapDirToSymlink(dirPath: string, backupPath: string, linkTarget: string): void {
	fs.renameSync(dirPath, backupPath);
	fs.symlinkSync(linkTarget, dirPath);
}

describe("file-tools intermediate-directory symlink TOCTOU hardening", () => {
	it("1. blocks intermediate directory symlink swap targeting host files outside worktreeRoot in runRead, runWrite, and runEdit", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i4280-outside-"));
		const wt = path.join(tmp, "wt");
		const outside = path.join(tmp, "outside");
		fs.mkdirSync(wt, { recursive: true });
		fs.mkdirSync(outside, { recursive: true });

		const realWt = fs.realpathSync(wt);
		const realOutside = fs.realpathSync(outside);
		const outsideSecret = path.join(realOutside, "target.txt");
		const outsideSecretBody = "HOST_OUTSIDE_SECRET_DO_NOT_EXFIL_OR_MUTATE\n";
		fs.writeFileSync(outsideSecret, outsideSecretBody, "utf8");

		const ctx = makeCtx(realWt);
		const origOpen = fsp.open;

		try {
			// 1a. Swap intermediate dir `a` -> outside right when traversal opens `anchorRoot` (before stepping into `a`)
			for (const op of ["read", "write-existing", "write-new", "edit"] as const) {
				const dirA = path.join(realWt, `dir-${op}`);
				const dirABackup = path.join(realWt, `dir-${op}-backup`);
				fs.mkdirSync(dirA, { recursive: true });
				if (op !== "write-new") {
					fs.writeFileSync(path.join(dirA, "target.txt"), "SAFE_WORKTREE_CONTENT\n", "utf8");
				}
				const relTarget = op === "write-new" ? `dir-${op}/brand-new.txt` : `dir-${op}/target.txt`;

				let swapped = false;
				(fsp as { open: typeof fsp.open }).open = (async (p, flags, mode) => {
					const ps = String(p);
					// Trigger right as the traversal opens anchorRoot, before stepping into dirA.
					if (!swapped && path.resolve(ps) === realWt) {
						swapped = true;
						swapDirToSymlink(dirA, dirABackup, realOutside);
					}
					return origOpen.call(fsp, p, flags, mode);
				}) as typeof fsp.open;

				let res;
				if (op === "read") {
					res = await runRead({ path: relTarget }, ctx);
				} else if (op === "write-existing" || op === "write-new") {
					res = await runWrite({ path: relTarget, content: "PWNED_OUTSIDE\n" }, ctx);
				} else {
					res = await runEdit(
						{ path: relTarget, oldText: "HOST_OUTSIDE_SECRET", newText: "PWNED" },
						ctx,
					);
				}
				(fsp as { open: typeof fsp.open }).open = origOpen;

				assert.equal(swapped, true, `expected swap hook to fire for ${op}`);
				assert.equal(res.isError, true, `${op} must reject intermediate dir symlink swap`);
				assert.match(res.text, /symbolic link|ELOOP|diverged|changed/i, `${op}: ${res.text}`);
				assert.doesNotMatch(res.text, /HOST_OUTSIDE_SECRET_DO_NOT_EXFIL/);
				assert.equal(fs.readFileSync(outsideSecret, "utf8"), outsideSecretBody);
				assert.equal(fs.existsSync(path.join(realOutside, "brand-new.txt")), false);
			}

			// 1b. Deep multi-level swap: `deep/mid/target.txt`, swap `mid` -> outside AFTER `deep` is opened
			for (const op of ["read", "write", "edit"] as const) {
				const deepDir = path.join(realWt, `deep-${op}`);
				const midDir = path.join(deepDir, "mid");
				const midBackup = path.join(deepDir, "mid-backup");
				fs.mkdirSync(midDir, { recursive: true });
				fs.writeFileSync(path.join(midDir, "target.txt"), "SAFE_DEEP_CONTENT\n", "utf8");

				let swapped = false;
				(fsp as { open: typeof fsp.open }).open = (async (p, flags, mode) => {
					const ps = String(p);
					// Intercept right before stepping into `mid` (whether via /proc/self/fd/<fd>/mid or full path).
					if (!swapped && (ps.endsWith("/mid") || path.resolve(ps) === midDir)) {
						swapped = true;
						swapDirToSymlink(midDir, midBackup, realOutside);
					}
					return origOpen.call(fsp, p, flags, mode);
				}) as typeof fsp.open;

				const rel = `deep-${op}/mid/target.txt`;
				const res =
					op === "read"
						? await runRead({ path: rel }, ctx)
						: op === "write"
							? await runWrite({ path: rel, content: "PWNED_DEEP\n" }, ctx)
							: await runEdit({ path: rel, oldText: "HOST_OUTSIDE_SECRET", newText: "PWNED" }, ctx);
				(fsp as { open: typeof fsp.open }).open = origOpen;

				assert.equal(swapped, true, `expected deep mid swap hook to fire for ${op}`);
				assert.equal(res.isError, true, `${op} must reject deep mid symlink swap`);
				assert.match(res.text, /symbolic link|ELOOP|diverged|changed/i, `${op}: ${res.text}`);
				assert.equal(fs.readFileSync(outsideSecret, "utf8"), outsideSecretBody);
			}
		} finally {
			(fsp as { open: typeof fsp.open }).open = origOpen;
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("2. blocks post-pin directory move/symlink race before leaf open and before runEdit writeback", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i4280-postpin-"));
		const wt = path.join(tmp, "wt");
		const outside = path.join(tmp, "outside");
		fs.mkdirSync(wt, { recursive: true });
		fs.mkdirSync(outside, { recursive: true });

		const realWt = fs.realpathSync(wt);
		const realOutside = fs.realpathSync(outside);
		const outsideVictim = path.join(realOutside, "doc.txt");
		fs.writeFileSync(outsideVictim, "OUTSIDE_ORIGINAL\n", "utf8");

		const ctx = makeCtx(realWt);
		const origOpen = fsp.open;
		const origReadlink = fsp.readlink;

		try {
			// 2a. Swap parent directory AFTER parentDirFh is pinned, right when leaf fsp.open is called
			for (const op of ["read", "write", "edit"] as const) {
				const subDir = path.join(realWt, `pinned-${op}`);
				const subBackup = path.join(realWt, `pinned-${op}-moved`);
				fs.mkdirSync(subDir, { recursive: true });
				const localDoc = path.join(subDir, "doc.txt");
				const localOrig = "LOCAL_ORIGINAL\n";
				fs.writeFileSync(localDoc, localOrig, "utf8");

				let swapped = false;
				(fsp as { open: typeof fsp.open }).open = (async (p, flags, mode) => {
					const ps = String(p);
					if (!swapped && (ps.endsWith("/doc.txt") || path.resolve(ps) === localDoc)) {
						swapped = true;
						swapDirToSymlink(subDir, subBackup, realOutside);
					}
					return origOpen.call(fsp, p, flags, mode);
				}) as typeof fsp.open;

				const rel = `pinned-${op}/doc.txt`;
				const res =
					op === "read"
						? await runRead({ path: rel }, ctx)
						: op === "write"
							? await runWrite({ path: rel, content: "OVERWRITTEN\n" }, ctx)
							: await runEdit({ path: rel, oldText: "LOCAL_ORIGINAL", newText: "OVERWRITTEN" }, ctx);
				(fsp as { open: typeof fsp.open }).open = origOpen;

				assert.equal(swapped, true, `expected post-pin swap hook to fire for ${op}`);
				assert.equal(res.isError, true, `${op} must reject post-pin directory move/symlink race`);
				assert.match(res.text, /diverged|changed|symbolic link|ELOOP/i, `${op}: ${res.text}`);
				assert.equal(fs.readFileSync(outsideVictim, "utf8"), "OUTSIDE_ORIGINAL\n");
				assert.equal(
					fs.readFileSync(path.join(subBackup, "doc.txt"), "utf8"),
					localOrig,
					`moved local file must stay intact when ${op} detects path divergence`,
				);
			}

			// 2b. runEdit: swap parent directory AFTER initial readFile and BEFORE pre-write verification
			{
				const subDir = path.join(realWt, "edit-midrace");
				const subBackup = path.join(realWt, "edit-midrace-moved");
				fs.mkdirSync(subDir, { recursive: true });
				const localDoc = path.join(subDir, "doc.txt");
				fs.writeFileSync(localDoc, "BEFORE_EDIT\n", "utf8");

				let swapped = false;
				let docReadlinkHits = 0;
				if (process.platform === "linux") {
					(fsp as { readlink: typeof fsp.readlink }).readlink = (async (p, opts) => {
						const out = await origReadlink.call(fsp, p, opts as never);
						if (!swapped && String(out) === localDoc) {
							docReadlinkHits += 1;
							if (docReadlinkHits === 1) {
								// First verify (pre-read) succeeded; now move dir before pre-write verify.
								swapped = true;
								swapDirToSymlink(subDir, subBackup, realOutside);
							}
						}
						return out;
					}) as typeof fsp.readlink;
				} else {
					// On non-Linux, trigger swap right before the second lstat via readlink fallback isn't hit;
					// verify on Linux where /proc/self/fd is active.
					swapped = true;
					swapDirToSymlink(subDir, subBackup, realOutside);
				}

				const res = await runEdit(
					{ path: "edit-midrace/doc.txt", oldText: "BEFORE_EDIT", newText: "AFTER_EDIT" },
					ctx,
				);
				(fsp as { readlink: typeof fsp.readlink }).readlink = origReadlink;

				assert.equal(swapped, true);
				assert.equal(res.isError, true, `runEdit must reject directory move before writeback: ${res.text}`);
				assert.equal(fs.readFileSync(outsideVictim, "utf8"), "OUTSIDE_ORIGINAL\n");
				assert.equal(fs.readFileSync(path.join(subBackup, "doc.txt"), "utf8"), "BEFORE_EDIT\n");
			}
		} finally {
			(fsp as { open: typeof fsp.open }).open = origOpen;
			(fsp as { readlink: typeof fsp.readlink }).readlink = origReadlink;
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("3. blocks intermediate symlink swap targeting writeScope-excluded, denyRead, and .git directories inside worktreeRoot", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i4280-inwt-"));
		const wt = path.join(tmp, "wt");
		fs.mkdirSync(path.join(wt, "allowed", "sub-scope"), { recursive: true });
		fs.mkdirSync(path.join(wt, "allowed", "sub-git"), { recursive: true });
		fs.mkdirSync(path.join(wt, "allowed", "sub-denyread"), { recursive: true });
		fs.mkdirSync(path.join(wt, "restricted"), { recursive: true });
		fs.mkdirSync(path.join(wt, ".git"), { recursive: true });
		fs.mkdirSync(path.join(wt, "private-vault"), { recursive: true });

		const realWt = fs.realpathSync(wt);
		const restrictedFile = path.join(realWt, "restricted", "data.txt");
		const gitConfig = path.join(realWt, ".git", "config");
		const vaultFile = path.join(realWt, "private-vault", "note.txt");
		fs.writeFileSync(restrictedFile, "RESTRICTED_KEEP\n", "utf8");
		fs.writeFileSync(gitConfig, "[core]\n\tbare = false\n", "utf8");
		fs.writeFileSync(vaultFile, "DENY_READ_VAULT_CONTENT\n", "utf8");

		fs.writeFileSync(path.join(realWt, "allowed", "sub-scope", "data.txt"), "ALLOWED_ORIG\n", "utf8");
		fs.writeFileSync(path.join(realWt, "allowed", "sub-git", "config"), "SAFE_CFG\n", "utf8");
		fs.writeFileSync(path.join(realWt, "allowed", "sub-denyread", "note.txt"), "SAFE_NOTE\n", "utf8");

		const ctx = makeCtx(realWt, {
			writeScope: ["allowed"],
			sandboxPolicy: { denyRead: ["private-vault"] },
		});
		const origOpen = fsp.open;

		try {
			// 3a. Swap allowed/sub-scope -> restricted during runWrite and runEdit
			{
				const sub = path.join(realWt, "allowed", "sub-scope");
				const subBackup = path.join(realWt, "allowed", "sub-scope-backup");
				let swapped = false;
				(fsp as { open: typeof fsp.open }).open = (async (p, flags, mode) => {
					const ps = String(p);
					if (!swapped && (ps.endsWith("/sub-scope") || path.resolve(ps) === sub)) {
						swapped = true;
						swapDirToSymlink(sub, subBackup, path.join(realWt, "restricted"));
					}
					return origOpen.call(fsp, p, flags, mode);
				}) as typeof fsp.open;

				const writeRes = await runWrite({ path: "allowed/sub-scope/data.txt", content: "PWNED\n" }, ctx);
				(fsp as { open: typeof fsp.open }).open = origOpen;
				assert.equal(swapped, true);
				assert.equal(writeRes.isError, true, writeRes.text);
				assert.equal(fs.readFileSync(restrictedFile, "utf8"), "RESTRICTED_KEEP\n");
			}

			// 3b. Swap allowed/sub-git -> .git during runEdit
			{
				const sub = path.join(realWt, "allowed", "sub-git");
				const subBackup = path.join(realWt, "allowed", "sub-git-backup");
				let swapped = false;
				(fsp as { open: typeof fsp.open }).open = (async (p, flags, mode) => {
					const ps = String(p);
					if (!swapped && (ps.endsWith("/sub-git") || path.resolve(ps) === sub)) {
						swapped = true;
						swapDirToSymlink(sub, subBackup, path.join(realWt, ".git"));
					}
					return origOpen.call(fsp, p, flags, mode);
				}) as typeof fsp.open;

				const editRes = await runEdit(
					{ path: "allowed/sub-git/config", oldText: "bare = false", newText: "bare = true" },
					ctx,
				);
				(fsp as { open: typeof fsp.open }).open = origOpen;
				assert.equal(swapped, true);
				assert.equal(editRes.isError, true, editRes.text);
				assert.equal(fs.readFileSync(gitConfig, "utf8"), "[core]\n\tbare = false\n");
			}

			// 3c. Swap allowed/sub-denyread -> private-vault during runRead
			{
				const sub = path.join(realWt, "allowed", "sub-denyread");
				const subBackup = path.join(realWt, "allowed", "sub-denyread-backup");
				let swapped = false;
				(fsp as { open: typeof fsp.open }).open = (async (p, flags, mode) => {
					const ps = String(p);
					if (!swapped && (ps.endsWith("/sub-denyread") || path.resolve(ps) === sub)) {
						swapped = true;
						swapDirToSymlink(sub, subBackup, path.join(realWt, "private-vault"));
					}
					return origOpen.call(fsp, p, flags, mode);
				}) as typeof fsp.open;

				const readRes = await runRead({ path: "allowed/sub-denyread/note.txt" }, ctx);
				(fsp as { open: typeof fsp.open }).open = origOpen;
				assert.equal(swapped, true);
				assert.equal(readRes.isError, true, readRes.text);
				assert.doesNotMatch(readRes.text, /DENY_READ_VAULT_CONTENT/);
			}
		} finally {
			(fsp as { open: typeof fsp.open }).open = origOpen;
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("4. rejects parent and child symlink swaps at mkdir", (t) => exerciseMkdirRaces(t, false));

	it("4. rejects the same mkdir races without /proc/self/fd", (t) => exerciseMkdirRaces(t, true));

	async function exerciseMkdirRaces(t: TestContext, forceNoProc: boolean) {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-mkdir-"));
		const wt = path.join(tmp, "wt");
		const outside = path.join(tmp, "outside");
		fs.mkdirSync(wt, { recursive: true });
		fs.mkdirSync(outside, { recursive: true });

		const realWt = fs.realpathSync(wt);
		const realOutside = fs.realpathSync(outside);
		const ctx = makeCtx(realWt);

		const origOpen = fsp.open;
		const origMkdir = fsp.mkdir;
		const origLstat = fsp.lstat;
		const origReadlink = fsp.readlink;
		const missingProc = () => Object.assign(new Error("procfs unavailable"), { code: "ENOENT" });
		const useProc = process.platform === "linux" && !forceNoProc;
		let beforeMkdir: ((name: string) => void) | undefined;
		let missingStep: string | undefined;
		let procReads = 0;
		t.mock.method(fsp, "readlink", async (p: string, opts: never) => {
			if (forceNoProc && String(p).startsWith("/proc/self/fd/")) {
				procReads++;
				throw missingProc();
			}
			return origReadlink(p, opts);
		});
		t.mock.method(fsp, "lstat", async (p: string, opts: never) => {
			if (forceNoProc && p === "/proc/self/fd") throw missingProc();
			const result = await origLstat(p, opts);
			// Swap after the final ancestor check has sampled the old parent inode.
			if (!useProc && missingStep && p === path.dirname(missingStep)) {
				beforeMkdir?.(path.basename(missingStep));
				missingStep = undefined;
			}
			return result;
		});
		t.mock.method(fsp, "mkdir", async (p: string, opts: never) => {
			if (useProc) beforeMkdir?.(path.basename(p));
			return origMkdir(p, opts);
		});

		try {
			// 4a. Existing ancestor `base` swapped to symlink -> outside before nested mkdir `base/p1/p2/file.txt`
			{
				const baseDir = path.join(realWt, "base");
				const baseBackup = path.join(realWt, "base-backup");
				fs.mkdirSync(baseDir, { recursive: true });

				let swapped = false;
				(fsp as { open: typeof fsp.open }).open = (async (p, flags, mode) => {
					const ps = String(p);
					if (!swapped && (ps.endsWith("/base") || path.resolve(ps) === baseDir)) {
						swapped = true;
						swapDirToSymlink(baseDir, baseBackup, realOutside);
					}
					return origOpen.call(fsp, p, flags, mode);
				}) as typeof fsp.open;

				const res = await runWrite({ path: "base/p1/p2/file.txt", content: "ESCAPED\n" }, ctx);
				(fsp as { open: typeof fsp.open }).open = origOpen;

				assert.equal(swapped, true);
				assert.equal(res.isError, true, `runWrite must reject mkdir through symlinked ancestor: ${res.text}`);
				assert.match(res.text, /symbolic link|ELOOP|diverged|changed/i);
				assert.equal(fs.existsSync(path.join(realOutside, "p1")), false, "must never create dirs outside worktreeRoot");
			}

			t.mock.method(fsp, "open", async (p: string, flags: number, mode: number) => {
				try {
					return await origOpen(p, flags, mode);
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code === "ENOENT") missingStep = String(p);
					throw err;
				}
			});

			// 4b. Plant a symlink at the missing segment just before creation.
			{
				const rootSub = path.join(realWt, "mk-race");
				fs.mkdirSync(rootSub, { recursive: true });
				let planted = false;
				beforeMkdir = (name) => {
					if (!planted && name === "mid1") {
						planted = true;
						fs.symlinkSync(realOutside, path.join(rootSub, "mid1"));
					}
				};

				const res = await runWrite({ path: "mk-race/mid1/mid2/file.txt", content: "ESCAPED\n" }, ctx);
				assert.equal(planted, true);
				assert.equal(res.isError, true, `runWrite must reject concurrently planted symlink dir: ${res.text}`);
				assert.match(res.text, /symbolic link|ELOOP|diverged|changed/i);
				assert.equal(fs.existsSync(path.join(realOutside, "mid2")), false, "must never mkdir inside symlink target");
			}

			// 4c. Parent `mk-move` moved & replaced with symlink -> outside right BEFORE `mkdir(child)`
			{
				const mkMove = path.join(realWt, "mk-move");
				const mkMoveBackup = path.join(realWt, "mk-move-backup");
				fs.mkdirSync(mkMove, { recursive: true });

				let swapped = false;
				beforeMkdir = (name) => {
					if (!swapped && name === "child") {
						swapped = true;
						swapDirToSymlink(mkMove, mkMoveBackup, realOutside);
					}
				};

				const res = await runWrite({ path: "mk-move/child/leaf/file.txt", content: "ESCAPED\n" }, ctx);
				assert.equal(swapped, true);
				assert.equal(res.isError, true, `runWrite must reject moved parent during mkdir: ${res.text}`);
				assert.equal(fs.existsSync(path.join(realOutside, "child")), false, "fd-anchored mkdir must never touch outside");
				assert.equal(fs.existsSync(path.join(realOutside, "leaf")), false);
			}

			beforeMkdir = undefined;
			const cwd = process.cwd();
			const writes = await Promise.all(["a", "-b", "c d"].map(async (dir) =>
				runWrite({ path: `${dir}/nested/file.txt`, content: dir }, ctx)));
			for (const res of writes) assert.equal(res.isError, false, res.text);
			for (const dir of ["a", "-b", "c d"]) {
				assert.equal(fs.readFileSync(path.join(realWt, dir, "nested/file.txt"), "utf8"), dir);
			}
			if (forceNoProc && process.platform === "linux") assert.ok(procReads > 0);
			assert.deepEqual(fs.readdirSync(realOutside), []);
			assert.equal(process.cwd(), cwd);
		} finally {
			(fsp as { open: typeof fsp.open }).open = origOpen;
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	}

	it("5. real concurrent symlink-flip stress test leaks zero bytes and creates zero outside entries", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i4280-stress-"));
		const wt = path.join(tmp, "wt");
		const outside = path.join(tmp, "outside");
		const realSub = path.join(wt, "real-sub");
		fs.mkdirSync(realSub, { recursive: true });
		fs.mkdirSync(outside, { recursive: true });

		const realWt = fs.realpathSync(wt);
		const realOutside = fs.realpathSync(outside);
		const outsideSecret = path.join(realOutside, "target.txt");
		const outsideSecretBody = "STRESS_HOST_SECRET_99999\n";
		fs.writeFileSync(outsideSecret, outsideSecretBody, "utf8");
		fs.writeFileSync(path.join(realWt, "real-sub", "target.txt"), "SAFE_LOCAL_VALUE\n", "utf8");

		const raceDir = path.join(realWt, "race");
		const stagingDir = path.join(realWt, "race-real");
		fs.mkdirSync(stagingDir, { recursive: true });
		fs.writeFileSync(path.join(stagingDir, "target.txt"), "SAFE_LOCAL_VALUE\n", "utf8");
		fs.renameSync(stagingDir, raceDir);

		const ctx = makeCtx(realWt);
		let stopFlipping = false;

		const flipper = (async () => {
			let asSymlink = false;
			while (!stopFlipping) {
				try {
					if (!asSymlink) {
						fs.renameSync(raceDir, stagingDir);
						fs.symlinkSync(realOutside, raceDir);
						asSymlink = true;
					} else {
						fs.unlinkSync(raceDir);
						fs.renameSync(stagingDir, raceDir);
						asSymlink = false;
					}
				} catch {
					// Ignore transient race errors during flip loop.
				}
				await new Promise((r) => setImmediate(r));
			}
		})();

		try {
			for (let i = 0; i < 60; i += 1) {
				const r = await runRead({ path: "race/target.txt" }, ctx);
				assert.doesNotMatch(r.text, /STRESS_HOST_SECRET_99999/, `iteration ${i}: read leaked outside secret`);

				const w = await runWrite({ path: `race/newdir-${i}/probe.txt`, content: "SHOULD_NOT_ESCAPE\n" }, ctx);
				if (!w.isError) {
					assert.equal(
						fs.existsSync(path.join(realOutside, `newdir-${i}`)),
						false,
						`iteration ${i}: write created dir outside worktreeRoot`,
					);
				}

				await runEdit(
					{ path: "race/target.txt", oldText: "STRESS_HOST_SECRET_99999", newText: "CORRUPTED" },
					ctx,
				);
			}

			assert.equal(fs.readFileSync(outsideSecret, "utf8"), outsideSecretBody);
			assert.deepEqual(fs.readdirSync(realOutside), ["target.txt"]);
		} finally {
			stopFlipping = true;
			await flipper;
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("6. preserves normal nested subdirectory read/write/edit, dot-prefixed dirs, rwBinds, and directory error semantics", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i4280-normal-"));
		const wt = path.join(tmp, "wt");
		const bindDir = path.join(tmp, "deliverables", "I4280");
		fs.mkdirSync(wt, { recursive: true });
		fs.mkdirSync(bindDir, { recursive: true });

		const realWt = fs.realpathSync(wt);
		const realBind = fs.realpathSync(bindDir);
		const ctx = makeCtx(realWt, {
			sandboxPolicy: { rwBinds: [realBind] },
		});

		try {
			// Nested write creating multiple subdirectories
			const w1 = await runWrite(
				{ path: "a/b/..nested/report.txt", content: "line1\nline2\nline3\n" },
				ctx,
			);
			assert.equal(w1.isError, false, w1.text);

			// Read with offset/limit
			const r1 = await runRead({ path: "a/b/..nested/report.txt", offset: 2, limit: 1 }, ctx);
			assert.equal(r1.isError, false, r1.text);
			assert.equal(r1.text, "line2");

			// Edit nested file
			const e1 = await runEdit(
				{ path: "a/b/..nested/report.txt", oldText: "line2", newText: "LINE_TWO_EDITED" },
				ctx,
			);
			assert.equal(e1.isError, false, e1.text);
			assert.equal(
				fs.readFileSync(path.join(realWt, "a/b/..nested/report.txt"), "utf8"),
				"line1\nLINE_TWO_EDITED\nline3\n",
			);

			// Nested write/read/edit inside validated rwBinds
			const bindTarget = path.join(realBind, "nested", "sub", "summary.md");
			const bw = await runWrite({ path: bindTarget, content: "hello bind\n" }, ctx);
			assert.equal(bw.isError, false, bw.text);
			const be = await runEdit({ path: bindTarget, oldText: "hello", newText: "updated" }, ctx);
			assert.equal(be.isError, false, be.text);
			const br = await runRead({ path: bindTarget }, ctx);
			assert.equal(br.isError, false, br.text);
			assert.equal(br.text, "updated bind\n");

			// Worktree root `.` and nested directory targets still report "is a directory"
			for (const dirTarget of [".", "a/b"]) {
				const dr = await runRead({ path: dirTarget }, ctx);
				assert.equal(dr.isError, true);
				assert.match(dr.text, /is a directory/i);

				const dw = await runWrite({ path: dirTarget, content: "x" }, ctx);
				assert.equal(dw.isError, true);
				assert.match(dw.text, /is a directory/i);

				const de = await runEdit({ path: dirTarget, oldText: "a", newText: "b" }, ctx);
				assert.equal(de.isError, true);
				assert.match(de.text, /is a directory/i);
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("7. preserves POSIX +x-only traversal on 0300/0111 intermediate dirs while blocking 0000 and intermediate symlinks", { skip: process.platform === "win32" }, async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i4280-exec-only-"));
		const wt = path.join(tmp, "wt");
		const outside = path.join(tmp, "outside");
		const dir0300 = path.join(wt, "known0300");
		const dir0300Sub = path.join(dir0300, "sub");
		const dir0111 = path.join(wt, "known0111");
		const dir0000 = path.join(wt, "noexec0000");

		fs.mkdirSync(dir0300Sub, { recursive: true });
		fs.mkdirSync(dir0111, { recursive: true });
		fs.mkdirSync(dir0000, { recursive: true });
		fs.mkdirSync(outside, { recursive: true });

		const realWt = fs.realpathSync(wt);
		const realOutside = fs.realpathSync(outside);
		const outsideSecret = path.join(realOutside, "target.txt");
		const outsideBody = "OUTSIDE_0300_SECRET\n";
		fs.writeFileSync(outsideSecret, outsideBody, "utf8");

		fs.writeFileSync(path.join(dir0300, "f.txt"), "ALPHA_0300\n", "utf8");
		fs.writeFileSync(path.join(dir0300Sub, "target.txt"), "SAFE_SUB_0300\n", "utf8");
		fs.writeFileSync(path.join(dir0111, "f.txt"), "ALPHA_0111\n", "utf8");
		fs.writeFileSync(path.join(dir0000, "f.txt"), "BLOCKED_0000\n", "utf8");

		// Restrict intermediate dirs: 0300 (+wx, no +r), 0111 (+x only), 0000 (no +x)
		fs.chmodSync(dir0300, 0o300);
		fs.chmodSync(dir0111, 0o111);
		fs.chmodSync(dir0000, 0o000);

		const ctx = makeCtx(realWt);
		const origOpen = fsp.open;

		try {
			// 7a. 0300 dir: runRead, runEdit, runWrite (overwrite, create new file, create nested subdir+file) all succeed
			const r0300 = await runRead({ path: "known0300/f.txt" }, ctx);
			assert.equal(r0300.isError, false, r0300.text);
			assert.equal(r0300.text, "ALPHA_0300\n");

			const e0300 = await runEdit({ path: "known0300/f.txt", oldText: "ALPHA_0300", newText: "BETA_0300" }, ctx);
			assert.equal(e0300.isError, false, e0300.text);
			assert.equal((await runRead({ path: "known0300/f.txt" }, ctx)).text, "BETA_0300\n");

			const w0300Over = await runWrite({ path: "known0300/f.txt", content: "GAMMA_0300\n" }, ctx);
			assert.equal(w0300Over.isError, false, w0300Over.text);
			assert.equal((await runRead({ path: "known0300/f.txt" }, ctx)).text, "GAMMA_0300\n");

			const w0300New = await runWrite({ path: "known0300/new-file.txt", content: "CREATED_IN_0300\n" }, ctx);
			assert.equal(w0300New.isError, false, w0300New.text);
			assert.equal((await runRead({ path: "known0300/new-file.txt" }, ctx)).text, "CREATED_IN_0300\n");

			const w0300Nested = await runWrite({ path: "known0300/nested/deep/out.txt", content: "NESTED_IN_0300\n" }, ctx);
			assert.equal(w0300Nested.isError, false, w0300Nested.text);
			assert.equal((await runRead({ path: "known0300/nested/deep/out.txt" }, ctx)).text, "NESTED_IN_0300\n");

			// 7b. 0111 dir (+x only): runRead, runEdit, runWrite (existing writable file) succeed
			const r0111 = await runRead({ path: "known0111/f.txt" }, ctx);
			assert.equal(r0111.isError, false, r0111.text);
			assert.equal(r0111.text, "ALPHA_0111\n");

			const e0111 = await runEdit({ path: "known0111/f.txt", oldText: "ALPHA_0111", newText: "BETA_0111" }, ctx);
			assert.equal(e0111.isError, false, e0111.text);

			const w0111 = await runWrite({ path: "known0111/f.txt", content: "GAMMA_0111\n" }, ctx);
			assert.equal(w0111.isError, false, w0111.text);
			assert.equal((await runRead({ path: "known0111/f.txt" }, ctx)).text, "GAMMA_0111\n");

			// 7c. 0000 dir (no +x): must still fail with EACCES (unless running as root)
			if (typeof process.geteuid === "function" && process.geteuid() !== 0) {
				const r0000 = await runRead({ path: "noexec0000/f.txt" }, ctx);
				assert.equal(r0000.isError, true, "0000 dir without +x must still deny traversal");
				assert.match(r0000.text, /EACCES|permission denied/i);
			}

			// 7d. Intermediate symlink TOCTOU under 0300 dir is STILL blocked (both sub-dir swap and post-pin move)
			{
				const realSub = path.join(realWt, "known0300", "sub");
				const realSubBackup = path.join(realWt, "known0300", "sub-backup");
				let swapped = false;
				(fsp as { open: typeof fsp.open }).open = (async (p, flags, mode) => {
					const ps = String(p);
					if (!swapped && (ps.endsWith("/sub") || path.resolve(ps) === realSub)) {
						swapped = true;
						swapDirToSymlink(realSub, realSubBackup, realOutside);
					}
					return origOpen.call(fsp, p, flags, mode);
				}) as typeof fsp.open;

				const symRead = await runRead({ path: "known0300/sub/target.txt" }, ctx);
				(fsp as { open: typeof fsp.open }).open = origOpen;

				assert.equal(swapped, true);
				assert.equal(symRead.isError, true, `symlink under 0300 dir must be rejected: ${symRead.text}`);
				assert.match(symRead.text, /symbolic link|ELOOP|diverged|changed/i);
				assert.doesNotMatch(symRead.text, /OUTSIDE_0300_SECRET/);

				// Restore `sub` and verify runWrite & runEdit also reject TOCTOU swap under 0300 dir
				fs.unlinkSync(realSub);
				fs.renameSync(realSubBackup, realSub);

				swapped = false;
				(fsp as { open: typeof fsp.open }).open = (async (p, flags, mode) => {
					const ps = String(p);
					if (!swapped && (ps.endsWith("/sub") || path.resolve(ps) === realSub)) {
						swapped = true;
						swapDirToSymlink(realSub, realSubBackup, realOutside);
					}
					return origOpen.call(fsp, p, flags, mode);
				}) as typeof fsp.open;

				const symWrite = await runWrite({ path: "known0300/sub/target.txt", content: "PWNED\n" }, ctx);
				(fsp as { open: typeof fsp.open }).open = origOpen;

				assert.equal(swapped, true);
				assert.equal(symWrite.isError, true, `runWrite symlink under 0300 dir must be rejected: ${symWrite.text}`);
				assert.equal(fs.readFileSync(outsideSecret, "utf8"), outsideBody);

				// Restore `sub`, then test post-pin swap of `known0300` itself right before leaf open
				fs.unlinkSync(realSub);
				fs.renameSync(realSubBackup, realSub);
				const realDir0300 = path.join(realWt, "known0300");
				const realDir0300Backup = path.join(realWt, "known0300-moved");

				swapped = false;
				(fsp as { open: typeof fsp.open }).open = (async (p, flags, mode) => {
					const ps = String(p);
					if (!swapped && (ps.endsWith("/target.txt") || path.resolve(ps) === path.join(realSub, "target.txt"))) {
						swapped = true;
						swapDirToSymlink(realDir0300, realDir0300Backup, realOutside);
					}
					return origOpen.call(fsp, p, flags, mode);
				}) as typeof fsp.open;

				const postPinEdit = await runEdit(
					{ path: "known0300/sub/target.txt", oldText: "SAFE_SUB_0300", newText: "PWNED" },
					ctx,
				);
				(fsp as { open: typeof fsp.open }).open = origOpen;

				assert.equal(swapped, true);
				assert.equal(postPinEdit.isError, true, `post-pin move of 0300 dir must be rejected: ${postPinEdit.text}`);
				assert.equal(fs.readFileSync(outsideSecret, "utf8"), outsideBody);
				assert.equal(
					fs.readFileSync(path.join(realDir0300Backup, "sub", "target.txt"), "utf8"),
					"SAFE_SUB_0300\n",
				);
			}
		} finally {
			(fsp as { open: typeof fsp.open }).open = origOpen;
			for (const d of [dir0300, path.join(realWt, "known0300-moved"), dir0111, dir0000]) {
				try { fs.chmodSync(d, 0o700); } catch { /* ignore if moved/missing */ }
			}
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});
