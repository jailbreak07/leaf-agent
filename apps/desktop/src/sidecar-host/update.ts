import type { BeginUpdateDrainOptions, DesktopUpdateStatus } from '../lifecycle.ts';
import { isLocalGatewayUrl } from '../sidecar-extended.ts';
export function stageUpdate(host: any, input: { version: string; artifactPath: string; sha256: string }): DesktopUpdateStatus { return host._withRemoteUpdateStatus(host.lifecycle.stageUpdate(input)); }
export function beginUpdateDrain(host: any, options?: BeginUpdateDrainOptions): DesktopUpdateStatus { const s = host.lifecycle.beginUpdateDrain(options); host._syncWssDrainState(); host._resetUpdateDrainSync(); void host._syncUpdateDrain('change'); return host._withRemoteUpdateStatus(s); }
export function cancelUpdateDrain(host: any): DesktopUpdateStatus { const s = host.lifecycle.cancelUpdateDrain(); host._syncWssDrainState(); host._resetUpdateDrainSync(); void host._syncUpdateDrain('change'); return host._withRemoteUpdateStatus(s); }
export function getUpdateStatus(host: any): DesktopUpdateStatus { return host._withRemoteUpdateStatus(host.lifecycle.getUpdateStatus()); }
export async function reconcileUpdateDrainWithLocalGateway(host: any): Promise<void> { if (host._closed) return; if (host.lifecycle.isDrainingForUpdate) await host._syncUpdateDrain('change'); else host._scheduleUpdateDrainSync(250); }
export async function waitForUpdateDrainSync(host: any): Promise<void> { await host._updateDrainSyncChain; }
export function resetUpdateDrainSync(host: any): void { clearTimeout(host._updateDrainTimer); host._updateDrainController.abort(); host._updateDrainController = new AbortController(); }
export function scheduleUpdateDrainSync(host: any, delayMs: number, retry = false): void { clearTimeout(host._updateDrainTimer); host._updateDrainTimer = setTimeout(() => { if (retry) void host._syncUpdateDrain('retry', Math.min(5_000, delayMs * 2)); else void host._syncUpdateDrain('check'); }, delayMs).unref(); }
export function syncUpdateDrain(host: any, mode: 'change' | 'probe' | 'check' | 'retry', retryMs = 100): Promise<number> {
  const { signal } = host._updateDrainController;
  const run = host._updateDrainSyncChain.then(async () => {
    const gateway = host.getGatewayUrl(); if (signal.aborted || host._closed || !gateway || !isLocalGatewayUrl(gateway)) return 0;
    const draining = host.lifecycle.isDrainingForUpdate; if (mode === 'probe' && !draining) return 0;
    const write = () => host._ext.requestLocalGatewayDrain({ draining, reason: 'update_drain' }, signal);
    let state = mode === 'check' ? await host._ext.requestLocalGatewayDrain(undefined, signal) : await write();
    if (signal.aborted) return 0;
    if (state?.draining !== draining && (mode === 'check' || (mode === 'change' && !draining))) state = await write();
    if (signal.aborted) return 0;
    if (state?.draining !== draining) host._scheduleUpdateDrainSync(retryMs, true); else host._scheduleUpdateDrainSync(60_000);
    return state?.activeTurnCount ?? 0;
  });
  host._updateDrainSyncChain = run.catch(() => 0); return host._updateDrainSyncChain;
}
export async function getLiveUpdateStatus(host: any): Promise<DesktopUpdateStatus> {
  const base = host._withRemoteUpdateStatus(host.lifecycle.getUpdateStatus()); const gwProbe = await host._ext.probeGatewayBusyActors();
  if (gwProbe.status === 'unbound') return base;
  if (gwProbe.status === 'unknown') return { ...base, readyToRestart: false };
  const remoteTasks = host._getRemoteTaskCount(); const drainTurns = base.draining ? await host._syncUpdateDrain('probe') : 0; const stillDraining = host.lifecycle.isDrainingForUpdate; const activeTaskCount = Math.max(gwProbe.busy, drainTurns) + remoteTasks;
  return { ...base, draining: stillDraining, activeTaskCount, readyToRestart: stillDraining && activeTaskCount === 0 };
}
