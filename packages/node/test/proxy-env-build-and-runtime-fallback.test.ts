import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { resolveEnvWithSystemProxyFallback } from '../../platform/src/index.ts';
import { createDefaultRemoteCasTurnExecutor } from '../../cli/src/remote-cas-turn-executor.ts';
import {
  ControlPlaneWssServer,
  DEFAULT_CLI_AUTH_CACHE_TTL_MS,
  LeafNodeClient,
  LocalCasBlobStore,
  clearShellEnvHydrationCacheForTests,
  createDefaultRuntimeDriverRegistry,
  createEmptySetupPolicyState,
  hydrateProcessEnvIfNeeded,
  hydrateUserEnvironment,
  readCliProbeDiskCache,
  saveNodeSetupPolicy,
  writeCliProbeDiskCache,
  type NodeHeartbeatFrame,
  type RuntimeCommandProbe,
  type TurnAckFrame,
  type TurnAssignFrame,
  type TurnCompleteFrame,
} from '../src/index.ts';
import { stopBackgroundShellEnvRetries } from '../src/scan/shell-env.ts';
import { waitFor } from './helpers/async.ts';

const SAMPLE_SCUTIL_PROXY = [
  '<dictionary> {',
  '  ExceptionsList : <array> {',
  '    0 : *.local',
  '    1 : 169.254/16',
  '  }',
  '  FTPPassive : 1',
  '  HTTPEnable : 1',
  '  HTTPPort : 7890',
  '  HTTPProxy : 127.0.0.1',
  '  HTTPSEnable : 1',
  '  HTTPSPort : 7890',
  '  HTTPSProxy : 127.0.0.1',
  '  SOCKSEnable : 1',
  '  SOCKSPort : 7891',
  '  SOCKSProxy : 127.0.0.1',
  '}',
].join('\n');

const SAMPLE_WIN_INTERNET_SETTINGS = [
  'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
  '    MigrateProxy    REG_DWORD    0x1',
  '    ProxyEnable    REG_DWORD    0x1',
  '    ProxyServer    REG_SZ    127.0.0.1:7890',
  '    ProxyOverride    REG_SZ    localhost;127.*;<local>',
].join('\r\n');

