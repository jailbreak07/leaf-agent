import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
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
const LOCAL_RUNTIME_RS_PATH = path.join(SRC_TAURI_DIR, 'src', 'local_runtime.rs');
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

describe('Desktop cold-start classification when terminal `leaf up` already holds single-instance lock', () => {
  it('verifies local_runtime.rs unwraps cli.fatal JSON and classifies "already running in" & "state db already in use" as ipc_in_use against real second-instance stderr', async (t) => {
    const localRuntimeRs = fs.readFileSync(LOCAL_RUNTIME_RS_PATH, 'utf8');
    const prodRs = localRuntimeRs.slice(0, localRuntimeRs.indexOf('#[cfg(test)]'));
    const bootPage = fs.readFileSync(BOOT_PAGE, 'utf8');

    // 1. Static SSoT contract checks on Rust `classify_local_runtime_boot_error` & boot recovery page
    const classifyStart = prodRs.indexOf('pub fn classify_local_runtime_boot_error(');
    assert.notEqual(classifyStart, -1, 'local_runtime.rs must define classify_local_runtime_boot_error');
    const classifyEnd = prodRs.indexOf('pub fn parse_node_version_output(', classifyStart);
    assert.notEqual(classifyEnd, -1);
    const classifyBody = prodRs.slice(classifyStart, classifyEnd);

    assert.ok(
      classifyBody.includes('unwrap_cli_json_error_stderr(stderr_tail)'),
      'classify_local_runtime_boot_error must unwrap cli.fatal/cli.error JSON lines before classifying and formatting detail',
    );
    assert.ok(
      classifyBody.includes('lower.contains("already running in")') &&
        classifyBody.includes('lower.contains("state db already in use")'),
      'classify_local_runtime_boot_error must classify "already running in" and "state db already in use" under ipc_in_use',
    );
    assert.ok(
      bootPage.includes('function unwrapCliJsonErrorDetail(') &&
        bootPage.includes('function extractRunningLoopbackGatewayUrl(') &&
        bootPage.includes('already running in'),
      'boot/index.html must unwrap cli.fatal JSON, match "already running in", and extract loopback URL',
    );

    // 2. Real two-instance reproduction in a strictly isolated temp directory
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

describe('Desktop leaf:// deep-link bounded Rust queue & IPC invoke-bridge consumer contract', () => {
  it('wires bounded FIFO DeepLinkQueueState, loopback-guarded pull command, and removes premature PageLoadEvent::Finished drain in lib.rs', () => {
    const libRs = fs.readFileSync(path.join(SRC_TAURI_DIR, 'src', 'lib.rs'), 'utf8');
    const prodLibRs = libRs.slice(0, libRs.indexOf('#[cfg(test)]'));

    assert.match(prodLibRs, /pub const DEEP_LINK_EVENT_CHANNEL: &str = "leaf-desktop:\/\/deep-link";/);
    assert.match(prodLibRs, /pub const MAX_PENDING_DEEP_LINKS: usize = 16;/);
    assert.match(prodLibRs, /pub\(crate\) struct DeepLinkQueueState/);
    assert.match(prodLibRs, /pending_deep_links:\s*Mutex<DeepLinkQueueState>/);
    assert.match(prodLibRs, /fn take_pending_and_mark_ready\(&mut self\)/);
    assert.match(prodLibRs, /fn mark_consumer_not_ready\(&mut self\)/);
    assert.match(prodLibRs, /fn enqueue_or_take_for_emit\(/);
    assert.match(prodLibRs, /fn requeue_after_emit_failure\(/);

    // Pull command enforces local control-plane origin guard and is registered in generate_handler!
    assert.match(
      prodLibRs,
      /#\[tauri::command\]\s*fn leaf_desktop_take_pending_deep_links\([\s\S]*?ensure_local_control_plane_webview\(&webview, &state\)\?;/,
    );
    assert.match(prodLibRs, /leaf_desktop_take_pending_deep_links,/);

    // single_instance and macOS RunEvent::Opened both route through dispatch_validated_deep_links_from_args
    assert.match(prodLibRs, /dispatch_validated_deep_links_from_args\(app, &args, "single_instance"\)/);
    assert.match(prodLibRs, /dispatch_validated_deep_links_from_args\(app_handle, &raw_args, "macos_open_url"\)/);

    // on_page_load marks consumer not ready on Started and no longer prematurely drains on Finished
    const onPageLoadStart = prodLibRs.indexOf('.on_page_load(');
    const onWindowEventStart = prodLibRs.indexOf('.on_window_event(', onPageLoadStart);
    assert.ok(onPageLoadStart > 0 && onWindowEventStart > onPageLoadStart);
    const onPageLoadSlice = prodLibRs.slice(onPageLoadStart, onWindowEventStart);
    assert.ok(
      onPageLoadSlice.includes('.mark_consumer_not_ready();'),
      'on_page_load Started on main must mark deep-link consumer not ready while preserving queued links',
    );
    assert.equal(
      onPageLoadSlice.includes('emit_queued_deep_link(') || onPageLoadSlice.includes('emit_validated_deep_link('),
      false,
      'on_page_load Finished must not prematurely drain and emit deep links before JS listeners mount',
    );

    // build.rs + capabilities/default.json 1:1 parity
    const buildRs = fs.readFileSync(path.join(SRC_TAURI_DIR, 'build.rs'), 'utf8');
    assert.ok(buildRs.includes('"leaf_desktop_take_pending_deep_links"'));
    const capJson = JSON.parse(
      fs.readFileSync(path.join(SRC_TAURI_DIR, 'capabilities', 'default.json'), 'utf8'),
    ) as { permissions: string[] };
    assert.ok(capJson.permissions.includes('allow-leaf-desktop-take-pending-deep-links'));

    // Frontend consumer actually listens to DEEP_LINK_EVENT_CHANNEL and pulls takePending
    const deepLinkTs = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'console', 'src', 'data', 'desktop', 'deep-link.ts'),
      'utf8',
    );
    assert.ok(deepLinkTs.includes('DEEP_LINK_EVENT_CHANNEL'));
    assert.ok(deepLinkTs.includes('DEEP_LINK_COMMANDS.takePending'));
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

describe('Local runtime bounded auto-restart, circuit breaker, and tray/frontend fault reporting', () => {
  const localRuntimeRs = fs.readFileSync(LOCAL_RUNTIME_RS_PATH, 'utf8');

  it('defines bounded exponential backoff constants and circuit-breaker tracker in local_runtime.rs', () => {
    assert.ok(
      localRuntimeRs.includes('pub const LOCAL_RUNTIME_RESTART_INITIAL_BACKOFF_MS: u64 ='),
      'local_runtime.rs must define LOCAL_RUNTIME_RESTART_INITIAL_BACKOFF_MS',
    );
    assert.ok(
      localRuntimeRs.includes('pub const LOCAL_RUNTIME_RESTART_MAX_BACKOFF_MS: u64 ='),
      'local_runtime.rs must define LOCAL_RUNTIME_RESTART_MAX_BACKOFF_MS',
    );
    assert.ok(
      localRuntimeRs.includes('pub const LOCAL_RUNTIME_RESTART_MAX_ATTEMPTS: u32 ='),
      'local_runtime.rs must define LOCAL_RUNTIME_RESTART_MAX_ATTEMPTS',
    );
    assert.ok(
      localRuntimeRs.includes('pub const LOCAL_RUNTIME_STABLE_UPTIME_RESET_SECS: u64 ='),
      'local_runtime.rs must define LOCAL_RUNTIME_STABLE_UPTIME_RESET_SECS',
    );
    assert.ok(
      localRuntimeRs.includes('pub enum RestartDecision') &&
        localRuntimeRs.includes('ScheduleRestart {') &&
        localRuntimeRs.includes('CircuitOpen {'),
      'local_runtime.rs must define RestartDecision with ScheduleRestart and CircuitOpen variants',
    );
    assert.ok(
      localRuntimeRs.includes('pub struct LocalRuntimeRestartTracker') &&
        localRuntimeRs.includes('pub fn record_ready_at(') &&
        localRuntimeRs.includes('pub fn record_failure_at(') &&
        localRuntimeRs.includes('pub fn trip_circuit(') &&
        localRuntimeRs.includes('pub fn reset('),
      'local_runtime.rs must implement LocalRuntimeRestartTracker state machine methods',
    );
    assert.ok(
      localRuntimeRs.includes('pub fn is_non_retryable_boot_error(') &&
        localRuntimeRs.includes('"node_missing" | "node_too_old" | "runtime_missing"'),
      'local_runtime.rs must classify non-retryable environment boot errors to avoid futile retries',
    );
  });

  it('routes unexpected exit watcher crashes through handle_unexpected_runtime_crash and bounded auto-restart loop', () => {
    const prodRs = localRuntimeRs.slice(0, localRuntimeRs.indexOf('#[cfg(test)]'));
    const watcherMatches = prodRs.match(/WatcherProbeResult::Crashed \{ status, exit_code \} => \{[\s\S]*?\}/g) ?? [];
    assert.equal(
      watcherMatches.length,
      3,
      `expected exactly 3 production WatcherProbeResult::Crashed branches in local_runtime.rs, found ${watcherMatches.length}`,
    );
    for (const branch of watcherMatches) {
      assert.ok(
        branch.includes('watcher_mgr.handle_unexpected_runtime_crash(status, exit_code);'),
        `unexpected exit watcher branch must invoke handle_unexpected_runtime_crash: ${branch}`,
      );
    }

    const loopStart = localRuntimeRs.indexOf('async fn run_auto_restart_loop(');
    assert.notEqual(loopStart, -1, 'LocalRuntimeManager must define run_auto_restart_loop');
    const loopEnd = localRuntimeRs.indexOf('pub fn start_async(', loopStart);
    assert.notEqual(loopEnd, -1, 'run_auto_restart_loop must precede start_async');
    const loopBody = localRuntimeRs.slice(loopStart, loopEnd);

    assert.ok(
      loopBody.includes('shutdown_rx.wait_for(|&s| s)') &&
        loopBody.includes('gen_rx.wait_for(|&g| g != expected_gen)') &&
        loopBody.includes('tokio::time::sleep(delay)'),
      'run_auto_restart_loop must abort backoff sleep immediately on shutdown or generation supersession',
    );
    assert.ok(
      loopBody.includes('RuntimeLaunch::AutoRestart {') &&
        loopBody.includes('tracker.trip_circuit()') &&
        loopBody.includes('RestartDecision::CircuitOpen'),
      'run_auto_restart_loop must launch AutoRestart attempts and stop cleanly when circuit opens',
    );

    const retryStart = localRuntimeRs.indexOf('pub async fn retry(');
    assert.notEqual(retryStart, -1, 'LocalRuntimeManager must define retry');
    const retryEnd = localRuntimeRs.indexOf('async fn launch_internal(', retryStart);
    assert.notEqual(retryEnd, -1, 'retry must precede launch_internal');
    const retryBody = localRuntimeRs.slice(retryStart, retryEnd);
    assert.ok(
      retryBody.includes('tracker.reset()'),
      'manual retry must reset restart_tracker so users can recover after circuit breaker trips',
    );
  });

  it('updates native tray status/tooltip and emits structured frontend recovery & circuit-open events', () => {
    assert.ok(
      localRuntimeRs.includes('use crate::tray_and_hotkeys::{TrayMenuState, TRAY_ID};'),
      'local_runtime.rs must import TrayMenuState and TRAY_ID for native tray fault visibility',
    );
    assert.ok(
      localRuntimeRs.includes('pub fn format_local_runtime_tray_status(') &&
        localRuntimeRs.includes('fn sync_tray_status(') &&
        localRuntimeRs.includes('tray_menu.set_status_text(&status_text)') &&
        localRuntimeRs.includes('tray_by_id(TRAY_ID)') &&
        localRuntimeRs.includes('tray.set_tooltip('),
      'local_runtime.rs must update tray status text and tooltip on crash, auto-restart, circuit-open, and recovery',
    );
    assert.ok(
      localRuntimeRs.includes('pub fn build_runtime_exited_event_payload(') &&
        localRuntimeRs.includes('"autoRestarting": auto_restarting') &&
        localRuntimeRs.includes('"circuitOpen": circuit_open') &&
        localRuntimeRs.includes('"restartAttempt": status.restart_attempt') &&
        localRuntimeRs.includes('"maxRestartAttempts": status.max_restart_attempts') &&
        localRuntimeRs.includes('"nextRetryDelayMs": status.next_retry_delay_ms') &&
        localRuntimeRs.includes('"runtime_restart_exhausted"'),
      'local_runtime.rs must emit structured autoRestarting / circuitOpen / runtime_restart_exhausted payloads',
    );
    assert.ok(
      localRuntimeRs.includes('pub restart_attempt: Option<u32>,') &&
        localRuntimeRs.includes('pub max_restart_attempts: Option<u32>,') &&
        localRuntimeRs.includes('pub next_retry_delay_ms: Option<u64>,') &&
        localRuntimeRs.includes('pub circuit_open: Option<bool>,'),
      'LocalRuntimeBootStatus must expose optional restart/circuit-breaker fields for polling & boot-status listeners',
    );
  });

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
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[1]?.args, ['test', '--locked', '--manifest-path', 'crates/leaf-proc/Cargo.toml']);
    assert.deepEqual(calls[2]?.args, ['test', '--locked', '--manifest-path', 'apps/desktop/src-tauri/Cargo.toml', '--lib']);

    // 2. When cargo test fails on desktop-tauri, runner MUST fail loudly with non-zero exit code.
    let failIdx = 0;
    const failRes = runRustTests({
      cwd: REPO_ROOT,
      log: () => {},
      errorLog: () => {},
      spawnSyncImpl: () => {
        failIdx += 1;
        if (failIdx === 3) return { status: 101, signal: null, stdout: '', stderr: 'test failed' };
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

  it('keeps production runtime error/restart copy clean Chinese without bilingual slash suffixes or contradictory restart prompts', () => {
    const sidecarRs = fs.readFileSync(path.join(SRC_TAURI_DIR, 'src', 'sidecar.rs'), 'utf8');
    const prodLocalRuntime = localRuntimeRs.slice(0, localRuntimeRs.indexOf('#[cfg(test)]'));
    const prodSidecar = sidecarRs.slice(0, sidecarRs.indexOf('#[cfg(test)]'));

    // 1. No Chinese / English bilingual slash concatenations in runtime boot/crash/node errors
    const bilingualPatterns = [
      '。/ ',
      '… / Auto-restarting',
      'No Node.js executable found',
      'Local Leaf Agent exited before becoming ready',
      'Another Leaf Agent or terminal',
      'Local runtime timed out after',
      'Local Leaf Agent runtime exited unexpectedly',
      'Auto-restart circuit breaker opened after',
      'Bundled local runtime resources are missing',
      'Failed to attach local runtime stdio pipes',
      'was not found ({detail})',
    ];
    for (const pattern of bilingualPatterns) {
      assert.equal(
        prodLocalRuntime.includes(pattern),
        false,
        `local_runtime.rs production code must not emit bilingual slash copy containing ${JSON.stringify(pattern)}`,
      );
      assert.equal(
        prodSidecar.includes(pattern),
        false,
        `sidecar.rs production code must not emit bilingual slash copy containing ${JSON.stringify(pattern)}`,
      );
    }

    // 2. build_runtime_crashed_status must not bake "请点击一键重启恢复" into raw crash detail
    assert.equal(
      prodLocalRuntime.includes('请点击一键重启恢复'),
      false,
      'local_runtime.rs must not hardcode "请点击一键重启恢复" into crash details that also show during auto-restart backoff',
    );

    // 3. LocalRuntimeBootStatus and runtime-exited payload expose auto_restarting & truthful canRestart
    assert.ok(
      prodLocalRuntime.includes('pub auto_restarting: Option<bool>,'),
      'LocalRuntimeBootStatus must expose auto_restarting so polling/boot-status consumers know backoff is active',
    );
    assert.ok(
      prodLocalRuntime.includes('"canRestart": !auto_restarting'),
      'build_runtime_exited_event_payload must set canRestart to !auto_restarting during auto-restart backoff',
    );

    // 4. Linux default Node install command matches boot screen guidance (fnm, no # comment, no snap mismatch)
    const fnStart = prodLocalRuntime.indexOf('pub fn default_node_install_command_for(');
    assert.notEqual(fnStart, -1);
    const fnEnd = prodLocalRuntime.indexOf('}', fnStart);
    const fnBody = prodLocalRuntime.slice(fnStart, fnEnd + 1);
    assert.ok(
      fnBody.includes('"fnm install 24 && fnm default 24"'),
      `Linux default install command must align with fnm guidance: ${fnBody}`,
    );
    assert.equal(fnBody.includes('#'), false, `default_node_install_command_for must not embed shell comments: ${fnBody}`);
    assert.equal(fnBody.includes('snap '), false, `default_node_install_command_for must not mismatch fnm guidance with snap: ${fnBody}`);
  });
});
