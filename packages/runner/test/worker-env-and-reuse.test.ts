import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createHarnessDriverRegistry, prepareOarChildEnv } from '../../harness/src/index.ts';
import { parseActorWorkspaceBindingJson, RELEASE_CANARY_ACTOR_ID } from '../../platform/src/index.ts';
import { isSensitiveHostDaemonEnvKey, prepareAgyChildEnv, resolveDelegateWorktreePaths } from '../src/harness-child-env.ts';
import { applyWorkerEnvHygiene, createActorToolExecutor, resolveWorkerTmpDir } from '../src/host-turn-env.ts';
import {
  runDelegateTurn,
  runTurnLoop,
  type DelegateExecutionRequest,
  type DelegateExecutor,
} from '../src/index.ts';
import type { ActorRecord, InboxRecord } from '../src/store-ro.ts';
import {
  PersistentWorkerLifecycleManager,
  deriveWorkerReuseAxes,
  type PersistentCliSessionHandle,
} from '../src/worker-lifecycle.ts';
import { createSpyCodexDriver } from './helpers/drivers.ts';
import { createTestKernel } from './helpers/kernel.ts';
import { withTmpDirSync } from './helpers/tmp.ts';

function safeTestTmpBase(): string {
  if (process.platform !== 'win32') {
    try {
      fs.accessSync('/tmp', fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
      return '/tmp';
    } catch {}
  }
  return os.tmpdir();
}

function createFakeHandle(overrides: Partial<PersistentCliSessionHandle> = {}): PersistentCliSessionHandle {
  let exited = false;
  return {
    driverId: 'agy',
    continuationKey: 'agy',
    runtimeId: null,
    worktreeRoot: '/tmp/wt-1',
    model: 'gemini-4-neon',
    externalSessionId: 'sess-1',
    supportsPerTurnEnv: true,
    isExited: () => exited,
    abortTurn: () => {},
    closeProcess: () => {
      exited = true;
    },
    ...overrides,
  };
}

interface CapturedWorkerEnv {
  cli: string;
  actorId: string | null;
  home: string | null;
  userprofile: string | null;
  xdgConfigHome: string | null;
  claudeConfigDir: string | null;
  codexHome: string | null;
  tmpdir: string | null;
  worktreeRoot: string | null;
  ctxProxySock: string | null;
  kernelSock: string | null;
  rootSecret: string | null;
  anthropicKey: string | null;
  openaiKey: string | null;
  ambient: string[];
  credText: string | null;
}

describe('Worker TMPDIR & Environment Hygiene Isolation', () => {
  const tempDirs: string[] = [];
  const lockedDirs: string[] = [];

  afterEach(() => {
    for (const dir of lockedDirs.splice(0)) {
      try { fs.chmodSync(dir, 0o700); } catch {}
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolveWorkerTmpDir namespaces default root by UID and falls back when env.TMPDIR is inaccessible or nested', () => {
    const base = fs.mkdtempSync(path.join(safeTestTmpBase(), 'leaf-worker-tmp-'));
    tempDirs.push(base);

    const writableBase = path.join(base, 'writable');
    fs.mkdirSync(writableBase, { recursive: true, mode: 0o700 });
    const resolved = resolveWorkerTmpDir('del-model-a3e2bee9', { env: { TMPDIR: writableBase } });
    const expectedSubdir = typeof process.getuid === 'function' ? `leaf-workers-${process.getuid()}` : 'leaf-workers';
    assert.equal(resolved, path.join(writableBase, expectedSubdir, 'worker-del-model-a3e2bee9'));
    assert.equal(fs.existsSync(resolved), true);

    if (process.platform !== 'win32') {
      const locked = path.join(base, 'example-core-locked');
      fs.mkdirSync(locked, { recursive: true, mode: 0o700 });
      fs.chmodSync(locked, 0o000);
      lockedDirs.push(locked);

      const fallbackFromLocked = resolveWorkerTmpDir('del-model-a3e2bee9', { env: { TMPDIR: locked } });
      assert.ok(!fallbackFromLocked.startsWith(locked));
      assert.ok(fallbackFromLocked.includes(expectedSubdir));
      assert.equal(fs.existsSync(fallbackFromLocked), true);

      const nested = path.join(writableBase, expectedSubdir, 'worker-parent');
      const fallbackFromNested = resolveWorkerTmpDir('del-model-child', { env: { TMPDIR: nested } });
      assert.ok(!fallbackFromNested.startsWith(nested));
      assert.equal(fs.existsSync(fallbackFromNested), true);
    }
  });

  it('applyWorkerEnvHygiene({ omitTmpDir: true }) strips TMPDIR/TEMP/TMP without creating runner-UID directories', () => {
    const base = fs.mkdtempSync(path.join(safeTestTmpBase(), 'leaf-hygiene-'));
    tempDirs.push(base);
    const workerRoot = path.join(base, 'unused-runner-root');

    const cleaned = applyWorkerEnvHygiene(
      {
        PATH: process.env.PATH,
        TMPDIR: '/tmp/leaf-workers/worker-stale',
        TEMP: '/tmp/leaf-workers/worker-stale',
        TMP: '/tmp/leaf-workers/worker-stale',
        LEAF_GATEWAY_TOKEN: 'secret-tok',
      },
      { actorId: 'del-model-a3e2bee9', baseTmpDir: workerRoot, omitTmpDir: true },
    );
    assert.equal(cleaned.TMPDIR, undefined);
    assert.equal(cleaned.TEMP, undefined);
    assert.equal(cleaned.TMP, undefined);
    assert.equal(cleaned.LEAF_GATEWAY_TOKEN, undefined);
    assert.equal(fs.existsSync(workerRoot), false);
  });

  it('executeDelegateMode omits runner-UID TMPDIR over execd RPC, while preserving per-UID TMPDIR in direct mode', async () => {
    const k = await createTestKernel('leaf-delegate-rpc-tmp-', { groupCommitMs: 2, idleSweepIntervalMs: 0 });
    const runnerTmpRoot = path.join(k.dir, 'runner-example-core-tmp');
    try {
      await k.client.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: k.workDir });
      await k.client.request({ op: 'issue.create', issue: { id: 'I3748', num: 3748, title: 'Cross-UID TMPDIR', status: 'doing', assigneeId: 'root' } });
      await k.client.upsertActor({
        id: 'del-model-rpc1', kind: 'worker', name: 'codex-rpc1', parentId: 'root',
        status: 'idle', model: 'delegate:codex', workDir: k.workDir, issueId: 'I3748',
      });
      await k.client.postInbox({
        targetActorId: 'del-model-rpc1', senderId: 'root', kind: 'delegate', refId: 'I3748',
        payload: { cli: 'codex', goal: 'check tmpdir', workDir: k.workDir },
      });

      const capturedRpcReqs: DelegateExecutionRequest[] = [];
      const fakeExecdDelegate: DelegateExecutor = {
        async runDelegate(req) {
          capturedRpcReqs.push(req);
          return { exitCode: 0, text: 'done', stderr: '', durationMs: 5, events: [] };
        },
      };

      const acq1 = await k.client.acquireTurn('del-model-rpc1', 'turn-rpc-1');
      assert.equal(acq1.ok, true);
      const rpcRes = await runDelegateTurn({
        actor: k.store.actors.get('del-model-rpc1')!, peekedInbox: k.store.inbox.peek('del-model-rpc1', 10),
        client: k.client, store: k.store, tracesDir: k.tracesDir,
        sessionId: 'sess-rpc-1', turnId: 'turn-rpc-1', leaseEpoch: acq1.leaseEpoch,
        reserveCents: 0, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: fakeExecdDelegate,
        env: { PATH: process.env.PATH, TMPDIR: k.dir, LEAF_WORKER_TMP_ROOT: runnerTmpRoot },
      });
      assert.equal(rpcRes.status, 'completed', rpcRes.reason);
      assert.equal(capturedRpcReqs.length, 1);
      assert.equal(capturedRpcReqs[0]!.runtimeEnv?.TMPDIR, undefined);
      assert.equal(capturedRpcReqs[0]!.runtimeEnv?.TEMP, undefined);
      assert.equal(capturedRpcReqs[0]!.runtimeEnv?.TMP, undefined);
      assert.equal(fs.existsSync(runnerTmpRoot), false);

      // Direct local mode uses a per-UID worker TMPDIR and removes its
      // Leaf-managed actor directory when the inline turn settles.
      const spy = createSpyCodexDriver({ id: 'codex', asyncEmit: true, finalText: 'ok' });
      const registry = createHarnessDriverRegistry({ includeBuiltins: false });
      registry.register(spy.driver);
      await k.client.upsertActor({
        id: 'del-model-direct1', kind: 'worker', name: 'codex-direct1', parentId: 'root',
        status: 'idle', model: 'delegate:codex', workDir: k.workDir, issueId: 'I3748',
      });
      await k.client.postInbox({
        targetActorId: 'del-model-direct1', senderId: 'root', kind: 'delegate', refId: 'I3748',
        payload: { cli: 'codex', goal: 'check direct tmpdir', workDir: k.workDir },
      });
      const acq2 = await k.client.acquireTurn('del-model-direct1', 'turn-direct-1');
      assert.equal(acq2.ok, true);
      const directRes = await runDelegateTurn({
        actor: k.store.actors.get('del-model-direct1')!, peekedInbox: k.store.inbox.peek('del-model-direct1', 10),
        client: k.client, store: k.store, tracesDir: k.tracesDir,
        sessionId: 'sess-direct-1', turnId: 'turn-direct-1', leaseEpoch: acq2.leaseEpoch,
        reserveCents: 0, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        harnessRegistry: registry,
        env: { PATH: process.env.PATH, TMPDIR: k.dir, LEAF_WORKER_TMP_ROOT: runnerTmpRoot },
      });
      assert.equal(directRes.status, 'completed', directRes.reason);
      assert.equal(spy.openCalls.length, 1);
      const directTmp = spy.openCalls[0]!.env?.TMPDIR;
      assert.equal(directTmp, path.join(runnerTmpRoot, 'worker-del-model-direct1'));
      assert.equal(fs.existsSync(directTmp!), false);
    } finally {
      await k.cleanup();
    }
  });

  it('createActorToolExecutor with LEAF_EXECD_SOCK strips runner-UID TMPDIR/TEMP/TMP before RPC to execd', async () => {
    const base = fs.mkdtempSync(path.join(safeTestTmpBase(), 'leaf-toolexec-'));
    tempDirs.push(base);
    const seenRuntimeEnvs: Array<Record<string, string> | undefined> = [];
    const fakeExecdClient = {
      socketPath: path.join(base, 'fake-execd.sock'),
      async execute(_call: unknown, ctx: { runtimeEnv?: Record<string, string> }) {
        seenRuntimeEnvs.push(ctx.runtimeEnv);
        return { text: 'ok', isError: false };
      },
      async close() {},
    };

    const exec = createActorToolExecutor({
      dbPath: path.join(base, 'state.db'), tracesDir: path.join(base, 'traces'), socketPath: path.join(base, 'kernel.sock'),
      actorId: 'del-model-tool1', actorWorkDir: base, execdClient: fakeExecdClient as never,
      env: { PATH: process.env.PATH, LEAF_EXECD_SOCK: path.join(base, 'fake-execd.sock'), LEAF_WORKER_TMP_ROOT: path.join(base, 'runner-tmp-root') },
    });
    try {
      await exec.executeCall(
        { assistantId: 'asst-1', started: new Map(), results: new Map(), interruptController: new AbortController() },
        { callId: 'c1', tool: 'read', args: { path: 'x' } },
      );
      assert.equal(seenRuntimeEnvs.length, 1);
      assert.equal(seenRuntimeEnvs[0]?.TMPDIR, undefined);
      assert.equal(seenRuntimeEnvs[0]?.TEMP, undefined);
      assert.equal(seenRuntimeEnvs[0]?.TMP, undefined);
    } finally {
      await exec.close?.();
    }
  });
});

