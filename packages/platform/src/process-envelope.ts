// Cross-platform OS kernel-level Process Envelope with native `leaf-proc` binary integration
// and pure-Node `(pid, startTime)` identity-verified fallback covering all three exit paths:
// explicit stop(), natural/crash child exit orphan sweep, and host shutdown.

import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import type { Writable } from 'node:stream';
import {
  normalizeNativeStdio,
  resolveLeafProcBinary,
  sweepProcessEnvelopeFallback,
  sweepProcessEnvelopeSyncBestEffort,
  waitForPromiseWithTimeout,
  type EnvelopeBackend,
  type EnvelopeTeardownReason,
  type EnvelopeTeardownReport,
  type SweepEnvelopeOptions,
} from './process-envelope-runtime.ts';
import {
  LEAF_ENVELOPE_ID_ENV,
  isExemptMacosLaunchServicesEnv,
  isZombieState,
  listEnvelopeMembers,
  parseLinuxProcStat,
  parseMacosPsArgvOutput,
  parseMacosPsEnvOutput,
  parseMacosPsOutput,
  parseWindowsCreationDateOutput,
  queryWindowsProcesses,
  readProcessIdentity,
  resolveWindowsPowerShellPath,
  selectEnvelopeMembersFromTable,
  signalPidVerified,
  verifyProcessIdentity,
  type EnvelopeMembersResult,
  type EnvelopeTableSelectionOptions,
  type ProcessIdentity,
  type SignalVerifiedOptions,
  type SignalVerifiedResult,
} from './process-table-probe.ts';
import { resolveWindowsDirectLaunch } from './windows-shim.ts';

export {
  LEAF_ENVELOPE_ID_ENV,
  isExemptMacosLaunchServicesEnv,
  isZombieState,
  listEnvelopeMembers,
  normalizeNativeStdio,
  parseLinuxProcStat,
  parseMacosPsArgvOutput,
  parseMacosPsEnvOutput,
  parseMacosPsOutput,
  parseWindowsCreationDateOutput,
  queryWindowsProcesses,
  resolveWindowsPowerShellPath,
  readProcessIdentity,
  resolveLeafProcBinary,
  selectEnvelopeMembersFromTable,
  signalPidVerified,
  sweepProcessEnvelopeFallback,
  sweepProcessEnvelopeSyncBestEffort,
  verifyProcessIdentity,
  type EnvelopeBackend,
  type EnvelopeMembersResult,
  type EnvelopeTableSelectionOptions,
  type EnvelopeTeardownReason,
  type EnvelopeTeardownReport,
  type ProcessIdentity,
  type SignalVerifiedOptions,
  type SignalVerifiedResult,
  type SweepEnvelopeOptions,
};

export interface ProcessEnvelopeOptions {
  bin: string;
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: StdioOptions;
  envelopeId?: string;
  graceMs?: number;
  drainTimeoutMs?: number;
  /** Windows-only explicit opt-in for JOB_OBJECT_LIMIT_BREAKAWAY_OK (desktop app launch). */
  allowBreakaway?: boolean;
  windowsHide?: boolean;
  nativeBinaryPath?: string;
  preferNative?: boolean;
  sweepOnNaturalExit?: boolean;
  registerHostShutdown?: boolean;
  resolveWindowsShims?: boolean;
  windowsVerbatimArguments?: boolean;
}

export function isPrewrappedWindowsCmdShim(bin: string, args: readonly string[]): boolean {
  if (!/(?:^|[\\/])cmd(?:\.exe)?$/i.test(bin.trim())) return false;
  if (args.length !== 4) return false;
  if (
    args[0]?.toLowerCase() !== '/d' ||
    args[1]?.toLowerCase() !== '/s' ||
    args[2]?.toLowerCase() !== '/c'
  ) {
    return false;
  }
  const cmdLine = args[3] ?? '';
  return cmdLine.length >= 2 && cmdLine.startsWith('"') && cmdLine.endsWith('"');
}

const activeEnvelopes = new Set<ProcessEnvelope>();
let hostHooksInstalled = false;

function onHostExit(): void {
  for (const env of activeEnvelopes) env.syncEmergencyTeardown();
}

