import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { parentPort } from 'node:worker_threads';
import {
  applyGlobalFetchProxyFromEnv,
  resolveDesktopIpcEndpoint,
  readEnvVar,
  type DesktopIpcRole,
} from '../../../../packages/platform/src/index.ts';
import { SIDECAR_AUTH_TOKEN_ENV_VAR, type DesktopIpcClientOptions } from '../ipc-client.ts';
import { DesktopSidecarHost, type DesktopSidecarHostOptions } from '../sidecar-host.ts';
import { DesktopIpcServer, readSidecarAuthTokenFromStdin, SIDECAR_AUTH_STDIN_FLAG, type DesktopIpcServerOptions } from './server.ts';
import { preservePinnedNodeBinInPath, hydrateSidecarStartupEnv, createSidecarEnvRecovery, applyHydratedSidecarEnv } from './env.ts';
import { createSidecarWssSupervisorFromEnv, DesktopNodeWssSupervisor } from '../node-wss-supervisor.ts';
import { resolveDefaultDesktopSidecarSocketPath } from './server.ts';
import { runSidecarShutdown } from './shutdown.ts';
import { SIDECAR_ENV_HYDRATION_TIMEOUT_MS, SIDECAR_ENV_RECOVERY_RETRY_DELAY_MS } from './env.ts';
import { sanitizeFreeText } from '../redact.ts';

