import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
	EXECD_RUNTIME_ENV_ALLOWLIST,
	LightweightSandboxDriver,
	filterRuntimeEnv,
	sanitizeSandboxChildEnv,
} from "../src/index.ts";
import { prepareSandboxExecContext } from "../src/sandbox/background-process.ts";

function makeTmpDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function hasBinary(cmd: string): boolean {
	const res = spawnSync(process.platform === "win32" ? "where" : "which", [cmd], {
		encoding: "utf8",
		timeout: 5_000,
	});
	return res.status === 0;
}

describe("execd headless non-interactive pager environment defaults", () => {
	it("sanitizeSandboxChildEnv forces non-interactive pagers in both lightweight and strict modes while preserving toolchain vars", () => {
		const hostileBase: NodeJS.ProcessEnv = {
			PATH: "/usr/bin:/bin",
			HOME: "/tmp/fake-home",
			CARGO_HOME: "/tmp/dev-cargo",
			XDG_CACHE_HOME: "/tmp/dev-xdg-cache",
			PAGER: "less -FRX",
			GIT_PAGER: "/usr/bin/pager",
			GH_PAGER: "more",
			MANPAGER: "less",
			SYSTEMD_PAGER: "less",
		};

		for (const strict of [false, true]) {
			const sanitized = sanitizeSandboxChildEnv(hostileBase, undefined, { strict });
			assert.equal(sanitized.GIT_PAGER, "cat", `strict=${strict} GIT_PAGER`);
			assert.equal(sanitized.PAGER, "cat", `strict=${strict} PAGER`);
			assert.equal(sanitized.GH_PAGER, "cat", `strict=${strict} GH_PAGER`);
			assert.equal(sanitized.MANPAGER, "cat", `strict=${strict} MANPAGER`);
			assert.equal(sanitized.SYSTEMD_PAGER, "cat", `strict=${strict} SYSTEMD_PAGER`);
			assert.equal(sanitized.GIT_TERMINAL_PROMPT, "0", `strict=${strict} GIT_TERMINAL_PROMPT`);
			assert.equal(sanitized.CARGO_HOME, "/tmp/dev-cargo", `strict=${strict} CARGO_HOME`);
			assert.equal(sanitized.XDG_CACHE_HOME, "/tmp/dev-xdg-cache", `strict=${strict} XDG_CACHE_HOME`);
		}

		for (const key of ["GIT_PAGER", "PAGER", "GH_PAGER", "MANPAGER", "SYSTEMD_PAGER", "GIT_TERMINAL_PROMPT"]) {
			assert.equal(EXECD_RUNTIME_ENV_ALLOWLIST.has(key), true, `EXECD_RUNTIME_ENV_ALLOWLIST must include ${key}`);
		}
		const filtered = filterRuntimeEnv({
			GIT_PAGER: "cat",
			PAGER: "cat",
			GH_PAGER: "cat",
			MANPAGER: "cat",
			SYSTEMD_PAGER: "cat",
			GIT_TERMINAL_PROMPT: "0",
		});
		assert.equal(filtered.GIT_PAGER, "cat");
		assert.equal(filtered.PAGER, "cat");
		assert.equal(filtered.GH_PAGER, "cat");
		assert.equal(filtered.MANPAGER, "cat");
		assert.equal(filtered.SYSTEMD_PAGER, "cat");
		assert.equal(filtered.GIT_TERMINAL_PROMPT, "0");
	});

	it("prepareSandboxExecContext and LightweightSandboxDriver enforce non-interactive pager env even under empty or hostile baseEnv", async () => {
		const tmp = makeTmpDir("leaf-execd-pager-");
		try {
			const ctx = await prepareSandboxExecContext(
				{},
				{
					cwd: tmp,
					command: "true",
					policy: { worktreeRoot: tmp, allowNetwork: false, writable: true },
				},
			);
			try {
				assert.equal(ctx.childEnv.GIT_PAGER, "cat");
				assert.equal(ctx.childEnv.PAGER, "cat");
				assert.equal(ctx.childEnv.GH_PAGER, "cat");
				assert.equal(ctx.childEnv.MANPAGER, "cat");
				assert.equal(ctx.childEnv.SYSTEMD_PAGER, "cat");
				assert.equal(ctx.childEnv.GIT_TERMINAL_PROMPT, "0");
			} finally {
				ctx.releasePort?.();
			}

			const driver = new LightweightSandboxDriver({
				PATH: process.env.PATH,
				HOME: tmp,
				PAGER: "less",
				GIT_PAGER: "/usr/bin/pager",
				GH_PAGER: "more",
				MANPAGER: "less",
				SYSTEMD_PAGER: "less",
			});
			const res = await driver.exec({
				cwd: tmp,
				command: `${JSON.stringify(process.execPath)} -e "console.log(JSON.stringify({GIT_PAGER:process.env.GIT_PAGER,PAGER:process.env.PAGER,GH_PAGER:process.env.GH_PAGER,MANPAGER:process.env.MANPAGER,SYSTEMD_PAGER:process.env.SYSTEMD_PAGER,GIT_TERMINAL_PROMPT:process.env.GIT_TERMINAL_PROMPT}))"`,
				policy: { worktreeRoot: tmp, allowNetwork: false, writable: true },
				timeoutMs: 10_000,
			});
			assert.equal(res.exitCode, 0, res.stderr);
			assert.deepEqual(JSON.parse(res.stdout.trim()), {
				GIT_PAGER: "cat",
				PAGER: "cat",
				GH_PAGER: "cat",
				MANPAGER: "cat",
				SYSTEMD_PAGER: "cat",
				GIT_TERMINAL_PROMPT: "0",
			});

			// Real PTY git diff executed through LightweightSandboxDriver completes in <2s without hanging.
			if (process.platform !== "win32" && hasBinary("python3") && hasBinary("git")) {
				const repoDir = path.join(tmp, "repo");
				fs.mkdirSync(repoDir, { recursive: true });
				const gitEnv = {
					PATH: process.env.PATH,
					HOME: tmp,
					GIT_PAGER: "cat",
					PAGER: "cat",
					GIT_TERMINAL_PROMPT: "0",
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_AUTHOR_NAME: "Test",
					GIT_AUTHOR_EMAIL: "test@example.invalid",
					GIT_COMMITTER_NAME: "Test",
					GIT_COMMITTER_EMAIL: "test@example.invalid",
				};
				assert.equal(spawnSync("git", ["init", "-q"], { cwd: repoDir, env: gitEnv }).status, 0);
				const file = path.join(repoDir, "multi.txt");
				const lines = Array.from({ length: 120 }, (_, i) => `row-${i + 1}: before`);
				fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
				assert.equal(spawnSync("git", ["add", "multi.txt"], { cwd: repoDir, env: gitEnv }).status, 0);
				assert.equal(spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir, env: gitEnv }).status, 0);
				fs.writeFileSync(file, `${lines.map((l) => `${l} after`).join("\n")}\n`, "utf8");

				const pyScript = path.join(tmp, "pty-git.py");
				fs.writeFileSync(
					pyScript,
					[
						"import fcntl, os, pty, select, struct, subprocess, sys, termios",
						"m, s = pty.openpty()",
						"fcntl.ioctl(s, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))",
						"p = subprocess.Popen(['git', 'diff'], stdin=s, stdout=s, stderr=s, close_fds=True)",
						"os.close(s)",
						"buf = []",
						"while True:",
						"    r, _, _ = select.select([m], [], [], 0.2)",
						"    if r:",
						"        try:",
						"            d = os.read(m, 65536)",
						"            if not d: break",
						"            buf.append(d)",
						"        except OSError: break",
						"    elif p.poll() is not None: break",
						"os.close(m)",
						"rc = p.wait()",
						"sys.stdout.write(b''.join(buf).decode('utf-8', 'replace'))",
						"sys.exit(rc)",
					].join("\n"),
					"utf8",
				);

				const t0 = Date.now();
				const ptyRes = await driver.exec({
					cwd: repoDir,
					command: `python3 ${JSON.stringify(pyScript)}`,
					policy: { worktreeRoot: tmp, allowNetwork: false, writable: true },
					timeoutMs: 2_000,
				});
				const elapsedMs = Date.now() - t0;
				assert.equal(ptyRes.timedOut, false, "PTY git diff inside LightweightSandboxDriver must not time out");
				assert.equal(ptyRes.exitCode, 0, ptyRes.stderr);
				assert.ok(elapsedMs < 2_000, `PTY git diff took ${elapsedMs}ms`);
				assert.ok(ptyRes.stdout.includes("row-120: before after"));
			}
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