function handleHostSignal(sig: 'SIGINT' | 'SIGTERM', selfListener: () => void): void {
  const envelopes = [...activeEnvelopes];
  const otherListeners = process.listeners(sig).filter((fn) => fn !== selfListener);
  if (otherListeners.length > 0) {
    for (const env of envelopes) void env.stop({ reason: 'host-shutdown' });
    return;
  }
  // No other user listeners exist: run fast best-effort teardown and re-emit so we never swallow SIGINT/SIGTERM.
  for (const env of envelopes) {
    env.syncEmergencyTeardown();
    unregisterActiveEnvelope(env);
  }
  process.off(sig, selfListener);
  if (process.platform === 'win32') {
    process.exit(sig === 'SIGINT' ? 130 : 143);
  }
  try {
    process.kill(process.pid, sig);
  } catch {
    process.exit(sig === 'SIGINT' ? 130 : 143);
  }
}

function onHostSigint(): void {
  handleHostSignal('SIGINT', onHostSigint);
}

function onHostSigterm(): void {
  handleHostSignal('SIGTERM', onHostSigterm);
}

function registerActiveEnvelope(envelope: ProcessEnvelope): void {
  activeEnvelopes.add(envelope);
  if (!hostHooksInstalled) {
    hostHooksInstalled = true;
    process.on('exit', onHostExit);
    process.on('SIGINT', onHostSigint);
    process.on('SIGTERM', onHostSigterm);
  }
}

function unregisterActiveEnvelope(envelope: ProcessEnvelope): void {
  activeEnvelopes.delete(envelope);
  if (activeEnvelopes.size === 0 && hostHooksInstalled) {
    hostHooksInstalled = false;
    process.off('exit', onHostExit);
    process.off('SIGINT', onHostSigint);
    process.off('SIGTERM', onHostSigterm);
  }
}

/** Returns count of currently registered envelopes (for diagnostics & tests). */
export function getActiveEnvelopeCount(): number {
  return activeEnvelopes.size;
}

export class ProcessEnvelope {
  readonly id: string;
  readonly backend: EnvelopeBackend;
  readonly child: ChildProcess;
  readonly pid: number | undefined;
  readonly rootIdentity: ProcessIdentity | null;

  private readonly graceMs: number;
  private readonly drainTimeoutMs: number;
  private ownerPipeStream: Writable | null = null;
  private ownerPipeServer: net.Server | null = null;
  private pendingControlStop = false;
  private nativeCleanExit = false;
  private readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private teardownPromise: Promise<EnvelopeTeardownReport> | null = null;
  private stopped = false;