// Node 24 distinguishes a real script or Worker entry from an eval/print
// import even when the first user argument points at this exact bundle.
export function runSidecarMain(): void {
  // Capture and immediately strip the per-boot sidecar IPC auth token from process.env before
  // login-shell hydration or any child process spawn can observe it.
  const envAuthToken = process.env[SIDECAR_AUTH_TOKEN_ENV_VAR]?.trim() || undefined;
  delete process.env[SIDECAR_AUTH_TOKEN_ENV_VAR];

  const envPort = process.env.LEAF_SKIP_SHELL_ENV_HYDRATE === '1' ? parentPort : null;
  if (envPort) {
    // Normalize once, before recording the baseline used to detect live PATH edits.
    const { PATH } = preservePinnedNodeBinInPath(process.env);
    if (PATH !== undefined) {
      applyHydratedSidecarEnv(process.env, process.env, { PATH }, process.platform, { updateGlobalFetchProxy: false });
    }
  }
  // Snapshot pre-hydration process.env before startup proxy normalization seeds
  // loopback NO_PROXY, then immediately activate global fetch proxy routing for inherited proxy vars.
  const hydrationBaseEnv: NodeJS.ProcessEnv = { ...process.env };
  void applyGlobalFetchProxyFromEnv(process.env, { platform: process.platform });

  const args = process.argv.slice(2);
  const sockIdx = args.indexOf('--socket');
  const envSock = process.env.LEAF_DESKTOP_SIDECAR_SOCK?.trim() || undefined;
  const socketPath =
    sockIdx >= 0 && typeof args[sockIdx + 1] === 'string'
      ? args[sockIdx + 1]
      : args.includes('--stdio')
        ? undefined
        : envSock ?? resolveDefaultDesktopSidecarSocketPath();
  const useStdio = args.includes('--stdio') || !socketPath;
  const useStdinAuth = args.includes(SIDECAR_AUTH_STDIN_FLAG);
  const exitOnStdinEof = process.env.LEAF_DESKTOP_EXIT_ON_STDIN_EOF === '1';

  let wssSupervisor: DesktopNodeWssSupervisor | null = null;
  let wssSupervisorLoad: Promise<void> | null = null;
  let host: DesktopSidecarHost | null = null;
  let server: DesktopIpcServer | null = null;
  let shuttingDown = false;
  let envHydrationStarted = false;
  let envDeadline: NodeJS.Timeout | undefined;
  let resolveEnvReady!: () => void;
  const envReady = new Promise<void>((resolve) => {
    resolveEnvReady = () => {
      clearTimeout(envDeadline);
      resolve();
    };
  });
  let pendingDraining: { draining: boolean; reason?: string } | null = null;
  let pendingWssEnvHydrated = false;
  let backgroundBootTimer: ReturnType<typeof setTimeout> | null = null;
  const envRecoveryController = new AbortController();

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    envRecoveryController.abort();
    if (backgroundBootTimer) {
      clearTimeout(backgroundBootTimer);
      backgroundBootTimer = null;
    }
    resolveEnvReady();
    await runSidecarShutdown({
      closeServer: server ? () => server!.close() : undefined,
      awaitWssSupervisorLoad: wssSupervisorLoad ? () => wssSupervisorLoad! : undefined,
      closeWssSupervisor: (reason, opts) => wssSupervisor?.close(reason, opts) ?? Promise.resolve(),
      closeHost: host ? () => host!.close() : undefined,
    });
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  if (!useStdinAuth && (useStdio || exitOnStdinEof)) {
    process.stdin.once('end', () => void shutdown());
    process.stdin.once('close', () => void shutdown());
    process.stdin.once('error', () => void shutdown());
    if (!useStdio) process.stdin.resume();
  }

  const wssEnabled = process.env.LEAF_DESKTOP_DISABLE_WSS !== '1';
  const notifyWssSupervisorEnvHydrated = (): void => {
    if (shuttingDown || !wssEnabled) return;
    if (wssSupervisor) {
      void wssSupervisor.notifyEnvHydrated();
    } else {
      pendingWssEnvHydrated = true;
    }
  };

  if (envPort) {
    // The parent owns the shell probe. Bound the first scan, not the subscription.
    envDeadline = setTimeout(resolveEnvReady, SIDECAR_ENV_HYDRATION_TIMEOUT_MS);
    envDeadline.unref();
    envPort.on('message', (message: unknown) => {
      if (shuttingDown || !message || typeof message !== 'object') return;
      const { type, env } = message as { type?: unknown; env?: unknown };
      if (type !== 'leaf.env.snapshot' || !env || typeof env !== 'object') return;
      const snapshot = Object.fromEntries(Object.entries(env).filter(([, value]) => typeof value === 'string'));
      const pinned = preservePinnedNodeBinInPath(snapshot);
      // Advance only hydration-owned keys. A later recovery can replace a fallback
      // without reverting live sidecar mutations (gateway URL, session state, etc.).
      applyHydratedSidecarEnv(process.env, hydrationBaseEnv, pinned, process.platform, { trackSnapshots: true });
      resolveEnvReady();
      host?.notifyEnvHydrated();
      notifyWssSupervisorEnvHydrated();
    });
  }

  // Defer both login-shell hydration and WSS supervisor loading until after `sidecar.ready`
  // is emitted so socket bind and initial `sidecar.set_gateway_url` handoff never contend with
  // shell spawning or remote-WSS module load; wire background slow-shell recovery into WSS capability refresh.
  const startEnvHydration = (): void => {
    if (envPort || envHydrationStarted) return;
    envHydrationStarted = true;
    if (shuttingDown) {
      resolveEnvReady();
      return;
    }
    void hydrateSidecarStartupEnv(hydrationBaseEnv, {
      timeoutMs: SIDECAR_ENV_HYDRATION_TIMEOUT_MS,
      backgroundRetry: { delayMs: SIDECAR_ENV_RECOVERY_RETRY_DELAY_MS },
      recovery: createSidecarEnvRecovery({
        targetEnv: process.env,
        baseSnapshot: hydrationBaseEnv,
        signal: envRecoveryController.signal,
        platform: process.platform,
        isShuttingDown: () => shuttingDown,
        onRecovered: () => {
          host?.notifyEnvHydrated();
          notifyWssSupervisorEnvHydrated();
        },
      }),
    })
      .then(async (hydratedEnv) => {
        if (!shuttingDown) {
          applyHydratedSidecarEnv(process.env, hydrationBaseEnv, hydratedEnv, process.platform, {
            updateGlobalFetchProxy: false,
          });
          await applyGlobalFetchProxyFromEnv(process.env, { platform: process.platform });
        }
      })
      .catch(() => {})
      .finally(() => {
        resolveEnvReady();
      });
  };

  const lazyWssClient: NonNullable<DesktopSidecarHostOptions['wssClient']> | undefined = wssEnabled
    ? {
        updateCapabilities(payload) {
          wssSupervisor?.wssClient.updateCapabilities(payload);
        },
        async flushHeartbeat(opts) {
          return (await wssSupervisor?.wssClient.flushHeartbeat(opts)) ?? false;
        },
        setDraining(draining, reason) {
          if (wssSupervisor) {
            wssSupervisor.wssClient.setDraining?.(draining, reason);
          } else {
            pendingDraining = { draining, reason };
          }
        },
        abortActiveTurns(reason) {
          return wssSupervisor?.wssClient.abortActiveTurns?.(reason) ?? [];
        },
        getActiveTurnCount() {
          return wssSupervisor?.wssClient.getActiveTurnCount?.() ?? 0;
        },
        getPendingCompletionCount() {
          return wssSupervisor?.wssClient.getPendingCompletionCount?.() ?? 0;
        },
      }
    : undefined;

  const lazySupervisorFacade: DesktopIpcServerOptions['supervisor'] | undefined = wssEnabled
    ? {
        get cliStatus() {
          return wssSupervisor?.cliStatus;
        },
        handleSystemWake(sleepMs?: number) {
          return wssSupervisor?.handleSystemWake(sleepMs) ?? { reconnecting: false };
        },
      }
    : undefined;

  const startWssSupervisor = (): void => {
    if (!wssEnabled || shuttingDown || wssSupervisorLoad) return;
    wssSupervisorLoad = import('../node-wss-supervisor.ts')
      .then(({ createSidecarWssSupervisorFromEnv }) => {
        if (shuttingDown) return;
        const sup = createSidecarWssSupervisorFromEnv(args, process.env, { envReady });
        if (!sup) return;
        if (shuttingDown) {
          void sup.close('sidecar_shutdown').catch(() => {});
          return;
        }
        wssSupervisor = sup;
        if (host) sup.attachHost(host);
        if (pendingDraining) {
          sup.wssClient.setDraining?.(pendingDraining.draining, pendingDraining.reason);
          pendingDraining = null;
        }
        sup.start();
        if (pendingWssEnvHydrated) {
          pendingWssEnvHydrated = false;
          void sup.notifyEnvHydrated();
        }
      })
      .catch((err: unknown) => {
        process.stderr.write(
          `[leaf-desktop-sidecar] Failed to initialize WSS supervisor: ${sanitizeFreeText(err instanceof Error ? err.message : String(err))}\n`,
        );
      });
  };

  const failStartup = async (err: unknown): Promise<void> => {
    shuttingDown = true;
    envRecoveryController.abort();
    if (backgroundBootTimer) {
      clearTimeout(backgroundBootTimer);
      backgroundBootTimer = null;
    }
    resolveEnvReady();
    process.stderr.write(
      `[leaf-desktop-sidecar] Fatal startup error: ${sanitizeFreeText(err instanceof Error ? err.message : String(err))}\n`,
    );
    await wssSupervisorLoad?.catch(() => {});
    await wssSupervisor?.close('startup_failed').catch(() => {});
    await host?.close().catch(() => {});
    if (!useStdio && (exitOnStdinEof || useStdinAuth)) {
      process.stdin.pause();
    }
    // A live parentPort subscription keeps the failed Worker alive indefinitely.
    // Exit just this thread so desktop-runtime can supervise a fresh attempt.
    if (parentPort) process.exit(1);
    process.exitCode = 1;
  };

  void (async () => {
    let bootAuthToken = envAuthToken;
    if (useStdinAuth) {
      if (useStdio) {
        throw new Error(`${SIDECAR_AUTH_STDIN_FLAG} requires --socket mode and cannot be combined with --stdio`);
      }
      bootAuthToken = await readSidecarAuthTokenFromStdin(process.stdin, {
        keepFlowingForEof: exitOnStdinEof,
      });
      if (exitOnStdinEof) {
        if (process.stdin.destroyed || process.stdin.readableEnded) {
          void shutdown();
          return;
        }
        process.stdin.once('end', () => void shutdown());
        process.stdin.once('close', () => void shutdown());
        process.stdin.once('error', () => void shutdown());
      }
    }

    if (shuttingDown) return;

    host = new DesktopSidecarHost({
      online: false,
      envReady,
      ...(lazyWssClient ? { wssClient: lazyWssClient } : {}),
    });
    server = new DesktopIpcServer({
      supervisor: lazySupervisorFacade,
      host,
      socketPath,
      ...(bootAuthToken ? { authToken: bootAuthToken } : {}),
      onRedaction: host.onRedaction,
      ...(useStdio ? { stdin: process.stdin, stdout: process.stdout } : {}),
    });

    // A previous instance may still be closing its endpoint. Retry only in the
    // embedded Worker, reusing the bootstrap token and the normal ownership checks.
    for (let retryMs = 25; ; retryMs *= 2) {
      try {
        await server.start();
        break;
      } catch (err) {
        if (shuttingDown) return;
        if (!parentPort || (err as NodeJS.ErrnoException)?.code !== 'EADDRINUSE' || retryMs > 200) throw err;
        await delay(retryMs);
        if (shuttingDown) return;
      }
    }
    if (!shuttingDown && !useStdio && process.env.LEAF_DESKTOP_SIDECAR_READY_STDOUT === '1') {
      try {
        process.stdout.write(`${JSON.stringify({ event: 'sidecar.ready', socketPath })}\n`);
      } catch {
        // Ignore broken pipe if host exited before reading readiness signal.
      }
    }
    // Yield briefly (~20ms) so the host's immediate UDS connect + `sidecar.set_gateway_url`
    // handoff completes without contending with login-shell fork/exec or WSS supervisor load.
    backgroundBootTimer = setTimeout(() => {
      backgroundBootTimer = null;
      startEnvHydration();
      startWssSupervisor();
    }, 20);
    backgroundBootTimer.unref?.();
  })().catch((err: unknown) => {
    void failStartup(err);
  });
}
