import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import { createEngineHaltAlertHandler } from '../../cli/src/runner-daemon.ts';
import { createExecdClient, type SandboxDriver, type SandboxExecRequest } from '../../execd/src/index.ts';
import { prepareWorkerProxySandboxPolicy } from '../../execd/src/capability/worker-proxy-policy.ts';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  type KernelNotify,
} from '../../kernel/src/index.ts';
import {
  runTurnLoop,
  type DelegateExecutionRequest,
  type DelegateExecutor,
  type EngineHaltAlertEvent,
} from '../src/index.ts';
import { createTestExecdDaemon } from './helpers/execd.ts';
import { makeIsolatedEnv, withTmpDir } from './helpers/tmp.ts';

async function createTestHarness(prefix: string) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(tmp, 'state.db');
  const tracesDir = path.join(tmp, 'traces');
  const sock = path.join(tmp, 'kernel.sock');
  const db = openKernelDb(dbPath);
  const kernel = new KernelServer(db, { socketPath: sock, tracesDir });
  await kernel.start();
  const kc = new KernelClient(sock);
  await kc.connect();

  await kc.request({
    op: 'actor.upsert',
    actor: { id: 'root', kind: 'root', name: 'root', model: 'google/gemini-2.5-pro', status: 'idle' },
  });
  await kc.request({
    op: 'issue.create',
    issue: { id: 'I9001', num: 9001, title: 'Delegate runner wiring test', status: 'doing', assigneeId: 'root' },
  });

  return {
    tmp,
    dbPath,
    tracesDir,
    sock,
    db,
    kernel,
    kc,
    async cleanup() {
      await kc.close();
      await kernel.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    },
  };
}

