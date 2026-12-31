// ProcessEnvelope child-process execution runtime for `@botiverse/oar`:
// OAR sandbox path canonicalization, OS sandbox command synthesis, ACP NDJSON stdio bridge,
// parent-liveness watchdog, and bounded teardown. Zero top-level await.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  applyHeadlessPagerEnvInPlace,
  hasOarRpcPipe,
  ProcessEnvelope,
  readProcessIdentity,
  redactSecrets,
  writeAtomicPrivateFileSync,
  type ProcessEnvelopeOptions,
} from '../../../../platform/src/index.ts';
import {
  buildStandaloneBwrapCommand,
  buildStandaloneReadOnlySeatbeltProfile,
  extractOarRpcDirectoryPaths,
  extractOarTempFilePaths,
  filterAcpInboundLine,
  filterAcpOutboundLine,
  injectRoBindsIntoExistingBwrap,
  injectRwBindsIntoExistingBwrap,
  wireLineSplitter,
  type AcpSandboxFilterSpec,
  type EnvelopeLaunchSpec,
  type StandaloneReadOnlySeatbeltOptions,
} from '../sandbox-policy.ts';
import {
  LEAF_OAR_ENVELOPE_SPEC_ENV,
  LEAF_OAR_LAUNCHER_PATH_ENV,
  LEAF_OAR_NODE_BIN_ENV,
  writeMetaAtomic,
} from './control-dir.ts';

const PARENT_POLL_INTERVAL_MS = 500;
const STDOUT_DRAIN_TIMEOUT_MS = 500;

function signalExitCode(signal: NodeJS.Signals | null): number {
  if (!signal) return 1;
  const sigNum = os.constants.signals[signal];
  return typeof sigNum === 'number' ? 128 + sigNum : 143;
}

function isParentDead(initialPpid: number): boolean {
  if (process.ppid !== initialPpid) return true;
  if (process.platform !== 'win32' && process.ppid <= 1) return true;
  if (initialPpid > 1) {
    try {
      process.kill(initialPpid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') return true;
    }
  }
  return false;
}

export function writeLauncherError(error: unknown): void {
  const message = redactSecrets(error instanceof Error ? error.message : String(error));
  fs.writeSync(2, `[leaf-oar-envelope-launcher] ${message.replace(/\s+/g, ' ').slice(0, 320)}\n`);
}

// A sandbox tmpfs may hide the host TMPDIR alias. Use the same physical paths
// for mounts, argv and the child environment in both launcher entry points.
export function prepareOarSandboxPaths(
  forwardedArgs: readonly string[],
  childEnv: NodeJS.ProcessEnv,
  hostTmpDir?: string,
) {
  const extraOarRoFiles = extractOarTempFilePaths(forwardedArgs, childEnv, hostTmpDir, Boolean(hostTmpDir));
  const extraOarRpcDirectories = extractOarRpcDirectoryPaths(childEnv, hostTmpDir, Boolean(hostTmpDir));
  const managedFiles = new Set(extraOarRoFiles);
  const rawRpcDir = childEnv.OAR_PI_RPC_DIRECTORY?.trim();
  const rpcDir = extraOarRpcDirectories[0];
  if (rpcDir) childEnv.OAR_PI_RPC_DIRECTORY = rpcDir;
  const sandboxForwardedArgs = forwardedArgs.map((arg) => {
    // Pi writes effective-append.txt only after the extension loads.
    if (rawRpcDir && rpcDir && path.dirname(arg) === rawRpcDir) {
      const file = path.basename(arg);
      if (file === 'extension.mjs' || file === 'system.txt' || file === 'effective-append.txt') {
        return path.join(rpcDir, file);
      }
    }
    if (managedFiles.size === 0) return arg;
    const equal = arg.indexOf('=');
    const prefix = equal > 0 ? arg.slice(0, equal + 1) : '';
    const rawPath = equal > 0 ? arg.slice(equal + 1) : arg;
    if (!path.isAbsolute(rawPath)) return arg;
    try {
      const realPath = fs.realpathSync.native(rawPath);
      return managedFiles.has(realPath) ? `${prefix}${realPath}` : arg;
    } catch {
      return arg;
    }
  });
  return { sandboxForwardedArgs, extraOarRoFiles, extraOarRpcDirectories };
}

function buildEffectiveSpawnCommand(
  spec: EnvelopeLaunchSpec,
  sandboxForwardedArgs: readonly string[],
  extraOarRoFiles: readonly string[],
  extraOarRpcDirectories: readonly string[],
  childEnv: NodeJS.ProcessEnv,
): { readonly bin: string; readonly args: readonly string[] } {
  if (spec.bwrapReadOnly) {
    return buildStandaloneBwrapCommand(spec, sandboxForwardedArgs, extraOarRoFiles, childEnv, extraOarRpcDirectories);
  }
  if (spec.seatbeltReadOnly) {
    let effectiveProfilePath = spec.seatbeltReadOnly.profilePath;
    if ((extraOarRoFiles.length > 0 || extraOarRpcDirectories.length > 0) && spec.seatbeltReadOnly.options) {
      const mergedOptions: StandaloneReadOnlySeatbeltOptions = {
        ...spec.seatbeltReadOnly.options,
        readOnlyPaths: [
          ...(spec.seatbeltReadOnly.options.readOnlyPaths ?? []),
          ...extraOarRoFiles,
        ],
        env: childEnv,
      };
      const updatedProfile = buildStandaloneReadOnlySeatbeltProfile(
        [...(spec.seatbeltReadOnly.writablePaths ?? []), ...extraOarRpcDirectories],
        mergedOptions,
      );
      effectiveProfilePath = path.join(path.dirname(spec.seatbeltReadOnly.profilePath), 'readonly-exec.sb');
      writeAtomicPrivateFileSync(effectiveProfilePath, updatedProfile, {
        mode: 0o600,
        dirMode: 0o700,
        ensureDir: true,
        fsyncParentDir: true,
      });
    }
    return {
      bin: spec.seatbeltReadOnly.sandboxExecBin,
      args: ['-f', effectiveProfilePath, '--', spec.targetBin, ...spec.prefixArgs, ...sandboxForwardedArgs],
    };
  }
  const rwArgs = injectRwBindsIntoExistingBwrap(
    spec.targetBin,
    [...spec.prefixArgs, ...sandboxForwardedArgs],
    extraOarRpcDirectories,
  );
  return {
    bin: spec.targetBin,
    args: injectRoBindsIntoExistingBwrap(spec.targetBin, rwArgs, extraOarRoFiles),
  };
}

function wireAcpStdioBridge(
  filter: AcpSandboxFilterSpec,
  childStdin: Writable,
  childStdout: Readable,
  onHostPipeBroken: () => void,
): Promise<void> {
  childStdin.on('error', () => {});
  // ACP children use freshly-created pipes, so touching the launcher's host
  // streams cannot alter the child's descriptors. The non-ACP branch below
  // deliberately does not touch process.stdout because its child inherits
  // the same open file description for fd 1.
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED') {
      onHostPipeBroken();
    }
  });

  wireLineSplitter(
    process.stdin,
    (line) => {
      if (!childStdin.destroyed && !childStdin.writableEnded) {
        childStdin.write(`${filterAcpOutboundLine(line, filter)}\n`);
      }
    },
    () => {
      if (!childStdin.destroyed && !childStdin.writableEnded) {
        childStdin.end();
      }
    },
  );

  return new Promise<void>((resolve) => {
    wireLineSplitter(
      childStdout,
      (line) => {
        const outcome = filterAcpInboundLine(line, filter);
        if ('interceptedReply' in outcome) {
          if (!childStdin.destroyed && !childStdin.writableEnded) {
            childStdin.write(`${outcome.interceptedReply}\n`);
          }
        } else if (!process.stdout.destroyed && !process.stdout.writableEnded) {
          process.stdout.write(`${outcome.forwardLine}\n`);
        }
      },
      () => resolve(),
    );
  });
}

