import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { IDLE_PSI_ENV, IDLE_PSI_PATHS } from "../../../scripts/run-tests.mjs";
import { createAdmissionController } from "../src/admission/psi-cgroup.ts";
import {
	createExecdClient,
	createExecdDaemon,
	createExecdToolExecutor,
	createSandboxDriver,
	ExecdClientError,
	filterRuntimeEnv,
	parseSocketMode,
	verifyAuthTokenConstantTime,
} from "../src/index.ts";
import { makeTempDir, makeTempDirAsync } from "./helpers/tmp.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_ENTRY = path.resolve(__dirname, "../src/daemon.ts");


describe("execd/daemon + client", () => {
	it("parses socket modes and verifies auth tokens in constant time", () => {
		assert.equal(parseSocketMode(undefined, false), 0o660);
		assert.equal(parseSocketMode(undefined, true), 0o666);
		assert.equal(parseSocketMode("0600", true), 0o600);
		assert.equal(parseSocketMode("640", false), 0o640);
		assert.throws(() => parseSocketMode("invalid", false), /Invalid LEAF_EXECD_SOCK_MODE/);

		assert.equal(verifyAuthTokenConstantTime("secret-123", "secret-123"), true);
		assert.equal(verifyAuthTokenConstantTime("secret-124", "secret-123"), false);
		assert.equal(verifyAuthTokenConstantTime("short", "secret-123"), false);
		assert.equal(verifyAuthTokenConstantTime("", "secret-123"), false);
		assert.equal(verifyAuthTokenConstantTime(undefined, "secret-123"), false);
	});

	it("filters runtimeEnv to allowlisted non-secret keys only", () => {
		const filtered = filterRuntimeEnv({
			LEAF_KERNEL_SOCK: "/run/leaf/kernel.sock",
			LEAF_STATE_DB: "/var/lib/leaf/state.db",
			LEAF_ACTOR_ID: "agent42",
			PATH: "/usr/local/bin:/usr/bin:/bin",
			FEISHU_APP_SECRET: "leaked-feishu",
			MAGPIE_API_KEY: "leaked-magpie",
			OPENAI_API_KEY: "leaked-openai",
			CUSTOM_PASSWORD: "leaked-password",
			RANDOM_UNLISTED: "dropped",
		});

		assert.deepEqual(filtered, {
			LEAF_KERNEL_SOCK: "/run/leaf/kernel.sock",
			LEAF_STATE_DB: "/var/lib/leaf/state.db",
			LEAF_ACTOR_ID: "agent42",
			PATH: "/usr/local/bin:/usr/bin:/bin",
		});
	});

	it("starts daemon on temp socket with auth token, verifies ping, rejects missing/wrong token, and unlinks stale socket", async () => {
		const tmp = makeTempDir("leaf-execd-auth-");
		const sockPath = path.join(tmp, "execd.sock");
		const logs: Record<string, unknown>[] = [];
		const token = "execd-test-token-9f8e7d6c";

		const daemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: sockPath,
			authToken: token,
			sandboxMode: "local",
			log: (entry) => logs.push(entry),
		});

		// Create a stale file at the resolved daemon socket path to verify daemon unlinks it on start.
		fs.mkdirSync(path.dirname(daemon.socketPath), { recursive: true, mode: 0o700 });
		fs.writeFileSync(daemon.socketPath, "stale-socket");

		await daemon.start();
		try {
			const stat = fs.statSync(daemon.socketPath);
			assert.equal(stat.isSocket(), true);
			assert.equal(stat.mode & 0o777, 0o666);

			assert.equal(logs.some((e) => e.event === "execd.started"), true);

			// Valid token -> ping succeeds
			const client = createExecdClient({ socketPath: sockPath, authToken: token });
			try {
				const pong = await client.ping();
				assert.equal(pong.ok, true);
				assert.equal(pong.pid, process.pid);
				assert.equal(pong.uid, process.getuid?.() ?? -1);
				assert.equal(pong.gid, process.getgid?.() ?? -1);
				assert.equal(typeof pong.uptimeMs, "number");
				assert.ok(pong.uptimeMs >= 0);
			} finally {
				await client.close();
			}

			// Missing token -> rejected with UNAUTHORIZED
			const noAuthClient = createExecdClient({ socketPath: sockPath, authToken: "" });
			try {
				await assert.rejects(
					() => noAuthClient.ping(),
					(err: unknown) => err instanceof ExecdClientError && err.code === "UNAUTHORIZED",
				);
			} finally {
				await noAuthClient.close();
			}

			// Wrong token -> rejected with UNAUTHORIZED
			const wrongAuthClient = createExecdClient({
				socketPath: sockPath,
				authToken: "wrong-token-0000",
			});
			try {
				await assert.rejects(
					() => wrongAuthClient.ping(),
					(err: unknown) => err instanceof ExecdClientError && err.code === "UNAUTHORIZED",
				);
			} finally {
				await wrongAuthClient.close();
			}
		} finally {
			await daemon.close("test-done");
			assert.equal(logs.some((e) => e.event === "execd.stopped"), true);
			assert.equal(fs.existsSync(daemon.socketPath), false);
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("shortens an explicit Unix socket path beyond sun_path and lets clients resolve the same endpoint", { skip: process.platform === "win32" }, async () => {
		const tmp = makeTempDir("leaf-execd-long-sock-");
		const dataDir = path.join(tmp, "data");
		const tracesDir = path.join(tmp, "traces");
		const stateDb = path.join(dataDir, "state.db");
		const kernelSock = path.join(tmp, "kernel.sock");
		const longSocketPath = path.join(tmp, "nested-".repeat(18), "execd.sock");
		assert.ok(Buffer.byteLength(longSocketPath, "utf8") > 107);

		const daemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: longSocketPath,
			sandboxMode: "local",
			env: {
				NODE_ENV: "test",
				LEAF_DATA_DIR: dataDir,
				LEAF_TRACES_DIR: tracesDir,
				LEAF_STATE_DB: stateDb,
				LEAF_KERNEL_SOCK: kernelSock,
				LEAF_KERNEL_SOCKET: kernelSock,
			},
			log: () => {},
		});
		assert.notEqual(daemon.socketPath, path.resolve(longSocketPath));
		assert.ok(Buffer.byteLength(daemon.socketPath, "utf8") < 104);
		const resolvedTmpLeafPrefix = path.join(path.resolve(os.tmpdir()), "leaf-");
		const realTmpLeafPrefix = path.join(fs.realpathSync(os.tmpdir()), "leaf-");
		assert.ok(
			daemon.socketPath.startsWith("/tmp/leaf-") ||
				daemon.socketPath.startsWith(resolvedTmpLeafPrefix) ||
				daemon.socketPath.startsWith(realTmpLeafPrefix),
			`expected shortened socket under /tmp/leaf-, ${resolvedTmpLeafPrefix}, or ${realTmpLeafPrefix}, got ${daemon.socketPath}`,
		);

		await daemon.start();
		try {
			assert.equal(fs.statSync(daemon.socketPath).isSocket(), true);
			const client = createExecdClient({
				socketPath: longSocketPath,
				env: {
					LEAF_DATA_DIR: dataDir,
					LEAF_STATE_DB: stateDb,
					LEAF_KERNEL_SOCK: kernelSock,
					LEAF_KERNEL_SOCKET: kernelSock,
				},
			});
			assert.equal(client.socketPath, daemon.socketPath);
			try {
				assert.equal((await client.ping()).ok, true);
			} finally {
				await client.close();
			}
		} finally {
			await daemon.close();
		}
		assert.equal(fs.existsSync(daemon.socketPath), false);
	});

	it("executes read, write, edit, bash, and post tools via IPC and prevents secret env leakage", async () => {
		const tmp = makeTempDir("leaf-execd-tools-");
		const sockPath = path.join(tmp, "execd.sock");
		const worktree = path.join(tmp, "wt");
		fs.mkdirSync(worktree, { recursive: true });
		const token = "tools-token-abc123";

		// Inject secret env vars into daemon's sandbox base env to prove they never leak to bash child.
		const poisonedBaseEnv: NodeJS.ProcessEnv = {
			...process.env,
			FEISHU_APP_SECRET: "super-secret-feishu-from-daemon",
			MAGPIE_API_KEY: "super-secret-magpie-from-daemon",
		};

		const sandbox = createSandboxDriver({ mode: "strict", env: poisonedBaseEnv });

		const daemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: sockPath,
			authToken: token,
			sandbox,
			log: () => {},
		});

		await daemon.start();
		const client = createExecdClient({ socketPath: sockPath, authToken: token });

		try {
			const ctx = {
				workDir: worktree,
				worktreeRoot: worktree,
				actorId: "agent-test-1",
				parentId: "agent-parent-0",
				runtimeEnv: {
					LEAF_ACTOR_ID: "agent-test-1",
					LEAF_KERNEL_SOCK: "/tmp/fake-kernel.sock",
					FEISHU_APP_SECRET: "super-secret-feishu-from-caller",
					MAGPIE_API_KEY: "super-secret-magpie-from-caller",
				},
			};

			// 1. write
			const writeRes = await client.execute(
				{ tool: "write", args: { path: "notes/hello.txt", content: "line1\nhello world\nline3\n" } },
				ctx,
			);
			assert.equal(writeRes.isError, false);
			assert.match(writeRes.text, /Wrote \d+ bytes/);

			// 2. read with offset/limit
			const readRes = await client.execute(
				{ tool: "read", args: { path: "notes/hello.txt", offset: 2, limit: 1 } },
				ctx,
			);
			assert.equal(readRes.isError, false);
			assert.equal(readRes.text, "hello world");

			// 3. edit
			const editRes = await client.execute(
				{
					tool: "edit",
					args: {
						path: "notes/hello.txt",
						edits: [{ oldText: "hello world", newText: "hello execd" }],
					},
				},
				ctx,
			);
			assert.equal(editRes.isError, false);
			assert.match(editRes.text, /Applied 1 edit/);

			const readAfterEdit = await client.execute(
				{ tool: "read", args: { path: "notes/hello.txt" } },
				ctx,
			);
			assert.equal(readAfterEdit.isError, false);
			assert.equal(readAfterEdit.text, "line1\nhello execd\nline3\n");

			// 4. bash under strict sandbox: verify command works, allowlisted env passes, secrets do NOT leak
			const bashRes = await client.execute(
				{
					tool: "bash",
					args: {
						command:
							'printf "actor=%s|feishu=%s|magpie=%s|cwd=%s" "$LEAF_ACTOR_ID" "${FEISHU_APP_SECRET:-}" "${MAGPIE_API_KEY:-}" "$(pwd)"',
					},
				},
				ctx,
			);
			assert.equal(bashRes.isError, false, `bash failed: ${bashRes.text}`);
			assert.equal(bashRes.exitCode, 0);
			assert.match(bashRes.text, /actor=agent-test-1\|feishu=\|magpie=\|cwd=/);
			assert.doesNotMatch(bashRes.text, /super-secret/);

			// 5. post tool
			const postRes = await client.execute(
				{ tool: "post", args: { to: "parent", body: "all done", end: true } },
				ctx,
			);
			assert.equal(postRes.isError, false);
			assert.equal(postRes.endTurn, true);
			assert.equal(postRes.outboundInbox?.length, 1);
			assert.equal(postRes.outboundInbox?.[0].targetActorId, "agent-parent-0");

			// 5b. B2: post tool rejects reserved owner kinds & bg_task.* kinds before queueing into outboundInbox
			for (const reservedKind of ["user_message", "user", "USER_MESSAGE", "bg_task.exit", "BG_TASK.overdue"]) {
				const badPost = await client.execute(
					{ tool: "post", args: { to: "parent", body: "spoof", kind: reservedKind } },
					ctx,
				);
				assert.equal(badPost.isError, true, `expected post kind="${reservedKind}" to fail`);
				assert.deepEqual(badPost.outboundInbox, [], `expected empty outboundInbox for reserved kind="${reservedKind}"`);
			}
		} finally {
			await client.close();
			await daemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("rejects read-only worktreeRoot (/opt/leaf/releases, chmod 0555 dir) and out-of-scope workDir", async () => {
		const tmp = makeTempDir("leaf-execd-ro-");
		const sockPath = path.join(tmp, "execd.sock");
		const roDir = path.join(tmp, "readonly-wt");
		const rwDir = path.join(tmp, "writable-wt");
		const outsideDir = path.join(tmp, "outside");
		fs.mkdirSync(roDir, { recursive: true });
		fs.mkdirSync(rwDir, { recursive: true });
		fs.mkdirSync(outsideDir, { recursive: true });
		fs.chmodSync(roDir, 0o555);

		const daemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: sockPath,
			sandboxMode: "local",
			env: {
				...process.env,
				LEAF_RELEASES_DIR: "/opt/leaf/releases",
				LEAF_CURRENT_DIR: "/opt/leaf/current",
			},
			log: () => {},
		});
		await daemon.start();
		const client = createExecdClient({ socketPath: sockPath });

		try {
			// Reject /opt/leaf/releases and any subpath under it
			await assert.rejects(
				() =>
					client.execute(
						{ tool: "bash", args: { command: "echo hi" } },
						{
							workDir: "/opt/leaf/releases/2026-12-06",
							worktreeRoot: "/opt/leaf/releases/2026-12-06",
							actorId: "agent1",
						},
					),
				(err: unknown) =>
					err instanceof ExecdClientError &&
					err.code === "WORKTREE_REJECTED" &&
					/read-only deployment path/i.test(err.message),
			);

			// Reject /opt/leaf/current
			await assert.rejects(
				() =>
					client.execute(
						{ tool: "read", args: { path: "package.json" } },
						{
							workDir: "/opt/leaf/current",
							worktreeRoot: "/opt/leaf/current",
							actorId: "agent1",
						},
					),
				(err: unknown) => err instanceof ExecdClientError && err.code === "WORKTREE_REJECTED",
			);

			// Reject read-only (0555) worktreeRoot (when not running as root)
			if (process.getuid && process.getuid() !== 0) {
				await assert.rejects(
					() =>
						client.execute(
							{ tool: "bash", args: { command: "echo hi" } },
							{
								workDir: roDir,
								worktreeRoot: roDir,
								actorId: "agent1",
							},
						),
					(err: unknown) =>
						err instanceof ExecdClientError &&
						err.code === "WORKTREE_REJECTED" &&
						/read-only/i.test(err.message),
				);
			}

			// Reject workDir escaping worktreeRoot
			await assert.rejects(
				() =>
					client.execute(
						{ tool: "bash", args: { command: "echo hi" } },
						{
							workDir: outsideDir,
							worktreeRoot: rwDir,
							actorId: "agent1",
						},
					),
				(err: unknown) => err instanceof ExecdClientError && err.code === "WORKTREE_REJECTED",
			);
		} finally {
			fs.chmodSync(roDir, 0o755);
			await client.close();
			await daemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("createExecdToolExecutor matches @leaf/runner runTurnLoop interface and spills oversized output to traces/ CAS", async () => {
		const tmp = makeTempDir("leaf-execd-executor-");
		const sockPath = path.join(tmp, "execd.sock");
		const worktree = path.join(tmp, "wt");
		const tracesDir = path.join(tmp, "traces");
		fs.mkdirSync(worktree, { recursive: true });
		fs.mkdirSync(tracesDir, { recursive: true });

		const daemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: sockPath,
			authToken: "exec-bridge-tok",
			sandboxMode: "local",
			log: () => {},
		});
		await daemon.start();

		const executor = createExecdToolExecutor({
			socketPath: sockPath,
			authToken: "exec-bridge-tok",
			tracesDir,
			worktreeRoot: worktree,
			actorId: "agent99",
			parentId: "agent1",
			maxInlineBytes: 128,
			initialToolSeq: 1,
		});

		try {
			const batch = {
				assistantId: "asst-1",
				started: new Map(),
				results: new Map(),
				interruptController: new AbortController(),
			};

			const bigContent = JSON.stringify({ output: "界".repeat(400), id: "last" });
			await executor.executeCall(batch, {
				callId: "c1",
				tool: "write",
				args: { path: "big.txt", content: bigContent },
			});

			const readOutcome = await executor.executeCall(batch, {
				callId: "c2",
				tool: "read",
				args: { path: "big.txt" },
			});

			assert.equal(readOutcome.record.id, "tool2");
			assert.equal(readOutcome.record.isError, false);
			assert.equal(readOutcome.record.meta.outcome, "ok");
			assert.equal(readOutcome.record.meta.truncated, true);
			assert.equal(readOutcome.record.meta.originalBytes, Buffer.byteLength(bigContent));
			assert.ok(Buffer.byteLength(readOutcome.record.text) <= 128);
			assert.equal(JSON.parse(readOutcome.record.text).preview.id, "last");
			assert.ok(readOutcome.trace, "expected oversized output to spill to traces/ CAS");
			assert.equal(readOutcome.trace?.id, "tool2");
			assert.equal(readOutcome.trace?.codec, "zstd");
			const blobPath = path.join(
				tracesDir,
				readOutcome.trace!.sha256.slice(0, 2),
				`${readOutcome.trace!.sha256}.zst`,
			);
			assert.equal(zstdDecompressSync(fs.readFileSync(blobPath)).toString(), bigContent);
		} finally {
			await executor.close();
			await daemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("createExecdToolExecutor explicitly redacts secrets before writeTraceBlobAtomic and aligns originalBytes", async () => {
		const tmp = makeTempDir("leaf-execd-i5228-redact-");
		const sockPath = path.join(tmp, "execd.sock");
		const worktree = path.join(tmp, "wt");
		const tracesDir = path.join(tmp, "traces");
		fs.mkdirSync(worktree, { recursive: true });
		fs.mkdirSync(tracesDir, { recursive: true });

		const daemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: sockPath,
			authToken: "exec-bridge-tok",
			sandboxMode: "local",
			log: () => {},
		});
		await daemon.start();

		const rawOpenAiKey = "sk-proj-" + "SecretTraceLeak1234567890abcdef";
		const rawBearer = "eyJ" + "hbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0cmFjZSJ9.sigSecret987654321";
		const rawPass = "SuperSecretPass!99";
		const secretOutput = [
			`OPENAI_API_KEY=${rawOpenAiKey}`,
			`Authorization: Bearer ${rawBearer}`,
			`password="${rawPass}"`,
			"pad=".concat("x".repeat(300)),
		].join("\n");
		fs.writeFileSync(path.join(worktree, "leaked.log"), secretOutput, "utf8");

		const executor = createExecdToolExecutor({
			socketPath: sockPath,
			authToken: "exec-bridge-tok",
			tracesDir,
			worktreeRoot: worktree,
			actorId: "agent99",
			parentId: "agent1",
			maxInlineBytes: 96,
			initialToolSeq: 1,
		});

		try {
			const batch = {
				assistantId: "asst-redact",
				started: new Map(),
				results: new Map(),
				interruptController: new AbortController(),
			};

			const outcome = await executor.executeCall(batch, {
				callId: "c-redact",
				tool: "read",
				args: { path: "leaked.log" },
			});

			assert.equal(outcome.record.isError, false);
			assert.ok(outcome.trace, "expected oversized output to spill to CAS");
			assert.equal(outcome.record.meta.originalBytes, outcome.trace!.bytes);
			assert.doesNotMatch(outcome.record.text, /SecretTraceLeak|sigSecret987654321|SuperSecretPass/);

			const blobPath = path.join(
				tracesDir,
				outcome.trace!.sha256.slice(0, 2),
				`${outcome.trace!.sha256}.zst`,
			);
			const spilledText = zstdDecompressSync(fs.readFileSync(blobPath)).toString("utf8");
			assert.doesNotMatch(spilledText, /SecretTraceLeak|sigSecret987654321|SuperSecretPass/);
			assert.match(spilledText, /\[REDACTED\]/);
			assert.equal(Buffer.byteLength(spilledText, "utf8"), outcome.trace!.bytes);
		} finally {
			await executor.close();
			await daemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("runs standalone daemon process with SIGTERM graceful shutdown and structured JSON logs", async () => {
		const tmp = makeTempDir("leaf-execd-proc-");
		const sockPath = path.join(tmp, "daemon.sock");
		const token = "proc-token-xyz";

		const child = spawn(process.execPath, [DAEMON_ENTRY], {
			env: {
				...process.env,
				...IDLE_PSI_ENV,
				LEAF_EXECD_SOCK: sockPath,
				LEAF_EXECD_AUTH_TOKEN: token,
				LEAF_SANDBOX_MODE: "local",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});

		try {
			// Wait for execd.started log line
			await new Promise<void>((resolve, reject) => {
				const deadline = setTimeout(() => {
					reject(new Error(`Timed out waiting for execd.started. stdout=${stdout} stderr=${stderr}`));
				}, 5_000);
				const check = () => {
					if (stdout.includes('"execd.started"')) {
						clearTimeout(deadline);
						resolve();
					}
				};
				child.stdout.on("data", check);
				child.once("exit", (code) => {
					clearTimeout(deadline);
					reject(new Error(`Daemon exited early with code ${code}. stderr=${stderr}`));
				});
			});

			const client = createExecdClient({ socketPath: sockPath, authToken: token });
			try {
				const pong = await client.ping();
				assert.equal(pong.ok, true);
				assert.equal(pong.pid, child.pid);
			} finally {
				await client.close();
			}

			// Send SIGTERM and verify graceful exit + execd.stopped log + socket cleanup
			const exitCode = await new Promise<number | null>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("Daemon did not exit on SIGTERM")), 5_000);
				child.once("exit", (code) => {
					clearTimeout(timer);
					resolve(code);
				});
				child.kill("SIGTERM");
			});

			assert.equal(exitCode, 0);
			const events = stdout
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as { event?: string });
			assert.equal(events.some((e) => e.event === "execd.started"), true);
			assert.equal(events.some((e) => e.event === "execd.stopped"), true);
			assert.equal(fs.existsSync(sockPath), false);
		} finally {
			if (child.exitCode === null) child.kill("SIGKILL");
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("boots cleanly under LEAF_SANDBOX_MODE=strict as lightweight isolation and enforces per-call timeout", async () => {
		const tmp = makeTempDir("leaf-execd-strict-to-");
		const sockPath = path.join(tmp, "execd.sock");
		const worktree = path.join(tmp, "wt");
		fs.mkdirSync(worktree, { recursive: true });

		// 1. Daemon in strict compat mode runs directly under lightweight isolation without bwrap/srt
		const strictSandbox = createSandboxDriver({
			mode: "strict",
			env: { PATH: process.env.PATH },
		});
		const strictDaemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: sockPath,
			sandbox: strictSandbox,
			log: () => {},
		});
		await strictDaemon.start();
		const strictClient = createExecdClient({ socketPath: sockPath });
		try {
			const res = await strictClient.execute(
				{ tool: "bash", args: { command: "echo lightweight-strict-ok" } },
				{ workDir: worktree, worktreeRoot: worktree, actorId: "agent1" },
			);
			assert.equal(res.isError, false);
			assert.equal(res.text.trim(), "lightweight-strict-ok");

			// 2. Per-call wait-timeout promotes to background by default, while explicit killOnTimeout: true terminates
			const bgRes = await strictClient.execute(
				{ tool: "bash", args: { command: "sleep 5", timeoutMs: 150 } },
				{ workDir: worktree, worktreeRoot: worktree, actorId: "agent1", timeoutMs: 150 },
			);
			assert.equal(bgRes.isError, false);
			assert.equal(bgRes.backgrounded, true);
			assert.ok(bgRes.taskId);
			await strictClient.bgKill({
				taskId: bgRes.taskId!,
				callerActorId: "agent1",
				callerActorKind: "worker",
			});

			const timedRes = await strictClient.execute(
				{ tool: "bash", args: { command: "sleep 5", timeoutMs: 150, killOnTimeout: true } },
				{ workDir: worktree, worktreeRoot: worktree, actorId: "agent1", timeoutMs: 150 },
			);
			assert.equal(timedRes.isError, true);
			assert.match(timedRes.text, /timed out/i);
		} finally {
			await strictClient.close();
			await strictDaemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("R62-3: force-SIGKILLs detached active delegate process groups and closes ctxProxy socket after shutdown drain timeout",
		(t) => checkStubbornDelegateShutdown(t, false));
	it("limits the private daemon's RPC drain to the time left by its inline host",
		(t) => checkStubbornDelegateShutdown(t, true));

	async function checkStubbornDelegateShutdown(t: TestContext, inline: boolean) {
		if (process.platform === "win32") {
			t.skip("[PLATFORM_ONLY] POSIX detached process group SIGKILL shutdown test");
			return;
		}
		const tmp = makeTempDir("leaf-execd-r62-shutdown-");
		const sockPath = path.join(tmp, "execd.sock");
		const worktree = path.join(tmp, "wt");
		const pidFile = path.join(tmp, "pids.json");
		const fakeKernelSock = path.join(tmp, "kernel.sock");
		fs.mkdirSync(worktree, { recursive: true });

		// Bind a dummy upstream kernel socket so prepareWorkerProxySandboxPolicy creates a real ctxProxy UDS socket.
		const dummyKernel = await new Promise<import("node:net").Server>((resolve, reject) => {
			import("node:net").then(({ default: net }) => {
				const srv = net.createServer();
				srv.once("error", reject);
				srv.listen(fakeKernelSock, () => {
					srv.removeListener("error", reject);
					resolve(srv);
				});
			}, reject);
		});

		const stubScript = path.join(tmp, "stubborn-delegate.mjs");
		fs.writeFileSync(
			stubScript,
			[
				'import { spawn } from "node:child_process";',
				'import fs from "node:fs";',
				'process.on("SIGTERM", () => {});',
				'const child = spawn(process.execPath, ["-e", "process.on(\'SIGTERM\', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });',
				'fs.writeFileSync(process.env.PID_FILE, JSON.stringify({ leaderPid: process.pid, childPid: child.pid, ctxProxySock: process.env.LEAF_CTX_PROXY_SOCK || "" }), "utf8");',
				'setInterval(() => {}, 1000);',
			].join("\n"),
			{ mode: 0o755 },
		);

		const logs: Record<string, unknown>[] = [];
		const daemon = createExecdDaemon({
			admissionOptions: IDLE_PSI_PATHS,
			socketPath: sockPath,
			sandboxMode: "local",
			shutdownDrainTimeoutMs: inline ? 5_000 : 120,
			log: (entry) => logs.push(entry),
		});
		await daemon.start();
		const client = createExecdClient({ socketPath: sockPath, timeoutMs: 10_000 });

		const isAlive = (pid: number): boolean => {
			try {
				process.kill(pid, 0);
				return true;
			} catch (err) {
				return (err as NodeJS.ErrnoException)?.code !== "ESRCH";
			}
		};

		let recorded: { leaderPid: number; childPid: number; ctxProxySock: string } | null = null;
		try {
			const runPromise = client
				.runDelegate({
					provider: "custom",
					prompt: "hold-open",
					worktreeRoot: worktree,
					workDir: worktree,
					actorId: "worker-r62-3",
					actorKind: "worker",
					ephemeralHome: true,
					killGraceMs: 5_000,
					runtimeEnv: {
						LEAF_KERNEL_SOCK: fakeKernelSock,
					},
					customSpec: {
						bin: process.execPath,
						argsTemplate: [stubScript],
						outputFormat: "text",
						promptMode: "stdin",
						extraEnv: { PID_FILE: pidFile },
					},
				})
				.catch(() => null);

			const deadline = Date.now() + 5_000;
			while (Date.now() < deadline && !fs.existsSync(pidFile)) {
				await new Promise((r) => setTimeout(r, 30));
			}
			assert.equal(fs.existsSync(pidFile), true, "stubborn delegate did not start in time");
			recorded = JSON.parse(fs.readFileSync(pidFile, "utf8")) as {
				leaderPid: number;
				childPid: number;
				ctxProxySock: string;
			};
			assert.equal(isAlive(recorded.leaderPid), true);
			assert.equal(isAlive(recorded.childPid), true);
			assert.ok(recorded.ctxProxySock, "expected daemon ctxProxy socket path in child env");
			assert.equal(fs.existsSync(recorded.ctxProxySock), true);

			// In both cases the daemon has 120ms to drain a delegate that ignores SIGTERM.
			const started = performance.now();
			await daemon.close("SIGTERM", inline ? started + 120 : undefined);
			assert.ok(performance.now() - started < 2_000, "shutdown waited for a fresh five-second timeout");
			await runPromise;

			// Allow brief kernel reap window after SIGKILL.
			const killDeadline = Date.now() + 2_000;
			while (Date.now() < killDeadline && (isAlive(recorded.leaderPid) || isAlive(recorded.childPid))) {
				await new Promise((r) => setTimeout(r, 25));
			}
			assert.equal(isAlive(recorded.leaderPid), false, "detached delegate leader must be SIGKILLed on drain timeout");
			assert.equal(isAlive(recorded.childPid), false, "detached delegate process group child must be SIGKILLed on drain timeout");
			assert.equal(fs.existsSync(recorded.ctxProxySock), false, "ctxProxy UDS socket must be closed and unlinked");

			const forceKillLog = logs.find((e) => e.event === "execd.shutdown_force_killed_delegates");
			assert.ok(forceKillLog, "expected execd.shutdown_force_killed_delegates log");
			assert.equal(forceKillLog.drainTimedOut, true);
			assert.ok(
				Array.isArray(forceKillLog.killedPids) && forceKillLog.killedPids.includes(recorded.leaderPid),
				`expected killedPids to include ${recorded.leaderPid}, got ${JSON.stringify(forceKillLog.killedPids)}`,
			);
		} finally {
			if (recorded) {
				try { process.kill(-recorded.leaderPid, "SIGKILL"); } catch { /* ignore */ }
				try { process.kill(recorded.childPid, "SIGKILL"); } catch { /* ignore */ }
			}
			await client.close().catch(() => {});
			await daemon.close().catch(() => {});
			await new Promise<void>((resolve) => dummyKernel.close(() => resolve()));
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	}

	// --- Consolidated from p0-wave3-execd-hotfixes.test.ts ---
	async function waitForActiveBash(daemon: ReturnType<typeof createExecdDaemon>, worktree: string) {
		const realPath = fs.realpathSync(worktree);
		const deadline = Date.now() + 3000;
		while (!daemon.getActiveWorkDirs().includes(realPath)) {
			assert.ok(Date.now() < deadline, "bash RPC must be active before shutdown");
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	}

	it("Bug 4: ExecdDaemon.close shares a single closePromise, drains in-flight RPCs, and cleans up admission active & detached cgroups", async () => {
		const tmp = await makeTempDirAsync("leaf-w3-daemon-drain-");
		const sockPath = path.join(tmp, "execd.sock");
		const worktree = path.join(tmp, "wt");
		const cgRoot = path.join(tmp, "cgroup");
		const cpuFile = path.join(tmp, "cpu");
		const memFile = path.join(tmp, "memory");
		const stateFile = path.join(tmp, "state", "cgroups.json");
		await fsp.mkdir(worktree, { recursive: true });
		await fsp.mkdir(cgRoot, { recursive: true });
		await fsp.writeFile(cpuFile, "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n");
		await fsp.writeFile(memFile, "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n");

		const admission = createAdmissionController({
			platform: "linux",
			maxConcurrency: 4,
			psiCpuPath: cpuFile,
			psiMemoryPath: memFile,
			cgroupRoot: cgRoot,
			stateFilePath: stateFile,
		});
		const daemon = createExecdDaemon({
			socketPath: sockPath,
			sandboxMode: "local",
			admission,
			worktreeGc: false,
			delegateHomeGcIntervalMs: 0,
			shutdownDrainTimeoutMs: 2_000,
			log: () => {},
		});

		try {
			await daemon.start();
			// Create an active cgroup AND a detached cgroup directly on admission to verify admission.close() cleans both
			const activeLease = await admission.acquire("active-at-shutdown");
			const detachedLease = await admission.acquire("detached-at-shutdown");
			assert.ok(activeLease.cgroupPath && fs.existsSync(activeLease.cgroupPath));
			assert.ok(detachedLease.cgroupPath && fs.existsSync(detachedLease.cgroupPath));
			await detachedLease.detachSlot!();

			// Start an in-flight slow bash RPC so daemon.close() must drain it
			const client = createExecdClient({ socketPath: sockPath });
			const rpcPromise = client.execute({ tool: "bash", args: { command: "sleep 10" } }, {
				worktreeRoot: worktree,
				workDir: worktree,
				actorId: "worker-drain",
				timeoutMs: 10_000,
			}).catch(() => null);
			await waitForActiveBash(daemon, worktree);

			// Concurrent close() calls MUST share the exact same promise
			const closeP1 = daemon.close("SIGTERM");
			const closeP2 = daemon.close("SIGINT");
			assert.equal(closeP1, closeP2, "concurrent daemon.close() calls must share one closePromise");

			await Promise.all([closeP1, closeP2]);
			await rpcPromise;
			await client.close();

			assert.equal(fs.existsSync(activeLease.cgroupPath), false, "active call cgroup must be cleaned on daemon.close()");
			assert.equal(fs.existsSync(detachedLease.cgroupPath), false, "detached cgroup must be cleaned on daemon.close()");
			const persisted = JSON.parse(await fsp.readFile(stateFile, "utf8")) as unknown[];
			assert.deepEqual(persisted, [], "registry should be empty after all cgroups cleaned on close");
		} finally {
			await daemon.close().catch(() => {});
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("P1-1: ExecdDaemon.close verifies socket (dev, ino) ownership and never unlinks a replacement daemon's live socket", async (t) => {
		if (process.platform === "win32") {
			t.skip("POSIX Unix domain socket inode test");
			return;
		}
		const tmp = await makeTempDirAsync("leaf-p1-1-sock-ino-");
		try {
			const sockPath = path.join(tmp, "execd.sock");
			const worktree = path.join(tmp, "wt");
			await fsp.mkdir(worktree, { recursive: true });

			// Case A: Replacement daemon starts DURING old daemon's RPC drain window
			const d1 = createExecdDaemon({
				admissionOptions: IDLE_PSI_PATHS,
				socketPath: sockPath,
				sandboxMode: "local",
				worktreeGc: false,
				delegateHomeGcIntervalMs: 0,
				shutdownDrainTimeoutMs: 400,
				log: () => {},
			});
			const d2 = createExecdDaemon({
				admissionOptions: IDLE_PSI_PATHS,
				socketPath: sockPath,
				sandboxMode: "local",
				worktreeGc: false,
				delegateHomeGcIntervalMs: 0,
				log: () => {},
			});
			const d3 = createExecdDaemon({
				admissionOptions: IDLE_PSI_PATHS,
				socketPath: sockPath,
				sandboxMode: "local",
				worktreeGc: false,
				delegateHomeGcIntervalMs: 0,
				log: () => {},
			});
			const c1 = createExecdClient({ socketPath: sockPath });
			const c2 = createExecdClient({ socketPath: sockPath });
			const c3 = createExecdClient({ socketPath: sockPath });
			try {
				await d1.start();

				const slowRpc = c1
					.execute({ tool: "bash", args: { command: "trap '' TERM; sleep 2" } }, {
						worktreeRoot: worktree,
						workDir: worktree,
						actorId: "worker-sock-drain",
						timeoutMs: 2_000,
					})
					.catch(() => null);
				await waitForActiveBash(d1, worktree);
				const busyPong = (await c1.ping()) as unknown as Record<string, any>;
				assert.equal(busyPong.ok, true);
				assert.ok(
					typeof busyPong.activeSandboxCount === "number" && busyPong.activeSandboxCount >= 1,
					`Expected activeSandboxCount >= 1 while bash is running, got ${busyPong.activeSandboxCount}`,
				);

				const close1Promise = d1.close("rolling-restart");
				// Start replacement daemon on the SAME socketPath while d1 is draining
				await d2.start();
				await close1Promise;
				await slowRpc;

				assert.equal(fs.existsSync(d2.socketPath), true, "replacement daemon socket MUST still exist after old daemon finishes close()");
				const pong = await c2.ping() as unknown as Record<string, any>;
				assert.equal(pong.ok, true, "replacement daemon MUST still accept RPCs on socketPath");
				assert.equal(typeof pong.memory?.rssBytes, "number");
				assert.ok(pong.memory.rssBytes > 0, "execd ping must report positive rssBytes");
				assert.equal(typeof pong.memory?.heapUsedBytes, "number");
				assert.ok(pong.memory.heapUsedBytes > 0, "execd ping must report positive heapUsedBytes");
				assert.equal(pong.eventLoopDelay?.enabled, true, "execd ping must include active EventLoopDelaySnapshot");
				assert.equal(typeof pong.eventLoopDelay?.p95Ms, "number");
				assert.equal(typeof pong.activeBackgroundTasks?.active, "number");
				assert.equal(typeof pong.activeBackgroundTasks?.max, "number");
				assert.ok(pong.activeBackgroundTasks.max > 0);
				assert.equal(typeof pong.activeSandboxCount, "number");
				assert.equal(pong.activeSandboxCount, 0);

				// Case B: While d2 is alive, a competing daemon d3.start() MUST fail closed with EADDRINUSE
				// without hijacking d2's socket or tasks (F2); and if socketPath is replaced externally by a
				// different inode before d2.close(), d2.close() MUST NOT unlink the replacement socket.
				await assert.rejects(
					() => d3.start(),
					(err: NodeJS.ErrnoException) => err.code === "EADDRINUSE",
				);
				assert.equal((await c2.ping()).ok, true, "live daemon d2 must remain healthy after competing d3.start() is rejected");

				const externalServer = net.createServer();
				const stagedExternalSock = path.join(path.dirname(d2.socketPath), `ext-${path.basename(tmp).slice(-6)}.sock`);
				await new Promise<void>((resolve, reject) => {
					externalServer.once("error", reject);
					externalServer.listen(stagedExternalSock, () => resolve());
				});
				try {
					fs.renameSync(stagedExternalSock, d2.socketPath);
					// Now close d2 (its recorded (dev, ino) no longer matches the replacement socket!)
					await d2.close("superseded");
					assert.equal(fs.existsSync(d2.socketPath), true, "superseded daemon close() MUST NOT unlink replacement socket");
				} finally {
					await new Promise<void>((resolve) => externalServer.close(() => resolve()));
					try {
						fs.unlinkSync(d2.socketPath);
					} catch {
						// ignore
					}
				}
			} finally {
				await c1.close().catch(() => {});
				await c2.close().catch(() => {});
				await c3.close().catch(() => {});
				await d1.close().catch(() => {});
				await d2.close().catch(() => {});
				await d3.close().catch(() => {});
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

describe("credential writeback over Execd RPC", () => {
	it("preserves a refreshed ephemeral HOME and returns structured ENOSPC diagnostics", async () => {
		const tmp = await makeTempDirAsync("leaf-cred-wb-rpc-");
		const worktree = path.join(tmp, "worktree");
		const seedHome = path.join(tmp, "seed-home");
		const ephemeralRoot = path.join(tmp, "ephemeral-homes");
		const socketPath = path.join(tmp, "execd.sock");
		await fsp.mkdir(worktree, { recursive: true });
		await fsp.mkdir(seedHome, { recursive: true });
		await fsp.writeFile(path.join(seedHome, "auth.json"), JSON.stringify({ token: "v1", last_refresh: 1 }));

		const fakeAgy = path.join(tmp, "fake-agy.mjs");
		await fsp.writeFile(
			fakeAgy,
			`#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
fs.writeFileSync(path.join(process.env.HOME, "auth.json"), JSON.stringify({ token: "v2", last_refresh: 2 }));
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok" } }));
`,
			{ mode: 0o755 },
		);

		const daemonEnv: NodeJS.ProcessEnv = {
			PATH: process.env.PATH,
			HOME: tmp,
			LEAF_DELEGATE_AGY_BIN: fakeAgy,
			LEAF_HARNESS_DRIVER: "agy-stream-json",
			LEAF_EPHEMERAL_HOME_ROOT: ephemeralRoot,
			LEAF_DATA_DIR: path.join(tmp, "data"),
			LEAF_STATE_DB: path.join(tmp, "state.db"),
			LEAF_TRACES_DIR: path.join(tmp, "traces"),
		};
		const admission = createAdmissionController({
			...IDLE_PSI_PATHS,
			cgroupRoot: null,
			maxConcurrency: 4,
			stateFilePath: path.join(tmp, "admission-state.json"),
			env: daemonEnv,
		});
		const daemon = createExecdDaemon({
			socketPath,
			sandboxMode: "local",
			worktreeGc: false,
			env: daemonEnv,
			admission,
			log: () => {},
		});
		const client = createExecdClient({ socketPath, defaultTimeoutMs: 15_000 });
		const originalWriteFileSync = fs.writeFileSync;
		let writebackAttempts = 0;
		(fs as typeof fs & { writeFileSync: typeof fs.writeFileSync }).writeFileSync = ((filePath: fs.PathOrFileDescriptor, ...args: any[]) => {
			if (String(filePath).includes(".wb-")) {
				writebackAttempts += 1;
				throw Object.assign(new Error("simulated full filesystem"), { code: "ENOSPC" });
			}
			return (originalWriteFileSync as any)(filePath, ...args);
		}) as typeof fs.writeFileSync;

		try {
			await daemon.start();
			const events: Array<Record<string, unknown>> = [];
			const result = await client.runDelegate(
				{
					provider: "agy",
					prompt: "refresh credentials",
					worktreeRoot: worktree,
					workDir: worktree,
					cwd: worktree,
					actorId: "worker-cred-wb",
					ephemeralHome: true,
					seedHomeDir: seedHome,
					credentialSyncPaths: ["auth.json"],
					sandboxMode: "local",
				},
				(event) => events.push(event as unknown as Record<string, unknown>),
			);

			assert.equal(writebackAttempts, 2, "persistent ENOSPC must be retried once");
			assert.equal(result.exitCode, 1, "credential writeback failure must fail the delegate turn");
			assert.equal(result.error?.includes("Credential writeback failed"), true);
			assert.equal(result.credentialWritebackFailure?.code, "CREDENTIAL_WRITEBACK_FAILED");
			assert.equal(result.credentialWritebackFailure?.attempts, 2);
			assert.equal(result.credentialWritebackFailure?.errors[0]?.errnoCode, "ENOSPC");
			assert.ok(result.credentialWritebackResult);
			assert.equal(result.credentialWritebackResult.errors[0]?.errnoCode, "ENOSPC");
			assert.equal(fs.readFileSync(path.join(seedHome, "auth.json"), "utf8"), JSON.stringify({ token: "v1", last_refresh: 1 }));
			assert.ok(result.ephemeralHomeDir);
			assert.equal(fs.existsSync(result.ephemeralHomeDir), false, "the original ephemeral HOME is gone after quarantine");
			const quarantined = result.credentialWritebackFailure?.quarantinedHomeDir;
			assert.ok(quarantined);
			assert.equal(fs.readFileSync(path.join(quarantined!, "auth.json"), "utf8"), JSON.stringify({ token: "v2", last_refresh: 2 }));
			const writebackEvent = events.find((event) => event.type === "credential_writeback");
			assert.ok(writebackEvent, "RPC stream must expose the writeback failure");
			assert.equal((writebackEvent?.failure as { code?: string })?.code, "CREDENTIAL_WRITEBACK_FAILED");
			assert.equal((writebackEvent?.failure as { quarantinedHomeDir?: string })?.quarantinedHomeDir, quarantined);
			assert.equal(events.at(-1)?.type, "exit", "exit must be emitted after writeback diagnostics");
		} finally {
			(fs as typeof fs & { writeFileSync: typeof fs.writeFileSync }).writeFileSync = originalWriteFileSync;
			await client.close().catch(() => {});
			await daemon.close("test_done").catch(() => {});
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("caps long macOS TMPDIR and socket paths to /tmp under Darwin sun_path budget for both ExecdDaemon and ExecdClient", () => {
		const longMacTmp = "/private/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T/extra-nested-dir";
		const longSock = "/Users/example/Library/Application Support/LeafDesktopLongWorkspaceNameForTesting/execd.sock";
		const env: NodeJS.ProcessEnv = { TMPDIR: longMacTmp, LEAF_EXECD_SOCK: longSock };
		const daemon = createExecdDaemon({ env, platform: "darwin" });
		const client = createExecdClient({ env, platform: "darwin" });
		assert.equal(daemon.socketPath, client.socketPath);
		assert.ok(daemon.socketPath.startsWith("/tmp/leaf-"), `expected /tmp fallback, got ${daemon.socketPath}`);
		assert.ok(Buffer.byteLength(daemon.socketPath, "utf8") <= 88, `expected <=88B Darwin safe budget, got ${daemon.socketPath}`);
	});
});
