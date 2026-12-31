import { channel } from 'node:diagnostics_channel';
import fs from 'node:fs';
import path from 'node:path';
import type { GatewayServer } from '../../../gateway/src/index.ts';
import {
  startKernel,
  type RunningKernel,
} from '../../../kernel/src/index.ts';
import { hydrateProcessEnvIfNeeded } from '../../../node/src/index.ts';
import {
  applyGlobalFetchProxyFromEnv,
  isWindowsNamedPipe,
  provisionInstanceHmacSecrets,
  readEnvVar,
  readProcessIdentity,
  redactSecrets,
  removeKernelIpcAuthTokenFile,
  RotatingLog,
  writeKernelIpcAuthTokenFile,
  type ApplyGlobalFetchProxyResult,
  type DiscoveredHarness,
} from '../../../platform/src/index.ts';
import { errorMessage } from '../cli-output.ts';
import {
  buildKernelReadyInfo,
  ensureLeafDataPermissions,
  resolveStackKernelAuthToken,
  type LeafUpConfig,
} from '../config.ts';
import { InProcessKernelBridge } from '../in-process-bridge.ts';
import {
  createStartupAbortedError,
  removeLocalInlineRuntimeState,
  withLocalRuntimeStartup,
  writeLocalInlineRuntimeState,
} from '../local-runtime-state.ts';
import type { RunningRunnerLoop } from '../runner-daemon.ts';
import type { StackExitInfo } from '../supervisor.ts';
import {
  DEFAULT_INLINE_DISCOVERY_DELAY_MS,
  runStaggeredInlineDiscovery,
  waitAbortableDelay,
} from './discovery.ts';
import {
  createInlineDispatchGate,
  type InlineDispatchGate,
} from './dispatch-gate.ts';
import { buildLocalInlineEnv } from './env.ts';
import { startGatewayWithPortProbe } from './gateway-port.ts';
import {
  launchInlineRunner,
  recycleInlineRuntimeSlot,
} from './runner-launcher.ts';
import {
  hasConfiguredExecutionBackend,
  readDesktopHoldReason,
} from './settings-and-backend.ts';
import { materializeDesktopBundledSkillsDir } from './skills-sync.ts';
import type {
  InlineStack,
  InlineStartupHooks,
  InlineWorktreeGcHandle,
  LocalInlineReadyInfo,
} from './types.ts';
import { maybeMountInlineWorktreeGc } from './worktree-gc.ts';

export async function startLocalInlineStack(
  config: LeafUpConfig,
  baseEnv: NodeJS.ProcessEnv,
  explicitPort: boolean,
  hooks: InlineStartupHooks = {},
): Promise<InlineStack> {
  const startup = Promise.withResolvers<void>();
  const start = (shutdownToken?: string) => bootStack(config, baseEnv, explicitPort, hooks, startup.promise, shutdownToken);
  const stack = await withLocalRuntimeStartup(
    config.dataDir,
    baseEnv,
    start,
    hooks.signal ? { signal: hooks.signal } : undefined,
  );
  // Wait for asynchronous lock cleanup too, so the caller can publish leaf.ready first.
  setImmediate(startup.resolve);
  return stack;
}

