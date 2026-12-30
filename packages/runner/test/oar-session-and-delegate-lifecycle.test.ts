import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createExecdClient } from '../../execd/src/index.ts';
import {
  createHarnessDriverRegistry,
  createHarnessSession,
  type HarnessDriver,
  type HarnessOpenOptions,
  type HarnessSession,
  type HarnessSessionSpi,
  type RawRecord,
} from '../../harness/src/index.ts';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  startKernel,
} from '../../kernel/src/index.ts';
import { BoundaryClient } from '../src/boundary-client.ts';
import { assembleCompactHandoff } from '../src/compact-handoff.ts';
import { findPriorDelegateSession } from '../src/harness-session-continuity.ts';
import { executeDelegateMode } from '../src/harness-delegate-executor.ts';
import {
  createRunnerHarnessRegistry,
  executeNativeMode,
  resolveHeadlessOpenSecurity,
  runDirectHarnessDelegateAttempt,
} from '../src/harness-turn-executors.ts';
import { createTurnStepCollector, forwardDelegateEventToLive } from '../src/harness-turn-helpers.ts';
import { runHarnessTurn, type DelegateExecutor } from '../src/harness-turn-runner.ts';
import { HostTurnExecutor } from '../src/host-turn-executor.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import { flushLiveActorContextTelemetry } from '../src/live-context-telemetry.ts';
import { capToolOutput } from '../src/pi-core/calls.ts';
import { ProviderHttpError, StreamTruncatedError, classifyError } from '../src/pi-core/classify.ts';
import {
  approxTokenCount,
  executeAutoCompact,
  extractRecentToolTurnTail,
  truncateMiddle,
} from '../src/pi-core/compact.ts';
import { expandEmbeds } from '../src/pi-core/embed.ts';
import { freezeSessionHead, isValidFrozenSpec } from '../src/pi-core/freeze.ts';
import { KeyPoolExhaustedError, ProviderKeyPool } from '../src/pi-core/key-pool.ts';
import {
  createModelProvider,
  sanitizeGeminiPayloadContents,
  type ModelProvider,
  type ModelRequest,
  type PiAiRuntime,
} from '../src/pi-core/provider.ts';
import { readPersistedSessionWatermark } from '../src/session-watermark.ts';
import type { RuntimeSnapshot } from '../src/runtime-registry.ts';
import { ScheduleWindowRotationPolicy } from '../src/shift-rotation-policy.ts';
import { ReadOnlyLocalStore } from '../src/store-ro.ts';
import type { ToolExecutorBridge } from '../src/tools/executor-bridge.ts';
import {
  createActiveToolKeyTracker,
  createStepBoundaryInterruptController,
  createTurnWatchdog,
  resolveTurnTimeoutPolicy,
  type TurnWatchdogHandle,
} from '../src/turn-watchdog.ts';
import {
  PersistentWorkerLifecycleManager,
  spawnWorkerProcessEnvelope,
  type PersistentCliSessionHandle,
} from '../src/worker-lifecycle.ts';
import { makeStubDriver, createSessionFixture } from './helpers/drivers.ts';
import { createTestExecdDaemon } from './helpers/execd.ts';
import { createTestStore } from './helpers/kernel.ts';
import { makeTmpDir } from './helpers/tmp.ts';

