/**
 * Shutdown drain budget constants aligned with `DesktopNodeWssSupervisor.close()`:
 * - Inner stop-accepting `'draining'` heartbeat wait: up to 1,000ms
 * - Inner in-flight turn & pending completion flush wait: up to 3,000ms
 * - Outer socket/host teardown safety margin: 1,000ms
 * Total hard-exit safety net: 5,000ms (strictly > 1,000ms + 3,000ms), while idle shutdown
 * with 0 in-flight turns clears the timer and exits immediately (<50ms).
 */
export const SIDECAR_SHUTDOWN_WSS_STOP_ACCEPTING_MAX_MS = 1_000;
export const SIDECAR_SHUTDOWN_WSS_FLUSH_GRACE_MS = 3_000;
export const SIDECAR_SHUTDOWN_SAFETY_MARGIN_MS = 1_000;

export function resolveSidecarShutdownForceExitMs(opts?: {
  readonly stopAcceptingMs?: number;
  readonly inFlightFlushMs?: number;
  readonly safetyMarginMs?: number;
}): number {
  const stopAcceptingMs =
    opts?.stopAcceptingMs !== undefined && Number.isFinite(opts.stopAcceptingMs)
      ? Math.max(0, Math.floor(opts.stopAcceptingMs))
      : SIDECAR_SHUTDOWN_WSS_STOP_ACCEPTING_MAX_MS;
  const inFlightFlushMs =
    opts?.inFlightFlushMs !== undefined && Number.isFinite(opts.inFlightFlushMs)
      ? Math.max(0, Math.floor(opts.inFlightFlushMs))
      : SIDECAR_SHUTDOWN_WSS_FLUSH_GRACE_MS;
  const safetyMarginMs =
    opts?.safetyMarginMs !== undefined && Number.isFinite(opts.safetyMarginMs)
      ? Math.max(0, Math.floor(opts.safetyMarginMs))
      : SIDECAR_SHUTDOWN_SAFETY_MARGIN_MS;
  return stopAcceptingMs + inFlightFlushMs + safetyMarginMs;
}

export const SIDECAR_SHUTDOWN_FORCE_EXIT_MS = resolveSidecarShutdownForceExitMs();

export interface SidecarShutdownTargets {
  readonly closeServer?: () => Promise<void>;
  readonly awaitWssSupervisorLoad?: () => Promise<void>;
  readonly closeWssSupervisor?: (reason: string, opts?: { readonly maxDrainBudgetMs?: number }) => Promise<void>;
  readonly closeHost?: () => Promise<void>;
  readonly forceExitMs?: number;
  readonly safetyMarginMs?: number;
  readonly now?: () => number;
  readonly onExit?: (code: number) => void;
}

export async function runSidecarShutdown(targets: SidecarShutdownTargets): Promise<{ forced: boolean }> {
  const now = targets.now ?? Date.now;
  const safetyMarginMs =
    targets.safetyMarginMs !== undefined && Number.isFinite(targets.safetyMarginMs)
      ? Math.max(0, Math.floor(targets.safetyMarginMs))
      : SIDECAR_SHUTDOWN_SAFETY_MARGIN_MS;
  const forceExitMs =
    targets.forceExitMs !== undefined && Number.isFinite(targets.forceExitMs)
      ? Math.max(0, Math.floor(targets.forceExitMs))
      : SIDECAR_SHUTDOWN_FORCE_EXIT_MS;
  const onExit = targets.onExit ?? ((code: number) => process.exit(code));
  const startedAt = now();
  let exited = false;
  let forced = false;
  const finish = (wasForced: boolean) => {
    if (exited) return;
    exited = true;
    forced = wasForced;
    onExit(0);
  };
  // Bound stdin-EOF / SIGTERM teardown with an unref'd hard-exit watchdog strictly greater than
  // `stopAcceptingMs + inFlightFlushMs + safetyMarginMs` so an active completion upload is never
  // killed mid-flush, while a hung teardown still cannot orphan a zombie Node sidecar.
  const forceExitTimer = setTimeout(() => {
    finish(true);
  }, forceExitMs);
  forceExitTimer.unref?.();
  try {
    await targets.closeServer?.().catch(() => {});
    await targets.awaitWssSupervisorLoad?.().catch(() => {});
    const remainingForWss = Math.max(0, forceExitMs - safetyMarginMs - (now() - startedAt));
    await targets.closeWssSupervisor?.('sidecar_shutdown', { maxDrainBudgetMs: remainingForWss }).catch(() => {});
    await targets.closeHost?.().catch(() => {});
  } finally {
    clearTimeout(forceExitTimer);
    finish(false);
  }
  return { forced };
}
