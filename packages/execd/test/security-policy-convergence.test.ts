import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_SENSITIVE_READ_PATTERNS } from "../../platform/src/index.ts";
import { createSandboxDriver, DEFAULT_DENY_READ } from "../src/sandbox/driver.ts";
import { runRead, runWrite, type SharedToolRuntimeContext } from "../src/tools/file-tools.ts";

describe("execd unified sensitive-path denyRead convergence", () => {
	it("derives DEFAULT_DENY_READ from platform DEFAULT_SENSITIVE_READ_PATTERNS and blocks nested secrets/keys/handover/keychain while allowing normal deliverables", async () => {
		assert.equal(DEFAULT_DENY_READ, DEFAULT_SENSITIVE_READ_PATTERNS);

		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-execd-sec-policy-"));
		const wt = path.join(tmp, "wt");
		fs.mkdirSync(wt, { recursive: true });

		const sensitiveFiles = [
			"server.pem",
			"certs/ca.pem",
			"certs/TLS.PEM",
			"api.key",
			"certs/server.key",
			"certs/SIGNING.KEY",
			"certs/bundle.p12",
			"certs/export.pfx",
			"secrets/foo.txt",
			"a/b/secrets/api.txt",
			"my-credentials.json",
			"sub/foo_credentials.json",
			"handover-jd.json",
			"browser-runs/run-1/handover-jd.json",
			"ops/HANDOVER-2026.JSON",
			".env",
			"sub/.env",
			".env.local",
			".env.production",
			"sub/.env.prod",
			"foo.env.local",
			"sub/app.env.staging",
			"login.keychain-db",
			"sub/login.keychain-db",
			"auth.json",
			"sub/auth.json",
			"sub/id_rsa",
			"sub/id_ed25519",
			"sub/.pgpass",
			"sub/.my.cnf",
			"sub/.htpasswd",
			"sub/cookies.sqlite",
			"sub/cookies.json",
			"sub/im-state.db-wal",
			".netrc",
			"sub/.npmrc",
		];

		for (const rel of sensitiveFiles) {
			const full = path.join(wt, rel);
			fs.mkdirSync(path.dirname(full), { recursive: true });
			fs.writeFileSync(full, `TOP_SECRET_VALUE_${rel}\n`, "utf8");
		}

		const allowedFiles: ReadonlyArray<[string, string]> = [
			["deliver/report.html", "<h1>Report OK</h1>\n"],
			["deliver/chart.png", "PNG-MOCK-DATA\n"],
			["src/index.ts", "export const ok = 1;\n"],
			["docs/README.md", "# Docs OK\n"],
			["docs/handover-summary.md", "# Handover Summary\n"],
			["data/report-handover.json", '{"summary":true}\n'],
			// Legitimate code/doc/deliverable files containing secret/credential/token in names
			["packages/runner/src/credential-lock.ts", "export const lock = true;\n"],
			["packages/platform/src/secret-guard.ts", "export const guard = true;\n"],
			["packages/gateway/src/auth-token.ts", "export const token = true;\n"],
			["docs/secret-audit.md", "# Secret Audit\n"],
			["deliver/secret-report.html", "<h1>Audit Report</h1>\n"],
			["secret-worktree/deliver/report.html", "<h1>Worktree Report</h1>\n"],
		];

		for (const [rel, body] of allowedFiles) {
			const full = path.join(wt, rel);
			fs.mkdirSync(path.dirname(full), { recursive: true });
			fs.writeFileSync(full, body, "utf8");
		}

		const ctx: SharedToolRuntimeContext = {
			worktreeRoot: wt,
			cwd: wt,
			writeScope: [],
			sandbox: createSandboxDriver({ mode: "local" }),
			actorId: "worker-i1146",
		};

		try {
			// Every sensitive worktree file is blocked by DEFAULT_DENY_READ (no extra sandboxPolicy needed)
			for (const rel of sensitiveFiles) {
				const res = await runRead({ path: rel }, ctx);
				assert.equal(res.isError, true, `runRead must block sensitive path "${rel}"`);
				assert.match(res.text, /denyRead/, `Expected denyRead error for "${rel}", got: ${res.text}`);
				assert.doesNotMatch(res.text, /TOP_SECRET_VALUE_/);
			}

			// Home-directory sensitive credential paths are blocked by DEFAULT_DENY_READ
			for (const homeSensitive of [
				"~/.ssh/id_rsa",
				"~/.aws/credentials",
				"~/.gnupg/secring.gpg",
				"~/.config/tool/auth.json",
				"~/.netrc",
			]) {
				const res = await runRead({ path: homeSensitive }, ctx);
				assert.equal(res.isError, true, `runRead must block "${homeSensitive}"`);
				assert.match(res.text, /denyRead/, `Expected denyRead error for "${homeSensitive}", got: ${res.text}`);
			}

			// Normal deliverables, code, and docs are 100% allowed
			for (const [rel, expectedBody] of allowedFiles) {
				const res = await runRead({ path: rel }, ctx);
				assert.equal(res.isError, false, `runRead must allow "${rel}", got: ${res.text}`);
				assert.equal(res.text, expectedBody);
			}

			// Hardlinked file inside worktree is blocked by runRead (nlink > 1)
			const hlOrig = path.join(wt, "deliver", "hl-orig.txt");
			const hlLink = path.join(wt, "deliver", "hl-alias.txt");
			fs.writeFileSync(hlOrig, "HARDLINK_SECRET\n", "utf8");
			fs.linkSync(hlOrig, hlLink);
			const hlRead = await runRead({ path: "deliver/hl-alias.txt" }, ctx);
			assert.equal(hlRead.isError, true, "runRead must reject hardlinked files (nlink > 1)");
			assert.match(hlRead.text, /hardlink/i);

			// FIFO inside worktree is rejected non-blocking (O_NONBLOCK)
			if (process.platform !== "win32") {
				const fifoPath = path.join(wt, "deliver", "test.fifo");
				execFileSync("mkfifo", [fifoPath]);
				const started = Date.now();
				const fifoRead = await runRead({ path: "deliver/test.fifo" }, ctx);
				assert.equal(fifoRead.isError, true, "runRead must reject FIFO special files");
				assert.ok(Date.now() - started < 2000, "runRead must not hang on FIFO");
			}

			// runWrite enforces denyRead both before and after mkdir (even for symlinked parent dirs)
			const writeCtx: SharedToolRuntimeContext = { ...ctx, writeScope: ["."] };
			const denyWriteSecret = await runWrite({ path: "newdir/secrets/api.txt", content: "x" }, writeCtx);
			assert.equal(denyWriteSecret.isError, true);
			assert.match(denyWriteSecret.text, /denyRead/);

			// Symlinked directory redirecting a normal-looking path into secrets/ (caught on safePath/finalPath denyRead)
			const realSecretsDir = path.join(wt, "secrets");
			const symlinkParent = path.join(wt, "innocent-dir");
			fs.symlinkSync(realSecretsDir, symlinkParent);
			const symWrite = await runWrite({ path: "innocent-dir/note.txt", content: "leak" }, writeCtx);
			assert.equal(symWrite.isError, true, "runWrite must block symlink redirection into secrets/");
			assert.match(symWrite.text, /denyRead|denyWrite/);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});
