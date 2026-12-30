import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ControlPlaneWssServer,
  LocalCasBlobStore,
  createTokenAuthenticator,
  loadNodeCapabilitiesConfig,
  mergeScanIntoConfig,
  saveNodeCapabilitiesConfig,
  scanLocalNodeCapabilities,
  type RemoteBlobSyncAdapter,
  type RuntimeDriver,
} from '../../node/src/index.ts';
import {
  formatLeafDoctorHuman,
  runLeafDoctor,
  runLeafSetup,
  runLeafSetupCli,
} from '../src/doctor-setup.ts';
import {
  clampColdStartHighPrivilegeTiers,
  filterCapabilitiesByLiveRemoteDrivers,
} from '../src/node-daemon-remote.ts';
import {
  RemoteCasTurnTransportAdapter,
  startNodeDaemon,
} from '../src/node-daemon.ts';

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeExecutable(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

async function waitFor(check: () => boolean, timeoutMs = 4_000, pollMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe('standalone CLI node daemon & leaf doctor/setup resilience', () => {
  it('reconnects an online socket on the first tick after sleep and resets the probe per session', async (t) => {
    const dir = makeTmp('leaf-node-daemon-wake-');
    const nodeId = 'node-wake-1';
    const token = 'node-wake-test';
    const sessions: string[] = [];
    const disconnects: string[] = [];
    const wss = new ControlPlaneWssServer({
      authenticate: createTokenAuthenticator({ [nodeId]: token }),
      heartbeatIntervalMs: 30_000,
    });
    const addr = await wss.listen();
    t.after(async () => {
      await wss.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // Keep the handshake and socket I/O real. Only advance interval ticks and wall time.
    t.mock.timers.enable({ apis: ['setInterval'] });
    const realNow = Date.now;
    let offset = 0;
    t.mock.method(Date, 'now', () => realNow() + offset);
    const daemon = await startNodeDaemon({
      nodeId,
      url: `ws://127.0.0.1:${addr.port}/ws/node`,
      token,
      mode: 'remote-cas',
      dataDir: dir,
      capabilitiesConfigPath: false,
      executeRemoteTurn: async () => ({ outcome: 'ok' }),
      onConnected: (ack) => sessions.push(ack.sessionId),
      onDisconnected: (reason) => disconnects.push(reason),
      emitLogs: false,
      env: { HOME: dir, PATH: '' },
    });
    const wake = t.mock.method(daemon.client, 'notifySystemWake');
    try {
      offset += 1_000;
      t.mock.timers.tick(1_000);
      assert.equal(wake.mock.callCount(), 0);
      offset += 61_000;
      t.mock.timers.tick(1_000);
      assert.deepEqual(wake.mock.calls[0]?.arguments, ['clock_jump_sleep']);
      await waitFor(() => sessions.length === 2 && daemon.client.isConnected());
      assert.notEqual(sessions[0], sessions[1]);
      offset += 1_000;
      t.mock.timers.tick(1_000);
      assert.deepEqual(disconnects, ['clock_jump_sleep']);
      assert.equal(wake.mock.callCount(), 1);
    } finally {
      await daemon.stop('cleanup');
    }
    offset += 61_000;
    t.mock.timers.tick(1_000);
    assert.equal(wake.mock.callCount(), 1);
  });

  it('node-daemon stop() drains async pendingCompletions CAS uploads past 1,000ms and honors short completionFlushGraceMs / second-signal escalation', async (t) => {
    const dir = makeTmp('leaf-node-daemon-drain-');
    const token = 'tok-node-daemon-drain-secret';
    const completedTurns: string[] = [];

    const wss = new ControlPlaneWssServer({
      authenticate: createTokenAuthenticator({ 'node-drain-1': token }),
      onTurnComplete: (frame) => {
        completedTurns.push(frame.turnId);
      },
    });
    const addr = await wss.listen();
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/node`;

    t.after(async () => {
      await wss.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // Part A: 1,350ms async CAS blob push (> old 1,000ms cutoff) completes cleanly during SIGTERM drain
    let pushStarted = false;
    let pushFinished = false;
    const slowRemoteSync: RemoteBlobSyncAdapter = {
      pull: async () => null,
      push: async () => {
        pushStarted = true;
        await new Promise((r) => setTimeout(r, 1_350));
        pushFinished = true;
      },
    };
    const blobStore = new LocalCasBlobStore({
      rootDir: path.join(dir, 'cas-blobs'),
      remoteSync: slowRemoteSync,
    });
    const transportAdapter = new RemoteCasTurnTransportAdapter({
      nodeId: 'node-drain-1',
      blobStore,
      remoteSync: slowRemoteSync,
      executeRemoteTurn: async (_turn, _prepared, _signal, store) => {
        const stored = store.putSync(Buffer.from('compiled-deliverable-payload', 'utf8'));
        return {
          outcome: 'ok',
          outputSha256: stored.sha256,
        };
      },
    });

    const daemon = await startNodeDaemon({
      nodeId: 'node-drain-1',
      url: wsUrl,
      token,
      mode: 'remote-cas',
      placement: 'desktop',
      dataDir: dir,
      capabilitiesConfigPath: false,
      transportAdapter,
      drainGraceMs: 5_000,
      emitLogs: false,
      env: { HOME: dir, PATH: '' },
    });

    try {
      const dispatched = wss.dispatchTurn({
        nodeId: 'node-drain-1',
        turnId: 'turn-slow-cas-upload',
        agentType: 'default',
        actionScope: 'verify pendingCompletions CAS upload survives SIGTERM past 1,000ms',
      });
      assert.equal(dispatched.ok, true);

      // Wait until turn execution has finished (activeTurns === 0) and async CAS upload is in pendingCompletions
      await waitFor(() => pushStarted && daemon.client.getActiveTurnCount() === 0 && daemon.client.getPendingCompletionCount() === 1);

      await daemon.stop('SIGTERM');
      assert.equal(pushFinished, true, 'CAS blob push taking >1000ms must not be chopped during graceful SIGTERM');
      assert.deepEqual(completedTurns, ['turn-slow-cas-upload']);
      assert.equal(daemon.client.getPendingCompletionCount(), 0);
    } finally {
      await daemon.stop('cleanup').catch(() => {});
    }

    // Part B: Injectable short completionFlushGraceMs bounds shutdown wait when CAS upload is stuck
    let hungPushStarted = false;
    let releaseHungPush: () => void = () => {};
    const hungPushPromise = new Promise<void>((resolve) => {
      releaseHungPush = resolve;
    });
    const stuckSync: RemoteBlobSyncAdapter = {
      pull: async () => null,
      push: async () => {
        hungPushStarted = true;
        await hungPushPromise;
      },
    };
    const fastBlobStore = new LocalCasBlobStore({
      rootDir: path.join(dir, 'cas-blobs-fast'),
      remoteSync: stuckSync,
    });
    const fastDaemon = await startNodeDaemon({
      nodeId: 'node-drain-1',
      url: wsUrl,
      token,
      mode: 'remote-cas',
      placement: 'desktop',
      dataDir: path.join(dir, 'fast'),
      capabilitiesConfigPath: false,
      drainGraceMs: 15_000,
      completionFlushGraceMs: 120,
      emitLogs: false,
      env: { HOME: dir, PATH: '' },
      transportAdapter: new RemoteCasTurnTransportAdapter({
        nodeId: 'node-drain-1',
        blobStore: fastBlobStore,
        remoteSync: stuckSync,
        executeRemoteTurn: async (_turn, _prepared, _signal, store) => {
          const stored = store.putSync(Buffer.from('stuck-payload', 'utf8'));
          return {
            outcome: 'ok',
            outputSha256: stored.sha256,
          };
        },
      }),
    });
    try {
      assert.equal(
        wss.dispatchTurn({
          nodeId: 'node-drain-1',
          turnId: 'turn-unacked',
          agentType: 'default',
          actionScope: 'verify bounded completionFlushGraceMs',
        }).ok,
        true,
      );
      await waitFor(() => hungPushStarted && fastDaemon.client.getPendingCompletionCount() === 1);
      const t0 = Date.now();
      await fastDaemon.stop('SIGTERM');
      const elapsed = Date.now() - t0;
      assert.ok(elapsed >= 80 && elapsed < 1_000, `expected bounded short completionFlushGraceMs (120ms), took ${elapsed}ms`);
    } finally {
      releaseHungPush();
      await fastDaemon.stop('cleanup').catch(() => {});
    }
  });

  it('cold-start clamps high-privilege tiers on disk and filters top-level cli:* / cli-auth:* tags by live remoteDrivers', async (t) => {
    const dir = makeTmp('leaf-node-daemon-caps-');
    const token = 'tok-node-daemon-caps-secret';
    const wss = new ControlPlaneWssServer({
      authenticate: createTokenAuthenticator({ 'node-caps-1': token }),
    });
    const addr = await wss.listen();
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/node`;

    t.after(async () => {
      await wss.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const baseScan = await scanLocalNodeCapabilities({
      homeDir: dir,
      env: { HOME: dir, PATH: '' },
      includeSystemDirs: false,
      skipLocalModels: true,
      skipCliAuthProbe: true,
    });
    const seededScan = {
      ...baseScan,
      codingClis: baseScan.codingClis.map((cli) =>
        cli.id === 'claude' || cli.id === 'codex' || cli.id === 'opencode'
          ? {
              ...cli,
              found: true,
              binaryPath: `/opt/fake/bin/${cli.id}`,
              hasCredentialFile: true,
              authStatus: 'authenticated' as const,
            }
          : cli,
      ),
      desktopCapabilities: [
        {
          id: 'macos-accessibility',
          label: 'macOS Accessibility',
          platform: 'darwin' as const,
          available: true,
          requiresPermission: true,
          tier: 'tier4DesktopControl' as const,
        },
      ],
    };

    const highPrivCfg = mergeScanIntoConfig(null, seededScan, {
      tiers: {
        tier1Safe: true,
        tier2LocalCredentials: true,
        tier3PrimaryBrowser: true,
        tier4DesktopControl: true,
      },
    }).config;
    assert.ok(highPrivCfg.enabledCapabilities.includes('desktop:control'));
    assert.ok(highPrivCfg.enabledCapabilities.includes('macos-accessibility'));
    assert.ok(highPrivCfg.enabledCapabilities.includes('cli:claude'));
    assert.ok(highPrivCfg.enabledCapabilities.includes('cli-auth:claude'));

    const capPath = path.join(dir, 'node-capabilities.json');
    saveNodeCapabilitiesConfig(highPrivCfg, { configPath: capPath });
    const initialRev = highPrivCfg.manifestRev;

    // Unit check on filterCapabilitiesByLiveRemoteDrivers: keeps live `codex` + unmanaged `opencode`, strips dead `claude`
    const liveCodexOnly: RuntimeDriver[] = [
      {
        id: 'codex',
        displayName: 'Codex',
        kind: 'cli',
        sandboxModes: ['workspace_write'],
        discover: async () => [],
        inspect: async () => ({ state: 'verified', authenticated: true }),
      },
    ];
    const filteredUnit = filterCapabilitiesByLiveRemoteDrivers(
      ['cli:claude', 'cli-auth:claude', 'cli:codex', 'cli-auth:codex', 'cli:opencode', 'git-repos'],
      liveCodexOnly,
    );
    assert.deepEqual(filteredUnit, ['cli:codex', 'cli-auth:codex', 'cli:opencode', 'git-repos']);

    // End-to-end startNodeDaemon with custom driver registry where `codex` is ready and `claude` is missing
    const binDir = path.join(dir, 'bin');
    if (process.platform !== 'win32') {
      writeExecutable(
        path.join(binDir, 'codex'),
        '#!/bin/sh\nif [ "$1" = "login" ] && [ "$2" = "status" ]; then echo "Logged in using ChatGPT"; exit 0; fi\nexit 0\n',
      );
    }
    const events: Array<Record<string, unknown>> = [];
    const daemon = await startNodeDaemon({
      nodeId: 'node-caps-1',
      url: wsUrl,
      token,
      mode: 'remote-cas',
      placement: 'desktop',
      dataDir: dir,
      capabilitiesConfigPath: capPath,
      emitLogs: false,
      onEvent: (e) => events.push(e),
      env: { HOME: dir, USERPROFILE: dir, PATH: binDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
      ...(process.platform === 'win32'
        ? {
            // Keep cross-platform Windows run deterministic without needing .cmd shims
            executeRemoteTurn: async () => ({ outcome: 'ok' }),
          }
        : {}),
    });

    try {
      // 1. Disk config was atomically clamped (Tier 3/4 -> false, Tier 2 preserved, manifestRev incremented by +1)
      const persistedAfterColdStart = loadNodeCapabilitiesConfig({ configPath: capPath })!;
      assert.equal(persistedAfterColdStart.tiers.tier2LocalCredentials, true);
      assert.equal(persistedAfterColdStart.tiers.tier3PrimaryBrowser, false);
      assert.equal(persistedAfterColdStart.tiers.tier4DesktopControl, false);
      assert.equal(persistedAfterColdStart.manifestRev, initialRev + 1);
      assert.equal(
        persistedAfterColdStart.enabledCapabilities.some(
          (c) => c.startsWith('browser:') || c.startsWith('desktop:') || c === 'macos-accessibility',
        ),
        false,
      );
      assert.ok(events.some((e) => e.event === 'node.capabilities.cold_start_clamped'));

      // 2. Registered node state on ControlPlaneWssServer has Tier 3/4 stripped AND dead `cli:claude` / `cli-auth:claude` filtered
      const registered = wss.listNodes().find((n) => n.nodeId === 'node-caps-1')!;
      assert.ok(registered);
      assert.equal(
        (registered.capabilities ?? []).some(
          (c) => c.startsWith('browser:') || c.startsWith('desktop:') || c === 'macos-accessibility',
        ),
        false,
      );
      if (process.platform !== 'win32') {
        assert.equal((registered.capabilities ?? []).includes('cli:claude'), false);
        assert.equal((registered.capabilities ?? []).includes('cli-auth:claude'), false);
        assert.equal((registered.capabilities ?? []).includes('cli:codex'), true);
        assert.equal((registered.capabilities ?? []).includes('cli-auth:codex'), true);
        assert.equal((registered.capabilities ?? []).includes('cli:opencode'), true);
      }
    } finally {
      await daemon.stop('test_done');
    }

    // 3. Re-running clampColdStartHighPrivilegeTiers when already clamped is a no-op (changed === false, manifestRev stable)
    const reloaded = loadNodeCapabilitiesConfig({ configPath: capPath })!;
    const secondClamp = clampColdStartHighPrivilegeTiers(reloaded);
    assert.equal(secondClamp.changed, false);
    assert.equal(secondClamp.config.manifestRev, initialRev + 1);
  });

  it('leaf setup prevents half-written reverse corruption without --force, backs up & rebuilds corrupt JSON atomically with --force, and rejects symlinks even with --force', async (t) => {
    const root = makeTmp('leaf-node-daemon-setup-');
    const homeDir = path.join(root, 'home');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const baseEnv: NodeJS.ProcessEnv = {
      HOME: homeDir,
      USERPROFILE: homeDir,
      PATH: binDir,
      LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
    };
    const offlineFetch = async () => {
      throw new Error('offline');
    };

    // Case A: settings.json is corrupt while provider-keys.json is valid -> plain `leaf setup` must NOT touch provider-keys.json
    const dirA = path.join(root, 'data-a');
    fs.mkdirSync(dirA, { recursive: true, mode: 0o700 });
    const origKeysA = `${JSON.stringify({ version: 1, defaultProvider: 'openai', providers: { openai: { slots: [{ id: 'default', apiKey: 'sk-orig-intact-1111' }] } } }, null, 2)}\n`;
    fs.writeFileSync(path.join(dirA, 'provider-keys.json'), origKeysA, { mode: 0o600 });
    fs.writeFileSync(path.join(dirA, 'settings.json'), '{corrupt-settings-json', { mode: 0o600 });

    let errA = '';
    const codeA = await runLeafSetupCli(
      ['--runtime', 'api', '--provider', 'openai', '--api-key-stdin', '--data-dir', dirA, '--home', homeDir, '--skip-local-models'],
      {
        env: baseEnv,
        fetchFn: offlineFetch,
        readStdin: async () => 'sk-new-must-not-write-2222\n',
        stdout: () => {},
        stderr: (c) => {
          errA += c;
        },
      },
    );
    assert.equal(codeA, 2);
    assert.match(errA, /invalid settings\.json/i);
    assert.match(errA, /--force/);
    assert.equal(fs.readFileSync(path.join(dirA, 'provider-keys.json'), 'utf8'), origKeysA);
    assert.equal(fs.readFileSync(path.join(dirA, 'settings.json'), 'utf8'), '{corrupt-settings-json');

    // Case B: policy.json is corrupt while settings.json has onboardingCompleted: true -> plain `leaf setup` must NOT degrade settings.json
    const dirB = path.join(root, 'data-b');
    fs.mkdirSync(dirB, { recursive: true, mode: 0o700 });
    const goodSettingsB = `${JSON.stringify({ onboardingCompleted: true, rootRuntime: 'api', projectRuntime: 'api' }, null, 2)}\n`;
    fs.writeFileSync(path.join(dirB, 'settings.json'), goodSettingsB, { mode: 0o644 });
    fs.writeFileSync(path.join(dirB, 'policy.json'), '{corrupt-policy-json', { mode: 0o600 });

    await assert.rejects(
      runLeafSetup({
        dataDir: dirB,
        homeDir,
        env: baseEnv,
        fetchFn: offlineFetch,
        skipLocalModels: true,
        runtime: 'api',
        provider: 'openai',
        apiKeyFromStdin: 'sk-new-must-not-write-3333',
      }),
      /invalid policy\.json.*--force/i,
    );
    assert.equal(fs.readFileSync(path.join(dirB, 'settings.json'), 'utf8'), goodSettingsB);
    assert.equal(fs.readFileSync(path.join(dirB, 'policy.json'), 'utf8'), '{corrupt-policy-json');

    // Case C: All 3 config files corrupted + `--force` -> backs up to *.corrupt.<ts>.bak (0600) and rebuilds clean working config
    const dirC = path.join(root, 'data-c');
    fs.mkdirSync(dirC, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dirC, 'provider-keys.json'), '{bad-keys', { mode: 0o644 });
    fs.writeFileSync(path.join(dirC, 'settings.json'), '{bad-settings', { mode: 0o644 });
    fs.writeFileSync(path.join(dirC, 'policy.json'), '{"schemaVersion": 999}', { mode: 0o644 });

    // Missing API key with --force must fail BEFORE moving corrupt files
    await assert.rejects(
      runLeafSetup({
        dataDir: dirC,
        homeDir,
        env: baseEnv,
        fetchFn: offlineFetch,
        skipLocalModels: true,
        force: true,
        runtime: 'api',
        provider: 'openai',
      }),
      /API credentials required/,
    );
    assert.equal(fs.readFileSync(path.join(dirC, 'settings.json'), 'utf8'), '{bad-settings');

    // Provide valid API key + stub pi-ai so doctor.ready becomes true
    const fakePiAiDir = path.join(root, 'fake-pi-ai');
    fs.mkdirSync(fakePiAiDir, { recursive: true });
    const fakePiAiEntry = path.join(fakePiAiDir, 'index.mjs');
    fs.writeFileSync(fakePiAiEntry, 'export const stub = true;\n', 'utf8');

    const fixedTs = 1766400000123;
    const recovered = await runLeafSetup({
      dataDir: dirC,
      homeDir,
      env: { ...baseEnv, LEAF_PI_AI_PATH: fakePiAiEntry },
      fetchFn: offlineFetch,
      skipLocalModels: true,
      force: true,
      now: () => fixedTs,
      runtime: 'api',
      provider: 'openai',
      model: 'gpt-5',
      apiKeyFromStdin: 'sk-recovered-clean-key-4444',
    });
    assert.equal(recovered.configured, true);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.doctor.ready, true);

    for (const [name, expectedRaw] of [
      ['provider-keys.json', '{bad-keys'],
      ['settings.json', '{bad-settings'],
      ['policy.json', '{"schemaVersion": 999}'],
    ] as const) {
      const bakPath = path.join(dirC, `${name}.corrupt.${fixedTs}.bak`);
      assert.equal(fs.existsSync(bakPath), true, `missing backup ${bakPath}`);
      assert.equal(fs.readFileSync(bakPath, 'utf8'), expectedRaw);
      if (process.platform !== 'win32') {
        assert.equal(fs.lstatSync(bakPath).mode & 0o777, 0o600);
      }
      // Rebuilt live file parses as valid JSON
      const parsed = JSON.parse(fs.readFileSync(path.join(dirC, name), 'utf8')) as Record<string, unknown>;
      assert.equal(typeof parsed, 'object');
    }
    const rebuiltSettings = JSON.parse(
      fs.readFileSync(path.join(dirC, 'settings.json'), 'utf8'),
    ) as { onboardingCompleted?: boolean; activeProviderKind?: string; 'model.root'?: string };
    // Without --workspace outside a user repo, onboardingCompleted stays false so Console opens its workspace picker.
    assert.equal(rebuiltSettings.onboardingCompleted, false);
    assert.equal(rebuiltSettings.activeProviderKind, 'openai');
    assert.equal(rebuiltSettings['model.root'], 'gpt-5');

    // Case D: Symlink config target is rejected even WITH `--force`
    if (process.platform !== 'win32') {
      const dirD = path.join(root, 'data-d');
      fs.mkdirSync(dirD, { recursive: true, mode: 0o700 });
      const victimFile = path.join(root, 'victim.txt');
      fs.writeFileSync(victimFile, 'untouched-victim', 'utf8');
      fs.symlinkSync(victimFile, path.join(dirD, 'settings.json'));
      await assert.rejects(
        runLeafSetup({
          dataDir: dirD,
          homeDir,
          env: { ...baseEnv, LEAF_PI_AI_PATH: fakePiAiEntry },
          fetchFn: offlineFetch,
          skipLocalModels: true,
          force: true,
          runtime: 'api',
          provider: 'openai',
          apiKeyFromStdin: 'sk-must-reject-symlink-5555',
        }),
        /symlink/i,
      );
      assert.equal(fs.readFileSync(victimFile, 'utf8'), 'untouched-victim');
    }
  });

  it('leaf doctor diagnoses git (including macOS xcrun stub), tar, optional ffmpeg, socks5h:// proxy, and child CLI Node crash vs offline', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
    const root = makeTmp('leaf-node-daemon-doctor-');
    const homeDir = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const fakePiAiEntry = path.join(root, 'fake-pi-ai.mjs');
    fs.writeFileSync(fakePiAiEntry, 'export const ok = true;\n', 'utf8');
    const offlineFetch = async () => {
      throw new Error('offline');
    };

    // 1. Missing git/tar + socks5h:// proxy warning (does not block report.ready when API creds are valid)
    const missingReport = await runLeafDoctor({
      dataDir,
      homeDir,
      platform: 'linux',
      skipLocalModels: true,
      fetchFn: offlineFetch,
      env: {
        HOME: homeDir,
        PATH: binDir,
        ANTHROPIC_API_KEY: 'sk-ant-' + 'test-ready-key',
        LEAF_PI_AI_PATH: fakePiAiEntry,
        HTTPS_PROXY: 'socks5h://127.0.0.1:7890',
        LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
      },
    });
    assert.equal(missingReport.ready, true);
    const sysMissing = missingReport.checks.find((c) => c.id === 'system_tools')!;
    assert.equal(sysMissing.status, 'warn');
    assert.match(sysMissing.detail, /git: not found/);
    assert.match(sysMissing.detail, /tar: not found/);
    assert.match(sysMissing.detail, /ffmpeg: optional/);
    const proxyWarn = missingReport.checks.find((c) => c.id === 'proxy_env')!;
    assert.equal(proxyWarn.status, 'warn');
    assert.match(proxyWarn.detail, /socks5h:\/\//);

    // 2. macOS Command Line Tools inactive `xcrun` stub for git -> specific `xcode-select --install` guidance
    writeExecutable(
      path.join(binDir, 'git'),
      '#!/bin/sh\necho "xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools), missing xcrun" >&2\nexit 1\n',
    );
    writeExecutable(path.join(binDir, 'tar'), '#!/bin/sh\necho "bsdtar 3.5.3 - libarchive 3.5.3"\nexit 0\n');
    const macCltReport = await runLeafDoctor({
      dataDir,
      homeDir,
      platform: 'darwin',
      skipLocalModels: true,
      fetchFn: offlineFetch,
      env: {
        HOME: homeDir,
        PATH: binDir,
        ANTHROPIC_API_KEY: 'sk-ant-' + 'test-ready-key',
        LEAF_PI_AI_PATH: fakePiAiEntry,
        LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
      },
    });
    const sysMacClt = macCltReport.checks.find((c) => c.id === 'system_tools')!;
    assert.equal(sysMacClt.status, 'warn');
    assert.match(sysMacClt.detail, /macOS Command Line Tools stub inactive/);
    assert.match(sysMacClt.fix ?? '', /xcode-select --install/);

    // A later Homebrew Git must win when the first Darwin PATH entry is the executable xcrun shim.
    const brewBinDir = path.join(root, 'homebrew-bin');
    fs.mkdirSync(brewBinDir, { recursive: true });
    writeExecutable(path.join(brewBinDir, 'git'), '#!/bin/sh\necho "git version 2.55.0"\nexit 0\n');
    fs.unlinkSync(path.join(binDir, 'tar'));
    const macFallbackReport = await runLeafDoctor({
      dataDir,
      homeDir,
      platform: 'darwin',
      skipLocalModels: true,
      fetchFn: offlineFetch,
      env: {
        HOME: homeDir,
        PATH: `${binDir}:${brewBinDir}`,
        ANTHROPIC_API_KEY: 'sk-' + 'ant-test-ready-key',
        LEAF_PI_AI_PATH: fakePiAiEntry,
        LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
      },
    });
    const sysMacFallback = macFallbackReport.checks.find((c) => c.id === 'system_tools')!;
    assert.equal(sysMacFallback.status, 'warn', 'tar remains absent in this fixture');
    assert.match(sysMacFallback.detail, /git \(2\.55\.0\)/);
    assert.doesNotMatch(sysMacFallback.detail, /macOS Command Line Tools stub inactive/);

    // 3. Working git + tar without ffmpeg -> `info`; adding ffmpeg -> `ok`; crashed child CLI on old Node -> surfaces crash instead of misleading offline warning
    writeExecutable(path.join(binDir, 'git'), '#!/bin/sh\necho "git version 2.47.1"\nexit 0\n');
    writeExecutable(path.join(binDir, 'tar'), '#!/bin/sh\necho "bsdtar 3.5.3 - libarchive 3.5.3"\nexit 0\n');
    writeExecutable(
      path.join(binDir, 'claude'),
      '#!/bin/sh\necho "SyntaxError: Unexpected token \'?\'" >&2\nexit 1\n',
    );
    const infoToolsReport = await runLeafDoctor({
      dataDir,
      homeDir,
      platform: process.platform,
      skipLocalModels: true,
      fetchFn: offlineFetch,
      env: {
        HOME: homeDir,
        PATH: binDir,
        LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
      },
    });
    const sysInfo = infoToolsReport.checks.find((c) => c.id === 'system_tools')!;
    assert.equal(sysInfo.status, 'info');
    assert.match(sysInfo.detail, /git \(2\.47\.1\); tar \(3\.5\.3\); ffmpeg: optional/);

    const localRuntimesCheck = infoToolsReport.checks.find((c) => c.id === 'local_runtimes')!;
    assert.equal(localRuntimesCheck.status, 'warn');
    assert.match(localRuntimesCheck.detail, /CLI probe crashed: claude/);
    assert.doesNotMatch(localRuntimesCheck.detail, /CLI login unconfirmed \(offline/);
    assert.match(localRuntimesCheck.fix ?? '', /Node\.js >= 24\.15\.0 precedes older Node versions on PATH/);
    const human = formatLeafDoctorHuman(infoToolsReport);
    assert.match(human, /SyntaxError: Unexpected token/);

    writeExecutable(path.join(binDir, 'ffmpeg'), '#!/bin/sh\necho "ffmpeg version 7.1 Copyright"\nexit 0\n');
    const allToolsOkReport = await runLeafDoctor({
      dataDir,
      homeDir,
      platform: process.platform,
      skipLocalModels: true,
      fetchFn: offlineFetch,
      env: {
        HOME: homeDir,
        PATH: binDir,
        LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
      },
    });
    assert.equal(allToolsOkReport.checks.find((c) => c.id === 'system_tools')?.status, 'ok');
  });
});