async function bootStack(
  config: LeafUpConfig,
  baseEnv: NodeJS.ProcessEnv,
  explicitPort: boolean,
  hooks: InlineStartupHooks,
  startup: Promise<void>,
  shutdownToken?: string,
): Promise<InlineStack> {
  if (hooks.signal?.aborted) throw createStartupAbortedError(hooks.signal.reason);
  const bootStartMs = hooks.bootStartMs ?? performance.now();
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(config.stateDbPath), { recursive: true });
  ensureLeafDataPermissions(config);
  fs.mkdirSync(config.tracesDir, { recursive: true });
  if (!isWindowsNamedPipe(config.socketPath)) {
    fs.mkdirSync(path.dirname(config.socketPath), { recursive: true });
  }

  const warnings: string[] = [];
  const inlineLog = config.dataDir
    ? new RotatingLog(path.join(config.dataDir, 'logs', 'inline.log'), { maxBytes: 5 * 1024 * 1024, backups: 3 })
    : null;
  const writeInlineLog = (event: string, message: string): void => {
    inlineLog?.append(`${JSON.stringify({ ts: new Date().toISOString(), event, message: redactSecrets(message) })}\n`);
  };
  writeInlineLog('lifecycle', 'inline runtime starting');
  let readyPublished = false;
  const warn = (message: string) => {
    warnings.push(message);
    writeInlineLog('warning', message);
    if (readyPublished) process.stderr.write(`leaf up warning: ${message}\n`);
  };
  // Kernel and Gateway retain this object. Rebuild PATH from the original environment
  // after hydration so shell directories still outrank runtime fallbacks.
  const hydrateBaseEnv = baseEnv === process.env ? { ...baseEnv } : baseEnv;
  const { materializedSkillsDir, bundledSourceSkillsDir } = materializeDesktopBundledSkillsDir(
    config.dataDir,
    baseEnv,
  );
  const inlineEnv = buildLocalInlineEnv(config, baseEnv, {
    materializedSkillsDir,
    bundledSourceSkillsDir,
  });
  const provisionedSecrets = provisionInstanceHmacSecrets(config.dataDir, inlineEnv);
  const hasExplicitKernelAuthToken = Boolean(readEnvVar(inlineEnv, 'LEAF_KERNEL_AUTH_TOKEN')?.trim());
  const kernelAuthToken = resolveStackKernelAuthToken(config, inlineEnv);
  let kernelAuthTokenWritten = false;
  Object.assign(inlineEnv, provisionedSecrets);
  if (kernelAuthToken) {
    inlineEnv.LEAF_KERNEL_AUTH_TOKEN = kernelAuthToken;
    if (!hasExplicitKernelAuthToken) {
      writeKernelIpcAuthTokenFile(config.dataDir, kernelAuthToken);
      kernelAuthTokenWritten = true;
    }
  }
  let boundGatewayPort: number | null = null;
  const applyFetchProxy = hooks.applyFetchProxy ?? applyGlobalFetchProxyFromEnv;
  await applyFetchProxy(inlineEnv, { syncProcessEnv: baseEnv === process.env });
  const hydrate = hooks.hydrate ?? (baseEnv === process.env ? hydrateProcessEnvIfNeeded : undefined);
  // Loading the login-shell provider can synchronously evaluate its dependency tree.
  // Keep the same barrier for the runner, onboarding and discovery, but open it after startup.
  let stopping = false;
  const discovery = new AbortController();
  // Only signal readiness. The desktop launcher owns filtering and forwarding process.env.
  const notifyEnvReady = () => {
    if (!stopping && baseEnv === process.env) channel('leaf.inline.env.ready').publish(null);
  };
  const applyHydration = (hydrated: NodeJS.ProcessEnv): Promise<ApplyGlobalFetchProxyResult> | void => {
    if (stopping) return;
    // The desktop runtime owns a V8 Worker for IPC. Keep the main process environment as the
    // single source of truth so the host can forward one hydrated snapshot to that Worker rather
    // than letting each isolate spawn its own login shell/PowerShell probe.
    if (baseEnv === process.env) {
      Object.assign(process.env, hydrated);
    }
    const next = buildLocalInlineEnv(config, hydrated, {
      materializedSkillsDir,
      bundledSourceSkillsDir,
    });
    // Preserve the live PATH accessor while retaining the shared env object's identity.
    Object.defineProperties(inlineEnv, Object.getOwnPropertyDescriptors(next));
    // Preserve startup-provisioned HMAC secrets, kernel IPC token, and actual bound Gateway port across hydration.
    Object.assign(inlineEnv, provisionedSecrets);
    if (kernelAuthToken) {
      inlineEnv.LEAF_KERNEL_AUTH_TOKEN = kernelAuthToken;
    }
    if (boundGatewayPort !== null) {
      inlineEnv.LEAF_GATEWAY_PORT = String(boundGatewayPort);
    }
    return applyFetchProxy(inlineEnv, { syncProcessEnv: baseEnv === process.env });
  };
  const environmentReady = startup.then(async () => {
    if (!hydrate || stopping) return;
    try {
      const hydrated = await hydrate(hydrateBaseEnv, {
        timeoutMs: 8_000,
        recovery: {
          signal: discovery.signal,
          apply: (recovered) => {
            void applyHydration(recovered);
            notifyEnvReady();
          },
        },
      });
      if (hydrated !== hydrateBaseEnv && hydrated !== baseEnv) {
        await applyHydration(hydrated);
      }
    } catch {
      warn('Login shell environment unavailable. Using inherited environment.');
    } finally {
      // Even a degraded first attempt can supply fallback paths before background recovery.
      notifyEnvReady();
    }
  });
  const explicitMockMode =
    baseEnv.LEAF_MODEL_PROVIDER?.trim().toLowerCase() === 'mock' ||
    baseEnv.LEAF_TEST_FORCE_DRIVER?.trim().toLowerCase() === 'mock';

  let kernel: RunningKernel | null = null;
  let bridge: InProcessKernelBridge | null = null;
  let runner: RunningRunnerLoop | null = null;
  let runnerStarting: Promise<void> | undefined;
  let cancelDeferredRunnerWake: (() => void) | null = null;
  let gateway: GatewayServer | null = null;
  let dispatchGate: InlineDispatchGate | null = null;
  let worktreeGcCoordinator: InlineWorktreeGcHandle | null = null;
  let runtimeStateWritten = false;
  let stopPromise: Promise<void> | null = null;
  let exitSettled = false;
  let resolveExited!: (info: StackExitInfo) => void;
  const exited = new Promise<StackExitInfo>((resolve) => {
    resolveExited = resolve;
  });
  const settleExited = (info: StackExitInfo): void => {
    if (exitSettled) return;
    exitSettled = true;
    resolveExited(info);
  };

  const stopAll = (signal = 'SIGTERM', exitInfo?: StackExitInfo): Promise<void> => {
    if (stopPromise) {
      if (runner) {
        void runner.stop(signal).catch(() => {});
      } else if (runnerStarting) {
        void runnerStarting.then(() => runner?.stop(signal)).catch(() => {});
      }
      return stopPromise;
    }
    stopping = true;
    cancelDeferredRunnerWake?.();
    cancelDeferredRunnerWake = null;
    // A 5s inline stop allows 4s for drain/abort and 250ms more for runner
    // cleanup. Leave the rest for gateway shutdown and the WAL checkpoint.
    const runnerDeadline = performance.now() + config.shutdownTimeoutMs -
      Math.min(750, Math.floor(config.shutdownTimeoutMs * 0.15));
    dispatchGate?.stopSettingsWatcher();
    discovery.abort();
    stopPromise = (async () => {
      writeInlineLog('lifecycle', `inline runtime stopping (${signal})`);
      let gcIdle: Promise<unknown> | undefined;
      if (worktreeGcCoordinator) {
        worktreeGcCoordinator.stop();
        const gcWaitMs = Math.min(1_500, Math.max(100, Math.floor(config.shutdownTimeoutMs * 0.15)));
        let gcTimer: ReturnType<typeof setTimeout> | undefined;
        gcIdle = Promise.race([
          worktreeGcCoordinator.whenIdle().catch(() => {}),
          new Promise<void>((resolve) => {
            gcTimer = setTimeout(resolve, gcWaitMs);
            gcTimer.unref?.();
          }),
        ]).finally(() => {
          if (gcTimer !== undefined) clearTimeout(gcTimer);
        });
        worktreeGcCoordinator = null;
      }

      // Match multi-process supervisor shutdown order: drain Runner turns first while Gateway
      // (/ws/node & Console SSE) remains open, then close Gateway/Bridge, and finally Kernel (WAL checkpoint).
      await runnerStarting?.catch(() => {});
      if (runner) {
        await runner.stop(signal, runnerDeadline).catch(() => {});
        runner = null;
      }
      // GC uses the kernel directly, so it can finish during runner drain.
      await gcIdle;
      if (gateway) {
        await gateway.close().catch(() => {});
        gateway = null;
      }
      if (bridge) {
        await bridge.close().catch(() => {});
        bridge = null;
      }
      if (kernel) {
        await kernel.stop().catch(() => {});
        kernel = null;
      }
      if (kernelAuthTokenWritten && kernelAuthToken) {
        removeKernelIpcAuthTokenFile(config.dataDir, kernelAuthToken);
        kernelAuthTokenWritten = false;
      }
      // A timed-out stop must still be able to find this process and its socket.
      if (runtimeStateWritten) {
        removeLocalInlineRuntimeState(config.dataDir, process.pid);
        runtimeStateWritten = false;
      }

      settleExited(exitInfo ?? { reason: signal, unexpected: false });
    })();
    return stopPromise;
  };

  const bootSignal = hooks.signal;
  const onBootAbort = () => {
    const abortSig =
      typeof bootSignal?.reason === 'string' && bootSignal.reason.trim()
        ? bootSignal.reason.trim()
        : 'SIGTERM';
    void stopAll(abortSig).catch(() => {});
  };
  bootSignal?.addEventListener('abort', onBootAbort, { once: true });

  try {
    if (bootSignal?.aborted) throw createStartupAbortedError(bootSignal.reason);
    const foregroundDir = path.join(config.dataDir, 'run', 'foreground');
    if (process.platform !== 'win32' && fs.existsSync(foregroundDir) && fs.readdirSync(foregroundDir).length > 0) {
      const { reapForegroundGroups } = await import('../../../execd/src/index.ts');
      await reapForegroundGroups(foregroundDir, { log: (entry) => warn(JSON.stringify(entry)) });
    }
    if (bootSignal?.aborted) throw createStartupAbortedError(bootSignal.reason);
    // 1. Start in-process Kernel with unified idempotent `root` actor bootstrap & workspace reconciliation
    const settingsPath = inlineEnv.LEAF_SETTINGS_PATH ?? path.join(config.dataDir, 'settings.json');
    // Latch persisted desktop holds before Kernel, Runner or Gateway can start.
    // The shared env object is also read by the co-located /ws/node dispatcher.
    const initialDesktopHoldReason = readDesktopHoldReason(settingsPath);
    if (initialDesktopHoldReason) inlineEnv.LEAF_LOCAL_INLINE_DISPATCH_HOLD = '1';
    else delete inlineEnv.LEAF_LOCAL_INLINE_DISPATCH_HOLD;
    kernel = await startKernel(
      {
        stateDbPath: config.stateDbPath,
        tracesDir: config.tracesDir,
        socketPath: config.socketPath,
        socketMode: 0o600,
        toolRetentionDays: config.toolRetentionDays,
        bootstrapRootActor: true,
        bootstrapDataDir: config.dataDir,
        bootstrapSettingsPath: settingsPath,
      },
      inlineEnv,
    );
    if (bootSignal?.aborted) throw createStartupAbortedError(bootSignal.reason);

    // Runner snapshots the environment when constructing its turn executor.
    const runnerInfos: Array<{ id: string; pid: number }> = [];
    dispatchGate = createInlineDispatchGate({
      kernel,
      inlineEnv,
      settingsPath,
      initialDesktopHoldReason,
      isStopping: () => stopping,
      getKernel: () => kernel,
      getRunner: () => runner,
    });
    await dispatchGate.syncInitialGate();
    dispatchGate.startSettingsWatcher();

    const activeDispatchGate = dispatchGate;
    const launchRunner = () =>
      launchInlineRunner({
        config,
        inlineEnv,
        explicitMockMode,
        dispatchGate: activeDispatchGate,
        runnerInfos,
        isStopping: () => stopping,
        setRunner: (activeRunner) => {
          runner = activeRunner;
        },
        getWorktreeGcCoordinator: () => worktreeGcCoordinator,
        onUnexpectedExit: (info) => {
          void stopAll(info.reason, info).catch(() => {
            settleExited(info);
          });
        },
      });
    if (config.runnerCount > 0 && !hydrate) {
      await launchRunner();
    }

    // 3. Start in-process Gateway via InProcessKernelBridge (zero-hop writes + local live & sync_actions push)
    bridge = new InProcessKernelBridge(kernel.server, 'inproc:gateway', inlineEnv);
    gateway = await startGatewayWithPortProbe({
      config,
      bridge,
      explicitPort,
      environmentReady,
      env: inlineEnv,
      ...(hooks.probeCliModels ? { probeCliModels: hooks.probeCliModels } : {}),
      onSlotReauthenticated: ({ slotId, cli }) =>
        recycleInlineRuntimeSlot({
          slotId,
          cli,
          inlineEnv,
          getRunner: () => runner,
          getRunnerStarting: () => runnerStarting,
        }),
      onUpdateDrainChange: activeDispatchGate.handleUpdateDrainChange,
    });
    const addr = gateway.address();
    boundGatewayPort = addr.port;
    inlineEnv.LEAF_GATEWAY_PORT = String(addr.port);

    // 4. Mount lightweight local inline Worktree GC coordinator (protects active & unmerged worktrees)
    worktreeGcCoordinator = maybeMountInlineWorktreeGc({
      config,
      kernel,
      settingsPath,
      inlineEnv,
      environmentReady,
      isStopping: () => stopping,
      onFatalError: (reason, exitInfo) => {
        void stopAll(reason, exitInfo);
      },
    });
    if (runner) worktreeGcCoordinator?.activate();

    const worktreeGcMounted = worktreeGcCoordinator !== null;
    writeLocalInlineRuntimeState(config.dataDir, {
      pid: process.pid,
      ownerStartTime: readProcessIdentity(process.pid)?.startTime,
      shutdownToken,
      mode: config.mode,
      processModel: 'inline',
      gatewayUrl: addr.url,
      host: addr.host,
      port: addr.port,
      dataDir: config.dataDir,
      stateDbPath: config.stateDbPath,
      socketPath: config.socketPath,
      startedAt: Date.now(),
      worktreeGcMounted,
    });
    runtimeStateWritten = true;

    if (config.runnerCount > 0 && !runner) {
      // Stagger idle Runner module evaluation past the first-screen paint window so
      // initial Console /api/sync and /api/bootstrap requests are never blocked by
      // synchronous Runner chunk evaluation. Wake immediately if inbox work is
      // already queued or arrives before the idle stagger expires.
      const DEFAULT_INLINE_RUNNER_IDLE_DELAY_MS = 900;
      const startDeferredRunner = () => {
        if (stopping || runner || runnerStarting) return;
        cancelDeferredRunnerWake?.();
        cancelDeferredRunnerWake = null;
        runnerStarting = launchRunner();
        void runnerStarting.catch((err) => {
          if (stopping) return;
          const error = redactSecrets(errorMessage(err));
          process.stderr.write(`[leaf runner] inline runner failed to start: ${error}\n`);
          void stopAll('RUNNER_START_FAILURE', {
            reason: 'RUNNER_START_FAILURE', unexpected: true, role: 'runner', child: 'runner-inline-1', error,
          });
        });
      };
      const hasImmediateWork = () => {
        try {
          const iter = activeDispatchGate.findInlineCandidateActors(Date.now(), new Set(), 0);
          return !iter.next().done;
        } catch {
          return false;
        }
      };
      const runnerDelayAbort = new AbortController();
      const onDiscoveryAbort = () => runnerDelayAbort.abort();
      discovery.signal.addEventListener('abort', onDiscoveryAbort, { once: true });
      const unsubscribeSyncWake = kernel.server.onSyncActions((actions) => {
        if (actions.some((a) => a.entityType === 'inbox' || a.entityType === 'actor')) {
          runnerDelayAbort.abort();
          setImmediate(startDeferredRunner);
        }
      });
      cancelDeferredRunnerWake = () => {
        unsubscribeSyncWake();
        discovery.signal.removeEventListener('abort', onDiscoveryAbort);
        runnerDelayAbort.abort();
      };
      void startup.then(async () => {
        if (stopping || discovery.signal.aborted) {
          cancelDeferredRunnerWake?.();
          cancelDeferredRunnerWake = null;
          return;
        }
        if (hasImmediateWork()) {
          startDeferredRunner();
          return;
        }
        const ok = await waitAbortableDelay(DEFAULT_INLINE_RUNNER_IDLE_DELAY_MS, runnerDelayAbort.signal);
        if (stopping || discovery.signal.aborted) {
          cancelDeferredRunnerWake?.();
          cancelDeferredRunnerWake = null;
          return;
        }
        if (ok) startDeferredRunner();
      });
    }

    let discoveryStatus: LocalInlineReadyInfo['discoveryStatus'] = 'pending';
    const harnesses: DiscoveredHarness[] = [];
    const consoleDistAvailable = Boolean(
      gateway.config.consoleDistDir &&
        fs.existsSync(path.join(gateway.config.consoleDistDir, 'index.html')),
    );
    if (!consoleDistAvailable) {
      warnings.push(
        'Web Console UI (apps/console/dist) is not built yet — run `npm run build:console` and restart `leaf up`.',
      );
    }
    const gatewayConfig = gateway.config;
    const checkExecutionBackendConfigured = (): boolean =>
      hasConfiguredExecutionBackend({
        settingsPath,
        dataDir: config.dataDir,
        gatewayConfig,
        env: inlineEnv,
        explicitMockMode,
        mode: config.mode,
      });
    const noBackendWarning =
      `No execution backend configured. Run "leaf setup" or open ${addr.url} to connect a local CLI or API key.`;
    let executionBackendConfigured = checkExecutionBackendConfigured();
    if (!executionBackendConfigured) {
      warnings.push(noBackendWarning);
    }
    const discoveryDelayMs = hooks.discoveryDelayMs ?? DEFAULT_INLINE_DISCOVERY_DELAY_MS;
    const discoveryDone = runStaggeredInlineDiscovery({
      environmentReady,
      discoveryDelayMs,
      signal: discovery.signal,
      isStopping: () => stopping,
      explicitMockMode,
      settingsPath,
      inlineEnv,
      probe: hooks.probe,
      probeCliModels: hooks.probeCliModels,
      harnesses,
      warnings,
      noBackendWarning,
      checkExecutionBackendConfigured,
      onConfiguredChange: (configured) => {
        executionBackendConfigured = configured;
      },
      onStatusChange: (status) => {
        discoveryStatus = status;
      },
      warn,
    });

    const ready: LocalInlineReadyInfo = {
      event: 'leaf.ready',
      ts: Date.now(),
      mode: config.mode,
      processModel: 'inline',
      bootMs: Math.round(performance.now() - bootStartMs),
      get configured() { return executionBackendConfigured; },
      get runnerPending() { return config.runnerCount > 0 && runnerInfos.length === 0; },
      get discoveryStatus() { return discoveryStatus; },
      harnesses,
      consoleDistAvailable,
      worktreeGcMounted,
      warnings,
      gateway: {
        url: addr.url,
        pid: process.pid,
      },
      kernel: buildKernelReadyInfo(config, process.pid, kernelAuthToken),
      runners: runnerInfos,
      config: {
        sandboxMode: config.sandboxMode,
        admissionMode: config.admissionMode,
        toolRetentionDays: config.toolRetentionDays,
      },
    };

    if (bootSignal?.aborted) throw createStartupAbortedError(bootSignal.reason);
    readyPublished = true;
    bootSignal?.removeEventListener('abort', onBootAbort);
    return {
      config,
      ready,
      discoveryDone,
      worktreeGcCoordinator,
      exited,
      stop: (signal?: string) => stopAll(signal),
    };
  } catch (err) {
    bootSignal?.removeEventListener('abort', onBootAbort);
    await stopAll('BOOT_FAILURE').catch(() => {});
    throw bootSignal?.aborted ? createStartupAbortedError(bootSignal.reason) : err;
  }
}