async function drainBoundedChildStdout(childStdout: Readable | null, stdoutDone: Promise<void>): Promise<void> {
  if (!childStdout) {
    await stdoutDone;
    return;
  }
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      stdoutDone,
      new Promise<void>((resolve) => {
        drainTimer = setTimeout(() => {
          try {
            childStdout.destroy();
          } catch {
            // Ignore destroy errors
          }
          resolve();
        }, STDOUT_DRAIN_TIMEOUT_MS);
        drainTimer.unref?.();
      }),
    ]);
  } finally {
    if (drainTimer) clearTimeout(drainTimer);
  }
}

export async function runLauncher(): Promise<void> {
  const initialPpid = process.ppid;
  const specPath = process.env[LEAF_OAR_ENVELOPE_SPEC_ENV]?.trim();
  if (!specPath) {
    process.stderr.write(`[leaf-oar-envelope-launcher] Missing ${LEAF_OAR_ENVELOPE_SPEC_ENV}\n`);
    process.exit(126);
  }

  let spec: EnvelopeLaunchSpec;
  try {
    spec = JSON.parse(fs.readFileSync(specPath, 'utf8')) as EnvelopeLaunchSpec;
  } catch (err) {
    process.stderr.write(
      `[leaf-oar-envelope-launcher] Failed to read launch spec: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(126);
  }

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv[LEAF_OAR_ENVELOPE_SPEC_ENV];
  delete childEnv[LEAF_OAR_NODE_BIN_ENV];
  delete childEnv[LEAF_OAR_LAUNCHER_PATH_ENV];
  applyHeadlessPagerEnvInPlace(childEnv);

  // OAR inserts this flag after the host supplies its session options. Without
  // an OS sandbox, agy must ask ACP for approval so the filter can cancel it.
  const forwardedArgs = spec.acpFilter?.stripAgyPermissionBypass
    ? process.argv.slice(2).filter((arg) => arg.split('=', 1)[0] !== '--dangerously-skip-permissions')
    : process.argv.slice(2);
  const { sandboxForwardedArgs, extraOarRoFiles, extraOarRpcDirectories } =
    prepareOarSandboxPaths(forwardedArgs, childEnv, spec.hostTmpDir);

  const { bin: spawnBin, args: spawnArgs } = buildEffectiveSpawnCommand(
    spec,
    sandboxForwardedArgs,
    extraOarRoFiles,
    extraOarRpcDirectories,
    childEnv,
  );

  const extraFd3 = hasOarRpcPipe(process.env);
  const relayPiStdin = extraFd3 && spec.relayPiStdin;
  const useAcpFilter = Boolean(
    spec.acpFilter && (spec.acpFilter.disableHostTerminal || spec.acpFilter.cancelPermissions),
  );
  const stdio: ProcessEnvelopeOptions['stdio'] = useAcpFilter
    ? (extraFd3 ? ['pipe', 'pipe', 'inherit', 3] : ['pipe', 'pipe', 'inherit'])
    : (extraFd3 ? [relayPiStdin ? 'pipe' : 'inherit', 'inherit', 'inherit', 3] : 'inherit');

  const envelope = new ProcessEnvelope({
    bin: spawnBin,
    args: spawnArgs,
    cwd: spec.cwd ?? process.cwd(),
    env: childEnv,
    stdio,
    graceMs: spec.graceMs ?? 1_500,
    sweepOnNaturalExit: true,
    registerHostShutdown: false,
  });

  // Asynchronous spawn failures (ENOENT/EACCES) have no child stderr.
  // ProcessEnvelope still settles and tears down the process tree.
  envelope.child.once('error', (err) => {
    if (!envelope.pid) writeLauncherError(err);
  });

  if (spec.metaPath) {
    const launcherIdentity = readProcessIdentity(process.pid);
    writeMetaAtomic(spec.metaPath, {
      pid: envelope.pid ?? null,
      startTime: envelope.rootIdentity?.startTime ?? null,
      launcherPid: process.pid,
      launcherStartTime: launcherIdentity?.startTime ?? null,
      envelopeId: envelope.id,
      args: forwardedArgs,
      spawnedBin: spawnBin,
      spawnedArgs: spawnArgs,
    });
  }

  let stopping = false;
  const triggerStop = (reason: 'explicit-stop' | 'host-shutdown'): void => {
    if (stopping) return;
    stopping = true;
    void envelope.stop({ reason });
  };

  let stdoutDone: Promise<void> = Promise.resolve();
  const childStdout = useAcpFilter ? envelope.child.stdout : null;
  if (useAcpFilter && spec.acpFilter && envelope.child.stdin && childStdout) {
    stdoutDone = wireAcpStdioBridge(spec.acpFilter, envelope.child.stdin, childStdout, () => {
      triggerStop('host-shutdown');
    });
  }

  const onStopSignal = (): void => triggerStop('explicit-stop');
  process.on('SIGTERM', onStopSignal);
  process.on('SIGINT', onStopSignal);
  process.on('SIGHUP', onStopSignal);

  // OAR keeps its stdin open during process discovery. Relay only the
  // controlled Pi RPC input so the host can deliver EOF independently.
  const piInput = relayPiStdin && !useAcpFilter ? envelope.child.stdin : null;
  const endPiInput = () => {
    if (piInput && !piInput.writableEnded && fs.existsSync(specPath + '.eof')) {
      process.stdin.unpipe(piInput);
      // Release the Windows pipe handle as soon as pending RPC writes flush.
      piInput.end(() => piInput.destroy());
    }
  };
  if (piInput) {
    piInput.on('error', () => {});
    process.stdin.pipe(piInput);
    try {
      fs.watch(path.dirname(specPath), { persistent: false }, endPiInput).on('error', () => {});
    } catch {
      // The parent watchdog also checks the marker if notifications are unavailable.
    }
    endPiInput();
  }
  const parentWatchTimer = setInterval(() => {
    endPiInput();
    if (isParentDead(initialPpid)) {
      triggerStop('host-shutdown');
    }
  }, PARENT_POLL_INTERVAL_MS);
  parentWatchTimer.unref();

  if (isParentDead(initialPpid)) {
    triggerStop('host-shutdown');
  }

  const { code, signal } = await envelope.waitForExit();
  // Run ProcessEnvelope teardown BEFORE awaiting stdout drain so lingering grandchildren
  // holding the stdout pipe open are reaped first and never deadlock launcher exit.
  await envelope.waitForTeardown();
  await drainBoundedChildStdout(childStdout, stdoutDone);

  clearInterval(parentWatchTimer);
  process.off('SIGTERM', onStopSignal);
  process.off('SIGINT', onStopSignal);
  process.off('SIGHUP', onStopSignal);

  const exitCode = code !== null ? code : signalExitCode(signal);
  process.exit(exitCode);
}