describe('Runner delegate wiring & persisted threshold-1 circuit breaker', () => {
  it('isolates delegate and Bash admission from host pressure while keeping Linux PSI active', {
    skip: process.platform !== 'linux' ? '[PLATFORM_ONLY] Linux PSI' : false,
  }, async () => {
    await withTmpDir('leaf-runner-psi-', async (dir) => {
      const highPsi = path.join(dir, 'pressure');
      await fsp.writeFile(highPsi, 'some avg10=99.00 avg60=90.00 avg300=80.00 total=100\n');
      const daemon = createTestExecdDaemon({
        socketPath: path.join(dir, 'execd.sock'),
        sandboxMode: 'local',
        env: makeIsolatedEnv(dir, { LEAF_PSI_CPU_PATH: highPsi, LEAF_PSI_MEMORY_PATH: highPsi }),
      });
      try {
        for (const controller of [daemon.admission, daemon.bashAdmission]) {
          const { lastPsi } = await controller.init();
          assert.equal(lastPsi?.cpu.some.avg10, 0);
          assert.equal(lastPsi?.memory.some.avg10, 0);
          assert.equal(lastPsi?.memory.full?.avg10, 0);
        }
      } finally {
        await daemon.close();
      }
    });
  });

  for (const cli of ['kimi', 'devin'] as const) {
    it(`reports scrubbed ${cli} ACP startup stderr from the native runner`, {
      skip: process.platform === 'win32' ? '[PLATFORM_ONLY] POSIX CLI fixture' : false,
    }, async () => {
      const h = await createTestHarness('leaf-acp-exit-');
      try {
        const binDir = path.join(h.tmp, cli === 'kimi' ? '.kimi-code' : '.local', 'bin');
        await fsp.mkdir(binDir, { recursive: true });
        const bin = path.join(binDir, cli);
        await fsp.writeFile(bin, `#!/bin/sh
case "$*" in
  "acp --help") echo "Usage: ${cli} acp"; exit 0 ;;
  "--version") echo "${cli === 'kimi' ? '2.4.1' : 'devin 3000.17.16'}"; exit 0 ;;
esac
if [ -L /proc/$$/fd/3 ]; then echo "unexpected inherited fd 3" >&2; exit 1; fi
printf '%s\\n' "$PWD" "$HOME" "$*" > ./launch.txt
echo "invalid ACP option; Authorization: Bearer ${'sk-'}testsecret12345678901234567890" >&2
exit 1
`, { mode: 0o755 });
        await h.kc.request({
          op: 'actor.upsert',
          actor: { id: 'root', kind: 'root', name: 'root', model: cli, workDir: h.tmp, status: 'idle' },
        });
        await h.kc.request({
          op: 'inbox.post',
          message: { targetActorId: 'root', senderId: 'user', kind: 'message', payload: { text: 'test' } },
        });
        const summary = await runTurnLoop({
          dbPath: h.dbPath, tracesDir: h.tracesDir, socketPath: h.sock, actorId: 'root',
          sessionId: 'session', runtimeMode: cli,
          env: { PATH: binDir + path.delimiter + process.env.PATH, HOME: h.tmp },
        });
        assert.equal(summary.reason, `${cli}_cli_exit_code:1`, summary.failureDetail);
        assert.match(summary.failureDetail ?? '', /invalid ACP option/);
        assert.doesNotMatch(summary.failureDetail ?? '', /testsecret|[\r\n]/);
        const launch = await fsp.readFile(path.join(h.tmp, 'launch.txt'), 'utf8');
        const [cwd, home, args] = launch.trim().split('\n');
        assert.equal(await fsp.realpath(cwd!), await fsp.realpath(h.tmp));
        assert.equal(home, h.tmp);
        assert.equal(args, cli === 'kimi' ? 'acp' : 'acp --process-model in-process');
      } finally {
        await h.cleanup();
      }
    });
  }

  it('routes through sandboxed DelegateExecutor, persists externalSessionId + real usage, and resumes externalSessionId on turn 2', async () => {
    const h = await createTestHarness('leaf-del-wire-ok-');
    try {
      await h.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-agy-1',
          kind: 'worker',
          name: 'agy-worker-1',
          parentId: 'root',
          model: 'delegate:agy',
          workDir: h.tmp,
          budgetCents: 500,
          status: 'idle',
          issueId: 'I9001',
        },
      });
      await h.kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-agy-1',
          senderId: 'root',
          kind: 'delegate', refId: 'I9001',
          payload: { goal: 'implement feature A', workDir: h.tmp },
        },
      });

      const receivedRequests: DelegateExecutionRequest[] = [];
      const executor: DelegateExecutor = {
        async runDelegate(req) {
          receivedRequests.push(req);
          return {
            exitCode: 0,
            durationMs: 120,
            text: 'feature A implemented cleanly',
            externalSessionId: 'conv-agy-9988',
            usage: {
              inputTokens: 1200,
              outputTokens: 350,
              cacheReadTokens: 800,
              cacheWriteTokens: 100,
              costCents: 7,
            },
          };
        },
      };

      const summary1 = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sock,
        actorId: 'w-agy-1',
        sessionId: 'sess-1',
        delegateExecutor: executor,
      });

      assert.equal(summary1.status, 'completed');
      assert.equal(summary1.externalSessionId, 'conv-agy-9988');
      assert.deepEqual(summary1.usage, {
        inputTokens: 1200,
        outputTokens: 350,
        cacheReadTokens: 800,
        cacheWriteTokens: 100,
        contextTokens: 2100,
        costCents: 7,
      });
      assert.equal(receivedRequests.length, 1);
      assert.equal(receivedRequests[0]!.engine, 'delegate:agy');
      assert.equal(receivedRequests[0]!.externalSessionId, null);

      // Verify SQLite messages_meta persisted externalSessionId & usage
      const msgRow = h.db.raw
        .prepare("SELECT meta, token_count, cost_cents FROM messages_meta WHERE actor_id = 'w-agy-1' AND role = 'assistant'")
        .get() as { meta: string; token_count: number; cost_cents: number };
      const meta = JSON.parse(msgRow.meta) as Record<string, unknown>;
      assert.equal(meta.externalSessionId, 'conv-agy-9988');
      assert.equal(meta.conversationId, 'conv-agy-9988');
      assert.equal(meta.inputTokens, 1200);
      assert.equal(meta.outputTokens, 350);
      assert.equal(meta.cacheReadTokens, 800);
      assert.equal(msgRow.token_count, 350);
      assert.equal(msgRow.cost_cents, 7);

      // Turn 2 automatically passes persisted externalSessionId for resume
      await h.kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-agy-1',
          senderId: 'root',
          kind: 'delegate', refId: 'I9001',
          payload: { goal: 'follow up on feature A' },
        },
      });
      const summary2 = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sock,
        actorId: 'w-agy-1',
        sessionId: 'sess-2',
        delegateExecutor: executor,
      });
      assert.equal(summary2.status, 'completed');
      assert.equal(receivedRequests.length, 2);
      assert.equal(receivedRequests[1]!.externalSessionId, 'conv-agy-9988');
    } finally {
      await h.cleanup();
    }
  });

  it('marks non-zero delegate exit codes as failed (never silently succeeds)', async () => {
    const h = await createTestHarness('leaf-del-wire-fail-');
    try {
      await h.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-agy-fail',
          kind: 'worker',
          name: 'agy-fail',
          parentId: 'root',
          model: 'delegate:agy',
          workDir: h.tmp,
          status: 'idle',
          issueId: 'I9001',
        },
      });
      await h.kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-agy-fail',
          senderId: 'root',
          kind: 'delegate', refId: 'I9001',
          payload: { goal: 'run failing command' },
        },
      });

      const summary = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sock,
        actorId: 'w-agy-fail',
        sessionId: 'sess-fail',
        delegateExecutor: {
          async runDelegate() {
            return {
              exitCode: 2,
              text: 'partial output',
              stderr: 'syntax error in build script\nAuthorization: Bearer sk-' + 'testsecret12345678901234567890',
            };
          },
        },
      });

      assert.equal(summary.status, 'failed');
      assert.equal(summary.reason, 'delegate_exit_code:2');
      assert.match(summary.failureDetail ?? '', /syntax error in build script/);
      assert.doesNotMatch(summary.failureDetail ?? '', /testsecret|[\r\n]/);
      const msgRow = h.db.raw
        .prepare("SELECT meta FROM messages_meta WHERE actor_id = 'w-agy-fail'")
        .get() as { meta: string };
      const meta = JSON.parse(msgRow.meta) as Record<string, unknown>;
      assert.equal(meta.exitCode, 2);
      assert.equal(meta.failed, true);
    } finally {
      await h.cleanup();
    }
  });

  it('deduplicates final stdout reply when worker already called ctx post --end during the turn', async () => {
    const h = await createTestHarness('leaf-del-wire-dedup-');
    try {
      await h.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-agy-dedup',
          kind: 'worker',
          name: 'agy-dedup',
          parentId: 'root',
          model: 'delegate:agy',
          workDir: h.tmp,
          status: 'idle',
          issueId: 'I9001',
        },
      });
      await h.kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-agy-dedup',
          senderId: 'root',
          kind: 'delegate', refId: 'I9001',
          payload: { goal: 'post your own result with ctx post --end' },
        },
      });

      // Simulate worker calling `ctx post --end` mid-turn via kernel inbox.post + returning stdout
      const summary = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sock,
        actorId: 'w-agy-dedup',
        sessionId: 'sess-dedup',
        delegateExecutor: {
          async runDelegate() {
            await h.kc.request({
              op: 'inbox.post',
              message: {
                targetActorId: 'root',
                senderId: 'w-agy-dedup',
                kind: 'message',
                payload: { text: 'already sent via ctx post --end', end: true },
                readUrgency: 'now',
              },
            });
            return {
              exitCode: 0,
              text: 'redundant stdout summary that must not be double-posted',
              endedByCtxPost: true,
            };
          },
        },
      });

      assert.equal(summary.status, 'completed');
      const parentMsgs = h.db.raw
        .prepare("SELECT payload FROM inbox WHERE target_actor_id = 'root' AND sender_id = 'w-agy-dedup'")
        .all() as Array<{ payload: string }>;
      assert.equal(parentMsgs.length, 1, 'expected exactly 1 parent message (no double-post)');
      assert.match(parentMsgs[0]!.payload, /already sent via ctx post --end/);
      assert.doesNotMatch(parentMsgs[0]!.payload, /redundant stdout summary/);
    } finally {
      await h.cleanup();
    }
  });

  it('triggers threshold-1 engine.halt on account_fatal (403/ToS ban) with ZERO retries, aborts siblings, emits parent+user alerts, and blocks subsequent turns', async () => {
    const h = await createTestHarness('leaf-del-wire-fatal-');
    const siblingClient = new KernelClient(h.sock);
    await siblingClient.connect();
    try {
      for (const actor of [
        { id: 'w-agy-trip', kind: 'worker' as const, name: 'agy-trip', parentId: 'root', model: 'delegate:agy', workDir: h.tmp, status: 'idle', issueId: 'I9001' },
        { id: 'w-agy-sib', kind: 'worker' as const, name: 'agy-sib', parentId: 'root', model: 'delegate:agy', workDir: h.tmp, status: 'idle', issueId: 'I9001' },
        { id: 'w-agy-next', kind: 'worker' as const, name: 'agy-next', parentId: 'root', model: 'delegate:agy', workDir: h.tmp, status: 'idle', issueId: 'I9001' },
      ]) {
        await h.kc.request({ op: 'actor.upsert', actor });
      }

      // Sibling worker holds an active turn on delegate:agy
      const siblingNotifies: KernelNotify[] = [];
      siblingClient.onNotify((n) => siblingNotifies.push(n));
      const sibAcq = await siblingClient.request<{ ok: boolean }>({
        op: 'turn.acquire',
        actorId: 'w-agy-sib',
        turnId: 't-sib-active',
      });
      assert.equal(sibAcq.ok, true);

      await h.kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-agy-trip',
          senderId: 'root',
          kind: 'delegate', refId: 'I9001',
          payload: { goal: 'run agy task' },
        },
      });
      await h.kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-agy-next',
          senderId: 'root',
          kind: 'delegate', refId: 'I9001',
          payload: { goal: 'queued agy task' },
        },
      });

      let runCalls = 0;
      const cancelledSiblings: string[] = [];
      const alerts: EngineHaltAlertEvent[] = [];

      const executor: DelegateExecutor = {
        async runDelegate() {
          runCalls += 1;
          return {
            exitCode: 1,
            text: '',
            stderr: 'HTTP 403 PERMISSION_DENIED: account suspended for ToS violation',
            accountFatal: {
              reason: 'HTTP 403 PERMISSION_DENIED: account suspended for ToS violation',
              errorCode: 'HTTP_403_TOS_BAN',
              httpStatus: 403,
            },
          };
        },
        async cancelDelegate(actorId) {
          cancelledSiblings.push(actorId);
        },
      };

      const summary = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sock,
        actorId: 'w-agy-trip',
        sessionId: 'sess-fatal',
        delegateExecutor: executor,
        onEngineHaltAlert: (a) => alerts.push(a),
      });

      // ZERO retries: executor called strictly once
      assert.equal(runCalls, 1);
      assert.equal(summary.status, 'failed');
      assert.match(summary.reason ?? '', /account_fatal:HTTP_403_TOS_BAN/);

      // Sibling aborted via both cancelDelegate and kernel interrupt notify
      assert.deepEqual(cancelledSiblings, ['w-agy-sib']);
      await new Promise((r) => setTimeout(r, 30));
      const interruptNotifies = siblingNotifies.filter((n) => n.event === 'interrupt');
      assert.equal(interruptNotifies.length, 1);
      assert.equal(interruptNotifies[0]!.actorId, 'w-agy-sib');
      // Any additional notifies on the runner connection must only be capacity-release wakeups
      for (const n of siblingNotifies) {
        if (n.event !== 'interrupt') {
          assert.equal(n.event, 'wakeup');
          assert.equal(n.reason, 'capacity_recovered');
        }
      }

      // High-priority alerts delivered to callback, parent ('root'), and owner ('user')
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0]!.engine, 'delegate:agy');
      assert.deepEqual(alerts[0]!.siblingActorIds, ['w-agy-sib']);

      const rootAlerts = h.db.raw
        .prepare("SELECT kind, payload FROM inbox WHERE target_actor_id = 'root' AND kind = 'engine_halt_alert'")
        .all() as Array<{ kind: string; payload: string }>;
      const userAlerts = h.db.raw
        .prepare("SELECT kind, payload FROM inbox WHERE target_actor_id = 'user' AND kind = 'engine_halt_alert'")
        .all() as Array<{ kind: string; payload: string }>;
      assert.equal(rootAlerts.length, 1);
      assert.equal(userAlerts.length, 1);

      // Engine is persisted as halted_fatal in kernel
      const engStatus = await h.kc.request<{ state: string }>({
        op: 'engine.status',
        engine: 'delegate:agy',
      });
      assert.equal(engStatus.state, 'halted_fatal');

      // Subsequent turn on delegate:agy is blocked with ENGINE_HALTED_FATAL and never invokes executor
      const blockedSummary = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sock,
        actorId: 'w-agy-next',
        sessionId: 'sess-blocked',
        delegateExecutor: executor,
      });
      assert.equal(blockedSummary.status, 'blocked');
      assert.match(blockedSummary.reason ?? '', /ENGINE_HALTED_FATAL/);
      assert.equal(runCalls, 1, 'executor must never be invoked while engine is halted_fatal');
    } finally {
      await siblingClient.close();
      await h.cleanup();
    }
  });

  it('fails closed when requireSandboxedDelegate is true and no delegateExecutor is configured', async () => {
    const h = await createTestHarness('leaf-del-wire-sandbox-');
    try {
      await h.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-agy-nosandbox',
          kind: 'worker',
          name: 'agy-nosandbox',
          parentId: 'root',
          model: 'delegate:agy',
          workDir: h.tmp,
          status: 'idle',
          issueId: 'I9001',
        },
      });
      await h.kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-agy-nosandbox',
          senderId: 'root',
          kind: 'delegate', refId: 'I9001',
          payload: { goal: 'must not spawn unsandboxed' },
        },
      });

      const summary = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sock,
        actorId: 'w-agy-nosandbox',
        sessionId: 'sess-nosandbox',
        requireSandboxedDelegate: true,
      });
      assert.equal(summary.status, 'failed');
      assert.match(summary.reason ?? '', /delegate_sandbox_required/);
    } finally {
      await h.cleanup();
    }
  });

  it('works end-to-end when passing a raw ExecdClient directly into runTurnLoop({ delegateExecutor: execdClient }) with no shim', async () => {
    const h = await createTestHarness('leaf-del-raw-execd-');
    const worktree = path.join(h.tmp, 'wt');
    const execdSock = path.join(h.tmp, 'execd.sock');
    const mockCli = path.join(h.tmp, 'mock-agy-direct.mjs');
    const argsLog = path.join(h.tmp, 'args-log.jsonl');
    await fsp.mkdir(worktree, { recursive: true });
    await fsp.writeFile(
      mockCli,
      `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + "\\n");
const stdinChunks = [];
if (!process.stdin.isTTY) {
  for await (const c of process.stdin) stdinChunks.push(c);
}
const rawStdin = Buffer.concat(stdinChunks).toString("utf8").trim();
let prompt = "";
try {
  const parsed = JSON.parse(rawStdin);
  prompt = parsed?.message?.content ?? rawStdin;
} catch {
  prompt = rawStdin;
}
if (prompt.includes("TRIGGER_TOS_BAN")) {
  console.log(JSON.stringify({ type: "error", status: 403, code: "tos_violation", message: "Account suspended for Terms of Service violation" }));
  process.exit(1);
}
if (prompt.includes("SLEEP_SIBLING")) {
  const t = setInterval(() => {}, 10000);
  process.on("SIGTERM", () => { clearInterval(t); process.exit(0); });
} else {
  console.log(JSON.stringify({ type: "session", conversationId: "conv-direct-42" }));
  console.log(JSON.stringify({ type: "final_text", text: "direct-execd-ok" }));
}
`,
      { mode: 0o755 },
    );

    const daemon = createTestExecdDaemon({
      socketPath: execdSock,
      sandboxMode: 'local',
      env: { ...process.env, LEAF_DELEGATE_AGY_BIN: mockCli, LEAF_HARNESS_DRIVER: 'agy-stream-json' },
      log: () => {},
    });
    const execdClient = createExecdClient({ socketPath: execdSock });

    try {
      await daemon.start();

      await h.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-direct-1',
          kind: 'worker',
          name: 'direct-1',
          parentId: 'root',
          model: 'delegate:agy/gemini-4-neon',
          workDir: worktree,
          status: 'idle',
          issueId: 'I9001',
        },
      });
      await h.kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-direct-1', senderId: 'root', kind: 'delegate', refId: 'I9001', payload: { goal: 'turn 1' } },
      });

      // Turn 1: raw ExecdClient passed directly with zero shim
      const s1 = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sock,
        actorId: 'w-direct-1',
        sessionId: 'sess-direct-1',
        delegateExecutor: execdClient as unknown as DelegateExecutor,
        requireSandboxedDelegate: true,
      });
      assert.equal(s1.status, 'completed');
      assert.equal(s1.externalSessionId, 'conv-direct-42');
      assert.equal(s1.finalReplyText, 'direct-execd-ok');

      // Turn 2: resumes with --conversation conv-direct-42 and --model gemini-4-neon
      await h.kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-direct-1', senderId: 'root', kind: 'delegate', refId: 'I9001', payload: { goal: 'turn 2' } },
      });
      const s2 = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sock,
        actorId: 'w-direct-1',
        sessionId: 'sess-direct-2',
        delegateExecutor: execdClient as unknown as DelegateExecutor,
        requireSandboxedDelegate: true,
      });
      assert.equal(s2.status, 'completed');

      const recordedArgs = (await fsp.readFile(argsLog, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as string[]);
      assert.equal(recordedArgs.length, 2);
      assert.equal(recordedArgs[0]![recordedArgs[0]!.indexOf('--model') + 1], 'gemini-4-neon');
      const resumeFlagIdx = recordedArgs[1]!.includes('--resume')
        ? recordedArgs[1]!.indexOf('--resume')
        : recordedArgs[1]!.indexOf('--conversation');
      assert.ok(resumeFlagIdx >= 0, 'turn 2 must pass --resume (or --conversation)');
      assert.equal(recordedArgs[1]![resumeFlagIdx + 1], 'conv-direct-42');

      // Turn 3: accountFatal { statusCode, code, message } from ExecdClient is preserved & cancels sibling by actorId
      await h.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-direct-sib',
          kind: 'worker',
          name: 'direct-sib',
          parentId: 'root',
          model: 'delegate:agy',
          workDir: worktree,
          status: 'idle',
          issueId: 'I9001',
        },
      });
      await h.kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-direct-sib', senderId: 'root', kind: 'delegate', refId: 'I9001', payload: { goal: 'SLEEP_SIBLING' } },
      });
      const siblingTurn = runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sock,
        actorId: 'w-direct-sib',
        sessionId: 'sess-direct-sib',
        delegateExecutor: execdClient as unknown as DelegateExecutor,
      });
      await new Promise((r) => setTimeout(r, 100));

      await h.kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-direct-1', senderId: 'root', kind: 'delegate', refId: 'I9001', payload: { goal: 'TRIGGER_TOS_BAN' } },
      });
      const s3 = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sock,
        actorId: 'w-direct-1',
        sessionId: 'sess-direct-3',
        delegateExecutor: execdClient as unknown as DelegateExecutor,
      });
      assert.equal(s3.status, 'failed');
      assert.match(s3.reason ?? '', /account_fatal:TOS_VIOLATION:Account suspended/);

      const sibSummary = await siblingTurn;
      assert.equal(sibSummary.status, 'interrupted');
    } finally {
      await execdClient.close().catch(() => {});
      await daemon.close('test_done').catch(() => {});
      await h.cleanup();
    }
  });

  it('preserves pending inbox seqs and skips parent failure post when delegate hits HTTP 429 rate limit', async () => {
    const h = await createTestHarness('leaf-del-429-');
    try {
      await h.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-del-429',
          kind: 'worker',
          name: 'delegate-429-worker',
          parentId: 'root',
          model: 'delegate:agy',
          workDir: h.tmp,
          budgetCents: 500,
          status: 'idle',
          issueId: 'I9001',
        },
      });
      await h.kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-del-429',
          senderId: 'root',
          kind: 'delegate', refId: 'I9001',
          payload: { goal: 'must not be lost on 429', workDir: h.tmp },
        },
      });

      let calls = 0;
      const executor: DelegateExecutor = {
        async runDelegate() {
          calls += 1;
          if (calls === 1) {
            return {
              exitCode: 1,
              durationMs: 25,
              text: '',
              stderr: '',
              externalSessionId: 'conv-failed-429-do-not-persist',
              events: [{ type: 'error', message: 'HTTP 429 RESOURCE_EXHAUSTED: rate limit exceeded' }],
            };
          }
          return {
            exitCode: 0,
            durationMs: 40,
            text: 'recovered after 429',
            externalSessionId: 'conv-recovered-429',
          };
        },
      };

      const s1 = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sock,
        actorId: 'w-del-429',
        sessionId: 'sess-429-1',
        delegateExecutor: executor,
      });
      assert.equal(s1.status, 'failed');
      assert.equal(s1.reason, 'delegate_rate_limited_429:agy');
      assert.equal(s1.drainedInboxSeqs.length, 0, '429 delegate turn must not drain inbox');

      const pendingAfter429 = h.db.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'w-del-429' AND drained_at IS NULL`)
        .get() as { cnt: number };
      assert.equal(pendingAfter429.cnt, 1, 'undrained inbox item must remain queued');

      const parentMsgsAfter429 = h.db.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'root' AND sender_id = 'w-del-429'`)
        .get() as { cnt: number };
      assert.equal(parentMsgsAfter429.cnt, 0, '429 retryable turn must not emit noisy failure report to parent');

      const metaRowsAfter429 = h.db.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM messages_meta WHERE actor_id = 'w-del-429'`)
        .get() as { cnt: number };
      assert.equal(metaRowsAfter429.cnt, 0, '429 delegate retry must not pollute messages_meta or persist failed sessionId');

      const viewRowsAfter429 = h.db.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM view_entries WHERE actor_id = 'w-del-429'`)
        .get() as { cnt: number };
      assert.equal(viewRowsAfter429.cnt, 0, '429 delegate retry must not pollute view_entries');

      const traceRowsAfter429 = h.db.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM trace_index`)
        .get() as { cnt: number };
      assert.equal(traceRowsAfter429.cnt, 0, '429 delegate retry must not write or pin traces');
      assert.equal(s1.spilledTraceIds?.length ?? 0, 0, '429 delegate retry must not spill trace blobs');

      // Clear atomic headerless-429 retry quarantine so the immediate retry turn can acquire without sleeping.
      await h.kc.request({ op: 'actor.resume', actorId: 'w-del-429' });
      const s2 = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sock,
        actorId: 'w-del-429',
        sessionId: 'sess-429-2',
        delegateExecutor: executor,
      });
      assert.equal(s2.status, 'completed');
      assert.equal(s2.drainedInboxSeqs.length, 1, 'retry after 429 must drain the preserved inbox item');
    } finally {
      await h.cleanup();
    }
  });

  it('retries once without --conversation and injects continuity recovery when ephemeralHome wipes agy conversation state on turn 2', async () => {
    const h = await createTestHarness('leaf-del-eph-resume-');
    const worktree = path.join(h.tmp, 'wt');
    const execdSock = path.join(h.tmp, 'execd.sock');
    const mockCli = path.join(h.tmp, 'mock-agy-ephemeral.mjs');
    const callLog = path.join(h.tmp, 'calls.jsonl');
    await fsp.mkdir(worktree, { recursive: true });

    // Mock real agy 1.5.25 behavior: saves conversation under $HOME/.gemini/antigravity-cli/conversations/<id>.json.
    // Because execd deletes ephemeral HOME after turn 1, turn 2 with --conversation <oldId> fails with exit 1 & "conversation \"<id>\" not found".
    await fsp.writeFile(
      mockCli,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const stdinChunks = [];
if (!process.stdin.isTTY) {
  for await (const c of process.stdin) stdinChunks.push(c);
}
const rawStdin = Buffer.concat(stdinChunks).toString("utf8").trim();
let prompt = rawStdin;
try {
  const parsed = JSON.parse(rawStdin);
  prompt = parsed?.message?.content ?? rawStdin;
} catch {}

const convIdx = args.indexOf("--resume") !== -1 ? args.indexOf("--resume") : args.indexOf("--conversation");
const reqConvId = convIdx !== -1 ? args[convIdx + 1] : null;
const home = process.env.HOME || "";
const convDir = path.join(home, ".gemini", "antigravity-cli", "conversations");
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify({ args, reqConvId, home, prompt }) + "\\n");

if (reqConvId) {
  const convFile = path.join(convDir, reqConvId + ".json");
  if (!fs.existsSync(convFile)) {
    const errMsg = \`conversation "\${reqConvId}" not found\`;
    console.log(JSON.stringify({
      event: "result",
      result: {
        conversation_id: reqConvId,
        status: "ERROR",
        response: "",
        error: errMsg,
        duration_seconds: 0.0001,
        num_turns: 0,
        usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
        finished_reason: "error",
      },
    }));
    console.error("error: " + errMsg);
    process.exit(1);
  }
}

const newId = prompt.includes("follow-up check on module X") ? "conv-turn2-fresh-9999" : "64578384-2e55-4c38-b147-24ada4ec3659";
fs.mkdirSync(convDir, { recursive: true });
fs.writeFileSync(path.join(convDir, newId + ".json"), JSON.stringify({ id: newId }));
console.log(JSON.stringify({ event: "init", conversation_id: newId, init: { model: "Gemini 4 Carbon (Low)" } }));
console.log(JSON.stringify({
  event: "result",
  result: {
    conversation_id: newId,
    status: "SUCCESS",
    response: prompt.includes("follow-up check on module X") ? "Turn 2 recovered cleanly" : "Turn 1 finished work on module X",
    duration_seconds: 0.5,
    num_turns: 1,
    usage: { input_tokens: 1200, output_tokens: 80, thinking_tokens: 0, cache_read_tokens: 4500, total_tokens: 1280 },
  },
}));
`,
      { mode: 0o755 },
    );

    const prevEphemeral = process.env.LEAF_DELEGATE_EPHEMERAL_HOME;
    process.env.LEAF_DELEGATE_EPHEMERAL_HOME = '1';
    const daemon = createTestExecdDaemon({
      socketPath: execdSock,
      sandboxMode: 'local',
      env: { ...process.env, LEAF_DELEGATE_AGY_BIN: mockCli, LEAF_HARNESS_DRIVER: 'agy-stream-json', LEAF_DELEGATE_EPHEMERAL_HOME: '1' },
      log: () => {},
    });
    const execdClient = createExecdClient({ socketPath: execdSock });

    try {
      await daemon.start();
      await h.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-sim-192f5d0e',
          kind: 'worker',
          name: 'del-sim-192f5d0e',
          parentId: 'root',
          model: 'delegate:agy',
          workDir: worktree,
          status: 'idle',
          issueId: 'I9001',
        },
      });

      // Turn 1: creates conversation inside ephemeral HOME (which execd deletes on exit)
      await h.kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-sim-192f5d0e', senderId: 'root', kind: 'delegate', refId: 'I9001', payload: { goal: 'initial task on module X' } },
      });
      const s1 = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sock,
        actorId: 'del-sim-192f5d0e',
        sessionId: 'sess-eph-1',
        delegateExecutor: execdClient as unknown as DelegateExecutor,
        requireSandboxedDelegate: true,
      });
      assert.equal(s1.status, 'completed');
      assert.equal(s1.externalSessionId, '64578384-2e55-4c38-b147-24ada4ec3659');
      assert.equal(s1.usage?.cacheReadTokens, 4500);

      // Turn 2: ephemeral HOME is empty -> first attempt with --conversation fails "not found", runner retries once cleanly with continuity context
      await h.kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-sim-192f5d0e', senderId: 'root', kind: 'delegate', refId: 'I9001', payload: { goal: 'follow-up check on module X' } },
      });
      const s2 = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sock,
        actorId: 'del-sim-192f5d0e',
        sessionId: 'sess-eph-2',
        delegateExecutor: execdClient as unknown as DelegateExecutor,
        requireSandboxedDelegate: true,
      });
      assert.equal(s2.status, 'completed', `turn 2 must recover automatically, got reason=${s2.reason}`);
      assert.equal(s2.finalReplyText, 'Turn 2 recovered cleanly');
      assert.equal(s2.externalSessionId, 'conv-turn2-fresh-9999');

      const calls = (await fsp.readFile(callLog, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { args: string[]; reqConvId: string | null; home: string; prompt: string });
      assert.equal(calls.length, 3, 'expected Turn 1 + failed resume attempt + clean recovery retry');
      assert.equal(calls[0]!.reqConvId, null);
      assert.equal(calls[1]!.reqConvId, '64578384-2e55-4c38-b147-24ada4ec3659');
      assert.equal(calls[2]!.reqConvId, null, 'retry must omit stale --conversation flag');
      assert.ok(calls[2]!.prompt.includes('<session-continuity-recovery>'), 'retry prompt must include continuity recovery block');
      assert.deepEqual(calls[2]!.prompt.match(/initial task on module X|Turn 1 finished work on module X|follow-up check on module X/g),
        ['initial task on module X', 'Turn 1 finished work on module X', 'follow-up check on module X']);
      assert.ok(calls[2]!.prompt.includes('Turn 1 finished work on module X'), 'retry prompt must restore Turn 1 output');
      assert.ok(calls[2]!.prompt.includes('follow-up check on module X'), 'retry prompt must preserve Turn 2 goal');
    } finally {
      if (prevEphemeral === undefined) delete process.env.LEAF_DELEGATE_EPHEMERAL_HOME;
      else process.env.LEAF_DELEGATE_EPHEMERAL_HOME = prevEphemeral;
      await execdClient.close().catch(() => {});
      await daemon.close('test_done').catch(() => {});
      await h.cleanup();
    }
  });
});

