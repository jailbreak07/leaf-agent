// Default local ProcessSpawner & SpawnedProcessHandle reusing @leaf/platform process-tree helpers.
// Provides POSIX detached process-group isolation, Windows ProcessEnvelope (Win32 Job Object /
// descendant sweep) supervision, script CLI sibling-Node ABI PATH pairing, ESRCH-safe termination,
// and orphan process-tree cleanup on natural exit.

import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import {
  LEAF_ENVELOPE_ID_ENV,
  ProcessEnvelope,
  isNativeExecutable,
  isProductionResourcePath,
  isTestRuntime,
  isolateWorkerInstanceEnv,
  listEnvelopeMembers,
  readProcessIdentity,
  registerForegroundGroup,
  resolveInlineForegroundGroupsDir,
  resolveWindowsDirectLaunch,
  signalPidVerified,
  sweepProcessEnvelopeFallback,
  sweepProcessEnvelopeSyncBestEffort,
  withCliRuntimeOnPath,
  withHeadlessPagerEnv,
  type EnvelopeTeardownReason,
  type ProcessEnvelopeOptions,
} from '../../../platform/src/index.ts';
import type {
  ProcessSpawnRequest,
  ProcessSpawner,
  SpawnedProcessHandle,
} from '../contracts/driver.ts';

export { isNativeExecutable, withCliRuntimeOnPath };

export const DEFAULT_KILL_GRACE_MS = 1_500;
const DEFAULT_ORPHAN_SWEEP_GRACE_MS = 500;
const KILL_WAIT_BUFFER_MS = 2_500;
const TRACEPARENT_RE = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/i;

function withTraceparent(env: NodeJS.ProcessEnv, explicit?: unknown): NodeJS.ProcessEnv {
  const raw = typeof explicit === 'string' ? explicit : env.TRACEPARENT ?? env.traceparent;
  if (typeof raw !== 'string' || !TRACEPARENT_RE.test(raw.trim())) return env;
  const next: NodeJS.ProcessEnv = { ...env, TRACEPARENT: raw.trim() };
  delete next.traceparent;
  return next;
}

export interface ProcessEnvelopeLike {
  readonly child: ChildProcess;
  readonly pid: number | undefined;
  readonly backend?: string;
  stop(opts?: { graceMs?: number; drainTimeoutMs?: number; reason?: EnvelopeTeardownReason }): Promise<unknown>;
  waitForTeardown(): Promise<unknown>;
}

export interface LocalProcessSpawnerOptions {
  /** Default grace period (ms) between SIGTERM and SIGKILL in killTree(). */
  readonly defaultGraceMs?: number;
  /** Grace period (ms) for orphan process-group sweep after natural leader exit. */
  readonly orphanSweepGraceMs?: number;
  /** Spawn children in their own POSIX process group (default: true on non-Windows). */
  readonly detached?: boolean;
  /** Hide console windows on Windows (default: true). */
  readonly windowsHide?: boolean;
  /** Platform override for deterministic cross-platform tests (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform;
  /** Optional ProcessEnvelope factory override for tests (used on `win32` for Job Object / orphan-tree supervision). */
  readonly createProcessEnvelope?: (opts: ProcessEnvelopeOptions) => ProcessEnvelopeLike;
  /** Optional explicit `<dataDir>/run/foreground` directory for POSIX detached process-group tracking. */
  readonly foregroundGroupsDir?: string;
  /** Optional custom foreground process-group registrar hook (primarily for tests). */
  readonly registerForegroundGroup?: (pid: number) => (() => void) | null;
}

interface ActivePosixHandleEntry {
  readonly emergencyTeardown: () => void;
}

const activePosixHandles = new Set<ActivePosixHandleEntry>();
let posixHostExitHookInstalled = false;

function onPosixHostExit(): void {
  for (const entry of [...activePosixHandles]) {
    try {
      entry.emergencyTeardown();
    } catch {
      // Best-effort emergency teardown on host process exit
    }
  }
  activePosixHandles.clear();
}

