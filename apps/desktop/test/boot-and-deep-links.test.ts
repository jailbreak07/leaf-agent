import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HostBridgeError } from '../../../packages/platform/src/desktop-contracts/contracts.ts';
import {
  DEEP_LINK_COMMANDS,
  DEEP_LINK_EVENT_CHANNEL,
  createInvokeHostBridge,
} from '../../../packages/platform/src/desktop-contracts/invoke-bridge.ts';
import { reapProcessTree } from '../../../packages/platform/src/index.ts';
import { isDesktopDeepLinkList, isDesktopDeepLinkPayload } from '../../../packages/platform/src/desktop-contracts/validate.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..', '..');
const SRC_TAURI_DIR = path.join(DESKTOP_ROOT, 'src-tauri');
const BIN_LEAF_MJS = path.join(REPO_ROOT, 'packages/cli/bin', 'leaf.mjs');
const BOOT_PAGE = path.join(DESKTOP_ROOT, 'boot', 'index.html');

function makeIsolatedLeafUpEnv(rootDir: string): NodeJS.ProcessEnv {
  const dataDir = path.join(rootDir, 'data');
  const homeDir = path.join(rootDir, 'home');
  const tmpDir = path.join(rootDir, 'tmp');
  const sockPath = path.join(dataDir, 'kernel.sock');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows';
    // This fixture runs with --runners 0 and never executes a user CLI. Passing the
    // desktop host's full PATH here makes every concurrently started Node process
    // rebuild and scan dozens of Windows install directories before it can bind its
    // named pipe. Keep only Node and System32 on the cold-start critical path.
    const nodeDir = path.win32.dirname(process.execPath);
    const minimalPath = [nodeDir, path.win32.join(systemRoot, 'System32')]
      .filter((entry, index, entries) => entry && entries.indexOf(entry) === index)
      .join(';');
    return {
      PATH: minimalPath,
      PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
      SystemRoot: systemRoot,
      ...(process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}),
      USERPROFILE: homeDir,
      HOME: homeDir,
      APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
      TEMP: tmpDir,
      TMP: tmpDir,
      TMPDIR: tmpDir,
      LEAF_MODE: 'local',
      LEAF_TEST_FAST_SQLITE: '1',
      LEAF_DATA_DIR: dataDir,
      LEAF_STATE_DB: path.join(dataDir, 'state.db'),
      LEAF_TRACES_DIR: path.join(dataDir, 'traces'),
      // No runner or CLI catalog is used by this lock-contention fixture. Avoid
      // login-shell/PowerShell and system-directory discovery while other desktop
      // test files are cold-starting in parallel.
      LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
      LEAF_SKIP_CLI_AUTH_PROBE: '1',
      LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
      // Pin both spellings so Windows named-pipe hashing is deterministic and
      // cannot fall back to an ambient instance's endpoint.
      LEAF_KERNEL_SOCK: sockPath,
      LEAF_KERNEL_SOCKET: sockPath,
    };
  }

  return {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: homeDir,
    XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    TMPDIR: tmpDir,
    LEAF_MODE: 'local',
    LEAF_TEST_FAST_SQLITE: '1',
    LEAF_DATA_DIR: dataDir,
    LEAF_STATE_DB: path.join(dataDir, 'state.db'),
    LEAF_TRACES_DIR: path.join(dataDir, 'traces'),
    LEAF_KERNEL_SOCK: sockPath,
    LEAF_KERNEL_SOCKET: sockPath,
  };
}