async function createRealStack(prefix: string, agyBin: string, extraExecdEnv: NodeJS.ProcessEnv = {}) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(tmp, 'state.db');
  const tracesDir = path.join(tmp, 'traces');
  const kernelSock = path.join(tmp, 'kernel.sock');
  const execdSock = path.join(tmp, 'execd.sock');
  const db = openKernelDb(dbPath);
  const kernel = new KernelServer(db, { socketPath: kernelSock, tracesDir });
  await kernel.start();
  const kc = new KernelClient(kernelSock);
  await kc.connect();

  await kc.request({
    op: 'actor.upsert',
    actor: { id: 'root', kind: 'root', name: 'root', model: 'google/gemini-2.5-pro', status: 'idle' },
  });
  await kc.request({
    op: 'issue.create',
    issue: { id: 'I8100', num: 8100, title: 'Wave 8 B1 delegate sandbox test', status: 'doing', assigneeId: 'root' },
  });

  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) {
    if (k.startsWith('LEAF_') && k !== 'LEAF_DELEGATE_AGY_SEED_HOME' && k !== 'LEAF_PI_AI_PATH') {
      delete cleanEnv[k];
    }
  }
  Object.assign(cleanEnv, extraExecdEnv, { LEAF_DELEGATE_AGY_BIN: agyBin, LEAF_HARNESS_DRIVER: 'agy-stream-json' });

  const execd = createTestExecdDaemon({
    socketPath: execdSock,
    sandboxMode: 'local',
    env: cleanEnv,
    log: () => {},
  });
  await execd.start();
  const execdClient = createExecdClient({ socketPath: execdSock });

  return {
    tmp,
    dbPath,
    tracesDir,
    kernelSock,
    execdSock,
    db,
    kernel,
    kc,
    execd,
    execdClient,
    async cleanup() {
      await execdClient.close().catch(() => {});
      await execd.close().catch(() => {});
      await kc.close().catch(() => {});
      await kernel.close().catch(() => {});
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    },
  };
}