function registerActivePosixHandle(entry: ActivePosixHandleEntry): void {
  activePosixHandles.add(entry);
  if (!posixHostExitHookInstalled) {
    posixHostExitHookInstalled = true;
    process.on('exit', onPosixHostExit);
  }
}

function unregisterActivePosixHandle(entry: ActivePosixHandleEntry): void {
  activePosixHandles.delete(entry);
  if (activePosixHandles.size === 0 && posixHostExitHookInstalled) {
    posixHostExitHookInstalled = false;
    process.off('exit', onPosixHostExit);
  }
}

function createAbortError(reason?: unknown): Error {
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === 'string' && reason.trim()
        ? reason
        : 'Process spawn aborted';
  const err = new Error(message) as Error & { code: string };
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

export function resolveLaunchCommand(
  bin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const pairedEnv = withCliRuntimeOnPath(bin, env, { platform });
  if (platform === 'win32') {
    const direct = resolveWindowsDirectLaunch(bin, args, {
      platform,
      env: pairedEnv,
      allowPs1Fallback: true,
    });
    return { command: direct.bin, args: [...direct.args], env: pairedEnv };
  }
  return { command: bin, args: [...args], env: pairedEnv };
}

export class LocalProcessSpawner implements ProcessSpawner {
  readonly kind = 'local' as const;

  private readonly defaultGraceMs: number;
  private readonly orphanSweepGraceMs: number;
  private readonly detached: boolean;
  private readonly windowsHide: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly createProcessEnvelope: (opts: ProcessEnvelopeOptions) => ProcessEnvelopeLike;
  private readonly foregroundGroupsDir?: string;
  private readonly registerForegroundGroupFn?: (pid: number) => (() => void) | null;

  constructor(opts: LocalProcessSpawnerOptions = {}) {
    this.platform = opts.platform ?? process.platform;
    this.defaultGraceMs = Math.max(50, opts.defaultGraceMs ?? DEFAULT_KILL_GRACE_MS);
    this.orphanSweepGraceMs = Math.max(50, opts.orphanSweepGraceMs ?? DEFAULT_ORPHAN_SWEEP_GRACE_MS);
    this.detached = opts.detached ?? this.platform !== 'win32';
    this.windowsHide = opts.windowsHide ?? true;
    this.createProcessEnvelope =
      opts.createProcessEnvelope ?? ((envOpts: ProcessEnvelopeOptions) => new ProcessEnvelope(envOpts));
    this.foregroundGroupsDir = opts.foregroundGroupsDir?.trim() || undefined;
    this.registerForegroundGroupFn = opts.registerForegroundGroup;
  }

  async spawn(req: ProcessSpawnRequest): Promise<SpawnedProcessHandle> {
    if (req.signal?.aborted) {
      throw createAbortError(req.signal.reason);
    }

    const launch = resolveLaunchCommand(
      req.bin,
      req.args,
      withTraceparent(
        withHeadlessPagerEnv(isolateWorkerInstanceEnv(req.env)),
        (req as ProcessSpawnRequest & { traceparent?: unknown }).traceparent,
      ),
      this.platform,
    );
    return this.spawnPrepared({ ...req, bin: launch.command, args: launch.args, env: launch.env });
  }

  /** Supervise a resolved launch without rewriting a sandbox wrapper's command or environment. */
  async spawnPrepared(req: ProcessSpawnRequest, sandbox?: {
    envelopeId: string;
    privatePidNamespace: boolean;
    hostEnv: NodeJS.ProcessEnv;
  }): Promise<SpawnedProcessHandle> {
    if (req.signal?.aborted) throw createAbortError(req.signal.reason);
    const effectiveCwd = path.resolve(req.cwd);
    const stdio: StdioOptions = req.stdio === 'stdin-ignore' ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'];

    // On Windows, route through ProcessEnvelope so children run inside a Win32 Job Object
    // (`leaf-proc.exe` with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` + `CREATE_SUSPENDED` assign)
    // when available, or identity-verified `LEAF_ENVELOPE_ID` Win32_Process tree teardown on
    // explicit stop, natural/crash exit, and host shutdown (preventing orphaned grandchildren).
    const windowsEnvelope: ProcessEnvelopeLike | null =
      this.platform === 'win32'
        ? this.createProcessEnvelope({
            bin: req.bin,
            args: [...req.args],
            cwd: effectiveCwd,
            env: req.env,
            stdio,
            graceMs: this.defaultGraceMs,
            windowsHide: this.windowsHide,
            sweepOnNaturalExit: true,
            registerHostShutdown: true,
            resolveWindowsShims: false,
          })
        : null;

    // A private PID namespace tears down all descendants when its leader exits.
    const namespaceExit = sandbox?.privatePidNamespace ? new AbortController() : null;
    const posixEnvelopeId = windowsEnvelope ? null : sandbox?.envelopeId ?? `leaf-env-${crypto.randomUUID()}`;
    const child: ChildProcess = windowsEnvelope
      ? windowsEnvelope.child
      : spawn(req.bin, [...req.args], {
          cwd: effectiveCwd,
          env: { ...req.env, [LEAF_ENVELOPE_ID_ENV]: posixEnvelopeId! },
          stdio,
          detached: this.detached,
          windowsHide: this.windowsHide,
        });

    try {
      await new Promise<void>((resolve, reject) => {
        const onSpawn = () => {
          child.off('error', onError);
          resolve();
        };
        const onError = (err: Error) => {
          child.off('spawn', onSpawn);
          reject(err);
        };
        child.once('spawn', onSpawn);
        child.once('error', onError);
      });
    } catch (err) {
      if (windowsEnvelope) {
        await windowsEnvelope.stop({ graceMs: 50, reason: 'explicit-stop' }).catch(() => {});
      }
      throw err;
    }

    const cachedPid = windowsEnvelope?.pid ?? child.pid;
    const cachedPgid = this.detached ? cachedPid : undefined;
    const capturedIdentity = !windowsEnvelope && cachedPid ? readProcessIdentity(cachedPid) : null;
    const defaultGraceMs = this.defaultGraceMs;
    const orphanSweepGraceMs = this.orphanSweepGraceMs;

    let exited = child.exitCode !== null || child.signalCode !== null;
    let orphanSwept = false;
    let orphanSweepPromise: Promise<unknown> | null = null;
    let killInFlight: Promise<void> | null = null;
    let cleanupPromise: Promise<void> | null = null;
    let unregisterForeground: (() => void) | null = null;
    let posixHandleEntry: ActivePosixHandleEntry | null = null;

    const releaseForeground = (): void => {
      if (!unregisterForeground) return;
      const fn = unregisterForeground;
      unregisterForeground = null;
      fn();
    };

    const releasePosixTracking = (): void => {
      releaseForeground();
      if (posixHandleEntry) {
        unregisterActivePosixHandle(posixHandleEntry);
        posixHandleEntry = null;
      }
    };

    if (!windowsEnvelope && !exited && cachedPid !== undefined) {
      if (this.detached) {
        if (this.registerForegroundGroupFn) {
          try {
            unregisterForeground = this.registerForegroundGroupFn(cachedPid);
          } catch (err) {
            sweepProcessEnvelopeSyncBestEffort(posixEnvelopeId!, cachedPid, cachedPgid, capturedIdentity);
            throw err;
          }
        } else if (this.platform === process.platform) {
          const explicitFgDir =
            this.foregroundGroupsDir &&
            !((isTestRuntime(req.env) || isTestRuntime()) && isProductionResourcePath(this.foregroundGroupsDir, 'path'))
              ? this.foregroundGroupsDir
              : undefined;
          if (explicitFgDir) {
            try {
              unregisterForeground = registerForegroundGroup(explicitFgDir, cachedPid, {
                platform: this.platform,
                allowAlreadyExited: true,
              });
            } catch (err) {
              sweepProcessEnvelopeSyncBestEffort(posixEnvelopeId!, cachedPid, cachedPgid, capturedIdentity);
              throw err;
            }
          } else {
            const autoFgDir = resolveInlineForegroundGroupsDir(req.env, {
              platform: this.platform,
              fallbackProcessEnv: sandbox?.hostEnv ?? process.env,
            });
            if (autoFgDir) {
              try {
                unregisterForeground = registerForegroundGroup(autoFgDir, cachedPid, {
                  platform: this.platform,
                  allowAlreadyExited: true,
                });
              } catch {
                // Best-effort when auto-resolved from env (e.g. non-writable mock dataDir)
              }
            }
          }
        }
      }

      if (!namespaceExit && posixEnvelopeId && this.platform === process.platform) {
        posixHandleEntry = {
          emergencyTeardown: () => {
            sweepProcessEnvelopeSyncBestEffort(posixEnvelopeId, cachedPid, cachedPgid, capturedIdentity);
            releaseForeground();
          },
        };
        registerActivePosixHandle(posixHandleEntry);
      }
    }

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    if (exited) resolveExit();

    const sweepOrphansOnce = (graceMs: number): Promise<void> => {
      if (namespaceExit || windowsEnvelope || !posixEnvelopeId) return Promise.resolve();
      if (orphanSweepPromise) return orphanSweepPromise.then(() => {});
      if (orphanSwept) return Promise.resolve();
      orphanSwept = true;
      orphanSweepPromise = sweepProcessEnvelopeFallback({
        envelopeId: posixEnvelopeId,
        rootPid: cachedPid,
        rootPgid: cachedPgid,
        rootIdentity: capturedIdentity,
        graceMs: Math.max(50, graceMs),
        drainTimeoutMs: KILL_WAIT_BUFFER_MS,
        reason: 'child-exit',
      }).catch(() => {});
      return orphanSweepPromise.then(() => {});
    };

    const waitBounded = async (promise: Promise<unknown>, timeoutMs: number): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          promise.catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    let removeAbortListener: (() => void) | null = null;

    const handleNaturalExit = () => {
      exited = true;
      namespaceExit?.abort();
      if (removeAbortListener) {
        removeAbortListener();
        removeAbortListener = null;
      }
      // Attach orphan sweep to `exit` (never `close`, which blocks on inherited pipes).
      if (!killInFlight) {
        void sweepOrphansOnce(orphanSweepGraceMs).finally(releasePosixTracking);
      }
      resolveExit();
    };

    child.once('exit', handleNaturalExit);
    child.once('error', handleNaturalExit);

    const killTree = (graceMs = defaultGraceMs): Promise<void> => {
      const effectiveGrace = Math.max(50, graceMs);
      if (windowsEnvelope) {
        if (killInFlight) return killInFlight;
        killInFlight = (async () => {
          const teardown = exited
            ? windowsEnvelope.waitForTeardown()
            : windowsEnvelope.stop({ graceMs: effectiveGrace, reason: 'explicit-stop' });
          await waitBounded(teardown, effectiveGrace + KILL_WAIT_BUFFER_MS);
        })().finally(() => {
          killInFlight = null;
        });
        return killInFlight;
      }
      if (killInFlight) return killInFlight;
      if (exited) {
        return waitBounded(sweepOrphansOnce(effectiveGrace), effectiveGrace + KILL_WAIT_BUFFER_MS)
          .finally(releasePosixTracking);
      }

      killInFlight = (async () => {
        // Kill descendants while the root is still alive so Node child-process
        // watchers can reap detached grandchildren before the root is stopped.
        // Otherwise a SIGKILLed detached child can remain a zombie under PID 1
        // on hosts whose init does not promptly reap adopted children.
        if (posixEnvelopeId && this.platform !== 'win32') {
          const members = listEnvelopeMembers({
            envelopeId: posixEnvelopeId,
            rootPid: cachedPid,
            rootPgid: cachedPgid,
            rootIdentity: capturedIdentity,
            platform: this.platform,
          });
          const byPid = new Map(members.targets.map((member) => [member.pid, member]));
          const depth = (member: typeof members.targets[number]): number => {
            let current = member.ppid;
            let result = 0;
            const seen = new Set<number>();
            while (current !== undefined && byPid.has(current) && !seen.has(current)) {
              seen.add(current);
              result += 1;
              current = byPid.get(current)?.ppid;
            }
            return result;
          };
          const descendants = members.targets
            .filter((member) => member.pid !== cachedPid)
            .sort((left, right) => depth(right) - depth(left));
          for (const member of descendants) {
            signalPidVerified(member, 'SIGKILL', { readIdentity: (pid) => readProcessIdentity(pid, { platform: this.platform }) });
          }
          if (descendants.length > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, 25));
          }
        }
        const sweepPromise = posixEnvelopeId
          ? sweepProcessEnvelopeFallback({
              envelopeId: posixEnvelopeId,
              rootPid: cachedPid,
              rootPgid: cachedPgid,
              rootIdentity: capturedIdentity,
              graceMs: effectiveGrace,
              drainTimeoutMs: KILL_WAIT_BUFFER_MS,
              reason: 'explicit-stop',
              signal: namespaceExit?.signal,
            }).catch(() => {})
          : Promise.resolve();
        orphanSwept = true;
        orphanSweepPromise = sweepPromise;

        await waitBounded(
          Promise.all([exitPromise, sweepPromise]),
          effectiveGrace + KILL_WAIT_BUFFER_MS + 500,
        );
      })().finally(() => {
        killInFlight = null;
        releasePosixTracking();
      });

      return killInFlight;
    };

    const cleanup = (): Promise<void> => {
      if (cleanupPromise) return cleanupPromise;
      cleanupPromise = (async () => {
        if (removeAbortListener) {
          removeAbortListener();
          removeAbortListener = null;
        }
        if (killInFlight) return killInFlight;
        if (windowsEnvelope) {
          if (!exited) {
            await killTree(defaultGraceMs);
          } else {
            await waitBounded(windowsEnvelope.waitForTeardown(), orphanSweepGraceMs + KILL_WAIT_BUFFER_MS);
          }
          return;
        }
        try {
          if (!exited) {
            await killTree(defaultGraceMs);
          } else {
            await waitBounded(sweepOrphansOnce(orphanSweepGraceMs), orphanSweepGraceMs + KILL_WAIT_BUFFER_MS);
          }
        } finally {
          releasePosixTracking();
        }
      })();
      return cleanupPromise;
    };

    if (req.signal?.aborted) {
      await cleanup();
      throw createAbortError(req.signal.reason);
    }

    if (req.signal) {
      const onAbort = () => {
        void killTree(defaultGraceMs);
      };
      req.signal.addEventListener('abort', onAbort, { once: true });
      removeAbortListener = () => req.signal?.removeEventListener('abort', onAbort);
    }

    const handle: SpawnedProcessHandle = {
      child,
      pid: cachedPid,
      effectiveCwd,
      killTree,
      cleanup,
    };

    if (req.onSpawn && cachedPid !== undefined) {
      try {
        await req.onSpawn(cachedPid);
      } catch (err) {
        await cleanup();
        throw err;
      }
      if (req.signal?.aborted) {
        await cleanup();
        throw createAbortError(req.signal.reason);
      }
    }

    return handle;
  }
}

export function createLocalProcessSpawner(
  opts?: LocalProcessSpawnerOptions,
): LocalProcessSpawner {
  return new LocalProcessSpawner(opts);
}

export const DEFAULT_LOCAL_SPAWNER = new LocalProcessSpawner();
