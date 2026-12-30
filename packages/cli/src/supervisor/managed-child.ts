import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import {
  killProcessGroupBestEffort,
  reapProcessTree,
  sendGracefulShutdown,
  RotatingLog,
  serviceLogName,
} from '../../../platform/src/index.ts';
import { resolveHealthzProbeUrl } from '../local-runtime-state.ts';

export interface ManagedChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

export interface ManagedChild {
  name: string;
  role: 'kernel' | 'runner' | 'gateway';
  child: ChildProcess;
  pid: number;
  detached: boolean;
  exited: boolean;
  exitPromise: Promise<ManagedChildExit>;
  appendOutput?: (stream: 'stdout' | 'stderr', line: string) => void;
}

export function spawnManaged(
  name: string,
  role: ManagedChild['role'],
  entryScript: string,
  env: NodeJS.ProcessEnv,
  opts: { execPath?: string; args?: string[]; detached?: boolean } = {},
): ManagedChild {
  const execPath = opts.execPath ?? process.execPath;
  const args = opts.args ?? [entryScript];
  const detached = opts.detached ?? process.platform !== 'win32';
  const child = spawn(execPath, args, {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached,
    windowsHide: true,
  });

  let exited = false;
  let errRl: readline.Interface | null = null;
  let resolveExit!: (exit: ManagedChildExit) => void;
  const exitPromise = new Promise<ManagedChildExit>((resolve) => {
    resolveExit = resolve;
  });

  const settleExit = (exit: ManagedChildExit): void => {
    if (exited) return;
    exited = true;
    errRl?.close();
    resolveExit(exit);
  };

  child.once('exit', (code, signal) => {
    settleExit({ code, signal });
  });
  child.once('error', (error) => {
    settleExit({ code: null, signal: null, error });
  });

  if (!child.pid) {
    throw new Error(`Failed to spawn ${name} (${entryScript})`);
  }

  const managed: ManagedChild = {
    name,
    role,
    child,
    pid: child.pid,
    detached,
    get exited() {
      return exited;
    },
    set exited(v: boolean) {
      exited = v;
    },
    exitPromise,
  };
  const dataDir = env.LEAF_DATA_DIR?.trim();
  const serviceLog = dataDir ? new RotatingLog(path.join(dataDir, 'logs', `${serviceLogName(name)}.log`)) : null;
  managed.appendOutput = (stream, line) => {
    serviceLog?.append(`${new Date().toISOString()} ${stream} ${line}\n`);
  };

  if (child.stderr) {
    errRl = readline.createInterface({ input: child.stderr });
    errRl.on('line', (line) => {
      if (line.trim()) {
        managed.appendOutput?.('stderr', line);
        process.stderr.write(
          `${JSON.stringify({
            event: 'child.stderr',
            ts: Date.now(),
            child: name,
            pid: managed.pid,
            line,
          })}\n`,
        );
      }
    });
  }

  return managed;
}

export function waitForJsonEvent<T extends Record<string, unknown>>(
  managed: ManagedChild,
  expectedEvent: string,
  timeoutMs: number,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (!managed.child.stdout) {
      reject(new Error(`${managed.name} stdout is not piped`));
      return;
    }

    let settled = false;
    const rl = readline.createInterface({ input: managed.child.stdout });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rl.close();
      reject(new Error(`Timed out waiting ${timeoutMs}ms for ${managed.name} event "${expectedEvent}"`));
    }, timeoutMs);

    const onLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      managed.appendOutput?.('stdout', trimmed);
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (parsed.event === expectedEvent) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(parsed as T);
        }
      } catch {
        // Ignore non-JSON log lines during boot
      }
    };

    rl.on('line', onLine);

    managed.exitPromise.then(({ code, signal }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      reject(
        new Error(
          `${managed.name} exited prematurely before "${expectedEvent}" (code=${code}, signal=${signal})`,
        ),
      );
    });
  });
}

export async function waitForHealthz(
  gatewayUrl: string,
  timeoutMs: number,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const healthUrl = resolveHealthzProbeUrl(gatewayUrl);
  let lastError = 'unknown';

  while (Date.now() < deadline) {
    try {
      const res = await fetchFn(healthUrl, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const body = (await res.json()) as { ok?: boolean };
        if (body.ok) return;
        lastError = `healthz returned ok=${String(body.ok)}`;
      } else {
        lastError = `HTTP ${res.status}`;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 40));
  }

  throw new Error(`Gateway /healthz did not become ready within ${timeoutMs}ms (${lastError})`);
}

/** Returns true if the supervisor escalated to SIGKILL. */
export async function stopChild(managed: ManagedChild, timeoutMs: number): Promise<boolean> {
  if (managed.exited) return false;

  sendGracefulShutdown(managed.child, 'supervisor_shutdown');

  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const exitedGracefully = await Promise.race([
    managed.exitPromise.then(() => true),
    new Promise<boolean>((resolve) => {
      graceTimer = setTimeout(() => resolve(false), timeoutMs);
      graceTimer.unref?.();
    }),
  ]).finally(() => {
    if (graceTimer !== undefined) clearTimeout(graceTimer);
  });

  if (!exitedGracefully && !managed.exited) {
    if (process.platform === 'win32') {
      reapProcessTree(managed.pid, { graceMs: 50, detached: managed.detached });
      try {
        managed.child.kill('SIGKILL');
      } catch {
        // Already dead
      }
    } else {
      const signaled = killProcessGroupBestEffort(managed.pid, 'SIGKILL', managed.detached);
      if (!signaled) {
        try {
          managed.child.kill('SIGKILL');
        } catch {
          // Already dead
        }
      }
    }
    let killWaitTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      managed.exitPromise,
      new Promise<void>((resolve) => {
        killWaitTimer = setTimeout(resolve, 2_000);
        killWaitTimer.unref?.();
      }),
    ]).finally(() => {
      if (killWaitTimer !== undefined) clearTimeout(killWaitTimer);
    });
    return true;
  }
  return false;
}