describe('DelegateRunner + ExecdServer + WorkerCapabilityProxy + onEngineHaltAlert E2E', () => {
  it('drains the original instruction without retrying when agy lingers after SUCCESS', async () => {
    await withTmpDir('leaf-agy-drain-', async (dir) => {
      const bin = path.join(dir, 'agy.mjs');
      await fsp.writeFile(bin, `#!/usr/bin/env node
console.log(JSON.stringify({ type: "tool_use", id: "call-1", name: "build", input: {} }));
console.log(JSON.stringify({ type: "tool_result", tool_use_id: "call-1", output: "built" }));
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "done", usage: { input_tokens: 10, output_tokens: 5 } } }));
setTimeout(() => process.exit(0), 10_000);
`, { mode: 0o755 });
      const h = await createRealStack('leaf-agy-drain-stack-', bin);
      try {
        const actorId = 'w-agy-drain';
        await h.kc.request({
          op: 'actor.upsert',
          actor: { id: actorId, kind: 'worker', name: actorId, parentId: 'root', model: 'delegate:agy', workDir: dir, status: 'idle', issueId: 'I8100' },
        });
        await h.kc.request({
          op: 'inbox.post',
          message: { targetActorId: actorId, senderId: 'root', kind: 'delegate', refId: 'I8100', payload: { goal: 'build once' } },
        });
        const summary = await runTurnLoop({
          dbPath: h.dbPath, tracesDir: h.tracesDir, socketPath: h.kernelSock,
          actorId, sessionId: 'sess-agy-drain', delegateExecutor: h.execdClient, requireSandboxedDelegate: true,
        });
        assert.equal(summary.status, 'completed', summary.reason);
        assert.equal(summary.finalReplyText, 'done');
        assert.equal(summary.retryAttempt, undefined);
        assert.equal(summary.retryAfterMs, undefined);
        assert.equal(summary.drainedInboxSeqs.length, 1);
      } finally {
        await h.cleanup();
      }
    });
  });

  it('forwards runtimeEnv, WorkerCapabilityProxy, ephemeralHome, and isolated worktree end-to-end', async () => {
    const tmpPre = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-w8b1-script-'));
    const mockAgy = path.join(tmpPre, 'mock-agy-ctx.mjs');
    const capturePath = path.join(tmpPre, 'capture.json');
    const seedHome = path.join(tmpPre, 'seed-home');
    const isolatedWorktree = path.join(tmpPre, 'isolated-worktree');
    const parentCwd = path.join(tmpPre, 'parent-cwd');

    await fsp.mkdir(path.join(seedHome, '.gemini'), { recursive: true });
    await fsp.writeFile(path.join(seedHome, '.gemini', 'auth.json'), '{"token":"seed-ok"}');
    await fsp.writeFile(path.join(seedHome, '.gemini', 'transient.lock'), 'do-not-copy');
    await fsp.mkdir(isolatedWorktree, { recursive: true });
    await fsp.mkdir(parentCwd, { recursive: true });

    const script = `#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

function sendRpc(sockPath, frame) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(sockPath);
    sock.setEncoding('utf8');
    let buf = '';
    sock.once('error', reject);
    sock.on('connect', () => sock.write(JSON.stringify(frame) + '\\n'));
    sock.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\\n');
      if (idx !== -1) {
        const line = buf.slice(0, idx);
        sock.end();
        resolve(JSON.parse(line));
      }
    });
  });
}

const proxySock = process.env.LEAF_CTX_PROXY_SOCK || '';
if (!proxySock) throw new Error('missing LEAF_CTX_PROXY_SOCK');

// 1. Allowed capability-proxied call: inbox.post to parent with end:true
const postRes = await sendRpc(proxySock, {
  id: 'ctx-post-1',
  op: 'inbox.post',
  message: {
    targetActorId: 'parent',
    senderId: 'spoofed-actor-must-be-pinned',
    kind: 'message',
    readUrgency: 'now',
    payload: { text: 'Wave 8 B1 proxied ctx post succeeded', end: true },
  },
});

// 2. Forbidden privileged call: actor.kill must be rejected with PERMISSION_DENIED
const killRes = await sendRpc(proxySock, {
  id: 'ctx-kill-1',
  op: 'actor.kill',
  actorId: 'root',
});

const home = process.env.HOME || '';
const captured = {
  cwd: process.cwd(),
  home,
  hasSeedAuth: fs.existsSync(path.join(home, '.gemini', 'auth.json')),
  hasSeedLock: fs.existsSync(path.join(home, '.gemini', 'transient.lock')),
  actorId: process.env.LEAF_ACTOR_ID || '',
  projectId: process.env.LEAF_PROJECT_ID || '',
  stateDb: process.env.LEAF_STATE_DB || '',
  tracesDir: process.env.LEAF_TRACES_DIR || '',
  worktreeRoot: process.env.LEAF_WORKTREE_ROOT || '',
  ctxProxySock: proxySock,
  kernelSockEnv: process.env.LEAF_KERNEL_SOCK || '',
  httpsProxy: process.env.HTTPS_PROXY || '',
  httpProxy: process.env.HTTP_PROXY || '',
  postRes,
  killRes,
};
fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(captured, null, 2));

console.log(JSON.stringify({ type: 'session', conversationId: 'conv-w8b1-001' }));
console.log(JSON.stringify({
  type: 'result',
  result: 'REDUNDANT_STDOUT_AFTER_CTX_POST_END',
  conversationId: 'conv-w8b1-001',
  usage: { input_tokens: 210, output_tokens: 55, total_tokens: 265 },
}));
`;
    await fsp.writeFile(mockAgy, script, { mode: 0o755 });

    const prevSeed = process.env.LEAF_DELEGATE_AGY_SEED_HOME;
    const prevAccounts = process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON;
    const prevProxy = process.env.LEAF_DELEGATE_AGY_UPSTREAM_PROXY_URL;
    const prevEphemeral = process.env.LEAF_DELEGATE_EPHEMERAL_HOME;
    process.env.LEAF_DELEGATE_AGY_SEED_HOME = seedHome;
    process.env.LEAF_DELEGATE_EPHEMERAL_HOME = '1';
    delete process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON;
    delete process.env.LEAF_DELEGATE_AGY_UPSTREAM_PROXY_URL;

    const h = await createRealStack('leaf-w8b1-ok-', mockAgy);
    try {
      await h.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-agy-b1',
          kind: 'worker',
          name: 'agy-b1-worker',
          parentId: 'root',
          projectId: 'proj-w8b1',
          model: 'delegate:agy',
          workDir: isolatedWorktree,
          budgetCents: 1000,
          status: 'idle',
        },
      });
      // Inbox payload passes a DIFFERENT parentCwd; delegate-runner must keep isolatedWorktree!
      await h.kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-agy-b1',
          senderId: 'root',
          kind: 'delegate',
          refId: 'I8100',
          payload: { goal: 'verify sandboxed ctx proxy', workDir: parentCwd },
        },
      });

      const summary = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.kernelSock,
        actorId: 'w-agy-b1',
        sessionId: 'sess-w8b1-1',
        delegateExecutor: h.execdClient,
        requireSandboxedDelegate: true,
      });

      assert.equal(summary.status, 'completed');
      assert.equal(summary.externalSessionId, 'conv-w8b1-001');

      const captured = JSON.parse(await fsp.readFile(capturePath, 'utf8')) as {
        cwd: string;
        home: string;
        hasSeedAuth: boolean;
        hasSeedLock: boolean;
        actorId: string;
        projectId: string;
        stateDb: string;
        tracesDir: string;
        worktreeRoot: string;
        ctxProxySock: string;
        kernelSockEnv: string;
        httpsProxy: string;
        httpProxy: string;
        postRes: { ok: boolean };
        killRes: { ok: boolean; error?: { code?: string } };
      };

      // Isolated worktree preserved (never silently fell back to parentCwd)
      assert.equal(fs.realpathSync(captured.cwd), fs.realpathSync(isolatedWorktree));
      assert.equal(fs.realpathSync(captured.worktreeRoot), fs.realpathSync(isolatedWorktree));
      assert.notEqual(fs.realpathSync(captured.cwd), fs.realpathSync(parentCwd));

      // Runtime env forwarded accurately
      assert.equal(captured.actorId, 'w-agy-b1');
      assert.equal(captured.projectId, 'proj-w8b1');
      assert.equal(captured.stateDb, h.dbPath);
      assert.equal(captured.tracesDir, h.tracesDir);

      // WorkerCapabilityProxy active and raw kernel.sock never exposed directly
      assert.ok(captured.ctxProxySock.length > 0);
      assert.notEqual(captured.ctxProxySock, h.kernelSock);
      assert.notEqual(captured.kernelSockEnv, h.kernelSock);

      // Capability-proxied inbox.post succeeded and privileged actor.kill was denied
      assert.equal(captured.postRes.ok, true);
      assert.equal(captured.killRes.ok, false);
      assert.equal(captured.killRes.error?.code, 'PERMISSION_DENIED');

      // Ephemeral HOME seeded static auth, skipped transient lock, and cleaned up on exit
      assert.notEqual(captured.home, seedHome);
      assert.equal(captured.hasSeedAuth, true);
      assert.equal(captured.hasSeedLock, false);
      assert.equal(fs.existsSync(captured.home), false, 'ephemeral HOME must be cleaned up');

      // WorkerCapabilityProxy socket torn down cleanly in finally
      assert.equal(fs.existsSync(captured.ctxProxySock), false, 'WorkerCapabilityProxy socket must be closed');

      // Parent received exactly 1 message (proxied ctx post --end, sender pinned, stdout deduped)
      const rootInbox = h.db.raw
        .prepare("SELECT sender_id, payload FROM inbox WHERE target_actor_id = 'root' ORDER BY seq ASC")
        .all() as Array<{ sender_id: string; payload: string }>;
      assert.equal(rootInbox.length, 1);
      assert.equal(rootInbox[0]!.sender_id, 'w-agy-b1');
      assert.match(rootInbox[0]!.payload, /Wave 8 B1 proxied ctx post succeeded/);
    } finally {
      if (prevSeed === undefined) delete process.env.LEAF_DELEGATE_AGY_SEED_HOME;
      else process.env.LEAF_DELEGATE_AGY_SEED_HOME = prevSeed;
      if (prevAccounts !== undefined) process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON = prevAccounts;
      if (prevProxy !== undefined) process.env.LEAF_DELEGATE_AGY_UPSTREAM_PROXY_URL = prevProxy;
      if (prevEphemeral === undefined) delete process.env.LEAF_DELEGATE_EPHEMERAL_HOME;
      else process.env.LEAF_DELEGATE_EPHEMERAL_HOME = prevEphemeral;
      await h.cleanup();
      await fsp.rm(tmpPre, { recursive: true, force: true });
    }
  });

  it('trips threshold-1 engine.halt on 403 ToS ban, cancels sibling actor, and triggers onEngineHaltAlert immediately', async () => {
    const tmpPre = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-w8b1-halt-'));
    const mockAgy = path.join(tmpPre, 'mock-agy-halt.mjs');
    const workDir = path.join(tmpPre, 'wt');
    const sibStartedMarker = path.join(tmpPre, 'sib-started.txt');
    await fsp.mkdir(workDir, { recursive: true });

    const script = `#!/usr/bin/env node
import fs from 'node:fs';

const actorId = process.env.LEAF_ACTOR_ID || '';
if (actorId === 'w-agy-sib') {
  fs.writeFileSync(${JSON.stringify(sibStartedMarker)}, String(process.pid));
  const keepalive = setInterval(() => {}, 10_000);
  const shutdown = () => { clearInterval(keepalive); process.exit(0); };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  setTimeout(shutdown, 30_000).unref();
} else {
  console.log(JSON.stringify({
    type: 'account_fatal',
    statusCode: 403,
    code: 'HTTP_403_TOS_BAN',
    message: 'HTTP 403 PERMISSION_DENIED: Terms of Service violation / account banned',
  }));
  process.exit(1);
}
`;
    await fsp.writeFile(mockAgy, script, { mode: 0o755 });

    const prevAccounts = process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON;
    delete process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON;
    const h = await createRealStack('leaf-w8b1-cb-', mockAgy);
    let sibPromise: Promise<unknown> | null = null;
    try {
      for (const id of ['w-agy-trip', 'w-agy-sib']) {
        await h.kc.request({
          op: 'actor.upsert',
          actor: {
            id,
            kind: 'worker',
            name: id,
            parentId: 'root',
            model: 'delegate:agy',
            workDir,
            status: 'idle',
          },
        });
        await h.kc.request({
          op: 'inbox.post',
          message: {
            targetActorId: id,
            senderId: 'root',
            kind: 'delegate',
            refId: 'I8100',
            payload: { goal: `run ${id}` },
          },
        });
      }

      const structuredLogs: Record<string, unknown>[] = [];
      const urgentLines: string[] = [];
      const rawAlerts: EngineHaltAlertEvent[] = [];
      const daemonAlertHandler = createEngineHaltAlertHandler(
        'runner-w8b1',
        (rec) => structuredLogs.push(rec),
        (line) => urgentLines.push(line),
      );
      const onEngineHaltAlert = (alert: EngineHaltAlertEvent) => {
        rawAlerts.push(alert);
        daemonAlertHandler(alert);
      };

      // Start sibling turn first so it is actively running when trip actor hits 403
      sibPromise = runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.kernelSock,
        actorId: 'w-agy-sib',
        sessionId: 'sess-sib-1',
        delegateExecutor: h.execdClient,
        requireSandboxedDelegate: true,
        onEngineHaltAlert,
      });

      // Wait until sibling mock agy has spawned
      const waitDeadline = Date.now() + 10_000;
      while (!fs.existsSync(sibStartedMarker) && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(fs.existsSync(sibStartedMarker), true, 'sibling worker should have started');

      const tripSummary = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.kernelSock,
        actorId: 'w-agy-trip',
        sessionId: 'sess-trip-1',
        delegateExecutor: h.execdClient,
        requireSandboxedDelegate: true,
        onEngineHaltAlert,
      });

      const sibSummary = (await sibPromise) as Awaited<ReturnType<typeof runTurnLoop>>;
      sibPromise = null;

      assert.equal(tripSummary.status, 'failed');
      assert.match(tripSummary.reason ?? '', /account_fatal:HTTP_403_TOS_BAN/);
      assert.equal(sibSummary.status, 'interrupted', 'running sibling must be cancelled immediately');

      // onEngineHaltAlert triggered immediately with structured + urgent JSON
      assert.equal(rawAlerts.length, 1);
      assert.equal(rawAlerts[0]!.engine, 'delegate:agy');
      assert.equal(rawAlerts[0]!.actorId, 'w-agy-trip');
      assert.ok(rawAlerts[0]!.siblingActorIds.includes('w-agy-sib'));

      assert.equal(structuredLogs.length, 1);
      assert.equal(structuredLogs[0]!.event, 'runner.engine.halted_fatal');
      assert.equal(structuredLogs[0]!.severity, 'critical');
      assert.equal(structuredLogs[0]!.urgent, true);
      assert.equal(structuredLogs[0]!.runnerId, 'runner-w8b1');

      assert.equal(urgentLines.length, 1);
      const parsedUrgent = JSON.parse(urgentLines[0]!) as Record<string, unknown>;
      assert.equal(parsedUrgent.event, 'runner.engine.halted_fatal');
      assert.equal(parsedUrgent.urgent, true);
      assert.equal(parsedUrgent.engine, 'delegate:agy');

      // Kernel persisted threshold-1 halted_fatal state
      const healthRow = h.db.raw
        .prepare("SELECT state, error_code FROM engine_health WHERE engine = 'delegate:agy'")
        .get() as { state: string; error_code: string };
      assert.equal(healthRow.state, 'halted_fatal');
      assert.equal(healthRow.error_code, 'HTTP_403_TOS_BAN');

      // Both user and parent root received engine_halt_alert inbox entries
      const alertRows = h.db.raw
        .prepare("SELECT target_actor_id FROM inbox WHERE kind = 'engine_halt_alert' ORDER BY target_actor_id ASC")
        .all() as Array<{ target_actor_id: string }>;
      assert.deepEqual(
        alertRows.map((r) => r.target_actor_id),
        ['root', 'user'],
      );

      // Subsequent turn on sibling is immediately blocked by ENGINE_HALTED_FATAL
      const blockedSummary = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.kernelSock,
        actorId: 'w-agy-sib',
        sessionId: 'sess-sib-2',
        delegateExecutor: h.execdClient,
        requireSandboxedDelegate: true,
      });
      assert.equal(blockedSummary.status, 'blocked');
      assert.match(blockedSummary.reason ?? '', /ENGINE_HALTED_FATAL:delegate:agy/);
    } finally {
      if (prevAccounts !== undefined) process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON = prevAccounts;
      if (fs.existsSync(sibStartedMarker)) {
        const sibPid = Number(fs.readFileSync(sibStartedMarker, 'utf8').trim());
        if (Number.isInteger(sibPid) && sibPid > 0) {
          try { process.kill(sibPid, 'SIGKILL'); } catch { /* already exited */ }
        }
      }
      await h.cleanup();
      if (sibPromise) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          sibPromise.catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2_000);
            timer.unref();
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
      await fsp.rm(tmpPre, { recursive: true, force: true });
    }
  });

  it('forwards nested payload.worktree.worktreePath + writeScope, omits egress proxy fields, and keeps state.db read-only (write-denied) under capability proxy policy', async () => {
    const tmpPre = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-w8b1-scope-'));
    const mockAgy = path.join(tmpPre, 'mock-agy-scope.mjs');
    const parentCwd = path.join(tmpPre, 'parent-cwd');
    const nestedWorktree = path.join(tmpPre, 'nested-worktree');
    await fsp.mkdir(parentCwd, { recursive: true });
    await fsp.mkdir(path.join(nestedWorktree, 'packages', 'foo'), { recursive: true });

    const script = `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'result', result: 'scoped-ok', conversationId: 'conv-scope-1' }));
`;
    await fsp.writeFile(mockAgy, script, { mode: 0o755 });

    const prevAccounts = process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON;
    delete process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON;
    const h = await createRealStack('leaf-w8b1-scope-stack-', mockAgy);
    try {
      await h.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-agy-scope',
          kind: 'worker',
          name: 'agy-scope',
          parentId: 'root',
          model: 'delegate:agy',
          workDir: parentCwd,
          // Explicit null simulates legacy actors without authoritative workspace_json so
          // resolveDelegateWorktreePaths exercises the nested inbox payload.worktree fallback.
          workspace: null,
          status: 'idle',
        },
      });
      await h.kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-agy-scope',
          senderId: 'root',
          kind: 'delegate',
          refId: 'I8100',
          payload: {
            goal: 'edit only packages/foo/**',
            workDir: parentCwd,
            worktree: {
              worktreePath: nestedWorktree,
              writeScope: ['packages/foo/**', 'README.md'],
            },
          },
        },
      });

      const capturedReqs: DelegateExecutionRequest[] = [];
      const spyExecutor = {
        runDelegate: async (req: DelegateExecutionRequest, onEvent?: (ev: unknown) => void, signal?: AbortSignal) => {
          capturedReqs.push(req);
          return h.execdClient.runDelegate(req as never, onEvent as never, signal);
        },
      };

      const summary = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.kernelSock,
        actorId: 'w-agy-scope',
        sessionId: 'sess-scope-1',
        delegateExecutor: spyExecutor,
        requireSandboxedDelegate: true,
      });

      assert.equal(summary.status, 'completed');
      assert.equal(capturedReqs.length, 1);
      assert.equal(fs.realpathSync(capturedReqs[0]!.worktreeRoot!), fs.realpathSync(nestedWorktree));
      assert.equal(fs.realpathSync(capturedReqs[0]!.cwd), fs.realpathSync(nestedWorktree));
      assert.deepEqual(capturedReqs[0]!.writeScope, ['packages/foo/**', 'README.md']);
      assert.equal('egressAllowedDomains' in capturedReqs[0]!, false);

      // 2. Capability proxy policy keeps state.db read-only (denyWrite only) and preserves LEAF_STATE_DB
      const strictDriverStub: SandboxDriver = {
        mode: 'strict',
        exec: async (_req: SandboxExecRequest) => ({
          exitCode: 0,
          signal: null,
          stdout: '',
          stderr: '',
          timedOut: false,
          aborted: false,
          durationMs: 0,
          sandboxed: false,
          mode: 'strict',
          backend: 'lightweight',
        }),
      };

      const prepared = await prepareWorkerProxySandboxPolicy(
        {
          worktreeRoot: nestedWorktree,
          cwd: nestedWorktree,
          writeScope: ['packages/foo/**'],
          sandbox: strictDriverStub,
          actorId: 'w-agy-scope',
          parentId: 'root',
          env: {
            LEAF_KERNEL_SOCK: h.kernelSock,
            LEAF_STATE_DB: h.dbPath,
            LEAF_ACTOR_ID: 'w-agy-scope',
          },
        },
        nestedWorktree,
      );
      try {
        const denyRead = prepared.policy.denyRead ?? [];
        const denyWrite = prepared.policy.denyWrite ?? [];
        for (const suffix of ['', '-wal', '-shm']) {
          const target = `${h.dbPath}${suffix}`;
          assert.ok(!denyRead.includes(target), `strict denyRead must NOT mask ${target} (ctx needs read-only access)`);
          assert.ok(denyWrite.includes(target), `strict denyWrite must include ${target}`);
        }
        assert.equal(prepared.childEnv.LEAF_STATE_DB, h.dbPath, 'strict childEnv must preserve LEAF_STATE_DB for ctx reads');
        assert.equal(prepared.childEnv.LEAF_KERNEL_SOCK, undefined, 'strict childEnv must strip LEAF_KERNEL_SOCK');
        assert.ok(prepared.childEnv.LEAF_CTX_PROXY_SOCK, 'strict childEnv must expose LEAF_CTX_PROXY_SOCK');
      } finally {
        await prepared.ctxProxy?.close();
      }
    } finally {
      if (prevAccounts !== undefined) process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON = prevAccounts;
      await h.cleanup();
      await fsp.rm(tmpPre, { recursive: true, force: true });
    }
  });
});