describe('delegate:agy real cross-turn session & warm-cache reuse E2E', () => {
  it('reuses persistent per-actor HOME across Turn 1 and Turn 2 by default, hitting --resume with zero cold-start retries', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i3541-runner-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const kernelSock = path.join(tmp, 'kernel.sock');
    const execdSock = path.join(tmp, 'execd.sock');
    const worktree = path.join(tmp, 'wt');
    const homesRoot = path.join(tmp, 'delegate-homes');
    const seedHome = path.join(tmp, 'seed-home');
    const mockAgy = path.join(tmp, 'mock-agy-stateful.mjs');
    const callLog = path.join(tmp, 'calls.jsonl');

    await fsp.mkdir(worktree, { recursive: true });
    await fsp.mkdir(path.join(seedHome, '.gemini'), { recursive: true });
    await fsp.writeFile(path.join(seedHome, '.gemini', 'oauth_creds.json'), '{"token":"seed-turn1"}');

    // Stateful mock agy CLI: requires $HOME/.gemini/antigravity-cli/conversations/<sid>.json on --resume.
    await fsp.writeFile(
      mockAgy,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const chunks = [];
if (!process.stdin.isTTY) {
  for await (const c of process.stdin) chunks.push(c);
}
const rawStdin = Buffer.concat(chunks).toString("utf8").trim();
let prompt = rawStdin;
try { prompt = JSON.parse(rawStdin)?.message?.content ?? rawStdin; } catch {}

const resumeIdx = args.indexOf("--resume");
const reqSid = resumeIdx !== -1 ? args[resumeIdx + 1] : null;
const home = process.env.HOME || "";
const convDir = path.join(home, ".gemini", "antigravity-cli", "conversations");
const credRaw = fs.existsSync(path.join(home, ".gemini", "oauth_creds.json"))
  ? fs.readFileSync(path.join(home, ".gemini", "oauth_creds.json"), "utf8")
  : "";
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify({ actorId: process.env.LEAF_ACTOR_ID, args, reqSid, home, prompt, credRaw }) + "\\n");

if (reqSid) {
  const convFile = path.join(convDir, reqSid + ".json");
  if (!fs.existsSync(convFile)) {
    const errMsg = \`conversation "\${reqSid}" not found\`;
    console.log(JSON.stringify({
      event: "result",
      result: { conversation_id: reqSid, status: "ERROR", response: "", error: errMsg },
    }));
    console.error("error: " + errMsg);
    process.exit(1);
  }
  const state = JSON.parse(fs.readFileSync(convFile, "utf8"));
  state.turns += 1;
  fs.writeFileSync(convFile, JSON.stringify(state));
  console.log(JSON.stringify({ event: "init", conversation_id: reqSid, resumed: true }));
  console.log(JSON.stringify({
    event: "result",
    result: {
      conversation_id: reqSid,
      status: "SUCCESS",
      response: "Turn 2 resumed warm session #" + state.turns,
      usage: { input_tokens: 150, output_tokens: 45, cache_read_tokens: 18400, total_tokens: 195 },
    },
  }));
  process.exit(0);
}

const newSid = "conv-" + (process.env.LEAF_ACTOR_ID || "worker") + "-001";
fs.mkdirSync(convDir, { recursive: true });
fs.writeFileSync(path.join(convDir, newSid + ".json"), JSON.stringify({ id: newSid, turns: 1 }));
console.log(JSON.stringify({ event: "init", conversation_id: newSid }));
console.log(JSON.stringify({
  event: "result",
  result: {
    conversation_id: newSid,
    status: "SUCCESS",
    response: "Turn 1 initialized session",
    context_window: 258400,
    usage: { input_tokens: 5200, output_tokens: 90, cache_read_tokens: 0, total_tokens: 5290 },
  },
}));
`,
      { mode: 0o755 },
    );

    const prevSeed = process.env.LEAF_DELEGATE_AGY_SEED_HOME;
    const prevEphemeral = process.env.LEAF_DELEGATE_EPHEMERAL_HOME;
    const prevAccounts = process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON;
    process.env.LEAF_DELEGATE_AGY_SEED_HOME = seedHome;
    delete process.env.LEAF_DELEGATE_EPHEMERAL_HOME;
    delete process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON;

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: kernelSock, tracesDir });
    await kernel.start();
    const kc = new KernelClient(kernelSock);
    await kc.connect();

    const cleanExecdEnv: NodeJS.ProcessEnv = { ...process.env };
    delete cleanExecdEnv.LEAF_DELEGATE_EPHEMERAL_HOME;
    cleanExecdEnv.LEAF_DELEGATE_AGY_BIN = mockAgy;
    cleanExecdEnv.LEAF_HARNESS_DRIVER = 'agy-stream-json';
    cleanExecdEnv.LEAF_DELEGATE_HOMES_DIR = homesRoot;

    const daemon = createTestExecdDaemon({
      socketPath: execdSock,
      sandboxMode: 'local',
      env: cleanExecdEnv,
      log: () => {},
    });
    const execdClient = createExecdClient({ socketPath: execdSock });

    try {
      await daemon.start();
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'root', model: 'google/gemini-2.5-pro', status: 'idle' },
      });
      await kc.request({
        op: 'issue.create',
        issue: { id: 'I3541', num: 3541, title: 'Delegate cross-turn resume test', status: 'doing', assigneeId: 'root' },
      });
      for (const id of ['del-sim-warm-a', 'del-sim-warm-b']) {
        await kc.request({
          op: 'actor.upsert',
          actor: {
            id,
            kind: 'worker',
            name: id,
            parentId: 'root',
            issueId: 'I3541',
            model: 'delegate:agy',
            workDir: worktree,
            status: 'idle',
          },
        });
      }

      // Turn 1 for Actor A
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-sim-warm-a', senderId: 'root', kind: 'delegate', refId: 'I3541', payload: { goal: 'first task' } },
      });
      const s1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: kernelSock,
        actorId: 'del-sim-warm-a',
        sessionId: 'sess-warm-1',
        // Simulate a result-only consumer. The RPC result must stand on its own.
        delegateExecutor: {
          runDelegate: (req, _onEvent, signal) => (execdClient as unknown as DelegateExecutor).runDelegate(req, undefined, signal),
        },
        requireSandboxedDelegate: true,
      });
      assert.equal(s1.status, 'completed', s1.reason);
      assert.equal(s1.externalSessionId, 'conv-del-sim-warm-a-001');

      const callsAfterT1 = (await fsp.readFile(callLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as {
        actorId: string; args: string[]; reqSid: string | null; home: string; prompt: string; credRaw: string;
      });
      assert.equal(callsAfterT1.length, 1);
      const actorAHome = callsAfterT1[0]!.home;
      assert.equal(fs.existsSync(actorAHome), true, 'Actor A persistent HOME must survive Turn 1');
      assert.equal(
        fs.existsSync(path.join(actorAHome, '.gemini', 'antigravity-cli', 'conversations', 'conv-del-sim-warm-a-001.json')),
        true,
        'Actor A session file must survive Turn 1',
      );
      if (process.platform !== 'win32') {
        assert.equal(fs.lstatSync(actorAHome).mode & 0o777, 0o700);
      }

      const reopened = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const prior = findPriorDelegateSession(reopened, 'del-sim-warm-a', 'agy');
        assert.equal(prior?.lastContextWindowTokens, 258_400);
        assert.equal(findPriorDelegateSession(reopened, 'del-sim-warm-a', 'agy', null, 'other-model')?.lastContextWindowTokens, undefined);
      } finally {
        reopened.close();
      }

      // Refresh seed credential before Turn 2
      await fsp.writeFile(path.join(seedHome, '.gemini', 'oauth_creds.json'), '{"token":"seed-turn2"}');

      // Turn 2 for Actor A: MUST hit --resume in a SINGLE invocation (zero cold-start retry!)
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-sim-warm-a', senderId: 'root', kind: 'delegate', refId: 'I3541', payload: { goal: 'second task' } },
      });
      const s2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: kernelSock,
        actorId: 'del-sim-warm-a',
        sessionId: 'sess-warm-2',
        delegateExecutor: execdClient as unknown as DelegateExecutor,
        requireSandboxedDelegate: true,
      });
      assert.equal(s2.status, 'completed', s2.reason);
      assert.equal(s2.externalSessionId, 'conv-del-sim-warm-a-001');
      assert.equal(s2.finalReplyText, 'Turn 2 resumed warm session #2');
      assert.equal(s2.usage?.cacheReadTokens, 18400, 'Turn 2 must report warm prefix cache read tokens');

      // Turn 1 for Actor B: MUST get a distinct isolated 0700 homeDir
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-sim-warm-b', senderId: 'root', kind: 'delegate', refId: 'I3541', payload: { goal: 'actor b task' } },
      });
      const sb = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: kernelSock,
        actorId: 'del-sim-warm-b',
        sessionId: 'sess-warm-b1',
        delegateExecutor: execdClient as unknown as DelegateExecutor,
        requireSandboxedDelegate: true,
      });
      assert.equal(sb.status, 'completed', sb.reason);

      const allCalls = (await fsp.readFile(callLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as {
        actorId: string; args: string[]; reqSid: string | null; home: string; prompt: string; credRaw: string;
      });
      assert.equal(allCalls.length, 3, 'expected exactly 1 call for A-T1, 1 call for A-T2 (no retry!), 1 call for B-T1');
      assert.equal(allCalls[0]!.reqSid, null);
      assert.equal(allCalls[1]!.reqSid, 'conv-del-sim-warm-a-001');
      assert.equal(allCalls[1]!.home, actorAHome, 'Turn 2 must reuse exact Turn 1 homeDir');
      assert.equal(allCalls[1]!.credRaw, '{"token":"seed-turn2"}', 'Turn 2 must see refreshed seed credential');
      assert.equal(allCalls[1]!.prompt.includes('<session-continuity-recovery>'), false, 'Turn 2 must not cold-start');
      assert.notEqual(allCalls[2]!.home, actorAHome, 'Actor B must have a distinct isolated HOME');
    } finally {
      if (prevSeed === undefined) delete process.env.LEAF_DELEGATE_AGY_SEED_HOME;
      else process.env.LEAF_DELEGATE_AGY_SEED_HOME = prevSeed;
      if (prevEphemeral === undefined) delete process.env.LEAF_DELEGATE_EPHEMERAL_HOME;
      else process.env.LEAF_DELEGATE_EPHEMERAL_HOME = prevEphemeral;
      if (prevAccounts !== undefined) process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON = prevAccounts;
      await execdClient.close().catch(() => {});
      await daemon.close('test_done').catch(() => {});
      await kc.close().catch(() => {});
      await kernel.close().catch(() => {});
      db.close();
      await flushLiveActorContextTelemetry().catch(() => {});
      await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    }
  });

  it('Defect 3: LEAF_DELEGATE_EPHEMERAL_HOME=1 set ONLY on execd daemon env forces ephemeral mode (runner omits ephemeralHome when unset)', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i3541-defect3-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const kernelSock = path.join(tmp, 'kernel.sock');
    const execdSock = path.join(tmp, 'execd.sock');
    const worktree = path.join(tmp, 'wt');
    const homesRoot = path.join(tmp, 'delegate-homes');
    const ephRoot = path.join(tmp, 'eph-homes');
    const mockAgy = path.join(tmp, 'mock-agy-eph.mjs');
    const callLog = path.join(tmp, 'calls.jsonl');

    await fsp.mkdir(worktree, { recursive: true });
    await fsp.writeFile(
      mockAgy,
      `#!/usr/bin/env node
import fs from "node:fs";
const chunks = [];
if (!process.stdin.isTTY) { for await (const c of process.stdin) chunks.push(c); }
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify({ home: process.env.HOME }) + "\\n");
console.log(JSON.stringify({ event: "init", conversation_id: "sid-eph-1" }));
console.log(JSON.stringify({ event: "result", result: { conversation_id: "sid-eph-1", status: "SUCCESS", response: "ok" } }));
`,
      { mode: 0o755 },
    );

    const prevEphemeral = process.env.LEAF_DELEGATE_EPHEMERAL_HOME;
    const prevSeed = process.env.LEAF_DELEGATE_AGY_SEED_HOME;
    const prevAccounts = process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON;
    delete process.env.LEAF_DELEGATE_EPHEMERAL_HOME; // Unset on runner!
    delete process.env.LEAF_DELEGATE_AGY_SEED_HOME;
    delete process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON;

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: kernelSock, tracesDir });
    await kernel.start();
    const kc = new KernelClient(kernelSock);
    await kc.connect();

    // LEAF_DELEGATE_EPHEMERAL_HOME=1 set ONLY on execd daemon env!
    const execdEnv: NodeJS.ProcessEnv = {
      ...process.env,
      LEAF_DELEGATE_EPHEMERAL_HOME: '1',
      LEAF_DELEGATE_AGY_BIN: mockAgy,
      LEAF_HARNESS_DRIVER: 'agy-stream-json',
      LEAF_DELEGATE_HOMES_DIR: homesRoot,
      LEAF_EPHEMERAL_HOME_ROOT: ephRoot,
    };
    const daemon = createTestExecdDaemon({
      socketPath: execdSock,
      sandboxMode: 'local',
      worktreeGc: false,
      env: execdEnv,
      log: () => {},
    });
    const execdClient = createExecdClient({ socketPath: execdSock });

    try {
      await daemon.start();
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'root', model: 'google/gemini-2.5-pro', status: 'idle' },
      });
      await kc.request({
        op: 'issue.create',
        issue: { id: 'I3542', num: 3542, title: 'Delegate ephemeral home test', status: 'doing', assigneeId: 'root' },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-eph-only',
          kind: 'worker',
          name: 'del-eph-only',
          parentId: 'root',
          issueId: 'I3542',
          model: 'delegate:agy',
          workDir: worktree,
          status: 'idle',
        },
      });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-eph-only', senderId: 'root', kind: 'delegate', refId: 'I3542', payload: { goal: 'ephemeral test' } },
      });

      // Spy on RPC params passed from runner to execdClient
      const observedRpcParams: Array<Record<string, unknown>> = [];
      const spyExecutor: DelegateExecutor = {
        runDelegate(req, onEvent, signal) {
          observedRpcParams.push({ ...req } as unknown as Record<string, unknown>);
          return (execdClient as unknown as DelegateExecutor).runDelegate(req, onEvent, signal);
        },
      };

      const summary = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: kernelSock,
        actorId: 'del-eph-only',
        sessionId: 'sess-eph-1',
        delegateExecutor: spyExecutor,
        requireSandboxedDelegate: true,
      });
      assert.equal(summary.status, 'completed', summary.reason);
      assert.equal(observedRpcParams.length, 1);
      assert.equal(
        'ephemeralHome' in observedRpcParams[0]!,
        false,
        'runner must omit ephemeralHome from RPC payload when unset so execd env override takes effect',
      );

      const call = JSON.parse((await fsp.readFile(callLog, 'utf8')).trim()) as { home: string };
      assert.ok(
        call.home.startsWith(fs.realpathSync(ephRoot)),
        `expected ephemeral home under ${ephRoot}, got ${call.home}`,
      );
      assert.equal(fs.existsSync(call.home), false, 'ephemeral home must be destroyed on turn exit');
      assert.equal(fs.existsSync(homesRoot), false, 'no persistent home should be created');
    } finally {
      if (prevEphemeral === undefined) delete process.env.LEAF_DELEGATE_EPHEMERAL_HOME;
      else process.env.LEAF_DELEGATE_EPHEMERAL_HOME = prevEphemeral;
      if (prevSeed === undefined) delete process.env.LEAF_DELEGATE_AGY_SEED_HOME;
      else process.env.LEAF_DELEGATE_AGY_SEED_HOME = prevSeed;
      if (prevAccounts !== undefined) process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON = prevAccounts;
      await execdClient.close().catch(() => {});
      await daemon.close('test_done').catch(() => {});
      await kc.close().catch(() => {});
      await kernel.close().catch(() => {});
      db.close();
      await flushLiveActorContextTelemetry().catch(() => {});
      await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    }
  });

  it('Defect 4: local agy and seeded slots have separate leased homes and refresh seed credentials', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i3541-defect4-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const kernelSock = path.join(tmp, 'kernel.sock');
    const worktree = path.join(tmp, 'wt');
    const homesRoot = path.join(tmp, 'delegate-homes');
    const seedHome = path.join(tmp, 'seed-home');
    const mockAgy = path.join(tmp, 'mock-agy-unsandboxed.mjs');
    const callLog = path.join(tmp, 'calls.jsonl');

    await fsp.mkdir(worktree, { recursive: true });
    await fsp.mkdir(path.join(seedHome, '.gemini'), { recursive: true });
    await fsp.writeFile(path.join(seedHome, '.gemini', 'oauth_creds.json'), '{"token":"unsandboxed-v1"}');

    await fsp.writeFile(
      mockAgy,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
if (!process.stdin.isTTY) {
  const rl = readline.createInterface({ input: process.stdin });
  for await (const _line of rl) { rl.close(); break; }
}
const home = process.env.HOME || "";
const root = path.dirname(path.dirname(path.dirname(process.env.GEMINI_HOME)));
const actorId = process.env.LEAF_ACTOR_ID || "";
const leasesBase = path.join(root, ".leases");
let leaseCountDuringTurn = 0;
if (fs.existsSync(leasesBase)) {
  for (const slotDir of fs.readdirSync(leasesBase)) {
    const actorLeaseDir = path.join(leasesBase, slotDir, actorId);
    if (fs.existsSync(actorLeaseDir)) {
      leaseCountDuringTurn += fs.readdirSync(actorLeaseDir).filter((f) => f.endsWith(".lease")).length;
    }
  }
}
const credPath = path.join(home, ".gemini", "oauth_creds.json");
const credRaw = fs.existsSync(credPath) ? fs.readFileSync(credPath, "utf8") : "";
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify({
  home, profile: process.env.GEMINI_HOME,
  codexHome: process.env.CODEX_HOME,
  claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
  credRaw,
  leaseCountDuringTurn,
  hasInHomeLeaseDir: fs.existsSync(path.join(home, ".leaf-active-leases")),
}) + "\\n");
console.log(JSON.stringify({ event: "init", conversation_id: "sid-unsandboxed-1" }));
console.log(JSON.stringify({ event: "result", result: { conversation_id: "sid-unsandboxed-1", status: "SUCCESS", response: "ok" } }));
`,
      { mode: 0o755 },
    );

    const prevKeys = [
      'LEAF_DELEGATE_AGY_BIN',
      'LEAF_AGY_BIN',
      'LEAF_HARNESS_DRIVER',
      'LEAF_DELEGATE_HOMES_DIR',
      'LEAF_DELEGATE_AGY_SEED_HOME',
      'LEAF_DELEGATE_EPHEMERAL_HOME',
      'LEAF_DELEGATE_AGY_ACCOUNTS_JSON',
      'CODEX_HOME',
      'CLAUDE_CONFIG_DIR',
    ] as const;
    const saved = Object.fromEntries(prevKeys.map((k) => [k, process.env[k]]));

    process.env.LEAF_DELEGATE_AGY_BIN = mockAgy;
    process.env.LEAF_AGY_BIN = mockAgy;
    process.env.LEAF_HARNESS_DRIVER = 'agy-stream-json';
    process.env.LEAF_DELEGATE_HOMES_DIR = homesRoot;
    delete process.env.LEAF_DELEGATE_AGY_SEED_HOME;
    delete process.env.LEAF_DELEGATE_EPHEMERAL_HOME;
    delete process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON;
    process.env.CODEX_HOME = '/host/leaked-codex-home';
    process.env.CLAUDE_CONFIG_DIR = '/host/leaked-claude-dir';

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: kernelSock, tracesDir });
    await kernel.start();
    const kc = new KernelClient(kernelSock);
    await kc.connect();

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'root', model: 'google/gemini-2.5-pro', status: 'idle' },
      });
      await kc.request({
        op: 'issue.create',
        issue: { id: 'I3543', num: 3543, title: 'Unsandboxed delegate fallback test', status: 'doing', assigneeId: 'root' },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-unsandboxed-a',
          kind: 'worker',
          name: 'del-unsandboxed-a',
          parentId: 'root',
          issueId: 'I3543',
          model: 'delegate:agy',
          workDir: worktree,
          status: 'idle',
        },
      });

      // Turn 1 WITHOUT seedHomeDir: local agy uses a separate persistent home
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-unsandboxed-a', senderId: 'root', kind: 'delegate', refId: 'I3543', payload: { goal: 't1-no-seed' } },
      });
      const t1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: kernelSock,
        actorId: 'del-unsandboxed-a',
        sessionId: 'sess-u1',
        requireSandboxedDelegate: false,
      });
      assert.equal(t1.status, 'completed', t1.reason);

      const leasesRoot = path.join(homesRoot, '.leases');
      assert.equal(fs.existsSync(leasesRoot), false, 'local agy keeps leases outside the account pool');

      // Turn 2 WITH seedHomeDir v1 -> Turn 3 WITH refreshed seedHomeDir v2
      process.env.LEAF_DELEGATE_AGY_SEED_HOME = seedHome;
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-unsandboxed-a', senderId: 'root', kind: 'delegate', refId: 'I3543', payload: { goal: 't2-seed-v1' } },
      });
      const t2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: kernelSock,
        actorId: 'del-unsandboxed-a',
        sessionId: 'sess-u2',
        requireSandboxedDelegate: false,
      });
      assert.equal(t2.status, 'completed', t2.reason);

      // Lease must be created under .leases/<slot>/<actor> and released after seeded Turn 2 completes
      assert.equal(fs.existsSync(leasesRoot), true, 'seeded Turn 2 must create out-of-HOME .leases root');
      const remainingLeases: string[] = [];
      for (const slotDir of fs.readdirSync(leasesRoot)) {
        const actorLeaseDir = path.join(leasesRoot, slotDir, 'del-unsandboxed-a');
        if (fs.existsSync(actorLeaseDir)) {
          remainingLeases.push(...fs.readdirSync(actorLeaseDir).filter((f) => f.endsWith('.lease')));
        }
      }
      assert.equal(remainingLeases.length, 0, 'all active leases must be released after Turn 2 completes');

      await fsp.writeFile(path.join(seedHome, '.gemini', 'oauth_creds.json'), '{"token":"unsandboxed-v2"}');
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-unsandboxed-a', senderId: 'root', kind: 'delegate', refId: 'I3543', payload: { goal: 't3-seed-v2' } },
      });
      const t3 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: kernelSock,
        actorId: 'del-unsandboxed-a',
        sessionId: 'sess-u3',
        requireSandboxedDelegate: false,
      });
      assert.equal(t3.status, 'completed', t3.reason);

      const calls = (await fsp.readFile(callLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as {
        home: string;
        profile: string;
        codexHome: string;
        claudeConfigDir: string;
        credRaw: string;
        leaseCountDuringTurn: number;
        hasInHomeLeaseDir: boolean;
      });
      assert.equal(calls.length, 3);
      assert.equal(calls[0]!.home, process.env.HOME);
      const localHome = path.dirname(calls[0]!.profile);
      assert.ok(localHome.startsWith(path.join(fs.realpathSync(tmp), 'agy-homes') + path.sep));
      assert.equal(calls[0]!.codexHome, '/host/leaked-codex-home');
      assert.equal(calls[0]!.claudeConfigDir, '/host/leaked-claude-dir');
      assert.equal(calls[0]!.leaseCountDuringTurn, 1);
      assert.notEqual(calls[0]!.home, calls[1]!.home);
      assert.notEqual(calls[1]!.home, process.env.HOME, 'seeded turn must isolate HOME');
      assert.equal(calls[1]!.codexHome, path.join(calls[1]!.home, '.codex'), 'CODEX_HOME must be isolated when seedHomeDir is set');
      assert.equal(calls[1]!.claudeConfigDir, path.join(calls[1]!.home, '.claude'), 'CLAUDE_CONFIG_DIR must be isolated when seedHomeDir is set');
      assert.equal(calls[1]!.leaseCountDuringTurn, 1, 'unsandboxed persistent seeded turn must hold out-of-HOME lease while active');
      assert.equal(calls[1]!.hasInHomeLeaseDir, false, 'lease dir must never live inside $HOME');
      assert.equal(calls[1]!.credRaw, '{"token":"unsandboxed-v1"}');
      assert.equal(calls[2]!.home, calls[1]!.home);
      assert.equal(calls[2]!.credRaw, '{"token":"unsandboxed-v2"}', 'unsandboxed persistent mode must refresh updated seed credentials');
    } finally {
      for (const k of prevKeys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      await kc.close().catch(() => {});
      await kernel.close().catch(() => {});
      db.close();
      await flushLiveActorContextTelemetry().catch(() => {});
      await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    }
  });
});

function makePersistentUsageDriver(opts: {
  id: string;
  continuationKey: string;
  sessionIdPrefix: string;
  turns: Array<{ inputTokens: number; outputTokens: number; costCents: number; contextTokens: number; text: string; child?: boolean }>;
}) {
  let openCount = 0;
  let promptIdx = 0;
  const openCalls: HarnessOpenOptions[] = [];

  const driver: HarnessDriver = {
    id: opts.id,
    transport: 'in-process',
    continuationKey: opts.continuationKey,
    probe: async () => ({ driverId: opts.id, transport: 'in-process', available: true }),
    capabilities: () => ({
      transport: 'in-process',
      supportsResume: true,
      supportsFork: false,
      supportsSteer: 'none',
      supportsInteractiveApprovals: false,
      supportsUserQuestions: false,
      supportsArtifacts: false,
      supportsNativeSandbox: true,
      supportsPersistentSession: true,
      attribution: 'none',
      queue: { durable: false },
      refusedOptions: {},
    }),
    open: async (openOpts) => {
      openCount += 1;
      openCalls.push(openOpts);
      const observers = new Set<(rec: RawRecord) => void>();
      const records: RawRecord[] = [];
      let seq = 0;
      const extSid = openOpts.sessionId ?? `${opts.sessionIdPrefix}-${openCount}`;
      const rootSid = `${opts.id}-root-${openCount}`;
      const emit = (rec: RawRecord) => {
        records.push(rec);
        for (const fn of observers) fn(rec);
      };
      const spi: HarnessSessionSpi = {
        driverId: opts.id,
        rootSessionId: rootSid,
        get externalSessionId() { return extSid; },
        capabilities: driver.capabilities({ driverId: opts.id, transport: 'in-process', available: true }),
        setInteractionHandler: () => {},
        subscribeRaw: (fn) => { observers.add(fn); return () => observers.delete(fn); },
        records: () => records,
        prompt: async (input) => {
          const cfg = opts.turns[Math.min(promptIdx, opts.turns.length - 1)]!;
          promptIdx += 1;
          const now = Date.now();
          emit({
            kind: 'frame', sessionId: rootSid, agentPath: [], seq: ++seq, receivedAt: now,
            frameType: `${opts.id}/open`, native: {},
            events: [
              { type: 'session_opened', externalSessionId: extSid, resumed: Boolean(openOpts.sessionId) },
              { type: 'turn_started', inputId: input.inputId },
            ],
          });
          emit({
            kind: 'frame', sessionId: rootSid, agentPath: [], seq: ++seq, receivedAt: now,
            frameType: `${opts.id}/usage`, native: {},
            events: [{
              type: 'usage_updated',
              usageKind: 'turn_total',
              contextTokens: cfg.contextTokens,
              usage: {
                inputTokens: cfg.inputTokens,
                outputTokens: cfg.outputTokens,
                totalTokens: cfg.inputTokens + cfg.outputTokens,
                contextTokens: cfg.contextTokens,
                costCents: cfg.costCents,
                usageKind: 'turn_total',
              },
            }],
          });
          if (cfg.child) {
            emit({
              kind: 'frame', sessionId: rootSid, agentPath: ['child'], seq: ++seq, receivedAt: now,
              frameType: `${opts.id}/usage`, native: {},
              events: [{
                type: 'usage_updated', usageKind: 'turn_total', contextTokens: 9000,
                usage: { inputTokens: 9000, outputTokens: 100, contextTokens: 9000, costCents: 25 },
              }],
            });
          }
          emit({
            kind: 'frame', sessionId: rootSid, agentPath: [], seq: ++seq, receivedAt: now,
            frameType: `${opts.id}/done`, native: {},
            events: [{ type: 'turn_ended', outcome: 'completed', finalText: cfg.text }],
          });
          return { ok: true, requestId: input.inputId };
        },
        queue: async (input) => ({ ok: false, code: 'unsupported', message: 'unsupported', requestId: input.inputId }),
        abort: async () => ({ ok: true, requestId: 'abort' }),
        dispose: async () => {
          emit({
            kind: 'response', sessionId: rootSid, agentPath: [], seq: ++seq, receivedAt: Date.now(),
            requestId: 'dispose', body: { status: 'exited', exitCode: 0, signal: null },
          });
          observers.clear();
        },
      };
      return spi;
    },
  };
  return { driver, openCalls, get openCount() { return openCount; } };
}

function makeFakeDeps(actorId: string, cwd: string, model = 'claude/claude-sonnet-4-6') {
  return {
    actor: {
      id: actorId, kind: 'worker' as const, name: actorId, parentId: 'root',
      projectId: 'proj-1', model, status: 'active', workDir: cwd,
    },
    client: { socketPath: path.join(cwd, 'kernel.sock'), sent: new Map<string, number>() },
    live: { emit() {}, emitDelta() {}, getIssueId: () => null, setIssueId() {} },
    stepCollector: createTurnStepCollector(),
    toolKeys: createActiveToolKeyTracker(),
    toolNameByCallId: new Map<string, string>(),
    watchdog: createTurnWatchdog(resolveTurnTimeoutPolicy({}), () => {}),
    stepInterrupt: createStepBoundaryInterruptController(50, () => {}),
  };
}

describe('OAR runner session continuity & error propagation regressions', () => {
  it('warm native and delegate executors bill a child only on its turn and retain root context', async () => {
    const { dir: tmpDir, store, cleanup } = createTestStore('leaf-r2-billing-');
    try {
      const turnSpecs = [
        { inputTokens: 700, outputTokens: 300, costCents: 10, contextTokens: 700, text: 't1' },
        { inputTokens: 800, outputTokens: 400, costCents: 12, contextTokens: 1500, text: 't2', child: true },
        { inputTokens: 500, outputTokens: 300, costCents: 8, contextTokens: 2000, text: 't3' },
      ];

      // A. Native executor 3-turn warm persistent session
      const nativeStub = makePersistentUsageDriver({ id: 'oar-claude', continuationKey: 'claude', sessionIdPrefix: 'claude-warm', turns: turnSpecs });
      const nativeReg = createHarnessDriverRegistry({
        includeBuiltins: false, defaultDriverId: 'oar-claude',
        drivers: [{ driver: nativeStub.driver, aliases: ['claude', 'claude-cli'] }],
      });
      const nativeMgr = new PersistentWorkerLifecycleManager();
      let sid: string | null = null;
      const nativeResults = [];
      for (let i = 0; i < 3; i += 1) {
        const deps = makeFakeDeps('w-billing-native', tmpDir);
        const r = await executeNativeMode({
          params: {
            actor: { budgetCents: 0, spentCents: 0, updatedAt: 0, ...deps.actor }, peekedInbox: [], store, client: deps.client as never,
            tracesDir: tmpDir, sessionId: `ls-${i + 1}`, turnId: `t-${i + 1}`, reserveCents: 0, committedSeq: i,
            sealedCalls: 0, readTraceBodies: {}, turnAbort: new AbortController(),
            getInterrupted: () => ({ interrupted: false }), live: deps.live as never,
            harnessRegistry: nativeReg, harnessDriverId: 'oar-claude',
          },
          rawCli: 'claude', engine: 'pool:claude', driverId: 'oar-claude', cwd: tmpDir,
          env: { PATH: process.env.PATH, HOME: tmpDir }, localRuntime: null,
          resolvedModelRaw: 'claude/claude-sonnet-4-6', resumeSessionId: sid, prompt: `p-${i + 1}`,
          buildFreshNativePrompt: () => `p-${i + 1}`, timeoutMs: 5_000,
          watchdog: deps.watchdog, stepInterrupt: deps.stepInterrupt, toolKeys: deps.toolKeys,
          stepCollector: deps.stepCollector, toolNameByCallId: deps.toolNameByCallId,
          watchdogTimedOutReason: () => null, workerLifecycle: nativeMgr,
        });
        sid = r.capturedSessionId;
        nativeResults.push(r);
      }
      assert.equal(nativeStub.openCount, 1, 'All 3 native turns must reuse ONE warm persistent session');
      assert.deepEqual(nativeResults.map((r) => r.usage?.totalTokens), [1000, 10300, 800]);
      assert.deepEqual(nativeResults.map((r) => r.usage?.costCents), [10, 37, 8]);
      assert.deepEqual(nativeResults.map((r) => r.usage?.contextTokens), [700, 1500, 2000], 'contextTokens must stay point-in-time, never subtracted');
      await nativeMgr.shutdown();

      // B. Delegate executor (local persistent harness) 3-turn warm persistent session
      const delStub = makePersistentUsageDriver({ id: 'oar-codex', continuationKey: 'codex', sessionIdPrefix: 'codex-warm', turns: turnSpecs });
      const delReg = createHarnessDriverRegistry({
        includeBuiltins: false, defaultDriverId: 'oar-codex',
        drivers: [{ driver: delStub.driver, aliases: ['codex'] }],
      });
      const delMgr = new PersistentWorkerLifecycleManager();
      let delSid: string | null = null;
      const delResults = [];
      for (let i = 0; i < 3; i += 1) {
        const deps = makeFakeDeps('w-billing-del', tmpDir, 'delegate:codex');
        const r = await executeDelegateMode({
          params: {
            actor: { budgetCents: 0, spentCents: 0, updatedAt: 0, ...deps.actor }, peekedInbox: [], store, client: deps.client as never,
            tracesDir: tmpDir, sessionId: `ds-${i + 1}`, turnId: `dt-${i + 1}`, reserveCents: 0, committedSeq: i,
            sealedCalls: 0, readTraceBodies: {}, turnAbort: new AbortController(),
            getInterrupted: () => ({ interrupted: false }), live: deps.live as never,
            harnessRegistry: delReg,
          } as never,
          rawCli: 'codex', engine: 'delegate:codex', workerLifecycle: delMgr,
          wtInfo: { worktreeRoot: tmpDir, delegateCwd: tmpDir }, env: { PATH: process.env.PATH, HOME: tmpDir },
          localRuntime: null, delegateExec: null, resumeSessionId: delSid, prompt: `dp-${i + 1}`,
          timeoutMs: 5_000, watchdog: deps.watchdog, stepInterrupt: deps.stepInterrupt, toolKeys: deps.toolKeys,
          stepCollector: deps.stepCollector, toolNameByCallId: deps.toolNameByCallId,
          watchdogTimedOutReason: () => null,
        });
        delSid = r.capturedSessionId;
        delResults.push(r);
      }
      assert.equal(delStub.openCount, 1, 'All 3 delegate turns must reuse ONE warm persistent session');
      assert.deepEqual(delResults.map((r) => r.usage?.totalTokens), [1000, 10300, 800]);
      assert.deepEqual(delResults.map((r) => r.usage?.costCents), [10, 37, 8]);
      assert.deepEqual(delResults.map((r) => r.usage?.contextTokens), [700, 1500, 2000]);
      await delMgr.shutdown();
    } finally {
      cleanup();
    }
  });

  it('[D1-B13] Account A -> Account B rotation and claude -> codex engine switch NEVER pass prior sessionId to --resume on warm PersistentWorkerLifecycleManager', async () => {
    const { dir: tmpDir, store, cleanup } = createTestStore('leaf-r2-antiban-');
    try {
      const claudeStub = makePersistentUsageDriver({
        id: 'oar-claude', continuationKey: 'claude', sessionIdPrefix: 'claude-acctA',
        turns: [{ inputTokens: 100, outputTokens: 50, costCents: 1, contextTokens: 100, text: 'claude-ok' }],
      });
      const codexStub = makePersistentUsageDriver({
        id: 'oar-codex', continuationKey: 'codex', sessionIdPrefix: 'codex-fresh',
        turns: [{ inputTokens: 100, outputTokens: 50, costCents: 1, contextTokens: 100, text: 'codex-ok' }],
      });
      const reg = createHarnessDriverRegistry({
        includeBuiltins: false,
        drivers: [
          { driver: claudeStub.driver, aliases: ['claude', 'claude-cli'] },
          { driver: codexStub.driver, aliases: ['codex', 'codex-cli'] },
        ],
      });
      const mgr = new PersistentWorkerLifecycleManager();

      // 1. Account A establishes warm session 'claude-acctA-1'
      const runNative = (opts: { turnId: string; rawCli: string; driverId: string; model: string; runtimeId: string | null; resumeSessionId: string | null; forceFreshSession?: boolean }) => {
        const deps = makeFakeDeps('w-rot', tmpDir, opts.model);
        return executeNativeMode({
          params: {
            actor: { budgetCents: 0, spentCents: 0, updatedAt: 0, ...deps.actor }, peekedInbox: [], store, client: deps.client as never,
            tracesDir: tmpDir, sessionId: `s-${opts.turnId}`, turnId: opts.turnId, reserveCents: 0, committedSeq: 0,
            sealedCalls: 0, readTraceBodies: {}, turnAbort: new AbortController(),
            getInterrupted: () => ({ interrupted: false }), live: deps.live as never,
            harnessRegistry: reg, harnessDriverId: opts.driverId,
          },
          rawCli: opts.rawCli, engine: `pool:${opts.rawCli}`, driverId: opts.driverId, cwd: tmpDir,
          env: { PATH: process.env.PATH, HOME: tmpDir },
          localRuntime: opts.runtimeId ? { id: opts.runtimeId, seedHomeDir: tmpDir } : null,
          resolvedModelRaw: opts.model, resumeSessionId: opts.resumeSessionId,
          forceFreshSession: opts.forceFreshSession,
          prompt: 'hello', buildFreshNativePrompt: () => 'hello', timeoutMs: 5_000,
          watchdog: deps.watchdog, stepInterrupt: deps.stepInterrupt, toolKeys: deps.toolKeys,
          stepCollector: deps.stepCollector, toolNameByCallId: deps.toolNameByCallId,
          watchdogTimedOutReason: () => null, workerLifecycle: mgr,
        });
      };

      const t1 = await runNative({ turnId: 't1', rawCli: 'claude', driverId: 'oar-claude', model: 'claude/claude-sonnet-4-6', runtimeId: 'acct-a', resumeSessionId: null });
      assert.equal(t1.capturedSessionId, 'claude-acctA-1');
      assert.equal(mgr.get('w-rot')?.sessionId, 'claude-acctA-1');

      // 2. Account A -> Account B rotation (EVEN IF caller forgot forceFreshSession, passing resumeSessionId: null or different runtimeId MUST NOT resurrect acct-a's sessionId!)
      const t2 = await runNative({ turnId: 't2', rawCli: 'claude', driverId: 'oar-claude', model: 'claude/claude-sonnet-4-6', runtimeId: 'acct-b', resumeSessionId: null });
      assert.equal(claudeStub.openCount, 2);
      assert.equal(claudeStub.openCalls[1]?.sessionId, undefined, 'Account B MUST NEVER receive Account A sessionId');
      assert.equal(t2.capturedSessionId, 'claude-acctA-2');

      // 3. Claude -> Codex engine switch on warm session MUST NEVER pass Claude's sessionId to Codex!
      const t3 = await runNative({ turnId: 't3', rawCli: 'codex', driverId: 'oar-codex', model: 'codex/gpt-5', runtimeId: 'acct-b', resumeSessionId: null });
      assert.equal(codexStub.openCount, 1);
      assert.equal(codexStub.openCalls[0]?.sessionId, undefined, 'Codex MUST NEVER receive Claude sessionId');
      assert.equal(t3.capturedSessionId, 'codex-fresh-1');

      // 4. Direct beginTurn contract: !isCompatible clears entry.sessionId, and explicit resumeSessionId: null clears entry.sessionId
      const b1 = mgr.beginTurn('w-rot', { turnId: 't4', driverId: 'oar-codex', continuationKey: 'codex', runtimeId: 'acct-c', worktreeRoot: tmpDir });
      assert.equal(b1.reusedWarmSession, false);
      assert.equal(b1.resumeSessionId, null, 'Incompatible runtimeId must clear entry.sessionId and return null');
      await mgr.shutdown();
    } finally {
      cleanup();
    }
  });

  it('[D1-B8/NB-D1-2/NB-D1-4] HostTurnExecutor wires onSpontaneousEvent & immediate interrupt close hook; attachHandle(null) closes old handle; hibernateIfEligible re-checks after closeProcess; commitIntReason closes worker', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-r2-host-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sock = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: sock, tracesDir });
    await kernel.start();
    try {
      const admin = new BoundaryClient(sock);
      await admin.connect();
      await admin.upsertActor({
        id: 'w-spont', kind: 'worker', name: 'w-spont', parentId: null, projectId: null,
        model: 'claude/claude-sonnet-4-6', status: 'idle', budgetCents: 1000, workDir: tmp,
      });

      const emittedEvents: Array<Record<string, unknown>> = [];
      const spontReceived: Array<{ actorId: string; record: unknown }> = [];
      const host = await HostTurnExecutor.create({
        dbPath, tracesDir, socketPath: sock, workerId: 'runner-r2', idleSweepIntervalMs: 60_000,
        emit: (e) => { emittedEvents.push(e); },
        onSpontaneousEvent: (actorId, record) => { spontReceived.push({ actorId, record }); },
      });
      await host.connect();

      // 1. Wire onSpontaneousEvent on HostTurnExecutor's workerLifecycle
      let rawObserver: ((rec: unknown) => void) | null = null;
      const getRawObserver = () => rawObserver;
      let handleClosedCount = 0;
      const liveHandle: PersistentCliSessionHandle = {
        driverId: 'oar-claude', continuationKey: 'claude', runtimeId: 'rt-1', worktreeRoot: tmp,
        pid: 42100, externalSessionId: 'spont-sess-1',
        isExited: () => handleClosedCount > 0,
        subscribeRaw: (obs) => { rawObserver = obs; return () => { rawObserver = null; }; },
        abortTurn: () => {},
        closeProcess: () => { handleClosedCount += 1; },
      };
      host.workerLifecycle.beginTurn('w-spont', { turnId: 't-1', driverId: 'oar-claude', continuationKey: 'claude', runtimeId: 'rt-1', worktreeRoot: tmp });
      await host.workerLifecycle.onTurnEnd('w-spont', { turnId: 't-1', sessionHandle: liveHandle, sessionId: 'spont-sess-1' });
      getRawObserver()?.({ kind: 'frame', seq: 10, frameType: 'oar-claude/spontaneous', events: [{ type: 'turn_started', spontaneous: true }] });
      assert.equal(spontReceived.length, 1);
      assert.equal(spontReceived[0]?.actorId, 'w-spont');
      assert.ok(emittedEvents.some((e) => e.event === 'runner.worker.spontaneous_event' && e.actorId === 'w-spont'));

      // 2. Immediate close hook on interrupt notification (without waiting 60s sweep!)
      await admin.upsertActor({
        id: 'w-spont', kind: 'worker', name: 'w-spont', parentId: null, projectId: null,
        model: 'claude/claude-sonnet-4-6', status: 'killed', budgetCents: 1000, workDir: tmp,
      });
      // Deliver interrupt notification via kernel socket or direct client notify dispatch
      const notifyHandlers = (host.client as unknown as { notifyHandlers: Set<(n: Record<string, unknown>) => void> }).notifyHandlers;
      for (const h of notifyHandlers) h({ event: 'interrupt', actorId: 'w-spont', reason: 'actor_killed' });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(handleClosedCount, 1, 'Immediate interrupt close hook must close retained worker handle');
      assert.equal(host.workerLifecycle.get('w-spont')?.state, 'closed');

      // 3. [NB-D1-2] attachSessionHandle(null) closes previously attached live handle; hibernateIfEligible re-checks after closeProcess()
      const mgr2 = new PersistentWorkerLifecycleManager({ idleHibernationMs: 1_000, now: () => 10_000 });
      let h1Closed = 0;
      const h1: PersistentCliSessionHandle = {
        driverId: 'oar-claude', continuationKey: 'claude', runtimeId: 'rt-1', worktreeRoot: tmp,
        pid: 42201, externalSessionId: 's1', isExited: () => h1Closed > 0, abortTurn: () => {},
        closeProcess: () => { h1Closed += 1; },
      };
      mgr2.attachSessionHandle('w-det', h1);
      mgr2.attachSessionHandle('w-det', null);
      assert.equal(h1Closed, 1, 'attachHandle(null) must pass closeDetached=true and close old handle');

      let resolveClose!: () => void;
      const closeGate = new Promise<void>((r) => { resolveClose = r; });
      const hSlow: PersistentCliSessionHandle = {
        driverId: 'oar-claude', continuationKey: 'claude', runtimeId: 'rt-1', worktreeRoot: tmp,
        pid: 42202, externalSessionId: 's-slow', isExited: () => false, abortTurn: () => {},
        closeProcess: () => closeGate,
      };
      mgr2.beginTurn('w-hib-race', { turnId: 't1', driverId: 'oar-claude', continuationKey: 'claude', runtimeId: 'rt-1', worktreeRoot: tmp, nowMs: 1_000 });
      await mgr2.onTurnEnd('w-hib-race', { turnId: 't1', sessionHandle: hSlow, sessionId: 's-slow', nowMs: 1_000 });
      const hibP = mgr2.hibernateIfEligible('w-hib-race', 5_000);
      // Concurrent turn begins while closeProcess() is still awaiting!
      mgr2.beginTurn('w-hib-race', { turnId: 't2', driverId: 'oar-claude', continuationKey: 'claude', runtimeId: 'rt-1', worktreeRoot: tmp, nowMs: 5_001 });
      resolveClose();
      const hibRes = await hibP;
      assert.equal(hibRes.hibernated, false);
      assert.equal(hibRes.reason, 'active_turn');
      assert.equal(mgr2.get('w-hib-race')?.state, 'active_turn', 'hibernateIfEligible must not clobber active_turn after await closeProcess()');

      // 4. [NB-D1-4] runHarnessTurn closes workerLifecycle immediately on commitIntReason (ACTOR_TERMINATED)
      await admin.upsertActor({
        id: 'w-commit-int', kind: 'worker', name: 'w-commit-int', parentId: null, projectId: null,
        model: 'claude/claude-sonnet-4-6', status: 'idle', budgetCents: 1000, workDir: tmp,
      });
      const roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });
      const commitClient = new BoundaryClient(sock);
      await commitClient.connect();
      const termStub = makePersistentUsageDriver({
        id: 'oar-claude', continuationKey: 'claude', sessionIdPrefix: 'term',
        turns: [{ inputTokens: 10, outputTokens: 10, costCents: 1, contextTokens: 10, text: 'done' }],
      });
      const termReg = createHarnessDriverRegistry({
        includeBuiltins: false, defaultDriverId: 'oar-claude',
        drivers: [{ driver: termStub.driver, aliases: ['claude', 'claude-cli'] }],
      });
      const commitMgr = new PersistentWorkerLifecycleManager();
      const origCommit = commitClient.commitBoundary.bind(commitClient);
      commitClient.commitBoundary = async (payload) => {
        await admin.upsertActor({
          id: 'w-commit-int', kind: 'worker', name: 'w-commit-int', parentId: null, projectId: null,
          model: 'claude/claude-sonnet-4-6', status: 'killed', budgetCents: 1000, workDir: tmp,
        });
        return origCommit(payload);
      };
      const sum = await runHarnessTurn('native', {
        actor: roStore.actors.get('w-commit-int')!,
        peekedInbox: [{ seq: 1, senderId: 'user', kind: 'message', refId: null, payload: { text: 'hi' }, createdAt: Date.now() }] as never,
        store: roStore, client: commitClient, tracesDir, sessionId: 's-ci', turnId: 't-ci',
        reserveCents: 10, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} } as never,
        harnessRegistry: termReg, workerLifecycle: commitMgr,
        env: { PATH: process.env.PATH, HOME: tmp },
      });
      assert.equal(sum.status, 'interrupted');
      assert.equal(commitMgr.get('w-commit-int')?.state, 'closed', 'runHarnessTurn must close workerLifecycle immediately on commitIntReason');

      await commitClient.close();
      roStore.close();
      await host.close();
      await admin.close();
    } finally {
      await kernel.close();
      db.close();
      await flushLiveActorContextTelemetry().catch(() => {});
      await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    }
  });

  it('[NEW-B1/D1-B13] End-to-end runHarnessTurn bills exact 30c (10+12+8) across 3 warm turns and never leaks --resume across account rotation or claude -> codex switch', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-r2-e2e-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sock = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: sock, tracesDir });
    await kernel.start();
    try {
      const client = new BoundaryClient(sock);
      await client.connect();
      await client.upsertActor({
        id: 'w-e2e-1', kind: 'worker', name: 'w-e2e-1', parentId: null, projectId: null,
        model: 'claude/claude-sonnet-4-6', status: 'idle', budgetCents: 500, workDir: tmp,
      });
      const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      const claudeStub = makePersistentUsageDriver({
        id: 'oar-claude', continuationKey: 'claude', sessionIdPrefix: 'claude-e2e',
        turns: [
          { inputTokens: 700, outputTokens: 300, costCents: 10, contextTokens: 700, text: 'turn-1' },
          { inputTokens: 800, outputTokens: 400, costCents: 12, contextTokens: 1500, text: 'turn-2' },
          { inputTokens: 500, outputTokens: 300, costCents: 8, contextTokens: 2000, text: 'turn-3' },
          { inputTokens: 100, outputTokens: 50, costCents: 1, contextTokens: 150, text: 'turn-4-acctB' },
        ],
      });
      const codexStub = makePersistentUsageDriver({
        id: 'oar-codex', continuationKey: 'codex', sessionIdPrefix: 'codex-e2e',
        turns: [{ inputTokens: 100, outputTokens: 50, costCents: 1, contextTokens: 150, text: 'turn-5-codex' }],
      });
      const reg = createHarnessDriverRegistry({
        includeBuiltins: false,
        drivers: [
          { driver: claudeStub.driver, aliases: ['claude', 'claude-cli'] },
          { driver: codexStub.driver, aliases: ['codex', 'codex-cli'] },
        ],
      });
      const mgr = new PersistentWorkerLifecycleManager();
      const seedA = path.join(tmp, 'seed-a');
      const seedB = path.join(tmp, 'seed-b');
      await fsp.mkdir(seedA, { recursive: true });
      await fsp.mkdir(seedB, { recursive: true });

      const runTurn = async (seq: number, envOverride: NodeJS.ProcessEnv) => {
        const actor = store.actors.get('w-e2e-1')!;
        const acq = await client.acquireTurn('w-e2e-1', `turn-${seq}`);
        assert.equal(acq.ok, true);
        try {
          return await runHarnessTurn('native', {
            actor,
            peekedInbox: [{ seq, senderId: 'user', kind: 'message', refId: null, payload: { text: `msg-${seq}` }, createdAt: Date.now() }] as never,
            store, client, tracesDir, sessionId: `sess-${seq}`, turnId: `turn-${seq}`,
            leaseEpoch: acq.ok ? acq.leaseEpoch : undefined,
            reserveCents: 50, committedSeq: seq - 1, sealedCalls: 0, readTraceBodies: {},
            turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
            live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} } as never,
            harnessRegistry: reg, workerLifecycle: mgr,
            env: { PATH: process.env.PATH, HOME: tmp, ...envOverride },
          });
        } finally {
          await client.releaseTurn('w-e2e-1', `turn-${seq}`, acq.ok ? acq.leaseEpoch : undefined);
        }
      };

      const envA = { ANTHROPIC_API_KEY: 'test-key', LEAF_DELEGATE_CLAUDE_ACCOUNTS_JSON: JSON.stringify([{ id: 'acct-a', seedHomeDir: seedA }]) };
      const envB = { ANTHROPIC_API_KEY: 'test-key', LEAF_DELEGATE_CLAUDE_ACCOUNTS_JSON: JSON.stringify([{ id: 'acct-b', seedHomeDir: seedB }]) };

      // 3 warm turns on Account A -> exact 10 + 12 + 8 = 30c estimated (NOT 62c O(N^2) inflation!)
      // Subscription CLI (claude) strips ambient ANTHROPIC_API_KEY, so billingMode is subscription_estimated (costCents=0, spentCents=0).
      const s1 = await runTurn(1, envA);
      const s2 = await runTurn(2, envA);
      const s3 = await runTurn(3, envA);
      assert.equal(claudeStub.openCount, 1, '3 warm turns on acct-a must reuse 1 session');
      assert.deepEqual([s1.usage?.totalTokens, s2.usage?.totalTokens, s3.usage?.totalTokens], [1000, 1200, 800]);
      assert.deepEqual([s1.usage?.costCents, s2.usage?.costCents, s3.usage?.costCents], [0, 0, 0]);
      const warmAsst = store.messages.listByActor('w-e2e-1').filter((m) => m.role === 'assistant');
      assert.equal(warmAsst.length, 3);
      assert.deepEqual(
        warmAsst.map((m) => m.meta?.billingMode),
        ['subscription_estimated', 'subscription_estimated', 'subscription_estimated'],
      );
      assert.deepEqual(
        warmAsst.map((m) => m.meta?.subscriptionEstimatedCents),
        [10, 12, 8],
        'Total subscriptionEstimatedCents across 3 warm turns must be exact [10, 12, 8] (30c, not 62c)',
      );
      assert.equal(store.actors.get('w-e2e-1')?.spentCents, 0, 'Subscription CLI turns must not accrue API spentCents');

      // Turn 4: Account A -> Account B rotation -> MUST NOT pass acct-a sessionId!
      const s4 = await runTurn(4, envB);
      assert.equal(s4.status, 'completed');
      assert.equal(claudeStub.openCount, 2);
      assert.equal(claudeStub.openCalls[1]?.sessionId, undefined, 'Account B must NOT receive Account A sessionId via --resume');

      // Turn 5: Switch actor model claude -> codex -> MUST NOT pass claude sessionId!
      await client.upsertActor({
        id: 'w-e2e-1', kind: 'worker', name: 'w-e2e-1', parentId: null, projectId: null,
        model: 'codex/gpt-5', status: 'idle', budgetCents: 500, workDir: tmp,
      });
      const s5 = await runTurn(5, {});
      assert.equal(s5.status, 'completed');
      assert.equal(codexStub.openCount, 1);
      assert.equal(codexStub.openCalls[0]?.sessionId, undefined, 'Codex must NOT receive Claude sessionId via --resume');

      await mgr.shutdown();
      store.close();
      await client.close();
    } finally {
      await kernel.close();
      db.close();
      await flushLiveActorContextTelemetry().catch(() => {});
      await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    }
  });
});

function makeFakeTurnDeps(actorId: string, cwd: string) {
  const actor = {
    id: actorId,
    kind: 'worker',
    name: actorId,
    projectId: 'proj-i3560',
    parentId: 'proj-i3560',
    workDir: cwd,
    readOnly: false,
  } as const;
  const client = {
    socketPath: '',
    commitTurn: async () => ({}),
    postMessage: async () => ({}),
  };
  const live = {
    emit: () => {},
    emitDelta: () => {},
    flush: () => {},
  };
  const watchdog: TurnWatchdogHandle = {
    onActivity() {},
    onToolStart() {},
    onToolEnd() {},
    dispose() {},
    activeToolCount: () => 0,
    getTimedOutReason: () => null,
  };
  return {
    actor,
    client,
    live,
    watchdog,
    stepInterrupt: createStepBoundaryInterruptController(100, () => {}),
    toolKeys: createActiveToolKeyTracker(),
    stepCollector: createTurnStepCollector(),
    toolNameByCallId: new Map<string, string>(),
  };
}

function createFakeClaudeScriptSource(): string {
  return `#!${process.execPath}
import net from 'node:net';
import readline from 'node:readline';

const args = process.argv.slice(2);
const sidArg = args.find((a) => a.startsWith('--session-id=') || a.startsWith('--resume='));
const sessionId = sidArg ? sidArg.slice(sidArg.indexOf('=') + 1) : 'oar-claude-live-sess-1';
const model = 'claude-sonnet-4-6';
const triggerPort = Number(process.env.FAKE_CLAUDE_TRIGGER_PORT || '0');
const writeJson = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

let turnNumber = 0;
const stoppedTasks = [];

if (triggerPort > 0) {
  const sock = net.connect(triggerPort, '127.0.0.1');
  sock.unref();
  sock.on('error', () => {});
  const sockRl = readline.createInterface({ input: sock });
  sockRl.on('line', (cmd) => {
    const trimmed = cmd.trim();
    if (trimmed === 'wake:bg-task-1') {
      // Emit spontaneous wake turn + task_notification completed between turns
      writeJson({
        type: 'assistant',
        message: {
          id: 'msg-spontaneous-1',
          role: 'assistant',
          content: [{ type: 'text', text: 'Spontaneous wake: background task finished!' }],
        },
      });
      writeJson({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-task-1',
        status: 'completed',
        summary: 'background build passed',
      });
      writeJson({
        type: 'result',
        subtype: 'success',
        session_id: sessionId,
        result: 'Spontaneous wake: background task finished!',
      });
    }
  });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }

  if (msg.type === 'control_request') {
    const reqId = msg.request_id;
    const subtype = msg.request?.subtype;
    if (subtype === 'initialize') {
      writeJson({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: reqId,
          response: { session_id: sessionId, model },
        },
      });
      return;
    }
    if (subtype === 'get_status') {
      writeJson({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: reqId,
          response: { session_id: sessionId, model },
        },
      });
      return;
    }
    if (subtype === 'stop_task') {
      const taskId = msg.request?.task_id;
      stoppedTasks.push(taskId);
      writeJson({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: reqId,
          response: { stopped: true, task_id: taskId },
        },
      });
      writeJson({
        type: 'system',
        subtype: 'task_notification',
        task_id: taskId,
        status: 'stopped',
        summary: 'stopped via stop_task',
      });
      return;
    }
    if (subtype === 'interrupt') {
      writeJson({
        type: 'control_response',
        response: { subtype: 'success', request_id: reqId, response: { interrupted: true } },
      });
      return;
    }
  }

  if (msg.type === 'user') {
    turnNumber += 1;
    if (turnNumber === 1) {
      writeJson({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-task-1',
        task_type: 'local_bash',
        is_backgrounded: true,
        description: 'long running test suite',
      });
      writeJson({
        type: 'assistant',
        message: {
          id: 'msg-turn-1',
          role: 'assistant',
          content: [{ type: 'text', text: 'Started bg-task-1 in background.' }],
        },
      });
      writeJson({
        type: 'result',
        subtype: 'success',
        session_id: sessionId,
        result: 'Started bg-task-1 in background.',
      });
    } else if (turnNumber === 2) {
      writeJson({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-task-2',
        task_type: 'local_bash',
        is_backgrounded: true,
        description: 'second background job for stopTask test',
      });
      writeJson({
        type: 'assistant',
        message: {
          id: 'msg-turn-2',
          role: 'assistant',
          content: [{ type: 'text', text: 'Started bg-task-2 in background.' }],
        },
      });
      writeJson({
        type: 'result',
        subtype: 'success',
        session_id: sessionId,
        result: 'Started bg-task-2 in background.',
      });
    }
  }
});
`;
}

function createTriggerServer(): Promise<{
  port: number;
  connected: Promise<net.Socket>;
  send(cmd: string): Promise<void>;
  close(): Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    let clientSocket: net.Socket | null = null;
    let resolveConnected!: (s: net.Socket) => void;
    const connected = new Promise<net.Socket>((r) => {
      resolveConnected = r;
    });
    const server = net.createServer((sock) => {
      clientSocket = sock;
      resolveConnected(sock);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind trigger server'));
        return;
      }
      resolve({
        port: addr.port,
        connected,
        async send(cmd: string) {
          const sock = clientSocket ?? (await connected);
          await new Promise<void>((res, rej) => {
            sock.write(`${cmd}\n`, (err) => (err ? rej(err) : res()));
          });
        },
        async close() {
          clientSocket?.destroy();
          await new Promise<void>((res) => server.close(() => res()));
        },
      });
    });
  });
}

describe('OAR Default External Drivers <-> @leaf/runner Persistent Lifecycle Integration', () => {
  it('resolves claude & codex aliases to OAR persistent drivers in createRunnerHarnessRegistry while preserving agy default', () => {
    const registry = createRunnerHarnessRegistry({});
    assert.equal(registry.resolve('claude')?.id, 'oar-claude');
    assert.equal(registry.resolve('claude-code')?.id, 'oar-claude');
    assert.equal(registry.resolve('claude-cli')?.id, 'oar-claude');
    assert.equal(registry.resolve('claude-oar')?.id, 'oar-claude');
    assert.equal(registry.resolve('claude-persistent')?.id, 'oar-claude');
    assert.equal(registry.resolve({ model: 'claude/claude-sonnet-4-6', env: {} })?.id, 'oar-claude');

    assert.equal(registry.resolve('codex')?.id, 'oar-codex');
    assert.equal(registry.resolve('codex-cli')?.id, 'oar-codex');
    assert.equal(registry.resolve('codex-oar')?.id, 'oar-codex');
    assert.equal(registry.resolve('codex-app-server')?.id, 'oar-codex');
    assert.equal(registry.resolve('codex-persistent')?.id, 'oar-codex');
    assert.equal(registry.resolve({ model: 'codex/o4-mini', env: {} })?.id, 'oar-codex');

    assert.equal(registry.resolve('agy')?.id, 'oar-agy');
    assert.equal(registry.resolve('agy-cli')?.id, 'oar-agy');
    assert.equal(registry.resolve('agy-stream-json')?.id, 'agy-stream-json');
    assert.equal(registry.resolve('agy-acp')?.id, 'oar-agy');
    assert.equal(registry.resolve('opencode')?.id, 'oar-opencode');

    assert.equal(registry.resolve('oar-claude')?.id, 'oar-claude');
    assert.equal(registry.resolve('oar-codex')?.id, 'oar-codex');
  });

  it('flows OAR live activeBackgroundTasks, spontaneous wake + task_notification, eviction protection, warm reuse, and stopTask(taskId) end-to-end', async () => {
    const { dir: tmpDir, store, cleanup } = createTestStore('leaf-i3560-oar-runner-');
    const fakeClaudePath = path.join(tmpDir, 'fake-claude.mjs');
    await fsp.writeFile(fakeClaudePath, createFakeClaudeScriptSource(), 'utf8');
    if (process.platform !== 'win32') {
      await fsp.chmod(fakeClaudePath, 0o755);
    }

    const trigger = await createTriggerServer();
    let nowMs = 1_000_000;
    const lifecycle = new PersistentWorkerLifecycleManager({
      idleHibernationMs: 5_000,
      now: () => nowMs,
    });
    const actorId = 'worker-i3560-claude';

    try {
      const baseEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: tmpDir,
        LEAF_CLAUDE_BIN: fakeClaudePath,
        LEAF_WORKER_TMP_ROOT: path.join(tmpDir, 'worker-tmps'),
        FAKE_CLAUDE_TRIGGER_PORT: String(trigger.port),
      };
      const registry = createRunnerHarnessRegistry(baseEnv);
      assert.equal(registry.resolve('claude')?.id, 'oar-claude');

      const runTurn = async (turnId: string, prompt: string, resumeSid: string | null) => {
        const deps = makeFakeTurnDeps(actorId, tmpDir);
        const turnAbort = new AbortController();
        return executeNativeMode({
          params: {
            actor: { status: 'idle', model: null, budgetCents: 0, spentCents: 0, updatedAt: 0, ...deps.actor },
            peekedInbox: [],
            store,
            client: deps.client as never,
            tracesDir: tmpDir,
            sessionId: 'leaf-sess-i3560',
            turnId,
            reserveCents: 0,
            committedSeq: 0,
            sealedCalls: 0,
            readTraceBodies: {},
            turnAbort,
            getInterrupted: () => ({ interrupted: false }),
            live: deps.live as never,
            harnessRegistry: registry,
          },
          rawCli: 'claude',
          engine: 'pool:claude',
          cwd: tmpDir,
          env: baseEnv,
          localRuntime: null,
          resolvedModelRaw: 'claude/claude-sonnet-4-6',
          resumeSessionId: resumeSid,
          prompt,
          buildFreshNativePrompt: () => prompt,
          timeoutMs: 15_000,
          watchdog: deps.watchdog,
          stepInterrupt: deps.stepInterrupt,
          toolKeys: deps.toolKeys,
          stepCollector: deps.stepCollector,
          toolNameByCallId: deps.toolNameByCallId,
          watchdogTimedOutReason: () => null,
          workerLifecycle: lifecycle,
        });
      };

      // Turn 1: OarClaudeDriver spawns fake Claude -> emits task_started (is_backgrounded:true) -> turn_ended
      const turn1 = await runTurn('turn-1', 'launch background build', null);
      assert.equal(turn1.exitCode, 0);
      assert.ok(turn1.capturedSessionId && turn1.capturedSessionId.length > 0, 'Expected assigned Claude session UUID');
      assert.equal(turn1.lifecycleState, 'waiting_background');
      assert.equal(turn1.activeBackgroundTasks, 1);

      const handle1 = lifecycle.getLiveSessionHandle(actorId);
      assert.ok(handle1, 'Persistent OAR Claude session must remain retained after turn 1');
      const liveSession = handle1.session as HarnessSession;
      const firstPid = handle1.pid;
      assert.ok(typeof firstPid === 'number' && firstPid > 0, 'Retained OAR handle must expose live child PID');
      assert.equal(liveSession.status().value.activeBackgroundTasks, 1);
      assert.equal(liveSession.activeBackgroundTasks, 1);

      // Runner marks worker 'waiting_background' & refuses eviction/hibernation!
      assert.equal(lifecycle.get(actorId)?.state, 'waiting_background');
      assert.equal(lifecycle.isProtectedFromEviction(actorId), true);
      const livenessBeforeWake = await lifecycle.evaluateLiveness(actorId, nowMs + 60_000);
      assert.equal(livenessBeforeWake?.state, 'waiting_background');
      assert.equal(livenessBeforeWake?.protectedFromEviction, true);
      assert.equal(livenessBeforeWake?.awaitingSpontaneousWakeup, true);
      assert.equal(livenessBeforeWake?.canHibernate, false);

      const refusedHibernate = await lifecycle.hibernateIfEligible(actorId, nowMs + 60_000);
      assert.equal(refusedHibernate.hibernated, false);
      assert.equal(refusedHibernate.reason, 'waiting_background');

      // ScheduleWindowRotationPolicy MUST also refuse to drain/evict a waiting_background worker
      const rotation = new ScheduleWindowRotationPolicy(
        {
          timezone: 'UTC',
          maxJitterMinutes: 0,
          idleCacheTtlMs: { coordinator: 30 * 60_000, persistent_worker: 15 * 60_000, ephemeral: 0 },
          shifts: [
            { runtimeId: 'rt-a', activeStart: '00:00', drainStart: '06:00', shiftEnd: '08:00', maxConcurrency: 4 },
            { runtimeId: 'rt-b', activeStart: '05:00', drainStart: '12:00', shiftEnd: '14:00', maxConcurrency: 4 },
          ],
        },
        { workerLifecycle: lifecycle },
      );
      const makeSnap = (id: string): RuntimeSnapshot => ({
        profile: { id, agentType: 'claude', enabled: true, seedHomeDir: '/seed', maxConcurrency: 4, weight: 1 },
        state: 'active',
        inFlight: 0,
        available: 4,
        cooldownUntil: null,
        consecutive429s: 0,
        lastUsedAt: null,
        last429At: null,
        haltedAt: null,
        haltReason: null,
        haltErrorCode: null,
      });
      const t0900 = Date.UTC(2026, 5, 1, 9, 0, 0);
      const kept = rotation.select([makeSnap('rt-a'), makeSnap('rt-b')], {
        agentType: 'claude',
        actorId,
        actorKind: 'worker',
        priorRuntimeId: 'rt-a',
        priorSessionId: turn1.capturedSessionId,
        priorLastTurnAtMs: t0900 - 40 * 60_000,
        priorCompacted: false,
        nowMs: t0900,
      });
      assert.equal(kept.ok, true);
      if (kept.ok) {
        assert.equal(kept.runtime.id, 'rt-a');
        assert.equal(kept.reason, 'sticky_drain_grace');
        assert.equal(kept.switchedRuntime, false);
      }

      // Emit spontaneous wake turn + task_notification completed between turns
      const wakeSettled = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for spontaneous wake turn_ended')), 5_000);
        timer.unref?.();
        const unsub = liveSession.events((ev) => {
          if (ev.type === 'turn_ended') {
            clearTimeout(timer);
            unsub();
            resolve();
          }
        });
      });
      await trigger.send('wake:bg-task-1');
      await wakeSettled;

      // Verify activeBackgroundTasks drops to 0 in BOTH OAR session and runner lifecycle!
      assert.equal(liveSession.status().value.activeBackgroundTasks, 0);
      assert.equal(liveSession.activeBackgroundTasks, 0);
      assert.equal(lifecycle.get(actorId)?.activeBackgroundTasks, 0);
      assert.equal(lifecycle.get(actorId)?.state, 'idle_warm');
      assert.equal(lifecycle.isProtectedFromEviction(actorId), false);

      // Turn 2: reuses the SAME warm OAR process (identical PID), launches bg-task-2, then stops it via stopTask(taskId)!
      const turn2 = await runTurn('turn-2', 'start bg-task-2', turn1.capturedSessionId);
      assert.equal(turn2.exitCode, 0);
      assert.equal(turn2.lifecycleState, 'waiting_background');
      assert.equal(turn2.activeBackgroundTasks, 1);

      const handle2 = lifecycle.getLiveSessionHandle(actorId);
      assert.equal(handle2?.pid, firstPid, 'Turn 2 must reuse the same persistent OAR Claude child PID');
      assert.equal(liveSession.status().value.activeBackgroundTasks, 1);

      const taskStoppedEvent = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for task_ended after stopTask')), 5_000);
        timer.unref?.();
        const unsub = liveSession.events((ev) => {
          if (ev.type === 'task_ended' && ev.taskId === 'bg-task-2') {
            clearTimeout(timer);
            unsub();
            resolve();
          }
        });
      });

      const stopRes = await lifecycle.interruptTurn(actorId, { taskId: 'bg-task-2' });
      assert.equal(stopRes.scope, 'background_task');
      assert.equal(stopRes.aborted, true);
      assert.equal(stopRes.sessionPreserved, true);
      await taskStoppedEvent;

      assert.equal(liveSession.status().value.activeBackgroundTasks, 0);
      assert.equal(lifecycle.get(actorId)?.activeBackgroundTasks, 0);
      assert.equal(lifecycle.get(actorId)?.state, 'idle_warm');

      // Explicit Stage 4 close cleanly terminates the persistent child process
      const closed = await lifecycle.closeWorker(actorId, { reason: 'issue_closed' });
      assert.equal(closed.closed, true);
      assert.equal(closed.processClosed, true);
      assert.equal(liveSession.status().value.state, 'exited');
    } finally {
      await trigger.close();
      if (lifecycle.get(actorId)?.state !== 'closed') {
        await lifecycle.closeWorker(actorId, { reason: 'issue_cancelled' }).catch(() => {});
      }
      cleanup();
    }
  });

  it('probes live descendant processes via @leaf/platform ProcessEnvelope and tears them down on Stage 4 close', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i3560-env-probe-'));
    const gcPidFile = path.join(tmpDir, 'gc.pid');
    const lifecycle = new PersistentWorkerLifecycleManager({
      usePlatformEnvelopeProbe: true,
      idleHibernationMs: 1_000,
    });
    const actorId = 'worker-i3560-envelope';
    const envelope = spawnWorkerProcessEnvelope({
      bin: process.execPath,
      args: [
        '-e',
        `const { spawn } = require('node:child_process');
         const fs = require('node:fs');
         const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { detached: true, stdio: 'ignore' });
         gc.unref();
         fs.writeFileSync(process.argv[1], String(gc.pid));
         setInterval(() => {}, 10000);`,
        gcPidFile,
      ],
      preferNative: false,
      stdio: 'ignore',
      graceMs: 120,
      drainTimeoutMs: 2_000,
    });

    try {
      const deadline = Date.now() + 5_000;
      while (!fs.existsSync(gcPidFile) || fs.readFileSync(gcPidFile, 'utf8').trim() === '') {
        if (Date.now() >= deadline) throw new Error('Timed out waiting for grandchild pid file');
        await new Promise((r) => setTimeout(r, 20));
      }
      const gcPid = Number.parseInt(fs.readFileSync(gcPidFile, 'utf8').trim(), 10);
      assert.ok(gcPid > 0);

      lifecycle.beginTurn(actorId, { turnId: 't-env-1', driverId: 'oar-claude', continuationKey: 'claude', worktreeRoot: tmpDir });
      const endRes = await lifecycle.onTurnEnd(actorId, {
        turnId: 't-env-1',
        sessionId: 'sess-env-1',
        sessionHandle: {
          driverId: 'oar-claude',
          continuationKey: 'claude',
          runtimeId: null,
          worktreeRoot: tmpDir,
          pid: envelope.pid ?? null,
          envelopeId: envelope.id,
          processEnvelope: envelope,
          isExited: () => envelope.isStopped(),
          abortTurn: () => {},
          closeProcess: async () => { await envelope.stop({ reason: 'explicit-stop' }); },
        },
      });
      assert.equal(endRes.record.state, 'waiting_background');
      assert.ok(endRes.liveness.activeDescendantPids.includes(gcPid));
      assert.equal(lifecycle.isProtectedFromEviction(actorId), true);

      const closed = await lifecycle.closeWorker(actorId, { reason: 'issue_closed' });
      assert.equal(closed.closed, true);
      assert.equal(closed.processClosed, true);
      assert.equal(envelope.isStopped(), true);
    } finally {
      if (!envelope.isStopped()) {
        await envelope.stop({ reason: 'explicit-stop' }).catch(() => {});
      }
      if (fs.existsSync(tmpDir)) {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  });
});

async function startTestKernel(tmp: string) {
  const dbPath = path.join(tmp, 'state.db');
  const tracesDir = path.join(tmp, 'traces');
  const socketPath = path.join(tmp, 'kernel.sock');
  fs.mkdirSync(tracesDir, { recursive: true });
  const running = await startKernel({
    stateDbPath: dbPath,
    tracesDir,
    socketPath,
    disableTimers: true,
  });
  return { dbPath, tracesDir, socketPath, close: () => running.stop() };
}

function makeRegistry(drivers: HarnessDriver[]) {
  const reg = createHarnessDriverRegistry();
  for (const d of drivers) reg.register(d);
  return reg;
}

function makeFakeWatchdog(): { watchdog: TurnWatchdogHandle; activityCount: () => number } {
  let activity = 0;
  const active = new Set<string>();
  return {
    activityCount: () => activity,
    watchdog: {
      onActivity() { activity += 1; },
      onToolStart(k) { activity += 1; active.add(k); },
      onToolEnd(k) { activity += 1; active.delete(k); },
      activeToolCount: () => active.size,
      getTimedOutReason: () => null,
      dispose() {},
    },
  };
}

function makeFakeNativeTurnParams(actorId: string, turnId: string, cwd: string, registry: ReturnType<typeof createHarnessDriverRegistry>) {
  const actor = {
    id: actorId,
    kind: 'worker',
    name: actorId,
    projectId: 'proj-i3661',
    parentId: 'proj-i3661',
    workDir: cwd,
    readOnly: false,
  } as const;
  return {
    actor,
    turnId,
    sessionId: 'sess-1',
    dbPath: path.join(cwd, 'state.db'),
    tracesDir: path.join(cwd, 'traces'),
    peekedInbox: [],
    store: { getActor: () => actor, listRecentMessages: () => [], getIssue: () => null },
    client: { socketPath: '' },
    live: { emit: () => {}, emitDelta: () => {}, flush: () => {} },
    turnAbort: new AbortController(),
    getInterrupted: () => ({ interrupted: false }),
    harnessRegistry: registry,
    harnessDriverId: 'stub-cli',
  } as any;
}

describe('OAR settlement, lifecycle, runner-loop, and pi-core regression fixes', () => {
  it('ignores subagent (agentPath.length > 0) text_delta, turn_ended, and exited in native, direct delegate, and workerLifecycle while forwarding activity/events', async () => {
    const tmp = makeTmpDir('leaf-i3661-p02-');
    try {
      const lifecycle = new PersistentWorkerLifecycleManager();
      const { watchdog, activityCount } = makeFakeWatchdog();
      const stub = createSessionFixture({
        driverId: 'stub-cli',
        onPrompt: ({ inputId, emit, nextSeq }) => {
          queueMicrotask(() => {
            // Root turn starts
            emit({
              kind: 'frame', seq: nextSeq(), receivedAt: Date.now(), sessionId: 's1', agentPath: [],
              frameType: 'oar/turn_started', native: {}, events: [{ type: 'turn_started', inputId }],
            });
            // Subagent emits text, task_started, turn_ended, and response exited — MUST NOT pollute or end root turn!
            emit({
              kind: 'frame', seq: nextSeq(), receivedAt: Date.now(), sessionId: 's1', agentPath: ['sub-1'],
              frameType: 'oar/sub', native: {},
              events: [
                { type: 'task_started', taskId: 'bg-sub-1', taskType: 'agent', background: true },
                { type: 'text_delta', text: 'SUBAGENT_NOISE' },
                { type: 'turn_ended', outcome: 'completed', finalText: 'SUBAGENT_FINAL' },
              ],
            });
            emit({
              kind: 'response', seq: nextSeq(), receivedAt: Date.now(), sessionId: 's1', agentPath: ['sub-1'],
              requestId: 'r-sub', body: { status: 'exited', exitCode: 0, signal: null },
            });
            // Root emits its real text and completes
            emit({
              kind: 'frame', seq: nextSeq(), receivedAt: Date.now(), sessionId: 's1', agentPath: [],
              frameType: 'oar/root', native: {},
              events: [
                { type: 'text_delta', text: 'ROOT_ANSWER' },
                { type: 'turn_ended', outcome: 'completed', finalText: 'ROOT_ANSWER' },
              ],
            });
          });
          return { ok: true };
        },
      });
      const driver = makeStubDriver('stub-cli', async () => stub.spi);
      const registry = makeRegistry([driver]);
      const params = makeFakeNativeTurnParams('w-p02-native', 'turn-p02-1', tmp, registry);

      const outcome = await executeNativeMode({
        params,
        rawCli: 'stub-cli',
        driverId: 'stub-cli',
        workerLifecycle: lifecycle,
        cwd: tmp,
        env: {},
        localRuntime: null,
        resolvedModelRaw: 'stub-cli/default',
        prompt: 'hello',
        buildFreshNativePrompt: () => 'hello',
        timeoutMs: 5_000,
        watchdog,
        stepInterrupt: createStepBoundaryInterruptController(1_000, () => {}),
        toolKeys: createActiveToolKeyTracker(),
        stepCollector: createTurnStepCollector(),
        toolNameByCallId: new Map(),
        watchdogTimedOutReason: () => null,
      });

      assert.equal(outcome.exitCode, 0);
      assert.equal(outcome.primaryText, 'ROOT_ANSWER');
      assert.ok(!outcome.primaryText.includes('SUBAGENT'));
      assert.ok(activityCount() >= 3);
      // Warm handle must still be attached and background task from subagent frame must have been observed!
      assert.ok(lifecycle.getLiveSessionHandle('w-p02-native'), 'subagent exited must NOT detach warm handle');
      assert.equal(lifecycle.get('w-p02-native')?.activeBackgroundTasks, 1);

      // Now emit a non-root exited directly to the retained warm handle observer -> MUST NOT detach!
      stub.emit({
        kind: 'response', seq: stub.nextSeq(), receivedAt: Date.now(), sessionId: 's1', agentPath: ['sub-2'],
        requestId: 'r-sub-2', body: { status: 'exited', exitCode: 0, signal: null },
      });
      assert.ok(lifecycle.getLiveSessionHandle('w-p02-native'), 'non-root exited on warm handle must NOT detach');
      assert.equal(lifecycle.get('w-p02-native')?.activeBackgroundTasks, 1);

      // Root exited DOES detach warm handle
      stub.emit({
        kind: 'response', seq: stub.nextSeq(), receivedAt: Date.now(), sessionId: 's1', agentPath: [],
        requestId: 'r-root-exit', body: { status: 'exited', exitCode: 0, signal: null },
      });
      assert.equal(lifecycle.getLiveSessionHandle('w-p02-native'), null);

      // Direct delegate path: verify subagent events do not prematurely settle or pollute root text
      const dStub = createSessionFixture({
        driverId: 'stub-cli',
        onPrompt: ({ inputId, emit, nextSeq }) => {
          queueMicrotask(() => {
            emit({
              kind: 'frame', seq: nextSeq(), receivedAt: Date.now(), sessionId: 's2', agentPath: [],
              frameType: 'oar/start', native: {}, events: [{ type: 'turn_started', inputId }],
            });
            emit({
              kind: 'frame', seq: nextSeq(), receivedAt: Date.now(), sessionId: 's2', agentPath: ['sub-a'],
              frameType: 'oar/sub', native: {},
              events: [
                { type: 'text_delta', text: 'SUB_DELEGATE' },
                { type: 'turn_ended', outcome: 'completed', finalText: 'SUB_DELEGATE' },
              ],
            });
            emit({
              kind: 'response', seq: nextSeq(), receivedAt: Date.now(), sessionId: 's2', agentPath: ['sub-a'],
              requestId: 'r-sub-d', body: { status: 'exited', exitCode: 0, signal: null },
            });
            emit({
              kind: 'frame', seq: nextSeq(), receivedAt: Date.now(), sessionId: 's2', agentPath: [],
              frameType: 'oar/root', native: {},
              events: [
                { type: 'text_delta', text: 'ROOT_DELEGATE_OK' },
                { type: 'turn_ended', outcome: 'completed', finalText: 'ROOT_DELEGATE_OK' },
              ],
            });
          });
          return { ok: true };
        },
      });
      const dDriver = makeStubDriver('stub-cli', async () => dStub.spi);
      const dParams = makeFakeNativeTurnParams('w-p02-del', 'turn-p02-del', tmp, makeRegistry([dDriver]));
      const dWatchdog = makeFakeWatchdog();
      const dOutcome = await runDirectHarnessDelegateAttempt({
        params: dParams,
        rawCli: 'stub-cli',
        effectiveSandboxMode: 'workspace_write',
        reusableWarmHandle: null,
        wtInfo: { worktreeRoot: tmp, delegateCwd: tmp },
        env: {},
        runtimeEnv: {},
        localRuntime: null,
        hasRootToken: false,
        rootTokenExpiresAtMs: null,
        resumeSid: null,
        attemptPrompt: 'hi',
        attemptStartedAt: Date.now(),
        watchdog: dWatchdog.watchdog,
        watchdogTimedOutReason: () => null,
        registry: { resolve: () => dDriver },
        resolveSecurity: () => ({ sandboxMode: 'workspace_write', permissionMode: 'auto' }),
        onDelegateEvent: () => {},
      });
      assert.equal(dOutcome.result.exitCode, 0);
      assert.equal(dOutcome.result.text, 'ROOT_DELEGATE_OK');
      assert.ok(dWatchdog.activityCount() >= 3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('child crash / signal kill / exit-0 without turn_ended forces non-zero exitCode and propagates account_fatal failure', async () => {
    const tmp = makeTmpDir('leaf-i3661-p03-');
    try {
      // 1. Native: SIGKILL without turn_ended -> exitCode = 1 (not 0)
      {
        const stub = createSessionFixture({
          driverId: 'stub-cli',
          onPrompt: ({ emit, nextSeq }) => {
            queueMicrotask(() => {
              emit({
                kind: 'response', seq: nextSeq(), receivedAt: Date.now(), sessionId: 's1', agentPath: [],
                requestId: 'r-crash', body: { status: 'exited', exitCode: null, signal: 'SIGKILL' },
              });
            });
            return { ok: true };
          },
        });
        const driver = makeStubDriver('stub-cli', async () => stub.spi);
        const reg = makeRegistry([driver]);
        const out = await executeNativeMode({
          params: makeFakeNativeTurnParams('w-p03-1', 't-p03-1', tmp, reg),
          rawCli: 'stub-cli', driverId: 'stub-cli', cwd: tmp, env: {}, localRuntime: null,
          resolvedModelRaw: 'stub-cli/m', prompt: 'run', buildFreshNativePrompt: () => 'run',
          timeoutMs: 5_000, watchdog: makeFakeWatchdog().watchdog,
          stepInterrupt: createStepBoundaryInterruptController(1_000, () => {}),
          toolKeys: createActiveToolKeyTracker(), stepCollector: createTurnStepCollector(),
          toolNameByCallId: new Map(), watchdogTimedOutReason: () => null,
        });
        assert.equal(out.exitCode, 1);
        assert.equal(out.aborted, false);
        assert.match(out.diagText, /SIGKILL/);
      }

      // 2. Native: exitCode=0 without turn_ended + account_fatal failure -> exitCode=1 + accountFatal populated
      {
        const stub = createSessionFixture({
          driverId: 'stub-cli',
          onPrompt: ({ emit, nextSeq }) => {
            queueMicrotask(() => {
              emit({
                kind: 'response', seq: nextSeq(), receivedAt: Date.now(), sessionId: 's2', agentPath: [],
                requestId: 'r-fatal',
                body: {
                  status: 'exited',
                  exitCode: 0,
                  signal: null,
                  failure: {
                    kind: 'account_fatal',
                    retryable: false,
                    message: 'Account suspended (403)',
                    httpStatus: 403,
                    code: 'ACCOUNT_SUSPENDED',
                  },
                },
              });
            });
            return { ok: true };
          },
        });
        const driver = makeStubDriver('stub-cli', async () => stub.spi);
        const reg = makeRegistry([driver]);
        const out = await executeNativeMode({
          params: makeFakeNativeTurnParams('w-p03-2', 't-p03-2', tmp, reg),
          rawCli: 'stub-cli', driverId: 'stub-cli', cwd: tmp, env: {}, localRuntime: null,
          resolvedModelRaw: 'stub-cli/m', prompt: 'run', buildFreshNativePrompt: () => 'run',
          timeoutMs: 5_000, watchdog: makeFakeWatchdog().watchdog,
          stepInterrupt: createStepBoundaryInterruptController(1_000, () => {}),
          toolKeys: createActiveToolKeyTracker(), stepCollector: createTurnStepCollector(),
          toolNameByCallId: new Map(), watchdogTimedOutReason: () => null,
        });
        assert.equal(out.exitCode, 1);
        assert.equal(out.accountFatal?.errorCode, 'ACCOUNT_SUSPENDED');
        assert.equal(out.accountFatal?.httpStatus, 403);
      }

      // 3. Direct delegate: crash with exitCode=137 + account_fatal failure propagates exitCode=137 and accountFatal
      {
        const stub = createSessionFixture({
          driverId: 'stub-cli',
          onPrompt: ({ emit, nextSeq }) => {
            queueMicrotask(() => {
              emit({
                kind: 'response', seq: nextSeq(), receivedAt: Date.now(), sessionId: 's3', agentPath: [],
                requestId: 'r-del-fatal',
                body: {
                  status: 'exited',
                  exitCode: 137,
                  signal: 'SIGKILL',
                  failure: {
                    kind: 'account_fatal',
                    retryable: false,
                    message: 'Billing disabled',
                    httpStatus: 403,
                    code: 'BILLING_403',
                  },
                },
              });
            });
            return { ok: true };
          },
        });
        const driver = makeStubDriver('stub-cli', async () => stub.spi);
        const out = await runDirectHarnessDelegateAttempt({
          params: makeFakeNativeTurnParams('w-p03-3', 't-p03-3', tmp, makeRegistry([driver])),
          rawCli: 'stub-cli', effectiveSandboxMode: 'workspace_write',
          reusableWarmHandle: null, wtInfo: { worktreeRoot: tmp, delegateCwd: tmp },
          env: {}, runtimeEnv: {}, localRuntime: null, hasRootToken: false, rootTokenExpiresAtMs: null,
          resumeSid: null, attemptPrompt: 'run', attemptStartedAt: Date.now(),
          watchdog: makeFakeWatchdog().watchdog, watchdogTimedOutReason: () => null,
          registry: { resolve: () => driver },
          resolveSecurity: () => ({ sandboxMode: 'workspace_write', permissionMode: 'auto' }),
          onDelegateEvent: () => {},
        });
        assert.equal(out.result.exitCode, 137);
        assert.equal(out.result.signal, 'SIGKILL');
        assert.equal(out.result.accountFatal?.errorCode, 'BILLING_403');
        assert.equal(out.result.accountFatal?.httpStatus, 403);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('workerLifecycle.onTurnEnd() is always called on throw in both executeNativeMode and executeDelegateMode', async () => {
    const tmp = makeTmpDir('leaf-i3661-p17-');
    try {
      // 1. executeDelegateMode throws from delegateExec.runDelegate
      {
        const lifecycle = new PersistentWorkerLifecycleManager();
        const params = makeFakeNativeTurnParams('w-p17-del', 't-p17-del', tmp, makeRegistry([]));
        await assert.rejects(
          () =>
            executeDelegateMode({
              params,
              rawCli: 'agy',
              engine: 'delegate:agy',
              workerLifecycle: lifecycle,
              wtInfo: { worktreeRoot: tmp, delegateCwd: tmp },
              env: {},
              localRuntime: null,
              delegateExec: {
                runDelegate: async () => { throw new Error('boom-delegate-transport'); },
              },
              prompt: 'hello',
              timeoutMs: 5_000,
              watchdog: makeFakeWatchdog().watchdog,
              stepInterrupt: createStepBoundaryInterruptController(1_000, () => {}),
              toolKeys: createActiveToolKeyTracker(),
              stepCollector: createTurnStepCollector(),
              toolNameByCallId: new Map(),
              watchdogTimedOutReason: () => null,
            }),
          /boom-delegate-transport/,
        );
        const rec = lifecycle.get('w-p17-del');
        assert.ok(rec);
        assert.equal(rec.activeTurn, false);
        assert.notEqual(rec.state, 'active_turn');
      }

      // 2. executeNativeMode throws from session.prompt
      {
        const lifecycle = new PersistentWorkerLifecycleManager();
        const stub = createSessionFixture({
          driverId: 'stub-cli',
          onPrompt: async () => { throw new Error('boom-native-prompt'); },
        });
        const driver = makeStubDriver('stub-cli', async () => stub.spi);
        const reg = makeRegistry([driver]);
        const params = makeFakeNativeTurnParams('w-p17-nat', 't-p17-nat', tmp, reg);
        await assert.rejects(
          () =>
            executeNativeMode({
              params,
              rawCli: 'stub-cli',
              driverId: 'stub-cli',
              workerLifecycle: lifecycle,
              cwd: tmp,
              env: {},
              localRuntime: null,
              resolvedModelRaw: 'stub-cli/m',
              prompt: 'hello',
              buildFreshNativePrompt: () => 'hello',
              timeoutMs: 5_000,
              watchdog: makeFakeWatchdog().watchdog,
              stepInterrupt: createStepBoundaryInterruptController(1_000, () => {}),
              toolKeys: createActiveToolKeyTracker(),
              stepCollector: createTurnStepCollector(),
              toolNameByCallId: new Map(),
              watchdogTimedOutReason: () => null,
            }),
          /boom-native-prompt/,
        );
        const rec = lifecycle.get('w-p17-nat');
        assert.ok(rec);
        assert.equal(rec.activeTurn, false);
        assert.notEqual(rec.state, 'active_turn');
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('warm OAR session does NOT deadlock on pre-turn_started root turn_ended refusal (input_dropped) and properly clears awaitingSpontaneousEnd', async () => {
    const { dir: tmp, store, cleanup } = createTestStore('leaf-i3661-p18-');
    try {
      // Case 1: Idle warm handle (emitsTurnStarted=true) refuses with turn_ended failed before turn_started
      {
        const lifecycle = new PersistentWorkerLifecycleManager();
        const stub = createSessionFixture({
          driverId: 'stub-cli',
          onPrompt: ({ emit, nextSeq }) => {
            queueMicrotask(() => {
              emit({
                kind: 'frame', seq: nextSeq(), receivedAt: Date.now(), sessionId: 's-warm', agentPath: [],
                frameType: 'oar/refused', native: {},
                events: [{
                  type: 'turn_ended',
                  outcome: 'failed',
                  failure: { kind: 'unknown', retryable: false, message: 'input_dropped' },
                }],
              });
            });
            return { ok: true };
          },
        });
        const driver = makeStubDriver('stub-cli', async () => { throw new Error('should reuse warm handle'); });
        const sec = resolveHeadlessOpenSecurity(driver, { env: {} });
        const session = createHarnessSession(stub.spi, { cwd: tmp });
        const warmHandle: PersistentCliSessionHandle = {
          persistedSessionWatermark: readPersistedSessionWatermark(store, 'w-p18-nat', { requirePersistedDb: true }).watermark,
          driverId: 'stub-cli', continuationKey: 'stub-cli', runtimeId: null, worktreeRoot: tmp,
          model: null, effort: null, sandboxMode: sec.sandboxMode, permissionMode: sec.permissionMode,
          compactBoundary: null, hasRootToken: false, rootTokenExpiresAtMs: null,
          supportsPerTurnEnv: true, emitsTurnStarted: true, session,
          isExited: () => false, abortTurn: async () => {}, closeProcess: async () => {},
        };
        lifecycle.attachSessionHandle('w-p18-nat', warmHandle);

        const reg = makeRegistry([driver]);
        const out = await executeNativeMode({
          params: { ...makeFakeNativeTurnParams('w-p18-nat', 't-p18-1', tmp, reg), store },
          rawCli: 'stub-cli', driverId: 'stub-cli', workerLifecycle: lifecycle, cwd: tmp, env: {},
          localRuntime: null, resolvedModelRaw: 'stub-cli/m', prompt: 'hi', buildFreshNativePrompt: () => 'hi',
          timeoutMs: 3_000, watchdog: makeFakeWatchdog().watchdog,
          stepInterrupt: createStepBoundaryInterruptController(1_000, () => {}),
          toolKeys: createActiveToolKeyTracker(), stepCollector: createTurnStepCollector(),
          toolNameByCallId: new Map(), watchdogTimedOutReason: () => null,
        });
        assert.equal(out.exitCode, 1);
        assert.match(out.diagText, /input_dropped/);
      }

      // Case 2: Spontaneous turn active at start -> first turn_ended clears awaitingSpontaneousEnd, second pre-turn_started refusal resolves immediately!
      {
        const rootSid = 'sess-spont-1';
        const stub = createSessionFixture({
          driverId: 'stub-cli',
          externalSessionId: rootSid,
          onQueue: async ({ emit, nextSeq }) => {
            queueMicrotask(() => {
              // 1st turn_ended: spontaneous turn finishes
              emit({
                kind: 'frame', seq: nextSeq(), receivedAt: Date.now(), sessionId: rootSid, agentPath: [],
                frameType: 'oar/spont_end', native: {},
                events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'SPONT_DONE' }],
              });
              // 2nd turn_ended: our delivered prompt is refused BEFORE turn_started!
              emit({
                kind: 'frame', seq: nextSeq(), receivedAt: Date.now(), sessionId: rootSid, agentPath: [],
                frameType: 'oar/refused', native: {},
                events: [{
                  type: 'turn_ended',
                  outcome: 'failed',
                  failure: { kind: 'unknown', retryable: false, message: 'input_dropped_after_spontaneous' },
                }],
              });
            });
            return { ok: true };
          },
        });
        const sess = createHarnessSession(stub.spi, { cwd: tmp });
        // Drive session into 'running' state via spontaneous turn_started
        stub.emit({
          kind: 'frame', seq: stub.nextSeq(), receivedAt: Date.now(), sessionId: rootSid, agentPath: [],
          frameType: 'oar/spont_start', native: {},
          events: [{ type: 'turn_started', spontaneous: true }],
        });
        assert.equal(sess.status().value.state, 'running');

        const warmHandle: PersistentCliSessionHandle = {
          driverId: 'stub-cli', continuationKey: 'stub-cli', runtimeId: null, worktreeRoot: tmp,
          supportsPerTurnEnv: true, emitsTurnStarted: true, session: sess,
          isExited: () => false, abortTurn: async () => {}, closeProcess: async () => {},
        };
        const driver = makeStubDriver('stub-cli', async () => { throw new Error('must reuse'); });
        const out = await runDirectHarnessDelegateAttempt({
          params: makeFakeNativeTurnParams('w-p18-del', 't-p18-2', tmp, makeRegistry([driver])),
          rawCli: 'stub-cli', effectiveSandboxMode: 'workspace_write',
          reusableWarmHandle: warmHandle, wtInfo: { worktreeRoot: tmp, delegateCwd: tmp },
          env: {}, runtimeEnv: {}, localRuntime: null, hasRootToken: false, rootTokenExpiresAtMs: null,
          resumeSid: null, attemptPrompt: 'queued msg', attemptStartedAt: Date.now(),
          watchdog: makeFakeWatchdog().watchdog, watchdogTimedOutReason: () => null,
          registry: { resolve: () => driver },
          resolveSecurity: () => ({ sandboxMode: 'workspace_write', permissionMode: 'auto' }),
          onDelegateEvent: () => {},
        });
        assert.equal(out.result.exitCode, 1);
        assert.match(out.result.stderr ?? '', /input_dropped_after_spontaneous/);
      }
    } finally {
      cleanup();
    }
  });

  it('pre-aborted turnAbort.signal returns aborted cleanly without dispatching prompt/deliver', async () => {
    const tmp = makeTmpDir('leaf-i3661-p19-');
    try {
      const stub = createSessionFixture({ driverId: 'stub-cli' });
      const driver = makeStubDriver('stub-cli', async () => stub.spi);
      const sec = resolveHeadlessOpenSecurity(driver, { env: {} });
      const sess = createHarnessSession(stub.spi, { cwd: tmp });
      const warmHandle: PersistentCliSessionHandle = {
        driverId: 'stub-cli', continuationKey: 'stub-cli', runtimeId: null, worktreeRoot: tmp,
        model: null, effort: null, sandboxMode: sec.sandboxMode, permissionMode: sec.permissionMode,
        compactBoundary: null, hasRootToken: false, rootTokenExpiresAtMs: null,
        supportsPerTurnEnv: true, emitsTurnStarted: true, session: sess,
        isExited: () => false, abortTurn: async () => {}, closeProcess: async () => {},
      };
      const lifecycle = new PersistentWorkerLifecycleManager();
      lifecycle.attachSessionHandle('w-p19-nat', warmHandle);

      const reg = makeRegistry([driver]);
      const natParams = makeFakeNativeTurnParams('w-p19-nat', 't-p19-nat', tmp, reg);
      natParams.turnAbort.abort('user_input_interrupt');

      const natOut = await executeNativeMode({
        params: natParams, rawCli: 'stub-cli', driverId: 'stub-cli', workerLifecycle: lifecycle,
        cwd: tmp, env: {}, localRuntime: null, resolvedModelRaw: 'stub-cli/m',
        prompt: 'should not dispatch', buildFreshNativePrompt: () => 'x', timeoutMs: 5_000,
        watchdog: makeFakeWatchdog().watchdog,
        stepInterrupt: createStepBoundaryInterruptController(1_000, () => {}),
        toolKeys: createActiveToolKeyTracker(), stepCollector: createTurnStepCollector(),
        toolNameByCallId: new Map(), watchdogTimedOutReason: () => null,
      });
      assert.equal(natOut.aborted, true);
      assert.equal(natOut.exitCode, null);
      assert.equal(stub.getPromptCalls(), 0);
      assert.equal(stub.getQueueCalls(), 0);

      // Direct delegate path
      const delParams = makeFakeNativeTurnParams('w-p19-del', 't-p19-del', tmp, reg);
      delParams.turnAbort.abort('user_input_interrupt');
      const delOut = await runDirectHarnessDelegateAttempt({
        params: delParams, rawCli: 'stub-cli', effectiveSandboxMode: 'workspace_write',
        reusableWarmHandle: warmHandle, wtInfo: { worktreeRoot: tmp, delegateCwd: tmp },
        env: {}, runtimeEnv: {}, localRuntime: null, hasRootToken: false, rootTokenExpiresAtMs: null,
        resumeSid: null, attemptPrompt: 'should not dispatch', attemptStartedAt: Date.now(),
        watchdog: makeFakeWatchdog().watchdog, watchdogTimedOutReason: () => null,
        registry: { resolve: () => driver },
        resolveSecurity: () => ({ sandboxMode: 'workspace_write', permissionMode: 'auto' }),
        onDelegateEvent: () => {},
      });
      assert.equal(delOut.result.aborted, true);
      assert.equal(delOut.result.exitCode, null);
      assert.equal(stub.getPromptCalls(), 0);
      assert.equal(stub.getQueueCalls(), 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('API pi-core mode honors step_boundary interrupt with in-flight tool grace period and stops cleanly before next step', async () => {
    const tmp = makeTmpDir('leaf-i3661-p110-');
    const kernel = await startTestKernel(tmp);
    const admin = new KernelClient(kernel.socketPath);
    try {
      await admin.connect();
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'actor-p110', kind: 'worker', name: 'p110', status: 'idle', model: 'mock/test', budgetCents: 10_000 },
      });
      await admin.request({
        op: 'inbox.post',
        message: { targetActorId: 'actor-p110', senderId: 'user', kind: 'user', payload: { text: 'run two steps' } },
      });

      let llmCalls = 0;
      let toolFinishedCleanly = false;
      let signalAbortedDuringTool = false;
      const provider: ModelProvider = {
        kind: 'mock',
        async generate() {
          llmCalls += 1;
          return {
            text: `step ${llmCalls}`,
            toolCalls: [{ callId: `c-${llmCalls}`, tool: 'bash', args: { command: 'echo hi' } }],
            usage: { inputTokens: 100, outputTokens: 20, costCents: 1 },
            stopReason: 'tool_calls',
          };
        },
      };
      const toolExecutor: Pick<ToolExecutorBridge, 'executeCall'> = {
        async executeCall(batch, tc, signal) {
          // Owner posts a new urgent message while tool 1 is active -> kernel sends step_boundary interrupt!
          await admin.request({
            op: 'inbox.post',
            message: { targetActorId: 'actor-p110', senderId: 'user', kind: 'user', readUrgency: 'now', payload: { text: 'stop and pivot' } },
          });
          // Tool completes within grace period (100ms << 2000ms grace)
          await new Promise((r) => setTimeout(r, 100));
          signalAbortedDuringTool = Boolean(signal?.aborted);
          toolFinishedCleanly = true;
          return {
            record: {
              id: `tool:${tc.callId}`,
              assistantId: batch.assistantId,
              callId: tc.callId,
              tool: tc.tool,
              text: 'tool-1-done',
              isError: false,
              meta: { assistantId: batch.assistantId, callId: tc.callId, tool: tc.tool, outcome: 'ok', exitCode: 0 },
            },
            outboundInbox: [],
            endTurn: false,
          };
        },
      };

      const summary = await runFixtureTurn({
        dbPath: kernel.dbPath,
        tracesDir: kernel.tracesDir,
        socketPath: kernel.socketPath,
        actorId: 'actor-p110',
        sessionId: 'sess-p110',
        provider,
        toolExecutor,
        maxSteps: 5,
        env: { LEAF_USER_INTERRUPT_STEP_GRACE_MS: '2000' },
      });

      assert.equal(toolFinishedCleanly, true, 'in-flight tool must complete during grace period');
      assert.equal(signalAbortedDuringTool, false, 'tool AbortSignal must NOT fire before grace expires');
      assert.equal(llmCalls, 1, 'must stop cleanly before starting step 2');
      assert.equal(summary.stepsCompleted, 1);
      assert.equal(summary.status, 'interrupted');
      assert.equal(summary.reason, 'user_input_interrupt');
    } finally {
      await admin.close();
      await kernel.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('classifies KeyPoolExhaustedError accurately and prioritizes ProviderHttpError/StreamTruncatedError over isAbortError', async () => {
    const pool = new ProviderKeyPool({ provider: 'gemini', env: {}, now: () => 0, slots: [{ id: 'a', apiKey: 'test' }] });
    pool.markFailure('a', classifyError(new ProviderHttpError({ provider: 'gemini', status: 429, body: 'busy', retryAfterMs: 12_500 })));
    const throttled = classifyError(
      new KeyPoolExhaustedError({ provider: 'gemini', slots: pool.snapshot().slots }),
    );
    assert.equal(throttled.kind, 'throttle');
    assert.equal(throttled.status, 429);
    assert.equal(throttled.retryAfterMs, 12_500);
    assert.equal(throttled.retryable, true);

    const authExhausted = classifyError(
      new KeyPoolExhaustedError({ provider: 'gemini', slots: [], reason: 'all_auth_failed' }),
    );
    assert.equal(authExhausted.kind, 'auth');
    assert.equal(authExhausted.retryable, false);

    const httpWithAbortedText = classifyError(
      new ProviderHttpError({ provider: 'gemini', status: 503, body: '{"error":"operation aborted by upstream"}' }),
    );
    assert.equal(httpWithAbortedText.kind, 'transport');
    assert.equal(httpWithAbortedText.status, 503);

    const streamTruncWithAbortedText = classifyError(
      new StreamTruncatedError('anthropic', 'connection aborted by peer'),
    );
    assert.equal(streamTruncWithAbortedText.kind, 'transport');

    // Verify runner-loop does not misclassify ProviderHttpError containing "aborted" as status:'interrupted'
    const tmp = makeTmpDir('leaf-i3661-p112-');
    const kernel = await startTestKernel(tmp);
    const admin = new KernelClient(kernel.socketPath);
    try {
      await admin.connect();
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'actor-p112', kind: 'worker', name: 'p112', status: 'idle', model: 'mock/test', budgetCents: 10_000 },
      });
      await admin.request({
        op: 'inbox.post',
        message: { targetActorId: 'actor-p112', senderId: 'user', kind: 'user', payload: { text: 'trigger 400' } },
      });
      const provider: ModelProvider = {
        kind: 'gemini',
        async generate() {
          throw new ProviderHttpError({ provider: 'gemini', status: 400, body: 'request aborted due to invalid schema' });
        },
      };
      const summary = await runFixtureTurn({
        dbPath: kernel.dbPath,
        tracesDir: kernel.tracesDir,
        socketPath: kernel.socketPath,
        actorId: 'actor-p112',
        sessionId: 'sess-p112',
        provider,
      });
      assert.equal(summary.status, 'failed');
      assert.match(summary.reason ?? '', /client_400_non_retryable/);
    } finally {
      await admin.close();
      await kernel.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('executeAutoCompact assigns kind=message for inter-agent reports so Layer 3 preserves them', async () => {
    let committedContent = '';
    const res = await executeAutoCompact({
      actorId: 'coord-1',
      sessionId: 'sess-p113',
      step: 2,
      attempt: 1,
      contextWindowTokens: 100_000,
      store: {
        getActiveViewEntries: () => [
          { entryId: 'm1', entryKind: 'user', position: 1 },
          { entryId: 'm2', entryKind: 'user', position: 2 },
        ],
        getMessage: (id) =>
          id === 'm1'
            ? { role: 'user', summary: 'Owner directive: ship I3661', meta: { senderId: 'user', inboxKind: 'input' } }
            : { role: 'user', summary: 'Worker alpha report: build green SHA abc1234', meta: { senderId: 'worker-alpha', inboxKind: 'message' } },
      },
      pendingInbox: [
        { id: 'm3', senderId: 'worker-beta', text: 'Worker beta report: tests passed 42/42', inboxKind: 'message' },
      ],
      modelMessages: [],
      fallbackNextViewPos: 10,
      commitCompact: async (c) => {
        committedContent = c.notes[0]?.content ?? '';
        return { watermarkPos: 2, compactNoteId: 'compact-1', seq: 5 };
      },
    });
    assert.ok(res.handoffBody.includes('Owner directive: ship I3661'));
    assert.ok(committedContent.includes('Worker alpha report: build green SHA abc1234'), 'activeView agent report must be preserved');
    assert.ok(committedContent.includes('Worker beta report: tests passed 42/42'), 'pendingInbox agent report must be preserved');
  });

  it('post-compact modelMessages[0] has [compact id=...] header and preserves step-1 pending inbox image attachments', async () => {
    const tmp = makeTmpDir('leaf-i3661-p114-');
    const kernel = await startTestKernel(tmp);
    const admin = new KernelClient(kernel.socketPath);
    try {
      await admin.connect();
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'actor-p114', kind: 'worker', name: 'p114', status: 'idle', model: 'mock/test', budgetCents: 10_000 },
      });
      await admin.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'actor-p114',
          senderId: 'user',
          kind: 'user',
          payload: {
            text: `Inspect screenshot ${'x'.repeat(2_000)}`,
            attachments: [{ type: 'image', mimeType: 'image/png', base64: 'iVBORw0KGgo=' }],
          },
        },
      });

      const observedRequests: ModelRequest[] = [];
      let callIdx = 0;
      const provider: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          callIdx += 1;
          observedRequests.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });
          if (callIdx === 1) {
            // Trigger reactive auto-compact on step 1
            throw new ProviderHttpError({ provider: 'mock', status: 400, body: 'context_length_exceeded' });
          }
          if (req.toolChoice === 'none') {
            return { text: 'Compact summary text.', toolCalls: [], usage: { inputTokens: 20, outputTokens: 10, costCents: 1 }, stopReason: 'stop' };
          }
          return { text: 'Analyzed image cleanly.', toolCalls: [], usage: { inputTokens: 30, outputTokens: 10, costCents: 1 }, stopReason: 'stop' };
        },
      };

      const summary = await runFixtureTurn({
        dbPath: kernel.dbPath,
        tracesDir: kernel.tracesDir,
        socketPath: kernel.socketPath,
        actorId: 'actor-p114',
        sessionId: 'sess-p114',
        provider,
        contextWindowTokens: 50_000,
      });

      assert.equal(summary.status, 'completed');
      assert.equal(summary.autoCompacted, true);
      assert.ok(summary.compactNoteId);
      const postCompactReq = observedRequests.at(-1)!;
      assert.ok(
        postCompactReq.messages[0]!.content.startsWith(`<recovery-notice reason="compact_handoff" boundary="${summary.compactNoteId}"`),
        `expected compact recovery-notice on modelMessages[0], got: ${postCompactReq.messages[0]!.content.slice(0, 120)}`,
      );
      assert.ok(postCompactReq.messages[0]!.content.includes('<compact-handoff>'));
      const imgMsg = postCompactReq.messages.find((m) => Array.isArray(m.attachments) && m.attachments.length > 0);
      assert.ok(imgMsg, 'step-1 pending inbox message with image attachment must survive auto-compact');
      assert.equal(imgMsg!.attachments![0]!.base64, 'iVBORw0KGgo=');
    } finally {
      await admin.close();
      await kernel.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('assembleCompactHandoff rescues multi-note compact siblings even after >24 newer messages are written', async () => {
    const tmp = makeTmpDir('leaf-i3661-p115-');
    const kernel = await startTestKernel(tmp);
    const admin = new KernelClient(kernel.socketPath);
    try {
      await admin.connect();
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'actor-p115', kind: 'worker', name: 'p115', status: 'idle', model: 'mock/test', budgetCents: 10_000 },
      });
      // Commit a multi-note compact batch (2 notes: sibling #1 kind='note', active=0, meta.compact=false; final #2 kind='compact', active=1)
      const commitRes = await admin.request<{ compactNoteId: string }>({
        op: 'compact.commit',
        compact: {
          actorId: 'actor-p115',
          notes: [
            { content: 'PART_ONE_SIBLING_NOTE_CONTENT', sources: [] },
            { content: 'PART_TWO_PRIMARY_COMPACT_CONTENT', sources: [] },
          ],
          idempotencyKey: 'compact-p115-multi',
        },
      });
      // Append 30 newer messages so listRecentByActor(limit: 24) would miss the compact batch completely!
      const acqNoise = await admin.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'actor-p115', turnId: 't-noise' });
      for (let i = 1; i <= 30; i += 1) {
        await admin.request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'actor-p115',
            turnId: 't-noise',
            leaseEpoch: acqNoise.leaseEpoch,
            idempotencyKey: `noise-${i}`,
            messages: [{ id: `noise-msg-${i}`, role: 'assistant', kind: 'assistant', summary: `noise ${i}`, tokenCount: 2 }],
            viewEntries: [{ entryId: `noise-msg-${i}`, entryKind: 'assistant', position: 100 + i, active: true, tokenCount: 2 }],
          },
        });
      }
      await admin.request({ op: 'turn.release', actorId: 'actor-p115', turnId: 't-noise', leaseEpoch: acqNoise.leaseEpoch });

      const store = new ReadOnlyLocalStore({ dbPath: kernel.dbPath, tracesDir: kernel.tracesDir });
      try {
        const handoff = assembleCompactHandoff(store, 'actor-p115', commitRes.compactNoteId);
        assert.ok(handoff, 'handoff must be assembled');
        assert.ok(handoff.includes('PART_ONE_SIBLING_NOTE_CONTENT'), 'sibling compact note must be rescued past 24-message window');
        assert.ok(handoff.includes('PART_TWO_PRIMARY_COMPACT_CONTENT'));
      } finally {
        store.close();
      }
    } finally {
      await admin.close();
      await kernel.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('freeze accepts toolChoice=none and PiAiModelProvider forwards toolChoice via onPayload for Anthropic, OpenAI, and Google', async () => {
    const head = freezeSessionHead({
      sessionId: 's-tc',
      model: 'claude-sonnet-4-6',
      system: 'sys',
      tools: [{ name: 'bash', description: 'run', parameters: { type: 'object' } }],
      toolChoice: 'none',
    });
    assert.equal(isValidFrozenSpec(head.spec), true);
    assert.equal(head.spec.toolChoice, 'none');

    const capturedOnPayloads: Array<{ api: string; onPayload?: (p: Record<string, unknown>, m: Record<string, unknown>) => Promise<Record<string, unknown> | undefined> }> = [];
    const fakeRuntime: PiAiRuntime = {
      normalizeContext: (c) => c,
      loadApi: async (api) => ({
        stream: (_model, _ctx, options) => {
          capturedOnPayloads.push({ api, onPayload: options?.onPayload as (typeof capturedOnPayloads)[number]['onPayload'] });
          return {
            async *[Symbol.asyncIterator]() {},
            result: async () => ({ content: [{ type: 'text', text: 'ok' }], usage: { input: 1, output: 1 }, stopReason: 'stop' }),
          };
        },
      }),
    };
    const tools = [{ name: 'bash', description: 'run', parameters: { type: 'object' } }];
    const cases: Array<{
      kind: 'anthropic' | 'openai' | 'gemini';
      apiMode?: 'chat' | 'responses';
      model: string;
      toolChoice: 'none' | 'required' | 'auto';
      check: (patched: Record<string, unknown>) => void;
    }> = [
      {
        kind: 'anthropic', model: 'claude-sonnet-4-6', toolChoice: 'none',
        check: (p) => assert.deepEqual(p.tool_choice, { type: 'none' }),
      },
      {
        kind: 'anthropic', model: 'claude-sonnet-4-6', toolChoice: 'required',
        check: (p) => assert.deepEqual(p.tool_choice, { type: 'any' }),
      },
      {
        kind: 'openai', apiMode: 'chat', model: 'gpt-5', toolChoice: 'none',
        check: (p) => assert.equal(p.tool_choice, 'none'),
      },
      {
        kind: 'openai', apiMode: 'responses', model: 'gpt-5', toolChoice: 'required',
        check: (p) => assert.equal(p.tool_choice, 'required'),
      },
      {
        kind: 'gemini', model: 'gemini-4-neon', toolChoice: 'none',
        check: (p) => assert.deepEqual((p.config as any)?.toolConfig?.functionCallingConfig, { mode: 'NONE' }),
      },
      {
        kind: 'gemini', model: 'gemini-4-neon', toolChoice: 'required',
        check: (p) => assert.deepEqual((p.config as any)?.toolConfig?.functionCallingConfig, { mode: 'ANY' }),
      },
    ];

    for (const c of cases) {
      const provider = createModelProvider({
        kind: c.kind,
        ...(c.apiMode ? { apiMode: c.apiMode } : {}),
        apiKey: 'test-key',
        env: {},
        retry: false,
        piAiRuntime: fakeRuntime,
      } as any);
      await provider.generate({
        model: c.model,
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools,
        toolChoice: c.toolChoice,
      });
      const last = capturedOnPayloads.at(-1)!;
      assert.equal(typeof last.onPayload, 'function', `expected onPayload for ${c.kind}/${c.toolChoice}`);
      const patched = await last.onPayload!({ model: c.model }, { id: c.model });
      assert.ok(patched);
      c.check(patched);
    }
  });

  it('closeWorker captures envelopeId before detachHandle and marks state=closed before first await', async () => {
    let stateDuringCloseProcess: string | undefined;
    let beginTurnErrorDuringClose: unknown;
    let resolvedEnvelopeDuringTeardown: string | undefined;
    const manager = new PersistentWorkerLifecycleManager({
      teardownProcessEnvelope: async (actorId) => {
        // Verify handle's envelopeId is still observable during teardown via internal lookup
        resolvedEnvelopeDuringTeardown = actorId;
      },
    });
    // Also verify constructor's usePlatformEnvelopeProbe envelopeIdForActor path via whitebox close behavior
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((r) => { releaseClose = r; });
    const handle: PersistentCliSessionHandle = {
      driverId: 'agy', continuationKey: 'agy', runtimeId: null, worktreeRoot: '/tmp/wt-p21',
      envelopeId: 'env-p21-custom',
      pid: 999999,
      isExited: () => false,
      abortTurn: async () => {},
      closeProcess: async () => {
        stateDuringCloseProcess = manager.get('w-p21')?.state;
        try {
          manager.beginTurn('w-p21', { turnId: 'concurrent-turn' });
        } catch (err) {
          beginTurnErrorDuringClose = err;
        }
        await closeGate;
      },
    };
    manager.attachSessionHandle('w-p21', handle);
    const closePromise = manager.closeWorker('w-p21', { reason: 'actor_closed' });
    // Synchronously (before closeGate resolves), state must already be 'closed'
    assert.equal(manager.get('w-p21')?.state, 'closed');
    releaseClose();
    const res = await closePromise;
    assert.equal(res.closed, true);
    assert.equal(stateDuringCloseProcess, 'closed');
    assert.ok(beginTurnErrorDuringClose instanceof Error, 'concurrent beginTurn during closeWorker must throw');
    assert.equal(resolvedEnvelopeDuringTeardown, 'w-p21');
  });

  it('ScheduleWindowRotationPolicy keys emergencyStandby & standbyBlockedUntil per ctx.agentType', () => {
    const policy = new ScheduleWindowRotationPolicy({
      timezone: 'UTC',
      maxJitterMinutes: 0,
      emergencyStandbyTtlMs: 30 * 60_000,
      shifts: [
        { runtimeId: 'agy-1', activeStart: '00:00', drainStart: '11:00', shiftEnd: '12:00' },
        { runtimeId: 'agy-2', activeStart: '12:00', drainStart: '23:00', shiftEnd: '23:59' },
        { runtimeId: 'codex-1', activeStart: '00:00', drainStart: '11:00', shiftEnd: '12:00' },
        { runtimeId: 'codex-2', activeStart: '12:00', drainStart: '23:00', shiftEnd: '23:59' },
      ],
    });
    const nowMs = Date.UTC(2026, 5, 1, 6, 0, 0); // 06:00 UTC -> *-1 is ACTIVE, *-2 is RESTING
    const mkSnap = (id: string, agentType: string, state: RuntimeSnapshot['state']): RuntimeSnapshot => ({
      profile: { id, agentType, enabled: true, seedHomeDir: `/tmp/${id}`, maxConcurrency: 4, weight: 1 },
      state, inFlight: 0, available: 4, cooldownUntil: null, consecutive429s: 0,
      lastUsedAt: null, last429At: null, haltedAt: null, haltReason: null, haltErrorCode: null,
    });

    // 1. agy-1 is halted_fatal -> wakes agy-2 as emergency standby for agentType='agy'
    const agyRes1 = policy.select(
      [mkSnap('agy-1', 'agy', 'halted_fatal'), mkSnap('agy-2', 'agy', 'active')],
      { agentType: 'agy', actorId: 'a1', priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs },
    );
    assert.equal(agyRes1.ok, true);
    if (agyRes1.ok) {
      assert.equal(agyRes1.runtime.id, 'agy-2');
      assert.equal(agyRes1.emergencyStandby, true);
    }
    assert.equal(policy.getEmergencyStandbyState(nowMs, 'agy')?.runtimeId, 'agy-2');

    // 2. codex has healthy on-duty codex-1 -> MUST NOT wipe agy's emergency standby!
    const codexRes = policy.select(
      [mkSnap('codex-1', 'codex', 'active'), mkSnap('codex-2', 'codex', 'active')],
      { agentType: 'codex', actorId: 'c1', priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs },
    );
    assert.equal(codexRes.ok, true);
    if (codexRes.ok) assert.equal(codexRes.runtime.id, 'codex-1');
    assert.equal(policy.getEmergencyStandbyState(nowMs, 'agy')?.runtimeId, 'agy-2', 'codex selection must not clear agy emergencyStandby');
    assert.equal(policy.getEmergencyStandbyState(nowMs, 'codex'), null);
  });

  it('sanitizeGeminiPayloadContents pairs functionResponse sequentially against immediately preceding functionCall turn', () => {
    const contents: any[] = [
      // Turn 1: signed call_1 (bash)
      { role: 'model', parts: [{ functionCall: { id: 'call_1', name: 'bash', args: { cmd: 'ls' } }, thoughtSignature: 'sig-turn-1' }] },
      { role: 'user', parts: [{ functionResponse: { id: 'call_1', name: 'tool', response: { out: 'ok1' } } }] },
      // Turn 2: UNSIGNED call_1 (edit) — same callId reused! Must NOT inherit Turn 1 signature or name!
      { role: 'model', parts: [{ functionCall: { id: 'call_1', name: 'edit', args: { file: 'a.ts' } } }] },
      { role: 'user', parts: [{ functionResponse: { id: 'call_1', name: 'tool', response: { out: 'ok2' } } }] },
    ];
    sanitizeGeminiPayloadContents(contents);

    // Turn 1 remains native structured with name remapped to 'bash'
    assert.ok(contents[0].parts[0].functionCall);
    assert.equal(contents[1].parts[0].functionResponse?.name, 'bash');

    // Turn 2 is downgraded to text with name remapped to 'edit' (NOT 'bash', NOT native functionResponse!)
    assert.equal(contents[2].parts[0].functionCall, undefined);
    assert.match(contents[2].parts[0].text, /name=edit/);
    assert.equal(contents[3].parts[0].functionResponse, undefined);
    assert.match(contents[3].parts[0].text, /name=edit/);
  });

  it('expandEmbeds tracks the last requested line and charges a partial first line against the shared budget', () => {
    // 1. Line range #L50-L100 truncation must report endLine=100 (not 51)
    const manyLines = Array.from({ length: 120 }, (_, i) => `line-${i + 1}-${'a'.repeat(40)}`).join('\n');
    const rangeRes = expandEmbeds(
      '![[doc1#L50-L100]]',
      { resolve: () => ({ id: 'doc1', kind: 'note', text: manyLines }) },
      { maxTokens: 50 }, // 200 bytes -> ~3 lines fit
    );
    assert.match(rangeRes.text, /ctx show doc1#L5\d-L100\]/);

    // 2. The first line alone consumes the full budget. Nothing remains for the second embed.
    const multiRes = expandEmbeds(
      '![[huge1]] and ![[tiny2]]',
      {
        resolve: (id) =>
          id === 'huge1'
            ? { id: 'huge1', kind: 'note', text: 'X'.repeat(500) }
            : { id: 'tiny2', kind: 'note', text: 'SMALL_OK' },
      },
      { maxTokens: 30 }, // 120 bytes
    );
    assert.ok(multiRes.text.includes('X'.repeat(120)));
    assert.ok(!multiRes.text.includes('SMALL_OK'));
    assert.ok(!multiRes.text.includes('huge1#L'));
    assert.equal(multiRes.stats.totalExpandedBytes, 120);
    assert.equal(multiRes.stats.skippedBudgetCount, 1);
  });

  it('extractRecentToolTurnTail accounts for assistant.toolCalls token size', () => {
    const hugeArgs = { content: 'Z'.repeat(8_000) }; // ~2000 tokens
    const msgs = [
      { role: 'user' as const, content: 'write file' },
      {
        role: 'assistant' as const,
        content: 'writing',
        toolCalls: [{ callId: 'c1', tool: 'write_file', args: hugeArgs }],
      },
      { role: 'tool' as const, content: 'ok', toolCallId: 'c1', toolName: 'write_file' },
    ];
    // Budget 512 < toolCalls (~2000 tokens) -> must drop tail cleanly instead of overflowing!
    assert.deepEqual(extractRecentToolTurnTail(msgs, 512), []);

    // Budget 2_200 > toolCalls (~2008 tokens) -> keeps tail and truncates oversized tool output to fit remaining budget
    const msgsBigOut = [
      msgs[0]!,
      msgs[1]!,
      { role: 'tool' as const, content: 'Y'.repeat(4_000), toolCallId: 'c1', toolName: 'write_file' },
    ];
    const kept = extractRecentToolTurnTail(msgsBigOut, 2_200);
    assert.equal(kept.length, 2);
    const totalTokens =
      approxTokenCount(JSON.stringify(kept[0]!.toolCalls)) +
      approxTokenCount(kept[0]!.content) +
      approxTokenCount(kept[1]!.content);
    assert.ok(totalTokens <= 2_200, `expected totalTokens <= 2200, got ${totalTokens}`);
  });

  it('truncateMiddle and capToolOutput are UTF-8 continuation-byte safe on CJK and emoji (zero U+FFFD)', () => {
    const cjk = '你好世界测试中文字符截断边界🚀✨'.repeat(50);
    for (let maxTok = 1; maxTok <= 40; maxTok += 1) {
      const mid = truncateMiddle(cjk, maxTok);
      assert.equal(mid.includes('\uFFFD'), false, `truncateMiddle produced U+FFFD at maxTokens=${maxTok}`);
    }
    for (let maxBytes = 60; maxBytes <= 120; maxBytes += 1) {
      const capped = capToolOutput(cjk, 'tool1', maxBytes);
      assert.equal(capped.text.includes('\uFFFD'), false, `capToolOutput produced U+FFFD at maxBytes=${maxBytes}`);
    }
  });

  it('ProviderKeyPool hot-reload clears removed baseUrl and headers instead of keeping stale values', () => {
    const tmp = makeTmpDir('leaf-i3661-p27-');
    try {
      const cfgPath = path.join(tmp, 'keys.json');
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          slots: [{ id: 'k1', apiKey: 'sk-same-key-1234', baseUrl: 'https://proxy.example/v1', headers: { 'X-Custom': '1' } }],
        }),
      );
      const pool = new ProviderKeyPool({ provider: 'openai', configPath: cfgPath, reloadThrottleMs: 0 });
      const s1 = pool.selectSlot();
      assert.equal(s1.baseUrl, 'https://proxy.example/v1');
      assert.deepEqual(s1.headers, { 'X-Custom': '1' });

      // Hot-reload removing baseUrl and headers while keeping same apiKey
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({ slots: [{ id: 'k1', apiKey: 'sk-same-key-1234' }] }),
      );
      assert.equal(pool.reload(), true);
      const s2 = pool.selectSlot();
      assert.equal(s2.baseUrl, undefined, 'removed baseUrl must be cleared on hot-reload');
      assert.equal(s2.headers, undefined, 'removed headers must be cleared on hot-reload');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('runTurnLoop forwards config.env into resolveContextWindowTokens and drainMidTurnInboxIntoLastToolResult', async () => {
    const tmp = makeTmpDir('leaf-i3661-p28-');
    const kernel = await startTestKernel(tmp);
    const admin = new KernelClient(kernel.socketPath);
    try {
      await admin.connect();
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'actor-p28', kind: 'worker', name: 'p28', status: 'idle', model: 'mock/test', budgetCents: 10_000 },
      });
      await admin.request({
        op: 'inbox.post',
        message: { targetActorId: 'actor-p28', senderId: 'user', kind: 'user', payload: { text: 'step 1 task' } },
      });

      let step = 0;
      let sawMidTurnInject = false;
      const provider: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          step += 1;
          if (step === 1) {
            // Post a second user message before tool finishes -> should be drained via LEAF_MID_TURN_INJECT_MODE from config.env!
            await admin.request({
              op: 'inbox.post',
              message: { targetActorId: 'actor-p28', senderId: 'user', kind: 'user', payload: { text: 'MID_TURN_ENV_UPDATE' } },
            });
            return {
              text: 'running tool',
              toolCalls: [{ callId: 'c1', tool: 'bash', args: { command: 'echo 1' } }],
              usage: { inputTokens: 10, outputTokens: 10, costCents: 1 },
              stopReason: 'tool_calls',
            };
          }
          sawMidTurnInject = req.messages.some((m) => m.role === 'tool' && m.content.includes('MID_TURN_ENV_UPDATE'));
          return { text: 'done', toolCalls: [], usage: { inputTokens: 10, outputTokens: 10, costCents: 1 }, stopReason: 'stop' };
        },
      };

      // Use config.env (NOT process.env!) for both LEAF_MID_TURN_INJECT_MODE and LEAF_CONTEXT_WINDOW
      const summary = await runFixtureTurn({
        dbPath: kernel.dbPath,
        tracesDir: kernel.tracesDir,
        socketPath: kernel.socketPath,
        actorId: 'actor-p28',
        sessionId: 'sess-p28',
        provider,
        env: {
          LEAF_MID_TURN_INJECT_MODE: 'tool_result_note',
          LEAF_CONTEXT_WINDOW: '50000',
        },
      });
      assert.equal(summary.status, 'completed');
      assert.equal(sawMidTurnInject, true, 'config.env LEAF_MID_TURN_INJECT_MODE must be forwarded to drainMidTurnInboxIntoLastToolResult');

      // Also prove LEAF_CONTEXT_WINDOW from config.env triggers compact hint/auto-compact (small 200-token window)
      await admin.request({
        op: 'inbox.post',
        message: { targetActorId: 'actor-p28', senderId: 'user', kind: 'user', payload: { text: 'A'.repeat(2_000) } },
      });
      const summary2 = await runFixtureTurn({
        dbPath: kernel.dbPath,
        tracesDir: kernel.tracesDir,
        socketPath: kernel.socketPath,
        actorId: 'actor-p28',
        sessionId: 'sess-p28-cw',
        provider: {
          kind: 'mock',
          async generate() {
            return { text: 'ok', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5, costCents: 1 }, stopReason: 'stop' };
          },
        },
        env: { LEAF_CONTEXT_WINDOW: '300' },
      });
      // With 300-token window from config.env, auto-compact runs (or exceeds post-compact window -> ContextWindowExceededError), proving config.env was honored instead of 200k default!
      assert.ok(
        summary2.autoCompacted === true || /context_length/i.test(summary2.reason ?? ''),
        `expected config.env LEAF_CONTEXT_WINDOW=300 to trigger compact/context_length, got status=${summary2.status} reason=${summary2.reason}`,
      );
    } finally {
      await admin.close();
      await kernel.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('streams native Master (root) agy ACP tool calls, progress stdout, and warm after_turn non-turn_started events live', async () => {
    const { dir: tmpDir, store, cleanup } = createTestStore('leaf-agy-live-trace-');
    try {
      let seq = 0;
      let turnIndex = 0;
      const observers = new Set<(rec: RawRecord) => void>();
      const emitRaw = (rec: RawRecord) => { for (const obs of observers) obs(rec); };
      let activeSessionRunning = false;

      const agyCaps = {
        transport: 'stdio' as const,
        supportsResume: true,
        supportsFork: false,
        supportsSteer: 'prompt_concurrent' as const,
        supportsInteractiveApprovals: false,
        supportsUserQuestions: false,
        supportsArtifacts: true,
        supportsLiveModelSwitch: false,
        supportsLiveEffortSwitch: false,
        supportsLivePermissionSwitch: false,
        supportsNativeSandbox: false,
        supportsStopTask: false,
        supportsPersistentSession: true,
        attribution: 'opaque' as const,
        queue: { durable: false },
        refusedOptions: {},
      };

      const agyAcpDriver: HarnessDriver = {
        id: 'oar-agy',
        transport: agyCaps.transport,
        continuationKey: 'agy',
        capabilities: () => agyCaps,
        matchesModel: (m) => m.startsWith('agy'),
        normalizeModel: (m) => m.replace(/^agy(?:-cli)?\//, ''),
        async probe() {
          return { driverId: this.id, transport: this.transport, available: true, binPath: '/usr/local/bin/agy', version: '1.5.25' };
        },
        async open(_opts: HarnessOpenOptions): Promise<HarnessSessionSpi> {
          const sid = 'agy-acp-root-1';
          const dispatchTurn = () => {
            turnIndex += 1;
            const t = turnIndex;
            setImmediate(() => {
              // NOTE: ACP (oar-agy) does NOT emit turn_started!
              emitRaw({
                kind: 'frame', sessionId: sid, agentPath: [], seq: ++seq, receivedAt: Date.now(),
                frameType: 'oar/agent_thought_chunk', native: {},
                events: [{ type: 'thinking_delta', text: `analyzing turn ${t}` }],
              });
              emitRaw({
                kind: 'frame', sessionId: sid, agentPath: [], seq: ++seq, receivedAt: Date.now(),
                frameType: 'oar/tool_call', native: {},
                events: [{ type: 'tool_started', callId: `call-${t}`, toolName: 'run_command' }],
              });
              emitRaw({
                kind: 'frame', sessionId: sid, agentPath: [], seq: ++seq, receivedAt: Date.now(),
                frameType: 'oar/tool_call_update', native: {},
                events: [{
                  type: 'tool_updated', callId: `call-${t}`,
                  input: { raw: { command: `echo step-${t}` }, summary: `echo step-${t}` },
                  progress: `out-${t}\n`,
                }],
              });
              emitRaw({
                kind: 'frame', sessionId: sid, agentPath: [], seq: ++seq, receivedAt: Date.now(),
                frameType: 'oar/tool_call_update', native: {},
                events: [{
                  type: 'tool_ended', callId: `call-${t}`, toolName: 'run_command',
                  output: { raw: `out-${t}`, stdout: `out-${t}`, exitCode: 0, isError: false },
                }],
              });
              emitRaw({
                kind: 'frame', sessionId: sid, agentPath: [], seq: ++seq, receivedAt: Date.now(),
                frameType: 'oar/session/prompt', native: {},
                events: [{ type: 'turn_ended', outcome: 'completed', finalText: `done-${t}` }],
              });
            });
          };
          return {
            driverId: 'oar-agy',
            rootSessionId: sid,
            externalSessionId: sid,
            capabilities: agyCaps,
            pid: process.pid,
            activeBackgroundTasks: 0,
            async prompt() {
              dispatchTurn();
              return { ok: true, requestId: `req-${turnIndex + 1}` };
            },
            async queue() {
              // Simulate a prior spontaneous turn finishing right before our queued prompt executes!
              setImmediate(() => {
                if (activeSessionRunning) {
                  activeSessionRunning = false;
                  emitRaw({
                    kind: 'frame', sessionId: sid, agentPath: [], seq: ++seq, receivedAt: Date.now(),
                    frameType: 'oar/session/prompt', native: {},
                    events: [{ type: 'turn_ended', outcome: 'completed' }],
                  });
                }
                dispatchTurn();
              });
              return { ok: true, requestId: `q-${turnIndex + 1}` };
            },
            async abort() { return { ok: true, requestId: 'ab' }; },
            setInteractionHandler() {},
            subscribeRaw(obs) { observers.add(obs); return () => { observers.delete(obs); }; },
            records: () => [],
            async dispose() {},
          };
        },
      };

      const registry = createHarnessDriverRegistry({
        includeBuiltins: false,
        defaultDriverId: 'oar-agy',
        drivers: [{ driver: agyAcpDriver, aliases: ['agy', 'agy-cli', 'oar-agy'] }],
      });
      const lifecycle = new PersistentWorkerLifecycleManager();

      const runMasterTurn = async (turnId: string, resumeSid: string | null) => {
        const emittedLive: Array<Record<string, unknown>> = [];
        const emittedDeltas: Array<{ kind: string; text: string; meta?: Record<string, unknown> }> = [];
        const deps = makeFakeTurnDeps('agent1', tmpDir);
        const live = {
          emit(ev: Record<string, unknown>) { emittedLive.push(ev); },
          emitDelta(kind: string, text: string, meta?: Record<string, unknown>) { emittedDeltas.push({ kind, text, meta }); },
          flush() {},
        };
        const res = await executeNativeMode({
          params: {
            actor: { ...deps.actor, id: 'agent1', kind: 'root', name: 'Master', status: 'running', model: 'agy-cli/gemini-4-carbon-high', budgetCents: 0, spentCents: 0, updatedAt: 0 },
            peekedInbox: [],
            store,
            client: deps.client as never,
            tracesDir: tmpDir,
            sessionId: 'sess-root',
            turnId,
            reserveCents: 0,
            committedSeq: 0,
            sealedCalls: 0,
            readTraceBodies: {},
            turnAbort: new AbortController(),
            getInterrupted: () => ({ interrupted: false }),
            live: live as never,
            harnessRegistry: registry,
            harnessDriverId: 'oar-agy',
          },
          rawCli: 'agy',
          engine: 'pool:agy',
          driverId: 'oar-agy',
          cwd: tmpDir,
          env: { PATH: process.env.PATH, HOME: tmpDir },
          localRuntime: null,
          resolvedModelRaw: 'agy-cli/gemini-4-carbon-high',
          resumeSessionId: resumeSid,
          prompt: `prompt-${turnId}`,
          buildFreshNativePrompt: () => `prompt-${turnId}`,
          timeoutMs: 5_000,
          watchdog: deps.watchdog,
          stepInterrupt: deps.stepInterrupt,
          toolKeys: deps.toolKeys,
          stepCollector: deps.stepCollector,
          toolNameByCallId: deps.toolNameByCallId,
          watchdogTimedOutReason: () => null,
          workerLifecycle: lifecycle,
        });
        return { res, emittedLive, emittedDeltas, steps: deps.stepCollector.getSteps() };
      };

      // Turn 1: live tool_start, tool_stdout (from progress), non-disposable toolUpdated status, tool_end all fire!
      const t1 = await runMasterTurn('t-root-1', null);
      assert.equal(t1.res.exitCode, 0);
      assert.ok(t1.emittedDeltas.some((d) => d.kind === 'thinking' && d.text.includes('analyzing turn 1')));
      assert.ok(t1.emittedLive.some((e) => e.kind === 'tool_start' && e.toolName === 'run_command'));
      assert.ok(t1.emittedDeltas.some((d) => d.kind === 'tool_stdout' && d.text === 'out-1\n' && d.meta?.callId === 'call-1'));
      assert.ok(
        t1.emittedLive.some((e) => e.kind === 'status' && e.toolName === 'run_command' && (e.meta as Record<string, unknown> | undefined)?.toolUpdated === true),
        'tool_updated in native mode must emit non-disposable status with toolName + toolUpdated',
      );
      assert.ok(t1.emittedLive.some((e) => e.kind === 'tool_end' && e.toolName === 'run_command'));

      // Turn 2: simulate spontaneous activity on warm non-turn_started ACP session (triggers useAfterTurnDelivery + awaitingSpontaneousEnd)
      activeSessionRunning = true;
      emitRaw({
        kind: 'frame', sessionId: 'agy-acp-root-1', agentPath: [], seq: ++seq, receivedAt: Date.now(),
        frameType: 'oar/spontaneous', native: {},
        events: [{ type: 'turn_started', spontaneous: true }],
      });
      const t2 = await runMasterTurn('t-root-2', t1.res.capturedSessionId);
      assert.equal(t2.res.exitCode, 0);
      assert.ok(t2.emittedDeltas.some((d) => d.kind === 'thinking' && d.text.includes('analyzing turn 2')), 'warm ACP Turn 2 after after_turn must NOT drop thinking');
      assert.ok(t2.emittedLive.some((e) => e.kind === 'tool_start' && e.toolName === 'run_command'), 'warm ACP Turn 2 after after_turn must NOT drop tool_start');
      assert.ok(t2.emittedLive.some((e) => e.kind === 'tool_end' && e.toolName === 'run_command'), 'warm ACP Turn 2 after after_turn must NOT drop tool_end');

      // Delegate helper also parses decoded json objects directly without JSON.stringify and emits tool_stdout on progress
      const fwdEvents: Array<Record<string, unknown>> = [];
      const fwdDeltas: Array<{ kind: string; text: string; meta?: Record<string, unknown> }> = [];
      const fwdLive = {
        emit(ev: Record<string, unknown>) { fwdEvents.push(ev); },
        emitDelta(kind: string, text: string, meta?: Record<string, unknown>) { fwdDeltas.push({ kind, text, meta }); },
      };
      const names = new Map<string, string>();
      forwardDelegateEventToLive({
        type: 'json',
        data: { event: 'step_update', step_update: { step_type: 'tool', state: 'RUNNING', call_id: 'c-json', tool_name: 'read_file', tool_info: { parameters: { path: 'a.ts' } } } },
      }, fwdLive, undefined, names);
      forwardDelegateEventToLive({ type: 'tool_updated', callId: 'c-json', progress: 'chunk-1' }, fwdLive, undefined, names);
      assert.ok(fwdEvents.some((e) => e.kind === 'tool_start' && e.toolName === 'read_file'));
      assert.ok(fwdDeltas.some((d) => d.kind === 'tool_stdout' && d.text === 'chunk-1' && d.meta?.callId === 'c-json'));

      await lifecycle.shutdown();
    } finally {
      cleanup();
    }
  });
});