describe('Single-User Host HOME Inheritance vs Multi-Account Pool Isolation', () => {
  it('native root and workers hold distinct homes, refresh login one way, and resume per actor', async () => {
    const k = await createTestKernel('leaf-agy-local-');
    const host = path.join(k.dir, 'host');
    const login = path.join(host, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified');
    const prepare = (id: string, engine = 'agy') => prepareAgyChildEnv({
      baseEnv: { HOME: host, USERPROFILE: host, AGY_HOME: host, GEMINI_CLI_HOME: host },
      actor: { id, kind: id === 'root' ? 'root' : 'worker' } as ActorRecord,
      client: k.client, store: k.store,
      tracesDir: k.tracesDir, cwd: k.dir, turnId: id, runtime: null, engine,
    });
    try {
      fs.mkdirSync(path.dirname(login), { recursive: true });
      fs.writeFileSync(login, 'original');
      const homes = await Promise.all([prepare('root'), prepare('del-1', 'oar-agy'), prepare(RELEASE_CANARY_ACTOR_ID)]);
      const [root, worker, canary] = homes;
      const state = (home: string) => path.join(home, '.gemini', 'antigravity-cli');
      try {
        assert.equal(new Set(homes.map(h => h.homeDir)).size, 3);
        assert.equal(canary.homeMode, 'ephemeral');
        for (const h of homes) {
          assert.equal(h.env.HOME, host);
          assert.equal(h.env.USERPROFILE, host);
          assert.equal(h.agyProfileDir, h.env.GEMINI_HOME);
          assert.equal(h.env.GEMINI_HOME, path.join(h.homeDir!, '.gemini'));
          assert.equal(h.env.AGY_HOME, state(h.homeDir!));
          assert.equal(h.credentialSnapshots, undefined);
          assert.equal(fs.readFileSync(path.join(state(h.homeDir!), path.basename(login)), 'utf8'), 'original');
          const config = path.join(h.env.GEMINI_HOME!, 'config');
          assert.match(fs.readFileSync(path.join(config, 'AGENTS.md'), 'utf8'), /# Leaf Runtime Overrides/);
          assert.equal(JSON.parse(fs.readFileSync(path.join(config, 'hooks.json'), 'utf8'))['leaf-block-host-tools'].PreToolUse.length, 2);
        }
        fs.writeFileSync(path.join(state(root.homeDir!), path.basename(login)), 'actor');
        fs.writeFileSync(path.join(state(root.homeDir!), 'last_conversations.json'), 'resume-id');
        assert.equal(fs.existsSync(path.join(state(worker.homeDir!), 'last_conversations.json')), false);
      } finally {
        await Promise.all(homes.map(h => h.cleanup()));
      }
      assert.equal(fs.existsSync(canary.homeDir!), false);
      assert.equal(fs.readFileSync(login, 'utf8'), 'original');
      fs.writeFileSync(login, 'new');
      const resumed = await prepare('root');
      try {
        assert.equal(resumed.homeDir, root.homeDir);
        assert.equal(fs.readFileSync(path.join(state(resumed.homeDir!), path.basename(login)), 'utf8'), 'new');
        assert.equal(fs.readFileSync(path.join(state(resumed.homeDir!), 'last_conversations.json'), 'utf8'), 'resume-id');
        assert.equal(fs.readFileSync(login, 'utf8'), 'new');
      } finally { await resumed.cleanup(); }
    } finally { await k.cleanup(); }
  });

  it('parallel single-user workers keep host toolchains and isolate agy state', async () => {
    const k = await createTestKernel('leaf-single-user-home-');
    const hostHome = path.join(k.dir, 'host-home');
    const homesRoot = path.join(k.dir, 'delegate-homes');
    const workerTmpRoot = path.join(k.dir, 'worker-tmp');
    const wtClaude = path.join(k.dir, 'wt-claude');
    const wtCodex = path.join(k.dir, 'wt-codex');
    const wtAgy = path.join(k.dir, 'wt-agy');
    const logPath = path.join(k.dir, 'worker-env.jsonl');

    await Promise.all([
      fsp.mkdir(path.join(hostHome, '.claude'), { recursive: true }),
      fsp.mkdir(path.join(hostHome, '.codex'), { recursive: true }),
      fsp.mkdir(path.join(hostHome, '.gemini', 'antigravity-cli'), { recursive: true }),
      fsp.mkdir(wtClaude, { recursive: true }),
      fsp.mkdir(wtCodex, { recursive: true }),
      fsp.mkdir(wtAgy, { recursive: true }),
      fsp.mkdir(workerTmpRoot, { recursive: true }),
    ]);
    await fsp.writeFile(path.join(hostHome, '.claude', '.credentials.json'), '{"claudeOauth":"host-claude-ok"}');
    await fsp.writeFile(path.join(hostHome, '.codex', 'auth.json'), '{"token":"host-codex-ok"}');
    await fsp.writeFile(path.join(hostHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), '{"token":"host-agy-ok"}');

    const writeMockCli = async (name: string, credRelPath: string, outputLines: string[]): Promise<string> => {
      const binPath = path.join(k.dir, `mock-${name}.mjs`);
      await fsp.writeFile(
        binPath,
        `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
let home = process.env.HOME || "";
if (${JSON.stringify(name)} === "agy") {
  const i = process.argv.indexOf("--gemini_dir");
  const profile = process.argv[i + 1];
  if (i < 0 || profile !== process.env.GEMINI_HOME || !profile.startsWith(${JSON.stringify(path.join(fs.realpathSync(k.dir), 'agy-homes') + path.sep)})) throw Error("wrong agy profile");
  home = path.dirname(profile);
  const config = path.join(home, ".gemini", "config");
  if (!fs.readFileSync(path.join(config, "AGENTS.md"), "utf8").includes("# Leaf Runtime Overrides")) throw Error("missing rules");
  if (JSON.parse(fs.readFileSync(path.join(config, "hooks.json")))["leaf-block-host-tools"].PreToolUse.length !== 2) throw Error("missing hooks");
  fs.writeFileSync(path.join(home, ".gemini", "antigravity-cli", "last_conversations.json"), "child");
}
const credPath = home ? path.join(home, ${JSON.stringify(credRelPath)}) : "";
const credText = credPath && fs.existsSync(credPath) ? fs.readFileSync(credPath, "utf8") : null;
const capture = () => fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  cli: ${JSON.stringify(name)},
  actorId: process.env.LEAF_ACTOR_ID || null,
  home: process.env.HOME ?? null,
  userprofile: process.env.USERPROFILE ?? null,
  xdgConfigHome: process.env.XDG_CONFIG_HOME ?? null,
  claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null,
  codexHome: process.env.CODEX_HOME ?? null,
  tmpdir: process.env.TMPDIR ?? null,
  worktreeRoot: process.env.LEAF_WORKTREE_ROOT ?? null,
  ctxProxySock: process.env.LEAF_CTX_PROXY_SOCK ?? null,
  kernelSock: process.env.LEAF_KERNEL_SOCK ?? null,
  rootSecret: process.env.LEAF_ROOT_TOKEN_SECRET ?? null,
  anthropicKey: process.env.ANTHROPIC_API_KEY ?? null,
  openaiKey: process.env.OPENAI_API_KEY ?? null,
  ambient: Object.keys(process.env).filter(k => ['CODEX_API_KEY','GEMINI_API_KEY','GOOGLE_API_KEY','WINDSURF_API_KEY','DEVIN_API_KEY','OPENCODE_API_KEY','OPENROUTER_API_KEY','ANTHROPIC_AUTH_TOKEN','CLAUDE_CODE_OAUTH_TOKEN'].includes(k)),
  credText,
}) + "\\n");
if (${JSON.stringify(name)} === "claude") {
  const sessionId = "sid-claude-1";
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  const textOf = (msg) => {
    const content = msg.message?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.filter((part) => part?.type === "text").map((part) => part.text || "").join("");
    return "";
  };
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.type === "control_request") {
      const req = msg.request || {};
      const id = msg.request_id;
      if (req.subtype === "initialize") {
        send({ type: "control_response", response: { subtype: "success", request_id: id, response: {
          session_id: sessionId, model: "claude-sonnet-4-6", account: { email: "test@example.invalid" },
        } } });
      } else if (req.subtype === "get_settings") {
        send({ type: "control_response", response: { subtype: "success", request_id: id, response: { applied: { effort: null } } } });
      } else if (req.subtype === "get_status") {
        send({ type: "control_response", response: { subtype: "success", request_id: id, response: { session_id: sessionId, model: "claude-sonnet-4-6", sections: [] } } });
      } else if (req.subtype === "get_usage") {
        send({ type: "control_response", response: { subtype: "success", request_id: id, response: { session: { model_usage: {} } } } });
      } else {
        send({ type: "control_response", response: { subtype: "success", request_id: id, response: {} } });
      }
      return;
    }
    if (msg.type !== "user") return;
    capture();
    const text = textOf(msg);
    const result = "claude-done";
    send({ type: "assistant", session_id: sessionId, message: { id: "m-1", content: [{ type: "text", text: result }] } });
    send({ type: "result", session_id: sessionId, subtype: "success", result, is_error: false });
  });
} else if (${JSON.stringify(name)} === "codex") {
  const threadId = "thr-codex-1";
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    const { id, method, params = {} } = msg;
    if (method === "initialize") {
      send({ id, result: { userAgent: "codex/0.179.0" } });
    } else if (method === "initialized") {
      return;
    } else if (method === "thread/start") {
      send({ id, result: { thread: { id: threadId }, model: params.model || "gpt-5.4" } });
    } else if (method === "turn/start") {
      capture();
      const turnId = "turn-1";
      send({ id, result: { turn: { id: turnId } } });
      send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
      send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m-1", delta: "codex-done" } });
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
    } else if (method === "turn/interrupt") {
      send({ id, result: { interrupted: true } });
    }
  });
} else if (${JSON.stringify(name)} === "agy") {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let emitted = false;
  rl.on("line", () => {
    if (emitted) return;
    emitted = true;
    capture();
    for (const line of ${JSON.stringify(outputLines)}) { console.log(line); }
    rl.close();
  });
} else {
  capture();
  for (const line of ${JSON.stringify(outputLines)}) { console.log(line); }
}
`,
        { mode: 0o755 },
      );
      return binPath;
    };

    const mockClaude = await writeMockCli('claude', '.claude/.credentials.json', [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-claude-1' }),
      JSON.stringify({ type: 'result', subtype: 'success', session_id: 'sid-claude-1', result: 'claude-done' }),
    ]);
    const mockCodex = await writeMockCli('codex', '.codex/auth.json', [
      JSON.stringify({ type: 'thread.started', thread_id: 'thr-codex-1' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'codex-done' } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 4 } }),
    ]);
    const mockAgy = await writeMockCli('agy', '.gemini/antigravity-cli/antigravity-oauth-token', [
      JSON.stringify({ event: 'init', conversation_id: 'sid-agy-1' }),
      JSON.stringify({ event: 'result', result: { conversation_id: 'sid-agy-1', status: 'SUCCESS', response: 'agy-done' } }),
    ]);

    try {
      await k.client.upsertActor({ id: 'root', kind: 'root', name: 'Master', model: 'google/gemini-2.5-pro', status: 'idle' });
      await k.client.request({ op: 'issue.create', issue: { id: 'I4372', num: 4372, title: 'Single-user parallel dispatch', status: 'doing', assigneeId: 'root' } });

      const workers = [
        { id: 'del-claude-w1', model: 'delegate:oar-claude/claude-sonnet-4-6', workDir: wtClaude },
        { id: 'del-model-w2', model: 'delegate:oar-codex/gpt-5.4', workDir: wtCodex },
        { id: 'del-sim-w3', model: 'delegate:agy', workDir: wtAgy },
      ] as const;

      for (const w of workers) {
        await k.client.upsertActor({ id: w.id, kind: 'worker', name: w.id, parentId: 'root', issueId: 'I4372', model: w.model, workDir: w.workDir, status: 'idle' });
        await k.client.postInbox({ targetActorId: w.id, senderId: 'root', kind: 'delegate', refId: 'I4372', payload: { goal: `run ${w.id}` } });
      }

      const desktopHostEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: hostHome,
        USERPROFILE: hostHome,
        GEMINI_HOME: path.join(hostHome, '.gemini'),
        XDG_CONFIG_HOME: path.join(hostHome, '.config'),
        LEAF_MODE: 'local',
        LEAF_DELEGATE_HOMES_DIR: homesRoot,
        LEAF_WORKER_TMP_ROOT: workerTmpRoot,
        LEAF_CLAUDE_BIN: mockClaude,
        LEAF_DELEGATE_CLAUDE_BIN: mockClaude,
        LEAF_CODEX_BIN: mockCodex,
        LEAF_DELEGATE_CODEX_BIN: mockCodex,
        LEAF_AGY_BIN: mockAgy,
        LEAF_DELEGATE_AGY_BIN: mockAgy,
        LEAF_HARNESS_DRIVER: 'agy-stream-json',
        LEAF_ROOT_TOKEN_SECRET: 'host-secret-must-strip',
        GITHUB_TOKEN: ['gh', 'p_', 'hostMustStrip'].join(''),
        CLAUDE_CODE_SESSION_ID: 'parent-session-must-strip',
        ANTHROPIC_API_KEY: 'ambient-anthropic-local',
        OPENAI_API_KEY: 'ambient-openai-local',
        CODEX_API_KEY: 'ambient', GEMINI_API_KEY: 'ambient', GOOGLE_API_KEY: 'ambient',
        WINDSURF_API_KEY: 'ambient', DEVIN_API_KEY: 'ambient', OPENCODE_API_KEY: 'ambient',
        OPENROUTER_API_KEY: 'ambient', ANTHROPIC_AUTH_TOKEN: 'ambient', CLAUDE_CODE_OAUTH_TOKEN: 'ambient',
      };

      const results = await Promise.all(
        workers.map((w, idx) =>
          runTurnLoop({
            dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
            actorId: w.id, sessionId: `sess-i4372-${idx}`, requireSandboxedDelegate: false, env: desktopHostEnv,
          }),
        ),
      );
      for (const r of results) assert.equal(r.status, 'completed', r.reason);

      const records = (await fsp.readFile(logPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as CapturedWorkerEnv);
      assert.equal(records.length, 3);
      const byCli = new Map(records.map((r) => [r.cli, r]));
      const claudeRec = byCli.get('claude')!;
      const codexRec = byCli.get('codex')!;
      const agyRec = byCli.get('agy')!;

      assert.equal(claudeRec.home, hostHome);
      assert.equal(claudeRec.userprofile, hostHome);
      assert.equal(claudeRec.xdgConfigHome, path.join(hostHome, '.config'));
      assert.equal(claudeRec.claudeConfigDir, null);
      assert.equal(claudeRec.credText, '{"claudeOauth":"host-claude-ok"}');

      assert.equal(codexRec.home, hostHome);
      assert.equal(codexRec.codexHome, null);
      assert.equal(codexRec.credText, '{"token":"host-codex-ok"}');

      assert.equal(agyRec.home, hostHome);
      assert.equal(agyRec.userprofile, hostHome);
      assert.equal(agyRec.xdgConfigHome, path.join(hostHome, '.config'));
      assert.equal(agyRec.credText, '{"token":"host-agy-ok"}');
      assert.equal(fs.existsSync(path.join(hostHome, '.gemini', 'config')), false);
      assert.equal(fs.existsSync(path.join(hostHome, '.gemini', 'antigravity-cli', 'last_conversations.json')), false);
      assert.equal(fs.existsSync(homesRoot), false);

      assert.equal(new Set(records.map((r) => r.tmpdir)).size, 3);
      assert.equal(new Set(records.map((r) => r.worktreeRoot)).size, 3);
      assert.equal(new Set(records.map((r) => r.ctxProxySock)).size, 3);
      for (const r of records) {
        assert.ok(r.tmpdir && r.tmpdir.startsWith(workerTmpRoot));
        assert.ok(r.ctxProxySock);
        assert.equal(r.kernelSock, null);
        assert.equal(r.rootSecret, null);
        assert.equal(r.anthropicKey, 'ambient-anthropic-local');
        assert.equal(r.openaiKey, 'ambient-openai-local');
        assert.ok(r.ambient.includes('ANTHROPIC_AUTH_TOKEN'), `${r.cli} should retain ANTHROPIC_AUTH_TOKEN in local mode`);
        assert.ok(r.ambient.includes('CLAUDE_CODE_OAUTH_TOKEN'), `${r.cli} should retain CLAUDE_CODE_OAUTH_TOKEN in local mode`);
        assert.ok(r.ambient.includes('CODEX_API_KEY'), `${r.cli} should retain CODEX_API_KEY in local mode`);
      }
    } finally {
      await k.cleanup();
    }
  });

  it('server multi-account pool mode (seedHomeDir configured) strictly isolates HOME, CLAUDE_CONFIG_DIR, CODEX_HOME, and credentials', async () => {
    const k = await createTestKernel('leaf-pool-home-');
    const hostHome = path.join(k.dir, 'host-home');
    const seedClaude = path.join(k.dir, 'seed-claude-slot1');
    const homesRoot = path.join(k.dir, 'delegate-homes');
    const logPath = path.join(k.dir, 'pool-env.jsonl');

    await Promise.all([
      fsp.mkdir(path.join(hostHome, '.claude'), { recursive: true }),
      fsp.mkdir(path.join(seedClaude, '.claude'), { recursive: true }),
    ]);
    await fsp.writeFile(path.join(hostHome, '.claude', '.credentials.json'), '{"claudeOauth":"HOST-DO-NOT-LEAK"}');
    await fsp.writeFile(path.join(seedClaude, '.claude', '.credentials.json'), '{"claudeOauth":"POOL-SLOT-1"}');

    const mockClaude = path.join(k.dir, 'mock-claude-pool.mjs');
    await fsp.writeFile(
      mockClaude,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
const home = process.env.HOME || "";
const credPath = path.join(home, ".claude", ".credentials.json");
const capture = () => fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  home,
  claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null,
  codexHome: process.env.CODEX_HOME ?? null,
  credText: fs.existsSync(credPath) ? fs.readFileSync(credPath, "utf8") : null,
}) + "\\n");
const sessionId = "sid-pool-1";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "control_request") {
    const req = msg.request || {};
    const id = msg.request_id;
    if (req.subtype === "initialize") {
      send({ type: "control_response", response: { subtype: "success", request_id: id, response: {
        session_id: sessionId, model: "claude-sonnet-4-6", account: { email: "test@example.invalid" },
      } } });
    } else if (req.subtype === "get_settings") {
      send({ type: "control_response", response: { subtype: "success", request_id: id, response: { applied: { effort: null } } } });
    } else if (req.subtype === "get_status") {
      send({ type: "control_response", response: { subtype: "success", request_id: id, response: { session_id: sessionId, model: "claude-sonnet-4-6", sections: [] } } });
    } else if (req.subtype === "get_usage") {
      send({ type: "control_response", response: { subtype: "success", request_id: id, response: { session: { model_usage: {} } } } });
    } else {
      send({ type: "control_response", response: { subtype: "success", request_id: id, response: {} } });
    }
    return;
  }
  if (msg.type !== "user") return;
  capture();
  send({ type: "assistant", session_id: sessionId, message: { id: "m-1", content: [{ type: "text", text: "pool-ok" }] } });
  send({ type: "result", session_id: sessionId, subtype: "success", result: "pool-ok", is_error: false });
});
`,
      { mode: 0o755 },
    );

    try {
      await k.client.upsertActor({ id: 'root', kind: 'root', name: 'Master', model: 'google/gemini-2.5-pro', status: 'idle' });
      await k.client.request({ op: 'issue.create', issue: { id: 'I43721', num: 43721, title: 'Pool isolation check', status: 'doing', assigneeId: 'root' } });
      await k.client.upsertActor({
        id: 'del-pool-claude', kind: 'worker', name: 'del-pool-claude', parentId: 'root', issueId: 'I43721',
        model: 'delegate:oar-claude/claude-sonnet-4-6', workDir: k.workDir, status: 'idle',
      });
      await k.client.postInbox({ targetActorId: 'del-pool-claude', senderId: 'root', kind: 'delegate', refId: 'I43721', payload: { goal: 'pool check' } });

      const res = await runTurnLoop({
        dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
        actorId: 'del-pool-claude', sessionId: 'sess-pool-1', requireSandboxedDelegate: false,
        env: {
          PATH: process.env.PATH,
          HOME: hostHome,
          CLAUDE_CONFIG_DIR: path.join(hostHome, '.claude'),
          CODEX_HOME: path.join(hostHome, '.codex'),
          LEAF_MODE: 'server',
          LEAF_DELEGATE_HOMES_DIR: homesRoot,
          LEAF_CLAUDE_BIN: mockClaude,
          LEAF_DELEGATE_CLAUDE_BIN: mockClaude,
          LEAF_DELEGATE_OAR_CLAUDE_SEED_HOME: seedClaude,
        },
      });
      assert.equal(res.status, 'completed', res.reason);

      const rec = JSON.parse((await fsp.readFile(logPath, 'utf8')).trim()) as {
        home: string; claudeConfigDir: string | null; codexHome: string | null; credText: string | null;
      };
      assert.notEqual(rec.home, hostHome);
      assert.ok(rec.home.startsWith(fs.realpathSync(homesRoot)));
      assert.equal(rec.claudeConfigDir, path.join(rec.home, '.claude'));
      assert.equal(rec.codexHome, path.join(rec.home, '.codex'));
      assert.equal(rec.credText, '{"claudeOauth":"POOL-SLOT-1"}');
    } finally {
      await k.cleanup();
    }
  });
});

describe('Worker Reuse Axes & Authoritative Workspace Binding', () => {
  it('separates reusedLiveProcess from resumedContextSession across cold, warm, hibernated, rescoped, and fresh turns', async () => {
    let now = 1_000_000;
    const mgr = new PersistentWorkerLifecycleManager({ idleHibernationMs: 10_000, now: () => now });

    const b1 = mgr.beginTurn('w-axes', { turnId: 't1', driverId: 'agy', continuationKey: 'agy', worktreeRoot: '/tmp/wt-1', model: 'gemini-4-neon' });
    assert.equal(b1.reusedLiveProcess, false);
    assert.equal(b1.reusedWarmSession, false);
    assert.equal(b1.resumedContextSession, false);

    const handle1 = createFakeHandle({ worktreeRoot: '/tmp/wt-1', externalSessionId: 'sess-1' });
    const end1 = await mgr.onTurnEnd('w-axes', { turnId: 't1', sessionId: 'sess-1', sessionHandle: handle1 });
    assert.deepEqual(end1.liveness.reuseAxes, { execution: 'idle', process: 'live', context: 'resumable' });

    now += 1_000;
    const b2 = mgr.beginTurn('w-axes', { turnId: 't2', driverId: 'agy', continuationKey: 'agy', worktreeRoot: '/tmp/wt-1', model: 'gemini-4-neon' });
    assert.equal(b2.reusedLiveProcess, true);
    assert.equal(b2.reusedWarmSession, true);
    assert.equal(b2.resumedContextSession, true);
    assert.equal(b2.resumeSessionId, 'sess-1');
    await mgr.onTurnEnd('w-axes', { turnId: 't2', sessionId: 'sess-1', sessionHandle: handle1 });

    now += 20_000;
    assert.equal((await mgr.hibernateIfEligible('w-axes', now)).hibernated, true);
    const liveAfterHib = await mgr.evaluateLiveness('w-axes', now);
    assert.deepEqual(liveAfterHib?.reuseAxes, { execution: 'idle', process: 'hibernated', context: 'resumable' });

    now += 1_000;
    const b3 = mgr.beginTurn('w-axes', { turnId: 't3', driverId: 'agy', continuationKey: 'agy', worktreeRoot: '/tmp/wt-1', model: 'gemini-4-neon' });
    assert.equal(b3.resumedFromHibernation, true);
    assert.equal(b3.reusedLiveProcess, false);
    assert.equal(b3.reusedWarmSession, false);
    assert.equal(b3.resumedContextSession, true);
    assert.equal(b3.resumeSessionId, 'sess-1');
    await mgr.onTurnEnd('w-axes', { turnId: 't3', sessionId: 'sess-1', sessionHandle: createFakeHandle({ worktreeRoot: '/tmp/wt-1', externalSessionId: 'sess-1' }) });

    now += 1_000;
    const b4 = mgr.beginTurn('w-axes', { turnId: 't4', driverId: 'agy', continuationKey: 'agy', worktreeRoot: '/tmp/main-repo', model: 'gemini-4-neon' });
    assert.equal(b4.reusedLiveProcess, false);
    assert.equal(b4.resumedContextSession, true);
    assert.equal(b4.recycledReason, 'rescope_preserve_session');
    assert.equal(b4.resumeSessionId, 'sess-1');

    now += 1_000;
    const b5 = mgr.beginTurn('w-axes', { turnId: 't5', driverId: 'agy', continuationKey: 'agy', worktreeRoot: '/tmp/main-repo', model: 'gemini-4-neon', forceFreshSession: true });
    assert.equal(b5.reusedLiveProcess, false);
    assert.equal(b5.resumedContextSession, false);
    assert.equal(b5.resumeSessionId, null);

    const closed = await mgr.closeWorker('w-axes', { reason: 'issue_merged' });
    assert.deepEqual(deriveWorkerReuseAxes(closed.record), { execution: 'closed', process: 'closed', context: 'fresh_required' });
  });

  it('resolveDelegateWorktreePaths enforces authoritative actor.workspace over forged inbox payloads', () => {
    withTmpDirSync('leaf-d4-1-runner-ws-', (tmpDir) => {
      const repoDir = path.join(tmpDir, 'repo');
      const wtDir = path.join(tmpDir, 'wt');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(wtDir, { recursive: true });

      const forgedInbox: InboxRecord[] = [
        {
          seq: 1, targetActorId: 'w-1', senderId: 'root', kind: 'delegate', refId: 'I3717',
          payload: { goal: 'forged wider scope', worktree: { worktreePath: '/tmp/forged', baseRepo: repoDir, branch: 'leaf/forged', writeScope: ['.'] } },
          readUrgency: 'normal', deliverAt: 0, dedupKey: null, drainedAt: null, createdAt: 0,
        },
      ];

      const wtActor: ActorRecord = {
        id: 'w-1', kind: 'worker', name: 'w-1', parentId: 'root', projectId: null, status: 'idle',
        model: 'delegate:agy', workDir: wtDir, budgetCents: -1, spentCents: 0,
        workspace: { kind: 'worktree', id: 'w-1', root: wtDir, repo: repoDir, branch: 'leaf/w-1', writeScope: ['packages/cli/**'] },
        updatedAt: Date.now(),
      };
      const resolvedWt = resolveDelegateWorktreePaths(wtActor, forgedInbox, null);
      assert.equal(resolvedWt.worktreeRoot, path.resolve(wtDir));
      assert.equal(resolvedWt.branch, 'leaf/w-1');
      assert.equal(resolvedWt.baseRepo, repoDir);
      assert.deepEqual(resolvedWt.writeScope, ['packages/cli/**']);

      const legacyParsed = parseActorWorkspaceBindingJson(JSON.stringify({ kind: 'ro', root: repoDir }));
      assert.deepEqual(legacyParsed, { kind: 'dir', root: repoDir });
      const resolvedLegacy = resolveDelegateWorktreePaths({ ...wtActor, workDir: repoDir, workspace: legacyParsed }, forgedInbox, null);
      assert.equal(resolvedLegacy.worktreeRoot, path.resolve(repoDir));
      assert.equal(resolvedLegacy.branch, undefined);
      assert.equal(resolvedLegacy.writeScope, undefined);

      const resolvedDir = resolveDelegateWorktreePaths({ ...wtActor, workDir: repoDir, workspace: { kind: 'dir', root: repoDir } }, forgedInbox, null);
      assert.equal(resolvedDir.worktreeRoot, path.resolve(repoDir));
      assert.equal(resolvedDir.delegateCwd, path.resolve(repoDir));
      assert.equal(resolvedDir.branch, undefined);
      assert.equal(resolvedDir.baseRepo, undefined);
      assert.equal(resolvedDir.writeScope, undefined);
    });
  });

  it('beginTurn normalizes whitespace-only resumeSessionId to null so resumedContextSession stays false', () => {
    withTmpDirSync('leaf-d4-1-ws-sid-', (tmpDir) => {
      const manager = new PersistentWorkerLifecycleManager({ now: () => 1_000 });
      const res = manager.beginTurn('w-ws-sid', { turnId: 't-1', worktreeRoot: tmpDir, driverId: 'agy', resumeSessionId: '   \t  ' });
      assert.equal(res.reusedLiveProcess, false);
      assert.equal(res.resumedContextSession, false);
      assert.equal(res.resumeSessionId, null);
      assert.equal(res.record.sessionId, null);
    });
  });

  it('preserves local API-key, OAuth-token, cloud-IAM, model-mapping, BaseURL & Git Bash vars in local mode while strictly stripping host secrets and managed/server/pooled envs', async () => {
    const k = await createTestKernel('leaf-local-cli-env-');
    try {
      await k.client.upsertActor({
        id: 'root', kind: 'root', name: 'Master', model: 'claude-cli', workDir: k.dir, budgetCents: -1,
      });
      const rootActor = k.store.actors.get('root')!;
      const localBaseEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: k.dir,
        LEAF_MODE: 'local',
        // Legitimate local provider keys, tokens, cloud IAM, endpoints, model mapping & Windows Git Bash
        ANTHROPIC_API_KEY: ['sk', 'ant', 'local-key'].join('-'),
        ANTHROPIC_AUTH_TOKEN: ['ant', 'auth', 'local-tok'].join('-'),
        CLAUDE_CODE_OAUTH_TOKEN: ['claude', 'oauth', 'local-tok'].join('-'),
        COPILOT_GITHUB_TOKEN: ['copilot', 'local-tok'].join('-'),
        HF_TOKEN: ['hf', 'local-tok'].join('_'),
        AWS_ACCESS_KEY_ID: ['AK', 'IA', 'LOCALTESTKEY'].join(''),
        AWS_SECRET_ACCESS_KEY: ['aws', 'secret', 'local'].join('-'),
        AWS_SESSION_TOKEN: ['aws', 'session', 'local'].join('-'),
        AZURE_CLIENT_SECRET: ['azure', 'secret', 'local'].join('-'),
        GOOGLE_APPLICATION_CREDENTIALS: path.join(k.dir, 'gcp-adc.json'),
        CLAUDE_CODE_USE_BEDROCK: '1',
        CLAUDE_CODE_USE_VERTEX: '0',
        CLAUDE_CODE_USE_FOUNDRY: '0',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'us.anthropic.claude-sonnet-4-6-v1',
        CLAUDE_CODE_SUBAGENT_MODEL: 'us.anthropic.claude-haiku-4-5-v1',
        ANTHROPIC_BASE_URL: 'https://anthropic-gateway.example.test',
        OPENAI_BASE_URL: 'https://openai-gateway.example.test/v1',
        CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Program Files\\Git\\bin\\bash.exe',
        // Host control-plane secrets, VCS tokens, nested markers & arbitrary secrets (MUST ALWAYS STRIP)
        LEAF_ADMIN_TOKEN: 'leaf-admin-secret',
        LEAF_GATEWAY_TOKEN: 'leaf-gw-secret',
        LEAF_ROOT_TOKEN_SECRET: 'leaf-root-hmac',
        GITHUB_TOKEN: ['gh', 'p_', 'hostPushCred'].join(''),
        GH_TOKEN: ['gh', 'o_', 'hostCliCred'].join(''),
        CLAUDECODE: '1',
        CLAUDE_CODE_SESSION_ID: 'parent-session-1',
        CLAUDE_CODE_ENTRYPOINT: 'cli',
        CLAUDE_CODE_MESSAGING_TOKEN: 'parent-msg-token',
        DATABASE_URL: 'postgres://user:pw@127.0.0.1:5432/db',
        FEISHU_APP_SECRET: 'feishu-secret',
        UNKNOWN_HOST_SECRET: 'unknown-secret',
        UNKNOWN_HOST_TOKEN: 'unknown-token',
      };

      // 1. isSensitiveHostDaemonEnvKey honors preserveAmbientProviderKeys without weakening host secrets
      assert.equal(isSensitiveHostDaemonEnvKey('ANTHROPIC_AUTH_TOKEN', { preserveAmbientProviderKeys: true }), false);
      assert.equal(isSensitiveHostDaemonEnvKey('CLAUDE_CODE_OAUTH_TOKEN', { preserveAmbientProviderKeys: true }), false);
      assert.equal(isSensitiveHostDaemonEnvKey('COPILOT_GITHUB_TOKEN', { preserveAmbientProviderKeys: true }), false);
      assert.equal(isSensitiveHostDaemonEnvKey('HF_TOKEN', { preserveAmbientProviderKeys: true }), false);
      assert.equal(isSensitiveHostDaemonEnvKey('AWS_SECRET_ACCESS_KEY', { preserveAmbientProviderKeys: true }), false);
      assert.equal(isSensitiveHostDaemonEnvKey('AWS_SESSION_TOKEN', { preserveAmbientProviderKeys: true }), false);
      assert.equal(isSensitiveHostDaemonEnvKey('AZURE_CLIENT_SECRET', { preserveAmbientProviderKeys: true }), false);
      assert.equal(isSensitiveHostDaemonEnvKey('GITHUB_TOKEN', { preserveAmbientProviderKeys: true }), true);
      assert.equal(isSensitiveHostDaemonEnvKey('LEAF_GATEWAY_TOKEN', { preserveAmbientProviderKeys: true }), true);
      assert.equal(isSensitiveHostDaemonEnvKey('CLAUDE_CODE_SESSION_ID', { preserveAmbientProviderKeys: true }), true);
      assert.equal(isSensitiveHostDaemonEnvKey('UNKNOWN_HOST_TOKEN', { preserveAmbientProviderKeys: true }), true);
      assert.equal(isSensitiveHostDaemonEnvKey('ANTHROPIC_AUTH_TOKEN'), true);
      assert.equal(isSensitiveHostDaemonEnvKey('AWS_SECRET_ACCESS_KEY'), true);

      // 2. prepareAgyChildEnv -> prepareOarChildEnv chain in local mode
      const localPrepared = await prepareAgyChildEnv({
        baseEnv: localBaseEnv, actor: rootActor, client: k.client, store: k.store,
        tracesDir: k.tracesDir, cwd: k.dir, turnId: 't-local-1', runtime: null, engine: 'claude',
      });
      const oarPrepared = await prepareOarChildEnv({
        driverId: 'oar-claude',
        cwd: k.dir,
        baseEnv: { PATH: process.env.PATH, HOME: k.dir, LEAF_MODE: 'local' },
        extraEnv: Object.fromEntries(
          Object.entries(localPrepared.env).filter((pair): pair is [string, string] => typeof pair[1] === 'string'),
        ),
      });
      try {
        for (const key of [
          'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'COPILOT_GITHUB_TOKEN', 'HF_TOKEN',
          'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AZURE_CLIENT_SECRET',
          'GOOGLE_APPLICATION_CREDENTIALS', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
          'ANTHROPIC_DEFAULT_SONNET_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL', 'ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL',
          'CLAUDE_CODE_GIT_BASH_PATH',
        ]) {
          assert.equal(oarPrepared.env[key], localBaseEnv[key], `expected ${key} preserved in local mode OAR child env`);
        }
        for (const key of [
          'LEAF_ADMIN_TOKEN', 'LEAF_GATEWAY_TOKEN', 'LEAF_ROOT_TOKEN_SECRET', 'GITHUB_TOKEN', 'GH_TOKEN',
          'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_MESSAGING_TOKEN',
          'DATABASE_URL', 'FEISHU_APP_SECRET', 'UNKNOWN_HOST_SECRET', 'UNKNOWN_HOST_TOKEN',
        ]) {
          assert.equal(oarPrepared.env[key], undefined, `expected ${key} ALWAYS stripped from OAR child env`);
        }
      } finally {
        await oarPrepared.cleanup();
        await localPrepared.cleanup();
      }

      // 3. Server, managed, strict-sandbox, and seeded-pool modes MUST strictly strip all provider & cloud keys
      const seedDir = path.join(k.dir, 'seed-claude');
      await fsp.mkdir(path.join(seedDir, '.claude'), { recursive: true });
      await fsp.writeFile(path.join(seedDir, '.claude', '.credentials.json'), '{"claudeAiOauth":{"accessToken":"slot"}}');
      const strictCases: Array<{ label: string; env: NodeJS.ProcessEnv; runtime: Parameters<typeof prepareAgyChildEnv>[0]['runtime'] }> = [
        { label: 'server', env: { ...localBaseEnv, LEAF_MODE: 'server' }, runtime: null },
        { label: 'managed', env: { ...localBaseEnv, LEAF_MANAGED_RUNTIME: '1' }, runtime: null },
        { label: 'strict-sandbox', env: { ...localBaseEnv, LEAF_SANDBOX_MODE: 'strict' }, runtime: null },
        { label: 'seeded-pool', env: localBaseEnv, runtime: { id: 'claude-slot-1', seedHomeDir: seedDir } },
      ];
      for (const tc of strictCases) {
        const res = await prepareAgyChildEnv({
          baseEnv: tc.env, actor: rootActor, client: k.client, store: k.store,
          tracesDir: k.tracesDir, cwd: k.dir, turnId: `t-${tc.label}`, runtime: tc.runtime, engine: 'claude',
        });
        try {
          for (const key of [
            'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'COPILOT_GITHUB_TOKEN', 'HF_TOKEN',
            'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AZURE_CLIENT_SECRET',
            'GOOGLE_APPLICATION_CREDENTIALS', 'CLAUDE_CODE_USE_BEDROCK', 'ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL',
            'GITHUB_TOKEN', 'LEAF_GATEWAY_TOKEN', 'CLAUDE_CODE_SESSION_ID',
          ]) {
            assert.equal(res.env[key], undefined, `[${tc.label}] must strip ${key}`);
          }
        } finally {
          await res.cleanup();
        }
      }

      // 4. Local API-key CLI turn is classified as 'billed' and blocked when workspace API budget is exhausted
      const settingsPath = path.join(k.dir, 'settings.json');
      fs.writeFileSync(settingsPath, JSON.stringify({ dailyBudgetCents: 10, monthlyBudgetCents: 100 }), 'utf8');
      k.db.raw
        .prepare(
          `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
           VALUES ('seed-local-cap', 'root', 10000000, 10, 0, ?, '{"billingMode":"billed","model":"claude-sonnet-4-6"}')`,
        )
        .run(Date.now());
      await k.client.postInbox({
        targetActorId: 'root', senderId: 'user', kind: 'user', payload: { text: 'hello' },
      });
      const blockedRes = await runTurnLoop({
        dbPath: k.dbPath,
        tracesDir: k.tracesDir,
        socketPath: k.sockPath,
        settingsPath,
        actorId: 'root',
        sessionId: 'sess-local-budget-1',
        env: { ...localBaseEnv, LEAF_MODE: 'local' },
      });
      assert.equal(blockedRes.status, 'blocked');
      assert.equal(blockedRes.workspaceBudgetBlocked, true);
    } finally {
      await k.cleanup();
    }
  });
});