async function waitForLeafReadyLine(
  child: ChildProcess,
  timeoutMs = 45_000,
): Promise<{ event: string; gateway?: { url?: string } }> {
  return new Promise((resolve, reject) => {
    const stderrChunks: string[] = [];
    const stdoutLines: string[] = [];
    const timer = setTimeout(() => {
      reject(new Error(
        `Timed out waiting for leaf.ready after ${timeoutMs}ms; ` +
        `child={pid=${child.pid ?? 'unknown'}, exitCode=${child.exitCode}, signal=${child.signalCode}, killed=${child.killed}}; ` +
        `stdout=${stdoutLines.join('\\n')}; stderr=${stderrChunks.join('')}`,
      ));
    }, timeoutMs);

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrChunks.push(chunk);
    });

    const rl = readline.createInterface({ input: child.stdout! });
    const cleanup = () => {
      clearTimeout(timer);
      rl.close();
    };

    child.once('error', (err) => {
      cleanup();
      reject(err);
    });
    child.once('exit', (code, sig) => {
      cleanup();
      reject(
        new Error(
          `First leaf up exited prematurely (code=${code}, sig=${sig}); ` +
          `stdout=${stdoutLines.join('\\n')}; stderr=${stderrChunks.join('')}`,
        ),
      );
    });

    rl.on('line', (line) => {
      stdoutLines.push(line);
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      try {
        const parsed = JSON.parse(trimmed) as { event?: string; gateway?: { url?: string } };
        if (parsed.event === 'leaf.ready') {
          cleanup();
          resolve({ event: 'leaf.ready', gateway: parsed.gateway });
        }
      } catch {
        // Ignore non-JSON lines.
      }
    });
  });
}

