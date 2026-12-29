import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { IDLE_PSI_ENV } from "../../../scripts/run-tests.mjs";
import { buildCliProviderArgs, probeStandaloneBwrap } from "../../harness/src/index.ts";
import { KernelClient, KernelServer, openKernelDb, startKernel } from "../../kernel/src/index.ts";
import { BoundaryClient, type DelegateExecutionRequest, ReadOnlyLocalStore, runDelegateTurn } from "../../runner/src/index.ts";
import { createExecdClient } from "../src/client.ts";
import { createExecdDaemon } from "../src/daemon.ts";
import { readHostDevinCredentialsFile, resolveHostDevinCredentialsFile, resolvePreRegisteredPersistentHomeDir, seedSingleDevinCredentialsFile } from "../src/delegate/home-gc.ts";
import { buildPersistentDelegateKey } from "../src/delegate/persistent-pool.ts";
import { resolveDelegateSpec } from "../src/delegate/provider-registry.ts";
import { createDelegateAdapter, DELEGATE_PROVIDERS } from "../src/delegate/rpc-runner.ts";
import { buildBwrapArgs } from "../src/sandbox/bwrap.ts";
import { createSandboxDriver, LightweightSandboxDriver } from "../src/sandbox/driver.ts";
import { sanitizeSandboxChildEnv } from "../src/sandbox/env-sanitize.ts";
import { writeExecutable } from "./helpers/fake-cli.ts";
import { makeTempDir, makeTempDirAsync, rmTempDir } from "./helpers/tmp.ts";

