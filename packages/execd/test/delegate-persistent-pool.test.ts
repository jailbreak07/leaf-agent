import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { IDLE_PSI_PATHS } from "../../../scripts/run-tests.mjs";
import { type ControlOutcome, createHarnessSession, type HarnessCapabilities, type HarnessSessionKernel, type HarnessSessionSpi, prepareSeededHome, type RawRecord, type RawSubscribeOptions } from "../../harness/src/index.ts";
import { KernelClient, openKernelDb, startKernel } from "../../kernel/src/index.ts";
import type { WorkerCapabilityProxy } from "../src/capability/ctx-proxy.ts";
import { ensurePrivateProxyDir, resolveProxySocketPath } from "../src/capability/proxy-socket-perms.ts";
import { createAdmissionController } from "../src/admission/psi-cgroup.ts";
import { createExecdClient, ExecdClient, ExecdClientError } from "../src/client.ts";
import { createExecdDaemon, type ExecdDaemonOptions } from "../src/daemon.ts";
import { PersistentCtxProxyForwarder } from "../src/delegate/ctx-proxy-forwarder.ts";
import {
	evictExecdActorPersistentHomes,
	type PersistentHomeWorkDirRecord,
	recordPersistentHomeWorkDir,
	resolveDelegateHomeGcIntervalMs,
	sweepExecdDelegateHomes,
} from "../src/delegate/home-gc.ts";
import {
	buildPersistentDelegateKey,
	DEFAULT_IDLE_TTL_MS,
	DEFAULT_MAX_SESSIONS,
	PersistentDelegateSessionPool,
	resolvePersistentPoolIdleTtlMs,
	resolvePersistentPoolMaxSessions,
	type RetainedDelegateSession,
} from "../src/delegate/persistent-pool.ts";
import type { ActiveDelegateEntry, ExecdDelegateAdapterHandle } from "../src/delegate/provider-registry.ts";
import { createDelegateAdapter } from "../src/delegate/rpc-runner.ts";
import { createWorkerCapabilityProxy, PLATFORM_ALLOWED_KERNEL_OPS, resolveAllowedKernelOps, ROOT_ALLOWED_KERNEL_OPS, sanitizeWorkerKernelRequest, WORKER_ALLOWED_KERNEL_OPS } from "../src/index.ts";
import { sanitizeSandboxChildEnv } from "../src/sandbox/env-sanitize.ts";
import { BackgroundTaskRegistry } from "../src/tools/background-tasks.ts";
import {
	cancelDaemonDelegateOrActor,
	killDaemonActor,
	type DaemonToolHandlerDeps,
} from "../src/tools/daemon-tool-handler.ts";
import { createWorktreeDriver } from "../src/worktree/driver.ts";
import { writeFakePersistentCodex as writeFakePersistentCodexBase } from "./helpers/fake-cli.ts";
import { initGitRepoSync } from "./helpers/git.ts";
import { sendProxyRpc as sendUdsRpc } from "./helpers/proxy.ts";
import { makeTempDir as makeTmpDir } from "./helpers/tmp.ts";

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

// --- Consolidated d1 r2 delegate pool tests ---
function writeFakePersistentCodex(dir: string, name: string): string {
	return writeFakePersistentCodexBase(dir, name, {
		emitTokenUsage: true,
		includeProxyInDelta: true,
		slowPrefix: "SLOW:",
		slowDelayMs: 120,
		delayMs: 5,
	});
}