describe('Desktop cold start when terminal `leaf up` already holds single-instance lock', () => {
  it('reports the running loopback gateway in the second instance’s fatal error', async (t) => {
    const bootPage = fs.readFileSync(BOOT_PAGE, 'utf8');

    // The recovery page remains a checked-in, user-facing packaging asset.
    assert.ok(
      bootPage.includes('function unwrapCliJsonErrorDetail(') &&
        bootPage.includes('function extractRunningLoopbackGatewayUrl(') &&
        bootPage.includes('already running in'),
      'boot/index.html must unwrap cli.fatal JSON, match "already running in", and extract loopback URL',
    );

    // Real two-instance reproduction in a strictly isolated temp directory
    const rootDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-already-running-'));
    const env = makeIsolatedLeafUpEnv(rootDir);
    env.LEAF_CONSOLE_DIST_DIR = path.join(rootDir, 'console');
    await fsp.mkdir(env.LEAF_CONSOLE_DIST_DIR);
    await fsp.copyFile(path.join(REPO_ROOT, 'apps/console/index.html'), path.join(env.LEAF_CONSOLE_DIST_DIR, 'index.html'));
    const upArgs = [
      BIN_LEAF_MJS,
      'up',
      '--mode',
      'local',
      '--process-model',
      'inline',
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--runners',
      '0',
      '--json',
    ];

    const first = spawn(process.execPath, upArgs, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    t.after(async () => {
      if (first.exitCode === null && first.signalCode === null) {
        try {
          first.kill('SIGTERM');
        } catch {
          // The child can exit between the state check and signal delivery.
        }
        // SIGTERM on Windows targets only the Node parent. Reap the complete
        // process tree as well so a future multi-process cold-start cannot be
        // blocked by an orphaned kernel/gateway handle from this fixture.
        reapProcessTree(first.pid, { detached: false, graceMs: 250 });
        await new Promise<void>((resolve) => {
          const killTimer = setTimeout(() => {
            try {
              first.kill('SIGKILL');
            } catch {
              // Ignore already-exited race.
            }
            resolve();
          }, 3_000);
          first.once('exit', () => {
            clearTimeout(killTimer);
            resolve();
          });
        });
      }
      await fsp.rm(rootDir, { recursive: true, force: true });
    });

    const ready = await waitForLeafReadyLine(first);
    const readyUrl = ready.gateway?.url ?? '';
    assert.match(readyUrl, /^http:\/\/127\.0\.0\.1:\d+$/, `unexpected ready gateway URL: ${readyUrl}`);

    // After boot the WebView navigates to the live gateway. Its response
    // policy must keep both Tauri IPC transports and loopback sync available.
    const page = await fetch(readyUrl);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /__LEAF_BOOT_APPEARANCE__/);
    const policy = page.headers.get('content-security-policy') ?? '';
    const connect = policy.split('; ').find((rule) => rule.startsWith('connect-src '))?.split(' ') ?? [];
    for (const source of ["'self'", 'tauri:', 'ipc:', 'http://ipc.localhost', 'http://127.0.0.1:*', 'ws://127.0.0.1:*', 'http://localhost:*', 'ws://localhost:*']) {
      assert.ok(connect.includes(source), `missing desktop connect-src ${source}`);
    }
    assert.match(policy, /script-src 'self' 'unsafe-inline'/);
    assert.match(policy, /media-src [^;]*blob:[^;]*https:/);

    const second = spawnSync(process.execPath, upArgs, {
      env,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(second.status, 1, `expected exit code 1, got ${second.status}: ${second.stderr}`);

    const rawStderrLine = second.stderr.trim();
    const parsedFatal = JSON.parse(rawStderrLine) as { event: string; ts: number; error: string };
    assert.equal(parsedFatal.event, 'cli.fatal');
    assert.ok(
      parsedFatal.error.toLowerCase().includes('already running in'),
      `real cli.fatal error must contain "already running in": ${parsedFatal.error}`,
    );
    assert.ok(
      parsedFatal.error.includes(readyUrl),
      `real cli.fatal error must include active loopback gateway URL ${readyUrl}: ${parsedFatal.error}`,
    );
  });
});

describe('Desktop leaf:// deep-link IPC invoke-bridge consumer contract', () => {
  it('enables the bridge pull command for the main window on local and loopback pages', () => {
    const { app } = JSON.parse(fs.readFileSync(path.join(SRC_TAURI_DIR, 'tauri.conf.json'), 'utf8'));
    const capability = JSON.parse(fs.readFileSync(path.join(SRC_TAURI_DIR, 'capabilities', 'default.json'), 'utf8'));
    assert.ok(app.security.capabilities.includes(capability.identifier));
    assert.ok(app.windows.some(({ label }: { label: string }) => label === 'main'));
    assert.ok(capability.windows.includes('main'));
    assert.equal(capability.local, true);
    assert.ok(capability.remote.urls.includes('http://127.0.0.1:*/*'));
    assert.ok(capability.permissions.includes(`allow-${DEEP_LINK_COMMANDS.takePending.replaceAll('_', '-')}`));
  });

  it('validates deep-link payloads fail-closed across invoke-bridge pull and live subscription', async () => {
    const errors: HostBridgeError[] = [];
    const handlers = new Map<string, (payload: unknown) => void>();
    let pendingResponse: unknown = [
      { action: 'issue', targetPath: 'I123', query: { tab: 'comments' }, source: 'startup_args' },
    ];
    let readyCalls = 0;

    const bridge = createInvokeHostBridge({
      kind: 'tauri',
      invoke: async (cmd) => {
        if (cmd === DEEP_LINK_COMMANDS.takePending) return pendingResponse;
        throw new Error(`unexpected command: ${cmd}`);
      },
      listen: async (channel, cb) => {
        handlers.set(channel, cb);
        return () => {
          handlers.delete(channel);
        };
      },
      onError: (err) => errors.push(err),
    });

    assert.equal(typeof bridge.takePendingDeepLinks, 'function');
    assert.equal(typeof bridge.subscribeDeepLinks, 'function');

    const received: unknown[] = [];
    const unsub = bridge.subscribeDeepLinks!(
      (link) => received.push(link),
      () => {
        readyCalls += 1;
      },
    );

    // Wait for async listen registration to finish and fire onReady
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(readyCalls, 1);
    assert.equal(handlers.has(DEEP_LINK_EVENT_CHANNEL), true);

    const drained = await bridge.takePendingDeepLinks!();
    assert.equal(drained.length, 1);
    assert.equal(drained[0]!.action, 'issue');
    assert.equal(drained[0]!.targetPath, 'I123');

    // Valid live event passes through
    handlers.get(DEEP_LINK_EVENT_CHANNEL)?.({
      action: 'workbench',
      targetPath: 'board',
      query: {},
      source: 'single_instance',
    });
    assert.equal(received.length, 1);

    // Malformed / malicious live events are dropped fail-closed and reported
    for (const bad of [
      { action: 'evil', targetPath: 'x', query: {} },
      { action: 'issue', targetPath: '../etc/passwd', query: {} },
      { action: 'open', targetPath: '', query: { redirect: 'safe' } },
      { action: 'open', targetPath: '', query: { note: 'https://evil.example' } },
      { action: 'open', targetPath: '', query: { note: 'javascript:alert(1)' } },
      { action: 'open', targetPath: '', query: { note: '//evil.example/x' } },
      null,
    ]) {
      assert.equal(isDesktopDeepLinkPayload(bad), false);
      handlers.get(DEEP_LINK_EVENT_CHANNEL)?.(bad);
    }
    assert.equal(received.length, 1);
    assert.equal(errors.length, 7);
    assert.ok(errors.every((e) => e.code === 'fail_closed'));

    // Malformed pull result rejects with fail_closed
    pendingResponse = [{ action: 'issue', targetPath: '..', query: {} }];
    assert.equal(isDesktopDeepLinkList(pendingResponse), false);
    await assert.rejects(
      () => bridge.takePendingDeepLinks!(),
      (err: unknown) => err instanceof HostBridgeError && err.code === 'fail_closed',
    );

    unsub();
    assert.equal(handlers.has(DEEP_LINK_EVENT_CHANNEL), false);
  });
});

describe('Desktop Rust test runner', () => {
  it('wires root npm run test:rust to execute cargo test for leaf-proc and desktop-tauri and fails loudly on cargo errors', async () => {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    assert.equal(rootPkg.scripts?.['test:rust'], 'node scripts/run-rust-tests.mjs');

    const { RUST_TEST_TARGETS, runRustTests } = await import('../../../scripts/run-rust-tests.mjs');
    assert.deepEqual(
      RUST_TEST_TARGETS.map((t: { id: string; manifestPath: string }) => [t.id, t.manifestPath]),
      [
        ['leaf-proc', 'crates/leaf-proc/Cargo.toml'],
        ['desktop-tauri', 'apps/desktop/src-tauri/Cargo.toml'],
      ],
    );
    for (const target of RUST_TEST_TARGETS) {
      assert.ok(fs.existsSync(path.join(REPO_ROOT, target.manifestPath)), `missing ${target.manifestPath}`);
    }

    // 1. When cargo is installed and passes, both crates run with --locked.
    const calls: Array<{ bin: string; args: readonly string[] }> = [];
    const passRes = runRustTests({
      cwd: REPO_ROOT,
      log: () => {},
      errorLog: () => {},
      spawnSyncImpl: (bin: string, args: readonly string[]) => {
        calls.push({ bin, args });
        return { status: 0, signal: null, stdout: 'cargo 1.85.0\n', stderr: '' };
      },
    });
    assert.equal(passRes.ok, true);
    assert.equal(passRes.skipped, false);
    assert.deepEqual(passRes.ranTargets, ['leaf-proc', 'desktop-tauri']);
    const tests = calls.filter(({ bin, args }) => bin === 'cargo' && args[0] === 'test');
    assert.equal(tests.length, 2);
    assert.deepEqual(tests[0]?.args, ['test', '--locked', '--manifest-path', 'crates/leaf-proc/Cargo.toml']);
    assert.deepEqual(tests[1]?.args, ['test', '--locked', '--manifest-path', 'apps/desktop/src-tauri/Cargo.toml', '--lib']);

    // 2. When cargo test fails on desktop-tauri, runner MUST fail loudly with non-zero exit code.
    const failRes = runRustTests({
      cwd: REPO_ROOT,
      log: () => {},
      errorLog: () => {},
      spawnSyncImpl: (_bin: string, args: readonly string[]) => {
        if (args.includes('apps/desktop/src-tauri/Cargo.toml')) return { status: 101, signal: null, stdout: '', stderr: 'test failed' };
        return { status: 0, signal: null, stdout: '', stderr: '' };
      },
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.exitCode, 101);
    assert.equal(failRes.failedTarget, 'desktop-tauri');

    // 3. Missing cargo skips gracefully by default, and fails closed when requireCargo=true.
    const enoent = () => ({
      status: null,
      signal: null,
      error: Object.assign(new Error('spawn cargo ENOENT'), { code: 'ENOENT' }),
      stdout: '',
      stderr: '',
    });
    const missingSoft = runRustTests({ cwd: REPO_ROOT, log: () => {}, errorLog: () => {}, spawnSyncImpl: enoent });
    assert.equal(missingSoft.ok, true);
    assert.equal(missingSoft.skipped, true);
    const missingHard = runRustTests({
      cwd: REPO_ROOT,
      requireCargo: true,
      log: () => {},
      errorLog: () => {},
      spawnSyncImpl: enoent,
    });
    assert.equal(missingHard.ok, false);
    assert.equal(missingHard.exitCode, 1);
  });

  it('reports missing cargo via --rust as [CAPABILITY_SKIP] and preserves LEAF_REQUIRE_CARGO=1 / LEAF_REQUIRE_RUST_TESTS=1 through env cleanup', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-rust-gate-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const env = { ...makeIsolatedLeafUpEnv(root), PATH: root };
    const runTestsScript = path.join(REPO_ROOT, 'scripts', 'run-tests.mjs');

    const optionalAll = spawnSync(process.execPath, [runTestsScript, '--rust'], { env, encoding: 'utf8' });
    assert.equal(optionalAll.status, 0, optionalAll.stderr);
    assert.match(optionalAll.stderr, /\[CAPABILITY_SKIP\] cargo not found on PATH; skipping Rust test suites/);
    assert.match(optionalAll.stderr, /leaf-proc, desktop-tauri/);

    const crateArgs = [runTestsScript, '--rust', '--crate', 'leaf-proc'];
    const optionalCrate = spawnSync(process.execPath, crateArgs, { env, encoding: 'utf8' });
    assert.equal(optionalCrate.status, 0, optionalCrate.stderr);
    assert.match(optionalCrate.stderr, /\[CAPABILITY_SKIP\] cargo not found on PATH; skipping Rust test suites/);
    assert.match(optionalCrate.stderr, /leaf-proc/);

    const requiredCargo = spawnSync(process.execPath, [runTestsScript, '--rust'], {
      env: { ...env, LEAF_REQUIRE_CARGO: '1' },
      encoding: 'utf8',
    });
    assert.equal(requiredCargo.status, 1);
    assert.match(requiredCargo.stderr, /cargo is required/);
    assert.match(requiredCargo.stderr, /LEAF_REQUIRE_CARGO=1/);

    const requiredLegacy = spawnSync(process.execPath, crateArgs, {
      env: { ...env, LEAF_REQUIRE_RUST_TESTS: '1' },
      encoding: 'utf8',
    });
    assert.equal(requiredLegacy.status, 1);
    assert.match(requiredLegacy.stderr, /cargo is required/);
  });

  it('executeRustSuite forces CARGO_TERM_COLOR=never, preserves CARGO_TARGET_DIR, and keeps explicit file lists out of --rust/--all', async () => {
    const runTestsUrl = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'run-tests.mjs')).href;
    const runTestsMod = (await import(runTestsUrl)) as {
      executeRustSuite: (
        extraArgs?: string[],
        opts?: {
          cwd?: string;
          env?: NodeJS.ProcessEnv;
          platform?: string;
          log?: (msg: string) => void;
          errorLog?: (msg: string) => void;
          spawnSyncImpl?: (
            bin: string,
            args: readonly string[],
            options?: { env?: NodeJS.ProcessEnv },
          ) => { status: number | null; signal?: NodeJS.Signals | null; error?: NodeJS.ErrnoException; stdout?: string; stderr?: string };
        },
      ) => number;
      resolveRunTestsCliPlan: (rawArgs?: string[], repoRoot?: string) => { mode: string; extraArgs?: string[]; nodeTargets?: string[] };
    };

    assert.deepEqual(runTestsMod.resolveRunTestsCliPlan(['--rust'], REPO_ROOT), { mode: 'rust', extraArgs: [] });
    assert.deepEqual(runTestsMod.resolveRunTestsCliPlan(['--all'], REPO_ROOT), { mode: 'all' });
    const explicitFilePlan = runTestsMod.resolveRunTestsCliPlan(['packages/cli/test/leaf-settings.test.ts'], REPO_ROOT);
    assert.equal(explicitFilePlan.mode, 'node-test');
    assert.deepEqual(explicitFilePlan.nodeTargets, ['packages/cli/test/leaf-settings.test.ts']);

    const customTargetDir = path.join(os.tmpdir(), 'leaf-custom-cargo-target');
    const calls: Array<{ bin: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
    const errors: string[] = [];
    const code = runTestsMod.executeRustSuite([], {
      cwd: REPO_ROOT,
      platform: 'darwin',
      env: {
        PATH: '/usr/bin:/bin',
        CARGO_TARGET_DIR: customTargetDir,
        CARGO_TERM_COLOR: 'always',
        LEAF_STATE_DB: '/should/be/scrubbed/state.db',
      },
      log: () => {},
      errorLog: (msg) => errors.push(msg),
      spawnSyncImpl: (bin, args, options) => {
        calls.push({ bin, args: [...args], env: options?.env });
        return { status: 0, signal: null, stdout: 'cargo 1.85.0\n', stderr: '' };
      },
    });
    assert.equal(code, 0, errors.join('\n'));
    const cargoTests = calls.filter((c) => c.bin === 'cargo' && c.args[0] === 'test');
    assert.equal(cargoTests.length, 2);
    assert.deepEqual(cargoTests[0]?.args, ['test', '--locked', '--manifest-path', 'crates/leaf-proc/Cargo.toml']);
    assert.deepEqual(cargoTests[1]?.args, ['test', '--locked', '--manifest-path', 'apps/desktop/src-tauri/Cargo.toml', '--lib']);
    for (const call of calls) {
      assert.equal(call.env?.CARGO_TERM_COLOR, 'never');
      assert.equal(call.env?.CARGO_TARGET_DIR, customTargetDir);
      assert.equal(call.env?.LEAF_STATE_DB, undefined);
    }

    // Missing cargo without LEAF_REQUIRE_CARGO emits explicit [CAPABILITY_SKIP]; with LEAF_REQUIRE_CARGO=1 fails closed.
    const enoent = () => ({
      status: null,
      signal: null,
      error: Object.assign(new Error('spawn cargo ENOENT'), { code: 'ENOENT' }),
      stdout: '',
      stderr: '',
    });
    const skipMessages: string[] = [];
    const softExit = runTestsMod.executeRustSuite([], {
      cwd: REPO_ROOT,
      env: { PATH: '' },
      log: () => {},
      errorLog: (msg) => skipMessages.push(msg),
      spawnSyncImpl: enoent,
    });
    assert.equal(softExit, 0);
    assert.match(skipMessages.join('\n'), /\[CAPABILITY_SKIP\] cargo not found on PATH; skipping Rust test suites/);

    const failMessages: string[] = [];
    const strictExit = runTestsMod.executeRustSuite([], {
      cwd: REPO_ROOT,
      env: { PATH: '', LEAF_REQUIRE_CARGO: '1' },
      log: () => {},
      errorLog: (msg) => failMessages.push(msg),
      spawnSyncImpl: enoent,
    });
    assert.equal(strictExit, 1);
    assert.match(failMessages.join('\n'), /LEAF_REQUIRE_CARGO=1/);
  });

  it('runs leaf-proc on Linux without WebKitGTK, reports the partial skip, and honors --require', async () => {
    const { runRustTests } = await import('../../../scripts/run-rust-tests.mjs');
    const messages: string[] = [];
    const options = {
      platform: 'linux',
      env: {},
      log: () => {},
      errorLog: (message: string) => messages.push(message),
      spawnSyncImpl: (bin: string, args: readonly string[]) => ({
        status: bin === 'pkg-config' && args.includes('webkit2gtk-4.1') ? 1 : 0,
      }),
    };
    const partial = runRustTests(options);
    assert.deepEqual(partial.ranTargets, ['leaf-proc']);
    assert.equal(partial.skipped, true);
    assert.match(messages.join(' '), /webkit2gtk-4\.1.*skipping desktop-tauri/);
    const strict = runRustTests({ ...options, requireCargo: true });
    assert.equal(strict.exitCode, 1);
    assert.equal(strict.reason, 'linux_headers_missing');
    const selected = runRustTests({ ...options, crateIds: ['leaf-proc'], requireCargo: true });
    assert.equal(selected.skipped, false);
    assert.deepEqual(selected.ranTargets, ['leaf-proc']);
  });
});
