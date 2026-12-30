import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { IDLE_PSI_PATHS } from "../../../scripts/run-tests.mjs";
import { buildCliProviderArgs, parseAgyStreamLine, probeStandaloneBwrap } from "../../harness/src/index.ts";
import { createAdmissionController } from "../src/admission/psi-cgroup.ts";
import { createExecdClient } from "../src/client.ts";
import { createExecdDaemon } from "../src/daemon.ts";
import {
	extractEffectiveModelFromArgs,
} from "../src/delegate/provider-registry.ts";
import {
	createDelegateAdapter,
	createSandboxProcessSpawner,
	detectAccountFatal,
	detectStderrAccountFatal,
	renderArgsTemplate,
	resolveDelegateSpec,
	type DelegateEvent,
} from "../src/delegate/rpc-runner.ts";
import { SandboxUnavailableError } from "../src/sandbox/bwrap.ts";
import { buildProxyEnv, createSandboxDriver, LightweightSandboxDriver, sanitizeSandboxChildEnv } from "../src/sandbox/driver.ts";
import { WriteScopeViolationError } from "../src/worktree/driver.ts";
import { makeTempDirAsync as makeTempDir } from "./helpers/tmp.ts";


describe("delegate/rpc-runner (@leaf/harness)", () => {
	it("resolves built-in presets (claude/codex/opencode/kimi) and env overrides", () => {
		const claude = resolveDelegateSpec("claude", {});
		assert.equal(claude.bin, "claude");
		assert.equal(claude.outputFormat, "jsonl");

		const codex = resolveDelegateSpec("codex", {
			LEAF_DELEGATE_CODEX_BIN: "/usr/local/bin/codex-custom",
			LEAF_DELEGATE_CODEX_ARGS: '["exec","--json","--profile","fast","{{prompt}}"]',
		});
		assert.equal(codex.bin, "/usr/local/bin/codex-custom");
		assert.deepEqual(codex.argsTemplate, ["exec", "--json", "--profile", "fast", "{{prompt}}"]);

		const opencode = resolveDelegateSpec("opencode", {});
		assert.equal(opencode.bin, "opencode");

		const kimi = resolveDelegateSpec("kimi", {});
		assert.equal(kimi.bin, "kimi");

		assert.throws(() => resolveDelegateSpec("custom", {}), /No binary configured/);

		const custom = resolveDelegateSpec("custom", {
			LEAF_DELEGATE_CUSTOM_BIN: "my-agent",
			LEAF_DELEGATE_CUSTOM_ARGS: "--prompt {{prompt}} --model {{model}}",
			LEAF_DELEGATE_CUSTOM_OUTPUT: "text",
		});
		assert.equal(custom.bin, "my-agent");
		assert.equal(custom.outputFormat, "text");
		assert.deepEqual(
			renderArgsTemplate(custom.argsTemplate, { prompt: "fix bug", model: "sonnet" }),
			["--prompt", "fix bug", "--model", "sonnet"],
		);
	});

	it("parses heterogeneous stream-json events from Claude/Codex/OpenCode/Kimi via @leaf/harness parseAgyStreamLine", () => {
		const claudeEvs = parseAgyStreamLine(
			JSON.stringify({
				type: "assistant",
				message: {
					content: [
						{ type: "text", text: "Checking tests" },
						{ type: "tool_use", id: "c1", name: "bash", input: { command: "npm test" } },
					],
				},
			}),
		).events;
		assert.equal(claudeEvs.length, 2);
		assert.equal(claudeEvs[0]!.type, "text_delta");
		assert.equal(claudeEvs[1]!.type, "tool_started");

		const errEvs = parseAgyStreamLine(
			JSON.stringify({ type: "error", message: "rate limited" }),
		).events;
		assert.equal(errEvs[0]!.type, "turn_ended");
		assert.equal(errEvs[0]!.outcome, "failed");
		assert.equal(errEvs[0]!.failure?.kind, "rate_limited");

		const plainFallback = parseAgyStreamLine("plain stdout line").events;
		assert.equal(plainFallback[0]!.type, "stderr_chunk");
	});

	it("runs end-to-end streaming mock CLI child process, collects events, stderr, exitCode, and artifacts", async () => {
		const tmp = await makeTempDir("leaf-delegate-e2e-");
		const mockCli = path.join(tmp, "mock-agent.mjs");
		try {
			const script = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const prompt = process.argv[process.argv.length - 1] ?? "";
console.log(JSON.stringify({ type: "text", text: "received:" + prompt }));
console.log(JSON.stringify({ type: "tool_use", name: "edit", input: { file: "out.txt" } }));
fs.writeFileSync(path.join(process.cwd(), "out.txt"), "artifact-payload");
console.log(JSON.stringify({ type: "artifact", path: "stream-note.md", summary: "summary" }));
console.error("diag-stderr\\n");
console.log(JSON.stringify({ type: "result", result: "completed" }));
`;
			await fsp.writeFile(mockCli, script, { mode: 0o755 });

			const adapter = createDelegateAdapter({
				...process.env,
				LEAF_DELEGATE_CLAUDE_BIN: mockCli,
				LEAF_DELEGATE_CLAUDE_ARGS: '["--run","{{prompt}}"]',
			});

			const streamed: DelegateEvent[] = [];
			const result = await adapter.run({
				provider: "claude",
				prompt: "hello-world",
				cwd: tmp,
				artifactPaths: ["out.txt"],
				onEvent: (ev) => streamed.push(ev),
			});

			assert.equal(result.exitCode, 0);
			assert.equal(result.timedOut, false);
			assert.equal(result.aborted, false);
			assert.ok(result.text.includes("received:hello-world"));
			assert.ok(result.text.includes("completed"));
			assert.ok(result.stderr.includes("diag-stderr"));
			assert.equal(result.artifacts.length, 2);
			assert.equal(result.artifacts[0]!.path, "stream-note.md");
			assert.equal(result.artifacts[1]!.sizeBytes, "artifact-payload".length);
			assert.equal(streamed[0]!.type, "start");
			assert.equal(streamed[streamed.length - 1]!.type, "exit");
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("enforces timeout and terminates hanging delegate child processes cleanly", async () => {
		const tmp = await makeTempDir("leaf-delegate-timeout-");
		const hangCli = path.join(tmp, "hang-agent.mjs");
		try {
			const script = `#!/usr/bin/env node
console.log(JSON.stringify({ type: "text", text: "starting" }));
setInterval(() => {}, 10_000);
`;
			await fsp.writeFile(hangCli, script, { mode: 0o755 });

			const adapter = createDelegateAdapter({
				...process.env,
				LEAF_DELEGATE_CUSTOM_BIN: hangCli,
				LEAF_DELEGATE_CUSTOM_ARGS: '["{{prompt}}"]',
			});

			const res = await adapter.run({
				provider: "custom",
				prompt: "hang",
				cwd: tmp,
				timeoutMs: 600,
				killGraceMs: 100,
			});

			assert.equal(res.timedOut, true);
			assert.ok(res.text.includes("starting"));
			assert.ok(res.durationMs < 3_000);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("supports AbortSignal cancellation and non-zero exit codes", async () => {
		const tmp = await makeTempDir("leaf-delegate-abort-");
		const failCli = path.join(tmp, "fail-agent.mjs");
		const waitCli = path.join(tmp, "wait-agent.mjs");
		try {
			await fsp.writeFile(failCli, `#!/usr/bin/env node\nprocess.exit(7);\n`, { mode: 0o755 });
			await fsp.writeFile(waitCli, `#!/usr/bin/env node\nsetTimeout(() => {}, 10_000);\n`, { mode: 0o755 });

			const adapter = createDelegateAdapter(process.env);
			const failRes = await adapter.run({
				provider: "custom",
				prompt: "fail",
				cwd: tmp,
				customSpec: { bin: failCli, argsTemplate: [] },
			});
			assert.equal(failRes.exitCode, 7);
			assert.equal(failRes.timedOut, false);

			const ac = new AbortController();
			setTimeout(() => ac.abort(), 120);
			const abortRes = await adapter.run({
				provider: "custom",
				prompt: "wait",
				cwd: tmp,
				signal: ac.signal,
				killGraceMs: 100,
				customSpec: { bin: waitCli, argsTemplate: [] },
			});
			assert.equal(abortRes.aborted, true);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("extracts step_update, warm-cache usage, and final result via @leaf/harness parseAgyStreamLine and runs MockHarnessDriver", async () => {
		const agyStep = parseAgyStreamLine(
			JSON.stringify({
				event: "step_update",
				step_update: {
					conversation_id: "conv-agy-1",
					step_type: "agent_response",
					text_delta: "Hello Opus",
					usage: { input_tokens: 100, output_tokens: 12, cache_read_tokens: 50, cache_write_tokens: 10, total_tokens: 172 },
				},
			}),
		).events;
		assert.ok(agyStep.some((e) => e.type === "session_opened" && e.externalSessionId === "conv-agy-1"));
		assert.ok(agyStep.some((e) => e.type === "text_delta" && e.text === "Hello Opus"));
		assert.ok(
			agyStep.some(
				(e) =>
					e.type === "usage_updated" &&
					e.usage.inputTokens === 100 &&
					e.usage.cacheReadTokens === 50 &&
					e.usage.cacheWriteTokens === 10 &&
					e.usage.contextTokens === 160,
			),
		);

		const agyResult = parseAgyStreamLine(
			JSON.stringify({
				event: "result",
				result: {
					conversation_id: "conv-agy-1",
					status: "SUCCESS",
					response: "Hello Opus 5.5",
					usage: { input_tokens: 100, output_tokens: 12, total_tokens: 112 },
				},
			}),
		).events;
		assert.ok(agyResult.some((e) => e.type === "turn_ended" && e.outcome === "completed" && e.finalText === "Hello Opus 5.5"));

		// Verify built-in MockHarnessDriver routes cleanly through DelegateAdapter
		const tmp = await makeTempDir("leaf-delegate-mock-");
		try {
			const adapter = createDelegateAdapter(process.env);
			const mockRes = await adapter.run({ provider: "mock", prompt: "ping-mock", cwd: tmp });
			assert.equal(mockRes.exitCode, 0);
			assert.ok(mockRes.text.includes("ping-mock"));
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("P0 #4 / P0-2 regression: routine curl/npm/git HTTP 403 stderr does NOT set accountFatal, while generic permission/account-revocation and LEAF_DELEGATE_FATAL_PATTERNS DO", async () => {
		assert.equal(detectStderrAccountFatal("curl: (22) The requested URL returned error: HTTP 403"), null);
		assert.equal(detectStderrAccountFatal("npm ERR! status code 403 Forbidden"), null);
		assert.equal(detectStderrAccountFatal("fatal: unable to access 'https://example.com/repo.git': The requested URL returned error: 403"), null);
		assert.equal(detectStderrAccountFatal("remote: Permission denied to repo.git"), null);

		const explicitFatal = detectStderrAccountFatal("HTTP 403 PERMISSION_DENIED: account has been disabled");
		assert.ok(explicitFatal, "explicit permission_denied / account disabled stderr must trigger accountFatal");
		assert.equal(explicitFatal.statusCode, 403);

		const revokedAccess = detectStderrAccountFatal("Access permanently denied for this credential");
		assert.ok(revokedAccess);

		const codeFatal = detectAccountFatal("Credential rejected", 403, "credential_revoked");
		assert.ok(codeFatal);
		assert.equal(codeFatal.code, "credential_revoked");

		// Config-driven LEAF_DELEGATE_FATAL_PATTERNS / extraFatalPatterns
		assert.equal(detectStderrAccountFatal("CUSTOM_TENANT_LOCKOUT_99", { env: {} }), null);
		const envCustomFatal = detectStderrAccountFatal("HTTP 403 CUSTOM_TENANT_LOCKOUT_99", {
			env: { LEAF_DELEGATE_FATAL_PATTERNS: "CUSTOM_TENANT_LOCKOUT_\\d+" },
		});
		assert.ok(envCustomFatal);
		assert.equal(envCustomFatal.statusCode, 403);
		const optCustomFatal = detectAccountFatal("ORG_POLICY_BLOCK", 403, undefined, {
			extraFatalPatterns: [/ORG_POLICY_BLOCK/i],
			env: {},
		});
		assert.ok(optCustomFatal);

		const tmp = await makeTempDir("leaf-delegate-p0-4-");
		const curl403Cli = path.join(tmp, "curl-403.mjs");
		const npm403Cli = path.join(tmp, "npm-403.mjs");
		const revoked403Cli = path.join(tmp, "revoked-403.mjs");
		try {
			await fsp.writeFile(curl403Cli, `#!/usr/bin/env node\nconsole.error("curl: (22) HTTP 403");\nprocess.exit(1);\n`, { mode: 0o755 });
			await fsp.writeFile(npm403Cli, `#!/usr/bin/env node\nconsole.error("npm ERR! status code 403");\nprocess.exit(1);\n`, { mode: 0o755 });
			await fsp.writeFile(revoked403Cli, `#!/usr/bin/env node\nconsole.error("HTTP 403 PERMISSION_DENIED: account revoked");\nprocess.exit(1);\n`, { mode: 0o755 });

			const adapter = createDelegateAdapter(process.env);

			const curlRes = await adapter.run({ provider: "custom", prompt: "test", cwd: tmp, customSpec: { bin: curl403Cli, argsTemplate: [] } });
			assert.equal(curlRes.exitCode, 1);
			assert.equal(curlRes.accountFatal, undefined, "curl 403 stderr must never set accountFatal");
			assert.equal(curlRes.events.some((e) => e.type === "account_fatal"), false);

			const npmRes = await adapter.run({ provider: "custom", prompt: "test", cwd: tmp, customSpec: { bin: npm403Cli, argsTemplate: [] } });
			assert.equal(npmRes.exitCode, 1);
			assert.equal(npmRes.accountFatal, undefined, "npm ERR! status code 403 stderr must never set accountFatal");
			assert.equal(npmRes.events.some((e) => e.type === "account_fatal"), false);

			const revokedRes = await adapter.run({ provider: "custom", prompt: "test", cwd: tmp, customSpec: { bin: revoked403Cli, argsTemplate: [] } });
			assert.equal(revokedRes.exitCode, 1);
			assert.ok(revokedRes.accountFatal, "explicit account revoked / PERMISSION_DENIED stderr MUST set accountFatal");
			assert.equal(revokedRes.accountFatal.statusCode, 403);
			assert.equal(revokedRes.events.some((e) => e.type === "account_fatal"), true);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("forwards empty-event agy/step_update frames as step_update keepalive events over onEvent", async () => {
		const tmp = await makeTempDir("leaf-delegate-step-keepalive-");
		const mockAgy = path.join(tmp, "mock-agy-step.mjs");
		try {
			const script = `#!/usr/bin/env node
console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "thinking", state: "RUNNING" } }));
console.log(JSON.stringify({ event: "step_update" }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "done" } }));
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "done" } }));
`;
			await fsp.writeFile(mockAgy, script, { mode: 0o755 });
			const adapter = createDelegateAdapter({ ...process.env, LEAF_DELEGATE_AGY_BIN: mockAgy, LEAF_HARNESS_DRIVER: "agy-stream-json" });
			const streamed: DelegateEvent[] = [];
			const res = await adapter.run({
				provider: "agy",
				prompt: "think quietly",
				cwd: tmp,
				onEvent: (ev) => streamed.push(ev),
			});
			assert.equal(res.exitCode, 0);
			const stepKeepalives = streamed.filter(
				(e): e is Extract<DelegateEvent, { type: "step_update" }> => e.type === "step_update",
			);
			assert.equal(stepKeepalives.length, 2, "expected keepalive only for the two empty-event step_update frames");
			assert.equal(stepKeepalives[0]!.stepType, "thinking");
			assert.equal(stepKeepalives[0]!.state, "RUNNING");
			assert.equal(typeof stepKeepalives[0]!.ts, "number");
			assert.equal(stepKeepalives[1]!.stepType, undefined);
			assert.equal(stepKeepalives[1]!.state, undefined);
			assert.equal(streamed.some((e) => e.type === "thinking" && e.text === ""), true);
			assert.equal(streamed.some((e) => e.type === "text_delta" && e.text === "done"), true);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("D1-B2: routes codex & claude via OAR drivers, splits sandboxMode/permissionMode for read_only, and retains persistent sessions", async () => {
		const tmp = await makeTempDir("leaf-delegate-ro-split-");
		const mockCodex = path.join(tmp, "mock-codex-check.mjs");
		const mockClaude = path.join(tmp, "mock-claude-check.mjs");
		try {
			await fsp.writeFile(
				mockCodex,
				`#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let turnSeq = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") { send({ id: msg.id, result: { userAgent: "codex/0.172.0" } }); return; }
  if (msg.method === "initialized") return;
  if (msg.method === "thread/start" || msg.method === "thread/resume") {
    send({ id: msg.id, result: { thread: { id: "codex-ro-1" } } });
    return;
  }
  if (msg.method === "turn/start") {
    turnSeq += 1;
    const tid = "turn-" + turnSeq;
    let roWriteErr = null;
    try { fs.writeFileSync(path.join(process.cwd(), "ro-probe.txt"), "nope"); } catch (e) { roWriteErr = e?.code ?? String(e); }
    send({ id: msg.id, result: { turn: { id: tid } } });
    send({ method: "turn/started", params: { threadId: "codex-ro-1", turn: { id: tid } } });
    send({ method: "item/agentMessage/delta", params: { threadId: "codex-ro-1", turnId: tid, delta: JSON.stringify({ pid: process.pid, turn: turnSeq, argv: process.argv.slice(2), roWriteErr }) } });
    send({ method: "turn/completed", params: { threadId: "codex-ro-1", turn: { id: tid, status: "completed" } } });
  }
});
`,
				{ mode: 0o755 },
			);
			await fsp.writeFile(
				mockClaude,
				`#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    const out = JSON.stringify(process.argv.slice(2));
    console.log(JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: out }] } }));
    console.log(JSON.stringify({ type: "result", subtype: "success", result: out, is_error: false }));
  }
});
`,
				{ mode: 0o755 },
			);
			const adapter = createDelegateAdapter({ ...process.env, LEAF_MODE: "local", LEAF_SANDBOX_MODE: "local" });
			try {
				const codexRes1 = await adapter.run({
					provider: "codex",
					sandboxMode: "read_only",
					actorId: "actor-oar-codex-1",
					prompt: "inspect-1",
					cwd: tmp,
					customSpec: { bin: mockCodex },
				});
				assert.equal(codexRes1.exitCode, 0);
				const codexOut1 = JSON.parse(codexRes1.finalText ?? codexRes1.text) as { pid: number; turn: number; argv: string[]; roWriteErr: string | null };
				assert.ok(codexOut1.argv.includes("app-server"));
				// The mock app-server does not implement Codex's native tool sandbox.
				assert.ok(codexOut1.argv.includes('sandbox_mode="read-only"'));
				assert.equal(codexOut1.roWriteErr, null, "local native mode must not wrap the app-server in bwrap");
				assert.equal(codexOut1.argv.some((a) => a.includes("danger-full-access")), false);
				assert.equal(codexOut1.turn, 1);
				assert.equal(
					adapter.persistentPool.commitSessionWatermark({
						actorId: "actor-oar-codex-1",
						retentionKey: codexRes1.retainedSessionKey,
						runId: codexRes1.runId,
						watermark: "wm-oar-codex-1",
					}),
					true,
				);

				// Turn 2 with same actorId/provider/worktree/policy and committed watermark MUST reuse the persistent OAR Codex process!
				const codexRes2 = await adapter.run({
					provider: "codex",
					sandboxMode: "read_only",
					actorId: "actor-oar-codex-1",
					prompt: "inspect-2",
					cwd: tmp,
					conversationId: codexRes1.conversationId,
					persistedSessionWatermark: "wm-oar-codex-1",
					customSpec: { bin: mockCodex },
				});
				assert.equal(codexRes2.exitCode, 0);
				const codexOut2 = JSON.parse(codexRes2.finalText ?? codexRes2.text) as { pid: number; turn: number; argv: string[] };
				assert.equal(codexOut2.pid, codexOut1.pid, "DelegateAdapter must retain persistent OAR Codex subprocess across turns");
				assert.equal(codexOut2.turn, 2);

				if (probeStandaloneBwrap().available) {
					const strict = await adapter.run({
						provider: "codex", sandboxMode: "read_only", prompt: "inspect-strict", cwd: tmp,
						env: { LEAF_SANDBOX_MODE: "strict" },
						customSpec: { bin: mockCodex },
					});
					assert.equal(strict.exitCode, 0, strict.error);
					assert.equal(JSON.parse(strict.finalText ?? strict.text).roWriteErr, "EROFS");
				}

				const claudeRes = await adapter.run({
					provider: "claude",
					sandboxMode: "read_only",
					prompt: "inspect",
					cwd: tmp,
					customSpec: { bin: mockClaude },
				});
				assert.equal(claudeRes.exitCode, 0);
				const claudeArgs = JSON.parse(claudeRes.finalText ?? claudeRes.text) as string[];
				assert.equal(claudeArgs[claudeArgs.indexOf("--permission-mode") + 1], "dontAsk");
				assert.equal(claudeArgs.includes("--dangerously-skip-permissions"), false);
			} finally {
				await adapter.dispose();
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("B-R2-2: persistent OAR (codex) emits usageKind='turn_total' across cold Turn 1, warm Turn 2, and evicted cold-resumed Turn 3", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-execd-br2-2-"));
		try {
			const mockCodex = path.join(tmp, "mock-codex-usage.mjs");
			await fsp.writeFile(
				mockCodex,
				`#!/usr/bin/env node
import readline from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let turnSeq = 0;
let cumIn = 0;
let cumOut = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") { send({ id: msg.id, result: { userAgent: "codex/0.172.0" } }); return; }
  if (msg.method === "initialized") return;
  if (msg.method === "thread/start") {
    send({ id: msg.id, result: { thread: { id: "codex-br2-2" } } });
    return;
  }
  if (msg.method === "thread/resume") {
    cumIn = 2500;
    cumOut = 500;
    send({ id: msg.id, result: { thread: { id: "codex-br2-2" } } });
    send({ method: "thread/tokenUsage/updated", params: { threadId: "codex-br2-2", tokenUsage: { total: { inputTokens: cumIn, outputTokens: cumOut, totalTokens: cumIn + cumOut } } } });
    return;
  }
  if (msg.method === "turn/start") {
    turnSeq += 1;
    const rawText = JSON.stringify(msg.params ?? {});
    const isT3 = rawText.includes("t3");
    const isT2 = rawText.includes("t2");
    const tid = "turn-" + process.pid + "-" + turnSeq;
    const dIn = isT3 ? 800 : isT2 ? 1500 : 1000;
    const dOut = isT3 ? 150 : isT2 ? 300 : 200;
    cumIn += dIn;
    cumOut += dOut;
    send({ id: msg.id, result: { turn: { id: tid } } });
    send({ method: "turn/started", params: { threadId: "codex-br2-2", turn: { id: tid } } });
    send({ method: "thread/tokenUsage/updated", params: { threadId: "codex-br2-2", tokenUsage: { last: { inputTokens: dIn, outputTokens: dOut, totalTokens: dIn + dOut }, total: { inputTokens: cumIn, outputTokens: cumOut, totalTokens: cumIn + cumOut } } } });
    send({ method: "item/agentMessage/delta", params: { threadId: "codex-br2-2", turnId: tid, delta: "ok-" + tid } });
    send({ method: "turn/completed", params: { threadId: "codex-br2-2", turn: { id: tid, status: "completed" } } });
  }
});
`,
				{ mode: 0o755 },
			);

			const adapter1 = createDelegateAdapter(process.env);
			try {
				// Cold Turn 1: MUST emit usageKind='turn_total' (NEVER 'cumulative_session')
				const r1 = await adapter1.run({
					provider: "codex",
					sandboxMode: "read_only",
					actorId: "actor-oar-br2-2",
					prompt: "t1",
					cwd: tmp,
					customSpec: { bin: mockCodex },
				});
				assert.equal(r1.exitCode, 0);
				assert.equal(r1.usage?.usageKind, "turn_total", "cold persistent OAR Turn 1 must emit turn_total");
				assert.equal(r1.usage?.inputTokens, 1000);
				assert.equal(r1.usage?.outputTokens, 200);
				assert.equal(
					adapter1.persistentPool.commitSessionWatermark({
						actorId: "actor-oar-br2-2",
						retentionKey: r1.retainedSessionKey,
						runId: r1.runId,
						watermark: "wm-br2-2-1",
					}),
					true,
				);

				// Warm Turn 2 (reuses process 1): emits per-turn delta (2500 - 1000 = 1500) with usageKind='turn_total'
				const r2 = await adapter1.run({
					provider: "codex",
					sandboxMode: "read_only",
					actorId: "actor-oar-br2-2",
					prompt: "t2",
					cwd: tmp,
					conversationId: r1.conversationId,
					persistedSessionWatermark: "wm-br2-2-1",
					customSpec: { bin: mockCodex },
				});
				assert.equal(r2.exitCode, 0);
				assert.ok((r2.finalText ?? r2.text).endsWith("-2"), "warm Turn 2 must reuse process 1 (turnSeq=2)");
				assert.equal(r2.usage?.usageKind, "turn_total", "warm persistent OAR Turn 2 must emit turn_total");
				assert.equal(r2.usage?.inputTokens, 1500);
				assert.equal(r2.usage?.outputTokens, 300);
			} finally {
				await adapter1.dispose();
			}

			// Evicted / restarted Cold Turn 3 (process 2 starts in-process counter at 0): emits 800/150 with usageKind='turn_total'
			const adapter2 = createDelegateAdapter(process.env);
			try {
				const r3 = await adapter2.run({
					provider: "codex",
					sandboxMode: "read_only",
					actorId: "actor-oar-br2-2",
					prompt: "t3",
					cwd: tmp,
					conversationId: "codex-br2-2",
					customSpec: { bin: mockCodex },
				});
				assert.equal(r3.exitCode, 0);
				assert.equal(r3.usage?.usageKind, "turn_total", "evicted cold-resumed persistent OAR Turn 3 must emit turn_total");
				assert.equal(r3.usage?.inputTokens, 800);
				assert.equal(r3.usage?.outputTokens, 150);
			} finally {
				await adapter2.dispose();
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("extracts effective model and suppresses duplicate injection across all flag syntaxes (-m<val>, -c/--config) and agy extraArgs", () => {
		const singleCases: Array<[string[], string]> = [
			[["--model", "claude-opus-5-5-high"], "claude-opus-5-5-high"],
			[["--model=claude-opus-5-5-high"], "claude-opus-5-5-high"],
			[["-m", "claude-opus-5-5-high"], "claude-opus-5-5-high"],
			[["-m=claude-opus-5-5-high"], "claude-opus-5-5-high"],
			[["-mclaude-opus-5-5-high"], "claude-opus-5-5-high"],
			[["-c", "model=claude-opus-5-5-high"], "claude-opus-5-5-high"],
			[["-c", 'model="claude-opus-5-5-high"'], "claude-opus-5-5-high"],
			[["-c=model=claude-opus-5-5-high"], "claude-opus-5-5-high"],
			[["-cmodel=claude-opus-5-5-high"], "claude-opus-5-5-high"],
			[["--config", "model=claude-opus-5-5-high"], "claude-opus-5-5-high"],
			[["--config=model=claude-opus-5-5-high"], "claude-opus-5-5-high"],
		];
		for (const [args, expected] of singleCases) {
			const res = extractEffectiveModelFromArgs(args, "--model");
			assert.equal(res.model, expected, `extract failed for ${JSON.stringify(args)}`);
			assert.equal(res.ambiguous, undefined, `unexpected ambiguity for ${JSON.stringify(args)}`);
			assert.deepEqual(res.candidateModels, [expected]);

			// buildCliProviderArgs must NOT append a second --model when any of these forms is already present
			const spec = resolveDelegateSpec("agy", {
				LEAF_DELEGATE_AGY_ARGS: JSON.stringify(["--input-format", "stream-json", ...args]),
			});
			const built = buildCliProviderArgs(spec, { prompt: "hi", cwd: "/tmp", model: "gemini-4-neon" });
			assert.ok(!built.includes("gemini-4-neon"), `must not append worker model alongside ${JSON.stringify(args)}`);
		}

		// Non-model -c config entries must NOT suppress --model injection
		const codexSpec = resolveDelegateSpec("codex", {
			LEAF_DELEGATE_CODEX_ARGS: '["exec","--json","-c","approval_policy=\\"never\\"","{{prompt}}"]',
		});
		const codexBuilt = buildCliProviderArgs(codexSpec, { prompt: "hi", cwd: "/tmp", model: "gpt-5.4" });
		assert.ok(codexBuilt.includes("--model") && codexBuilt.includes("gpt-5.4"));

		// Ambiguous candidates returned in order
		const ambig = extractEffectiveModelFromArgs(["--model", "gemini-4-neon", "-mclaude-opus-5-5-high"], "--model");
		assert.equal(ambig.ambiguous, true);
		assert.equal(ambig.model, "claude-opus-5-5-high");
		assert.deepEqual(ambig.candidateModels, ["gemini-4-neon", "claude-opus-5-5-high"]);

		// useAgyDriver path respects extraArgs --model overrides in resolvePlan
		const adapter = createDelegateAdapter({ LEAF_HARNESS_DRIVER: "agy-stream-json" });
		const agyExtraPlan = adapter.resolvePlan({
			provider: "agy",
			model: "gemini-4-neon",
			extraArgs: ["--model", "claude-opus-5-5-high"],
			cwd: "/tmp",
		});
		assert.equal(agyExtraPlan.ambiguousModel, true);
		assert.deepEqual(agyExtraPlan.candidateModels, ["gemini-4-neon", "claude-opus-5-5-high"]);
	});

	it("SandboxProcessSpawner.killTree reaps detached setsid grandchildren that ignore SIGTERM", async (t) => {
		if (process.platform === "win32") {
			t.skip("[PLATFORM_ONLY] POSIX detached setsid() grandchild test");
			return;
		}
		const tmpDir = await makeTempDir("leaf-sandbox-spawner-pgkill-");
		const pidFile = path.join(tmpDir, "grandchild.pid");
		const isPidAlive = (pid: number): boolean => {
			try {
				process.kill(pid, 0);
				return true;
			} catch (err) {
				return (err as NodeJS.ErrnoException).code !== "ESRCH";
			}
		};
		let grandchildPid = 0;
		try {
			const spawner = createSandboxProcessSpawner({
				driver: new LightweightSandboxDriver(),
				policy: { worktreeRoot: tmpDir, writeScope: [tmpDir] },
				baseEnv: process.env,
				killGraceMs: 120,
			});
			const parentScript = [
				`const { spawn } = require("node:child_process");`,
				`const fs = require("node:fs");`,
				`const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 60000);"], { detached: true, stdio: "ignore" });`,
				`gc.unref();`,
				`fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid), "utf8");`,
				`process.stdout.write("READY\\n");`,
				`setInterval(() => {}, 60000);`,
			].join(" ");
			const handle = await spawner.spawn({
				bin: process.execPath,
				args: ["-e", parentScript],
				cwd: tmpDir,
				env: {},
			});

			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("timed out waiting for READY")), 5_000);
				let buf = "";
				handle.child.stdout?.on("data", (chunk: Buffer) => {
					buf += chunk.toString("utf8");
					if (buf.includes("READY")) {
						clearTimeout(timer);
						resolve();
					}
				});
			});

			grandchildPid = Number.parseInt(await fsp.readFile(pidFile, "utf8"), 10);
			assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 1, "grandchild pid recorded");
			assert.notEqual(grandchildPid, handle.pid, "grandchild must be a separate process");
			assert.equal(isPidAlive(grandchildPid), true, "grandchild alive before killTree");

			const stop = handle.killTree(120);
			const first = handle.cleanup();
			const second = handle.cleanup();
			assert.equal(first, second, "concurrent cleanup joins the same teardown");
			await second;
			assert.equal(isPidAlive(grandchildPid), false, "even the second caller waits for orphan cleanup");
			await Promise.all([first, stop]);

			assert.equal(isPidAlive(grandchildPid), false, "detached setsid() grandchild must be dead after killTree");
			if (handle.pid) {
				assert.equal(isPidAlive(handle.pid), false, "root child must be dead after killTree");
			}
		} finally {
			if (grandchildPid > 1) {
				try { process.kill(grandchildPid, "SIGKILL"); } catch { /* already dead */ }
			}
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});
});

// --- Consolidated from p0a1-egress-and-agy-delegate.test.ts ---
describe("P0-A1: Native agy 1.5.25 Delegate Adapter & Transport Seam", () => {
	it("builds native agy args without --agent, parses stream-json events, and cleans up ephemeral HOME", async () => {
		const tmp = await makeTempDir("leaf-p0a1-agy-");
		const seedHome = path.join(tmp, "seed-home");
		const mockAgy = path.join(tmp, "mock-agy.mjs");
		const argsOut = path.join(tmp, "captured-args.json");
		const stdinOut = path.join(tmp, "captured-stdin.txt");
		const homeOut = path.join(tmp, "captured-home.json");

		try {
			await fsp.mkdir(path.join(seedHome, ".gemini", "antigravity-cli", "cache"), { recursive: true });
			await fsp.writeFile(path.join(seedHome, ".gemini", "auth.json"), '{"token":"static-seed"}');
			await fsp.writeFile(path.join(seedHome, ".gemini", "antigravity-cli", "settings.json"), '{"ok":true}');
			// Transient/lock/cache files that MUST NOT be copied into ephemeral HOME:
			await fsp.writeFile(path.join(seedHome, ".gemini", "antigravity-cli", "cache", "last_conversations.json"), "{}");
			await fsp.writeFile(path.join(seedHome, ".gemini", "state.db-wal"), "wal");
			await fsp.writeFile(path.join(seedHome, ".gemini", "runtime.lock"), "lock");

			const script = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

fs.writeFileSync(${JSON.stringify(argsOut)}, JSON.stringify(process.argv.slice(2)));
const stdinChunks = [];
if (!process.stdin.isTTY) {
  for await (const c of process.stdin) stdinChunks.push(c);
}
fs.writeFileSync(${JSON.stringify(stdinOut)}, Buffer.concat(stdinChunks).toString("utf8"));
const home = process.env.HOME || "";
fs.writeFileSync(${JSON.stringify(homeOut)}, JSON.stringify({
  home,
  hasAuth: fs.existsSync(path.join(home, ".gemini", "auth.json")),
  hasSettings: fs.existsSync(path.join(home, ".gemini", "antigravity-cli", "settings.json")),
  hasCache: fs.existsSync(path.join(home, ".gemini", "antigravity-cli", "cache", "last_conversations.json")),
  hasWal: fs.existsSync(path.join(home, ".gemini", "state.db-wal")),
  hasLock: fs.existsSync(path.join(home, ".gemini", "runtime.lock")),
}));

console.log(JSON.stringify({ type: "session", conversationId: "conv-agy-123" }));
console.log(JSON.stringify({ type: "text_delta", text: "Hello " }));
console.log(JSON.stringify({ type: "text_delta", text: "from agy!" }));
console.log(JSON.stringify({
  type: "result",
  result: "Hello from agy!",
  conversationId: "conv-agy-123",
  usage: { input_tokens: 120, output_tokens: 45, total_tokens: 165 }
}));
`;
			await fsp.writeFile(mockAgy, script, { mode: 0o755 });

			const adapter = createDelegateAdapter({
				...process.env,
				LEAF_DELEGATE_AGY_BIN: mockAgy,
				LEAF_HARNESS_DRIVER: "agy-stream-json",
			});

			// Reject --agent override mechanically
			await assert.rejects(
				() =>
					adapter.run({
						provider: "agy",
						prompt: "hi",
						cwd: tmp,
						extraArgs: ["--agent", "custom"],
					}),
				/Forbidden agy flag "--agent"/,
			);

			const streamed: DelegateEvent[] = [];
			const res = await adapter.run({
				provider: "agy",
				prompt: "run diagnostics",
				cwd: tmp,
				model: "model-alpha",
				conversationId: "conv-prev-99",
				effort: "medium",
				actorId: "worker42",
				runId: "run001",
				seedHomeDir: seedHome,
				ephemeralHome: true,
				onEvent: (ev) => streamed.push(ev),
			});

			assert.equal(res.exitCode, 0);
			assert.equal(res.conversationId, "conv-agy-123");
			assert.equal(res.finalText, "Hello from agy!");
			assert.equal(res.text, "Hello from agy!");
			assert.deepEqual(res.usage, { inputTokens: 120, outputTokens: 45, totalTokens: 165, usageKind: "cumulative_session" });
			assert.equal(res.usage?.contextTokens, undefined);

			const capturedArgs = JSON.parse(await fsp.readFile(argsOut, "utf8")) as string[];
			assert.equal(capturedArgs.includes("--agent"), false);
			assert.equal(capturedArgs.includes("--print"), false);
			assert.equal(capturedArgs.includes("-p"), false, "agy delegate must deliver prompt via stdin, not -p argv");
			assert.equal(capturedArgs.some((a) => a.includes("run diagnostics")), false, "prompt must never leak into argv");
			assert.equal(capturedArgs.includes("--dangerously-skip-permissions"), true);
			assert.equal(capturedArgs[capturedArgs.indexOf("--input-format") + 1], "stream-json");
			assert.equal(capturedArgs[capturedArgs.indexOf("--output-format") + 1], "stream-json");
			assert.equal(capturedArgs[capturedArgs.indexOf("--mode") + 1], "auto");
			assert.equal(capturedArgs[capturedArgs.indexOf("--model") + 1], "model-alpha");
			assert.equal(capturedArgs[capturedArgs.indexOf("--resume") + 1], "conv-prev-99");
			assert.equal(capturedArgs[capturedArgs.indexOf("--effort") + 1], "medium");
			const capturedStdin = JSON.parse((await fsp.readFile(stdinOut, "utf8")).trim()) as {
				event: string; message: { role: string; content: string };
			};
			assert.deepEqual(capturedStdin, {
				event: "user",
				message: { role: "user", content: "run diagnostics" },
			});

			assert.equal(streamed.some((e) => e.type === "session" && e.conversationId === "conv-agy-123"), true);
			assert.equal(streamed.filter((e) => e.type === "text_delta").length, 2);
			assert.equal(streamed.some((e) => e.type === "final_text" && e.text === "Hello from agy!"), true);
			assert.equal(streamed.some((e) => e.type === "usage" && e.usage.totalTokens === 165), true);

			// Verify ephemeral HOME received static seed files only AND was cleaned up on exit
			const capturedHome = JSON.parse(await fsp.readFile(homeOut, "utf8")) as {
				home: string;
				hasAuth: boolean;
				hasSettings: boolean;
				hasCache: boolean;
				hasWal: boolean;
				hasLock: boolean;
			};
			assert.ok(path.basename(capturedHome.home).startsWith("leaf-wh-worker42-run001"));
			assert.equal(capturedHome.hasAuth, true);
			assert.equal(capturedHome.hasSettings, true);
			assert.equal(capturedHome.hasCache, false);
			assert.equal(capturedHome.hasWal, false);
			assert.equal(capturedHome.hasLock, false);
			assert.equal(fs.existsSync(capturedHome.home), false, "ephemeral HOME must be cleaned up on exit");

			// Verify >140KB prompt passes via stdin without Linux 128KB MAX_ARG_STRLEN E2BIG
			const hugePrompt = `DELEGATE_LARGE_${"Y".repeat(150_000)}_END`;
			const largeRes = await adapter.run({ provider: "agy", prompt: hugePrompt, cwd: tmp });
			assert.equal(largeRes.exitCode, 0);
			const largeStdin = JSON.parse((await fsp.readFile(stdinOut, "utf8")).trim()) as {
				event: string; message: { role: string; content: string };
			};
			assert.equal(largeStdin.message.content.length, hugePrompt.length);
			const largeArgs = JSON.parse(await fsp.readFile(argsOut, "utf8")) as string[];
			assert.equal(largeArgs.some((a) => a.includes("DELEGATE_LARGE_")), false);

			// Verify explicit LEAF_DELEGATE_AGY_PROMPT_MODE=arg emergency fallback still works
			const argFallbackAdapter = createDelegateAdapter({
				...process.env,
				LEAF_DELEGATE_AGY_BIN: mockAgy,
				LEAF_DELEGATE_AGY_PROMPT_MODE: "arg",
			});
			const argRes = await argFallbackAdapter.run({ provider: "agy", prompt: "fallback arg prompt", cwd: tmp });
			assert.equal(argRes.exitCode, 0);
			const fallbackArgs = JSON.parse(await fsp.readFile(argsOut, "utf8")) as string[];
			assert.equal(fallbackArgs[fallbackArgs.indexOf("-p") + 1], "fallback arg prompt");
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("detects HTTP 403 / ToS ban / account suspended / permission_error as account_fatal", async () => {
		const ev403 = parseAgyStreamLine(
			JSON.stringify({ type: "error", status: 403, message: "Request failed with status 403" }),
		);
		assert.equal(ev403.failure?.kind, "account_fatal");

		const evTos = parseAgyStreamLine(
			JSON.stringify({ type: "error", message: "Your account has been suspended due to Terms of Service violation" }),
		);
		assert.equal(evTos.failure?.kind, "account_fatal");

		const evPerm = detectAccountFatal("Access disabled", undefined, "permission_error");
		assert.ok(evPerm);
		assert.equal(evPerm.code, "permission_error");

		// Non-fatal transient error stays rate_limited (not account_fatal)
		const ev429 = parseAgyStreamLine(
			JSON.stringify({ type: "error", status: 429, message: "Too many requests" }),
		);
		assert.equal(ev429.failure?.kind, "rate_limited");

		// Also verify end-to-end stderr 403 detection from stub agy script
		const tmp = await makeTempDir("leaf-p0a1-fatal-");
		const fatalCli = path.join(tmp, "fatal-agy.mjs");
		try {
			await fsp.writeFile(
				fatalCli,
				`#!/usr/bin/env node\nconsole.error("HTTP 403 Forbidden: account disabled");\nprocess.exit(1);\n`,
				{ mode: 0o755 },
			);
			const adapter = createDelegateAdapter({ ...process.env, LEAF_DELEGATE_AGY_BIN: fatalCli, LEAF_HARNESS_DRIVER: "agy-stream-json" });
			const res = await adapter.run({ provider: "agy", prompt: "test", cwd: tmp });
			assert.equal(res.exitCode, 1);
			assert.ok(res.accountFatal);
			assert.equal(res.accountFatal.statusCode, 403);
			assert.equal(res.events.some((e) => e.type === "account_fatal"), true);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

describe("P0-A1: Streaming execd delegate.run & delegate.cancel RPC", () => {
	it("streams incremental DelegateEvents and cancels cleanly via delegate.cancel with AdmissionLease teardown", async () => {
		const tmp = await makeTempDir("leaf-p0a1-rpc-");
		const worktree = path.join(tmp, "wt");
		const sockPath = path.join(tmp, "execd.sock");
		const fakeCgroupRoot = path.join(tmp, "cgroup");
		const stateFile = path.join(tmp, "cgroups.json");
		const fastCli = path.join(tmp, "fast-agy.mjs");
		const slowCli = path.join(tmp, "slow-agy.mjs");

		await fsp.mkdir(worktree, { recursive: true });
		await fsp.mkdir(fakeCgroupRoot, { recursive: true });

		await fsp.writeFile(
			fastCli,
			`#!/usr/bin/env node
console.log(JSON.stringify({ type: "session", conversationId: "conv-rpc-1" }));
console.log(JSON.stringify({ type: "text_delta", text: "stream-part-1 " }));
setTimeout(() => {
  console.log(JSON.stringify({ type: "text_delta", text: "stream-part-2" }));
  console.log(JSON.stringify({ type: "result", result: "stream-part-1 stream-part-2", usage: { input_tokens: 10, output_tokens: 5 } }));
}, 40);
`,
			{ mode: 0o755 },
		);

		await fsp.writeFile(
			slowCli,
			`#!/usr/bin/env node
console.log(JSON.stringify({ type: "text_delta", text: "started-slow" }));
const t = setInterval(() => {}, 10_000);
process.on("SIGTERM", () => { clearInterval(t); process.exit(0); });
`,
			{ mode: 0o755 },
		);

		const admission = createAdmissionController({
			...IDLE_PSI_PATHS,
			platform: "linux",
			cgroupRoot: fakeCgroupRoot,
			stateFilePath: stateFile,
			maxConcurrency: 2,
		});

		const daemon = createExecdDaemon({
			socketPath: sockPath,
			sandboxMode: "local",
			admission,
			env: {
				...process.env,
				LEAF_DELEGATE_AGY_BIN: fastCli,
				LEAF_HARNESS_DRIVER: "agy-stream-json",
			},
			log: () => {},
		});

		const client = createExecdClient({ socketPath: sockPath });

		try {
			await daemon.start();

			// 1. Streaming delegate.run delivers incremental events before final result
			const streamed: DelegateEvent[] = [];
			const runRes = await client.runDelegate(
				{
					runId: "rpc-fast-1",
					provider: "agy",
					prompt: "hello rpc",
					worktreeRoot: worktree,
					actorId: "worker1",
					ephemeralHome: true,
				},
				(ev) => streamed.push(ev),
			);

			assert.equal(runRes.exitCode, 0);
			assert.equal(runRes.conversationId, "conv-rpc-1");
			assert.equal(runRes.finalText, "stream-part-1 stream-part-2");
			assert.equal(streamed.filter((e) => e.type === "text_delta").length, 2);
			assert.equal(streamed[0]!.type, "start");
			assert.equal(streamed[streamed.length - 1]!.type, "exit");
			assert.equal(admission.status().activeCount, 0);
			if (runRes.ephemeralHomeDir) {
				assert.equal(fs.existsSync(runRes.ephemeralHomeDir), false);
			}

			// 2. delegate.cancel terminates a running delegate cleanly and releases AdmissionLease
			const slowEvents: DelegateEvent[] = [];
			let cancelTriggered = false;
			let cancelPromise: Promise<{ runId: string; cancelled: boolean }> | null = null;

			const slowRes = await client.runDelegate(
				{
					runId: "rpc-slow-1",
					provider: "agy",
					prompt: "wait forever",
					worktreeRoot: worktree,
					actorId: "worker2",
					ephemeralHome: true,
					customSpec: { bin: slowCli },
				},
				(ev) => {
					slowEvents.push(ev);
					if (ev.type === "text_delta" && !cancelTriggered) {
						cancelTriggered = true;
						cancelPromise = client.cancelDelegate("rpc-slow-1", "test_cancel");
					}
				},
			);

			assert.ok(cancelPromise, "expected delegate.cancel to be triggered on first delta");
			const cancelRes = await cancelPromise;
			assert.deepEqual(cancelRes, { runId: "rpc-slow-1", cancelled: true });
			assert.equal(slowRes.aborted, true);
			assert.equal(admission.status().activeCount, 0);
			if (slowRes.ephemeralHomeDir) {
				assert.equal(fs.existsSync(slowRes.ephemeralHomeDir), false);
			}

			// 3. Cancelling a non-existent runId returns cancelled: false
			const missingCancel = await client.cancelDelegate("does-not-exist");
			assert.deepEqual(missingCancel, { runId: "does-not-exist", cancelled: false });
		} finally {
			await client.close();
			await daemon.close("test_done");
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

// --- Consolidated from wave6-fix-pack-b.test.ts ---
describe("Wave 6 Fix Pack B: Execd Regressions (P0-1, P0-2, P0-3, P1-6, P1-9)", () => {
	it("P0-1: routine tool stderr (curl 403, git forbidden, npm ERR 403) does NOT emit account_fatal, while explicit account revocation 403 DOES", async () => {
		const tmp = await makeTempDir("leaf-w6-p01-");
		const curlFailCli = path.join(tmp, "curl-fail.mjs");
		const revokedCli = path.join(tmp, "revoked.mjs");
		try {
			await fsp.writeFile(
				curlFailCli,
				`#!/usr/bin/env node
console.error("curl: (22) The requested URL returned error: 403 Forbidden");
console.error("npm ERR! 403 Forbidden - GET https://registry.npmjs.org/private-pkg");
console.error("remote: Permission denied to repo.git");
process.exit(1);
`,
				{ mode: 0o755 },
			);
			await fsp.writeFile(
				revokedCli,
				`#!/usr/bin/env node
console.error("HTTP 403 PERMISSION_DENIED: account has been disabled and access revoked");
process.exit(1);
`,
				{ mode: 0o755 },
			);

			const adapter = createDelegateAdapter({ ...process.env, LEAF_HARNESS_DRIVER: "agy-stream-json" });
			const routineRes = await adapter.run({
				provider: "agy",
				prompt: "run curl",
				cwd: tmp,
				customSpec: { bin: curlFailCli },
			});
			assert.equal(routineRes.exitCode, 1);
			assert.equal(routineRes.accountFatal, undefined);
			assert.equal(routineRes.events.some((e) => e.type === "account_fatal"), false);

			const revokedRes = await adapter.run({
				provider: "agy",
				prompt: "run revoked",
				cwd: tmp,
				customSpec: { bin: revokedCli },
			});
			assert.equal(revokedRes.exitCode, 1);
			assert.ok(revokedRes.accountFatal);
			assert.equal(revokedRes.accountFatal.statusCode, 403);
			assert.equal(revokedRes.events.some((e) => e.type === "account_fatal"), true);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("P0-2: DelegateAdapter with SandboxProcessSpawner enforces worktreeRoot containment and rethrows WriteScopeViolationError", async () => {
		const tmp = await makeTempDir("leaf-w6-p02-");
		const outside = await makeTempDir("leaf-w6-p02-out-");
		const mockCli = path.join(tmp, "mock-cli-containment.mjs");
		try {
			await fsp.writeFile(
				mockCli,
				`#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.once("line", () => {
  console.log(JSON.stringify({ type: "result", session_id: "cli-w6-1", result: "ok-cli" }));
  process.exit(0);
});
`,
				{ mode: 0o755 },
			);

			const adapter = createDelegateAdapter({ ...process.env, LEAF_DELEGATE_AGY_BIN: mockCli, LEAF_HARNESS_DRIVER: "agy-stream-json" });
			const driver = createSandboxDriver({ mode: "lightweight" });

			// 1. Inside worktreeRoot succeeds under lightweight sandbox
			const okRes = await adapter.run({
				provider: "agy",
				prompt: "hello",
				cwd: tmp,
				sandbox: { driver, policy: { worktreeRoot: tmp, writeScope: ["."] } },
			});
			assert.equal(okRes.exitCode, 0, `stderr=${okRes.stderr}`);
			assert.equal(okRes.finalText, "ok-cli");

			// 2. With lightweight sandbox attached, cwd outside worktreeRoot is rejected before spawning with WriteScopeViolationError
			await assert.rejects(
				() =>
					adapter.run({
						provider: "agy",
						prompt: "hello",
						cwd: outside,
						sandbox: { driver, policy: { worktreeRoot: tmp, writeScope: ["."] } },
					}),
				WriteScopeViolationError,
			);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
			await fsp.rm(outside, { recursive: true, force: true });
		}
	});

	it("P0-3: per-provider flags avoid hardcoded --conversation/--effort on codex/opencode while passing native flags on claude and codex", async () => {
		const tmp = await makeTempDir("leaf-w6-p03-");
		const echoClaude = path.join(tmp, "echo-claude.mjs");
		const echoCodex = path.join(tmp, "echo-codex.mjs");
		const echoArgs = path.join(tmp, "echo-args.mjs");
		try {
			await fsp.writeFile(
				echoClaude,
				`#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "control_request") {
    const sub = msg.request?.subtype;
    const response = sub === "get_settings"
      ? { applied: { effort: "high" } }
      : sub === "get_status"
        ? { sections: [{ title: "Session", rows: [{ label: "Session ID", value: "sess-c1" }] }] }
        : sub === "get_usage"
          ? { session: { model_usage: {} } }
          : { session_id: "sess-c1", model: "claude-sonnet-4-5" };
    console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response } }));
    return;
  }
  if (msg.type === "user") {
    const out = JSON.stringify(process.argv.slice(2));
    console.log(JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: out }] } }));
    console.log(JSON.stringify({ type: "result", subtype: "success", session_id: "sess-c1", result: out, is_error: false }));
  }
});
`,
				{ mode: 0o755 },
			);
			await fsp.writeFile(
				echoCodex,
				`#!/usr/bin/env node
import readline from "node:readline";
const state = { argv: process.argv.slice(2), resumeParams: null, settingsParams: null };
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") { console.log(JSON.stringify({ id: msg.id, result: { userAgent: "codex/0.172.0" } })); return; }
  if (msg.method === "thread/resume" || msg.method === "thread/start") {
    state.resumeParams = msg.params;
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "sess-x1" }, model: msg.params?.model } }));
    return;
  }
  if (msg.method === "thread/settings/update") {
    state.settingsParams = msg.params;
    console.log(JSON.stringify({ id: msg.id, result: {} }));
    console.log(JSON.stringify({ method: "thread/settings/updated", params: { threadId: "sess-x1", threadSettings: { effort: msg.params?.effort } } }));
    return;
  }
  if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "t1" } } }));
    console.log(JSON.stringify({ method: "turn/started", params: { threadId: "sess-x1", turn: { id: "t1" } } }));
    console.log(JSON.stringify({ method: "item/completed", params: { threadId: "sess-x1", turnId: "t1", item: { id: "m1", type: "agentMessage", text: JSON.stringify(state) } } }));
    console.log(JSON.stringify({ method: "turn/completed", params: { threadId: "sess-x1", turn: { id: "t1", status: "completed" } } }));
  }
});
`,
				{ mode: 0o755 },
			);
			await fsp.writeFile(
				echoArgs,
				`#!/usr/bin/env node
import readline from "node:readline";
if (process.argv.includes("--version")) {
  console.log("2.3.0");
  process.exit(0);
}
const state = { argv: process.argv.slice(2), resumeParams: null, modelOption: null };
let currentModel = "default";
let currentEffort = "medium";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, list: {} } } } }));
    return;
  }
  if (msg.method === "session/list") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessions: [{ sessionId: "sess-o1", cwd: process.cwd() }] } }));
    return;
  }
  if (msg.method === "session/resume" || msg.method === "session/new") {
    state.resumeParams = msg.params;
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "sess-o1",
        configOptions: [
          { id: "model", name: "Model", type: "select", currentValue: currentModel, options: [{ value: "default", name: "Default" }, { value: "gpt-4o", name: "gpt-4o" }] },
          { id: "thought_level", category: "thought_level", name: "Effort", type: "select", currentValue: currentEffort, options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }] },
        ],
      },
    }));
    return;
  }
  if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "model") {
      state.modelOption = msg.params;
      currentModel = msg.params.value;
    } else if (msg.params?.configId === "thought_level") {
      currentEffort = msg.params.value;
    }
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        configOptions: [
          { id: "model", name: "Model", type: "select", currentValue: currentModel, options: [{ value: currentModel, name: currentModel }] },
          { id: "thought_level", category: "thought_level", name: "Effort", type: "select", currentValue: currentEffort, options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }] },
        ],
      },
    }));
    return;
  }
  if (msg.method === "session/prompt") {
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-o1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(state) } } } }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
  }
});
`,
				{ mode: 0o755 },
			);
			const adapter = createDelegateAdapter(process.env);
			try {
				const claudeRes = await adapter.run({
					provider: "claude",
					prompt: "hi",
					cwd: tmp,
					model: "claude-sonnet-4-5",
					conversationId: "sess-c1",
					effort: "high",
					customSpec: { bin: echoClaude },
				});
				const claudeArgs = JSON.parse(claudeRes.finalText!) as string[];
				assert.equal(claudeArgs.includes("--conversation"), false);
				assert.equal(claudeArgs[claudeArgs.indexOf("--effort") + 1], "high");
				assert.ok(claudeArgs.includes("--resume=sess-c1"));
				assert.equal(claudeArgs[claudeArgs.indexOf("--model") + 1], "claude-sonnet-4-5");

				const codexRes = await adapter.run({
					provider: "codex",
					prompt: "hi",
					cwd: tmp,
					model: "o4-mini",
					conversationId: "sess-x1",
					effort: "high",
					customSpec: { bin: echoCodex },
				});
				const codexState = JSON.parse(codexRes.finalText!) as {
					argv: string[];
					resumeParams: { threadId?: string; model?: string; sandbox?: string };
					settingsParams: { threadId?: string; effort?: string } | null;
				};
				assert.equal(codexState.argv.includes("--conversation"), false);
				assert.equal(codexState.argv.includes("--effort"), false);
				assert.equal(codexState.argv[0], "app-server");
				assert.equal(codexState.resumeParams.threadId, "sess-x1");
				assert.equal(codexState.resumeParams.model, "o4-mini");
				assert.equal(codexState.settingsParams?.effort, "high");

				const ocRes = await adapter.run({
					provider: "opencode",
					prompt: "hi",
					cwd: tmp,
					model: "gpt-4o",
					conversationId: "sess-o1",
					effort: "low",
					customSpec: { bin: echoArgs },
				});
				const ocState = JSON.parse(ocRes.finalText!) as {
					argv: string[];
					resumeParams: { sessionId?: string };
					modelOption: { configId?: string; value?: string } | null;
				};
				assert.equal(ocState.argv.includes("--conversation"), false);
				assert.equal(ocState.argv.includes("--effort"), false);
				assert.deepEqual(ocState.argv, ["acp"]);
				assert.equal(ocState.resumeParams.sessionId, "sess-o1");
				assert.equal(ocState.modelOption?.value, "gpt-4o");
			} finally {
				await adapter.dispose();
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("P1-6: scoped delegateAuthEnv forwards explicit provider keys while stripping baseEnv secrets; buildProxyEnv sets proxy vars + NO_PROXY", async () => {
		// 1. sanitizeSandboxChildEnv scoped passthrough
		const baseEnv = {
			PATH: "/usr/bin",
			OPENAI_API_KEY: "host-secret-must-not-inherit",
			LEAF_ROOT_TOKEN_SECRET: "root-secret-must-not-inherit",
		};
		const sanitizedDefault = sanitizeSandboxChildEnv(baseEnv, { OPENAI_API_KEY: "explicit-key" });
		assert.equal(sanitizedDefault.OPENAI_API_KEY, undefined);

		const sanitizedDelegate = sanitizeSandboxChildEnv(
			baseEnv,
			{ OPENAI_API_KEY: "explicit-openai", LEAF_ROOT_TOKEN_SECRET: "still-blocked" },
			{ allowDelegateAuthEnv: true, delegateAuthEnv: { ANTHROPIC_API_KEY: "explicit-anth" } },
		);
		assert.equal(sanitizedDelegate.OPENAI_API_KEY, "explicit-openai");
		assert.equal(sanitizedDelegate.ANTHROPIC_API_KEY, "explicit-anth");
		assert.equal(sanitizedDelegate.LEAF_ROOT_TOKEN_SECRET, undefined);

		// 2. buildProxyEnv forwards HTTP_PROXY/HTTPS_PROXY/ALL_PROXY + NO_PROXY
		const proxyEnv = buildProxyEnv("http://127.0.0.1:8118", "127.0.0.1,localhost");
		assert.equal(proxyEnv.HTTP_PROXY, "http://127.0.0.1:8118");
		assert.equal(proxyEnv.HTTPS_PROXY, "http://127.0.0.1:8118");
		assert.equal(proxyEnv.ALL_PROXY, "http://127.0.0.1:8118");
		assert.equal(proxyEnv.NO_PROXY, "127.0.0.1,localhost");
	});

	it("P1-9: sandbox driver bounds retained stdout/stderr while streaming all chunks to callbacks", async () => {
		const tmp = await makeTempDir("leaf-w6-p19-");
		try {
			const driver = createSandboxDriver({ mode: "local" });
			let streamedBytes = 0;
			const res = await driver.exec({
				command: `node -e 'process.stdout.write("H" + "A".repeat(19998) + "T")'`,
				cwd: tmp,
				policy: { worktreeRoot: tmp, writeScope: ["."] },
				maxOutputBytes: 1024,
				onStdout: (chunk) => {
					streamedBytes += chunk.byteLength;
				},
			});
			assert.equal(res.exitCode, 0);
			assert.ok(Buffer.byteLength(res.stdout, "utf8") <= 1024 + 64);
			assert.ok(res.stdout.startsWith("H"));
			assert.ok(res.stdout.endsWith("T"));
			assert.match(res.stdout, /\.\.\.\[omitted \d+ bytes\]\.\.\./);
			assert.equal(streamedBytes, 20000);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("[B8]: provider 'claude' preserves WriteScopeViolationError and SandboxUnavailableError intact", async () => {
		const tmp = await makeTempDir("leaf-w6-i3645-b8-");
		const outside = await makeTempDir("leaf-w6-i3645-b8-out-");
		try {
			const adapter = createDelegateAdapter(process.env);
			const missingBwrapDriver = createSandboxDriver({
				mode: "strict",
				bwrapBin: "/nonexistent/leaf-bwrap-missing",
				seatbeltBin: "/nonexistent/leaf-seatbelt-missing",
			});
			const lightweightDriver = createSandboxDriver({ mode: "lightweight" });
			try {
				await assert.rejects(
					() =>
						adapter.run({
							provider: "claude",
							prompt: "hi",
							cwd: tmp,
							sandbox: { driver: missingBwrapDriver, policy: { worktreeRoot: tmp, writeScope: ["."] } },
							customSpec: { bin: process.execPath },
						}),
					(err: unknown) => err instanceof SandboxUnavailableError && err.code === "SANDBOX_UNAVAILABLE",
				);
				await assert.rejects(
					() =>
						adapter.run({
							provider: "claude",
							prompt: "hi",
							cwd: outside,
							sandbox: { driver: lightweightDriver, policy: { worktreeRoot: tmp, writeScope: ["."] } },
							customSpec: { bin: process.execPath },
						}),
					(err: unknown) => err instanceof WriteScopeViolationError && err.name === "WriteScopeViolationError",
				);
			} finally {
				await adapter.dispose();
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
			await fsp.rm(outside, { recursive: true, force: true });
		}
	});
});
