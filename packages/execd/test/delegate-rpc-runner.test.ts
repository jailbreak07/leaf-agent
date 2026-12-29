import { commitForReuse } from "./helpers/session-watermark.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { IDLE_PSI_PATHS } from "../../../scripts/run-tests.mjs";
import {
	BUILTIN_CLI_PROVIDER_SPECS,
	CLAUDE_RO_DISALLOWED,
	computeExternalOarDisposeBudgetMs,
	createHarnessDriverForPlan,
	createLocalProcessSpawner,
	createTemplateCliDriver,
	MockHarnessDriver,
	OarClaudeDriver,
	resolveHarnessExecutionPlan,
	type HarnessOpenOptions,
} from "../../harness/src/index.ts";
import {
	createAdmissionController,
	type AdmissionControllerOptions,
	type AdmissionLease,
} from "../src/admission/psi-cgroup.ts";
import { WorkerCapabilityProxy } from "../src/capability/ctx-proxy.ts";
import { createExecdClient } from "../src/client.ts";
import { createExecdDaemon, type ExecdDaemonOptions } from "../src/daemon.ts";
import {
	buildPersistentDelegateKey,
	type RetainedDelegateSession,
} from "../src/delegate/persistent-pool.ts";
import type { DelegateRunRequest } from "../src/delegate/provider-registry.ts";
import {
	BoundedTextBuffer,
	computeDelegateForceSealWaitMs,
	createDelegateAdapter,
	DelegateAdapter,
	DelegateProviderRegistry,
	getDelegateProvider,
	listDelegateProviders,
	registerDelegateProvider,
	runExecdDelegate,
	unregisterDelegateProvider,
	type ActiveDelegateEntry,
	type DelegateEvent,
} from "../src/delegate/rpc-runner.ts";
import { createSandboxProcessSpawner } from "../src/delegate/sandbox-spawner.ts";
import { resolveDelegateSpec } from "../src/index.ts";
import { createSandboxDriver } from "../src/sandbox/driver.ts";
import { filterRuntimeEnv } from "../src/tools/bash-admission.ts";
import { WriteScopeViolationError } from "../src/worktree/driver.ts";
import { tryResolveLiveBwrap } from "./helpers/bwrap.ts";
import { isPidAlive } from "./helpers/async.ts";
import { makeTempDirAsync as makeTempDir } from "./helpers/tmp.ts";

function createTestAdmissionController(options: AdmissionControllerOptions = {}) {
	return createAdmissionController({
		...IDLE_PSI_PATHS,
		...options,
	});
}

function createTestExecdDaemon(
	options: ExecdDaemonOptions,
	t?: { after: (fn: () => void | Promise<void>) => void },
) {
	const daemon = createExecdDaemon({
		...options,
		admissionOptions: {
			...IDLE_PSI_PATHS,
			...(options.admissionOptions ?? {}),
		},
	});
	t?.after(async () => {
		await daemon.close("test_after").catch(() => {});
	});
	return daemon;
}

interface CodexUsageFrame {
	total: { inputTokens: number; outputTokens: number };
	last: { totalTokens: number };
	modelContextWindow: number;
	cost_usd?: number;
}

async function writeExecScript(dir: string, name: string, source: string): Promise<string> {
	const file = path.join(dir, name);
	await fsp.writeFile(file, source, { mode: 0o755 });
	return file;
}

function writeScriptedFakeCodex(
	dir: string,
	name: string,
	opts: {
		turns: Array<CodexUsageFrame | CodexUsageFrame[]>;
		resumePreTurnUsage?: CodexUsageFrame;
		compact?: boolean;
	},
): string {
	const p = path.join(dir, name);
	fs.writeFileSync(
		p,
		`#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const turns = ${JSON.stringify(opts.turns)};
const resumePreTurnUsage = ${JSON.stringify(opts.resumePreTurnUsage ?? null)};
let turnCount = 0;
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') { send({ id: msg.id, result: { userAgent: 'codex/0.172.0' } }); return; }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    const tid = msg.params?.threadId ?? ('thr-' + process.pid);
    send({ id: msg.id, result: { thread: { id: tid }, model: 'gpt-5' } });
    if (msg.method === 'thread/resume' && resumePreTurnUsage) {
      send({ method: 'thread/tokenUsage/updated', params: { threadId: tid, tokenUsage: resumePreTurnUsage } });
    }
    return;
  }
  if (msg.method === 'turn/start') {
    const idx = turnCount++;
    const raw = turns[Math.min(idx, turns.length - 1)];
    const frames = Array.isArray(raw) ? raw : [raw];
    const tid = 'turn-' + process.pid + '-' + idx;
    send({ id: msg.id, result: { turn: { id: tid } } });
    send({ method: 'turn/started', params: { threadId: msg.params.threadId, turn: { id: tid } } });
    setTimeout(() => {
      if (${Boolean(opts.compact)}) {
        const params = { threadId: msg.params.threadId, turnId: tid, item: { type: 'contextCompaction', id: 'compact-a' } };
        send({ method: 'item/started', params });
        send({ method: 'item/completed', params });
      }
      for (const u of frames) {
        send({ method: 'thread/tokenUsage/updated', params: { threadId: msg.params.threadId, turnId: tid, tokenUsage: u } });
      }
      send({ method: 'item/agentMessage/delta', params: { threadId: msg.params.threadId, turnId: tid, delta: 'pid=' + process.pid + ':turn=' + idx } });
      send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: tid, status: 'completed' } } });
    }, 5);
  }
});
`,
		{ mode: 0o755 },
	);
	return p;
}

function writeScriptedFakeClaude(
	dir: string,
	name: string,
	turns: Array<{ inputTokens: number; outputTokens: number; costUsd?: number; contextWindow?: number; child?: boolean }>,
): string {
	const p = path.join(dir, name);
	fs.writeFileSync(
		p,
		`#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const turns = ${JSON.stringify(turns)};
let turnCount = 0;
const sid = 'claude-sess-' + process.pid;
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    const sub = msg.request?.subtype;
    const resp = sub === 'get_status'
      ? { sections: [{ title: 'Session', rows: [{ label: 'Session ID', value: sid }] }] }
      : { applied: {} };
    send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: resp } });
    return;
  }
  if (msg.type === 'user') {
    const idx = turnCount++;
    const t = turns[Math.min(idx, turns.length - 1)];
    if (t.contextWindow) {
      send({ type: 'system', subtype: 'status', status: 'compacting' });
      send({ type: 'system', subtype: 'status', compact_result: 'failed', compact_error: 'too short' });
      send({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto' } });
    }
    if (t.child) {
      send({ type: 'assistant', parent_tool_use_id: 'task-' + idx,
        message: { id: 'child-' + idx, model: 'claude-sonnet-4-6', content: [{type:'text', text:'child'}],
          usage: { input_tokens: 5000, output_tokens: 250, cache_read_input_tokens: 50 } } });
    }
    const text = msg.message.content?.some?.(b => b.type === 'image')
      ? JSON.stringify({ content: msg.message.content, args: process.argv.slice(2), uploads: process.env.LEAF_UPLOADS_DIR })
      : 'pid=' + process.pid + ':turn=' + idx;
    send({
      type: 'assistant',
      message: {
        id: 'msg-' + idx,
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text }],
        usage: { input_tokens: t.inputTokens, output_tokens: t.outputTokens },
      },
    });
    send({
      type: 'result',
      subtype: 'success',
      session_id: sid,
      result: text,
      is_error: false,
      ...(t.contextWindow ? { modelUsage: { 'claude-sonnet-4-6': { contextWindow: t.contextWindow } } } : {}),
      ...(t.costUsd !== undefined ? { total_cost_usd: t.costUsd } : {}),
      usage: { input_tokens: t.inputTokens, output_tokens: t.outputTokens },
    });
  }
});
`,
		{ mode: 0o755 },
	);
	return p;
}

function writeWedgedSigtermIgnoringCodex(dir: string, name: string, startedMarkerFile: string): string {
	const file = path.join(dir, name);
	const body = `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';

process.on('SIGTERM', () => {});

let threadId = 'thr_wedged_r56_3';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => { try { process.stdout.write(JSON.stringify(obj) + '\\n'); } catch {} };

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { userAgent: 'fake-wedged-codex/1.0' } });
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: threadId }, model: msg.params?.model ?? 'gpt-5', cwd: msg.params?.cwd ?? process.cwd() } });
  } else if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turn: { id: 'turn_1', status: 'inProgress', items: [], error: null } } });
    try { fs.writeFileSync(${JSON.stringify(startedMarkerFile)}, String(process.pid)); } catch {}
  }
});
setInterval(() => {}, 60_000);
`;
	fs.writeFileSync(file, body, { mode: 0o755 });
	return file;
}

