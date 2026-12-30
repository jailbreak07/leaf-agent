import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isProcessAlive,
  readProcessIdentity,
  sweepStaleLauncherControlDirs,
  withFileLock,
} from '../../../platform/src/index.ts';
import { listenForLocalShutdown } from '../local-shutdown.ts';
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  probeGatewayHealthz,
  probeKernelSocket,
} from './probes.ts';
import {
  isLeafRuntimeCommandLine,
  ownerAlive,
  reapOrphans,
  verifyLeafRuntimeProcess,
} from './process-verify.ts';
import {
  readLocalInlineRuntimeState,
  resolveLocalInlineRuntimeStatePath,
} from './state-file.ts';

const runtimePrefix = `.leaf-runtime-${process.getuid?.() ?? 'user'}-`;
export const tempLock = (root: string): string => path.join(root, `${runtimePrefix}cleanup.lock`);

export function createStartupAbortedError(reason?: unknown): Error {
  const sig = typeof reason === 'string' && reason.trim() ? reason.trim() : 'SIGTERM';
  return Object.assign(new Error(`Leaf startup interrupted (${sig})`), {
    code: 'LEAF_STARTUP_ABORTED',
    signal: sig,
  });
}

function readMarkerStartTime(markerDir: string): string | null {
  try {
    const ownerPath = path.join(markerDir, 'owner');
    const st = fs.lstatSync(ownerPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 256) return null;
    const trimmed = fs.readFileSync(ownerPath, 'utf8').trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

function isLiveRuntimeTempMarker(root: string, name: string): boolean {
  if (!name.startsWith(runtimePrefix)) return false;
  const pid = Number(name.slice(runtimePrefix.length).split('-')[0]);
  if (!Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid)) return false;
  const expectedStartTime = readMarkerStartTime(path.join(root, name));
  if (expectedStartTime) {
    const identity = readProcessIdentity(pid);
    return identity !== null && identity.startTime === expectedStartTime;
  }
  if (process.platform === 'linux' && pid !== process.pid) {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0$/, '');
      if (raw) return isLeafRuntimeCommandLine(raw, `/proc/${pid}/cwd`);
    } catch {
      try {
        if (typeof process.geteuid === 'function' && fs.statSync(`/proc/${pid}`).uid !== process.geteuid()) {
          return false;
        }
      } catch {
        return false;
      }
    }
  }
  return true;
}

export function sharedTempInUse(root: string): boolean {
  try {
    return fs.readdirSync(root).some(name => isLiveRuntimeTempMarker(root, name));
  } catch {
    return true;
  }
}

// A data directory owns one runtime record, even when two databases have distinct sockets.
// Hold its lock through publication so simultaneous starts cannot both pass the check.
export async function withLocalRuntimeStartup<T extends { exited?: Promise<unknown>; stop(reason: string): Promise<void> }>(
  dataDir: string,
  env: NodeJS.ProcessEnv,
  start: (shutdownToken?: string) => Promise<T>,
  opts: { signal?: AbortSignal } = {},
): Promise<T> {
  if (opts.signal?.aborted) throw createStartupAbortedError(opts.signal.reason);
  const runDir = path.dirname(resolveLocalInlineRuntimeStatePath(dataDir));
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  return withFileLock(path.join(runDir, 'startup.lock'), async () => {
    if (opts.signal?.aborted) throw createStartupAbortedError(opts.signal.reason);
    const current = readLocalInlineRuntimeState(dataDir);
    if (current && ownerAlive(current) && (
      (await verifyLeafRuntimeProcess(current.pid)).verified ||
      await probeGatewayHealthz(current.gatewayUrl, DEFAULT_PROBE_TIMEOUT_MS) ||
      await probeKernelSocket(current.socketPath, DEFAULT_PROBE_TIMEOUT_MS)
    )) {
      throw new Error(
        `Leaf is already running in ${dataDir} (PID ${current.pid}, ${current.gatewayUrl}, state DB ${current.stateDbPath}). Stop it before starting another instance.`,
      );
    }

    if (current && !ownerAlive(current)) await reapOrphans(current);
    if (opts.signal?.aborted) throw createStartupAbortedError(opts.signal.reason);

    // Register before starting workers. Other data directories sharing this temp root
    // cannot be discovered by looking at the uninstaller's runtime record.
    const root = path.resolve(env.TMPDIR?.trim() || os.tmpdir());
    const marker = await withFileLock(tempLock(root), () => {
      const dir = fs.mkdtempSync(path.join(root, `${runtimePrefix}${process.pid}-`));
      const startTime = readProcessIdentity(process.pid)?.startTime;
      if (startTime) {
        fs.writeFileSync(path.join(dir, 'owner'), `${startTime}\n`, { encoding: 'utf8', mode: 0o600 });
      }
      return dir;
    });
    let control: Awaited<ReturnType<typeof listenForLocalShutdown>> | undefined;
    let sweepTimer: NodeJS.Timeout | undefined;
    const cleanup = async () => {
      clearInterval(sweepTimer);
      try { fs.rmSync(marker, { recursive: true, force: true }); } catch { /* temp root already removed */ }
      await control?.close();
    };
    try {
      if (process.platform === 'win32') control = await listenForLocalShutdown(dataDir);
      const stack = await start(control?.token);
      if (opts.signal?.aborted) {
        await stack.stop(typeof opts.signal.reason === 'string' ? opts.signal.reason : 'SIGTERM').catch(() => {});
        throw createStartupAbortedError(opts.signal.reason);
      }
      // Multi-process startup publishes its PID before all children are ready.
      // Queue an early stop until boot completes so no child starts during drain.
      void control?.requested.then(() => stack.stop('leaf_stop'));
      // Both inline and multi-process stacks can restart without launching
      // another OAR session. Keep maintenance off the ready path.
      const sweep = () => { void sweepStaleLauncherControlDirs(root); };
      sweep();
      sweepTimer = setInterval(sweep, 15 * 60 * 1000);
      sweepTimer.unref();
      void stack.exited?.then(cleanup, cleanup);
      return stack;
    } catch (error) {
      await cleanup();
      throw error;
    }
  });
}
