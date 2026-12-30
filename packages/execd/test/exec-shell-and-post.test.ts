import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { parseWhenSchedule } from "../../kernel/src/index.ts";
import {
	createExecdClient,
	deriveKernelAndDbPaths,
	detectAccountFatal,
	detectStderrAccountFatal,
	filterRuntimeEnv,
	LightweightSandboxDriver,
	pruneOrphanWorktrees,
	resolveProxySocketPath,
	resolveShellCommand,
	resolveTrustedPreconfiguredProxySocket,
	runBash,
	sanitizeSandboxChildEnv,
} from "../src/index.ts";
import { unsafeCtxBody } from "../../harness/src/index.ts";
import { parseWhenToDeliverAt, runPost } from "../src/tools/exec-tools.ts";
import { makeTempDir, rmTempDir } from "./helpers/tmp.ts";

const postCtx = {
	actorId: "test",
	worktreeRoot: process.cwd(),
	cwd: process.cwd(),
	writeScope: [],
	sandbox: new LightweightSandboxDriver({ mode: "lightweight" }),
};

describe("Cross-platform shell, Windows env/pipes, ctx body guard, and post scheduling", () => {
	it("sanitizeSandboxChildEnv preserves Windows system non-secret env vars case-insensitively while stripping secrets", () => {
		const sanitized = sanitizeSandboxChildEnv({
			Path: "C:\\Windows\\system32;C:\\Windows",
			SystemRoot: "C:\\Windows",
			windir: "C:\\Windows",
			ComSpec: "C:\\Windows\\system32\\cmd.exe",
			PATHEXT: ".COM;.EXE;.BAT;.CMD;.PS1",
			USERPROFILE: "C:\\Users\\alice",
			APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
			LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
			ProgramData: "C:\\ProgramData",
			ProgramFiles: "C:\\Program Files",
			"ProgramFiles(x86)": "C:\\Program Files (x86)",
			CommonProgramFiles: "C:\\Program Files\\Common Files",
			HOMEDRIVE: "C:",
			HOMEPATH: "\\Users\\alice",
			OS: "Windows_NT",
			NUMBER_OF_PROCESSORS: "16",
			PROCESSOR_ARCHITECTURE: "AMD64",
			OPENAI_API_KEY: "sk-secret-must-strip",
			ANTHROPIC_API_KEY: "sk-ant-" + "secret-must-strip",
			LEAF_AUTH_PASSPHRASE: "top-secret-passphrase",
			AWS_SECRET_ACCESS_KEY: "aws-secret",
			GITHUB_TOKEN: "gh" + "p_secret",
			leaf_kernel_sock: "\\\\.\\pipe\\leaf-kernel-secret",
			leaf_root_token: "root-secret-token",
		});

		for (const [k, v] of Object.entries({
			Path: "C:\\Windows\\system32;C:\\Windows",
			SystemRoot: "C:\\Windows",
			windir: "C:\\Windows",
			ComSpec: "C:\\Windows\\system32\\cmd.exe",
			PATHEXT: ".COM;.EXE;.BAT;.CMD;.PS1",
			USERPROFILE: "C:\\Users\\alice",
			APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
			LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
			ProgramData: "C:\\ProgramData",
			ProgramFiles: "C:\\Program Files",
			"ProgramFiles(x86)": "C:\\Program Files (x86)",
			CommonProgramFiles: "C:\\Program Files\\Common Files",
			HOMEDRIVE: "C:",
			HOMEPATH: "\\Users\\alice",
			OS: "Windows_NT",
			NUMBER_OF_PROCESSORS: "16",
			PROCESSOR_ARCHITECTURE: "AMD64",
		})) {
			assert.equal(sanitized[k], v);
		}
		for (const secret of [
			"OPENAI_API_KEY",
			"ANTHROPIC_API_KEY",
			"LEAF_AUTH_PASSPHRASE",
			"AWS_SECRET_ACCESS_KEY",
			"GITHUB_TOKEN",
			"leaf_kernel_sock",
			"leaf_root_token",
		]) {
			assert.equal(sanitized[secret], undefined);
		}

		const deduped = sanitizeSandboxChildEnv(
			{ Path: "C:\\Windows\\system32", leaf_ctx_proxy_sock: "/tmp/old-proxy.sock", git_terminal_prompt: "1" },
			{ PATH: "/custom/bin", LEAF_CTX_PROXY_SOCK: "/tmp/new-proxy.sock", LEAF_KERNEL_SOCK: "/tmp/must-strip-kernel.sock" },
		);
		assert.equal(deduped.PATH, "/custom/bin");
		assert.equal("Path" in deduped, false, "mixed-case Path must be replaced by PATH");
		assert.equal(deduped.LEAF_CTX_PROXY_SOCK, "/tmp/new-proxy.sock");
		assert.equal("leaf_ctx_proxy_sock" in deduped, false, "mixed-case leaf_ctx_proxy_sock must be replaced");
		assert.equal(deduped.LEAF_KERNEL_SOCK, undefined, "LEAF_KERNEL_SOCK must be stripped when proxy sock is set");
		assert.equal(deduped.git_terminal_prompt, "1");
		assert.equal("GIT_TERMINAL_PROMPT" in deduped, false, "must not duplicate GIT_TERMINAL_PROMPT when lowercase already set");

		const lowerProxy = sanitizeSandboxChildEnv(
			{ Path: "C:\\Windows" },
			{ leaf_ctx_proxy_sock: "/tmp/lower-proxy.sock", leaf_kernel_sock: "/tmp/kernel.sock" },
		);
		assert.equal(lowerProxy.leaf_ctx_proxy_sock, "/tmp/lower-proxy.sock");
		assert.equal(lowerProxy.leaf_kernel_sock, undefined);
		assert.equal(lowerProxy.LEAF_KERNEL_SOCK, undefined);
	});

	it("resolveShellCommand selects pwsh.exe -> powershell.exe -> ComSpec on win32 and LightweightSandboxDriver honors it", (t) => {
		const tmp = makeTempDir("leaf-i3549-execd-shell-");
		t.after(() => rmTempDir(tmp));
		const pwshExe = path.join(tmp, "pwsh.exe");
		fs.writeFileSync(pwshExe, "stub");

		const winPwsh = resolveShellCommand("Get-Location", {
			platform: "win32",
			env: { PATH: tmp, PATHEXT: ".EXE", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
		});
		assert.equal(winPwsh.bin, pwshExe);
		assert.deepEqual(winPwsh.args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
		assert.equal(winPwsh.args.length, 4);
		assert.ok(winPwsh.args[3]!.startsWith("try { [Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false);"));
		assert.ok(winPwsh.args[3]!.endsWith("\nGet-Location"));

		const winCmd = resolveShellCommand("ver", {
			platform: "win32",
			env: { PATH: "", PATHEXT: ".EXE", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
		});
		assert.equal(winCmd.bin, "C:\\Windows\\System32\\cmd.exe");
		assert.deepEqual(winCmd.args, ["/d", "/s", "/c", '"ver"']);
		assert.equal(winCmd.windowsVerbatimArguments, true);

		const lw = new LightweightSandboxDriver({
			platform: "win32",
			mode: "lightweight",
			env: { PATH: "", PATHEXT: ".EXE", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
		});
		assert.equal(lw.shell, "C:\\Windows\\System32\\cmd.exe");
	});

	it("passes a UTF-8 PowerShell script through the bash tool and preserves Chinese stdout and stderr", async (t) => {
		const cwd = makeTempDir("leaf-shell-");
		t.after(() => rmTempDir(cwd));
		const shell = process.platform === "win32" ? "powershell.exe" : path.join(cwd, "powershell.exe");
		const command = 'Write-Output "中文 && 原文"\nif ($?) { [Console]::Error.WriteLine(\'日志 || 原文\') }';
		if (process.platform !== "win32") {
			fs.writeFileSync(path.join(cwd, "package.json"), '{"type":"commonjs"}\n', "utf8");
			fs.writeFileSync(
				shell,
				`#!${process.execPath}
const assert = require('node:assert/strict');
assert.deepEqual(process.argv.slice(2, 5), ['-NoProfile', '-NonInteractive', '-Command']);
assert.equal(process.argv.length, 6);
assert.ok(process.argv[5].includes('catch { $OutputEncoding = [System.Text.UTF8Encoding]::new($false); try { [Console]::OutputEncoding = $OutputEncoding } catch {}'));
assert.ok(process.argv[5].endsWith(${JSON.stringify("\n" + command)}));
console.log('中文 && 原文');
console.error('日志 || 原文');
`,
				{ mode: 0o755 },
			);
		}
		const sandbox = new LightweightSandboxDriver({ mode: "lightweight", platform: "win32", shell });
		const result = await runBash(
			{ command },
			{ sandbox, cwd, worktreeRoot: cwd, writeScope: ["."], actorId: "test", useWorkerCapabilityProxy: false },
		);
		assert.equal(result.exitCode, 0, result.text);
		assert.match(result.text, /中文 && 原文/);
		assert.match(result.text, /日志 \|\| 原文/);
	});

	it("handles Windows Named Pipes across ExecdClient, deriveKernelAndDbPaths, proxy socket helpers, and worktree GC", async (t) => {
		const tmp = makeTempDir("leaf-i3549-execd-pipe-");
		t.after(() => rmTempDir(tmp));
		const client = createExecdClient({ socketPath: "//./pipe/leaf-execd-abc123" });
		assert.equal(client.socketPath, "\\\\.\\pipe\\leaf-execd-abc123");

		const derived = deriveKernelAndDbPaths(
			{ LEAF_KERNEL_SOCK: "//./pipe/leaf-kernel-abc123", LEAF_STATE_DB: path.join(tmp, "state.db") },
			tmp,
		);
		assert.equal(derived.upstreamKernelSock, "\\\\.\\pipe\\leaf-kernel-abc123");

		const winProxyPipe = resolveProxySocketPath({ platform: "win32" });
		assert.match(winProxyPipe, /^\\\\\.\\pipe\\leaf-ctx-proxy-\d+-[0-9a-f]{32}$/);
		assert.equal(
			resolveTrustedPreconfiguredProxySocket(winProxyPipe, { forbiddenPaths: ["\\\\.\\pipe\\leaf-kernel-abc123"] }),
			winProxyPipe,
		);
		assert.equal(resolveTrustedPreconfiguredProxySocket("\\\\.\\pipe\\leaf-kernel-1234-abcdef0123456789"), null);
		assert.equal(resolveTrustedPreconfiguredProxySocket(winProxyPipe, { forbiddenPaths: [winProxyPipe] }), null);

		const wtBaseDir = path.join(tmp, "worktrees");
		fs.mkdirSync(wtBaseDir, { recursive: true });
		const gcReport = await pruneOrphanWorktrees({
			baseDir: wtBaseDir,
			kernelSockPath: "//./pipe/leaf-kernel-missing-i3549",
			rpcTimeoutMs: 250,
		});
		assert.ok(gcReport.skippedReason === "kernel_unavailable" || gcReport.skippedReason === "kernel_rpc_error");
	});

	it("detectAccountFatal and detectStderrAccountFatal delegate cleanly to @leaf/harness", () => {
		assert.equal(detectStderrAccountFatal("curl: (22) HTTP 403 Forbidden"), null);
		const revoked = detectAccountFatal("Your account has been suspended", 403);
		assert.ok(revoked);
		assert.equal(revoked.statusCode, 403);
		const underscored = detectStderrAccountFatal("FATAL: account_revoked by upstream");
		assert.ok(underscored);
		assert.equal(underscored.code, "account_fatal");
	});

	it("rejects ctx expansion before preparing a sandbox and ignores protected bodies/unrelated commands", async () => {
		for (const command of [
			"ctx post --to user <<EOF\n`pwd`\nEOF",
			"ctx note <<- END",
			"ctx compact --file - <<DOC",
			'true && ctx issue create --title T --body "a `cmd`"',
			'echo ok; ctx issue set I1 --body="a $(pwd)"',
			'ctx issue say I1 -m "`ctx note`" | cat',
			'ctx issue close I1 --summary "a $(date)"',
			'ctx delegate agy "run `make`" --issue I1',
			'ctx delegate agy --issue I1 --worktree "run $(make)"',
			"cat <<'END'\nctx note -m 'ok'\nEND\nctx note <<EOF",
			'FOO=x bin/ctx --json post --to parent \\\n -m "a $(foo)"',
		]) {
			const result = await runBash({ command }, {} as Parameters<typeof runBash>[1]);
			assert.equal(result.exitCode, 2, command);
			assert.equal(result.isError, true);
			assert.match(result.text, /^[^\n]*<<'EOF'[^\n]*$/, command);
		}

		for (const command of [
			...["<<'EOF'", "<<-'EOF'", '<<"EOF"', "<<\\EOF", "<<E'O'F"].map(
				(op) => "ctx note " + op + '\nctx post -m "`cmd` $(pwd)"\nEOF',
			),
			"ctx post -m '`cmd` and $(foo)'",
			'ctx note -m "\\`foo\\` \\$(foo)"',
			"ctx note <<< 'text' # ctx compact <<EOF",
			"ctx note <<-'END' | cat <<EOF\n\t$(foo)\n\tEND\nctx note <<BAD\nEOF",
			'echo ctx note -m "$(pwd)"; git commit -m "`date`" && ctx note -m "ok"',
			"node -e 'ctx note <<EOF'",
			'ctx delegate agy --name "$(date)" --issue I1 safe',
			'ctx issue list --summary "`cmd`"',
			'ctx issue create --title "$(date)" --body "ok"',
			"cat <<EOF | ctx note\n$(foo)\nEOF",
			"printf '%s' '$(foo)' | ctx note && echo '<<EOF'",
		]) {
			assert.equal(unsafeCtxBody(command), false, command);
		}
	});

	it("issue_say requires one unambiguous issue reference before posting or ending", () => {
		const reply = { to: "user", kind: "issue_say", body: "done" };
		for (const field of ["refId", "issueId"]) {
			const result = runPost({ ...reply, [field]: " i42 " }, postCtx);
			assert.equal(result.outboundInbox?.[0]?.refId, "I42");
		}
		for (const fields of [{}, { refId: "main" }, { refId: "I1", issueId: "I2" }]) {
			const result = runPost({ ...reply, ...fields, end: true }, postCtx);
			assert.equal(result.isError, true);
			assert.ok(!result.endTurn && !result.outboundInbox?.length);
		}
	});

	it("post scheduling preserves DST clock time, validates waits atomically, and agrees with kernel on epochs/ISO", (t) => {
		const previous = process.env.TZ;
		t.after(() => {
			if (previous === undefined) delete process.env.TZ;
			else process.env.TZ = previous;
		});
		process.env.TZ = "America/Los_Angeles";
		for (const day of [8, 9]) {
			const now = new Date(2026, 2, day, 12).getTime();
			const expected = new Date(2026, 2, day + 1, 2, 30).getTime();
			assert.equal(parseWhenSchedule("02:30", now).deliverAt, expected);
			assert.equal(parseWhenToDeliverAt("02:30", now), expected);
		}

		for (const waits of ["owner,until:25:00", "agent:,owner", "owner,issue:", "owner,unknown,until:12:00"]) {
			const result = runPost({ waits, end: true, to: "parent", body: "test" }, postCtx);
			assert.equal(result.isError, true, waits);
			assert.match(result.text, /invalid "waits"/);
			assert.ok(!result.endTurn);
			assert.equal(result.waits, undefined);
			assert.equal(result.outboundInbox?.length ?? 0, 0);
		}

		const silent = runPost({ to: "parent", body: "done", end: true, read: "next" }, postCtx);
		assert.equal(silent.outboundInbox?.[0]?.payload.end, true);
		assert.equal(silent.outboundInbox?.[0]?.readUrgency, "next");

		// omitting `read` leaves readUrgency undefined so Kernel inherits delegate returnRead (soon/next/now)
		const omittedRead = runPost({ to: "parent", body: "report", end: true }, postCtx);
		assert.equal(omittedRead.isError, false);
		assert.equal(omittedRead.outboundInbox?.[0]?.readUrgency, undefined);
		assert.equal("readUrgency" in (omittedRead.outboundInbox?.[0] ?? {}), false);

		const explicitNow = runPost({ to: "parent", body: "urgent", end: true, read: "now" }, postCtx);
		assert.equal(explicitNow.outboundInbox?.[0]?.readUrgency, "now");

		const validWaits = runPost({ waits: "owner, , until:12:00,", end: true }, postCtx);
		assert.equal(validWaits.isError, false);
		assert.equal(validWaits.endTurn, true);
		assert.deepEqual(validWaits.waits?.map((wait) => wait.waitKind), ["owner", "until"]);

		for (const when of ["1800000000", "1800000000000", "2028-02-29 09:00", "2027-04-30T00:15+08:00"]) {
			const expected = when.startsWith("180") ? 1800000000000 : Date.parse(when);
			const onceRes = runPost({ to: "parent", body: "test", when }, postCtx);
			assert.equal(onceRes.outboundInbox?.[0]!.deliverAt, expected);
			const periodic = runPost({ to: "parent", body: "test", when: when + " every 1h" }, postCtx);
			const raw = periodic.outboundInbox?.[0]!.payload.when;
			assert.ok(typeof raw === "string");
			assert.equal(parseWhenSchedule(raw).deliverAt, expected);
		}
		for (const invalid of ["123", "18000000000", "2027-02-29 09:00", "2027-04-31T09:00Z"]) {
			for (const when of [invalid, invalid + " every 1h"]) {
				assert.throws(() => parseWhenSchedule(when), /Unsupported time/);
				const result = runPost({ to: "parent", body: "test", when }, postCtx);
				assert.equal(result.isError, true);
				assert.equal(result.outboundInbox, undefined);
			}
		}

		for (const epoch of [1_800_000_000, 1_800_000_000_000]) {
			assert.equal(parseWhenSchedule(epoch).deliverAt, 1_800_000_000_000);
			assert.equal(parseWhenToDeliverAt(epoch), 1_800_000_000_000);
		}
		for (const invalid of [18_000_000_000, 180_000_000_000, 18_000_000_000_000, Infinity, NaN]) {
			assert.throws(() => parseWhenSchedule(invalid), /Unsupported time/);
			assert.equal(parseWhenToDeliverAt(invalid), undefined);
		}
	});

	it("filterRuntimeEnv preserves Windows Path/PATH case variants and keeps bash child env able to resolve powershell.exe", (t) => {
		const tmp = makeTempDir("leaf-i4640-execd-");
		t.after(() => rmTempDir(tmp));
		const psDir = path.join(tmp, "powershell");
		fs.mkdirSync(psDir, { recursive: true });
		const psExe = path.join(psDir, "powershell.exe");
		fs.writeFileSync(psExe, "stub");

		const fromPathOnly = filterRuntimeEnv(
			{ Path: `C:\\WINDOWS\\system32;${psDir}`, LEAF_ACTOR_ID: "root" },
			"win32",
		);
		assert.equal(fromPathOnly.PATH, `C:\\WINDOWS\\system32;${psDir}`);
		assert.equal("Path" in fromPathOnly, false);

		const fromMixed = filterRuntimeEnv(
			{ PATH: "C:\\Users\\leaf\\bin", Path: `C:\\WINDOWS\\system32;${psDir}` },
			"win32",
		);
		assert.equal("Path" in fromMixed, false);
		assert.deepEqual(fromMixed.PATH?.split(";"), ["C:\\Users\\leaf\\bin", "C:\\WINDOWS\\system32", psDir]);

		// POSIX stays strictly case-sensitive: `Path` is NOT allowlisted as `PATH`
		const posixFiltered = filterRuntimeEnv({ Path: "/not/path", PATH: "/usr/bin:/bin" }, "linux");
		assert.equal(posixFiltered.PATH, "/usr/bin:/bin");
		assert.equal("Path" in posixFiltered, false);

		// Child env built via sanitizeSandboxChildEnv + filtered runtimeEnv still resolves powershell.exe
		const childEnv = sanitizeSandboxChildEnv(
			{ Path: `C:\\WINDOWS\\system32;C:\\WINDOWS;${psDir}`, ComSpec: "C:\\WINDOWS\\system32\\cmd.exe" },
			fromMixed,
		);
		assert.equal("Path" in childEnv, false);
		const shell = resolveShellCommand("where powershell", { platform: "win32", env: childEnv });
		assert.equal(shell.bin, psExe);
	});

	it("runPost rejects missing/empty/misnamed body and missing recipient while preserving silent end/waits", () => {
		for (const alias of ["text", "message", "content"] as const) {
			const res = runPost({ to: "user", [alias]: "hi", end: true }, postCtx);
			assert.equal(res.isError, true, alias);
			assert.match(res.text, /"body"/);
			assert.match(res.text, new RegExp(`"${alias}"`));
			assert.ok(!res.endTurn);
			assert.equal(res.outboundInbox?.length ?? 0, 0);
		}
		for (const bad of [
			{ to: "user", end: true },
			{ to: "user", body: "", end: true },
			{ to: "user", body: "   \n\t ", end: true },
			{ to: "user", body: 123, end: true },
			{ to: " , ", body: "hi", end: true },
			{ to: 123, body: "hi", end: true },
			{ body: "hi", end: true },
			{ text: "hi", end: true },
		]) {
			const res = runPost(bad as Record<string, unknown>, postCtx);
			assert.equal(res.isError, true, JSON.stringify(bad));
			assert.ok(!res.endTurn, JSON.stringify(bad));
			assert.equal(res.outboundInbox?.length ?? 0, 0, JSON.stringify(bad));
		}

		const silentEnd = runPost({ end: true }, postCtx);
		assert.equal(silentEnd.isError, false);
		assert.equal(silentEnd.endTurn, true);
		assert.equal(silentEnd.outboundInbox?.length ?? 0, 0);

		const waitEnd = runPost({ waits: "until:5m", end: true }, postCtx);
		assert.equal(waitEnd.isError, false);
		assert.equal(waitEnd.endTurn, true);
		assert.equal(waitEnd.waits?.length, 1);

		const valid = runPost({ to: "user", body: "hi", end: true }, postCtx);
		assert.equal(valid.isError, false);
		assert.equal(valid.endTurn, true);
		assert.equal(valid.outboundInbox?.[0]?.payload.text, "hi");

		const threaded = runPost(
			{
				to: "parent",
				body: "reply with schedule",
				kind: "issue_say",
				refId: "i42",
				replyTo: "inbox:agent1:99",
				key: "progress-key",
				read: "soon",
				when: "if worker-1:idle timeout 10m",
				waits: "agent:worker-1",
				next: "review reply",
				end: true,
			},
			{ ...postCtx, parentId: "agent1" },
		);
		assert.equal(threaded.isError, false);
		assert.equal(threaded.endTurn, true);
		assert.equal(threaded.outboundInbox?.[0]?.targetActorId, "agent1");
		assert.equal(threaded.outboundInbox?.[0]?.kind, "issue_say");
		assert.equal(threaded.outboundInbox?.[0]?.refId, "I42");
		assert.equal(threaded.outboundInbox?.[0]?.dedupKey, "progress-key");
		assert.equal(threaded.outboundInbox?.[0]?.readUrgency, "soon");
		assert.equal(threaded.outboundInbox?.[0]?.payload.replyTo, "inbox:agent1:99");
		assert.equal(threaded.outboundInbox?.[0]?.payload.when, "if worker-1:idle timeout 10m");
		assert.equal(threaded.waits?.[0]?.waitKind, "agent");
		assert.equal(threaded.waits?.[0]?.targetId, "worker-1");
		assert.equal(threaded.waits?.[0]?.nextHint, "review reply");
		assert.equal(threaded.next, "review reply");
	});
});