describe("Round-2 Domain 1 Execd Delegate Remediation ([NEW-B1], [D1-B2], [NB-D1-1])", () => {
	it("[NEW-B1] DelegateAdapter 3-turn warm persistent session reports exact per-turn usage (1000, 1200, 800 tok; $0.10, $0.12, $0.08) without O(N^2) inflation", async () => {
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-r2-execd-usage-"));
		const fakeBin = writeFakePersistentCodex(tmpDir, "fake-codex-usage.mjs");
		const adapter = createDelegateAdapter({
			PATH: process.env.PATH,
			HOME: tmpDir,
			LEAF_DELEGATE_CODEX_BIN: fakeBin,
			LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmpDir, "homes"),
		});
		try {
			const r1 = await adapter.run({ provider: "codex", prompt: "turn 1", cwd: tmpDir, actorId: "w-bill", model: "gpt-5" });
			assert.equal(
				adapter.persistentPool.commitSessionWatermark({
					actorId: "w-bill",
					retentionKey: r1.retainedSessionKey,
					runId: r1.runId,
					watermark: "wm-bill-1",
				}),
				true,
			);
			const r2 = await adapter.run({ provider: "codex", prompt: "turn 2", cwd: tmpDir, actorId: "w-bill", model: "gpt-5", conversationId: r1.conversationId, persistedSessionWatermark: "wm-bill-1" });
			assert.equal(
				adapter.persistentPool.commitSessionWatermark({
					actorId: "w-bill",
					retentionKey: r2.retainedSessionKey,
					runId: r2.runId,
					watermark: "wm-bill-2",
				}),
				true,
			);
			const r3 = await adapter.run({ provider: "codex", prompt: "turn 3", cwd: tmpDir, actorId: "w-bill", model: "gpt-5", conversationId: r1.conversationId, persistedSessionWatermark: "wm-bill-2" });

			const pid1 = r1.text.match(/pid=(\d+)/)?.[1];
			const pid2 = r2.text.match(/pid=(\d+)/)?.[1];
			const pid3 = r3.text.match(/pid=(\d+)/)?.[1];
			assert.ok(pid1 && pid1 === pid2 && pid2 === pid3, `All 3 turns must reuse one warm persistent PID (got ${pid1}, ${pid2}, ${pid3})`);

			assert.equal(r1.usage?.totalTokens, 1000);
			assert.equal(r2.usage?.totalTokens, 1200);
			assert.equal(r3.usage?.totalTokens, 800);
			assert.equal(r1.usage?.costUsd, 0.1);
			assert.equal(r2.usage?.costUsd, 0.12);
			assert.equal(r3.usage?.costUsd, 0.08);
			assert.equal(r1.usage?.contextTokens, 700);
			assert.equal(r2.usage?.contextTokens, 1500);
			assert.equal(r3.usage?.contextTokens, 2000);
		} finally {
			await adapter.dispose();
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("[D1-B2] ExecdDaemon shares ONE DelegateAdapter pool across delegate.run RPCs, keeps ctxProxy alive, and closes on delegate.cancel / actor.kill / daemon.close", async (t) => {
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-r2-daemon-pool-"));
		const wtDir = path.join(tmpDir, "wt");
		await fsp.mkdir(wtDir, { recursive: true });
		const fakeBin = writeFakePersistentCodex(tmpDir, "fake-codex-daemon.mjs");
		const sockPath = path.join(tmpDir, "execd.sock");
		const daemon = createTestExecdDaemon({
			socketPath: sockPath,
			sandboxMode: "local",
			worktreeGc: false,
			env: {
				PATH: process.env.PATH,
				HOME: tmpDir,
				LEAF_DELEGATE_CODEX_BIN: fakeBin,
				LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmpDir, "homes"),
			},
			log: () => {},
		}, t);
		await daemon.start();
		const client = createExecdClient({ socketPath: sockPath });
		t.after(async () => {
			await client.close().catch(() => {});
		});
		try {
			const t1 = await client.runDelegate({
				provider: "codex", prompt: "turn 1", worktreeRoot: wtDir, workDir: wtDir,
				actorId: "actor-shared-1", model: "gpt-5",
			});
			assert.equal(t1.exitCode, 0);
			const pid1 = t1.text.match(/pid=(\d+)/)?.[1];
			const proxy1 = t1.text.match(/proxy=([^\s]+)/)?.[1];
			assert.ok(pid1, "Turn 1 must report child PID");
			assert.equal(daemon.delegateAdapter.persistentPool.size, 1, "ExecdDaemon must retain session in shared pool after RPC 1");
			if (proxy1 && proxy1 !== "none") {
				assert.equal(fs.existsSync(proxy1), true, "Retained session's WorkerCapabilityProxy socket must stay alive after RPC 1");
			}

			// Turn 2 via separate RPC MUST reuse the exact same warm child PID!
			const wmCommit = await client.commitDelegateSessionWatermark({
				actorId: "actor-shared-1",
				retentionKey: t1.retainedSessionKey,
				runId: t1.runId,
				watermark: "wm-shared-1",
			});
			assert.equal(wmCommit.updated, true);
			const t2 = await client.runDelegate({
				provider: "codex", prompt: "turn 2", worktreeRoot: wtDir, workDir: wtDir,
				actorId: "actor-shared-1", model: "gpt-5", conversationId: t1.conversationId,
				persistedSessionWatermark: "wm-shared-1",
			});
			assert.equal(t2.exitCode, 0);
			const pid2 = t2.text.match(/pid=(\d+)/)?.[1];
			assert.equal(pid2, pid1, "RPC 2 must reuse the exact same warm persistent session PID in ExecdDaemon");
			assert.equal(t2.usage?.totalTokens, 1200, "Warm RPC 2 must emit per-turn delta usage");

			// delegate.cancel closes retained session for actor-shared-1
			const cancelRes = await client.cancelDelegate({ actorId: "actor-shared-1", reason: "test_cancel" });
			assert.equal(cancelRes.cancelled, true);
			assert.equal(daemon.delegateAdapter.persistentPool.size, 0, "delegate.cancel must close retained pooled session");
			if (proxy1 && proxy1 !== "none") {
				assert.equal(fs.existsSync(proxy1), false, "Closing pooled session must close its retained WorkerCapabilityProxy");
			}

			// Turn 3 spawns a new session, then actor.kill closes it
			const t3 = await client.runDelegate({
				provider: "codex", prompt: "turn 3", worktreeRoot: wtDir, workDir: wtDir,
				actorId: "actor-shared-2", model: "gpt-5",
			});
			assert.equal(t3.exitCode, 0);
			assert.equal(daemon.delegateAdapter.persistentPool.size, 1);
			const killRes = await client.killActor("actor-shared-2", "test_kill");
			assert.equal(killRes.cancelled, true);
			assert.equal(daemon.delegateAdapter.persistentPool.size, 0, "actor.kill must close retained pooled session");

			// Turn 4 retained, then daemon.close() disposes the entire pool
			await client.runDelegate({
				provider: "codex", prompt: "turn 4", worktreeRoot: wtDir, workDir: wtDir,
				actorId: "actor-shared-3", model: "gpt-5",
			});
			assert.equal(daemon.delegateAdapter.persistentPool.size, 1);
		} finally {
			await client.close();
			await daemon.close("test_done");
			assert.equal(daemon.delegateAdapter.persistentPool.size, 0, "daemon.close() must dispose shared delegateAdapter pool");
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("[D1-B2] PersistentDelegateSessionPool checkout lock prevents concurrent same-key collisions & expanded key covers all security/session dimensions", async () => {
		// 1. Expanded buildPersistentDelegateKey checks
		const base = {
			actorId: "a1", provider: "codex", runtimeId: "rt-1",
			worktreeRoot: "/wt", cwd: "/wt/sub1", sandboxMode: "workspace_write",
			permissionMode: "auto", interactionMode: "default", bin: "codex",
			model: "gpt-5", effort: "high", ctxProxySock: "/tmp/p1.sock",
			extraArgs: ["--foo"], seedHomeDir: "/seed/a",
			writeScope: ["src"], denyRead: ["/etc/secret"], upstreamProxyUrl: "http://127.0.0.1:8080",
			delegateAuthEnv: { OPENAI_API_KEY: "sk-secret-alpha-12345" },
		};
		const kBase = buildPersistentDelegateKey(base);
		assert.equal(kBase.includes("sk-secret-alpha-12345"), false, "Raw delegateAuthEnv secret MUST NEVER appear in key (SHA-256 digest only)");
		assert.notEqual(kBase, buildPersistentDelegateKey({ ...base, cwd: "/wt/sub2" }));
		assert.notEqual(kBase, buildPersistentDelegateKey({ ...base, port: "3005" }));
		assert.notEqual(kBase, buildPersistentDelegateKey({ ...base, extraArgs: ["--bar"] }));
		assert.notEqual(kBase, buildPersistentDelegateKey({ ...base, seedHomeDir: "/seed/b" }));
		assert.notEqual(kBase, buildPersistentDelegateKey({ ...base, writeScope: [] }));
		assert.notEqual(kBase, buildPersistentDelegateKey({ ...base, denyRead: ["/etc/other"] }));
		assert.notEqual(kBase, buildPersistentDelegateKey({ ...base, upstreamProxyUrl: "http://127.0.0.1:9090" }));
		assert.notEqual(kBase, buildPersistentDelegateKey({ ...base, delegateAuthEnv: { OPENAI_API_KEY: "sk-secret-beta-99999" } }));

		// 2. Unit checkout lock + conversationId mismatch + checkin + releaseKey
		const pool = new PersistentDelegateSessionPool();
		let sealed = false;
		let disposeHookCalled = 0;
		const entry: RetainedDelegateSession = {
			key: kBase, actorId: "a1", provider: "codex", seededHome: null, lastUsedAt: Date.now(),
			persistedSessionWatermark: "wm-lock-1",
			onDispose: [() => { disposeHookCalled += 1; }],
			session: {
				get isSealed() { return sealed; },
				get externalSessionId() { return "conv-1"; },
				status: () => ({ value: { state: sealed ? "exited" : "idle", activeBackgroundTasks: 0 }, seq: 1 }),
				seal: async () => { sealed = true; return {} as never; },
			} as never,
		};
		await pool.retain(entry);
		assert.equal(pool.checkoutReusable(kBase, { conversationId: "conv-WRONG", persistedSessionWatermark: "wm-lock-1" }), null, "Mismatched conversationId must reject reuse");
		const firstCheckout = pool.checkoutReusable(kBase, { conversationId: "conv-1", persistedSessionWatermark: "wm-lock-1" });
		assert.equal(firstCheckout, entry);
		assert.equal(pool.checkoutReusable(kBase, { conversationId: "conv-1", persistedSessionWatermark: "wm-lock-1" }), null, "Concurrent second checkout while inUse must return null");
		pool.checkin(firstCheckout!);
		assert.equal(pool.checkoutReusable(kBase, { conversationId: "conv-1", persistedSessionWatermark: "wm-lock-1" }), entry, "After checkin, entry is reusable again");
		await pool.releaseKey(kBase);
		assert.equal(sealed, true);
		assert.equal(disposeHookCalled, 1);

		// 3. Live concurrent same-key turns on DelegateAdapter do NOT collide on one live session
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-r2-concurrent-"));
		const fakeBin = writeFakePersistentCodex(tmpDir, "fake-codex-conc.mjs");
		const adapter = createDelegateAdapter({
			PATH: process.env.PATH,
			HOME: tmpDir,
			LEAF_DELEGATE_CODEX_BIN: fakeBin,
			LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmpDir, "homes"),
		});
		try {
			// Prime pool with one session
			const prime = await adapter.run({ provider: "codex", prompt: "prime", cwd: tmpDir, actorId: "w-conc", model: "gpt-5" });
			assert.equal(prime.exitCode, 0);
			// Launch two concurrent same-key slow turns: first checks out pooled session, second spawns its own cleanly without colliding!
			const [c1, c2] = await Promise.all([
				adapter.run({ provider: "codex", prompt: "SLOW:one", cwd: tmpDir, actorId: "w-conc", model: "gpt-5", conversationId: prime.conversationId }),
				adapter.run({ provider: "codex", prompt: "SLOW:two", cwd: tmpDir, actorId: "w-conc", model: "gpt-5", conversationId: prime.conversationId }),
			]);
			assert.equal(c1.exitCode, 0);
			assert.equal(c2.exitCode, 0);
			const p1 = c1.text.match(/pid=(\d+)/)?.[1];
			const p2 = c2.text.match(/pid=(\d+)/)?.[1];
			assert.ok(p1 && p2 && p1 !== p2, `Concurrent same-key turns must not collide on one PID (got ${p1} vs ${p2})`);
		} finally {
			await adapter.dispose();
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("[NB-D1-1] sanitizeSandboxChildEnv strips CLAUDECODE and CLAUDE_CODE_* from both baseEnv and extraEnv", () => {
		const sanitized = sanitizeSandboxChildEnv(
			{
				PATH: "/usr/bin",
				CLAUDECODE: "1",
				CLAUDE_CODE_ENTRYPOINT: "cli",
				CLAUDE_CODE_SSE_PORT: "9999",
			},
			{
				CUSTOM_OK: "yes",
				CLAUDECODE: "1",
				CLAUDE_CODE_SESSION_ID: "nested-123",
				claude_code_custom: "nested-lower",
			},
		);
		assert.equal(sanitized.CUSTOM_OK, "yes");
		assert.equal(sanitized.CLAUDECODE, undefined);
		assert.equal(sanitized.CLAUDE_CODE_ENTRYPOINT, undefined);
		assert.equal(sanitized.CLAUDE_CODE_SSE_PORT, undefined);
		assert.equal(sanitized.CLAUDE_CODE_SESSION_ID, undefined);
		assert.equal(sanitized.claude_code_custom, undefined);
	});
});

// --- Consolidated persistent pool proxy forward tests ---
/**
 * Fake persistent OAR codex process that stays alive across turns, connects to
 * `process.env.LEAF_CTX_PROXY_SOCK` on EVERY turn, exchanges an NDJSON ping/pong
 * with the live upstream proxy, and outputs `pid=<pid>:turn=<idx>:reply=<tag>:sock=<envSock>`.
 */
function writeLiveProxyProbingFakeCodex(dir: string, name: string): string {
	const p = path.join(dir, name);
	fs.writeFileSync(
		p,
		`#!/usr/bin/env node
import net from 'node:net';
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
let turnCount = 0;
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');

function probeProxy(sockPath, turnIdx) {
  return new Promise((resolve) => {
    if (!sockPath) { resolve('NO_SOCK'); return; }
    const c = net.createConnection(sockPath);
    let buf = '';
    const timer = setTimeout(() => { c.destroy(); resolve('TIMEOUT'); }, 3000);
    c.once('connect', () => {
      c.write(JSON.stringify({ id: 'req-' + turnIdx, op: 'probe', turn: turnIdx }) + '\\n');
    });
    c.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\\n');
      if (nl !== -1) {
        clearTimeout(timer);
        const line = buf.slice(0, nl).trim();
        c.destroy();
        try {
          const parsed = JSON.parse(line);
          resolve(parsed.tag || 'UNKNOWN');
        } catch {
          resolve('BAD_JSON');
        }
      }
    });
    c.once('error', (err) => {
      clearTimeout(timer);
      resolve('ERR:' + (err.code || err.message));
    });
    c.once('close', () => {
      clearTimeout(timer);
      if (!buf.includes('\\n')) resolve('CLOSED_EOF');
    });
  });
}

rl.on('line', async (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') { send({ id: msg.id, result: { ok: true } }); return; }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    const tid = msg.params?.threadId ?? ('thr-' + process.pid);
    send({ id: msg.id, result: { thread: { id: tid }, model: 'gpt-5' } });
    return;
  }
  if (msg.method === 'turn/start') {
    const idx = turnCount++;
    const tid = 'turn-' + process.pid + '-' + idx;
    send({ id: msg.id, result: { turn: { id: tid } } });
    send({ method: 'turn/started', params: { threadId: msg.params.threadId, turn: { id: tid } } });
    const sockPath = process.env.LEAF_CTX_PROXY_SOCK || '';
    const reply = await probeProxy(sockPath, idx);
    send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: msg.params.threadId,
        delta: 'pid=' + process.pid + ':turn=' + idx + ':reply=' + reply + ':sock=' + sockPath,
      },
    });
    send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: tid, status: 'completed' } } });
  }
});
`,
		{ mode: 0o755 },
	);
	return p;
}

async function startMockProxyServer(sockPath: string, tag: string): Promise<{ close(): Promise<void> }> {
	try { fs.unlinkSync(sockPath); } catch { /* ignore */ }
	const server = net.createServer((sock) => {
		let buf = "";
		sock.on("data", (chunk) => {
			buf += chunk.toString("utf8");
			let nl = buf.indexOf("\n");
			while (nl !== -1) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (line) {
					const req = JSON.parse(line) as { id?: string; turn?: number };
					sock.write(`${JSON.stringify({ id: req.id ?? "1", ok: true, tag, turn: req.turn })}\n`);
				}
				nl = buf.indexOf("\n");
			}
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(sockPath, () => resolve());
	});
	return {
		async close() {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			try { fs.unlinkSync(sockPath); } catch { /* ignore */ }
		},
	};
}

describe("#4: Persistent OAR pool key stability & live per-turn ctxProxySock forwarding", () => {
	it("normalizes ephemeral per-turn ctxProxySock in buildPersistentDelegateKey while isolating proxy presence & scope keys", () => {
		const base = {
			actorId: "del-model-1",
			provider: "codex",
			runtimeId: "rt-1",
			worktreeRoot: "/wt",
			cwd: "/wt",
			sandboxMode: "workspace_write",
			permissionMode: "auto",
			interactionMode: "default",
			bin: "codex",
			model: "gpt-5",
		};
		const kTurn1 = buildPersistentDelegateKey({
			...base,
			ctxProxySock: "/tmp/leaf-cp-1002/cp-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.sock",
		});
		const kTurn2 = buildPersistentDelegateKey({
			...base,
			ctxProxySock: "/tmp/leaf-cp-1002/cp-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.sock",
		});
		assert.equal(kTurn1, kTurn2, "Different random per-turn ctxProxySock paths MUST hit the same persistent pool key");

		const kNoProxy = buildPersistentDelegateKey({ ...base });
		assert.notEqual(kTurn1, kNoProxy, "Proxied and unproxied turns MUST NOT share a pool key");

		const kScopeA = buildPersistentDelegateKey({ ...base, ctxProxyKey: "runner-proxy:worker:p1:projA", ctxProxySock: "/tmp/a.sock" });
		const kScopeB = buildPersistentDelegateKey({ ...base, ctxProxyKey: "runner-proxy:worker:p1:projB", ctxProxySock: "/tmp/b.sock" });
		assert.notEqual(kScopeA, kScopeB, "Distinct logical ctxProxyKey scopes MUST isolate pool entries");
	});

	it("reuses the EXACT same warm persistent OAR child PID across Turn 1 -> Turn 2 while transparently forwarding Turn 2 traffic to Turn 2's live ctxProxySock", async (t) => {
		if (process.platform === "win32") {
			t.skip("[PLATFORM_ONLY] POSIX Unix domain socket ctxProxySock forwarder test requires POSIX");
			return;
		}
		await fsp.mkdir(os.tmpdir(), { recursive: true });
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i3580-pool-fwd-"));
		const fakeBin = writeLiveProxyProbingFakeCodex(tmpDir, "fake-codex-proxy.mjs");
		const proxyDir = ensurePrivateProxyDir(path.join("/tmp", `leaf-cp-${process.getuid?.() ?? "user"}`));
		const proxy1Path = resolveProxySocketPath({ socketDir: proxyDir });
		const proxy2Path = resolveProxySocketPath({ socketDir: proxyDir });
		assert.notEqual(proxy1Path, proxy2Path);

		const adapter = createDelegateAdapter({
			PATH: process.env.PATH,
			HOME: tmpDir,
			LEAF_DELEGATE_CODEX_BIN: fakeBin,
			LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmpDir, "homes"),
		});
		let p1: { close(): Promise<void> } | null = null;
		let p2: { close(): Promise<void> } | null = null;
		let forwarderSockPath = "";

		try {
			// Turn 1: live proxy1 -> child connects via stable forwarder -> receives proxy-turn-1
			p1 = await startMockProxyServer(proxy1Path, "proxy-turn-1");
			const r1 = await adapter.run({
				provider: "codex",
				prompt: "turn 1",
				cwd: tmpDir,
				actorId: "del-model-warm",
				model: "gpt-5",
				env: { LEAF_CTX_PROXY_SOCK: proxy1Path },
			});
			assert.equal(r1.exitCode, 0, r1.stderr);
			const m1 = r1.text.match(/pid=(\d+):turn=(\d+):reply=([^:]+):sock=([^\s]+)/);
			assert.ok(m1, `unexpected Turn-1 output: ${r1.text}`);
			const [, pid1, turn1Idx, reply1, sock1] = m1;
			assert.equal(turn1Idx, "0");
			assert.equal(reply1, "proxy-turn-1");
			assert.notEqual(sock1, proxy1Path, "Child must bind to the stable forwarder socket, not Turn-1 ephemeral socket");
			forwarderSockPath = sock1!;
			assert.equal(adapter.persistentPool.size, 1);

			// Simulate Runner closing and unlinking Turn-1's per-turn RunnerCtxProxy!
			await p1.close();
			p1 = null;
			assert.equal(fs.existsSync(proxy1Path), false, "Turn-1 proxy must be closed & unlinked before Turn 2");

			// Turn 2: brand new live proxy2 -> MUST hit warm pool (same PID!) AND reach proxy-turn-2 LIVE!
			assert.equal(
				adapter.persistentPool.commitSessionWatermark({
					actorId: "del-model-warm",
					retentionKey: r1.retainedSessionKey,
					runId: r1.runId,
					watermark: "wm-fwd-1",
				}),
				true,
			);
			p2 = await startMockProxyServer(proxy2Path, "proxy-turn-2");
			const r2 = await adapter.run({
				provider: "codex",
				prompt: "turn 2",
				cwd: tmpDir,
				actorId: "del-model-warm",
				model: "gpt-5",
				conversationId: r1.conversationId,
				persistedSessionWatermark: "wm-fwd-1",
				env: { LEAF_CTX_PROXY_SOCK: proxy2Path },
			});
			assert.equal(r2.exitCode, 0, r2.stderr);
			const m2 = r2.text.match(/pid=(\d+):turn=(\d+):reply=([^:]+):sock=([^\s]+)/);
			assert.ok(m2, `unexpected Turn-2 output: ${r2.text}`);
			const [, pid2, turn2Idx, reply2, sock2] = m2;
			assert.equal(pid2, pid1, `Turn 2 MUST reuse Turn 1 warm persistent PID (got ${pid2} vs ${pid1})`);
			assert.equal(turn2Idx, "1", "Reused warm child must execute turn index 1");
			assert.equal(reply2, "proxy-turn-2", "Turn 2 MUST connect live to Turn 2's ctxProxySock through the forwarder!");
			assert.equal(sock2, forwarderSockPath);

			await p2.close();
			p2 = null;

			// Closing the actor session must close and unlink the forwarder socket (zero socket leak)
			const closed = await adapter.closeSession("del-model-warm");
			assert.equal(closed, 1);
			assert.equal(fs.existsSync(forwarderSockPath), false, "Disposing pooled session must unlink forwarder socket");
		} finally {
			await p1?.close();
			await p2?.close();
			await adapter.dispose();
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("works end-to-end over ExecdDaemon delegate.run RPC with Runner-owned per-turn LEAF_CTX_PROXY_SOCK", async (t) => {
		if (process.platform === "win32") {
			t.skip("[PLATFORM_ONLY] POSIX Unix domain socket ExecdDaemon proxy forwarder test requires POSIX");
			return;
		}
		await fsp.mkdir(os.tmpdir(), { recursive: true });
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i3580-execd-fwd-"));
		const sockDir = await fsp.mkdtemp(path.join("/tmp", "leaf-i3580-execd-"));
		const wtDir = path.join(tmpDir, "wt");
		await fsp.mkdir(wtDir, { recursive: true });
		const fakeBin = writeLiveProxyProbingFakeCodex(tmpDir, "fake-codex-execd.mjs");
		const proxyDir = ensurePrivateProxyDir(path.join("/tmp", `leaf-cp-${process.getuid?.() ?? "user"}`));
		const proxy1Path = resolveProxySocketPath({ socketDir: proxyDir });
		const proxy2Path = resolveProxySocketPath({ socketDir: proxyDir });
		const execdSock = path.join(sockDir, "execd.sock");

		const daemon = createTestExecdDaemon({
			socketPath: execdSock,
			sandboxMode: "local",
			worktreeGc: false,
			env: {
				PATH: process.env.PATH,
				HOME: tmpDir,
				LEAF_DELEGATE_CODEX_BIN: fakeBin,
				LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmpDir, "homes"),
			},
			log: () => {},
		}, t);
		await daemon.start();
		const client = createExecdClient({ socketPath: execdSock });
		t.after(async () => {
			await client.close().catch(() => {});
		});
		let p1: { close(): Promise<void> } | null = null;
		let p2: { close(): Promise<void> } | null = null;

		try {
			p1 = await startMockProxyServer(proxy1Path, "runner-turn-1");
			const t1 = await client.runDelegate({
				provider: "codex",
				prompt: "turn 1",
				worktreeRoot: wtDir,
				workDir: wtDir,
				actorId: "del-execd-warm",
				actorKind: "worker",
				parentId: "agent1",
				model: "gpt-5",
				runtimeEnv: { LEAF_CTX_PROXY_SOCK: proxy1Path },
			});
			assert.equal(t1.exitCode, 0, t1.stderr);
			const pid1 = t1.text.match(/pid=(\d+)/)?.[1];
			assert.ok(pid1);
			assert.match(t1.text, /reply=runner-turn-1/);
			assert.equal(daemon.delegateAdapter.persistentPool.size, 1);

			await p1.close();
			p1 = null;

			const wmCommit = await client.commitDelegateSessionWatermark({
				actorId: "del-execd-warm",
				retentionKey: t1.retainedSessionKey,
				runId: t1.runId,
				watermark: "wm-execd-fwd-1",
			});
			assert.equal(wmCommit.updated, true);

			p2 = await startMockProxyServer(proxy2Path, "runner-turn-2");
			const t2 = await client.runDelegate({
				provider: "codex",
				prompt: "turn 2",
				worktreeRoot: wtDir,
				workDir: wtDir,
				actorId: "del-execd-warm",
				actorKind: "worker",
				parentId: "agent1",
				model: "gpt-5",
				conversationId: t1.conversationId,
				persistedSessionWatermark: "wm-execd-fwd-1",
				runtimeEnv: { LEAF_CTX_PROXY_SOCK: proxy2Path },
			});
			assert.equal(t2.exitCode, 0, t2.stderr);
			const pid2 = t2.text.match(/pid=(\d+)/)?.[1];
			assert.equal(pid2, pid1, "ExecdDaemon Turn 2 MUST reuse Turn 1 warm persistent PID with runner-owned proxy");
			assert.match(t2.text, /reply=runner-turn-2/, "ExecdDaemon Turn 2 MUST reach live Turn-2 runner proxy");
		} finally {
			await p1?.close();
			await p2?.close();
			await client.close();
			await daemon.close("test_done");
			await fsp.rm(sockDir, { recursive: true, force: true });
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("B2: PersistentCtxProxyForwarder preserves replies on half-closed (FIN) client streams and tracks active sockets individually", async (t) => {
		if (process.platform === "win32") {
			t.skip("[PLATFORM_ONLY] POSIX Unix domain socket half-closed forwarder test requires POSIX");
			return;
		}
		const tmpDir = await fsp.mkdtemp(path.join("/tmp", "leaf-i3580-b2-"));
		const upstreamSock = path.join(tmpDir, "up.sock");
		const upstreamSrv = net.createServer({ allowHalfOpen: true }, (sock) => {
			let data = "";
			sock.on("data", (chunk) => {
				data += chunk.toString("utf8");
			});
			sock.once("end", () => {
				// Reply 30ms AFTER client has already half-closed its write side!
				setTimeout(() => {
					if (!sock.destroyed) {
						sock.end(`REPLY:${data}`);
					}
				}, 30);
			});
		});
		await new Promise<void>((resolve, reject) => {
			upstreamSrv.once("error", reject);
			upstreamSrv.listen(upstreamSock, () => resolve());
		});

		const forwarder = new PersistentCtxProxyForwarder(upstreamSock);
		await forwarder.start();
		try {
			const reply = await new Promise<string>((resolve, reject) => {
				const client = net.createConnection({ path: forwarder.socketPath, allowHalfOpen: true });
				let out = "";
				const timer = setTimeout(() => {
					client.destroy();
					reject(new Error(`Timed out waiting for half-closed reply (received: ${JSON.stringify(out)})`));
				}, 3_000);
				client.once("connect", () => {
					client.write("HELLO\n");
					client.end(); // Half-close write side immediately!
				});
				client.on("data", (chunk) => {
					out += chunk.toString("utf8");
				});
				client.once("end", () => {
					clearTimeout(timer);
					client.end();
					resolve(out);
				});
				client.once("error", (err) => {
					clearTimeout(timer);
					reject(err);
				});
			});
			assert.equal(reply, "REPLY:HELLO\n");

			// Wait briefly for close events on both sides to flush
			await new Promise((r) => setTimeout(r, 30));
			assert.equal(forwarder.activeSocketCount, 0, "activeSockets must drain cleanly to 0 after half-closed exchange");
		} finally {
			await forwarder.close();
			assert.equal(forwarder.activeSocketCount, 0);
			await new Promise<void>((resolve) => upstreamSrv.close(() => resolve()));
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("NB4 + NB5: PersistentDelegateSessionPool defaults idle TTL to 5m and evicts entries with closed ctxProxyForwarder", async () => {
		const pool = new PersistentDelegateSessionPool({ env: {} });
		assert.equal(DEFAULT_IDLE_TTL_MS, 5 * 60_000);
		assert.equal(pool.idleTtlMs, 5 * 60_000);
		const baseNow = 1_700_000_000_000;
		let sealed = false;
		const fakeForwarder = {
			isClosed: false,
			close: async () => { fakeForwarder.isClosed = true; },
		};
		const entry: RetainedDelegateSession = {
			key: "k-nb4-nb5",
			actorId: "del-nb4",
			provider: "codex",
			seededHome: null,
			ctxProxyForwarder: fakeForwarder as unknown as PersistentCtxProxyForwarder,
			lastUsedAt: baseNow,
			session: {
				get isSealed() { return sealed; },
				get externalSessionId() { return "conv-nb4"; },
				status: () => ({ value: { state: sealed ? "exited" : "idle", activeBackgroundTasks: 0 }, seq: 1 }),
				seal: async () => { sealed = true; return {} as never; },
			} as never,
		};

		await pool.retain(entry);
		entry.lastUsedAt = baseNow;

		// NB4: Retained at 4m idle, swept at 5m idle
		assert.equal(await pool.sweepIdle(baseNow + 4 * 60_000), 0, "4m idle must NOT be evicted under 5m default TTL");
		assert.equal(pool.size, 1);

		// NB5: If forwarder becomes closed, checkoutReusable must reject and evict the stale entry
		fakeForwarder.isClosed = true;
		assert.equal(pool.checkoutReusable("k-nb4-nb5", { conversationId: "conv-nb4" }), null);
		assert.equal(pool.size, 0);

		// R2 NB4: sweepIdle must also immediately evict an idle entry whose forwarder is closed (even at 0ms idle)
		sealed = false;
		fakeForwarder.isClosed = false;
		await pool.retain(entry);
		entry.lastUsedAt = baseNow;
		fakeForwarder.isClosed = true;
		assert.equal(await pool.sweepIdle(baseNow), 1, "sweepIdle must evict entry with closed ctxProxyForwarder");
		assert.equal(pool.size, 0);

		// Verify 5m expiry sweep on a healthy entry
		sealed = false;
		fakeForwarder.isClosed = false;
		await pool.retain(entry);
		entry.lastUsedAt = baseNow;
		assert.equal(await pool.sweepIdle(baseNow + 5 * 60_000), 1, "5m idle must be evicted");
		assert.equal(pool.size, 0);
	});

	it("R6-P0-1: retained execd persistent daemon rebinds & clears the EXACT SAME proxy instance across T1 -> idle -> T2 -> idle -> abort", async (t) => {
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-r6-execd-proxy-"));
		const worktree = path.join(tmpDir, "wt");
		await fsp.mkdir(worktree, { recursive: true });
		const fakeKernelSock = resolveProxySocketPath({
			socketDir: ensurePrivateProxyDir(path.join(tmpDir, "ks")),
			socketPath: path.join(tmpDir, "ks", "kernel.sock"),
		});
		const execdSock = path.join(tmpDir, "execd.sock");

		const receivedCompacts: Array<{ actorId?: string; turnId?: string; leaseEpoch?: number; selfCompact?: boolean }> = [];
		const kernelServer = net.createServer((sock) => {
			let buf = "";
			sock.on("data", (chunk) => {
				buf += chunk.toString("utf8");
				let nl = buf.indexOf("\n");
				while (nl !== -1) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (line) {
						const req = JSON.parse(line) as {
							id: string;
							op: string;
							compact?: { actorId?: string; turnId?: string; leaseEpoch?: number; selfCompact?: boolean };
						};
						if (req.op === "compact.commit" && req.compact) {
							receivedCompacts.push({
								actorId: req.compact.actorId,
								turnId: req.compact.turnId,
								leaseEpoch: req.compact.leaseEpoch,
								selfCompact: req.compact.selfCompact,
							});
							sock.write(
								`${JSON.stringify({
									id: req.id,
									ok: true,
									result: {
										compactNoteId: `cn-${receivedCompacts.length}`,
										turnId: req.compact.turnId,
										leaseEpoch: req.compact.leaseEpoch,
									},
								})}\n`,
							);
						} else {
							sock.write(`${JSON.stringify({ id: req.id, ok: true, result: {} })}\n`);
						}
					}
					nl = buf.indexOf("\n");
				}
			});
		});
		await new Promise<void>((resolve, reject) => {
			kernelServer.once("error", reject);
			kernelServer.listen(fakeKernelSock, () => resolve());
		});

		const fakeCodexPath = path.join(tmpDir, "fake-codex-compact.mjs");
		fs.writeFileSync(
			fakeCodexPath,
			`#!/usr/bin/env node
import net from 'node:net';
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
let turnCount = 0;
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');

function sendCompact(sockPath, actorId, idx) {
  return new Promise((resolve) => {
    if (!sockPath) { resolve({ ok: false, code: 'NO_SOCK' }); return; }
    const c = net.createConnection(sockPath);
    let buf = '';
    const timer = setTimeout(() => { c.destroy(); resolve({ ok: false, code: 'TIMEOUT' }); }, 3000);
    c.once('connect', () => {
      c.write(JSON.stringify({
        id: 'cmp-' + idx,
        op: 'compact.commit',
        compact: {
          actorId,
          summary: 'compact turn ' + idx,
          turnId: 'forged-turn-id',
          leaseEpoch: 9999,
        },
      }) + '\\n');
    });
    c.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\\n');
      if (nl !== -1) {
        clearTimeout(timer);
        const line = buf.slice(0, nl).trim();
        c.destroy();
        try { resolve(JSON.parse(line)); } catch { resolve({ ok: false, code: 'BAD_JSON' }); }
      }
    });
    c.once('error', (err) => { clearTimeout(timer); resolve({ ok: false, code: err.code || err.message }); });
  });
}

rl.on('line', async (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') { send({ id: msg.id, result: { ok: true } }); return; }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    const tid = msg.params?.threadId ?? ('thr-' + process.pid);
    send({ id: msg.id, result: { thread: { id: tid }, model: 'gpt-5' } });
    return;
  }
  if (msg.method === 'turn/start') {
    const idx = turnCount++;
    const tid = 'turn-' + process.pid + '-' + idx;
    send({ id: msg.id, result: { turn: { id: tid } } });
    send({ method: 'turn/started', params: { threadId: msg.params.threadId, turn: { id: tid } } });
    const promptText = JSON.stringify(msg.params?.input ?? '');
    if (promptText.includes('ABORT_ME')) {
      // Wait for interrupt/abort
      return;
    }
    const sockPath = process.env.LEAF_CTX_PROXY_SOCK || '';
    const actorId = process.env.LEAF_ACTOR_ID || 'del-r6-worker';
    const reply = await sendCompact(sockPath, actorId, idx);
    send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: msg.params.threadId,
        delta: JSON.stringify({
          pid: process.pid,
          turn: idx,
          sock: sockPath,
          reply,
        }),
      },
    });
    send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: tid, status: 'completed' } } });
  }
  if (msg.method === 'turn/interrupt') {
    send({ id: msg.id, result: { ok: true } });
    send({ method: 'turn/completed', params: { threadId: msg.params?.threadId ?? ('thr-' + process.pid), turn: { id: 'aborted', status: 'interrupted' } } });
  }
});
`,
			{ mode: 0o755 },
		);

		const sendDirectCompact = (sockPath: string, actorId: string): Promise<{ ok: boolean; error?: { code?: string } }> =>
			new Promise((resolve, reject) => {
				const c = net.createConnection(sockPath);
				let buf = "";
				const timer = setTimeout(() => { c.destroy(); reject(new Error("timeout")); }, 3000);
				c.once("connect", () => {
					c.write(
						`${JSON.stringify({
							id: "idle-probe",
							op: "compact.commit",
							compact: { actorId, summary: "idle compact probe", turnId: "stale-t1", leaseEpoch: 11 },
						})}\n`,
					);
				});
				c.on("data", (chunk) => {
					buf += chunk.toString("utf8");
					const nl = buf.indexOf("\n");
					if (nl !== -1) {
						clearTimeout(timer);
						c.destroy();
						resolve(JSON.parse(buf.slice(0, nl).trim()) as { ok: boolean; error?: { code?: string } });
					}
				});
				c.once("error", (err) => { clearTimeout(timer); reject(err); });
			});

		const daemon = createTestExecdDaemon({
			socketPath: execdSock,
			sandboxMode: "local",
			worktreeGc: false,
			env: {
				PATH: process.env.PATH,
				HOME: tmpDir,
				LEAF_DELEGATE_CODEX_BIN: fakeCodexPath,
				LEAF_KERNEL_SOCK: fakeKernelSock,
				LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmpDir, "homes"),
			},
			log: () => {},
		}, t);
		await daemon.start();
		const client = createExecdClient({ socketPath: execdSock });
		t.after(async () => {
			await client.close().catch(() => {});
			await new Promise<void>((resolve) => kernelServer.close(() => resolve()));
		});

		// R7-P1 (Astra §3): Spy persistentPool.retain() at entry BEFORE it publishes the session to
		// prove retainedDaemonCtxProxy.getExecutionLease() is ALREADY null prior to pool publication!
		const leasesObservedAtRetainEntry: Array<{
			call: number;
			hasProxy: boolean;
			leaseAtEntry: { turnId: string; leaseEpoch?: number } | null;
		}> = [];
		const origRetain = daemon.delegateAdapter.persistentPool.retain.bind(daemon.delegateAdapter.persistentPool);
		daemon.delegateAdapter.persistentPool.retain = async (entry: RetainedDelegateSession) => {
			leasesObservedAtRetainEntry.push({
				call: leasesObservedAtRetainEntry.length + 1,
				hasProxy: Boolean(entry.retainedDaemonCtxProxy),
				leaseAtEntry: entry.retainedDaemonCtxProxy ? entry.retainedDaemonCtxProxy.getExecutionLease() : null,
			});
			return origRetain(entry);
		};

		try {
			const actorId = "del-r6-worker";
			// Turn 1: (turn-r6-1, epoch 11)
			const r1 = await client.runDelegate({
				provider: "codex",
				prompt: "turn 1 compact",
				worktreeRoot: worktree,
				workDir: worktree,
				actorId,
				actorKind: "worker",
				ephemeralHome: false,
				runtimeEnv: {
					LEAF_ACTOR_ID: actorId,
					LEAF_KERNEL_SOCK: fakeKernelSock,
					LEAF_TURN_ID: "turn-r6-1",
					LEAF_LEASE_EPOCH: "11",
				},
			});
			assert.equal(r1.exitCode, 0, `Turn 1 failed: ${r1.stderr}`);
			const out1 = JSON.parse(r1.text) as { pid: number; turn: number; sock: string; reply: { ok: boolean; result?: { turnId: string; leaseEpoch: number } } };
			assert.equal(out1.reply.ok, true, "Turn 1 self-compact through retained daemon proxy must succeed");
			assert.equal(out1.reply.result?.turnId, "turn-r6-1");
			assert.equal(out1.reply.result?.leaseEpoch, 11);
			assert.equal(receivedCompacts.length, 1);
			assert.deepEqual(receivedCompacts[0], {
				actorId,
				turnId: "turn-r6-1",
				leaseEpoch: 11,
				selfCompact: true,
			});

			// Capture the exact retained proxy instance from the daemon's persistentPool
			const poolSessions = [...(daemon.delegateAdapter.persistentPool as unknown as { sessions: Map<string, RetainedDelegateSession> }).sessions.values()];
			assert.equal(poolSessions.length, 1, "session must be retained in persistentPool after Turn 1");
			const retainedProxy1 = poolSessions[0]!.retainedDaemonCtxProxy;
			assert.ok(retainedProxy1, "RetainedDelegateSession must hold the daemon WorkerCapabilityProxy instance");
			assert.equal(retainedProxy1.getExecutionLease(), null, "retained proxy lease MUST be cleared to null after Turn 1");
			assert.equal(leasesObservedAtRetainEntry.length, 1, "Turn 1 must invoke persistentPool.retain()");
			assert.equal(leasesObservedAtRetainEntry[0]?.hasProxy, true);
			assert.equal(
				leasesObservedAtRetainEntry[0]?.leaseAtEntry,
				null,
				"R7-P1 (Astra §3): retained proxy lease MUST already be null BEFORE persistentPool.retain() publishes Turn 1 entry",
			);
			assert.equal(poolSessions[0]!.ctxProxyForwarder?.getTarget(), retainedProxy1.socketPath);

			// Idle between Turn 1 and Turn 2: compact.commit MUST be rejected with TURN_NOT_OWNED!
			const idle1 = await sendDirectCompact(out1.sock, actorId);
			assert.equal(idle1.ok, false, "idle compact between Turn 1 and Turn 2 MUST be rejected");
			assert.equal(idle1.error?.code, "TURN_NOT_OWNED");
			assert.equal(receivedCompacts.length, 1, "idle compact MUST NOT reach upstream kernel");

			// Turn 2: (turn-r6-2, epoch 12) on the EXACT SAME retained child and EXACT SAME retained proxy instance!
			const wmR6_1 = await client.commitDelegateSessionWatermark({
				actorId,
				retentionKey: r1.retainedSessionKey,
				runId: r1.runId,
				watermark: "wm-r6-1",
			});
			assert.equal(wmR6_1.updated, true);
			const r2 = await client.runDelegate({
				provider: "codex",
				prompt: "turn 2 compact",
				worktreeRoot: worktree,
				workDir: worktree,
				actorId,
				actorKind: "worker",
				conversationId: r1.conversationId,
				persistedSessionWatermark: "wm-r6-1",
				ephemeralHome: false,
				runtimeEnv: {
					LEAF_ACTOR_ID: actorId,
					LEAF_KERNEL_SOCK: fakeKernelSock,
					LEAF_TURN_ID: "turn-r6-2",
					LEAF_LEASE_EPOCH: "12",
				},
			});
			assert.equal(r2.exitCode, 0, `Turn 2 failed: ${r2.stderr}`);
			const out2 = JSON.parse(r2.text) as { pid: number; turn: number; sock: string; reply: { ok: boolean; result?: { turnId: string; leaseEpoch: number } } };
			assert.equal(out2.pid, out1.pid, "Turn 2 MUST reuse the exact same retained child process");
			assert.equal(out2.sock, out1.sock, "Turn 2 MUST reuse the exact same forwarder socket");
			assert.equal(out2.reply.ok, true, "Turn 2 self-compact through renewed retained proxy MUST succeed");
			assert.equal(out2.reply.result?.turnId, "turn-r6-2");
			assert.equal(out2.reply.result?.leaseEpoch, 12);
			assert.equal(receivedCompacts.length, 2);
			assert.deepEqual(receivedCompacts[1], {
				actorId,
				turnId: "turn-r6-2",
				leaseEpoch: 12,
				selfCompact: true,
			});

			// Verify the EXACT SAME WorkerCapabilityProxy object instance is still attached & cleared!
			const poolSessions2 = [...(daemon.delegateAdapter.persistentPool as unknown as { sessions: Map<string, RetainedDelegateSession> }).sessions.values()];
			assert.equal(poolSessions2.length, 1);
			assert.strictEqual(
				poolSessions2[0]!.retainedDaemonCtxProxy,
				retainedProxy1,
				"Turn 2 MUST reuse the exact same retained WorkerCapabilityProxy instance",
			);
			assert.equal(retainedProxy1.getExecutionLease(), null, "retained proxy lease MUST be cleared to null after Turn 2");
			assert.equal(leasesObservedAtRetainEntry.length, 2, "Turn 2 must invoke persistentPool.retain()");
			assert.equal(leasesObservedAtRetainEntry[1]?.hasProxy, true);
			assert.equal(
				leasesObservedAtRetainEntry[1]?.leaseAtEntry,
				null,
				"R7-P1 (Astra §3): retained proxy lease MUST already be null BEFORE persistentPool.retain() publishes Turn 2 entry",
			);

			// Idle after Turn 2: compact.commit MUST be rejected with TURN_NOT_OWNED!
			const idle2 = await sendDirectCompact(out2.sock, actorId);
			assert.equal(idle2.ok, false, "idle compact after Turn 2 MUST be rejected");
			assert.equal(idle2.error?.code, "TURN_NOT_OWNED");
			assert.equal(receivedCompacts.length, 2, "post-Turn-2 idle compact MUST NOT reach upstream kernel");

			// Turn 3: aborted turn MUST also clear that exact same retained proxy instance!
			const wmR6_2 = await client.commitDelegateSessionWatermark({
				actorId,
				retentionKey: r2.retainedSessionKey,
				runId: r2.runId,
				watermark: "wm-r6-2",
			});
			assert.equal(wmR6_2.updated, true);
			const ac3 = new AbortController();
			setTimeout(() => ac3.abort("test_abort"), 150);
			await client.runDelegate(
				{
					provider: "codex",
					prompt: "ABORT_ME",
					worktreeRoot: worktree,
					workDir: worktree,
					actorId,
					actorKind: "worker",
					conversationId: r1.conversationId,
					persistedSessionWatermark: "wm-r6-2",
					ephemeralHome: false,
					runtimeEnv: {
						LEAF_ACTOR_ID: actorId,
						LEAF_KERNEL_SOCK: fakeKernelSock,
						LEAF_TURN_ID: "turn-r6-3",
						LEAF_LEASE_EPOCH: "13",
					},
				},
				undefined,
				ac3.signal,
			).catch(() => {});
			assert.equal(retainedProxy1.getExecutionLease(), null, "aborted Turn 3 MUST clear retained proxy lease to null");
			if (!retainedProxy1.isClosed) {
				const idle3 = await sendDirectCompact(out2.sock, actorId);
				assert.equal(idle3.ok, false, "idle compact after aborted Turn 3 MUST be rejected");
				assert.equal(idle3.error?.code, "TURN_NOT_OWNED");
			}
		} finally {
			await client.close();
			await daemon.close();
			await new Promise<void>((resolve) => kernelServer.close(() => resolve()));
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("R8-P1 (P1-R7-1 + P1-R7-2): overlapping retained-session turns preserve Turn B/C live lease and exact per-turn usage across Turn A/B finalizers", async (t) => {
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "execd-r8-overlap-"));
		const worktree = path.join(tmpDir, "wt");
		await fsp.mkdir(worktree, { recursive: true });
		const fakeKernelSock = path.join(tmpDir, "kernel.sock");
		const execdSock = path.join(tmpDir, "execd.sock");
		const fakeCodexPath = path.join(tmpDir, "fake-codex-r8-overlap.mjs");
		const turnBStartedFile = path.join(tmpDir, "turn-b-started");
		const turnBFinishFile = path.join(tmpDir, "turn-b-finish");
		const turnCStartedFile = path.join(tmpDir, "turn-c-started");
		const turnCFinishFile = path.join(tmpDir, "turn-c-finish");

		const receivedCompacts: Array<{ actorId: string; turnId?: string; leaseEpoch?: number }> = [];
		const kernelServer = net.createServer((socket) => {
			let buf = "";
			socket.on("data", (chunk) => {
				buf += chunk.toString("utf8");
				let nl: number;
				while ((nl = buf.indexOf("\n")) !== -1) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const frame = JSON.parse(line) as {
						id: string;
						op: string;
						compact?: { actorId: string; turnId?: string; leaseEpoch?: number };
					};
					if (frame.op === "compact.commit" && frame.compact) {
						receivedCompacts.push({
							actorId: frame.compact.actorId,
							turnId: frame.compact.turnId,
							leaseEpoch: frame.compact.leaseEpoch,
						});
						socket.write(
							`${JSON.stringify({
								id: frame.id,
								ok: true,
								result: {
									turnId: frame.compact.turnId,
									leaseEpoch: frame.compact.leaseEpoch,
								},
							})}\n`,
						);
					} else {
						socket.write(`${JSON.stringify({ id: frame.id, ok: true, result: {} })}\n`);
					}
				}
			});
		});
		await new Promise<void>((resolve, reject) => {
			kernelServer.once("error", reject);
			kernelServer.listen(fakeKernelSock, () => resolve());
		});

		await fsp.writeFile(
			fakeCodexPath,
			`#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let turnIdx = 0;

function waitForFile(filePath) {
  return new Promise((resolve) => {
    const check = () => {
      if (fs.existsSync(filePath)) return resolve();
      setTimeout(check, 10);
    };
    check();
  });
}

function sendCompact(sockPath, actorId, tag) {
  return new Promise((resolve, reject) => {
    const c = net.createConnection(sockPath);
    let buf = '';
    const timer = setTimeout(() => { c.destroy(); reject(new Error('compact timeout')); }, 3000);
    c.once('connect', () => {
      c.write(JSON.stringify({
        id: 'cmp-' + tag,
        op: 'compact.commit',
        compact: { actorId, summary: 'overlap compact ' + tag, turnId: 'spoofed', leaseEpoch: 999 },
      }) + '\\n');
    });
    c.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\\n');
      if (nl !== -1) {
        clearTimeout(timer);
        c.destroy();
        resolve(JSON.parse(buf.slice(0, nl).trim()));
      }
    });
    c.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

rl.on('line', async (line) => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try { msg = JSON.parse(t); } catch { return; }
  if (msg.method === 'initialize') { send({ id: msg.id, result: { userAgent: 'fake-codex-r8' } }); return; }
  if (msg.method === 'thread/start') { send({ id: msg.id, result: { thread: { id: 'thr-r8-' + process.pid } } }); return; }
  if (msg.method === 'turn/start') {
    const idx = ++turnIdx;
    const tid = 'turn-' + idx;
    const promptText = JSON.stringify(msg.params?.input ?? '');
    send({ id: msg.id, result: { turn: { id: tid } } });
    send({ method: 'turn/started', params: { threadId: msg.params.threadId, turn: { id: tid } } });

    const sockPath = process.env.LEAF_CTX_PROXY_SOCK || '';
    const actorId = process.env.LEAF_ACTOR_ID || 'del-r8-overlap';

    if (promptText.includes('TURN_A')) {
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: msg.params.threadId,
          turnId: tid,
          tokenUsage: {
            last: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
            total: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          },
        },
      });
      send({
        method: 'item/agentMessage/delta',
        params: { threadId: msg.params.threadId, delta: JSON.stringify({ tag: 'A', pid: process.pid }) },
      });
      send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: tid, status: 'completed' } } });
      return;
    }

    if (promptText.includes('TURN_B')) {
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: msg.params.threadId,
          turnId: tid,
          tokenUsage: {
            last: { inputTokens: 250, outputTokens: 50, totalTokens: 300 },
            total: { inputTokens: 350, outputTokens: 70, totalTokens: 420 },
          },
        },
      });
      fs.writeFileSync(${JSON.stringify(turnBStartedFile)}, 'started');
      await waitForFile(${JSON.stringify(turnBFinishFile)});
      const reply = await sendCompact(sockPath, actorId, 'B');
      send({
        method: 'item/agentMessage/delta',
        params: { threadId: msg.params.threadId, delta: JSON.stringify({ tag: 'B', pid: process.pid, reply }) },
      });
      send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: tid, status: 'completed' } } });
      return;
    }

    if (promptText.includes('TURN_C')) {
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: msg.params.threadId,
          turnId: tid,
          tokenUsage: {
            last: { inputTokens: 150, outputTokens: 40, totalTokens: 190 },
            total: { inputTokens: 500, outputTokens: 110, totalTokens: 610 },
          },
        },
      });
      fs.writeFileSync(${JSON.stringify(turnCStartedFile)}, 'started');
      await waitForFile(${JSON.stringify(turnCFinishFile)});
      const reply = await sendCompact(sockPath, actorId, 'C');
      send({
        method: 'item/agentMessage/delta',
        params: { threadId: msg.params.threadId, delta: JSON.stringify({ tag: 'C', pid: process.pid, reply }) },
      });
      send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: tid, status: 'completed' } } });
      return;
    }
  }
});
`,
			{ mode: 0o755 },
		);

		const waitForFileHost = async (filePath: string, timeoutMs = 5000): Promise<void> => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (fs.existsSync(filePath)) return;
				await new Promise((r) => setTimeout(r, 15));
			}
			throw new Error(`Timed out waiting for ${filePath}`);
		};

		const waitForSessionUsage = async (
			session: RetainedDelegateSession["session"],
			expectedInput: number,
			expectedOutput: number,
			timeoutMs = 5000,
		): Promise<void> => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				const root = session.usage().value.root;
				if (root.inputTokens >= expectedInput && root.outputTokens >= expectedOutput) return;
				await new Promise((r) => setTimeout(r, 10));
			}
			const latest = session.usage().value.root;
			throw new Error(
				`Timed out waiting for parent-side session usage (${expectedInput}/${expectedOutput}); latest=${latest.inputTokens}/${latest.outputTokens}`,
			);
		};

		const daemon = createTestExecdDaemon({
			socketPath: execdSock,
			sandboxMode: "local",
			worktreeGc: false,
			env: {
				PATH: process.env.PATH,
				HOME: tmpDir,
				LEAF_DELEGATE_CODEX_BIN: fakeCodexPath,
				LEAF_KERNEL_SOCK: fakeKernelSock,
				LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmpDir, "homes"),
			},
			log: () => {},
		}, t);
		await daemon.start();
		const client = createExecdClient({ socketPath: execdSock });
		t.after(async () => {
			await client.close().catch(() => {});
			await new Promise<void>((resolve) => kernelServer.close(() => resolve()));
		});

		let retainCallCount = 0;
		let resolveTurnAPublished!: (entry: RetainedDelegateSession) => void;
		const turnAPublished = new Promise<RetainedDelegateSession>((r) => { resolveTurnAPublished = r; });
		let releaseTurnA!: () => void;
		const turnAGate = new Promise<void>((r) => { releaseTurnA = r; });

		let resolveTurnBPublished!: (entry: RetainedDelegateSession) => void;
		const turnBPublished = new Promise<RetainedDelegateSession>((r) => { resolveTurnBPublished = r; });
		let releaseTurnB!: () => void;
		const turnBGate = new Promise<void>((r) => { releaseTurnB = r; });

		const origRetain = daemon.delegateAdapter.persistentPool.retain.bind(daemon.delegateAdapter.persistentPool);
		daemon.delegateAdapter.persistentPool.retain = async (entry: RetainedDelegateSession) => {
			const call = ++retainCallCount;
			await origRetain(entry);
			// Pause Turn A (call 1, newly retained proxy) and Turn B (call 2, reused retained proxy)
			// AFTER pool publication so the next turn checks out the same session & mutates usage
			// BEFORE this turn reaches usage calculation and BOTH outer finally blocks!
			if (call === 1) {
				resolveTurnAPublished(entry);
				await turnAGate;
			} else if (call === 2) {
				resolveTurnBPublished(entry);
				await turnBGate;
			}
		};

		try {
			const actorId = "del-r8-overlap";
			const turnAPromise = client.runDelegate({
				provider: "codex",
				prompt: "TURN_A",
				worktreeRoot: worktree,
				workDir: worktree,
				actorId,
				actorKind: "worker",
				ephemeralHome: false,
				runtimeEnv: {
					LEAF_ACTOR_ID: actorId,
					LEAF_KERNEL_SOCK: fakeKernelSock,
					LEAF_TURN_ID: "turn-a",
					LEAF_LEASE_EPOCH: "11",
				},
			});

			const entryA = await turnAPublished;
			entryA.persistedSessionWatermark = "wm-r8-a";
			const retainedProxy = entryA.retainedDaemonCtxProxy;
			assert.ok(retainedProxy, "Turn A must retain a daemon WorkerCapabilityProxy");
			assert.equal(retainedProxy.getExecutionLease(), null, "proxy lease must be null at Turn A publication");

			// Start Turn B on the exact same session while Turn A is still paused post-retain!
			const turnBPromise = client.runDelegate({
				provider: "codex",
				prompt: "TURN_B",
				worktreeRoot: worktree,
				workDir: worktree,
				actorId,
				actorKind: "worker",
				conversationId: entryA.session.externalSessionId ?? undefined,
				persistedSessionWatermark: "wm-r8-a",
				ephemeralHome: false,
				runtimeEnv: {
					LEAF_ACTOR_ID: actorId,
					LEAF_KERNEL_SOCK: fakeKernelSock,
					LEAF_TURN_ID: "turn-b",
					LEAF_LEASE_EPOCH: "22",
				},
			});

			await waitForFileHost(turnBStartedFile);
			await waitForSessionUsage(entryA.session, 350, 70);
			// Turn B is now mid-turn and parent-side shared session.usage() has observably advanced to U2 (350/70)!
			assert.deepEqual(
				retainedProxy.getExecutionLease(),
				{ turnId: "turn-b", leaseEpoch: 22 },
				"Turn B must own the retained proxy lease while running",
			);

			// Resume Turn A all the way through collectFileArtifacts, usage read, DelegateAdapter.finally, AND runExecdDelegate.finally!
			releaseTurnA();
			const resA = await turnAPromise;
			assert.equal(resA.exitCode, 0, `Turn A failed: ${resA.stderr}`);

			// P1-R7-1: Turn A's finalizers MUST NOT clobber Turn B's live lease!
			assert.deepEqual(
				retainedProxy.getExecutionLease(),
				{ turnId: "turn-b", leaseEpoch: 22 },
				"P1-R7-1: Turn B's live execution lease MUST remain intact after Turn A completes both outer finally blocks",
			);

			// P1-R7-2: Turn A's usage MUST reflect its own immutable snapshot U1 (100/20), NOT Turn B's U2 (350/70)!
			assert.equal(resA.usage?.inputTokens, 100, "P1-R7-2: Turn A inputTokens must not be contaminated by Turn B");
			assert.equal(resA.usage?.outputTokens, 20, "P1-R7-2: Turn A outputTokens must not be contaminated by Turn B");

			// Allow Turn B to execute compact.commit through the retained proxy and finish!
			await fsp.writeFile(turnBFinishFile, "go");
			const entryB = await turnBPublished;
			entryB.persistedSessionWatermark = "wm-r8-b";
			assert.equal(retainedProxy.getExecutionLease(), null, "proxy lease must be null at Turn B publication");

			// Overlap #2: Turn B (reused retained proxy) paused post-retain while Turn C checks out the same session!
			const turnCPromise = client.runDelegate({
				provider: "codex",
				prompt: "TURN_C",
				worktreeRoot: worktree,
				workDir: worktree,
				actorId,
				actorKind: "worker",
				conversationId: resA.conversationId,
				persistedSessionWatermark: "wm-r8-b",
				ephemeralHome: false,
				runtimeEnv: {
					LEAF_ACTOR_ID: actorId,
					LEAF_KERNEL_SOCK: fakeKernelSock,
					LEAF_TURN_ID: "turn-c",
					LEAF_LEASE_EPOCH: "33",
				},
			});

			await waitForFileHost(turnCStartedFile);
			await waitForSessionUsage(entryA.session, 500, 110);
			assert.deepEqual(retainedProxy.getExecutionLease(), { turnId: "turn-c", leaseEpoch: 33 });

			releaseTurnB();
			const resB = await turnBPromise;
			assert.equal(resB.exitCode, 0, `Turn B failed: ${resB.stderr}`);
			assert.deepEqual(
				retainedProxy.getExecutionLease(),
				{ turnId: "turn-c", leaseEpoch: 33 },
				"P1-R7-1: Turn B's reused-proxy finally MUST NOT clobber Turn C's live lease",
			);
			const outA = JSON.parse(resA.text) as { tag: string; pid: number };
			const outB = JSON.parse(resB.text) as { tag: string; pid: number; reply: { ok: boolean; result?: { turnId: string; leaseEpoch: number } } };
			assert.equal(outB.pid, outA.pid, "Turn B must reuse Turn A's exact child process");
			assert.equal(outB.reply.ok, true, "Turn B compact.commit after Turn A's finalizers must succeed");
			assert.equal(outB.reply.result?.turnId, "turn-b");
			assert.equal(outB.reply.result?.leaseEpoch, 22);
			assert.equal(resB.usage?.inputTokens, 250, "P1-R7-2: Turn B inputTokens must be exact delta (350-100=250)");
			assert.equal(resB.usage?.outputTokens, 50, "P1-R7-2: Turn B outputTokens must be exact delta (70-20=50)");

			await fsp.writeFile(turnCFinishFile, "go");
			const resC = await turnCPromise;
			assert.equal(resC.exitCode, 0, `Turn C failed: ${resC.stderr}`);
			const outC = JSON.parse(resC.text) as { tag: string; pid: number; reply: { ok: boolean; result?: { turnId: string; leaseEpoch: number } } };
			assert.equal(outC.pid, outA.pid, "Turn C must reuse the exact same child process");
			assert.equal(outC.reply.ok, true, "Turn C compact.commit after Turn B's finalizers must succeed");
			assert.equal(outC.reply.result?.turnId, "turn-c");
			assert.equal(outC.reply.result?.leaseEpoch, 33);
			assert.equal(resC.usage?.inputTokens, 150, "P1-R7-2: Turn C inputTokens must be exact delta (500-350=150)");
			assert.equal(resC.usage?.outputTokens, 40, "P1-R7-2: Turn C outputTokens must be exact delta (110-70=40)");
			assert.equal(
				(resA.usage?.inputTokens ?? 0) + (resB.usage?.inputTokens ?? 0) + (resC.usage?.inputTokens ?? 0),
				500,
				"conserved cumulative inputTokens across A+B+C must equal 500",
			);
			assert.equal(
				(resA.usage?.outputTokens ?? 0) + (resB.usage?.outputTokens ?? 0) + (resC.usage?.outputTokens ?? 0),
				110,
				"conserved cumulative outputTokens across A+B+C must equal 110",
			);
			assert.equal(retainedProxy.getExecutionLease(), null, "proxy lease must be null after Turn C finishes");
			assert.deepEqual(receivedCompacts, [
				{ actorId, turnId: "turn-b", leaseEpoch: 22 },
				{ actorId, turnId: "turn-c", leaseEpoch: 33 },
			]);
		} finally {
			releaseTurnA();
			releaseTurnB();
			await client.close();
			await daemon.close();
			await new Promise<void>((resolve) => kernelServer.close(() => resolve()));
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});
});

// --- Consolidated pool poisoning and merge lease proxy tests ---
function writeFailTurnPersistentCodex(dir: string, name: string): string {
  return writeFakePersistentCodexBase(dir, name, {
    failOnPrompt: 'FAIL_TURN',
    failMessage: 'upstream 502 poisoned',
    delayMs: 10,
  });
}

function makeDummyRetainedSession(sessionId: string) {
  let disposed = false;
  const caps: HarnessCapabilities = {
    transport: 'in-process',
    supportsPersistentSession: true,
    supportsResume: true,
    supportsFork: false,
    supportsSteer: 'cancel_resend',
    supportsInteractiveApprovals: false,
    supportsUserQuestions: false,
    supportsArtifacts: false,
    attribution: 'none',
    queue: { durable: false },
    refusedOptions: {},
  };
  const spi: HarnessSessionSpi = {
    setInteractionHandler() {},
    records: () => [],
    driverId: 'oar-dummy',
    capabilities: caps,
    get externalSessionId() {
      return sessionId;
    },
    subscribeRaw(_observer: (rec: RawRecord) => void, _opts?: RawSubscribeOptions) {
      return () => {};
    },
    async prompt(input): Promise<ControlOutcome> {
      return { ok: true, requestId: input.inputId };
    },
    async queue(input): Promise<ControlOutcome> {
      return { ok: false, code: 'unsupported', message: 'unsupported', requestId: input.inputId };
    },
    async withdraw(inputId): Promise<ControlOutcome> {
      return { ok: false, code: 'not_queued', message: 'not_queued', requestId: inputId };
    },
    async abort(): Promise<ControlOutcome> {
      return { ok: true, requestId: 'abort' };
    },
    async dispose(): Promise<void> {
      disposed = true;
    },
  };
  const session = createHarnessSession(spi, { cwd: process.cwd() });
  return { session, isDisposed: () => disposed || session.isSealed };
}

describe('PersistentDelegateSessionPool failure eviction & cross-provider hygiene', () => {
  it('evicts and closes a persistent OAR session when turn fails instead of retaining poisoned session in pool', async () => {
    const tmp = makeTmpDir('leaf-i3752-oar-pool-');
    try {
      const fakeBin = writeFailTurnPersistentCodex(tmp, 'fake-codex-fail.mjs');
      const adapter = createDelegateAdapter({
        PATH: process.env.PATH,
        HOME: tmp,
        LEAF_DELEGATE_CODEX_BIN: fakeBin,
        LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmp, 'homes'),
      });
      try {
        // Turn 1 succeeds and enters the warm pool
        const r1 = await adapter.run({
          provider: 'codex',
          prompt: 'turn 1 warm ok',
          cwd: tmp,
          actorId: 'w-poison',
          model: 'gpt-5',
        });
        assert.equal(r1.exitCode, 0);
        const pid1 = r1.text.match(/pid=(\d+)/)?.[1];
        assert.ok(pid1, `expected pid in turn 1 output, got: ${r1.text}`);
        assert.equal(adapter.persistentPool.size, 1);

        // Turn 2 reuses warm session and FAILS while child process stays alive -> MUST evict & close!
        const r2 = await adapter.run({
          provider: 'codex',
          prompt: 'FAIL_TURN poisoned state',
          cwd: tmp,
          actorId: 'w-poison',
          model: 'gpt-5',
          conversationId: r1.conversationId,
        });
        assert.notEqual(r2.exitCode, 0, 'failed OAR turn must exit non-zero');
        assert.equal(adapter.persistentPool.size, 0, 'failed OAR session MUST NOT be retained in persistentPool');

        // Turn 3 MUST spawn a brand new PID (never reuse poisoned pid1!)
        const r3 = await adapter.run({
          provider: 'codex',
          prompt: 'turn 3 fresh',
          cwd: tmp,
          actorId: 'w-poison',
          model: 'gpt-5',
        });
        assert.equal(r3.exitCode, 0);
        const pid3 = r3.text.match(/pid=(\d+)/)?.[1];
        assert.ok(pid3 && pid3 !== pid1, `turn 3 MUST spawn a fresh process after turn 2 failure (pid1=${pid1}, pid3=${pid3})`);
        assert.equal(adapter.persistentPool.size, 1);
      } finally {
        await adapter.dispose();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('evicts idle sessions across providers for the same actorId on retain()', async () => {
    const pool = new PersistentDelegateSessionPool(60_000);
    const s1 = makeDummyRetainedSession('codex-1');
    const s2 = makeDummyRetainedSession('claude-1');
    const entry1: RetainedDelegateSession = {
      key: 'k-codex',
      actorId: 'actor-switch',
      provider: 'codex',
      session: s1.session,
      seededHome: null,
      lastUsedAt: Date.now(),
    };
    const entry2: RetainedDelegateSession = {
      key: 'k-claude',
      actorId: 'actor-switch',
      provider: 'claude',
      session: s2.session,
      seededHome: null,
      lastUsedAt: Date.now(),
    };
    await pool.retain(entry1);
    assert.equal(pool.size, 1);
    await pool.retain(entry2);
    assert.equal(pool.size, 1, 'switching provider for same actor MUST evict superseded idle session from prior provider');
    assert.equal(s1.isDisposed(), true, 'superseded prior-provider session MUST be disposed');
    await pool.disposeAll();
  });
});

describe('WorkerCapabilityProxy worktree_lease.release policy & root-only authorization', () => {
  it('allowlists worktree_lease.release for root ONLY (denies worker & legacy project) and validates params', () => {
    assert.equal(ROOT_ALLOWED_KERNEL_OPS.has('worktree_lease.release'), true);
    assert.equal(PLATFORM_ALLOWED_KERNEL_OPS.has('worktree_lease.release'), true);
    assert.equal(WORKER_ALLOWED_KERNEL_OPS.has('worktree_lease.release'), false);
    assert.equal(resolveAllowedKernelOps('root').has('worktree_lease.release'), true);
    assert.equal(resolveAllowedKernelOps('project').has('worktree_lease.release'), false);
    assert.equal(resolveAllowedKernelOps('worker').has('worktree_lease.release'), false);
    assert.equal(resolveAllowedKernelOps(null).has('worktree_lease.release'), false);

    // Worker denied
    const workerDeny = sanitizeWorkerKernelRequest(
      { op: 'worktree_lease.release', leaseId: 'lease-1', leaseEpoch: 1 },
      { actorId: 'w-1', actorKind: 'worker', parentId: 'root', projectId: null },
      WORKER_ALLOWED_KERNEL_OPS,
    );
    assert.equal(workerDeny.ok, false);
    if (!workerDeny.ok) assert.equal(workerDeny.code, 'PERMISSION_DENIED');

    // Invalid params denied
    const missingId = sanitizeWorkerKernelRequest(
      { op: 'worktree_lease.release', leaseId: '   ' },
      { actorId: 'root', actorKind: 'root', parentId: null, projectId: null },
      ROOT_ALLOWED_KERNEL_OPS,
    );
    assert.equal(missingId.ok, false);
    if (!missingId.ok) assert.equal(missingId.code, 'INVALID_PARAMS');

    const badEpoch = sanitizeWorkerKernelRequest(
      { op: 'worktree_lease.release', leaseId: 'lease-1', leaseEpoch: 0 },
      { actorId: 'root', actorKind: 'root', parentId: null, projectId: null },
      ROOT_ALLOWED_KERNEL_OPS,
    );
    assert.equal(badEpoch.ok, false);
    if (!badEpoch.ok) assert.equal(badEpoch.code, 'INVALID_PARAMS');

    // Valid root request sanitized cleanly
    const valid = sanitizeWorkerKernelRequest(
      { op: 'worktree_lease.release', leaseId: 'lease-1', leaseEpoch: 2, spoof: 'drop-me' },
      { actorId: 'root', actorKind: 'root', parentId: null, projectId: null },
      ROOT_ALLOWED_KERNEL_OPS,
    );
    assert.equal(valid.ok, true);
    if (valid.ok) {
      assert.deepEqual(valid.sanitized, { op: 'worktree_lease.release', leaseId: 'lease-1', leaseEpoch: 2 });
    }
  });

  it('enforces real kernel-backed root-only authorization: root releases any, legacy project & worker denied', async () => {
    const tmp = makeTmpDir('leaf-lease-proxy-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const kernelSock = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath: kernelSock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const rootProxy = createWorkerCapabilityProxy({
      upstreamSocketPath: kernelSock,
      actorId: 'root',
      actorKind: 'root',
      allowedOps: resolveAllowedKernelOps('root'),
      socketDir: tmp,
    });
    const projAProxy = createWorkerCapabilityProxy({
      upstreamSocketPath: kernelSock,
      actorId: 'proj-a',
      actorKind: 'project',
      parentId: 'root',
      allowedOps: resolveAllowedKernelOps('project'),
      socketDir: tmp,
    });
    const workerProxy = createWorkerCapabilityProxy({
      upstreamSocketPath: kernelSock,
      actorId: 'w-a1',
      actorKind: 'worker',
      parentId: 'proj-a',
      projectId: 'proj-a',
      allowedOps: resolveAllowedKernelOps('worker'),
      socketDir: tmp,
    });

    try {
      const now = Date.now();
      kernel.db.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`)
        .run('root', 'root', 'Root', null, null, now);
      kernel.db.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`)
        .run('proj-a', 'worker', 'ProjA', 'root', null, now);
      kernel.db.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`)
        .run('proj-b', 'worker', 'ProjB', 'root', null, now);
      kernel.db.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`)
        .run('w-a1', 'worker', 'WA1', 'proj-a', 'proj-a', now);
      kernel.db.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`)
        .run('w-b1', 'worker', 'WB1', 'proj-b', 'proj-b', now);

      const leaseA = (await sendUdsRpc(kernel.server.socketPath, {
        id: 'acq-a',
        op: 'worktree_lease.acquire',
        nodeId: 'local',
        actorId: 'w-a1',
        worktreePath: path.join(tmp, 'wt-a1'),
        ttlMs: 60_000,
      })) as { ok: boolean; data: { lease: { leaseId: string; leaseEpoch: number } } };
      assert.equal(leaseA.ok, true);

      const leaseB = (await sendUdsRpc(kernel.server.socketPath, {
        id: 'acq-b',
        op: 'worktree_lease.acquire',
        nodeId: 'local',
        actorId: 'w-b1',
        worktreePath: path.join(tmp, 'wt-b1'),
        ttlMs: 60_000,
      })) as { ok: boolean; data: { lease: { leaseId: string; leaseEpoch: number } } };
      assert.equal(leaseB.ok, true);

      const rootSock = await rootProxy.start();
      const projASock = await projAProxy.start();
      const workerSock = await workerProxy.start();

      // 1. Worker MUST be denied even on its own lease
      const workerRes = (await sendUdsRpc(workerSock, {
        id: 'rel-w',
        op: 'worktree_lease.release',
        leaseId: leaseA.data.lease.leaseId,
        leaseEpoch: leaseA.data.lease.leaseEpoch,
      })) as { ok: boolean; error?: { code?: string } };
      assert.equal(workerRes.ok, false);
      assert.equal(workerRes.error?.code, 'PERMISSION_DENIED');

      // 2. Project A MUST be denied on Project B's worker lease
      const crossProjRes = (await sendUdsRpc(projASock, {
        id: 'rel-cross',
        op: 'worktree_lease.release',
        leaseId: leaseB.data.lease.leaseId,
        leaseEpoch: leaseB.data.lease.leaseEpoch,
      })) as { ok: boolean; error?: { code?: string } };
      assert.equal(crossProjRes.ok, false);
      assert.equal(crossProjRes.error?.code, 'PERMISSION_DENIED');

      // 3. Retired legacy Project A MUST also be denied releasing its former subtree worker's lease
      const ownProjRes = (await sendUdsRpc(projASock, {
        id: 'rel-own',
        op: 'worktree_lease.release',
        leaseId: leaseA.data.lease.leaseId,
        leaseEpoch: leaseA.data.lease.leaseEpoch,
      })) as { ok: boolean; error?: { code?: string } };
      assert.equal(ownProjRes.ok, false);
      assert.equal(ownProjRes.error?.code, 'PERMISSION_DENIED');

      // 4. Root CAN release both leaseA and leaseB
      for (const [reqId, lease] of [
        ['rel-root-a', leaseA.data.lease],
        ['rel-root-b', leaseB.data.lease],
      ] as const) {
        const rootRes = (await sendUdsRpc(rootSock, {
          id: reqId,
          op: 'worktree_lease.release',
          leaseId: lease.leaseId,
          leaseEpoch: lease.leaseEpoch,
        })) as { ok: boolean; data?: { ok?: boolean; released?: boolean } };
        assert.equal(rootRes.ok, true);
        assert.equal(rootRes.data?.ok, true);
      }

      // Confirm DB state
      const db = openKernelDb(dbPath);
      try {
        const rows = db.raw
          .prepare(`SELECT lease_id, status FROM worktree_leases WHERE lease_id IN (?, ?) ORDER BY lease_id`)
          .all(leaseA.data.lease.leaseId, leaseB.data.lease.leaseId) as Array<{ lease_id: string; status: string }>;
        assert.equal(rows.length, 2);
        assert.ok(rows.every((r) => r.status === 'released'));
      } finally {
        db.close();
      }
    } finally {
      await rootProxy.close().catch(() => {});
      await projAProxy.close().catch(() => {});
      await workerProxy.close().catch(() => {});
      await kernel.stop().catch(() => {});
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("idle CLI pool watermarks, env overrides, and deleted-worktree orphan cleanup", () => {
	it("resolves tightened idle TTL (5m) and max sessions (8) with env and constructor overrides", () => {
		assert.equal(DEFAULT_IDLE_TTL_MS, 5 * 60_000);
		assert.equal(DEFAULT_MAX_SESSIONS, 8);
		assert.equal(resolveDelegateHomeGcIntervalMs(undefined, {}), 5 * 60_000);
		assert.equal(resolvePersistentPoolIdleTtlMs({}), 5 * 60_000);
		assert.equal(resolvePersistentPoolIdleTtlMs({ LEAF_EXECD_DELEGATE_POOL_IDLE_TTL_MS: "120000" }), 120_000);
		assert.equal(resolvePersistentPoolIdleTtlMs({ LEAF_EXECD_DELEGATE_POOL_IDLE_TTL_MS: "500" }), 1_000);
		assert.equal(resolvePersistentPoolIdleTtlMs({ LEAF_EXECD_DELEGATE_POOL_IDLE_TTL_MS: "0" }), 5 * 60_000);
		assert.equal(resolvePersistentPoolIdleTtlMs({ LEAF_EXECD_DELEGATE_POOL_IDLE_TTL_MS: "invalid" }), 5 * 60_000);
		assert.equal(resolvePersistentPoolIdleTtlMs({ LEAF_EXECD_DELEGATE_POOL_IDLE_TTL_MS: "120000" }, 90_000), 90_000);

		const adapter = createDelegateAdapter({
			LEAF_EXECD_DELEGATE_POOL_IDLE_TTL_MS: "180000",
			LEAF_EXECD_DELEGATE_POOL_MAX_SESSIONS: "6",
		});
		assert.equal(adapter.persistentPool.idleTtlMs, 180_000);
		assert.equal(adapter.persistentPool.maxSessions, 6);
	});

	it("evicts idle pooled session immediately when its worktree is deleted and cleans its persistent home, while preserving persistent home on normal idle TTL eviction", async () => {
		const tmp = makeTmpDir("leaf-i3697-orphan-pool-");
		const homesRoot = path.join(tmp, "delegate-homes");
		const wtOrphan = path.join(tmp, "wt-orphan");
		const wtHealthy = path.join(tmp, "wt-healthy");
		const wtCheckout = path.join(tmp, "wt-checkout");
		fs.mkdirSync(wtOrphan, { recursive: true });
		fs.mkdirSync(wtHealthy, { recursive: true });
		fs.mkdirSync(wtCheckout, { recursive: true });

		const env: NodeJS.ProcessEnv = { LEAF_DELEGATE_HOMES_DIR: homesRoot };
		const evictedOrphanActors: string[] = [];
		const pool = new PersistentDelegateSessionPool({
			env,
			idleTtlMs: 5 * 60_000,
			maxSessions: 8,
			onOrphanWorkDirEvict: async (entry) => {
				evictedOrphanActors.push(entry.actorId);
				await evictExecdActorPersistentHomes(env, entry.actorId, new Map(), pool);
			},
		});

		const makeEntry = async (actorId: string, wt: string, lastUsedAt: number) => {
			const seededHome = await prepareSeededHome({
				mode: "persistent",
				persistentRootDir: homesRoot,
				slotId: "codex",
				actorId,
			});
			fs.writeFileSync(path.join(seededHome.homeDir, "session-marker.txt"), "resume-data\n");
			let sealed = false;
			const entry: RetainedDelegateSession = {
				key: buildPersistentDelegateKey({
					actorId,
					provider: "codex",
					worktreeRoot: wt,
					cwd: wt,
					sandboxMode: "workspace_write",
					interactionMode: "headless",
					bin: "codex",
				}),
				actorId,
				provider: "codex",
				worktreeRoot: wt,
				cwd: wt,
				seededHome,
				lastUsedAt,
				session: {
					get isSealed() { return sealed; },
					get externalSessionId() { return `conv-${actorId}`; },
					status: () => ({ value: { state: sealed ? "exited" : "idle", activeBackgroundTasks: 0 }, seq: 1 }),
					seal: async () => { sealed = true; return {} as never; },
				} as never,
			};
			return { entry, seededHome, isSealed: () => sealed };
		};

		try {
			const baseNow = 1_700_000_000_000;
			const orphan = await makeEntry("del-orphan", wtOrphan, baseNow);
			const healthy = await makeEntry("del-healthy", wtHealthy, baseNow);
			const checkoutTarget = await makeEntry("del-checkout", wtCheckout, baseNow);

			await pool.retain(orphan.entry);
			orphan.entry.lastUsedAt = baseNow;
			await pool.retain(healthy.entry);
			healthy.entry.lastUsedAt = baseNow;
			await pool.retain(checkoutTarget.entry);
			checkoutTarget.entry.lastUsedAt = baseNow;
			assert.equal(pool.size, 3);

			// Delete wtOrphan on disk (simulating worktree removal after merge)
			fs.rmSync(wtOrphan, { recursive: true, force: true });

			// sweepIdle at 0ms idle must evict del-orphan immediately and remove its persistent home,
			// while keeping del-healthy and del-checkout warm.
			const swept = await pool.sweepIdle(baseNow + 1_000);
			assert.equal(swept, 1);
			assert.equal(pool.size, 2);
			assert.equal(orphan.isSealed(), true);
			assert.deepEqual(evictedOrphanActors, ["del-orphan"]);
			assert.equal(fs.existsSync(orphan.seededHome.homeDir), false, "orphan worktree persistent home must be evicted");
			assert.equal(fs.existsSync(healthy.seededHome.homeDir), true, "healthy persistent home must remain intact");

			// Delete wtCheckout and try checkoutReusable -> must refuse reuse, seal, and evict its persistent home.
			fs.rmSync(wtCheckout, { recursive: true, force: true });
			assert.equal(pool.checkoutReusable(checkoutTarget.entry.key), null);
			await pool.waitPendingDisposalsForActor("del-checkout");
			assert.equal(pool.size, 1);
			assert.equal(checkoutTarget.isSealed(), true);
			assert.equal(fs.existsSync(checkoutTarget.seededHome.homeDir), false, "deleted-worktree checkout must evict persistent home");

			// Normal idle TTL expiry on del-healthy (whose worktree still exists) seals the process
			// but preserves its persistent home (sessionId) on disk for --resume.
			const expired = await pool.sweepIdle(baseNow + 5 * 60_000);
			assert.equal(expired, 1);
			assert.equal(pool.size, 0);
			assert.equal(healthy.isSealed(), true);
			assert.equal(fs.existsSync(healthy.seededHome.homeDir), true, "normal idle eviction must keep persistent home for --resume");
			assert.equal(fs.existsSync(path.join(healthy.seededHome.homeDir, "session-marker.txt")), true);
		} finally {
			await pool.disposeAll();
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("sweepExecdDelegateHomes reclaims fresh persistent homes whose tracked worktree was deleted (e.g. non-pooled agy)", async () => {
		const tmp = makeTmpDir("leaf-i3697-home-gc-orphan-");
		const homesRoot = path.join(tmp, "delegate-homes");
		const wtDeleted = path.join(tmp, "wt-agy-deleted");
		const wtAlive = path.join(tmp, "wt-agy-alive");
		fs.mkdirSync(wtDeleted, { recursive: true });
		fs.mkdirSync(wtAlive, { recursive: true });

		const homeDeleted = await prepareSeededHome({
			mode: "persistent",
			persistentRootDir: homesRoot,
			slotId: "agy",
			actorId: "del-sim-deleted",
		});
		await homeDeleted.cleanup();

		const homeAlive = await prepareSeededHome({
			mode: "persistent",
			persistentRootDir: homesRoot,
			slotId: "agy",
			actorId: "del-sim-alive",
		});
		await homeAlive.cleanup();

		const tracked = new Map<string, PersistentHomeWorkDirRecord>();
		recordPersistentHomeWorkDir(tracked, homeDeleted.homeDir, "del-sim-deleted", wtDeleted);
		recordPersistentHomeWorkDir(tracked, homeAlive.homeDir, "del-sim-alive", wtAlive);

		try {
			// Delete only wtDeleted; both homes are brand-new (well within 4h TTL).
			fs.rmSync(wtDeleted, { recursive: true, force: true });

			const report = await sweepExecdDelegateHomes(
				{ LEAF_DELEGATE_HOMES_DIR: homesRoot, LEAF_DELEGATE_HOME_TTL_MS: String(4 * 3_600_000) },
				new Map(),
				undefined,
				undefined,
				tracked,
			);
			assert.equal(report.persistent.removed, 1);
			assert.equal(fs.existsSync(homeDeleted.homeDir), false, "fresh home with deleted worktree must be evicted");
			assert.equal(fs.existsSync(homeAlive.homeDir), true, "fresh home with existing worktree must be preserved");
			assert.equal(tracked.has(homeDeleted.homeDir), false);
			assert.equal(tracked.has(homeAlive.homeDir), true);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

describe("R81 P0-1: PersistentDelegateSessionPool + Delegate RPC watermark fencing", () => {
	it("dual independent persistent pools alternating + uncommitted disk write + same-pool consecutive reuse + fail-closed null watermark", async () => {
		const tmp = makeTmpDir("leaf-r81-dual-pool-");
		const workDir = path.join(tmp, "work");
		const homesRoot = path.join(tmp, "homes");
		const historyFile = path.join(tmp, "shared-disk-history.json");
		const fakeCodexPath = path.join(tmp, "fake-codex-r81.mjs");
		fs.mkdirSync(workDir, { recursive: true });
		fs.mkdirSync(homesRoot, { recursive: true });

		// Real persistent OAR child process that loads session history from disk ONCE on thread/start
		// or thread/resume, holds it in memory across warm turns, and flushes on every turn/start.
		// If a stale warm process is ever reused after another pool advanced disk, its stale in-memory
		// timeline would overwrite `historyFile` (reproducing R81 split-brain).
		await fsp.writeFile(
			fakeCodexPath,
			`#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const historyFile = ${JSON.stringify(historyFile)};
const sharedThreadId = 'thr-r81-shared';
let inMemoryHistory = [];
let turnIdx = 0;
let resumedOnOpen = false;

const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

function readDisk() {
  try {
    return JSON.parse(fs.readFileSync(historyFile, 'utf8'));
  } catch {
    return [];
  }
}

rl.on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try { msg = JSON.parse(t); } catch { return; }
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { userAgent: 'fake-codex-r81' } });
    return;
  }
  if (msg.method === 'thread/start') {
    resumedOnOpen = false;
    inMemoryHistory = [];
    send({ id: msg.id, result: { thread: { id: sharedThreadId } } });
    return;
  }
  if (msg.method === 'thread/resume') {
    resumedOnOpen = true;
    inMemoryHistory = readDisk();
    send({ id: msg.id, result: { thread: { id: msg.params?.threadId || sharedThreadId } } });
    return;
  }
  if (msg.method === 'turn/start') {
    const idx = ++turnIdx;
    const tid = 'turn-' + idx;
    const raw = JSON.stringify(msg.params?.input ?? '');
    const m = raw.match(/MARKER:([A-Z0-9_]+)/);
    const marker = m ? m[1] : 'M' + idx;
    const before = [...inMemoryHistory];
    inMemoryHistory.push(marker);
    fs.writeFileSync(historyFile, JSON.stringify(inMemoryHistory), 'utf8');
    send({ id: msg.id, result: { turn: { id: tid } } });
    send({ method: 'turn/started', params: { threadId: sharedThreadId, turn: { id: tid } } });
    send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: sharedThreadId,
        delta: JSON.stringify({ pid: process.pid, turnIdx: idx, resumedOnOpen, before, after: inMemoryHistory }),
      },
    });
    send({ method: 'turn/completed', params: { threadId: sharedThreadId, turn: { id: tid, status: 'completed' } } });
    return;
  }
});
`,
			{ mode: 0o755 },
		);

		const baseEnv: NodeJS.ProcessEnv = {
			...process.env,
			LEAF_DELEGATE_CODEX_BIN: fakeCodexPath,
			LEAF_DELEGATE_HOMES_DIR: homesRoot,
		};
		const poolA = createDelegateAdapter(baseEnv);
		const poolB = createDelegateAdapter(baseEnv);

		const runOn = async (
			adapter: ReturnType<typeof createDelegateAdapter>,
			opts: {
				runId: string;
				marker: string;
				conversationId?: string;
				watermark: string | null;
			},
		) => {
			const res = await adapter.run({
				provider: "codex",
				prompt: `MARKER:${opts.marker}`,
				cwd: workDir,
				actorId: "actor-r81-pool",
				runId: opts.runId,
				...(opts.conversationId ? { conversationId: opts.conversationId } : {}),
				persistedSessionWatermark: opts.watermark,
			});
			assert.equal(res.exitCode, 0, `run ${opts.runId} failed: ${res.stderr} ${res.error ?? ""}`);
			const parsed = JSON.parse(res.text.trim()) as {
				pid: number;
				turnIdx: number;
				resumedOnOpen: boolean;
				before: string[];
				after: string[];
			};
			return { res, parsed };
		};

		try {
			// 1) Pool A Turn 1 (w0 -> commit w1)
			const t1 = await runOn(poolA, { runId: "r1", marker: "T1", watermark: "v1|e=0|m=0" });
			assert.equal(t1.res.sessionRetained, true);
			assert.ok(t1.res.retainedSessionKey);
			assert.equal(
				poolA.commitSessionWatermark({
					actorId: "actor-r81-pool",
					retentionKey: t1.res.retainedSessionKey,
					runId: t1.res.runId,
					watermark: "v1|e=1|m=1:m1:t1",
				}),
				true,
			);
			const sid = t1.res.conversationId!;
			assert.equal(sid, "thr-r81-shared");

			// 2) Same-pool consecutive reuse on Pool A (w1 -> commit w2) MUST reuse EXACT SAME PID
			const t2 = await runOn(poolA, {
				runId: "r2",
				marker: "T2",
				conversationId: sid,
				watermark: "v1|e=1|m=1:m1:t1",
			});
			assert.equal(t2.parsed.pid, t1.parsed.pid, "same pool with matching watermark must reuse warm process");
			assert.equal(t2.parsed.turnIdx, 2);
			assert.deepEqual(t2.parsed.before, ["T1"]);
			assert.equal(
				poolA.commitSessionWatermark({
					actorId: "actor-r81-pool",
					retentionKey: t2.res.retainedSessionKey,
					runId: t2.res.runId,
					watermark: "v1|e=2|m=2:m2:t2",
				}),
				true,
			);

			// 3) Independent Pool B Turn 3 (w2 -> commit w3) cold-resumes shared disk session
			const t3 = await runOn(poolB, {
				runId: "r3",
				marker: "T3",
				conversationId: sid,
				watermark: "v1|e=2|m=2:m2:t2",
			});
			assert.notEqual(t3.parsed.pid, t1.parsed.pid);
			assert.equal(t3.parsed.resumedOnOpen, true);
			assert.deepEqual(t3.parsed.before, ["T1", "T2"]);
			assert.equal(
				poolB.commitSessionWatermark({
					actorId: "actor-r81-pool",
					retentionKey: t3.res.retainedSessionKey,
					runId: t3.res.runId,
					watermark: "v1|e=3|m=3:m3:t3",
				}),
				true,
			);

			// 4) Pool A Turn 4 (w3): Pool A's stale warm PID (at w2) MUST be destroyed & cold-resumed with --resume sid
			const t4 = await runOn(poolA, {
				runId: "r4",
				marker: "T4",
				conversationId: sid,
				watermark: "v1|e=3|m=3:m3:t3",
			});
			assert.notEqual(t4.parsed.pid, t1.parsed.pid, "Pool A must NOT reuse stale PID after Pool B advanced disk");
			assert.equal(t4.parsed.resumedOnOpen, true, "Pool A must cold-resume from disk");
			assert.deepEqual(t4.parsed.before, ["T1", "T2", "T3"], "Pool A must observe Pool B's T3 from disk");
			assert.equal(
				poolA.commitSessionWatermark({
					actorId: "actor-r81-pool",
					retentionKey: t4.res.retainedSessionKey,
					runId: t4.res.runId,
					watermark: "v1|e=4|m=4:m4:t4",
				}),
				true,
			);

			// 5) Write-to-disk uncommitted crash on Pool A (T5 runs & writes disk, but commitSessionWatermark is NEVER called)
			const t5 = await runOn(poolA, {
				runId: "r5_uncommitted",
				marker: "T5_UNCOMMITTED",
				conversationId: sid,
				watermark: "v1|e=4|m=4:m4:t4",
			});
			assert.equal(t5.parsed.pid, t4.parsed.pid, "T5 starts warm from committed w4");
			// Do NOT call poolA.commitSessionWatermark(...) — simulates Runner crash before boundary.commit!

			// 6) Next turn on Pool A (even with same w4 or new w5) MUST see entry watermark=null and recycle!
			const t6 = await runOn(poolA, {
				runId: "r6",
				marker: "T6",
				conversationId: sid,
				watermark: "v1|e=5|m=4:m4:t4",
			});
			assert.notEqual(t6.parsed.pid, t4.parsed.pid, "uncommitted disk write must prevent warm reuse");
			assert.equal(t6.parsed.resumedOnOpen, true);
			assert.deepEqual(t6.parsed.before, ["T1", "T2", "T3", "T4", "T5_UNCOMMITTED"]);
			assert.equal(
				poolA.commitSessionWatermark({
					actorId: "actor-r81-pool",
					retentionKey: t6.res.retainedSessionKey,
					runId: t6.res.runId,
					watermark: "v1|e=6|m=6:m6:t6",
				}),
				true,
			);

			// 7) Fail-closed on unverifiable (null) watermark: destroys warm PID and cold-resumes
			const t7 = await runOn(poolA, {
				runId: "r7_unverifiable",
				marker: "T7",
				conversationId: sid,
				watermark: null,
			});
			assert.notEqual(t7.parsed.pid, t6.parsed.pid, "null (unverifiable) watermark must fail closed and recycle");
			assert.equal(t7.parsed.resumedOnOpen, true);
			assert.deepEqual(t7.parsed.after, ["T1", "T2", "T3", "T4", "T5_UNCOMMITTED", "T6", "T7"]);
		} finally {
			await poolA.dispose();
			await poolB.dispose();
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("end-to-end ExecdDaemon RPC forwards persistedSessionWatermark on delegate.run and updates pool via delegate.commit_watermark", async (t) => {
		const tmp = makeTmpDir("leaf-r81-rpc-pool-");
		const workDir = path.join(tmp, "work");
		const homesRoot = path.join(tmp, "homes");
		const fakeCodexPath = path.join(tmp, "fake-codex-rpc.mjs");
		const sockPath = path.join(tmp, "execd.sock");
		fs.mkdirSync(workDir, { recursive: true });
		fs.mkdirSync(homesRoot, { recursive: true });

		await fsp.writeFile(
			fakeCodexPath,
			`#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let turnIdx = 0;
rl.on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try { msg = JSON.parse(t); } catch { return; }
  if (msg.method === 'initialize') { send({ id: msg.id, result: { userAgent: 'fake-codex-rpc' } }); return; }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    send({ id: msg.id, result: { thread: { id: 'thr-rpc-1' } } });
    return;
  }
  if (msg.method === 'turn/start') {
    const idx = ++turnIdx;
    const tid = 'turn-' + idx;
    send({ id: msg.id, result: { turn: { id: tid } } });
    send({ method: 'turn/started', params: { threadId: 'thr-rpc-1', turn: { id: tid } } });
    send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-rpc-1', delta: JSON.stringify({ pid: process.pid, turnIdx: idx }) } });
    send({ method: 'turn/completed', params: { threadId: 'thr-rpc-1', turn: { id: tid, status: 'completed' } } });
  }
});
`,
			{ mode: 0o755 },
		);

		const daemon = createTestExecdDaemon({
			socketPath: sockPath,
			allowedWorktreeRoots: [workDir],
			sandboxMode: "lightweight",
			env: {
				...process.env,
				LEAF_DELEGATE_CODEX_BIN: fakeCodexPath,
				LEAF_DELEGATE_HOMES_DIR: homesRoot,
			},
		}, t);
		await daemon.start();
		const client = createExecdClient({ socketPath: sockPath });
		t.after(async () => {
			await client.close().catch(() => {});
		});

		try {
			const r1 = await client.runDelegate({
				provider: "codex",
				prompt: "turn 1",
				worktreeRoot: workDir,
				workDir,
				actorId: "actor-rpc-wm",
				persistedSessionWatermark: "v1|e=0|m=0",
			});
			assert.equal(r1.exitCode, 0);
			assert.equal(r1.sessionRetained, true);
			const p1 = JSON.parse(r1.text.trim()) as { pid: number; turnIdx: number };

			const commitRes = await client.commitDelegateSessionWatermark({
				actorId: "actor-rpc-wm",
				retentionKey: r1.retainedSessionKey,
				runId: r1.runId,
				watermark: "v1|e=1|m=1:m1:t1",
			});
			assert.equal(commitRes.updated, true);

			// Matching watermark reuses warm PID
			const r2 = await client.runDelegate({
				provider: "codex",
				prompt: "turn 2",
				worktreeRoot: workDir,
				workDir,
				actorId: "actor-rpc-wm",
				conversationId: r1.conversationId,
				persistedSessionWatermark: "v1|e=1|m=1:m1:t1",
			});
			const p2 = JSON.parse(r2.text.trim()) as { pid: number; turnIdx: number };
			assert.equal(p2.pid, p1.pid);
			assert.equal(p2.turnIdx, 2);

			// CAS watermark advance for empty claim/release (only succeeds if current matches expected)
			await client.commitDelegateSessionWatermark({
				actorId: "actor-rpc-wm",
				retentionKey: r2.retainedSessionKey,
				runId: r2.runId,
				watermark: "v1|e=2|m=2:m2:t2",
			});
			const casBad = await client.commitDelegateSessionWatermark({
				actorId: "actor-rpc-wm",
				expectedPreviousWatermark: "v1|e=1|m=1:m1:t1",
				watermark: "v1|e=3|m=2:m2:t2",
			});
			assert.equal(casBad.updated, false, "CAS must reject mismatched expectedPreviousWatermark");
			const casOk = await client.commitDelegateSessionWatermark({
				actorId: "actor-rpc-wm",
				expectedPreviousWatermark: "v1|e=2|m=2:m2:t2",
				watermark: "v1|e=3|m=2:m2:t2",
			});
			assert.equal(casOk.updated, true, "CAS must advance matching idle warm handle watermark");

			// Mismatched watermark destroys warm PID and spawns fresh process
			const r3 = await client.runDelegate({
				provider: "codex",
				prompt: "turn 3",
				worktreeRoot: workDir,
				workDir,
				actorId: "actor-rpc-wm",
				conversationId: r1.conversationId,
				persistedSessionWatermark: "v1|e=99|m=99:other:t99",
			});
			const p3 = JSON.parse(r3.text.trim()) as { pid: number; turnIdx: number };
			assert.notEqual(p3.pid, p1.pid, "stale watermark over RPC must evict warm process");
			assert.equal(p3.turnIdx, 1);
		} finally {
			await client.close();
			await daemon.close();
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("R81 P0-R2 (Gap 1, 3, 4): fail-closed missing watermark, Kernel RPC dispatchGuard priority, strict commit_watermark, and delegate.evict_stale RPC", async (t) => {
		const tmp = makeTmpDir("leaf-r81-r2-execd-");
		const workDir = path.join(tmp, "work");
		const homesRoot = path.join(tmp, "homes");
		const tracesDir = path.join(tmp, "traces");
		const fakeCodexPath = path.join(tmp, "fake-codex-r2.mjs");
		const promptLogPath = path.join(tmp, "prompts.log");
		const sockPath = path.join(tmp, "execd.sock");
		const kernelSockPath = path.join(tmp, "kernel.sock");
		const stateDbPath = path.join(tmp, "state.db");
		fs.mkdirSync(workDir, { recursive: true });
		fs.mkdirSync(homesRoot, { recursive: true });
		fs.mkdirSync(tracesDir, { recursive: true });

		// Start a real Kernel server so execd verifies turn authority via Kernel RPC (zero SQLite in execd)
		const kernel = await startKernel({ stateDbPath, tracesDir, socketPath: kernelSockPath, idleSweepIntervalMs: 0 });
		const kernelDb = kernel.db;
		const kClient1 = new KernelClient(kernelSockPath);
		await kClient1.connect();
		await kClient1.request({
			op: "actor.upsert",
			actor: { id: "actor-r2-guard", kind: "worker", name: "R2 Guard", status: "idle", model: "delegate:codex", workDir, budgetCents: 10_000 },
		});
		kernelDb.raw.prepare(`UPDATE actors SET context_generation = 1 WHERE id = ?`).run("actor-r2-guard");
		await kClient1.request({
			op: "inbox.post",
			message: { targetActorId: "actor-r2-guard", senderId: "user", kind: "input", payload: { text: "t1" } },
		});
		const acq1 = (await kClient1.request({
			op: "turn.acquire",
			actorId: "actor-r2-guard",
			turnId: "turn-1",
			leaseTtlMs: 60_000,
		})) as { ok: boolean; leaseEpoch: number };
		assert.equal(acq1.ok, true);
		const epoch1 = acq1.leaseEpoch;

		await fsp.writeFile(
			fakeCodexPath,
			`#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let turnIdx = 0;
rl.on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try { msg = JSON.parse(t); } catch { return; }
  if (msg.method === 'initialize') { send({ id: msg.id, result: { userAgent: 'fake-codex-r2' } }); return; }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    send({ id: msg.id, result: { thread: { id: 'thr-r2-1' } } });
    return;
  }
  if (msg.method === 'turn/start') {
    const idx = ++turnIdx;
    const tid = 'turn-' + idx;
    fs.appendFileSync(${JSON.stringify(promptLogPath)}, JSON.stringify({ pid: process.pid, turnIdx: idx }) + '\\n');
    send({ id: msg.id, result: { turn: { id: tid } } });
    send({ method: 'turn/started', params: { threadId: 'thr-r2-1', turn: { id: tid } } });
    send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-r2-1', delta: JSON.stringify({ pid: process.pid, turnIdx: idx }) } });
    send({ method: 'turn/completed', params: { threadId: 'thr-r2-1', turn: { id: tid, status: 'completed' } } });
  }
});
`,
			{ mode: 0o755 },
		);

		const daemon = createTestExecdDaemon({
			socketPath: sockPath,
			allowedWorktreeRoots: [workDir],
			sandboxMode: "lightweight",
			env: {
				...process.env,
				LEAF_DELEGATE_CODEX_BIN: fakeCodexPath,
				LEAF_DELEGATE_HOMES_DIR: homesRoot,
			},
		}, t);
		await daemon.start();
		const client = createExecdClient({ socketPath: sockPath });
		t.after(async () => {
			await kClient1.close().catch(() => {});
			await client.close().catch(() => {});
			await kernel.stop().catch(() => {});
		});

		try {
			// 1. Run Turn 1 with valid lease (turn-1, epoch 1, gen 1, genesis)
			const r1 = await client.runDelegate({
				provider: "codex",
				prompt: "turn 1",
				worktreeRoot: workDir,
				workDir,
				actorId: "actor-r2-guard",
				persistedSessionWatermark: "v1|e=0|m=0",
				dispatchGuard: {
					kernelSockPath,
					turnId: "turn-1",
					leaseEpoch: epoch1,
					expectedContextGeneration: 1,
					expectedCompactBoundary: "genesis",
				},
			});
			assert.equal(r1.exitCode, 0);
			assert.equal(r1.sessionRetained, true);
			assert.ok(r1.retainedSessionKey && r1.runId);
			assert.equal(daemon.delegateAdapter.persistentPool.size, 1);

			// 1b. R3-Fix 3: evict_stale by expectedPreviousWatermark MUST NOT evict an uncommitted (null-watermark) session!
			const evictNullProtected = await client.evictStaleDelegateSession({
				actorId: "actor-r2-guard",
				expectedPreviousWatermark: "v1|e=0|m=0",
			});
			assert.equal(evictNullProtected.evicted, 0, "evict_stale must NOT evict uncommitted null-watermark session");
			assert.equal(daemon.delegateAdapter.persistentPool.size, 1);

			// 1c. R3-Fix 5: incomplete dispatchGuard (missing turnId/leaseEpoch) MUST fail closed with turn_not_owned
			const rIncompleteGuard = await client.runDelegate({
				provider: "codex",
				prompt: "incomplete guard",
				worktreeRoot: workDir,
				workDir,
				actorId: "actor-r2-guard",
				dispatchGuard: {},
			});
			assert.equal(rIncompleteGuard.preDispatchAbortReason, "turn_not_owned", "incomplete dispatchGuard must fail closed");

			// 2. Gap 4 & R3-Fix 6: commit_watermark rejects actor-only, missing runId, wrong runId, invalid CAS, and mixed CAS+runId
			const actorOnly = await client.commitDelegateSessionWatermark({
				actorId: "actor-r2-guard",
				watermark: "v1|e=1|m=1",
			});
			assert.equal(actorOnly.updated, false, "actor-only commit_watermark must be rejected");

			const missingRunId = await client.commitDelegateSessionWatermark({
				actorId: "actor-r2-guard",
				retentionKey: r1.retainedSessionKey,
				watermark: "v1|e=1|m=1",
			});
			assert.equal(missingRunId.updated, false, "missing runId must be rejected");

			const wrongRunId = await client.commitDelegateSessionWatermark({
				actorId: "actor-r2-guard",
				retentionKey: r1.retainedSessionKey,
				runId: "wrong-run-id",
				watermark: "v1|e=1|m=1",
			});
			assert.equal(wrongRunId.updated, false, "mismatched runId must be rejected");

			const badCasNull = await client.commitDelegateSessionWatermark({
				actorId: "actor-r2-guard",
				expectedPreviousWatermark: null,
				watermark: "v1|e=1|m=1",
			});
			assert.equal(badCasNull.updated, false, "CAS with null expectedPreviousWatermark must be rejected");

			const okCommit = await client.commitDelegateSessionWatermark({
				actorId: "actor-r2-guard",
				retentionKey: r1.retainedSessionKey,
				runId: r1.runId,
				watermark: "v1|e=1|m=1",
			});
			assert.equal(okCommit.updated, true, "exact retentionKey + runId must succeed");

			const mixedCasRunId = await client.commitDelegateSessionWatermark({
				actorId: "actor-r2-guard",
				retentionKey: r1.retainedSessionKey,
				runId: r1.runId,
				expectedPreviousWatermark: "v1|e=1|m=1",
				watermark: "v1|e=2|m=1",
			});
			assert.equal(mixedCasRunId.updated, false, "mixed CAS + runId must be rejected");

			// 3. Gap 1 & R3-Fix 1 + Fix 2: Expired/released/superseded lease aborts with turn_not_owned, NEVER dispatches prompt,
			//    and keeps the checked-in warm child ALIVE (no SIGTERM in finally)!
			await kClient1.request({ op: "turn.release", actorId: "actor-r2-guard", turnId: "turn-1", leaseEpoch: epoch1 });
			const kClient2 = new KernelClient(kernelSockPath);
			await kClient2.connect();
			const acq2 = (await kClient2.request({
				op: "turn.acquire",
				actorId: "actor-r2-guard",
				turnId: "turn-2",
				leaseTtlMs: 60_000,
			})) as { ok: boolean; leaseEpoch: number };
			assert.equal(acq2.ok, true);
			const epoch2 = acq2.leaseEpoch;
			const promptsBeforeSuperseded = fs.readFileSync(promptLogPath, "utf8").trim().split("\n").length;
			const rSuperseded = await client.runDelegate({
				provider: "codex",
				prompt: "stale turn 1",
				worktreeRoot: workDir,
				workDir,
				actorId: "actor-r2-guard",
				conversationId: r1.conversationId,
				persistedSessionWatermark: "v1|e=1|m=1",
				dispatchGuard: {
					kernelSockPath,
					turnId: "turn-1",
					leaseEpoch: epoch1,
					expectedContextGeneration: 1,
					expectedCompactBoundary: "genesis",
				},
			});
			assert.equal(rSuperseded.preDispatchAbortReason, "turn_not_owned");
			assert.equal(
				fs.readFileSync(promptLogPath, "utf8").trim().split("\n").length,
				promptsBeforeSuperseded,
				"superseded turn MUST NOT dispatch prompt to child",
			);
			assert.equal(daemon.delegateAdapter.persistentPool.size, 1, "turn_not_owned MUST NOT evict pooled session");

			// 4. Gap 1 Priority: when BOTH lease is superseded AND context_generation advanced, turn_not_owned wins (no eviction)
			kernelDb.raw.prepare(`UPDATE actors SET context_generation = 2 WHERE id = ?`).run("actor-r2-guard");
			const rBoth = await client.runDelegate({
				provider: "codex",
				prompt: "stale both",
				worktreeRoot: workDir,
				workDir,
				actorId: "actor-r2-guard",
				conversationId: r1.conversationId,
				persistedSessionWatermark: "v1|e=1|m=1",
				dispatchGuard: {
					kernelSockPath,
					turnId: "turn-1",
					leaseEpoch: epoch1,
					expectedContextGeneration: 1,
					expectedCompactBoundary: "genesis",
				},
			});
			assert.equal(rBoth.preDispatchAbortReason, "turn_not_owned", "turn_not_owned MUST take priority over compact conflict");
			assert.equal(daemon.delegateAdapter.persistentPool.size, 1, "superseded lease with compact drift MUST NOT evict pool");

			// 4b. R3-Fix 2: verify checked-in warm child PID was NOT killed by SIGTERM during turn_not_owned abort!
			const rWarmAlive = await client.runDelegate({
				provider: "codex",
				prompt: "turn 2 alive",
				worktreeRoot: workDir,
				workDir,
				actorId: "actor-r2-guard",
				conversationId: r1.conversationId,
				persistedSessionWatermark: "v1|e=1|m=1",
				dispatchGuard: {
					kernelSockPath,
					turnId: "turn-2",
					leaseEpoch: epoch2,
					expectedContextGeneration: 2,
					expectedCompactBoundary: "genesis",
				},
			});
			assert.equal(rWarmAlive.exitCode, 0);
			const pid1 = (JSON.parse(r1.text.trim()) as { pid: number }).pid;
			const pidAlive = (JSON.parse(rWarmAlive.text.trim()) as { pid: number }).pid;
			assert.equal(pidAlive, pid1, "R3-Fix 2: warm child checked back in on turn_not_owned MUST stay alive and reusable");
			assert.equal(
				(await client.commitDelegateSessionWatermark({
					actorId: "actor-r2-guard",
					retentionKey: rWarmAlive.retainedSessionKey,
					runId: rWarmAlive.runId,
					watermark: "v1|e=2|m=2",
				})).updated,
				true,
			);

			// 5. Gap 3: delegate.evict_stale does NOT evict wrong watermark, DOES evict matching stale watermark
			const evictMiss = await client.evictStaleDelegateSession({
				actorId: "actor-r2-guard",
				expectedPreviousWatermark: "v1|e=999|m=999",
			});
			assert.equal(evictMiss.evicted, 0, "evict_stale must not evict non-matching watermark");
			assert.equal(daemon.delegateAdapter.persistentPool.size, 1);

			const evictHit = await client.evictStaleDelegateSession({
				actorId: "actor-r2-guard",
				expectedPreviousWatermark: "v1|e=2|m=2",
			});
			assert.equal(evictHit.evicted, 1, "evict_stale must evict matching stale watermark");
			assert.equal(daemon.delegateAdapter.persistentPool.size, 0);

			// 6. Gap 1: active lease (turn-2, epoch2) with stale context_generation=1 vs DB=2 aborts with context_compacted_conflict
			const promptsBeforeCompact = fs.readFileSync(promptLogPath, "utf8").trim().split("\n").length;
			const rCompactConflict = await client.runDelegate({
				provider: "codex",
				prompt: "turn 2 pre-compact",
				worktreeRoot: workDir,
				workDir,
				actorId: "actor-r2-guard",
				persistedSessionWatermark: "v1|e=2|m=2",
				dispatchGuard: {
					kernelSockPath,
					turnId: "turn-2",
					leaseEpoch: epoch2,
					expectedContextGeneration: 1,
					expectedCompactBoundary: "genesis",
				},
			});
			assert.equal(rCompactConflict.preDispatchAbortReason, "context_compacted_conflict");
			assert.equal(
				fs.readFileSync(promptLogPath, "utf8").trim().split("\n").length,
				promptsBeforeCompact,
				"context_compacted_conflict MUST NOT dispatch prompt to child",
			);

			// 6b. R3-Fix 1: expired scheduler lease (even while SQLite turn_attempts is still 'running') MUST fail closed with turn_not_owned!
			const activeTurn2 = kernel.server.scheduler.getActiveTurn("actor-r2-guard");
			assert.ok(activeTurn2, "turn-2 must be active in scheduler");
			activeTurn2.expiresAt = Date.now() - 1_000;
			const rExpiredLease = await client.runDelegate({
				provider: "codex",
				prompt: "turn 2 expired",
				worktreeRoot: workDir,
				workDir,
				actorId: "actor-r2-guard",
				dispatchGuard: {
					kernelSockPath,
					turnId: "turn-2",
					leaseEpoch: epoch2,
					expectedContextGeneration: 2,
					expectedCompactBoundary: "genesis",
				},
			});
			assert.equal(rExpiredLease.preDispatchAbortReason, "turn_not_owned", "expired scheduler lease MUST abort with turn_not_owned");
			await kClient2.close();

			// 7. Gap 1: checkoutReusable fails closed ALWAYS when persistedSessionWatermark is undefined/empty
			const pool = new PersistentDelegateSessionPool();
			let sealedMissing = false;
			await pool.retain({
				key: "k-missing-wm",
				actorId: "a-missing",
				provider: "codex",
				seededHome: null,
				lastUsedAt: Date.now(),
				persistedSessionWatermark: "wm-valid",
				session: {
					get isSealed() { return sealedMissing; },
					get externalSessionId() { return "conv-m"; },
					status: () => ({ value: { state: sealedMissing ? "exited" : "idle", activeBackgroundTasks: 0 }, seq: 1 }),
					seal: async () => { sealedMissing = true; return {} as never; },
				} as never,
			});
			assert.equal(pool.checkoutReusable("k-missing-wm"), null, "omitted watermark MUST fail closed");
			assert.equal(pool.size, 0, "omitted watermark MUST evict pooled entry");
			assert.equal(sealedMissing, true, "omitted watermark MUST seal evicted entry");
		} finally {
			await kClient1.close().catch(() => {});
			await client.close();
			await daemon.close();
			await kernel.stop();
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

// --- Consolidated from r70-execd-pool-cap-and-gc.test.ts & r73-win-merge-warmpool-eviction.test.ts ---
interface PoolFakeSessionSpy {
	entry: RetainedDelegateSession;
	sealedReasons: string[];
	forwarderClosed: number;
	proxyClosed: number;
	leaseResets: number;
	homeCleaned: number;
	disposedCallbacks: number;
	releaseSeal?: () => void;
	setForwarderClosed(closed: boolean): void;
	setActiveBgTasks(count: number): void;
}

function makePoolFakeSession(params: {
	actorId: string;
	key?: string;
	provider?: string;
	worktreeRoot?: string;
	cwd?: string;
	homeDir?: string;
	lastUsedAt?: number;
	activeBackgroundTasks?: number;
	deferSeal?: boolean;
	withProxySpies?: boolean;
	useStructuredKey?: boolean;
}): PoolFakeSessionSpy {
	let sealed = false;
	let forwarderClosedFlag = false;
	let proxyClosedFlag = false;
	let activeBg = params.activeBackgroundTasks ?? 0;
	let releaseSeal: (() => void) | undefined;
	const sealGate = params.deferSeal
		? new Promise<void>((resolve) => {
				releaseSeal = resolve;
			})
		: null;

	const spy: PoolFakeSessionSpy = {
		entry: null as unknown as RetainedDelegateSession,
		sealedReasons: [],
		forwarderClosed: 0,
		proxyClosed: 0,
		leaseResets: 0,
		homeCleaned: 0,
		disposedCallbacks: 0,
		...(releaseSeal ? { releaseSeal } : {}),
		setForwarderClosed(closed: boolean) {
			forwarderClosedFlag = closed;
		},
		setActiveBgTasks(count: number) {
			activeBg = count;
		},
	};

	const fakeForwarder = params.withProxySpies
		? ({
				get isClosed() {
					return forwarderClosedFlag;
				},
				close: async () => {
					forwarderClosedFlag = true;
					spy.forwarderClosed += 1;
				},
			} as unknown as PersistentCtxProxyForwarder)
		: undefined;

	const fakeProxy = params.withProxySpies
		? ({
				get isClosed() {
					return proxyClosedFlag;
				},
				setExecutionLease: (_lease: unknown) => {
					spy.leaseResets += 1;
				},
				close: async () => {
					proxyClosedFlag = true;
					spy.proxyClosed += 1;
				},
			} as unknown as WorkerCapabilityProxy)
		: undefined;

	const seededHome = params.homeDir
		? ({
				mode: "persistent",
				homeDir: params.homeDir,
				cleanup: async () => {
					spy.homeCleaned += 1;
				},
			} as unknown as RetainedDelegateSession["seededHome"])
		: null;

	const worktreeRoot = params.worktreeRoot ?? `/tmp/wt-${params.actorId}`;
	const cwd = params.cwd ?? worktreeRoot;
	const provider = params.provider ?? "codex";
	const key =
		params.key ??
		(params.useStructuredKey
			? buildPersistentDelegateKey({
					actorId: params.actorId,
					provider,
					worktreeRoot,
					cwd,
					sandboxMode: "workspace-write",
					interactionMode: "oar",
					bin: provider,
				})
			: `key-${params.actorId}`);

	spy.entry = {
		key,
		actorId: params.actorId,
		provider,
		worktreeRoot,
		cwd,
		seededHome,
		...(fakeForwarder ? { ctxProxyForwarder: fakeForwarder } : {}),
		...(fakeProxy ? { retainedDaemonCtxProxy: fakeProxy } : {}),
		lastUsedAt: params.lastUsedAt ?? Date.now(),
		inUse: false,
		onDispose: params.withProxySpies
			? [
					() => {
						spy.disposedCallbacks += 1;
					},
				]
			: [],
		session: {
			get isSealed() {
				return sealed;
			},
			get externalSessionId() {
				return `conv-${params.actorId}`;
			},
			status: () => ({
				value: {
					state: sealed ? "exited" : "idle",
					activeBackgroundTasks: activeBg,
				},
				seq: 1,
			}),
			seal: async (opts?: { reason?: string }) => {
				if (sealGate) await sealGate;
				sealed = true;
				spy.sealedReasons.push(opts?.reason ?? "");
				return {} as never;
			},
		} as unknown as HarnessSessionKernel,
	};

	return spy;
}

describe("R70 #2: execd PersistentDelegateSessionPool cap and terminal drain release", () => {
	it("R70 #2a: resolvePersistentPoolMaxSessions supports default (8), env override, and constructor override", () => {
		assert.equal(DEFAULT_MAX_SESSIONS, 8);
		assert.equal(resolvePersistentPoolMaxSessions({}), 8);
		assert.equal(resolvePersistentPoolMaxSessions({ LEAF_EXECD_DELEGATE_POOL_MAX_SESSIONS: "12" }), 12);
		assert.equal(resolvePersistentPoolMaxSessions({ LEAF_EXECD_DELEGATE_POOL_MAX_SESSIONS: "0" }), 8);
		assert.equal(resolvePersistentPoolMaxSessions({ LEAF_EXECD_DELEGATE_POOL_MAX_SESSIONS: "invalid" }), 8);
		assert.equal(resolvePersistentPoolMaxSessions({ LEAF_EXECD_DELEGATE_POOL_MAX_SESSIONS: "12" }, 6), 6);

		const defaultPool = new PersistentDelegateSessionPool({ env: {} });
		assert.equal(defaultPool.maxSessions, 8);
		const envPool = new PersistentDelegateSessionPool({ env: { LEAF_EXECD_DELEGATE_POOL_MAX_SESSIONS: "16" } });
		assert.equal(envPool.maxSessions, 16);
		const explicitPool = new PersistentDelegateSessionPool(60_000, 4);
		assert.equal(explicitPool.maxSessions, 4);
	});

	it("R70 #2b: evicts LRU idle session on overflow and fully releases child session, UDS proxies, home, and worktree protection", async () => {
		const pool = new PersistentDelegateSessionPool({ idleTtlMs: 60_000, maxSessions: 3, env: {} });
		const s1 = makePoolFakeSession({ actorId: "w-1", homeDir: "/dev/shm/h-1", worktreeRoot: "/tmp/wt-1", withProxySpies: true });
		const s2 = makePoolFakeSession({ actorId: "w-2", homeDir: "/dev/shm/h-2", worktreeRoot: "/tmp/wt-2", withProxySpies: true });
		const s3 = makePoolFakeSession({ actorId: "w-3", homeDir: "/dev/shm/h-3", worktreeRoot: "/tmp/wt-3", withProxySpies: true });
		const s4 = makePoolFakeSession({ actorId: "w-4", homeDir: "/dev/shm/h-4", worktreeRoot: "/tmp/wt-4", withProxySpies: true });

		await pool.retain(s1.entry);
		s1.entry.lastUsedAt = 1_000;
		await pool.retain(s2.entry);
		s2.entry.lastUsedAt = 2_000;
		await pool.retain(s3.entry);
		s3.entry.lastUsedAt = 3_000;
		assert.equal(pool.size, 3);

		// Touch w-1 so w-2 becomes the least-recently-used idle session.
		s1.entry.persistedSessionWatermark = "wm-w-1";
		const checkedOut = pool.checkoutReusable(s1.entry.key, { persistedSessionWatermark: "wm-w-1" });
		assert.equal(checkedOut, s1.entry);
		pool.checkin(s1.entry);
		s1.entry.lastUsedAt = 4_000;

		// Retaining w-4 exceeds maxSessions=3 -> must evict w-2 (LRU) and dispose all resources.
		await pool.retain(s4.entry);
		assert.equal(pool.size, 3);
		assert.deepEqual(s2.sealedReasons, ["delegate_pool_evict"]);
		assert.equal(s2.forwarderClosed, 1);
		assert.equal(s2.proxyClosed, 1);
		assert.equal(s2.homeCleaned, 1);
		assert.equal(s2.disposedCallbacks, 1);

		// w-2's persistent home and worktree must no longer be pinned against GC.
		const homes = new Set(pool.getRetainedPersistentHomeDirs());
		const workDirs = new Set(pool.getRetainedWorkDirs());
		assert.equal(homes.has("/dev/shm/h-2"), false);
		assert.equal(workDirs.has("/tmp/wt-2"), false);
		assert.equal(homes.has("/dev/shm/h-1"), true);
		assert.equal(homes.has("/dev/shm/h-3"), true);
		assert.equal(homes.has("/dev/shm/h-4"), true);

		// Healthy remaining entries must not be evicted.
		assert.equal(s1.sealedReasons.length, 0);
		assert.equal(s3.sealedReasons.length, 0);
		assert.equal(s4.sealedReasons.length, 0);

		await pool.disposeAll();
	});

	it("R70 #2c: bounds 30+ worker churn under default cap (8) and never evicts inUse or active-bg sessions mid-turn", async () => {
		const defaultPool = new PersistentDelegateSessionPool({ idleTtlMs: 60_000, env: {} });
		const spies: PoolFakeSessionSpy[] = [];
		for (let i = 0; i < 40; i += 1) {
			const spy = makePoolFakeSession({ actorId: `churn-${i}`, withProxySpies: true });
			spies.push(spy);
			await defaultPool.retain(spy.entry);
		}
		assert.equal(defaultPool.size, DEFAULT_MAX_SESSIONS);
		const expectedEvicted = 40 - DEFAULT_MAX_SESSIONS;
		for (let i = 0; i < expectedEvicted; i += 1) {
			assert.deepEqual(spies[i]!.sealedReasons, ["delegate_pool_evict"], `oldest worker churn-${i} must be evicted`);
		}
		for (let i = expectedEvicted; i < 40; i += 1) {
			assert.equal(spies[i]!.sealedReasons.length, 0, `recent worker churn-${i} must remain retained`);
		}
		await defaultPool.disposeAll();

		// Protect inUse and activeBackgroundTasks > 0; evict once checked back in.
		const pool = new PersistentDelegateSessionPool({ idleTtlMs: 60_000, maxSessions: 2, env: {} });
		const inUseSpy = makePoolFakeSession({ actorId: "active-inuse", withProxySpies: true });
		const bgSpy = makePoolFakeSession({ actorId: "active-bg", activeBackgroundTasks: 1, withProxySpies: true });
		const newcomerSpy = makePoolFakeSession({ actorId: "newcomer", withProxySpies: true });

		await pool.retain(inUseSpy.entry);
		inUseSpy.entry.lastUsedAt = 100;
		await pool.retain(bgSpy.entry);
		bgSpy.entry.lastUsedAt = 200;

		inUseSpy.entry.persistedSessionWatermark = "wm-inuse";
		assert.equal(pool.checkoutReusable(inUseSpy.entry.key, { persistedSessionWatermark: "wm-inuse" }), inUseSpy.entry);
		await pool.retain(newcomerSpy.entry);
		// Neither inUse nor active-bg can be evicted mid-turn, so size is temporarily 3.
		assert.equal(pool.size, 3);
		assert.equal(inUseSpy.sealedReasons.length, 0);
		assert.equal(bgSpy.sealedReasons.length, 0);

		// Once active-bg finishes its bg task and inUse checks in, over-capacity eviction reclaims the oldest idle entry.
		bgSpy.setActiveBgTasks(0);
		bgSpy.entry.lastUsedAt = 200;
		pool.checkin(inUseSpy.entry);
		await pool.waitPendingDisposalsForActor("active-bg");
		assert.equal(pool.size, 2);
		assert.deepEqual(bgSpy.sealedReasons, ["delegate_pool_evict"]);

		await pool.disposeAll();
	});

	it("R70 #2d: prioritizes stale/closed-proxy entries over healthy LRU entries when enforcing capacity", async () => {
		const pool = new PersistentDelegateSessionPool({ idleTtlMs: 60_000, maxSessions: 2, env: {} });
		const olderHealthy = makePoolFakeSession({ actorId: "healthy-old", withProxySpies: true });
		const newerClosedProxy = makePoolFakeSession({ actorId: "stale-new", withProxySpies: true });
		const incoming = makePoolFakeSession({ actorId: "incoming", withProxySpies: true });

		await pool.retain(olderHealthy.entry);
		olderHealthy.entry.lastUsedAt = 1_000;
		await pool.retain(newerClosedProxy.entry);
		newerClosedProxy.entry.lastUsedAt = 5_000;
		newerClosedProxy.setForwarderClosed(true);

		await pool.retain(incoming.entry);
		assert.equal(pool.size, 2);
		assert.deepEqual(newerClosedProxy.sealedReasons, ["delegate_pool_evict"]);
		assert.equal(olderHealthy.sealedReasons.length, 0);

		await pool.disposeAll();
	});

	it("R70 #2e: terminal delegate.cancel and actor.kill close late-retained sessions after drain and evict persistent homes, while non-terminal ctx_post_end_cutoff stays non-destructive", async () => {
		const root = makeTmpDir("leaf-r70-terminal-");
		const env: NodeJS.ProcessEnv = { LEAF_DELEGATE_HOMES_DIR: root };
		const pool = new PersistentDelegateSessionPool({ idleTtlMs: 60_000, maxSessions: 8, env });
		const activeDelegates = new Map<string, ActiveDelegateEntry>();
		const backgroundTasks = new BackgroundTaskRegistry({ log: () => {} });

		const makeDeps = (): DaemonToolHandlerDeps => ({
			env,
			socketPath: path.join(root, "execd.sock"),
			startedAt: Date.now(),
			admission: {} as DaemonToolHandlerDeps["admission"],
			bashAdmission: {} as DaemonToolHandlerDeps["bashAdmission"],
			backgroundTasks,
			workDirTracker: {} as DaemonToolHandlerDeps["workDirTracker"],
			inFlightControllers: new Map(),
			activeDelegates,
			delegateAdapter: {
				persistentPool: pool,
				closeSession: async (actorId: string) => pool.closeActor(actorId),
				disposeAll: async () => pool.disposeAll(),
			} as unknown as ExecdDelegateAdapterHandle,
			resolveSandboxForActor: () => ({}) as ReturnType<DaemonToolHandlerDeps["resolveSandboxForActor"]>,
			validateWorktree: () => ({ realWorktreeRoot: root, realWorkDir: root }),
			forbiddenWorktreeRoots: [],
			worktreeGcOptions: false,
			getActiveWorkDirs: () => [],
			onWorktreeGcReport: () => {},
			log: () => {},
		});

		try {
			// 1. Terminal delegate.cancel where an active delegate finishes retaining into persistentPool during drain.
			const home1 = await prepareSeededHome({
				mode: "persistent",
				persistentRootDir: root,
				slotId: "codex",
				actorId: "del-late-retain-cancel",
				trackActiveLease: true,
			});
			const spy1 = makePoolFakeSession({ actorId: "del-late-retain-cancel", withProxySpies: true });
			spy1.entry = { ...spy1.entry, seededHome: home1 };
			const ac1 = new AbortController();
			let resolveDone1!: () => void;
			const done1 = new Promise<void>((r) => {
				resolveDone1 = r;
			});
			ac1.signal.addEventListener(
				"abort",
				() => {
					setTimeout(() => {
						void pool.retain(spy1.entry).then(() => {
							activeDelegates.delete("run-late-1");
							resolveDone1();
						});
					}, 20);
				},
				{ once: true },
			);
			activeDelegates.set("run-late-1", {
				actorId: "del-late-retain-cancel",
				controller: ac1,
				done: done1,
				evictHomeOnExit: false,
			} as unknown as ActiveDelegateEntry);

			const res1 = await cancelDaemonDelegateOrActor(makeDeps(), {
				runId: "run-late-1",
				actorId: "del-late-retain-cancel",
				reason: "ctx_post_end_cutoff",
				terminal: true,
			});
			assert.equal(res1.cancelled, true);
			assert.equal(pool.size, 0, "post-drain closeSession must close late-retained session on terminal cancel");
			assert.deepEqual(spy1.sealedReasons, ["delegate_pool_evict"]);
			assert.equal(fs.existsSync(home1.homeDir), false, "persistent home must be evicted once post-drain session is closed");

			// 2. killDaemonActor with the same late-retain race during drain.
			const home2 = await prepareSeededHome({
				mode: "persistent",
				persistentRootDir: root,
				slotId: "codex",
				actorId: "del-late-retain-kill",
				trackActiveLease: true,
			});
			const spy2 = makePoolFakeSession({ actorId: "del-late-retain-kill", withProxySpies: true });
			spy2.entry = { ...spy2.entry, seededHome: home2 };
			const ac2 = new AbortController();
			let resolveDone2!: () => void;
			const done2 = new Promise<void>((r) => {
				resolveDone2 = r;
			});
			ac2.signal.addEventListener(
				"abort",
				() => {
					setTimeout(() => {
						void pool.retain(spy2.entry).then(() => {
							activeDelegates.delete("run-late-2");
							resolveDone2();
						});
					}, 20);
				},
				{ once: true },
			);
			activeDelegates.set("run-late-2", {
				actorId: "del-late-retain-kill",
				controller: ac2,
				done: done2,
				evictHomeOnExit: false,
			} as unknown as ActiveDelegateEntry);

			const killRes = await killDaemonActor(makeDeps(), "del-late-retain-kill", "actor.kill");
			assert.equal(killRes.cancelled, true);
			assert.equal(pool.size, 0, "post-drain closeSession must close late-retained session on actor.kill");
			assert.deepEqual(spy2.sealedReasons, ["delegate_pool_evict"]);
			assert.equal(fs.existsSync(home2.homeDir), false, "persistent home must be evicted on actor.kill");

			// 3. Non-terminal ctx_post_end_cutoff preserves warm session and persistent home.
			const home3 = await prepareSeededHome({
				mode: "persistent",
				persistentRootDir: root,
				slotId: "agy",
				actorId: "del-clean-post-end",
				trackActiveLease: true,
			});
			const spy3 = makePoolFakeSession({ actorId: "del-clean-post-end", withProxySpies: true });
			spy3.entry = { ...spy3.entry, seededHome: home3 };
			await pool.retain(spy3.entry);
			const res3 = await cancelDaemonDelegateOrActor(makeDeps(), {
				actorId: "del-clean-post-end",
				reason: "ctx_post_end_cutoff",
			});
			assert.equal(res3.cancelled, false);
			assert.equal(pool.size, 1, "non-terminal ctx_post_end_cutoff must keep pooled session warm");
			assert.equal(fs.existsSync(home3.homeDir), true, "non-terminal ctx_post_end_cutoff must keep persistent home");
		} finally {
			await pool.disposeAll();
			await fsp.rm(root, { recursive: true, force: true });
		}
	});
});

describe("R73 #4: Windows worktree cleanup / warm-pool cwd handle release & half-deleted worktree eviction", () => {
	it("evictForWorkDir detaches matching idle sessions (including nested cwds), marks inUse for release, awaits in-flight disposals, and matches Windows paths case-insensitively", async () => {
		const tmp = makeTmpDir("leaf-r73-evict-wd-");
		const wtTarget = path.join(tmp, "wt-a");
		const wtSub = path.join(wtTarget, "packages", "sub");
		const wtSibling = path.join(tmp, "wt-a-sibling");
		await fsp.mkdir(wtSub, { recursive: true });
		await fsp.mkdir(wtSibling, { recursive: true });

		const pool = new PersistentDelegateSessionPool({ idleTtlMs: 300_000, maxSessions: 8 });
		try {
			const idleRoot = makePoolFakeSession({ actorId: "w-root", worktreeRoot: wtTarget, useStructuredKey: true });
			const idleNested = makePoolFakeSession({ actorId: "w-sub", worktreeRoot: wtTarget, cwd: wtSub, useStructuredKey: true });
			const inUseMatch = makePoolFakeSession({ actorId: "w-busy", worktreeRoot: wtTarget, useStructuredKey: true });
			const sibling = makePoolFakeSession({ actorId: "w-sibling", worktreeRoot: wtSibling, useStructuredKey: true });

			await pool.retain(idleRoot.entry);
			await pool.retain(idleNested.entry);
			await pool.retain(inUseMatch.entry);
			await pool.retain(sibling.entry);

			inUseMatch.entry.persistedSessionWatermark = "wm-busy";
			const checkedOut = pool.checkoutReusable(inUseMatch.entry.key, { persistedSessionWatermark: "wm-busy" });
			assert.ok(checkedOut);

			const res = await pool.evictForWorkDir(wtTarget);
			assert.deepEqual(res, { evictedImmediate: 2, markedInUse: 1, total: 3 });
			assert.deepEqual(idleRoot.sealedReasons, ["delegate_pool_evict"]);
			assert.deepEqual(idleNested.sealedReasons, ["delegate_pool_evict"]);
			assert.equal(inUseMatch.sealedReasons.length, 0, "inUse session must not be sealed mid-turn");
			assert.equal(inUseMatch.entry.evictOnRelease, true);
			assert.equal(sibling.sealedReasons.length, 0, "sibling prefix worktree must never be evicted");
			assert.equal(pool.size, 2);

			// Checking in the inUse session immediately disposes it.
			pool.checkin(checkedOut);
			await pool.waitPendingDisposalsForActor("w-busy");
			assert.deepEqual(inUseMatch.sealedReasons, ["delegate_pool_evict"]);
			assert.equal(pool.size, 1);

			// In-flight disposal barrier: evictForWorkDir must wait for an already-started disposal of the same dir.
			const slowDispose = makePoolFakeSession({ actorId: "w-slow", worktreeRoot: wtTarget, deferSeal: true, useStructuredKey: true });
			await pool.retain(slowDispose.entry);
			const releasePromise = pool.releaseKey(slowDispose.entry.key, slowDispose.entry);
			let evictSettled = false;
			const waitEvict = pool.evictForWorkDir(wtTarget).then((r) => {
				evictSettled = true;
				return r;
			});
			await new Promise((r) => setTimeout(r, 25));
			assert.equal(evictSettled, false, "evictForWorkDir must await already in-flight disposal for the same workDir");
			slowDispose.releaseSeal?.();
			await Promise.all([releasePromise, waitEvict]);
			assert.equal(evictSettled, true);
			assert.deepEqual(slowDispose.sealedReasons, ["delegate_pool_evict"]);
		} finally {
			await pool.disposeAll();
			await fsp.rm(tmp, { recursive: true, force: true });
		}

		// Windows path semantics: case-insensitivity, slash normalization, and \\?\ extended prefix.
		const winPool = new PersistentDelegateSessionPool({ idleTtlMs: 300_000, maxSessions: 8, platform: "win32" });
		try {
			const winExact = makePoolFakeSession({
				actorId: "win-1",
				worktreeRoot: "C:\\Users\\Dev\\xwt\\Repo\\w1",
				useStructuredKey: true,
			});
			const winNested = makePoolFakeSession({
				actorId: "win-2",
				worktreeRoot: "c:/users/dev/xwt/repo/w1",
				cwd: "c:/users/dev/xwt/repo/w1/packages/execd",
				useStructuredKey: true,
			});
			const winSibling = makePoolFakeSession({
				actorId: "win-3",
				worktreeRoot: "C:\\Users\\Dev\\xwt\\Repo\\w10",
				useStructuredKey: true,
			});
			await winPool.retain(winExact.entry);
			await winPool.retain(winNested.entry);
			await winPool.retain(winSibling.entry);

			const winRes = await winPool.evictForWorkDir("\\\\?\\C:\\Users\\Dev\\xwt\\Repo\\W1");
			assert.deepEqual(winRes, { evictedImmediate: 2, markedInUse: 0, total: 2 });
			assert.deepEqual(winExact.sealedReasons, ["delegate_pool_evict"]);
			assert.deepEqual(winNested.sealedReasons, ["delegate_pool_evict"]);
			assert.equal(winSibling.sealedReasons.length, 0);
			assert.equal(winPool.size, 1);
		} finally {
			await winPool.disposeAll();
		}
	});

	it("hasDeletedWorkDir detects a half-deleted git worktree shell (top-level dir still exists, .git removed) during sweepIdle and checkoutReusable", async () => {
		const tmp = makeTmpDir("leaf-r73-half-del-");
		const wtSweep = path.join(tmp, "wt-sweep");
		const wtCheckout = path.join(tmp, "wt-checkout");
		await fsp.mkdir(wtSweep, { recursive: true });
		await fsp.mkdir(wtCheckout, { recursive: true });
		await fsp.writeFile(path.join(wtSweep, ".git"), "gitdir: /fake/repo/.git/worktrees/wt-sweep\n");
		await fsp.writeFile(path.join(wtCheckout, ".git"), "gitdir: /fake/repo/.git/worktrees/wt-checkout\n");

		const evictedOrphans: string[] = [];
		const pool = new PersistentDelegateSessionPool({
			idleTtlMs: 300_000,
			maxSessions: 8,
			onOrphanWorkDirEvict: (entry) => {
				evictedOrphans.push(entry.actorId);
			},
		});
		try {
			const s1 = makePoolFakeSession({ actorId: "w-sweep", worktreeRoot: wtSweep, useStructuredKey: true });
			const s2 = makePoolFakeSession({ actorId: "w-checkout", worktreeRoot: wtCheckout, useStructuredKey: true });
			await pool.retain(s1.entry);
			await pool.retain(s2.entry);

			// Simulate Windows EPERM in-place drain: `.git` is deleted, but top-level dir remains on disk.
			await fsp.unlink(path.join(wtSweep, ".git"));
			assert.equal(fs.existsSync(wtSweep), true, "top-level dir still exists as locked shell");

			const swept = await pool.sweepIdle();
			assert.equal(swept, 1, "sweepIdle must evict session whose worktree .git marker vanished");
			assert.deepEqual(s1.sealedReasons, ["delegate_pool_evict"]);
			assert.deepEqual(evictedOrphans, ["w-sweep"]);
			assert.equal(pool.size, 1);

			await fsp.unlink(path.join(wtCheckout, ".git"));
			const reused = pool.checkoutReusable(s2.entry.key);
			assert.equal(reused, null, "checkoutReusable must reject half-deleted worktree shell");
			await pool.waitPendingDisposalsForActor("w-checkout");
			assert.deepEqual(s2.sealedReasons, ["delegate_pool_evict"]);
			assert.deepEqual(evictedOrphans, ["w-sweep", "w-checkout"]);
			assert.equal(pool.size, 0);
		} finally {
			await pool.disposeAll();
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("cancelDaemonDelegateOrActor with ctx_post_end_cutoff releases pooled warm sessions after drain on win32 while preserving persistent home and background tasks", async () => {
		const root = makeTmpDir("leaf-r73-cutoff-win-");
		const env: NodeJS.ProcessEnv = { LEAF_DELEGATE_HOMES_DIR: root };
		const pool = new PersistentDelegateSessionPool({ idleTtlMs: 300_000, maxSessions: 8, env });
		const activeDelegates = new Map<string, ActiveDelegateEntry>();
		const backgroundTasks = new BackgroundTaskRegistry({ log: () => {} });

		const makeDeps = (platform: NodeJS.Platform): DaemonToolHandlerDeps => ({
			env,
			platform,
			socketPath: path.join(root, "execd.sock"),
			startedAt: Date.now(),
			admission: {} as DaemonToolHandlerDeps["admission"],
			bashAdmission: {} as DaemonToolHandlerDeps["bashAdmission"],
			backgroundTasks,
			workDirTracker: {} as DaemonToolHandlerDeps["workDirTracker"],
			inFlightControllers: new Map(),
			activeDelegates,
			delegateAdapter: {
				persistentPool: pool,
				closeSession: async (actorId: string) => pool.closeActor(actorId),
				evictWorkDir: async (wd: string) => pool.evictForWorkDir(wd),
				dispose: async () => pool.disposeAll(),
			} as unknown as ExecdDelegateAdapterHandle,
			resolveSandboxForActor: () => ({}) as ReturnType<DaemonToolHandlerDeps["resolveSandboxForActor"]>,
			validateWorktree: () => ({ realWorktreeRoot: root, realWorkDir: root }),
			forbiddenWorktreeRoots: [],
			worktreeGcOptions: false,
			getActiveWorkDirs: () => [],
			onWorktreeGcReport: () => {},
			log: () => {},
		});

		try {
			const winHome = await prepareSeededHome({
				mode: "persistent",
				persistentRootDir: root,
				slotId: "codex",
				actorId: "w-win-cutoff",
				trackActiveLease: true,
			});
			const winSpy = makePoolFakeSession({ actorId: "w-win-cutoff", worktreeRoot: root, useStructuredKey: true });
			winSpy.entry = { ...winSpy.entry, seededHome: winHome };

			const ac = new AbortController();
			let resolveDone!: () => void;
			const done = new Promise<void>((r) => {
				resolveDone = r;
			});
			ac.signal.addEventListener(
				"abort",
				() => {
					setTimeout(() => {
						void pool.retain(winSpy.entry).then(() => {
							activeDelegates.delete("run-win-cutoff");
							resolveDone();
						});
					}, 15);
				},
				{ once: true },
			);
			activeDelegates.set("run-win-cutoff", {
				actorId: "w-win-cutoff",
				controller: ac,
				done,
				evictHomeOnExit: false,
			} as unknown as ActiveDelegateEntry);

			const winRes = await cancelDaemonDelegateOrActor(makeDeps("win32"), {
				runId: "run-win-cutoff",
				actorId: "w-win-cutoff",
				reason: "ctx_post_end_cutoff",
			});
			assert.equal(winRes.cancelled, true);
			assert.equal(pool.size, 0, "win32 ctx_post_end_cutoff must close warm pooled session after drain");
			assert.deepEqual(winSpy.sealedReasons, ["delegate_pool_evict"]);
			assert.equal(fs.existsSync(winHome.homeDir), true, "win32 ctx_post_end_cutoff must keep persistent home");

			// Linux keeps the warm session intact.
			const linuxSpy = makePoolFakeSession({ actorId: "w-linux-cutoff", worktreeRoot: root, useStructuredKey: true });
			await pool.retain(linuxSpy.entry);
			const linuxRes = await cancelDaemonDelegateOrActor(makeDeps("linux"), {
				actorId: "w-linux-cutoff",
				reason: "ctx_post_end_cutoff",
			});
			assert.equal(linuxRes.cancelled, false);
			assert.equal(pool.size, 1, "linux ctx_post_end_cutoff must preserve warm session");
		} finally {
			await pool.disposeAll();
			await fsp.rm(root, { recursive: true, force: true });
		}
	});

	it("ExecdDaemon delegate.evict_worktree, GitWorktreeDriver.cleanup, and worktree.archive_remove release warm pool cwd handles before removal", async (t) => {
		const tmp = makeTmpDir("leaf-r73-daemon-wt-");
		const repoDir = path.join(tmp, "repo");
		const baseDir = path.join(tmp, ".leaf-worktrees");
		const sockPath = path.join(tmp, "execd.sock");
		initGitRepoSync(repoDir);

		const daemon = createTestExecdDaemon({
			socketPath: sockPath,
			authToken: "r73-secret",
			worktreeGc: false,
			env: { ...process.env, LEAF_WORKTREE_BASE_DIR: baseDir },
			log: () => {},
		}, t);
		const client = new ExecdClient({
			socketPath: sockPath,
			authToken: "r73-secret",
			defaultTimeoutMs: 10_000,
		});
		t.after(async () => {
			await client.close().catch(() => {});
		});

		try {
			await daemon.start();
			const driver = createWorktreeDriver("git", baseDir);

			// 1. Direct RPC: client.evictWorktree
			const wt1 = await driver.create({ sourceDir: repoDir, id: "w-rpc", branch: "leaf/w-rpc" });
			const spy1 = makePoolFakeSession({ actorId: "w-rpc", worktreeRoot: wt1.worktreeDir, useStructuredKey: true });
			await daemon.delegateAdapter.persistentPool.retain(spy1.entry);
			assert.equal(daemon.delegateAdapter.persistentPool.size, 1);
			assert.ok(daemon.getActiveWorkDirs().includes(wt1.worktreeDir));

			const evictRes = await client.evictWorktree(wt1.worktreeDir);
			assert.equal(evictRes.evictedImmediate, 1);
			assert.equal(evictRes.markedInUse, 0);
			assert.deepEqual(spy1.sealedReasons, ["delegate_pool_evict"]);
			assert.equal(daemon.delegateAdapter.persistentPool.size, 0);
			assert.equal(daemon.getActiveWorkDirs().includes(wt1.worktreeDir), false);
			await driver.cleanup(wt1, { deleteBranch: true, skipExecdSessionEvict: true });
			assert.equal(fs.existsSync(wt1.worktreeDir), false);

			// 2. GitWorktreeDriver.cleanup automatically notifies execd via LEAF_EXECD_SOCK before deleting
			const wt2 = await driver.create({ sourceDir: repoDir, id: "w-driver", branch: "leaf/w-driver" });
			const spy2 = makePoolFakeSession({ actorId: "w-driver", worktreeRoot: wt2.worktreeDir, useStructuredKey: true });
			await daemon.delegateAdapter.persistentPool.retain(spy2.entry);
			assert.equal(daemon.delegateAdapter.persistentPool.size, 1);

			await driver.cleanup(wt2, {
				deleteBranch: true,
				execdEnv: { LEAF_EXECD_SOCK: sockPath, LEAF_EXECD_AUTH_TOKEN: "r73-secret" },
			});
			assert.deepEqual(spy2.sealedReasons, ["delegate_pool_evict"]);
			assert.equal(daemon.delegateAdapter.persistentPool.size, 0);
			assert.equal(fs.existsSync(wt2.worktreeDir), false);

			// 3. worktree.archive_remove evicts idle warm sessions first instead of failing with WORKTREE_ACTIVE
			const wt3 = await driver.create({ sourceDir: repoDir, id: "w-archive", branch: "leaf/w-archive" });
			const spy3 = makePoolFakeSession({ actorId: "w-archive", worktreeRoot: wt3.worktreeDir, useStructuredKey: true });
			await daemon.delegateAdapter.persistentPool.retain(spy3.entry);
			assert.equal(daemon.delegateAdapter.persistentPool.size, 1);

			const archiveRes = await client.archiveAndRemoveWorktree({
				actorId: "w-archive",
				worktreePath: wt3.worktreeDir,
				reason: "actor_closed",
			});
			assert.equal(archiveRes.removed, true);
			assert.deepEqual(spy3.sealedReasons, ["delegate_pool_evict"]);
			assert.equal(daemon.delegateAdapter.persistentPool.size, 0);
			assert.equal(fs.existsSync(wt3.worktreeDir), false);

			// 4. worktree.archive_remove STILL fails closed with WORKTREE_ACTIVE when a session is actively inUse
			const wt4 = await driver.create({ sourceDir: repoDir, id: "w-inuse", branch: "leaf/w-inuse" });
			const spy4 = makePoolFakeSession({ actorId: "w-inuse", worktreeRoot: wt4.worktreeDir, useStructuredKey: true });
			await daemon.delegateAdapter.persistentPool.retain(spy4.entry);
			spy4.entry.persistedSessionWatermark = "wm-inuse-4";
			const checkedOut4 = daemon.delegateAdapter.persistentPool.checkoutReusable(spy4.entry.key, {
				persistedSessionWatermark: "wm-inuse-4",
			});
			assert.ok(checkedOut4);
			try {
				await assert.rejects(
					() =>
						client.archiveAndRemoveWorktree({
							actorId: "w-inuse",
							worktreePath: wt4.worktreeDir,
							reason: "actor_closed",
						}),
					(err: unknown) => err instanceof ExecdClientError && err.code === "WORKTREE_ACTIVE",
				);
				assert.equal(fs.existsSync(wt4.worktreeDir), true);
			} finally {
				daemon.delegateAdapter.persistentPool.checkin(checkedOut4);
				await daemon.delegateAdapter.persistentPool.waitPendingDisposalsForActor("w-inuse");
			}
			await driver.cleanup(wt4, { deleteBranch: true, skipExecdSessionEvict: true });
		} finally {
			await client.close().catch(() => {});
			await daemon.close().catch(() => {});
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	// --- Consolidated from p0-wave3-execd-hotfixes.test.ts ---
	it("Bug 3: PersistentDelegateSessionPool.closeActor defers disposal of in-use entries until turn finishes (no mid-turn home/proxy destruction)", async () => {
		const pool = new PersistentDelegateSessionPool();
		const key = buildPersistentDelegateKey({
			actorId: "actor-race",
			provider: "codex",
			worktreeRoot: "/wt",
			sandboxMode: "workspace_write",
			interactionMode: "default",
			bin: "codex",
		});
		let sealed = 0;
		let homeCleaned = 0;
		let proxyClosed = 0;
		let forwarderClosed = 0;
		let onDisposeCalls = 0;
		let currentLease: unknown = { turnId: "t1", leaseEpoch: 1 };
		const entry: RetainedDelegateSession = {
			key,
			actorId: "actor-race",
			provider: "codex",
			lastUsedAt: Date.now(),
			session: {
				get isSealed() { return sealed > 0; },
				status: () => ({ value: { state: sealed > 0 ? "exited" : "idle", activeBackgroundTasks: 0 }, seq: 1 }),
				seal: async () => { sealed += 1; return {} as never; },
			} as never,
			seededHome: {
				seededFiles: 0,
				homeDir: "/tmp/fake-home",
				mode: "persistent",
				env: {},
				attachProcess: () => {},
				cleanup: async () => { homeCleaned += 1; },
			},
			ctxProxyForwarder: {
				isClosed: false,
				close: async () => { forwarderClosed += 1; },
			} as never,
			retainedDaemonCtxProxy: {
				isClosed: false,
				setExecutionLease: (l: unknown) => { currentLease = l; },
				close: async () => { proxyClosed += 1; },
			} as never,
			onDispose: [() => { onDisposeCalls += 1; }],
		};

		entry.persistedSessionWatermark = "wm-race";
		await pool.retain(entry);
		const checkedOut = pool.checkoutReusable(key, { persistedSessionWatermark: "wm-race" });
		assert.equal(checkedOut, entry);
		assert.equal(entry.inUse, true);

		// Concurrent closeActor while entry is inUse MUST NOT destroy seededHome/proxy/forwarder/session mid-turn!
		const closedCount = await pool.closeActor("actor-race");
		assert.equal(closedCount, 1);
		assert.equal(pool.size, 0, "evicted key must no longer be reusable");
		assert.equal(currentLease, null, "execution lease should be revoked fail-closed immediately");
		assert.equal(sealed, 0, "must NOT seal session while inUse");
		assert.equal(homeCleaned, 0, "must NOT clean seededHome while inUse");
		assert.equal(proxyClosed, 0, "must NOT close retainedDaemonCtxProxy while inUse");
		assert.equal(forwarderClosed, 0, "must NOT close ctxProxyForwarder while inUse");
		assert.equal(onDisposeCalls, 0, "must NOT run onDispose while inUse");

		// Once turn completes and attempts retain(), deferred eviction disposes entry cleanly exactly once.
		await pool.retain(entry);
		assert.equal(pool.size, 0, "evicted entry must NOT re-enter pool");
		assert.equal(sealed, 1);
		assert.equal(homeCleaned, 1);
		assert.equal(proxyClosed, 1);
		assert.equal(forwarderClosed, 1);
		assert.equal(onDisposeCalls, 1);
	});
});

describe("deterministic PSI injection & clean admission waiter cancellation on daemon.close / abort", () => {
	it("daemon.close() immediately cancels pending PSI-gated delegate admission waiters without draining 5s or leaking timers", async (t) => {
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i5416-close-psi-"));
		const wtDir = path.join(tmpDir, "wt");
		await fsp.mkdir(wtDir, { recursive: true });
		const fakeBin = writeFakePersistentCodex(tmpDir, "fake-codex-i5416.mjs");
		const sockPath = path.join(tmpDir, "execd.sock");
		// The first delegate may make progress under CPU pressure alone.
		// Full memory pressure keeps it queued until shutdown cancels it.
		const saturatedPsi = {
			cpu: { some: { avg10: 95.0, avg60: 92.0, avg300: 88.0, total: 10_000 } },
			memory: {
				some: { avg10: 50, avg60: 50, avg300: 50, total: 10_000 },
				full: { avg10: 30, avg60: 30, avg300: 30, total: 5_000 },
			},
			ts: Date.now(),
		};

		const daemon = createExecdDaemon({
			socketPath: sockPath,
			sandboxMode: "local",
			worktreeGc: false,
			shutdownDrainTimeoutMs: 5_000,
			admissionOptions: {
				...IDLE_PSI_PATHS,
				platform: "linux",
				cgroupRoot: null,
				pollIntervalMs: 200,
				stateFilePath: path.join(tmpDir, "cgroups.json"),
				readPsi: () => saturatedPsi,
			},
			env: {
				PATH: process.env.PATH,
				HOME: tmpDir,
				LEAF_DELEGATE_CODEX_BIN: fakeBin,
				LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmpDir, "homes"),
			},
			log: () => {},
		});
		const client = createExecdClient({ socketPath: sockPath });
		t.after(async () => {
			await client.close().catch(() => {});
			await daemon.close("test_after").catch(() => {});
			await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		});

		await daemon.start();
		const runSettled = client
			.runDelegate({
				provider: "codex",
				prompt: "blocked-by-psi",
				worktreeRoot: wtDir,
				workDir: wtDir,
				actorId: "actor-i5416",
				model: "gpt-5",
			})
			.then(
				() => ({ ok: true as const }),
				(err: unknown) => ({ ok: false as const, err }),
			);

		const deadline = Date.now() + 2_000;
		while (daemon.admission.status().queuedCount < 1 && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 10));
		}
		assert.equal(daemon.admission.status().queuedCount, 1, "delegate.run must queue under full memory pressure");

		const closeStartedAt = Date.now();
		await daemon.close("test_shutdown");
		const closeElapsedMs = Date.now() - closeStartedAt;
		assert.ok(
			closeElapsedMs < 1_500,
			`daemon.close() must cancel queued admission waiters immediately without hitting 5000ms drain timeout (took ${closeElapsedMs}ms)`,
		);
		assert.equal(daemon.admission.status().queuedCount, 0);
		assert.equal(daemon.admission.status().activeCount, 0);
		const outcome = await runSettled;
		assert.equal(outcome.ok, false);
		assert.match(String(outcome.err), /Admission aborted|closed/i);
		await client.close();
	});

	it("AdmissionController.acquire rejects cleanly without orphaning a waiter when signal aborts or close() runs during async readPsi()", async () => {
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-i5416-race-"));
		try {
			const saturatedSnapshot = {
				cpu: { some: { avg10: 92.5, avg60: 90.0, avg300: 85.0, total: 1_000 } },
				memory: {
					some: { avg10: 0, avg60: 0, avg300: 0, total: 0 },
					full: { avg10: 0, avg60: 0, avg300: 0, total: 0 },
				},
				ts: Date.now(),
			};

			// Case A: AbortSignal aborts while checkPsiOk's readPsi() is mid-flight
			let psiCallsA = 0;
			let notifySecondReadA!: () => void;
			let releaseCheckPsiA!: () => void;
			const secondReadReachedA = new Promise<void>((r) => {
				notifySecondReadA = r;
			});
			const admA = createAdmissionController({
				platform: "linux",
				cgroupRoot: null,
				stateFilePath: path.join(tmpDir, "cgroups-a.json"),
				readPsi: async () => {
					psiCallsA += 1;
					if (psiCallsA === 1) return saturatedSnapshot;
					notifySecondReadA();
					await new Promise<void>((r) => {
						releaseCheckPsiA = r;
					});
					return saturatedSnapshot;
				},
			});
			await admA.init();
			const ac = new AbortController();
			const acqA = admA.acquire("call-abort-mid-psi", { signal: ac.signal });
			await secondReadReachedA;
			ac.abort("mid_psi_abort");
			releaseCheckPsiA();
			await assert.rejects(() => acqA, /Admission aborted/);
			assert.equal(admA.status().queuedCount, 0, "aborted in-flight checkPsiOk must never enqueue an orphaned waiter");
			assert.equal(admA.status().activeCount, 0);
			await admA.close();

			// Case B: close() runs while checkPsiOk's readPsi() is mid-flight (no AbortSignal provided)
			let psiCallsB = 0;
			let notifySecondReadB!: () => void;
			let releaseCheckPsiB!: () => void;
			const secondReadReachedB = new Promise<void>((r) => {
				notifySecondReadB = r;
			});
			const admB = createAdmissionController({
				platform: "linux",
				cgroupRoot: null,
				stateFilePath: path.join(tmpDir, "cgroups-b.json"),
				readPsi: async () => {
					psiCallsB += 1;
					if (psiCallsB === 1) return saturatedSnapshot;
					notifySecondReadB();
					await new Promise<void>((r) => {
						releaseCheckPsiB = r;
					});
					return saturatedSnapshot;
				},
			});
			await admB.init();
			const acqB = admB.acquire("call-close-mid-psi");
			await secondReadReachedB;
			const closeB = admB.close();
			releaseCheckPsiB();
			await assert.rejects(() => acqB, /AdmissionController closed/);
			await closeB;
			assert.equal(admB.status().queuedCount, 0, "closed controller must never enqueue a waiter after close()");
			assert.equal(admB.status().activeCount, 0);
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});
});