// --- Consolidated phase2 execd codex claude tests ---
async function createCaptureServer<T>(): Promise<{ port: number; items: T[]; close: () => Promise<void> }> {
	const items: T[] = [];
	const server = net.createServer((sock) => {
		let buf = "";
		sock.on("data", (c) => { buf += c.toString("utf8"); });
		sock.on("end", () => {
			for (const line of buf.split("\n")) {
				if (line.trim()) items.push(JSON.parse(line) as T);
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const addr = server.address() as net.AddressInfo;
	return {
		port: addr.port,
		items,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

describe("execd native CLI provider spec & argument integration", () => {
	it("updates built-in codex & claude specs to stdin promptMode and renders codex custom args cleanly without --conversation/--effort", () => {
		const codexSpec = resolveDelegateSpec("codex", {});
		assert.equal(codexSpec.bin, "codex");
		assert.equal(codexSpec.promptMode, "stdin");
		assert.deepEqual(codexSpec.argsTemplate, ["exec", "--json", "--skip-git-repo-check", "-"]);

		const claudeSpec = resolveDelegateSpec("claude", {});
		assert.equal(claudeSpec.bin, "claude");
		assert.equal(claudeSpec.promptMode, "stdin");
		assert.equal(claudeSpec.effortFlag, "--effort");
		assert.deepEqual(claudeSpec.argsTemplate, ["-p", "--output-format", "stream-json", "--verbose"]);

		const customCodex = resolveDelegateSpec("codex", {
			LEAF_DELEGATE_CODEX_ARGS: '["exec","--json","--profile","fast","-"]',
		});
		const effective = buildCliProviderArgs(
			customCodex,
			{
				prompt: "inspect repo",
				cwd: process.cwd(),
				model: "gpt-6.3-astra",
				conversationId: "thr-42",
				effort: "max",
				sandboxMode: "read_only",
			},
		);
		assert.equal(effective[0], "exec");
		assert.equal(effective.includes("--conversation"), false);
		assert.equal(effective.includes("--effort"), false);
		const resumeIdx = effective.indexOf("resume");
		assert.ok(resumeIdx > 0, "resume subcommand must be present");
		assert.ok(effective.indexOf("--profile") < resumeIdx, "--profile must precede resume");
		assert.ok(effective.indexOf("--sandbox") < resumeIdx, "--sandbox must precede resume");
		assert.ok(effective.indexOf("--model") < resumeIdx, "--model must precede resume");
		assert.equal(effective[effective.indexOf("--sandbox") + 1], "read-only");
		assert.ok(effective.includes('approval_policy="never"'));
		assert.equal(effective[effective.indexOf("--model") + 1], "gpt-6.3-astra");
		assert.ok(effective.includes('model_reasoning_effort="max"'));
		assert.equal(effective[effective.length - 3], "resume");
		assert.equal(effective[effective.length - 2], "thr-42");
		assert.equal(effective[effective.length - 1], "-");
	});

	it("runs native OarCodexDriver through DelegateAdapter with JSON-RPC prompt, CODEX_HOME isolation, read_only sandbox, resume, and subset usage", async () => {
		const tmp = await makeTempDir("leaf-execd-codex-");
		const mockCodex = path.join(tmp, "mock-codex.mjs");
		const capture = await createCaptureServer<{
			argv: string[];
			stdin: string;
			startParams: { model?: string; config?: { model_reasoning_effort?: string } };
			home: string;
			codexHome: string;
			roWriteErr: string | null;
		}>();
		try {
			await fsp.writeFile(
				mockCodex,
				`#!/usr/bin/env node
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
let startParams = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: { userAgent: "codex/0.172.0" } }));
    return;
  }
  if (msg.method === "thread/start") {
    startParams = msg.params;
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thr-execd-1" }, model: msg.params?.model, reasoningEffort: msg.params?.config?.model_reasoning_effort ?? null } }));
    return;
  }
  if (msg.method === "turn/start") {
    const promptText = msg.params?.input?.[0]?.text ?? "";
    let roWriteErr = null;
    try { fs.writeFileSync(path.join(process.cwd(), "escape.txt"), "nope"); } catch (e) { roWriteErr = e?.code ?? String(e); }
    const sock = net.connect(${capture.port}, "127.0.0.1", () => {
      sock.end(JSON.stringify({
        argv: process.argv.slice(2),
        stdin: promptText,
        startParams,
        home: process.env.HOME,
        codexHome: process.env.CODEX_HOME,
        roWriteErr,
      }) + "\\n");
    });
    sock.on("error", () => {});
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "t1" } } }));
    console.log(JSON.stringify({ method: "turn/started", params: { threadId: "thr-execd-1", turn: { id: "t1" } } }));
    console.log(JSON.stringify({ method: "item/started", params: { threadId: "thr-execd-1", item: { id: "cmd1", type: "commandExecution", command: "git status" } } }));
    console.log(JSON.stringify({ method: "item/completed", params: { threadId: "thr-execd-1", item: { id: "cmd1", type: "commandExecution", command: "git status", aggregatedOutput: "clean\\n", exitCode: 0 } } }));
    console.log(JSON.stringify({ method: "item/agentMessage/delta", params: { threadId: "thr-execd-1", turnId: "t1", itemId: "m1", delta: "All " } }));
    console.log(JSON.stringify({ method: "item/agentMessage/delta", params: { threadId: "thr-execd-1", turnId: "t1", itemId: "m1", delta: "clean" } }));
    console.log(JSON.stringify({ method: "item/completed", params: { threadId: "thr-execd-1", turnId: "t1", item: { id: "m1", type: "agentMessage", text: "All clean" } } }));
    console.log(JSON.stringify({ method: "thread/tokenUsage/updated", params: { threadId: "thr-execd-1", turnId: "t1", tokenUsage: { total: { inputTokens: 90000, cachedInputTokens: 85000, outputTokens: 300 }, last: { totalTokens: 90000 }, modelContextWindow: 200000 } } }));
    console.log(JSON.stringify({ method: "turn/completed", params: { threadId: "thr-execd-1", turn: { id: "t1", status: "completed" } } }));
  }
});
`,
				{ mode: 0o755 },
			);

			const adapter = createDelegateAdapter({
				...process.env,
				CODEX_HOME: "/host/leaked-codex-home",
				LEAF_DELEGATE_CODEX_BIN: mockCodex,
			});
			try {
				const sandbox = createSandboxDriver({ mode: "lightweight" });
				const res = await adapter.run({
					provider: "codex",
					prompt: "check git status",
					cwd: tmp,
					model: "gpt-6.3-astra",
					effort: "max",
					sandboxMode: "read_only",
					ephemeralHome: true,
					sandbox: { driver: sandbox, policy: { worktreeRoot: tmp, writeScope: [] } },
				});

				assert.equal(res.exitCode, 0);
				assert.equal(res.finalText, "All clean");
				assert.equal(res.conversationId, "thr-execd-1");
				assert.equal(res.usage?.inputTokens, 90_000);
				assert.equal(res.usage?.cacheReadTokens, 85_000);
				assert.equal(res.usage?.contextTokens, 90_000, "cached_input_tokens must NOT 2x double-count contextTokens");
				assert.equal(res.usage?.totalTokens, 90_300);
				assert.ok(res.events.some((e) => e.type === "tool_use" && e.name === "commandExecution"));
				assert.ok(res.events.some((e) => e.type === "tool_result" && e.name === "commandExecution" && e.isError === false));

				const cap = capture.items[0]!;
				assert.ok(cap, "Expected capture payload from mockCodex");
				assert.equal(cap.stdin, "check git status");
				assert.equal(cap.argv[0], "app-server");
				if (process.platform === "linux") {
					assert.equal(cap.roWriteErr, "EROFS", "Linux bwrap read_only must block writes to cwd");
				} else {
					assert.ok(cap.argv.includes('sandbox_mode="read-only"'));
				}
				assert.equal(cap.startParams?.model, "gpt-6.3-astra");
				assert.equal(cap.startParams?.config?.model_reasoning_effort, "max");
				assert.equal(cap.codexHome, path.join(cap.home, ".codex"));
				assert.notEqual(cap.codexHome, "/host/leaked-codex-home");
				assert.deepEqual(res.args, cap.argv);
			} finally {
				await adapter.dispose();
			}
		} finally {
			await capture.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("runs native OarClaudeDriver through DelegateAdapter with CLAUDE_CONFIG_DIR isolation, fail-closed read_only, and non-doubled step+turn_total usage", async () => {
		const tmp = await makeTempDir("leaf-execd-claude-");
		const mockClaude = path.join(tmp, "mock-claude.mjs");
		const capture = await createCaptureServer<{
			argv: string[];
			stdin: string;
			home: string;
			claudeConfigDir: string;
			roWriteErr: string | null;
		}>();
		try {
			await fsp.writeFile(
				mockClaude,
				`#!/usr/bin/env node
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
const args = process.argv.slice(2);
const sidArg = args.find((a) => a.startsWith("--session-id=") || a.startsWith("--resume="));
const sid = sidArg ? sidArg.slice(sidArg.indexOf("=") + 1) : "claude-execd-1";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "control_request") {
    const sub = msg.request?.subtype;
    const response = sub === "get_settings"
      ? { applied: { effort: "max" } }
      : sub === "get_status"
        ? { sections: [{ title: "Session", rows: [{ label: "Session ID", value: sid }] }] }
        : { session_id: sid, model: "claude-opus-4-6" };
    console.log(JSON.stringify({
      type: "control_response",
      response: { subtype: "success", request_id: msg.request_id, response },
    }));
    return;
  }
  if (msg.type === "user") {
    const c = msg.message?.content;
    const promptText = typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => b?.text ?? "").join("") : "";
    let roWriteErr = null;
    try { fs.writeFileSync(path.join(process.cwd(), "escape.txt"), "nope"); } catch (e) { roWriteErr = e?.code ?? String(e); }
    const sock = net.connect(${capture.port}, "127.0.0.1", () => {
      sock.end(JSON.stringify({
        argv: args,
        stdin: promptText,
        home: process.env.HOME,
        claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
        roWriteErr,
      }) + "\\n");
    });
    sock.on("error", () => {});
    console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sid }));
    console.log(JSON.stringify({
      type: "assistant",
      message: {
        id: "m1",
        content: [{ type: "text", text: "Step 1" }],
        usage: { input_tokens: 1000, cache_read_input_tokens: 4000, cache_creation_input_tokens: 100, output_tokens: 50 },
      },
    }));
    console.log(JSON.stringify({
      type: "assistant",
      message: {
        id: "m2",
        content: [{ type: "text", text: " Step 2" }],
        usage: { input_tokens: 1200, cache_read_input_tokens: 5000, cache_creation_input_tokens: 0, output_tokens: 80 },
      },
    }));
    console.log(JSON.stringify({
      type: "result",
      subtype: "success",
      session_id: sid,
      result: "Step 1 Step 2",
      is_error: false,
      total_cost_usd: 0.25,
      usage: { input_tokens: 2200, cache_read_input_tokens: 9000, cache_creation_input_tokens: 100, output_tokens: 130 },
    }));
  }
});
`,
				{ mode: 0o755 },
			);

			const adapter = createDelegateAdapter({
				...process.env,
				CLAUDE_CONFIG_DIR: "/host/leaked-claude-dir",
				LEAF_DELEGATE_CLAUDE_BIN: mockClaude,
			});
			try {
				const res = await adapter.run({
					provider: "claude",
					prompt: "audit code",
					cwd: tmp,
					model: "claude-opus-4-6",
					effort: "max",
					sandboxMode: "read_only",
					ephemeralHome: true,
				});

				assert.equal(res.exitCode, 0);
				assert.equal(res.finalText, "Step 1 Step 2");
				assert.ok(res.conversationId && res.conversationId.length > 0);
				// OAR cumulative TokenTotals: input = 2200 + 9000 + 100 = 11300, output = 130, total = 11430 (zero double-count!)
				assert.equal(res.usage?.inputTokens, 11_300);
				assert.equal(res.usage?.cacheReadTokens, 9_000);
				assert.equal(res.usage?.cacheWriteTokens, 100);
				assert.equal(res.usage?.outputTokens, 130);
				assert.equal(res.usage?.totalTokens, 11_430);
				assert.equal(res.usage?.contextTokens, 6_200, "contextTokens must reflect latest step context window (1200 + 5000)");
				assert.equal(res.usage?.costUsd, 0.25);

				const cap = capture.items[0]!;
				assert.ok(cap, "Expected capture payload from mockClaude");
				assert.equal(cap.stdin, "audit code");
				assert.equal(cap.argv[cap.argv.indexOf("--permission-mode") + 1], "dontAsk");
				assert.ok(cap.argv.includes("Bash(ctx post *)"));
				assert.ok(cap.argv.includes("--disallowed-tools"));
				assert.ok(cap.argv.includes("Edit") && cap.argv.includes("Write") && cap.argv.includes("NotebookEdit"));
				assert.equal(cap.argv.includes("bypassPermissions"), false);
				assert.equal(cap.argv.includes("--dangerously-skip-permissions"), false);
				assert.equal(cap.argv[cap.argv.indexOf("--effort") + 1], "max");
				if (probeStandaloneBwrap().available) {
					assert.equal(cap.roWriteErr, "EROFS");
				}
				assert.equal(cap.claudeConfigDir, path.join(cap.home, ".claude"));
				assert.notEqual(cap.claudeConfigDir, "/host/leaked-claude-dir");
				assert.deepEqual(res.args, cap.argv);

				// Exercise the full adapter -> bridge -> upstream OAR -> CLI argv path.
				const cwd = path.join(tmp, "worker");
				const skill = path.join(tmp, "skills", "issue");
				const output = path.join(tmp, "deliverables", "I4721");
				for (const dir of [cwd, skill, output]) await fsp.mkdir(dir, { recursive: true });
				const writable = await adapter.run({
					provider: "claude", prompt: "write report", cwd, sandboxMode: "workspace_write",
					ephemeralHome: true,
					sandbox: {
						driver: createSandboxDriver({ mode: "lightweight" }),
						policy: { worktreeRoot: cwd, writeScope: ["."], roBinds: [skill], rwBinds: [output] },
					},
				});
				assert.equal(writable.exitCode, 0, writable.error);
				const args = capture.items[1]!.argv;
				// acceptEdits grants write access to --add-dir, so skills must only get a Read rule.
				assert.deepEqual(args.filter((_, i) => args[i - 1] === "--add-dir"), [fs.realpathSync(output)]);
				const skillPath = fs.realpathSync(skill).split(path.sep).join("/").replace(/^([a-z]):\//i, "/$1/");
				assert.ok(args.includes(`Read(/${skillPath}/**)`), JSON.stringify(args));
				assert.ok(!args.includes(fs.realpathSync(skill)));
				assert.ok(args.includes("acceptEdits") && args.includes("--allowedTools"));
				assert.ok(args.includes("Bash(ctx *)") && args.includes("Bash(git commit *)") && args.includes("Bash(npm test *)"));
				assert.ok(!args.includes("--dangerously-skip-permissions"));
			} finally {
				await adapter.dispose();
			}
		} finally {
			await capture.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("dispatches custom-args codex overrides to parseCodexStreamLine instead of parseAgyStreamLine", async () => {
		const tmp = await makeTempDir("leaf-execd-codex-custom-");
		const mockCodex = path.join(tmp, "mock-codex-custom.mjs");
		try {
			await fsp.writeFile(
				mockCodex,
				`#!/usr/bin/env node
console.log(JSON.stringify({ type: "thread.started", thread_id: "thr-custom-9" }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "custom codex ok" } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 5000, cached_input_tokens: 4000, output_tokens: 100 } }));
`,
				{ mode: 0o755 },
			);
			const adapter = createDelegateAdapter({
				...process.env,
				LEAF_DELEGATE_CODEX_BIN: mockCodex,
				LEAF_DELEGATE_CODEX_ARGS: '["exec","--json","--profile","custom","-"]',
			});
			const res = await adapter.run({
				provider: "codex",
				prompt: "run custom",
				cwd: tmp,
				conversationId: "thr-prev",
			});
			assert.equal(res.exitCode, 0);
			assert.equal(res.conversationId, "thr-custom-9");
			assert.equal(res.finalText, "custom codex ok");
			assert.equal(res.usage?.contextTokens, 5_000);
			assert.equal(res.usage?.totalTokens, 5_100);
			assert.ok(res.args.indexOf("--sandbox") < res.args.indexOf("resume"));
			assert.ok(res.args.indexOf("--profile") < res.args.indexOf("resume"));
			assert.equal(res.args[res.args.length - 3], "resume");
			assert.equal(res.args[res.args.length - 2], "thr-prev");
			assert.equal(res.args[res.args.length - 1], "-");
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("P0-2 & P2-1 & P2-2: allowlists CODEX_HOME/CLAUDE_CONFIG_DIR in sandbox env sanitization, clamps custom Claude args in read_only/plan, and strips bare model aliases", () => {
		const sanitized = sanitizeSandboxChildEnv({
			PATH: "/usr/bin",
			CODEX_HOME: "/isolated/.codex",
			CLAUDE_CONFIG_DIR: "/isolated/.claude",
			LEAF_ROOT_TOKEN_SECRET: "top-secret",
		});
		assert.equal(sanitized.CODEX_HOME, "/isolated/.codex");
		assert.equal(sanitized.CLAUDE_CONFIG_DIR, "/isolated/.claude");
		assert.equal(sanitized.LEAF_ROOT_TOKEN_SECRET, undefined);

		const customClaude = resolveDelegateSpec("claude", {}, {
			promptMode: "arg",
			argsTemplate: ["--output-format", "stream-json", "--dangerously-skip-permissions", "--permission-mode", "bypassPermissions", "-p", "{{prompt}}"],
		});
		const roArgs = buildCliProviderArgs(
			customClaude,
			{
				prompt: "review patch",
				cwd: process.cwd(),
				model: "claude",
				sandboxMode: "read_only",
			},
		);
		assert.equal(roArgs.includes("--dangerously-skip-permissions"), false);
		assert.equal(roArgs.includes("bypassPermissions"), false);
		assert.equal(roArgs.includes("--model"), false, "bare alias 'claude' must not emit --model claude");
		assert.equal(roArgs[roArgs.indexOf("--permission-mode") + 1], "plan");
		assert.equal(roArgs[roArgs.indexOf("--disallowedTools") + 1], "Edit,Write,NotebookEdit");
		assert.deepEqual(roArgs.slice(-2), ["-p", "review patch"]);

		const customCodex = resolveDelegateSpec("codex", {});
		const bareCodexArgs = buildCliProviderArgs(
			customCodex,
			{ prompt: "hi", cwd: process.cwd(), model: "codex-exec" },
		);
		assert.equal(bareCodexArgs.includes("--model"), false, "bare alias 'codex-exec' must not emit --model codex-exec");
	});
});

// --- Consolidated codex 0179 delegate tests ---
function collectMaskedTmpfsTargets(args: readonly string[]): Set<string> {
  const masked = new Set<string>();
  for (let i = 0; i + 3 < args.length; i += 1) {
    if (args[i] === '--perms' && args[i + 1] === '0000' && args[i + 2] === '--tmpfs') {
      masked.add(args[i + 3]!);
    }
  }
  return masked;
}

function collectWritableBindTargets(args: readonly string[]): Set<string> {
  const bound = new Set<string>();
  for (let i = 0; i + 2 < args.length; i += 1) {
    if (args[i] === '--bind') {
      bound.add(args[i + 2]!);
    }
  }
  return bound;
}

describe('Codex 0.179.0 execd delegate args, CODEX_API_KEY isolation & bwrap home masking', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('builds Codex 0.179.0 compliant exec/resume args for codex/gpt-6.3-astra without --approval-policy', () => {
    const spec = resolveDelegateSpec('codex', {});
    const freshArgs = buildCliProviderArgs(
      spec,
      {
        prompt: 'audit',
        cwd: '/tmp',
        model: 'codex/gpt-6.3-astra',
        effort: 'high',
        sandboxMode: 'full_access',
      },
    );
    assert.deepEqual(freshArgs, [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--sandbox',
      'danger-full-access',
      '-c',
      'approval_policy="never"',
      '--model',
      'gpt-6.3-astra',
      '-c',
      'model_reasoning_effort="high"',
      '-',
    ]);
    assert.equal(freshArgs.includes('--approval-policy'), false);

    const resumeArgs = buildCliProviderArgs(
      spec,
      {
        prompt: 'continue',
        cwd: '/tmp',
        model: 'oar-codex/gpt-6.2-sol',
        effort: 'max',
        sandboxMode: 'full_access',
        conversationId: '019a0000-0000-7000-8000-000000000002',
      },
    );
    assert.deepEqual(resumeArgs, [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--sandbox',
      'danger-full-access',
      '-c',
      'approval_policy="never"',
      '--model',
      'gpt-6.2-sol',
      '-c',
      'model_reasoning_effort="max"',
      'resume',
      '019a0000-0000-7000-8000-000000000002',
      '-',
    ]);
  });

  it('scrubs ambient host CODEX_API_KEY while permitting explicit delegateAuthEnv.CODEX_API_KEY', () => {
    const scrubbedEnv = sanitizeSandboxChildEnv(
      { PATH: '/usr/bin', CODEX_API_KEY: 'sk-host-leak' },
      {},
    );
    assert.equal(scrubbedEnv.CODEX_API_KEY, undefined);

    const forwardedEnv = sanitizeSandboxChildEnv(
      { PATH: '/usr/bin', CODEX_API_KEY: 'sk-host-leak' },
      {},
      { allowDelegateAuthEnv: true, delegateAuthEnv: { CODEX_API_KEY: 'sk-explicit-slot-key' } },
    );
    assert.equal(forwardedEnv.CODEX_API_KEY, 'sk-explicit-slot-key');
  });

  it('P1-2: bwrap masks sibling ephemeral/delegate/harness/agy homes under LEAF_DATA_DIR & LEAF_EPHEMERAL_HOME_ROOT while preserving active worker home', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-bwrap-codex-homes-'));
    tempDirs.push(tmp);
    const worktreeRoot = path.join(tmp, 'wt');
    const dataDir = path.join(tmp, 'leaf-data');
    const ephRoot = path.join(dataDir, 'ephemeral-homes');
    const ownEphHome = path.join(ephRoot, 'leaf-wh-worker-1');
    const siblingEphHome = path.join(ephRoot, 'leaf-wh-worker-2');
    const delHomesDir = path.join(dataDir, 'delegate-homes');
    const siblingDelHome = path.join(delHomesDir, 'codex-1', 'del-other');
    const harnessHomesDir = path.join(dataDir, 'harness-homes');
    const siblingHarnessHome = path.join(harnessHomesDir, 'codex', 'actor-other');
    const agyHomesDir = path.join(dataDir, 'agy-homes');
    const siblingAgyHome = path.join(agyHomesDir, 'slot-1', 'root');
    const explicitEphRoot = path.join(tmp, 'explicit-ephemeral-root');
    const explicitAgyHomes = path.join(tmp, 'explicit-agy-homes');

    for (const dir of [
      worktreeRoot,
      path.join(ownEphHome, '.codex'),
      path.join(siblingEphHome, '.codex'),
      path.join(siblingDelHome, '.codex'),
      path.join(siblingHarnessHome, '.codex'),
      path.join(siblingAgyHome, '.gemini'),
      path.join(explicitEphRoot, 'leaf-wh-sibling'),
      path.join(explicitAgyHomes, 'slot-x'),
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const spec = buildBwrapArgs({
      bwrapBin: 'bwrap',
      command: '/usr/bin/env',
      args: [],
      cwd: worktreeRoot,
      policy: {
        worktreeRoot,
        writeScope: ['**'],
      },
      env: { PATH: '/usr/bin:/bin', HOME: ownEphHome, CODEX_HOME: path.join(ownEphHome, '.codex') },
      hostEnv: {
        HOME: path.join(tmp, 'host-home'),
        LEAF_DATA_DIR: dataDir,
        LEAF_EPHEMERAL_HOME_ROOT: explicitEphRoot,
        LEAF_AGY_HOMES_DIR: explicitAgyHomes,
      },
      extraWritablePaths: [ownEphHome],
    });

    const realOwnEph = fs.realpathSync(ownEphHome);
    const realSiblingEph = fs.realpathSync(siblingEphHome);
    const realDelHomes = fs.realpathSync(delHomesDir);
    const realHarnessHomes = fs.realpathSync(harnessHomesDir);
    const realAgyHomes = fs.realpathSync(agyHomesDir);
    const realExplicitEph = fs.realpathSync(explicitEphRoot);
    const realExplicitAgy = fs.realpathSync(explicitAgyHomes);

    const bound = collectWritableBindTargets(spec.args);
    const masked = collectMaskedTmpfsTargets(spec.args);

    assert.equal(bound.has(realOwnEph), true, `expected active worker home bound writable: ${realOwnEph}`);
    assert.equal(masked.has(realOwnEph), false, `active worker home must NOT be masked: ${realOwnEph}`);
    assert.equal(masked.has(realSiblingEph), true, `expected sibling ephemeral home masked: ${realSiblingEph}`);
    assert.equal(masked.has(realDelHomes), true, `expected <LEAF_DATA_DIR>/delegate-homes masked: ${realDelHomes}`);
    assert.equal(masked.has(realHarnessHomes), true, `expected <LEAF_DATA_DIR>/harness-homes masked: ${realHarnessHomes}`);
    assert.equal(masked.has(realAgyHomes), true, `expected <LEAF_DATA_DIR>/agy-homes masked: ${realAgyHomes}`);
    assert.equal(masked.has(realExplicitEph), true, `expected LEAF_EPHEMERAL_HOME_ROOT masked: ${realExplicitEph}`);
    assert.equal(masked.has(realExplicitAgy), true, `expected LEAF_AGY_HOMES_DIR masked: ${realExplicitAgy}`);
  });

  it('LEAF_SANDBOX_MODE=lightweight never wraps worker in bwrap and forwards Codex native sandbox, goals, max/persistent effort & subagents', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3716-lw-codex-'));
    tempDirs.push(tmp);
    const wt = path.join(tmp, 'wt');
    fs.mkdirSync(wt, { recursive: true });

    // 1. buildCliProviderArgs sets explicit safe baseline (danger-full-access + approval_policy="never")
    //    and forwards goals/persistent/subagents; workspace_write + LEAF_CTX_PROXY_SOCK enables network_access=true
    const spec = resolveDelegateSpec('codex', {});
    const baselineArgs = buildCliProviderArgs(
      spec,
      {
        prompt: 'deep research',
        cwd: wt,
        model: 'codex/gpt-6.3-astra',
        effort: 'persistent',
        goals: true,
        subagents: true,
      },
    );
    assert.equal(baselineArgs[baselineArgs.indexOf('--sandbox') + 1], 'danger-full-access');
    assert.ok(baselineArgs.includes('approval_policy="never"'));
    assert.ok(baselineArgs.includes('model_reasoning_effort="persistent"'));
    assert.ok(baselineArgs.includes('features.goals=true'));
    assert.ok(baselineArgs.includes('--subagents'));

    const wsCtxArgs = buildCliProviderArgs(
      spec,
      {
        prompt: 'strict workspace write',
        cwd: wt,
        sandboxMode: 'workspace_write',
        env: { LEAF_CTX_PROXY_SOCK: '/tmp/leaf-cp-test/ctx.sock' },
      },
    );
    assert.equal(wsCtxArgs[wsCtxArgs.indexOf('--sandbox') + 1], 'workspace-write');
    assert.ok(wsCtxArgs.includes('approval_policy="never"'));
    assert.ok(wsCtxArgs.includes('sandbox_workspace_write.network_access=true'));

    const roCtxArgs = buildCliProviderArgs(
      spec,
      {
        prompt: 'strict read only',
        cwd: wt,
        sandboxMode: 'read_only',
        env: { LEAF_CTX_PROXY_SOCK: '/tmp/leaf-cp-test/ctx.sock' },
      },
    );
    assert.equal(roCtxArgs[roCtxArgs.indexOf('--sandbox') + 1], 'read-only');
    assert.ok(roCtxArgs.includes('approval_policy="never"'));
    assert.equal(roCtxArgs.some((a) => a.includes('network_access')), false);

    // 2. persistentPool key isolates goals & subagents
    const baseKey = buildPersistentDelegateKey({
      actorId: 'del-model-1',
      provider: 'codex',
      worktreeRoot: wt,
      sandboxMode: 'native',
      interactionMode: 'default',
      bin: 'codex',
    });
    assert.notEqual(baseKey, buildPersistentDelegateKey({
      actorId: 'del-model-1',
      provider: 'codex',
      worktreeRoot: wt,
      sandboxMode: 'native',
      interactionMode: 'default',
      bin: 'codex',
      goals: true,
    }));
    assert.notEqual(baseKey, buildPersistentDelegateKey({
      actorId: 'del-model-1',
      provider: 'codex',
      worktreeRoot: wt,
      sandboxMode: 'native',
      interactionMode: 'default',
      bin: 'codex',
      subagents: true,
    }));

    // 3. Real ExecdDaemon with LEAF_SANDBOX_MODE=lightweight + broken bwrapBin runs worker codex app-server cleanly
    const mockCodex = path.join(tmp, 'mock-codex-0179.mjs');
    fs.writeFileSync(
      mockCodex,
      `#!/usr/bin/env node
import readline from "node:readline";
const argv = process.argv.slice(2);
let startParams = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: { userAgent: "codex/0.179.0" } }));
    return;
  }
  if (msg.method === "config/read") {
    const goalsEnabled = argv.includes("features.goals=true");
    console.log(JSON.stringify({ id: msg.id, result: { config: { features: { goals: goalsEnabled } } } }));
    return;
  }
  if (msg.method === "thread/start") {
    startParams = msg.params;
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thr-0179-1" }, model: msg.params?.model ?? null, reasoningEffort: msg.params?.config?.model_reasoning_effort ?? null } }));
    return;
  }
  if (msg.method === "turn/start") {
    const payload = JSON.stringify({ argv, startParams, leakedKey: process.env.CODEX_API_KEY ?? null, kernelSock: process.env.LEAF_KERNEL_SOCK ?? null });
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "t1" } } }));
    console.log(JSON.stringify({ method: "turn/started", params: { threadId: "thr-0179-1", turn: { id: "t1" } } }));
    console.log(JSON.stringify({ method: "item/completed", params: { threadId: "thr-0179-1", item: { id: "m1", type: "agentMessage", text: payload } } }));
    console.log(JSON.stringify({ method: "turn/completed", params: { threadId: "thr-0179-1", turn: { id: "t1", status: "completed" } } }));
  }
});
`,
      { mode: 0o755 },
    );

    const sockPath = path.join(tmp, 'execd.sock');
    const daemon = createExecdDaemon({
      socketPath: sockPath,
      bwrapBin: '/nonexistent/bwrap-must-not-be-invoked',
      platform: 'linux',
      worktreeGc: false,
      env: {
        ...IDLE_PSI_ENV,
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        LEAF_SANDBOX_MODE: 'lightweight',
        LEAF_DELEGATE_CODEX_BIN: mockCodex,
        CODEX_API_KEY: 'sk-host-must-be-scrubbed',
      },
      log: () => {},
    });
    await daemon.start();
    const client = createExecdClient({ socketPath: sockPath });
    try {
      assert.equal(daemon.sandbox.mode, 'lightweight');
      assert.equal(daemon.workerSandbox.mode, 'lightweight');

      const res = await client.runDelegate({
        provider: 'codex',
        prompt: 'persistent research goal',
        worktreeRoot: wt,
        workDir: wt,
        actorId: 'del-model-lw-1',
        actorKind: 'worker',
        model: 'codex/gpt-6.3-astra',
        effort: 'max',
        goals: true,
        subagents: true,
        ephemeralHome: true,
      });
      assert.equal(res.exitCode, 0, res.stderr);
      const report = JSON.parse(res.finalText ?? res.text) as {
        argv: string[];
        startParams: { model?: string; approvalPolicy?: string; config?: { model_reasoning_effort?: string } };
        leakedKey: string | null;
        kernelSock: string | null;
      };
      assert.equal(report.argv[0], 'app-server');
      assert.equal(report.argv.some((a) => a.includes('sandbox_mode="danger-full-access"')), true, 'I3748 explicit safe baseline MUST pass sandbox_mode="danger-full-access" (never unguarded inherit)');
      assert.equal(report.argv.includes('features.goals=true'), true, 'must pass features.goals=true via @botiverse/oar');
      assert.equal(report.argv.includes('--enable') && report.argv.includes('multi_agent_v2'), true, 'must enable multi_agent_v2 for subagents');
      assert.equal(report.startParams.model, 'gpt-6.3-astra');
      assert.equal(report.startParams.config?.model_reasoning_effort, 'max');
      assert.equal(report.startParams.approvalPolicy, 'never', 'I3748 explicit safe baseline MUST pass approvalPolicy:"never" so clean CODEX_HOME never drops into on-request/decline');
      assert.equal(report.leakedKey, null, 'ambient host CODEX_API_KEY must stay scrubbed');
      assert.equal(report.kernelSock, null, 'LEAF_KERNEL_SOCK must stay stripped');
    } finally {
      await client.close();
      await daemon.close();
    }

    // 4. PersistentDelegateSessionPool proactively evicts superseded idle (actorId, provider) sessions
    //    BEFORE cold open (preventing self-contention on Codex thread-writer-locks/<tid>.lock) and
    //    returns structured exitCode:1 on persistent session_in_use instead of crashing RPC.
    const contentionMock = path.join(tmp, 'mock-codex-contention.mjs');
    const lockFile = path.join(tmp, 'writer.lock');
    fs.writeFileSync(
      contentionMock,
      `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const lockPath = ${JSON.stringify(lockFile)};
let ownsLock = false;
const release = () => {
  if (ownsLock) {
    ownsLock = false;
    try { fs.rmSync(lockPath, { force: true }); } catch {}
  }
};
process.on("SIGTERM", () => { release(); process.exit(0); });
process.on("SIGINT", () => { release(); process.exit(0); });
process.on("exit", release);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: { userAgent: "codex/0.179.0" } }));
    return;
  }
  if (msg.method === "thread/start") {
    fs.writeFileSync(lockPath, String(process.pid));
    ownsLock = true;
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thr-lock-1" }, reasoningEffort: msg.params?.config?.model_reasoning_effort ?? null } }));
    return;
  }
  if (msg.method === "thread/resume") {
    if (fs.existsSync(lockPath)) {
      console.log(JSON.stringify({ id: msg.id, error: { code: -32600, message: "thread " + msg.params.threadId + " already has an active writer" } }));
      return;
    }
    fs.writeFileSync(lockPath, String(process.pid));
    ownsLock = true;
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: msg.params.threadId }, reasoningEffort: "medium" } }));
    return;
  }
  if (msg.method === "thread/settings/update") {
    console.log(JSON.stringify({ method: "thread/settings/updated", params: { threadId: msg.params?.threadId, reasoningEffort: msg.params?.effort ?? null, settings: { reasoningEffort: msg.params?.effort ?? null } } }));
    console.log(JSON.stringify({ id: msg.id, result: { reasoningEffort: msg.params?.effort ?? null } }));
    return;
  }
  if (msg.method === "turn/start") {
    const tid = msg.params.threadId;
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "t1" } } }));
    console.log(JSON.stringify({ method: "turn/started", params: { threadId: tid, turn: { id: "t1" } } }));
    console.log(JSON.stringify({ method: "item/completed", params: { threadId: tid, item: { id: "m1", type: "agentMessage", text: "resumed:" + tid } } }));
    console.log(JSON.stringify({ method: "turn/completed", params: { threadId: tid, turn: { id: "t1", status: "completed" } } }));
  }
});
`,
      { mode: 0o755 },
    );

    const adapter = createDelegateAdapter({
      PATH: process.env.PATH,
      HOME: tmp,
      LEAF_DELEGATE_CODEX_BIN: contentionMock,
      LEAF_SESSION_IN_USE_RETRY_DELAY_MS: '10',
    });
    try {
      // Turn 1 retains warm process holding writer.lock (subagents: false)
      const t1 = await adapter.run({
        provider: 'codex',
        prompt: 'turn 1',
        cwd: wt,
        actorId: 'del-model-lock-1',
        subagents: false,
        sandboxMode: 'full_access',
      });
      assert.equal(t1.exitCode, 0, t1.stderr);
      assert.equal(t1.conversationId, 'thr-lock-1');
      assert.equal(fs.existsSync(lockFile), true, 'retained warm codex app-server holds writer.lock');

      // Turn 2 changes subagents -> cache key miss -> MUST proactively evict Turn 1 idle process
      // BEFORE opening Turn 2 so thread/resume succeeds with zero lock contention!
      const t2 = await adapter.run({
        provider: 'codex',
        prompt: 'turn 2',
        cwd: wt,
        actorId: 'del-model-lock-1',
        subagents: true,
        sandboxMode: 'full_access',
        conversationId: 'thr-lock-1',
      });
      assert.equal(t2.exitCode, 0, `expected proactive idle eviction before resume, got stderr=${t2.stderr}`);
      assert.equal(t2.conversationId, 'thr-lock-1');
      assert.match(t2.text, /resumed:thr-lock-1/);

      // Foreign/external lock held across retry -> returns clean exitCode:1 with session_in_use message (not unhandled RPC crash)
      await adapter.closeSession('del-model-lock-1');
      fs.writeFileSync(lockFile, '999999');
      try {
        const t3 = await adapter.run({
          provider: 'codex',
          prompt: 'turn 3 foreign lock',
          cwd: wt,
          actorId: 'del-model-lock-1',
          subagents: true,
          sandboxMode: 'full_access',
          conversationId: 'thr-lock-1',
        });
        assert.equal(t3.exitCode, 1);
        assert.match(`${t3.error ?? ''} ${t3.stderr}`, /already has an active writer/i);
      } finally {
        fs.rmSync(lockFile, { force: true });
      }
    } finally {
      await adapter.dispose();
    }
  });

  it('ExecdDaemon runDelegate forwards LEAF_CODEX_DISABLE_WORKSPACE_NETWORK=1 through runtimeEnv & sanitizeSandboxChildEnv to suppress sandbox_workspace_write.network_access=true', async () => {
    const tmp = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'wsnet-'));
    tempDirs.push(tmp);
    const wt = path.join(tmp, 'wt');
    fs.mkdirSync(wt, { recursive: true });

    const mockCodex = path.join(tmp, 'mock-codex-wsnet.mjs');
    fs.writeFileSync(
      mockCodex,
      `#!/usr/bin/env node
import readline from "node:readline";
const argv = process.argv.slice(2);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: { userAgent: "codex/0.179.0" } }));
    return;
  }
  if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thr-wsnet-1" } } }));
    return;
  }
  if (msg.method === "turn/start") {
    const payload = JSON.stringify({
      argv,
      disableWsNet: process.env.LEAF_CODEX_DISABLE_WORKSPACE_NETWORK ?? null,
      ctxProxySock: process.env.LEAF_CTX_PROXY_SOCK ?? null,
    });
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "t1" } } }));
    console.log(JSON.stringify({ method: "turn/started", params: { threadId: "thr-wsnet-1", turn: { id: "t1" } } }));
    console.log(JSON.stringify({ method: "item/completed", params: { threadId: "thr-wsnet-1", item: { id: "m1", type: "agentMessage", text: payload } } }));
    console.log(JSON.stringify({ method: "turn/completed", params: { threadId: "thr-wsnet-1", turn: { id: "t1", status: "completed" } } }));
  }
});
`,
      { mode: 0o755 },
    );

    const sockPath = path.join(tmp, 'execd.sock');
    const proxyDir = path.join(tmp, 'proxy');
    fs.mkdirSync(proxyDir, { mode: 0o700 });
    const fakeCtxSock = path.join(proxyDir, 'leaf-ctx-proxy-1-0123456789abcdef.sock');
    const proxyServer = net.createServer();
    await new Promise<void>((resolve, reject) => {
      proxyServer.once('error', reject);
      proxyServer.listen(fakeCtxSock, () => resolve());
    });
    const canonicalCtxSock = path.join(fs.realpathSync(proxyDir), path.basename(fakeCtxSock));
    const daemon = createExecdDaemon({
      socketPath: sockPath,
      bwrapBin: '/nonexistent/bwrap-must-not-be-invoked',
      platform: 'linux',
      worktreeGc: false,
      env: {
        ...IDLE_PSI_ENV,
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        LEAF_SANDBOX_MODE: 'lightweight',
        LEAF_CTX_PROXY_DIR: proxyDir,
        LEAF_DELEGATE_CODEX_BIN: mockCodex,
      },
      log: () => {},
    });
    await daemon.start();
    const client = createExecdClient({ socketPath: sockPath });
    try {
      // Case 1: Omitting LEAF_CODEX_DISABLE_WORKSPACE_NETWORK with workspace_write + LEAF_CTX_PROXY_SOCK appends network_access=true
      const resEnabled = await client.runDelegate({
        provider: 'codex',
        prompt: 'workspace_write default',
        worktreeRoot: wt,
        workDir: wt,
        actorId: 'del-model-wsnet-on',
        actorKind: 'worker',
        sandboxMode: 'workspace_write',
        ephemeralHome: true,
        runtimeEnv: {
          LEAF_CTX_PROXY_SOCK: fakeCtxSock,
        },
      });
      assert.equal(resEnabled.exitCode, 0, resEnabled.stderr);
      const reportOn = JSON.parse(resEnabled.finalText ?? resEnabled.text) as {
        argv: string[];
        disableWsNet: string | null;
        ctxProxySock: string | null;
      };
      assert.equal(reportOn.ctxProxySock, canonicalCtxSock);
      assert.equal(reportOn.disableWsNet, null);
      assert.equal(reportOn.argv.some((a) => a.includes('sandbox_mode="workspace-write"')), true);
      assert.equal(
        reportOn.argv.includes('sandbox_workspace_write.network_access=true'),
        true,
        'omitting LEAF_CODEX_DISABLE_WORKSPACE_NETWORK must append sandbox_workspace_write.network_access=true',
      );

      // Case 2: Setting LEAF_CODEX_DISABLE_WORKSPACE_NETWORK=1 in runtimeEnv suppresses sandbox_workspace_write.network_access=true
      const resDisabled = await client.runDelegate({
        provider: 'codex',
        prompt: 'workspace_write network disabled',
        worktreeRoot: wt,
        workDir: wt,
        actorId: 'del-model-wsnet-off',
        actorKind: 'worker',
        sandboxMode: 'workspace_write',
        ephemeralHome: true,
        runtimeEnv: {
          LEAF_CTX_PROXY_SOCK: fakeCtxSock,
          LEAF_CODEX_DISABLE_WORKSPACE_NETWORK: '1',
        },
      });
      assert.equal(resDisabled.exitCode, 0, resDisabled.stderr);
      const reportOff = JSON.parse(resDisabled.finalText ?? resDisabled.text) as {
        argv: string[];
        disableWsNet: string | null;
        ctxProxySock: string | null;
      };
      assert.equal(reportOff.ctxProxySock, canonicalCtxSock);
      assert.equal(
        reportOff.disableWsNet,
        '1',
        'LEAF_CODEX_DISABLE_WORKSPACE_NETWORK must survive EXECD_RUNTIME_ENV_ALLOWLIST and sanitizeSandboxChildEnv',
      );
      assert.equal(reportOff.argv.some((a) => a.includes('sandbox_mode="workspace-write"')), true);
      assert.equal(
        reportOff.argv.some((a) => a.includes('sandbox_workspace_write.network_access')),
        false,
        'LEAF_CODEX_DISABLE_WORKSPACE_NETWORK=1 must suppress sandbox_workspace_write.network_access=true',
      );
    } finally {
      await client.close();
      await daemon.close();
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    }
  });

  it('sandboxed execd delegate resolves bare "codex" via launchWrapper PATH when driverEnv is empty', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4349-sandbox-path-'));
    tempDirs.push(tmp);
    const binDir = path.join(tmp, 'bin');
    const emptyBinDir = path.join(tmp, 'empty-bin');
    const wt = path.join(tmp, 'wt');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(emptyBinDir, { recursive: true });
    fs.mkdirSync(wt, { recursive: true });

    const codexOnPath = path.join(binDir, 'codex');
    fs.writeFileSync(
      codexOnPath,
      `#!${process.execPath}
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: { userAgent: "codex/0.179.0" } }));
    return;
  }
  if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thr-i4349" }, reasoningEffort: "medium" } }));
    return;
  }
  if (msg.method === "turn/start") {
    const tid = msg.params.threadId;
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "t1" } } }));
    console.log(JSON.stringify({ method: "turn/started", params: { threadId: tid, turn: { id: "t1" } } }));
    console.log(JSON.stringify({ method: "item/completed", params: { threadId: tid, item: { id: "m1", type: "agentMessage", text: "ok-from-sandbox-path" } } }));
    console.log(JSON.stringify({ method: "turn/completed", params: { threadId: tid, turn: { id: "t1", status: "completed" } } }));
  }
});
`,
      { mode: 0o755 },
    );

    const sandbox = { driver: new LightweightSandboxDriver(), policy: { worktreeRoot: wt, writeScope: ['.'] } };

    // 1. Bare spec.bin='codex' (no LEAF_DELEGATE_CODEX_BIN) with codex on baseEnv.PATH under req.sandbox -> succeeds
    const adapterOk = createDelegateAdapter({
      PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}`,
      HOME: tmp,
    });
    try {
      const resOk = await adapterOk.run({
        provider: 'codex',
        prompt: 'hello',
        cwd: wt,
        actorId: 'del-model-i4349-ok',
        sandboxMode: 'workspace_write',
        sandbox,
      });
      assert.equal(resOk.exitCode, 0, resOk.stderr || resOk.error);
      assert.match(resOk.finalText ?? resOk.text, /ok-from-sandbox-path/);
    } finally {
      await adapterOk.dispose();
    }

    // 2. Bare spec.bin='codex' with codex missing from baseEnv.PATH under req.sandbox -> fails fast with not_found
    const adapterMissing = createDelegateAdapter({
      PATH: emptyBinDir,
      HOME: tmp,
    });
    try {
      await assert.rejects(
        () =>
          adapterMissing.run({
            provider: 'codex',
            prompt: 'hello',
            cwd: wt,
            actorId: 'del-model-i4349-missing',
            sandboxMode: 'workspace_write',
            sandbox,
          }),
        /\[oar-codex\] Runtime "codex" is unavailable \(not_found\)/,
      );
    } finally {
      await adapterMissing.dispose();
    }
  });
});

// --- Consolidated d3 2 devin delegate tests ---
async function writeFakeDevinExecdAcp(scriptPath: string, logPath: string): Promise<void> {
	const script = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const xdgData = process.env.XDG_DATA_HOME || path.join(process.env.HOME || "", ".local", "share");
const credPath = path.join(xdgData, "devin", "credentials.toml");
fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  argv: process.argv.slice(2),
  home: process.env.HOME || null,
  hasCred: fs.existsSync(credPath),
  credText: fs.existsSync(credPath) ? fs.readFileSync(credPath, "utf8").trim() : null,
  windsurfKey: process.env.WINDSURF_API_KEY || null,
}) + "\\n");

let selectedModel = "gpt-6.3-astra";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "devin", version: "3000.17.20" }, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "devin-execd-sess-1",
        configOptions: [
          {
            id: "model",
            name: "Model",
            type: "select",
            currentValue: "gpt-6.3-astra",
            options: [
              { value: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
              { value: "gpt-6.3-astra-max", name: "GPT-6.3 Astra Max" },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "model" && typeof msg.params?.value === "string") selectedModel = msg.params.value;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: selectedModel, options: [{ value: "gpt-6.3-astra" }, { value: "gpt-6.3-astra-max" }] }] },
    });
    return;
  }
  if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "devin-execd-sess-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "execd-devin:" + selectedModel } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
	await fsp.writeFile(scriptPath, script, { mode: 0o755 });
}

describe("execd declarative Devin OAR binding & WINDSURF_API_KEY hygiene", () => {
	it("registers devin in DELEGATE_PROVIDERS and routes via declarative OAR_DEVIN_BINDING with seeded credentials", async () => {
		assert.ok(DELEGATE_PROVIDERS.includes("devin"));
		const spec = resolveDelegateSpec("devin", { LEAF_DELEGATE_DEVIN_BIN: "/custom/devin" });
		assert.equal(spec.provider, "devin");
		assert.equal(spec.bin, "/custom/devin");

		// Ambient WINDSURF_API_KEY is stripped from baseEnv, but explicit delegateAuthEnv is honored
		const stripped = sanitizeSandboxChildEnv({ PATH: "/usr/bin", WINDSURF_API_KEY: "ambient-leak" });
		assert.equal(stripped.WINDSURF_API_KEY, undefined);
		const granted = sanitizeSandboxChildEnv(
			{ PATH: "/usr/bin", WINDSURF_API_KEY: "ambient-leak" },
			undefined,
			{ delegateAuthEnv: { WINDSURF_API_KEY: "explicit-devin-key" } },
		);
		assert.equal(granted.WINDSURF_API_KEY, "explicit-devin-key");

		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-d32-execd-devin-"));
		const worktree = path.join(tmp, "wt");
		const homesRoot = path.join(tmp, "homes");
		const seedHome = path.join(tmp, "devin-seed");
		const fakeDevin = path.join(tmp, "fake-devin.mjs");
		const logPath = path.join(tmp, "execd-devin-log.json");
		await fsp.mkdir(worktree, { recursive: true });
		await fsp.mkdir(path.join(seedHome, ".local", "share", "devin"), { recursive: true });
		await fsp.writeFile(path.join(seedHome, ".local", "share", "devin", "credentials.toml"), 'token = "execd-seed-tok"\n', { mode: 0o600 });
		await writeFakeDevinExecdAcp(fakeDevin, logPath);

		const adapter = createDelegateAdapter({
			...process.env,
			LEAF_DELEGATE_DEVIN_BIN: fakeDevin,
			LEAF_DELEGATE_HOMES_DIR: homesRoot,
		});
		try {
			const res = await adapter.run({
				provider: "devin",
				model: "gpt-6.3-astra-max",
				prompt: "run astra via execd",
				cwd: worktree,
				actorId: "del-devin-execd-1",
				seedHomeDir: seedHome,
				sandboxMode: "full_access",
				delegateAuthEnv: { WINDSURF_API_KEY: "explicit-key-123" },
			});
			assert.equal(res.exitCode, 0, res.stderr);
			assert.equal(res.text.trim(), "execd-devin:gpt-6.3-astra-max");
			assert.equal(res.conversationId, "devin-execd-sess-1");

			const meta = JSON.parse(fs.readFileSync(logPath, "utf8").trim()) as {
				argv: string[];
				hasCred: boolean;
				credText: string | null;
				windsurfKey: string | null;
			};
			assert.ok(meta.argv.includes("acp"), `expected devin acp invocation, got ${meta.argv.join(" ")}`);
			const pmIdx = meta.argv.indexOf("--process-model");
			assert.ok(pmIdx !== -1 && meta.argv[pmIdx + 1] === "in-process");
			assert.equal(meta.hasCred, true);
			assert.equal(meta.credText, 'token = "execd-seed-tok"');
			assert.equal(meta.windsurfKey, "explicit-key-123");
		} finally {
			await adapter.dispose();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("P1-2(a): sandboxed unseeded devin copies ONLY single host credentials.toml (0600) without leaking sibling files, and unsandboxed unseeded devin preserves host HOME", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-d32-execd-p12a-"));
		const worktree = path.join(tmp, "wt");
		const homesRoot = path.join(tmp, "homes");
		const fakeHostHome = path.join(tmp, "host-home");
		const fakeDevin = path.join(tmp, "fake-devin.mjs");
		const logPath = path.join(tmp, "execd-devin-p12a.json");
		await fsp.mkdir(worktree, { recursive: true });
		// Populate host home with devin credentials.toml PLUS sensitive sibling files that MUST NEVER be copied
		await fsp.mkdir(path.join(fakeHostHome, ".local", "share", "devin"), { recursive: true });
		await fsp.mkdir(path.join(fakeHostHome, ".local", "share", "other-app"), { recursive: true });
		await fsp.mkdir(path.join(fakeHostHome, ".config", "secrets"), { recursive: true });
		await fsp.mkdir(path.join(fakeHostHome, ".ssh"), { recursive: true });
		await fsp.mkdir(path.join(fakeHostHome, ".gemini"), { recursive: true });
		await fsp.writeFile(
			path.join(fakeHostHome, ".local", "share", "devin", "credentials.toml"),
			'token = "host-single-file-tok"\n',
			{ mode: 0o600 },
		);
		await fsp.writeFile(path.join(fakeHostHome, ".local", "share", "devin", "sibling.json"), '{"secret":"no"}');
		await fsp.writeFile(path.join(fakeHostHome, ".local", "share", "other-app", "token.txt"), "other-secret");
		await fsp.writeFile(path.join(fakeHostHome, ".config", "secrets", "cfg.ini"), "api_key=leak");
		await fsp.writeFile(path.join(fakeHostHome, ".ssh", "id_rsa"), "PRIVATE-KEY");
		await fsp.writeFile(path.join(fakeHostHome, ".gemini", "oauth_creds.json"), '{"refresh_token":"leak"}');
		await writeFakeDevinExecdAcp(fakeDevin, logPath);

		const adapterEnv: NodeJS.ProcessEnv = {
			...process.env,
			HOME: fakeHostHome,
			XDG_DATA_HOME: "",
			LEAF_DELEGATE_DEVIN_BIN: fakeDevin,
			LEAF_DELEGATE_HOMES_DIR: homesRoot,
		};
		delete adapterEnv.LEAF_DEVIN_HOME;
		delete adapterEnv.XDG_DATA_HOME;
		delete adapterEnv.LEAF_DELEGATE_DEVIN_SEED_HOME;
		delete adapterEnv.WINDSURF_API_KEY;

		// home-gc alignment: unsandboxed unseeded devin skips persistent home pre-registration
		assert.equal(
			resolvePreRegisteredPersistentHomeDir({
				env: adapterEnv,
				provider: "devin",
				rawActorId: "del-devin-unsandboxed",
				sandboxed: false,
			}),
			undefined,
		);
		assert.ok(
			resolvePreRegisteredPersistentHomeDir({
				env: adapterEnv,
				provider: "devin",
				rawActorId: "del-devin-sandboxed",
				sandboxed: true,
			}),
		);

		const adapter = createDelegateAdapter(adapterEnv);
		const sandboxDriver = new LightweightSandboxDriver();
		try {
			// 1. Sandboxed run: single-file copy ONLY into isolated per-actor seeded home
			let preparedHomeDir = "";
			const sandboxRes = await adapter.run({
				provider: "devin",
				model: "gpt-6.3-astra-max",
				prompt: "sandboxed single-file cred check",
				cwd: worktree,
				actorId: "del-devin-sandbox-1",
				sandboxMode: "workspace_write",
				sandbox: {
					driver: sandboxDriver,
					policy: { worktreeRoot: worktree, writeScope: ["."] },
				},
				onHomePrepared: (homeDir) => {
					preparedHomeDir = homeDir;
				},
			});
			assert.equal(sandboxRes.exitCode, 0, sandboxRes.stderr);
			assert.equal(sandboxRes.text.trim(), "execd-devin:gpt-6.3-astra-max");
			assert.ok(preparedHomeDir && preparedHomeDir !== fakeHostHome, "sandboxed run must use isolated actor home");

			const seededCred = path.join(preparedHomeDir, ".local", "share", "devin", "credentials.toml");
			assert.equal(fs.existsSync(seededCred), true);
			assert.equal(fs.readFileSync(seededCred, "utf8").trim(), 'token = "host-single-file-tok"');
			if (process.platform !== "win32") {
				assert.equal(fs.statSync(seededCred).mode & 0o777, 0o600, "copied credentials.toml must be mode 0600");
			}
			// Strictly zero sibling files leaked into isolated actor home
			assert.equal(fs.existsSync(path.join(preparedHomeDir, ".local", "share", "devin", "sibling.json")), false);
			assert.equal(fs.existsSync(path.join(preparedHomeDir, ".local", "share", "other-app")), false);
			assert.equal(fs.existsSync(path.join(preparedHomeDir, ".config", "secrets")), false);
			assert.equal(fs.existsSync(path.join(preparedHomeDir, ".ssh")), false);
			assert.equal(fs.existsSync(path.join(preparedHomeDir, ".gemini")), false);

			const metaSandbox = JSON.parse(fs.readFileSync(logPath, "utf8").trim()) as {
				home: string | null;
				hasCred: boolean;
				credText: string | null;
			};
			assert.equal(metaSandbox.home, preparedHomeDir);
			assert.equal(metaSandbox.hasCred, true);
			assert.equal(metaSandbox.credText, 'token = "host-single-file-tok"');

			// 2. Unsandboxed unseeded run: preserves host HOME (does not overwrite with an empty dir)
			let unsandboxedPrepared = false;
			const unsandboxedRes = await adapter.run({
				provider: "devin",
				model: "gpt-6.3-astra",
				prompt: "unsandboxed host home check",
				cwd: worktree,
				actorId: "del-devin-unsandboxed-1",
				sandboxMode: "full_access",
				onHomePrepared: () => {
					unsandboxedPrepared = true;
				},
			});
			assert.equal(unsandboxedRes.exitCode, 0, unsandboxedRes.stderr);
			assert.equal(unsandboxedPrepared, false, "unsandboxed unseeded devin must not create empty isolated home");
			const metaUnsandboxed = JSON.parse(fs.readFileSync(logPath, "utf8").trim()) as {
				home: string | null;
				hasCred: boolean;
				credText: string | null;
			};
			assert.equal(metaUnsandboxed.home, fakeHostHome);
			assert.equal(metaUnsandboxed.hasCred, true);
			assert.equal(metaUnsandboxed.credText, 'token = "host-single-file-tok"');
		} finally {
			await adapter.dispose();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("P1-2(b) & P1-2(c): runner->execd wires delegateAuthEnv.WINDSURF_API_KEY under sandbox, and unauthenticated sandboxed devin fails fast", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-d32-execd-p12bc-"));
		const worktree = path.join(tmp, "wt");
		const homesRoot = path.join(tmp, "homes");
		const emptyHostHome = path.join(tmp, "empty-host-home");
		const fakeDevin = path.join(tmp, "fake-devin.mjs");
		const logPath = path.join(tmp, "execd-devin-p12bc.json");
		await fsp.mkdir(worktree, { recursive: true });
		await fsp.mkdir(emptyHostHome, { recursive: true });
		await writeFakeDevinExecdAcp(fakeDevin, logPath);

		const adapterEnv: NodeJS.ProcessEnv = {
			...process.env,
			HOME: emptyHostHome,
			LEAF_DELEGATE_DEVIN_BIN: fakeDevin,
			LEAF_DELEGATE_HOMES_DIR: homesRoot,
		};
		delete adapterEnv.LEAF_DEVIN_HOME;
		delete adapterEnv.XDG_DATA_HOME;
		delete adapterEnv.LEAF_DELEGATE_DEVIN_SEED_HOME;
		delete adapterEnv.WINDSURF_API_KEY;

		const adapter = createDelegateAdapter(adapterEnv);
		const sandboxDriver = new LightweightSandboxDriver();
		const dbPath = path.join(tmp, "state.db");
		const tracesDir = path.join(tmp, "traces");
		const kernelSock = path.join(tmp, "k.sock");
		const kernel = await startKernel({
			stateDbPath: dbPath,
			tracesDir,
			socketPath: kernelSock,
			groupCommitMs: 2,
			idleSweepIntervalMs: 0,
		});
		const client = new KernelClient(kernelSock);
		await client.connect();
		const bc = new BoundaryClient(kernelSock);
		const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
		try {
			// P1-2(c): Fail-fast error when no seedHomeDir, no WINDSURF_API_KEY, and no host credentials.toml under req.sandbox
			await assert.rejects(
				() =>
					adapter.run({
						provider: "devin",
						model: "gpt-6.3-astra-max",
						prompt: "unauthenticated sandbox run",
						cwd: worktree,
						actorId: "del-devin-noauth",
						sandboxMode: "workspace_write",
						sandbox: {
							driver: sandboxDriver,
							policy: { worktreeRoot: worktree, writeScope: ["."] },
						},
					}),
				(err: unknown) => {
					assert.ok(err instanceof Error);
					assert.match(err.message, /devin auth login/);
					assert.match(err.message, /LEAF_DELEGATE_DEVIN_SEED_HOME/);
					assert.match(err.message, /WINDSURF_API_KEY/);
					return true;
				},
			);

			// P1-2(b): runner -> execd delegateAuthEnv: { WINDSURF_API_KEY } wiring succeeds under sandbox without host credentials.toml
			await client.request({ op: "actor.upsert", actor: { id: "root-p12b", kind: "root", name: "Root", status: "idle", model: "mock/test", workDir: worktree } });
			await client.request({ op: "issue.create", issue: { id: "I3716", num: 3716, title: "Devin P1-2", status: "doing", assigneeId: "root-p12b" } });
			await client.request({
				op: "actor.upsert",
				actor: {
					id: "del-devin-p12b",
					kind: "worker",
					name: "DevinP12b",
					parentId: "root-p12b",
					issueId: "I3716",
					model: "delegate:devin/gpt-6.3-astra-max",
					workDir: worktree,
					status: "idle",
				},
			});
			await client.request({
				op: "inbox.post",
				message: {
					targetActorId: "del-devin-p12b",
					senderId: "root-p12b",
					kind: "delegate",
					refId: "I3716",
					payload: { goal: "run via runner->execd WINDSURF_API_KEY" },
				},
			});
			const actor = store.actors.get("del-devin-p12b")!;
			const peeked = store.inbox.peek("del-devin-p12b");
			const turnId = "turn-p12b";
			const acq = await bc.acquireTurn("del-devin-p12b", turnId);
			assert.ok(acq.ok);

			let forwardedAuthEnv: Record<string, string> | undefined;
			const summary = await runDelegateTurn({
				actor,
				peekedInbox: peeked,
				store,
				client: bc,
				tracesDir,
				sessionId: "sess-p12b",
				turnId,
				leaseEpoch: acq.ok ? acq.leaseEpoch : undefined,
				reserveCents: 0,
				committedSeq: 0,
				sealedCalls: 0,
				readTraceBodies: {},
				turnAbort: new AbortController(),
				getInterrupted: () => ({ interrupted: false }),
				runtimeEnv: { WINDSURF_API_KEY: "runner-wired-ws-key" },
				env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
				delegateExecutor: {
					async runDelegate(req: DelegateExecutionRequest) {
						forwardedAuthEnv = req.delegateAuthEnv;
						const { exitCode, text, stderr } = await adapter.run({
							provider: "devin",
							model: req.model,
							prompt: req.prompt,
							cwd: req.cwd,
							actorId: req.actorId,
							sandboxMode: req.sandboxMode,
							env: req.runtimeEnv,
							delegateAuthEnv: req.delegateAuthEnv,
							sandbox: {
								driver: sandboxDriver,
								policy: { worktreeRoot: worktree, writeScope: ["."] },
							},
						});
						return { exitCode, text, stderr };
					},
				},
			});
			await bc.releaseTurn("del-devin-p12b", turnId, acq.ok ? acq.leaseEpoch : undefined);
			assert.equal(summary.status, "completed", summary.reason);
			assert.deepEqual(forwardedAuthEnv, { WINDSURF_API_KEY: "runner-wired-ws-key" });
			const meta = JSON.parse(fs.readFileSync(logPath, "utf8").trim()) as {
				windsurfKey: string | null;
			};
			assert.equal(meta.windsurfKey, "runner-wired-ws-key");
		} finally {
			store.close();
			await bc.close().catch(() => {});
			await client.close().catch(() => {});
			await kernel.stop();
			await adapter.dispose();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("P1-A & P1-B: rejects symlink escapes on persistent actor home and host credentials (dir symlink, file symlink, >256KiB) while validating bwrap mapping", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-d32-execd-sec-"));
		const outsideDir = path.join(tmp, "outside-target");
		const outsideFile = path.join(tmp, "outside-creds.toml");
		const payload = Buffer.from('token = "safe-tok"\n', "utf8");
		await fsp.mkdir(outsideDir, { recursive: true });
		await fsp.writeFile(outsideFile, 'token = "outside-secret"\n', { mode: 0o600 });

		try {
			// (a) Persistent actor home: reject directory symlink at .local/share/devin, .local/share, .local, AND file symlink at credentials.toml
			const actorHomeDirSymlink = path.join(tmp, "actor-dir-symlink");
			await fsp.mkdir(path.join(actorHomeDirSymlink, ".local", "share"), { recursive: true });
			await fsp.symlink(outsideDir, path.join(actorHomeDirSymlink, ".local", "share", "devin"));
			await assert.rejects(
				() => seedSingleDevinCredentialsFile(actorHomeDirSymlink, payload),
				/symlink|non-directory/i,
			);
			assert.equal(fs.existsSync(path.join(outsideDir, "credentials.toml")), false, "must never write through dir symlink");

			const actorHomeMidSymlink = path.join(tmp, "actor-mid-symlink");
			await fsp.mkdir(path.join(actorHomeMidSymlink, ".local"), { recursive: true });
			await fsp.symlink(outsideDir, path.join(actorHomeMidSymlink, ".local", "share"));
			await assert.rejects(
				() => seedSingleDevinCredentialsFile(actorHomeMidSymlink, payload),
				/symlink|non-directory/i,
			);

			const actorHomeFileSymlink = path.join(tmp, "actor-file-symlink");
			await fsp.mkdir(path.join(actorHomeFileSymlink, ".local", "share", "devin"), { recursive: true });
			await fsp.symlink(outsideFile, path.join(actorHomeFileSymlink, ".local", "share", "devin", "credentials.toml"));
			await assert.rejects(
				() => seedSingleDevinCredentialsFile(actorHomeFileSymlink, payload),
				/symlink|non-regular/i,
			);
			assert.equal(fs.readFileSync(outsideFile, "utf8"), 'token = "outside-secret"\n', "must never overwrite symlink target");

			// (b) Host credentials read: reject intermediate dir symlink, final file symlink, and oversized (>256 KiB) file
			const hostMidSymlink = path.join(tmp, "host-mid-symlink");
			const realDevinDir = path.join(tmp, "real-devin-dir");
			await fsp.mkdir(realDevinDir, { recursive: true });
			await fsp.writeFile(path.join(realDevinDir, "credentials.toml"), 'token = "escaped"\n', { mode: 0o600 });
			await fsp.mkdir(path.join(hostMidSymlink, ".local", "share"), { recursive: true });
			await fsp.symlink(realDevinDir, path.join(hostMidSymlink, ".local", "share", "devin"));
			assert.equal(await readHostDevinCredentialsFile({ HOME: hostMidSymlink }), null, "must reject intermediate dir symlink");

			const hostFileSymlink = path.join(tmp, "host-file-symlink");
			await fsp.mkdir(path.join(hostFileSymlink, ".local", "share", "devin"), { recursive: true });
			await fsp.symlink(outsideFile, path.join(hostFileSymlink, ".local", "share", "devin", "credentials.toml"));
			assert.equal(await readHostDevinCredentialsFile({ HOME: hostFileSymlink }), null, "must reject file symlink");

			const hostOversize = path.join(tmp, "host-oversize");
			await fsp.mkdir(path.join(hostOversize, ".local", "share", "devin"), { recursive: true });
			await fsp.writeFile(
				path.join(hostOversize, ".local", "share", "devin", "credentials.toml"),
				`token = "${"a".repeat(256 * 1024 + 16)}"\n`,
				{ mode: 0o600 },
			);
			assert.equal(await readHostDevinCredentialsFile({ HOME: hostOversize }), null, "must reject >256KiB credentials file");

			// (c) Valid host read + safe single-file seeding + Linux bwrap mapping (masks host ~/.local, RW-binds isolated actor home)
			const validHostHome = path.join(tmp, "host-valid");
			await fsp.mkdir(path.join(validHostHome, ".local", "share", "devin"), { recursive: true });
			await fsp.writeFile(
				path.join(validHostHome, ".local", "share", "devin", "credentials.toml"),
				'token = "valid-bounded-tok"\n',
				{ mode: 0o600 },
			);
			const readRes = await readHostDevinCredentialsFile({ HOME: validHostHome });
			assert.ok(readRes, "valid regular host credentials.toml must be read");
			assert.equal(readRes.content.toString("utf8").trim(), 'token = "valid-bounded-tok"');

			const cleanActorHome = path.join(tmp, "actor-clean-home");
			const worktree = path.join(tmp, "wt");
			await fsp.mkdir(cleanActorHome, { recursive: true });
			await fsp.mkdir(worktree, { recursive: true });
			await seedSingleDevinCredentialsFile(cleanActorHome, readRes.content);
			const seededPath = path.join(cleanActorHome, ".local", "share", "devin", "credentials.toml");
			assert.equal(fs.readFileSync(seededPath, "utf8").trim(), 'token = "valid-bounded-tok"');
			if (process.platform !== "win32") {
				assert.equal(fs.statSync(seededPath).mode & 0o777, 0o600);
			}

			if (process.platform === "linux") {
				const realActorHome = fs.realpathSync(cleanActorHome);
				const realHostLocal = fs.realpathSync(path.join(validHostHome, ".local"));
				const bwrap = buildBwrapArgs({
					bwrapBin: "bwrap",
					command: "/bin/echo",
					args: ["ok"],
					cwd: worktree,
					policy: {
						worktreeRoot: worktree,
						writeScope: ["."],
						denyRead: [realHostLocal],
					},
					env: {
						PATH: "/usr/bin:/bin",
						HOME: realActorHome,
						XDG_DATA_HOME: path.join(realActorHome, ".local", "share"),
					},
					hostEnv: { HOME: validHostHome },
					extraWritablePaths: [realActorHome],
				});
				const joined = bwrap.args.join(" ");
				assert.ok(joined.includes(`--bind ${realActorHome} ${realActorHome}`), "bwrap must RW-bind isolated actorHome");
				assert.ok(
					joined.includes(`--perms 0000 --tmpfs ${realHostLocal}`),
					`bwrap must mask host ~/.local (${realHostLocal}), got: ${joined}`,
				);
				assert.equal(bwrap.env.HOME, realActorHome);
				assert.equal(bwrap.env.XDG_DATA_HOME, path.join(realActorHome, ".local", "share"));
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("native devin CLI args use --permission-mode dangerous (never bare autonomous) and pass real CLI flag invariants", async () => {
		const spec = resolveDelegateSpec("devin", {});
		assert.equal(spec.bin, "devin");
		const pmIdx = spec.argsTemplate.indexOf("--permission-mode");
		assert.ok(pmIdx !== -1, "devin argsTemplate must specify --permission-mode");
		assert.equal(spec.argsTemplate[pmIdx + 1], "dangerous");
		assert.equal(
			spec.argsTemplate.includes("autonomous"),
			false,
			"devin argsTemplate must NOT use --permission-mode autonomous without --sandbox",
		);
		const procIdx = spec.argsTemplate.indexOf("--process-model");
		assert.ok(procIdx !== -1 && spec.argsTemplate[procIdx + 1] === "in-process");

		const effective = buildCliProviderArgs(
			spec,
			{
				prompt: "run diagnostics",
				cwd: "/tmp",
				model: "gpt-6.3-astra-max",
				conversationId: "devin-conv-42",
			},
		);
		assert.deepEqual(effective, [
			"--permission-mode",
			"dangerous",
			"--process-model",
			"in-process",
			"--model",
			"gpt-6.3-astra-max",
			"--resume",
			"devin-conv-42",
			"-p",
			"run diagnostics",
		]);

		// Verify cli-jsonl non-interactive invocation against a fake devin enforcing real devin 3000.17.20 flag checks
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i3716-devin-cli-args-"));
		const worktree = path.join(tmp, "wt");
		const fakeDevin = path.join(tmp, "fake-devin-cli.mjs");
		const logPath = path.join(tmp, "cli-args-log.json");
		await fsp.mkdir(worktree, { recursive: true });
		await fsp.writeFile(
			fakeDevin,
			`#!/usr/bin/env node
import fs from "node:fs";
const argv = process.argv.slice(2);
const pmIdx = argv.indexOf("--permission-mode");
const pm = pmIdx !== -1 ? argv[pmIdx + 1] : undefined;
if (pm === "autonomous" && !argv.includes("--sandbox")) {
  process.stderr.write("Error: --permission-mode autonomous requires --sandbox\\n");
  process.exit(1);
}
fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv }) + "\\n");
const pIdx = argv.indexOf("-p");
process.stdout.write("devin-cli-ok:" + (pIdx !== -1 ? argv[pIdx + 1] : "") + "\\n");
`,
			{ mode: 0o755 },
		);

		const adapter = createDelegateAdapter({
			...process.env,
			LEAF_DELEGATE_DEVIN_BIN: fakeDevin,
		});
		try {
			const res = await adapter.run({
				provider: "devin",
				model: "gpt-6.3-astra",
				prompt: "verify-non-interactive",
				cwd: worktree,
				customSpec: { argsTemplate: spec.argsTemplate },
			});
			assert.equal(res.exitCode, 0, res.stderr);
			assert.equal(res.text.trim(), "devin-cli-ok:verify-non-interactive");
			const logged = JSON.parse(fs.readFileSync(logPath, "utf8").trim()) as { argv: string[] };
			assert.equal(logged.argv[logged.argv.indexOf("--permission-mode") + 1], "dangerous");
			assert.equal(logged.argv[logged.argv.indexOf("--model") + 1], "gpt-6.3-astra");
			assert.equal(logged.argv[logged.argv.indexOf("-p") + 1], "verify-non-interactive");
		} finally {
			await adapter.dispose();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("LEAF_DEVIN_HOME takes precedence over XDG_DATA_HOME/HOME, enforces symlink rejection, falls back cleanly, and seeds sandboxed Devin", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i3716-devin-home-"));
		const leafDevinHome = path.join(tmp, "shared-devin-home");
		const xdgDataHome = path.join(tmp, "xdg-data");
		const hostHome = path.join(tmp, "host-home");
		const outsideDir = path.join(tmp, "outside-dir");
		const outsideFile = path.join(tmp, "outside-creds.toml");
		const worktree = path.join(tmp, "wt");
		const homesRoot = path.join(tmp, "homes");
		const fakeDevin = path.join(tmp, "fake-devin.mjs");
		const logPath = path.join(tmp, "leaf-devin-home-log.json");

		try {
			await fsp.mkdir(path.join(leafDevinHome, ".local", "share", "devin"), { recursive: true });
			await fsp.mkdir(path.join(xdgDataHome, "devin"), { recursive: true });
			await fsp.mkdir(path.join(hostHome, ".local", "share", "devin"), { recursive: true });
			await fsp.mkdir(outsideDir, { recursive: true });
			await fsp.mkdir(worktree, { recursive: true });

			await fsp.writeFile(
				path.join(leafDevinHome, ".local", "share", "devin", "credentials.toml"),
				'token = "leaf-devin-home-tok"\n',
				{ mode: 0o600 },
			);
			await fsp.writeFile(
				path.join(xdgDataHome, "devin", "credentials.toml"),
				'token = "xdg-data-tok"\n',
				{ mode: 0o600 },
			);
			await fsp.writeFile(
				path.join(hostHome, ".local", "share", "devin", "credentials.toml"),
				'token = "host-home-tok"\n',
				{ mode: 0o600 },
			);
			await fsp.writeFile(path.join(outsideDir, "credentials.toml"), 'token = "escaped-dir-tok"\n', { mode: 0o600 });
			await fsp.writeFile(outsideFile, 'token = "escaped-file-tok"\n', { mode: 0o600 });

			// 1. Precedence: LEAF_DEVIN_HOME beats XDG_DATA_HOME and HOME
			const envAll = { LEAF_DEVIN_HOME: `  ${leafDevinHome}  `, XDG_DATA_HOME: xdgDataHome, HOME: hostHome };
			assert.equal(
				resolveHostDevinCredentialsFile(envAll),
				path.join(path.resolve(leafDevinHome), ".local", "share", "devin", "credentials.toml"),
			);
			const fromLeafDevinHome = await readHostDevinCredentialsFile(envAll);
			assert.ok(fromLeafDevinHome);
			assert.equal(fromLeafDevinHome.content.toString("utf8").trim(), 'token = "leaf-devin-home-tok"');

			// 2. Fallback: blank/unset LEAF_DEVIN_HOME -> XDG_DATA_HOME -> HOME -> os.homedir()
			const envXdg = { LEAF_DEVIN_HOME: "   ", XDG_DATA_HOME: xdgDataHome, HOME: hostHome };
			assert.equal(
				resolveHostDevinCredentialsFile(envXdg),
				path.join(path.resolve(xdgDataHome), "devin", "credentials.toml"),
			);
			const fromXdg = await readHostDevinCredentialsFile(envXdg);
			assert.ok(fromXdg);
			assert.equal(fromXdg.content.toString("utf8").trim(), 'token = "xdg-data-tok"');

			const envHome = { HOME: hostHome };
			assert.equal(
				resolveHostDevinCredentialsFile(envHome),
				path.join(path.resolve(hostHome), ".local", "share", "devin", "credentials.toml"),
			);
			const fromHome = await readHostDevinCredentialsFile(envHome);
			assert.ok(fromHome);
			assert.equal(fromHome.content.toString("utf8").trim(), 'token = "host-home-tok"');

			assert.equal(
				resolveHostDevinCredentialsFile({}),
				path.join(path.resolve(os.homedir()), ".local", "share", "devin", "credentials.toml"),
			);

			// 3. Symlink rejection under LEAF_DEVIN_HOME (intermediate dir symlink + leaf file symlink)
			const leafDirSymlink = path.join(tmp, "leaf-dir-symlink");
			await fsp.mkdir(path.join(leafDirSymlink, ".local", "share"), { recursive: true });
			await fsp.symlink(outsideDir, path.join(leafDirSymlink, ".local", "share", "devin"));
			assert.equal(
				await readHostDevinCredentialsFile({ LEAF_DEVIN_HOME: leafDirSymlink, XDG_DATA_HOME: xdgDataHome, HOME: hostHome }),
				null,
				"must reject intermediate dir symlink inside LEAF_DEVIN_HOME without falling back",
			);

			const leafFileSymlink = path.join(tmp, "leaf-file-symlink");
			await fsp.mkdir(path.join(leafFileSymlink, ".local", "share", "devin"), { recursive: true });
			await fsp.symlink(outsideFile, path.join(leafFileSymlink, ".local", "share", "devin", "credentials.toml"));
			assert.equal(
				await readHostDevinCredentialsFile({ LEAF_DEVIN_HOME: leafFileSymlink, XDG_DATA_HOME: xdgDataHome, HOME: hostHome }),
				null,
				"must reject credentials.toml file symlink inside LEAF_DEVIN_HOME without falling back",
			);

			// 4. End-to-end sandboxed delegate run picks up credentials.toml from LEAF_DEVIN_HOME even when HOME is empty
			const emptyHome = path.join(tmp, "empty-home");
			await fsp.mkdir(emptyHome, { recursive: true });
			await writeFakeDevinExecdAcp(fakeDevin, logPath);
			const adapterEnv: NodeJS.ProcessEnv = {
				...process.env,
				HOME: emptyHome,
				LEAF_DEVIN_HOME: leafDevinHome,
				LEAF_DELEGATE_DEVIN_BIN: fakeDevin,
				LEAF_DELEGATE_HOMES_DIR: homesRoot,
			};
			delete adapterEnv.XDG_DATA_HOME;
			delete adapterEnv.LEAF_DELEGATE_DEVIN_SEED_HOME;
			delete adapterEnv.WINDSURF_API_KEY;

			const adapter = createDelegateAdapter(adapterEnv);
			const sandboxDriver = new LightweightSandboxDriver();
			try {
				const res = await adapter.run({
					provider: "devin",
					model: "gpt-6.3-astra-max",
					prompt: "verify LEAF_DEVIN_HOME sandbox seeding",
					cwd: worktree,
					actorId: "del-devin-leaf-home-1",
					sandboxMode: "workspace_write",
					sandbox: {
						driver: sandboxDriver,
						policy: { worktreeRoot: worktree, writeScope: ["."] },
					},
				});
				assert.equal(res.exitCode, 0, res.stderr);
				assert.equal(res.text.trim(), "execd-devin:gpt-6.3-astra-max");
				const meta = JSON.parse(fs.readFileSync(logPath, "utf8").trim()) as {
					hasCred: boolean;
					credText: string | null;
				};
				assert.equal(meta.hasCred, true);
				assert.equal(meta.credText, 'token = "leaf-devin-home-tok"');
			} finally {
				await adapter.dispose();
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

// --- Consolidated codex turn lease tests ---
it("Codex posts and drains with the live lease on fresh start, warm reuse and cold resume", async () => {
	const dir = makeTempDir("leaf-i4505-");
	const ctx = path.resolve(import.meta.dirname, "../../cli/bin/ctx.mjs");
	// Only the app-server is simulated. Run ctx with the environment inherited from execd's launch wrapper.
	const codex = writeExecutable(path.join(dir, "codex.mjs"), `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
const send = frame => console.log(JSON.stringify(frame));
function ctx(...args) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [${JSON.stringify(ctx)}, ...args, '--json'],
    { encoding: 'utf8', timeout: 10000 });
  return status === 0 ? JSON.parse(stdout) : { error: stderr };
}
let count = 0;
let opened;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { ok: true } });
  if (method === 'thread/start' || method === 'thread/resume') {
    opened = method;
    send({ id, result: { thread: { id: params.threadId ?? 'thread' }, model: 'gpt-5' } });
  }
  if (method === 'turn/start') {
    const threadId = params.threadId;
    const turn = { id: 'turn-' + ++count };
    send({ id, result: { turn } });
    send({ method: 'turn/started', params: { threadId, turn } });
    const inbox = ctx('inbox', '--take');
    const post = ctx('post', '--to', 'parent', '--end', 'reply-' + count);
    const delta = JSON.stringify({ pid: process.pid, opened, post, inbox });
    send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turn.id, delta } });
    send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
  }
}
`);
	const kernelSock = path.join(dir, "kernel.sock");
	const execdSock = path.join(dir, "execd.sock");
	const dbPath = path.join(dir, "state.db");
	const db = openKernelDb(dbPath);
	const server = new KernelServer(db, { socketPath: kernelSock, groupCommitMs: 1 });
	const kernel = new KernelClient(kernelSock);
	const daemon = createExecdDaemon({
		socketPath: execdSock, sandboxMode: "local", worktreeGc: false,
		env: {
			PATH: process.env.PATH, HOME: dir, LEAF_KERNEL_SOCK: kernelSock, LEAF_DELEGATE_CODEX_BIN: codex,
			LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(dir, "homes"),
			...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
			...(process.env.LEAF_TEST_FAST_SQLITE ? { LEAF_TEST_FAST_SQLITE: process.env.LEAF_TEST_FAST_SQLITE } : {}),
			...IDLE_PSI_ENV,
		},
		log: () => {},
	});
	const client = createExecdClient({ socketPath: execdSock });
	try {
		await server.start();
		await kernel.connect();
		await daemon.start();
		const actorId = "del-codex";
		const parentId = "agent1";
		await kernel.request({ op: "actor.upsert", actor: { id: parentId, name: "Parent", kind: "root" } });
		await kernel.request({ op: "actor.upsert", actor: { id: actorId, name: "Worker", kind: "worker", parentId, workDir: dir } });
		let persistedSessionWatermark: string | undefined;
		async function runTurn(turnId: string, conversationId?: string) {
			const { leaseEpoch } = await kernel.request<{ leaseEpoch: number }>({ op: "turn.acquire", actorId, turnId });
			await kernel.request({
				op: "inbox.post",
				message: { targetActorId: actorId, senderId: parentId, kind: "message", payload: { body: turnId } },
			});
			const result = await client.runDelegate({
				provider: "codex", actorId, parentId, actorKind: "worker", prompt: turnId, conversationId, persistedSessionWatermark,
				worktreeRoot: dir, workDir: dir, ephemeralHome: false,
				runtimeEnv: {
					LEAF_ACTOR_ID: actorId, LEAF_KERNEL_SOCK: kernelSock, LEAF_STATE_DB: dbPath,
					LEAF_TURN_ID: turnId, LEAF_LEASE_EPOCH: String(leaseEpoch),
				},
			});
			assert.equal(result.exitCode, 0, result.stderr);
			const { pid, opened, post, inbox } = JSON.parse(result.text);
			assert.ok(post.posted, post.error);
			assert.equal(inbox.drained, 1, inbox.error);
			assert.equal(inbox.items[0].body, turnId);
			await kernel.request({ op: "turn.release", actorId, turnId, leaseEpoch });
			persistedSessionWatermark = `committed-${turnId}`;
			const committed = await client.commitDelegateSessionWatermark({
				actorId, retentionKey: result.retainedSessionKey, runId: result.runId, watermark: persistedSessionWatermark,
			});
			assert.equal(committed.updated, true);
			return { pid, opened, conversationId: result.conversationId, leaseEpoch };
		}
		const first = await runTurn("first");
		assert.ok(first.conversationId);
		assert.equal(first.opened, "thread/start");
		const second = await runTurn("second", first.conversationId);
		assert.equal(second.pid, first.pid);
		assert.ok(second.leaseEpoch > first.leaseEpoch);
		await daemon.delegateAdapter.closeSession(actorId);
		const third = await runTurn("third", first.conversationId);
		assert.equal(third.opened, "thread/resume");
		assert.ok(third.leaseEpoch > second.leaseEpoch);
		const rows = db.raw.prepare("SELECT payload FROM inbox WHERE target_actor_id = ? AND sender_id = ? ORDER BY seq").all(parentId, actorId);
		assert.deepEqual(rows.map(row => {
			const { body, turnId } = JSON.parse(String(row.payload));
			return { body, turnId };
		}), [
			{ body: "reply-1", turnId: "first" },
			{ body: "reply-2", turnId: "second" },
			{ body: "reply-1", turnId: "third" },
		]);
	} finally {
		await client.close();
		await daemon.close("test_done");
		await kernel.close();
		await server.close();
		db.close();
		rmTempDir(dir);
	}
});