  constructor(opts: ProcessEnvelopeOptions) {
    this.id = opts.envelopeId ?? `leaf-env-${crypto.randomUUID()}`;
    this.graceMs = Math.max(25, opts.graceMs ?? 1_500);
    this.drainTimeoutMs = Math.max(100, opts.drainTimeoutMs ?? 3_000);
    const baseEnv: NodeJS.ProcessEnv = { ...(opts.env ?? process.env), [LEAF_ENVELOPE_ID_ENV]: this.id };
    // Strip inherited macOS LaunchServices XPC_SERVICE_NAME (e.g. from Tauri .app host)
    // so envelope workers are never falsely exempted as GUI desktop apps.
    delete baseEnv.XPC_SERVICE_NAME;

    // Resolve Windows .cmd/.bat shims BEFORE branching so both native leaf-proc and node-fallback support them,
    // and never allow raw .cmd/.bat paths to reach `spawn()` (Node 24 EINVAL) or unescaped `CreateProcessW`.
    const rawArgs = opts.args ?? [];
    const forceBatchResolveOnWin32 =
      process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(opts.bin.trim());
    const launch =
      opts.resolveWindowsShims === false && !forceBatchResolveOnWin32
        ? {
            bin: opts.bin,
            args: [...rawArgs],
            windowsVerbatimArguments:
              opts.windowsVerbatimArguments ??
              (process.platform === 'win32' && isPrewrappedWindowsCmdShim(opts.bin, rawArgs)),
          }
        : resolveWindowsDirectLaunch(opts.bin, rawArgs, { env: baseEnv, allowPs1Fallback: true });

    const windowsVerbatimArguments =
      process.platform === 'win32' &&
      Boolean(opts.windowsVerbatimArguments ?? launch.windowsVerbatimArguments);
    // `leaf-proc-native` (`build_windows_command_line`) applies CommandLineToArgvW quote escaping,
    // which corrupts `cmd.exe /d /s /c "..."` verbatim command lines; route verbatim cmd-shims via node-fallback.
    const nativeBin =
      opts.preferNative === false || windowsVerbatimArguments
        ? null
        : resolveLeafProcBinary(opts.nativeBinaryPath, baseEnv);

    if (nativeBin) {
      this.backend = 'leaf-proc-native';
      const nativeArgs = [
        '--envelope-id', this.id,
        '--grace-ms', String(this.graceMs),
        '--drain-timeout-ms', String(this.drainTimeoutMs),
      ];
      if (opts.cwd) nativeArgs.push('--cwd', opts.cwd);
      if (opts.allowBreakaway) nativeArgs.push('--allow-breakaway');
      if (opts.windowsHide !== false) nativeArgs.push('--windows-hide');

      let spawnStdio = opts.stdio ?? 'pipe';
      let ownerFd = -1;
      if (process.platform === 'win32') {
        nativeArgs.push('--owner-pid', String(process.pid));
        const pipePath = `\\\\.\\pipe\\leaf-env-owner-${this.id}-${crypto.randomUUID().slice(0, 8)}`;
        nativeArgs.push('--owner-pipe', pipePath);
        const server = net.createServer((socket) => {
          socket.on('error', () => {});
          this.ownerPipeStream = socket;
          if (this.pendingControlStop) {
            try {
              socket.end('STOP\n');
            } catch {
              // Ignore pipe write errors on shutdown
            }
          }
        });
        server.on('error', () => {});
        server.listen(pipePath);
        server.unref();
        this.ownerPipeServer = server;
      } else {
        const normalized = normalizeNativeStdio(opts.stdio);
        spawnStdio = normalized.stdio;
        ownerFd = normalized.ownerFd;
        nativeArgs.push('--owner-fd', String(ownerFd));
      }
      nativeArgs.push('--', launch.bin, ...launch.args);
      this.child = spawn(nativeBin, nativeArgs, {
        cwd: opts.cwd,
        env: baseEnv,
        stdio: spawnStdio,
        windowsHide: opts.windowsHide !== false,
      });
      if (ownerFd >= 0) {
        const stream = this.child.stdio[ownerFd];
        if (stream && 'write' in stream) {
          this.ownerPipeStream = stream as Writable;
          this.ownerPipeStream.on('error', () => {});
        }
      }
    } else {
      this.backend = 'node-fallback';
      this.child = spawn(launch.bin, launch.args, {
        cwd: opts.cwd,
        env: baseEnv,
        stdio: opts.stdio ?? 'pipe',
        detached: process.platform !== 'win32',
        windowsHide: opts.windowsHide !== false,
        ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    }

    this.pid = this.child.pid;
    // Windows CIM queries can synchronously block the event loop for seconds.
    // Defer that identity probe until teardown, where the async query can yield.
    this.rootIdentity = this.pid && process.platform !== 'win32' ? readProcessIdentity(this.pid) : null;
    if (opts.registerHostShutdown !== false) registerActiveEnvelope(this);

    const sweepOnNaturalExit = opts.sweepOnNaturalExit !== false;
    this.exitPromise = new Promise((resolve) => {
      this.child.once('exit', (code, signal) => {
        if (this.backend === 'leaf-proc-native' && code !== null && signal === null) {
          this.nativeCleanExit = true;
        }
        if (sweepOnNaturalExit && !this.teardownPromise) {
          this.teardownPromise = this.runTeardown('child-exit', this.graceMs, this.drainTimeoutMs);
        } else if (!this.teardownPromise) {
          this.closeOwnerControlChannel();
          unregisterActiveEnvelope(this);
        }
        resolve({ code, signal });
      });
      this.child.once('error', () => {
        if (!this.teardownPromise) {
          this.teardownPromise = this.runTeardown('child-exit', this.graceMs, this.drainTimeoutMs);
        }
        resolve({ code: null, signal: null });
      });
    });
  }

  private closeOwnerControlChannel(): void {
    try {
      if (this.ownerPipeStream && !this.ownerPipeStream.destroyed) {
        this.ownerPipeStream.destroy();
      }
    } catch {
      // Ignore pipe close errors
    }
    try {
      this.ownerPipeServer?.close();
    } catch {
      // Ignore server close errors
    }
    this.ownerPipeServer = null;
  }

  isStopped(): boolean {
    return this.stopped;
  }

  waitForExit(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    return this.exitPromise;
  }

  async waitForTeardown(): Promise<EnvelopeTeardownReport> {
    if (this.teardownPromise) return this.teardownPromise;
    await this.exitPromise;
    if (!this.teardownPromise) {
      this.teardownPromise = this.runTeardown('child-exit', this.graceMs, this.drainTimeoutMs);
    }
    return this.teardownPromise;
  }

  stop(
    opts: { graceMs?: number; drainTimeoutMs?: number; reason?: EnvelopeTeardownReason } = {},
  ): Promise<EnvelopeTeardownReport> {
    if (this.teardownPromise) return this.teardownPromise;
    this.teardownPromise = this.runTeardown(
      opts.reason ?? 'explicit-stop',
      Math.max(25, opts.graceMs ?? this.graceMs),
      Math.max(100, opts.drainTimeoutMs ?? this.drainTimeoutMs),
    );
    return this.teardownPromise;
  }

  syncEmergencyTeardown(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.closeOwnerControlChannel();
    sweepProcessEnvelopeSyncBestEffort(this.id, this.pid, this.pid, this.rootIdentity);
  }

  private async runTeardown(
    reason: EnvelopeTeardownReason,
    graceMs: number,
    drainTimeoutMs: number,
  ): Promise<EnvelopeTeardownReport> {
    const startedAt = Date.now();
    // Never acquire an identity from a PID after exit. It could already
    // belong to another process. The Windows sweep checks for reuse itself.
    const rootIdentity = this.rootIdentity ?? (
      process.platform === 'win32' && reason !== 'child-exit' && this.pid
        ? (await queryWindowsProcesses(undefined, this.pid))?.find((identity) => identity.pid === this.pid) ?? null
        : null
    );
    try {
      if (this.backend === 'leaf-proc-native') {
        if (reason !== 'child-exit') {
          this.pendingControlStop = true;
          let signaledViaChannel = false;
          try {
            if (this.ownerPipeStream && !this.ownerPipeStream.destroyed && !this.ownerPipeStream.writableEnded) {
              this.ownerPipeStream.end('STOP\n');
              signaledViaChannel = true;
            } else if (this.ownerPipeServer) {
              // On Windows, leaf-proc may still be completing its initial Named Pipe connect;
              // pendingControlStop will flush STOP\n as soon as it connects.
              signaledViaChannel = true;
            } else if (this.pid) {
              process.kill(this.pid, 'SIGTERM');
            }
          } catch {
            // Supervisor may have already exited
          }
          const exited = await waitForPromiseWithTimeout(this.exitPromise, graceMs + drainTimeoutMs);
          if (!exited && signaledViaChannel && this.pid) {
            try {
              process.kill(this.pid, 'SIGTERM');
            } catch {
              // Ignore if already exited
            }
            await waitForPromiseWithTimeout(this.exitPromise, 250);
          }
        }
        // `leaf-proc` natively tears down and drains its cgroup/subreaper/JobObject/pgid scope
        // before exiting cleanly; only run the JS fallback sweep if `leaf-proc` itself hung or crashed.
        if (this.nativeCleanExit) {
          return {
            envelopeId: this.id,
            backend: 'leaf-proc-native',
            reason,
            signaledPids: [],
            killedPids: [],
            exemptPids: [],
            skippedRecycledPids: [],
            remainingPids: [],
            durationMs: Date.now() - startedAt,
          };
        }
        const verifyReport = await sweepProcessEnvelopeFallback({
          envelopeId: this.id,
          rootPid: this.pid,
          rootPgid: this.pid,
          rootIdentity,
          reason,
          graceMs: Math.min(graceMs, 250),
          drainTimeoutMs: Math.min(drainTimeoutMs, 1_000),
        });
        return { ...verifyReport, backend: 'leaf-proc-native', durationMs: Date.now() - startedAt };
      }

      return await sweepProcessEnvelopeFallback({
        envelopeId: this.id,
        rootPid: this.pid,
        rootPgid: this.pid,
        rootIdentity,
        reason,
        graceMs,
        drainTimeoutMs,
      });
    } finally {
      this.stopped = true;
      this.closeOwnerControlChannel();
      unregisterActiveEnvelope(this);
    }
  }
}

export function spawnProcessEnvelope(opts: ProcessEnvelopeOptions): ProcessEnvelope {
  return new ProcessEnvelope(opts);
}
