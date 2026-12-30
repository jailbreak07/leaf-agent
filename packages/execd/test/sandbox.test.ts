import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import {
	buildProxyEnv,
	createSandboxDriver,
	DEFAULT_DENY_READ,
	DEFAULT_DENY_WRITE,
	LightweightSandboxDriver,
	LINUX_SENSITIVE_REL_PATHS,
	parseSandboxDenyReadEnv,
	parseSandboxModeEnv,
	sanitizeSandboxChildEnv,
	StrictSandboxDriver,
} from "../src/sandbox/driver.ts";
import { createSandboxProcessSpawner } from "../src/delegate/sandbox-spawner.ts";
import { WriteScopeViolationError } from "../src/worktree/driver.ts";
import { makeTempDirAsync as makeTempDir } from "./helpers/tmp.ts";


describe("sandbox/driver (lightweight isolation)", () => {
	it("parses LEAF_SANDBOX_MODE (lightweight default, real strict OS sandbox & local, rejects invalid)", () => {
		assert.equal(parseSandboxModeEnv({}), "lightweight");
		assert.equal(parseSandboxModeEnv({ LEAF_SANDBOX_MODE: "" }), "lightweight");
		assert.equal(parseSandboxModeEnv({ LEAF_SANDBOX_MODE: "lightweight" }), "lightweight");
		assert.equal(parseSandboxModeEnv({ LEAF_SANDBOX_MODE: "strict" }), "strict");
		assert.equal(parseSandboxModeEnv({ LEAF_SANDBOX_MODE: "LOCAL" }), "local");
		assert.throws(() => parseSandboxModeEnv({ LEAF_SANDBOX_MODE: "off" }), /Invalid LEAF_SANDBOX_MODE/);
		assert.throws(() => parseSandboxModeEnv({ LEAF_SANDBOX_MODE: "bwrap" }), /Invalid LEAF_SANDBOX_MODE/);

		// LEAF_SANDBOX_MODE=strict creates StrictSandboxDriver (never silently downgrades to lightweight)
		const strictDriver = createSandboxDriver({ env: { LEAF_SANDBOX_MODE: "strict" } });
		assert.ok(strictDriver instanceof StrictSandboxDriver);
		assert.equal(strictDriver.mode, "strict");

		const lwDriver = createSandboxDriver({ env: { LEAF_SANDBOX_MODE: "lightweight" } });
		assert.ok(lwDriver instanceof LightweightSandboxDriver);
		assert.equal(lwDriver.mode, "lightweight");
	});

	it("enforces worktreeRoot and writeScope cwd containment across lightweight, strict, and local modes", async () => {
		const tmp = await makeTempDir("leaf-sb-scope-");
		const allowedDir = path.join(tmp, "allowed");
		const forbiddenDir = path.join(tmp, "forbidden");
		const outsideDir = await makeTempDir("leaf-sb-outside-");
		try {
			await fsp.mkdir(allowedDir, { recursive: true });
			await fsp.mkdir(forbiddenDir, { recursive: true });

			const driver = createSandboxDriver({ mode: "lightweight", env: { PATH: process.env.PATH } });
			const res = await driver.exec({
				command: "printf 'lightweight-ok'",
				cwd: allowedDir,
				policy: { worktreeRoot: tmp, writeScope: ["allowed"] },
			});
			assert.equal(res.exitCode, 0);
			assert.equal(res.stdout, "lightweight-ok");
			assert.equal(res.sandboxed, false);
			assert.equal(res.mode, "lightweight");
			assert.equal(res.backend, "lightweight");

			// cwd outside writeScope is rejected in lightweight & local modes
			await assert.rejects(
				() =>
					driver.exec({
						command: "echo nope",
						cwd: forbiddenDir,
						policy: { worktreeRoot: tmp, writeScope: ["allowed"] },
					}),
				WriteScopeViolationError,
			);

			// cwd outside worktreeRoot is rejected in all modes including strict compat
			const strictDriver = createSandboxDriver({ mode: "strict", env: { PATH: process.env.PATH } });
			await assert.rejects(
				() =>
					strictDriver.exec({
						command: "echo escape",
						cwd: outsideDir,
						policy: { worktreeRoot: tmp, writeScope: ["."] },
					}),
				WriteScopeViolationError,
			);

			// strict mode rejects disjoint sibling cwd outside writeScope while allowing worktreeRoot & writeScope subdirs
			await assert.rejects(
				() =>
					strictDriver.exec({
						command: "echo nope",
						cwd: forbiddenDir,
						policy: { worktreeRoot: tmp, writeScope: ["allowed"] },
					}),
				WriteScopeViolationError,
			);
			const strictRootCwd = await strictDriver.exec({
				command: "printf 'strict-root-cwd-ok'",
				cwd: tmp,
				policy: { worktreeRoot: tmp, writeScope: ["allowed"] },
			});
			assert.equal(strictRootCwd.exitCode, 0);
			assert.equal(strictRootCwd.stdout, "strict-root-cwd-ok");
			const strictOk = await strictDriver.exec({
				command: "printf 'strict-compat-ok'",
				cwd: allowedDir,
				policy: { worktreeRoot: tmp, writeScope: ["allowed"] },
			});
			assert.equal(strictOk.exitCode, 0);
			assert.equal(strictOk.stdout, "strict-compat-ok");
			assert.equal(strictOk.sandboxed, true);
			assert.equal(strictOk.mode, "strict");
			assert.equal(strictOk.backend, process.platform === "darwin" ? "seatbelt" : "bwrap");

			// read-only writeScope: [] allows cwd anywhere within worktreeRoot in strict mode too
			const strictRo = await strictDriver.exec({
				command: "printf 'strict-ro-ok'",
				cwd: tmp,
				policy: { worktreeRoot: tmp, writeScope: [] },
			});
			assert.equal(strictRo.exitCode, 0);
			assert.equal(strictRo.stdout, "strict-ro-ok");
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
			await fsp.rm(outsideDir, { recursive: true, force: true });
		}
	});

	it("preserves the desktop Node path for ctx while stripping inherited secrets", () => {
		const nodeBin = String.raw`C:\Program Files\nodejs\node.exe`;
		const env = sanitizeSandboxChildEnv({
			LEAF_NODE_BIN: nodeBin,
			OPENAI_API_KEY: "api-key",
			LEAF_AUTH_TOKEN: "token",
			LEAF_SESSION_SECRET: "secret",
		});
		assert.equal(env.LEAF_NODE_BIN, nodeBin);
		assert.equal(env.OPENAI_API_KEY, undefined);
		assert.equal(env.LEAF_AUTH_TOKEN, undefined);
		assert.equal(env.LEAF_SESSION_SECRET, undefined);
	});

	it("sanitizes child env with zero secret leaks and supports proxy env passthrough", async () => {
		assert.ok(DEFAULT_DENY_READ.includes("~/.ssh"));
		assert.ok(DEFAULT_DENY_READ.includes(".env"));
		assert.ok(DEFAULT_DENY_WRITE.includes("*.key"));
		assert.ok(LINUX_SENSITIVE_REL_PATHS.includes(".git/hooks"));
		assert.equal((DEFAULT_DENY_READ as readonly string[]).includes("/etc/leaf"), false);
		assert.deepEqual(parseSandboxDenyReadEnv({ LEAF_SANDBOX_DENY_READ: "/a, /b, /a" }), ["/a", "/b"]);

		const tmp = await makeTempDir("leaf-sb-env-");
		try {
			const poisonedBaseEnv: NodeJS.ProcessEnv = {
				PATH: process.env.PATH,
				HOME: tmp,
				LANG: "C.UTF-8",
				HTTP_PROXY: "http://127.0.0.1:7890",
				HTTPS_PROXY: "http://127.0.0.1:7890",
				ALL_PROXY: "socks5://127.0.0.1:7891",
				NO_PROXY: "127.0.0.1,localhost",
				LEAF_KERNEL_SOCK: "/run/leaf/kernel.sock",
				LEAF_STATE_DB: "/var/lib/leaf/state.db",
				LEAF_ACTOR_ID: "agent1",
				LEAF_PROJECT_ID: "leaf-vnext",
				LEAF_ROOT_TOKEN: "v1.agent206.9999999999999.inherited.0000",
				LEAF_ROOT_TOKEN_SECRET: "top-secret-hmac-key",
				LEAF_EXECD_AUTH_TOKEN: "secret-execd-token",
				LEAF_AUTH_TOKEN: "secret-leaf-auth-token",
				LEAF_SANDBOX_SCRUB_ENV_KEYS: "CUSTOM_GATEWAY_URL",
				LEAF_SANDBOX_SCRUB_ENV_PREFIXES: "INTERNAL_GW_",
				CUSTOM_GATEWAY_URL: "http://127.0.0.1:19425/v1",
				INTERNAL_GW_ENDPOINT: "http://127.0.0.1:19425",
				OPENAI_API_KEY: "secret-openai-key",
				ANTHROPIC_API_KEY: "secret-anthropic-key",
				GEMINI_API_KEY: "secret-gemini-key",
				KIMI_API_KEY: "secret-kimi-key",
				MOONSHOT_API_KEY: "secret-moonshot-key",
				LEAF_FEISHU_APP_SECRET: "secret-feishu",
				LARKSUITE_CLI_APP_SECRET: "secret-lark",
				LEAF_AUTH_PASSPHRASE: "secret-passphrase",
				LEAF_EDITOR_TOKEN: "secret-editor-token",
				LEAF_SESSION_SECRET: "secret-session",
				GITHUB_TOKEN: "gh" + "p_secret",
				CARGO_TARGET_DIR: "/Volumes/fast/cargo-target",
				SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
				NODE_EXTRA_CA_CERTS: "/etc/ssl/corp-ca.pem",
				OPENCODE_CONFIG_DIR: "/opt/opencode",
				LEAF_SLOT_POOLS_FILE: "/etc/leaf/slots.json",
				LEAF_DELEGATE_CODEX_ACCOUNTS_JSON: "{\"a\":1}",
				CUSTOM_UNLISTED_VAR: "developer-non-secret",
			};

			const sanitizedNoExtra = sanitizeSandboxChildEnv(poisonedBaseEnv);
			assert.equal(sanitizedNoExtra.LEAF_ROOT_TOKEN, undefined);
			assert.equal(sanitizedNoExtra.LEAF_ROOT_TOKEN_SECRET, undefined);
			assert.equal(sanitizedNoExtra.LEAF_KERNEL_SOCK, undefined, "baseEnv LEAF_KERNEL_SOCK must never leak");
			assert.equal(sanitizedNoExtra.HTTP_PROXY, "http://127.0.0.1:7890");
			assert.equal(sanitizedNoExtra.HTTPS_PROXY, "http://127.0.0.1:7890");
			assert.equal(sanitizedNoExtra.ALL_PROXY, "socks5://127.0.0.1:7891");
			assert.equal(sanitizedNoExtra.NO_PROXY, "127.0.0.1,localhost");
			// Non-strict (default local/lightweight) mode preserves non-sensitive developer vars
			assert.equal(sanitizedNoExtra.CARGO_TARGET_DIR, "/Volumes/fast/cargo-target");
			assert.equal(sanitizedNoExtra.SSH_AUTH_SOCK, "/tmp/ssh-agent.sock");
			assert.equal(sanitizedNoExtra.NODE_EXTRA_CA_CERTS, "/etc/ssl/corp-ca.pem");
			assert.equal(sanitizedNoExtra.OPENCODE_CONFIG_DIR, "/opt/opencode");
			assert.equal(sanitizedNoExtra.CUSTOM_UNLISTED_VAR, "developer-non-secret");
			assert.equal(sanitizedNoExtra.LEAF_SLOT_POOLS_FILE, undefined);
			assert.equal(sanitizedNoExtra.LEAF_DELEGATE_CODEX_ACCOUNTS_JSON, undefined);

			// Strict OS sandbox mode keeps the narrow BASE_ENV_ALLOWLIST restrictions intact
			const sanitizedStrict = sanitizeSandboxChildEnv(poisonedBaseEnv, undefined, { strict: true });
			assert.equal(sanitizedStrict.CARGO_TARGET_DIR, undefined);
			assert.equal(sanitizedStrict.SSH_AUTH_SOCK, undefined);
			assert.equal(sanitizedStrict.NODE_EXTRA_CA_CERTS, undefined);
			assert.equal(sanitizedStrict.CUSTOM_UNLISTED_VAR, undefined);
			assert.equal(sanitizedStrict.HTTP_PROXY, "http://127.0.0.1:7890");

			// When LEAF_CTX_PROXY_SOCK is supplied in extraEnv, LEAF_KERNEL_SOCK is stripped from BOTH baseEnv and extraEnv
			const sanitizedWithProxy = sanitizeSandboxChildEnv(poisonedBaseEnv, {
				LEAF_CTX_PROXY_SOCK: "/tmp/worker-proxy.sock",
				LEAF_KERNEL_SOCK: "/run/leaf/extra-raw-kernel.sock",
			});
			assert.equal(sanitizedWithProxy.LEAF_CTX_PROXY_SOCK, "/tmp/worker-proxy.sock");
			assert.equal(sanitizedWithProxy.LEAF_KERNEL_SOCK, undefined);

			const sanitized = sanitizeSandboxChildEnv(poisonedBaseEnv, {
				LEAF_ROOT_TOKEN: "v1.agent206.9999999999999.explicit.abcd",
				LEAF_ROOT_TOKEN_SECRET: "must-never-forward-secret",
				CUSTOM_REQ_SECRET: "must-be-stripped",
				CUSTOM_GATEWAY_URL: "http://127.0.0.1:19425/v1",
				INTERNAL_GW_HOST: "127.0.0.1",
				CUSTOM_SAFE_CTX: "allowed-explicit",
			});
			assert.equal(sanitized.LEAF_ROOT_TOKEN, "v1.agent206.9999999999999.explicit.abcd");
			assert.equal(sanitized.CUSTOM_SAFE_CTX, "allowed-explicit");
			for (const stripped of [
				"LEAF_ROOT_TOKEN_SECRET", "LEAF_EXECD_AUTH_TOKEN", "LEAF_AUTH_TOKEN",
				"CUSTOM_GATEWAY_URL", "INTERNAL_GW_HOST", "INTERNAL_GW_ENDPOINT",
				"OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "KIMI_API_KEY",
				"MOONSHOT_API_KEY", "LEAF_FEISHU_APP_SECRET", "LARKSUITE_CLI_APP_SECRET",
				"LEAF_AUTH_PASSPHRASE", "LEAF_EDITOR_TOKEN", "LEAF_SESSION_SECRET",
				"GITHUB_TOKEN", "LEAF_SLOT_POOLS_FILE", "LEAF_DELEGATE_CODEX_ACCOUNTS_JSON", "CUSTOM_REQ_SECRET",
			]) {
				assert.equal(sanitized[stripped], undefined, `expected ${stripped} to be stripped`);
			}

			// Real subprocess execution verifies zero secret leakage into child env
			const driver = createSandboxDriver({ mode: "lightweight", env: poisonedBaseEnv });
			const res = await driver.exec({
				command: "env",
				cwd: tmp,
				policy: { worktreeRoot: tmp, writeScope: ["."] },
			});
			assert.equal(res.exitCode, 0);
			for (const forbidden of [
				"LEAF_EXECD_AUTH_TOKEN", "LEAF_ROOT_TOKEN_SECRET", "LEAF_FEISHU_APP_SECRET",
				"LEAF_AUTH_TOKEN", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY",
				"CUSTOM_GATEWAY_URL", "INTERNAL_GW_ENDPOINT", "secret-openai-key", "secret-feishu",
			]) {
				assert.equal(res.stdout.includes(forbidden), false, `child env must not leak ${forbidden}`);
			}
			assert.ok(res.stdout.includes("LEAF_ACTOR_ID=agent1"));
			assert.ok(res.stdout.includes("HTTPS_PROXY=http://127.0.0.1:7890"));
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("forwards upstreamProxyUrl via HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY and rejects invalid proxy URLs", async () => {
		const envDefaultNoProxy = buildProxyEnv("http://127.0.0.1:8118");
		assert.equal(envDefaultNoProxy.HTTP_PROXY, "http://127.0.0.1:8118");
		assert.equal(envDefaultNoProxy.NO_PROXY, "127.0.0.1,localhost");
		assert.equal(envDefaultNoProxy.no_proxy, "127.0.0.1,localhost");

		const envExplicitEmptyNoProxy = buildProxyEnv("http://127.0.0.1:8118", "");
		assert.equal(envExplicitEmptyNoProxy.NO_PROXY, "");
		assert.equal(envExplicitEmptyNoProxy.no_proxy, "");

		const env = buildProxyEnv("http://127.0.0.1:8118", "127.0.0.1,localhost");
		assert.equal(env.HTTP_PROXY, "http://127.0.0.1:8118");
		assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:8118");
		assert.equal(env.ALL_PROXY, "http://127.0.0.1:8118");
		assert.equal(env.http_proxy, "http://127.0.0.1:8118");
		assert.equal(env.https_proxy, "http://127.0.0.1:8118");
		assert.equal(env.all_proxy, "http://127.0.0.1:8118");
		assert.equal(env.NO_PROXY, "127.0.0.1,localhost");
		assert.equal(env.no_proxy, "127.0.0.1,localhost");
		assert.throws(() => buildProxyEnv("not-a-url"), /Invalid upstreamProxyUrl/);
		assert.throws(() => buildProxyEnv("ftp://proxy.local:21"), /Unsupported proxy protocol/);

		const tmp = await makeTempDir("leaf-sb-proxy-");
		try {
			const driver = createSandboxDriver({ mode: "lightweight", env: { PATH: process.env.PATH } });
			const res = await driver.exec({
				command: `node -e 'process.stdout.write(JSON.stringify({http:process.env.HTTP_PROXY,https:process.env.HTTPS_PROXY,all:process.env.ALL_PROXY,no:process.env.NO_PROXY}))'`,
				cwd: tmp,
				policy: {
					worktreeRoot: tmp,
					writeScope: ["."],
					upstreamProxyUrl: "http://127.0.0.1:9123",
					noProxy: "127.0.0.1",
				},
			});
			assert.equal(res.exitCode, 0);
			assert.deepEqual(JSON.parse(res.stdout), {
				http: "http://127.0.0.1:9123",
				https: "http://127.0.0.1:9123",
				all: "http://127.0.0.1:9123",
				no: "127.0.0.1",
			});
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("shares the explicitly requested workspace port across commands and delegate launches", async () => {
		const tmp = await makeTempDir("leaf-sb-port-");
		try {
			const driver = createSandboxDriver({ mode: "lightweight", env: { PATH: process.env.PATH } });
			const [r1, r2] = await Promise.all([
				driver.exec({
					command: `node -e 'process.stdout.write(JSON.stringify({port:process.env.PORT,leafPort:process.env.LEAF_PORT}))'`,
					cwd: tmp,
					policy: { worktreeRoot: tmp, writeScope: ["."], allocatePort: true },
				}),
				driver.exec({
					command: `node -e 'process.stdout.write(JSON.stringify({port:process.env.PORT,leafPort:process.env.LEAF_PORT}))'`,
					cwd: tmp,
					policy: { worktreeRoot: tmp, writeScope: ["."] },
					allocatePort: true,
				}),
			]);
			assert.equal(r1.exitCode, 0);
			assert.equal(r2.exitCode, 0);
			assert.ok(r1.allocatedPort && r1.allocatedPort > 0);
			assert.ok(r2.allocatedPort && r2.allocatedPort > 0);
			assert.equal(r1.allocatedPort, r2.allocatedPort);
			assert.deepEqual(JSON.parse(r1.stdout), {
				port: String(r1.allocatedPort),
				leafPort: String(r1.allocatedPort),
			});
			assert.deepEqual(JSON.parse(r2.stdout), {
				port: String(r2.allocatedPort),
				leafPort: String(r2.allocatedPort),
			});

			// SandboxProcessSpawner also supports independent HOME + proxy env + the same workspace port
			const spawner = createSandboxProcessSpawner({
				driver,
				policy: { worktreeRoot: tmp, writeScope: ["."] },
				upstreamProxyUrl: "http://127.0.0.1:9998",
				noProxy: "localhost",
				allocatePort: true,
				homeIsolation: { mode: "ephemeral", actorId: "worker-port" },
			});
			const handle = await spawner.spawn({
				bin: process.execPath,
				args: ["-e", "process.stdout.write(JSON.stringify({home:process.env.HOME,port:process.env.PORT,leafPort:process.env.LEAF_PORT,proxy:process.env.HTTPS_PROXY,noProxy:process.env.NO_PROXY}))"],
				cwd: tmp,
				env: { PATH: process.env.PATH },
				stdio: "stdin-ignore",
			});
			const chunks: Buffer[] = [];
			handle.child.stdout?.on("data", (c: Buffer) => chunks.push(c));
			await new Promise<void>((r) => handle.child.once("close", () => r()));
			const spawned = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
				home: string; port: string; leafPort: string; proxy: string; noProxy: string;
			};
			assert.equal(spawned.home, spawner.lastSeededHomeDir);
			assert.equal(spawner.lastAllocatedPort, r1.allocatedPort);
			assert.equal(spawned.port, String(spawner.lastAllocatedPort));
			assert.equal(spawned.leafPort, String(spawner.lastAllocatedPort));
			assert.equal(spawned.proxy, "http://127.0.0.1:9998");
			assert.equal(spawned.noProxy, "localhost");
			await handle.cleanup();
			await assert.rejects(() => fsp.access(spawned.home));
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("terminates timed-out and aborted processes cleanly via process-group reaping", async () => {
		const tmp = await makeTempDir("leaf-sb-kill-");
		try {
			const driver = createSandboxDriver({ mode: "lightweight", env: { PATH: process.env.PATH } });
			const timed = await driver.exec({
				command: "sleep 10",
				cwd: tmp,
				policy: { worktreeRoot: tmp, writeScope: ["."] },
				timeoutMs: 120,
			});
			assert.equal(timed.timedOut, true);
			assert.equal(timed.aborted, false);

			const ac = new AbortController();
			const abortPromise = driver.exec({
				command: "sleep 10",
				cwd: tmp,
				policy: { worktreeRoot: tmp, writeScope: ["."] },
				signal: ac.signal,
				onSpawn: () => { ac.abort(); },
			});
			const aborted = await abortPromise;
			assert.equal(aborted.aborted, true);
			assert.equal(aborted.timedOut, false);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("enforces maxOutputBytes truncation, pipes stdin, and preserves explicit PORT alongside policy overrides", async () => {
		const tmp = await makeTempDir("leaf-sb-io-prec-");
		try {
			const driver = createSandboxDriver({ mode: "lightweight", env: { PATH: process.env.PATH } });

			// 1. maxOutputBytes truncation caps retained stdout & stderr while preserving head+tail and notice
			const trunc = await driver.exec({
				command: `node -e 'process.stdout.write("HEAD_OUT:" + "A".repeat(4096) + ":TAIL_OUT"); process.stderr.write("HEAD_ERR:" + "B".repeat(4096) + ":TAIL_ERR");'`,
				cwd: tmp,
				policy: { worktreeRoot: tmp, writeScope: ["."] },
				maxOutputBytes: 128,
			});
			assert.equal(trunc.exitCode, 0);
			assert.ok(Buffer.byteLength(trunc.stdout, "utf8") <= 128 + 64);
			assert.ok(Buffer.byteLength(trunc.stderr, "utf8") <= 128 + 64);
			assert.ok(trunc.stdout.startsWith("HEAD_OUT:"));
			assert.ok(trunc.stdout.endsWith(":TAIL_OUT"));
			assert.match(trunc.stdout, /\.\.\.\[omitted \d+ bytes\]\.\.\./);
			assert.ok(trunc.stderr.startsWith("HEAD_ERR:"));
			assert.ok(trunc.stderr.endsWith(":TAIL_ERR"));
			assert.match(trunc.stderr, /\.\.\.\[omitted \d+ bytes\]\.\.\./);

			// 2. stdin delivery (string & Buffer)
			const stdinRes = await driver.exec({
				command: `node -e 'let d=""; process.stdin.on("data",c=>d+=c); process.stdin.on("end",()=>process.stdout.write("got:"+d));'`,
				cwd: tmp,
				policy: { worktreeRoot: tmp, writeScope: ["."] },
				stdin: "hello-from-stdin",
			});
			assert.equal(stdinRes.exitCode, 0);
			assert.equal(stdinRes.stdout, "got:hello-from-stdin");

			// 3. Policy owns the proxy and LEAF_PORT, while the caller can choose PORT.
			const precRes = await driver.exec({
				command: `node -e 'process.stdout.write(JSON.stringify({http:process.env.HTTP_PROXY,https:process.env.HTTPS_PROXY,no:process.env.NO_PROXY,port:process.env.PORT,leafPort:process.env.LEAF_PORT,keep:process.env.KEEP_ME}))'`,
				cwd: tmp,
				policy: {
					worktreeRoot: tmp,
					writeScope: ["."],
					upstreamProxyUrl: "http://127.0.0.1:9444",
					allocatePort: true,
				},
				env: {
					HTTP_PROXY: "http://evil.invalid:1",
					HTTPS_PROXY: "http://evil.invalid:1",
					NO_PROXY: "*",
					PORT: "1",
					LEAF_PORT: "1",
					KEEP_ME: "preserved",
				},
			});
			assert.equal(precRes.exitCode, 0);
			assert.ok(precRes.allocatedPort && precRes.allocatedPort > 1);
			assert.deepEqual(JSON.parse(precRes.stdout), {
				http: "http://127.0.0.1:9444",
				https: "http://127.0.0.1:9444",
				no: "127.0.0.1,localhost",
				port: "1",
				leafPort: String(precRes.allocatedPort),
				keep: "preserved",
			});
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("enforces allowDelegateAuthEnv/delegateAuthEnv allow-vs-deny, broadened FORBIDDEN_SECRET_RE/EXACT, and SandboxProcessSpawner req.env preservation", async () => {
		const hostSecrets: NodeJS.ProcessEnv = {
			PATH: process.env.PATH,
			OPENAI_API_KEY: "host-openai-secret",
			LEAF_OPENAI_KEYS: "k1,k2",
			LEAF_ANTHROPIC_KEYS: "a1,a2",
			LEAF_GEMINI_KEYS: "g1,g2",
			LEAF_CUSTOM_KEYS: "c1,c2",
			LEAF_PROVIDER_KEYS_FILE: "/etc/leaf/keys.json",
			AWS_ACCESS_KEY_ID: "AKIA" + "IOSFODNN7EXAMPLE",
			GOOGLE_APPLICATION_CREDENTIALS: "/etc/leaf/gcp.json",
			MY_SERVICE_CREDENTIAL_PATH: "/tmp/cred",
			OAUTH_TOKENS_JSON: "{\"a\":1}",
			DB_PASSWORDS: "pw1,pw2",
			SSH_PASSPHRASES_FILE: "/tmp/pp",
			API_SECRET_V2: "sec2",
			SSH_KEY_PATH: "/tmp/id_rsa",
		};

		// All broadened secret patterns and exact keys are stripped from baseEnv and extraEnv
		const strippedFromExtra = sanitizeSandboxChildEnv(hostSecrets, {
			LEAF_OPENAI_KEYS: "extra-k",
			LEAF_ANTHROPIC_KEYS: "extra-a",
			LEAF_GEMINI_KEYS: "extra-g",
			LEAF_CUSTOM_KEYS: "extra-c",
			LEAF_PROVIDER_KEYS_FILE: "/tmp/keys",
			AWS_ACCESS_KEY_ID: "AK" + "IAEXTRA",
			GOOGLE_APPLICATION_CREDENTIALS: "/tmp/gcp.json",
			MY_CREDENTIAL_FILE: "/tmp/cred",
			OAUTH_TOKENS_CACHE: "/tmp/tok",
			DB_PASSWORD_HASH: "hash",
			API_SECRETS_BUNDLE: "bundle",
			SIGNING_KEYS_DIR: "/tmp/keys",
			OPENAI_API_KEY: "explicit-openai-denied-by-default",
		});
		for (const k of [
			"OPENAI_API_KEY", "LEAF_OPENAI_KEYS", "LEAF_ANTHROPIC_KEYS", "LEAF_GEMINI_KEYS",
			"LEAF_CUSTOM_KEYS", "LEAF_PROVIDER_KEYS_FILE", "AWS_ACCESS_KEY_ID",
			"GOOGLE_APPLICATION_CREDENTIALS", "MY_SERVICE_CREDENTIAL_PATH", "MY_CREDENTIAL_FILE",
			"OAUTH_TOKENS_JSON", "OAUTH_TOKENS_CACHE", "DB_PASSWORDS", "DB_PASSWORD_HASH",
			"SSH_PASSPHRASES_FILE", "API_SECRET_V2", "API_SECRETS_BUNDLE", "SSH_KEY_PATH", "SIGNING_KEYS_DIR",
		]) {
			assert.equal(strippedFromExtra[k], undefined, `expected ${k} to be stripped`);
		}

		// allowDelegateAuthEnv: true forwards allowlisted delegate keys from extraEnv, NEVER from baseEnv, and NEVER non-delegate secrets
		const allowedExtra = sanitizeSandboxChildEnv(
			hostSecrets,
			{
				OPENAI_API_KEY: "explicit-delegate-openai",
				GITHUB_TOKEN: "ghp_" + "must_stay_denied",
				LEAF_OPENAI_KEYS: "multi-key-must-stay-denied",
			},
			{ allowDelegateAuthEnv: true },
		);
		assert.equal(allowedExtra.OPENAI_API_KEY, "explicit-delegate-openai");
		assert.equal(allowedExtra.GITHUB_TOKEN, undefined);
		assert.equal(allowedExtra.LEAF_OPENAI_KEYS, undefined);

		const deniedBaseEvenWithFlag = sanitizeSandboxChildEnv(hostSecrets, {}, { allowDelegateAuthEnv: true });
		assert.equal(deniedBaseEvenWithFlag.OPENAI_API_KEY, undefined, "baseEnv delegate keys must never inherit");

		// delegateAuthEnv forwards allowlisted provider keys while ignoring non-delegate secrets
		const viaDelegateAuthEnv = sanitizeSandboxChildEnv(
			hostSecrets,
			{},
			{
				allowDelegateAuthEnv: false,
				delegateAuthEnv: {
					ANTHROPIC_API_KEY: "sk-ant-" + "explicit",
					GITHUB_TOKEN: "ghp_" + "not_a_delegate_key",
					LEAF_OPENAI_KEYS: "not-in-delegate-allowlist",
				},
			},
		);
		assert.equal(viaDelegateAuthEnv.ANTHROPIC_API_KEY, "sk-ant-" + "explicit");
		assert.equal(viaDelegateAuthEnv.GITHUB_TOKEN, undefined);
		assert.equal(viaDelegateAuthEnv.LEAF_OPENAI_KEYS, undefined);

		// SandboxProcessSpawner preserves req.env when opts.baseEnv is passed (without leaking secrets)
		const tmp = await makeTempDir("leaf-sb-spawner-env-");
		try {
			const driver = createSandboxDriver({ mode: "lightweight", env: { PATH: process.env.PATH } });
			const spawner = createSandboxProcessSpawner({
				driver,
				policy: { worktreeRoot: tmp, writeScope: ["."] },
				baseEnv: { PATH: process.env.PATH, LANG: "C.UTF-8", LEAF_ACTOR_ID: "from-base" },
			});
			const handle = await spawner.spawn({
				bin: process.execPath,
				args: ["-e", "process.stdout.write(JSON.stringify({actor:process.env.LEAF_ACTOR_ID,project:process.env.LEAF_PROJECT_ID,lang:process.env.LANG,secret:process.env.AWS_ACCESS_KEY_ID??null}))"],
				cwd: tmp,
				env: { LEAF_PROJECT_ID: "from-req-env", AWS_ACCESS_KEY_ID: "AK" + "IA_MUST_STRIP" },
				stdio: "stdin-ignore",
			});
			const chunks: Buffer[] = [];
			handle.child.stdout?.on("data", (c: Buffer) => chunks.push(c));
			await new Promise<void>((r) => handle.child.once("close", () => r()));
			await handle.cleanup();
			assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString("utf8")), {
				actor: "from-base",
				project: "from-req-env",
				lang: "C.UTF-8",
				secret: null,
			});
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});