describe("delegate RPC runner: fail-closed sandboxMode clamping", () => {
	it("clamps explicit workspace_write sandboxMode to read_only in DelegateAdapter.run when writeScope=[]", async () => {
		const tmp = await makeTempDir("leaf-execd-ro-clamp-");
		const captured: HarnessOpenOptions[] = [];
		const origOpen = MockHarnessDriver.prototype.open;
		MockHarnessDriver.prototype.open = async function patchedOpen(opts: HarnessOpenOptions) {
			captured.push(opts);
			return origOpen.call(this, opts);
		};
		try {
			const adapter = createDelegateAdapter({ ...process.env });
			const sandbox = createSandboxDriver({ env: { LEAF_SANDBOX_MODE: "local" } });

			const r1 = await adapter.run({ provider: "mock", prompt: "inspect only", cwd: tmp, sandboxMode: "read_only" });
			assert.equal(r1.exitCode, 0);
			assert.equal(captured[0]?.sandboxMode, "read_only");

			const r2 = await adapter.run({
				provider: "mock",
				prompt: "inspect only via empty writeScope",
				cwd: tmp,
				sandboxMode: "workspace_write",
				sandbox: { driver: sandbox, policy: { worktreeRoot: tmp, writeScope: [] } },
			});
			assert.equal(r2.exitCode, 0);
			assert.equal(captured[1]?.sandboxMode, "read_only");
		} finally {
			MockHarnessDriver.prototype.open = origOpen;
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("clamps explicit workspace_write sandboxMode to read_only in runExecdDelegate when writeScope=[] or sandboxMode=read_only", async () => {
		const tmp = await makeTempDir("leaf-execd-rpc-ro-clamp-");
		const captured: HarnessOpenOptions[] = [];
		const origOpen = MockHarnessDriver.prototype.open;
		MockHarnessDriver.prototype.open = async function patchedOpen(opts: HarnessOpenOptions) {
			captured.push(opts);
			return origOpen.call(this, opts);
		};
		const admission = createTestAdmissionController({ maxConcurrency: 4, cgroupRoot: null });
		const sandbox = createSandboxDriver({ env: { LEAF_SANDBOX_MODE: "local" } });
		const activeDelegates = new Map<string, ActiveDelegateEntry>();
		const makeCtx = (rawParams: Record<string, unknown>) => ({
			rawParams,
			onEvent: () => {},
			owner: { connId: "c1" },
			env: { ...process.env, LEAF_SANDBOX_MODE: "local" },
			socketPath: path.join(tmp, "execd.sock"),
			admission,
			sandbox,
			activeDelegates,
			validationError: (code: string, message: string) => new Error(`${code}: ${message}`),
			validateWorktree: (wt: string, wd: string) => ({ realWorktreeRoot: wt, realWorkDir: wd }),
			filterEnv: filterRuntimeEnv,
		});

		try {
			const res1 = await runExecdDelegate(makeCtx({
				provider: "mock", prompt: "empty writeScope review", worktreeRoot: tmp, workDir: tmp,
				writeScope: [], sandboxMode: "workspace_write",
			}));
			assert.equal(res1.exitCode, 0);
			assert.equal(captured[0]?.sandboxMode, "read_only");

			const capturedValidateScopes: (readonly string[])[] = [];
			const capturedRunReqs: DelegateRunRequest[] = [];
			const origAdapterRun = DelegateAdapter.prototype.run;
			DelegateAdapter.prototype.run = async function patchedRun(req: DelegateRunRequest) {
				capturedRunReqs.push(req);
				return origAdapterRun.call(this, req);
			};
			try {
				const res2 = await runExecdDelegate({
					...makeCtx({
						provider: "mock", prompt: "sandboxMode read_only direct RPC", worktreeRoot: tmp, workDir: tmp,
						sandboxMode: "read_only",
					}),
					validateWorktree: (wt: string, wd: string, ws: readonly string[]) => {
						capturedValidateScopes.push(ws);
						return { realWorktreeRoot: wt, realWorkDir: wd };
					},
				});
				assert.equal(res2.exitCode, 0);
				assert.deepEqual(capturedValidateScopes[0], []);
				assert.deepEqual(capturedRunReqs[0]?.sandbox?.policy.writeScope, []);
				assert.equal(capturedRunReqs[0]?.sandboxMode, "read_only");
				assert.equal(captured[1]?.sandboxMode, "read_only");

				for (const [writeScope, expected] of [[["", "  "], []], [["src", ""], ["src"]]] as const) {
					await runExecdDelegate(makeCtx({
						provider: "mock", prompt: "scope check", worktreeRoot: tmp, workDir: tmp,
						writeScope, sandboxMode: "workspace_write",
					}));
					const req = capturedRunReqs.at(-1);
					assert.deepEqual(req?.sandbox?.policy.writeScope, expected);
					assert.equal(req?.sandboxMode, expected.length ? "workspace_write" : "read_only");
				}
			} finally {
				DelegateAdapter.prototype.run = origAdapterRun;
			}
		} finally {
			MockHarnessDriver.prototype.open = origOpen;
			await admission.close().catch(() => {});
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("forwards clamped read_only extraArgs on default claude OAR route in DelegateAdapter.run", async () => {
		const tmp = await makeTempDir("leaf-execd-claude-oar-ro-");
		const captured: HarnessOpenOptions[] = [];
		const mockDriver = new MockHarnessDriver();
		const origOarOpen = OarClaudeDriver.prototype.open;
		OarClaudeDriver.prototype.open = async function patchedOarOpen(opts: HarnessOpenOptions) {
			captured.push(opts);
			return mockDriver.open({ ...opts, sandboxMode: "read_only" });
		};
		try {
			const adapter = createDelegateAdapter({ ...process.env });
			const res = await adapter.run({
				provider: "claude",
				prompt: "inspect only",
				cwd: tmp,
				sandboxMode: "read_only",
				extraArgs: [
					"--dangerously-skip-permissions",
					"--allow-dangerously-skip-permissions",
					"--permission-mode",
					"bypassPermissions",
					"--disallowed-tools=Bash",
				],
			});
			assert.equal(res.exitCode, 0);
			assert.equal(captured.length, 1);
			const forwarded = captured[0]?.extraArgs ?? [];
			assert.equal(forwarded.includes("--dangerously-skip-permissions"), false);
			assert.equal(forwarded.includes("--allow-dangerously-skip-permissions"), false);
			assert.equal(forwarded.includes("bypassPermissions"), false);
			assert.equal(forwarded[forwarded.indexOf("--permission-mode") + 1], "plan");
			const disallowedTok = forwarded.find((a) => a.startsWith("--disallowed-tools="));
			assert.ok(disallowedTok);
			const tools = disallowedTok.slice("--disallowed-tools=".length).split(",");
			for (const reqTool of CLAUDE_RO_DISALLOWED) assert.ok(tools.includes(reqTool));
			assert.ok(tools.includes("Bash"));
		} finally {
			OarClaudeDriver.prototype.open = origOarOpen;
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

describe("delegate RPC runner: JSONL exitCode semantics and tool_updated streaming", () => {
	const agySuccess = { event: "result", result: { status: "SUCCESS", response: "done", usage: { input_tokens: 10, output_tokens: 5 } } };
	const slowExit = "setTimeout(() => process.exit(0), 10_000);";
	async function runAgyExit(
		frame: Record<string, unknown>,
		afterResult: string,
		options: Pick<DelegateRunRequest, "signal" | "timeoutMs" | "onEvent"> = {},
	) {
		const tmp = await makeTempDir("leaf-agy-exit-");
		try {
			const bin = await writeExecScript(tmp, "agy.mjs", `#!/usr/bin/env node
import { writeSync } from "node:fs";
writeSync(1, JSON.stringify(${JSON.stringify(frame)}) + "\\n");
${afterResult}
`);
			const adapter = createDelegateAdapter({ ...process.env, LEAF_DELEGATE_AGY_BIN: bin, LEAF_HARNESS_DRIVER: "agy-stream-json" });
			let childPid = 0;
			const res = await adapter.run({
				provider: "agy", prompt: "test", cwd: tmp, killGraceMs: 100,
				onSpawn: (pid) => { childPid = pid; }, ...options,
			});
			assert.ok(childPid > 0 && !isPidAlive(childPid), "agy must be reaped before returning");
			return res;
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	}

	describe("agy exit drain semantics", { concurrency: 4 }, () => {
	it("reclaims slow agy after explicit SUCCESS without reporting a failed exit", async () => {
		const res = await runAgyExit(agySuccess, slowExit);
		assert.equal(res.exitCode, 0);
		assert.equal(res.signal, null);
		assert.equal(res.text, "done");
		assert.equal(res.usage?.totalTokens, 15);
		assert.equal(res.structuredFailure, undefined);
		assert.deepEqual(res.events.filter(e => e.type === "exit").map(e => [e.exitCode, e.signal, e.aborted, e.timedOut]), [[0, null, false, false]]);
	});

	it("preserves agy exit 7, real signals and missing terminal frames", async () => {
		const failed = await runAgyExit(agySuccess, "process.exit(7);");
		assert.equal(failed.finalText, "done");
		assert.equal(failed.exitCode, 7);
		if (process.platform !== "win32") {
			for (const signal of ["SIGTERM", "SIGKILL"]) {
				const killed = await runAgyExit(agySuccess, `process.kill(process.pid, "${signal}");`);
				assert.equal(killed.finalText, "done");
				assert.equal(killed.exitCode, null);
				assert.equal(killed.signal, signal);
			}
			const trapped = await runAgyExit(agySuccess, `process.on("SIGTERM", () => process.exit(7)); ${slowExit}`);
			assert.equal(trapped.exitCode, 7, "a TERM handler's non-zero exit must survive reclamation");
		}
		const missing = await runAgyExit({ type: "text_delta", text: "partial" }, "process.exit(0);");
		assert.equal(missing.exitCode, 1);
		assert.equal(missing.structuredFailure?.code, "missing_result_frame");
	});

	it("does not promote ambiguous or errored agy results on slow exit", async () => {
		const [ambiguous, failed, outerError, lateError] = await Promise.all([
			runAgyExit({ event: "result", result: { response: "done" } }, slowExit),
			runAgyExit({ event: "result", result: { ...agySuccess.result, errors: ["failed"] } }, slowExit),
			runAgyExit({ ...agySuccess, error: "failed" }, slowExit),
			runAgyExit(agySuccess, `console.log(JSON.stringify({ type: "error", message: "failed" })); ${slowExit}`),
		]);
		assert.notEqual(ambiguous.exitCode, 0);
		assert.notEqual(failed.exitCode, 0);
		assert.ok(failed.structuredFailure);
		assert.notEqual(outerError.exitCode, 0);
		assert.notEqual(lateError.exitCode, 0);
	});

	it("keeps cancellation and timeout during agy exit drain", async () => {
		const ac = new AbortController();
		const [cancelled, timeout] = await Promise.all([
			runAgyExit(agySuccess, slowExit, {
				signal: ac.signal,
				onEvent: (ev) => { if (ev.type === "final_text") ac.abort(); },
			}),
			runAgyExit(agySuccess, slowExit, { timeoutMs: 350 }),
		]);
		assert.equal(cancelled.aborted, true);
		assert.notEqual(cancelled.exitCode, 0);
		assert.equal(timeout.finalText, "done");
		assert.equal(timeout.timedOut, true);
		assert.notEqual(timeout.exitCode, 0);
	});
	});

	it("forces exitCode=1 when CLI emits is_error=true result frame yet exits OS status 0", async () => {
		const tmp = await makeTempDir("leaf-rpc-iserror-");
		try {
			const mockCli = await writeExecScript(tmp, "mock-is-error.mjs", `#!/usr/bin/env node
console.log(JSON.stringify({ type: "result", is_error: true, result: "API error 429 rate limited" }));
process.exit(0);
`);
			const adapter = createDelegateAdapter({
				...process.env,
				LEAF_DELEGATE_CLAUDE_BIN: mockCli,
				LEAF_DELEGATE_CLAUDE_ARGS: '["{{prompt}}"]',
			});
			const events: DelegateEvent[] = [];
			const res = await adapter.run({ provider: "claude", prompt: "hello", cwd: tmp, onEvent: (ev) => events.push(ev) });

			assert.equal(res.exitCode, 1);
			assert.ok(res.error?.includes("429"));
			const exitEv = events.find((e) => e.type === "exit");
			assert.ok(exitEv && exitEv.type === "exit" && exitEv.exitCode === 1);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("forces exitCode=1 when CLI emits error or account_fatal frame yet exits OS status 0", async () => {
		const tmp = await makeTempDir("leaf-rpc-errframe-");
		try {
			const errCli = await writeExecScript(tmp, "mock-error-frame.mjs", `#!/usr/bin/env node
console.log(JSON.stringify({ type: "error", message: "upstream model unavailable" }));
process.exit(0);
`);
			const fatalCli = await writeExecScript(tmp, "mock-fatal-frame.mjs", `#!/usr/bin/env node
console.log(JSON.stringify({ type: "account_fatal", statusCode: 403, message: "PERMISSION_DENIED account disabled" }));
process.exit(0);
`);
			const adapter = createDelegateAdapter(process.env);
			const errRes = await adapter.run({
				provider: "custom", prompt: "run", cwd: tmp,
				customSpec: { bin: errCli, argsTemplate: [], outputFormat: "jsonl" },
			});
			assert.equal(errRes.exitCode, 1);
			assert.ok(errRes.error?.includes("upstream model unavailable"));

			const fatalRes = await adapter.run({
				provider: "custom", prompt: "run", cwd: tmp,
				customSpec: { bin: fatalCli, argsTemplate: [], outputFormat: "jsonl" },
			});
			assert.equal(fatalRes.exitCode, 1);
			assert.ok(fatalRes.accountFatal);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("keeps exitCode=0 for a completed turn even if an intermediate tool_result had is_error=true", async () => {
		const tmp = await makeTempDir("leaf-rpc-ok-");
		try {
			const okCli = await writeExecScript(tmp, "mock-tool-recover.mjs", `#!/usr/bin/env node
console.log(JSON.stringify({ type: "tool_result", tool_use_id: "t1", name: "bash", is_error: true, content: "exit 1" }));
console.log(JSON.stringify({ type: "result", is_error: false, result: "recovered cleanly" }));
process.exit(0);
`);
			const adapter = createDelegateAdapter({
				...process.env,
				LEAF_DELEGATE_CLAUDE_BIN: okCli,
				LEAF_DELEGATE_CLAUDE_ARGS: '["{{prompt}}"]',
			});
			const res = await adapter.run({ provider: "claude", prompt: "recover", cwd: tmp });

			assert.equal(res.exitCode, 0);
			assert.equal(res.error, undefined);
			assert.ok(res.text.includes("recovered cleanly"));
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("does not force exitCode=1 when a cancelled, aborted, or timed-out turn emits is_error=true", async () => {
		const tmp = await makeTempDir("leaf-rpc-cancel-");
		try {
			const cancelCli = await writeExecScript(tmp, "mock-cancelled.mjs", `#!/usr/bin/env node
console.log(JSON.stringify({ type: "result", is_error: true, result: "Request was cancelled by user" }));
process.exit(0);
`);
			const cancelAdapter = createDelegateAdapter({
				...process.env,
				LEAF_DELEGATE_CLAUDE_BIN: cancelCli,
				LEAF_DELEGATE_CLAUDE_ARGS: '["{{prompt}}"]',
			});
			const cancelRes = await cancelAdapter.run({ provider: "claude", prompt: "cancel-me", cwd: tmp });
			assert.equal(cancelRes.exitCode, 0);
			assert.equal(cancelRes.error, undefined);

			const trapCli = await writeExecScript(tmp, "mock-trap-cancel.mjs", `#!/usr/bin/env node
process.on("SIGTERM", () => {
  console.log(JSON.stringify({ type: "result", is_error: true, result: "execution interrupted" }));
  process.exit(0);
});
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-trap" }));
setInterval(() => {}, 1000);
`);
			const trapAdapter = createDelegateAdapter({
				...process.env,
				LEAF_DELEGATE_CLAUDE_BIN: trapCli,
				LEAF_DELEGATE_CLAUDE_ARGS: '["{{prompt}}"]',
			});

			const ac = new AbortController();
			const abortRes = await trapAdapter.run({
				provider: "claude",
				prompt: "abort-me",
				cwd: tmp,
				signal: ac.signal,
				onEvent: (ev) => { if (ev.type === "session") ac.abort("caller-stop"); },
			});
			assert.equal(abortRes.aborted, true);
			assert.notEqual(abortRes.exitCode, 1);

			const timeoutRes = await trapAdapter.run({ provider: "claude", prompt: "timeout-me", cwd: tmp, timeoutMs: 120 });
			assert.equal(timeoutRes.timedOut, true);
			assert.notEqual(timeoutRes.exitCode, 1);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("streams agy step_update tool_call RUNNING/GENERATING frames as tool_updated DelegateEvents without duplicate step_update", async () => {
		const tmp = await makeTempDir("leaf-tool-updated-agy-");
		try {
			const mockAgy = await writeExecScript(tmp, "mock-agy-tool-updated.mjs", `#!/usr/bin/env node
console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "tool_call", call_id: "call-build-1", tool_name: "run_command", input: { command: "npm test" }, state: "RUNNING" } }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "tool_call", call_id: "call-build-1", state: "RUNNING" } }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "tool_call", call_id: "call-build-1", state: "GENERATING" } }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "tool_result", call_id: "call-build-1", tool_name: "run_command", output: "all green", is_error: false } }));
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "build succeeded" } }));
`);
			const adapter = createDelegateAdapter({ ...process.env, LEAF_DELEGATE_AGY_BIN: mockAgy, LEAF_HARNESS_DRIVER: "agy-stream-json" });
			const streamed: DelegateEvent[] = [];
			const res = await adapter.run({ provider: "agy", prompt: "run build", cwd: tmp, onEvent: (ev) => streamed.push(ev) });

			assert.equal(res.exitCode, 0);
			const toolUpdates = streamed.filter(
				(e): e is Extract<DelegateEvent, { type: "tool_updated" }> => e.type === "tool_updated",
			);
			assert.equal(toolUpdates.length, 2);
			assert.equal(toolUpdates[0]!.callId, "call-build-1");
			assert.equal(toolUpdates[0]!.progress, "running");
			assert.equal(typeof toolUpdates[0]!.ts, "number");
			assert.equal(toolUpdates[1]!.callId, "call-build-1");
			assert.equal(toolUpdates[1]!.progress, "generating");
			assert.equal(res.events.filter((e) => e.type === "tool_updated").length, 2);
			assert.equal(streamed.filter((e) => e.type === "step_update").length, 0);
			assert.equal(streamed.filter((e) => e.type === "tool_use").length, 1);
			assert.equal(streamed.filter((e) => e.type === "tool_result").length, 1);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("streams claude split-assistant tool_updated input frames as DelegateEvent with unwrapped input", async () => {
		const tmp = await makeTempDir("leaf-tool-updated-claude-");
		try {
			const mockClaude = await writeExecScript(tmp, "mock-claude-tool-updated.mjs", `#!/usr/bin/env node
console.log(JSON.stringify({ type: "stream_event", event: { type: "message_start", message: { id: "msg_01", usage: { input_tokens: 100, output_tokens: 1 } } } }));
console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", id: "tu_1", name: "Read", input: {} } } }));
console.log(JSON.stringify({ type: "assistant", message: { id: "msg_01", content: [{ type: "tool_use", id: "tu_1", name: "Read", input: { file_path: "src/app.ts" } }], usage: { input_tokens: 100, output_tokens: 20 } } }));
console.log(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_1", content: "ok" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", result: "done", is_error: false }));
`);
			const adapter = createDelegateAdapter({
				...process.env,
				LEAF_DELEGATE_CLAUDE_BIN: mockClaude,
				LEAF_DELEGATE_CLAUDE_ARGS: '["--print","{{prompt}}"]',
			});
			const streamed: DelegateEvent[] = [];
			const res = await adapter.run({ provider: "claude", prompt: "inspect app", cwd: tmp, onEvent: (ev) => streamed.push(ev) });

			assert.equal(res.exitCode, 0);
			const toolUpdates = streamed.filter(
				(e): e is Extract<DelegateEvent, { type: "tool_updated" }> => e.type === "tool_updated",
			);
			assert.equal(toolUpdates.length, 1);
			assert.equal(toolUpdates[0]!.callId, "tu_1");
			assert.deepEqual(toolUpdates[0]!.input, { file_path: "src/app.ts" });
			assert.equal(typeof toolUpdates[0]!.ts, "number");
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("streams OAR codex commandExecution outputDelta progress as tool_updated DelegateEvents", async () => {
		const tmp = await makeTempDir("leaf-tool-updated-codex-");
		try {
			const mockCodex = await writeExecScript(tmp, "mock-codex-progress.mjs", `#!/usr/bin/env node
import readline from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") { send({ id: msg.id, result: { userAgent: "codex/0.172.0" } }); return; }
  if (msg.method === "initialized") return;
  if (msg.method === "thread/start" || msg.method === "thread/resume") { send({ id: msg.id, result: { thread: { id: "thr-i4285" } } }); return; }
  if (msg.method === "turn/start") {
    send({ id: msg.id, result: { turn: { id: "t1" } } });
    send({ method: "turn/started", params: { threadId: "thr-i4285", turn: { id: "t1" } } });
    send({ method: "item/completed", params: { threadId: "thr-i4285", turnId: "t1", item: { id: "m0", type: "agentMessage", text: "checking" } } });
    send({ method: "item/started", params: { threadId: "thr-i4285", turnId: "t1", item: { id: "cmd-1", type: "commandExecution", command: "npm test" } } });
    send({ method: "item/commandExecution/outputDelta", params: { threadId: "thr-i4285", turnId: "t1", itemId: "cmd-1", delta: "running suite 1/2\\n" } });
    send({ method: "item/commandExecution/outputDelta", params: { threadId: "thr-i4285", turnId: "t1", itemId: "cmd-1", delta: "running suite 2/2\\n" } });
    send({ method: "item/completed", params: { threadId: "thr-i4285", turnId: "t1", item: { id: "cmd-1", type: "commandExecution", command: "npm test", aggregatedOutput: "pass\\n", exitCode: 0 } } });
    send({ method: "item/completed", params: { threadId: "thr-i4285", turnId: "t1", item: { id: "m1", type: "agentMessage", text: "tests passed" } } });
    send({ method: "turn/completed", params: { threadId: "thr-i4285", turn: { id: "t1", status: "completed" } } });
  }
});
`);
			const adapter = createDelegateAdapter({ ...process.env, LEAF_DELEGATE_CODEX_BIN: mockCodex });
			try {
				const streamed: DelegateEvent[] = [];
				const res = await adapter.run({
					provider: "codex", prompt: "run tests", cwd: tmp, ephemeralHome: true,
					onEvent: (ev) => streamed.push(ev),
				});
				assert.equal(res.exitCode, 0);
				// the last message also arrives as finalText.
				assert.equal(res.text, "checking\n\ntests passed");
				const toolUpdates = streamed.filter(
					(e): e is Extract<DelegateEvent, { type: "tool_updated" }> => e.type === "tool_updated",
				);
				assert.ok(toolUpdates.length >= 2);
				assert.equal(toolUpdates[0]!.callId, "cmd-1");
				assert.ok(toolUpdates.some((e) => e.progress?.includes("running suite 1/2")));
				assert.ok(toolUpdates.some((e) => e.progress?.includes("running suite 2/2")));
			} finally {
				await adapter.dispose();
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("execd passes upload URLs and read grants to Claude OAR", async (t) => {
		const tmp = fs.realpathSync(await makeTempDir("leaf-uploads-claude-"));
		const workDir = path.join(tmp, "worktree");
		const uploads = path.join(tmp, "uploads");
		const images = path.join(uploads, "images");
		const hash = "b".repeat(64);
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
		for (const dir of [workDir, images]) fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(images, hash + ".png"), Buffer.from(png, "base64"));
		fs.truncateSync(path.join(images, hash + ".png"), 11 * 1024 * 1024);
		const socketPath = path.join(tmp, "execd.sock");
		const fakeClaude = writeScriptedFakeClaude(tmp, "mock-claude.mjs", [{ inputTokens: 1, outputTokens: 1 }]);
		const daemon = createTestExecdDaemon({
			socketPath, sandboxMode: tryResolveLiveBwrap() ? "strict" : "local", worktreeGc: false, log: () => {},
			env: { PATH: process.env.PATH, HOME: tmp, LEAF_DELEGATE_CLAUDE_BIN: fakeClaude },
		}, t);
		await daemon.start();
		const client = createExecdClient({ socketPath });
		t.after(async () => {
			await client.close().catch(() => {});
		});
		try {
			const res = await client.runDelegate({
				provider: "claude", prompt: "inspect", worktreeRoot: workDir, actorId: "worker-images", ephemeralHome: true,
				runtimeEnv: { LEAF_UPLOADS_DIR: uploads }, imageUrls: ["/api/images/" + hash, "/api/images/" + "c".repeat(64)],
				sandboxPolicy: { roBinds: [images] }, sandboxMode: "workspace_write",
			});
			assert.equal(res.exitCode, 0, res.error ?? res.stderr);
			const report = JSON.parse(res.text);
			assert.equal(report.uploads, uploads);
			assert.ok(report.args.includes("--allowedTools"));
			const encoded = report.content.find((b: { type: string }) => b.type === "image").source.data;
			assert.ok(encoded.length > 0 && encoded.length <= 5_000_000);
			assert.match(report.content.find((b: { type: string }) => b.type === "text").text, /code="READ_FAILED"/);
			assert.deepEqual(fs.readdirSync(images), [hash + ".png"]);
		} finally {
			await client.close().catch(() => {});
			await daemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("AGY child reads external uploads via execd RPC without switching workspace or granting writes", async (t) => {
		const tmp = fs.realpathSync(await makeTempDir("leaf-uploads-rpc-"));
		const strict = Boolean(tryResolveLiveBwrap());
		const workDir = path.join(tmp, "worktree");
		const uploads = path.join(tmp, "external uploads");
		const files = path.join(uploads, "files");
		const attachments = path.join(tmp, "attachments");
		const images = path.join(uploads, "images");
		for (const dir of [workDir, files, images, attachments]) await fsp.mkdir(dir, { recursive: true });
		const hash = "f".repeat(64);
		const source = path.join(images, hash + ".png");
		const png = await fsp.readFile(new URL("../../../apps/console/e2e/golden/01-overview-3pane.png", import.meta.url));
		await fsp.writeFile(source, png);
		await fsp.writeFile(path.join(files, "note.md"), "visible");
		const socketPath = path.join(tmp, "execd.sock");
		const mockAgy = await writeExecScript(tmp, "mock-agy.mjs", `#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const line = await new Promise(resolve => rl.once("line", resolve));
rl.close();
const text = JSON.parse(line).message.content;
const screen = text.slice(text.indexOf("] (") + 3, text.lastIndexOf(")"));
const image = fs.readFileSync(screen);
const note = fs.readFileSync(path.join(process.env.LEAF_UPLOADS_DIR, "files", "note.md"), "utf8");
let writable = false;
try {
  const fd = fs.openSync(path.join(process.env.LEAF_UPLOADS_DIR, "files", "note.md"), "r+");
  fs.closeSync(fd);
  writable = true;
} catch {}
const response = JSON.stringify({ note, writable, screen, magic: image.toString("ascii", 8, 12), bytes: image.length,
  cwd: process.cwd(), attachments: process.env.LEAF_ATTACHMENTS_DIR, args: process.argv.slice(2) });
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response } }));
`);
		const daemon = createTestExecdDaemon({
			socketPath, sandboxMode: strict ? "strict" : "local", worktreeGc: false, log: () => {},
			env: { PATH: process.env.PATH, HOME: tmp, LEAF_DELEGATE_AGY_BIN: mockAgy, LEAF_HARNESS_DRIVER: "agy-stream-json" },
		}, t);
		await daemon.start();
		const client = createExecdClient({ socketPath });
		t.after(async () => {
			await client.close().catch(() => {});
		});
		try {
			const res = await client.runDelegate({
				provider: "agy", prompt: `read [image: shot] (${source})`, worktreeRoot: workDir, actorId: "worker-uploads", ephemeralHome: true,
				imageUrls: ["/api/images/" + hash],
				runtimeEnv: { LEAF_UPLOADS_DIR: uploads, LEAF_ATTACHMENTS_DIR: attachments },
				sandboxPolicy: { roBinds: [files, images, attachments] },
			});
			assert.equal(res.exitCode, 0, res.stderr);
			const report = JSON.parse(res.text);
			assert.equal(report.note, "visible");
			assert.equal(report.magic, "WEBP");
			assert.ok(report.bytes < png.length);
			assert.equal(fs.existsSync(report.screen), false);
			assert.deepEqual(await fsp.readFile(source), png);
			if (strict) assert.equal(report.writable, false);
			assert.equal(report.attachments, attachments);
			assert.equal(report.cwd, fs.realpathSync(workDir));
			assert.ok(!report.args.includes("--add-dir"));
		} finally {
			await client.close().catch(() => {});
			await daemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("default AGY delegate routes to oar-agy ACP and delivers native pre-compressed WebP image blocks over execd RPC", async (t) => {
		const tmp = fs.realpathSync(await makeTempDir("leaf-uploads-oar-agy-"));
		const workDir = path.join(tmp, "worktree");
		const uploads = path.join(tmp, "uploads");
		const images = path.join(uploads, "images");
		for (const dir of [workDir, images]) await fsp.mkdir(dir, { recursive: true });
		const hash = "e".repeat(64);
		const source = path.join(images, hash + ".png");
		const png = await fsp.readFile(new URL("../../../apps/console/e2e/golden/01-overview-3pane.png", import.meta.url));
		await fsp.writeFile(source, png);
		const socketPath = path.join(tmp, "execd.sock");
		const mockAgyAcp = await writeExecScript(tmp, "mock-agy-acp.mjs", `#!/usr/bin/env node
import readline from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "acp-rpc-1", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] }] } });
  } else if (msg.method === "session/set_config_option") {
    const configOptions = [{ id: "model", name: "Model", type: "select", currentValue: msg.params.value, options: [{ value: msg.params.value, name: msg.params.value }] }];
    send({ method: "session/update", params: { sessionId: "acp-rpc-1", update: { sessionUpdate: "config_option_update", configOptions } } });
    send({ id: msg.id, result: { configOptions } });
  } else if (msg.method === "session/prompt") {
    const blocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
    const img = blocks.find((b) => b && b.type === "image");
    const report = JSON.stringify({
      argv: process.argv.slice(2),
      blockTypes: blocks.map((b) => b?.type),
      mimeType: img?.mimeType ?? null,
      dataBytes: typeof img?.data === "string" ? Buffer.from(img.data, "base64").length : 0,
    });
    send({ method: "session/update", params: { sessionId: "acp-rpc-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: report } } } });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`);
		const daemon = createTestExecdDaemon({
			socketPath, sandboxMode: "local", worktreeGc: false, log: () => {},
			env: { PATH: process.env.PATH, HOME: tmp, LEAF_DELEGATE_AGY_BIN: mockAgyAcp },
		}, t);
		await daemon.start();
		const client = createExecdClient({ socketPath });
		t.after(async () => {
			await client.close().catch(() => {});
		});
		try {
			const res = await client.runDelegate({
				provider: "agy", prompt: "inspect screenshot", worktreeRoot: workDir, actorId: "worker-acp-images", ephemeralHome: true,
				imageUrls: ["/api/images/" + hash],
				runtimeEnv: { LEAF_UPLOADS_DIR: uploads },
				sandboxPolicy: { roBinds: [images] },
			});
			assert.equal(res.exitCode, 0, res.error ?? res.stderr);
			const report = JSON.parse(res.text) as { argv: string[]; blockTypes: string[]; mimeType: string | null; dataBytes: number };
			assert.equal(report.argv[0], "acp");
			assert.ok(report.blockTypes.includes("image"), `expected native ACP image block, got ${JSON.stringify(report.blockTypes)}`);
			assert.equal(report.mimeType, "image/webp");
			assert.ok(report.dataBytes > 0 && report.dataBytes < png.length);
		} finally {
			await client.close().catch(() => {});
			await daemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("forwards Codex and Claude OAR windows and native compaction over daemon RPC", async (t) => {
		const tmp = await makeTempDir("leaf-i4722-");
		const socketPath = path.join(tmp, "execd.sock");
		const codex = writeScriptedFakeCodex(tmp, "codex.mjs", {
			compact: true,
			turns: [{ total: { inputTokens: 300_000, outputTokens: 400 }, last: { totalTokens: 152_000 }, modelContextWindow: 258_400, cost_usd: 0.12 }],
		});
		const claude = writeScriptedFakeClaude(tmp, "claude.mjs", [
			{ inputTokens: 1200, outputTokens: 100, costUsd: 0.04, contextWindow: 200_000, child: true },
		]);
		const daemon = createTestExecdDaemon({
			socketPath, sandboxMode: "local", worktreeGc: false, log: () => {},
			env: { PATH: process.env.PATH, HOME: tmp, LEAF_DELEGATE_CODEX_BIN: codex, LEAF_DELEGATE_CLAUDE_BIN: claude },
		}, t);
		await daemon.start();
		const client = createExecdClient({ socketPath });
		t.after(async () => {
			await client.close().catch(() => {});
		});
		try {
			for (const provider of ["codex", "claude"] as const) {
				const stream: DelegateEvent[] = [];
				const res = await client.runDelegate({
					provider, prompt: "test", actorId: "worker-" + provider, worktreeRoot: tmp, cwd: tmp, ephemeralHome: true,
				}, (ev) => stream.push(ev));
				assert.equal(res.exitCode, 0, res.error ?? res.stderr);
				const window = provider === "codex" ? 258_400 : 200_000;
				const updates = stream.filter((ev) => ev.type === "usage");
				assert.equal(updates.at(-1)?.contextWindow, window);
				assert.equal(res.usage?.contextWindow, window);
				assert.equal(res.usage?.contextTokens, provider === "codex" ? 152_000 : 1200);
				assert.equal(res.usage?.costUsd, provider === "codex" ? 0.12 : 0.04);
				const compactions = stream.filter((ev) => ev.type === "compaction_updated");
				assert.deepEqual(compactions.map((ev) => ev.phase), provider === "codex" ? ["started", "completed"] : ["started", "failed", "completed"]);
				assert.deepEqual(res.events.filter((ev) => ev.type === "compaction_updated"), compactions);
				if (provider === "claude") {
					assert.equal(res.usage?.inputTokens, 6200);
					assert.equal(res.usage?.outputTokens, 350);
					assert.equal(res.usage?.cacheReadTokens, 50);
					assert.equal(compactions[1]?.reason, "too short");
					assert.equal(compactions[2]?.trigger, "auto");
				}
			}
		} finally {
			await client.close().catch(() => {});
			await daemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	describe("tool descendant sampling matrix", { concurrency: 3 }, () => {
		const realSetInterval = globalThis.setInterval;
		before(() => {
			globalThis.setInterval = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
				realSetInterval(fn, ms === 240_000 ? 45 : ms, ...args)) as typeof setInterval;
		});
		after(() => {
			globalThis.setInterval = realSetInterval;
		});

		for (const sandboxMode of ["local", "strict"] as const) {
			const skip = process.platform !== "linux" || (sandboxMode === "strict" && !tryResolveLiveBwrap());
			for (const scenario of [
				"remote tool", "sleep with a busy driver", "busy worker",
				"wrapped remote tool", "wrapped sleep", "remote tool with resident helper", "local tool with resident helper",
			] as const) {
				it(`${sandboxMode} RPC samples only complete tool descendants for ${scenario}`, { skip }, async t => {
					const remote = scenario.includes("remote");
					const resident = scenario.includes("resident");
					const wrapped = scenario.startsWith("wrapped");
					const busy = scenario === "busy worker";
					const tmp = await makeTempDir("leaf-idle-rpc-");
					const workDir = path.join(tmp, "worktree");
					await fsp.mkdir(workDir);
					const socketPath = path.join(tmp, "execd.sock");
					const mockAgy = await writeExecScript(workDir, "mock-agy.mjs", `#!/usr/bin/env node
import { spawn } from "node:child_process";
const remote = ${remote};
if (${resident}) spawn("sleep", ["12"]);
if (!remote && !${busy || resident}) spawn("sleep", ["10"]);
if (${busy}) spawn("yes", [], {stdio:"ignore"});
console.log(JSON.stringify({event:"step_update", step_update:{
  step_type:"tool_call", call_id:"idle", tool_name:remote ? "remote_test" : "run_command", state:"RUNNING",
  input: remote ? {} : {command: ${busy ? '"yes"' : '"sleep 10"'}}
}}));
if (remote || ${busy}) setInterval(() => {}, 1000);
else setInterval(() => { const until = performance.now() + 20; while (performance.now() < until) {} }, 25);
`);
					const bin = wrapped ? await writeExecScript(tmp, "wrapper.sh", `#!/bin/sh
"${mockAgy}" "$@"
exit $?
`) : mockAgy;
					const daemon = createTestExecdDaemon({
						// Exercise child sampling independently of host CPU/memory admission pressure.
						admissionOptions: { cgroupRoot: null },
						socketPath, sandboxMode, worktreeGc: false, log: () => {},
						env: { PATH: process.env.PATH, HOME: tmp, LEAF_DELEGATE_AGY_BIN: bin, LEAF_HARNESS_DRIVER: "agy-stream-json" },
					}, t);
					await daemon.start();
					const client = createExecdClient({ socketPath });
					t.after(async () => {
						await client.close().catch(() => {});
					});
					try {
						const controller = new AbortController();
						const samples: Extract<DelegateEvent, { type: "tool_activity" }>[] = [];
						await assert.rejects(client.runDelegate({
							provider: "agy", prompt: "sleep", worktreeRoot: workDir, actorId: "w-idle",
							ephemeralHome: true, timeoutMs: 5_000, killGraceMs: 100,
						}, ev => {
							if (ev.type !== "tool_activity") return;
							samples.push(ev);
							if (samples.length === 3) controller.abort("finished sampling");
						}, controller.signal), { code: "ABORTED" });
						assert.equal(samples.length, 3);
						assert.equal(samples.some(s => s.cpuAdvanced), busy);
						for (const sample of samples) {
							assert.equal(sample.descendants, remote || resident ? null : 1);
							if (busy && !sample.cpuAdvanced) continue;
							if (remote || resident || busy) assert.equal(sample.cpuIdleMs, 0);
							else assert.ok(sample.cpuIdleMs! > 0 && sample.cpuIdleMs! <= sample.quietMs);
						}
					} finally {
						await client.close().catch(() => {});
						await daemon.close();
						await fsp.rm(tmp, { recursive: true, force: true });
					}
				});
			}

			for (const [provider, program, matched] of [
				["codex", process.execPath, true],
				["agy", "node", true],
				["agy", "/different/bin/node", false],
			] as const) {
				const expected = matched ? "tracks the busy command" : "falls back on mismatched paths";
				it(`${sandboxMode} ${provider} ${expected} when a sleeping sibling appears later`, { skip }, async t => {
					const tmp = await makeTempDir("leaf-owner-");
					const workDir = path.join(tmp, "worktree");
					await fsp.mkdir(workDir);
					const worker = path.join(workDir, "busy.cjs");
					await fsp.writeFile(worker, "process.stdout.write('ready'); const end = Date.now() + 10000; while (Date.now() < end) {}");
					const command = `${program} ${worker}`;
					// The marker is written in the RPC callback, after execd bound the tool.
					const bin = await writeExecScript(workDir, "driver.mjs", `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import readline from "node:readline";
const send = obj => console.log(JSON.stringify(obj));
const command = ${JSON.stringify(command)};
const codex = ${provider === "codex"};
async function run() {
  const worker = spawn(process.execPath, [${JSON.stringify(worker)}]);
  await once(worker.stdout, "data");
  const ids = { threadId: "thread", turnId: "turn" };
  if (codex) send({ method: "item/started", params: { ...ids, item: { id: "cmd", type: "commandExecution", command } } });
  else send({ event: "step_update", step_update: { step_type: "tool_call", call_id: "cmd", tool_name: "run_command", state: "RUNNING", input: { CommandLine: command } } });
  const wait = setInterval(() => {
    if (!existsSync("bound")) return;
    clearInterval(wait);
    spawn("sleep", ["8"]);
    if (codex) send({ method: "item/commandExecution/outputDelta", params: { ...ids, itemId: "cmd", delta: "helper started" } });
    else send({ event: "step_update", step_update: { step_type: "tool_call", call_id: "cmd", state: "RUNNING" } });
  }, 10);
}
if (!codex) await run();
else readline.createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { userAgent: "codex/0.172.0" } });
  if (method === "thread/start") send({ id, result: { thread: { id: "thread" } } });
  if (method === "turn/start") {
    send({ id, result: { turn: { id: "turn" } } });
    send({ method: "turn/started", params: { threadId: "thread", turn: { id: "turn" } } });
    void run();
  }
});
`);
					const socketPath = path.join(tmp, "execd.sock");
					const daemon = createTestExecdDaemon({
						admissionOptions: { cgroupRoot: null },
						socketPath, sandboxMode, worktreeGc: false, log: () => {},
						env: { PATH: process.env.PATH, HOME: tmp, [`LEAF_DELEGATE_${provider.toUpperCase()}_BIN`]: bin, ...(provider === "agy" ? { LEAF_HARNESS_DRIVER: "agy-stream-json" } : {}) },
					}, t);
					await daemon.start();
					const client = createExecdClient({ socketPath });
					t.after(async () => {
						await client.close().catch(() => {});
					});
					try {
						const controller = new AbortController();
						const samples: Extract<DelegateEvent, { type: "tool_activity" }>[] = [];
						let started: Extract<DelegateEvent, { type: "tool_use" }> | undefined;
						let helperStarted = false;
						await assert.rejects(client.runDelegate({
							provider, prompt: "test", worktreeRoot: workDir, actorId: "w-owner",
							ephemeralHome: true, timeoutMs: 5_000, killGraceMs: 100,
						}, ev => {
							if (ev.type === "tool_use") {
								started = ev;
								fs.writeFileSync(path.join(workDir, "bound"), "");
							}
							if (ev.type === "tool_updated") helperStarted = true;
							if (helperStarted && ev.type === "tool_activity") {
								samples.push(ev);
								if (samples.length === 4) controller.abort("finished sampling");
							}
						}, controller.signal), { code: "ABORTED" });
						assert.equal(started?.name, provider === "agy" ? "run_command" : "commandExecution");
						assert.deepEqual(started?.input, provider === "agy" ? { CommandLine: command } : command);
						assert.equal(samples.length, 4);
						assert.equal(samples.some(s => s.cpuAdvanced), matched, JSON.stringify(samples));
						for (const sample of samples) {
							assert.equal(sample.descendants, matched ? 1 : null);
							assert.equal(sample.cpuIdleMs, 0);
						}
					} finally {
						await client.close().catch(() => {});
						await daemon.close();
						await fsp.rm(tmp, { recursive: true, force: true });
					}
				});
			}
		}
	});

	for (const sandboxMode of ["local", "strict"] as const) {
		const skip = process.platform !== "linux" || (sandboxMode === "strict" && !tryResolveLiveBwrap());
		it(`${sandboxMode} RPC samples only complete tool descendants for sleep with unreadable worker`, { skip }, async t => {
			const tmp = await makeTempDir("leaf-idle-rpc-");
			const workDir = path.join(tmp, "worktree");
			await fsp.mkdir(workDir);
			const socketPath = path.join(tmp, "execd.sock");
			const mockAgy = await writeExecScript(workDir, "mock-agy.mjs", `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
spawn("sleep", ["10"]);
const worker = spawn(process.execPath, ["-e", "process.title='i4783-work'; process.stdout.write('ready'); const end = Date.now()+10000; while(Date.now()<end) {}"]);
await once(worker.stdout, "data");
console.log(JSON.stringify({event:"step_update", step_update:{
  step_type:"tool_call", call_id:"idle", tool_name:"run_command", state:"RUNNING",
  input: {command: "sleep 10"}
}}));
setInterval(() => {}, 1000);
`);
			// Fail only the busy child's stat, including its first observation.
			// The sleeping sibling remains visible throughout.
			let denied = 0;
			t.mock.method(fs, "readFileSync", new Proxy(fs.readFileSync, {
				apply(read, receiver, args) {
					const data = Reflect.apply(read, receiver, args);
					if (/^\/proc\/\d+\/stat$/.test(args[0]) && String(data).includes(" (i4783-work) ")) {
						denied++;
						throw Object.assign(new Error("unreadable worker"), { code: "EACCES" });
					}
					return data;
				},
			}));
			const realInterval = setInterval;
			t.mock.method(globalThis, "setInterval", (fn: () => void, ms: number, ...args: unknown[]) =>
				realInterval(fn, ms === 240_000 ? 45 : ms, ...args));
			const daemon = createTestExecdDaemon({
				admissionOptions: { cgroupRoot: null },
				socketPath, sandboxMode, worktreeGc: false, log: () => {},
				env: { PATH: process.env.PATH, HOME: tmp, LEAF_DELEGATE_AGY_BIN: mockAgy, LEAF_HARNESS_DRIVER: "agy-stream-json" },
			}, t);
			await daemon.start();
			const client = createExecdClient({ socketPath });
			t.after(async () => {
				await client.close().catch(() => {});
			});
			try {
				const controller = new AbortController();
				const samples: Extract<DelegateEvent, { type: "tool_activity" }>[] = [];
				await assert.rejects(client.runDelegate({
					provider: "agy", prompt: "sleep", worktreeRoot: workDir, actorId: "w-idle",
					ephemeralHome: true, timeoutMs: 5_000, killGraceMs: 100,
				}, ev => {
					if (ev.type !== "tool_activity") return;
					samples.push(ev);
					if (samples.length === 3) controller.abort("finished sampling");
				}, controller.signal), { code: "ABORTED" });
				assert.equal(samples.length, 3);
				assert.ok(denied > 0);
				assert.equal(samples.some(s => s.cpuAdvanced), false);
				for (const sample of samples) {
					assert.equal(sample.descendants, null);
					assert.equal(sample.cpuIdleMs, 0);
				}
			} finally {
				await client.close().catch(() => {});
				await daemon.close();
				await fsp.rm(tmp, { recursive: true, force: true });
			}
		});
	}

	it("streams tool_updated incrementally over ExecdDaemon -> ExecdClient NDJSON RPC socket", async (t) => {
		const tmp = await makeTempDir("leaf-tool-updated-rpc-");
		const workDir = path.join(tmp, "worktree");
		await fsp.mkdir(workDir, { recursive: true });
		const sockPath = path.join(tmp, "execd.sock");
		const mockAgy = await writeExecScript(tmp, "mock-agy-slow.mjs", `#!/usr/bin/env node
const emit = (o) => console.log(JSON.stringify(o));
emit({ event: "step_update", step_update: { step_type: "tool_call", call_id: "rpc-c1", tool_name: "run_command", input: { command: "make" }, state: "RUNNING" } });
setTimeout(() => { emit({ event: "step_update", step_update: { step_type: "tool_call", call_id: "rpc-c1", state: "RUNNING" } }); }, 40);
setTimeout(() => {
  emit({ event: "step_update", step_update: { step_type: "tool_result", call_id: "rpc-c1", tool_name: "run_command", output: "ok" } });
  emit({ event: "result", result: { status: "SUCCESS", response: "finished" } });
}, 100);
`);
		const daemon = createTestExecdDaemon({
			socketPath: sockPath,
			sandboxMode: "local",
			env: { PATH: process.env.PATH, HOME: tmp, LEAF_DELEGATE_AGY_BIN: mockAgy, LEAF_HARNESS_DRIVER: "agy-stream-json" },
			worktreeGc: false,
			log: () => {},
		}, t);
		await daemon.start();
		const client = createExecdClient({ socketPath: sockPath });
		t.after(async () => {
			await client.close().catch(() => {});
		});

		try {
			const arrivalTimes: Array<{ type: string; at: number; callId?: string; progress?: string }> = [];
			const res = await client.runDelegate(
				{ provider: "agy", prompt: "run make", worktreeRoot: workDir, workDir, cwd: workDir, actorId: "worker-rpc-tu", ephemeralHome: true },
				(ev) => {
					arrivalTimes.push({
						type: ev.type,
						at: Date.now(),
						...(ev.type === "tool_updated" ? { callId: ev.callId, progress: ev.progress } : {}),
					});
				},
			);

			assert.equal(res.exitCode, 0);
			const upd = arrivalTimes.find((e) => e.type === "tool_updated");
			const done = arrivalTimes.find((e) => e.type === "tool_result");
			assert.ok(upd);
			assert.ok(done);
			assert.equal(upd.callId, "rpc-c1");
			assert.equal(upd.progress, "running");
			assert.ok(upd.at <= done.at);
		} finally {
			await client.close().catch(() => {});
			await daemon.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

describe("delegate RPC runner: per-turn costUsd accounting", () => {
	it("settles multi-step cumulative Codex thread/tokenUsage/updated and mid-session counter resets to exact per-turn costUsd", async () => {
		const tmpDir = await makeTempDir("leaf-cost-codex-multi-");
		const fakeBin = writeScriptedFakeCodex(tmpDir, "fake-codex-multi.mjs", {
			turns: [
				[
					{ total: { inputTokens: 300, outputTokens: 100 }, last: { totalTokens: 300 }, modelContextWindow: 200_000, cost_usd: 0.04 },
					{ total: { inputTokens: 700, outputTokens: 300 }, last: { totalTokens: 700 }, modelContextWindow: 200_000, cost_usd: 0.10 },
				],
				[
					{ total: { inputTokens: 1_100, outputTokens: 500 }, last: { totalTokens: 1_100 }, modelContextWindow: 200_000, cost_usd: 0.15 },
					{ total: { inputTokens: 1_500, outputTokens: 700 }, last: { totalTokens: 1_500 }, modelContextWindow: 200_000, cost_usd: 0.22 },
				],
				{ total: { inputTokens: 1_800, outputTokens: 800 }, last: { totalTokens: 1_800 }, modelContextWindow: 200_000, cost_usd: 0.05 },
				{ total: { inputTokens: 2_000, outputTokens: 900 }, last: { totalTokens: 2_000 }, modelContextWindow: 200_000, cost_usd: 0.09 },
			],
		});
		const adapter = createDelegateAdapter({
			PATH: process.env.PATH,
			HOME: tmpDir,
			LEAF_DELEGATE_CODEX_BIN: fakeBin,
			LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmpDir, "homes"),
		});
		try {
			const r1 = await adapter.run({ provider: "codex", prompt: "t1", cwd: tmpDir, actorId: "w-multi", model: "gpt-5" });
			const r2 = await adapter.run({ provider: "codex", prompt: "t2", cwd: tmpDir, actorId: "w-multi", model: "gpt-5", persistedSessionWatermark: commitForReuse(adapter, "w-multi", r1), conversationId: r1.conversationId });
			const r3 = await adapter.run({ provider: "codex", prompt: "t3", cwd: tmpDir, actorId: "w-multi", model: "gpt-5", persistedSessionWatermark: commitForReuse(adapter, "w-multi", r2), conversationId: r1.conversationId });
			const r4 = await adapter.run({ provider: "codex", prompt: "t4", cwd: tmpDir, actorId: "w-multi", model: "gpt-5", persistedSessionWatermark: commitForReuse(adapter, "w-multi", r3), conversationId: r1.conversationId });

			const pids = [r1, r2, r3, r4].map((r) => r.text.match(/pid=(\d+)/)?.[1]);
			assert.ok(pids[0] && pids.every((p) => p === pids[0]));
			assert.equal(r1.usage?.costUsd, 0.1);
			assert.equal(r2.usage?.costUsd, 0.12);
			assert.equal(r3.usage?.costUsd, 0.05);
			assert.equal(r4.usage?.costUsd, 0.04);
			assert.equal(r1.usage?.totalTokens, 1_000);
			assert.equal(r2.usage?.totalTokens, 1_200);
			assert.equal(r3.usage?.totalTokens, 400);
			assert.equal(r4.usage?.totalTokens, 300);
		} finally {
			await adapter.dispose();
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("handles forceFreshSession reset and resumed new-process Codex baseline cleanly", async () => {
		const tmpDir = await makeTempDir("leaf-cost-codex-reset-");
		const fakeFreshBin = writeScriptedFakeCodex(tmpDir, "fake-codex-fresh.mjs", {
			turns: [
				{ total: { inputTokens: 700, outputTokens: 300 }, last: { totalTokens: 700 }, modelContextWindow: 200_000, cost_usd: 0.10 },
				{ total: { inputTokens: 1_500, outputTokens: 700 }, last: { totalTokens: 1_500 }, modelContextWindow: 200_000, cost_usd: 0.22 },
			],
		});
		const adapter1 = createDelegateAdapter({
			PATH: process.env.PATH,
			HOME: tmpDir,
			LEAF_DELEGATE_CODEX_BIN: fakeFreshBin,
			LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmpDir, "homes1"),
		});
		try {
			const r1 = await adapter1.run({ provider: "codex", prompt: "t1", cwd: tmpDir, actorId: "w-reset", model: "gpt-5" });
			const r2 = await adapter1.run({ provider: "codex", prompt: "t2", cwd: tmpDir, actorId: "w-reset", model: "gpt-5", persistedSessionWatermark: commitForReuse(adapter1, "w-reset", r1), conversationId: r1.conversationId });
			const rFresh = await adapter1.run({ provider: "codex", prompt: "t3-fresh", cwd: tmpDir, actorId: "w-reset", model: "gpt-5", forceFreshSession: true });

			assert.equal(r1.text.match(/pid=(\d+)/)?.[1], r2.text.match(/pid=(\d+)/)?.[1]);
			assert.notEqual(rFresh.text.match(/pid=(\d+)/)?.[1], r1.text.match(/pid=(\d+)/)?.[1]);
			assert.equal(r1.usage?.costUsd, 0.1);
			assert.equal(r2.usage?.costUsd, 0.12);
			assert.equal(rFresh.usage?.costUsd, 0.1);
		} finally {
			await adapter1.dispose();
		}

		const fakeResumeBin = writeScriptedFakeCodex(tmpDir, "fake-codex-resume.mjs", {
			resumePreTurnUsage: { total: { inputTokens: 2_000, outputTokens: 1_000 }, last: { totalTokens: 2_000 }, modelContextWindow: 200_000, cost_usd: 0.30 },
			turns: [
				{ total: { inputTokens: 2_500, outputTokens: 1_200 }, last: { totalTokens: 2_500 }, modelContextWindow: 200_000, cost_usd: 0.38 },
				{ total: { inputTokens: 3_000, outputTokens: 1_400 }, last: { totalTokens: 3_000 }, modelContextWindow: 200_000, cost_usd: 0.45 },
			],
		});
		const adapter2 = createDelegateAdapter({
			PATH: process.env.PATH,
			HOME: tmpDir,
			LEAF_DELEGATE_CODEX_BIN: fakeResumeBin,
			LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmpDir, "homes2"),
		});
		try {
			const rr1 = await adapter2.run({ provider: "codex", prompt: "resumed-1", cwd: tmpDir, actorId: "w-res", model: "gpt-5", conversationId: "thr-existing-1" });
			const rr2 = await adapter2.run({ provider: "codex", prompt: "resumed-2", cwd: tmpDir, actorId: "w-res", model: "gpt-5", persistedSessionWatermark: commitForReuse(adapter2, "w-res", rr1), conversationId: rr1.conversationId });
			assert.equal(rr1.text.match(/pid=(\d+)/)?.[1], rr2.text.match(/pid=(\d+)/)?.[1]);
			assert.equal(rr1.usage?.totalTokens, 700);
			assert.equal(rr1.usage?.costUsd, 0.08);
			assert.equal(rr2.usage?.totalTokens, 700);
			assert.equal(rr2.usage?.costUsd, 0.07);
		} finally {
			await adapter2.dispose();
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("handles zero-cost and unreported-cost boundaries on warm Codex and warm Claude sessions without fabricating costUsd", async () => {
		const tmpDir = await makeTempDir("leaf-cost-zero-omit-");
		const fakeZeroBin = writeScriptedFakeCodex(tmpDir, "fake-codex-zero.mjs", {
			turns: [
				{ total: { inputTokens: 100, outputTokens: 50 }, last: { totalTokens: 100 }, modelContextWindow: 200_000, cost_usd: 0 },
				{ total: { inputTokens: 400, outputTokens: 150 }, last: { totalTokens: 400 }, modelContextWindow: 200_000, cost_usd: 0.10 },
				{ total: { inputTokens: 500, outputTokens: 200 }, last: { totalTokens: 500 }, modelContextWindow: 200_000, cost_usd: 0.10 },
				{ total: { inputTokens: 700, outputTokens: 300 }, last: { totalTokens: 700 }, modelContextWindow: 200_000 },
				{ total: { inputTokens: 1_000, outputTokens: 450 }, last: { totalTokens: 1_000 }, modelContextWindow: 200_000, cost_usd: 0.22 },
			],
		});
		const fakeNoCostBin = writeScriptedFakeCodex(tmpDir, "fake-codex-nocost.mjs", {
			turns: [
				{ total: { inputTokens: 100, outputTokens: 50 }, last: { totalTokens: 100 }, modelContextWindow: 200_000 },
				{ total: { inputTokens: 250, outputTokens: 100 }, last: { totalTokens: 250 }, modelContextWindow: 200_000 },
			],
		});
		const fakeClaudeBin = writeScriptedFakeClaude(tmpDir, "fake-claude-warm.mjs", [
			{ inputTokens: 1_000, outputTokens: 200, costUsd: 0.10 },
			{ inputTokens: 400, outputTokens: 100, costUsd: 0.03 },
			{ inputTokens: 200, outputTokens: 50, costUsd: 0 },
			{ inputTokens: 300, outputTokens: 50 },
			{ inputTokens: 500, outputTokens: 150, costUsd: 0.07 },
		]);

		const codexAdapter = createDelegateAdapter({
			PATH: process.env.PATH, HOME: tmpDir, LEAF_DELEGATE_CODEX_BIN: fakeZeroBin,
			LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmpDir, "homes-z"),
		});
		const noCostAdapter = createDelegateAdapter({
			PATH: process.env.PATH, HOME: tmpDir, LEAF_DELEGATE_CODEX_BIN: fakeNoCostBin,
			LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmpDir, "homes-nc"),
		});
		const claudeAdapter = createDelegateAdapter({
			PATH: process.env.PATH, HOME: tmpDir, LEAF_DELEGATE_CLAUDE_BIN: fakeClaudeBin,
			LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmpDir, "homes-c"),
		});
		try {
			const z1 = await codexAdapter.run({ provider: "codex", prompt: "z1", cwd: tmpDir, actorId: "w-z", model: "gpt-5" });
			const z2 = await codexAdapter.run({ provider: "codex", prompt: "z2", cwd: tmpDir, actorId: "w-z", model: "gpt-5", persistedSessionWatermark: commitForReuse(codexAdapter, "w-z", z1), conversationId: z1.conversationId });
			const z3 = await codexAdapter.run({ provider: "codex", prompt: "z3", cwd: tmpDir, actorId: "w-z", model: "gpt-5", persistedSessionWatermark: commitForReuse(codexAdapter, "w-z", z2), conversationId: z1.conversationId });
			const z4 = await codexAdapter.run({ provider: "codex", prompt: "z4", cwd: tmpDir, actorId: "w-z", model: "gpt-5", persistedSessionWatermark: commitForReuse(codexAdapter, "w-z", z3), conversationId: z1.conversationId });
			const z5 = await codexAdapter.run({ provider: "codex", prompt: "z5", cwd: tmpDir, actorId: "w-z", model: "gpt-5", persistedSessionWatermark: commitForReuse(codexAdapter, "w-z", z4), conversationId: z1.conversationId });
			assert.equal(z1.usage?.costUsd, 0);
			assert.equal(z2.usage?.costUsd, 0.1);
			assert.equal(z3.usage?.costUsd, 0);
			assert.equal(z4.usage?.costUsd, undefined);
			assert.equal(z5.usage?.costUsd, 0.12);

			const nc1 = await noCostAdapter.run({ provider: "codex", prompt: "nc1", cwd: tmpDir, actorId: "w-nc", model: "gpt-5" });
			const nc2 = await noCostAdapter.run({ provider: "codex", prompt: "nc2", cwd: tmpDir, actorId: "w-nc", model: "gpt-5", persistedSessionWatermark: commitForReuse(noCostAdapter, "w-nc", nc1), conversationId: nc1.conversationId });
			assert.equal(nc1.usage?.costUsd, undefined);
			assert.equal(nc2.usage?.costUsd, undefined);
			assert.equal(nc1.usage?.totalTokens, 150);
			assert.equal(nc2.usage?.totalTokens, 200);

			const c1 = await claudeAdapter.run({ provider: "claude", prompt: "c1", cwd: tmpDir, actorId: "w-c", model: "claude-sonnet-4-6" });
			const c2 = await claudeAdapter.run({ provider: "claude", prompt: "c2", cwd: tmpDir, actorId: "w-c", model: "claude-sonnet-4-6", persistedSessionWatermark: commitForReuse(claudeAdapter, "w-c", c1), conversationId: c1.conversationId });
			const c3 = await claudeAdapter.run({ provider: "claude", prompt: "c3", cwd: tmpDir, actorId: "w-c", model: "claude-sonnet-4-6", persistedSessionWatermark: commitForReuse(claudeAdapter, "w-c", c2), conversationId: c1.conversationId });
			const c4 = await claudeAdapter.run({ provider: "claude", prompt: "c4", cwd: tmpDir, actorId: "w-c", model: "claude-sonnet-4-6", persistedSessionWatermark: commitForReuse(claudeAdapter, "w-c", c3), conversationId: c1.conversationId });
			const c5 = await claudeAdapter.run({ provider: "claude", prompt: "c5", cwd: tmpDir, actorId: "w-c", model: "claude-sonnet-4-6", persistedSessionWatermark: commitForReuse(claudeAdapter, "w-c", c4), conversationId: c1.conversationId });
			const cPids = [c1, c2, c3, c4, c5].map((r) => r.text.match(/pid=(\d+)/)?.[1]);
			assert.ok(cPids[0] && cPids.every((p) => p === cPids[0]));
			assert.equal(c1.usage?.costUsd, 0.1);
			assert.equal(c2.usage?.costUsd, 0.03);
			assert.equal(c3.usage?.costUsd, 0);
			assert.equal(c4.usage?.costUsd, undefined);
			assert.equal(c5.usage?.costUsd, 0.07);
		} finally {
			await codexAdapter.dispose();
			await noCostAdapter.dispose();
			await claudeAdapter.dispose();
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("delegate RPC runner: OAR force-teardown, env-bin resolution, and structured failure propagation", () => {
	it("aligns force-seal wait ceiling above OAR disposeTimeoutMs + launcherKillGraceMs for all killGraceMs values", () => {
		const defaultOarBudget = computeDelegateForceSealWaitMs(1_000, true);
		assert.equal(defaultOarBudget, computeExternalOarDisposeBudgetMs(1_000));
		assert.ok(defaultOarBudget >= 3_750);
		assert.ok(computeDelegateForceSealWaitMs(200, true) >= 2_150);
		assert.ok(computeDelegateForceSealWaitMs(3_000, true) >= 9_750);
		assert.equal(computeDelegateForceSealWaitMs(1_000, false), 2_000);
		assert.equal(computeDelegateForceSealWaitMs(50, false), 200);
	});

	it("waits until SIGTERM-ignoring wedged OAR child is SIGKILLed before cleaning ephemeral HOME and returning", async (t) => {
		if (process.platform === "win32") return t.skip("[PLATFORM_ONLY] requires POSIX filesystem/process semantics");
		const tmpDir = await makeTempDir("leaf-wedged-oar-");
		const startedMarkerFile = path.join(tmpDir, "turn-started.pid");
		const fakeBin = writeWedgedSigtermIgnoringCodex(tmpDir, "fake-wedged-codex.mjs", startedMarkerFile);
		const adapter = createDelegateAdapter({
			PATH: process.env.PATH,
			HOME: tmpDir,
			LEAF_DELEGATE_CODEX_BIN: fakeBin,
			LEAF_DELEGATE_EPHEMERAL_HOME_ROOT: path.join(tmpDir, "ephemeral-homes"),
		});
		const spawnedPids: number[] = [];
		const ac = new AbortController();
		let pollTimer: NodeJS.Timeout | undefined;
		try {
			const runPromise = adapter.run({
				provider: "codex",
				prompt: "wedge forever",
				cwd: tmpDir,
				model: "gpt-5",
				ephemeralHome: true,
				signal: ac.signal,
				killGraceMs: 200,
				onSpawn: (pid) => { spawnedPids.push(pid); },
			});
			pollTimer = setInterval(() => {
				if (fs.existsSync(startedMarkerFile)) {
					if (pollTimer) { clearInterval(pollTimer); pollTimer = undefined; }
					ac.abort("test-wedged-abort");
				}
			}, 25);
			pollTimer.unref?.();

			const res = await runPromise;
			assert.equal(res.aborted, true);
			const markerPid = Number.parseInt(fs.readFileSync(startedMarkerFile, "utf8").trim(), 10);
			assert.ok(Number.isInteger(markerPid) && markerPid > 1);
			assert.ok(spawnedPids.length >= 1);
			for (const pid of new Set([...spawnedPids, markerPid])) {
				assert.equal(isPidAlive(pid), false);
			}
			assert.ok(res.ephemeralHomeDir);
			assert.equal(fs.existsSync(res.ephemeralHomeDir!), false);
		} finally {
			if (pollTimer) clearInterval(pollTimer);
			for (const pid of spawnedPids) {
				try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
				try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
			}
			await adapter.dispose();
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("resolveDelegateSpec aligns bin env priority across all 7 CLIs and custom", () => {
		const sevenProviders = ["agy", "claude", "codex", "opencode", "devin", "kimi", "pi"] as const;
		for (const p of sevenProviders) {
			const upper = p.toUpperCase();
			assert.equal(resolveDelegateSpec(p, { [`LEAF_${upper}_BIN`]: `/opt/leaf/${p}` }).bin, `/opt/leaf/${p}`);
			assert.equal(
				resolveDelegateSpec(p, { [`LEAF_${upper}_BIN`]: `/opt/leaf/${p}`, [`LEAF_DELEGATE_${upper}_BIN`]: `/opt/delegate/${p}` }).bin,
				`/opt/leaf/${p}`,
			);
			assert.equal(resolveDelegateSpec(p, { [`LEAF_DELEGATE_${upper}_BIN`]: `/opt/delegate/${p}` }).bin, `/opt/delegate/${p}`);
			assert.equal(resolveDelegateSpec(p, { [`LEAF_${upper}_BIN`]: `/opt/leaf/${p}` }, { bin: `/explicit/${p}` }).bin, `/explicit/${p}`);
		}

		for (const p of ["devin", "kimi", "pi"] as const) {
			const upper = p.toUpperCase();
			assert.equal(resolveDelegateSpec(p, { [`OAR_${upper}_BIN`]: `/opt/oar/${p}` }).bin, `/opt/oar/${p}`);
			assert.equal(
				resolveDelegateSpec(p, { [`LEAF_DELEGATE_${upper}_BIN`]: `/opt/delegate/${p}`, [`OAR_${upper}_BIN`]: `/opt/oar/${p}` }).bin,
				`/opt/delegate/${p}`,
			);
		}

		assert.equal(resolveDelegateSpec("custom", { LEAF_CUSTOM_BIN: "/opt/bin/my-cli" }).bin, "/opt/bin/my-cli");
	});

	it("createHarnessDriverForPlan and TemplateCliDriver do not shadow LEAF_<P>_BIN with default bare spec.bin", async () => {
		const tmp = await makeTempDir("leaf-bin-probe-");
		try {
			const fakeAgy = await writeExecScript(tmp, "custom-agy", `#!${process.execPath}\nprocess.exit(0);\n`);
			const fakeCodex = await writeExecScript(tmp, "custom-codex", `#!${process.execPath}\nprocess.exit(0);\n`);
			const fakeKimi = await writeExecScript(tmp, "custom-kimi", `#!${process.execPath}\nprocess.exit(0);\n`);

			const agySpec = BUILTIN_CLI_PROVIDER_SPECS.find((s) => s.provider === "agy")!;
			const agyPlan = resolveHarnessExecutionPlan({ spec: agySpec, prompt: "hi", cwd: tmp });
			const agyDriver = createHarnessDriverForPlan(agyPlan, agySpec, {
				driverEnv: { LEAF_AGY_BIN: fakeAgy, PATH: "" },
				spawner: createLocalProcessSpawner(),
				cancelGraceMs: 500,
			});
			const agyProbe = await agyDriver.probe({ LEAF_AGY_BIN: fakeAgy, PATH: "" });
			assert.equal(agyProbe.available, true);
			assert.equal(agyProbe.binPath, fakeAgy);

			const codexSpec = BUILTIN_CLI_PROVIDER_SPECS.find((s) => s.provider === "codex")!;
			const codexPlan = resolveHarnessExecutionPlan({ spec: codexSpec, prompt: "hi", cwd: tmp });
			const codexDriver = createHarnessDriverForPlan(codexPlan, codexSpec, {
				driverEnv: { LEAF_CODEX_BIN: fakeCodex, PATH: "" },
				spawner: createLocalProcessSpawner(),
				cancelGraceMs: 500,
			});
			const codexProbe = await codexDriver.probe({ LEAF_CODEX_BIN: fakeCodex, PATH: "" });
			assert.equal(codexProbe.available, true);
			assert.equal(codexProbe.binPath, fakeCodex);

			const kimiSpec = BUILTIN_CLI_PROVIDER_SPECS.find((s) => s.provider === "kimi")!;
			const kimiDriver = createTemplateCliDriver({ spec: kimiSpec, defaultEnv: { PATH: "" } });
			const kimiProbeLeaf = await kimiDriver.probe({ LEAF_KIMI_BIN: fakeKimi, PATH: "" });
			assert.equal(kimiProbeLeaf.available, true);
			assert.equal(kimiProbeLeaf.binPath, fakeKimi);
			const kimiProbeOar = await kimiDriver.probe({ OAR_KIMI_BIN: fakeKimi, PATH: "" });
			assert.equal(kimiProbeOar.available, true);
			assert.equal(kimiProbeOar.binPath, fakeKimi);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("preserves ClassifiedFailure (429 retryAfterMs/resetsAtMs and configRefused/invalidRequest) across execd RPC boundary", async (t) => {
		const tmp = await makeTempDir("leaf-rpc-failure-");
		const sockPath = path.join(tmp, "execd.sock");
		const wt = path.join(tmp, "wt");
		await fsp.mkdir(wt, { recursive: true });

		const makeMockAgy = (name: string, payload: Record<string, unknown>) =>
			writeExecScript(tmp, name, `#!${process.execPath}
process.stdin.resume();
process.stdin.on("end", () => { console.log(JSON.stringify(${JSON.stringify(payload)})); process.exit(1); });
setTimeout(() => { console.log(JSON.stringify(${JSON.stringify(payload)})); process.exit(1); }, 30);
`);

		const rateLimitBin = await makeMockAgy("mock-agy-429.mjs", {
			type: "error", status: 429, code: "rate_limit_exceeded",
			message: "Rate limit exceeded. Retry after 45s.", retry_after_ms: 45_000,
		});
		const configRefusedBin = await makeMockAgy("mock-agy-config.mjs", {
			type: "error", status: 400, code: "invalid_request_error",
			message: "Model 'gpt-nonexistent-99' is not available for this account.",
		});

		const daemon = createTestExecdDaemon({
			socketPath: sockPath,
			sandboxMode: "local",
			worktreeGc: false,
			env: {
				PATH: process.env.PATH, HOME: tmp, LEAF_SANDBOX_MODE: "lightweight",
				LEAF_AGY_BIN: rateLimitBin,
				LEAF_HARNESS_DRIVER: "agy-stream-json",
			},
			log: () => {},
		}, t);
		await daemon.start();
		const client = createExecdClient({ socketPath: sockPath });
		t.after(async () => {
			await client.close().catch(() => {});
		});

		try {
			const events429: DelegateEvent[] = [];
			const res429 = await client.runDelegate(
				{ provider: "agy", prompt: "trigger 429", worktreeRoot: wt, cwd: wt, actorId: "worker-429", ephemeralHome: true },
				(ev) => events429.push(ev),
			);
			assert.equal(res429.exitCode, 1);
			assert.equal(res429.command, rateLimitBin);
			assert.ok(res429.structuredFailure);
			assert.equal(res429.structuredFailure.kind, "rate_limited");
			assert.equal(res429.structuredFailure.httpStatus, 429);
			assert.equal(res429.structuredFailure.code, "rate_limit_exceeded");
			assert.ok(typeof res429.structuredFailure.retryAfterMs === "number" && res429.structuredFailure.retryAfterMs >= 45_000);
			const errEv429 = events429.find((e) => e.type === "error");
			assert.ok(errEv429 && errEv429.type === "error" && errEv429.failure);
			assert.equal(errEv429.failure.kind, "rate_limited");
			assert.equal(errEv429.failure.httpStatus, 429);

			const resConfig = await client.runDelegate({
				provider: "agy", prompt: "trigger model unavailable", worktreeRoot: wt, cwd: wt,
				actorId: "worker-config", ephemeralHome: true, customSpec: { bin: configRefusedBin },
			});
			assert.equal(resConfig.exitCode, 1);
			assert.equal(resConfig.command, configRefusedBin);
			assert.ok(resConfig.structuredFailure);
			assert.equal(resConfig.structuredFailure.kind, "model_unavailable");
			assert.equal(resConfig.structuredFailure.httpStatus, 400);
			assert.equal(resConfig.structuredFailure.code, "invalid_request_error");
			assert.equal(resConfig.structuredFailure.retryable, false);
		} finally {
			await client.close().catch(() => {});
			await daemon.close("test-done").catch(() => {});
			if (fs.existsSync(tmp)) await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("R79-P0: detaches CPU-core admission slot after delegate spawn so 20 parallel delegates run concurrently on 4-core cap while preserving cgroup cleanup and PSI backpressure", async () => {
		const tmp = await makeTempDir("leaf-r79-p0-adm-");
		const wt = path.join(tmp, "wt");
		const startedDir = path.join(tmp, "started");
		const releaseFile = path.join(tmp, "release-all");
		const cgroupRoot = path.join(tmp, "cgroup");
		const stateFile = path.join(tmp, "state", "cgroups.json");
		const psiCpu = path.join(tmp, "psi-cpu");
		const psiMem = path.join(tmp, "psi-mem");
		await fsp.mkdir(wt, { recursive: true });
		await fsp.mkdir(startedDir, { recursive: true });
		await fsp.mkdir(cgroupRoot, { recursive: true });
		await fsp.writeFile(psiCpu, "some avg10=2.00 avg60=1.00 avg300=1.00 total=10\n");
		await fsp.writeFile(
			psiMem,
			"some avg10=2.00 avg60=1.00 avg300=1.00 total=10\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
		);

		const barrierCli = await writeExecScript(
			tmp,
			"barrier-cli.mjs",
			`#!${process.execPath}
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const runIdx = process.argv[2] || "unknown";
const startedDir = ${JSON.stringify(startedDir)};
const releaseFile = ${JSON.stringify(releaseFile)};
fs.writeFileSync(path.join(startedDir, "started-" + runIdx), String(process.pid));
const deadline = Date.now() + 8000;
const timer = setInterval(() => {
	if (fs.existsSync(releaseFile) || Date.now() > deadline) {
		clearInterval(timer);
		process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "done-" + runIdx }) + "\\n");
		process.exit(fs.existsSync(releaseFile) ? 0 : 2);
	}
}, 20);
`,
		);

		const admission = createAdmissionController({
			platform: "linux",
			maxConcurrency: 4,
			psiCpuPath: psiCpu,
			psiMemoryPath: psiMem,
			psiThresholds: { cpuSomeAvg10: 60, memorySomeAvg10: 40, memoryFullAvg10: 15 },
			cgroupRoot,
			stateFilePath: stateFile,
			pollIntervalMs: 25,
		});
		const activeDelegates = new Map<string, ActiveDelegateEntry>();
		const adapter = createDelegateAdapter({ PATH: process.env.PATH, HOME: tmp });

		try {
			await admission.init();
			assert.equal(admission.maxConcurrency, 4);

			// 1. Launch 20 parallel delegates under maxConcurrency=4. All 20 must reach the barrier
			// simultaneously (proving they do NOT hold CPU-core admission slots during remote LLM wait).
			const totalRuns = 20;
			const runs = Array.from({ length: totalRuns }, (_, i) =>
				runExecdDelegate({
					rawParams: {
						provider: "custom",
						prompt: `turn-${i}`,
						worktreeRoot: wt,
						workDir: wt,
						actorId: `worker-${i}`,
						runId: `run-r79-${i}`,
						ephemeralHome: true,
						customSpec: {
							provider: "custom",
							transport: "cli-jsonl",
							bin: barrierCli,
							argsTemplate: [String(i)],
						},
					},
					env: { PATH: process.env.PATH, HOME: tmp },
					socketPath: path.join(tmp, "execd.sock"),
					sandbox: createSandboxDriver({ mode: "local" }),
					admission,
					activeDelegates,
					delegateAdapter: adapter,
					validateWorktree: () => ({ realWorktreeRoot: wt, realWorkDir: wt }),
					filterEnv: (e) => ({ ...(e as Record<string, string> | undefined) }),
					onEvent: () => {},
					validationError: (code, msg) => new Error(`${code}: ${msg}`),
				}),
			);

			const waitDeadline = Date.now() + 6_000;
			while (fs.readdirSync(startedDir).length < totalRuns && Date.now() < waitDeadline) {
				await new Promise((r) => setTimeout(r, 25));
			}
			const startedCount = fs.readdirSync(startedDir).length;
			assert.equal(
				startedCount,
				totalRuns,
				`expected all ${totalRuns} delegates to start concurrently under maxConcurrency=4, got ${startedCount}`,
			);
			// Admission slots must be freed while all 20 delegates are alive, yet cgroups remain active.
			for (let i = 0; i < 40 && admission.status().activeCount > 0; i += 1) {
				await new Promise((r) => setTimeout(r, 15));
			}
			assert.equal(admission.status().activeCount, 0, "CPU admission slots must be detached after spawn");
			assert.equal(admission.status().queuedCount, 0, "no delegates should remain queued");
			assert.equal(activeDelegates.size, totalRuns, "all 20 delegates should still be tracked as active");
			assert.equal(
				fs.readdirSync(cgroupRoot).length,
				totalRuns,
				"all 20 detached cgroups must remain alive while delegates are running",
			);

			// Release barrier and verify all 20 complete cleanly with zero leaked cgroups or slots.
			await fsp.writeFile(releaseFile, "go\n");
			const results = await Promise.all(runs);
			for (let i = 0; i < totalRuns; i += 1) {
				assert.equal(
					results[i]!.exitCode,
					0,
					`delegate ${i} exited with ${results[i]!.exitCode} (err=${results[i]!.error ?? ""} stderr=${results[i]!.stderr ?? ""})`,
				);
				assert.match(results[i]!.text, new RegExp(`done-${i}`));
			}
			assert.equal(activeDelegates.size, 0);
			assert.equal(admission.status().activeCount, 0);
			assert.equal(admission.status().queuedCount, 0);
			assert.equal(fs.readdirSync(cgroupRoot).length, 0, "all detached cgroups must be cleaned up on turn exit");
			const persisted = JSON.parse(await fsp.readFile(stateFile, "utf8")) as unknown[];
			assert.deepEqual(persisted, [], "cgroup registry must be empty after all delegates exit");

			// 2. Real PSI memory pressure must STILL gate new delegate admission until pressure subsides.
			await fsp.writeFile(
				psiMem,
				"some avg10=85.00 avg60=60.00 avg300=30.00 total=500\nfull avg10=25.00 avg60=10.00 avg300=5.00 total=100\n",
			);
			const psiStart = Date.now();
			let psiRunFinished = false;
			const psiRunP = runExecdDelegate({
				rawParams: {
					provider: "custom",
					prompt: "psi-gated",
					worktreeRoot: wt,
					workDir: wt,
					actorId: "worker-psi",
					runId: "run-r79-psi",
					ephemeralHome: true,
					customSpec: {
						provider: "custom",
						transport: "cli-jsonl",
						bin: barrierCli,
						argsTemplate: ["psi"],
					},
				},
				env: { PATH: process.env.PATH, HOME: tmp },
				socketPath: path.join(tmp, "execd.sock"),
				sandbox: createSandboxDriver({ mode: "local" }),
				admission,
				activeDelegates,
				delegateAdapter: adapter,
				validateWorktree: () => ({ realWorktreeRoot: wt, realWorkDir: wt }),
				filterEnv: (e) => ({ ...(e as Record<string, string> | undefined) }),
				onEvent: () => {},
				validationError: (code, msg) => new Error(`${code}: ${msg}`),
			}).finally(() => {
				psiRunFinished = true;
			});

			await new Promise((r) => setTimeout(r, 100));
			assert.equal(psiRunFinished, false, "delegate must remain gated while memory PSI is above threshold");
			assert.equal(admission.status().queuedCount, 1, "delegate must be queued under high memory PSI");
			assert.equal(fs.existsSync(path.join(startedDir, "started-psi")), false, "child must not spawn under high PSI");

			await fsp.writeFile(
				psiMem,
				"some avg10=2.00 avg60=1.00 avg300=1.00 total=500\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=100\n",
			);
			const psiRes = await psiRunP;
			assert.equal(psiRes.exitCode, 0);
			assert.ok(Date.now() - psiStart >= 80, "delegate should only proceed after PSI recovered");
			assert.equal(admission.status().activeCount, 0);
			assert.equal(admission.status().queuedCount, 0);
			assert.equal(fs.readdirSync(cgroupRoot).length, 0);
		} finally {
			await adapter.dispose().catch(() => {});
			await admission.close().catch(() => {});
			if (fs.existsSync(tmp)) await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

// --- Consolidated from wave9-c-delegate-registry-acp.test.ts ---
describe("Wave 9-C: Extensible DelegateProviderRegistry, SandboxProcessSpawner & fail-closed ACP transport rejection", () => {
	const createStrictTestDriver = (env: NodeJS.ProcessEnv = process.env) => ({
		driver: createSandboxDriver({ mode: "strict", env }),
	});

	it("supports runtime custom DelegateProvider registration and resolution across adapter & rpc-runner without editing core enums", async () => {
		const tmp = await makeTempDir("leaf-w9c-provider-");
		const mockBin = path.join(tmp, "workbuddy-mock.mjs");
		const providerName = `workbuddy-test-${Date.now()}`;

		try {
			await fsp.writeFile(
				mockBin,
				`#!/usr/bin/env node
const args = process.argv.slice(2);
console.log(JSON.stringify({ type: "session", conversationId: "wb-sess-1" }));
console.log(JSON.stringify({ type: "final_text", text: "wb:" + process.env.WORKBUDDY_MODE + ":" + args.join("|") }));
`,
				{ mode: 0o755 },
			);

			// Built-in providers are pre-populated
			const builtins = listDelegateProviders().map((p) => p.provider);
			for (const expected of ["agy", "claude", "codex", "opencode", "kimi", "custom"]) {
				assert.ok(builtins.includes(expected), `Expected built-in provider ${expected}`);
			}

			// Isolated registry instance works independently
			const localRegistry = new DelegateProviderRegistry();
			localRegistry.register({
				provider: "t3-code",
				bin: "t3-code",
				argsTemplate: ["exec", "{{prompt}}"],
				outputFormat: "jsonl",
				promptMode: "arg",
			});
			assert.equal(localRegistry.get("t3-code")?.bin, "t3-code");
			assert.equal(getDelegateProvider("t3-code"), undefined);

			// Register a brand-new provider at runtime on the default registry
			registerDelegateProvider({
				provider: providerName,
				bin: mockBin,
				argsTemplate: ["--headless", "{{prompt}}"],
				outputFormat: "jsonl",
				promptMode: "arg",
				transport: "cli-jsonl",
				modelFlag: "--model",
				extraEnv: { WORKBUDDY_MODE: "fast" },
			});

			assert.equal(getDelegateProvider(providerName)?.bin, mockBin);
			assert.ok(listDelegateProviders().some((p) => p.provider === providerName));

			// Env override works with normalized provider env prefix
			const envKey = `LEAF_DELEGATE_${providerName.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_OUTPUT`;
			const resolved = resolveDelegateSpec(providerName, { [envKey]: "text" });
			assert.equal(resolved.outputFormat, "text");
			assert.equal(resolved.extraEnv?.WORKBUDDY_MODE, "fast");

			// Direct DelegateAdapter.run() executes registered custom provider
			const adapter = createDelegateAdapter(process.env);
			const directRes = await adapter.run({
				provider: providerName,
				prompt: "ship-it",
				cwd: tmp,
				model: "wb-pro",
			});
			assert.equal(directRes.exitCode, 0);
			assert.equal(directRes.conversationId, "wb-sess-1");
			assert.equal(directRes.finalText, "wb:fast:--headless|--model|wb-pro|ship-it");

			// runExecdDelegate (rpc-runner.ts) also accepts the runtime-registered provider
			const admission = createTestAdmissionController({ env: { ...process.env } });
			await admission.init();
			try {
				const activeDelegates = new Map<string, ActiveDelegateEntry>();
				const rpcRes = await runExecdDelegate({
					rawParams: {
						provider: providerName,
						prompt: "via-rpc",
						worktreeRoot: tmp,
						actorId: "worker-w9c",
					},
					env: process.env,
					socketPath: path.join(tmp, "kernel.sock"),
					sandbox: createSandboxDriver({ mode: "local", env: process.env }),
					admission,
					activeDelegates,
					validateWorktree: (root, dir) => ({ realWorktreeRoot: root, realWorkDir: dir }),
					filterEnv: () => ({}),
					onEvent: () => {},
					validationError: (code, msg) => new Error(`${code}: ${msg}`),
				});
				assert.equal(rpcRes.exitCode, 0);
				assert.equal(rpcRes.finalText, "wb:fast:--headless|via-rpc");
			} finally {
				await admission.close().catch(() => {});
			}
		} finally {
			unregisterDelegateProvider(providerName);
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("fails closed with clear error when legacy transport 'acp-stdio' is requested via env, override, adapter.run, or runExecdDelegate", async () => {
		const tmp = await makeTempDir("leaf-w9c-acp-reject-");
		const expectedRe = /Unsupported delegate transport "acp-stdio": ACP driver was removed; use "cli-jsonl"/;
		try {
			// 1. Env var LEAF_DELEGATE_AGY_TRANSPORT=acp-stdio fails closed
			assert.throws(
				() => resolveDelegateSpec("agy", { ...process.env, LEAF_DELEGATE_AGY_TRANSPORT: "acp-stdio" }),
				expectedRe,
			);

			// 2. Override transport='acp-stdio' fails closed
			assert.throws(
				() => resolveDelegateSpec("agy", process.env, { transport: "acp-stdio" as never }),
				expectedRe,
			);

			// 3. DelegateAdapter.run with req.transport='acp-stdio' fails closed
			const adapter = createDelegateAdapter(process.env);
			await assert.rejects(
				() =>
					adapter.run({
						provider: "agy",
						prompt: "hello",
						cwd: tmp,
						transport: "acp-stdio" as never,
					}),
				expectedRe,
			);

			// 4. runExecdDelegate with params.transport='acp-stdio' or customSpec.transport='acp-stdio'
			// fails fast with INVALID_PARAMS BEFORE acquiring AdmissionLease or mutating activeDelegates
			let acquireCalls = 0;
			const guardedAdmission = {
				mode: "local" as const,
				init: async () => {},
				acquire: async () => {
					acquireCalls += 1;
					throw new Error("admission.acquire must not be called on invalid transport");
				},
				activeCount: () => 0,
				getStats: () => ({ mode: "local" as const, active: 0, maxConcurrent: 4, queued: 0, totalAcquired: 0, totalRejected: 0 }),
			};
			const activeDelegates = new Map<string, ActiveDelegateEntry>();
			const invalidParamsRe = /INVALID_PARAMS: Unsupported delegate transport "acp-stdio": ACP driver was removed; use "cli-jsonl"/;

			await assert.rejects(
				() =>
					runExecdDelegate({
						rawParams: {
							provider: "agy",
							prompt: "hello",
							worktreeRoot: tmp,
							actorId: "worker-acp-reject",
							transport: "acp-stdio",
						},
						env: process.env,
						socketPath: path.join(tmp, "kernel.sock"),
						sandbox: createSandboxDriver({ mode: "local", env: process.env }),
						admission: guardedAdmission as never,
						activeDelegates,
						validateWorktree: () => {
							throw new Error("validateWorktree must not be called on invalid transport");
						},
						filterEnv: () => ({}),
						onEvent: () => {},
						validationError: (code, msg) => new Error(`${code}: ${msg}`),
					}),
				invalidParamsRe,
			);
			await assert.rejects(
				() =>
					runExecdDelegate({
						rawParams: {
							provider: "agy",
							prompt: "hello",
							worktreeRoot: tmp,
							actorId: "worker-acp-reject-custom",
							customSpec: { transport: "acp-stdio" },
						},
						env: process.env,
						socketPath: path.join(tmp, "kernel.sock"),
						sandbox: createSandboxDriver({ mode: "local", env: process.env }),
						admission: guardedAdmission as never,
						activeDelegates,
						validateWorktree: () => {
							throw new Error("validateWorktree must not be called on invalid customSpec.transport");
						},
						filterEnv: () => ({}),
						onEvent: () => {},
						validationError: (code, msg) => new Error(`${code}: ${msg}`),
					}),
				invalidParamsRe,
			);
			assert.equal(acquireCalls, 0, "invalid transport must reject before acquiring admission lease");
			assert.equal(activeDelegates.size, 0, "invalid transport must not register active delegate entry");
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("executes DelegateAdapter cli-jsonl under lightweight isolation with production DB routing restricted to ctx, proxy env forwarded, and worktreeRoot enforced", async () => {
		const tmp = await makeTempDir("leaf-w9c-cli-strict-");
		const outsideDir = await makeTempDir("leaf-w9c-cli-outside-");
		const mockCli = path.join(tmp, "mock-cli-strict.mjs");

		try {
			await fsp.writeFile(
				mockCli,
				`#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
rl.once("line", () => {
  fs.writeFileSync(path.join(process.cwd(), "inside.txt"), "allowed");
  const report = {
    cwd: process.cwd(),
    hasStateDb: "LEAF_STATE_DB" in process.env,
    ctxDb: process.env.LEAF_CTX_STATE_DB,
    hasFeishuSecret: "LEAF_FEISHU_APP_SECRET" in process.env,
    hasGithubToken: "GITHUB_TOKEN" in process.env,
    httpProxy: process.env.HTTP_PROXY ?? null,
    httpsProxy: process.env.HTTPS_PROXY ?? null,
    openaiKey: process.env.OPENAI_API_KEY ?? null,
  };
  console.log(JSON.stringify({ type: "text_delta", text: "chunk-1" }));
  console.log(JSON.stringify({ type: "result", session_id: "cli-strict-1", result: JSON.stringify(report) }));
  process.exit(0);
});
`,
				{ mode: 0o755 },
			);

			const { driver: strictDriver } = createStrictTestDriver(process.env);
			const adapter = createDelegateAdapter({
				...process.env,
				LEAF_STATE_DB: "/var/lib/leaf-i4791/host.db",
				LEAF_FEISHU_APP_SECRET: "super-secret-feishu",
				GITHUB_TOKEN: "ghp_" + "secret_should_strip",
				LEAF_DELEGATE_AGY_BIN: mockCli,
				LEAF_HARNESS_DRIVER: "agy-stream-json",
			});

			// 1. CWD outside worktreeRoot is rejected before spawning with WriteScopeViolationError
			await assert.rejects(
				() =>
					adapter.run({
						provider: "agy",
						prompt: "escape-cwd",
						cwd: outsideDir,
						sandbox: { driver: strictDriver, policy: { worktreeRoot: tmp, writeScope: ["."] } },
					}),
				WriteScopeViolationError,
			);

			// 2. Valid worktree CWD runs inside lightweight isolation with sanitized env + proxy env + scoped delegateAuthEnv
			const res = await adapter.run({
				provider: "agy",
				prompt: "strict-cli-check",
				cwd: tmp,
				env: {
					LEAF_STATE_DB: "/var/lib/leaf-i4791/fixture.db",
				},
				delegateAuthEnv: { OPENAI_API_KEY: "sk-scoped-delegate-key" },
				sandbox: {
					driver: strictDriver,
					policy: { worktreeRoot: tmp, writeScope: ["."], upstreamProxyUrl: "http://127.0.0.1:41234" },
				},
			});

			assert.equal(res.exitCode, 0, `Expected exitCode 0, stderr=${res.stderr}`);
			assert.equal(res.conversationId, "cli-strict-1");
			assert.ok(res.finalText, "Expected finalText from cli-jsonl result");

			const report = JSON.parse(res.finalText) as {
				cwd: string;
				hasStateDb: boolean;
				ctxDb: string;
				hasFeishuSecret: boolean;
				hasGithubToken: boolean;
				httpProxy: string | null;
				httpsProxy: string | null;
				openaiKey: string | null;
			};
			assert.equal(report.hasStateDb, false);
			assert.equal(report.ctxDb, "/var/lib/leaf-i4791/fixture.db");
			assert.equal(report.hasFeishuSecret, false, "LEAF_FEISHU_APP_SECRET must be stripped");
			assert.equal(report.hasGithubToken, false, "GITHUB_TOKEN must be stripped");
			assert.equal(report.httpProxy, "http://127.0.0.1:41234");
			assert.equal(report.httpsProxy, "http://127.0.0.1:41234");
			assert.equal(report.openaiKey, "sk-scoped-delegate-key");
			assert.equal(await fsp.readFile(path.join(tmp, "inside.txt"), "utf8"), "allowed");
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
			await fsp.rm(outsideDir, { recursive: true, force: true });
		}
	});

	it("tears down hanging cli-jsonl delegate cleanly on abort with SIGKILL escalation and zero leaked child processes", async () => {
		const tmp = await makeTempDir("leaf-w9c-cli-abort-");
		const hangCli = path.join(tmp, "hang-cli.mjs");
		const startedFile = path.join(tmp, "started.txt");

		try {
			await fsp.writeFile(
				hangCli,
				`#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
process.on("SIGTERM", () => { /* ignore SIGTERM to verify SIGKILL escalation */ });
fs.writeFileSync(${JSON.stringify(startedFile)}, "ready");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", () => {
  // Never emit result -> hangs until aborted
});
setInterval(() => {}, 10_000);
`,
				{ mode: 0o755 },
			);

			const { driver: strictDriver } = createStrictTestDriver(process.env);
			const adapter = createDelegateAdapter({ ...process.env, LEAF_DELEGATE_AGY_BIN: hangCli, LEAF_HARNESS_DRIVER: "agy-stream-json" });

			let spawnedPid: number | undefined;
			const ac = new AbortController();
			const runPromise = adapter.run({
				provider: "agy",
				prompt: "hang-forever",
				cwd: tmp,
				signal: ac.signal,
				killGraceMs: 120,
				sandbox: { driver: strictDriver, policy: { worktreeRoot: tmp, writeScope: ["."] } },
				onSpawn: (pid) => {
					spawnedPid = pid;
				},
			});

			// Wait until child actually started inside strict sandbox
			const deadline = Date.now() + 5_000;
			while (Date.now() < deadline) {
				try {
					await fsp.access(startedFile);
					break;
				} catch {
					await new Promise((r) => setTimeout(r, 25));
				}
			}
			ac.abort();

			const abortRes = await runPromise;
			assert.equal(abortRes.aborted, true);
			assert.ok(spawnedPid !== undefined, "Expected onSpawn to receive child pid");
			assert.equal(isPidAlive(spawnedPid), false, `Spawned cli-jsonl process ${spawnedPid} must not leak after abort`);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("enforces writeScope cwd containment for disjoint subdirs while allowing cwd=worktreeRoot with narrow writeScope=['hello.txt'] in strict exec and DelegateAdapter cli-jsonl", async () => {
		const tmp = await makeTempDir("leaf-w9c-narrow-scope-");
		const outsideDir = await makeTempDir("leaf-w9c-narrow-outside-");
		const forbiddenDir = path.join(tmp, "forbidden");
		const helloFile = path.join(tmp, "hello.txt");
		const mockCli = path.join(tmp, "mock-cli-narrow.mjs");

		try {
			await fsp.mkdir(forbiddenDir, { recursive: true });
			await fsp.writeFile(helloFile, "initial\n", "utf8");
			await fsp.writeFile(
				mockCli,
				`#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.once("line", () => {
  console.log(JSON.stringify({ type: "result", session_id: "cli-narrow-1", result: "narrow-scope-ok:" + process.cwd() }));
  process.exit(0);
});
`,
				{ mode: 0o755 },
			);

			const { driver: strictDriver } = createStrictTestDriver(process.env);

			// 1. Strict SandboxDriver.exec rejects disjoint sibling cwd outside narrow writeScope,
			//    while allowing cwd=worktreeRoot (ancestor of hello.txt) and read-only writeScope: [].
			await assert.rejects(
				() =>
					strictDriver.exec({
						command: "printf 'narrow-exec-nope'",
						cwd: forbiddenDir,
						policy: { worktreeRoot: tmp, writeScope: ["hello.txt"] },
					}),
				WriteScopeViolationError,
			);
			const rootCwdRes = await strictDriver.exec({
				command: "printf 'narrow-root-ok'",
				cwd: tmp,
				policy: { worktreeRoot: tmp, writeScope: ["hello.txt"] },
			});
			assert.equal(rootCwdRes.exitCode, 0, `Expected exitCode 0, stderr=${rootCwdRes.stderr}`);
			assert.equal(rootCwdRes.stdout, "narrow-root-ok");
			const roExecRes = await strictDriver.exec({
				command: "printf 'narrow-ro-ok'",
				cwd: tmp,
				policy: { worktreeRoot: tmp, writeScope: [] },
			});
			assert.equal(roExecRes.exitCode, 0, `Expected exitCode 0, stderr=${roExecRes.stderr}`);
			assert.equal(roExecRes.stdout, "narrow-ro-ok");

			// 2. SandboxDriver.exec still rejects cwd outside worktreeRoot
			await assert.rejects(
				() =>
					strictDriver.exec({
						command: "echo escape",
						cwd: outsideDir,
						policy: { worktreeRoot: tmp, writeScope: ["hello.txt"] },
					}),
				WriteScopeViolationError,
			);

			// 3. DelegateAdapter cli-jsonl with cwd=worktreeRoot and writeScope=['hello.txt'] must NOT throw WriteScopeViolationError
			const adapter = createDelegateAdapter({ ...process.env, LEAF_DELEGATE_AGY_BIN: mockCli, LEAF_HARNESS_DRIVER: "agy-stream-json" });
			const cliRes = await adapter.run({
				provider: "agy",
				prompt: "narrow-check",
				cwd: tmp,
				sandbox: { driver: strictDriver, policy: { worktreeRoot: tmp, writeScope: ["hello.txt"] } },
			});
			assert.equal(cliRes.exitCode, 0, `Expected exitCode 0, stderr=${cliRes.stderr}`);
			assert.equal(cliRes.conversationId, "cli-narrow-1");
			assert.ok(cliRes.finalText?.startsWith("narrow-scope-ok:"));
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
			await fsp.rm(outsideDir, { recursive: true, force: true });
		}
	});

	it("SandboxProcessSpawner implements @leaf/harness ProcessSpawner with isolated HOME and clean process-tree teardown", async () => {
		const tmp = await makeTempDir("leaf-w9c-spawner-");
		const seedHome = path.join(tmp, "seed");
		const wt = path.join(tmp, "wt");
		try {
			await fsp.mkdir(path.join(seedHome, ".config"), { recursive: true });
			await fsp.mkdir(wt, { recursive: true });
			await fsp.writeFile(path.join(seedHome, ".config", "app.json"), '{"seeded":true}');

			const { driver: strictDriver } = createStrictTestDriver(process.env);
			const spawner = createSandboxProcessSpawner({
				driver: strictDriver,
				policy: { worktreeRoot: wt, writeScope: ["."] },
				homeIsolation: { mode: "ephemeral", seedHomeDir: seedHome, actorId: "spawner-test" },
				killGraceMs: 100,
			});
			assert.equal(spawner.kind, "local");

			const handle = await spawner.spawn({
				bin: process.execPath,
				args: ["-e", "const fs=require('node:fs'),p=require('node:path');process.stdout.write(JSON.stringify({home:process.env.HOME,seeded:fs.existsSync(path.join(process.env.HOME,'.config','app.json'))}));".replace("path.join", "p.join")],
				cwd: wt,
				env: process.env,
				stdio: "stdin-ignore",
			});
			const chunks: Buffer[] = [];
			handle.child.stdout?.on("data", (c: Buffer) => chunks.push(c));
			await new Promise<void>((r) => handle.child.once("close", () => r()));
			const out = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { home: string; seeded: boolean };
			assert.equal(out.seeded, true);
			await handle.cleanup();
			await assert.rejects(() => fsp.access(out.home));
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("P1 #1 regression: LEAF_KERNEL_SOCK does NOT leak when workerProxy or LEAF_CTX_PROXY_SOCK is active while proxy env vars forward cleanly", async () => {
		const tmp = await makeTempDir("leaf-w9c-env-leak-");
		const wt = path.join(tmp, "wt");
		const fakeKernelSock = path.join(tmp, "kernel.sock");
		const mockCli = path.join(wt, "mock-cli-env.mjs");
		const prevHttpProxy = process.env.HTTP_PROXY;
		const prevHttpsProxy = process.env.HTTPS_PROXY;
		const prevKernelSock = process.env.LEAF_KERNEL_SOCK;
		try {
			await fsp.mkdir(wt, { recursive: true });
			await fsp.writeFile(fakeKernelSock, "", "utf8");
			await fsp.writeFile(
				mockCli,
				`#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.once("line", () => {
  console.log(JSON.stringify({
    type: "result",
    result: JSON.stringify({
      httpProxy: process.env.HTTP_PROXY ?? null,
      httpsProxy: process.env.HTTPS_PROXY ?? null,
      kernelSock: process.env.LEAF_KERNEL_SOCK ?? null,
      ctxProxySock: process.env.LEAF_CTX_PROXY_SOCK ?? null,
    }),
  }));
  process.exit(0);
});
`,
				{ mode: 0o755 },
			);

			process.env.HTTP_PROXY = "http://127.0.0.1:9999";
			process.env.HTTPS_PROXY = "http://127.0.0.1:9999";
			process.env.LEAF_KERNEL_SOCK = fakeKernelSock;

			const { driver: strictDriver } = createStrictTestDriver(process.env);

			// 1. Direct SandboxProcessSpawner with workerProxy strips LEAF_KERNEL_SOCK and injects LEAF_CTX_PROXY_SOCK
			const spawner = createSandboxProcessSpawner({
				driver: strictDriver,
				policy: { worktreeRoot: wt, writeScope: ["."] },
				workerProxy: { actorId: "w-leak-test" },
				killGraceMs: 100,
			});
			const handle = await spawner.spawn({
				bin: process.execPath,
				args: ["-e", "process.stdout.write(JSON.stringify({httpProxy:process.env.HTTP_PROXY??null,httpsProxy:process.env.HTTPS_PROXY??null,kernelSock:process.env.LEAF_KERNEL_SOCK??null,hasCtxProxy:Boolean(process.env.LEAF_CTX_PROXY_SOCK)}));"],
				cwd: wt,
				env: process.env,
				stdio: "stdin-ignore",
			});
			const chunks: Buffer[] = [];
			handle.child.stdout?.on("data", (c: Buffer) => chunks.push(c));
			await new Promise<void>((r) => handle.child.once("close", () => r()));
			await handle.cleanup();
			const spawnerReport = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
				httpProxy: string | null;
				httpsProxy: string | null;
				kernelSock: string | null;
				hasCtxProxy: boolean;
			};
			assert.equal(spawnerReport.httpProxy, "http://127.0.0.1:9999", "configured proxy env forwards in lightweight isolation");
			assert.equal(spawnerReport.httpsProxy, "http://127.0.0.1:9999");
			assert.equal(spawnerReport.kernelSock, null, "host LEAF_KERNEL_SOCK must not leak when workerProxy is active");
			assert.equal(spawnerReport.hasCtxProxy, true, "LEAF_CTX_PROXY_SOCK should be injected for workerProxy");

			// 2. DelegateAdapter with LEAF_CTX_PROXY_SOCK strips host LEAF_KERNEL_SOCK
			const adapter = createDelegateAdapter({
				...process.env,
				LEAF_DELEGATE_AGY_BIN: mockCli,
				LEAF_HARNESS_DRIVER: "agy-stream-json",
			});
			const cliRes = await adapter.run({
				provider: "agy",
				prompt: "env-check",
				cwd: wt,
				env: { LEAF_CTX_PROXY_SOCK: "/tmp/test-worker-proxy.sock" },
				sandbox: {
					driver: strictDriver,
					policy: {
						worktreeRoot: wt,
						writeScope: ["."],
						upstreamProxyUrl: "http://127.0.0.1:8888",
					},
				},
			});
			assert.equal(cliRes.exitCode, 0, `stderr=${cliRes.stderr}`);
			const cliReport = JSON.parse(cliRes.finalText ?? "{}") as {
				httpProxy: string | null;
				httpsProxy: string | null;
				kernelSock: string | null;
				ctxProxySock: string | null;
			};
			assert.equal(cliReport.httpProxy, "http://127.0.0.1:8888");
			assert.equal(cliReport.httpsProxy, "http://127.0.0.1:8888");
			assert.equal(cliReport.kernelSock, null, "child with LEAF_CTX_PROXY_SOCK must not inherit host LEAF_KERNEL_SOCK");
			assert.equal(cliReport.ctxProxySock, "/tmp/test-worker-proxy.sock");
		} finally {
			if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY; else process.env.HTTP_PROXY = prevHttpProxy;
			if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = prevHttpsProxy;
			if (prevKernelSock === undefined) delete process.env.LEAF_KERNEL_SOCK; else process.env.LEAF_KERNEL_SOCK = prevKernelSock;
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("P0 regression: headless agy with mode=read_only retains --dangerously-skip-permissions (never auto-denies read-only commands)", async () => {
		const tmp = await makeTempDir("leaf-ro-agy-perm-");
		const mockAgy = path.join(tmp, "mock-agy-ro.mjs");
		try {
			await fsp.writeFile(
				mockAgy,
				`#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.once("line", () => {
  console.log(JSON.stringify({ type: "result", result: JSON.stringify({ argv: process.argv.slice(2) }) }));
  process.exit(0);
});
`,
				{ mode: 0o755 },
			);
			const adapter = createDelegateAdapter({ ...process.env, LEAF_DELEGATE_AGY_BIN: mockAgy, LEAF_HARNESS_DRIVER: "agy-stream-json" });
			const res = await adapter.run({
				provider: "agy",
				prompt: "inspect files",
				cwd: tmp,
				sandboxMode: "read_only",
				timeoutMs: 5_000,
			});
			assert.equal(res.exitCode, 0, `stderr=${res.stderr}`);
			const parsed = JSON.parse(res.finalText ?? "{}") as { argv: string[] };
			assert.ok(
				parsed.argv.includes("--dangerously-skip-permissions"),
				`expected --dangerously-skip-permissions in headless read_only agy args, got: ${JSON.stringify(parsed.argv)}`,
			);
			assert.equal(
				parsed.argv.includes("read_only"),
				false,
				`read_only must not be forwarded as raw --mode value, got: ${JSON.stringify(parsed.argv)}`,
			);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

// --- Consolidated from p0-wave3-execd-hotfixes.test.ts ---
function writeConfigurableFakeOarCodex(dir: string, name: string): string {
	const p = path.join(dir, name);
	fs.writeFileSync(
		p,
		`#!/usr/bin/env node
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
let turnCount = 0;
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    const tid = msg.params?.threadId ?? ('thr-' + process.pid);
    send({ id: msg.id, result: { thread: { id: tid }, model: 'gpt-5' } });
    return;
  }
  if (msg.method === 'turn/interrupt') {
    // Deliberately ignore interrupt when testing wedged abort/timeout behavior
    if (process.env.FAKE_IGNORE_INTERRUPT === '1') return;
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'turn/start') {
    const idx = turnCount++;
    const tid = 'turn-' + process.pid + '-' + idx;
    const text = String(msg.params?.input?.[0]?.text ?? '');
    send({ id: msg.id, result: { turn: { id: tid } } });
    send({ method: 'turn/started', params: { threadId: msg.params.threadId, turn: { id: tid } } });
    if (text.includes('HANG_FOREVER')) {
      // Never emit turn/completed and ignore turn/interrupt
      return;
    }
    if (text.includes('CANCEL_TURN')) {
      send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: tid, status: 'interrupted' } } });
      return;
    }
    if (text.includes('STDERR_403_FATAL')) {
      process.stderr.write('HTTP 403 Forbidden: account suspended (PERMISSION_DENIED)\\n');
      send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: tid, status: 'failed', error: { message: 'request failed' } } } });
      return;
    }
    if (text.includes('LARGE_STREAM')) {
      for (let i = 0; i < 40; i += 1) {
        send({ method: 'item/agentMessage/delta', params: { threadId: msg.params.threadId, delta: 'D' + String(i).padStart(2, '0') + ':' + 'x'.repeat(20) + '|' } });
        process.stderr.write('S' + String(i).padStart(2, '0') + ':' + 'e'.repeat(20) + '\\n');
      }
      process.stderr.write('TAIL_MARKER_403\\n');
      send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: tid, status: 'completed' } } });
      return;
    }
    send({ method: 'item/agentMessage/delta', params: { threadId: msg.params.threadId, delta: 'ok:' + process.pid + ':' + idx } });
    send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: tid, status: 'completed' } } });
  }
});
`,
		{ mode: 0o755 },
	);
	return p;
}

describe("Phase 0 Wave 3: delegate RPC runner pure-bug hotfixes", () => {
	it("Bug 1: wedged persistent OAR session on timeout/abort force-seals after bounded grace without hanging or leaking slots", async () => {
		const tmp = await makeTempDir("leaf-w3-oar-hang-");
		const fakeBin = writeConfigurableFakeOarCodex(tmp, "fake-codex-wedged.mjs");
		const worktree = path.join(tmp, "wt");
		await fsp.mkdir(worktree, { recursive: true });
		const activeDelegates = new Map<string, ActiveDelegateEntry>();
		const admission = createAdmissionController({
			platform: "darwin",
			maxConcurrency: 1,
			stateFilePath: path.join(tmp, "cgroups.json"),
		});
		const adapter = createDelegateAdapter({
			PATH: process.env.PATH,
			HOME: tmp,
			LEAF_DELEGATE_CODEX_BIN: fakeBin,
			LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmp, "homes"),
			FAKE_IGNORE_INTERRUPT: "1",
		});
		try {
			const t0 = Date.now();
			const res = await runExecdDelegate({
				rawParams: {
					provider: "codex",
					prompt: "HANG_FOREVER",
					worktreeRoot: worktree,
					workDir: worktree,
					actorId: "actor-hang",
					runId: "run-hang-1",
					timeoutMs: 120,
					killGraceMs: 120,
					ephemeralHome: false,
				},
				env: adapter.baseEnv,
				socketPath: path.join(tmp, "execd.sock"),
				sandbox: createSandboxDriver({ mode: "local" }),
				admission,
				activeDelegates,
				delegateAdapter: adapter,
				validateWorktree: () => ({ realWorktreeRoot: worktree, realWorkDir: worktree }),
				filterEnv: (e) => ({ ...(e as Record<string, string> | undefined) }),
				onEvent: () => {},
				validationError: (code, msg) => new Error(`${code}: ${msg}`),
			});
			const elapsedMs = Date.now() - t0;
			assert.equal(res.timedOut, true, "expected timedOut=true on wedged OAR session");
			assert.ok(elapsedMs < 3_000, `expected bounded abort drain (<3000ms), got ${elapsedMs}ms`);
			assert.equal(adapter.persistentPool.size, 0, "wedged timed-out session must NOT be retained in pool");
			assert.equal(activeDelegates.size, 0, "activeDelegates must be empty after forced teardown");
			assert.equal(admission.status().activeCount, 0, "admission slot must be released after forced teardown");
		} finally {
			await adapter.dispose();
			await admission.close();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("Bug 2 (R1/R3/R4/R6/R7/R8 + dead harnessRegistry): covers abort-in-prep, retain-throw cleanup, warm proxy skip, R6 eviction, bounded buffers, and R8 delete order", async () => {
		const tmp = await makeTempDir("leaf-w3-rpc-hygiene-");
		const fakeBin = writeConfigurableFakeOarCodex(tmp, "fake-codex-hygiene.mjs");
		const worktree = path.join(tmp, "wt");
		await fsp.mkdir(worktree, { recursive: true });
		const adapter = createDelegateAdapter({
			PATH: process.env.PATH,
			HOME: tmp,
			LEAF_DELEGATE_CODEX_BIN: fakeBin,
			LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmp, "homes"),
		});
		try {
			// Dead harnessRegistry removed
			assert.equal("harnessRegistry" in adapter, false, "dead DelegateAdapter.harnessRegistry must be removed");

			// R1: Abort during async prep before spawning/prompting
			let spawnCalled = false;
			const acPrep = new AbortController();
			const r1 = await adapter.run({
				provider: "codex",
				prompt: "SHOULD_NOT_SPAWN",
				cwd: worktree,
				actorId: "actor-r1",
				signal: acPrep.signal,
				onSpawn: () => { spawnCalled = true; },
				prepareColdCtxProxy: async () => {
					acPrep.abort("cancelled_during_prep");
					return {};
				},
			});
			assert.equal(r1.aborted, true, "R1: abort during async prep must return aborted=true");
			assert.equal(spawnCalled, false, "R1: must NOT spawn child after abort during async prep");

			// R3: Throwing onSessionRetained must NOT leave retainSessionAfterTurn=true (must seal & clean up)
			let extraCleanupRan = false;
			await assert.rejects(
				adapter.run({
					provider: "codex",
					prompt: "hello-r3",
					cwd: worktree,
					actorId: "actor-r3",
					ephemeralHome: false,
					onSessionRetained: async (attachCleanup) => {
						attachCleanup(() => { extraCleanupRan = true; });
						throw new Error("boom_retain_hook");
					},
				}),
				/boom_retain_hook/,
			);
			assert.equal(extraCleanupRan, true, "R3: partially attached cleanups must run when onSessionRetained throws");
			assert.equal(adapter.persistentPool.size, 0, "R3: failed retention must not populate pool");

			// R6a: Cancelled OAR turn (turnOutcome === 'cancelled') must NEVER be retained
			const r6Cancel = await adapter.run({
				provider: "codex",
				prompt: "CANCEL_TURN",
				cwd: worktree,
				actorId: "actor-r6-cancel",
				ephemeralHome: false,
			});
			assert.equal(r6Cancel.exitCode, null);
			assert.equal(adapter.persistentPool.size, 0, "R6: cancelled turn must NOT be retained in pool");

			// R6b: Stderr 403 account_fatal on a persistent OAR session must be detected BEFORE retain() and NEVER retained!
			const r6Key = buildPersistentDelegateKey({
				actorId: "actor-r6-fatal",
				provider: "codex",
				worktreeRoot: worktree,
				cwd: worktree,
				sandboxMode: "native",
				permissionMode: "auto",
				interactionMode: "default",
				bin: fakeBin,
			});
			let r6Sealed = false;
			let r6Sub: ((rec: unknown) => void) | null = null;
			const fakeR6Session = {
				get isSealed() { return r6Sealed; },
				get externalSessionId() { return "conv-r6-fatal"; },
				status: () => ({ value: { state: r6Sealed ? "exited" : "idle", activeBackgroundTasks: 0 }, seq: 1 }),
				usage: () => ({ value: { root: null }, seq: 1 }),
				subscribeRaw: (fn: (rec: unknown) => void) => {
					r6Sub = fn;
					return () => { r6Sub = null; };
				},
				prompt: async () => {
					queueMicrotask(() => {
						r6Sub?.({
							kind: "frame",
							seq: 2,
							frameType: "oar/stderr",
							receivedAt: Date.now(),
							native: {},
							events: [{ type: "stderr_chunk", text: "HTTP 403 Forbidden: account suspended (PERMISSION_DENIED)\n" }],
						});
						r6Sub?.({
							kind: "frame",
							seq: 3,
							frameType: "oar/turn_ended",
							receivedAt: Date.now(),
							native: {},
							events: [{ type: "turn_ended", outcome: "failed", failure: { kind: "runtime_error", message: "request failed" } }],
						});
					});
					return { ok: true };
				},
				abort: async () => {},
				seal: async () => { r6Sealed = true; return {} as never; },
			};
			await adapter.persistentPool.retain({
				key: r6Key,
				actorId: "actor-r6-fatal",
				provider: "codex",
				session: fakeR6Session as never,
				seededHome: null,
				lastUsedAt: Date.now(),
				persistedSessionWatermark: "wm-r6-fatal",
			});
			assert.equal(adapter.persistentPool.size, 1);
			const r6Fatal = await adapter.run({
				provider: "codex",
				prompt: "STDERR_403_FATAL",
				cwd: worktree,
				actorId: "actor-r6-fatal",
				ephemeralHome: false,
				persistedSessionWatermark: "wm-r6-fatal",
			});
			assert.ok(r6Fatal.accountFatal, "R6: stderr 403 account_fatal must be populated");
			assert.equal(r6Fatal.accountFatal.statusCode, 403);
			assert.equal(r6Sealed, true, "R6: stderr-403 account_fatal session must be sealed/evicted");
			assert.equal(adapter.persistentPool.size, 0, "R6: stderr-403 account_fatal session must NOT be retained in pool");

			// R7: BoundedTextBuffer & DelegateStreamCollector cap memory while streaming all chunks live
			const buf = new BoundedTextBuffer(120);
			for (let i = 0; i < 30; i += 1) buf.append(`chunk-${String(i).padStart(2, "0")}-abcdefghij\n`);
			assert.equal(buf.truncated, true);
			assert.ok(buf.retainedChars <= 120, `expected retainedChars <= 120, got ${buf.retainedChars}`);
			const rendered = buf.toString();
			assert.ok(rendered.includes("chunk-00-"), "head must be preserved");
			assert.ok(rendered.includes("chunk-29-"), "tail must be preserved");

			const streamCli = path.join(tmp, "large-stream-cli.mjs");
			fs.writeFileSync(
				streamCli,
				`#!/usr/bin/env node
for (let i = 0; i < 40; i += 1) {
  process.stdout.write(JSON.stringify({ type: 'text_delta', text: 'D' + String(i).padStart(2, '0') + ':' + 'x'.repeat(20) + '|' }) + '\\n');
  process.stderr.write('S' + String(i).padStart(2, '0') + ':' + 'e'.repeat(20) + '\\n');
}
process.stderr.write('TAIL_MARKER_403\\n');
`,
				{ mode: 0o755 },
			);
			let streamedDeltas = 0;
			let streamedStderr = 0;
			const r7 = await adapter.run({
				provider: "custom",
				prompt: "LARGE_STREAM",
				cwd: worktree,
				actorId: "actor-r7",
				ephemeralHome: true,
				customSpec: { bin: streamCli, argsTemplate: [], outputFormat: "jsonl" },
				maxDeltaChars: 160,
				maxStderrChars: 160,
				onEvent: (ev) => {
					if (ev.type === "text_delta") streamedDeltas += 1;
					if (ev.type === "stderr") streamedStderr += 1;
				},
			});
			assert.equal(streamedDeltas, 40, "R7: all text_delta events must still stream live");
			assert.ok(streamedStderr >= 1, "R7: stderr events must stream live");
			assert.ok(r7.text.includes("omitted"), "R7: retained delta text must be bounded");
			assert.ok(r7.stderr.includes("omitted") && r7.stderr.includes("TAIL_MARKER_403"), "R7: retained stderr must be bounded and keep tail");

			// R4: Warm pool reuse via runExecdDelegate must NOT start a fresh unused WorkerCapabilityProxy on Turn 2
			const fakeKernelSock = path.join(tmp, "kernel.sock");
			const kernelServer = net.createServer((s) => s.end());
			await new Promise<void>((resolve) => kernelServer.listen(fakeKernelSock, resolve));
			const activeDelegates = new Map<string, ActiveDelegateEntry>();
			const admission = createAdmissionController({
				platform: "darwin",
				maxConcurrency: 2,
				stateFilePath: path.join(tmp, "cgroups-r4.json"),
			});
			let proxyStartCalls = 0;
			const origProxyStart = WorkerCapabilityProxy.prototype.start;
			WorkerCapabilityProxy.prototype.start = function (this: WorkerCapabilityProxy) {
				proxyStartCalls += 1;
				return origProxyStart.call(this);
			};
			try {
				const runTurn = (turnId: string, convId?: string, persistedSessionWatermark?: string) =>
					runExecdDelegate({
						rawParams: {
							provider: "codex",
							prompt: `hello-${turnId}`,
							worktreeRoot: worktree,
							workDir: worktree,
							actorId: "actor-r4",
							actorKind: "worker",
							conversationId: convId,
							...(persistedSessionWatermark ? { persistedSessionWatermark } : {}),
							ephemeralHome: false,
							runtimeEnv: {
								LEAF_ACTOR_ID: "actor-r4",
								LEAF_KERNEL_SOCK: fakeKernelSock,
								LEAF_TURN_ID: turnId,
								LEAF_LEASE_EPOCH: "1",
							},
						},
						env: adapter.baseEnv,
						socketPath: path.join(tmp, "execd.sock"),
						sandbox: createSandboxDriver({ mode: "local" }),
						admission,
						activeDelegates,
						delegateAdapter: adapter,
						validateWorktree: () => ({ realWorktreeRoot: worktree, realWorkDir: worktree }),
						filterEnv: (e) => ({ ...(e as Record<string, string> | undefined) }),
						onEvent: () => {},
						validationError: (code, msg) => new Error(`${code}: ${msg}`),
					});
				const t1 = await runTurn("t1");
				assert.equal(t1.exitCode, 0);
				assert.equal(proxyStartCalls, 1, "R4: Turn 1 should start exactly 1 daemon WorkerCapabilityProxy");
				assert.equal(
					adapter.persistentPool.commitSessionWatermark({
						actorId: "actor-r4",
						retentionKey: t1.retainedSessionKey,
						runId: t1.runId,
						watermark: "wm-r4-1",
					}),
					true,
				);

				const t2 = await runTurn("t2", t1.conversationId, "wm-r4-1");
				assert.equal(t2.exitCode, 0);
				assert.equal(proxyStartCalls, 1, "R4: warm Turn 2 must NOT start a fresh unused WorkerCapabilityProxy");
			} finally {
				WorkerCapabilityProxy.prototype.start = origProxyStart;
				await adapter.closeSession("actor-r4");
				await admission.close();
				await new Promise<void>((resolve) => kernelServer.close(() => resolve()));
			}

			// R8: activeDelegates.delete(runId) must run AFTER lease.release() completes
			const r8Active = new Map<string, ActiveDelegateEntry>();
			let activeDuringRelease: boolean | null = null;
			const fakeAdmission = {
				async acquire(callId: string): Promise<AdmissionLease> {
					return {
						callId,
						mode: "local-concurrency",
						cgroupPath: null,
						acquiredAt: Date.now(),
						attachPid: async () => {},
						release: async () => {
							await new Promise((r) => setTimeout(r, 30));
							activeDuringRelease = r8Active.has("run-r8");
						},
					};
				},
			};
			await runExecdDelegate({
				rawParams: {
					provider: "mock",
					prompt: "hi",
					worktreeRoot: worktree,
					workDir: worktree,
					actorId: "actor-r8",
					runId: "run-r8",
				},
				env: adapter.baseEnv,
				socketPath: path.join(tmp, "execd.sock"),
				sandbox: createSandboxDriver({ mode: "local" }),
				admission: fakeAdmission as never,
				activeDelegates: r8Active,
				validateWorktree: () => ({ realWorktreeRoot: worktree, realWorkDir: worktree }),
				filterEnv: (e) => ({ ...(e as Record<string, string> | undefined) }),
				onEvent: () => {},
				validationError: (code, msg) => new Error(`${code}: ${msg}`),
			});
			assert.equal(activeDuringRelease, true, "R8: runId must stay in activeDelegates until lease.release() finishes");
			assert.equal(r8Active.has("run-r8"), false, "R8: runId must be removed once lease.release() finishes");
		} finally {
			await adapter.dispose();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("P1-2 + P1-3 + P1-5: rpc-runner owns checkedOutPoolEntry across prepareColdCtxProxy failure, forces teardown when turn_ended fires before hung prompt(), and avoids duplicating truncated delta + finalText", async () => {
		const tmp = await makeTempDir("leaf-p1-235-rpc-");
		const worktree = path.join(tmp, "wt");
		await fsp.mkdir(worktree, { recursive: true });
		const fakeBin = writeConfigurableFakeOarCodex(tmp, "fake-codex-p12.mjs");
		const adapter = createDelegateAdapter({
			PATH: process.env.PATH,
			HOME: tmp,
			LEAF_DELEGATE_CODEX_BIN: fakeBin,
			LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmp, "homes"),
		});
		try {
			// P1-2: Populate warm retained session (no retainedDaemonCtxProxy), then fail & abort inside prepareColdCtxProxy.
			const warm1 = await adapter.run({
				provider: "codex",
				prompt: "WARM_INIT",
				cwd: worktree,
				actorId: "actor-p12",
				ephemeralHome: false,
			});
			assert.equal(warm1.exitCode, 0);
			assert.equal(adapter.persistentPool.size, 1);

			// Turn 2 throws inside prepareColdCtxProxy AFTER checkoutReusable() returned the entry
			await assert.rejects(
				adapter.run({
					provider: "codex",
					prompt: "TURN_THROW_PROXY",
					cwd: worktree,
					actorId: "actor-p12",
					ephemeralHome: false,
					prepareColdCtxProxy: async () => {
						throw new Error("proxy_boot_failed");
					},
				}),
				/proxy_boot_failed/,
			);
			// Entry MUST have been checked back in (inUse === false), NOT leaked!
			const acAbort = new AbortController();
			const abortedTurn = await adapter.run({
				provider: "codex",
				prompt: "TURN_ABORT_PROXY",
				cwd: worktree,
				actorId: "actor-p12",
				ephemeralHome: false,
				signal: acAbort.signal,
				prepareColdCtxProxy: async () => {
					acAbort.abort("cancelled_in_proxy");
					return {};
				},
			});
			assert.equal(abortedTurn.aborted, true);

			// Turn 4 MUST still be able to check out and reuse the exact warm session (proving it was never stuck inUse=true!)
			const warmReuse = await adapter.run({
				provider: "codex",
				prompt: "WARM_REUSE_OK",
				cwd: worktree,
				actorId: "actor-p12",
				ephemeralHome: false,
			});
			assert.equal(warmReuse.exitCode, 0);
			assert.equal(adapter.persistentPool.size, 1);
			await adapter.closeSession("actor-p12");

			// P1-3: Driver emits `turn_ended` while `session.prompt()` stays unresolved -> abort/timeout MUST still force teardown!
			const listeners = new Set<(rec: Record<string, unknown>) => void>();
			let sealedCalled = false;
			const phases: string[] = [];
			const wedgedSession = {
				driverId: "oar-codex",
				isSealed: false,
				lastSeq: 0,
				status: () => ({ value: { state: sealedCalled ? "exited" : "ready" } }),
				usage: () => ({ value: { root: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } } }),
				subscribeRaw: (cb: (rec: Record<string, unknown>) => void) => {
					listeners.add(cb);
					return () => { listeners.delete(cb); };
				},
				prompt: () => {
					// Emit turn_ended immediately, BEFORE abort/timeout, while leaving prompt() Promise permanently unsettled!
					setTimeout(() => {
						for (const cb of listeners) {
							cb({
								kind: "frame",
								seq: 1,
								receivedAt: Date.now(),
								frameType: "test/turn_ended",
								events: [{ type: "turn_ended", outcome: "completed", finalText: "early-turn-end" }],
							});
						}
					}, 10);
					return new Promise(() => {});
				},
				abort: async () => {},
				seal: async () => {
					sealedCalled = true;
					wedgedSession.isSealed = true;
				},
			};
			const spec = adapter.resolveSpec("codex");
			const wedgedKey = buildPersistentDelegateKey({
				actorId: "actor-p13",
				provider: "codex",
				worktreeRoot: worktree,
				cwd: worktree,
				sandboxMode: "native",
				permissionMode: "auto",
				interactionMode: "default",
				bin: spec.bin,
			});
			await adapter.persistentPool.retain({
				key: wedgedKey,
				actorId: "actor-p13",
				provider: "codex",
				session: wedgedSession as unknown as RetainedDelegateSession["session"],
				seededHome: null,
				ctxProxyForwarder: null,
				lastUsedAt: Date.now(),
				inUse: false,
				persistedSessionWatermark: "wm-p13",
				onDispose: [],
			});

			const t0 = Date.now();
			const wedgedRes = await adapter.run({
				provider: "codex",
				prompt: "WEDGED_PROMPT_AFTER_TURN_END",
				onEvent: ev => { if (ev.type === "runtime_phase") phases.push(ev.phase); },
				cwd: worktree,
				actorId: "actor-p13",
				ephemeralHome: false,
				persistedSessionWatermark: "wm-p13",
				timeoutMs: 80,
				killGraceMs: 100,
			});
			const elapsed = Date.now() - t0;
			assert.equal(wedgedRes.timedOut, true);
			assert.deepEqual(phases, ["prompt_pending", "turn_ended"]);
			assert.ok(!wedgedRes.events.some(ev => ev.type === "runtime_phase"));
			assert.equal(sealedCalled, true, "P1-3: forced teardown MUST seal session even when turn_ended fired before timeout");
			assert.ok(elapsed < 2_000, `P1-3: prompt() hung after turn_ended must finish within bounded time, took ${elapsed}ms`);

			// P1-5: Truncated BoundedTextBuffer + complete finalText MUST prefer finalText without duplicating marker+finalText
			const fullPayload = Array.from({ length: 40 }, (_, i) => `CHUNK-${String(i).padStart(2, "0")}-${"z".repeat(20)}|`).join("");
			const dupCli = path.join(tmp, "truncated-with-final-cli.mjs");
			fs.writeFileSync(
				dupCli,
				`#!/usr/bin/env node
const chunks = ${JSON.stringify(Array.from({ length: 40 }, (_, i) => `CHUNK-${String(i).padStart(2, "0")}-${"z".repeat(20)}|`))};
for (const c of chunks) {
  process.stdout.write(JSON.stringify({ type: 'text_delta', text: c }) + '\\n');
}
process.stdout.write(JSON.stringify({ type: 'result', result: chunks.join('') }) + '\\n');
`,
				{ mode: 0o755 },
			);
			const p15Res = await adapter.run({
				provider: "custom",
				prompt: "LARGE_WITH_FINAL",
				cwd: worktree,
				actorId: "actor-p15",
				ephemeralHome: true,
				customSpec: { bin: dupCli, argsTemplate: [], outputFormat: "jsonl" },
				maxDeltaChars: 160,
			});
			assert.equal(p15Res.finalText, fullPayload);
			assert.ok(
				p15Res.text.length < fullPayload.length,
				`P1-5: truncated delta + finalText MUST NOT concatenate marker + full finalText (got ${p15Res.text.length} vs ${fullPayload.length})`,
			);
			assert.equal(
				p15Res.text.split("CHUNK-00-").length - 1,
				1,
				"P1-5: head chunk must appear exactly ONCE (no duplication)",
			);
			assert.equal(
				p15Res.text.split("CHUNK-39-").length - 1,
				1,
				"P1-5: tail chunk must appear exactly ONCE (no duplication)",
			);
			assert.equal(
				p15Res.text.split("...[omitted").length - 1,
				1,
				"P1-5: bounded text must contain a single omission marker, not duplicated marker + full text",
			);
		} finally {
			await adapter.dispose();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("runExecdDelegate emits periodic admission_queued heartbeats while queued and admission_acquired once admitted (and stays silent on uncontended fast path)", async () => {
		const tmp = await makeTempDir("leaf-i4648-adm-hb-");
		const worktree = path.join(tmp, "wt");
		await fsp.mkdir(worktree, { recursive: true });
		const admission = createAdmissionController({
			platform: "darwin",
			maxConcurrency: 1,
			pollIntervalMs: 15,
			stateFilePath: path.join(tmp, "cgroups.json"),
		});
		const adapter = createDelegateAdapter({
			PATH: process.env.PATH,
			HOME: tmp,
			LEAF_ADMISSION_HEARTBEAT_MS: "25",
		});
		try {
			await admission.init();
			// 1. Contended path: hold the sole admission slot so runExecdDelegate queues
			const holder = await admission.acquire("holder-slot");
			const contendedEvents: DelegateEvent[] = [];
			const active = new Map<string, ActiveDelegateEntry>();
			const runP = runExecdDelegate({
				rawParams: {
					provider: "mock",
					prompt: "queued turn",
					worktreeRoot: worktree,
					workDir: worktree,
					actorId: "actor-i4648",
					runId: "run-i4648-queued",
				},
				env: { ...adapter.baseEnv, LEAF_ADMISSION_HEARTBEAT_MS: "25" },
				socketPath: path.join(tmp, "execd.sock"),
				sandbox: createSandboxDriver({ mode: "local" }),
				admission,
				activeDelegates: active,
				validateWorktree: () => ({ realWorktreeRoot: worktree, realWorkDir: worktree }),
				filterEnv: (e) => ({ ...(e as Record<string, string> | undefined) }),
				onEvent: (ev) => contendedEvents.push(ev),
				validationError: (code, msg) => new Error(`${code}: ${msg}`),
			});

			await new Promise((r) => setTimeout(r, 95));
			const queuedBeforeRelease = contendedEvents.filter((e) => e.type === "admission_queued");
			assert.ok(
				queuedBeforeRelease.length >= 2,
				`expected >= 2 admission_queued heartbeats while waiting, got ${queuedBeforeRelease.length}`,
			);
			const sample = queuedBeforeRelease[0]!;
			assert.equal(sample.type, "admission_queued");
			assert.equal(sample.activeCount, 1);
			assert.ok((sample.queuedCount ?? 0) >= 1);
			assert.equal(sample.maxConcurrency, 1);
			assert.ok(sample.waitedMs >= 0);

			await holder.release();
			const res = await runP;
			assert.equal(res.exitCode, 0);

			const acquiredEvents = contendedEvents.filter((e) => e.type === "admission_acquired");
			assert.equal(acquiredEvents.length, 1, "expected exactly 1 admission_acquired event after queued wait");
			const lastQueuedIdx = contendedEvents.map((e) => e.type).lastIndexOf("admission_queued");
			const acquiredIdx = contendedEvents.findIndex((e) => e.type === "admission_acquired");
			assert.ok(acquiredIdx > lastQueuedIdx, "admission_acquired must follow all admission_queued heartbeats");

			// 2. Uncontended fast path: should emit zero admission_queued / admission_acquired events
			const fastEvents: DelegateEvent[] = [];
			const fastRes = await runExecdDelegate({
				rawParams: {
					provider: "mock",
					prompt: "fast turn",
					worktreeRoot: worktree,
					workDir: worktree,
					actorId: "actor-i4648",
					runId: "run-i4648-fast",
				},
				env: { ...adapter.baseEnv, LEAF_ADMISSION_HEARTBEAT_MS: "500" },
				socketPath: path.join(tmp, "execd.sock"),
				sandbox: createSandboxDriver({ mode: "local" }),
				admission,
				activeDelegates: active,
				validateWorktree: () => ({ realWorktreeRoot: worktree, realWorkDir: worktree }),
				filterEnv: (e) => ({ ...(e as Record<string, string> | undefined) }),
				onEvent: (ev) => fastEvents.push(ev),
				validationError: (code, msg) => new Error(`${code}: ${msg}`),
			});
			assert.equal(fastRes.exitCode, 0);
			assert.equal(fastEvents.filter((e) => e.type === "admission_queued").length, 0);
			assert.equal(fastEvents.filter((e) => e.type === "admission_acquired").length, 0);
		} finally {
			await admission.close();
			await adapter.dispose();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("D2: preserves structured HTTP 403 quota/billing without false account_fatal and keeps auth/rate_limit priority above HTTP 400 domain errors", async () => {
		const tmp = await makeTempDir("leaf-i5210-rpc-d2-");
		const workDir = path.join(tmp, "work");
		await fsp.mkdir(workDir, { recursive: true });
		const mockCodex = await writeExecScript(
			tmp,
			"mock-codex-403-quota.mjs",
			`#!/usr/bin/env node
console.log(JSON.stringify({ type: "thread.started", thread_id: "thr-403-q" }));
console.log(JSON.stringify({
  type: "turn.failed",
  error: {
    message: "Upstream gateway rejected tier limit",
    codexErrorInfo: { usageLimitExceeded: { httpStatusCode: 403 } },
  },
}));
process.exit(1);
`,
		);
		const adapter = createDelegateAdapter({
			PATH: process.env.PATH,
			HOME: tmp,
			LEAF_DELEGATE_CODEX_BIN: mockCodex,
			LEAF_DELEGATE_CODEX_ARGS: "exec --json {{prompt}}",
		});
		try {
			const res = await adapter.run({
				provider: "codex",
				prompt: "check quota",
				cwd: workDir,
				actorId: "w-i5210-403",
				ephemeralHome: true,
			});
			assert.equal(res.exitCode, 1);
			assert.equal(res.accountFatal, undefined, "structured 403 usageLimitExceeded must not emit accountFatal");
			assert.equal(res.structuredFailure?.kind, "quota");
			assert.equal(res.structuredFailure?.httpStatus, 403);
			assert.equal(res.structuredFailure?.invalidRequest, undefined);
		} finally {
			await adapter.dispose();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});