function makeFakeCliBinary(binDir: string, name: string): string {
  fs.mkdirSync(binDir, { recursive: true });
  const filePath = path.join(binDir, process.platform === 'win32' ? `${name}.cmd` : name);
  const content = process.platform === 'win32' ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n';
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

describe('@leaf/platform system proxy barrel export & shell-env macOS/Windows GUI cold-start wiring', () => {
  it('exports resolveEnvWithSystemProxyFallback from @leaf/platform and hydrates macOS scutil / Windows Internet Settings proxy when shell omits proxy vars', async () => {
    clearShellEnvHydrationCacheForTests();
    try {
      assert.equal(typeof resolveEnvWithSystemProxyFallback, 'function');

      // 1. macOS GUI cold-start: login shell succeeds with PATH only -> scutil fallback populates proxy vars
      let scutilCalls = 0;
      const macGuiBase: NodeJS.ProcessEnv = {
        HOME: '/Users/test-user',
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        SHELL: '/bin/zsh',
      };
      const macHydrated = await hydrateProcessEnvIfNeeded(macGuiBase, {
        platform: 'darwin',
        bypassCache: true,
        backgroundRetry: false,
        oarShellCapture: async () => ({
          env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin' },
        }),
        scutilRunner: async () => {
          scutilCalls += 1;
          return SAMPLE_SCUTIL_PROXY;
        },
      });
      assert.equal(scutilCalls, 1);
      assert.equal(macHydrated.LEAF_ENV_HYDRATED, '1');
      assert.ok((macHydrated.PATH ?? '').startsWith('/opt/homebrew/bin:'));
      assert.equal(macHydrated.HTTP_PROXY, 'http://127.0.0.1:7890');
      assert.equal(macHydrated.http_proxy, 'http://127.0.0.1:7890');
      assert.equal(macHydrated.HTTPS_PROXY, 'http://127.0.0.1:7890');
      assert.equal(macHydrated.https_proxy, 'http://127.0.0.1:7890');
      assert.equal(macHydrated.ALL_PROXY, 'socks5://127.0.0.1:7891');
      assert.ok((macHydrated.NO_PROXY ?? '').includes('*.local'));
      assert.ok((macHydrated.NO_PROXY ?? '').includes('127.0.0.1'));

      // 2. Explicit proxy in login shell (.zshrc) wins and avoids spawning scutil
      let shellProxyScutilCalls = 0;
      const shellProxyRes = await hydrateUserEnvironment({
        baseEnv: macGuiBase,
        platform: 'darwin',
        bypassCache: true,
        backgroundRetry: false,
        oarShellCapture: async () => ({
          env: {
            PATH: '/opt/homebrew/bin:/usr/bin',
            HTTPS_PROXY: 'http://127.0.0.1:8888',
          },
        }),
        scutilRunner: async () => {
          shellProxyScutilCalls += 1;
          return SAMPLE_SCUTIL_PROXY;
        },
      });
      assert.equal(shellProxyScutilCalls, 0, 'must not spawn scutil when login shell defines explicit proxy');
      assert.equal(shellProxyRes.env.HTTPS_PROXY, 'http://127.0.0.1:8888');
      assert.equal(shellProxyRes.env.HTTP_PROXY, undefined);

      // 3. invariant preserved: timed-out login shell STILL receives scutil proxy for cold-start fetch
      //    WITHOUT poisoning LEAF_ENV_HYDRATED=1
      const timedOutGuiEnv = await hydrateProcessEnvIfNeeded(macGuiBase, {
        platform: 'darwin',
        timeoutMs: 300,
        bypassCache: true,
        backgroundRetry: false,
        oarShellCapture: () => new Promise(() => {}),
        launchctlPathProbe: async () => null,
        scutilRunner: async () => SAMPLE_SCUTIL_PROXY,
      });
      assert.equal(timedOutGuiEnv.HTTPS_PROXY, 'http://127.0.0.1:7890');
      assert.equal(
        timedOutGuiEnv.LEAF_ENV_HYDRATED,
        undefined,
        'timed-out shell probe must never poison LEAF_ENV_HYDRATED=1 even when scutil proxy fallback succeeded',
      );

      // 4. Windows Internet Settings fallback when HKCU/HKLM Environment and $PROFILE omit proxy vars
      const winRes = await hydrateUserEnvironment({
        baseEnv: {
          USERPROFILE: 'C:\\Users\\Ada',
          SystemRoot: 'C:\\Windows',
          Path: 'C:\\Windows\\System32',
        },
        platform: 'win32',
        bypassCache: true,
        windowsPowerShellCapture: async () => null,
        windowsGitBashCapture: async () => null,
        regQueryRunner: async (keyPath) => {
          if (keyPath.includes('Internet Settings')) return SAMPLE_WIN_INTERNET_SETTINGS;
          return 'HKEY_CURRENT_USER\\Environment\r\n    Path    REG_SZ    C:\\Users\\Ada\\.local\\bin\r\n';
        },
      });
      assert.equal(winRes.hydrated, true);
      assert.equal(winRes.env.HTTP_PROXY, 'http://127.0.0.1:7890');
      assert.equal(winRes.env.HTTPS_PROXY, 'http://127.0.0.1:7890');
      assert.ok(winRes.appliedKeys.includes('HTTPS_PROXY'));
    } finally {
      stopBackgroundShellEnvRetries();
      clearShellEnvHydrationCacheForTests();
    }
  });
});

describe('default CLI ghost passthrough fallback & runtime AUTH_REQUIRED cache invalidation + engine quarantine', () => {
  it('falls back from uninstalled or logged-out defaultRuntimeId in node-setup-policy.json to healthy sibling CLI without leaking defaultModel, and quarantines runtime AUTH_REQUIRED across probe cache, driver.inspect, and LeafNodeClient', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5217-cli-auth-'));
    const homeDir = path.join(tmpRoot, 'home');
    const dataDir = path.join(tmpRoot, 'data');
    const binDir = path.join(tmpRoot, 'bin');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    let clockMs = 1_780_000_000_000;
    const isolatedEnv: NodeJS.ProcessEnv = {
      HOME: homeDir,
      USERPROFILE: homeDir,
      LEAF_DATA_DIR: dataDir,
      PATH: binDir,
    };

    const heartbeats: NodeHeartbeatFrame[] = [];
    const turnAcks: TurnAckFrame[] = [];
    const turnCompletes: TurnCompleteFrame[] = [];
    const server = new ControlPlaneWssServer({
      nodeTokens: { 'node-multi-cli': 'tok-multi-cli' },
      onNodeHeartbeat: (_node, frame) => {
        heartbeats.push(frame);
      },
      onTurnAck: (frame) => {
        turnAcks.push(frame);
      },
      onTurnComplete: (frame) => {
        turnCompletes.push(frame);
      },
    });
    const addr = await server.listen();
    let client: LeafNodeClient | undefined;

    try {
      // Phase A: defaultRuntimeId='claude' with defaultModel='claude-sonnet-4-5', but `claude` is uninstalled;
      // only `codex` is installed and logged in -> must fall back to `codex` without leaking `claude-sonnet-4-5`.
      const codexBin = makeFakeCliBinary(binDir, 'codex');
      saveNodeSetupPolicy(
        {
          ...createEmptySetupPolicyState(clockMs),
          policyRev: 1,
          defaultRuntimeId: 'claude',
          defaultModel: 'claude-sonnet-4-5',
        },
        { configDir: dataDir, env: isolatedEnv, platform: 'linux' },
      );

      let claudeAuthed = false;
      let geminiAuthed = false;
      const executedInvocations: Array<{ bin: string; args: readonly string[] }> = [];

      const runCommand: RuntimeCommandProbe = async (binaryPath, args) => {
        const base = path.basename(binaryPath).replace(/\.cmd$/i, '');
        if (args[0] === '--version') {
          return { exitCode: 0, stdout: `${base} 1.2.3\n`, stderr: '', timedOut: false, aborted: false };
        }
        if (base === 'claude' && args[0] === 'auth' && args[1] === 'status') {
          return {
            exitCode: claudeAuthed ? 0 : 1,
            stdout: JSON.stringify({ loggedIn: claudeAuthed }),
            stderr: '',
            timedOut: false,
            aborted: false,
          };
        }
        if (base === 'codex' && args[0] === 'login' && args[1] === 'status') {
          return { exitCode: 0, stdout: 'Logged in using ChatGPT\n', stderr: '', timedOut: false, aborted: false };
        }
        executedInvocations.push({ bin: base, args });
        if (base === 'codex') {
          return {
            exitCode: 0,
            stdout: [
              JSON.stringify({ type: 'thread.started', thread_id: 'codex-sess-1' }),
              JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'handled-by-codex' } }),
            ].join('\n'),
            stderr: '',
            timedOut: false,
            aborted: false,
          };
        }
        if (base === 'gemini' && !geminiAuthed) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'Error: Not logged in. Please run `gemini` to sign in.',
            timedOut: false,
            aborted: false,
          };
        }
        if (base === 'gemini' && geminiAuthed) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ response: 'handled-by-gemini' }),
            stderr: '',
            timedOut: false,
            aborted: false,
          };
        }
        return {
          exitCode: claudeAuthed ? 0 : 1,
          stdout: claudeAuthed
            ? JSON.stringify({ type: 'result', subtype: 'success', result: 'handled-by-claude', session_id: 'cl-1' })
            : '',
          stderr: claudeAuthed ? '' : 'Not logged in. Please run `claude` to sign in.',
          timedOut: false,
          aborted: false,
        };
      };

      const registry = createDefaultRuntimeDriverRegistry();
      const blobStore = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas') });
      const promptSha = blobStore.putSync(Buffer.from('say hello', 'utf8')).sha256;

      const executor = createDefaultRemoteCasTurnExecutor({
        nodeId: 'node-multi-cli',
        dataDir,
        capabilitiesConfigPath: false,
        runtimeDrivers: registry,
        runCommand,
        env: isolatedEnv,
        platform: 'linux',
        now: () => clockMs,
      });

      const makeDefaultTurn = (turnId: string, agentType = 'default'): TurnAssignFrame => ({
        type: 'turn.assign',
        turnId,
        leaseEpoch: 1,
        agentType,
        blobRefs: [promptSha],
        actionScope: 'actor_turn: kind=worker actor=w1',
        ts: clockMs,
      });

      // A1: `claude` missing -> falls back to `codex` without passing `claude-sonnet-4-5`
      const resUninstalled = await executor(
        makeDefaultTurn('turn-uninstalled-default'),
        { actorId: 'w1', sessionId: 's1' },
        new AbortController().signal,
        blobStore,
      );
      assert.equal(resUninstalled.outcome, 'ok', resUninstalled.error);
      assert.equal(resUninstalled.runtimeId, 'codex');
      assert.equal(executedInvocations.length, 1);
      assert.equal(executedInvocations[0]!.bin, 'codex');
      assert.equal(
        executedInvocations[0]!.args.includes('claude-sonnet-4-5'),
        false,
        'fallback driver must never inherit setupPolicy.defaultModel from unavailable defaultRuntimeId',
      );

      // Phase B: `claude` binary IS installed on PATH, but logged out (`loggedIn: false`) -> still falls back to `codex`
      const claudeBin = makeFakeCliBinary(binDir, 'claude');
      assert.ok(fs.existsSync(claudeBin) && fs.existsSync(codexBin));
      const resLoggedOut = await executor(
        makeDefaultTurn('turn-logged-out-default'),
        { actorId: 'w2', sessionId: 's2' },
        new AbortController().signal,
        blobStore,
      );
      assert.equal(resLoggedOut.outcome, 'ok', resLoggedOut.error);
      assert.equal(resLoggedOut.runtimeId, 'codex');
      assert.equal(executedInvocations.length, 2);
      assert.equal(executedInvocations[1]!.bin, 'codex');

      // Phase C: `gemini` has no passive auth-status command (initial inspect is `unverified`),
      // and has a fresh 5-minute `cli-probe-cache.json` entry.
      // When a turn hits `AUTH_REQUIRED` on `gemini`:
      //   1) `cli-probe-cache.json` entries are immediately invalidated
      //   2) `gemini.inspect()` returns `state: 'needs_sign_in', reasonCode: 'AUTH_REQUIRED'` for 5 minutes
      //   3) unpinned `defaultRuntimeId: 'gemini'` turns automatically fall back to healthy `codex`
      //   4) `LeafNodeClient` immediately degrades & removes `gemini` (`health: 'degraded', availableConcurrency: 0`,
      //      strips `cli:gemini` / `cli-auth:gemini`), while keeping `codex` healthy!
      const geminiBin = makeFakeCliBinary(binDir, 'gemini');
      saveNodeSetupPolicy(
        {
          ...createEmptySetupPolicyState(clockMs),
          policyRev: 2,
          defaultRuntimeId: 'gemini',
        },
        { configDir: dataDir, env: isolatedEnv, platform: 'linux' },
      );

      for (const cachedCliId of ['gemini', 'cli-gemini']) {
        const written = writeCliProbeDiskCache({
          cliId: cachedCliId,
          cwd: homeDir,
          binaryPath: geminiBin,
          env: isolatedEnv,
          homeDir,
          platform: 'linux',
          now: () => clockMs,
          data: { authState: 'authenticated' },
        });
        assert.equal(written.written, true);
      }

      client = new LeafNodeClient({
        nodeId: 'node-multi-cli',
        url: addr.url,
        authToken: 'tok-multi-cli',
        os: 'linux',
        arch: 'x64',
        now: () => clockMs,
        capabilities: ['cli:gemini', 'cli-auth:gemini', 'cli:codex', 'cli-auth:codex'],
        capabilityManifest: {
          turnCapabilities: {
            gemini: ['cli:gemini'],
            codex: ['cli:codex'],
          },
        },
        getFeatures: () => ['remote-turn-policy', 'sandbox:gemini:full_access', 'sandbox:codex:full_access'],
        runtimes: [
          { agentType: 'gemini', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' },
          { agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' },
        ],
        onTurn: (turn, signal) =>
          executor(turn, { actorId: turn.actorId ?? 'w-node', sessionId: 's-node' }, signal, blobStore),
      });
      await client.connect(5_000);

      // First turn explicitly targets `gemini` -> hits runtime AUTH_REQUIRED
      const firstGeminiTurn = server.dispatchTurn({
        nodeId: 'node-multi-cli',
        turnId: 'turn-gemini-auth-fail',
        agentType: 'gemini',
        blobRefs: [promptSha],
        actionScope: 'actor_turn: kind=worker actor=w3',
      });
      assert.equal(firstGeminiTurn.ok, true);
      await waitFor(() => turnCompletes.some((c) => c.turnId === 'turn-gemini-auth-fail'), 3_000);
      const completeFrame = turnCompletes.find((c) => c.turnId === 'turn-gemini-auth-fail')!;
      assert.equal(completeFrame.outcome, 'error');
      assert.match(completeFrame.error ?? '', /^AUTH_REQUIRED:/);

      // 1) 5-minute disk probe cache must be cleared immediately
      for (const cachedCliId of ['gemini', 'cli-gemini']) {
        const checkCache = readCliProbeDiskCache({
          cliId: cachedCliId,
          cwd: homeDir,
          binaryPath: geminiBin,
          env: isolatedEnv,
          homeDir,
          platform: 'linux',
          now: () => clockMs,
        });
        assert.equal(checkCache.hit, false, `cli-probe-cache entry for ${cachedCliId} must be invalidated on AUTH_REQUIRED`);
      }

      // 2) gemini driver.inspect() now reports needs_sign_in / AUTH_REQUIRED during quarantine
      const geminiDriver = registry.get('gemini')!;
      const inspectedDuringQuarantine = await geminiDriver.inspect(
        { runtimeId: 'gemini', label: 'Gemini CLI', kind: 'cli', binaryPath: geminiBin },
        { env: isolatedEnv, homeDir, platform: 'linux', runCommand, timeoutMs: 2_000, now: () => clockMs },
      );
      assert.equal(inspectedDuringQuarantine.state, 'needs_sign_in');
      assert.equal(inspectedDuringQuarantine.reasonCode, 'AUTH_REQUIRED');

      // 3) LeafNodeClient immediately emitted degraded heartbeat removing gemini while keeping codex healthy
      await waitFor(() => heartbeats.some((hb) => hb.capabilityManifest?.degraded === true), 3_000);
      const degradedHb = heartbeats.findLast((hb) => hb.capabilityManifest?.degraded === true)!;
      const hbGemini = degradedHb.runtimes.find((r) => r.agentType === 'gemini');
      const hbCodex = degradedHb.runtimes.find((r) => r.agentType === 'codex');
      assert.equal(hbGemini?.health, 'degraded');
      assert.equal(hbGemini?.availableConcurrency, 0);
      assert.equal(hbCodex?.health, 'healthy');
      assert.equal(hbCodex?.availableConcurrency, 1);
      assert.equal(degradedHb.capabilities?.includes('cli:gemini'), false);
      assert.equal(degradedHb.capabilities?.includes('cli-auth:gemini'), false);
      assert.equal(degradedHb.capabilities?.includes('cli:codex'), true);
      assert.equal(degradedHb.features?.includes('sandbox:gemini:full_access'), false);
      assert.equal(degradedHb.features?.includes('sandbox:codex:full_access'), true);

      // Direct dispatch to quarantined `gemini` is immediately NACKed with `no_capacity`
      const secondGeminiTurn = server.dispatchTurn({
        nodeId: 'node-multi-cli',
        turnId: 'turn-gemini-quarantined-nack',
        agentType: 'gemini',
        blobRefs: [promptSha],
        actionScope: 'actor_turn: kind=worker actor=w4',
      });
      assert.equal(secondGeminiTurn.ok, true);
      await waitFor(() => turnAcks.some((a) => a.turnId === 'turn-gemini-quarantined-nack'), 3_000);
      const nackFrame = turnAcks.find((a) => a.turnId === 'turn-gemini-quarantined-nack')!;
      assert.equal(nackFrame.accepted, false);
      assert.equal(nackFrame.reason, 'no_capacity');

      // 4) Unpinned turn even with `defaultRuntimeId: 'gemini'` now falls back to healthy `codex`!
      const fallbackAfterQuarantine = await executor(
        makeDefaultTurn('turn-after-gemini-quarantine'),
        { actorId: 'w5', sessionId: 's5' },
        new AbortController().signal,
        blobStore,
      );
      assert.equal(fallbackAfterQuarantine.outcome, 'ok');
      assert.equal(fallbackAfterQuarantine.runtimeId, 'codex');

      // 5) Advancing clock past 5-minute TTL automatically lifts quarantine on both driver.inspect and LeafNodeClient
      clockMs += DEFAULT_CLI_AUTH_CACHE_TTL_MS + 1;
      const inspectedAfterTtl = await geminiDriver.inspect(
        { runtimeId: 'gemini', label: 'Gemini CLI', kind: 'cli', binaryPath: geminiBin },
        { env: isolatedEnv, homeDir, platform: 'linux', runCommand, timeoutMs: 2_000, now: () => clockMs },
      );
      assert.equal(inspectedAfterTtl.state, 'unverified');
      const runtimesAfterTtl = client.getRuntimes();
      assert.equal(runtimesAfterTtl.find((r) => r.agentType === 'gemini')?.health, 'healthy');
      assert.equal(runtimesAfterTtl.find((r) => r.agentType === 'gemini')?.availableConcurrency, 1);
    } finally {
      await client?.close();
      await server.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
